import { test } from "node:test";
import assert from "node:assert/strict";
import { probeSubqLane, SUBQ_MODELS_URL } from "./subq.js";

function fakeFetch(status: number, headers: Record<string, string> = {}): typeof fetch {
  return (async (url: unknown, init?: RequestInit) => {
    assert.equal(url, SUBQ_MODELS_URL);
    assert.equal(init?.method, "GET");
    const h = init?.headers as Record<string, string> | undefined;
    assert.equal(h?.authorization, "Bearer fake-key", "probe must send a Bearer auth header");
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => ({}),
      headers: { get: (name: string) => headers[name] ?? null },
    } as unknown as Response;
  }) as typeof fetch;
}

test("probes the real SubQ list-models endpoint", () => {
  assert.equal(SUBQ_MODELS_URL, "https://api.subq.ai/v1/models");
});

test("200 resolves to up", async () => {
  assert.deepEqual(await probeSubqLane("fake-key", fakeFetch(200)), {
    status: "up", reset_at: null, reason: null, error_code: null,
  });
});

for (const status of [401, 403]) {
  test(`${status} resolves to down with auth_failed`, async () => {
    const result = await probeSubqLane("fake-key", fakeFetch(status));
    assert.equal(result.status, "down");
    assert.equal(result.error_code, "auth_failed");
    assert.equal(result.reset_at, null);
  });
}

test("429 resolves to degraded with reset_at null, even when a retry-after header is present", async () => {
  const result = await probeSubqLane("fake-key", fakeFetch(429, { "retry-after": "30" }));
  assert.deepEqual(result, { status: "degraded", reset_at: null, reason: "rate limited (429)", error_code: "rate_limit" });
});

for (const status of [500, 502, 503]) {
  test(`${status} resolves to down with server_error`, async () => {
    const result = await probeSubqLane("fake-key", fakeFetch(status));
    assert.equal(result.status, "down");
    assert.equal(result.error_code, "server_error");
  });
}

test("a network failure resolves to down with network_error", async () => {
  const result = await probeSubqLane("fake-key", (async () => {
    throw new Error("getaddrinfo ENOTFOUND api.subq.ai");
  }) as typeof fetch);
  assert.equal(result.status, "down");
  assert.equal(result.error_code, "network_error");
  assert.match(result.reason ?? "", /ENOTFOUND/);
});

test("credit exhaustion is unconfirmed: 402 is never guessed as out_of_credit", async () => {
  const result = await probeSubqLane("fake-key", fakeFetch(402));
  assert.equal(result.status, "degraded");
  assert.equal(result.error_code, "unknown");
});
