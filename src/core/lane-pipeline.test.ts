import { test } from "node:test";
import assert from "node:assert/strict";
import { LanePipeline, claudeAdapters, codexAdapters, openrouterAdapters, type RefreshDeps } from "./lane-pipeline.js";
import { StateStore } from "./state-store.js";
import type { Lane } from "./lane-registry.js";

const CLAUDE_LANE: Lane = {
  lane_id: "claude@demo-lane",
  provider: "claude",
  credential_ref: "CLAUDE_TOKEN",
  credential: "sk-ant-fake",
  model: "claude-sonnet-4-6",
};

const CODEX_LANE: Lane = {
  lane_id: "codex",
  provider: "codex",
  credential_ref: "CODEX_TOKEN",
  credential: "sk-fake",
};

const UNCONFIGURED_LANE: Lane = {
  lane_id: "claude@unconfigured",
  provider: "claude",
  credential_ref: "MISSING_TOKEN",
  credential: null,
};

function baseDeps(overrides: Partial<RefreshDeps> = {}): RefreshDeps {
  return {
    now: () => "2026-07-25T12:00:00.000Z",
    lastPassiveResponse: () => null,
    ...overrides,
  };
}

function fetchReturning(status: number): typeof fetch {
  return (async (url: unknown) => {
    if (typeof url === "string" && url.includes("status.claude.com")) {
      return { ok: true, status: 200, json: async () => ({ components: [] }) } as Response;
    }
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => null },
    } as unknown as Response;
  }) as typeof fetch;
}

function seedStore(): { store: StateStore; setup: () => void } {
  const store = new StateStore(":memory:");
  return {
    store,
    setup: () => {
      store.upsertLane({
        lane_id: CLAUDE_LANE.lane_id,
        provider: CLAUDE_LANE.provider,
        credential_ref: CLAUDE_LANE.credential_ref,
      });
    },
  };
}

test("end-to-end: fresh lane with no history escalates straight to an active probe (REQ-01/03)", async () => {
  const { store, setup } = seedStore();
  setup();
  const pipeline = new LanePipeline(store, baseDeps({ fetchImpl: fetchReturning(200) }), claudeAdapters());

  await pipeline.refresh(CLAUDE_LANE);

  const status = store.getCurrentStatus(CLAUDE_LANE.lane_id);
  assert.equal(status?.status, "up");
  assert.equal(status?.signal_source, "active_probe");
});

test("end-to-end: a single down probe result downgrades to degraded, uncorroborated (REQ-03/04)", async () => {
  const { store, setup } = seedStore();
  setup();
  const pipeline = new LanePipeline(store, baseDeps({ fetchImpl: fetchReturning(503) }), claudeAdapters());

  await pipeline.refresh(CLAUDE_LANE);

  const status = store.getCurrentStatus(CLAUDE_LANE.lane_id);
  assert.equal(status?.status, "degraded");
  assert.match(status?.reason ?? "", /awaiting corroboration/);
});

test("hdl-error-taxonomy: reset_at and error_code survive the FIRST (uncorroborated) tick — only the status stays conservative", async () => {
  const { store, setup } = seedStore();
  setup();
  const fetchWith429 = (async (url: unknown) => {
    if (typeof url === "string" && url.includes("status.claude.com")) {
      return { ok: true, status: 200, json: async () => ({ components: [] }) } as Response;
    }
    return {
      ok: false,
      status: 429,
      headers: { get: (name: string) => (name === "anthropic-ratelimit-requests-reset" ? "2026-07-25T12:05:00.000Z" : null) },
      json: async () => ({ type: "error", error: { type: "rate_limit_error", message: "Your weekly limit has been reached." } }),
    } as unknown as Response;
  }) as typeof fetch;
  const pipeline = new LanePipeline(store, baseDeps({ fetchImpl: fetchWith429 }), claudeAdapters());

  await pipeline.refresh(CLAUDE_LANE); // 1st tick — a real out_of_credit-class signal (weekly limit), not yet corroborated

  const status = store.getCurrentStatus(CLAUDE_LANE.lane_id);
  // Status stays conservative (degraded, not out_of_credit) until corroborated...
  assert.equal(status?.status, "degraded");
  // ...but the diagnostic detail is NOT thrown away for a full extra cycle.
  assert.equal(status?.reset_at, "2026-07-25T12:05:00.000Z");
  assert.equal(status?.error_code, "quota_exceeded");
  assert.match(status?.reason ?? "", /Your weekly limit has been reached/);
});

