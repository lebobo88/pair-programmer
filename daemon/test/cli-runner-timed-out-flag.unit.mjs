/**
 * cli-runner-timed-out-flag.unit.mjs
 *
 * runCliWithRetry must record execa's `timedOut` on the attempt as
 * `CliAttempt.timed_out`, so a caller (the codex critique salvage) can tell a
 * timeout from a plain non-zero exit. Before this flag existed CliAttempt,
 * CliRunResult and CodexResult carried no timeout signal.
 *
 * The fake CLI is a plain node script (no child processes). Test-level hard
 * timeout: 180 s. Where the CLI exits by itself, timeout_ms is far above any
 * node cold start (pair-programmer#120: with 1 s, a loaded host timed out a
 * script that only calls process.exit). Only the hang case keeps it short.
 * Run: node --test test/cli-runner-timed-out-flag.unit.mjs
 */
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";

const SUITE_DIR = mkdtempSync(join(tmpdir(), "pp-cli-timed-out-flag-"));
mkdirSync(join(SUITE_DIR, ".pair-programmer"), { recursive: true });
process.env.PP_HOME = SUITE_DIR;
process.env.EIGHTS_SKIP_AUDIT_CHECK = "1";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DIST = join(__dirname, "..", "dist");
const { runCliWithRetry } = await import(pathToFileURL(join(DIST, "mcp", "cli-runner.js")).href);

const HARD_TIMEOUT = { timeout: 180_000 };
const EXITS_FIRST_MS = 120_000;

function makeProject() {
  const dir = mkdtempSync(join(tmpdir(), "pp-cli-timed-out-proj-"));
  mkdirSync(join(dir, ".harness"), { recursive: true });
  return dir;
}

function writeScript(dir, name, body) {
  const p = join(dir, name);
  writeFileSync(p, body, "utf8");
  return p;
}

test("a CLI that hangs past timeout_ms reports attempts[0].timed_out === true", HARD_TIMEOUT, async () => {
  const dir = makeProject();
  const script = writeScript(dir, "hang.cjs", "setInterval(() => {}, 1000);\n");
  const run = await runCliWithRetry({
    bin: process.execPath,
    cliArgs: [script],
    cwd: dir,
    vendor: "codex",
    timeout_ms: 1000,
    retry_on_transient: false,
  });
  assert.equal(run.attempts.length, 1);
  assert.equal(run.attempts[0].timed_out, true);
});

test("a CLI that exits 0 at once does not report timed_out", HARD_TIMEOUT, async () => {
  const dir = makeProject();
  const script = writeScript(dir, "ok.cjs", "process.exit(0);\n");
  const run = await runCliWithRetry({
    bin: process.execPath,
    cliArgs: [script],
    cwd: dir,
    vendor: "codex",
    timeout_ms: EXITS_FIRST_MS,
    retry_on_transient: false,
  });
  assert.equal(run.exit_code, 0);
  assert.notEqual(run.attempts[0].timed_out, true);
});

test("a CLI that exits non-zero quickly does not report timed_out", HARD_TIMEOUT, async () => {
  const dir = makeProject();
  const script = writeScript(dir, "fail.cjs", "process.exit(3);\n");
  const run = await runCliWithRetry({
    bin: process.execPath,
    cliArgs: [script],
    cwd: dir,
    vendor: "codex",
    timeout_ms: EXITS_FIRST_MS,
    retry_on_transient: false,
  });
  assert.equal(run.exit_code, 3);
  assert.notEqual(run.attempts[0].timed_out, true);
});
