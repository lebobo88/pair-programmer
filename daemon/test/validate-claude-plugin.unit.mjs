/**
 * validate-claude-plugin.unit.mjs (pair-programmer#112)
 *
 * The real repo passes scripts/validate-claude-plugin.mjs, and each check goes
 * red on a mutated temp copy.
 *
 * ANTI-STALL: validate() runs in process with an injected file list. The only
 * children are git (real repo and one `git init` fixture) and, when CLAUDE_BIN
 * is set, `claude plugin validate`.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { validate, gitTrackedFiles } from "../../scripts/validate-claude-plugin.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const MANIFEST = ".claude-plugin/plugin.json";
const HOOKS = "hooks/hooks.json";
const TEMPLATE = ".claude/settings.template.json";

const scratch = mkdtempSync(join(tmpdir(), "pp-validate-plugin-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

const FILES = [
  MANIFEST,
  ...gitTrackedFiles(ROOT).filter((f) => /^(\.claude\/(agents|commands|skills)\/|hooks\/hooks\.json$|\.claude\/settings\.template\.json$)/.test(f)),
];

let seq = 0;
/** A temp copy of everything validate() reads, listed as tracked. */
function fixture() {
  const dir = join(scratch, `f${++seq}`);
  for (const file of FILES) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    cpSync(join(ROOT, file), join(dir, file));
  }
  return { dir, tracked: [...FILES] };
}
const read = (dir, file) => JSON.parse(readFileSync(join(dir, file), "utf8"));
const write = (dir, file, text) => {
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), text);
};
function edit(dir, file, mutate) {
  const data = read(dir, file);
  mutate(data);
  write(dir, file, JSON.stringify(data, null, 2));
}
const run = ({ dir, tracked }) => validate(dir, { listTrackedFiles: () => tracked });
const of = (findings, check) => findings.filter((f) => f.check === check);
function assertFinding(findings, check, pattern) {
  assert.ok(
    of(findings, check).some((f) => pattern.test(`${f.path}: ${f.message}`)),
    `no "${check}" finding matching ${pattern}: ${JSON.stringify(findings, null, 2)}`,
  );
}

/** The matcher group of an event whose first hook names `handler`. */
const group = (data, event, handler) =>
  data.hooks[event].find((g) => (g.hooks[0].tool ?? g.hooks[0].command).endsWith(handler));
const commandHook = (data) => data.hooks.SessionStart[0].hooks[0];

test("the real repo has zero findings", () => {
  assert.deepStrictEqual(validate(ROOT), []);
});

test("the unmutated fixture has zero findings", () => {
  assert.deepStrictEqual(run(fixture()), []);
});

test("mutation a: a declared file that does not exist", () => {
  const fx = fixture();
  edit(fx.dir, MANIFEST, (m) => m.agents.push("./.claude/agents/ghost.md"));
  assertFinding(run(fx), "a", /ghost\.md/);
});

test("mutation a: a declared path that is a directory", () => {
  const fx = fixture();
  edit(fx.dir, MANIFEST, (m) => m.commands.push("./.claude/commands/pp"));
  assertFinding(run(fx), "a", /commands\/pp/);
});

test("mutation b1: a declared file that git does not track", () => {
  const fx = fixture();
  fx.tracked = fx.tracked.filter((f) => f !== ".claude/agents/engineer.md");
  assertFinding(run(fx), "b1", /engineer\.md/);
});

test("mutation b2: a tracked source file that is not listed", () => {
  const fx = fixture();
  edit(fx.dir, MANIFEST, (m) => m.skills.shift());
  assertFinding(run(fx), "b2", /skills\/artifact-conventions\/SKILL\.md/);
});

test("mutation c: two commands with one basename", () => {
  const fx = fixture();
  write(fx.dir, ".claude/commands/forge/run.md", "x");
  fx.tracked.push(".claude/commands/forge/run.md");
  edit(fx.dir, MANIFEST, (m) => m.commands.push("./.claude/commands/forge/run.md"));
  assertFinding(run(fx), "c", /"run"/);
});

test("mutation d: hook commands not rooted at the plugin root", () => {
  const bad = {
    project: 'node "$CLAUDE_PROJECT_DIR/daemon/dist/index.js" hook SessionStart daemon-up',
    drive: 'node "C:/pp/daemon/dist/index.js" hook SessionStart daemon-up',
    unc: 'node "\\\\host\\share\\index.js" hook SessionStart daemon-up',
    relative: 'node "daemon/dist/index.js" hook SessionStart daemon-up',
    mixed: 'node "${CLAUDE_PLUGIN_ROOT}/daemon/dist/index.js" --require ./x.js hook SessionStart daemon-up',
  };
  const fx = fixture();
  for (const [label, command] of Object.entries(bad)) {
    edit(fx.dir, HOOKS, (h) => { commandHook(h).command = command; });
    assert.equal(of(run(fx), "d").length, 1, label);
  }
});

