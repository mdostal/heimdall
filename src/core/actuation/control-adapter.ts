// Compatibility name for Heimdall's in-process decision recorder. It never
// actuates a runner; core-api consumes the published desired state.
import type { Lane } from "../lane-registry.js";
import type { LaneStatusValue } from "../status-model.js";
import { RunnerPolicy, type DesiredRunnerState } from "../runner-policy.js";

export interface ReconcileContext {
  reason: string | null;
  reset_at: string | null;
  manualOverride?: "enabled" | "disabled" | null;
}
export interface ControlAdapter {
  reconcile(lane: Lane, status: LaneStatusValue, context?: ReconcileContext): Promise<void>;
}
export class StubControlAdapter implements ControlAdapter {
  private readonly policy = new RunnerPolicy();
  private readonly recorded = new Map<string, DesiredRunnerState>();

  constructor(private readonly decide?: (lane: Lane) => DesiredRunnerState) {}

  async reconcile(lane: Lane, status: LaneStatusValue, context?: ReconcileContext): Promise<void> {
    const desired = this.decide?.(lane) ?? this.policy.decide([{
      lane_id: lane.lane_id, provider: lane.provider, status,
      manual_override: context?.manualOverride, reason: context?.reason,
    }], { [lane.lane_id]: lane }, new Date()).get(lane.lane_id)!;
    this.recorded.set(lane.lane_id, desired);
  }

  getRecordedDecisions(): ReadonlyMap<string, DesiredRunnerState> {
    return new Map(this.recorded);
  }
}
