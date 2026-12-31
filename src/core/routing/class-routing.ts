// heimdall#136 (PANT-4625): route contract v2. This is where routing applies
// the class and priority policy that heimdall#135 resolves (class-policy.ts).
//
// getScoredRoute() runs this after every other gate (credentials, status,
// excluded_lanes, heimdall#142's level gate, complexity routing) and after the
// request's `candidate_lanes` have narrowed the candidates. It runs before the
// scoring strategy. It decides which tier the request is served at and
// returns one of four verdicts:
//
//   route      a lane at or above the preferred tier is usable (for a
//              free-form class: the cheapest tier at or above the floor);
//   downgrade  nothing at the preferred tier is usable, and the class or
//              priority rule allows a step down that stays at or above the floor;
//   queue      nothing usable at or above the floor (or the rule says wait).
//              Carries retry_after;
//   no_route   the request's own candidate_lanes leave no lane that serves the
//              floor, so waiting can't help. Without candidate_lanes a class
//              whose floor no registered lane meets still queues (founder
//              rule: queue, never undercut); alert_after is what surfaces it.
//
// The founder rule of 2026-11-08 (heimdall#132/#136): a work class has a hard
// capability floor. Nothing is served below it; Heimdall queues instead.
// Headroom is read only from observed limit events, never estimated.
//
// Pure: the caller hands in lanes with their tiers already resolved.

import { compareTiers, type ResolvedClassPolicy, type PremiumReservePolicy, type Tier } from "./class-policy.js";

/** How long a caller should wait before asking again when no observed reset is known. */
export const QUEUE_POLL_INTERVAL_MS = 5 * 60_000;

export interface TieredLane<L> {
  lane: L;
  lane_id: string;
  tier: Tier;
}

export type ClassVerdict = "route" | "downgrade" | "queue" | "no_route";

/** Where retry_after came from. */
export type RetryAfterSource = "observed_reset" | "max_wait" | "poll_interval";

export interface ClassRoutingInput<L> {
  rule: ResolvedClassPolicy;
  /** Lanes every other gate passed, after candidate_lanes. */
  candidates: readonly TieredLane<L>[];
  /** Every lane this request could ever be served by (registered, in candidate_lanes when sent, not excluded or turned off), routable or not. */
  inScope: readonly TieredLane<L>[];
  /** True when the request sent candidate_lanes: only then can a floor nothing in scope meets be a no_route. */
  scopeFromRequest?: boolean;
  /** The earliest observed time a lane in scope that isn't a candidate could become usable; null when none was reported. */
  observedResetAt: (laneId: string) => string | null;
  /** The level gate's earliest reset, when level routing queued too. */
  levelResetsAt?: string | null;
  /** The highest observed used_percent across a lane's limits; null when none was reported. */
  observedUsedPercent: (laneId: string) => number | null;
  premiumReserve: PremiumReservePolicy;
  queuedSince?: string;
  now: Date;
}

export interface ClassRoutingOutcome<L> {
  verdict: ClassVerdict;
  /** The lanes the scoring strategy picks among; empty on a queue or no_route. */
  candidates: L[];
  /** The tier the candidates were taken at; null on a queue or no_route. */
  tier_target: Tier | null;
  downgrade_reason: string | null;
  /** ISO; set on a queue only. */
  retry_after: string | null;
  retry_after_source: RetryAfterSource | null;
}

/**
 * heimdall#136: settles how heimdall#135's work_class_tiers and heimdall#142's
 * work_classes levels combine. Both floors apply and the stricter one wins.
 * The levels floor is the lowest level the class allows. A downgrade that
 * would land below the raised floor becomes a queue.
 */
export function raiseFloor(rule: ResolvedClassPolicy, levelFloor: Tier | null): ResolvedClassPolicy {
  if (levelFloor === null || compareTiers(levelFloor, rule.tier_floor) <= 0) return rule;
  const floor = levelFloor;
  const prefer = compareTiers(rule.tier_prefer, floor) < 0 ? floor : rule.tier_prefer;
  const downgradeFits = rule.downgrade_to !== null && compareTiers(rule.downgrade_to, floor) >= 0 && compareTiers(rule.downgrade_to, prefer) < 0;
  const onUnavailable = rule.on_unavailable !== "queue" && downgradeFits ? rule.on_unavailable : "queue";
  return {
    ...rule,
    tier_floor: floor,
    tier_prefer: prefer,
    on_unavailable: onUnavailable,
    downgrade_to: onUnavailable === "queue" ? null : rule.downgrade_to,
    free_form: floor === "premium" ? false : rule.free_form,
  };
}

const atOrAbove = (tier: Tier, min: Tier): boolean => compareTiers(tier, min) >= 0;

