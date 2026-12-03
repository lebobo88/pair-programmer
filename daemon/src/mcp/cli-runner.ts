/**
 * Shared helpers for the codex/agy MCP servers' subprocess invocations.
 *
 * Two responsibilities:
 *   1. Retry-once on transient subprocess failure (configurable via
 *      CRITIQUE_RETRY_ATTEMPTS / CRITIQUE_RETRY_BACKOFF_MS in config). The
 *      retry is suppressed when stderr matches a "persistent" pattern (model
 *      not found, invalid model selection, auth, ENOENT, command-line-too-long)
 *      — retrying those just wastes time.
 *   2. Archive failure context to <cwd>/.harness/critique_failures/ so users
 *      and the judge sub-agent have post-hoc evidence. The path is returned in
 *      the result envelope as `failure_archive_path`.
 *
 * The judge sub-agents receive `exit_code`, `attempts[]`, and
 * `failure_archive_path` in the bridge response and use them to decide whether
 * to retry at the agent layer or surface `judge_tool_failed=true` to the
 * driver. This is defense-in-depth: server retries handle transient infra
 * blips silently; agent halts on truly broken environments.
 *
 * PP-RS-3 (issue 1 + 2): This module maintains a process-wide registry of
 * in-flight child processes and exports:
 *   - trackedExeca()              — drop-in execa wrapper that auto-registers /
 *                                   deregisters; all MCP-path spawns use this.
 *                                   Throws SpawnRefusedError once shutdown begins.
 *   - trackedExecaNoRefuse()      — teardown-safe variant: skips the
 *                                   _spawnRefused guard so worktree cleanup can
 *                                   proceed during shutdown, but still registers
 *                                   the child in ACTIVE_CHILDREN.  Throws
 *                                   SpawnRefusedError once _sealTeardown() is
 *                                   called (the final drain phase).
 *   - abortAllInFlightChildren()  — dynamic drain loop: SIGTERM→SIGKILL each
 *                                   batch, re-snapshot after each pass until
 *                                   empty (catches teardown children spawned
 *                                   mid-drain), then seals teardown so no new
 *                                   children can join after the final pass.
 *                                   While a critical op is in flight the drain
 *                                   uses ABORT_CRITICAL_GRACE_MS (default 10 s)
 *                                   instead of ABORT_GRACEFUL_MS (2 s) before
 *                                   escalating to SIGKILL, allowing small merges
 *                                   to complete atomically.  SIGKILL is always
 *                                   the final backstop.
 *   - enterCriticalOp() /         — bracket a project-root write (git merge /
 *     exitCriticalOp()              cpSync).  The drain loop reads the counter
 *                                   to decide which grace cap to use.
 *   - SpawnRefusedError           — typed sentinel for "daemon shutting down";
 *                                   callers MUST rethrow this before any
 *                                   destructive fallback.
 *   - _activeChildrenSize()       — test-only size accessor.
 */

import { execa, type ExecaError, type Options as ExecaOptions } from "execa";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import {
  CRITIQUE_RETRY_ATTEMPTS,
  CRITIQUE_RETRY_BACKOFF_MS,
  DEFAULT_CLI_TIMEOUT_MS,
} from "../config.js";
import { log } from "../util/logger.js";

// ─── In-flight child-process registry (PP-RS-3, WS7) ─────────────────────────
//
// Shutdown sequence (abortAllInFlightChildren):
//   1. _refuseNewSpawns()   — in-flight trackedExeca calls throw SpawnRefusedError.
//   2. DRAIN LOOP           — repeatedly SIGTERM→SIGKILL ACTIVE_CHILDREN, re-
//                             snapshot after each pass to catch teardown children
//                             spawned between passes.  Loop exits when a pass
//                             completes with an empty registry, or the overall
//                             ABORT_TOTAL_CAP_MS deadline is hit.
//   3. _sealTeardown()      — trackedExecaNoRefuse also throws SpawnRefusedError;
//                             no child can ever join the registry again.
//   4. FINAL DRAIN          — one more pass to confirm the registry is empty
//                             (handles any child spawned between the last loop
//                             pass and the seal).
//   5. Return unconfirmed   — true if any cap-hit survivors remain.
//
// This guarantees that a teardown child spawned between the snapshot and the
// seal is caught by the drain loop (it's in ACTIVE_CHILDREN already), and
// nothing can spawn after the seal.

/** Graceful-shutdown timeout per child: SIGTERM, then wait, then SIGKILL. */
const ABORT_GRACEFUL_MS = 2_000;

/**
 * Extended SIGTERM grace period for children that are inside a CRITICAL SECTION
 * (e.g. an in-flight git merge or copy-mode cpSync into the user's project root).
 * Allows a small merge to complete atomically before SIGKILL is sent.
 * The overall ABORT_TOTAL_CAP_MS still bounds the total shutdown time.
 */
const ABORT_CRITICAL_GRACE_MS = 10_000;

/** Overall cap so shutdown can't hang forever even if many children stall. */
const ABORT_TOTAL_CAP_MS = 15_000;

/** Min remaining time needed before starting another drain pass (ms). */
const DRAIN_PASS_MIN_BUDGET_MS = 100;

/**
 * Count of critical operations currently in flight (e.g. git merge or cpSync
 * into the user's project root).  Incremented by enterCriticalOp() BEFORE the
 * op begins, decremented in the finally block via exitCriticalOp().
 *
 * The drain loop checks this count when deciding whether to escalate from
 * SIGTERM to SIGKILL: as long as _criticalOpInFlight > 0, each child gets
 * ABORT_CRITICAL_GRACE_MS instead of ABORT_GRACEFUL_MS before SIGKILL.
 * SIGKILL is ALWAYS the final backstop once the critical grace cap is exceeded.
 */
let _criticalOpInFlight = 0;

/** Mark entry into a critical section (project-root write). */
export function enterCriticalOp(): void {
  _criticalOpInFlight++;
}

