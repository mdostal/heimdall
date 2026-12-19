import { test } from "node:test";
import assert from "node:assert/strict";
import { probeClaudeCredit, probeClaudeLane, probeClaudeSubscriptionLane } from "./claude.js";
import type { CommandRunner, CommandRunOptions } from "../../scheduler/command-runner.js";

// The CLI's own exit code is the real liveness signal (execFile rejects on
// non-zero exit) — succeedsWithReply models a real "OK" completion, throws
// models a real auth failure (non-zero exit), matching how a real
// `claude -p ... --max-turns 1` call actually behaves for a valid vs.
// invalid token (verified live — see design-discussion.md's correction note).
function fakeCommandRunner(succeeds: boolean): CommandRunner {
  return {
    run: async (command: string, args: string[], options?: CommandRunOptions) => {
      assert.equal(command, "claude");
      assert.deepEqual(args, ["-p", "reply with the single word OK", "--max-turns", "1"]);
      assert.ok(options?.env?.CLAUDE_CODE_OAUTH_TOKEN, "must set CLAUDE_CODE_OAUTH_TOKEN for this call");
      if (!succeeds) {
        throw new Error("Failed to authenticate. API Error: 401 OAuth access token is invalid.");
      }
      return { stdout: "OK", stderr: "" };
    },
  };
}

function fakeFetch(status: number, headers: Record<string, string> = {}, body?: unknown): typeof fetch {
  return (async (_url: unknown, init?: RequestInit) => {
    // Sanity: probe must send the auth header, never omit it.
    const h = init?.headers as Record<string, string> | undefined;
    assert.ok(h?.["x-api-key"], "probe must send x-api-key");
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (name: string) => headers[name] ?? null },
      json: async () => {
        if (body === undefined) throw new Error("no body configured on this fake response");
        return body;
      },
    } as unknown as Response;
  }) as typeof fetch;
}

test("a successful probe resolves to up", async () => {
  const result = await probeClaudeLane("sk-ant-fake", fakeFetch(200));
  assert.deepEqual(result, { status: "up", reset_at: null, reason: null, error_code: null });
});

test("402 resolves to out_of_credit", async () => {
  const result = await probeClaudeLane("sk-ant-fake", fakeFetch(402));
  assert.equal(result.status, "out_of_credit");
});

test("429 resolves to degraded and carries the reset header as reset_at", async () => {
  const result = await probeClaudeLane(
    "sk-ant-fake",
    fakeFetch(429, { "anthropic-ratelimit-requests-reset": "2026-07-25T12:05:00.000Z" }),
  );
  assert.equal(result.status, "degraded");
  assert.equal(result.reset_at, "2026-07-25T12:05:00.000Z");
});

test("hdl-429-corroboration: a 429 with no parseable body falls back to parseClaudeCapSignal's own generic reason, never crashes", async () => {
  const result = await probeClaudeLane("sk-ant-fake", fakeFetch(429));
  assert.equal(result.status, "degraded");
  // parseClaudeCapSignal always classifies a bare 429 as "rate_limit" and
  // supplies its own fallback reason when no real message is extractable —
  // this IS the "never have less info than before" floor, just phrased by
  // the shared error-parser instead of a second hardcoded string here.
  assert.equal(result.reason, "Claude API limit reached");
});

test("hdl-429-corroboration: a 429 with a real error.message body surfaces that message as reason, not the generic string", async () => {
  const result = await probeClaudeLane(
    "sk-ant-fake",
    fakeFetch(
      429,
      { "anthropic-ratelimit-requests-reset": "2026-07-25T12:05:00.000Z" },
      { type: "error", error: { type: "rate_limit_error", message: "This request would exceed the rate limit for your organization." } },
    ),
  );
  assert.equal(result.status, "degraded");
  assert.equal(result.reason, "This request would exceed the rate limit for your organization.");
});

test("hdl-429-corroboration: a 429 whose message names a weekly limit resolves to out_of_credit, not degraded", async () => {
  const result = await probeClaudeLane(
    "sk-ant-fake",
    fakeFetch(
      429,
      {},
      { type: "error", error: { type: "rate_limit_error", message: "Your weekly limit has been reached." } },
    ),
  );
  assert.equal(result.status, "out_of_credit");
  assert.equal(result.reason, "Your weekly limit has been reached.");
});

