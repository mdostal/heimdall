import assert from "node:assert/strict";
import { test } from "node:test";
import type { AiConnectionRouterRequest } from "@paperclipai/plugin-sdk";
import { applies, routeAiConnection, UNKNOWN_RESET_RECHECK_MS } from "./policy.js";

type Candidate = AiConnectionRouterRequest["candidates"][number];
type Usage = NonNullable<Candidate["usage"]>;
type Limit = Usage["limits"][number];

const NOW = "2027-01-02T12:00:00.000Z";
const IN_1H = "2027-01-02T13:00:00.000Z";
const IN_3H = "2027-01-02T15:00:00.000Z";
const AGO_1M = "2027-01-02T11:59:00.000Z";

const ids = { a: "00000000-0000-4000-8000-00000000000a", b: "00000000-0000-4000-8000-00000000000b", c: "00000000-0000-4000-8000-00000000000c" };

function limit(over: Partial<Limit>): Limit {
  return { id: "five_hour", label: "5-hour limit", scope: null, windowDurationSeconds: 18_000, resetsAt: null, usedPercent: null, remainingPercent: null, used: null, limit: null, remaining: null, unit: null, limitReached: null, allowed: null, ...over };
}

function usage(limits: Limit[], over: Partial<Usage> = {}): Usage {
  return { connectionId: "conn", grantId: "grant", provider: "anthropic", method: "subscription", status: "ok", checkedAt: NOW, source: null, planType: null, limits, overage: null, ...over };
}

function candidate(id: string, u?: Usage, model = "claude-sonnet-4-5"): Candidate {
  return {
    member: { id, binding: { mode: "explicit", connectionId: `conn-${id}`, grantId: `grant-${id}`, provider: "anthropic" } as unknown as Candidate["member"]["binding"], profile: { provider: "acpx", acpxAgent: "claude", model } },
    runtimeConfig: {},
    notes: [],
    ...(u ? { usage: u } : {}),
  };
}

function request(candidates: Candidate[], over: Partial<AiConnectionRouterRequest> = {}, pool: Partial<AiConnectionRouterRequest["pool"]> = {}): AiConnectionRouterRequest {
  const members = candidates.map((c) => c.member);
  return {
    companyId: "company",
    pool: { id: "pool", companyId: "company", pluginKey: "pantheon.heimdall-paperclip-router", revision: 1, name: "Pool", enabled: true, mode: "usage_aware", thresholdPercent: 90, members, ...pool },
    agentId: "agent",
    taskKey: "task",
    lastMemberId: null,
    cursorVersion: 0,
    memberOrder: candidates.map((c) => c.member.id),
    candidates,
    now: NOW,
    ...over,
  };
}

test("the first account with headroom takes the task", () => {
  const result = routeAiConnection(request([candidate(ids.a, usage([limit({ usedPercent: 40, resetsAt: IN_1H })])), candidate(ids.b, usage([limit({ usedPercent: 0 })]))]));
  assert.deepEqual(result, { kind: "selected", memberId: ids.a });
});

test("at the threshold the task spills over to the next account in order", () => {
  const result = routeAiConnection(request([
    candidate(ids.a, usage([limit({ usedPercent: 92, resetsAt: IN_1H })])),
    candidate(ids.b, usage([limit({ usedPercent: 95, resetsAt: IN_3H })])),
    candidate(ids.c, usage([limit({ usedPercent: 10, resetsAt: IN_3H })])),
  ]));
  assert.equal(result.kind, "selected");
  assert.equal(result.kind === "selected" && result.memberId, ids.c);
  assert.match(result.skipped![ids.a]!, /5-hour limit is at or over 90% until 2027-01-02T13:00:00.000Z/);
  assert.ok(result.skipped![ids.b]);
});

test("when every account is used up the task waits for the earliest reset", () => {
  const result = routeAiConnection(request([
    candidate(ids.a, usage([limit({ usedPercent: 100, resetsAt: IN_3H })])),
    candidate(ids.b, usage([limit({ remainingPercent: 5, resetsAt: IN_1H })])),
  ]));
  assert.deepEqual(result.kind, "exhausted");
  assert.equal(result.kind === "exhausted" && result.retryAt, IN_1H);
});

test("an account comes back by itself once its window has reset", () => {
  const result = routeAiConnection(request([candidate(ids.a, usage([limit({ usedPercent: 100, resetsAt: AGO_1M })])), candidate(ids.b)]));
  assert.deepEqual(result, { kind: "selected", memberId: ids.a });
});

test("the longest open window decides when an account returns", () => {
  const result = routeAiConnection(request([candidate(ids.a, usage([
    limit({ usedPercent: 100, resetsAt: IN_1H }),
    limit({ id: "weekly", label: "Weekly limit", usedPercent: 100, resetsAt: IN_3H }),
  ]))]));
  assert.deepEqual(result, { kind: "exhausted", retryAt: IN_3H, skipped: { [ids.a]: `Weekly limit is at or over 90% until ${IN_3H}` } });
});

// paperclipai/paperclip#22573: the usage probe can't read setup-token
// connections, so the host sends no usable signal for them.
for (const [name, u] of [
  ["unsupported", usage([], { status: "unsupported", errorCode: "unsupported", method: "subscription" })],
  ["authentication_required", usage([], { status: "error", errorCode: "authentication_required" })],
  ["unavailable", usage([], { status: "unavailable", errorCode: "provider_unavailable" })],
  ["no probe", undefined],
] as const) {
  test(`setup-token account with ${name} usage is tried, not skipped`, () => {
    const result = routeAiConnection(request([candidate(ids.a, u), candidate(ids.b, usage([limit({ usedPercent: 0 })]))]));
    assert.deepEqual(result, { kind: "selected", memberId: ids.a });
  });
}

