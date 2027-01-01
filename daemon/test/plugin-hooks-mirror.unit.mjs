// hooks/hooks.json (Claude Code plugin) must equal the project-scope template
// except for the two things plugin packaging changes: the daemon path and the
// MCP server name. A plugin's own server is addressed by a mcp_tool hook as
// `plugin:<plugin>:<server>` (https://code.claude.com/docs/en/hooks, "MCP tool
// hook fields"); the bare key is skipped as "not connected".
import { it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (...p) => JSON.parse(readFileSync(join(ROOT, ...p), "utf8"));

it("plugin hooks mirror the template, targeting the plugin-scoped pp_harness server", () => {
  const plugin = read(".claude-plugin", "plugin.json");
  const expected = read(".claude", "settings.template.json").hooks;
  let mcpTools = 0;
  for (const groups of Object.values(expected)) {
    for (const hook of groups.flatMap((g) => g.hooks)) {
      if (hook.type === "command") {
        hook.command = hook.command.replace("__PP_DAEMON__", "${CLAUDE_PLUGIN_ROOT}/scripts/ensure-daemon.mjs");
      } else if (hook.type === "mcp_tool") {
        assert.ok(plugin.mcpServers[hook.server], `plugin does not ship MCP server ${hook.server}`);
        hook.server = `plugin:${plugin.name}:${hook.server}`;
        mcpTools++;
      }
    }
  }
  assert.ok(mcpTools > 0, "sanity: the template wires mcp_tool hooks");
  assert.deepStrictEqual(read("hooks", "hooks.json").hooks, expected);
});
