import { subscription } from "./lending.js";
// Model catalog orchestration — hdl-mc-04. The shared-function home for
// model-catalog operations, mirroring http-server.ts's role for lane
// operations (getLaneStatuses/setLaneOverride/etc): one implementation,
// reused by both the HTTP routes and the MCP tools (hdl-mc-05).

import { getModelUsability } from "./lane-models.js";
import type { Lane, LaneRegistry } from "./lane-registry.js";
import type { StateStore, ModelCatalogEntry } from "./state-store.js";
import { defaultEnabledModelIds } from "./model-recency.js";
import { listClaudeModels } from "./signal-sources/model-list/claude.js";
import { listCodexModels } from "./signal-sources/model-list/codex.js";
import { listKimiModels } from "./signal-sources/model-list/kimi.js";
import { listGeminiModels } from "./signal-sources/model-list/gemini.js";
import type { RawModelEntry } from "./signal-sources/model-list/claude.js";

import { listOpenRouterModels } from "./signal-sources/model-list/openrouter.js";
import { listGrokModels } from "./signal-sources/model-list/grok.js";
import { listSubqModels } from "./signal-sources/model-list/subq.js";

const PUBLIC_MODEL_NAMESPACES: Record<string, string> = {
  claude: "anthropic/",
  codex: "openai/",
  gemini: "google/",
};

type ModelListFn = (credential: string, fetchImpl?: typeof fetch) => Promise<RawModelEntry[]>;

