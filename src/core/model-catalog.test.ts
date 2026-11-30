import { test } from "node:test";
import assert from "node:assert/strict";
import { refreshModelCatalog, getModelCatalog, setModelEnabled, resolveEffectiveModel } from "./model-catalog.js";
import { LaneRegistry } from "./lane-registry.js";
import { EnvCredentialSource } from "./credential-source.js";
import { StateStore } from "./state-store.js";

function claudeModelsResponse() {
  return {
    data: [
      { id: "claude-opus-5", created_at: "2026-02-04T00:00:00Z" },
      { id: "claude-sonnet-4-5", created_at: "2025-09-01T00:00:00Z" },
    ],
  };
}

function fakeFetch(responsesByUrlSubstring: Record<string, unknown>): typeof fetch {
  return (async (url: unknown) => {
    const urlStr = String(url);
    for (const [substring, body] of Object.entries(responsesByUrlSubstring)) {
      if (urlStr.includes(substring)) {
        return { ok: true, status: 200, json: async () => body } as unknown as Response;
      }
    }
    return { ok: false, status: 404, json: async () => ({}) } as unknown as Response;
  }) as typeof fetch;
}

function registryWithLane(provider: string, credentialRef: string, secretValue: string, laneId = `${provider}-lane`) {
  return new LaneRegistry(
    [{ lane_id: laneId, provider, credential_ref: credentialRef }],
    new EnvCredentialSource({ [credentialRef]: secretValue }),
  );
}

test("hdl-mc-04: refreshModelCatalog fetches a claude lane's live models and stores them", async () => {
  const store = new StateStore(":memory:");
  const registry = registryWithLane("claude", "CLAUDE_TOKEN", "sk-ant-fake");
  const fetchImpl = fakeFetch({ "api.anthropic.com": claudeModelsResponse() });

  const result = await refreshModelCatalog(store, registry, fetchImpl);
  assert.equal(result.modelsSeen, 2);
  assert.deepEqual(result.providersRefreshed, ["claude"]);

  const catalog = getModelCatalog(store, "claude");
  assert.equal(catalog.length, 2);
  store.close();
});

test("hdl-mc-04: a second refresh with an unchanged live list never changes an existing enabled value", async () => {
  const store = new StateStore(":memory:");
  const registry = registryWithLane("claude", "CLAUDE_TOKEN", "sk-ant-fake");
  const fetchImpl = fakeFetch({ "api.anthropic.com": claudeModelsResponse() });

  await refreshModelCatalog(store, registry, fetchImpl);
  const firstPass = getModelCatalog(store, "claude");

  await refreshModelCatalog(store, registry, fetchImpl);
  const secondPass = getModelCatalog(store, "claude");

  for (const entry of firstPass) {
    const matching = secondPass.find((e) => e.model_id === entry.model_id);
    assert.equal(matching?.enabled, entry.enabled, "enabled must not change across refreshes of an unchanged list");
  }
  store.close();
});

test("hdl-mc-04: an operator's explicit setModelEnabled choice survives a subsequent refresh", async () => {
  const store = new StateStore(":memory:");
  const registry = registryWithLane("claude", "CLAUDE_TOKEN", "sk-ant-fake");
  const fetchImpl = fakeFetch({ "api.anthropic.com": claudeModelsResponse() });

  await refreshModelCatalog(store, registry, fetchImpl);
  const result = setModelEnabled(store, "claude", "claude-sonnet-4-5", false);
  assert.equal(result.ok, true);

  await refreshModelCatalog(store, registry, fetchImpl);
  const catalog = getModelCatalog(store, "claude");
  const sonnet = catalog.find((e) => e.model_id === "claude-sonnet-4-5");
  assert.equal(sonnet?.enabled, false, "operator override must survive the refresh");
  store.close();
});

test("hdl-mc-04: two lanes sharing the same provider AND credential_ref fetch that provider's list only ONCE", async () => {
  const store = new StateStore(":memory:");
  let callCount = 0;
  const fetchImpl: typeof fetch = (async (url: unknown) => {
    if (String(url).includes("api.anthropic.com")) callCount += 1;
    return { ok: true, status: 200, json: async () => claudeModelsResponse() } as unknown as Response;
  }) as typeof fetch;

  const registry = new LaneRegistry(
    [
      { lane_id: "claude-a", provider: "claude", credential_ref: "CLAUDE_TOKEN" },
      { lane_id: "claude-b", provider: "claude", credential_ref: "CLAUDE_TOKEN" }, // shared credential_ref
    ],
    new EnvCredentialSource({ CLAUDE_TOKEN: "sk-ant-fake" }),
  );

  await refreshModelCatalog(store, registry, fetchImpl);
  assert.equal(callCount, 1, "the shared credential must be fetched only once, not once per lane");
  store.close();
});