test("end-to-end: two consecutive down probe results corroborate into a trusted down (REQ-04)", async () => {
  const { store, setup } = seedStore();
  setup();
  const deps = baseDeps({
    fetchImpl: fetchReturning(503),
    now: () => "2026-07-25T12:00:00.000Z",
  });
  const pipeline = new LanePipeline(store, deps, claudeAdapters());

  await pipeline.refresh(CLAUDE_LANE); // 1st: degraded, uncorroborated
  await pipeline.refresh(CLAUDE_LANE); // 2nd: same raw verdict -> corroborated

  const status = store.getCurrentStatus(CLAUDE_LANE.lane_id);
  assert.equal(status?.status, "down");
});

test("end-to-end: recent passive signal is used instead of escalating (REQ-01)", async () => {
  const { store, setup } = seedStore();
  setup();
  // Seed a recent passive entry so decideSignalSource treats it as fresh.
  store.recordStatus({
    lane_id: CLAUDE_LANE.lane_id,
    status: "up",
    reset_at: null,
    reason: null,
    signal_source: "passive",
    observed_at: "2026-07-25T11:59:55.000Z", // 5s before "now"
  });

  let fetchCalled = false;
  const deps = baseDeps({
    lastPassiveResponse: () => ({ ok: true, statusCode: 200 }),
    fetchImpl: (async () => {
      fetchCalled = true;
      return { ok: true, status: 200, json: async () => ({ components: [] }) } as Response;
    }) as typeof fetch,
  });
  const pipeline = new LanePipeline(store, deps, claudeAdapters());

  await pipeline.refresh(CLAUDE_LANE);

  assert.equal(fetchCalled, false, "passive branch must not hit the network");
  const status = store.getCurrentStatus(CLAUDE_LANE.lane_id);
  assert.equal(status?.signal_source, "passive");
  assert.equal(status?.status, "up");
});

test("end-to-end: stale passive + recent public-status uses public-status (REQ-01/02)", async () => {
  const { store, setup } = seedStore();
  setup();
  store.recordStatus({
    lane_id: CLAUDE_LANE.lane_id,
    status: "up",
    reset_at: null,
    reason: null,
    signal_source: "passive",
    observed_at: "2026-07-25T11:00:00.000Z", // 1hr before "now" — stale
  });
  store.recordStatus({
    lane_id: CLAUDE_LANE.lane_id,
    status: "up",
    reset_at: null,
    reason: null,
    signal_source: "public_status",
    observed_at: "2026-07-25T11:59:40.000Z", // 20s before "now" — fresh
  });

  let probeCalled = false;
  const deps = baseDeps({
    fetchImpl: (async (url: unknown) => {
      if (typeof url === "string" && url.includes("api.anthropic.com")) probeCalled = true;
      return { ok: true, status: 200, json: async () => ({ components: [] }) } as Response;
    }) as typeof fetch,
  });
  const pipeline = new LanePipeline(store, deps, claudeAdapters());

  await pipeline.refresh(CLAUDE_LANE);

  assert.equal(probeCalled, false, "must use public-status, not escalate to an active probe");
  const status = store.getCurrentStatus(CLAUDE_LANE.lane_id);
  assert.equal(status?.signal_source, "public_status");
});

