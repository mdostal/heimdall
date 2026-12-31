// Shared routing-strategy contract (hdl-rs-02, widened in hdl-rr-02). Each
// strategy picks (or declines to pick) one lane from an already-filtered
// candidate list — candidacy filtering (credential resolved, override-aware
// sensed status; see route-selector.ts's getAvailableRoute) is a single
// shared concern upstream of every strategy, not duplicated inside each one.
//
// hdl-rr-02: widened from selectRoute(taskType, candidates): Lane | null to
// selectRoute(ctx): RouteSelectionResult so a scored strategy can access
// StateStore (to write a decision ledger) and return optional rationale/
// decision-id/experiment-arm/ranked-candidates detail — without forcing
// priority/round-robin/off to know that concept exists. `detail` is always
// absent for those three; only `scored` populates it. This is the one seam a
// future strategy needs, and the only one — no other context/result change
// should be required to add another strategy later.

import type { Lane } from "../lane-registry.js";
import type { TaskType } from "../task-type.js";
import type { StateStore } from "../state-store.js";

export interface RouteSelectionContext {
  readonly taskType: TaskType;
  readonly candidates: readonly Lane[];
  readonly store: StateStore;
  /** hdl-rr-03 — only the scored strategy's experiment-arm assignment reads
   * this; every other strategy ignores it. GET /available-route has no
   * concept of a task id, so it's left undefined there — the scored
   * strategy falls back to a fresh random id per call (documented: it means
   * experiment bucketing isn't sticky for /available-route callers, only
   * for POST /route callers who supply one). */
  readonly taskId?: string;
  /** heimdall#123 — lanes that were otherwise eligible but were withheld
   * from `candidates` by the policy's excluded_lanes. Already removed
   * upstream; only the scored strategy reads it, to record the withholding
   * in its rationale and ledger. */
  readonly excludedLanes?: readonly string[];
  /** heimdall#142 slice 3 — the level gate `candidates` were filtered by,
   * when the policy configures levels. Already applied upstream; only the
   * scored strategy reads it, for its rationale and ledger. */
  readonly levelGate?: {
    readonly work_class: string;
    readonly allowed_levels: readonly string[];
    readonly floor: boolean;
    readonly resets_at: string | null;
  };
  /** heimdall#142 slice 3 — lanes the level gate withheld, and why. */
  readonly levelWithheld?: ReadonlyArray<{ readonly lane_id: string; readonly reason: string }>;
  /** heimdall#142 slice 4 — candidates that route a model other than their
   * preferred one, and the limit (or toggle) that caused it. Already decided
   * upstream; only the scored strategy reads it, for its rationale and ledger. */
  readonly modelSwaps?: ReadonlyArray<{
    readonly lane_id: string;
    readonly preferred_model: string;
    readonly model: string;
    readonly cause: string;
    readonly preferred_available_at: string | null;
  }>;
  /** PANT-2956 — true when the level gate or complexity routing left no
   * candidate, so an empty result is a queue rather than a no_route. Only the
   * scored strategy reads it, for its ledger row. */
  readonly queued?: boolean;
  /** PANT-4768 — true when the policy's credential_order already picked the one
   * candidate, so headroom_floor must not drop it. Only the scored strategy reads it. */
  readonly ignoreHeadroomFloor?: boolean;
}

export interface RouteSelectionDetail {
  rationale?: string;
  decisionId?: string;
  experimentArm?: string;
  rankedCandidates?: ReadonlyArray<{ laneId: string; score: number }>;
  policyVersion?: string;
  excludedLanes?: readonly string[];
}

export interface RouteSelectionResult {
  readonly lane: Lane | null;
  readonly detail?: RouteSelectionDetail;
}

export interface RoutingStrategy {
  readonly name: string;
  selectRoute(ctx: RouteSelectionContext): RouteSelectionResult;
}