test("mutation e: hooks.json drifts from the settings template", () => {
  const fx = fixture();
  edit(fx.dir, HOOKS, (h) => { commandHook(h).timeout += 1; });
  assertFinding(run(fx), "e", /timeout/);
});

test("mutation f: a matcher that drops the plugin forms", () => {
  const fx = fixture();
  edit(fx.dir, HOOKS, (h) => {
    group(h, "PostToolUse", "update_master_plan").matcher ="^mcp__pp_harness__finalize_run$";
  });
  assertFinding(run(fx), "f", /update_master_plan: does not accept mcp__plugin_pp_/);
});

test("(f) a wildcard matcher accepting archive_artifactX is not a finding", () => {
  const fx = fixture();
  edit(fx.dir, HOOKS, (h) => {
    const g = group(h, "PostToolUse", "cost_tally");
    g.matcher = g.matcher.replace("(?:pp_codex|pp_agy)", "(?:pp_harness|pp_codex|pp_agy)");
    assert.ok(new RegExp(g.matcher).test("mcp__pp_harness__archive_artifactX"));
  });
  assert.deepStrictEqual(of(run(fx), "f"), []);
});

test("(f) an exact-tool matcher accepting a suffix is a finding", () => {
  const fx = fixture();
  edit(fx.dir, TEMPLATE, (t) => {
    const g = group(t, "PostToolUse", "hash_artifact");
    g.matcher = g.matcher.replace("archive_artifact", "archive_artifact\\w*");
  });
  assertFinding(run(fx), "f", /hash_artifact: accepts lookalike .*archive_artifactX/);
});

test("(f) a mixed matcher accepting Editor is a finding", () => {
  const fx = fixture();
  edit(fx.dir, HOOKS, (h) => {
    const g = group(h, "PreToolUse", "enforce-no-secrets");
    g.matcher = g.matcher.replace("Edit|", "Edit|Editor|");
  });
  assertFinding(run(fx), "f", /enforce-no-secrets: accepts lookalike Editor/);
});

test("mutation g: an mcpServers script path not rooted at the plugin root", () => {
  const fx = fixture();
  for (const path of ["./daemon/dist/index.js", "${CLAUDE_PLUGIN_ROOT:-.}/daemon/dist/index.js"]) {
    edit(fx.dir, MANIFEST, (m) => { m.mcpServers.pp_codex.args[0] = path; });
    assertFinding(run(fx), "g", /pp_codex/);
  }
});

test("mutation h: a population below its floor", () => {
  const fx = fixture();
  edit(fx.dir, MANIFEST, (m) => m.agents.pop());
  for (const file of [HOOKS, TEMPLATE]) edit(fx.dir, file, (d) => { delete d.hooks.PostToolUseFailure; });
  const findings = run(fx);
  assertFinding(findings, "h", /agents: 41/);
  assertFinding(findings, "h", /36 hooks/);
  assertFinding(findings, "h", /12 pp matchers/);
});

for (const [file, dependents] of [[MANIFEST, ["a", "b1", "b2", "c", "g"]], [HOOKS, ["d", "e"]], [TEMPLATE, ["e"]]]) {
  const breakages = {
    missing: (full) => rmSync(full),
    directory: (full) => { rmSync(full); mkdirSync(full); },
    malformed: (full) => writeFileSync(full, "{ nope"),
    "wrong top-level structure": (full) => writeFileSync(full, "[]"),
  };
  test(`prereq: ${file} yields one finding and no cascade`, () => {
    for (const [label, breakIt] of Object.entries(breakages)) {
      const fx = fixture();
      breakIt(join(fx.dir, file));
      const findings = run(fx);
      assert.deepStrictEqual(findings.map((f) => [f.check, f.path]), [["prereq", file]], label);
      assert.ok(findings[0].message.includes(file), label);
      assert.ok(dependents.every((check) => of(findings, check).length === 0), label);
    }
  });
}