/** Mark exit from a critical section. Always call from a finally block. */
export function exitCriticalOp(): void {
  if (_criticalOpInFlight > 0) _criticalOpInFlight--;
}

/** Returns true while at least one critical op is in flight. */
export function isCriticalOpInFlight(): boolean {
  return _criticalOpInFlight > 0;
}

/** Test-only: returns the raw counter value. */
export function _criticalOpInFlightCount(): number {
  return _criticalOpInFlight;
}

/** Test-only: reset the critical-op counter. NEVER call in production. */
export function _resetCriticalOpForTest(): void {
  _criticalOpInFlight = 0;
}

interface ChildEntry {
  /** Kill the process with the given signal. */
  kill(signal: NodeJS.Signals): void;
  /** Promise that resolves when the process exits (fulfilled or rejected). */
  exitPromise: Promise<unknown>;
  /** OS PID for diagnostic logging; undefined if spawn failed before assignment. */
  pid: number | undefined;
}

const ACTIVE_CHILDREN = new Set<ChildEntry>();

/**
 * Typed sentinel thrown by trackedExeca (always) and trackedExecaNoRefuse
 * (after _sealTeardown).  Callers that catch git errors MUST check
 * `if (err instanceof SpawnRefusedError) throw err` BEFORE taking any
 * destructive fallback action (copy-mode fallback, rmSync, etc.), because a
 * refusal means the daemon is shutting down — not that git failed.
 */
export class SpawnRefusedError extends Error {
  constructor(message = "daemon shutting down — refusing new child spawn") {
    super(message);
    this.name = "SpawnRefusedError";
  }
}

/**
 * Module-level flag set by shutdown.ts BEFORE the drain loop.
 * Once true, trackedExeca throws SpawnRefusedError on every call.
 */
let _spawnRefused = false;

/**
 * Set by abortAllInFlightChildren() AFTER the drain loop empties the registry,
 * BEFORE the final drain pass.  Once true, trackedExecaNoRefuse also throws
 * SpawnRefusedError — sealing the registry so nothing can spawn between the
 * last drain pass and lock release.
 */
let _teardownSealed = false;

/**
 * Called by shutdown.ts (or abortAllInFlightChildren) as the first action.
 * After this returns, trackedExeca throws on every call.
 */
export function _refuseNewSpawns(): void {
  _spawnRefused = true;
}

/**
 * Called by abortAllInFlightChildren() after the drain loop empties the
 * registry.  After this returns, trackedExecaNoRefuse also throws, sealing
 * the registry permanently.
 */
export function _sealTeardown(): void {
  _teardownSealed = true;
}

/**
 * Returns true once shutdown has begun (i.e. _refuseNewSpawns() has been
 * called), including after teardown is sealed.
 *
 * WHY THIS EXISTS — the killed-mid-flight case:
 *   `instanceof SpawnRefusedError` only guards spawns that were REFUSED before
 *   starting.  A git child that was already running when the shutdown drain
 *   sends SIGTERM/SIGKILL rejects as an ordinary ExecaError (killed process),
 *   NOT SpawnRefusedError.  Without this predicate, those kills look like a
 *   genuine git failure and trigger destructive fallbacks (copy-mode, rmSync).
 *
 *   Callers MUST use the combined guard:
 *     if (err instanceof SpawnRefusedError || isShuttingDown()) throw err;
 *   BEFORE any destructive/copy/rmSync fallback.  This covers both:
 *     - refused-before-spawn  → SpawnRefusedError
 *     - killed-mid-flight     → isShuttingDown() === true
 *
 *   Normal (non-shutdown) git failures when isShuttingDown() is false still
 *   take their legitimate fallback (e.g. non-git repo → copy-mode is correct).
 */
export function isShuttingDown(): boolean {
  return _spawnRefused;
}

/**
 * Drop-in replacement for execa() that registers the child process in
 * ACTIVE_CHILDREN for the duration of its execution.  All MCP-path spawns
 * (tdd-gate, artifact-validators, copilot probe, cli-runner retry loop) MUST
 * use this instead of calling execa() directly.
 *
 * Throws SpawnRefusedError synchronously once _refuseNewSpawns() has been
 * called.  Callers MUST use the combined guard
 * `if (err instanceof SpawnRefusedError || isShuttingDown()) throw err`
 * before any destructive fallback — a refusal/kill is not a git/CLI failure,
 * it is a shutdown signal.
 *
 * Returns the same ResultPromise that execa() would return; callers await it
 * exactly as before.
 */
export function trackedExeca(
  file: string,
  args?: readonly string[],
  options?: ExecaOptions,
// eslint-disable-next-line @typescript-eslint/no-explicit-any
): ReturnType<typeof execa<any>> {
  if (_spawnRefused) {
    throw new SpawnRefusedError();
  }
  return _spawnTracked(file, args, options);
}

/**
 * Teardown-safe variant of trackedExeca.
 *
 * WHY THIS EXISTS: worktree cleanup (git worktree remove --force, git branch
 * -D) runs during teardownCandidates() and release(), which can be called while
 * shutdown is already in progress (_spawnRefused=true).  Routing teardown git
 * calls through the refusing trackedExeca would throw and leave orphaned
 * worktrees on disk.  trackedExecaNoRefuse skips the _spawnRefused guard so
 * teardown ALWAYS completes while the drain loop is running.
 *
 * DRAIN LOOP + SEAL contract:
 *   abortAllInFlightChildren() runs a dynamic drain loop that re-snapshots
 *   ACTIVE_CHILDREN after each pass, so any child spawned mid-drain (including
 *   from a teardown callback that the previous pass's SIGTERM triggered) is
 *   caught by the next pass.  Once the loop sees an empty registry, it calls
 *   _sealTeardown() so trackedExecaNoRefuse ALSO throws SpawnRefusedError —
 *   nothing can join after the seal.
 *
 * Both trackedExeca and trackedExecaNoRefuse register identically in
 * ACTIVE_CHILDREN; abortAllInFlightChildren() sees no distinction.
 * janitor.ts is the last-resort sync fallback for worktrees neither path
 * could clean up.
 */
