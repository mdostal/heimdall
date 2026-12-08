// PANT-2107 (PANT-828 Q4, option A): headroom inferred from the limits the
// provider reports, with the manual value as the fallback.
//
// Headroom is the scoring input for "remaining token budget". Until now an
// operator set it by hand (POST /lanes/:id/headroom) or it came from
// HEIMDALL_LANE_<N>_HEADROOM / the 10000 default. Since heimdall#142 the
// provider's own limits are recorded per lane (src/core/limits.ts), each
// with `used_percent` and `resets_at` when the provider said them.
//
// Rules:
// - The configured headroom (manual value if set, else the declared or
//   default value) is the lane's full budget. The inferred headroom scales
//   it by the share the provider says is left on the tightest live limit:
//   `configured * (100 - used_percent) / 100`.
// - Only numbers the provider reported count. A limit with no
//   `used_percent` adds nothing, unless the provider said it is exhausted,
//   which means nothing is left (0%).
// - A limit whose `resets_at` has passed is ignored: its usage belongs to a
//   window that is over.
// - Limits that apply to the lane: account-wide ones, and model-scoped ones
//   for the lane's configured model. A per-model cap on another model the
//   account serves does not shrink the lane's budget (heimdall#142: "Fable
//   is out, Opus is fine").
// - With no limit left that reports usage, the configured value is in
//   effect. Heimdall never estimates a number the provider did not report.

import type { Lane } from "./lane-registry.js";
import type { LaneLimit } from "./limits.js";

/** Which value route scoring uses: the inferred one, the operator's manual one, or the declared/default one. */
export type HeadroomSource = "inferred" | "manual" | "default";

export interface LaneHeadroom {
  /** What scoring uses. */
  effective_headroom: number;
  headroom_source: HeadroomSource;
  /** Derived from reported limits; null when no live limit reports usage. */
  inferred_headroom: number | null;
  /** Operator's manual value; null when unset. */
  manual_headroom: number | null;
  /** The budget the inference scales: manual if set, else declared/default. */
  configured_headroom: number;
  /** The limit that set the inferred value; null when nothing was inferred. */
  inferred_from: { kind: string; used_percent: number; resets_at: string | null } | null;
}

function appliesToLane(limit: LaneLimit, laneModel: string): boolean {
  return limit.scope === "account" || limit.model === null || limit.model === laneModel;
}

function isExpired(limit: LaneLimit, now: Date): boolean {
  if (limit.resets_at === null) return false;
  const resetMs = Date.parse(limit.resets_at);
  return !Number.isNaN(resetMs) && resetMs <= now.getTime();
}

/** The used share the provider reported for a live limit, or null when it reported none. */
function reportedUsedPercent(limit: LaneLimit): number | null {
  if (limit.state === "exhausted") return 100;
  if (limit.used_percent === null || !Number.isFinite(limit.used_percent)) return null;
  return Math.min(100, Math.max(0, limit.used_percent));
}

/**
 * The tightest live limit with reported usage for `laneModel`, or null.
 * Ties go to the limit listed first (limits are read ordered by kind).
 */
export function tightestReportedLimit(
  limits: readonly LaneLimit[],
  laneModel: string,
  now: Date,
): { limit: LaneLimit; used_percent: number } | null {
  let tightest: { limit: LaneLimit; used_percent: number } | null = null;
  for (const limit of limits) {
    if (!appliesToLane(limit, laneModel) || isExpired(limit, now)) continue;
    const used = reportedUsedPercent(limit);
    if (used === null) continue;
    if (tightest === null || used > tightest.used_percent) tightest = { limit, used_percent: used };
  }
  return tightest;
}

export function resolveLaneHeadroom(input: {
  model: string;
  declared_headroom: number;
  manual_headroom: number | null;
  limits: readonly LaneLimit[];
  now: Date;
}): LaneHeadroom {
  const configured = input.manual_headroom ?? input.declared_headroom;
  const fallbackSource: HeadroomSource = input.manual_headroom === null ? "default" : "manual";
  const tightest = tightestReportedLimit(input.limits, input.model, input.now);
  if (tightest === null) {
    return {
      effective_headroom: configured,
      headroom_source: fallbackSource,
      inferred_headroom: null,
      manual_headroom: input.manual_headroom,
      configured_headroom: configured,
      inferred_from: null,
    };
  }
  const inferred = (configured * (100 - tightest.used_percent)) / 100;
  return {
    effective_headroom: inferred,
    headroom_source: "inferred",
    inferred_headroom: inferred,
    manual_headroom: input.manual_headroom,
    configured_headroom: configured,
    inferred_from: {
      kind: tightest.limit.kind,
      used_percent: tightest.used_percent,
      resets_at: tightest.limit.resets_at,
    },
  };
}

/** Store-facing reader: what GET /lanes, GET /status and ScoredStrategy all use. */
export interface HeadroomStore {
  getManualHeadroom(laneId: string): number | null;
  getLimits(laneId: string, now?: Date): LaneLimit[];
}

export function getLaneHeadroom(
  lane: Pick<Lane, "lane_id" | "model" | "headroom">,
  store: HeadroomStore,
  now: Date = new Date(),
  limits?: readonly LaneLimit[],
): LaneHeadroom {
  return resolveLaneHeadroom({
    model: lane.model,
    declared_headroom: lane.headroom,
    manual_headroom: store.getManualHeadroom(lane.lane_id),
    limits: limits ?? store.getLimits(lane.lane_id, now),
    now,
  });
}