test("hdl-mc-04: a lane with an unconfigured credential is skipped silently, no fetch attempted", async () => {
  const store = new StateStore(":memory:");
  let called = false;
  const fetchImpl: typeof fetch = (async () => {
    called = true;
    return { ok: true, status: 200, json: async () => claudeModelsResponse() } as unknown as Response;
  }) as typeof fetch;

  const registry = new LaneRegistry(
    [{ lane_id: "claude-unconfigured", provider: "claude", credential_ref: "MISSING_TOKEN" }],
    new EnvCredentialSource({}), // MISSING_TOKEN never set — credential resolves to null
  );

  const result = await refreshModelCatalog(store, registry, fetchImpl);
  assert.equal(called, false);
  assert.deepEqual(result.providersRefreshed, []);
  store.close();
});

test("hdl-mc-04: a lane with an ungated provider (ollama) is skipped, confirmed no fetch attempted", async () => {
  const store = new StateStore(":memory:");
  let called = false;
  const fetchImpl: typeof fetch = (async () => {
    called = true;
    return { ok: true, status: 200, json: async () => ({}) } as unknown as Response;
  }) as typeof fetch;

  const registry = registryWithLane("ollama", "OLLAMA_TOKEN", "fake-key");
  await refreshModelCatalog(store, registry, fetchImpl);
  assert.equal(called, false);
  store.close();
});

test("hdl-mc-04: one provider's fetch failure never aborts the rest of the refresh", async () => {
  const store = new StateStore(":memory:");
  const fetchImpl: typeof fetch = (async (url: unknown) => {
    if (String(url).includes("api.openai.com")) {
      throw new Error("network failure for codex");
    }
    return { ok: true, status: 200, json: async () => claudeModelsResponse() } as unknown as Response;
  }) as typeof fetch;

  const registry = new LaneRegistry(
    [
      { lane_id: "codex-lane", provider: "codex", credential_ref: "CODEX_TOKEN" },
      { lane_id: "claude-lane", provider: "claude", credential_ref: "CLAUDE_TOKEN" },
    ],
    new EnvCredentialSource({ CODEX_TOKEN: "sk-fake", CLAUDE_TOKEN: "sk-ant-fake" }),
  );

  const result = await refreshModelCatalog(store, registry, fetchImpl);
  assert.ok(result.providersRefreshed.includes("claude"), "claude's refresh must still succeed despite codex's failure");
  assert.equal(getModelCatalog(store, "claude").length, 2);
  store.close();
});

test("hdl-mc-04: setModelEnabled returns {ok:false, error:'unknown_model'} for a model that's never been seen", () => {
  const store = new StateStore(":memory:");
  const result = setModelEnabled(store, "claude", "never-seen-model", true);
  assert.deepEqual(result, { ok: false, error: "unknown_model" });
  store.close();
});

test("hdl-mcr-01: resolveEffectiveModel with NO catalog data at all falls back to the declared model unchanged (byte-identical to pre-epic behavior)", () => {
  const store = new StateStore(":memory:");
  const result = resolveEffectiveModel(store, "claude", "claude-opus-5");
  assert.deepEqual(result, { model: "claude-opus-5", substituted: false });
  store.close();
});

test("hdl-mcr-01: resolveEffectiveModel with the declared model present AND enabled returns it unchanged", () => {
  const store = new StateStore(":memory:");
  store.upsertModelSeen({ provider: "claude", model_id: "claude-opus-5", default_enabled: true, provider_created_at: "2026-02-04T00:00:00Z", seen_at: "2026-08-14T00:00:00Z" });
  const result = resolveEffectiveModel(store, "claude", "claude-opus-5");
  assert.deepEqual(result, { model: "claude-opus-5", substituted: false });
  store.close();
});

test("hdl-mcr-01: resolveEffectiveModel substitutes the newest ENABLED model when the declared one is disabled", () => {
  const store = new StateStore(":memory:");
  store.upsertModelSeen({ provider: "claude", model_id: "claude-old", default_enabled: false, provider_created_at: "2024-01-01T00:00:00Z", seen_at: "2026-08-14T00:00:00Z" });
  store.upsertModelSeen({ provider: "claude", model_id: "claude-newer", default_enabled: true, provider_created_at: "2026-06-01T00:00:00Z", seen_at: "2026-08-14T00:00:00Z" });
  store.upsertModelSeen({ provider: "claude", model_id: "claude-newest", default_enabled: true, provider_created_at: "2026-08-01T00:00:00Z", seen_at: "2026-08-14T00:00:00Z" });

  const result = resolveEffectiveModel(store, "claude", "claude-old");
  assert.deepEqual(result, { model: "claude-newest", substituted: true });
  store.close();
});

test("hdl-mcr-01: resolveEffectiveModel substitutes when the declared model is absent from a non-empty catalog (the 'gone' signal)", () => {
  const store = new StateStore(":memory:");
  store.upsertModelSeen({ provider: "claude", model_id: "claude-current", default_enabled: true, provider_created_at: "2026-06-01T00:00:00Z", seen_at: "2026-08-14T00:00:00Z" });

  const result = resolveEffectiveModel(store, "claude", "claude-retired-model-not-in-catalog");
  assert.deepEqual(result, { model: "claude-current", substituted: true });
  store.close();
});

