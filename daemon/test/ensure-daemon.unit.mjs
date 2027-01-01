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
import { spawnSync } from "node:child_process";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const LAUNCHER = join(ROOT, "scripts", "ensure-daemon.mjs");
const { buildKey, isReady, paths, tryLock } = await import(pathToFileURL(LAUNCHER).href);

const scratch = mkdtempSync(join(tmpdir(), "pp-ensure-daemon-"));
const builtRoots = [];
after(async () => {
  // Detached builders may outlive their hook; let them finish before removal.
  for (const root of builtRoots) await until(() => !existsSync(paths(root).lock));
  rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const ENTRY = 'process.stdout.write(`daemon ${process.argv.slice(2).join(" ")}\\n`);\n';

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
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== "PATH"));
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

test("a missing dist triggers the build, then serves", () => {
  const root = plugin();
  const out = launch(root, ["mcp"]);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stdout, "daemon mcp\n", "stdout carries only the daemon's output");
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
  launch(root, ["mcp"]);
  launch(root, ["mcp"]);
  assert.equal(calls(root).length, 2);
  writeFileSync(join(paths(root).daemon, "package-lock.json"), '{"changed":1}');
  launch(root, ["mcp"]);
  assert.equal(calls(root).length, 4);
  writeFileSync(join(root, ".claude-plugin", "plugin.json"), '{"version":"1.0.1"}');
  launch(root, ["mcp"]);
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
  const { spawn } = await import("node:child_process");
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

test("a held lock is refused; a dead owner's lock is taken over", () => {
  const root = plugin();
  const release = tryLock(root);
  assert.ok(release);
  assert.equal(tryLock(root), null);
  release();
  const dead = spawnSync(process.execPath, ["-e", ""], { timeout: 30_000 }).pid;
  mkdirSync(paths(root).lock);
  writeFileSync(join(paths(root).lock, "owner.json"), JSON.stringify({ pid: dead, token: "x", at: Date.now() }));
  assert.equal(tryLock(root), null, "the first call clears the stale lock");
  const again = tryLock(root);
  assert.ok(again);
  again();
});

test("a missing npm is a clear error and a non-zero exit", () => {
  const root = plugin();
  const empty = join(scratch, "empty");
  mkdirSync(empty, { recursive: true });
  const out = launch(root, ["mcp"], envWith([empty]));
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /npm was not found on PATH/);
  assert.equal(out.stdout, "");
});

test("a failed build is reported, is not ready, and releases the lock", () => {
  const root = plugin();
  const out = launch(root, ["mcp"], fakeEnv(root, { FAKE_FAIL: "1" }));
  assert.equal(out.status, 1);
  assert.match(out.stderr, /`npm ci` failed/);
  assert.equal(isReady(root), false);
  assert.equal(existsSync(paths(root).lock), false);
});

test("a hook does not wait for the build: it says so, exits 0 and starts one", async () => {
  const root = plugin();
  const env = fakeEnv(root, { FAKE_MS: "4000" });
  const started = Date.now();
  const out = launch(root, ["hook", "PreToolUse", "block-destructive-shell"], env);
  assert.ok(Date.now() - started < 3500, "the hook returned before the 4 s build could finish");
  assert.equal(out.status, 0, out.stderr);
  assert.match(JSON.parse(out.stdout).systemMessage, /still building.*hooks are inactive/);
  await until(() => isReady(root));
  const ready = launch(root, ["hook", "SessionStart", "daemon-up"], env);
  assert.equal(ready.stdout, "daemon hook SessionStart daemon-up\n");
});

test("after a failed build a hook neither rebuilds nor blocks; other hooks stay quiet", () => {
  const root = plugin();
  launch(root, ["mcp"], fakeEnv(root, { FAKE_FAIL: "1" }));
  assert.deepStrictEqual(calls(root), ["ci"]);
  const guard = launch(root, ["hook", "PreToolUse", "enforce-no-secrets"]);
  assert.equal(guard.status, 0);
  assert.match(JSON.parse(guard.stdout).systemMessage, /build failed/);
  const stop = launch(root, ["hook", "Stop", "decision-log-required"]);
  assert.equal(stop.status, 0);
  assert.equal(stop.stdout, "");
  assert.equal(existsSync(paths(root).lock), false);
  assert.deepStrictEqual(calls(root), ["ci"]);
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