test("hdl-429-corroboration: reset_at prefers the specific anthropic-ratelimit-requests-reset header over retry-after", async () => {
  const result = await probeClaudeLane(
    "sk-ant-fake",
    fakeFetch(
      429,
      { "anthropic-ratelimit-requests-reset": "2026-07-25T12:05:00.000Z", "retry-after": "30" },
      { type: "error", error: { type: "rate_limit_error", message: "rate limited" } },
    ),
  );
  assert.equal(result.reset_at, "2026-07-25T12:05:00.000Z");
});

test("hdl-429-corroboration: reset_at falls back to retry-after when the specific header is absent", async () => {
  const result = await probeClaudeLane(
    "sk-ant-fake",
    fakeFetch(429, { "retry-after": "30" }, { type: "error", error: { type: "rate_limit_error", message: "rate limited" } }),
  );
  // Not asserting the exact instant (parseClaudeCapSignal uses its own now()) — just that a real timestamp came through, not null.
  assert.ok(result.reset_at !== null && !Number.isNaN(Date.parse(result.reset_at)), `expected a real timestamp, got ${result.reset_at}`);
});

test("401/403 resolves to down (auth failure)", async () => {
  const result401 = await probeClaudeLane("bad-key", fakeFetch(401));
  assert.equal(result401.status, "down");
  const result403 = await probeClaudeLane("bad-key", fakeFetch(403));
  assert.equal(result403.status, "down");
});

test("5xx resolves to down (server error)", async () => {
  const result = await probeClaudeLane("sk-ant-fake", fakeFetch(503));
  assert.equal(result.status, "down");
  assert.match(result.reason ?? "", /503/);
});

test("a network-level failure resolves to down rather than throwing", async () => {
  const fetchImpl: typeof fetch = (async () => {
    throw new Error("ECONNREFUSED");
  }) as typeof fetch;
  const result = await probeClaudeLane("sk-ant-fake", fetchImpl);
  assert.equal(result.status, "down");
  assert.match(result.reason ?? "", /ECONNREFUSED/);
});

test("uses the lightweight models-list endpoint, not a completion call", async () => {
  let calledUrl: unknown;
  const fetchImpl: typeof fetch = (async (url: unknown, init?: RequestInit) => {
    calledUrl = url;
    return { ok: true, status: 200, headers: { get: () => null } } as unknown as Response;
  }) as typeof fetch;
  await probeClaudeLane("sk-ant-fake", fetchImpl);
  assert.equal(calledUrl, "https://api.anthropic.com/v1/models");
});

test("hdl-csl-02: a credential starting with sk-ant-oat01- dispatches to the CLI-based subscription check, never HTTP", async () => {
  const fetchImpl: typeof fetch = (async () => {
    throw new Error("must not call fetch for a subscription-token credential");
  }) as typeof fetch;
  const result = await probeClaudeLane(
    "sk-ant-oat01-fake-subscription-token",
    fetchImpl,
    fakeCommandRunner(true),
  );
  assert.equal(result.status, "up");
});

test("hdl-csl-02: probeClaudeSubscriptionLane resolves a successful completion (exit 0) to up", async () => {
  const result = await probeClaudeSubscriptionLane("sk-ant-oat01-fake", fakeCommandRunner(true));
  assert.deepEqual(result, { status: "up", reset_at: null, reason: null, error_code: null });
});

test("hdl-csl-02: probeClaudeSubscriptionLane never throws on a CommandRunner exec failure (invalid token / non-zero exit) — resolves to down", async () => {
  const result = await probeClaudeSubscriptionLane("sk-ant-oat01-fake", fakeCommandRunner(false));
  assert.equal(result.status, "down");
  assert.match(result.reason ?? "", /claude CLI auth check failed/);
  assert.match(result.reason ?? "", /401/);
});

// Weekly-limit tests (PANT-729) — the CLI exits non-zero with a message
// containing "weekly limit" when the account's usage cap is hit. This is NOT
// an auth failure; it should resolve to out_of_credit so failover logic can
// distinguish it from a broken credential and schedule a reset-time wait.
function fakeWeeklyLimitRunner(resetPart: string): CommandRunner {
  return {
    run: async () => {
      throw new Error(`You've hit your weekly limit · resets ${resetPart}`);
    },
  };
}

