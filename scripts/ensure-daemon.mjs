#!/usr/bin/env node
// Builds the daemon on first start, then runs it (pair-programmer#119).
//
// A plugin install is a git clone: daemon/dist and daemon/node_modules are not
// in it. The plugin's MCP servers and command hooks start here instead of at
// daemon/dist/index.js. Node builtins only -- nothing is installed yet.
//
//   node ensure-daemon.mjs mcp | mcp-codex | mcp-agy   serve; tools appear once built
//   node ensure-daemon.mjs hook PreToolUse <name>      guard: wait briefly, else BLOCK
//   node ensure-daemon.mjs hook <event> <name>         other events: skip if unbuilt
//   node ensure-daemon.mjs --build [--after=<n>]       build now (what the above spawn)
//
// The build runs in the plugin root, which Claude Code copies per version
// (https://code.claude.com/docs/en/plugins/loading, "Find plugins on disk"), so
// dist keeps resolving the repo files beside it. It runs in a detached process:
// the build must outlive the server or hook that started it.

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync,
  statSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const NODE_FLOOR = 26; // daemon/package.json "engines"
const STEP_TIMEOUT_MS = 10 * 60_000;
const LOCK_MAX_AGE_MS = 45 * 60_000; // longer than three timed-out steps
const OWNERLESS_LOCK_MS = 30_000;
const FAILURE_COOLDOWN_MS = 15 * 60_000; // auto-retry only; never a reason to allow
const POLL_MS = 250;
// A guard's hooks.json timeout is 30 s, and a timed-out PreToolUse hook does
// NOT block (https://code.claude.com/docs/en/hooks, "Timeouts"), so the wait,
// counted from process start, leaves room to still exit 2 or run the guard.
// The guard then reads stdin until 22 s from process start
// (daemon/src/hooks/dispatcher.ts); this leaves 7 s for its import and that read.
export const GUARD_WAIT_MS = 15_000;

export function paths(root) {
  const daemon = join(root, "daemon");
  return {
    root,
    daemon,
    entry: join(daemon, "dist", "index.js"),
    modules: join(daemon, "node_modules"),
    stamp: join(daemon, ".pp-build.json"),
    lock: join(daemon, ".pp-build.lock"),
    log: join(daemon, ".pp-build.log"),
  };
}

const readJson = (file) => {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
};

/** Changes when the lockfile or the plugin version does. */
export function buildKey(root) {
  const hash = createHash("sha256");
  try {
    hash.update(readFileSync(join(root, "daemon", "package-lock.json")));
  } catch {
    // no lockfile: npm ci will report it
  }
  hash.update(String(readJson(join(root, ".claude-plugin", "plugin.json"))?.version ?? ""));
  return hash.digest("hex");
}

/**
 * dist and node_modules exist and, if this launcher built them, the build
 * finished and is current. With no stamp at all the tree was built by hand (a
 * development checkout) and is left alone.
 */
export function isReady(root) {
  const p = paths(root);
  if (!existsSync(p.entry) || !existsSync(p.modules)) return false;
  if (!existsSync(p.stamp)) return true;
  const stamp = readJson(p.stamp);
  return stamp?.state === "ok" && stamp.key === buildKey(root);
}

/** The lock generation of the last attempt that has finished, 0 if none. */
function lastAttempt(root) {
  const stamp = readJson(paths(root).stamp);
  if (!stamp?.gen) return 0;
  return stamp.state === "building" ? stamp.gen - 1 : stamp.gen;
}

