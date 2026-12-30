// Routing policy only. Runtime lookup, consent and Multica levers belong to core-api.
import type { LaneStatusValue } from "./status-model.js";
import type { LaneLimit } from "./limits.js";

export type RunnerMode = "enabled" | "throttled" | "paused" | "archived";
export interface FailoverTarget { lane: string; model?: string }
export interface LaneRunnerPolicy {
  personal?: boolean;
  failover?: { to: FailoverTarget[]; return_home: boolean; return_after_ms?: number };
}
export interface DesiredRunnerState {
  runner_mode: RunnerMode;
  failover: FailoverTarget | null;
  return_home: boolean;
  reason: string;
  decided_at: string;
}
export interface PolicyInput {
  lane_id: string;
  provider: string;
  status: LaneStatusValue;
  manual_override?: "enabled" | "disabled" | null;
  override_until?: string | null;
  effective_enabled?: boolean;
  signal_state?: string;
  reason?: string | null;
  limits?: LaneLimit[];
}

function override(lane: PolicyInput, now: number) {
  if (lane.override_until && Date.parse(lane.override_until) <= now) return null;
  return lane.manual_override ?? null;
}

// Port of pantheon-v2 laneHeldOff: effective_enabled=false is a hold only
// while status is up (degraded lanes also report false, but must throttle).
export function laneHeldOff(lane: PolicyInput, now: number): boolean {
  if (override(lane, now) === "disabled") return true;
  if (lane.effective_enabled !== false || lane.status !== "up") return false;
  return !(lane.override_until && Date.parse(lane.override_until) <= now);
}

export function runnerMode(lane: PolicyInput, now: number): RunnerMode {
  if (laneHeldOff(lane, now)) return "paused";
  if (override(lane, now) === "enabled" || (lane.effective_enabled === true && lane.status !== "up")) return "enabled";
  // Per-model exhaustion must not archive runners that can use another model.
  if (lane.limits?.some((limit) => limit.scope === "account" && limit.state === "exhausted")) return "archived";
  switch (lane.status) {
    case "up": return "enabled";
    case "degraded": return "throttled";
    case "down": case "out_of_credit": return "archived";
  }
}

/** Records decisions and continuous fresh-up time. A restart starts the return
 * window again; it never guesses that a lane was healthy while offline. */
export class RunnerPolicy {
  private readonly upSince = new Map<string, number>();
  private readonly decisions = new Map<string, DesiredRunnerState>();

  decide(lanes: PolicyInput[], policies: Readonly<Record<string, LaneRunnerPolicy>>, now: Date): Map<string, DesiredRunnerState> {
    const ms = now.getTime();
    const modes = new Map(lanes.map((lane) => [lane.lane_id, runnerMode(lane, ms)]));
    const fresh = (lane: PolicyInput) => lane.signal_state === undefined || lane.signal_state === "fresh";
    const usable = (lane: PolicyInput) => modes.get(lane.lane_id) === "enabled" &&
      (override(lane, ms) === "enabled" || (lane.effective_enabled === true && lane.status !== "up") || fresh(lane));
    for (const lane of lanes) {
      if (lane.status === "up" && usable(lane) && fresh(lane)) {
        if (!this.upSince.has(lane.lane_id)) this.upSince.set(lane.lane_id, ms);
      } else this.upSince.delete(lane.lane_id);
    }
    const ids = new Set(lanes.map((lane) => lane.lane_id));
    for (const id of this.decisions.keys()) if (!ids.has(id)) { this.decisions.delete(id); this.upSince.delete(id); }
    for (const lane of lanes) {
      const policy = policies[lane.lane_id];
      const mode = modes.get(lane.lane_id)!;
      let failover: FailoverTarget | null = null;
      if (mode === "archived") {
        const targets: FailoverTarget[] = policy?.failover?.to ?? lanes
          .filter((target) => target.provider === lane.provider && !policies[target.lane_id]?.personal)
          .map((target) => ({ lane: target.lane_id }));
        for (const target of targets) {
          const candidate = lanes.find((item) => item.lane_id === target.lane && item.lane_id !== lane.lane_id);
          if (!candidate || !usable(candidate)) continue;
          failover = { ...target, ...(target.model === undefined && candidate.provider !== lane.provider ? { model: "" } : {}) };
          break;
        }
      }
      const since = this.upSince.get(lane.lane_id);
      const returnHome = policy?.failover?.return_home === true && since !== undefined &&
        ms - since >= (policy.failover.return_after_ms ?? 60_000);
      const reason = mode === "paused" ? "operator hold" :
        override(lane, ms) === "enabled" || (lane.effective_enabled === true && lane.status !== "up") ? "operator enabled" :
        lane.limits?.some((limit) => limit.scope === "account" && limit.state === "exhausted") ? "account limit exhausted" :
        lane.reason ?? `lane ${lane.status}`;
      const next = { runner_mode: mode, failover, return_home: returnHome,
        reason: failover ? `${reason}; failover to ${failover.lane}` : reason };
      const previous = this.decisions.get(lane.lane_id);
      const { decided_at: _at, ...old } = previous ?? { decided_at: "" };
      this.decisions.set(lane.lane_id, JSON.stringify(old) === JSON.stringify(next) ? previous! : { ...next, decided_at: now.toISOString() });
    }
    return new Map(this.decisions);
  }
}
