/**
 * ensure-daemon.unit.mjs (pair-programmer#119)
 *
 * The build-on-first-start launcher, run as the plugin runs it: a copy of
 * scripts/ensure-daemon.mjs in a temp plugin root, with a fake `npm` on PATH.
 *
 * ANTI-STALL: every child is node or the fake npm, with a timeout. No network.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const LAUNCHER = join(ROOT, "scripts", "ensure-daemon.mjs");
const { buildKey, isLocked, isReady, paths, tryLock } =await import(pathToFileURL(LAUNCHER).href);

const scratch = mkdtempSync(join(tmpdir(), "pp-ensure-daemon-"));
const builtRoots = [];
after(async () => {
  // Detached builders may outlive their hook; let them finish before removal.
  for (const root of builtRoots) await until(() => !existsSync(paths(root).log) || !isLocked(root)).catch(() => {});
  rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

// The stand-in daemon: prints its argv, and as an MCP server lists one tool
// named after its command, refusing to before it has been initialized.
const ENTRY = `
const args = process.argv.slice(2);
process.stdout.write("daemon " + args.join(" ") + "\\n");
let initialized = false;
let buffer = "";
if (args[0].startsWith("mcp")) process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let nl; (nl = buffer.indexOf("\\n")) >= 0; buffer = buffer.slice(nl + 1)) {
    const { id, method } = JSON.parse(buffer.slice(0, nl));
    if (method === "notifications/initialized") initialized = true;
    if (id === undefined) continue;
    const tools = initialized ? [{ name: args[0] }] : [];
    const result = method === "tools/list" ? { tools } : { serverInfo: { name: "real" } };
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
  }
});
`;

// Logs each call; `ci` makes node_modules, `run build` writes dist. FAKE_MS
// slows `ci` and FAKE_FAIL fails it.
const FAKE_NPM = `
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") process.exit(0);
appendFileSync(process.env.FAKE_LOG, args[0] + "\\n");
if (args[0] === "ci") {
  await new Promise((r) => setTimeout(r, Number(process.env.FAKE_MS ?? 0)));
  if (process.env.FAKE_FAIL) process.exit(1);
  mkdirSync("node_modules", { recursive: true });
} else {
  mkdirSync("dist", { recursive: true });
  writeFileSync("dist/index.js", ${JSON.stringify(ENTRY)});
}
`;

const bin = join(scratch, "bin");
mkdirSync(bin);
writeFileSync(join(bin, "fake-npm.mjs"), FAKE_NPM);
writeFileSync(join(bin, "npm.cmd"), `@"${process.execPath}" "%~dp0fake-npm.mjs" %*\r\n`);
writeFileSync(join(bin, "npm"), `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/fake-npm.mjs" "$@"\n`);
chmodSync(join(bin, "npm"), 0o755);

let seq = 0;
/** A temp plugin root. `built` adds dist and node_modules, as a dev checkout has. */
function plugin({ built = false } = {}) {
  const root = join(scratch, `p${++seq}`);
  const p = paths(root);
  mkdirSync(join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, ".claude-plugin"), { recursive: true });
  mkdirSync(p.daemon, { recursive: true });
  copyFileSync(LAUNCHER, join(root, "scripts", "ensure-daemon.mjs"));
  writeFileSync(join(root, ".claude-plugin", "plugin.json"), '{"version":"1.0.0"}');
  writeFileSync(join(p.daemon, "package.json"), '{"type":"module"}');
  writeFileSync(join(p.daemon, "package-lock.json"), "{}");
  if (built) {
    mkdirSync(dirname(p.entry), { recursive: true });
    mkdirSync(p.modules);
    writeFileSync(p.entry, ENTRY);
  }
  builtRoots.push(root);
  return root;
}

function envWith(pathDirs, extra = {}) {
  // The operator's own guard settings must not change what is tested.
  const drop = ["PATH", "PP_UNBUILT_GUARDS", "PP_GUARD_WAIT_MS"];
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !drop.includes(k.toUpperCase())));
  return { ...env, PATH: pathDirs.join(delimiter), ...extra };
}
const fakeEnv = (root, extra) =>
  envWith([bin, ...(process.env.PATH ?? process.env.Path ?? "").split(delimiter)], {
    FAKE_LOG: join(root, "npm-calls.log"),
    ...extra,
  });
const launch = (root, args, env = fakeEnv(root)) =>
  spawnSync(process.execPath, [join(root, "scripts", "ensure-daemon.mjs"), ...args], {
    env,
    encoding: "utf8",
    timeout: 60_000,
  });
