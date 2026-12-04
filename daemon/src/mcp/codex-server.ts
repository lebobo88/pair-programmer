import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { mkdirSync, writeFileSync, readFileSync, existsSync, closeSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { nanoid } from "nanoid";
import { errorContent, jsonContent, zodToJsonSchema } from "./helpers.js";
import { extractLastJsonValue, buildCritiqueOutputSchema, validateCritiqueResult } from "./critique-schema.js";
import { stabilizeCritiqueResult } from "./critique-bridge.js";
import { wrapUntrusted } from "../security/untrusted-envelope.js";
import { computeCost } from "../util/prices.js";
import { SANDBOX_DIR, ROOT_DIR, ensureDirs } from "../util/paths.js";
import { log } from "../util/logger.js";
import {
  DEFAULT_CLI_TIMEOUT_MS,
  DEFAULT_MODELS,
  JUDGE_REASONING_EFFORTS,
  JUDGE_OVERRIDE_SOURCES,
  resolveJudgeSelection,
  type JudgeReasoningEffort,
  type JudgeOverrideSource,
} from "../config.js";
import { runCliWithRetry, type CliAttempt, type CliRunOptions, type CliRunResult } from "./cli-runner.js";
import {
  DOWNSCALE_FLOOR_PX,
  MAX_DIMENSION_PX,
  MAX_SOURCE_BYTES,
  MAX_DECODED_PIXELS_PER_IMAGE,
  MAX_IMAGES_PER_CALL,
  MAX_DIR_ENTRIES_SCANNED,
  MAX_DIR_ENTRIES_PER_CALL,
  MAX_POLL_OPENS_PER_CALL,
  MAX_OUTPUT_NAME_COLLISIONS,
  HARVEST_POLL_TIMEOUT_MS,
  STALE_MTIME_SLACK_MS,
  isValidSessionId,
  pollForSettledPngs,
  openVerifiedFile,
  assertMatchesObservation,
  assertFdUnchanged,
  readFdFully,
  acceptPng,
  prepareOutputDir,
  writeImageSafely,
  createStagingDir,
  sweepStagingDirs,
  type StagingDir,
  type WriteHooks,
  type FsIdentity,
  downscaleImageToFit,
  type FileOpenHooks,
} from "./image-harvest.js";
import { shutdownAndExit } from "../util/shutdown.js";
import { getSession, setSession, synthesizeRecap } from "../orchestrator/sub-cli-sessions.js";

// ─── Sandbox policy ──────────────────────────────────────────────────────

const SANDBOX_POLICY = ["read-only", "workspace-write", "danger-full-access"] as const;
type SandboxPolicy = typeof SANDBOX_POLICY[number];

/**
 * Server-side sandbox policy guard (audit §9.6). Mirrors the client-side
 * enforce-sandbox-policy hook (hooks/dispatcher.ts) which only fires for
 * attended, non-headless MCP calls. This guard runs inside the generate
 * handler so that headless callers cannot bypass the check.
 *
 * Exported so it can be unit-tested without spawning the Codex CLI.
 */
export function assertSandboxAllowed(sandbox: SandboxPolicy): void {
  if (sandbox === "danger-full-access" && process.env.PP_ALLOW_DANGER !== "1") {
    const err = new Error(
      `[pp] sandbox=danger-full-access blocked by server-side gate (audit §9.6). ` +
      `Policy 'danger-full-access' grants unrestricted filesystem access and is not ` +
      `permitted in headless MCP sessions. Use 'workspace-write' for editing stages ` +
      `or set PP_ALLOW_DANGER=1 to explicitly opt in.`,
    );
    err.name = "SandboxPolicyViolation";
    throw err;
  }
}

// ─── Schemas ─────────────────────────────────────────────────────────────

const GenerateSchema = z.object({
  prompt:           z.string().min(1),
  cwd:              z.string().min(1),                  // worktree path the daemon already created
  model:            z.string().default(DEFAULT_MODELS.codex_generate),
  sandbox:          z.enum(SANDBOX_POLICY).default("read-only"),
  output_schema:    z.unknown().optional(),             // JSON Schema object; if present, codex --output-schema is used
  timeout_ms:       z.number().int().positive().optional(),
  untrusted_inputs: z.array(z.object({
    label: z.string(),
    text:  z.string(),
  })).optional(),
    skip_recap:       z.boolean().optional(),
    reasoning_effort: z.enum(["minimal", "low", "medium", "high", "xhigh"]).optional(),
});

/**
 * `generate_image` — run ONE fresh codex exec turn and harvest the PNGs it
 * wrote to `~/.codex/generated_images/<session-id>/`, downscaled to fit a byte
 * budget, into a caller-supplied output directory.
 *
 * `output_dir` is REQUIRED (not defaulted) — the harvested files are copies,
 * and silently choosing a location for them would surprise a caller more
 * than an explicit argument.
 */
/**
 * `timeout_ms` ceiling for `generate_image`. A larger value is CLAMPED (not
 * rejected) so a caller cannot hold a CLI process and daemon worker slot open
 * indefinitely. With the runner's retry disabled for this tool, this is also
 * the bound on the codex turn's wall clock.
 */
export const MAX_GENERATE_IMAGE_TIMEOUT_MS = 15 * 60 * 1000;

/** Effective codex-turn timeout for `generate_image`: default when omitted, clamped to the ceiling. */
export function clampImageTimeoutMs(requested: number | undefined): number {
  return Math.min(requested ?? DEFAULT_CLI_TIMEOUT_MS, MAX_GENERATE_IMAGE_TIMEOUT_MS);
}

export const GenerateImageSchema = z.object({
  prompt:            z.string().min(1),
  cwd:               z.string().min(1),
  model:             z.string().default(DEFAULT_MODELS.codex_generate),
  output_dir:        z.string().min(1),
  /** Longest side a returned image is fit within. Outside [256, 4096] is REJECTED, not clamped. */
  max_dimension:     z.number().int().min(DOWNSCALE_FLOOR_PX).max(MAX_DIMENSION_PX).default(768),
  /** Byte budget per returned file. Bounded by the per-source size cap. */
  byte_budget_bytes: z.number().int().positive().max(MAX_SOURCE_BYTES).default(300 * 1024),
  /** Clamped (not rejected) to MAX_GENERATE_IMAGE_TIMEOUT_MS by `clampImageTimeoutMs`. */
  timeout_ms:        z.number().int().positive().optional(),
});

/**
 * Shared critique option surface (J5). `pp_agy.critique` carries an IDENTICAL
 * set — a judge call must read the same way whichever vendor serves it.
 *
 * `model` is optional with NO default: omitting it takes the vendor's pinned
 * default via `resolveJudgeSelection`. A model or effort outside the vendor's
 * allow-list is REJECTED LOUDLY (throws) rather than silently discarded, and
 * any selection that deviates from the pin requires both an `override_source`
 * and a non-empty `override_reason`.
 */
const CritiqueSchema = z.object({
  artifact_text:    z.string().min(1),
  rubric_md:        z.string().min(1),
  cwd:              z.string().min(1),
  model:            z.string().optional(),
  reasoning_effort: z.enum(JUDGE_REASONING_EFFORTS).optional(),
  escalate:         z.boolean().optional(),
  override_source:  z.enum(JUDGE_OVERRIDE_SOURCES).optional(),
  override_reason:  z.string().optional(),
  output_schema:    z.unknown().optional(),
  timeout_ms:       z.number().int().positive().optional(),
});

// ─── Tool implementations ────────────────────────────────────────────────

type CodexResult = {
  text: string;
  parsed?: unknown;
  tokens_in: number;
  tokens_out: number;
  cost_usd: number;
  model: string;
  wall_ms: number;
  exit_code: number;
  session_id?: string;
  resumed?: boolean;
  /** Per-call attempt log; ≥1 entry, ≤1 + CRITIQUE_RETRY_ATTEMPTS. */
  attempts?: CliAttempt[];
  /** Path under <cwd>/.harness/critique_failures/ — present only on final non-zero exit. */
  failure_archive_path?: string;
  /** Present when the bridge converted an exit-0 malformed payload into a hard failure. */
  reason?: string;
  /**
   * The model id the Codex CLI itself reported serving, when the JSONL carried
   * one. Kept SEPARATE from `model` (the requested id) so a served-vs-requested
   * pin drift stays visible instead of collapsing into the request.
   */
  model_reported_by_cli?: string;
  /** Resolved judge reasoning effort (critique path only). */
  reasoning_effort?: JudgeReasoningEffort;
  /** Provenance of the resolved judge selection (critique path only). */
  override_source?: JudgeOverrideSource;
  /** Operator justification carried alongside a non-default selection. */
  override_reason?: string;
  /**
   * True when the CLI reported serving a different model than the one resolved
   * for this critique. Reported, never thrown — a mismatch is a provenance
   * signal, and discarding an otherwise valid verdict over it is worse.
   */
  pin_mismatch?: boolean;
  /**
   * True when a truncated critique verdict (cut off before its closing
   * brackets, then padded with whitespace) was completed by appending only
   * closing `}` / `]` characters. Never part of the critique output schema.
   */
  salvaged?: boolean;
};

type CodexGenerateInternalOptions = {
  skip_git_repo_check?: boolean;
  /**
   * Test-only DI seam. When provided, replaces the real `codexGenerate` call
   * inside `codexCritique` so tests can capture the resolved `genArgs`
   * (including `model: effectiveModel`) without spawning the Codex CLI.
   * Production code never sets this; the default path is always `codexGenerate`.
   */
  _invoke?: (genArgs: z.infer<typeof GenerateSchema>) => Promise<CodexResult>;
  /**
   * When true, this call NEVER resumes an existing `(cwd, "codex")` session
   * and NEVER persists its own returned session id for future resumption.
   * `generate_image` sets this — image-harvest turns must be hermetic: a
   * resumed turn silently reuses (and can re-report) a PRIOR turn's session
   * directory, which is exactly the stale-image path this flag closes.
   */
  fresh_session?: boolean;
  /** Forwarded to `runCliWithRetry`; `generate_image` passes false (single attempt). */
  retry_on_transient?: boolean;
  /**
   * Test-only DI seam: replaces `runCliWithRetry` so a test can drive the REAL
   * `codexGenerate` (session lookup, argv construction, session persistence)
   * without spawning the CLI. Production code never sets this.
   */
  _runCli?: (opts: CliRunOptions) => Promise<CliRunResult>;
};

/**
 * Detect whether `cwd` is a git linked worktree by probing `git rev-parse
 * --git-common-dir`. Returns the resolved absolute path of the git-common-dir
 * when it falls OUTSIDE cwd (linked worktree), or null for the main repo,
 * non-git directories, and any error.
 *
 * A linked worktree has a `.git` TEXT FILE (not a directory) whose content
 * is `gitdir: <path>/worktrees/<name>` — pointing into the main repo's
 * `.git` tree, which lives outside the worktree root. When the Codex sandbox
 * restricts filesystem access to the cwd subtree, git ops that follow this
 * pointer hit "Permission denied" on the main repo's object store.
 *
 * Synchronous, 5s timeout, fail-soft (returns null on timeout or error).
 */
export function detectLinkedWorktree(cwd: string): string | null {
  try {
    const result = spawnSync("git", ["-C", cwd, "rev-parse", "--git-common-dir"], {
      timeout: 5000,
      encoding: "utf8",
    });
    if (result.status !== 0 || result.error || !result.stdout?.trim()) return null;
    const commonDir = result.stdout.trim();
    // Resolve to an absolute path — in the main repo this is ".git" (relative),
    // in a linked worktree it is already the absolute main repo .git path.
    const absCommonDir = resolve(cwd, commonDir);
    const absCwd = resolve(cwd);
    // If the common .git dir is inside cwd it's the main repo; not a linked worktree.
    if (absCommonDir === absCwd || absCommonDir.startsWith(absCwd + "/") || absCommonDir.startsWith(absCwd + "\\")) {
      return null;
    }
    return absCommonDir;
  } catch {
    return null;
  }
}

type CodexCliArgOptions = {
  cwd: string;
  sandbox: SandboxPolicy;
  model: string;
  reasoning_effort?: "minimal" | "low" | "medium" | "high" | "xhigh";
  resumeSessionId?: string;
  outputSchemaPath?: string;
  skip_git_repo_check?: boolean;
  /**
   * When cwd is a git linked worktree, the absolute path of the git-common-dir
   * (the main repo's .git directory). Combined with sandbox==="read-only", causes
   * `--add-dir <mainRepoRoot>` to be appended so the read-only Codex sandbox can
   * follow the .git FILE reference through to the main repo's object store without
   * "Permission denied" (the critique failure scenario).
   *
   * IMPORTANT: `--add-dir` is ONLY injected for sandbox==="read-only". In
   * workspace-write mode the sandbox already permits out-of-workspace reads, so
   * --add-dir is not needed there; worse, it would make the main repo ROOT
   * writable inside a best-of-N candidate worktree, bypassing candidate isolation.
   *
   * `--add-dir` is documented by codex CLI as "Additional directories that should
   * be writable alongside the primary workspace." The read-only sandbox still
   * registers the directory in its scope, enabling git to traverse the .git file
   * pointer. If a future codex version enforces a stricter read boundary for
   * --add-dir in read-only mode, the fallback would be
   * `-c 'sandbox_permissions=["disk-full-read-access"]'`, but that is broader
   * than needed and not used here.
   */
  linkedWorktreeCommonDir?: string | null;
};

/** Default window for the --output-schema stall watchdog (pair-programmer#105). */
export const DEFAULT_SCHEMA_STALL_MS = 180_000;

/** PP_CODEX_SCHEMA_STALL_MS override; invalid / non-positive values fall back to the default. */
export function resolveSchemaStallMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PP_CODEX_SCHEMA_STALL_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_SCHEMA_STALL_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_SCHEMA_STALL_MS;
}

