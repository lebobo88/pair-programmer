// The accepted forms, lookalike names and matcher groups for pp MCP tools
// (pair-programmer#90). One copy, read by scripts/validate-claude-plugin.mjs and
// by daemon/test/pp-tool-name*.unit.mjs. Pure data: importing it has no effects.

export const FORMS = [
  "mcp__",
  "mcp__plugin_pp_",
  "mcp__hydra_gateway__",
  "mcp__plugin_hydra_hydra_gateway__",
  "mcp__plugin_a-b_9_hydra_gateway__",
];

/** Lookalikes that every pp matcher rejects. */
export const shared = (server, tool) => [
  `mcp__plugin__hydra_gateway__${server}__${tool}`,
  `mcp__plugin_foo_${server}__${tool}`,
  `xmcp__${server}__${tool}`,
  `mcp__${server}x__${tool}`,
  `mcp__evil_hydra_gateway__${server}__${tool}`,
];
/** Lookalikes that only an exact-tool (or mixed) matcher rejects. */
export const suffix = (server, tool) =>
  FORMS.flatMap((form) => [`${form}${server}__${tool}X`, `${form}${server}__${tool}_x`]);
/** Lookalikes of the built-in tools in a mixed matcher. */
export const MIXED = ["Editor", "EditX"];

const WILDCARD = { kind: "wildcard", targets: [["pp_codex", "critique"], ["pp_codex", "generate"], ["pp_agy", "critique"], ["pp_agy", "generate"]] };
const exact = (tool, server = "pp_harness") => ({ kind: "exact", targets: [[server, tool]] });
const mixed = (builtins) => ({ kind: "mixed", targets: [["pp_harness", "archive_artifact"]], builtins });

/** Every pp matcher group, keyed by the handler it wires. */
export const PP_GROUPS = {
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

/** The PP_GROUPS key for one hook entry of an event. */
export function handlerId(event, hook) {
  if (hook.type === "mcp_tool") return `${event}/${hook.tool.replace(`hook_${event}_`, "")}`;
  return `${event}/${hook.command.split(/\s+/).at(-1)}`;
}
