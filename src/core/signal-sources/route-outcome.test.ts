import { test } from "node:test";
import assert from "node:assert/strict";
import { RouteOutcomeTracker, routeOutcomeToPassiveResponse } from "./route-outcome.js";
import { observePassiveSignal } from "./passive.js";

const NOW = new Date("2026-09-27T12:00:00.000Z");

function rateLimitError(message = "This request would exceed the rate limit for your organization.") {
  return { status: 429, body: { type: "error", error: { type: "rate_limit_error", message } } };
}

test("heimdall#96: a success outcome is passive evidence of up", () => {
  const response = routeOutcomeToPassiveResponse({ outcome: "success", metadata: null }, NOW);
  assert.deepEqual(observePassiveSignal(response), { status: "up", reset_at: null, reason: null, error_code: null });
});

test("heimdall#96: a failure outcome with a rate-limit error classifies as down with rate_limit and a reset_at", () => {
  const response = routeOutcomeToPassiveResponse({ outcome: "failure", metadata: { error: rateLimitError() } }, NOW);
  const signal = observePassiveSignal(response);
  assert.equal(signal?.status, "down");
  assert.equal(signal?.error_code, "rate_limit");
  assert.ok(signal?.reset_at, "error-parser's reset_at must come through");
});

test("heimdall#96: a failure outcome with a weekly-limit error classifies as out_of_credit / quota_exceeded", () => {
  const response = routeOutcomeToPassiveResponse(
    { outcome: "failed", metadata: { error: rateLimitError("Your weekly limit has been reached.") } },
    NOW,
  );
  const signal = observePassiveSignal(response);
  assert.equal(signal?.status, "out_of_credit");
  assert.equal(signal?.error_code, "quota_exceeded");
});

test("heimdall#96: a failure error-parser can't classify, or a missing error, yields no signal", () => {
  assert.equal(
    routeOutcomeToPassiveResponse({ outcome: "failure", metadata: { error: { status: 400, message: "bad prompt" } } }, NOW),
    null,
  );
  assert.equal(routeOutcomeToPassiveResponse({ outcome: "failure", metadata: null }, NOW), null);
});

test("heimdall#96: an unrecognized or absent outcome label yields no signal", () => {
  assert.equal(routeOutcomeToPassiveResponse({ outcome: "partial", metadata: { error: rateLimitError() } }, NOW), null);
  assert.equal(routeOutcomeToPassiveResponse({ outcome: null, metadata: null }, NOW), null);
});

test("heimdall#96: RouteOutcomeTracker keeps the most recent outcome per lane and hands it out only once", () => {
  const tracker = new RouteOutcomeTracker();
  tracker.record("lane-a", { ok: false, classifiedStatus: "down" });
  tracker.record("lane-a", { ok: true, classifiedStatus: "up" });
  tracker.record("lane-b", { ok: false, classifiedStatus: "out_of_credit" });

  assert.equal(tracker.take("lane-a")?.classifiedStatus, "up");
  assert.equal(tracker.take("lane-a"), null, "a consumed outcome must not corroborate itself on the next refresh");
  assert.equal(tracker.take("lane-b")?.classifiedStatus, "out_of_credit");
});

test("heimdall#142: a failure outcome with a Fable limit keeps the lane up and carries the model limit", () => {
  const response = routeOutcomeToPassiveResponse(
    { outcome: "failure", metadata: { error: { message: "You've reached your Fable limit · resets Fri 1pm (America/Chicago)" } } },
    new Date("2026-11-15T15:00:00Z"),
  );
  assert.ok(response);
  assert.equal(response.classifiedStatus, "up");
  assert.equal(response.errorCode, "quota_exceeded");
  assert.equal(response.resetAt, null);
  assert.equal(response.limits?.length, 1);
  assert.equal(response.limits?.[0]?.scope, "model");
  assert.equal(response.limits?.[0]?.resets_at, "2026-11-20T19:00:00.000Z");
});

test("PANT-2954: a task that failed with 'Credit balance is too low' marks the lane out_of_credit / billing_error", () => {
  const text =
    'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."}}';
  for (const error of [text, { message: text }, { status: 400, body: JSON.parse(text.slice(15)) }]) {
    const signal = observePassiveSignal(routeOutcomeToPassiveResponse({ outcome: "failure", metadata: { error } }, NOW));
    assert.equal(signal?.status, "out_of_credit");
    assert.equal(signal?.error_code, "billing_error");
    assert.equal(signal?.reset_at, null, "credit has no reset time");
    assert.match(signal?.reason ?? "", /credit balance is too low/i);
  }
});

test("PANT-2954: a bare 402 failure is billing too", () => {
  const signal = observePassiveSignal(routeOutcomeToPassiveResponse({ outcome: "error", metadata: { error: { status: 402 } } }, NOW));
  assert.equal(signal?.status, "out_of_credit");
  assert.equal(signal?.error_code, "billing_error");
});