test("hdl-mcr-01: resolveEffectiveModel falls back to the declared model when NO enabled alternative exists", () => {
  const store = new StateStore(":memory:");
  store.upsertModelSeen({ provider: "claude", model_id: "claude-old", default_enabled: false, provider_created_at: "2024-01-01T00:00:00Z", seen_at: "2026-08-14T00:00:00Z" });

  const result = resolveEffectiveModel(store, "claude", "claude-old");
  assert.deepEqual(result, { model: "claude-old", substituted: false }, "a wrong-but-present model beats returning nothing");
  store.close();
});

test("hdl-mcr-01: resolveEffectiveModel preserves absent-provider fallback and ungated Ollama models", () => {
  const store = new StateStore(":memory:");
  // Even with catalog data present under a different provider key, an
  // ungated provider must never be affected.
  store.upsertModelSeen({ provider: "claude", model_id: "claude-newest", default_enabled: true, provider_created_at: "2026-08-01T00:00:00Z", seen_at: "2026-08-14T00:00:00Z" });

  const openrouterResult = resolveEffectiveModel(store, "openrouter", "moonshotai/kimi-k3");
  assert.deepEqual(openrouterResult, { model: "moonshotai/kimi-k3", substituted: false });

  const ollamaResult = resolveEffectiveModel(store, "ollama", "llama3");
  assert.deepEqual(ollamaResult, { model: "llama3", substituted: false });
  store.close();
});

for (const [provider, host, model] of [
  ["openrouter", "openrouter.ai", "anthropic/claude-sonnet-4"],
  ["grok", "api.x.ai", "grok-code-fast-1"],
]) {
  test(provider + ": catalog refresh, selection and operator override survive refresh", async () => {
    const store = new StateStore(":memory:");
    try {
      const registry = registryWithLane(provider, "TOKEN", "secret");
      const fetchImpl = fakeFetch({ [host]: { data: [{ id: model, created: 1700000000 }] } });
      const result = await refreshModelCatalog(store, registry, fetchImpl);
      assert.deepEqual(result.providersRefreshed, [provider]);
      assert.equal(getModelCatalog(store, provider)[0].model_id, model);
      assert.deepEqual(resolveEffectiveModel(store, provider, "missing"), { model, substituted: true });
      assert.equal(setModelEnabled(store, provider, model, false).ok, true);
      await refreshModelCatalog(store, registry, fetchImpl);
      assert.equal(getModelCatalog(store, provider)[0].enabled, false);
    } finally { store.close(); }
  });
}

test("PANT-1567: a new current model id seen after the baseline queues a bake-off due within 24 h", async () => {
  const store = new StateStore(":memory:");
  const registry = registryWithLane("claude", "CLAUDE_TOKEN", "sk-ant-fake");
  const baseline = await refreshModelCatalog(store, registry, fakeFetch({ "api.anthropic.com": claudeModelsResponse() }), () => "2026-11-29T00:00:00.000Z");
  assert.deepEqual(baseline.bakeoffQueued, [], "the first refresh is a baseline, not news");

  const withNew = claudeModelsResponse();
  withNew.data.unshift({ id: "claude-fable-5-2", created_at: "2026-11-20T00:00:00Z" });
  const result = await refreshModelCatalog(store, registry, fakeFetch({ "api.anthropic.com": withNew }), () => "2026-11-30T10:00:00.000Z");
  assert.deepEqual(result.bakeoffQueued, [{ provider: "claude", model_id: "claude-fable-5-2", due_by: "2026-12-01T10:00:00.000Z" }]);
  assert.equal(store.getBakeoffTriggers("pending").length, 1);

  const again = await refreshModelCatalog(store, registry, fakeFetch({ "api.anthropic.com": withNew }), () => "2026-11-30T11:00:00.000Z");
  assert.deepEqual(again.bakeoffQueued, [], "an id already queued is never queued twice");
  store.close();
});

test("PANT-1567: a new but stale Gemini id is not queued (the recency heuristic leaves it disabled)", async () => {
  const store = new StateStore(":memory:");
  const registry = registryWithLane("gemini", "GEMINI_KEY", "fake");
  const list = (ids: string[]) => ({ models: ids.map((id) => ({ name: `models/${id}` })) });
  await refreshModelCatalog(store, registry, fakeFetch({ "generativelanguage": list(["gemini-4-argon"]) }));
  const result = await refreshModelCatalog(store, registry, fakeFetch({ "generativelanguage": list(["gemini-4-argon", "gemini-3.5-pro", "gemini-4-neon"]) }));
  assert.deepEqual(result.bakeoffQueued.map((q) => q.model_id), ["gemini-4-neon"]);
  store.close();
});
