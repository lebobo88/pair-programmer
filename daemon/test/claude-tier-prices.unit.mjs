// Issue #108: the Opus and Sonnet tier pins, and the prices behind them.
// computeCost() returns 0 on an unknown id, so a pin without a price row
// silently records free attempts.

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.PP_HOME = mkdtempSync(join(tmpdir(), "pp-claude-tier-prices-"));
delete process.env.PP_DB_PATH;

const { CLAUDE_TIER_MODELS, COPILOT_CLAUDE_TIER_MODELS } = await import("../dist/config.js");
const { computeCost } = await import("../dist/util/prices.js");

const M = 1_000_000;

for (const [name, map] of Object.entries({ CLAUDE_TIER_MODELS, COPILOT_CLAUDE_TIER_MODELS })) {
  test(`${name} pins opus and sonnet 5.6, and both are priced`, () => {
    assert.equal(map.opus, "claude-opus-5-6");
    assert.equal(map.sonnet, "claude-sonnet-5-6");
    assert.equal(computeCost(map.opus, M, M), 24);
    assert.equal(computeCost(map.sonnet, M, M), 12);
  });
}

test("older Opus and Sonnet ids keep their prices", () => {
  assert.equal(computeCost("claude-opus-5", M, M), 30);
  assert.equal(computeCost("claude-opus-5-5", M, M), 24);
  assert.equal(computeCost("claude-sonnet-5", M, M), 12);
  assert.equal(computeCost("claude-sonnet-5-5", M, M), 12);
});
