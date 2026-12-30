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
  const body = JSON.stringify({
    observed_at: new Date(observed_at).toISOString(),
    operator_active: typeof operator_active === "boolean" ? operator_active : null,
    runtime_id: typeof runtime_id === "string" ? runtime_id : null,
    weekly_all_models: windowOf(rate_limits?.seven_day),
    five_hour: windowOf(rate_limits?.five_hour),
  });
  if (process.argv.length === 2) {
    process.stdout.write(body + "\n");
  } else {
    // Optional trusted relay, with a Portunus-injected operator token.
    // Never follow redirects with the header, or print the response body.
    const [action, lane] = process.argv.slice(2);
    const token = process.env.PANTHEON_OPERATOR_TOKEN;
    if (action !== "--post" || !lane || !token || !process.env.HEIMDALL_URL) throw new Error();
    const url = new URL(process.env.HEIMDALL_URL);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname))) throw new Error();
    const response = await fetch(new URL("/lanes/" + encodeURIComponent(lane) + "/subscription-usage", url), {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { "content-type": "application/json", "x-pantheon-operator-token": token }, body,
    });
    if (!response.ok) throw new Error();
  }
} catch {
  process.stderr.write("Subscription report failed\n");
  process.exitCode = 1;
}