export function trackedExecaNoRefuse(
  file: string,
  args?: readonly string[],
  options?: ExecaOptions,
// eslint-disable-next-line @typescript-eslint/no-explicit-any
): ReturnType<typeof execa<any>> {
  // Sealed after the drain loop empties: nothing may spawn after the final pass.
  if (_teardownSealed) {
    throw new SpawnRefusedError("daemon shutting down — teardown sealed, refusing new child spawn");
  }
  // Intentionally does NOT check _spawnRefused — teardown must proceed while
  // the drain loop is running.
  return _spawnTracked(file, args, options);
}

/**
 * Internal: spawn the child and register it in ACTIVE_CHILDREN.
 * Called by both trackedExeca (after refuse-guard) and trackedExecaNoRefuse
 * (after seal-guard).  Both variants register identically.
 * abortAllInFlightChildren() treats them identically.
 *
 * KNOWN LIMITATION (generic trackedExeca callers, and shutdown): only the
 * direct child pid execa/Node hands back is signalled (`ChildProcess.kill()`,
 * called by `entry.kill` below and by execa's own timeout/forceKillAfterDelay
 * escalation). A launcher process (e.g. a `.cmd`/`.bat` shim) whose real work
 * runs in a grandchild is NOT reaped on timeout or shutdown there — the
 * grandchild can outlive the direct child.
 *
 * SCOPED FIX (D3, lebobo88/pair-programmer#77): `runCliWithRetry` — the vendor
 * CLI path (codex / agy / copilot) — owns its timeout instead of delegating it
 * to execa. At timeout it ends the whole started tree (`_killProcessTree`:
 * `taskkill /PID <pid> /T /F` on Windows, signal to the negative pgid on POSIX
 * where that spawn is its own process group), only while the direct child's
 * `exit` event has not fired (so a recycled pid is never signalled; no pid is
 * ever recovered from the registry), with the timer clamped to 2^31-1 ms, and
 * with no change to the options other trackedExeca callers pass (so
 * `forceKillAfterDelay: false` is untouched). If inherited pipes keep execa's
 * promise open, the attempt resolves anyway after POST_KILL_SETTLE_MS. A child
 * that had already exited when the timeout fired cannot be tree-killed safely,
 * so its orphaned descendants (if any) are left alone; the call still resolves.
 *
 * History: a prior revision added a process-TREE sweep (taskkill /T on
 * Windows, a recursive WMI descendant walk, and POSIX process-group
 * signalling) to close that gap for ALL callers, but it was withdrawn: three cross-vendor
 * review passes found the sweep itself introduced new defects — a backstop
 * timer that could overflow Node's signed-32-bit timer limit and misfire
 * near-instantly at large configured timeouts, a same-registry-entry guard
 * that only proves Set membership and cannot detect OS pid reuse (so the
 * sweep could kill an unrelated process that inherited a recycled pid), and
 * a `forceKillAfterDelay: false` contract violation (execa deliberately
 * leaves a SIGTERM-ignoring process alive in that mode; the sweep forced
 * SIGKILL regardless). The sweep's only measured value was doctor's runtime,
 * which the bounded/parallel probe work below already delivers without it.
 */
let _spawnTapForTest: ((file: string, args?: readonly string[], options?: ExecaOptions) => void) | null = null;

function _spawnTracked(
  file: string,
  args?: readonly string[],
  options?: ExecaOptions,
// eslint-disable-next-line @typescript-eslint/no-explicit-any
): ReturnType<typeof execa<any>> {
  _spawnTapForTest?.(file, args, options);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const child = execa(file, args as string[], options as any);
  // Wrap the child promise so we can await exit without .kill() interfering.
  const exitPromise: Promise<unknown> = child.then(
    () => { /* resolved */ },
    () => { /* rejected — process exited non-zero or was killed; that's fine */ },
  );
  const entry: ChildEntry = {
    pid: child.pid,
    kill: (signal) => {
      try { child.kill(signal); } catch { /* best-effort */ }
    },
    exitPromise,
  };
  ACTIVE_CHILDREN.add(entry);
  // Auto-deregister when the process finishes (success or failure).
  void exitPromise.then(() => ACTIVE_CHILDREN.delete(entry));
  return child;
}

/**
 * Terminate all registered in-flight CLI child processes and await confirmed exit.
 *
 * Algorithm (WS7 dynamic drain + seal):
 *
 *   Pre-condition: _refuseNewSpawns() has been called (trackedExeca throws).
 *
 *   DRAIN LOOP (while teardown children may still join):
 *     Repeat until a pass starts with ACTIVE_CHILDREN empty OR the overall
 *     ABORT_TOTAL_CAP_MS deadline is hit:
 *       1. Snapshot the current ACTIVE_CHILDREN.
 *       2. For each entry: SIGTERM → wait ABORT_GRACEFUL_MS → SIGKILL → wait
 *          remaining budget.  Confirmed exits are removed from the set.
 *       3. After the pass, re-check ACTIVE_CHILDREN.  If empty: DONE.
 *          If not: teardown children joined during this pass; loop again.
 *
 *   SEAL:
 *     _sealTeardown() — trackedExecaNoRefuse now also throws SpawnRefusedError.
 *
 *   FINAL DRAIN:
 *     One more pass for children spawned between the last loop pass and the
 *     seal (extremely narrow race; handled for correctness).
 *
 *   RETURN: true if any cap-hit survivors remain in ACTIVE_CHILDREN.
 *     shutdownAndExit conservatively retains locks when any survivor exists.
 *     The janitor TTL reaper will clean up retained locks.
 */
