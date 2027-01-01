/**
 * plugin-install.acceptance.mjs (pair-programmer#119)
 *
 * Installs the committed tree as a Claude Code plugin from a git source, into a
 * temporary CLAUDE_CONFIG_DIR and HOME, then starts pp_harness the way the
 * plugin declares it and asks for tools/list. Needs git, npm, the network and
 * CLAUDE_BIN (default `claude`), so it is opt-in and not part of `npm test`:
 *
 *   RUN_INSTALL_ACCEPTANCE=1 node --test test/plugin-install.acceptance.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLAUDE = process.env.CLAUDE_BIN ?? "claude";

/** initialize + tools/list over stdio; resolves with the tool names. */
function listTools(command, args, env, cwd) {
  const child = spawn(command, args, { env, cwd, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  let buffer = "";
  child.stderr.on("data", (d) => (stderr += d));
  const send = (message) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no tools/list answer\n${stderr}`)), 600_000);
    child.on("exit", (code) => reject(new Error(`server exited ${code}\n${stderr}`)));
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      for (let nl; (nl = buffer.indexOf("\n")) >= 0; buffer = buffer.slice(nl + 1)) {
        const message = JSON.parse(buffer.slice(0, nl));
        if (message.id === 1) {
          send({ method: "notifications/initialized" });
          send({ id: 2, method: "tools/list" });
        } else if (message.method === "notifications/tools/list_changed") {
          send({ id: 2, method: "tools/list" });
        } else if (message.id === 2 && message.result.tools.length > 0) {
          // An empty list is the launcher's answer while it builds.
          clearTimeout(timer);
          resolve(message.result.tools.map((t) => t.name));
        }
      }
    });
    send({
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "acceptance", version: "0" } },
    });
  }).finally(() => child.kill());
}

test(
  "install from a git source, then pp_harness answers tools/list with no manual build",
  { skip: process.env.RUN_INSTALL_ACCEPTANCE === "1" ? false : "set RUN_INSTALL_ACCEPTANCE=1", timeout: 900_000 },
  async (t) => {
    const scratch = mkdtempSync(join(tmpdir(), "pp-install-"));
    t.after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }));
    const dir = (name) => {
      const path = join(scratch, name);
      mkdirSync(path);
      return path;
    };
    const home = dir("home");
    const project = dir("project");
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      CLAUDE_CONFIG_DIR: dir("config"),
      PP_HOME: dir("pp-home"),
      PP_ECOSYSTEM_DISABLED: "1",
    };
    delete env.PP_DB_PATH;
    delete env.CLAUDE_PLUGIN_ROOT;
    delete env.CLAUDE_PLUGIN_DATA;
    delete env.CLAUDE_CODE_PLUGIN_CACHE_DIR;
    const run = (command, args, cwd = project) =>
      execFileSync(command, args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 300_000 });

    // The committed tree, as a tag clone would have it.
    const repo = join(scratch, "repo");
    run("git", ["clone", "--quiet", "--no-local", ROOT, repo]);
    const source = { source: "url", url: pathToFileURL(repo).href };
    const market = dir("market");
    mkdirSync(join(market, ".claude-plugin"));
    writeFileSync(
      join(market, ".claude-plugin", "marketplace.json"),
      JSON.stringify({ name: "pp-acceptance", owner: { name: "acceptance" }, plugins: [{ name: "pp", source }] }),
    );

    t.diagnostic(run(CLAUDE, ["--version"]).trim());
    run(CLAUDE, ["plugin", "marketplace", "add", market]);
    run(CLAUDE, ["plugin", "install", "pp@pp-acceptance"]);
    const records = JSON.parse(readFileSync(join(env.CLAUDE_CONFIG_DIR, "plugins", "installed_plugins.json"), "utf8"));
    const installPath = records.plugins["pp@pp-acceptance"][0].installPath;
    assert.ok(!existsSync(join(installPath, "daemon", "dist")), "a fresh install has no dist");
    assert.ok(!existsSync(join(installPath, "daemon", "node_modules")), "a fresh install has no node_modules");

    // `claude mcp list` only starts servers in a trusted folder. This is the
    // temporary config dir's own record.
    const configFile = join(env.CLAUDE_CONFIG_DIR, ".claude.json");
    const config = existsSync(configFile) ? JSON.parse(readFileSync(configFile, "utf8")) : {};
    const trusted = [project, realpathSync.native(project)].flatMap((p) => [p, p.replaceAll("\\", "/")]);
    config.projects = Object.fromEntries(trusted.map((p) => [p, { hasTrustDialogAccepted: true }]));
    writeFileSync(configFile, JSON.stringify(config));

    // What a user's first session sees, with Claude Code's default MCP timeout.
    const connected = (list) => {
      for (const name of ["pp_harness", "pp_codex", "pp_agy"]) {
        assert.match(list, new RegExp(`plugin:pp:${name}:.*ensure-daemon\\.mjs.*Connected`), list);
      }
    };
    const installed = Date.now();
    const first = run(CLAUDE, ["mcp", "list"]);
    t.diagnostic(`unbuilt: ${first.trim()}`);
    connected(first);

    const manifest = JSON.parse(readFileSync(join(installPath, ".claude-plugin", "plugin.json"), "utf8"));
    const server = manifest.mcpServers.pp_harness;
    const args = server.args.map((a) => a.replaceAll("${CLAUDE_PLUGIN_ROOT}", installPath));

    const tools = await listTools(process.execPath, args, env, project);
    t.diagnostic(`built, tools listed ${((Date.now() - installed) / 1000).toFixed(1)} s after the first connect`);
    assert.ok(tools.includes("start_run"), tools.join(", "));
    t.diagnostic(`${tools.length} tools`);

    // The command hook form, now built, and Claude Code's own connection check.
    const hook = execFileSync(process.execPath, [args[0], "hook", "UserPromptSubmit", "risk-flag"], {
      cwd: project, env, input: '{"prompt":"hi"}', encoding: "utf8", timeout: 60_000,
    });
    assert.doesNotMatch(hook, /still building|build failed/);
    // A guard on the built install runs the real handler (execFileSync throws on exit 2).
    execFileSync(process.execPath, [args[0], "hook", "PreToolUse", "block-destructive-shell"], {
      cwd: project, env, input: '{"tool_name":"Bash","tool_input":{"command":"ls"}}', encoding: "utf8", timeout: 60_000,
    });
    const list = run(CLAUDE, ["mcp", "list"]);
    t.diagnostic(list.trim());
    connected(list);
  },
);
