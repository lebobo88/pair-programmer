/**
 * cli-runner-timeout-tree-kill.unit.mjs
 *
 * D3 (lebobo88/pair-programmer#77): a timed-out vendor CLI call must end the
 * WHOLE process tree it started, resolve promptly even when a descendant holds
 * the inherited stdout pipe open, record a NON-ZERO exit, and not be retried.
 *
 * Every fake CLI is a plain node script (spawned through process.execPath, a
 * Windows `.cmd` shim, or a `codex` / `agy` shim on PATH). No real codex, no
 * network. Only processes this file started are ever killed.
 *
 * Load (pair-programmer#120): timeout_ms starts when the CLI is spawned, and a
 * loaded Windows host has taken 7 s to boot a fake. A case that needs the fake
 * up (or gone) before the timer fires states that premise and repeats with a
 * longer timeout_ms until it holds (see untilPremise); the assertions are only
 * made on an attempt where it did. Wall-clock bounds are "timeout_ms plus
 * SLACK_MS": they separate "resolves" from "hangs", not fast from slow.
 *
 * Cleanup matters as much: a live fake keeps this file's process alive, and no
 * per-test timeout frees it. Hence the sweep in after().
 *
 * Run: node --test test/cli-runner-timeout-tree-kill.unit.mjs
 */
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join, delimiter, basename } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, statSync, chmodSync } from "node:fs";
import { spawn, execFileSync } from "node:child_process";
import test, { after } from "node:test";
import assert from "node:assert/strict";

const SUITE_DIR = mkdtempSync(join(tmpdir(), "pp-cli-tree-kill-"));
mkdirSync(join(SUITE_DIR, ".pair-programmer"), { recursive: true });
process.env.PP_HOME = SUITE_DIR;
process.env.EIGHTS_SKIP_AUDIT_CHECK = "1";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DIST = join(__dirname, "..", "dist");
const cliRunner = await import(pathToFileURL(join(DIST, "mcp", "cli-runner.js")).href);
const { runCliWithRetry, trackedExeca, POST_KILL_SETTLE_MS } = cliRunner;
const { codexCritique } = await import(pathToFileURL(join(DIST, "mcp", "codex-server.js")).href);
const { agyCritique } = await import(pathToFileURL(join(DIST, "mcp", "antigravity-server.js")).href);

const IS_WIN = process.platform === "win32";
const HARD = { timeout: 300_000 };
const TIMEOUTS_MS = [1500, 6_000, 20_000, 60_000];
/** For cases where the timer must NOT fire: far above any node start. */
const NEVER_MS = 120_000;
const SLACK_MS = 30_000;

// ── process bookkeeping ────────────────────────────────────────────────────
const ownedPids = new Set();
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
function killTreeIfAlive(pid) {
  if (!alive(pid)) return;
  try {
    if (IS_WIN) execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    else process.kill(pid, "SIGKILL");
  } catch { /* already gone */ }
}

async function waitDead(pid, ms = SLACK_MS) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !alive(pid);
}

function readPids(pidFile) {
  const p = JSON.parse(readFileSync(pidFile, "utf8"));
  for (const v of Object.values(p)) ownedPids.add(v);
  return p;
}

// ── fake CLIs ──────────────────────────────────────────────────────────────
const FAKE_DIR = mkdtempSync(join(tmpdir(), "pp-cli-tree-kill-fakes-"));

/**
 * Kill every process whose command line names this run's unique fakes dir. This
 * reaches the ones no pid was recorded for: a fake that booted after its case
 * gave up, or a shim's node that started while taskkill was walking the tree.
 */
function sweepFakes() {
  const mark = basename(FAKE_DIR);
  try {
    if (IS_WIN) {
      execFileSync("powershell", ["-NoProfile", "-Command",
        `Get-CimInstance Win32_Process -Filter "Name='node.exe' OR Name='cmd.exe'" | ` +
        `Where-Object { $_.CommandLine -like '*${mark}*' } | ` +
        `ForEach-Object { & taskkill /PID $_.ProcessId /T /F }`,
      ], { stdio: "ignore", windowsHide: true, timeout: 60_000 });
    } else {
      execFileSync("pkill", ["-KILL", "-f", mark], { stdio: "ignore" });
    }
  } catch { /* nothing matched */ }
}