test("end-to-end: missing credential reports down/unconfigured without any network call (REQ-07)", async () => {
  const store = new StateStore(":memory:");
  store.upsertLane({
    lane_id: UNCONFIGURED_LANE.lane_id,
    provider: UNCONFIGURED_LANE.provider,
    credential_ref: UNCONFIGURED_LANE.credential_ref,
  });

  let fetchCalled = false;
  const deps = baseDeps({
    fetchImpl: (async () => {
      fetchCalled = true;
      throw new Error("must not be called");
    }) as typeof fetch,
  });
  const pipeline = new LanePipeline(store, deps, claudeAdapters());

  await pipeline.refresh(UNCONFIGURED_LANE);

  assert.equal(fetchCalled, false);
  const status = store.getCurrentStatus(UNCONFIGURED_LANE.lane_id);
  assert.equal(status?.status, "down");
  assert.match(status?.reason ?? "", /no credential available/);
});

// --- Codex (lhs-04) — same LanePipeline, swapped adapters, zero pipeline-code
// changes. This is the actual proof the ProviderSignalAdapter pattern
// generalizes, not just parallel Codex files existing alongside Claude's. ---

test("Codex end-to-end: fresh lane with no history escalates to an active probe, same as Claude", async () => {
  const store = new StateStore(":memory:");
  store.upsertLane({
    lane_id: CODEX_LANE.lane_id,
    provider: CODEX_LANE.provider,
    credential_ref: CODEX_LANE.credential_ref,
  });
  const pipeline = new LanePipeline(
    store,
    baseDeps({
      fetchImpl: (async () =>
        ({ ok: true, status: 200, headers: { get: () => null } }) as unknown as Response) as typeof fetch,
    }),
    codexAdapters(),
  );

  await pipeline.refresh(CODEX_LANE);

  const status = store.getCurrentStatus(CODEX_LANE.lane_id);
  assert.equal(status?.status, "up");
  assert.equal(status?.signal_source, "active_probe");
});

test("Codex end-to-end: two consecutive out_of_credit probe results corroborate (same corroboration logic as Claude)", async () => {
  const store = new StateStore(":memory:");
  store.upsertLane({
    lane_id: CODEX_LANE.lane_id,
    provider: CODEX_LANE.provider,
    credential_ref: CODEX_LANE.credential_ref,
  });
  const fetchImpl: typeof fetch = (async () =>
    ({
      ok: false,
      status: 429,
      json: async () => ({ error: { code: "insufficient_quota", message: "no quota" } }),
      headers: { get: () => null },
    }) as unknown as Response) as typeof fetch;
  const pipeline = new LanePipeline(store, baseDeps({ fetchImpl }), codexAdapters());

  await pipeline.refresh(CODEX_LANE); // 1st: degraded, uncorroborated
  await pipeline.refresh(CODEX_LANE); // 2nd: corroborated

  const status = store.getCurrentStatus(CODEX_LANE.lane_id);
  assert.equal(status?.status, "out_of_credit");
});

test("Codex end-to-end: recent public-status is used without escalating to a probe", async () => {
  const store = new StateStore(":memory:");
  store.upsertLane({
    lane_id: CODEX_LANE.lane_id,
    provider: CODEX_LANE.provider,
    credential_ref: CODEX_LANE.credential_ref,
  });
  store.recordStatus({
    lane_id: CODEX_LANE.lane_id,
    status: "up",
    reset_at: null,
    reason: null,
    signal_source: "public_status",
    observed_at: "2026-07-25T11:59:40.000Z", // 20s before "now" — fresh
  });

  let probeCalled = false;
  const fetchImpl: typeof fetch = (async (url: unknown) => {
    if (typeof url === "string" && url.includes("api.openai.com")) probeCalled = true;
    return { ok: true, status: 200, json: async () => ({ components: [] }) } as Response;
  }) as typeof fetch;
  const pipeline = new LanePipeline(store, baseDeps({ fetchImpl }), codexAdapters());

  await pipeline.refresh(CODEX_LANE);

  assert.equal(probeCalled, false);
  const status = store.getCurrentStatus(CODEX_LANE.lane_id);
  assert.equal(status?.signal_source, "public_status");
});

// PANT-932 (heimdall#116): a lane whose credential source was unreachable is
// reported as credential_unavailable and re-resolved on the probe tick.

