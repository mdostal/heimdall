#!/usr/bin/env node
// Run on the account's own machine. Never send the full Claude Code status
// line (which can contain local paths and session information) to Heimdall.
// Input is a fresh observation from the machine guard. No login is read.
import { readFileSync } from "node:fs";

function windowOf(value) {
  const used = value?.used_percentage;
  const reset = value?.resets_at;
  return {
    used_percent: Number.isFinite(used) && used >= 0 && used <= 100 ? used : null,
    resets_at: Number.isSafeInteger(reset) && reset > 0 && reset < 253402300800
      ? new Date(reset * 1000).toISOString() : null,
  };
}

try {
  const { observed_at, operator_active, rate_limits, runtime_id } = JSON.parse(readFileSync(0, "utf8"));
  if (typeof observed_at !== "string" || !Number.isFinite(Date.parse(observed_at))) throw new Error();
  process.stdout.write(JSON.stringify({
    observed_at: new Date(observed_at).toISOString(),
    operator_active: typeof operator_active === "boolean" ? operator_active : null,
    runtime_id: typeof runtime_id === "string" ? runtime_id : null,
    weekly_all_models: windowOf(rate_limits?.seven_day),
    five_hour: windowOf(rate_limits?.five_hour),
  }) + "\n");
} catch {
  process.stderr.write("Invalid subscription observation\n");
  process.exitCode = 1;
}