after(() => {
  for (const pid of ownedPids) killTreeIfAlive(pid);
  sweepFakes();
});

function script(name, body) {
  const p = join(FAKE_DIR, name);
  writeFileSync(p, body, "utf8");
  return p;
}
const SPAWN_GRANDCHILD = `
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: false, stdio: "inherit", windowsHide: true });
fs.writeFileSync(process.env.PP_TEST_PIDFILE, JSON.stringify({ parent: process.pid, grandchild: gc.pid }));
`;
// parent spawns a grandchild (stdio inherited) then idles forever
const WITH_GRANDCHILD = script("with-grandchild.cjs", SPAWN_GRANDCHILD + "setInterval(() => {}, 1000);\n");
// parent spawns a grandchild then exits 0 at once (grandchild keeps the pipes).
// detached: on Windows libuv kills a non-detached child when its parent exits,
// and then nothing holds the pipes and the timer never fires.
const ORPHANING = script("orphaning.cjs",
  SPAWN_GRANDCHILD.replace("detached: false", "detached: true") + "gc.unref();\nsetTimeout(() => process.exit(0), 100);\n");
// hangs, no descendants
const HANG = script("hang.cjs",
  `require("node:fs").writeFileSync(process.env.PP_TEST_PIDFILE, JSON.stringify({ parent: process.pid }));\nsetInterval(() => {}, 1000);\n`);
// exits 0 after a short sleep
const OK_SLOW = script("ok-slow.cjs", `setTimeout(() => { process.stdout.write("done\\n"); process.exit(0); }, 400);\n`);
const OK_FAST = script("ok-fast.cjs", `process.stdout.write("done\\n"); process.exit(0);\n`);

const VERDICT = {
  outcome: "revise",
  critique_md: "The retry path swallows errors; see the cited line.",
  findings_provenance: [
    { id: "F1", file: "src/a.ts", line: 12, quoted_text: "catch (e) { }", claim: "empty catch swallows errors" },
  ],
  score_entries: [
    { dimension: "correctness", score: 0.4 },
    { dimension: "clarity", score: 0.8 },
  ],
};
// valid verdict with the final `}` removed, whitespace appended, then hang with a grandchild
const TRUNCATED_VERDICT_THEN_HANG = script("verdict-then-hang.cjs",
  `const line = JSON.stringify({ type: "item.completed", item: { text: ${JSON.stringify(JSON.stringify(VERDICT).slice(0, -1) + " \n".repeat(512))} } });\n` +
  `process.stdout.write(line + "\\n");\n` + SPAWN_GRANDCHILD + "setInterval(() => {}, 1000);\n");

// A `.cmd` shim (Windows) / sh shim (POSIX) that runs a fake with the node binary.
function shimFor(dir, name, scriptPath) {
  mkdirSync(dir, { recursive: true });
  if (IS_WIN) {
    const p = join(dir, `${name}.cmd`);
    writeFileSync(p, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, "utf8");
    return p;
  }
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, "utf8");
  chmodSync(p, 0o755);
  return p;
}

function makeProject() {
  const dir = mkdtempSync(join(tmpdir(), "pp-cli-tree-kill-proj-"));
  mkdirSync(join(dir, ".harness"), { recursive: true });
  return dir;
}
function freshPidFile() {
  const f = join(mkdtempSync(join(tmpdir(), "pp-cli-tree-kill-pid-")), "pids.json");
  process.env.PP_TEST_PIDFILE = f;
  return f;
}
function timeoutEvidence(run) {
  const last = run.attempts[run.attempts.length - 1];
  return /timeout/i.test(run.stderr) || /timeout/i.test(last.stderr_tail) || last.timed_out === true;
}

/** The fake had written its pids before a timer armed at `startMs` could fire. */
function readyBefore(pidFile, startMs, timeoutMs) {
  return existsSync(pidFile) && statSync(pidFile).mtimeMs <= startMs + timeoutMs;
}

/**
 * Run `attempt(timeoutMs)` with growing timeouts until it reports that its
 * premise held, and return that attempt. Never passes without one.
 */
async function untilPremise(label, attempt) {
  for (const timeoutMs of TIMEOUTS_MS) {
    const r = await attempt(timeoutMs);
    if (r.premise) return r;
    sweepFakes();
  }
  assert.fail(`${label}: the premise never held, even with timeout_ms=${TIMEOUTS_MS.at(-1)}`);
}

