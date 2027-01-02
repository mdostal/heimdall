// PANT-4999. Which lane to use, as a plain function: no store, no registry,
// no runtime. Give it the lanes in preference order, what each has used and
// the limits, and it answers with a lane or with when to try again.
//
// A lane is drained while any of its usage windows is at or over its limit
// and that window has not reset yet. Once the window's reset time passes the
// lane is restored by itself: the answer is recomputed from the inputs on
// every call, so restoring needs no extra state.

export interface ChoiceLane {
  lane_id: string;
  /** False when the lane can't take work for reasons other than usage (down, disabled, not eligible). Default true. */
  available?: boolean;
}

export interface UsageWindow {
  /** e.g. "five_hour", "weekly_all_models". Only used in the reason. */
  kind?: string;
  /** 0..100; null or absent when unknown. An unknown window never drains a lane. */
  used_percent?: number | null;
  /** ISO time the window resets; null or absent when unknown. */
  resets_at?: string | null;
}

export interface LaneLimits {
  /** Drain at or above this percent used. Default 100. */
  max_used_percent?: number;
}

export interface ChooseLaneInput {
  lanes: ChoiceLane[];
  /** Usage windows per lane id. */
  usage?: Record<string, UsageWindow[]>;
  /** `default` applies to every lane without its own entry. */
  limits?: { default?: LaneLimits; lanes?: Record<string, LaneLimits> };
  now?: Date;
}

export interface LaneChoice {
  /** The lane to use; null when none can take work now. */
  lane_id: string | null;
  /** When lane_id is null: the earliest time a drained lane comes back; null when no lane is coming back by itself. */
  wait_until: string | null;
  /** Lanes drained by usage right now, with the time each comes back. */
  drained: { lane_id: string; until: string; kind: string | null }[];
  reason: string;
}

function drainedUntil(windows: UsageWindow[], limit: number, now: number): { until: number; kind: string | null } | null {
  let worst: { until: number; kind: string | null } | null = null;
  for (const window of windows) {
    const reset = window.resets_at ? Date.parse(window.resets_at) : NaN;
    if (typeof window.used_percent !== "number" || window.used_percent < limit) continue;
    // A window with no known reset can't be waited out; one already past its reset is a new window.
    if (!Number.isFinite(reset) || reset <= now) continue;
    if (!worst || reset > worst.until) worst = { until: reset, kind: window.kind ?? null };
  }
  return worst;
}

export function chooseLane(input: ChooseLaneInput): LaneChoice {
  const now = (input.now ?? new Date()).getTime();
  const drained: LaneChoice["drained"] = [];
  let chosen: string | null = null;
  for (const lane of input.lanes) {
    const limit = input.limits?.lanes?.[lane.lane_id]?.max_used_percent ?? input.limits?.default?.max_used_percent ?? 100;
    const hold = drainedUntil(input.usage?.[lane.lane_id] ?? [], limit, now);
    if (hold) {
      drained.push({ lane_id: lane.lane_id, until: new Date(hold.until).toISOString(), kind: hold.kind });
      continue;
    }
    if (chosen === null && lane.available !== false) chosen = lane.lane_id;
  }
  if (chosen !== null) {
    const first = input.lanes[0]?.lane_id;
    return { lane_id: chosen, wait_until: null, drained, reason: chosen === first ? "first lane is usable" : `${first} is not usable` };
  }
  // Only a drained lane that is otherwise available comes back by itself.
  const returning = drained.filter((d) => input.lanes.find((l) => l.lane_id === d.lane_id)?.available !== false);
  const next = returning.map((d) => d.until).sort()[0] ?? null;
  return {
    lane_id: null,
    wait_until: next,
    drained,
    reason: next ? "every usable lane is at its limit" : "no lane is available",
  };
}