test("hdl-csl-02/PANT-729: weekly-limit CLI error resolves to out_of_credit, not down/auth_failed", async () => {
  const result = await probeClaudeSubscriptionLane(
    "sk-ant-oat01-fake",
    fakeWeeklyLimitRunner("7pm (America/Chicago)"),
  );
  assert.equal(result.status, "out_of_credit");
  assert.equal(result.error_code, "quota_exceeded");
  assert.ok(result.reset_at !== null, "reset_at must be set for a weekly-limit error");
});

test("hdl-csl-02/PANT-729: weekly-limit reset_at is a future ISO timestamp derived from the reset time in the CLI message", async () => {
  const result = await probeClaudeSubscriptionLane(
    "sk-ant-oat01-fake",
    fakeWeeklyLimitRunner("7pm (America/Chicago)"),
  );
  assert.ok(result.reset_at !== null, "reset_at must not be null for a weekly-limit");
  const resetMs = Date.parse(result.reset_at!);
  assert.ok(!Number.isNaN(resetMs), "reset_at must be a valid ISO timestamp");
  assert.ok(resetMs > Date.now(), "reset_at must be in the future");
});

test("hdl-csl-02/PANT-729: a genuine auth failure (not weekly limit) still resolves to down/auth_failed", async () => {
  const result = await probeClaudeSubscriptionLane("sk-ant-oat01-fake", fakeCommandRunner(false));
  assert.equal(result.status, "down");
  assert.equal(result.error_code, "auth_failed");
});

// PANT-1156: a real execFile rejection. `claude -p` prints its error to
// STDOUT and execFile's message is only "Command failed: ..." -- the shape
// NodeCommandRunner really throws, captured live against Claude Code 2.1.301
// (stdout "Failed to authenticate. API Error: 401 ...", stderr empty). The
// fakes above put the CLI text in err.message, which never happens for real.
function execFileFailure(stdout: string, stderr = ""): CommandRunner {
  return {
    run: async () => {
      throw Object.assign(new Error("Command failed: claude -p reply with the single word OK --max-turns 1\n"), {
        code: 1,
        stdout,
        stderr,
      });
    },
  };
}

test("PANT-1156: a session limit printed on stdout resolves to out_of_credit, not auth_failed", async () => {
  const result = await probeClaudeSubscriptionLane(
    "sk-ant-oat01-fake",
    execFileFailure("You've hit your session limit · resets 2:20am (UTC)\n"),
  );
  assert.equal(result.status, "out_of_credit");
  assert.equal(result.error_code, "quota_exceeded");
  assert.ok(result.reset_at !== null && Date.parse(result.reset_at) > Date.now(), "reset_at must be a future time");
});

test("PANT-1156: a weekly limit printed on stdout resolves to out_of_credit", async () => {
  const result = await probeClaudeSubscriptionLane(
    "sk-ant-oat01-fake",
    execFileFailure("You've hit your weekly limit · resets 7pm (America/Chicago)\n"),
  );
  assert.equal(result.status, "out_of_credit");
  assert.equal(result.error_code, "quota_exceeded");
});

test("PANT-1156: a real 401 on stdout is still auth_failed, and the reason carries the CLI's words", async () => {
  const result = await probeClaudeSubscriptionLane(
    "sk-ant-oat01-fake",
    execFileFailure("Failed to authenticate. API Error: 401 OAuth access token is invalid.\n"),
  );
  assert.equal(result.status, "down");
  assert.equal(result.error_code, "auth_failed");
  assert.match(result.reason ?? "", /401 OAuth access token is invalid/);
});

test("PANT-1156: a spawn failure with no CLI output falls back to err.message", async () => {
  const result = await probeClaudeSubscriptionLane("sk-ant-oat01-fake", {
    run: async () => {
      throw Object.assign(new Error("spawn claude ENOENT"), { code: "ENOENT" });
    },
  });
  assert.equal(result.status, "down");
  assert.match(result.reason ?? "", /ENOENT/);
});

