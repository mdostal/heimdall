// PANT-1880: keep the catalog current and say which model is the best one.
//
// Three parts, all config-driven:
// - pickBestModel: the best enabled model of a provider, by family order
//   (claude: fable, opus, sonnet), then version, then release date.
// - vendor feed: the public OpenRouter model list, used for two gaps. A
//   subscription login cannot list Anthropic's models, so the Claude catalog
//   is filled from the feed; and Gemini's own list carries no dates, so its
//   dates come from the feed.
// - the daily refresh job and the GET /models/freshness report.
//
// Tracking (HEIMDALL_MODEL_TRACKING=best) makes a lane route on the best
// model instead of its declared one. It is off unless set, and applies only
// to HEIMDALL_MODEL_TRACKING_PROVIDERS (default claude,gemini): for those two
// the catalog ids are the ids the lane's own CLI accepts. A Codex login does
// not accept every OpenAI API model, so codex is left to its CLI default.

import type { Lane, LaneRegistry } from "./lane-registry.js";
import type { ModelCatalogEntry, StateStore } from "./state-store.js";
import type { RawModelEntry } from "./signal-sources/model-list/claude.js";
import { getModelUsability } from "./lane-models.js";

export const DEFAULT_MODEL_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;
const MIN_MODEL_REFRESH_INTERVAL_MS = 60 * 1000;
const DEFAULT_TRACKING_PROVIDERS = ["claude", "gemini"];
const VENDOR_FEED_URL = "https://openrouter.ai/api/v1/models";

type Env = Record<string, string | undefined>;

// ---- configuration -----------------------------------------------------------------------------

export type ModelTracking = "off" | "best";

export function resolveModelTracking(env: Env = process.env): ModelTracking {
  return (env.HEIMDALL_MODEL_TRACKING ?? "").trim().toLowerCase() === "best" ? "best" : "off";
}

function list(raw: string | undefined): string[] | null {
  if (raw === undefined) return null;
  return raw.split(",").map((item) => item.trim().toLowerCase()).filter(Boolean);
}

export function trackedProviders(env: Env = process.env): Set<string> {
  if (resolveModelTracking(env) === "off") return new Set();
  return new Set(list(env.HEIMDALL_MODEL_TRACKING_PROVIDERS) ?? DEFAULT_TRACKING_PROVIDERS);
}

/** HEIMDALL_MODEL_REFRESH_INTERVAL_MS: default 24 h, 0 turns the job off, anything else at least a minute. */
export function resolveModelRefreshIntervalMs(env: Env = process.env): number {
  const raw = env.HEIMDALL_MODEL_REFRESH_INTERVAL_MS;
  if (raw === undefined || raw.trim() === "") return DEFAULT_MODEL_REFRESH_INTERVAL_MS;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    console.warn(`[model-freshness] HEIMDALL_MODEL_REFRESH_INTERVAL_MS="${raw}" is not a number of milliseconds; using 24 h`);
    return DEFAULT_MODEL_REFRESH_INTERVAL_MS;
  }
  return value === 0 ? 0 : Math.max(value, MIN_MODEL_REFRESH_INTERVAL_MS);
}

// ---- the best model ----------------------------------------------------------------------------

export interface BestModelPolicy {
  /** A model the operator named (HEIMDALL_BEST_MODEL_<PROVIDER>); it wins while it is enabled and usable. */
  pin: string | null;
  /** Family names, best first (HEIMDALL_MODEL_PREFER_<PROVIDER>). Empty = no family order. */
  prefer: string[];
  /** Only ids of this shape are the provider's general models (Google's list also carries gemma, lyria...). */
  include: RegExp;
  /** Ids that are never the best model: small, single-purpose or moving-alias variants. */
  exclude: RegExp;
}

// A word of the id, so "mini" does not match "gemini".
const NEVER_BEST = /(?:^|[-_.\/])(?:flash|lite|mini|nano|haiku|image|tts|audio|live|embedding|transcribe|computer-use|robotics|omni|customtools|preview|latest|banana|research)(?:$|[-_.\/\d])|:/;

const DEFAULT_PREFER: Record<string, string[]> = {
  claude: ["fable", "opus", "sonnet"],
};

