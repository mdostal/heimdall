// Event-triggered probes (PANT-2105, PANT-828 Q1 option C;
// docs/decisions/DEC-hdl-event-triggered-probes.md).
//
// Event signals come first: whenever something tells Heimdall a lane may have
// changed, the lane is probed at once instead of at its scheduler's next tick.
// The InProcessScheduler timers (~5s while suspect, 5 min while healthy) stay
// on only as the declared backstop, because providers cannot push their own
// health.
//
// The signals:
//   - route_outcome:    a reported route outcome (POST /route/:id/outcome,
//                       heimdall#96 / PANT-826).
//   - status_push:      an external observer pushed a lane status
//                       (PATCH /lanes/:id, Pantheon's Multica quota-failure
//                       watcher, PANT-185).
//   - chat_failure:     a chat request (POST /v1/chat/completions, PANT-3819)
//                       failed on the lane before its answer started.
//   - dispatch_suspect: a dispatch asked for a route while the lane was
//                       suspect (degraded / down / out_of_credit).
//
// A tiny module-level listener set, like route-selector's onRouteOutcome():
// the emitters (route-selector, http-server) are module functions, and
// composeService() in main.ts is the only subscriber, handing each request to
// that lane's InProcessScheduler.probeNow(). In-process only: the CLI and MCP
// processes have no subscriber, so a request there is a no-op.

export type ProbeTriggerReason = "route_outcome" | "status_push" | "dispatch_suspect" | "chat_failure";

export interface ProbeTriggerEvent {
  laneId: string;
  reason: ProbeTriggerReason;
}

export type ProbeTriggerListener = (event: ProbeTriggerEvent) => void;

const listeners = new Set<ProbeTriggerListener>();

/** Subscribe; returns the matching unsubscribe function. */
export function onProbeTrigger(listener: ProbeTriggerListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Ask for an immediate probe of one lane. A throwing listener never fails the caller. */
export function requestProbe(laneId: string, reason: ProbeTriggerReason): void {
  for (const listener of [...listeners]) {
    try {
      listener({ laneId, reason });
    } catch (err) {
      console.error(`[probe-triggers] listener failed for lane ${laneId} (${reason}):`, err);
    }
  }
}
