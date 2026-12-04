/**
 * critique-schema-strict.unit.mjs  (pair-programmer#105)
 *
 * `codex --output-schema` runs the schema through OpenAI strict structured
 * output. A live bisect (gpt-6.1-sol, real-sized judge prompt) showed:
 *   - current schema (array-valued type + bounds)  -> stalls after turn.started
 *   - anyOf-nullable only                          -> still stalls
 *   - bounds removed only                          -> completes
 *   - anyOf-nullable AND bounds removed            -> completes
 * So the BANNED KEYWORD SET is {minItems, minimum, maximum, minLength}, and
 * array-valued `type` is banned as the non-strict nullable form. Every bound is
 * enforced post-parse instead; the second half of this file proves that.
 */
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DIST = join(__dirname, "..", "dist");
const { buildCritiqueOutputSchema, validateCritiqueResult } =
  await import(pathToFileURL(join(DIST, "mcp", "critique-schema.js")).href);

const BANNED_KEYWORDS = ["minItems", "minimum", "maximum", "minLength"];

/** Visit every schema node: properties, items and anyOf branches. */
function walk(node, path, visit) {
  if (!node || typeof node !== "object" || Array.isArray(node)) return;
  visit(node, path);
  for (const [k, v] of Object.entries(node.properties ?? {})) walk(v, `${path}.${k}`, visit);
  if (node.items) walk(node.items, `${path}[]`, visit);
  (node.anyOf ?? []).forEach((b, i) => walk(b, `${path}.anyOf[${i}]`, visit));
}

test("no schema node has an array-valued `type`", () => {
  const bad = [];
  walk(buildCritiqueOutputSchema(), "$", (n, p) => { if (Array.isArray(n.type)) bad.push(`${p}: ${JSON.stringify(n.type)}`); });
  assert.deepEqual(bad, [], `array-valued type is not strict-mode nullable; use anyOf: ${bad.join(" | ")}`);
});

test("no schema node carries minItems / minimum / maximum / minLength", () => {
  const bad = [];
  walk(buildCritiqueOutputSchema(), "$", (n, p) => {
    for (const k of BANNED_KEYWORDS) if (k in n) bad.push(`${p}.${k}`);
  });
  assert.deepEqual(bad, [], `banned bound keywords present (they stall codex --output-schema, #105): ${bad.join(", ")}`);
});

test("every object node lists all of its properties in required, with additionalProperties:false", () => {
  const problems = [];
  walk(buildCritiqueOutputSchema(), "$", (n, p) => {
    if (n.type !== "object" || !n.properties) return;
    const props = Object.keys(n.properties).sort();
    const req = [...(n.required ?? [])].sort();
    if (JSON.stringify(props) !== JSON.stringify(req)) problems.push(`${p}: props=[${props}] required=[${req}]`);
    if (n.additionalProperties !== false) problems.push(`${p}: additionalProperties != false`);
  });
  assert.deepEqual(problems, []);
});

test("findings_provenance stays required and nullable (anyOf array|null)", () => {
  const s = buildCritiqueOutputSchema();
  assert.ok(s.required.includes("findings_provenance"));
  const types = (s.properties.findings_provenance.anyOf ?? []).map((b) => b.type).sort();
  assert.deepEqual(types, ["array", "null"]);
});

test("score keeps a description stating the 0-1 scale (the schema no longer bounds it)", () => {
  const d = buildCritiqueOutputSchema().properties.score_entries.items.properties.score.description;
  assert.match(String(d), /0 to 1/);
});

// ---- post-parse enforcement of the bounds removed from the schema ----------

const verdict = (over = {}) => ({
  outcome: "pass",
  critique_md: "ok",
  score_entries: [{ dimension: "correctness", score: 0.9 }],
  findings_provenance: null,
  ...over,
});
const check = (v) => validateCritiqueResult({ text: JSON.stringify(v) });
const goodFinding = { id: "F1", file: "a.ts", line: 3, quoted_text: "const x = 1;", claim: "c" };

test("a valid verdict is accepted", () => {
  const r = check(verdict());
  assert.equal(r.ok, true);
  assert.deepEqual(r.verdict.score, { correctness: 0.9 });
});

test("a verdict whose only score is 1.5 is rejected (ok:false, missing score)", () => {
  const r = check(verdict({ score_entries: [{ dimension: "correctness", score: 1.5 }] }));
  assert.equal(r.ok, false);
  assert.match(r.reason, /missing score/);
});

test("a negative score is dropped; an in-range sibling survives", () => {
  const r = check(verdict({ score_entries: [{ dimension: "a", score: -0.1 }, { dimension: "b", score: 0.5 }] }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.verdict.score, { b: 0.5 });
});

test("an empty score_entries array is still rejected", () => {
  assert.equal(check(verdict({ score_entries: [] })).ok, false);
});

test("findings_provenance entry with line 0 is dropped", () => {
  const r = check(verdict({ findings_provenance: [{ ...goodFinding, line: 0 }, goodFinding] }));
  assert.equal(r.ok, true);
  assert.equal(r.verdict.findings_provenance.length, 1);
  assert.equal(r.verdict.findings_provenance[0].line, 3);
});

test("findings_provenance entry with quoted_text shorter than 8 chars is dropped", () => {
  const r = check(verdict({ findings_provenance: [{ ...goodFinding, quoted_text: "short" }, goodFinding] }));
  assert.equal(r.ok, true);
  assert.equal(r.verdict.findings_provenance.length, 1);
  assert.equal(r.verdict.findings_provenance[0].quoted_text, "const x = 1;");
});
