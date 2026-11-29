/**
 * codex-critique-salvage.unit.mjs
 *
 * pp_codex.critique salvage of whitespace-padded, truncated verdicts (#77).
 * Uses codexCritique with an `opts._runCli` stub (no real codex). Every stdout
 * fixture is built from `codex exec --json` `item.completed` events of the shape
 * `{ type: "item.completed", item: { text } }` that parseCodexJsonl reads.
 *
 * Run: node --test test/codex-critique-salvage.unit.mjs
 */
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, mkdirSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";

const SUITE_DIR = mkdtempSync(join(tmpdir(), "pp-codex-salvage-"));
mkdirSync(join(SUITE_DIR, ".pair-programmer"), { recursive: true });
process.env.PP_HOME = SUITE_DIR;
process.env.EIGHTS_SKIP_AUDIT_CHECK = "1";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DIST = join(__dirname, "..", "dist");
const { codexCritique, salvageTruncatedVerdict } = await import(pathToFileURL(join(DIST, "mcp", "codex-server.js")).href);
const { log } = await import(pathToFileURL(join(DIST, "util", "logger.js")).href);

const CWD = mkdtempSync(join(tmpdir(), "pp-codex-salvage-cwd-"));
const SENTENCE = "Reply with the JSON object only and stop immediately after its closing brace.";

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
const VERDICT_JSON = JSON.stringify(VERDICT);
const PADDING = " \n".repeat(1024); // ~2 KB

const evt = (text) => JSON.stringify({ type: "item.completed", item: { text } });
const stdoutFor = (...texts) => texts.map(evt).join("\n") + "\n";

function makeRun(stdout, extra = {}) {
  return {
    stdout,
    stderr: "",
    exit_code: 1,
    wall_ms: 1234,
    attempts: [{ exit_code: 1, stderr_tail: "", wall_ms: 1234 }],
    failure_archive_path: "/stub/critique_failures/x.json",
    ...extra,
  };
}

async function critiqueWith(run) {
  const calls = [];
  const result = await codexCritique(
    { artifact_text: "fn foo() {}", rubric_md: "check it", cwd: CWD },
    { _runCli: async (o) => { calls.push(o); return run; }, retry_on_transient: false },
  );
  return { result, calls };
}

function captureWarnings() {
  const orig = log.warn;
  const seen = [];
  log.warn = (...a) => { seen.push(a); };
  return { seen, restore: () => { log.warn = orig; } };
}

// Without salvage, codexGenerate's last-balanced-JSON fallback can surface an
// inner fragment (e.g. the closed score_entries array) as `parsed`; it is never
// a verdict (no outcome).
function assertNotAVerdict(parsed) {
  assert.ok(parsed === undefined || parsed === null || typeof parsed.outcome !== "string", "parsed must not be a verdict");
}

// Truncated text: the verdict missing its last `drop` characters, then padding.
const truncated = (drop) => VERDICT_JSON.slice(0, VERDICT_JSON.length - drop) + PADDING;

// The result the same verdict yields untruncated through the same path (the
// bridge normalises score_entries into a `score` map).
const happy = await critiqueWith(makeRun(stdoutFor(VERDICT_JSON), {
  exit_code: 0,
  attempts: [{ exit_code: 0, stderr_tail: "", wall_ms: 5 }],
  failure_archive_path: undefined,
}));

test("happy path: an untruncated valid verdict passes through with salvaged undefined", () => {
  assert.equal(happy.result.exit_code, 0);
  assert.equal(happy.result.salvaged, undefined);
  assert.equal(happy.result.parsed.outcome, "revise");
});

test("salvage: final `}` removed + ~2 KB padding + non-zero exit -> exit 0, salvaged, parsed equals the verdict, warning logged", async () => {
  const cap = captureWarnings();
  let out;
  try { out = await critiqueWith(makeRun(stdoutFor(truncated(1)))); } finally { cap.restore(); }
  const r = out.result;
  assert.equal(r.exit_code, 0);
  assert.equal(r.salvaged, true);
  // Same normalised verdict as the untruncated run: no field added, removed or changed.
  assert.deepEqual(r.parsed, happy.result.parsed);
  assert.equal(r.parsed.outcome, VERDICT.outcome);
  assert.equal(r.parsed.critique_md, VERDICT.critique_md);
  assert.deepEqual(r.parsed.findings_provenance, VERDICT.findings_provenance);
  assert.deepEqual(r.parsed.score, { correctness: 0.4, clarity: 0.8 });
  const warn = cap.seen.find((a) => /salvaged/.test(String(a[1] ?? "")));
  assert.ok(warn, "a warning must be logged");
  assert.equal(warn[0].chars_appended, 1);
  assert.equal(warn[0].cwd, CWD);
  assert.ok(warn[0].stdout_len > 2000);
});

test("salvage: missing `]}` with score_entries still open is salvaged", async () => {
  const { result } = await critiqueWith(makeRun(stdoutFor(truncated(2))));
  assert.equal(result.exit_code, 0);
  assert.equal(result.salvaged, true);
  assert.deepEqual(result.parsed, happy.result.parsed);
});