const DEFAULT_INCLUDE: Record<string, RegExp> = {
  claude: /^claude-/,
  gemini: /^gemini-\d/,
};

const envKey = (provider: string): string => provider.toUpperCase().replace(/[^A-Z0-9]/g, "_");

export function bestModelPolicy(provider: string, env: Env = process.env): BestModelPolicy {
  return {
    pin: env[`HEIMDALL_BEST_MODEL_${envKey(provider)}`]?.trim() || null,
    prefer: list(env[`HEIMDALL_MODEL_PREFER_${envKey(provider)}`]) ?? DEFAULT_PREFER[provider] ?? [],
    include: DEFAULT_INCLUDE[provider] ?? /./,
    exclude: NEVER_BEST,
  };
}

/** The version in an id: `claude-fable-5-2` -> [5, 2], `gemini-4-neon` -> [4]. A date stamp (8 digits) is not a version. */
export function modelVersion(modelId: string): number[] {
  return modelId
    .split(/[^0-9.]+/)
    .flatMap((part) => part.split("."))
    .filter((part) => part !== "" && part.length < 8)
    .map(Number);
}

function compareVersions(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export interface BestModelOptions {
  env?: Env;
  /** False for a model that cannot be used right now (a spent limit, a lane toggle). Default: every model is usable. */
  usable?: (modelId: string) => boolean;
}

/** Newest version first, then newest release. Null when the top two cannot be told apart. */
function rank(candidates: ModelCatalogEntry[]): ModelCatalogEntry[] | null {
  const ranked = [...candidates].sort((a, b) =>
    compareVersions(modelVersion(b.model_id), modelVersion(a.model_id)) ||
    (b.provider_created_at ?? "").localeCompare(a.provider_created_at ?? ""));
  const [first, second] = ranked;
  const tied = second !== undefined &&
    compareVersions(modelVersion(first.model_id), modelVersion(second.model_id)) === 0 &&
    (first.provider_created_at ?? "") === (second.provider_created_at ?? "");
  return tied ? null : ranked;
}

/**
 * The best enabled model in a provider's catalog that is usable now.
 *
 * With a family order (claude: fable, opus, sonnet) each family offers only
 * its newest model: when that one is not usable the next family is tried, not
 * an older model of the same family, because a spent Fable limit covers every
 * Fable. Without a family order it is the newest usable general model.
 *
 * Null means "no opinion" and the caller keeps what it had: nothing is left
 * after the exclusions, or two models share a version and have no release
 * date to tell them apart.
 */
export function pickBestModel(provider: string, catalog: ModelCatalogEntry[], options: BestModelOptions = {}): ModelCatalogEntry | null {
  const policy = bestModelPolicy(provider, options.env);
  const usable = options.usable ?? (() => true);
  const enabled = catalog.filter((entry) => entry.enabled);
  if (policy.pin) {
    const pinned = enabled.find((entry) => entry.model_id === policy.pin);
    if (pinned && usable(pinned.model_id)) return pinned;
  }
  const candidates = enabled.filter((entry) => policy.include.test(entry.model_id) && !policy.exclude.test(entry.model_id));
  const families = policy.prefer
    .map((family) => candidates.filter((entry) => entry.model_id.toLowerCase().includes(family)))
    .filter((family) => family.length > 0);
  if (families.length > 0) {
    for (const family of families) {
      const newest = rank(family)?.[0];
      if (newest && usable(newest.model_id)) return newest;
    }
    return null;
  }
  return rank(candidates)?.find((entry) => usable(entry.model_id)) ?? null;
}

/**
 * The newest enabled model of each family in the provider's family order
 * (claude: { fable, opus, sonnet }), ignoring limits. Empty for a provider
 * with no family order. A caller that has chosen a family (an agent pinned to
 * Opus) uses this to stay on that family's newest model.
 */
export function bestModelByFamily(provider: string, catalog: ModelCatalogEntry[], env: Env = process.env): Record<string, string> {
  const policy = bestModelPolicy(provider, env);
  const candidates = catalog.filter((entry) => entry.enabled && policy.include.test(entry.model_id) && !policy.exclude.test(entry.model_id));
  const result: Record<string, string> = {};
  for (const family of policy.prefer) {
    const newest = rank(candidates.filter((entry) => entry.model_id.toLowerCase().includes(family)))?.[0];
    if (newest) result[family] = newest.model_id;
  }
  return result;
}

/** The best model of a tracked provider that `lane` can use now, or null (not tracked, or no clear answer). */
export function trackedModel(store: StateStore, lane: Lane, env: Env = process.env, now: Date = new Date()): string | null {
  if (!trackedProviders(env).has(lane.provider)) return null;
  const best = pickBestModel(lane.provider, store.getModelCatalog(lane.provider), {
    env,
    usable: (modelId) => getModelUsability(lane, modelId, store, now).available,
  });
  return best?.model_id ?? null;
}

// ---- vendor feed -------------------------------------------------------------------------------

/** Provider -> its prefix in the feed, and how a feed id becomes the provider's own id. */
const VENDOR_FEED: Record<string, { prefix: string; keep: RegExp; toId: (id: string) => string }> = {
  // Anthropic's own ids use dashes where the feed uses dots (claude-fable-5.2 -> claude-fable-5-2).
  claude: { prefix: "anthropic/", keep: /^claude-/, toId: (id) => id.replace(/\./g, "-") },
  gemini: { prefix: "google/", keep: /^gemini-/, toId: (id) => id },
};

/** Providers whose whole catalog may come from the feed when their own list is unreachable. */
const FEED_FILLS_CATALOG = new Set(["claude"]);

export const feedFillsCatalog = (provider: string): boolean => FEED_FILLS_CATALOG.has(provider);

export const hasVendorFeed = (provider: string): boolean => provider in VENDOR_FEED;

/** The feed's entries for one provider, under the provider's own ids. Variants (`:batch`) are dropped. */
export function vendorFeedEntries(provider: string, feed: RawModelEntry[]): RawModelEntry[] {
  const vendor = VENDOR_FEED[provider];
  if (!vendor) return [];
  return feed.flatMap((entry) => {
    if (!entry.id.startsWith(vendor.prefix) || entry.id.includes(":")) return [];
    const id = entry.id.slice(vendor.prefix.length);
    return vendor.keep.test(id) ? [{ id: vendor.toId(id), createdAt: entry.createdAt }] : [];
  });
}

/** Fills in release dates the provider's own list does not carry. */
export function withFeedDates(provider: string, entries: RawModelEntry[], feed: RawModelEntry[]): RawModelEntry[] {
  const dates = new Map(vendorFeedEntries(provider, feed).map((entry) => [entry.id, entry.createdAt]));
  return entries.map((entry) => (entry.createdAt === null && dates.get(entry.id) ? { ...entry, createdAt: dates.get(entry.id)! } : entry));
}

/** The public model list, no credential. Never throws: [] when it cannot be read. */
export async function fetchVendorFeed(fetchImpl: typeof fetch = fetch): Promise<RawModelEntry[]> {
  try {
    const response = await fetchImpl(VENDOR_FEED_URL, { method: "GET" });
    if (!response.ok) return [];
    const body = await response.json() as { data?: unknown };
    if (!Array.isArray(body?.data)) return [];
    return body.data.flatMap((entry: unknown) => {
      if (!entry || typeof entry !== "object" || !("id" in entry) || typeof entry.id !== "string") return [];
      const created = "created" in entry && typeof entry.created === "number" ? new Date(entry.created * 1000) : null;
      return [{ id: entry.id, createdAt: created && Number.isFinite(created.getTime()) ? created.toISOString() : null }];
    });
  } catch {
    return [];
  }
}

// ---- report ------------------------------------------------------------------------------------

export interface ModelRefreshRecord {
  at: string;
  ok: boolean;
  providers_refreshed: string[];
  models_seen: number;
  error: string | null;
}

/** What the last refresh did (the job's or POST /models/refresh's). GET /models/freshness reads it. */
export class ModelRefreshState {
  last: ModelRefreshRecord | null = null;
  intervalMs = 0;

  record(result: { providersRefreshed: string[]; modelsSeen: number } | { error: string }, at: Date = new Date()): void {
    this.last = "error" in result
      ? { at: at.toISOString(), ok: false, providers_refreshed: [], models_seen: 0, error: result.error }
      : { at: at.toISOString(), ok: true, providers_refreshed: result.providersRefreshed, models_seen: result.modelsSeen, error: null };
  }

  nextAt(): string | null {
    if (!this.last || this.intervalMs <= 0) return null;
    return new Date(Date.parse(this.last.at) + this.intervalMs).toISOString();
  }
}

export interface LaneFreshness {
  lane_id: string;
  provider: string;
  declared_model: string;
  /** The best model for the lane's provider that the lane can use now; null when the catalog gives no clear answer. */
  best_model: string | null;
  /** The provider's best model ignoring limits (what the lane returns to once a limit resets). */
  best_model_ignoring_limits: string | null;
  /** The newest model of each family (claude: fable, opus, sonnet), ignoring limits; {} when the provider has no families. */
  best_by_family: Record<string, string>;
  /** True when routing uses best_model for this lane (tracking is on for its provider). */
  tracked: boolean;
  /** The model a route to this lane names now. */
  effective_model: string;
  /** When the provider's catalog was last read from the provider or the feed; null if never. */
  catalog_seen_at: string | null;
}

export interface ModelFreshnessReport {
  tracking: ModelTracking;
  tracked_providers: string[];
  refresh_interval_ms: number;
  last_refresh: ModelRefreshRecord | null;
  next_refresh_at: string | null;
  lanes: LaneFreshness[];
}

export function getModelFreshness(
  registry: LaneRegistry,
  store: StateStore,
  state: ModelRefreshState,
  env: Env = process.env,
  now: Date = new Date(),
): ModelFreshnessReport {
  const tracked = trackedProviders(env);
  const lanes = registry.list().map((lane): LaneFreshness => {
    const catalog = store.getModelCatalog(lane.provider);
    const best = pickBestModel(lane.provider, catalog, {
      env,
      usable: (modelId) => getModelUsability(lane, modelId, store, now).available,
    })?.model_id ?? null;
    const isTracked = tracked.has(lane.provider) && best !== null;
    return {
      lane_id: lane.lane_id,
      provider: lane.provider,
      declared_model: lane.model,
      best_model: best,
      best_model_ignoring_limits: pickBestModel(lane.provider, catalog, { env })?.model_id ?? null,
      best_by_family: bestModelByFamily(lane.provider, catalog, env),
      tracked: isTracked,
      effective_model: isTracked ? best : lane.model,
      catalog_seen_at: catalog.reduce<string | null>((latest, entry) => (latest === null || entry.last_seen_at > latest ? entry.last_seen_at : latest), null),
    };
  });
  return {
    tracking: resolveModelTracking(env),
    tracked_providers: [...tracked].sort(),
    refresh_interval_ms: state.intervalMs,
    last_refresh: state.last,
    next_refresh_at: state.nextAt(),
    lanes,
  };
}

/** The process's refresh record. main.ts starts the job on it; the HTTP server reads and writes it. */
export const modelRefreshState = new ModelRefreshState();

// ---- the daily job -----------------------------------------------------------------------------

export interface RunningModelRefresh {
  stop(): void;
  /** Resolves when the refresh that is running now (if any) has finished. For tests. */
  idle(): Promise<void>;
}

/**
 * Refreshes the catalog once at start and then every `intervalMs`. A refresh
 * that fails is recorded and logged; the next tick runs as normal.
 */
export function startModelRefreshJob(
  refresh: () => Promise<{ providersRefreshed: string[]; modelsSeen: number }>,
  state: ModelRefreshState,
  options: { intervalMs: number; now?: () => Date },
): RunningModelRefresh {
  const now = options.now ?? (() => new Date());
  state.intervalMs = options.intervalMs;
  let running: Promise<void> = Promise.resolve();
  const run = (): void => {
    running = running.then(async () => {
      try {
        const result = await refresh();
        state.record(result, now());
        console.log(`[model-freshness] catalog refreshed: ${result.modelsSeen} models from ${result.providersRefreshed.join(", ") || "no provider"}`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        state.record({ error: message }, now());
        console.error("[model-freshness] catalog refresh failed:", message);
      }
    });
  };
  if (options.intervalMs <= 0) return { stop: () => undefined, idle: () => running };
  run();
  const timer = setInterval(run, options.intervalMs);
  timer.unref?.();
  return { stop: () => clearInterval(timer), idle: () => running };
}