export function buildCodexExecArgs(opts: CodexCliArgOptions): string[] {
  const cliArgs: string[] = ["exec", "--json", "--cd", opts.cwd, "--sandbox", opts.sandbox, "--model", opts.model];
  // Headless `codex exec` has no TTY to answer an approval prompt. Without an
  // explicit policy it falls back to the user's ~/.codex/config.toml
  // `approval_policy` (often on-request / untrusted), which auto-DENIES the
  // write and surfaces as "writing is blocked by read-only sandbox; rejected by
  // user approval settings" — even on an editing stage that requested
  // `--sandbox workspace-write` (regression seen on Hydra run_VSTckQaMndVO: a
  // workspace-write generate that wrote nothing). Pin approvals to "never" via a
  // config override (codex 0.128 `exec` has no --ask-for-approval flag) so the
  // chosen --sandbox is the SOLE gate: read-only still blocks writes;
  // workspace-write applies patches within the worktree without prompting.
  cliArgs.push("-c", 'approval_policy="never"');
  // Pin a valid service_tier so the daemon is robust to a broken/incompatible
  // ~/.codex/config.toml. Codex Desktop periodically REWRITES that file with
  // `service_tier = "default"`, which codex-cli 0.128 rejects at config-load
  // ("unknown variant `default`, expected `fast` or `flex`") — breaking every
  // headless generate/critique before the model is even reached. An explicit
  // `-c` override takes precedence over the file, so a Desktop rewrite can no
  // longer wedge the harness. ("fast" is the value this account accepts; "flex"
  // parses in the CLI but is API-rejected on the current tier.)
  cliArgs.push("-c", 'service_tier="fast"');
  // The daemon already chooses the target cwd and sandbox; bypass Codex's
  // interactive trust gate for headless MCP runs unless a caller opts out.
  if (opts.skip_git_repo_check ?? true) cliArgs.push("--skip-git-repo-check");
  if (opts.reasoning_effort) cliArgs.push("--config", `model_reasoning_effort=${opts.reasoning_effort}`);
  if (opts.resumeSessionId) cliArgs.push("--resume", opts.resumeSessionId);
  if (opts.outputSchemaPath) cliArgs.push("--output-schema", opts.outputSchemaPath);
  // Judge-sandbox linked-worktree fix: when cwd is a git linked worktree the
  // .git entry is a TEXT FILE pointing to the main repo's .git directory, which
  // is OUTSIDE the sandbox root. In read-only mode (critique) git ops fail with
  // "Permission denied". Grant the main repo root via --add-dir so the sandbox
  // can traverse the .git file pointer.
  //
  // Gated on read-only ONLY: workspace-write already permits out-of-workspace
  // reads, so --add-dir is unnecessary there; more critically, it would make the
  // main repo root WRITABLE inside a best-of-N candidate worktree, breaking
  // candidate isolation.
  if (opts.linkedWorktreeCommonDir && opts.sandbox === "read-only") {
    const mainRepoRoot = dirname(opts.linkedWorktreeCommonDir);
    cliArgs.push("--add-dir", mainRepoRoot);
  }
  cliArgs.push("-");
  return cliArgs;
}