test("salvage: a verdict missing 4 or more closing characters is not salvaged", async () => {
  const deep = '{"outcome":"pass","critique_md":"x","score_entries":[{"dimension":"d","score":1,"meta":{"k":[1' + PADDING;
  const { result } = await critiqueWith(makeRun(stdoutFor(deep)));
  assert.notEqual(result.exit_code, 0);
  assert.notEqual(result.salvaged, true);
});

test("timeout is never salvaged: attempt.timed_out === true", async () => {
  const { result } = await critiqueWith(makeRun(stdoutFor(truncated(1)), {
    exit_code: 1,
    attempts: [{ exit_code: 1, timed_out: true, stderr_tail: "", wall_ms: 1500 }],
  }));
  assert.notEqual(result.exit_code, 0);
  assert.notEqual(result.salvaged, true);
  assert.notDeepEqual(result.parsed, VERDICT);
  assertNotAVerdict(result.parsed);
});

test("timeout is never salvaged: exit_code 124 with timed_out absent", async () => {
  const { result } = await critiqueWith(makeRun(stdoutFor(truncated(1)), {
    exit_code: 124,
    attempts: [{ exit_code: 124, stderr_tail: "", wall_ms: 1500 }],
  }));
  assert.notEqual(result.exit_code, 0);
  assert.notEqual(result.salvaged, true);
  assertNotAVerdict(result.parsed);
});

test("timeout is never salvaged: last-attempt stderr_tail mentions timeout, timed_out absent", async () => {
  const { result } = await critiqueWith(makeRun(stdoutFor(truncated(1)), {
    exit_code: 1,
    attempts: [{ exit_code: 1, stderr_tail: "request Timeout after 1500ms", wall_ms: 1500 }],
  }));
  assert.notEqual(result.exit_code, 0);
  assert.notEqual(result.salvaged, true);
  assertNotAVerdict(result.parsed);
});

test("unparseable message cut mid-string is not salvaged and keeps today's failure fields", async () => {
  const cut = '{"outcome":"revise","critique_md":"The retry path swall' + PADDING;
  const run = makeRun(stdoutFor(cut));
  const { result } = await critiqueWith(run);
  assert.notEqual(result.exit_code, 0);
  assert.notEqual(result.salvaged, true);
  assertNotAVerdict(result.parsed);
  assert.deepEqual(result.attempts, run.attempts);
  assert.equal(result.failure_archive_path, run.failure_archive_path);
});

test("truncated verdict with exit 0 is untouched (salvage only runs on a non-zero exit)", async () => {
  const { result } = await critiqueWith(makeRun(stdoutFor(truncated(1)), { exit_code: 0 }));
  assert.notEqual(result.salvaged, true);
});

test("prompt carries the stop-at-closing-brace sentence (captured via _invoke)", async () => {
  let prompt;
  await codexCritique(
    { artifact_text: "fn foo() {}", rubric_md: "check it", cwd: CWD, output_schema: { type: "object" } },
    {
      _invoke: async (genArgs) => {
        prompt = genArgs.prompt;
        return { text: "{}", tokens_in: 0, tokens_out: 0, cost_usd: 0, model: genArgs.model, wall_ms: 1, exit_code: 0 };
      },
    },
  );
  assert.ok(prompt.includes(SENTENCE), "judgePrompt must contain the exact sentence");
});

// ─── salvageTruncatedVerdict (pure) ─────────────────────────────────────────

test("salvageTruncatedVerdict: valid JSON returns as-is (after trailing-whitespace trim), nothing appended", () => {
  const r = salvageTruncatedVerdict('{"a":1}  \n\n');
  assert.deepEqual(r, { ok: true, value: { a: 1 }, appended: "" });
});

test("salvageTruncatedVerdict: appends only `}` / `]` in nesting order, at most 3, original chars untouched", () => {
  const cases = [
    ['{"a":1', "}"],
    ['{"a":[1,2', "]}"],
    ['{"a":[{"b":2', "}]}"],
    ['{"a":[{"b":"x}]"', "}]}"], // brackets inside a string are ignored by the scan
  ];
  for (const [input, suffix] of cases) {
    const r = salvageTruncatedVerdict(input + "   \n ");
    assert.equal(r.ok, true, input);
    assert.equal(r.appended, suffix);
    assert.ok(/^[}\]]{1,3}$/.test(r.appended));
    assert.deepEqual(r.value, JSON.parse(input + suffix));
  }
});

test("salvageTruncatedVerdict: ok:false whenever another character would be needed", () => {
  const bad = [
    '{"a":',              // dangling key
    '{"a":1,',            // trailing comma
    '{"a":"unterminated', // open string
    '{"a":[{"b":[{"c":1', // 5 brackets deep
    '{"a":[{"b":[1',      // 4 brackets deep
    '{"a":1]',            // mismatched closer
    '',
    '   ',
    'not json',
  ];
  for (const input of bad) {
    assert.deepEqual(salvageTruncatedVerdict(input), { ok: false }, JSON.stringify(input));
  }
});
