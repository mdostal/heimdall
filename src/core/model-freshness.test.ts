import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ModelRefreshState,
  getModelFreshness,
  modelVersion,
  pickBestModel,
  resolveModelRefreshIntervalMs,
  startModelRefreshJob,
  trackedProviders,
  vendorFeedEntries,
} from "./model-freshness.js";
import { refreshModelCatalog, resolveEffectiveModel } from "./model-catalog.js";
import { LaneRegistry } from "./lane-registry.js";
import { EnvCredentialSource } from "./credential-source.js";
import { StateStore, type ModelCatalogEntry } from "./state-store.js";

const NOW = new Date("2026-12-04T12:00:00Z");

function entry(provider: string, id: string, created: string | null = null, enabled = true): ModelCatalogEntry {
  return { provider, model_id: id, enabled, provider_created_at: created, first_seen_at: "", last_seen_at: "2026-12-04T00:00:00Z" };
}

const CLAUDE = [
  entry("claude", "claude-haiku-5-5", "2026-10-07T00:00:00Z"),
  entry("claude", "claude-sonnet-5-5", "2026-09-28T00:00:00Z"),
  entry("claude", "claude-opus-5-5", "2026-09-22T00:00:00Z"),
  entry("claude", "claude-fable-5-1", "2026-09-01T00:00:00Z"),
  entry("claude", "claude-fable-5-2", "2026-11-09T00:00:00Z"),
];

function feedResponse() {
  const at = (iso: string) => Date.parse(iso) / 1000;
  return {
    data: [
      { id: "anthropic/claude-fable-5.2", created: at("2026-11-09T00:00:00Z") },
      { id: "anthropic/claude-fable-5.2:batch", created: at("2026-11-09T00:00:00Z") },
      { id: "anthropic/claude-opus-5.5", created: at("2026-09-22T00:00:00Z") },
      { id: "anthropic/claude-haiku-5.5", created: at("2026-10-07T00:00:00Z") },
      { id: "google/gemini-4-neon", created: at("2026-11-18T00:00:00Z") },
      { id: "google/gemini-4-argon", created: at("2026-10-13T00:00:00Z") },
      { id: "openai/gpt-6.2-sol", created: at("2026-11-17T00:00:00Z") },
    ],
  };
}

function fakeFetch(byUrl: Record<string, unknown>): typeof fetch {
  return (async (url: unknown) => {
    const hit = Object.entries(byUrl).find(([part]) => String(url).includes(part));
    return (hit ? { ok: true, status: 200, json: async () => hit[1] } : { ok: false, status: 401, json: async () => ({}) }) as unknown as Response;
  }) as typeof fetch;
}

function registry(provider: string, model?: string): LaneRegistry {
  return new LaneRegistry(
    [{ lane_id: `${provider}-lane`, provider, credential_ref: "TOKEN", ...(model ? { model } : {}) }],
    new EnvCredentialSource({ TOKEN: "secret" }),
  );
}

function seed(store: StateStore, entries: ModelCatalogEntry[]): void {
  for (const item of entries) {
    store.upsertModelSeen({ provider: item.provider, model_id: item.model_id, default_enabled: item.enabled, provider_created_at: item.provider_created_at, seen_at: item.last_seen_at });
  }
}

test("PANT-1880: the best Claude model is the newest of the first family present, not the newest release", () => {
  assert.deepEqual(modelVersion("claude-fable-5-2"), [5, 2]);
  assert.deepEqual(modelVersion("claude-opus-4-5-20251101"), [4, 5]);
  assert.deepEqual(modelVersion("gemini-3.8-flash"), [3, 8]);

  assert.equal(pickBestModel("claude", CLAUDE, { env: {} })?.model_id, "claude-fable-5-2");
  const newerHaiku = [...CLAUDE, entry("claude", "claude-haiku-6", "2026-12-01T00:00:00Z")];
  assert.equal(pickBestModel("claude", newerHaiku, { env: {} })?.model_id, "claude-fable-5-2", "a newer small model never wins");
});

