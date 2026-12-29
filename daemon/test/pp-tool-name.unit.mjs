/**
 * pp-tool-name.unit.mjs (pair-programmer#90)
 *
 * A pp tool reaches a hook under four names (direct, pp plugin, Hydra gateway,
 * plugin-shipped gateway). This holds the settings matchers and the dispatcher
 * branches to exactly those four.
 *
 * ANTI-STALL: self-contained. Temp ledger, no daemon. Each branch runs on the
 * transport production uses for it: PreToolUse gates as CLI subprocesses,
 * PostToolUse handlers in-process (mcp_tool).
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setIsolatedProcessEnv, isolatedChildEnv } from "./fixtures/isolated-env.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const DIST = join(HERE, "..", "dist");
const { ppHome, ppDbPath } = setIsolatedProcessEnv({ prefix: "pp-tool-name-" });
const distImport = (...p) => import(pathToFileURL(join(DIST, ...p)).href);
const { normalizePpToolName } = await distImport("hooks", "tool-name.js");
const { db } = await distImport("db", "database.js");
const { runHookInProcess } = await distImport("hooks", "dispatcher.js");

const FORMS = [
  "mcp__",
  "mcp__plugin_pp_",
  "mcp__hydra_gateway__",
  "mcp__plugin_hydra_hydra_gateway__",
  "mcp__plugin_a-b_9_hydra_gateway__",
];

const shared = (server, tool) => [
  `mcp__plugin__hydra_gateway__${server}__${tool}`,
  `mcp__plugin_foo_${server}__${tool}`,
  `xmcp__${server}__${tool}`,
  `mcp__${server}x__${tool}`,
  `mcp__evil_hydra_gateway__${server}__${tool}`,
];
const suffix = (server, tool) =>
  FORMS.flatMap((form) => [`${form}${server}__${tool}X`, `${form}${server}__${tool}_x`]);
const MIXED = ["Editor", "EditX"];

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

const scratch = mkdtempSync(join(tmpdir(), "pp-tool-name-files-"));
const now = new Date().toISOString();
let seq = 0;

function seedRun(projectPath, status) {
  const id = `run_tn_${++seq}`;
  db()
    .prepare(`INSERT INTO runs(id, project_path, request_text, mode, status, started_at) VALUES (?, ?, 'x', 'single', ?, ?)`)
    .run(id, projectPath, status, now);
  return id;
}

function projectDir() {
  const dir = join(scratch, `p${++seq}`);
  mkdirSync(dir);
  return dir;
}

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

function runHook(event, name, payload) {
  const { env } = isolatedChildEnv({ ppHome, ppDbPath });
  delete env.PP_ALLOW_AD_HOC;
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      [join(DIST, "index.js"), "hook", event, name],
      { env, encoding: "utf8", timeout: 60_000 },
      (err, stdout, stderr) => (err ? reject(err) : resolve({ stdout, stderr })),
    );
    child.stdin.end(JSON.stringify(payload));
  });
}

async function runInProcess(event, name, payload) {
  const out = { stdout: "", stderr: "" };
  const { log, error } = console;
  console.log = (...args) => { out.stdout += `${args.join(" ")}\n`; };
  console.error = (...args) => { out.stderr += `${args.join(" ")}\n`; };
  try {
    const result = await runHookInProcess(event, name, payload);
    // A crashed or ineligible handler must not read as "took the non-pp path".
    assert.notEqual(result.pp_hook_ok, false, JSON.stringify(result));
    return out;
  } finally {
    Object.assign(console, { log, error });
  }
}

// PreToolUse starts one process per call, so bound how many run at once; the
// in-process transport captures console and must run one at a time.
async function runAll(event, names, fn) {
  const width = event === "PreToolUse" ? 4 : 1;
  const results = [];
  for (let i = 0; i < names.length; i += width) {
    results.push(...await Promise.all(names.slice(i, i + width).map(fn)));
  }
  return results;
}

const denied = ({ stdout }) => stdout.includes('"permissionDecision":"deny"');

const fakeKey = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
const prose = "lorem ipsum ".repeat(30);

// One entry per formerly literal comparison. `fired` reports whether the hook
// took its pp branch (a deny for the gates, an observable message otherwise).
const BRANCHES = [
  {
    event: "PreToolUse", name: "enforce-no-secrets", tool: "archive_artifact", writeRegex: true,
    payload: () => ({ tool_input: { content: `key = ${fakeKey}` } }),
    fired: denied,
  },
  {
    event: "PreToolUse", name: "enforce-rfc2119-language", tool: "archive_artifact", writeRegex: true,
    payload: () => ({ cwd: activeProject, tool_input: { relative_path: "docs/spec.md", content: prose } }),
    fired: denied,
  },
  {
    event: "PostToolUse", name: "taxonomy-coverage-update", tool: "archive_artifact",
    payload: () => ({ tool_input: { taxonomy_section: "4.3" } }),
    fired: (r) => r.stdout.includes("taxonomy section 4.3 +1"),
  },
  {
    event: "PostToolUse", name: "hash-artifact", tool: "archive_artifact",
    payload: () => ({ tool_response: { absolute_path: artifact, sha256: "0".repeat(64), status: "ok" } }),
    fired: (r) => r.stderr.includes("sha mismatch"),
  },
  {
    event: "PostToolUse", name: "loop-ceiling-tally", tool: "record_verdict",
    payload: () => ({ tool_input: { attempt_id: "att_tn" } }),
    fired: (r) => r.stdout.includes("LOOP CEILING REACHED"),
  },
  {
    event: "PostToolUse", name: "verdict-rubric-coverage", tool: "record_verdict",
    payload: () => ({ tool_input: { score_json: { only: 1 } } }),
    fired: (r) => r.stdout.includes("verdict has only 1 rubric"),
  },
  {
    event: "PostToolUse", name: "update-master-plan", tool: "finalize_run",
    // A fresh completed run per call: the backstop patches a run only once.
    payload: () => {
      const dir = projectDir();
      return { cwd: dir, tool_input: { run_id: seedRun(dir, "complete") } };
    },
    fired: (r) => r.stdout.includes("master-plan backstop patched"),
  },
];

describe("dispatcher branches", () => {
  for (const branch of BRANCHES) {
    const run = branch.event === "PreToolUse" ? runHook : runInProcess;
    const fires = async (toolName) =>
      branch.fired(await run(branch.event, branch.name, { ...branch.payload(), tool_name: toolName }));

    test(`${branch.name}: all four forms take the branch`, async () => {
      const names = FORMS.map((form) => `${form}pp_harness__${branch.tool}`);
      const results = await runAll(branch.event, names, fires);
      assert.deepStrictEqual(results, names.map(() => true), names.join(", "));
    });

    test(`${branch.name}: lookalikes take the non-pp path`, async () => {
      const names = [
        ...shared("pp_harness", branch.tool),
        ...suffix("pp_harness", branch.tool),
        ...(branch.writeRegex ? MIXED : []),
      ];
      const results = await runAll(branch.event, names, fires);
      assert.deepStrictEqual(names.filter((_, i) => results[i]), []);
    });
  }

  for (const name of ["enforce-no-secrets", "enforce-rfc2119-language"]) {
    test(`${name}: all four forms are allowed where the direct form is`, async () => {
      const results = await runAll("PreToolUse", FORMS, (form) =>
        runHook("PreToolUse", name, {
          tool_name: `${form}pp_harness__archive_artifact`,
          cwd: activeProject,
          tool_input: { relative_path: "docs/spec.md", content: `The system MUST work. ${prose}` },
        }));
      assert.deepStrictEqual(results.map(denied), FORMS.map(() => false));
    });
  }
});
