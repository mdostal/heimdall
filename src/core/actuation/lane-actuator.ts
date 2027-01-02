// PANT-4999. The acting side of a lane switch, behind one interface. The
// decision (lane-choice.ts) knows nothing about who carries it out; an
// actuator does. MulticaAgentActuator is one implementation; a host that
// runs no Multica supplies its own, or uses RecordingLaneActuator.
import { chooseLane, type ChooseLaneInput, type LaneChoice } from "../lane-choice.js";

export interface LaneSwitch {
  /** Whatever runs on a lane: an agent, a worker, a session. */
  consumer_id: string;
  consumer_name: string | null;
  /** The consumer's first-choice lane. */
  preferred: string | null;
  /** The lane it was on; null on the first decision. */
  from: string | null;
  /** The lane it should be on; null when it must wait. */
  to: string | null;
  /** When `to` is null: when to try again; null when nothing comes back by itself. */
  wait_until: string | null;
  reason: string;
}

export interface LaneActuator {
  readonly kind: string;
  /** What a consumer is given to run on laneId (e.g. env vars). Paths and names only, never secrets. */
  binding(laneId: string): Record<string, string>;
  /** Carry out a change of lane. */
  apply(change: LaneSwitch): void | Promise<void>;
}

/** The neutral actuator: records each switch and hands out configured bindings. Nothing else is touched. */
export class RecordingLaneActuator implements LaneActuator {
  readonly kind = "recording";
  readonly applied: LaneSwitch[] = [];

  constructor(private readonly bindings: Record<string, Record<string, string>> = {}) {}

  binding(laneId: string): Record<string, string> {
    return { ...(this.bindings[laneId] ?? {}) };
  }

  apply(change: LaneSwitch): void {
    this.applied.push(change);
  }
}

export interface LaneConsumer {
  id: string;
  name?: string | null;
  /** Preferred lane first, then fallbacks in order. */
  lanes: string[];
}

export type SwitchState = Omit<ChooseLaneInput, "lanes"> & {
  /** Per lane: false when the lane can't take work for reasons other than usage. Absent means available. */
  available?: Record<string, boolean>;
};

/**
 * Keeps each consumer on the lane chooseLane picks, and tells the actuator
 * whenever that changes: a drain moves it off, a reset moves it back.
 */
export class LaneSwitcher {
  private readonly current = new Map<string, LaneChoice>();

  constructor(private readonly consumers: LaneConsumer[], private readonly actuator: LaneActuator) {}

  async step(state: SwitchState): Promise<Map<string, LaneChoice>> {
    const result = new Map<string, LaneChoice>();
    for (const consumer of this.consumers) {
      const choice = chooseLane({
        ...state,
        lanes: consumer.lanes.map((lane_id) => ({ lane_id, available: state.available?.[lane_id] ?? true })),
      });
      const previous = this.current.get(consumer.id);
      if (!previous || previous.lane_id !== choice.lane_id || previous.wait_until !== choice.wait_until) {
        await this.actuator.apply({
          consumer_id: consumer.id,
          consumer_name: consumer.name ?? null,
          preferred: consumer.lanes[0] ?? null,
          from: previous?.lane_id ?? null,
          to: choice.lane_id,
          wait_until: choice.wait_until,
          reason: choice.reason,
        });
      }
      this.current.set(consumer.id, choice);
      result.set(consumer.id, choice);
    }
    return result;
  }

  /** The lane a consumer is on now; null while it waits or before the first step. */
  laneOf(consumerId: string): string | null {
    return this.current.get(consumerId)?.lane_id ?? null;
  }
}
