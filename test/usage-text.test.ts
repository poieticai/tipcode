import assert from "node:assert/strict";
import { test } from "node:test";

import type { UsageInfo } from "../src/api.ts";
import { usageText } from "../src/extensions/commands.ts";

const base: UsageInfo = {
  account_status: "active",
  plan: { id: "meal", label: "Meal", status: "active", period_end: "2030-01-31T00:00:00Z", cancels_at_period_end: false },
};

test("/usage shows how full the plan's 5-hour and weekly windows are", () => {
  const text = usageText({ ...base, limits: { five_hour: { limit_micros: 1_000, used_micros: 250, resets_in_seconds: 600 }, weekly: { limit_micros: 4_000, used_micros: 4_100, resets_in_seconds: 90_000 } } }, "en");
  assert.match(text, /5-hour limit: 25% used/);
  assert.match(text, /Weekly limit: 100% used/, "never above 100%");
});

test("/usage says nothing about windows for plans without them", () => {
  for (const limits of [undefined, null, { five_hour: null, weekly: null }]) {
    assert.doesNotMatch(usageText({ ...base, limits }, "en"), /limit:/);
  }
});
