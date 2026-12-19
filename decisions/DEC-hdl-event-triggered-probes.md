---
title: DEC-hdl-event-triggered-probes
parent: Decision Records
nav_order: 1
---

# DEC-hdl-event-triggered-probes

**Status:** Accepted (2026-12-08). Operator decision PANT-828 Q1, option C; implemented in PANT-2105.
**Relates to:** PANT-827 ("nothing polls": lane status changes are events, not a status-watcher `setInterval`), [`DEC-hdl-scheduler-backend.md`](DEC-hdl-scheduler-backend.md) (the `InProcessScheduler` cadence), [`DEC-hdl-reason-aware-recovery.md`](DEC-hdl-reason-aware-recovery.md) (reset_at and auth_failed backoff).

## Decision

Event triggers come first. The `InProcessScheduler` probe timers (~5 s while a lane is suspect, 5 min while it is healthy) stay, as a **declared backstop**. They are the one sanctioned exception to "nothing polls".

The operator's words (PANT-828, 2026-12-08): *"Event triggers first; the 5 s suspect / 5 min healthy probe timers stay as a declared backstop (providers can't push). Keeps the 10 s SLA."*

## Why the timers stay

Providers can't push their own health. No event arrives when Anthropic's rate limit lifts or a quota resets. Something has to look, and the SLA harness shows that a suspect lane checked less often than about every 5 s can miss the 2-tick corroboration window. Dropping the timers would trade away the 10 s SLA.

## Why events come first

When Heimdall has a signal that a lane may have changed, waiting for the next timer tick throws that signal away. Waiting can cost up to 5 s for a suspect lane and up to 5 min for a healthy one. Each of these signals now probes the affected lane at once, through `requestProbe()` in `src/core/probe-triggers.ts`, which calls `InProcessScheduler.probeNow()`:

| Signal | Emitted by | Behaviour |
|---|---|---|
| `route_outcome`: a reported route outcome (heimdall#96, PANT-826) | `onRouteOutcome` listener in `src/main.ts` | always probes |
| `status_push`: an external observer pushed a lane status, e.g. Pantheon's Multica quota-failure watcher (PANT-185) via `PATCH /lanes/:id` | `pushLaneStatus()` in `src/api/http-server.ts` | always probes |
| `dispatch_suspect`: a dispatch (`POST /route`, MCP route, CLI `route`) asked for a route while a lane was degraded / down / out_of_credit | `getScoredRoute()` in `src/core/route-selector.ts` | probes, throttled (below) |

`GET /available-route` is a read-only check, not a dispatch, so it does not trigger probes.

## Rules

- **An event probe never touches the backstop timer.** It doesn't re-arm the timer, doesn't count as a backoff tick, and doesn't reset the suspect-tick counter. The timer cadence, and with it the SLA guarantee, stays exactly what the SLA harness measures.
- **No overlapping probes.** If a refresh is already in flight when a `route_outcome` or `status_push` arrives, exactly one follow-up refresh is queued after it. Later events in the same window share that follow-up.
- **Dispatch probes are bounded.** A dispatch can arrive many times a second. A `dispatch_suspect` probe runs at most once per base interval (5 s) per lane, and timer refreshes count toward that limit. It is skipped while a refresh is in flight.
- **Dispatch respects deliberate deferrals.** When the scheduler is waiting on purpose, a dispatch does not probe: the `auth_failed` 5-minute backoff (only an operator fixing the credential helps) and a future `reset_at`, sensed or manual (DEC-hdl-reason-aware-recovery). Explicit signals (`route_outcome`, `status_push`) still probe, because they carry new information.
- In-process only. The CLI and MCP processes have no scheduler subscribed, so a trigger there does nothing.

## Alternatives considered

- **A. Keep the timers as the only mechanism.** Rejected: it ignores signals Heimdall already has.
- **B. Events only, remove the timers.** Rejected: providers can't push, so a lane would never be re-checked without traffic, and the 10 s SLA would be lost.
- **C. Events first, timers as a declared backstop.** Chosen.

## Verification

- `src/core/scheduler/in-process-scheduler.test.ts`: every event probes at once with no timer tick and the timer delays unchanged. Also covered: the queued follow-up, the dispatch throttle, and the auth_failed / reset_at deferrals.
- `src/main.test.ts`: `PATCH /lanes/:id` and a `POST /route` against a suspect lane each probe the lane within 1.5 s.
- `test/sla-harness/`: unchanged and still passing.
