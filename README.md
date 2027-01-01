# pair-programmer

**Multi-agent coding harness with tiered model validation, taxonomy enforcement, and best-of-N generation.**

A TypeScript daemon that orchestrates code generation across Claude, OpenAI Codex (GPT), and Google (via the Antigravity CLI, agy) with tiered validation:

- **Critical gates** (spec, design, security, contracts) → judged by a *different vendor* from the generator
- **Lower-stakes gates** (code style, docs, lint) → judged by a different model from the *same* vendor (Codex same-vendor upgrades to cross-vendor when the generator used GPT-5.4; agy may fall back to same-model when no alternative exists)

Supports Claude Code and GitHub Copilot CLI as entrypoints. Enforces a 16-section software development taxonomy on every task.

> **Architecture diagrams** (C1 system context, C2 containers, run lifecycle, C3 subsystems, and the judging concepts) live in [`ARCHITECTURE.md`](ARCHITECTURE.md) as native Mermaid blocks with ASCII fallbacks.

```mermaid
%%{init: {'theme':'dark'}}%%
graph LR
    CC["Claude Code / Copilot CLI"] --> H["pp-daemon"]
    H --> HARNESS["pp_harness (75 tools)"]
    H --> CODEX["pp_codex → Codex CLI"]
    H --> AGY["pp_agy → Antigravity CLI (agy)"]
    H --> HTTP["HTTP control plane<br/>127.0.0.1:7878"]
    H --> DB[("SQLite ~/.pp-harness")]
```

---

## How It Works

pair-programmer wraps a structured lifecycle around every coding task — from a one-line bug fix to a multi-stage feature build. The daemon manages state, routes generation to sub-agents, and gates artifacts through tiered judging (cross-vendor for critical gates, same-vendor-different-model for code/docs) before they ship.