/** The stamp of a failed build of the current sources, or null. */
function failure(root) {
  const stamp = readJson(paths(root).stamp);
  return stamp?.state === "failed" && stamp.key === buildKey(root) ? stamp : null;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

// The lock is a directory of files named 1, 2, 3...; the highest number is the
// current lock. Taking it means creating the next number with O_EXCL, and only
// when the current one is released or stale. Nothing is ever renamed or
// removed, so a number cannot be taken twice: of any contenders that judged the
// same lock free, exactly one creates its successor.

function currentLock(root) {
  const { lock } = paths(root);
  let gen = 0;
  try {
    for (const name of readdirSync(lock)) if (/^\d+$/.test(name)) gen = Math.max(gen, Number(name));
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  return { gen, file: join(lock, String(gen)) };
}

function isHeld({ gen, file }) {
  if (gen === 0) return false;
  const owner = readJson(file);
  if (owner?.released) return false;
  if (owner) return isAlive(owner.pid) && Date.now() - owner.at <= LOCK_MAX_AGE_MS;
  // Being written this instant, unless it has stayed unreadable.
  return Date.now() - statSync(file).mtimeMs <= OWNERLESS_LOCK_MS;
}

export const isLocked = (root) => isHeld(currentLock(root));

/** A release function (with its generation, `.gen`), or null while held. */
export function tryLock(root) {
  const { lock } = paths(root);
  mkdirSync(lock, { recursive: true });
  const current = currentLock(root);
  if (isHeld(current)) return null;
  const gen = current.gen + 1;
  const file = join(lock, String(gen));
  const token = randomUUID();
  try {
    writeFileSync(file, JSON.stringify({ pid: process.pid, token, at: Date.now() }), { flag: "wx" });
  } catch (err) {
    if (err.code === "EEXIST") return null;
    throw err;
  }
  return Object.assign(() => writeFileSync(file, JSON.stringify({ released: true, token })), { gen });
}

// Fixed command strings only: a shell is needed to run npm.cmd on Windows.
function run(command, cwd) {
  return new Promise((done) => {
    const child = spawn(command, { cwd, shell: true, windowsHide: true, stdio: "inherit", timeout: STEP_TIMEOUT_MS });
    child.on("error", () => done(1));
    child.on("exit", (code) => done(code ?? 1));
  });
}

const say = (text) => process.stderr.write(`pp: ${text}\n`);

/**
 * Build unless already built. Returns the exit code. `after` is the last
 * attempt that had finished when the caller started: a later one that failed
 * is the failure the caller is waiting on, and is not repeated.
 */
export async function build(root, { after = lastAttempt(root) } = {}) {
  const p = paths(root);
  let release;
  for (;;) {
    if (isReady(root)) return 0;
    if (failure(root)?.gen > after) return 1;
    release = tryLock(root);
    if (release) break;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  try {
    // Again under the lock: another builder may have finished just before.
    if (isReady(root)) return 0;
    if (failure(root)?.gen > after) return 1;
    const key = buildKey(root);
    const record = (state) =>
      writeFileSync(p.stamp, JSON.stringify({ state, key, gen: release.gen, at: Date.now() }));
    const fail = (why) => {
      record("failed");
      say(why);
      return 1;
    };
    record("building");
    if (Number(process.versions.node.split(".")[0]) < NODE_FLOOR) {
      return fail(`Node ${process.versions.node} is too old; install Node ${NODE_FLOOR} or later.`);
    }
    if ((await run("npm --version", p.daemon)) !== 0) {
      return fail(`npm was not found on PATH (or does not run). Install Node ${NODE_FLOOR} or later, which includes npm.`);
    }
    say("installing daemon dependencies (npm ci)...");
    // --include=dev: tsc is a devDependency, and NODE_ENV=production would drop it.
    if ((await run("npm ci --include=dev --prefer-offline --no-audit --no-fund", p.daemon)) !== 0) {
      return fail("`npm ci` failed in daemon/. See the output above.");
    }
    say("compiling the daemon (npm run build)...");
    if ((await run("npm run build", p.daemon)) !== 0) return fail("`npm run build` failed in daemon/.");
    if (!existsSync(p.entry)) return fail("the build finished without writing daemon/dist/index.js.");
    record("ok");
    say("daemon built.");
    return 0;
  } finally {
    release();
  }
}

/** A builder that survives this process, logging to daemon/.pp-build.log. */
function spawnBuilder(root, after) {
  const fd = openSync(paths(root).log, "a");
  try {
    return spawn(process.execPath, [SELF, "--build", `--after=${after}`], {
      detached: true,
      windowsHide: true,
      stdio: ["ignore", fd, fd],
    });
  } finally {
    closeSync(fd);
  }
}

function logTail(root) {
  try {
    return readFileSync(paths(root).log, "utf8").trimEnd().split("\n").slice(-30).join("\n");
  } catch {
    return "(no build log)";
  }
}

async function serve(args) {
  const p = paths(resolve(dirname(SELF), ".."));
  // The daemon reads its command from argv, as if started directly.
  process.argv = [process.argv[0], p.entry, ...args];
  await import(pathToFileURL(p.entry).href);
}

/**
 * Start a build for a hook unless one is running, or one failed recently. The
 * cooldown only stops a retry on every hook; it never lets a guard pass.
 */
function startBuildForHook(root) {
  if (isLocked(root) || Date.now() - failure(root)?.at < FAILURE_COOLDOWN_MS) return null;
  const builder = spawnBuilder(root, lastAttempt(root));
  builder.unref();
  return builder;
}

const notice = (message) => process.stdout.write(JSON.stringify({ systemMessage: message }) + "\n");

const recovery = (root) =>
  `To recover: run \`node "${SELF}" --build\` in your own terminal, or reconnect a pp server in /mcp. ` +
  `To go on without pp: \`claude plugin disable pp\` in a terminal, or start Claude Code with ` +
  `PP_UNBUILT_GUARDS=allow to skip pp's guards while it is unbuilt. Log: ${paths(root).log}`;

/**
 * A PreToolUse hook is a guard: it fails closed. While a build is running it
 * waits, then runs the real guard; otherwise it exits 2, which blocks the call.
 */
async function guard(root, args) {
  const after = lastAttempt(root);
  let running = false;
  const builder = startBuildForHook(root);
  if (builder) {
    running = true;
    builder.on("exit", () => (running = false));
    builder.on("error", () => (running = false));
  }
  if (process.env.PP_UNBUILT_GUARDS === "allow") {
    const message = `pp: ${args[2]} SKIPPED: the daemon is not built and PP_UNBUILT_GUARDS=allow.`;
    say(message.slice(4));
    return notice(message);
  }
  // The variable can only shorten the wait: a longer one would outlast the hook.
  const asked = process.env.PP_GUARD_WAIT_MS?.trim();
  const wait = Math.min(asked && Number.isFinite(Number(asked)) ? Number(asked) : GUARD_WAIT_MS, GUARD_WAIT_MS);
  while (!isReady(root) && (running || isLocked(root)) && process.uptime() * 1000 < wait) {
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  if (isReady(root)) return serve(args);
  const building = isLocked(root) || (running && !(failure(root)?.gen > after));
  const state = building
    ? "the daemon is still building (wait, then retry)"
    : failure(root)
      ? "the daemon build FAILED"
      : "the daemon is not built";
  say(`BLOCKED by ${args[2]}: ${state}, so this guard cannot check the call. ${recovery(root)}`);
  process.exitCode = 2;
}

/** Lifecycle and advisory hooks fail open. */
function skipHook(root, name) {
  startBuildForHook(root);
  const state = !isLocked(root) && failure(root) ? "the daemon build failed" : "the daemon is still building";
  say(`${name} skipped: ${state}.`);
  // One visible notice per session start.
  if (name === "daemon-up") {
    notice(
      `pp: ${state}. Until it is built, pp's guards BLOCK shell commands and file writes. ${recovery(root)}`,
    );
  }
}

const isGuard = (args) => args[0] === "hook" && args[1] === "PreToolUse";

async function main(args) {
  const root = resolve(dirname(SELF), "..");
  const [command] = args;
  if (command === "--build") {
    const after = args.find((a) => a.startsWith("--after="));
    process.exitCode = await build(root, after ? { after: Number(after.slice(8)) } : {});
    return;
  }
  if (isReady(root)) return serve(args);
  if (isGuard(args)) return guard(root, args);
  if (command === "hook") {
    try {
      skipHook(root, args[2]);
    } catch (err) {
      say(`hook skipped: ${err.message}`);
    }
    return;
  }
  return serveWhileBuilding(root, args);
}

const SERVER_NAMES = { mcp: "pp_harness", "mcp-codex": "pp_codex", "mcp-agy": "pp_agy" };
const HANDOVER_ID = "pp-launcher-initialize";

const parse = (line) => {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
};

/** Calls `onLine` for each newline-terminated line of a stream. */
function lines(stream, onLine) {
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buffer += chunk;
    for (let nl; (nl = buffer.indexOf("\n")) >= 0; ) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (line.trim()) onLine(line);
    }
  });
}

/**
 * The build takes longer than Claude Code's 30 s connect timeout, and a plugin
 * server that misses it is skipped for 15 minutes. So answer the MCP handshake
 * now with no tools, then start the real server, repeat the client's initialize
 * to it and announce its tools (notifications/tools/list_changed).
 */
function serveWhileBuilding(root, args) {
  const version = String(readJson(join(root, ".claude-plugin", "plugin.json"))?.version ?? "0");
  const toClient = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  const building = `pp is still building its daemon (first start). Log: ${paths(root).log}`;
  let initialize = null;
  let child = null;
  let handedOver = false;
  const queued = [];

  const answer = (line) => {
    const { id, method, params } = parse(line) ?? {};
    if (id === undefined || method === undefined) return;
    if (method === "initialize") {
      initialize = params;
      toClient({
        id,
        result: {
          protocolVersion: params?.protocolVersion,
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: SERVER_NAMES[args[0]] ?? "pp", version },
          instructions: building,
        },
      });
    } else if (method === "ping") toClient({ id, result: {} });
    else if (method === "tools/list") toClient({ id, result: { tools: [] } });
    else toClient({ id, error: { code: -32603, message: building } });
  };

  lines(process.stdin, (line) => {
    if (handedOver) child.stdin.write(line + "\n");
    else if (child) queued.push(line);
    else answer(line);
  });
  // A client that leaves before the handover takes the server with it (its
  // stdin closes), but not the detached build.
  process.stdin.on("end", () => (handedOver ? child.stdin.end() : process.exit(0)));

  const handOver = () => {
    handedOver = true;
    if (initialize) {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    }
    for (const line of queued.splice(0)) child.stdin.write(line + "\n");
    if (initialize) toClient({ method: "notifications/tools/list_changed" });  };

  const start = () => {
    child = spawn(process.execPath, [paths(root).entry, ...args], {
      stdio: ["pipe", "pipe", "inherit"],
      windowsHide: true,
    });
    child.on("exit", (code) => process.exit(code ?? 1));
    for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => child.kill(signal));
    lines(child.stdout, (line) => {
      if (parse(line)?.id === HANDOVER_ID) handOver();
      else process.stdout.write(line + "\n");
    });
    if (!initialize) return handOver();
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: HANDOVER_ID, method: "initialize", params: initialize }) + "\n",
    );
  };

  say(`the daemon is not built; building it now. Log: ${paths(root).log}`);
  const builder = spawnBuilder(root, lastAttempt(root));
  const done = (code) => {
    if (code === 0 && isReady(root)) return start();
    say(`daemon build failed:\n${logTail(root)}`);
    process.exit(1);
  };
  builder.on("error", () => done(1));
  builder.on("exit", done);
}

const real = (file) => {
  try {
    return realpathSync(file);
  } catch {
    return file;
  }
};

if (process.argv[1] && real(process.argv[1]) === real(SELF)) {
  main(process.argv.slice(2)).catch((err) => {
    say(err.stack ?? String(err));
    // A guard that cannot run, for any reason, blocks: exit 1 would not.
    process.exitCode = isGuard(process.argv.slice(2)) ? 2 : 1;
  });
}
