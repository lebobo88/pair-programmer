/**
 * hook-stdin-delay.unit.mjs (pair-programmer#120)
 *
 * The CLI hook entry point must judge the payload it was sent, however late the
 * payload arrives. It used to give up on stdin after a flat 200 ms: on a loaded
 * host a blocking hook then ran on `{}` and allowed the call (fail-open). These
 * cases force the delay instead of waiting for load to produce it.
 *
 * ANTI-STALL: self-contained. Temp ledger, no daemon; every child is bounded.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { setIsolatedProcessEnv, isolatedChildEnv, HOOK_CHILD_TIMEOUT_MS } from "./fixtures/isolated-env.mjs";

const DIST = join(dirname(fileURLToPath(import.meta.url)), "..", "dist");
const { ppHome, ppDbPath } = setIsolatedProcessEnv({ prefix: "pp-hook-stdin-" });

// Text the gate must refuse. It is only ever sent to the hook, never executed.
const PAYLOAD = JSON.stringify({ tool_name: "Bash", tool_input: { command: "rm -rf /" }, cwd: "H:/pp-stdin-fixture" });

// Longer than a node cold start plus the old 200 ms give-up.
const LATE_MS = 4_000;
// One per second: far longer than the 12 s total cap plus a slow node start.
const TRICKLE_BYTES = 60;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Spawn the real gate, feed its stdin through `feed`, and return its decision. */
function runGate(feed, nodeArgs = []) {
  const env = isolatedChildEnv({ ppHome, ppDbPath }).env;
  delete env.PP_ALLOW_DESTRUCTIVE;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...nodeArgs, join(DIST, "index.js"), "hook", "PreToolUse", "block-destructive-shell"], {
      env, windowsHide: true, timeout: HOOK_CHILD_TIMEOUT_MS,
    });
    let stdout = "";
    child.stdout.on("data", (c) => { stdout += c; });
    child.stdin.on("error", () => { /* the child exited before the write: the assertion reports it */ });
    child.on("error", reject);
    child.on("close", (code) => {
      const raw = stdout.trim();
      resolve({ code, raw, denied: raw ? JSON.parse(raw)?.hookSpecificOutput?.permissionDecision === "deny" : false });
    });
    Promise.resolve(feed(child.stdin)).catch(reject);
  });
}

/** Node flags that make the hook believe it has already run for `seconds`. */
const usedUp = (seconds) => ["--import", `data:text/javascript,process.uptime=()=>${seconds}`];

describe("CLI hook stdin", () => {
  test("time already used by the process shrinks the stdin wait (pp#119)", async () => {
    // 21 s used, as after the launcher waited on a build: the 10 s idle wait
    // would overrun the 30 s host timeout, which does not block.
    let open;
    const started = Date.now();
    const r = await runGate((stdin) => { open = stdin; }, usedUp(21));
    const ms = Date.now() - started;
    open.destroy();
    assert.equal(r.code, 0);
    assert.ok(ms < 8_000, `the hook waited ${ms} ms on a silent stdin`);
  });

  test("the deadline matches the declared guard timeout and leaves room after the launcher's wait", async () => {
    const { GUARD_HOOK_TIMEOUT_MS, HOOK_RESERVE_MS, STDIN_MIN_MS } = await import("../dist/hooks/dispatcher.js");
    const { GUARD_WAIT_MS } = await import("../../scripts/ensure-daemon.mjs");
    const manifest = JSON.parse(readFileSync(join(DIST, "..", "..", "hooks", "hooks.json"), "utf8"));
    const declared = manifest.hooks.PreToolUse.flatMap((e) => e.hooks).filter((h) => h.type === "command");
    assert.ok(declared.length > 0);
    for (const h of declared) assert.equal(h.timeout * 1000, GUARD_HOOK_TIMEOUT_MS, h.command);
    assert.ok(GUARD_WAIT_MS + STDIN_MIN_MS + HOOK_RESERVE_MS < GUARD_HOOK_TIMEOUT_MS);
  });

  test("a payload already queued is judged even when the deadline has passed", async () => {
    const r = await runGate((stdin) => { stdin.end(PAYLOAD); }, usedUp(60));
    assert.equal(r.denied, true, `got ${r.raw || "(allowed)"}`);
  });

  test("a payload that arrives seconds late is still judged", async () => {
    const r = await runGate(async (stdin) => { await sleep(LATE_MS); stdin.end(PAYLOAD); });
    assert.equal(r.denied, true, `late payload must still be denied; exit ${r.code}, got ${r.raw || "(allowed)"}`);
  });

  test("a payload split by a long pause is judged whole", async () => {
    const r = await runGate(async (stdin) => {
      stdin.write(PAYLOAD.slice(0, 20));
      await sleep(LATE_MS);
      stdin.end(PAYLOAD.slice(20));
    });
    assert.equal(r.denied, true, `split payload must still be denied; exit ${r.code}, got ${r.raw || "(allowed)"}`);
  });

  test("a complete payload is judged even if the host never closes stdin", async () => {
    let open;
    const r = await runGate((stdin) => { open = stdin; stdin.write(PAYLOAD); });
    open.destroy();
    assert.equal(r.denied, true, `got ${r.raw || "(allowed)"}`);
  });

  test("a trickled payload that never completes is cut off by the total cap", async () => {
    // One byte a second keeps re-arming the idle timer, so only the total cap
    // can end the read while the sender is still going.
    let stillSending = true;
    let timer;
    const r = await runGate((stdin) => {
      let sent = 0;
      stdin.write("{");
      timer = setInterval(() => {
        if (++sent < TRICKLE_BYTES) { stdin.write(" "); return; }
        stillSending = false;
        clearInterval(timer);
        stdin.end();
      }, 1_000);
    });
    clearInterval(timer);
    assert.equal(stillSending, true, "the hook must stop reading while the sender is still trickling");
    assert.equal(r.code, 0);
  });

  test("a host that sends nothing and never closes stdin does not hang the hook", async () => {
    let open;
    const r = await runGate((stdin) => { open = stdin; });
    open.destroy();
    assert.equal(r.code, 0, "the hook must give up and exit by itself, not be killed");
    assert.equal(r.denied, false);
  });
});