const calls = (root) => {
  const log = join(root, "npm-calls.log");
  return existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
};
async function until(condition, ms = 30_000) {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** An MCP client on the launcher's stdio, which stays open until `close`. */
function client(root, command, env = fakeEnv(root)) {
  const child = spawn(process.execPath, [join(root, "scripts", "ensure-daemon.mjs"), command], {
    env,
    timeout: 60_000,
  });
  const received = [];
  let stdout = "";
  let stderr = "";
  let id = 0;
  child.stderr.on("data", (d) => (stderr += d));
  child.stdout.on("data", (d) => {
    stdout += d;
    for (let nl; (nl = stdout.indexOf("\n")) >= 0; stdout = stdout.slice(nl + 1)) {
      const line = stdout.slice(0, nl);
      if (line.startsWith("{")) received.push(JSON.parse(line));
    }
  });
  const send = (message) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  const exit = new Promise((done) => child.on("close", done));
  return {
    received,
    exit,
    stderr: () => stderr,
    notify: (method) => send({ method }),
    async request(method, params) {
      const mine = ++id;
      send({ id: mine, method, params });
      await until(() => received.some((m) => m.id === mine));
      return received.find((m) => m.id === mine);
    },
    close() {
      child.stdin.end();
      return exit;
    },
  };
}
/** Runs the launcher until it exits by itself, without closing its stdin. */
async function failing(root, env) {
  const c = client(root, "mcp", env);
  return { status: await c.exit, stderr: c.stderr(), received: c.received };
}

test("a missing dist triggers the build; the handshake does not wait for it", async () => {
  const root = plugin();
  const c = client(root, "mcp", fakeEnv(root, { FAKE_MS: "3000" }));
  const started = Date.now();
  const init = await c.request("initialize", { protocolVersion: "2025-06-18" });
  assert.ok(Date.now() - started < 2500, "answered before the 3 s build could finish");
  assert.equal(init.result.protocolVersion, "2025-06-18");
  assert.equal(init.result.serverInfo.name, "pp_harness");
  c.notify("notifications/initialized");
  assert.deepStrictEqual((await c.request("tools/list")).result.tools, []);
  assert.match((await c.request("tools/call", { name: "x" })).error.message, /still building/);

  await until(() => c.received.some((m) => m.method === "notifications/tools/list_changed"));
  assert.deepStrictEqual((await c.request("tools/list")).result.tools, [{ name: "mcp" }]);
  assert.equal(c.received.filter((m) => m.result?.serverInfo).length, 1, "the replayed initialize is not echoed");
  assert.equal(await c.close(), 0);
  assert.deepStrictEqual(calls(root), ["ci", "run"]);
});

test("a present dist skips the build (development checkout, no stamp)", () => {
  const root = plugin({ built: true });
  const out = launch(root, ["mcp-agy"]);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout, "daemon mcp-agy\n");
  assert.deepStrictEqual(calls(root), []);
  assert.equal(existsSync(paths(root).stamp), false);
});

test("a second start does not rebuild; a new lockfile or version does", () => {
  const root = plugin();
  launch(root, ["--build"]);
  launch(root, ["--build"]);
  assert.equal(calls(root).length, 2);
  writeFileSync(join(paths(root).daemon, "package-lock.json"), '{"changed":1}');
  launch(root, ["--build"]);
  assert.equal(calls(root).length, 4);
  writeFileSync(join(root, ".claude-plugin", "plugin.json"), '{"version":"1.0.1"}');
  launch(root, ["--build"]);
  assert.equal(calls(root).length, 6);
});

test("an interrupted build is not ready, though dist and node_modules exist", () => {
  const root = plugin({ built: true });
  writeFileSync(paths(root).stamp, JSON.stringify({ state: "building", key: buildKey(root), at: Date.now() }));
  assert.equal(isReady(root), false);
});

test("the lock prevents a double build", async () => {
  const root = plugin();
  const env = fakeEnv(root, { FAKE_MS: "1500" });
  const codes = await Promise.all(
    [1, 2, 3].map(
      () =>
        new Promise((done) => {
          spawn(process.execPath, [join(root, "scripts", "ensure-daemon.mjs"), "--build"], { env, stdio: "ignore" })
            .on("exit", done);
        }),
    ),
  );
  assert.deepStrictEqual(codes, [0, 0, 0]);
  assert.deepStrictEqual(calls(root), ["ci", "run"]);
});

const deadPid = () => spawnSync(process.execPath, ["-e", ""], { timeout: 30_000 }).pid;
/** Writes lock generation `gen` as owned by `owner`. */
function lockedBy(root, gen, owner) {
  mkdirSync(paths(root).lock, { recursive: true });
  writeFileSync(join(paths(root).lock, String(gen)), JSON.stringify({ token: "x", at: Date.now(), ...owner }));
}

