// Model catalog orchestration — hdl-mc-04. The shared-function home for
// model-catalog operations, mirroring http-server.ts's role for lane
// operations (getLaneStatuses/setLaneOverride/etc): one implementation,
// reused by both the HTTP routes and the MCP tools (hdl-mc-05).

import type { LaneRegistry } from "./lane-registry.js";
import type { StateStore, ModelCatalogEntry } from "./state-store.js";
import { defaultEnabledModelIds } from "./model-recency.js";
import { listClaudeModels } from "./signal-sources/model-list/claude.js";
import { listCodexModels } from "./signal-sources/model-list/codex.js";
import { listKimiModels } from "./signal-sources/model-list/kimi.js";
import { listGeminiModels } from "./signal-sources/model-list/gemini.js";
import type { RawModelEntry } from "./signal-sources/model-list/claude.js";

import { listOpenRouterModels } from "./signal-sources/model-list/openrouter.js";
import { listGrokModels } from "./signal-sources/model-list/grok.js";
import type { Lane } from "./lane-registry.js";
import { feedFillsCatalog, fetchVendorFeed, hasVendorFeed, trackedModel, vendorFeedEntries, withFeedDates } from "./model-freshness.js";

type ModelListFn = (credential: string, fetchImpl?: typeof fetch) => Promise<RawModelEntry[]>;

const GATED_PROVIDER_LIST_FNS: Record<string, ModelListFn> = {
  claude: listClaudeModels,
  codex: listCodexModels,
  kimi: listKimiModels,
  gemini: listGeminiModels,
  openrouter: listOpenRouterModels,
  grok: listGrokModels,
};

export interface RefreshModelCatalogResult {
  providersRefreshed: string[];
  modelsSeen: number;
  /** PANT-1567: newly-seen model ids queued for a bake-off within 24 h. */
  bakeoffQueued: Array<{ provider: string; model_id: string; due_by: string }>;
}

