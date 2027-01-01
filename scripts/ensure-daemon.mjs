#!/usr/bin/env node
// Builds the daemon on first start, then runs it (pair-programmer#119).
//
// A plugin install is a git clone: daemon/dist and daemon/node_modules are not
// in it. The plugin's MCP servers and command hooks start here instead of at
// daemon/dist/index.js. Node builtins only -- nothing is installed yet.
//
//   node ensure-daemon.mjs mcp | mcp-codex | mcp-agy   serve; tools appear once built
//   node ensure-daemon.mjs hook <event> <name>         never wait; skip if unbuilt
//   node ensure-daemon.mjs --build [--since=<ms>]      build now (what the above spawn)
//
// The build runs in the plugin root, which Claude Code copies per version
// (https://code.claude.com/docs/en/plugins/loading, "Find plugins on disk"), so
// dist keeps resolving the repo files beside it. It runs in a detached process:
// the build must outlive the server or hook that started it.

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync,
  renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const NODE_FLOOR = 22; // better-sqlite3's own floor
const STEP_TIMEOUT_MS = 10 * 60_000;
const LOCK_MAX_AGE_MS = 30 * 60_000;
const OWNERLESS_LOCK_MS = 30_000;
const FAILURE_COOLDOWN_MS = 15 * 60_000;
const POLL_MS = 250;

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

function failedSince(root, since) {
  const stamp = readJson(paths(root).stamp);
  return stamp?.state === "failed" && stamp.key === buildKey(root) && stamp.at >= since;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

const ownerOf = (dir) => readJson(join(dir, "owner.json"));

function isStale(dir) {
  const owner = ownerOf(dir);
  if (owner) return !isAlive(owner.pid) || Date.now() - owner.at > LOCK_MAX_AGE_MS;
  try {
    return Date.now() - statSync(dir).mtimeMs > OWNERLESS_LOCK_MS;
  } catch {
    return false;
  }
}

export function isLocked(root) {
  const { lock } = paths(root);
  return existsSync(lock) && !isStale(lock);
}

/** A release function, or null while a live builder holds the lock. */
export function tryLock(root) {
  const { lock } = paths(root);
  const token = randomUUID();
  try {
    mkdirSync(lock);
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
    const judged = ownerOf(lock)?.token;
    if (isStale(lock)) {
      // rename is atomic, so one contender removes the stale lock.
      const grave = `${lock}.${token}`;
      try {
        renameSync(lock, grave);
        // Not the lock judged stale: a new owner slipped in, give it back.
        if (ownerOf(grave)?.token !== judged) renameSync(grave, lock);
        else rmSync(grave, { recursive: true, force: true });
      } catch {
        // another contender got there first
      }
    }
    return null;
  }
  writeFileSync(join(lock, "owner.json"), JSON.stringify({ pid: process.pid, token, at: Date.now() }));
  return () => {
    if (ownerOf(lock)?.token === token) rmSync(lock, { recursive: true, force: true });
  };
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

/** Build unless already built. Returns the exit code. */
export async function build(root, { since = Date.now() } = {}) {
  const p = paths(root);
  let release;
  for (;;) {
    if (isReady(root)) return 0;
    // Whoever we queued behind has just failed; do not repeat it.
    if (failedSince(root, since)) return 1;
    release = tryLock(root);
    if (release) break;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  try {
    if (isReady(root)) return 0;
    const key = buildKey(root);
    const record = (state) => writeFileSync(p.stamp, JSON.stringify({ state, key, at: Date.now() }));
    const fail = (why) => {
      record("failed");
      say(why);
      return 1;
    };
    record("building");
    if (Number(process.versions.node.split(".")[0]) < NODE_FLOOR) {
      return fail(`Node ${process.versions.node} is too old; install Node 26 or later.`);
    }
    if ((await run("npm --version", p.daemon)) !== 0) {
      return fail("npm was not found on PATH (or does not run). Install Node 26 or later, which includes npm.");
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
function spawnBuilder(root, since) {
  const fd = openSync(paths(root).log, "a");
  try {
    return spawn(process.execPath, [SELF, "--build", `--since=${since}`], {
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

function hookNotReady(root, event, name) {
  const since = Date.now();
  const failed = failedSince(root, since - FAILURE_COOLDOWN_MS);
  if (!failed && !isLocked(root)) spawnBuilder(root, since).unref();
  const message = failed
    ? `pp: the daemon build failed, so pp hooks are inactive. See ${paths(root).log}; reconnect a pp server in /mcp to retry.`
    : `pp: the daemon is still building, so pp hooks are inactive until it finishes. Log: ${paths(root).log}`;
  say(message.slice(4));
  // One visible notice per session start, and one wherever a guard is skipped.
  if (name === "daemon-up" || event === "PreToolUse") {
    process.stdout.write(JSON.stringify({ systemMessage: message }) + "\n");
  }
}

async function main(args) {
  const root = resolve(dirname(SELF), "..");
  const [command] = args;
  if (command === "--build") {
    const since = Number(args.find((a) => a.startsWith("--since="))?.slice(8)) || Date.now();
    process.exitCode = await build(root, { since });
    return;
  }
  if (isReady(root)) return serve(args);
  if (command === "hook") {
    // Exit 0 always: an unbuilt daemon must not block the session.
    try {
      hookNotReady(root, args[1], args[2]);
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
  const builder = spawnBuilder(root, Date.now());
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
    process.exitCode = 1;
  });
}