export async function abortAllInFlightChildren(): Promise<boolean> {
  const overallDeadline = Date.now() + ABORT_TOTAL_CAP_MS;

  // ── DRAIN LOOP ────────────────────────────────────────────────────────────
  // Re-snapshot on every iteration so teardown children spawned between passes
  // are caught.  Loop terminates when a pass starts empty (no more children to
  // kill) or the overall deadline is exceeded.
  while (ACTIVE_CHILDREN.size > 0) {
    const remaining = overallDeadline - Date.now();
    if (remaining < DRAIN_PASS_MIN_BUDGET_MS) {
      log.warn("shutdown: ABORT_TOTAL_CAP_MS hit during drain loop; breaking");
      break;
    }

    const entries = Array.from(ACTIVE_CHILDREN);
    log.info({ count: entries.length }, "shutdown: drain pass — aborting in-flight CLI children");

    const passDeadline = overallDeadline; // share the overall deadline across passes

    const perChildTasks = entries.map(async (entry) => {
      // 1. Send SIGTERM.
      entry.kill("SIGTERM");

      // 2. Await real exit, bounded by grace period.
      // If a critical op (project-root merge/copy) is in flight, use the longer
      // ABORT_CRITICAL_GRACE_MS so a small merge can finish atomically before we
      // escalate to SIGKILL.  SIGKILL is always the final backstop.
      const baseGrace = _criticalOpInFlight > 0 ? ABORT_CRITICAL_GRACE_MS : ABORT_GRACEFUL_MS;
      const gracePeriod = Math.min(
        baseGrace,
        Math.max(0, passDeadline - Date.now()),
      );
      if (_criticalOpInFlight > 0) {
        log.info(
          { pid: entry.pid, critical_ops: _criticalOpInFlight, grace_ms: gracePeriod },
          "shutdown: critical op in flight — awaiting extended SIGTERM grace before SIGKILL",
        );
      }
      const exitedAfterTerm = await Promise.race([
        entry.exitPromise.then(() => true),
        sleep(gracePeriod).then(() => false),
      ]);

      if (!exitedAfterTerm) {
        // 3. Grace period expired — escalate to SIGKILL.
        // If a critical op is still in flight here, the critical-grace cap was
        // exceeded; SIGKILL is inevitable.  The caller must detect this and emit
        // a recovery note (see best-of-n.ts mergeInterrupted path).
        log.warn({ pid: entry.pid, critical_ops: _criticalOpInFlight }, "shutdown: child did not exit after SIGTERM grace; sending SIGKILL");
        entry.kill("SIGKILL");

        // 4. Await the REAL exit event after SIGKILL (not a fixed sleep).
        const remainingAfterKill = Math.max(0, passDeadline - Date.now());
        const exitedAfterKill = await Promise.race([
          entry.exitPromise.then(() => true),
          sleep(remainingAfterKill).then(() => false),
        ]);

        if (!exitedAfterKill) {
          // 5. Hard cap hit for this entry — entry remains for survivor detection.
          log.warn(
            { pid: entry.pid },
            "shutdown: child not confirmed terminated before cap; entry retained in registry",
          );
          return;
        }
      }

      // Exit confirmed — remove from the live set.
      ACTIVE_CHILDREN.delete(entry);
    });

    // Apply the pass-level overall cap.
    await Promise.race([
      Promise.allSettled(perChildTasks),
      sleep(Math.max(0, overallDeadline - Date.now())).then(() => {
        log.warn("shutdown: overall cap hit during drain pass; breaking loop");
      }),
    ]);
    // Loop head re-checks ACTIVE_CHILDREN.size; if children were added during
    // this pass (teardown spawning new children), the next iteration catches them.
  }

  // ── SEAL ─────────────────────────────────────────────────────────────────
  // Prevent any further spawns from trackedExecaNoRefuse.  Called here so the
  // seal happens after the drain loop has emptied (or capped out on) the
  // registry.
  _sealTeardown();

  // ── FINAL DRAIN ──────────────────────────────────────────────────────────
  // Extremely narrow window: a child could have been spawned between the last
  // loop pass and the seal above.  One final pass handles that race.
  if (ACTIVE_CHILDREN.size > 0) {
    log.info(
      { count: ACTIVE_CHILDREN.size },
      "shutdown: final drain pass after teardown seal",
    );
    const finalEntries = Array.from(ACTIVE_CHILDREN);
    await Promise.allSettled(
      finalEntries.map(async (entry) => {
        entry.kill("SIGTERM");
        const remainingFinal = Math.max(0, overallDeadline - Date.now());
        const exited = await Promise.race([
          entry.exitPromise.then(() => true),
          sleep(remainingFinal).then(() => false),
        ]);
        if (exited) {
          ACTIVE_CHILDREN.delete(entry);
        } else {
          entry.kill("SIGKILL");
          // Best-effort: don't wait further if deadline is gone.
          const afterKill = Math.max(0, overallDeadline - Date.now());
          const exitedK = await Promise.race([
            entry.exitPromise.then(() => true),
            sleep(afterKill).then(() => false),
          ]);
          if (exitedK) ACTIVE_CHILDREN.delete(entry);
        }
      }),
    );
  }

  // After all passes: any entry still in ACTIVE_CHILDREN is a genuine cap-hit
  // survivor.  Return true so shutdownAndExit retains locks conservatively.
  if (ACTIVE_CHILDREN.size > 0) {
    log.warn(
      { remaining: ACTIVE_CHILDREN.size },
      "shutdown: registry non-empty after drain+seal — cap-hit children not confirmed terminated",
    );
    return true;
  }
  return false;
}

/**
 * TEST-ONLY: inject a fake ChildEntry into ACTIVE_CHILDREN so tests can
 * simulate a child whose exitPromise never settles within the abort cap.
 * Never call this in production code.
 */
export function _registerFakeChildForTest(entry: ChildEntry): void {
  ACTIVE_CHILDREN.add(entry);
}

