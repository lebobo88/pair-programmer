#!/usr/bin/env node
// Validates the Claude Code plugin packaging (pair-programmer#112):
// .claude-plugin/plugin.json, hooks/hooks.json and .claude/settings.template.json.
//
//   node scripts/validate-claude-plugin.mjs [repoRoot]
//
// validate() returns findings [{check, path, message}] and never throws.
//
//   prereq  the three JSON files load and have the expected top-level shape
//   a       every manifest-declared path is an existing regular file
//   b1      every manifest entry is git-tracked
//   b2      every git-tracked file under the source directories is listed
//   c       no duplicate command basenames
//   d       every hook command is rooted at ${CLAUDE_PLUGIN_ROOT}
//   e       hooks.json equals the settings template but for the substitutions
//   f       pp matchers accept the four tool-name forms and reject lookalikes
//   g       mcpServers script arguments are rooted at ${CLAUDE_PLUGIN_ROOT}
//   h       non-vacuity floors
//
// A skills entry names a directory; the file that (a) and (b1) look at is its
// SKILL.md.

import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { FORMS, MIXED, PP_GROUPS, handlerId, shared, suffix } from "./lib/pp-tool-name-tables.mjs";

const MANIFEST = ".claude-plugin/plugin.json";
const HOOKS = "hooks/hooks.json";
const TEMPLATE = ".claude/settings.template.json";

const ROOT_VAR = "${CLAUDE_PLUGIN_ROOT}";
const DAEMON_PLACEHOLDER = "__PP_DAEMON__";
// The plugin starts the daemon through the build-on-first-start launcher.
const LAUNCHER = "scripts/ensure-daemon.mjs";
const SOURCE_DIRS = { agents: ".claude/agents/", commands: ".claude/commands/", skills: ".claude/skills/" };
const FLOORS = { agents: 42, commands: 24, skills: 11 };
const HOOK_COUNT = 37;
const MIN_PP_MATCHERS = 13;

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const reasonOf = (err) => (err instanceof Error ? err.message : String(err));

