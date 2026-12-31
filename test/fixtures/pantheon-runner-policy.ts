// Frozen parity oracle from mdostal/pantheon-v2 commit
// 1a35f427ecfda690e1819df9fe449fa24218fd69: core/runners/{mode,reconciler}.ts.
// Keep independent of the Heimdall implementation.
import type { PolicyInput, RunnerMode } from "../../src/core/runner-policy.js";
type LaneStatus = PolicyInput["status"];
export function laneOverride(lane: Pick<PolicyInput, "manual_override" | "override_until"> | undefined, nowMs: number): "enabled" | "disabled" | null {
  const value = lane?.manual_override;
  if (value !== "enabled" && value !== "disabled") return null;
  if (typeof lane?.override_until === "string") {
    const until = Date.parse(lane.override_until);
    if (!Number.isNaN(until) && until <= nowMs) return null;
  }
  return value;
}

/**
 * PANT-1277: hold the lane's runners off (dispatch pause, not archive).
 * `manual_override: disabled` that has not expired, or — when that field is absent —
 * `effective_enabled: false` while the probe still reads `up`. A missing `effective_enabled`
 * does not change today's path. A past `override_until` releases the hold even if Heimdall
 * has not cleared the flag yet.
 */
export function laneHeldOff(lane: Pick<PolicyInput, "manual_override" | "override_until" | "effective_enabled" | "status"> | undefined, nowMs: number): boolean {
  if (laneOverride(lane, nowMs) === "disabled") return true;
  if (!lane || lane.effective_enabled !== false || lane.status !== "up") return false;
  if (typeof lane.override_until === "string") {
    const until = Date.parse(lane.override_until);
    if (!Number.isNaN(until) && until <= nowMs) return false;
  }
  return true;
}

/** Forced on: explicit enabled override, or `effective_enabled` while the probe is not up. */
export function laneForcedOn(lane: Pick<PolicyInput, "manual_override" | "override_until" | "effective_enabled" | "status"> | undefined, nowMs: number): boolean {
  if (laneOverride(lane, nowMs) === "enabled") return true;
  if (laneHeldOff(lane, nowMs)) return false;
  return lane?.effective_enabled === true && lane.status !== "up";
}


export function desiredRunnerMode(status: LaneStatus): RunnerMode {
  switch (status) {
    case "degraded":
      return "throttled";
    case "down":
    case "out_of_credit":
      return "archived";
    case "up":
      return "enabled";
  }
}