async function runFake(scriptPath, extra) {
  const pidFile = freshPidFile();
  const cwd = makeProject();
  const t0 = Date.now();
  const run = await runCliWithRetry({ bin: process.execPath, cliArgs: [scriptPath], cwd, vendor: "codex", ...extra });
  return { run, wall: Date.now() - t0, pidFile, t0 };
}

// ── (1) process-tree kill, plain node and .cmd shim ────────────────────────
async function assertTreeKilled(label, bin, cliArgs) {
  const { run, wall, pidFile, timeoutMs } = await untilPremise(label, async (timeoutMs) => {
    const pidFile = freshPidFile();
    const cwd = makeProject();
    const t0 = Date.now();
    const run = await runCliWithRetry({ bin, cliArgs, cwd, vendor: "codex", timeout_ms: timeoutMs });
    assert.equal(run.attempts.length, 1, `${label}: attempts (not retried)`);
    return { run, wall: Date.now() - t0, pidFile, timeoutMs, premise: readyBefore(pidFile, t0, timeoutMs) };
  });
  assert.ok(wall < timeoutMs + SLACK_MS, `${label}: resolved in ${wall} ms`);
  const pids = readPids(pidFile);
  assert.ok(await waitDead(pids.grandchild), `${label}: grandchild ${pids.grandchild} still alive`);
  assert.ok(await waitDead(pids.parent), `${label}: direct child ${pids.parent} still alive`);
  assert.notEqual(run.exit_code, 0, `${label}: exit_code`);
  assert.equal(run.attempts[0].timed_out, true, `${label}: timed_out`);
  assert.ok(timeoutEvidence(run), `${label}: timeout evidence`);
}

test("timeout kills the grandchild and the direct child and resolves promptly (plain node)", HARD, async () => {
  await assertTreeKilled("node", process.execPath, [WITH_GRANDCHILD]);
});

test("timeout through a .cmd/sh shim also kills the tree and resolves promptly", HARD, async () => {
  await assertTreeKilled("shim", shimFor(join(FAKE_DIR, "shim-bin"), "shimmed", WITH_GRANDCHILD), []);
});

// ── (2) a process the call did not start is untouched ──────────────────────
test("a sibling process the call did not start survives the timeout", HARD, async () => {
  const sibling = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
  ownedPids.add(sibling.pid);
  try {
    await untilPremise("sibling", async (timeoutMs) => {
      const { pidFile, t0 } = await runFake(WITH_GRANDCHILD, { timeout_ms: timeoutMs });
      return { premise: readyBefore(pidFile, t0, timeoutMs) };
    });
    assert.ok(alive(sibling.pid), "sibling must still be alive after the timeout fired");
  } finally {
    killTreeIfAlive(sibling.pid);
  }
  assert.ok(await waitDead(sibling.pid), "sibling cleaned up");
});

// ── (3) no kill on the normal path ─────────────────────────────────────────
test("a CLI that exits 0 before timeout_ms returns 0 and no tree kill is issued", HARD, async () => {
  const kills = [];
  cliRunner._setTreeKillForTest((pid) => { kills.push(pid); });
  try {
    const { run } = await runFake(OK_SLOW, { timeout_ms: NEVER_MS });
    assert.equal(run.exit_code, 0);
    assert.equal(run.attempts.length, 1);
    assert.notEqual(run.attempts[0].timed_out, true);
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(kills, []);
  } finally {
    cliRunner._setTreeKillForTest(null);
  }
});

// ── (4) host addition 2: exit mapping, isolated from the 124 settle path ───
test("execa resolving after a signal-only timeout kill is still a non-zero exit (no tree kill, no settle deadline)", HARD, async () => {
  // The kill seam only signals the direct child, so execa ITSELF resolves with
  // exitCode undefined + a signal. Neither the tree kill nor the settle
  // deadline is involved: only the exitCode mapping can make this non-zero.
  // Premise: execa settled inside the settle window, i.e. it resolved by itself.
  let killedAt;
  let settledAt;
  cliRunner._setTreeKillForTest((_pid, child) => { killedAt = Date.now(); child.kill("SIGTERM"); });
  cliRunner._setChildSettleForTest((child) => child.then((r) => { settledAt = Date.now(); return r; }));
  try {
    const { run, pidFile } = await untilPremise("signal-only kill", async (timeoutMs) => {
      killedAt = settledAt = undefined;
      const r = await runFake(HANG, { timeout_ms: timeoutMs });
      const resolvedByExeca = settledAt !== undefined && settledAt - killedAt < POST_KILL_SETTLE_MS;
      return { ...r, premise: resolvedByExeca && readyBefore(r.pidFile, r.t0, timeoutMs) };
    });
    readPids(pidFile);
    assert.notEqual(run.exit_code, 0, "exit_code");
    assert.equal(run.attempts.length, 1, "not retried");
    assert.equal(run.attempts[0].timed_out, true);
    assert.notEqual(run.attempts[0].exit_code, 0);
  } finally {
    cliRunner._setTreeKillForTest(null);
    cliRunner._setChildSettleForTest(null);
  }
});