async function codexGenerate(
  args: z.infer<typeof GenerateSchema>,
  opts: CodexGenerateInternalOptions = {}
): Promise<CodexResult> {
  ensureDirs();
  assertSandboxAllowed(args.sandbox);
  const sandboxId = nanoid(8);
  const tmpDir = join(SANDBOX_DIR, `codex-${sandboxId}`);
  mkdirSync(tmpDir, { recursive: true });

  let prompt = args.prompt;
  if (args.untrusted_inputs && args.untrusted_inputs.length) {
    const wrapped = args.untrusted_inputs
      .map(u => wrapUntrusted(u.label, u.text))
      .join("\n\n");
    prompt = `${prompt}\n\n${wrapped}`;
  }

  // Session continuity: resume the prior Codex session for this project if
  // one exists, otherwise inject a recap so cold starts have grounding.
  // `fresh_session` (generate_image) bypasses this entirely — see the option's
  // doc comment.
  const existing = opts.fresh_session ? null : getSession(args.cwd, "codex");
  let reasoningEffort = args.reasoning_effort;
  // Pin reasoning effort per-invocation when the caller specifies one. The
  // user's ~/.codex/config.toml has `model_reasoning_effort = "xhigh"` as a
  // global default, but critique calls want "high" deterministically. Codex
  // accepts arbitrary config overrides via `--config <key>=<value>`.
  //
  // Belt-and-suspenders: codex CLI 0.128.0 sends the OpenAI API a request
  // that includes default tools (image_gen, web_search), and the API rejects
  // reasoning.effort="minimal" with `400 invalid_request_error`. The error
  // surfaces as a JSONL event on STDOUT (not stderr) before codex exits 1,
  // so without intervention this manifests as an opaque empty-stderr bridge
  // failure. Coerce to "low" (the next supported tier) and warn loudly so
  // any caller that explicitly asked for "minimal" knows we degraded their
  // request — and why. If the user disables the default tools in
  // ~/.codex/config.toml, this can be revisited.
  if (reasoningEffort) {
    if (reasoningEffort === "minimal") {
      process.stderr.write(
        `[pp_codex.generate] reasoning_effort="minimal" is incompatible with codex CLI's default tools (image_gen, web_search) — OpenAI API rejects with 400 invalid_request_error. Coercing to "low".\n`,
      );
      reasoningEffort = "low";
    }
  }
  let resumeSessionId: string | undefined;
  if (existing) {
    resumeSessionId = existing.session_id;
  } else if (!args.skip_recap) {
    const recap = synthesizeRecap(args.cwd, "codex");
    if (recap) prompt = `${recap}\n${prompt}`;
  }
  let outputSchemaPath: string | undefined;
  if (args.output_schema) {
    // Defensive normalization. Some Claude Code drivers pass output_schema
    // as a JSON-encoded string instead of a plain object — that survives
    // the permissive z.unknown() boundary, then JSON.stringify wraps the
    // string in quotes, producing `"\"...\""` on disk. The codex CLI hands
    // that to the OpenAI API, which rejects it with a structured-output
    // schema error. Persistent 5x5 failure with transient classification
    // (no recovery) was observed against ADR critique calls.
    //
    // Normalize: if it's a string, re-parse; if it's neither object nor
    // parseable JSON, fail loudly with a non-transient error.
    let schemaObj: unknown = args.output_schema;
    if (typeof schemaObj === "string") {
      const raw = schemaObj;
      const snippet = raw.slice(0, 200);
      try { schemaObj = JSON.parse(raw); }
      catch (parseErr) {
        throw new Error(
          `pp_codex.generate: output_schema was passed as a string but is not valid JSON ` +
          `(${(parseErr as Error).message}). Target path was ${join(tmpDir, "schema.json")}. ` +
          `First 200 chars of payload: ${snippet}. ` +
          `Pass the JSON Schema as an object, not a stringified one.`,
        );
      }
    }
    if (!schemaObj || typeof schemaObj !== "object" || Array.isArray(schemaObj)) {
      throw new Error(
        `pp_codex.generate: output_schema must be a JSON Schema object (got ${
          schemaObj === null ? "null" : Array.isArray(schemaObj) ? "array" : typeof schemaObj
        }).`,
      );
    }
    const schemaPath = join(tmpDir, "schema.json");
    const schemaJson = JSON.stringify(schemaObj, null, 2);
    writeFileSync(schemaPath, schemaJson, "utf8");
    outputSchemaPath = schemaPath;
  }
  // Detect linked worktree so buildCodexExecArgs can inject --add-dir for the
  // main repo root. Fail-soft: null means "not a linked worktree or probe failed".
  const linkedWorktreeCommonDir = detectLinkedWorktree(args.cwd);
  if (linkedWorktreeCommonDir) {
    process.stderr.write(
      `[pp_codex.generate] linked worktree detected: git-common-dir=${linkedWorktreeCommonDir}; ` +
      `adding --add-dir ${dirname(linkedWorktreeCommonDir)} to sandbox args.\n`,
    );
  }
  const cliArgs = buildCodexExecArgs({
    cwd: args.cwd,
    sandbox: args.sandbox,
    model: args.model,
    reasoning_effort: reasoningEffort,
    resumeSessionId,
    outputSchemaPath,
    skip_git_repo_check: opts.skip_git_repo_check,
    linkedWorktreeCommonDir,
  });

  const run = await (opts._runCli ?? runCliWithRetry)({
    bin: "codex",
    cliArgs,
    cwd: args.cwd,
    vendor: "codex",
    input: prompt,
    timeout_ms: args.timeout_ms,
    ...(opts.retry_on_transient === false ? { retry_on_transient: false } : {}),
    // #105: only a --output-schema run can stall silently after turn.started.
    ...(outputSchemaPath ? { schema_stall_ms: resolveSchemaStallMs() } : {}),
  });

  const parsed = parseCodexJsonl(run.stdout);
  const tokens_in  = parsed.tokens_in  ?? 0;
  const tokens_out = parsed.tokens_out ?? 0;
  const cost_usd   = computeCost(args.model, tokens_in, tokens_out);
  let text         = parsed.text ?? run.stdout;

  // Capture session id for continuity. Codex emits this in the session_start
  // event; if we got one, store it under (project_path, "codex"). Skipped
  // under fresh_session so an image-harvest turn's session id can never be
  // resumed by a later, unrelated `generate`/`critique` call either.
  if (parsed.session_id && !opts.fresh_session) {
    setSession(args.cwd, "codex", parsed.session_id);
  }

  let parsedJson: unknown;
  if (args.output_schema) {
    const trimmed = text.trim();
    if (trimmed) {
      // Under --output-schema the codex CLI emits ONE `item.completed` per
      // assistant turn, and each is a COMPLETE schema-conforming object. A
      // tool-using call therefore produces a planning preamble FIRST and the real
      // answer SECOND. Selecting by event boundary is the correct fix: walk the
      // complete items backwards and take the last one that parses. Scanning the
      // concatenated blob (below) cannot distinguish an answer from brace-bearing
      // prose in a later item, so it is only a fallback.
      const items = parsed.items ?? [];
      for (let i = items.length - 1; i >= 0 && parsedJson === undefined; i--) {
        const candidate = (items[i] ?? "").trim();
        if (!candidate) continue;
        try { parsedJson = JSON.parse(candidate); text = candidate; } catch { /* keep walking */ }
      }
      if (parsedJson === undefined) {
        try {
          parsedJson = JSON.parse(trimmed);
        } catch {
          const last = extractLastJsonValue(trimmed);
          if (last.found) parsedJson = last.value;
        }
      }
      if (parsedJson === undefined) {
        // An output_schema was requested and NOTHING parsed. Do not let this pass
        // as a quiet success -- a malformed exit-0 response silently becoming an
        // undefined verdict is the same failure shape as the preamble bug above.
        log.warn(
          { cwd: args.cwd, model: args.model, items: items.length, text_len: trimmed.length },
          "codex returned output_schema mode but no item parsed as JSON; parsed left undefined",
        );
      }
    }
  }
  const result: CodexResult = {
    text,
    parsed: parsedJson,
    tokens_in,
    tokens_out,
    cost_usd,
    // The REQUESTED id stays in `model`; what the CLI said it served is kept
    // beside it so a pin mismatch is detectable rather than collapsed away.
    model: args.model,
    model_reported_by_cli: parsed.model,
    wall_ms: run.wall_ms,
    exit_code: run.exit_code,
    session_id: parsed.session_id,
    // `resumed` is read from the argv actually issued (`cliArgs`, built by
    // `buildCodexExecArgs` above), not from `existing`/`resumeSessionId`.
    // `!!existing` happened to agree with "`--resume` is in argv" only via
    // two invariants in other modules (setSession refuses empty ids;
    // buildCodexExecArgs gates on `opts.resumeSessionId` truthiness) that no
    // test asserted — the same proxy shape that made the agy `resumed` field
    // wrong the moment `fresh_session` was introduced there (R1.13/R1.14/R1.15).
    resumed: cliArgs.includes("--resume"),
    attempts: run.attempts,
    failure_archive_path: run.failure_archive_path,
  };

  // No copilot fallback: a correctly-attributed failure (non-zero exit_code,
  // preserved attempts and failure_archive_path) is strictly preferable to a
  // silently mis-attributed success. On the codex lane the mislabel is
  // critical — vendorFor("copilot") === "openai" makes a copilot critique of a
  // codex attempt genuinely same-vendor, yet was recorded cross_vendor=1,
  // falsely satisfying the constitutional cross-vendor gate requirement.
  // Availability must not be purchased with provenance.
  // (AGY-SILENT-VENDOR-FALLTHROUGH, run_jc1UxeCMvyZR)
  return result;
}