export function gitTrackedFiles(repoRoot) {
  const out = execFileSync("git", ["ls-files", "-z"], {
    cwd: repoRoot,
    shell: false,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return out.split("\0").filter(Boolean);
}

function isRegularFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** The parsed file, or undefined after exactly one `prereq` finding. */
function load(repoRoot, file, needsHooksObject, add) {
  const fail = (reason) => void add("prereq", file, `${file}: ${reason}`);
  let data;
  try {
    const full = join(repoRoot, file);
    if (statSync(full).isDirectory()) return fail("is a directory, not a file");
    data = JSON.parse(readFileSync(full, "utf8").replace(/^\uFEFF/, ""));
  } catch (err) {
    if (err?.code === "ENOENT") return fail("file is missing");
    if (err instanceof SyntaxError) return fail(`malformed JSON: ${err.message}`);
    return fail(`unreadable: ${reasonOf(err)}`);
  }
  if (!isObject(data)) return fail("wrong structure: the top level is not an object");
  if (needsHooksObject && !isObject(data.hooks)) return fail('wrong structure: "hooks" is not an object');
  return data;
}

/**
 * The manifest's declared paths as {kind, declared, file}, plus the kinds whose
 * list is unusable (so later checks do not report every file as unlisted).
 */
function declaredPaths(manifest, add) {
  const entries = [];
  const broken = new Set();
  const take = (kind, value) => {
    if (typeof value !== "string" || !value.startsWith("./")) {
      add("a", MANIFEST, `${kind} entry ${JSON.stringify(value)} is not a "./" relative path`);
      return;
    }
    const clean = posix.normalize(value).replace(/\/$/, "");
    if (clean === ".." || clean.startsWith("../") || value.includes("\\")) {
      add("a", value, `${kind} entry leaves the plugin root or uses a backslash`);
      return;
    }
    entries.push({ kind, declared: clean, file: kind === "skills" ? `${clean}/SKILL.md` : clean });
  };
  for (const kind of Object.keys(SOURCE_DIRS)) {
    if (!Array.isArray(manifest[kind])) {
      add("a", MANIFEST, `wrong structure: "${kind}" is not an array`);
      broken.add(kind);
      continue;
    }
    for (const value of manifest[kind]) take(kind, value);
  }
  take("hooks", manifest.hooks);
  return { entries, broken };
}

/** Every hook entry of a hooks object as {event, group, hook}. */
function hookEntries(data, file, check, add) {
  const out = [];
  for (const [event, groups] of Object.entries(data.hooks)) {
    if (!Array.isArray(groups)) {
      add(check, file, `wrong structure: hooks.${event} is not an array`);
      continue;
    }
    groups.forEach((group, i) => {
      if (!isObject(group) || !Array.isArray(group.hooks) || !group.hooks.every(isObject)) {
        add(check, file, `wrong structure: hooks.${event}[${i}] has no array of hook objects`);
        return;
      }
      for (const hook of group.hooks) out.push({ event, group, hook });
    });
  }
  return out;
}

// Splits a command line, keeping quoted runs together and dropping the quotes.
const tokens = (command) =>
  [...command.matchAll(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g)].map((m) => m[0].replace(/["']/g, ""));

const isRooted = (p) => p.startsWith(`${ROOT_VAR}/`) && !p.split(/[\\/]/).includes("..");
const looksLikePath = (p) => /[\\/]/.test(p) || /\.(?:[cm]?js|ts|ps1|sh|py|cmd|bat|exe)$/i.test(p);
// "--flag=value" is judged by its value.
const valueOf = (arg) => (arg.startsWith("-") ? arg.slice(arg.indexOf("=") + 1 || arg.length) : arg);

function commandProblem(hook) {
  const { command, args = [] } = hook;
  if (typeof command !== "string" || !Array.isArray(args) || !args.every((a) => typeof a === "string")) {
    return "wrong structure: command must be a string and args an array of strings";
  }
  const all = [command, ...args].join(" ");
  if (/CLAUDE_PROJECT_DIR/.test(all)) return "uses CLAUDE_PROJECT_DIR";
  if (/(?:^|[\s"'=])[A-Za-z]:/.test(all)) return "contains a drive-letter path";
  if (/(?:^|[\s"'=])(?:\\\\|\/\/)/.test(all)) return "contains a UNC path";
  if (!all.includes(ROOT_VAR)) return `does not use ${ROOT_VAR}`;
  const stray = [...tokens(command), ...args].map(valueOf).find((t) => looksLikePath(t) && !isRooted(t));
  return stray === undefined ? null : `path "${stray}" is not under ${ROOT_VAR}`;
}

/** The template's hooks as the plugin should ship them. */
function substituted(value) {
  if (typeof value === "string") return value.split(DAEMON_PLACEHOLDER).join(`${ROOT_VAR}/${LAUNCHER}`);
  if (Array.isArray(value)) return value.map(substituted);
  if (!isObject(value)) return value;
  const out = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substituted(v)]));
  if (out.type === "mcp_tool" && out.server === "pp_harness") out.server = "plugin:pp:pp_harness";
  return out;
}

/** Where two JSON values first differ. */
function firstDifference(a, b, at = "hooks") {
  if (a !== null && b !== null && typeof a === "object" && typeof b === "object") {
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (!isDeepStrictEqual(a[key], b[key])) return firstDifference(a[key], b[key], `${at}.${key}`);
    }
  }
  return `${at}: expected ${JSON.stringify(a)}, found ${JSON.stringify(b)}`;
}

/** The pp matcher groups of a file: those naming pp_ or wiring a known pp handler. */
function ppMatcherGroups(data, file, check, add) {
  const out = new Map();
  for (const { event, group, hook } of hookEntries(data, file, check, add)) {
    if (group.matcher === undefined || out.has(group)) continue;
    if (typeof group.matcher !== "string") {
      add(check, file, `wrong structure: a ${event} matcher is not a string`);
      continue;
    }
    const named = typeof (hook.type === "mcp_tool" ? hook.tool : hook.command) === "string";
    const id = named ? handlerId(event, hook) : `${event}/<unnamed>`;
    if (group.matcher.includes("pp_") || Object.hasOwn(PP_GROUPS, id)) out.set(group, { id, matcher: group.matcher });
  }
  return [...out.values()];
}

function matcherProblems({ id, matcher }) {
  if (!Object.hasOwn(PP_GROUPS, id)) return [`unclassified pp matcher group ${id}`];
  let re;
  try {
    re = new RegExp(matcher);
  } catch (err) {
    return [`${id}: invalid regular expression: ${reasonOf(err)}`];
  }
  const { kind, targets, builtins = [] } = PP_GROUPS[id];
  const accept = [...builtins];
  const reject = kind === "mixed" ? [...MIXED] : [];
  for (const [server, tool] of targets) {
    accept.push(...FORMS.map((form) => `${form}${server}__${tool}`));
    reject.push(...shared(server, tool));
    if (kind !== "wildcard") reject.push(...suffix(server, tool));
  }
  const missed = accept.filter((name) => !re.test(name));
  const leaked = reject.filter((name) => re.test(name));
  const problems = [];
  if (missed.length) problems.push(`${id}: does not accept ${missed.join(", ")}`);
  if (leaked.length) problems.push(`${id}: accepts lookalike ${leaked.join(", ")}`);
  return problems;
}

export function validate(repoRoot, { listTrackedFiles = gitTrackedFiles } = {}) {
  const findings = [];
  const add = (check, path, message) => void findings.push({ check, path, message });
  // A check that hits something unforeseen reports it rather than throwing.
  const guard = (check, path, fn) => {
    try {
      return fn();
    } catch (err) {
      add(check, path, `check could not complete: ${reasonOf(err)}`);
      return undefined;
    }
  };

  const manifest = load(repoRoot, MANIFEST, false, add);
  const hooks = load(repoRoot, HOOKS, true, add);
  const template = load(repoRoot, TEMPLATE, true, add);

  if (manifest) {
    const { entries, broken } = guard("a", MANIFEST, () => declaredPaths(manifest, add)) ??
      { entries: [], broken: new Set(Object.keys(SOURCE_DIRS)) };

    guard("a", MANIFEST, () => {
      for (const { kind, declared, file } of entries) {
        // An unloadable hooks file already has its prereq finding.
        if (!hooks && file === HOOKS) continue;
        if (!isRegularFile(join(repoRoot, file))) {
          add("a", declared, `${kind} entry: ${file} does not exist or is not a regular file`);
        }
      }
    });

    const tracked = guard("b1", ".", () => new Set(listTrackedFiles(repoRoot).map((p) => p.replace(/\\/g, "/"))));
    if (tracked) {
      guard("b1", MANIFEST, () => {
        for (const { kind, declared, file } of entries) {
          if (!tracked.has(file)) add("b1", declared, `${kind} entry: ${file} is not tracked by git`);
        }
      });
      guard("b2", MANIFEST, () => {
        for (const [kind, dir] of Object.entries(SOURCE_DIRS)) {
          if (broken.has(kind)) continue;
          const listed = entries.filter((e) => e.kind === kind).map((e) => e.declared);
          // A listed skill directory covers every file inside it.
          const covers = kind === "skills"
            ? (file) => listed.some((d) => file.startsWith(`${d}/`))
            : (file) => listed.includes(file);
          for (const file of tracked) {
            if (file.startsWith(dir) && !covers(file)) add("b2", file, `tracked but not listed in "${kind}"`);
          }
        }
      });
    }

    guard("c", MANIFEST, () => {
      const seen = new Map();
      for (const { kind, declared } of entries) {
        if (kind !== "commands") continue;
        const name = posix.basename(declared, ".md").toLowerCase();
        if (seen.has(name)) add("c", declared, `command basename "${name}" is also declared by ${seen.get(name)}`);
        else seen.set(name, declared);
      }
    });

    guard("g", MANIFEST, () => {
      const servers = manifest.mcpServers;
      if (!isObject(servers) || Object.keys(servers).length === 0) {
        add("g", MANIFEST, 'wrong structure: "mcpServers" is not a non-empty object');
        return;
      }
      for (const [name, server] of Object.entries(servers)) {
        const { command, args } = isObject(server) ? server : {};
        if (typeof command !== "string" || !Array.isArray(args) || !args.every((a) => typeof a === "string")) {
          add("g", MANIFEST, `wrong structure: mcpServers.${name} needs a string command and string args`);
          continue;
        }
        if (/[\\/]/.test(command) && !isRooted(command)) {
          add("g", MANIFEST, `mcpServers.${name}: command path "${command}" is not under ${ROOT_VAR}`);
        }
        const paths = args.map(valueOf).filter(looksLikePath);
        if (paths.length === 0) add("g", MANIFEST, `mcpServers.${name}: no script path argument`);
        for (const path of paths) {
          if (!isRooted(path)) add("g", MANIFEST, `mcpServers.${name}: "${path}" is not under ${ROOT_VAR}`);
        }
      }
    });

    guard("h", MANIFEST, () => {
      for (const [kind, floor] of Object.entries(FLOORS)) {
        const count = new Set(entries.filter((e) => e.kind === kind).map((e) => e.declared)).size;
        if (count < floor) add("h", MANIFEST, `${kind}: ${count} distinct entries, expected at least ${floor}`);
      }
    });
  }

  if (hooks) {
    guard("d", HOOKS, () => {
      for (const { event, hook } of hookEntries(hooks, HOOKS, "d", add)) {
        if (hook.type !== "command") continue;
        const problem = commandProblem(hook);
        if (problem) add("d", HOOKS, `${event} command ${JSON.stringify(hook.command)}: ${problem}`);
      }
    });
    guard("h", HOOKS, () => {
      const count = hookEntries(hooks, HOOKS, "h", () => {}).length;
      if (count !== HOOK_COUNT) add("h", HOOKS, `${count} hooks, expected ${HOOK_COUNT}`);
    });
  }

  if (hooks && template) {
    guard("e", HOOKS, () => {
      const expected = substituted(template.hooks);
      if (!isDeepStrictEqual(expected, hooks.hooks)) {
        add("e", HOOKS, `differs from ${TEMPLATE} at ${firstDifference(expected, hooks.hooks)}`);
      }
    });
  }

  const ppCounts = new Map();
  for (const [file, data] of [[HOOKS, hooks], [TEMPLATE, template]]) {
    if (!data) continue;
    guard("f", file, () => {
      const groups = ppMatcherGroups(data, file, "f", add);
      ppCounts.set(file, groups.length);
      for (const group of groups) {
        for (const problem of matcherProblems(group)) add("f", file, problem);
      }
    });
  }
  for (const [file, count] of ppCounts) {
    if (count < MIN_PP_MATCHERS) add("h", file, `${count} pp matchers, expected at least ${MIN_PP_MATCHERS}`);
  }
  if (ppCounts.size === 2 && ppCounts.get(HOOKS) !== ppCounts.get(TEMPLATE)) {
    add("h", HOOKS, `${ppCounts.get(HOOKS)} pp matchers but ${TEMPLATE} has ${ppCounts.get(TEMPLATE)}`);
  }

  return findings;
}

function invokedDirectly() {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  const repoRoot = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), ".."));
  const findings = validate(repoRoot);
  for (const f of findings) console.log(`[${f.check}] ${f.path}: ${f.message}`);
  console.log(`validate-claude-plugin: ${findings.length} finding(s)`);
  process.exitCode = findings.length ? 1 : 0;
}