/** PANT-1567: a new model id on the gateway owes a bake-off within this window. */
export const BAKEOFF_TRIGGER_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Fetches each configured lane's provider's live model list (deduped by
 * (provider, credential) so lanes sharing a credential — e.g. an
 * OpenRouter-style gateway, or simply two lanes on the same account —
 * don't double-fetch), diffs against the stored catalog, and applies the
 * recency-default heuristic ONLY to genuinely new (provider, model_id)
 * pairs. An operator's prior setModelEnabled choice is never touched by a
 * refresh — StateStore.upsertModelSeen already guarantees this at the
 * storage layer (hdl-mc-01).
 *
 * One provider/lane's fetch failure never aborts the rest of the refresh —
 * per-lane failure isolation, same posture as LanePipeline/
 * MulticaAutopilotScheduler elsewhere in this codebase.
 */
export async function refreshModelCatalog(
  store: StateStore,
  registry: LaneRegistry,
  fetchImpl?: typeof fetch,
  now: () => string = () => new Date().toISOString(),
): Promise<RefreshModelCatalogResult> {
  const seenCredentials = new Set<string>();
  const providersRefreshed: string[] = [];
  let modelsSeen = 0;
  const bakeoffQueued: RefreshModelCatalogResult["bakeoffQueued"] = [];
  // PANT-1880: the public vendor feed, read at most once per refresh and only
  // when a provider needs it (see model-freshness.ts).
  let feed: RawModelEntry[] | null = null;
  const vendorFeed = async (): Promise<RawModelEntry[]> => (feed ??= await fetchVendorFeed(fetchImpl));

  for (const lane of registry.list()) {
    const listFn = GATED_PROVIDER_LIST_FNS[lane.provider];
    if (!listFn) continue; // ungated provider (ollama or unknown) — skip silently
    if (!lane.credential) continue; // unconfigured lane — nothing to fetch with

    // Dedup by credential_ref (the env-var NAME), never the resolved
    // secret value itself — matches this codebase's established
    // credential_ref-is-safe-to-reference / credential-is-never-exposed
    // distinction (e.g. GET /lanes's credential_ref field).
    const dedupeKey = `${lane.provider}:${lane.credential_ref}`;
    if (seenCredentials.has(dedupeKey)) continue;
    seenCredentials.add(dedupeKey);

    let entries: RawModelEntry[];
    try {
      entries = await listFn(lane.credential, fetchImpl);
    } catch {
      // Defensive — the list functions themselves already never throw
      // (hdl-mc-02), but this orchestration layer never assumes that of a
      // future provider addition either. One provider's failure must
      // never abort the rest of the refresh.
      continue;
    }
    // PANT-1880: a subscription login cannot list its provider's models, so
    // the feed stands in; and a list without release dates takes them from it.
    if (entries.length === 0 && feedFillsCatalog(lane.provider)) {
      entries = vendorFeedEntries(lane.provider, await vendorFeed());
    } else if (entries.some((entry) => entry.createdAt === null) && hasVendorFeed(lane.provider)) {
      entries = withFeedDates(lane.provider, entries, await vendorFeed());
    }
    if (entries.length === 0) continue;

    const seenAt = now();
    const existing = new Set(
      store.getModelCatalog(lane.provider).map((row) => row.model_id),
    );
    const newEntries = entries.filter((entry) => !existing.has(entry.id));
    const defaults = newEntries.length > 0 ? defaultEnabledModelIds(lane.provider, entries) : new Set<string>();

    for (const entry of entries) {
      store.upsertModelSeen({
        provider: lane.provider,
        model_id: entry.id,
        default_enabled: defaults.has(entry.id),
        provider_created_at: entry.createdAt,
        seen_at: seenAt,
      });
    }

    // PANT-1567: hook into the recency heuristic. A genuinely new id that
    // the heuristic counts as current (default-enabled) queues a bake-off.
    // The very first refresh of a provider (empty catalog) is a baseline,
    // not news: queueing the whole list would trigger a pointless run.
    if (existing.size > 0) {
      const dueBy = new Date(Date.parse(seenAt) + BAKEOFF_TRIGGER_WINDOW_MS).toISOString();
      for (const entry of newEntries) {
        if (!defaults.has(entry.id)) continue;
        if (store.enqueueBakeoffTrigger(lane.provider, entry.id, seenAt, dueBy)) {
          bakeoffQueued.push({ provider: lane.provider, model_id: entry.id, due_by: dueBy });
        }
      }
    }

    providersRefreshed.push(lane.provider);
    modelsSeen += entries.length;
  }

  return { providersRefreshed, modelsSeen, bakeoffQueued };
}

export function getModelCatalog(store: StateStore, provider?: string): ModelCatalogEntry[] {
  return store.getModelCatalog(provider);
}

export type SetModelEnabledResult =
  | { ok: true; provider: string; model_id: string; enabled: boolean }
  | { ok: false; error: "unknown_model" };

export function setModelEnabled(
  store: StateStore,
  provider: string,
  modelId: string,
  enabled: boolean,
): SetModelEnabledResult {
  const updated = store.setModelEnabled(provider, modelId, enabled);
  if (!updated) {
    return { ok: false, error: "unknown_model" };
  }
  return { ok: true, provider, model_id: modelId, enabled };
}

export interface EffectiveModelResolution {
  model: string;
  substituted: boolean;
  /** PANT-1880: true when the model is the provider's best one, chosen by tracking. */
  tracked?: boolean;
}

/**
 * hdl-mcr-01 — "what should I actually use right now," not just "what was
 * declared." Ungated providers and providers with no catalog data at all
 * (never refreshed) pass the declared model through unchanged — the latter
 * is a deliberate byte-identical fallback, not an oversight: no data means
 * no opinion. Only once a refresh has actually run for this provider does
 * substitution ever activate, and only when there's positive evidence the
 * declared model isn't usable (disabled, or missing from a non-empty
 * catalog — the live "this model is gone" signal).
 */
export function resolveEffectiveModel(
  store: StateStore,
  provider: string,
  declaredModel: string,
  lane?: Lane,
): EffectiveModelResolution {
  // PANT-1880: with HEIMDALL_MODEL_TRACKING=best a lane of a tracked provider
  // routes on the provider's best usable model, whatever it declares.
  const tracked = lane ? trackedModel(store, lane) : null;
  if (tracked !== null) return { model: tracked, substituted: false, tracked: tracked !== declaredModel };

  if (!(provider in GATED_PROVIDER_LIST_FNS)) {
    return { model: declaredModel, substituted: false };
  }

  const catalog = store.getModelCatalog(provider);
  if (catalog.length === 0) {
    return { model: declaredModel, substituted: false };
  }

  const declaredEntry = catalog.find((entry) => entry.model_id === declaredModel);
  if (declaredEntry?.enabled) {
    return { model: declaredModel, substituted: false };
  }

  const enabledCandidates = catalog.filter((entry) => entry.enabled);
  if (enabledCandidates.length === 0) {
    // No usable alternative — a wrong-but-present model beats returning
    // nothing at all.
    return { model: declaredModel, substituted: false };
  }

  const best = [...enabledCandidates].sort((a, b) =>
    (b.provider_created_at ?? "").localeCompare(a.provider_created_at ?? ""),
  )[0];
  return { model: best.model_id, substituted: true };
}