test("PANT-1880: a disabled or unusable best model falls to the next one; a pin and a family order come from env", () => {
  const fableOff = CLAUDE.map((item) => (item.model_id.includes("fable") ? { ...item, enabled: false } : item));
  assert.equal(pickBestModel("claude", fableOff, { env: {} })?.model_id, "claude-opus-5-5");
  assert.equal(pickBestModel("claude", CLAUDE, { env: {}, usable: (id) => !id.includes("fable") })?.model_id, "claude-opus-5-5");

  assert.equal(pickBestModel("claude", CLAUDE, { env: { HEIMDALL_BEST_MODEL_CLAUDE: "claude-sonnet-5-5" } })?.model_id, "claude-sonnet-5-5");
  assert.equal(pickBestModel("claude", fableOff, { env: { HEIMDALL_BEST_MODEL_CLAUDE: "claude-fable-5-2" } })?.model_id, "claude-opus-5-5", "a disabled pin is ignored");
  assert.equal(pickBestModel("claude", CLAUDE, { env: { HEIMDALL_MODEL_PREFER_CLAUDE: "opus,fable" } })?.model_id, "claude-opus-5-5");
});

test("PANT-1880: Gemini picks the highest generation, then the newest date, and gives no answer without dates", () => {
  const dated = [
    entry("gemini", "gemini-3.8-flash", "2026-08-01T00:00:00Z"),
    entry("gemini", "gemini-3.1-pro-preview", "2026-02-01T00:00:00Z"),
    entry("gemini", "gemini-4-argon", "2026-10-13T00:00:00Z"),
    entry("gemini", "gemini-4-neon", "2026-11-18T00:00:00Z"),
    entry("gemini", "gemini-embedding-2"),
  ];
  assert.equal(pickBestModel("gemini", dated, { env: {} })?.model_id, "gemini-4-neon");
  const undated = dated.map((item) => ({ ...item, provider_created_at: null }));
  assert.equal(pickBestModel("gemini", undated, { env: {} }), null, "argon and neon cannot be ordered without a date");
  assert.equal(pickBestModel("gemini", [], { env: {} }), null);
});

test("PANT-1880: feed ids become the provider's own ids and variants are dropped", () => {
  const feed = [
    { id: "anthropic/claude-fable-5.2", createdAt: "2026-11-09T00:00:00.000Z" },
    { id: "anthropic/claude-fable-5.2:batch", createdAt: null },
    { id: "google/gemini-4-neon", createdAt: null },
    { id: "google/gemma-4-31b-it", createdAt: null },
  ];
  assert.deepEqual(vendorFeedEntries("claude", feed), [{ id: "claude-fable-5-2", createdAt: "2026-11-09T00:00:00.000Z" }]);
  assert.deepEqual(vendorFeedEntries("gemini", feed), [{ id: "gemini-4-neon", createdAt: null }]);
  assert.deepEqual(vendorFeedEntries("codex", feed), [], "a Codex login does not take every OpenAI model, so there is no feed for it");
});

test("PANT-1880: a Claude lane whose login cannot list models gets its catalog from the feed", async () => {
  const store = new StateStore(":memory:");
  try {
    const result = await refreshModelCatalog(store, registry("claude"), fakeFetch({ "openrouter.ai": feedResponse() }));
    assert.deepEqual(result.providersRefreshed, ["claude"]);
    const catalog = store.getModelCatalog("claude");
    assert.deepEqual(catalog.map((item) => item.model_id).sort(), ["claude-fable-5-2", "claude-haiku-5-5", "claude-opus-5-5"]);
    assert.equal(pickBestModel("claude", catalog, { env: {} })?.model_id, "claude-fable-5-2");
  } finally {
    store.close();
  }
});

test("PANT-1880: the provider's own list wins over the feed, and Gemini's list takes its dates from the feed", async () => {
  const store = new StateStore(":memory:");
  try {
    const own = { data: [{ id: "claude-opus-5-5", created_at: "2026-09-22T00:00:00Z" }] };
    await refreshModelCatalog(store, registry("claude"), fakeFetch({ "api.anthropic.com": own, "openrouter.ai": feedResponse() }));
    assert.deepEqual(store.getModelCatalog("claude").map((item) => item.model_id), ["claude-opus-5-5"]);

    const gemini = { models: [{ name: "models/gemini-4-argon" }, { name: "models/gemini-4-neon" }, { name: "models/gemini-4-xenon" }] };
    await refreshModelCatalog(store, registry("gemini"), fakeFetch({ "generativelanguage.googleapis.com": gemini, "openrouter.ai": feedResponse() }));
    const dates = Object.fromEntries(store.getModelCatalog("gemini").map((item) => [item.model_id, item.provider_created_at]));
    assert.equal(dates["gemini-4-neon"], "2026-11-18T00:00:00.000Z");
    assert.equal(dates["gemini-4-xenon"], null, "a model the feed does not know keeps no date");
  } finally {
    store.close();
  }
});