// ── (4b) critique round 2: race, rejection, settle deadline ────────────────
// Polls for a flag file and exits 0 as soon as it appears (the test's kill seam
// writes it, so the child exits 0 right after the timer fires, deterministically).
const EXIT0_ON_FLAG = script("exit0-on-flag.cjs",
  `const fs = require("node:fs");\n` +
  `fs.writeFileSync(process.env.PP_TEST_PIDFILE, JSON.stringify({ parent: process.pid }));\n` +
  `setInterval(() => { if (fs.existsSync(process.env.PP_TEST_FLAG)) process.exit(0); }, 20);\n`);

test("race: a child that exits 0 after the timer fired is still reported non-zero and timed out", HARD, async () => {
  let flag;
  let childExit;
  // the seam does NOT kill: it only lets the fake CLI exit 0 right after the timer
  cliRunner._setTreeKillForTest(() => { writeFileSync(flag, "1"); });
  cliRunner._setChildSettleForTest((child) => child.then((r) => { childExit = r.exitCode; return r; }));
  try {
    const { run, pidFile } = await untilPremise("exit-0 race", async (timeoutMs) => {
      flag = join(mkdtempSync(join(tmpdir(), "pp-cli-tree-kill-flag-")), "go");
      process.env.PP_TEST_FLAG = flag;
      childExit = undefined;
      const r = await runFake(EXIT0_ON_FLAG, { timeout_ms: timeoutMs });
      // the race under test really happened: execa delivered the child's own exit 0
      return { ...r, premise: childExit === 0 && readyBefore(r.pidFile, r.t0, timeoutMs) };
    });
    readPids(pidFile);
    assert.notEqual(run.exit_code, 0, "exit_code must not be 0 for a timed-out attempt");
    assert.equal(run.attempts[0].timed_out, true);
    assert.notEqual(run.attempts[0].exit_code, 0);
    assert.equal(run.attempts.length, 1, "not retried");
  } finally {
    cliRunner._setTreeKillForTest(null);
    cliRunner._setChildSettleForTest(null);
    delete process.env.PP_TEST_FLAG;
  }
});

test("rejection after the timeout keeps timed_out, a non-zero exit, and is not retried", HARD, async () => {
  // the real tree kill runs; then the child promise REJECTS (as if execa threw)
  let rejected;
  cliRunner._setChildSettleForTest((child) => child.then(() => {
    rejected = true;
    throw Object.assign(new Error("execa rejected"), { exitCode: 0, stdout: "", stderr: "" });
  }));
  try {
    const { run, wall, pidFile, timeoutMs } = await untilPremise("rejection", async (timeoutMs) => {
      rejected = false;
      const r = await runFake(HANG, { timeout_ms: timeoutMs });
      return { ...r, timeoutMs, premise: rejected && readyBefore(r.pidFile, r.t0, timeoutMs) };
    });
    const pids = readPids(pidFile);
    assert.ok(wall < timeoutMs + SLACK_MS, `resolved in ${wall} ms`);
    assert.equal(run.attempts[0].timed_out, true, "timed_out preserved across rejection");
    assert.notEqual(run.exit_code, 0);
    assert.equal(run.attempts.length, 1, "not retried");
    assert.ok(await waitDead(pids.parent));
  } finally {
    cliRunner._setChildSettleForTest(null);
  }
});