/** Test-only: returns the current registry size without mutating it. */
export function _activeChildrenSize(): number {
  return ACTIVE_CHILDREN.size;
}

/** Test-only: returns whether new spawns are currently refused. */
export function _isSpawnRefused(): boolean {
  return _spawnRefused;
}

/** Test-only: returns whether teardown has been sealed. */
export function _isTeardownSealed(): boolean {
  return _teardownSealed;
}

/**
 * Test-only: reset all shutdown flags so tests that run sequentially can
 * exercise the full lifecycle more than once.  NEVER call in production code.
 */
export function _resetSpawnRefusedForTest(): void {
  _spawnRefused = false;
  _teardownSealed = false;
  _criticalOpInFlight = 0;
}

/**
 * Stderr substrings that indicate a *persistent* failure where retrying would
 * just produce the same outcome. Auth, missing binary, missing model, etc.
 */
const PERSISTENT_STDERR_PATTERNS = [
  /command line is too long/i,
  /enoent/i,
  /not found/i,
  /eacces/i,
  /authentication failed/i,
  /invalid api key/i,
  /model[^\n]{0,80}not found/i,
  /unsupported model/i,
  /no such model/i,
  // agy deterministic model-id rejection. These are UNANCHORED substring
  // matches, but each requires its full contiguous phrase, which is what keeps
  // them narrow: a genuine transient such as "TLS certificate authority not
  // recognized, retrying handshake" or "upstream proxy not recognized;
  // connection reset by peer" contains "not recognized" but never "not
  // recognized as a known model", so it stays transient and is still retried.
  // Do NOT relax either pattern to a bare /not recognized/i — dedicated guards
  // in daemon/test/agy-model-id-classification.unit.mjs assert those two
  // strings remain transient and will go red if you do.
  /invalid model selection/i,
  /not recognized as a known model/i,
];

export type CliAttempt = {
  exit_code: number;
  stderr_tail: string;
  wall_ms: number;
  /** True when execa killed the child for exceeding timeout_ms (execa's `timedOut`). */
  timed_out?: boolean;
  /** "transient" | "persistent" — set after classification, only on failure */
  classification?: "transient" | "persistent" | "schema_stall";
  /** True when the schema-stall watchdog killed the child (pair-programmer#105). */
  schema_stall?: boolean;
};

export type CliRunResult = {
  stdout: string;
  stderr: string;
  exit_code: number;
  wall_ms: number;
  attempts: CliAttempt[];
  failure_archive_path?: string;
};

export interface CliRunOptions {
  /** Binary to invoke, e.g. "codex" or "agy". */
  bin: string;
  /** CLI args, including `--model`, `--prompt-file`, etc. */
  cliArgs: string[];
  /** Working directory to spawn the subprocess in (also used for the failure archive). */
  cwd: string;
  /** Vendor tag used in the archive filename and log breadcrumb. */
  vendor: "codex" | "agy" | "copilot";
  /**
   * If provided, written to the subprocess's stdin (and stdin closed). Use this
   * for codex `exec -` to bypass the Windows 8191-char command-line limit on
   * large prompts. When set, stdio is forced to ["pipe", "pipe", "pipe"].
   */
  input?: string;
  /** Per-call timeout. Falls back to DEFAULT_CLI_TIMEOUT_MS. */
  timeout_ms?: number;
  /**
   * Default true. When false the call makes exactly ONE attempt, so its
   * worst-case wall clock is `timeout_ms` rather than twice that plus backoff.
   * `pp_codex.generate_image` sets it: a retried turn is a second, different
   * codex session, and its tool description states a single-attempt bound.
   */
  retry_on_transient?: boolean;
  /**
   * Opt-in schema-stall watchdog (pair-programmer#105), for codex `--output-schema`
   * runs. Armed when a `turn.started` JSONL event is seen on stdout and satisfied by
   * any `item.*` event (cleared as well by `turn.completed`, `turn.failed` or `error`).
   * If this many ms elapse after `turn.started` with no such event the process tree
   * is killed and the attempt is classified `schema_stall`: non-transient, never
   * retried. Unset (or <= 0) leaves behaviour exactly as before.
   */
  schema_stall_ms?: number;
}

/** Attempts `runCliWithRetry` will make at most for these options. */
export function cliAttemptBudget(opts: Pick<CliRunOptions, "retry_on_transient">): number {
  return opts.retry_on_transient === false ? 1 : 1 + Math.max(0, CRITIQUE_RETRY_ATTEMPTS);
}

export interface CliFailureArchiveOptions {
  cwd: string;
  vendor: "codex" | "agy" | "copilot";
  attempts: CliAttempt[];
  stdout: string;
  stderr?: string;
  cliArgs?: string[];
  bin?: string;
  exit_code?: number;
  reason?: string;
}

export function isPersistentStderr(stderr: string): boolean {
  if (!stderr) return false;
  return PERSISTENT_STDERR_PATTERNS.some(re => re.test(stderr));
}

// ─── stdout classification (codex JSONL vendor faults) ──────────────────────
//
// Why this exists: the codex CLI writes API errors as JSONL events on STDOUT,
// e.g. {"type":"error","message":"400 ... invalid_json_schema ..."}. The
// classifier historically read only stderr, so a deterministic HTTP 400 was
// labelled "transient" and burned the whole retry budget re-sending a request
// the vendor will reject identically every time (~$4.30 wasted in
// run_WuP005xQIXS4). This is the AGY-MODEL-ID-STALE failure shape in a
// different stream.
//
// The predicate is deliberately NARROW. Blanket-classifying stdout errors as
// persistent would break genuine transients: 429 rate limits and 5xx server
// errors MUST keep retrying. So each candidate line must (a) match a
// deterministic marker and (b) NOT match a transient veto.

/**
 * Deterministic vendor faults: the request itself is malformed/unacceptable,
 * so an identical retry produces an identical rejection.
 */
