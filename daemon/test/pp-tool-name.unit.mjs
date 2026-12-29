/**
 * pp-tool-name.unit.mjs (pair-programmer#90)
 *
 * A pp tool reaches a hook under four names (direct, pp plugin, Hydra gateway,
 * plugin-shipped gateway). This holds the settings matchers, the normalizer and
 * the dispatcher's literal comparisons to exactly those four. The checks that
 * used to be unanchored are in pp-tool-name-checks.unit.mjs.
 *
 * ANTI-STALL: self-contained. Temp ledger, no daemon.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  FIXTURES, FORMS, MIXED, shared, suffix, db, distImport, scratch, now,
  seedRun, projectDir, runHook, runAll, denied, defineBranchTests,
} from "./fixtures/pp-tool-name-harness.mjs";

const ROOT = join(FIXTURES, "..", "..", "..");
const { normalizePpToolName } = await distImport("hooks", "tool-name.js");

// ── matchers ────────────────────────────────────────────────────────────────

const WILDCARD = { kind: "wildcard", targets: [["pp_codex", "critique"], ["pp_codex", "generate"], ["pp_agy", "critique"], ["pp_agy", "generate"]] };
const exact = (tool, server = "pp_harness") => ({ kind: "exact", targets: [[server, tool]] });
const mixed = (builtins) => ({ kind: "mixed", targets: [["pp_harness", "archive_artifact"]], builtins });

// Every pp matcher group, keyed by the handler it wires.
const PP_GROUPS = {
  "PreToolUse/enforce-vendor-matrix": WILDCARD,
  "PreToolUse/enforce-sandbox-policy": exact("generate", "pp_codex"),
  "PreToolUse/enforce-no-secrets": mixed(["Edit", "Write", "MultiEdit"]),
  "PreToolUse/enforce-rfc2119-language": mixed(["Write", "Edit"]),
  "PreToolUse/eights_recall_stage": exact("start_stage"),
  "PostToolUse/cost_tally": WILDCARD,
  "PostToolUse/record_attempt": WILDCARD,
  "PostToolUse/taxonomy_coverage_update": exact("archive_artifact"),
  "PostToolUse/hash_artifact": exact("archive_artifact"),
  "PostToolUse/loop_ceiling_tally": exact("record_verdict"),
  "PostToolUse/verdict_rubric_coverage": exact("record_verdict"),
  "PostToolUse/update_master_plan": exact("finalize_run"),
  "PostToolUseFailure/record_execution_failure": WILDCARD,
};

const OTHER_MATCHERS = [
  "Bash|PowerShell",
  "Edit|Write|MultiEdit|NotebookEdit",
  "Edit|Write|MultiEdit",
  "CONSTITUTION.md",
];

function handlerId(event, hook) {
  if (hook.type === "mcp_tool") return `${event}/${hook.tool.replace(`hook_${event}_`, "")}`;
  return `${event}/${hook.command.split(/\s+/).at(-1)}`;
}

function matcherGroups(...path) {
  const { hooks } = JSON.parse(readFileSync(join(ROOT, ...path), "utf8"));
  return Object.entries(hooks).flatMap(([event, groups]) =>
    groups.filter((g) => g.matcher !== undefined).map((g) => ({ event, ...g })),
  );
}

const FILES = {
  template: matcherGroups(".claude", "settings.template.json"),
  plugin: matcherGroups("hooks", "hooks.json"),
};
const ppOf = (groups) => groups.filter((g) => g.matcher.includes("pp_"));

test("both files carry the same number of pp matchers, at least 13", () => {
  assert.equal(ppOf(FILES.template).length, ppOf(FILES.plugin).length);
  assert.ok(ppOf(FILES.template).length >= 13, `got ${ppOf(FILES.template).length}`);
});

for (const [file, groups] of Object.entries(FILES)) {
  describe(`${file} matchers`, () => {
    test("the non-pp matchers are unchanged", () => {
      const others = groups.filter((g) => !g.matcher.includes("pp_")).map((g) => g.matcher);
      assert.deepStrictEqual(others, OTHER_MATCHERS);
    });

    test("every known pp matcher group is present", () => {
      const ids = ppOf(groups).map((g) => handlerId(g.event, g.hooks[0]));
      assert.deepStrictEqual(ids.sort(), Object.keys(PP_GROUPS).sort());
    });

    for (const group of ppOf(groups)) {
      const id = handlerId(group.event, group.hooks[0]);
      test(`${id} accepts the four forms and rejects lookalikes`, () => {
        const spec = PP_GROUPS[id];
        assert.ok(spec, `unclassified pp matcher group ${id}`);
        assert.ok(group.matcher.startsWith("^") && group.matcher.endsWith("$"), group.matcher);
        const re = new RegExp(group.matcher);
        const accepts = (name) => assert.equal(re.test(name), true, `${id} must accept ${name}`);
        const rejects = (name) => assert.equal(re.test(name), false, `${id} must reject ${name}`);
        for (const [server, tool] of spec.targets) {
          for (const form of FORMS) accepts(`${form}${server}__${tool}`);
          shared(server, tool).forEach(rejects);
          if (spec.kind !== "wildcard") suffix(server, tool).forEach(rejects);
        }
        if (spec.kind === "mixed") {
          spec.builtins.forEach(accepts);
          MIXED.forEach(rejects);
        }
      });
    }
  });
}

// ── normalizer ──────────────────────────────────────────────────────────────

test("normalizePpToolName maps the four forms and leaves everything else alone", () => {
  for (const server of ["pp_harness", "pp_codex", "pp_agy"]) {
    for (const form of FORMS) {
      assert.equal(normalizePpToolName(`${form}${server}__x`), `mcp__${server}__x`);
    }
    for (const name of shared(server, "x")) assert.equal(normalizePpToolName(name), name);
  }
  for (const name of [...MIXED, "Edit", "mcp__memory__x", "mcp__hydra_gateway__eights__x", ""]) {
    assert.equal(normalizePpToolName(name), name);
  }
});

// ── dispatcher branches ─────────────────────────────────────────────────────

const activeProject = projectDir();
const activeRun = seedRun(activeProject, "running");
db()
  .prepare(`INSERT INTO stages(id, run_id, kind, gate_type, status, started_at) VALUES ('stage_tn', ?, 'spec', 'spec', 'open', ?)`)
  .run(activeRun, now);
db()
  .prepare(`INSERT INTO attempts(id, stage_id, producer, model_id, retry_index, status, created_at) VALUES ('att_tn', 'stage_tn', 'claude', 'm', 0, 'ok', ?)`)
  .run(now);
for (let i = 0; i < 6; i++) {
  db()
    .prepare(`INSERT INTO verdicts(id, attempt_id, judge_producer, judge_model_id, outcome, created_at) VALUES (?, 'att_tn', 'codex', 'm', 'pass', ?)`)
    .run(`v_tn_${i}`, now);
}

const artifact = join(scratch, "artifact.md");
writeFileSync(artifact, "body");

const fakeKey = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
const prose = "lorem ipsum ".repeat(30);

const writeGate = (name, payload) => ({
  event: "PreToolUse", name, tool: "archive_artifact", payload, fired: denied,
  lookalikes: (server, tool) => [...suffix(server, tool), ...MIXED],
});
const literal = (name, tool, payload, fired) => ({
  event: "PostToolUse", name, tool, payload, fired, lookalikes: suffix,
});

// One entry per formerly literal comparison.
const BRANCHES = [
  writeGate("enforce-no-secrets", () => ({ tool_input: { content: `key = ${fakeKey}` } })),
  writeGate("enforce-rfc2119-language",
    () => ({ cwd: activeProject, tool_input: { relative_path: "docs/spec.md", content: prose } })),
  literal("taxonomy-coverage-update", "archive_artifact",
    () => ({ tool_input: { taxonomy_section: "4.3" } }),
    (r) => r.stdout.includes("taxonomy section 4.3 +1")),
  literal("hash-artifact", "archive_artifact",
    () => ({ tool_response: { absolute_path: artifact, sha256: "0".repeat(64), status: "ok" } }),
    (r) => r.stderr.includes("sha mismatch")),
  literal("loop-ceiling-tally", "record_verdict",
    () => ({ tool_input: { attempt_id: "att_tn" } }),
    (r) => r.stdout.includes("LOOP CEILING REACHED")),
  literal("verdict-rubric-coverage", "record_verdict",
    () => ({ tool_input: { score_json: { only: 1 } } }),
    (r) => r.stdout.includes("verdict has only 1 rubric")),
  // A fresh completed run per call: the backstop patches a run only once.
  literal("update-master-plan", "finalize_run",
    () => {
      const dir = projectDir();
      return { cwd: dir, tool_input: { run_id: seedRun(dir, "complete") } };
    },
    (r) => r.stdout.includes("master-plan backstop patched")),
];

describe("dispatcher branches", () => {
  for (const branch of BRANCHES) defineBranchTests(branch);

  for (const name of ["enforce-no-secrets", "enforce-rfc2119-language"]) {
    test(`${name}: all four forms are allowed where the direct form is`, async () => {
      const results = await runAll(runHook, FORMS, (form) =>
        runHook("PreToolUse", name, {
          tool_name: `${form}pp_harness__archive_artifact`,
          cwd: activeProject,
          tool_input: { relative_path: "docs/spec.md", content: `The system MUST work. ${prose}` },
        }));
      assert.deepStrictEqual(results.map(denied), FORMS.map(() => false));
    });
  }
});