test("settle deadline: execa never settles after the kill -> bounded 124, streams destroyed, one attempt", HARD, async () => {
  // no kill at all, and the child promise stays pending forever
  const children = [];
  cliRunner._setTreeKillForTest(() => {});
  cliRunner._setChildSettleForTest((child) => { children.push(child); return new Promise(() => {}); });
  try {
    const { run, wall, timeoutMs } = await untilPremise("settle deadline", async (timeoutMs) => {
      const r = await runFake(WITH_GRANDCHILD, { timeout_ms: timeoutMs });
      const premise = readyBefore(r.pidFile, r.t0, timeoutMs);
      // nothing killed the fake: end it now, by handle, whether or not it has
      // written its pids yet
      if (!premise) killTreeIfAlive(children.at(-1).pid);
      return { ...r, timeoutMs, premise };
    });
    assert.ok(wall >= timeoutMs, `resolved too early (${wall} ms)`);
    assert.ok(wall < timeoutMs + POST_KILL_SETTLE_MS + SLACK_MS, `not bounded: ${wall} ms`);
    assert.equal(run.exit_code, 124);
    assert.equal(run.attempts.length, 1);
    assert.equal(run.attempts[0].timed_out, true);
    assert.equal(run.attempts[0].exit_code, 124);
    assert.ok(timeoutEvidence(run));
    // the child was never killed, so only our code can have destroyed these
    assert.equal(children.at(-1).stdout.destroyed, true, "stdout destroyed");
    assert.equal(children.at(-1).stderr.destroyed, true, "stderr destroyed");
  } finally {
    cliRunner._setTreeKillForTest(null);
    cliRunner._setChildSettleForTest(null);
    // the fake was deliberately left running
    for (const child of children) killTreeIfAlive(child.pid);
  }
});

// ── (5) host addition 3: the three withdrawn-sweep defects ─────────────────
for (const huge of [2 ** 31 + 1000, Number.MAX_SAFE_INTEGER]) {
  test(`(a) timeout_ms=${huge} does not overflow into an immediate kill`, HARD, async () => {
    const kills = [];
    cliRunner._setTreeKillForTest((pid) => { kills.push(pid); });
    try {
      const { run, wall } = await runFake(OK_SLOW, { timeout_ms: huge });
      assert.equal(run.exit_code, 0);
      assert.notEqual(run.attempts[0].timed_out, true);
      assert.ok(wall >= 300, `must have run to completion, took ${wall} ms`);
      assert.deepEqual(kills, []);
    } finally {
      cliRunner._setTreeKillForTest(null);
    }
  });
}

test("(b) no kill is issued for a pid after its exit event has fired", HARD, async () => {
  const kills = [];
  let exitedAt;
  cliRunner._setTreeKillForTest((pid) => { kills.push(pid); });
  cliRunner._setChildSettleForTest((child) => { child.once("exit", () => { exitedAt = Date.now(); }); return child; });
  // Premise of both halves: the exit event was delivered before the timer could fire.
  const runExiting = async (scriptPath, timeoutMs) => {
    kills.length = 0;
    exitedAt = undefined;
    const r = await runFake(scriptPath, { timeout_ms: timeoutMs });
    return { ...r, timeoutMs, premise: exitedAt !== undefined && exitedAt - r.t0 < timeoutMs };
  };
  try {
    // fast exit, then wait well past timeout_ms
    const fast = await untilPremise("fast exit", (timeoutMs) => runExiting(OK_FAST, timeoutMs));
    await new Promise((r) => setTimeout(r, fast.timeoutMs + 500));
    assert.deepEqual(kills, [], "no kill after a normal exit");

    // direct child exits at once but a grandchild holds the pipes open: the
    // exit event has fired when the timeout does, so the pid must not be signalled
    const { run, wall, pidFile, timeoutMs } = await untilPremise("orphaning exit", async (timeoutMs) => {
      const r = await runExiting(ORPHANING, timeoutMs);
      if (!r.premise && existsSync(r.pidFile)) killTreeIfAlive(readPids(r.pidFile).grandchild);
      return r;
    });
    const pids = readPids(pidFile);
    try {
      assert.deepEqual(kills, [], "no kill for a pid whose exit event already fired");
      assert.ok(wall >= timeoutMs, `the timer must have fired while the pipes were held (${wall} ms)`);
      assert.ok(wall < timeoutMs + SLACK_MS, `still resolves (${wall} ms)`);
      assert.equal(run.attempts.length, 1);
    } finally {
      killTreeIfAlive(pids.grandchild);
    }
  } finally {
    cliRunner._setTreeKillForTest(null);
    cliRunner._setChildSettleForTest(null);
  }
});