test("a held lock is refused; released, dead and over-age locks are taken over", () => {
  const root = plugin();
  const first = tryLock(root);
  assert.equal(first.gen, 1);
  assert.equal(tryLock(root), null);
  first();
  assert.equal(isLocked(root), false);
  lockedBy(root, 2, { pid: deadPid() });
  assert.equal(tryLock(root).gen, 3);
  lockedBy(root, 3, { pid: process.pid, at: Date.now() - 46 * 60_000 });
  const successor = tryLock(root);
  assert.equal(successor.gen, 4);
  first();
  assert.equal(isLocked(root), true, "a superseded owner's release leaves the new lock held");
  successor();
});

// Each contender waits for the "go" file, tries once, reports the generation it
// got (0 for none) and stays alive, so the winner's lock stays live.
const CONTENDER = join(scratch, "contender.mjs");
writeFileSync(
  CONTENDER,
  `
import { existsSync } from "node:fs";
const { tryLock } = await import(${JSON.stringify(pathToFileURL(LAUNCHER).href)});
const [root, go] = process.argv.slice(2);
process.stdout.write("ready\\n");
while (!existsSync(go));
process.stdout.write((tryLock(root)?.gen ?? 0) + "\\n");
process.stdin.resume();
`,
);

async function contend(root, count) {
  const go = join(root, "go");
  rmSync(go, { force: true });
  const children = Array.from({ length: count }, () => {
    const child = spawn(process.execPath, [CONTENDER, root, go], { timeout: 60_000 });
    child.out = "";
    child.stdout.on("data", (d) => (child.out += d));
    return child;
  });
  await until(() => children.every((c) => c.out.startsWith("ready")));
  writeFileSync(go, "");
  await until(() => children.every((c) => c.out.split("\n").length > 2));
  const won = children.map((c) => Number(c.out.split("\n")[1])).filter(Boolean);
  await Promise.all(children.map((c) => new Promise((done) => (c.on("close", done), c.stdin.end()))));
  return won;
}

test("concurrent contenders: one owner of a free lock, one successor of a stale one", async () => {
  for (let round = 0; round < 3; round++) {
    const free = plugin();
    assert.deepStrictEqual(await contend(free, 6), [1], `free, round ${round}`);
    // The winner has exited, so its lock is stale now.
    assert.deepStrictEqual(await contend(free, 6), [2], `stale, round ${round}`);
  }
});

test("a failure is retried by a later start, not by those that were waiting on it", () => {
  const root = plugin();
  const fail = fakeEnv(root, { FAKE_FAIL: "1" });
  assert.equal(launch(root, ["--build", "--after=0"], fail).status, 1);
  assert.equal(launch(root, ["--build", "--after=0"], fail).status, 1);
  assert.deepStrictEqual(calls(root), ["ci"], "a sibling that started before the failure does not repeat it");
  assert.equal(launch(root, ["--build"], fail).status, 1);
  assert.deepStrictEqual(calls(root), ["ci", "ci"], "a new start does retry");
});

test("three servers started together run one failing build", async () => {
  const root = plugin();
  const env = fakeEnv(root, { FAKE_FAIL: "1", FAKE_MS: "2000" });
  const servers = ["mcp", "mcp-codex", "mcp-agy"].map((command) => client(root, command, env));
  assert.deepStrictEqual(await Promise.all(servers.map((s) => s.exit)), [1, 1, 1]);
  assert.deepStrictEqual(calls(root), ["ci"]);
});

test("a missing npm is a clear error and a non-zero exit", async () => {
  const root = plugin();
  const empty = join(scratch, "empty");
  mkdirSync(empty, { recursive: true });
  const out = await failing(root, envWith([empty]));
  assert.equal(out.status, 1);
  assert.match(out.stderr, /npm was not found on PATH/);
  assert.deepStrictEqual(out.received, []);
});

test("a failed build is reported, is not ready, and releases the lock", async () => {
  const root = plugin();
  const out = await failing(root, fakeEnv(root, { FAKE_FAIL: "1" }));
  assert.equal(out.status, 1);
  assert.match(out.stderr, /`npm ci` failed/);
  assert.equal(isReady(root), false);
  assert.equal(isLocked(root), false);
});

// Every command hook the plugin wires, as [event, name].
const COMMAND_HOOKS = Object.entries(JSON.parse(readFileSync(join(ROOT, "hooks", "hooks.json"), "utf8")).hooks)
  .flatMap(([event, groups]) =>
    groups.flatMap((g) => g.hooks)
      .filter((h) => h.type === "command")
      .map((h) => [event, h.command.split(" ").at(-1)]));
const GUARDS = COMMAND_HOOKS.filter(([event]) => event === "PreToolUse");
const LIFECYCLE = COMMAND_HOOKS.filter(([event]) => event !== "PreToolUse");

test("the guards under test include the security ones", () => {
  const names = GUARDS.map(([, name]) => name);
  for (const name of ["block-destructive-shell", "enforce-no-secrets", "enforce-sandbox-policy"]) {
    assert.ok(names.includes(name), name);
  }
  assert.equal(GUARDS.length, 7);
});