// ─── generate_image ────────────────────────────────────────────────────────

export type GeneratedImage = {
  /** Absolute (real) path of the copy written into the caller's output_dir. */
  path: string;
  bytes: number;
  width: number;
  height: number;
  generator: "codex";
  model: string;
  prompt: string;
};

/** A harvested PNG that could not be brought under `byte_budget_bytes` even at DOWNSCALE_FLOOR_PX. */
export type OverBudgetImage = {
  file: string;
  path: string;
  bytes: number;
  width: number;
  height: number;
};

/** A session-directory entry that could not be turned into a returned image, and why. */
export type ImageFailure = {
  file: string;
  reason: string;
};

export type CodexGenerateImageResult = (
  | {
      /**
       * "ok": at least one image, nothing over budget, no failures.
       * "partial": something was written, but at least one image is over
       * budget and/or failed — check `over_budget` and `failures`.
       * "failed": nothing was written; `failures` says why per file.
       */
      status: "ok" | "partial" | "failed";
      images: GeneratedImage[];
      over_budget: OverBudgetImage[];
      failures: ImageFailure[];
      session_id: string;
      /** Session-directory entries visited (never more than MAX_DIR_ENTRIES_SCANNED). */
      scanned_entries: number;
      /** True when the session directory held more entries than were examined. */
      enumeration_truncated: boolean;
      tokens_in: number;
      tokens_out: number;
      cost_usd: number;
      wall_ms: number;
    }
  | { status: "no_session_id"; reason: string }
  | { status: "invalid_session_id"; reason: string; session_id: string }
  | { status: "invalid_session_dir"; reason: string; session_id: string }
  | { status: "invalid_output_dir"; reason: string }
  | { status: "cli_failure"; reason: string; exit_code: number; session_id?: string }
  | { status: "empty_session_dir"; reason: string; session_id: string }
  | { status: "staging_unavailable"; reason: string }
) & {
  /**
   * The per-call staging directory. RETAINED by design: nothing is deleted
   * during a call; stale staging directories are removed by the conservative
   * sweep at the start of a later call.
   */
  staging_dir?: string;
};

export type CodexGenerateImageInternalOptions = {
  /** Test-only DI seam: overrides PP_HOME/.pair-programmer/image-staging. */
  _stagingParent?: string;
  /** Test-only DI seam: fired around staging, hand-off and their verification. */
  _writeHooks?: WriteHooks;
  /**
   * Test-only DI seam: replaces the whole codex turn (`codexGenerate`) so a
   * test controls the reported `session_id` without spawning the CLI.
   */
  _invoke?: (genArgs: z.infer<typeof GenerateSchema>) => Promise<CodexResult>;
  /**
   * Test-only DI seam: keeps the REAL `codexGenerate` but replaces the CLI
   * runner, so a test can prove the fresh-session / single-attempt wiring.
   */
  _runCli?: (opts: CliRunOptions) => Promise<CliRunResult>;
  /** Test-only DI seam: overrides `~/.codex/generated_images`. */
  _imagesRoot?: string;
  /** Test-only DI seam: fired around each source file's verified open. */
  _fileHooks?: FileOpenHooks;
};

/**
 * Run ONE fresh codex exec turn and harvest ONLY the PNGs codex wrote to
 * `<imagesRoot>/<session-id>/` for THAT turn's reported session id.
 *
 * Never scans the images root (no newest-mtime guess, no global snapshot):
 * a concurrent codex session's directory is never read. A missing or unsafe
 * session id is a structured failure. The turn is never resumed and never
 * retried (`fresh_session`, `retry_on_transient: false`), and a non-zero exit
 * is a hard failure rather than a harvest of whatever happens to be on disk.
 * Files whose mtime pre-dates the call are stale carry-over and are refused.
 */
export async function codexGenerateImage(
  rawArgs: z.input<typeof GenerateImageSchema>,
  opts: CodexGenerateImageInternalOptions = {},
): Promise<CodexGenerateImageResult> {
  const args = GenerateImageSchema.parse(rawArgs);
  const callStartMs = Date.now();

  // Validate (and create) the destination BEFORE spending a codex turn.
  const out = prepareOutputDir(args.output_dir);
  if (!out.ok) return { status: "invalid_output_dir", reason: out.reason };

  // Private, daemon-owned staging: every image is written and verified here
  // first; output_dir only ever receives the single exclusive hand-off.
  // Stale staging directories from EARLIER calls are swept conservatively
  // first (skips and logs anything it cannot verify); this call's own staging
  // directory is retained by design and never deleted during the call.
  const stagingParent = opts._stagingParent ?? join(ROOT_DIR, "image-staging");
  sweepStagingDirs(stagingParent);
  const st = createStagingDir(stagingParent);
  if (!st.ok) return { status: "staging_unavailable", reason: st.reason };
  const result = await harvestIntoOutput(args, opts, out, st.staging, callStartMs);
  result.staging_dir = st.staging.dirReal;
  return result;
}