test("never throws: wrong inner structure, invalid regex, throwing lister", () => {
  let fx = fixture();
  edit(fx.dir, MANIFEST, (m) => { m.agents = "nope"; m.commands = [7]; m.mcpServers = { pp_harness: null }; });
  edit(fx.dir, HOOKS, (h) => { h.hooks.Stop = {}; h.hooks.SessionStart = [null]; h.hooks.PreCompact[0].hooks = [null]; });
  let findings = run(fx);
  for (const check of ["a", "d", "g"]) assertFinding(findings, check, /wrong structure|not a/);

  fx = fixture();
  edit(fx.dir, HOOKS, (h) => { group(h, "PostToolUse", "cost_tally").matcher = "("; });
  assertFinding(run(fx), "f", /invalid regular expression/);

  findings = validate(fx.dir, { listTrackedFiles: () => { throw new Error("no git here"); } });
  assertFinding(findings, "b1", /no git here/);
  assert.deepStrictEqual(of(findings, "b2"), []);
});

test("git lister: a tracked extra agent is a b2 finding, an untracked one is not", () => {
  const { dir } = fixture();
  const git = (...args) => execFileSync("git", args, { cwd: dir, shell: false, stdio: "pipe" });
  git("init", "--quiet");
  git("add", "--all");
  write(dir, ".claude/agents/untracked-extra.md", "x");
  write(dir, ".claude/skills/.trash/old/SKILL.md", "x");
  assert.deepStrictEqual(validate(dir), []);

  write(dir, ".claude/agents/tracked-extra.md", "x");
  git("add", ".claude/agents/tracked-extra.md");
  assert.deepStrictEqual(validate(dir).map((f) => [f.check, f.path]), [["b2", ".claude/agents/tracked-extra.md"]]);
});

// ── live: claude plugin validate ────────────────────────────────────────────

/**
 * Why `bin` is not a fully qualified local path on `platform`, or null. On
 * win32 only a drive letter qualifies: "/x" and "\x" are on the current drive.
 */
function claudeBinPathProblem(bin, platform = process.platform) {
  if (!bin) return "CLAUDE_BIN is not set";
  if (/^[\\/]{2}/.test(bin)) return "CLAUDE_BIN is a UNC or device path";
  const qualified = platform === "win32" ? /^[A-Za-z]:[\\/]/.test(bin) : posix.isAbsolute(bin);
  return qualified ? null : "CLAUDE_BIN is not a fully qualified path";
}

/** CLAUDE_BIN is run only when it names an existing file by such a path. */
function claudeBinGate(bin, platform = process.platform) {
  const problem = claudeBinPathProblem(bin, platform);
  if (problem) return problem;
  try {
    return statSync(bin).isFile() ? null : "CLAUDE_BIN is not a regular file";
  } catch {
    return "CLAUDE_BIN does not exist";
  }
}

test("CLAUDE_BIN gate: win32 needs a drive letter", () => {
  for (const bin of [
    "/tools/claude.exe", "\\tools\\claude.exe", "C:tools\\claude.exe", "C:claude.exe", "claude", "claude.exe", "./claude",
  ]) {
    assert.match(String(claudeBinGate(bin, "win32")), /fully qualified/, bin);
  }
  for (const bin of ["C:\\x\\claude.exe", "C:/x/claude.exe"]) {
    assert.equal(claudeBinPathProblem(bin, "win32"), null, bin);
  }
});

test("CLAUDE_BIN gate: posix needs an absolute path", () => {
  assert.equal(claudeBinPathProblem("/usr/bin/claude", "linux"), null);
  for (const bin of ["claude", "./claude", "usr/bin/claude", "C:\\x\\claude.exe"]) {
    assert.match(String(claudeBinGate(bin, "linux")), /fully qualified/, bin);
  }
});

test("CLAUDE_BIN gate: unset, UNC, device and non-file paths", () => {
  for (const platform of ["win32", "linux"]) {
    for (const bin of [undefined, ""]) assert.match(claudeBinGate(bin, platform), /not set/);
    for (const bin of ["\\\\host\\share\\claude.exe", "//host/share/claude", "\\\\?\\C:\\claude.exe", "\\\\.\\NUL"]) {
      assert.match(claudeBinGate(bin, platform), /UNC or device/, bin);
    }
  }
  assert.match(claudeBinGate(join(scratch, "absent")), /does not exist/);
  assert.match(claudeBinGate(scratch), /regular file/);
  assert.equal(claudeBinGate(process.execPath), null);
});

const skip = claudeBinGate(process.env.CLAUDE_BIN);
test("live: claude plugin validate", { skip: skip ?? false }, () => {
  execFileSync(process.env.CLAUDE_BIN, ["plugin", "validate", ROOT], { shell: false, stdio: "pipe", timeout: 60_000 });
});