test("PANT-1880: tracking is off unless set, and then routes a tracked provider's lane on the best usable model", () => {
  const store = new StateStore(":memory:");
  const saved = { ...process.env };
  try {
    seed(store, CLAUDE);
    const reg = registry("claude", "claude-sonnet-4-6");
    const lane = reg.get("claude-lane")!;

    delete process.env.HEIMDALL_MODEL_TRACKING;
    assert.deepEqual([...trackedProviders({})], []);
    assert.notEqual(resolveEffectiveModel(store, "claude", "claude-opus-5-5", lane).model, "claude-fable-5-2", "off: the declared model stands");

    process.env.HEIMDALL_MODEL_TRACKING = "best";
    assert.deepEqual([...trackedProviders({ HEIMDALL_MODEL_TRACKING: "best" })].sort(), ["claude", "gemini"]);
    assert.deepEqual(resolveEffectiveModel(store, "claude", "claude-sonnet-4-6", lane), { model: "claude-fable-5-2", substituted: false, tracked: true });

    // Fable's weekly limit is spent: the lane routes on Opus until it resets.
    store.recordLimit("claude-lane", {
      kind: "weekly_model:claude-fable-5-2", scope: "model", model: "claude-fable-5-2", state: "exhausted",
      used_percent: 100, resets_at: new Date(Date.now() + 3_600_000).toISOString(), reason: null,
    }, "passive", new Date().toISOString());
    assert.equal(resolveEffectiveModel(store, "claude", "claude-sonnet-4-6", lane).model, "claude-opus-5-5");

    process.env.HEIMDALL_MODEL_TRACKING_PROVIDERS = "gemini";
    assert.equal(resolveEffectiveModel(store, "claude", "claude-opus-5-5", lane).model, "claude-opus-5-5", "claude is no longer tracked");
  } finally {
    process.env = saved;
    store.close();
  }
});

test("PANT-1880: the freshness report names declared, best and effective model per lane", () => {
  const store = new StateStore(":memory:");
  try {
    seed(store, CLAUDE);
    const reg = registry("claude", "claude-sonnet-4-6");
    const state = new ModelRefreshState();
    state.intervalMs = 86_400_000;
    state.record({ providersRefreshed: ["claude"], modelsSeen: 5 }, NOW);

    const off = getModelFreshness(reg, store, state, {}, NOW);
    assert.equal(off.tracking, "off");
    assert.equal(off.next_refresh_at, "2026-12-05T12:00:00.000Z");
    assert.deepEqual(
      { ...off.lanes[0] },
      {
        lane_id: "claude-lane", provider: "claude", declared_model: "claude-sonnet-4-6", best_model: "claude-fable-5-2",
        best_model_ignoring_limits: "claude-fable-5-2",
        best_by_family: { fable: "claude-fable-5-2", opus: "claude-opus-5-5", sonnet: "claude-sonnet-5-5" }, tracked: false, effective_model: "claude-sonnet-4-6",
        catalog_seen_at: "2026-12-04T00:00:00Z",
      },
    );

    const on = getModelFreshness(reg, store, state, { HEIMDALL_MODEL_TRACKING: "best" }, NOW);
    assert.equal(on.lanes[0].tracked, true);
    assert.equal(on.lanes[0].effective_model, "claude-fable-5-2");
  } finally {
    store.close();
  }
});

test("PANT-1880: the refresh job runs at start, records a failure and keeps going", async () => {
  assert.equal(resolveModelRefreshIntervalMs({}), 86_400_000);
  assert.equal(resolveModelRefreshIntervalMs({ HEIMDALL_MODEL_REFRESH_INTERVAL_MS: "0" }), 0);
  assert.equal(resolveModelRefreshIntervalMs({ HEIMDALL_MODEL_REFRESH_INTERVAL_MS: "5" }), 60_000);
  assert.equal(resolveModelRefreshIntervalMs({ HEIMDALL_MODEL_REFRESH_INTERVAL_MS: "soon" }), 86_400_000);

  const state = new ModelRefreshState();
  let calls = 0;
  const job = startModelRefreshJob(async () => {
    calls += 1;
    if (calls === 1) throw new Error("network down");
    return { providersRefreshed: ["claude"], modelsSeen: 3 };
  }, state, { intervalMs: 60_000, now: () => NOW });
  await job.idle();
  job.stop();
  assert.equal(calls, 1);
  assert.deepEqual(state.last, { at: NOW.toISOString(), ok: false, providers_refreshed: [], models_seen: 0, error: "network down" });

  const off = startModelRefreshJob(async () => { calls += 1; return { providersRefreshed: [], modelsSeen: 0 }; }, new ModelRefreshState(), { intervalMs: 0 });
  await off.idle();
  assert.equal(calls, 1, "interval 0 turns the job off");
});
