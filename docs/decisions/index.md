---
title: Decision Records
nav_order: 14
has_children: true
---

# Decision Records

Architecture Decision Records (ADRs) for Heimdall. Each record captures a key design choice, the alternatives considered, and the rationale.

| Record | Summary |
|---|---|
| [DEC-hdl-429-corroboration](DEC-hdl-429-corroboration.md) | Corroboration policy for Claude 429 errors |
| [DEC-hdl-event-triggered-probes](DEC-hdl-event-triggered-probes.md) | Event-triggered probes first; probe timers as the declared backstop to "nothing polls" |
| [DEC-hdl-control-plane](DEC-hdl-control-plane.md) | Heimdall owns route policy, Pantheon core-api actuates, Auriga dispatches |
| [DEC-hdl-local-build-verification](DEC-hdl-local-build-verification.md) | Local build verification approach |
| [DEC-hdl-multica-disable-contract](DEC-hdl-multica-disable-contract.md) | Superseded by DEC-hdl-control-plane. Why Heimdall no longer calls Multica directly |
| [DEC-hdl-portunus-deferral](DEC-hdl-portunus-deferral.md) | Portunus (secrets) deferral decision |
| [DEC-hdl-reason-aware-recovery](DEC-hdl-reason-aware-recovery.md) | Reason-aware recovery and reset_at |
| [DEC-hdl-role-actuation](DEC-hdl-role-actuation.md) | Heimdall's original sensor + actuator design (mechanism retired) |
| [DEC-hdl-scheduler-backend](DEC-hdl-scheduler-backend.md) | Scheduler backend selection |
| [DEC-hdl-usage-headroom-routing](DEC-hdl-usage-headroom-routing.md) | Proposed (PANT-4922). Usage history, headroom chart and headroom-aware routing across all bound lanes |
| [client-checkin-out](client-checkin-out.md) | Client check-in/check-out pattern |