test("unknown usage after an exhausted account still spills over instead of waiting", () => {
  const result = routeAiConnection(request([
    candidate(ids.a, usage([limit({ usedPercent: 100, resetsAt: IN_1H })])),
    candidate(ids.b, usage([], { status: "unsupported" })),
  ]));
  assert.equal(result.kind === "selected" && result.memberId, ids.b);
});

test("a limit reached with no reset time holds the account for a recheck", () => {
  const result = routeAiConnection(request([candidate(ids.a, usage([limit({ limitReached: true })]))]));
  assert.equal(result.kind, "exhausted");
  assert.equal(result.kind === "exhausted" && result.retryAt, new Date(Date.parse(NOW) + UNKNOWN_RESET_RECHECK_MS).toISOString());
});

test("provider refusal counts as used up", () => {
  const result = routeAiConnection(request([candidate(ids.a, usage([limit({ allowed: false, usedPercent: 50, resetsAt: IN_1H })])), candidate(ids.b)]));
  assert.equal(result.kind === "selected" && result.memberId, ids.b);
});

test("a limit for another model does not stop this member", () => {
  for (const scope of ["seven_day_opus", "model:claude-opus-4-5", "group:max · model:Claude Opus 4.5"]) {
    const opusOnly = limit({ id: "seven_day_opus", label: "Opus weekly", scope, usedPercent: 100, resetsAt: IN_3H });
    assert.deepEqual(routeAiConnection(request([candidate(ids.a, usage([opusOnly]), "claude-sonnet-4-5")])), { kind: "selected", memberId: ids.a }, scope);
    assert.equal(routeAiConnection(request([candidate(ids.a, usage([opusOnly]), "claude-opus-4-5")])).kind, "exhausted", scope);
  }
});

test("which reported scopes gate a member", () => {
  const gated = (scope: string | null, model = "claude-sonnet-4-5") => applies(limit({ scope }), model);
  assert.equal(gated(null), true);
  assert.equal(gated("api_key"), true);
  assert.equal(gated("seat_plan"), true);
  assert.equal(gated("group:pro"), true);
  assert.equal(gated("seven_day_sonnet"), true);
  assert.equal(gated("model:claude-sonnet-4-5"), true);
  assert.equal(gated("overage"), false);
  assert.equal(gated("free_models"), false);
  assert.equal(gated("code_review"), false);
  assert.equal(gated("seven_day_oauth_apps"), false);
  assert.equal(gated("weekly_scoped.3"), false);
  assert.equal(gated("model:claude-sonnet-4-5 · surface:claude_ai"), false);
  assert.equal(gated("model:gpt-5", "gpt-5-codex"), true);
});

test("round robin starts after the member used last", () => {
  const all = [candidate(ids.a), candidate(ids.b), candidate(ids.c)];
  assert.deepEqual(routeAiConnection(request(all, { lastMemberId: ids.a }, { mode: "round_robin" })), { kind: "selected", memberId: ids.b });
  assert.deepEqual(routeAiConnection(request(all, { lastMemberId: ids.c }, { mode: "round_robin" })), { kind: "selected", memberId: ids.a });
});

test("round robin keeps its place when the last member is no longer a candidate", () => {
  const result = routeAiConnection(request([candidate(ids.a), candidate(ids.c)], { lastMemberId: ids.b, memberOrder: [ids.a, ids.b, ids.c] }, { mode: "round_robin" }));
  assert.equal(result.kind === "selected" && result.memberId, ids.c);
  assert.equal(result.kind === "selected" && result.skipped?.[ids.b], "Not permitted or not compatible for this agent");
});

test("usage-aware mode ignores the cursor and always starts from the operator's order", () => {
  const result = routeAiConnection(request([candidate(ids.a, usage([limit({ usedPercent: 10 })])), candidate(ids.b)], { lastMemberId: ids.a }));
  assert.deepEqual(result, { kind: "selected", memberId: ids.a });
});

test("a pinned task keeps its member, and waits when that member is used up", () => {
  const pinned = candidate(ids.b, usage([limit({ usedPercent: 50, resetsAt: IN_1H })]));
  assert.deepEqual(routeAiConnection(request([pinned], { pinnedMemberId: ids.b, memberOrder: [ids.a, ids.b] })).kind, "selected");
  const full = candidate(ids.b, usage([limit({ usedPercent: 99, resetsAt: IN_1H })]));
  const result = routeAiConnection(request([full], { pinnedMemberId: ids.b, memberOrder: [ids.a, ids.b] }));
  assert.equal(result.kind === "exhausted" && result.retryAt, IN_1H);
});

test("no permitted member means unavailable, never a guess", () => {
  const result = routeAiConnection(request([], { memberOrder: [ids.a] }));
  assert.deepEqual(result, { kind: "unavailable", skipped: { [ids.a]: "Not permitted or not compatible for this agent" } });
});

test("the answer is always one of the candidates", () => {
  const candidates = [candidate(ids.a, usage([limit({ usedPercent: 100, resetsAt: IN_1H })])), candidate(ids.c)];
  const result = routeAiConnection(request(candidates, { memberOrder: [ids.b, ids.a, ids.c] }));
  assert.ok(result.kind === "selected" && candidates.some((c) => c.member.id === result.memberId));
});