async function harvestIntoOutput(
  args: z.infer<typeof GenerateImageSchema>,
  opts: CodexGenerateImageInternalOptions,
  out: { outReal: string; outId: FsIdentity },
  staging: StagingDir,
  callStartMs: number,
): Promise<CodexGenerateImageResult> {
  const genArgs: z.infer<typeof GenerateSchema> = {
    prompt: args.prompt,
    cwd: args.cwd,
    model: args.model,
    sandbox: "read-only",
    skip_recap: true,
    timeout_ms: clampImageTimeoutMs(args.timeout_ms),
  };
  const imagesRoot = opts._imagesRoot ?? join(homedir(), ".codex", "generated_images");
  const invoker =
    opts._invoke ??
    ((ga: z.infer<typeof GenerateSchema>) =>
      codexGenerate(ga, { fresh_session: true, retry_on_transient: false, _runCli: opts._runCli }));
  const result = await invoker(genArgs);

  if (result.exit_code !== 0) {
    return {
      status: "cli_failure",
      reason: `codex exec exited with code ${result.exit_code}; refusing to harvest images from a failed/incomplete turn.`,
      exit_code: result.exit_code,
      session_id: result.session_id,
    };
  }
  if (!result.session_id) {
    return {
      status: "no_session_id",
      reason:
        "codex exec did not report a session_id for this turn; refusing to guess a " +
        "~/.codex/generated_images directory (scanning by newest mtime would risk " +
        "harvesting a concurrent codex session's images).",
    };
  }
  const sessionId: string = result.session_id;
  if (!isValidSessionId(sessionId)) {
    return {
      status: "invalid_session_id",
      reason: `codex reported a session_id ("${sessionId}") that does not match the expected hex/dash pattern; refusing to use it as a path segment.`,
      session_id: sessionId,
    };
  }

  const harvest = await pollForSettledPngs(imagesRoot, sessionId);
  if (harvest.kind === "rejected") {
    return { status: "invalid_session_dir", reason: harvest.reason, session_id: sessionId };
  }
  if (harvest.kind === "absent") {
    return {
      status: "empty_session_dir",
      reason: `${harvest.reason} codex did not write an image this turn (polled for ${HARVEST_POLL_TIMEOUT_MS}ms).`,
      session_id: sessionId,
    };
  }

  const failures: ImageFailure[] = [
    ...harvest.rejected.map(r => ({ file: r.name, reason: r.reason })),
    ...harvest.unsettled.map(u => ({ file: u.name, reason: u.reason })),
    ...harvest.overCap.map(file => ({ file, reason: `skipped: per-call image cap (${MAX_IMAGES_PER_CALL}) reached; not opened.` })),
  ];
  if (harvest.truncated) {
    failures.push({
      file: "*",
      reason: `enumeration stopped after ${harvest.scanned} directory entries (per-poll cap ${MAX_DIR_ENTRIES_SCANNED}, per-call cap ${MAX_DIR_ENTRIES_PER_CALL}); the rest were not examined.`,
    });
  }
  if (harvest.budgetExhausted) {
    failures.push({
      file: "*",
      reason: `settle polling stopped early: per-call ${harvest.budgetExhausted} budget exhausted (${harvest.entriesExamined} entries examined, ${harvest.opens} opens).`,
    });
  }
  const staleBefore = callStartMs - STALE_MTIME_SLACK_MS;
  const fresh = harvest.settled.filter(s => s.obs.mtimeMs >= staleBefore);
  const stale = harvest.settled.filter(s => s.obs.mtimeMs < staleBefore);
  if (fresh.length === 0 && failures.length === 0) {
    return {
      status: "empty_session_dir",
      reason:
        stale.length > 0
          ? `session directory ${harvest.dirReal} contains only files that pre-date this call (stale carry-over); no new images this turn.`
          : `session directory ${harvest.dirReal} contains no PNG files (polled for ${HARVEST_POLL_TIMEOUT_MS}ms).`,
      session_id: sessionId,
    };
  }
  for (const s of stale) failures.push({ file: s.name, reason: "pre-dates this call (stale carry-over); not harvested." });

  const images: GeneratedImage[] = [];
  const overBudget: OverBudgetImage[] = [];
  for (const { name, obs } of fresh) {
    try {
      const v = openVerifiedFile(harvest.dirReal, harvest.dirId, name, MAX_SOURCE_BYTES, opts._fileHooks);
      if (!v.ok) {
        failures.push({ file: name, reason: v.reason });
        continue;
      }
      let raw: Buffer;
      try {
        // The file read must be the very file that settled (dev+ino, size,
        // mtime), and must not change while it is read.
        assertMatchesObservation(v, obs);
        raw = readFdFully(v.fd, v.size);
        opts._fileHooks?.afterRead?.(join(harvest.dirReal, name));
        assertFdUnchanged(v.fd, obs);
      } finally {
        closeSync(v.fd);
      }
      // Acceptance gate for every file, including the verbatim copy: pixel cap
      // (before any inflation), container rules, inflation bounded to the
      // IHDR-implied size, then a full decode (e.g. palette indices).
      const accepted = acceptPng(raw, MAX_DECODED_PIXELS_PER_IMAGE);
      if (!accepted.ok) {
        failures.push({ file: name, reason: `malformed PNG: ${accepted.reason}` });
        continue;
      }
      const png = accepted.structure;
      const provenance = { generator: "codex" as const, model: result.model, prompt: args.prompt };
      if (raw.length <= args.byte_budget_bytes && Math.max(png.width, png.height) <= args.max_dimension) {
        // Already within both bounds: copy the accepted bytes VERBATIM — no
        // re-encode, so palette/grayscale/16-bit/interlaced survive.
        const path = writeImageSafely(out.outReal, out.outId, staging, name, raw, MAX_OUTPUT_NAME_COLLISIONS, opts._writeHooks);
        images.push({ path, bytes: raw.length, width: png.width, height: png.height, ...provenance });
        continue;
      }
      const { buffer, width, height } = downscaleImageToFit(accepted.decoded, args.max_dimension, args.byte_budget_bytes);
      // The re-encoded output passes the same acceptance gate before it is staged.
      const reencoded = acceptPng(buffer, MAX_DECODED_PIXELS_PER_IMAGE);
      if (!reencoded.ok) {
        failures.push({ file: name, reason: `re-encoded image failed validation: ${reencoded.reason}` });
        continue;
      }
      const path = writeImageSafely(out.outReal, out.outId, staging, name, buffer, MAX_OUTPUT_NAME_COLLISIONS, opts._writeHooks);
      if (buffer.length > args.byte_budget_bytes) {
        // Floor reached and still over budget: NEVER reported as ok.
        overBudget.push({ file: name, path, bytes: buffer.length, width, height });
      } else {
        images.push({ path, bytes: buffer.length, width, height, ...provenance });
      }
    } catch (err) {
      failures.push({ file: name, reason: `unexpected error: ${(err as Error).message}` });
    }
  }

  const wroteSomething = images.length + overBudget.length > 0;
  return {
    status: !wroteSomething ? "failed" : overBudget.length === 0 && failures.length === 0 ? "ok" : "partial",
    images,
    over_budget: overBudget,
    failures,
    session_id: sessionId,
    scanned_entries: harvest.scanned,
    enumeration_truncated: harvest.truncated,
    tokens_in: result.tokens_in,
    tokens_out: result.tokens_out,
    cost_usd: result.cost_usd,
    wall_ms: result.wall_ms,
  };
}


/**
 * Select the pinned critique model based on the escalate flag.
 * escalate selects a PINNED allow-listed model (JUDGE_MODEL_POLICY.codex.escalated — gpt-6-astra as of the 2026-10-03 amendment); caller-passed args.model remains ignored (invented-id guard).
 *
 * This is a pure exported helper so it can be unit-tested offline without
 * spawning the Codex CLI. codexCritique delegates to it internally.
 */
export function selectCritiqueModel(escalate: boolean): string {
  return escalate ? DEFAULT_MODELS.codex_critique_escalated : DEFAULT_MODELS.codex_critique;
}

/**
 * Resolve the concrete (model, reasoning_effort, source) a codex critique will
 * run at, from the shared critique option surface. Pure — exported so the
 * resolution can be unit-tested without spawning the Codex CLI.
 *
 * Throws (loudly) when the caller names a model or effort outside
 * JUDGE_MODEL_POLICY.codex, combines `model` with `escalate`, or deviates from
 * the pin without an override_source + override_reason.
 */
export function selectCritiqueInvocation(args: {
  model?: string;
  reasoning_effort?: string;
  escalate?: boolean;
  override_source?: string;
  override_reason?: string;
}): { model: string; reasoning_effort: JudgeReasoningEffort; source: JudgeOverrideSource } {
  return resolveJudgeSelection({ producer: "codex", ...args });
}

