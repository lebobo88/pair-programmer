/**
 * codex-schema-stall.unit.mjs  (pair-programmer#105)
 *
 * `codex exec --output-schema` with a strict-mode-hostile schema prints
 * thread.started + turn.started and then NOTHING until the bridge's long
 * timeout kills it. The opt-in schema-stall watchdog (CliRunOptions.schema_stall_ms)
 * must kill that process tree after a short window, classify the attempt
 * `schema_stall` (non-transient), and never retry it.
 *
 * Uses stub children (process.execPath -e <script>); no codex, no network.
 */
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DIST = join(__dirname, "..", "dist");
const importDist = (relPath) => import(pathToFileURL(join(DIST, relPath)).href);

const { runCliWithRetry } = await importDist("mcp/cli-runner.js");
const { resolveSchemaStallMs, DEFAULT_SCHEMA_STALL_MS } = await importDist("mcp/codex-server.js");

const WINDOW_MS = 300;
const TIMEOUT_MS = 30_000;

const STALL_CHILD = `
console.log(JSON.stringify({ type: "thread.started", thread_id: "t" }));
console.log(JSON.stringify({ type: "turn.started" }));
setInterval(() => {}, 1000);
`;

const PROGRESS_CHILD = `
console.log(JSON.stringify({ type: "thread.started", thread_id: "t" }));
console.log(JSON.stringify({ type: "turn.started" }));
setTimeout(() => {
  console.log(JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "{}" } }));
}, 100);
setTimeout(() => {
  console.log(JSON.stringify({ type: "turn.completed", usage: {} }));
  process.exit(0);
}, 900);
`;

function run(script, extra = {}) {
  return runCliWithRetry({
    bin: process.execPath,
    cliArgs: ["-e", script],
    cwd: mkdtempSync(join(tmpdir(), "pp-schema-stall-")),
    vendor: "codex",
    timeout_ms: TIMEOUT_MS,
    ...extra,
  });
}

test("schema stall: turn.started with no item.* is tree-killed and classified schema_stall (no retry)", async () => {
  const res = await run(STALL_CHILD, { schema_stall_ms: WINDOW_MS });
  assert.equal(res.attempts.length, 1, "schema_stall must not be retried (retry_on_transient left at default)");
  assert.equal(res.attempts[0].classification, "schema_stall");
  assert.notEqual(res.exit_code, 0);
  assert.notEqual(res.attempts[0].exit_code, 0);
  assert.ok(res.attempts[0].stderr_tail.includes("schema_stall"), `stderr tail: ${res.attempts[0].stderr_tail}`);
  assert.ok(res.wall_ms < TIMEOUT_MS / 2, `wall_ms ${res.wall_ms} should be far below timeout_ms ${TIMEOUT_MS}`);
});

test("control: an item.completed after turn.started clears the watchdog (not schema_stall)", async () => {
  const res = await run(PROGRESS_CHILD, { schema_stall_ms: WINDOW_MS });
  assert.equal(res.exit_code, 0, `stderr: ${res.stderr}`);
  assert.notEqual(res.attempts[0].classification, "schema_stall");
  assert.ok(!res.stderr.includes("schema_stall"));
});

test("without schema_stall_ms the stalled child is NOT watchdog-killed (opt-in only)", async () => {
  const res = await run(STALL_CHILD, { timeout_ms: 1500, retry_on_transient: false });
  assert.notEqual(res.attempts[0].classification, "schema_stall");
  assert.equal(res.attempts[0].timed_out, true);
});

test("PP_CODEX_SCHEMA_STALL_MS: default 180000, valid override honoured, junk falls back", () => {
  assert.equal(DEFAULT_SCHEMA_STALL_MS, 180_000);
  assert.equal(resolveSchemaStallMs({}), 180_000);
  assert.equal(resolveSchemaStallMs({ PP_CODEX_SCHEMA_STALL_MS: "5000" }), 5000);
  assert.equal(resolveSchemaStallMs({ PP_CODEX_SCHEMA_STALL_MS: "abc" }), 180_000);
  assert.equal(resolveSchemaStallMs({ PP_CODEX_SCHEMA_STALL_MS: "0" }), 180_000);
  assert.equal(resolveSchemaStallMs({ PP_CODEX_SCHEMA_STALL_MS: "-5" }), 180_000);
});
