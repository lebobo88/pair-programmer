/**
 * sync-copilot-matchers.unit.mjs (pair-programmer#114)
 *
 * The template's pp matchers are anchored regexes whose `|` characters belong to
 * groups. The Copilot converter must turn them back into the committed root
 * hooks.json matchers. Renders into a temp directory; writes nothing in the repo.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const TEMPLATE = join(ROOT, ".claude", "settings.template.json");
const { mapHookMatcher, normalizeHooks } = await import(
  pathToFileURL(join(ROOT, "scripts", "sync-copilot-assets.mjs")).href
);

// autocrlf may check files out with CRLF; the script always writes LF.
const readLf = (...p) => readFileSync(join(...p), "utf8").replaceAll("\r\n", "\n");

const templateHooks = JSON.parse(readLf(TEMPLATE)).hooks;
const committed = JSON.parse(readLf(ROOT, "hooks.json")).hooks;
const templateMatchers = Object.entries(templateHooks).flatMap(([event, groups]) =>
  groups.flatMap((g) => g.hooks.map(() => [event, g.matcher ?? ""])));
const committedMatchers = Object.entries(committed).flatMap(([event, hooks]) =>
  hooks.map((h) => [event, h.matcher ?? ""]));

const convert = (map) => templateMatchers.map(([event, matcher]) => [event, map(matcher)]);

test("the converter maps the real template to the committed hooks.json matchers", () => {
  assert.deepStrictEqual(convert(mapHookMatcher), committedMatchers);
});

test("regenerating from the real template reproduces both committed hook files byte for byte", () => {
  const out = mkdtempSync(join(tmpdir(), "pp-sync-matchers-"));
  try {
    const target = join(out, "hooks.json");
    normalizeHooks(TEMPLATE, [target]);
    const generated = readFileSync(target, "utf8");
    assert.equal(generated, readLf(ROOT, "hooks.json"));
    assert.equal(generated, readLf(ROOT, ".github", "hooks", "pair-programmer.json"));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("splitting on every | (the old converter) does not reproduce hooks.json", () => {
  const builtins = { bash: "bash", powershell: "powershell", edit: "edit", multiedit: "edit", notebookedit: "edit", write: "create" };
  const splitOnPipe = (raw) =>
    [...new Set(raw.split("|").filter(Boolean).map((t) => builtins[t.toLowerCase()] ?? t))].join("|");
  assert.notDeepStrictEqual(convert(splitOnPipe), committedMatchers);
});

test("an anchored matcher of an unknown shape is refused, not guessed", () => {
  for (const matcher of ["^Bash$", "^mcp__pp_codex__generate$", "^(?:Edit|mcp__other__x)$", "^Edit"]) {
    assert.throws(() => mapHookMatcher(matcher), /cannot translate anchored hook matcher/, matcher);
  }
});