export async function codexCritique(
  args: z.infer<typeof CritiqueSchema>,
  opts: CodexGenerateInternalOptions = {}
): Promise<CodexResult> {
  // Resolve the judge selection against JUDGE_MODEL_POLICY.codex. Claude Code
  // drivers have repeatedly invented model ids (gpt-5-codex, o1, ...) which the
  // installed codex CLI does not serve; those used to be silently discarded,
  // which hid the driver bug. They now THROW — a caller that asked for a model
  // it will not get must be told, not quietly overridden.
  const selection = selectCritiqueInvocation(args);
  const effectiveModel = selection.model;
  const wrappedArtifact = wrapUntrusted("artifact-under-review", args.artifact_text);
  const judgePrompt =
    `You are an impartial code/spec/design judge. Apply the rubric below to the artifact.
` +
    `Return a JSON object with fields: outcome ("pass" | "fail" | "revise"), critique_md, and score_entries (an array of { dimension, score } entries where score is numeric 0..1).

` +
    `## Rubric
${args.rubric_md}

` +
    `## Artifact
${wrappedArtifact}

` +
    `Reply with the JSON object only and stop immediately after its closing brace.
`;
  const useDefaultSchema = !args.output_schema;
  const genArgs: z.infer<typeof GenerateSchema> = {
    prompt: judgePrompt,
    cwd: args.cwd,
    model: effectiveModel,
    sandbox: "read-only",
    skip_recap: true,
    // CONSTITUTION.md Article V as amended 2026-10-03 (SHA 27ae414d) pins every judge lane at
    // medium reasoning effort. The default path still resolves to medium; a
    // different effort only arrives through the escalated pin or a justified
    // override. Do not raise the DEFAULT without a constitution amendment.
    reasoning_effort: selection.reasoning_effort,
    output_schema: args.output_schema ?? buildCritiqueOutputSchema(),
    timeout_ms: args.timeout_ms,
  };
  // Use the injected invoker when provided (test DI seam); fall back to the
  // real codexGenerate for all production paths.
  // Capture the raw stdout of the last CLI run so the salvage step can read the
  // final agent message (CodexResult carries no stdout).
  let lastStdout = "";
  const baseRunCli = opts._runCli ?? runCliWithRetry;
  const capturingRunCli = async (o: CliRunOptions): Promise<CliRunResult> => {
    const run = await baseRunCli(o);
    lastStdout = run.stdout;
    return run;
  };
  const invoker = opts._invoke ?? ((ga) => codexGenerate(ga, { ...opts, _runCli: capturingRunCli }));
  const invoke = async () => {
    lastStdout = "";
    const res = await invoker(genArgs);
    return salvageCritiqueResult(res, lastStdout, { cwd: args.cwd, model: effectiveModel });
  };
  const result = useDefaultSchema
    ? await stabilizeCritiqueResult(invoke, { cwd: args.cwd, vendor: "codex" })
    : await invoke();

  // Annotate the envelope with the resolved selection so the effective model
  // and effort are readable by the caller without re-deriving them.
  result.reasoning_effort = selection.reasoning_effort;
  result.override_source  = selection.source;
  if (args.override_reason) result.override_reason = args.override_reason;

  // Pin mismatch is REPORTED, never thrown: the verdict itself is still a real
  // adjudication, and the provenance signal belongs in the ledger.
  const served = result.model_reported_by_cli;
  if (served && served !== effectiveModel) {
    result.pin_mismatch = true;
    log.warn(
      { requested: effectiveModel, served, cwd: args.cwd },
      "codex critique pin mismatch: the CLI reported serving a different model than the one resolved",
    );
  }
  return result;
}

// ─── Truncated-verdict salvage ───────────────────────────────────────────

/**
 * Complete a verdict that was cut off before its closing brackets. Trims
 * trailing whitespace, then appends 1..3 closing characters (`}` / `]` only) in
 * the order the bracket nesting implies. Never inserts any other character.
 */
export function salvageTruncatedVerdict(
  text: string,
): { ok: true; value: unknown; appended: string } | { ok: false } {
  const trimmed = text.replace(/\s+$/, "");
  if (!trimmed) return { ok: false };
  try { return { ok: true, value: JSON.parse(trimmed), appended: "" }; } catch { /* try to complete */ }

  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (const ch of trimmed) {
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === "\"") inString = false;
      continue;
    }
    if (ch === "\"") { inString = true; continue; }
    if (ch === "{") stack.push("}");
    else if (ch === "[") stack.push("]");
    else if (ch === "}" || ch === "]") {
      if (stack.pop() !== ch) return { ok: false };
    }
  }
  if (inString || stack.length < 1 || stack.length > 3) return { ok: false };
  const suffix = stack.reverse().join("");
  try { return { ok: true, value: JSON.parse(trimmed + suffix), appended: suffix }; } catch { return { ok: false }; }
}

function isTimeoutResult(result: CodexResult): boolean {
  const lastAttempt = result.attempts?.[result.attempts.length - 1];
  return (
    lastAttempt?.timed_out === true ||
    result.exit_code === 124 ||
    /timeout/i.test(result.reason ?? "") ||
    /timeout/i.test(lastAttempt?.stderr_tail ?? "")
  );
}

/**
 * True when a non-timeout run ended non-zero with a last agent message that
 * starts with `{` but is not valid JSON. parseCodexJsonl surfaces no
 * incomplete / max_output_tokens signal, so this pair is the detection.
 */
export function isTruncatedVerdictResult(result: CodexResult, lastMessage?: string): boolean {
  if (isTimeoutResult(result)) return false;
  if (result.exit_code === 0) return false;
  const msg = (lastMessage ?? "").trim();
  if (!msg.startsWith("{")) return false;
  try { JSON.parse(msg); return false; } catch { return true; }
}

function salvageCritiqueResult(
  result: CodexResult,
  stdout: string,
  ctx: { cwd: string; model: string },
): CodexResult {
  if (!stdout) return result;
  const items = parseCodexJsonl(stdout).items ?? [];
  const lastMessage = items[items.length - 1];
  if (lastMessage === undefined || !isTruncatedVerdictResult(result, lastMessage)) return result;
  const salvaged = salvageTruncatedVerdict(lastMessage);
  if (!salvaged.ok) return result;
  const text = JSON.stringify(salvaged.value);
  if (!validateCritiqueResult({ text, parsed: salvaged.value }).ok) return result;
  log.warn(
    { cwd: ctx.cwd, model: ctx.model, chars_appended: salvaged.appended.length, stdout_len: stdout.length },
    "codex critique verdict was truncated; salvaged by appending closing brackets only",
  );
  return { ...result, parsed: salvaged.value, text, exit_code: 0, salvaged: true };
}

// ─── JSONL parsing ───────────────────────────────────────────────────────
// Codex --json emits one event per line. Different versions vary slightly,
// so we extract defensively: token counts from any field that looks like
// {tokens|usage} on a final event, and concatenate text-bearing events.

export function parseCodexJsonl(stdout: string): {
  text?: string;
  /**
   * Text of each COMPLETE emitted item, in order, with event boundaries intact.
   * `text` above is these concatenated, which is lossy: under --output-schema the
   * codex CLI emits one item per assistant turn and each is a whole
   * schema-conforming object, so concatenation yields `{...}{...}` and destroys
   * the boundary a caller needs to pick the final answer over the preamble.
   */
  items?: string[];
  tokens_in?: number;
  tokens_out?: number;
  model?: string;
  session_id?: string;
} {
  const out: { text: string; items: string[]; tokens_in: number; tokens_out: number; model: string | undefined; session_id: string | undefined } = {
    text: "",
    items: [],
    tokens_in: 0,
    tokens_out: 0,
    model: undefined,
    session_id: undefined,
  };
  const lines = stdout.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== "{") continue;
    let evt: Record<string, unknown>;
    try { evt = JSON.parse(trimmed) as Record<string, unknown>; } catch { continue; }

    const t = (evt.type ?? evt.event ?? "") as string;
    const text = extractCodexEventText(evt);
    if (typeof text === "string" && text && (
      t.includes("text") ||
      t.includes("message") ||
      t.includes("output") ||
      t === "item.completed" ||
      t === ""
    )) {
      out.text += text;
      out.items.push(text);
    }

    // Capture a session id from any event that carries one. Codex versions
    // vary — common keys are session_id, sessionId, session.id.
    const sessionCandidate =
      (typeof evt.session_id === "string" && evt.session_id) ||
      (typeof evt.sessionId === "string" && evt.sessionId) ||
      (typeof (evt.session as { id?: string } | undefined)?.id === "string" && (evt.session as { id?: string }).id) ||
      undefined;
    if (sessionCandidate && !out.session_id) out.session_id = sessionCandidate as string;

    if (t.includes("complete") || t.includes("usage") || evt.tokens || evt.usage) {
      const usage = (evt.usage ?? evt.tokens ?? evt) as Record<string, unknown>;
      const tin  = num(usage.input_tokens ?? usage.prompt_tokens ?? usage.tokens_in);
      const tout = num(usage.output_tokens ?? usage.completion_tokens ?? usage.tokens_out);
      if (tin  !== null) out.tokens_in  = Math.max(out.tokens_in,  tin);
      if (tout !== null) out.tokens_out = Math.max(out.tokens_out, tout);
      if (typeof evt.model === "string") out.model = evt.model;
    }
  }
  return out.text ? out : { ...out, text: undefined };
}