The full nine-phase run lifecycle (triage → profile → taxonomy → stage loop → missability → master-plan patch → finalize) is diagrammed as a `stateDiagram-v2` in [`ARCHITECTURE.md` §3](ARCHITECTURE.md#3-run-lifecycle-9-phases).

### Key Concepts

| Concept | What it does |
|---------|-------------|
| **16-Section Taxonomy** | Every task maps to sections of [`taxonomy_blueprint.md`](taxonomy_blueprint.md) — discovery, spec, architecture, contracts, code, security, tests, docs, and more. The harness ensures no section is skipped when the profile requires it. |
| **Cross-Vendor Judging** | *Every* gate requires a judge from a different vendor than the generator (JUDGE-1, `CONSTITUTION.md` Article V as amended 2026-10-03, SHA `27ae414d`). Defaults: Codex `gpt-6.1-sol` @ medium and agy `gemini-4-hydrogen-medium` @ medium; `escalate: true` selects Codex `gpt-6-astra` @ medium (agy has no separate escalated model). Article V still names the retired agy id `gemini-3.8-flash-medium` and awaits a HITL amendment (pair-programmer#104). The same-vendor lane is supplementary and never closes a stage; identical generator/judge model ids are rejected for every producer. Operators may override the judge with `--judge-vendor` / `--judge-model` / `--judge-effort` / `--judge-escalate` / `--judge-reason` on `/pp:run`, `/pp:team`, `/pp:best-of`, `/pp:gate`, `/pp:retry` and `/pp:review` — allow-listed values only, source + reason recorded on the verdict, never a downgrade to same-vendor (JUDGE-1a). |
| **Reflexion ×1** | On judge failure, the critique is fed back to the generator for exactly one retry. If it fails again, the stage surfaces for human review. Maximum 6 validator calls per run. |
| **Best-of-N + Borda Count** | For major-scope requests, fan out to N parallel candidates (different model/seed mix in isolated git worktrees). A tournament judge picks the winner via Borda count + diff-entropy analysis. |
| **Missability Gates** | Before finalization, 56 checks verify non-functional requirements: authorization models, data retention, rollout reversibility, accessibility, console cert compliance, and more. |
| **PROJECT_MASTER.md** | A 20-section living document auto-scaffolded per project and patched by every finalized run — accumulates architecture decisions, API contracts, threat models, and operational runbooks over time. |

<details>
<summary>Run lifecycle (Mermaid)</summary>

```mermaid
sequenceDiagram
    participant U as User
    participant H as Harness
    participant G as Generator (Claude/Codex/agy)
    participant J as Cross-Vendor Judge
    U->>H: /pp:run "request"
    H->>H: Triage → Profile Detect → Taxonomy Map
    loop Stage Loop (spec → arch → code → tests → docs)
        H->>G: Generate artifact
        H->>J: Validate (tiered: cross-vendor or same-vendor)
        alt Pass
            H->>H: Archive artifact
        else Fail
            H->>G: Reflexion retry (critique fed back)
            H->>J: Re-judge (1 retry max)
        end
    end
    H->>H: Missability gates (56 checks)
    H->>H: Patch PROJECT_MASTER.md
    H->>U: Finalize (complete | surfaced)
```

</details>

---

## Ecosystem Integration

pair-programmer operates as the **engineering squad** within a larger multi-agent ecosystem. It works fully standalone, but gains cross-squad coordination, persistent memory, and governance enforcement when connected to sibling services. See the C1 system-context diagram in [`ARCHITECTURE.md` §1](ARCHITECTURE.md#1-c1--system-context).

| System | Role | Integration |
|--------|------|-------------|
| [**Hydra**](https://github.com/lebobo88/Hydra) | Multi-squad LangGraph supervisor | Dispatches `DevTask` envelopes to pair-programmer; receives `DECISION_RECORD` replies. Bidirectional via TheEights envelope store. |
| [**TheEights**](https://github.com/lebobo88/TheEights) | Memory fabric + evolution daemon | Stores episodic memory (runs, verdicts, artifacts), serves prior critiques for cross-run Reflexion, manages evolution proposals, and provides the audit chain. |
| [**AgentSmith**](https://github.com/lebobo88/AgentSmith) | Meta-governance + invariant enforcement | Validates pair-programmer's `.claude/` artifacts against 10 immutable invariants. Schema inspection, quarantine on drift, constitutional attestation. |
| [**ExecutiveSuite**](https://github.com/lebobo88/ExecutiveSuite) | C-Suite decision support | Receives `CSuiteDecisionPacket` envelopes for strategic framing on major-tier enterprise/AI requests. Advisory, not blocking. |
| [**RLM-Creative**](https://github.com/lebobo88/RLM-Creative) | Brand & visual workflows | Receives `CreativeBrief` envelopes for visual-direction-advisory on UX surfaces. Advisory. |
| [**MarketBliss**](https://github.com/lebobo88/MarketBliss) | Marketing strategy & brand voice | Receives `CreativeBrief` envelopes for brand-voice-check on customer-facing copy. Advisory. |
| [**Senate**](https://github.com/lebobo88/Senate) | PhD-level legal wing — "the Curia" | A sibling Hydra squad (`legal-compliance`): 12 jurists (9 primary + 3 consilium) under the Twelve Tables, resolving conflict by the Law of Citations (Papinian breaks ties; dissents preserved) gatekept by the Tribune's Veto (HITL). Coordinates with pair-programmer through Hydra, not directly. Active. |
| [**Xenia**](https://github.com/lebobo88/Xenia-Support) | Customer-support — "the Hearth" | A sibling Hydra squad (`customer-support`): an 11-agent crew for ticket triage, recommendation, VoC, and approval-gated execution with WS-AUTH capability enforcement. Coordinates with pair-programmer through Hydra, not directly. Active. |
| [**AgentMesh**](https://github.com/lebobo88/AgentMesh) | Binding control plane (the tenth layer) | The thin, governed control plane that unifies all nine sibling systems behind ONE registry (`~/.agentmesh/state.db`; sole writer of `~/.hydra/backends.json`), ONE lifecycle supervisor (Win32 Job Objects + crash-loop breaker + health probes), ONE audit timeline, ONE protocol edge (A2A / REST / MCP-over-HTTP), and ONE operator console. pair-programmer **enrolls** by shipping [`mesh-manifest.yaml`](mesh-manifest.yaml) (fail-closed: JSON-Schema + constitution attestation + AgentSmith inspection). AgentMesh routes and observes but enforces no governance of its own — authority stays TheEights → AgentSmith → Hydra. |

**Graceful degradation**: pair-programmer operates fully standalone when ecosystem services are offline — cross-run memory, advisory envelopes, and evolution proposals degrade to no-ops, but the core generation/judging/missability lifecycle is unaffected. All external calls are null-tolerant with circuit breakers; the daemon never blocks on a peer that isn't responding.

---

## Quick Start

### Prerequisites

- **Node.js 26.12.1+** and npm
- **Git** (worktrees used for best-of-N isolation)
- At least one external CLI for cross-vendor judging:
  - Codex CLI: `npm i -g @openai/codex` + `OPENAI_API_KEY`
  - Antigravity CLI (agy): install (`irm https://antigravity.google/cli/install.ps1 | iex` on Windows PowerShell, or `curl -fsSL https://antigravity.google/cli/install.sh | bash` on macOS/Linux), then run `agy` once to complete interactive Google Sign-In (no separate `auth` subcommand) — or set `GEMINI_API_KEY` / `ANTIGRAVITY_API_KEY` for headless auth

### Build

```bash
cd daemon
npm install
npm run build
```

### First Run (Claude Code)

```bash
# Health check — confirms CLIs, DB, vendor matrix
/pp:doctor

# Single-agent run with cross-vendor judge
/pp:run "add input validation to the signup handler"

# Best-of-3 with Borda count winner selection
/pp:best-of 3 "refactor the payment module for testability"

# Specialized team pipeline
/pp:team feature-team "implement dark mode toggle"
```

The MCP servers register automatically via `.mcp.json`. Restart Claude Code after cloning so the new servers load.

### Environment Variables

| Variable | Purpose |
|----------|---------|
| `OPENAI_API_KEY` | Codex CLI authentication (or use `codex login`) |
| `GEMINI_API_KEY` / `ANTIGRAVITY_API_KEY` | agy headless auth (`GOOGLE_API_KEY` also accepted). Or just run `agy` once for interactive Google Sign-In via the system keyring (no separate `auth` subcommand). |
| `PP_DISABLE_AGY` | Set to `1` to disable agy entirely (default off — agy enabled). |

Cross-vendor gates require **two** configured vendors. The `SessionStart.vendor-matrix` hook warns if only one is available.

---

## Capabilities

| Category | Count | Highlights |
|----------|-------|------------|
| **MCP Tools** | 79 | 75 on `pp_harness` (orchestration, taxonomy, gates, best-of-N, replay, janitor) + 2 on `pp_codex` + 2 on `pp_agy` |
| **Sub-Agents** | 42 | engineer, architect, judge-cross-vendor, security-reviewer, designer, game-ai-programmer, live-ops-manager, and 35 more |
| **Slash Commands** | 19 | `/pp:run`, `/pp:best-of`, `/pp:team`, `/pp:review`, `/pp:constitution`, `/pp:evolution`, and 13 more |
| **Teams** | 25 | feature, bug-fix, refactor, security-review, ux, design-system, deep-reasoning (Fable-5), game-cert, game-live-ops, and 16 more |
| **Profiles** | 16 | web-ui, api-platform, enterprise, ai-agentic, mobile, game-dev-unity, game-dev-unreal, and 9 more |
| **Rubrics** | see `list_rubrics` | WCAG 2.2 AA, OWASP ASVS L1/L2, C4, OpenAPI 3.1, SLSA L2/L3, NIST AI RMF, Game Accessibility Guidelines, PRD/plan-decomposition quality, and more |
| **Hooks** | 29 | across 5 events (SessionStart, PreToolUse, PostToolUse, UserPromptSubmit, Stop): `block-destructive-shell`, cost tallying, vendor-matrix check, +3 TheEights recall hooks, and 23 more — all 29 wired in both `.claude/settings.json` (generated from `settings.template.json`) and `hooks.json` |
| **Missability Checks** | 56 | 23 generic (NFRs, authz, data retention) + 33 game-dev (console TRC, netcode, live-service, accessibility) |
| **Skills** | 11 | pair-programmer master skill, taxonomy-adherence, master-plan-patching, game-design, design-discovery, and 6 more |

---

## Commands

| Command | Description |
|---------|-------------|
| `/pp:run "<request>"` | Single-agent generation + tiered cross-vendor judge |
| `/pp:best-of N "<request>"` | N-way parallel fan-out with Borda count winner |
| `/pp:team <name> "<request>"` | Run through a specialized team pipeline |
| `/pp:review <forum>` | Run one of 10 governance review forums |
| `/pp:retry <run_id>` | Reflexion ×1 retry on a surfaced stage |
| `/pp:gate <stage_id>` | Re-run only the judge step (no regeneration) |
| `/pp:status [run_id]` | List runs or show full run tree |
| `/pp:budget [scope]` | Token + dollar totals by run / day / model |
| `/pp:doctor` | Full health-check (daemon, CLIs, vendors, DB) |
| `/pp:taxonomy [run_id]` | Show 16-section coverage for a run |
| `/pp:master` | View or scaffold PROJECT_MASTER.md |
| `/pp:checklist` | 15-item completion check (Section 10) |
| `/pp:profile [show\|list\|template]` | View active profile or render a built-in template |
| `/pp:rubrics [list\|show <id>]` | List rubrics or show rubric body |
| `/pp:teams` | List available specialized teams |
| `/pp:replay <run_id>` | Reproduce-bundle for a past run |
| `/pp:claudemd` | Show/scaffold AGENTS.md + CLAUDE.md |
| `/pp:constitution` | View or amend CONSTITUTION.md |
| `/pp:evolution` | List/review autogenesis evolution proposals |

> **Full reference**: [`docs/USER_GUIDE.md`](docs/USER_GUIDE.md) covers every command, agent, team, profile, rubric, forum, hook, MCP tool, and the security/trust model.

---

## Installation Options

### Option A: System-wide (recommended)

Register once at user scope so `/pp:*` commands, MCP servers, hooks, agents, and skills are available in every Claude Code session:

```powershell
.\scripts\install-user.ps1
```

Updates with `git pull` — no reinstall needed (uses NTFS junctions).

### Option B: Per-project

Copy or symlink `.claude/` into your project, or run Claude Code from this repo directly.

### Option C: GitHub Copilot CLI

```powershell
.\scripts\install-user-copilot.ps1
copilot --agent pair-programmer-orchestrator
```

Installs as a Copilot CLI plugin for the current user. Re-run after `git pull` (Copilot caches plugin contents). See [`docs/INSTALL.md`](docs/INSTALL.md) for details.

### Option D: Claude Code plugin

`.claude-plugin/plugin.json` packages the agents, the `/pp:*` commands, the skills and `hooks/hooks.json` as a Claude Code plugin. No manual build is needed: the plugin's MCP servers and command hooks start through `scripts/ensure-daemon.mjs`, which builds the daemon on first start. The host needs Node 26 with npm on `PATH`, and network access (or a warm npm cache) for that first build.

```bash
claude --plugin-dir /path/to/pair-programmer
```

**Use this or the user-scope install (Option A), not both.** With the plugin alongside an existing `~/.claude/commands/pp` symlink, commands may show twice.

**Build on first start (pair-programmer#119).** A plugin install is a git clone, so it has no `daemon/dist` or `daemon/node_modules`.

- **When it builds.** If either is missing, or the lockfile or plugin version changed since the launcher last built, it runs `npm ci` and `npm run build` in `daemon/`. A checkout you built by hand is never rebuilt. The build holds a lock, runs detached so it survives the process that started it, and logs to `daemon/.pp-build.log`.
- **MCP servers** answer the handshake at once with no tools, then send `notifications/tools/list_changed` when the build finishes and the real server takes over. The build took about 30 to 40 s on a Windows test machine, longer than Claude Code's 30 s [connect timeout](https://code.claude.com/docs/en/mcp), and a plugin server that fails to connect is [skipped for 15 minutes](https://code.claude.com/docs/en/errors). For that first session the server's own instructions are not loaded, and a tool call made before the build ends returns "still building".
- **Guard hooks fail closed.** Every `PreToolUse` command hook (destructive shell, secrets, sandbox policy, active run, vendor matrix, validator gate, RFC 2119) waits up to 15 s for a running build, then runs the real guard. If the daemon is still not ready, or the build failed, it exits 2 and **the tool call is blocked**. That covers shell commands and file writes in every project where the plugin is enabled.
- **Other command hooks fail open.** `SessionStart`, `UserPromptSubmit`, `Stop` and `SessionEnd` start the build, exit 0 and do nothing. Session start shows a notice.
- **After a failed build,** hooks do not retry the build for 15 minutes; guards stay closed throughout.
- **`mcp_tool` hooks** may report a non-blocking error until the build finishes.

**Recovering from a failed build.** None of these needs a tool that pp guards:

1. Read `daemon/.pp-build.log` under the plugin's install directory and fix the cause (the block message prints the path).
2. Retry: reconnect a pp server in `/mcp`, or run the printed `node ".../scripts/ensure-daemon.mjs" --build` in your own terminal.
3. Or turn pp off from a terminal: `claude plugin disable pp`. A plugin that depends on pp, such as Hydra, is affected too.
4. Or start Claude Code with `PP_UNBUILT_GUARDS=allow` in its environment. Guards are then skipped, with a notice, only while the daemon is unbuilt; any other value keeps them closed. Do not leave it set.

Why not another mechanism: Claude Code's own [dependency install](https://code.claude.com/docs/en/plugins/loading) only covers a `package.json` at the plugin root, stops at 60 s and does not compile TypeScript, and a [`Setup` hook](https://code.claude.com/docs/en/hooks) does not run on every launch; the hooks reference recommends installing on first use. The build stays in the plugin root rather than [`${CLAUDE_PLUGIN_DATA}`](https://code.claude.com/docs/en/plugins-reference) because Claude Code copies each version to its own directory and `dist` reads repo files beside it.

To check an install end to end (needs network): `RUN_INSTALL_ACCEPTANCE=1 node --test test/plugin-install.acceptance.mjs` in `daemon/`.

**Why the plugin is named `pp`.** Claude Code namespaces plugin commands as `/<plugin-name>:<command>`, so `pp` keeps the `/pp:*` commands operators already use through the `~/.claude/commands/pp` symlink. `pair-programmer` would rename every command. The root `plugin.json` is the Copilot manifest, which belongs to a separate system with its own namespace. The `forge` commands are listed file by file and therefore appear as `/pp:<basename>` too (for example `/pp:summon`), so `pp` and `forge` command files must not share a basename.

**MCP servers.** The plugin ships `pp_harness`, `pp_codex` and `pp_agy`, declared in the manifest with commands resolved from the plugin root (`${CLAUDE_PLUGIN_ROOT}/scripts/ensure-daemon.mjs`). The root `.mcp.json` declares the same three for project scope using `${CLAUDE_PLUGIN_ROOT:-.}`. The manifest entries are needed because Claude Code (checked with 2.1.358) also auto-loads that file for the plugin, but resolves the `:-.` form to `.`; the same-named manifest entries replace it. Keep the two lists in step. Hydra sessions also get pp through the Hydra gateway, so running both may duplicate servers (tracked in Hydra#273).

**Hooks.** The tracked project-scope source is `.claude/settings.template.json` (`.claude/settings.json` is a git-ignored rendering of it). `hooks/hooks.json` mirrors the template's `command` and `mcp_tool` hooks, changing only the daemon path (to the launcher) and the `mcp_tool` server name: a plugin's own server is addressed as `plugin:pp:pp_harness` ([hooks reference, "MCP tool hook fields"](https://code.claude.com/docs/en/hooks)).

**Known limitation.** Claude Code names the plugin's MCP tools `mcp__plugin_pp_<server>__<tool>`. The mirrored `mcp__pp_*` matchers, and the daemon's own tool-name checks, still use the project-scope names. Hooks with such a matcher (9 of the 16 `mcp_tool` hooks, plus some `command` hooks) therefore do not fire for the plugin's own tools.

---

## Project Layout

```
pair-programmer/
  daemon/                         # TypeScript daemon (MCP + SQLite + orchestration)
    src/
      mcp/                        # 3 MCP servers: harness (75 tools), codex (2), agy (2)
      orchestrator/               # runs, gates, taxonomy, missability, best-of-n, profiles, teams, forums
      ecosystem/                  # TheEights client, Hydra envelopes
      rubrics/                    # standard-aligned rubric definitions (call `list_rubrics` for the current roster)
      hooks/                      # hook dispatcher + bash-safety (29 hooks / 5 events)
      security/                   # untrusted-envelope wrapping, secret-scan
      http/                       # read-only control plane (127.0.0.1:7878)
      db/                         # SQLite schema + WAL connection pool
    test/                         # smoke tests (MCP roundtrip)
    package.json
  .claude/
    agents/                       # 42 sub-agent definitions
    commands/pp/                  # 19 slash commands
    teams/                        # 25 specialized team pipelines (incl. deep-reasoning-team)
    profiles/                     # 16 project profile templates
    rubrics/                      # rubric markdown mirrors
    skills/                       # 11 domain skills
    settings.json                 # permissions + 29 hook commands
  .github/                        # generated Copilot CLI assets
  docs/
    USER_GUIDE.md                 # full reference guide
    INSTALL.md                    # installation details
  ARCHITECTURE.md                 # C1-C3 + lifecycle Mermaid/ASCII diagrams
  taxonomy_blueprint.md           # 16-section taxonomy (the blueprint)
  .mcp.json                       # MCP server registration (stdio)
  plugin.json                     # Copilot CLI plugin manifest
  hooks.json                      # Copilot CLI hook file
```

**State**: `~/.pair-programmer/state.db` (SQLite WAL) | **Logs**: `~/.pair-programmer/logs/` | **Artifacts**: `<project>/.harness/<run_id>/`

---

## Hardening & Configuration

| Env var | Effect |
|---------|--------|
| `PP_ALLOW_AD_HOC=1` | Escape hatch for `enforce-active-run` (`daemon/src/hooks/dispatcher.ts`), which **hard-blocks** Edit/Write/NotebookEdit/MultiEdit outside an active run by default — there is no advisory mode, and no PP\_ENFORCE\_ACTIVE\_RUN flag exists to opt into one (that name is not read anywhere in the daemon; corrected 2026-09-07, Phase J of cc-standards-alignment, issue #51). **Phase L (#53) qualified this**: the handler always *intended* to hard-block and its logic is unchanged, but until Phase L it emitted an **undocumented** decision shape (a bare `permissionDecision` rather than one nested under `hookSpecificOutput`), and the hooks docs state that an object failing schema validation is a *non-blocking* error in which "the action proceeds". Whether the old shape was accepted as a legacy alias could not be determined from the documentation, so **it is not known whether the pre-Phase-L blockers actually blocked**. They emit the documented shape now, verified live. `enforce-active-run` also matched the owning run by exact `project_path`, so a session whose cwd was a subdirectory was refused despite a valid active run; it now walks to the nearest ancestor. |
| `PP_ALLOW_DANGER=1` | Allows `--sandbox=danger-full-access` on Codex calls; **blocked by default** (i.e. `PP_ALLOW_DANGER` unset already gives the hardened behavior — there is no need to set it to `0`) |
| `PP_LOG_LEVEL=debug` | Verbose pino logs |
| `PP_DEBUG=1` | Include stack traces in MCP error responses |
| `PP_STRICT_AGENT_TYPE=0` | Opt out of the **default-on** rejection of `record_attempt` calls with `agent_type='general-purpose'` (strict is the default; `=1` is a no-op) |

---

## Testing

```bash
cd daemon
npm run typecheck          # TypeScript strict mode
npm run build
node test/smoke.mjs        # end-to-end MCP roundtrip checks
```

---

## Related Projects

| Project | Description | Link |
|---------|-------------|------|
| **Hydra** | Multi-squad LangGraph supervisor — routes work across engineering, executive, creative squads | [github.com/lebobo88/Hydra](https://github.com/lebobo88/Hydra) |
| **TheEights** | Memory fabric + evolution daemon — episodic store, governance plane, artifact evolution | [github.com/lebobo88/TheEights](https://github.com/lebobo88/TheEights) |
| **AgentSmith** | Meta-governance — 10 immutable invariants, factory/inspector/sentinel/archivist | [github.com/lebobo88/AgentSmith](https://github.com/lebobo88/AgentSmith) |
| **ExecutiveSuite** | C-Suite decision support — boardroom orchestrator, 20 executive personas | [github.com/lebobo88/ExecutiveSuite](https://github.com/lebobo88/ExecutiveSuite) |
| **RLM-Creative** | Brand & visual creative workflows — visual-direction-advisory for UX surfaces | [github.com/lebobo88/RLM-Creative](https://github.com/lebobo88/RLM-Creative) |
| **MarketBliss** | Marketing strategy & brand voice — brand-voice-check for customer-facing copy | [github.com/lebobo88/MarketBliss](https://github.com/lebobo88/MarketBliss) |

---

## Documentation

- [`ARCHITECTURE.md`](ARCHITECTURE.md) — Architecture diagrams (C1 context, C2 containers, run lifecycle, C3 subsystems) + judging concepts, as Mermaid with ASCII fallbacks
- [`docs/USER_GUIDE.md`](docs/USER_GUIDE.md) — Canonical reference (commands, agents, teams, profiles, rubrics, forums, hooks, MCP tools, security model)
- [`docs/INSTALL.md`](docs/INSTALL.md) — Installation options and prerequisites
- [`docs/troubleshooting.md`](docs/troubleshooting.md) — Common issues and solutions
- [`taxonomy_blueprint.md`](taxonomy_blueprint.md) — The 16-section software development taxonomy

---

## License

MIT
