/**
 * Canonical form of a pp MCP tool name (pair-programmer#90).
 *
 * The same pp tool reaches a hook under four names:
 *   mcp__<server>__<tool>                            direct registration
 *   mcp__plugin_pp_<server>__<tool>                  shipped by the pp plugin
 *   mcp__hydra_gateway__<server>__<tool>             through the Hydra gateway
 *   mcp__plugin_<p>_hydra_gateway__<server>__<tool>  through a plugin-shipped gateway
 *
 * The pp-own plugin form accepts ONLY the plugin name `pp`. Only the pp plugin
 * manifest declares these servers, and any other plugin reaches pp only through
 * a gateway, which the fourth form covers. Accepting another plugin name would
 * let a foreign plugin's own same-named server pass pp-gated hooks.
 *
 * The matchers in .claude/settings.template.json and hooks/hooks.json accept the
 * same four prefixes; test/pp-tool-name.unit.mjs checks both.
 */
/** Direct-form names the dispatcher compares a normalized tool name against. */
export const PP_ARCHIVE_ARTIFACT = "mcp__pp_harness__archive_artifact";
export const PP_RECORD_VERDICT = "mcp__pp_harness__record_verdict";
export const PP_FINALIZE_RUN = "mcp__pp_harness__finalize_run";
export const PP_START_STAGE = "mcp__pp_harness__start_stage";
export const PP_CODEX_GENERATE = "mcp__pp_codex__generate";

const PP_TOOL_NAME_RE =
  /^mcp__(?:plugin_pp_|hydra_gateway__|plugin_[A-Za-z0-9][A-Za-z0-9_-]*_hydra_gateway__)?((?:pp_harness|pp_codex|pp_agy)__[A-Za-z0-9_]+)$/;

/** Maps the four forms to the direct form; any other input is returned unchanged. */
export function normalizePpToolName(name: string): string {
  const match = PP_TOOL_NAME_RE.exec(name);
  return match ? `mcp__${match[1]}` : name;
}

const PP_VENDOR_TOOL_RE = /^mcp__pp_(codex|agy)__[A-Za-z0-9_]+$/;

/** The vendor lane a tool belongs to, or null if it is not a pp_codex / pp_agy tool. */
export function ppVendorOf(name: string): "codex" | "agy" | null {
  const match = PP_VENDOR_TOOL_RE.exec(normalizePpToolName(name));
  return match ? (match[1] as "codex" | "agy") : null;
}