function extractCodexEventText(evt: Record<string, unknown>): string | undefined {
  const direct = evt.text ?? evt.content ?? evt.delta;
  if (typeof direct === "string" && direct) return direct;

  const item = evt.item as { type?: unknown; text?: unknown; content?: unknown } | undefined;
  if (!item || typeof item !== "object") return undefined;
  if (typeof item.text === "string" && item.text) return item.text;
  if (!Array.isArray(item.content)) return undefined;

  const parts = item.content
    .map(entry => {
      if (!entry || typeof entry !== "object") return "";
      const record = entry as { text?: unknown };
      return typeof record.text === "string" ? record.text : "";
    })
    .filter(Boolean);
  return parts.length ? parts.join("") : undefined;
}

function num(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && /^\d+(\.\d+)?$/.test(v)) return Number(v);
  return null;
}

// ─── Server instructions (Phase B / R1.24-R1.29) ──────────────────────────
//
// Self-imposed 2048-byte UTF-8 budget (U-1, not a documented platform
// limit). R1.28 / GitHub #55: codexCritique DOES resume a prior Codex
// session today (:240 pushes --resume when getSession finds a row), so this
// string MUST NOT claim statelessness or describe the resume as intended —
// either would be false or would enshrine a known defect. It carries only
// the directive that is true both before and after #55 is fixed: pass the
// complete artifact and rubric every call, never rely on prior context.
// R1.29: fixing #55 MUST NOT require editing this string.
//
// NOTE TO THE GUARD-TEST AUTHOR: this comment necessarily contains the very
// phrases the guard forbids in the string ("resume a prior", "--resume") —
// its whole job is to explain why the string must not say them. So the guard
// MUST assert against the imported `CODEX_INSTRUCTIONS` const from `dist/`,
// never a grep over this source file: a source grep fires on these comment
// lines and reports a false positive. The same trap applies to the AC-7
// regex `documented (truncation )?limit` — the comments here and in
// harness-server.ts deliberately write "NOT a documented platform limit",
// so a loosened variant of that regex will match the honest comment. Assert
// on imported values, not on file text.
export const CODEX_INSTRUCTIONS =
  "pp_codex is a critique-only bridge to the Codex CLI, the default cross-vendor judge lane " +
  "(JUDGE-1). Its generate tool is deprecated and must not be used for stage generation.\n\n" +
  "critique takes the artifact and rubric. Pass the complete artifact and rubric on every call; " +
  "never rely on context from a previous call. Omit model to take the pinned default. model and " +
  "escalate are mutually exclusive. A non-allow-listed model or reasoning effort is rejected, never " +
  "silently replaced. Any non-default selection requires override_source and a non-empty " +
  "override_reason (JUDGE-1a).\n\n" +
  "A bridge error is never a verdict. A non-zero exit, timeout, transport failure or unparseable " +
  "response is an infrastructure failure — retry or surface it to the operator; do not record it " +
  "as a fail verdict.";

// ─── MCP server ──────────────────────────────────────────────────────────