test("every guard blocks (exit 2) while the daemon is still building", async () => {
  const root = plugin();
  const env = fakeEnv(root, { FAKE_MS: "20000", PP_GUARD_WAIT_MS: "1" });
  for (const [event, name] of GUARDS) {
    const out = launch(root, ["hook", event, name], env);
    assert.equal(out.status, 2, `${name}: ${out.stderr}`);
    assert.equal(out.stdout, "", name);
    assert.match(out.stderr, new RegExp(`BLOCKED by ${name}: the daemon is still building`));
    assert.match(out.stderr, /ensure-daemon\.mjs" --build.*\/mcp.*claude plugin disable pp.*PP_UNBUILT_GUARDS=allow/);
    assert.ok(out.stderr.includes(paths(root).log), name);
  }
  await until(() => isReady(root), 60_000);
});

test("every guard blocks (exit 2) after a failed build, without rebuilding in the cooldown", () => {
  const root = plugin();
  launch(root, ["--build"], fakeEnv(root, { FAKE_FAIL: "1" }));
  for (const [event, name] of GUARDS) {
    const out = launch(root, ["hook", event, name]);
    assert.equal(out.status, 2, `${name}: ${out.stderr}`);
    assert.match(out.stderr, /the daemon build FAILED/);
  }
  assert.deepStrictEqual(calls(root), ["ci"]);
});

test("a guard waits for a running build and then runs the real guard", () => {
  const root = plugin();
  const out = launch(root, ["hook", "PreToolUse", "block-destructive-shell"], fakeEnv(root, { FAKE_MS: "2000" }));
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout, "daemon hook PreToolUse block-destructive-shell\n");
});

test("PP_GUARD_WAIT_MS=0 means no wait, not the default", () => {
  const root = plugin();
  const env = fakeEnv(root, { FAKE_MS: "2000", PP_GUARD_WAIT_MS: "0" });
  const out = launch(root, ["hook", "PreToolUse", "block-destructive-shell"], env);
  assert.equal(out.status, 2, out.stderr);
  assert.match(out.stderr, /still building/);
});

test("a guard that crashes while unbuilt blocks too", () => {
  const root = plugin();
  // A file where the lock directory goes: taking or reading the lock throws.
  writeFileSync(paths(root).lock, "");
  const out = launch(root, ["hook", "PreToolUse", "enforce-no-secrets"]);
  assert.equal(out.status, 2, out.stderr);
});

test("lifecycle and advisory hooks exit 0 while building and after a failure", async () => {
  const building = plugin();
  const failed = plugin();
  launch(failed, ["--build"], fakeEnv(failed, { FAKE_FAIL: "1" }));
  const env = fakeEnv(building, { FAKE_MS: "8000" });
  for (const [root, hookEnv] of [[building, env], [failed, fakeEnv(failed)]]) {
    for (const [event, name] of LIFECYCLE) {
      const out = launch(root, ["hook", event, name], hookEnv);
      assert.equal(out.status, 0, `${name}: ${out.stderr}`);
      if (name === "daemon-up") assert.match(JSON.parse(out.stdout).systemMessage, /guards BLOCK/);
      else assert.equal(out.stdout, "", name);
    }
  }
  assert.deepStrictEqual(calls(failed), ["ci"]);
  await until(() => isReady(building), 60_000);
});

test("PP_UNBUILT_GUARDS=allow lets a guarded call through; other values do not", () => {
  const root = plugin();
  launch(root, ["--build"], fakeEnv(root, { FAKE_FAIL: "1" }));
  const run = (value) =>
    launch(root, ["hook", "PreToolUse", "block-destructive-shell"], fakeEnv(root, { PP_UNBUILT_GUARDS: value }));
  const allowed = run("allow");
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.match(JSON.parse(allowed.stdout).systemMessage, /SKIPPED.*PP_UNBUILT_GUARDS=allow/);
  for (const value of ["", "1", "true", "ALLOW"]) assert.equal(run(value).status, 2, value);
});

test("every plugin command starts at a file that exists", () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, ".claude-plugin", "plugin.json"), "utf8"));
  const hooks = JSON.parse(readFileSync(join(ROOT, "hooks", "hooks.json"), "utf8")).hooks;
  const scripts = [
    ...Object.values(manifest.mcpServers).map((s) => s.args[0]),
    ...Object.values(hooks).flat().flatMap((g) => g.hooks)
      .filter((h) => h.type === "command").map((h) => /"([^"]+)"/.exec(h.command)[1]),
  ];
  assert.equal(scripts.length, 24);
  for (const script of scripts) assert.equal(script, "${CLAUDE_PLUGIN_ROOT}/scripts/ensure-daemon.mjs");
  assert.ok(existsSync(LAUNCHER));
});