test("heimdall#142: a Fable limit on stdout keeps the lane up and reports only that model's limit", async () => {
  const result = await probeClaudeSubscriptionLane(
    "sk-ant-oat01-fake",
    execFileFailure("You've reached your Fable limit · resets Fri 1pm (America/Chicago). /upgrade or switch to Opus to continue.\n"),
  );
  assert.equal(result.status, "up", "the account still serves Opus; the lane is not capped");
  assert.equal(result.error_code, "quota_exceeded");
  assert.equal(result.reset_at, null, "no lane-wide timer for a per-model limit");
  assert.equal(result.limits?.length, 1);
  assert.equal(result.limits?.[0]?.scope, "model");
  assert.ok(result.limits?.[0]?.kind.startsWith("weekly_model:"));
  assert.equal(result.limits?.[0]?.state, "exhausted");
  assert.ok(result.limits?.[0]?.resets_at !== null);
});

test("heimdall#142: an account-wide session limit carries a five_hour limit alongside out_of_credit", async () => {
  const result = await probeClaudeSubscriptionLane(
    "sk-ant-oat01-fake",
    execFileFailure("You've hit your session limit · resets 2:20am (UTC)\n"),
  );
  assert.equal(result.status, "out_of_credit");
  assert.equal(result.limits?.[0]?.kind, "five_hour");
  assert.equal(result.limits?.[0]?.scope, "account");
});

test("Anthropic 400 with credit balance exhausted resolves to out_of_credit / billing_error", async () => {
  const result = await probeClaudeLane(
    "sk-ant-fake",
    fakeFetch(400, {}, {
      type: "error",
      error: {
        type: "invalid_request_error",
        message: "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
      },
    }),
  );
  assert.equal(result.status, "out_of_credit");
  assert.equal(result.error_code, "billing_error");
  assert.equal(result.reset_at, null);
  assert.match(result.reason ?? "", /credit balance is too low/i);
});

test("Anthropic 400 unrelated invalid_request_error stays degraded", async () => {
  const result = await probeClaudeLane(
    "sk-ant-fake",
    fakeFetch(400, {}, { type: "error", error: { type: "invalid_request_error", message: "invalid model" } }),
  );
  assert.equal(result.status, "degraded");
  assert.equal(result.error_code, "unknown");
});

// PANT-2954: GET /v1/models answers 200 for a key with no credit, so a
// billing-flagged lane is re-checked with a real 1-token completion.
function fakeMessagesFetch(status: number, body?: unknown, seen?: { url?: string; payload?: unknown }): typeof fetch {
  return (async (url: unknown, init?: RequestInit) => {
    if (seen) {
      seen.url = String(url);
      seen.payload = init?.body ? JSON.parse(String(init.body)) : undefined;
    }
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => null },
      json: async () => body,
    } as unknown as Response;
  }) as typeof fetch;
}

test("PANT-2954: probeClaudeCredit calls /v1/messages with the lane model and 1 token; 200 is up", async () => {
  const seen: { url?: string; payload?: { model?: string; max_tokens?: number } } = {};
  const result = await probeClaudeCredit("sk-ant-fake", "claude-opus-4-1", fakeMessagesFetch(200, {}, seen));
  assert.equal(result?.status, "up");
  assert.match(seen.url ?? "", /\/v1\/messages$/);
  assert.equal(seen.payload?.model, "claude-opus-4-1");
  assert.equal(seen.payload?.max_tokens, 1);
});

test("PANT-2954: probeClaudeCredit maps a 400 'credit balance is too low' to out_of_credit/billing_error", async () => {
  const result = await probeClaudeCredit(
    "sk-ant-fake",
    "claude-opus-4-1",
    fakeMessagesFetch(400, {
      type: "error",
      error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API." },
    }),
  );
  assert.equal(result?.status, "out_of_credit");
  assert.equal(result?.error_code, "billing_error");
});

test("PANT-2954: probeClaudeCredit maps 402 to out_of_credit/billing_error", async () => {
  const result = await probeClaudeCredit("sk-ant-fake", "claude-opus-4-1", fakeMessagesFetch(402));
  assert.equal(result?.status, "out_of_credit");
  assert.equal(result?.error_code, "billing_error");
});

test("PANT-2954: probeClaudeCredit can't check an API key without a model id and resolves null", async () => {
  const result = await probeClaudeCredit("sk-ant-fake", null, (async () => {
    throw new Error("must not call the network");
  }) as typeof fetch);
  assert.equal(result, null);
});
