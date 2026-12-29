// Shared harness for pp-tool-name*.unit.mjs: the accepted and lookalike names, a
// temp ledger, and a runner that drives one dispatcher check with each name.
// Two files share it so that neither one's CLI subprocesses approach the
// per-file test timeout.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setIsolatedProcessEnv, isolatedChildEnv } from "./isolated-env.mjs";

export const FIXTURES = dirname(fileURLToPath(import.meta.url));
const DIST = join(FIXTURES, "..", "..", "dist");
const { ppHome, ppDbPath } = setIsolatedProcessEnv({ prefix: "pp-tool-name-" });
// The in-process handlers run in this process: keep them away from a real TheEights.
process.env.PP_ECOSYSTEM_DISABLED = "1";
export const distImport = (...p) => import(pathToFileURL(join(DIST, ...p)).href);
export const { db } = await distImport("db", "database.js");
const { runHookInProcess } = await distImport("hooks", "dispatcher.js");

export const FORMS = [
  "mcp__",
  "mcp__plugin_pp_",
  "mcp__hydra_gateway__",
  "mcp__plugin_hydra_hydra_gateway__",
  "mcp__plugin_a-b_9_hydra_gateway__",
];

export const shared = (server, tool) => [
  `mcp__plugin__hydra_gateway__${server}__${tool}`,
  `mcp__plugin_foo_${server}__${tool}`,
  `xmcp__${server}__${tool}`,
  `mcp__${server}x__${tool}`,
  `mcp__evil_hydra_gateway__${server}__${tool}`,
];
export const suffix = (server, tool) =>
  FORMS.flatMap((form) => [`${form}${server}__${tool}X`, `${form}${server}__${tool}_x`]);
export const MIXED = ["Editor", "EditX"];

export const scratch = mkdtempSync(join(tmpdir(), "pp-tool-name-files-"));
export const now = new Date().toISOString();
let seq = 0;
export const marker = () => `tn-${++seq}`;

export function seedRun(projectPath, status) {
  const id = `run_tn_${++seq}`;
  db()
    .prepare(`INSERT INTO runs(id, project_path, request_text, mode, status, started_at) VALUES (?, ?, 'x', 'single', ?, ?)`)
    .run(id, projectPath, status, now);
  return id;
}

export function projectDir() {
  const dir = join(scratch, `p${++seq}`);
  mkdirSync(dir);
  return dir;
}

export function runHook(event, name, payload, adjustEnv) {
  const { env } = isolatedChildEnv({ ppHome, ppDbPath });
  delete env.PP_ALLOW_AD_HOC;
  adjustEnv?.(env);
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

// A CLI call starts one process, so bound how many run at once; the in-process
// transport captures console and must run one at a time.
export async function runAll(transport, names, fn) {
  const width = transport === runHook ? 4 : 1;
  const results = [];
  for (let i = 0; i < names.length; i += width) {
    results.push(...await Promise.all(names.slice(i, i + width).map(fn)));
  }
  return results;
}

export const denied = ({ stdout }) => stdout.includes('"permissionDecision":"deny"');

/**
 * One branch is one tool-name check in the dispatcher. `fired` reports whether
 * the hook took its pp branch (a deny for the gates, an observable effect
 * otherwise). PreToolUse gates run as CLI subprocesses and everything else
 * in-process, matching the transport production uses.
 */
export function defineBranchTests(branch) {
  const server = branch.server ?? "pp_harness";
  const transport = branch.event === "PreToolUse" && !branch.inProcess ? runHook : runInProcess;
  const fires = async (toolName) => {
    const payload = { ...branch.payload(), tool_name: toolName };
    return branch.fired(await transport(branch.event, branch.name, payload, branch.env), payload);
  };
  const check = async (names, expected) => {
    const undo = await branch.setup?.();
    try {
      const results = await runAll(transport, names, fires);
      assert.deepStrictEqual(names.filter((_, i) => results[i] !== expected), []);
    } finally {
      await undo?.();
    }
  };
  const label = `${branch.name} (${server}__${branch.tool})`;

  test(`${label}: all four forms take the branch`, () =>
    check(FORMS.map((form) => `${form}${server}__${branch.tool}`), true));

  test(`${label}: lookalikes take the non-pp path`, () =>
    check([...shared(server, branch.tool), ...branch.lookalikes(server, branch.tool)], false));
}