const DETERMINISTIC_STDOUT_PATTERNS = [
  /invalid_json_schema/i,
  /invalid_request_error/i,
  // Explicit 4xx client-error status on a JSONL error event. 408 (timeout) and
  // 429 (rate limit) are excluded here and additionally vetoed below.
  /\b(?:"?status(?:_code)?"?\s*[:=]\s*"?)(4(?:0[0-79]|1[0-8]|2[0-8]|3[01]|5[01]))\b/i,
];

/**
 * Transient veto markers. If a line carries one of these it stays "transient"
 * even if a deterministic marker also appears on it — retrying a rate limit or
 * a server-side fault is exactly the right behaviour.
 */
const TRANSIENT_STDOUT_VETO = [
  /\b429\b/,
  /rate[_ -]?limit/i,
  /\b5\d{2}\b/,
  /\b408\b/,
  /overloaded/i,
  /server[_ -]?error/i,
  /service[_ -]?unavailable/i,
  /\btimeout\b/i,
  /temporarily unavailable/i,
  /connection reset/i,
  /econnreset|epipe|etimedout|econnrefused/i,
  /socket hang up/i,
];

/**
 * True when stdout carries a JSONL error event describing a DETERMINISTIC
 * vendor API fault (bad schema, malformed request, non-retryable 4xx).
 *
 * Only lines that look like an error event are considered — either a JSON
 * object with `"type":"error"`, or a line already matched by a deterministic
 * marker. This keeps ordinary model output that merely mentions the word
 * "error" from short-circuiting the retry.
 */
export function isPersistentStdout(stdout: string): boolean {
  if (!stdout) return false;

  // BUFFER-WIDE VETO, not per-line. An earlier revision applied the veto with
  // `continue`, which skipped only the offending line -- so a JSONL buffer whose
  // first line was a deterministic 400 and whose fiftieth line was a 429 returned
  // `persistent` before the 429 was ever examined. That is the UNSAFE direction:
  // it stops retrying a genuine rate limit, which is worse than the bug this
  // function exists to fix. If ANY line anywhere in the buffer looks transient,
  // the whole buffer is treated as transient and we retry.
  const lines = stdout.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (lines.some(line => TRANSIENT_STDOUT_VETO.some(re => re.test(line)))) return false;

  for (const line of lines) {
    // Require STRUCTURED evidence of a vendor error event. Previously this was
    // `isErrorEvent || namedFault`, so ordinary model output merely quoting the
    // string "invalid_request_error" -- e.g. a critique discussing this very code
    // -- classified as persistent. The conjunction means prose cannot trip it.
    const isErrorEvent = /"type"\s*:\s*"error"/.test(line);
    if (!isErrorEvent) continue;
    if (DETERMINISTIC_STDOUT_PATTERNS.some(re => re.test(line))) return true;
  }
  return false;
}
// ─── per-attempt spawn with process-tree kill (D3) ─────────────────────────

/** After the tree kill, how long an attempt waits for execa before resolving anyway. */
export const POST_KILL_SETTLE_MS = 2_000;
/** Node's setTimeout overflows (and fires at ~1 ms) above the signed 32-bit limit. */
const MAX_TIMER_MS = 2 ** 31 - 1;

type KillableChild = { pid?: number; kill: (signal?: NodeJS.Signals | number) => boolean };
type TreeKillFn = (pid: number, child: KillableChild) => void;

/**
 * End the process tree rooted at `pid`. Callers MUST only pass the pid of a
 * child this module started whose `exit` event has not fired.
 */
function _killProcessTree(pid: number, child: KillableChild): void {
  const direct = (): void => { try { child.kill("SIGKILL"); } catch { /* best-effort */ } };
  if (process.platform === "win32") {
    try {
      const tk = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      tk.on("error", direct);
      tk.on("exit", (code) => { if (code !== 0) direct(); });
    } catch { direct(); }
    return;
  }
  // POSIX: the attempt spawns detached (own process group), so -pid is its pgid.
  try { process.kill(-pid, "SIGKILL"); } catch { direct(); }
}

let _treeKill: TreeKillFn = _killProcessTree;
/** Test-only: replace the tree-kill (spy / simulate a signal-only kill). null restores. */
export function _setTreeKillForTest(fn: TreeKillFn | null): void {
  _treeKill = fn ?? _killProcessTree;
}
type ChildSettleFn = (child: any) => Promise<unknown>;
let _childSettle: ChildSettleFn | null = null;
/** Test-only: replace the promise the attempt awaits for the child (reject / never settle). null restores. */
export function _setChildSettleForTest(fn: ChildSettleFn | null): void {
  _childSettle = fn;
}
/** Test-only: observe the (file, args, options) every trackedExeca spawn receives. */
export function _setSpawnTapForTest(fn: typeof _spawnTapForTest): void {
  _spawnTapForTest = fn;
}

async function _runCliAttempt(opts: CliRunOptions): Promise<{
  stdout: string; stderr: string; exitCode: number; timedOut: boolean; schemaStall: boolean;
}> {
  const requested = opts.timeout_ms ?? DEFAULT_CLI_TIMEOUT_MS;
  const child = trackedExeca(opts.bin, opts.cliArgs, {
    cwd: opts.cwd,
    reject: false,
    windowsHide: true,
    stdio: opts.input !== undefined ? ["pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"],
    ...(opts.input !== undefined ? { input: opts.input } : {}),
    // POSIX: own process group so the tree kill can signal -pgid.
    ...(process.platform !== "win32" ? { detached: true } : {}),
  });
  let exited = false;
  child.once("exit", () => { exited = true; });
  let partialOut = "";
  let partialErr = "";
  const PARTIAL_CAP = 4_000_000;
  child.stderr?.on("data", (c: Buffer | string) => { if (partialErr.length < PARTIAL_CAP) partialErr += c.toString(); });

  let timedOut = false;
  let schemaStall = false;
  let signalSettle: () => void = () => {};
  const settleDeadline = new Promise<"deadline">((res) => { signalSettle = () => res("deadline"); });
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  // Schema-stall watchdog (#105): armed on a `turn.started` JSONL line, satisfied
  // by any `item.*` event. Only active when the caller opted in via schema_stall_ms.
  const stallMs = opts.schema_stall_ms;
  const stallEnabled = typeof stallMs === "number" && Number.isFinite(stallMs) && stallMs > 0;
  let stallTimer: ReturnType<typeof setTimeout> | undefined;
  let stallDone = false; // an item.* / terminal event was seen: never re-arm
  let lineBuf = "";
  const clearStall = () => { if (stallTimer) { clearTimeout(stallTimer); stallTimer = undefined; } };
  const onStallEvent = (type: string) => {
    if (type === "turn.started") {
      if (!stallDone && !stallTimer && stallEnabled) {
        stallTimer = setTimeout(() => {
          stallTimer = undefined;
          if (exited || timedOut) return;
          schemaStall = true;
          if (child.pid !== undefined) {
            try { _treeKill(child.pid, child); } catch (err) { log.warn({ err }, "cli-runner: tree kill failed"); }
          }
          settleTimer = setTimeout(signalSettle, POST_KILL_SETTLE_MS);
        }, Math.min(stallMs as number, MAX_TIMER_MS));
      }
    } else if (type.startsWith("item.") || type === "turn.completed" || type === "turn.failed" || type === "error") {
      stallDone = true;
      clearStall();
    }
  };
  child.stdout?.on("data", (c: Buffer | string) => {
    const text = c.toString();
    if (partialOut.length < PARTIAL_CAP) partialOut += text;
    if (!stallEnabled || stallDone) return;
    lineBuf += text;
    let nl: number;
    while ((nl = lineBuf.indexOf("\n")) >= 0) {
      const line = lineBuf.slice(0, nl).trim();
      lineBuf = lineBuf.slice(nl + 1);
      if (!line.startsWith("{")) continue;
      try {
        const ev = JSON.parse(line) as { type?: unknown };
        if (typeof ev.type === "string") onStallEvent(ev.type);
      } catch { /* not a JSONL event line */ }
    }
    if (lineBuf.length > 1_000_000) lineBuf = "";
  });
  if (Number.isFinite(requested) && requested > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      // Only a child whose exit event has NOT fired is signalled, so a recycled
      // pid can never be hit.
      if (!exited && child.pid !== undefined) {
        try { _treeKill(child.pid, child); } catch (err) { log.warn({ err }, "cli-runner: tree kill failed"); }
      }
      settleTimer = setTimeout(signalSettle, POST_KILL_SETTLE_MS);
    }, Math.min(requested, MAX_TIMER_MS));
  }
  try {
    const outcome = await Promise.race([
      (_childSettle ? _childSettle(child) : (child as Promise<unknown>)).then((r: unknown) => ({ ok: r }), (e: unknown) => ({ err: e })),
      settleDeadline,
    ]) as { ok: Record<string, unknown> } | { err: unknown } | "deadline";
    const note = schemaStall
      ? `[pp cli-runner] schema_stall: no item.* event ${stallMs} ms after turn.started under --output-schema; process tree killed`
      : `[pp cli-runner] timeout: no result ${requested} ms after start; process tree killed`;
    const killedByUs = timedOut || schemaStall;
    if (outcome === "deadline") {
      // execa never settled (inherited pipes held open past the kill): resolve
      // ourselves, drop the pipes, and report a timeout.
      try { child.stdout?.destroy(); child.stderr?.destroy(); child.stdin?.destroy(); } catch { /* best-effort */ }
      return { stdout: partialOut, stderr: `${partialErr}\n${note}`, exitCode: 124, timedOut: !schemaStall, schemaStall };
    }
    if ("err" in outcome) {
      // execa no longer owns the timeout, so a rejection after our timer fired
      // carries no timedOut flag: keep the timeout state here instead of
      // throwing it away (the caller would record a plain, retryable failure).
      if (!killedByUs) throw outcome.err;
      const e =outcome.err as { stdout?: unknown; stderr?: unknown; exitCode?: number };
      return {
        stdout: toStr(e?.stdout) || partialOut,
        stderr: `${toStr(e?.stderr) || partialErr}\n${note}`,
        exitCode: e?.exitCode || 124,
        timedOut: !schemaStall,
        schemaStall,
      };
    }
    const result = outcome.ok as { stdout?: unknown; stderr?: unknown; exitCode?: number; signal?: string; failed?: boolean };
    const stderr = toStr(result.stderr);
    return {
      stdout: toStr(result.stdout),
      stderr: killedByUs ? `${stderr}\n${note}` : stderr,
      // A signal-killed child has no exitCode; never record that as success.
      // A timed-out attempt is NEVER exit 0, even if the child exited 0 in the
      // window between the timer firing and the asynchronous kill landing.
      exitCode: killedByUs ? (result.exitCode || 124) : (result.exitCode ?? (result.signal || result.failed ? 1 : 0)),
      timedOut,
      schemaStall,
    };
  } finally {
    if (timer) clearTimeout(timer);
    clearStall();
    if (settleTimer) clearTimeout(settleTimer);
  }
}