const GATED_PROVIDER_LIST_FNS: Record<string, ModelListFn> = {
  claude: listClaudeModels,
  codex: listCodexModels,
  kimi: listKimiModels,
  gemini: listGeminiModels,
  openrouter: listOpenRouterModels,
  grok: listGrokModels,
  subq: listSubqModels,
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
 * InProcessScheduler elsewhere in this codebase.
 */
export async function refreshModelCatalog(
  store: StateStore,
  registry: LaneRegistry,
  fetchImpl?: typeof fetch,
  now: () => string = () => new Date().toISOString(),
  signal?: AbortSignal,
): Promise<RefreshModelCatalogResult> {
  const request: typeof fetch = (input, init) => {
    const timeout = AbortSignal.timeout(8_000);
    return (fetchImpl ?? fetch)(input, { ...init, signal: signal ? AbortSignal.any([timeout, signal]) : timeout });
  };
  let publicCatalog: Promise<RawModelEntry[]> | undefined;
  const seenCredentials = new Set<string>();
  const modelsByProvider = new Map<string, Map<string, RawModelEntry>>();
  const providersRefreshed: string[] = [];
  let modelsSeen = 0;
  const bakeoffQueued: RefreshModelCatalogResult["bakeoffQueued"] = [];

  for (const lane of registry.list()) {
    if (signal?.aborted) break;
    const listFn = GATED_PROVIDER_LIST_FNS[lane.provider];
    if (!listFn) continue; // ungated provider (ollama or unknown) — skip silently
    registry.retryCredential(lane.lane_id);
    if (!lane.credential || subscription(lane) === "personal") continue; // unconfigured lane — nothing to fetch with

    // Dedup by credential_ref (the env-var NAME), never the resolved
    // secret value itself — matches this codebase's established
    // credential_ref-is-safe-to-reference / credential-is-never-exposed
    // distinction (e.g. GET /lanes's credential_ref field).
    const dedupeKey = `${lane.provider}:${lane.credential_ref}`;
    if (seenCredentials.has(dedupeKey)) continue;
    seenCredentials.add(dedupeKey);

    let entries: RawModelEntry[];
    try {
      const codexLogin = lane.provider === "codex" && lane.credential.trimStart().startsWith("{");
      entries = codexLogin ? [] : await listFn(lane.credential, request);
      const namespace = PUBLIC_MODEL_NAMESPACES[lane.provider];
      if (namespace && entries.length === 0 && !signal?.aborted) {
        publicCatalog ??= listOpenRouterModels(undefined, request);
        entries = (await publicCatalog).flatMap((row) => {
          if (!row.id.startsWith(namespace)) return [];
          const bare = row.id.slice(namespace.length);
          const id = lane.provider === "claude" ? bare.replaceAll(".", "-") : bare;
          return modelRank(lane.provider, id) ? [{ ...row, id }] : [];
        });
      }
    } catch {
      // Defensive — the list functions themselves already never throw
      // (hdl-mc-02), but this orchestration layer never assumes that of a
      // future provider addition either. One provider's failure must
      // never abort the rest of the refresh.
      continue;
    }
    if (signal?.aborted || entries.length === 0) continue;
    const models = modelsByProvider.get(lane.provider) ?? new Map<string, RawModelEntry>();
    for (const entry of entries) models.set(entry.id, entry);
    modelsByProvider.set(lane.provider, models);
    modelsSeen += entries.length;
  }

  if (signal?.aborted) return { providersRefreshed, modelsSeen: 0, bakeoffQueued };
  // Publish after all credentials finish so a reader can never observe a
  // partial provider snapshot under a timestamp that is already processed.
  const seenAt = now();
  for (const [provider, models] of modelsByProvider) {
    const entries = [...models.values()];
    const existing = new Set(
      store.getModelCatalog(provider).map((row) => row.model_id),
    );
    const newEntries = entries.filter((entry) => !existing.has(entry.id));
    const defaults = newEntries.length > 0 ? defaultEnabledModelIds(provider, entries) : new Set<string>();

    for (const { model_id } of bestByFamily(provider, entries)) defaults.add(model_id);

    for (const entry of entries) {
      store.upsertModelSeen({
        provider: provider,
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
        if (store.enqueueBakeoffTrigger(provider, entry.id, seenAt, dueBy)) {
          bakeoffQueued.push({ provider: provider, model_id: entry.id, due_by: dueBy });
        }
      }
    }

    providersRefreshed.push(provider);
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
): EffectiveModelResolution {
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

export const MODEL_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;

function modelRank(provider: string, id: string): number[] | null {
  if (provider === "claude") {
    const match = /^claude-(fable|opus|sonnet)-(\d+)(?:[.-](\d{1,2}))?(?:-\d{8})?$/.exec(id);
    return match ? [["sonnet", "opus", "fable"].indexOf(match[1]), Number(match[2]), Number(match[3] ?? 0)] : null;
  }
  if (provider === "gemini") {
    const match = /^gemini-(\d+)(?:\.(\d+))?-(neon|argon|pro|flash)(?:-preview(?:-[\d-]+)?)?$/.exec(id);
    return match ? [Number(match[1]), Number(match[2] ?? 0), ["flash", "pro", "argon", "neon"].indexOf(match[3])] : null;
  }
  if (provider === "codex") {
    const match = /^gpt-(\d+)(?:\.(\d+))?(?:-(sol|codex|pro))?$/.exec(id);
    return match && Number(match[1]) >= 5
      ? [Number(match[1]), Number(match[2] ?? 0), [undefined, "pro", "codex", "sol"].indexOf(match[3])]
      : null;
  }
  return null;
}

function rankedModels<T extends { model_id: string; provider_created_at: string | null }>(provider: string, rows: T[]): T[] {
  if (!Object.hasOwn(PUBLIC_MODEL_NAMESPACES, provider)) {
    return [...rows].sort((a, b) => (b.provider_created_at ?? "").localeCompare(a.provider_created_at ?? "") ||
      a.model_id.localeCompare(b.model_id));
  }
  return rows.flatMap((row) => {
    const rank = modelRank(provider, row.model_id);
    return rank ? [{ row, rank }] : [];
  }).sort((a, b) =>
    b.rank[0] - a.rank[0] || b.rank[1] - a.rank[1] || b.rank[2] - a.rank[2] ||
    Number(a.row.model_id.includes("-preview")) - Number(b.row.model_id.includes("-preview")) ||
    (b.row.provider_created_at ?? "").localeCompare(a.row.provider_created_at ?? "") ||
    a.row.model_id.localeCompare(b.row.model_id),
  ).map(({ row }) => row);
}

function bestByFamily(provider: string, entries: RawModelEntry[]) {
  if (!Object.hasOwn(PUBLIC_MODEL_NAMESPACES, provider)) return [];
  const ranked = rankedModels(provider, entries.map(({ id, createdAt }) => ({ model_id: id, provider_created_at: createdAt })));
  return provider === "claude"
    ? ["fable", "opus", "sonnet"].flatMap((family) => ranked.find((row) => row.model_id.startsWith(`claude-${family}-`)) ?? [])
    : ranked.slice(0, 1);
}

function currentCatalog(store: StateStore, provider: string) {
  const rows = store.getModelCatalog(provider);
  const lastRefreshedAt = rows.reduce<string | null>((latest, row) =>
    latest === null || row.last_seen_at > latest ? row.last_seen_at : latest, null);
  return { lastRefreshedAt, rows: rows.filter((row) => row.last_seen_at === lastRefreshedAt) };
}

/**
 * The family a model belongs to: `fable`, `opus` or `sonnet` for Claude; one family ("") for a
 * provider whose models are ranked as a single line (Gemini, Codex). Null when the id is not one
 * Heimdall ranks (a lane label like `codex-1` counts as the provider's single family).
 */
export function modelFamily(provider: string, id: string | null | undefined): string | null {
  if (!Object.hasOwn(PUBLIC_MODEL_NAMESPACES, provider)) return null;
  if (provider !== "claude") return "";
  return /^claude-(fable|opus|sonnet)-/.exec(id ?? "")?.[1] ?? null;
}

function usableRanked(lane: Lane, store: StateStore, rows: ModelCatalogEntry[], now: Date): ModelCatalogEntry[] {
  if (!lane.credential) return [];
  return rankedModels(lane.provider, rows).filter(({ model_id }) => {
    const { enabled, available } = getModelUsability(lane, model_id, store, now);
    return enabled && available;
  });
}

/**
 * The newest usable model in the lane's own family. Tracking moves a lane to a newer version
 * (Opus 5.5 -> Opus 5.6), never to another family: Fable's allowance is smaller than Opus's, so
 * which work runs on Fable is a routing decision (PANT-1881), not something "newest" decides. A
 * provider Heimdall does not rank (OpenRouter: newest-dated is just whatever shipped last) is not
 * tracked at all.
 */
function bestLaneModel(lane: Lane, store: StateStore, rows: ModelCatalogEntry[], now: Date): string | null {
  const family = modelFamily(lane.provider, lane.model);
  if (family === null) return null;
  return usableRanked(lane, store, rows, now).find(({ model_id }) => modelFamily(lane.provider, model_id) === family)
    ?.model_id ?? null;
}

/** The newest usable model of each family on this lane, e.g. { fable, opus, sonnet }; { "": id } for one-line providers. */
function bestLaneModelsByFamily(lane: Lane, store: StateStore, rows: ModelCatalogEntry[], now: Date): Record<string, string> {
  const out: Record<string, string> = {};
  for (const { model_id } of usableRanked(lane, store, rows, now)) {
    const family = modelFamily(lane.provider, model_id);
    if (family !== null && !(family in out)) out[family] = model_id;
  }
  return out;
}

export function resolveLaneModel(lane: Lane, store: StateStore, now = new Date()): EffectiveModelResolution {
  if (process.env.HEIMDALL_MODEL_TRACKING === "best") {
    const best = bestLaneModel(lane, store, currentCatalog(store, lane.provider).rows, now);
    if (best) return { model: best, substituted: best !== lane.model };
  }
  return resolveEffectiveModel(store, lane.provider, lane.model);
}

export function getModelFreshness(store: StateStore, registry: LaneRegistry, now = new Date()) {
  const providers = [...new Set(registry.list().map((lane) => lane.provider))]
    .filter((provider) => Object.hasOwn(GATED_PROVIDER_LIST_FNS, provider));
  return {
    tracking: process.env.HEIMDALL_MODEL_TRACKING === "best" ? "best" : "configured",
    providers: providers.map((provider) => {
      const { lastRefreshedAt, rows } = currentCatalog(store, provider);
      return {
        provider,
        last_refreshed_at: lastRefreshedAt,
        best_model: rankedModels(provider, rows.filter((row) => row.enabled))[0]?.model_id ?? null,
        lanes: registry.list().filter((lane) => lane.provider === provider).map((lane) => ({
          lane_id: lane.lane_id,
          best_model: bestLaneModel(lane, store, rows, now),
          best_by_family: bestLaneModelsByFamily(lane, store, rows, now),
        })),
      };
    }),
  };
}