test("(c) a trackedExeca caller's forceKillAfterDelay:false still reaches execa untouched", HARD, async () => {
  const seen = [];
  cliRunner._setSpawnTapForTest((file, args, options) => { seen.push({ file, options }); });
  try {
    await trackedExeca(process.execPath, [OK_FAST], { forceKillAfterDelay: false, reject: false, windowsHide: true });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].options.forceKillAfterDelay, false);
    assert.equal(seen[0].options.detached, undefined, "generic callers are not made detached");

    // and the vendor path does not smuggle the option in
    seen.length = 0;
    await runFake(OK_FAST, { timeout_ms: NEVER_MS });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].options.forceKillAfterDelay, undefined);
  } finally {
    cliRunner._setSpawnTapForTest(null);
  }
});

// ── (6) D5: real callers through the real runCliWithRetry, bin on PATH ─────
function withShimOnPath(name, scriptPath) {
  const dir = join(FAKE_DIR, `path-${name}-${Math.random().toString(36).slice(2, 8)}`);
  shimFor(dir, name, scriptPath);
  const prev = process.env.PATH;
  process.env.PATH = dir + delimiter + prev;
  return () => { process.env.PATH = prev; };
}

/** Drive a real vendor critique against the shimmed CLI until the fake was up in time. */
async function critiqueUntilReady(label, vendorBin, scriptPath, critique) {
  const restore = withShimOnPath(vendorBin, scriptPath);
  let spawnedAt = [];
  cliRunner._setSpawnTapForTest(() => { spawnedAt.push(Date.now()); });
  try {
    return await untilPremise(label, async (timeoutMs) => {
      spawnedAt = [];
      const pidFile = freshPidFile();
      const t0 = Date.now();
      const res = await critique({ artifact_text: "fn foo() {}", rubric_md: "check it", cwd: makeProject(), timeout_ms: timeoutMs });
      const wall = Date.now() - t0;
      assert.equal(spawnedAt.length, 1, `${label}: one spawn; a timeout is not re-run`);
      assert.equal(res.attempts.length, 1, "one CLI attempt, no retry");
      return { res, wall, pidFile, timeoutMs, premise: readyBefore(pidFile, spawnedAt[0], timeoutMs) };
    });
  } finally {
    cliRunner._setSpawnTapForTest(null);
    restore();
  }
}

test("codex caller: critique times out near timeout_ms, non-zero, not converted to a malformed-JSON retry", HARD, async () => {
  const { res, wall, pidFile, timeoutMs } = await critiqueUntilReady("codex", "codex", WITH_GRANDCHILD, codexCritique);
  assert.ok(wall < timeoutMs + SLACK_MS, `resolved in ${wall} ms`);
  assert.notEqual(res.exit_code, 0);
  assert.equal(res.attempts[0].timed_out, true);
  assert.notEqual(res.reason, "malformed JSON");
  assert.ok(await waitDead(readPids(pidFile).grandchild));
});

test("agy caller: generate/critique times out near timeout_ms with a non-zero exit and the tree is gone", HARD, async () => {
  const { res, wall, pidFile, timeoutMs } = await critiqueUntilReady("agy", "agy", WITH_GRANDCHILD, agyCritique);
  assert.ok(wall < timeoutMs + SLACK_MS, `resolved in ${wall} ms`);
  assert.notEqual(res.exit_code, 0);
  assert.equal(res.attempts[0].timed_out, true);
  assert.ok(await waitDead(readPids(pidFile).grandchild));
});

// ── (7) combined tree: a timeout is never salvaged ─────────────────────────
test("a truncated verdict followed by a hang is NOT salvaged on timeout", HARD, async () => {
  const { res, wall, pidFile, timeoutMs } =
    await critiqueUntilReady("salvage", "codex", TRUNCATED_VERDICT_THEN_HANG, codexCritique);
  assert.ok(wall < timeoutMs + SLACK_MS, `resolved in ${wall} ms`);
  assert.notEqual(res.exit_code, 0);
  assert.notEqual(res.salvaged, true);
  assert.notDeepEqual(res.parsed, VERDICT);
  assert.ok(await waitDead(readPids(pidFile).grandchild));
});