/**
 * Run the sub-CLI with one server-side retry on transient failure. Each
 * attempt's outcome is captured into `attempts[]`. Persistent failures (per
 * `isPersistentStderr`) skip the retry to avoid wasting wall-clock.
 *
 * On final non-zero exit, archives the failure context to
 * <cwd>/.harness/critique_failures/<vendor>_<unix_ms>.txt and returns the
 * path in `failure_archive_path` so callers can include it in their response.
 *
 * Note: this function does not interpret stdout for CONTENT — callers do their
 * own parsing (Codex JSONL, agy plain text). It does scan stdout for
 * deterministic vendor API faults via `isPersistentStdout`, because codex
 * emits those as JSONL on stdout rather than stderr.
 */
export async function runCliWithRetry(opts: CliRunOptions): Promise<CliRunResult> {
  const totalAttempts = cliAttemptBudget(opts);
  const attempts: CliAttempt[] = [];
  let lastStdout = "";
  let lastStderr = "";
  let lastExit = 0;

  for (let i = 0; i < totalAttempts; i++) {
    const start = Date.now();
    let stdout = "";
    let stderr = "";
    let exitCode = 0;
    let timedOut = false;
    let schemaStall = false;
    try {
      // trackedExeca registers the child in ACTIVE_CHILDREN automatically.
      const result = await _runCliAttempt(opts);
      stdout = result.stdout;
      stderr = result.stderr;
      exitCode = result.exitCode;
      timedOut = result.timedOut;
      schemaStall = result.schemaStall;
    } catch (err) {
      const e = err as ExecaError;
      stdout = toStr(e.stdout);
      stderr = toStr(e.stderr);
      exitCode = (e.exitCode as number | undefined) ?? 1;
      timedOut = e.timedOut === true;
    }
    const wall_ms = Date.now() - start;
    // Classify on BOTH streams: codex reports API faults as JSONL on stdout,
    // agy and spawn-level faults land on stderr.
    const persistent = exitCode !== 0 && !schemaStall && (isPersistentStderr(stderr) || isPersistentStdout(stdout));
    attempts.push({
      exit_code: exitCode,
      stderr_tail: stderr.slice(-512),
      wall_ms,
      ...(timedOut ? { timed_out: true } : {}),
      ...(schemaStall ? { schema_stall: true } : {}),
      classification: exitCode === 0
        ? undefined
        : schemaStall ? "schema_stall" : persistent ? "persistent" : "transient",
    });
    lastStdout = stdout;
    lastStderr = stderr;
    lastExit = exitCode;

    if (exitCode === 0) break;

    log.warn(
      { vendor: opts.vendor, exitCode, attempt: i + 1, persistent, stderr_tail: stderr.slice(-512) },
      `${opts.vendor} returned non-zero`
    );

    if (persistent) break;
    // A schema stall is non-transient: the same schema stalls the same way on a
    // retry, so never burn another full window (#105).
    if (schemaStall) break;
    // A timed-out attempt is never retried (keyed on the attempt's own
    // timed_out flag, not on its exit code): a retry would double the call's
    // wall clock past timeout_ms for a CLI that already burned the whole budget.
    if (timedOut) break;
    if (i === totalAttempts - 1) break;
    await sleep(CRITIQUE_RETRY_BACKOFF_MS);
  }

  let failure_archive_path: string | undefined;
  if (lastExit !== 0) {
    failure_archive_path = archiveCliFailureContext({
      cwd: opts.cwd,
      vendor: opts.vendor,
      attempts,
      stdout: lastStdout,
      stderr: lastStderr,
      cliArgs: opts.cliArgs,
      bin: opts.bin,
      exit_code: lastExit,
    });
  }

  return {
    stdout: lastStdout,
    stderr: lastStderr,
    exit_code: lastExit,
    wall_ms: attempts.reduce((acc, a) => acc + a.wall_ms, 0),
    attempts,
    failure_archive_path,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function toStr(v: unknown): string {
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.map(item => (typeof item === "string" ? item : "")).join("\n");
  if (v instanceof Uint8Array) return Buffer.from(v).toString("utf8");
  return String(v);
}

export function archiveCliFailureContext(opts: CliFailureArchiveOptions): string | undefined {
  try {
    const dir = join(opts.cwd, ".harness", "critique_failures");
    mkdirSync(dir, { recursive: true });
    const ts = Date.now();
    const path = join(dir, `${opts.vendor}_${ts}.txt`);
    const cliArgs = opts.cliArgs ?? [];
    const sanitizedArgs = cliArgs.map(sanitizePath);
    const totalPromptChars = cliArgs.reduce((n, a) => n + a.length, 0);
    const stdout = opts.stdout ?? "";
    const stderr = opts.stderr ?? "";
    const stdoutTail = stdout.length > 4096 ? stdout.slice(-4096) : stdout;
    const stdoutHeader = stdout.length > 4096
      ? `## stdout (last 4096 of ${stdout.length} chars; codex --json emits errors here)`
      : `## stdout (full; codex --json emits errors here)`;
    const body =
      `# ${opts.vendor} bridge failure\n` +
      `timestamp_unix_ms: ${ts}\n` +
      `cwd: ${sanitizePath(opts.cwd)}\n` +
      (opts.bin ? `bin: ${opts.bin}\n` : "") +
      `attempts: ${opts.attempts.length}\n` +
      (opts.exit_code !== undefined ? `final_exit_code: ${opts.exit_code}\n` : "") +
      (opts.reason ? `bridge_reason: ${opts.reason}\n` : "") +
      opts.attempts
        .map(
          (a, i) =>
            `  attempt[${i}]: exit=${a.exit_code} wall_ms=${a.wall_ms} class=${a.classification ?? "ok"}`
        )
        .join("\n") +
      `\ncli_args_sanitized: ${JSON.stringify(sanitizedArgs)}\n` +
      `cli_args_total_chars: ${totalPromptChars}\n` +
      `\n## stderr (full)\n${stderr}\n` +
      `\n${stdoutHeader}\n${stdoutTail}\n`;
    writeFileSync(path, body, "utf8");
    return path;
  } catch (err) {
    log.warn({ err, vendor: opts.vendor }, "failed to archive critique failure");
    return undefined;
  }
}

/** Replace the user's home dir with `~` so failure archives don't leak it. */
function sanitizePath(s: string): string {
  const home = homedir();
  if (!home) return s;
  return s.split(home).join("~");
}