const TOOLS = [
  {
    name: "generate",
    description:
      "Run `codex exec` headless against a worktree. Returns text plus token counts and cost. Pass output_schema (JSON Schema object) to constrain the response. Untrusted inputs (file content) should go in `untrusted_inputs` — the daemon wraps them in a no-instructions XML envelope before passing to Codex. Default sandbox is read-only; promote to workspace-write only when the active stage is an editing stage.",
    schema: GenerateSchema,
    handler: (args: unknown) => codexGenerate(GenerateSchema.parse(args)),
  },
  {
    name: "generate_image",
    description:
      "Run ONE fresh `codex exec` turn and harvest the PNGs it wrote for THAT turn's session into a caller-supplied output_dir, downscaled to a byte budget. " +
      "Returns absolute file paths plus width/height/bytes/provenance (generator, model, prompt) — NEVER base64. " +
      "HARVEST: codex writes images to `~/.codex/generated_images/<session-id>/`; only the directory of the session id codex reports for this turn is read — " +
      "never a newest-mtime scan, never another session's directory. The session id must be a hex/dash single path segment (else status invalid_session_id); " +
      "no reported id is status no_session_id. The turn is never resumed and never retried; a non-zero codex exit is status cli_failure. " +
      "CONTAINMENT: containment is physical (realpath), not lexical. A session directory that is a symlink/junction or resolves outside the images root is " +
      "status invalid_session_dir; the session directory's dev/ino seen by lstat must match its realpath's, and is re-checked on every file open. Each source file is opened, then the open fd is fstat-checked (regular file, size cap) and its dev/ino re-checked against an " +
      "lstat of the path and its realpath confined to the session directory, with the session-dir identity and the path-vs-fd identity re-checked LAST, after " +
      "all resolution; bytes are read from that fd only. An output_dir that is a symlink/junction (or a " +
      "component created for it that is one, or whose realpath is not the pinned existing ancestor plus the created names) is status invalid_output_dir, checked " +
      "before the codex turn; each created component's parent is identity-checked before its mkdir. " +
      "WRITES: no content byte is ever written through a path inside output_dir. Each image (already validated, and a re-encoded one validated again) is written " +
      "into a private per-call staging directory the daemon owns (PP_HOME/.pair-programmer/image-staging/<mkdtemp>. The staging PARENT is verified first by the one check the " +
      "sweep also uses (plain directory, not a link, realpath resolving to the same dev/ino, and on POSIX exactly mode 0700 owned by the daemon's uid; " +
      "created 0700 if absent, never chmod-ed — an unsafe parent makes the call return staging_unavailable and the sweep report parent_rejected), " +
      "pinned, and re-checked right before mkdtemp; the new directory must be a direct child of the pinned parent. mkdtemp creates it 0700 on POSIX and nothing is " +
      "changed or written through its path before it is verified: refused if it is a link, resolves outside the staging parent or its identity changes, " +
      "and on POSIX — checked after that — unless it is exactly mode 0700 and owned by the daemon's uid; on Windows it inherits the user-profile ACLs) and verified there (path still the exclusively-created file by dev/ino and size, realpath inside staging, bytes read back " +
      "through the fd equal the image). It then reaches output_dir by ONE exclusive hand-off per candidate name: a HARD LINK of the staged file (a link never " +
      "follows or replaces an existing entry — file, symlink or dangling symlink — so an occupied name is skipped and the next is tried). FAIL CLOSED: there is " +
      "no copy fallback, because every copy primitive can follow a link at the destination (on Windows even an exclusive copy follows a dangling symlink); if " +
      "a hard link is impossible (output_dir on a different filesystem from PP_HOME, or a filesystem without hard links) that image fails and nothing is " +
      "written into output_dir. The handed-off file is then verified through a fresh fd (regular file, the staged dev/ino, exact size, identical bytes) with all path " +
      "resolution first and the identity checks last (non-link, same dev/ino as the fd; output_dir's dev/ino pinned at preparation, so a same-path replacement " +
      "directory is refused). Nothing in output_dir is ever deleted, and NOTHING is deleted during a call at all: the call's staging directory (returned " +
      "as staging_dir) is RETAINED by design, also when setup fails after it was allocated. At the start of each call, staging directories older than 24h " +
      "are swept conservatively: the staging parent's realpath and dev/ino, and each staging directory's once moved aside, are bound and re-checked " +
      "(resolution first, identity last) before EVERY rename, unlink and rmdir and after EVERY listing attempt (also a failed one) — if either was replaced (e.g. by a link) the whole sweep stops and " +
      "nothing further is renamed or deleted; a directory is observed (non-link, plain directory, dev/ino, stale mtime), moved aside under a fresh " +
      "random name and re-checked (identity, and still stale); then a pre-pass requires EVERY entry to be a non-link regular file older than 24h — if any " +
      "is not, nothing in that directory is deleted; then each file is observed, moved aside under a fresh random name and re-checked (type, identity " +
      "AND staleness) immediately before its unlink. Uniform rule: ANY detected substitution — a directory or file whose identity or type no longer " +
      "matches what was observed (the directory is re-checked right before and right after its move-aside; each file against its pre-pass identity, " +
      "and again after its move-aside), or an observed file that is gone — and ANY filesystem failure during cleanup (rename, unlink, rmdir, lstat, " +
      "listing: ENOENT, EPERM, ENOTEMPTY or anything else; there is no error-and-continue path) stops the WHOLE sweep, with the exact deletions kept, " +
      "the location reported as unknown and every " +
      "unprocessed directory reported as stopped; a refresh (same inode, newer mtime) only stops deletion in that directory. Staging " +
      "cleanup reports deleted files exactly; remaining entries are never enumerated: on EVERY exit of a directory's processing (removal, " +
      "never-touched, skips, exceptions, binding failures, a failed final rmdir, a refused or unlistable parent) one record is returned and " +
      "logged with the directory's original name, its current name (null when removed or when its location is unknown after a binding failure), " +
      "the exact files the sweep unlinked from it (by the name each had when unlinked) and the outcome; every record except a successful " +
      "removal (never-touched directories included) states only \"remaining entries left in place in <current>; not enumerated\" (or " +
      "\"remaining entries left in place; location unknown; not enumerated\"); directories " +
      "are removed only when empty (rmdir); every listing reads at most 200 entries, and a staging " +
      "directory whose listing reaches 200 is skipped. RESIDUAL RISKS (stated, operator-accepted): (1) staging directories are retained until a later " +
      "call sweeps them; Node has no handle-bound rename/unlink/rmdir, so a same-user process swapping a path inside the daemon-private staging parent " +
      "(0700 on POSIX) in the instant between a re-check and the following syscall is not excluded. (2) Node has no " +
      "openat, so if output_dir or an ancestor is swapped for a link in the instant before the link syscall, the finished image can land in the link target; " +
      "that is detected and the image is refused; the staged object is truncated through the staging fd (reported as applying to the staged object " +
      "only, or as FAILED with its content UNKNOWN), and the state of the object at the published name is reported as UNKNOWN — never claimed to be " +
      "truncated, removed or safe. After a successful hand-off, any process with write access to output_dir can of course move, replace or modify the " +
      "finished file. (3) The per-call staging directory is private to the daemon's own OS user (0700 on POSIX; user-profile ACLs on Windows). A process " +
      "able to substitute files inside it already runs with the daemon's privileges, so a substitution there is an accepted residual. It is still " +
      "detected: if the published inode does not equal the verified staged object, the result is a per-file failure and the published object's state " +
      "is reported as UNKNOWN — never as truncated, removed, or safe. " +
      "VALIDATION: every PNG — including one copied verbatim — must pass a full structure check (signature, IHDR length 13 with legal fields, every chunk CRC, " +
      "PLTE rules incl. palette size, no unknown critical chunks, terminating IEND, no bytes after IEND). ONLY the four critical chunks IHDR, PLTE, IDAT " +
      "and IEND are accepted: a PNG carrying ANY ancillary chunk (gAMA, cHRM, sRGB, iCCP, tEXt, zTXt, iTXt, eXIf, pHYs, tIME, tRNS, bKGD, …) is " +
      "REFUSED, because the harvester does not validate metadata payloads. Its image data must inflate — with the inflater capped at the exact size IHDR " +
      "implies, after the 4096x4096 pixel cap — to exactly that size with valid scanline filter bytes (unused padding after the zlib stream is ignored, per PNG §11.2.3), so a decompression bomb is refused and the later " +
      "decode is bounded by the same size; it must then fully decode (e.g. every palette index within PLTE) before it is copied or downscaled. A file is harvested only once settled: the same dev/ino, size and mtime on two consecutive polls and ending in IEND; that observation must match the " +
      "fd at the final open and still match after the read, so a settled file swapped for another is refused. " +
      "Files whose mtime pre-dates the call are stale and refused. Malformed, unsettled, stale, linked or capped files are per-file `failures`, not a whole-call failure. " +
      "LIMITS: max_dimension must be in [256, 4096] (default 768; outside that range is REJECTED, not clamped). byte_budget_bytes default 300KB, max 32MiB. " +
      "Settle polling: at most 30 polls per call (hard cap), 100ms apart, and no poll starts after the 3s deadline. Budgets are CUMULATIVE per call " +
      "across all polls: each enumeration examines at most 200 session-directory entries and reads at most one more to detect truncation, and at most " +
      "1000 entries are READ per call, probes included (more sets enumeration_truncated / a budget failure); at most 20 distinct PNG NAMES are ever opened; each name is bound to " +
      "the first file identity seen under it and refused once that changes, so at most 40 distinct file OBJECTS are opened while polling and at most 20 " +
      "more at the final reads (a final-read object that is not the settled one is refused, never read into output) — at most 60 objects per call; at " +
      "most 180 open ATTEMPTS while polling plus at most 20 final reads (200 per call); exhausting a budget stops polling and reports what had not settled. Each PNG is at most 32MiB " +
      "(checked by fstat before reading) and 4096x4096 pixels (checked from IHDR before decoding); at most 100 alternative names are tried on an output name " +
      "collision. Downscaling starts directly at min(max_dimension, longest side) and halves toward the 256px floor: at most 5 encodes per image. " +
      "An image already within both bounds is copied byte-for-byte. One still over budget at the floor is written but listed in `over_budget` and the status is " +
      "\"partial\", never \"ok\". status: ok (all images clean) | partial (something written, plus over_budget/failures) | failed (nothing written). " +
      "WORST-CASE WALL CLOCK: one codex attempt bounded by timeout_ms (default 5 minutes; larger values are CLAMPED to 15 minutes; the runner's transient " +
      "retry is disabled for this tool), plus a git worktree probe capped at 5s, plus settle polling (no poll starts after 3s; the last poll's own work " +
      "may finish after it), plus the capped image processing above.",
    schema: GenerateImageSchema,
    handler: (args: unknown) => codexGenerateImage(GenerateImageSchema.parse(args)),
  },
  {
    name: "critique",
    description:
      "Use Codex as a judge. Wraps the artifact in an untrusted envelope and applies the rubric_md. Returns a structured verdict (outcome | critique_md | score). " +
      "Shares an IDENTICAL option surface with pp_agy.critique: artifact_text, rubric_md, cwd, model? (optional — omit to take the pinned JUDGE-1 default), reasoning_effort?, escalate?, override_source?, override_reason?, output_schema?, timeout_ms?. " +
      "model and reasoning_effort must be allow-listed for this vendor (JUDGE_MODEL_POLICY.codex) — a non-allow-listed value is REJECTED with an error, never silently replaced. Passing model together with escalate is an error. Any selection that differs from the pinned default requires both override_source and a non-empty override_reason. " +
      "The result carries the effective model, reasoning_effort, override_source, override_reason, plus model_reported_by_cli and pin_mismatch when the CLI reports serving a different model.",
    schema: CritiqueSchema,
    handler: (args: unknown) => codexCritique(CritiqueSchema.parse(args)),
  },
];

// Phase B / R3.1: side-effect-free surface projection, mirroring
// harness-server.ts's describeToolSurface(). No `_meta` plumbing exists on
// this bridge (R2.3), so no descriptor here ever carries one.
export function describeToolSurface(): Array<{ name: string; description: string }> {
  return TOOLS.map(t => ({ name: t.name, description: t.description }));
}

export async function runCodexMcpServer(): Promise<void> {
  const server = new Server(
    { name: "pp_codex", version: "0.1.0" },
    { capabilities: { tools: {} }, instructions: CODEX_INSTRUCTIONS }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map(t => ({
      name: t.name,
      description: t.description,
      inputSchema: zodToJsonSchema(t.schema),
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name, arguments: args } = req.params;
    const tool = TOOLS.find(t => t.name === name);
    if (!tool) return errorContent(new Error(`unknown tool: ${name}`));
    try {
      const result = await tool.handler(args ?? {});
      return jsonContent(result);
    } catch (err) {
      return errorContent(err);
    }
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  log.info("pp_codex MCP server running on stdio");

  // PP-RS-3 (issue 3): chain onto any onclose the SDK installed during connect.
  const _sdkOnclose = transport.onclose;
  transport.onclose = () => {
    try { _sdkOnclose?.(); } catch { /* best-effort */ }
    void shutdownAndExit("transport_close");
  };
  process.stdin.once("end", () => void shutdownAndExit("stdin_end"));
}

// Suppress unused variable warning on `existsSync`/`readFileSync` if not used yet.
void existsSync; void readFileSync;