test("PANT-932: an unreachable credential source reports down/credential_unavailable, not unconfigured", async () => {
  const store = new StateStore(":memory:");
  const lane: Lane = {
    ...UNCONFIGURED_LANE,
    credential_state: "credential_unavailable",
    credential_detail: "curl: (7) Failed to connect to core-api:3012",
  };
  store.upsertLane({ lane_id: lane.lane_id, provider: lane.provider, credential_ref: lane.credential_ref });
  let retries = 0;
  const pipeline = new LanePipeline(store, baseDeps({ retryCredential: () => (retries++, false) }), claudeAdapters());

  await pipeline.refresh(lane);

  assert.equal(retries, 1, "the probe tick retried credential resolution");
  const status = store.getCurrentStatus(lane.lane_id);
  assert.equal(status?.status, "down");
  assert.match(status?.reason ?? "", /^credential_unavailable — credential source unreachable, retrying \(curl: \(7\)/);
});

test("PANT-932: once the credential source recovers, the next tick resolves the credential and probes the lane up", async () => {
  const store = new StateStore(":memory:");
  const lane: Lane = { ...UNCONFIGURED_LANE, model: "claude-sonnet-4-6", credential_state: "credential_unavailable", credential_detail: "down" };
  store.upsertLane({ lane_id: lane.lane_id, provider: lane.provider, credential_ref: lane.credential_ref });
  const pipeline = new LanePipeline(
    store,
    baseDeps({
      fetchImpl: fetchReturning(200),
      retryCredential: () => {
        lane.credential = "sk-ant-recovered";
        lane.credential_state = "resolved";
        return true;
      },
    }),
    claudeAdapters(),
  );

  await pipeline.refresh(lane);

  assert.equal(store.getCurrentStatus(lane.lane_id)?.status, "up");
});

test("PANT-932: a genuinely unconfigured lane is never retried", async () => {
  const store = new StateStore(":memory:");
  const lane: Lane = { ...UNCONFIGURED_LANE, credential_state: "unconfigured", credential_detail: null };
  store.upsertLane({ lane_id: lane.lane_id, provider: lane.provider, credential_ref: lane.credential_ref });
  let retries = 0;
  const pipeline = new LanePipeline(store, baseDeps({ retryCredential: () => (retries++, false) }), claudeAdapters());

  await pipeline.refresh(lane);

  assert.equal(retries, 0);
  assert.match(store.getCurrentStatus(lane.lane_id)?.reason ?? "", /^unconfigured/);
});

// PANT-2954: a credit-exhausted API key still passes GET /v1/models, so the
// plain probe must not flip a billing-flagged lane back to up.
const CLAUDE_API_LANE: Lane = { ...CLAUDE_LANE, model: "claude-opus-4-1", models: [] };

function seedBillingFlagged(store: StateStore): void {
  store.upsertLane({ lane_id: CLAUDE_API_LANE.lane_id, provider: "claude", credential_ref: CLAUDE_API_LANE.credential_ref });
  store.recordStatus({
    lane_id: CLAUDE_API_LANE.lane_id,
    status: "out_of_credit",
    reset_at: null,
    reason: "route outcome: Credit balance is too low",
    error_code: "billing_error",
    signal_source: "passive",
    observed_at: "2026-07-25T11:59:00.000Z",
  });
}

/** messagesStatus may be a list: one status per /v1/messages call, the last repeating. */
function creditFetch(messagesStatus: number | number[], messagesBody?: unknown): { fetchImpl: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const statuses = Array.isArray(messagesStatus) ? [...messagesStatus] : [messagesStatus];
  const fetchImpl = (async (url: unknown) => {
    calls.push(String(url));
    if (String(url).includes("status.claude.com")) {
      return { ok: true, status: 200, json: async () => ({ components: [] }) } as Response;
    }
    const status = String(url).endsWith("/v1/messages")
      ? (statuses.length > 1 ? statuses.shift()! : statuses[0])
      : 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: () => null },
      json: async () => messagesBody,
    } as unknown as Response;
  }) as typeof fetch;
  return { fetchImpl, calls };
}

