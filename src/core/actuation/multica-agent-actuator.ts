// PANT-4999: the Multica implementation of LaneActuator. A Multica agent is
// moved to a lane by setting the env that lane needs (e.g. CLAUDE_CONFIG_DIR).
// Heimdall only reports that env (DEC-hdl-multica-disable-contract): Pantheon
// core-api reads GET /agent-failover and applies it with
// PUT /api/agents/{id}/env. So apply() here logs the transition and writes
// nothing to Multica.
import type { LaneActuator, LaneSwitch } from "./lane-actuator.js";

export class MulticaAgentActuator implements LaneActuator {
  readonly kind = "multica-agent";

  constructor(
    private readonly laneEnv: Record<string, Record<string, string>> = {},
    private readonly log: (line: string) => void = (line) => console.log(line),
  ) {}

  binding(laneId: string): Record<string, string> {
    return this.laneEnv[laneId] ?? {};
  }

  apply(change: LaneSwitch): void {
    // The first decision for an agent is where it already is; only moves are logged.
    if (change.from === null || change.to === null || change.from === change.to) return;
    const label = change.consumer_name ?? change.consumer_id;
    this.log(
      change.to !== change.preferred
        ? `agent-failover: ${label} ${change.from} -> ${change.to} (${change.reason})`
        : `agent-failover: ${label} back to preferred lane ${change.to} (was ${change.from})`,
    );
  }
}
