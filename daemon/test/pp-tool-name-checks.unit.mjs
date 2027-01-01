/**
 * pp-tool-name-checks.unit.mjs (pair-programmer#90)
 *
 * The dispatcher checks that used to be unanchored or suffix matches on the raw
 * tool name. Malformed and lookalike names go straight to each handler, and only
 * the four accepted forms may take its pp branch.
 *
 * ANTI-STALL: self-contained. Temp ledger, no daemon; a fake TheEights for the
 * one handler that reads it.
 */
import { describe } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FIXTURES, db, distImport, suffix, marker, projectDir, denied, defineBranchTests,
} from "./fixtures/pp-tool-name-harness.mjs";

const eights = await distImport("ecosystem", "eights-client.js");

// A home with no vendor credentials and an empty PATH, so the vendor gate denies
// every tool it recognises whatever this machine has installed.
const bareHome = mkdtempSync(join(tmpdir(), "pp-tool-name-bare-"));
function noVendors(env) {
  for (const key of Object.keys(env)) {
    if (/^(path|openai_api_key)$/i.test(key)) delete env[key];
  }
  Object.assign(env, { PATH: bareHome, HOME: bareHome, USERPROFILE: bareHome, PP_DISABLE_AGY: "1" });
}

// Point the in-process eights client at the fake; returns the undo.
async function withFakeEights() {
  await eights.shutdown();
  const saved = { ...process.env };
  delete process.env.PP_ECOSYSTEM_DISABLED;
  process.env.PP_EIGHTS_DAEMON = join(FIXTURES, "fake-eights-search.mjs");
  process.env.EIGHTS_HOME = bareHome;
  // The probe's 3 s production cap is a cold-spawn of the fake: on a loaded host
  // it degrades to "unavailable" and the branch reads as not taken (#120).
  process.env.PP_ECOSYSTEM_PROBE_TIMEOUT_MS = "60000";
  return async () => {
    await eights.shutdown();
    for (const key of ["PP_EIGHTS_DAEMON", "EIGHTS_HOME", "PP_ECOSYSTEM_DISABLED", "PP_ECOSYSTEM_PROBE_TIMEOUT_MS"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  };
}

// Names the earlier unanchored and suffix checks accepted, or nearly did.
const malformed = (server, tool) => [
  `${server}__${tool}`,
  `mcp__${server}`,
  `mcp__${server}__`,
  `my_${server}__${tool}`,
  `mcp__memory__${server}`,
  `mcp__x__mcp__${server}__${tool}`,
  `mcp__${server}__${tool}!`,
  `mcp__other__${tool}`,
];

// A spend or failure handler is observed by the ledger row it writes, which also
// pins the vendor it attributed the call to.
const ledgerRow = (sql, value) => db().prepare(sql).get(value);

function vendorBranches(vendor) {
  // Any tool of a vendor server is a vendor tool, so suffixes do not apply here.
  const common = { server: `pp_${vendor}`, tool: "critique", lookalikes: malformed };
  return [
    {
      ...common, event: "PreToolUse", name: "enforce-vendor-matrix", env: noVendors,
      payload: () => ({ tool_input: {} }),
      fired: (r) => denied(r) && r.stdout.includes(`pp_${vendor} tools blocked`),
    },
    {
      ...common, event: "PostToolUse", name: "cost-tally",
      payload: () => ({ cwd: projectDir(), session_id: marker(), tool_response: { tokens_in: 1, cost_usd: 0.01 } }),
      fired: (_r, p) => ledgerRow(
        "SELECT producer FROM execution_events WHERE event_kind = 'tool_success_spend' AND session_id = ?",
        p.session_id)?.producer === vendor,
    },
    {
      ...common, event: "PostToolUse", name: "record-attempt",
      payload: () => ({ cwd: projectDir(), tool_response: { direct_cli: true, model: marker() } }),
      fired: (_r, p) => ledgerRow(
        "SELECT producer FROM attempts WHERE model_id = ?", p.tool_response.model)?.producer === vendor,
    },
    {
      ...common, event: "PostToolUseFailure", name: "record-execution-failure",
      payload: () => ({ cwd: projectDir(), session_id: marker(), tool_response: { error: "boom" } }),
      fired: (_r, p) => ledgerRow(
        "SELECT producer FROM execution_events WHERE event_kind = 'tool_failure' AND session_id = ?",
        p.session_id)?.producer === vendor,
    },
  ];
}

const BRANCHES = [
  {
    event: "PreToolUse", name: "enforce-sandbox-policy", server: "pp_codex", tool: "generate",
    env: (env) => { delete env.PP_ALLOW_DANGER; },
    payload: () => ({ tool_input: { sandbox: "danger-full-access" } }),
    fired: denied,
    lookalikes: (server, tool) => [
      ...suffix(server, tool), ...malformed(server, tool),
      "mcp__pp_codex__generate_image", "mcp__pp_codex__critique_generate",
    ],
  },
  {
    // PreToolUse, but non-blocking and wired as mcp_tool.
    event: "PreToolUse", name: "eights-recall-stage", tool: "start_stage",
    inProcess: true, setup: withFakeEights,
    payload: () => ({ cwd: projectDir(), tool_input: { kind: "spec" } }),
    fired: (r) => r.stdout.includes("eights recall (stage=spec)"),
    lookalikes: (server, tool) => [...suffix(server, tool), ...malformed(server, tool)],
  },
  ...vendorBranches("codex"),
  ...vendorBranches("agy"),
];

describe("converted dispatcher checks", () => {
  for (const branch of BRANCHES) defineBranchTests(branch);
});