/** Whole hours when exact, else whole minutes (rounded down), else seconds. */
function formatMs(ms: number): string {
  if (ms >= 3_600_000 && ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  if (ms >= 60_000) return `${Math.floor(ms / 60_000)}m`;
  return `${Math.round(ms / 1000)}s`;
}

export function applyClassRouting<L>(input: ClassRoutingInput<L>): ClassRoutingOutcome<L> {
  const { rule, now } = input;
  const nowMs = now.getTime();

  const routeAt = (verdict: "route" | "downgrade", lanes: readonly TieredLane<L>[], tier: Tier, reason: string | null): ClassRoutingOutcome<L> => ({
    verdict,
    candidates: lanes.map((entry) => entry.lane),
    tier_target: tier,
    downgrade_reason: reason,
    retry_after: null,
    retry_after_source: null,
  });

  /** A queue with the earliest observed reset of a lane at or above `tier`, or the downgrade deadline, or the poll interval. */
  const queue = (tier: Tier, deadline: number | null = null): ClassRoutingOutcome<L> => {
    if (input.scopeFromRequest && !input.inScope.some((entry) => atOrAbove(entry.tier, rule.tier_floor))) {
      return { verdict: "no_route", candidates: [], tier_target: null, downgrade_reason: null, retry_after: null, retry_after_source: null };
    }
    let best: number | null = null;
    const note = (at: string | null | undefined): void => {
      const ms = at ? Date.parse(at) : NaN;
      if (Number.isFinite(ms) && ms > nowMs && (best === null || ms < best)) best = ms;
    };
    note(input.levelResetsAt);
    for (const entry of input.inScope) if (atOrAbove(entry.tier, tier)) note(input.observedResetAt(entry.lane_id));
    let source: RetryAfterSource = "observed_reset";
    if (deadline !== null && deadline > nowMs && (best === null || deadline < best)) {
      best = deadline;
      source = "max_wait";
    }
    if (best === null) {
      best = nowMs + QUEUE_POLL_INTERVAL_MS;
      source = "poll_interval";
    }
    return { verdict: "queue", candidates: [], tier_target: null, downgrade_reason: null, retry_after: new Date(best).toISOString(), retry_after_source: source };
  };

  const eligible = input.candidates.filter((entry) => atOrAbove(entry.tier, rule.tier_floor));

  if (rule.free_form) {
    // The cheapest healthy tier at or above the floor. Premium only when the
    // policy lets free-form work use it, and only while the lane's observed
    // usage leaves the reserved share of headroom untouched.
    const reserveCeiling = (1 - input.premiumReserve.headroom_fraction) * 100;
    const usable = eligible.filter((entry) => {
      if (entry.tier !== "premium") return true;
      if (!input.premiumReserve.free_form_may_use_premium) return false;
      const used = input.observedUsedPercent(entry.lane_id);
      return used === null || used < reserveCeiling;
    });
    if (usable.length === 0) return queue(rule.tier_floor);
    const cheapest = usable.reduce<Tier>((min, entry) => (compareTiers(entry.tier, min) < 0 ? entry.tier : min), "premium");
    return routeAt("route", usable.filter((entry) => entry.tier === cheapest), cheapest, null);
  }

  const preferred = eligible.filter((entry) => atOrAbove(entry.tier, rule.tier_prefer));
  if (preferred.length > 0) return routeAt("route", preferred, rule.tier_prefer, null);

  if (rule.on_unavailable === "queue" || rule.downgrade_to === null) return queue(rule.tier_prefer);

  let deadline: number | null = null;
  let waited = "";
  if (rule.on_unavailable === "downgrade_after") {
    const since = input.queuedSince !== undefined ? Date.parse(input.queuedSince) : nowMs;
    const waitedMs = Math.max(0, nowMs - since);
    const maxWait = rule.max_wait ?? 0;
    if (waitedMs < maxWait) return queue(rule.tier_prefer, since + maxWait);
    waited = ` after waiting ${formatMs(waitedMs)} (max_wait ${formatMs(maxWait)})`;
    deadline = since + maxWait;
  }

  // Never below the floor: downgrade_to already sits at or above it.
  const lower = eligible.filter((entry) => atOrAbove(entry.tier, rule.downgrade_to!));
  if (lower.length === 0) return queue(rule.downgrade_to, deadline);
  const reason =
    `no ${rule.tier_prefer} lane usable; downgraded to ${rule.downgrade_to}${waited} ` +
    `by the ${rule.work_class ?? "default"} ${rule.on_unavailable} rule (floor ${rule.tier_floor})`;
  return routeAt("downgrade", lower, rule.downgrade_to, reason);
}