test("PANT-2954: a billing-flagged lane is re-checked with a credit probe; agreement corroborates the stored out_of_credit in one tick", async () => {
  const store = new StateStore(":memory:");
  seedBillingFlagged(store);
  const { fetchImpl, calls } = creditFetch(400, { type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API." } });
  const pipeline = new LanePipeline(store, baseDeps({ fetchImpl }), claudeAdapters());

  await pipeline.refresh(CLAUDE_API_LANE);

  const status = store.getCurrentStatus(CLAUDE_API_LANE.lane_id);
  assert.equal(status?.status, "out_of_credit");
  assert.equal(status?.error_code, "billing_error");
  assert.ok(calls.some((url) => url.endsWith("/v1/messages")), "must use the credit probe");
  assert.ok(!calls.some((url) => url.endsWith("/v1/models")), "must not use the credit-blind models probe");
});

test("PANT-2954: a billing-flagged lane recovers to up once the credit probe succeeds (swap-back signal)", async () => {
  const store = new StateStore(":memory:");
  seedBillingFlagged(store);
  const { fetchImpl } = creditFetch(200, {});
  const pipeline = new LanePipeline(store, baseDeps({ fetchImpl }), claudeAdapters());

  await pipeline.refresh(CLAUDE_API_LANE);

  assert.equal(store.getCurrentStatus(CLAUDE_API_LANE.lane_id)?.status, "up");
});

test("PANT-2954: with no model to call, the lane holds its billing verdict instead of trusting /v1/models", async () => {
  const store = new StateStore(":memory:");
  seedBillingFlagged(store);
  const { fetchImpl, calls } = creditFetch(200, {});
  const pipeline = new LanePipeline(store, baseDeps({ fetchImpl }), claudeAdapters());

  await pipeline.refresh({ ...CLAUDE_LANE, model: undefined, models: [] });

  const status = store.getCurrentStatus(CLAUDE_LANE.lane_id);
  assert.equal(status?.status, "out_of_credit");
  assert.equal(status?.error_code, "billing_error");
  assert.match(status?.reason ?? "", /no model to verify credit with/);
  assert.ok(!calls.some((url) => url.endsWith("/v1/models")));
});

test("PANT-2954: the hold never escalates a single uncorroborated billing report", async () => {
  const store = new StateStore(":memory:");
  store.upsertLane({ lane_id: CLAUDE_LANE.lane_id, provider: "claude", credential_ref: CLAUDE_LANE.credential_ref });
  store.recordStatus({
    lane_id: CLAUDE_LANE.lane_id,
    status: "degraded",
    reset_at: null,
    reason: "route outcome: Credit balance is too low (awaiting corroboration before treating as out_of_credit)",
    error_code: "billing_error",
    signal_source: "passive",
    observed_at: "2026-07-25T11:59:00.000Z",
  });
  const { fetchImpl } = creditFetch(200, {});
  const pipeline = new LanePipeline(store, baseDeps({ fetchImpl }), claudeAdapters());

  for (let tick = 0; tick < 3; tick++) await pipeline.refresh({ ...CLAUDE_LANE, model: undefined, models: [] });

  const status = store.getCurrentStatus(CLAUDE_LANE.lane_id);
  assert.equal(status?.status, "degraded");
  assert.equal(status?.error_code, "billing_error");
});

test("PANT-2954: an inconclusive credit probe (503) keeps the flag; later ticks still probe credit and never read up", async () => {
  const store = new StateStore(":memory:");
  seedBillingFlagged(store);
  const { fetchImpl, calls } = creditFetch(503, { type: "error", error: { type: "api_error", message: "overloaded" } });
  const pipeline = new LanePipeline(store, baseDeps({ fetchImpl }), claudeAdapters());

  for (let tick = 1; tick <= 3; tick++) {
    const before = calls.filter((url) => url.endsWith("/v1/messages")).length;
    await pipeline.refresh(CLAUDE_API_LANE);
    const status = store.getCurrentStatus(CLAUDE_API_LANE.lane_id);
    assert.equal(status?.status, "out_of_credit", `tick ${tick}`);
    assert.equal(status?.error_code, "billing_error", `tick ${tick}`);
    assert.equal(calls.filter((url) => url.endsWith("/v1/messages")).length, before + 1, `tick ${tick} must call /v1/messages`);
  }
  assert.ok(!calls.some((url) => url.endsWith("/v1/models")), "must never fall back to the credit-blind models probe");
});

test("PANT-2954: a later non-billing row (e.g. a pushed failure with other text) doesn't clear the flag", async () => {
  const store = new StateStore(":memory:");
  seedBillingFlagged(store);
  store.recordStatus({
    lane_id: CLAUDE_API_LANE.lane_id,
    status: "degraded",
    reset_at: null,
    reason: "task failed: connection reset",
    error_code: null,
    signal_source: "passive",
    observed_at: "2026-07-25T11:59:30.000Z",
  });
  const { fetchImpl, calls } = creditFetch(503);
  const pipeline = new LanePipeline(store, baseDeps({ fetchImpl }), claudeAdapters());

  await pipeline.refresh(CLAUDE_API_LANE);

  assert.ok(store.hasOpenBillingError(CLAUDE_API_LANE.lane_id));
  assert.notEqual(store.getCurrentStatus(CLAUDE_API_LANE.lane_id)?.status, "up");
  assert.ok(calls.some((url) => url.endsWith("/v1/messages")));
});

test("PANT-2954: a lane that probed up earlier in the same process is corroborated in one tick once flagged", async () => {
  const store = new StateStore(":memory:");
  store.upsertLane({ lane_id: CLAUDE_API_LANE.lane_id, provider: "claude", credential_ref: CLAUDE_API_LANE.credential_ref });
  const { fetchImpl } = creditFetch([200, 400], { type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API." } });
  const pipeline = new LanePipeline(store, baseDeps({ fetchImpl }), claudeAdapters());
  await pipeline.refresh(CLAUDE_API_LANE);
  assert.equal(store.getCurrentStatus(CLAUDE_API_LANE.lane_id)?.status, "up");

  store.recordStatus({
    lane_id: CLAUDE_API_LANE.lane_id,
    status: "out_of_credit",
    reset_at: null,
    reason: "route outcome: Credit balance is too low",
    error_code: "billing_error",
    signal_source: "passive",
    observed_at: new Date().toISOString(),
  });
  await pipeline.refresh(CLAUDE_API_LANE);

  assert.equal(store.getCurrentStatus(CLAUDE_API_LANE.lane_id)?.status, "out_of_credit");
});

test("PANT-4517: a newly exhausted API lane is detected before any task fails", async () => {
  const { store, setup } = seedStore();
  setup();
  const { fetchImpl, calls } = creditFetch(400, { error: { message: "Your credit balance is too low to access the Anthropic API." } });
  const pipeline = new LanePipeline(store, baseDeps({ fetchImpl }), claudeAdapters());

  await pipeline.refresh(CLAUDE_API_LANE);

  assert.equal(store.getCurrentStatus(CLAUDE_API_LANE.lane_id)?.status, "out_of_credit");
  assert.ok(calls.some((url) => url.endsWith("/v1/messages")));
  assert.equal(store.getCurrentStatus(CLAUDE_API_LANE.lane_id)?.error_code, "billing_error");
});


test("PANT-4517: authenticated OpenRouter zero balance is immediately out of credit", async () => {
  const store = new StateStore(":memory:");
  const lane: Lane = { lane_id: "openrouter", provider: "openrouter", credential_ref: "OPENROUTER_API_KEY", credential: "sk-fake" };
  store.upsertLane({ lane_id: lane.lane_id, provider: lane.provider, credential_ref: lane.credential_ref });
  const fetchImpl = (async () => new Response(JSON.stringify({ data: { limit_remaining: 0 } }), { status: 200 })) as typeof fetch;
  const pipeline = new LanePipeline(store, baseDeps({ fetchImpl }), openrouterAdapters());
  await pipeline.refresh(lane);
  assert.equal(store.getCurrentStatus(lane.lane_id)?.status, "out_of_credit");
  assert.equal(store.getCurrentStatus(lane.lane_id)?.error_code, "billing_error");
  store.close();
});
