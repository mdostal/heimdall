---
title: DEC-hdl-control-plane
parent: Decision Records
nav_order: 1
---

# DEC-hdl-control-plane

**Status:** Accepted (2026-12-19)
**Supersedes:** [`DEC-hdl-multica-disable-contract.md`](DEC-hdl-multica-disable-contract.md) (the "Heimdall is a pure sensor, Pantheon decides and acts" contract). Its findings about Multica's API stay true and are still the reference for lever mechanics.
**Related:** [`heimdall#132`](https://github.com/mdostal/heimdall/issues/132) (route verdicts, Auriga boundary), [`heimdall#141`](https://github.com/mdostal/heimdall/issues/141) and [`heimdall#142`](https://github.com/mdostal/heimdall/issues/142) (failover and limits), [`heimdall#176`](https://github.com/mdostal/heimdall/issues/176), [`pantheon-v2#994`](https://github.com/mdostal/pantheon-v2/issues/994).
**Trigger:** [`heimdall#125`](https://github.com/mdostal/heimdall/issues/125) (PANT-2960). The intended design is that Heimdall controls which provider routes Pantheon uses, but the code and docs describe it as a sensor.

## Decision

Heimdall is Pantheon's **routing control plane**. It owns route **policy**.
Pantheon's core-api is the **actuator**: it applies Heimdall's decisions to
the execution substrate (Multica today). Auriga stays the **dispatcher**.

| Role | Owner | Owns | Never does |
|---|---|---|---|
| Policy | **Heimdall** | Which lanes (provider x account x model) may take work now, the desired runner state per lane, failover targets and return-home, per-model availability and tier, the per-task route verdict (`route \| queue \| downgrade \| no_route`, #132). Inputs: sensed health, limits (#142), operator overrides (#126), policy config. | Hold Multica credentials or call Multica. |
| Actuation | **Pantheon core-api** (the `core-runners` role: `core/runners/reconciler.ts`, `RunnerControlAdapter`, `MulticaControlAdapter`) | The lever: which Multica call implements a desired state (pause, throttle, archive, runtime rebind, model or env swap), idempotent retry, drain tracking, the Multica PAT. | Decide on its own that a lane should be on, off or failed over. |
| Dispatch | **Auriga** (via the core-api route facade) | What runs, in what order, on which agent; asks Heimdall for a verdict once per dispatch (#132). | Talk to Heimdall or Multica directly. |

In one line: **Heimdall decides, core-api actuates, Auriga dispatches.**

## Why

- The operator's intent is that Heimdall controls which provider routes
  Pantheon uses. The pure-sensor contract left that control nowhere in
  particular: policy grew in core-api's reconciler instead
  (`core/runners/mode.ts` status-to-mode mapping, `lane-policy.ts` failover
  allow-lists in `pantheon.lane-runners.yaml`, `LANE_FAILOVER_MODE`), while
  Heimdall separately grew policy of its own (`manual_override`,
  `override_until`, `effective_enabled`, routing strategy, route verdicts,
  premium alerts). Two policy owners means two places that can disagree
  about whether a lane is usable.
- Heimdall already has the inputs a policy needs: health, limits, reset
  times, operator overrides, tiers. core-api has the opposite: the
  credential and the knowledge of what each Multica lever really does.
- The retired direct actuation (`DEC-hdl-multica-disable-contract`) failed
  because of the lever, not because of who decided. Keeping the lever in
  core-api and moving the decision to Heimdall keeps what that record got
  right.

## The contract

Heimdall **publishes** its decisions; core-api **applies** them. Heimdall
never calls core-api to actuate, and core-api never rewrites a decision.

- `GET /lanes` stays the channel (core-api already polls it). Each lane row
  gains a `desired` block, the policy output, separate from the observed
  status:
  - `runner_mode`: `enabled | throttled | paused | archived`, the same
    substrate-neutral vocabulary as Pantheon's `RunnerMode`.
  - `failover`: the lane (and optional model) this lane's runners should
    run on while it is unusable, or `null`. `return_home` when the home
    lane is usable again.
  - `reason` and `decided_at`, so every actuation can be traced to the
    decision that caused it.
- The existing fields (`status`, `manual_override`, `override_until`,
  `effective_enabled`, `multica_agent_ids`) stay. `desired` is computed
  from them, so an old reader keeps working.
- Per-task routing is unchanged in shape: `POST /route` verdicts reach
  Auriga through core-api's facade with no policy added in the facade
  (#140).

### What core-api keeps

The actuator is not a dumb pipe. It keeps decisions that are about the
lever, not about the route:

- Lever choice and safety: mapping `paused` to Multica's pause endpoint,
  never using `archive` for a state Heimdall did not ask to be `archived`,
  draining, idempotent retries, runtime rebind mechanics.
- Spend and consent gates the operator owns: approval before a rebind onto
  another account (`LANE_FAILOVER_MODE=approval`), personal accounts as
  opt-in targets, and never switching on paid credits or raising a spend
  cap (#142). A gate can delay or refuse a decision; it never substitutes a
  different one.
- Holding the last applied state when Heimdall is unreachable. No new
  decision means no change, not a guess.

### What Heimdall's own adapters become

Heimdall's in-process `ControlAdapter` path (`src/main.ts`, every lane on
`StubControlAdapter`) is no longer "actuation that was never wired". Under
this decision it is where a lane's decision is recorded. The follow-up
replaces the stub's "would disable" log with computing and storing the
lane's `desired` block. Heimdall still gets no Multica credentials and no
`MulticaControlAdapter`; that stays retired.

## Migration

Until Heimdall publishes `desired`, core-api's reconciler keeps its current
logic. Once a lane row carries `desired`, core-api applies it for that lane
and its own policy for that lane is a fallback only.

1. Heimdall publishes `desired` per lane on `GET /lanes`, computed from the
   policy that today lives in `core/runners/mode.ts` and `lane-policy.ts`,
   with the failover allow-lists moved into Heimdall's lane config.
2. core-api applies `desired` when present and logs when its fallback
   would have decided differently, so the two can be compared on live data.
3. Once they agree, core-api's own `desiredRunnerMode()` and
   `failoverCandidates()` are deleted and the lane-runner file keeps only
   the runner and runtime mapping.

Tracked in [`heimdall#176`](https://github.com/mdostal/heimdall/issues/176)
(step 1) and [`pantheon-v2#994`](https://github.com/mdostal/pantheon-v2/issues/994)
(steps 2 and 3).

## Consequences

- Any doc or comment that says "Heimdall stays a pure sensor" or "Pantheon
  is the only thing that decides" is wrong as of this record. Heimdall's
  docs and pantheon-v2's compose and env comments were updated with it.
- Policy changes (when a lane is off, where it fails over, which tier serves
  which work) are Heimdall changes. Lever changes (how Multica is told) are
  pantheon-v2 changes.
- Heimdall's own Multica actuation stays retired. `MULTICA_*` variables on
  Heimdall's service remain inert.
- `DEC-hdl-role-actuation`'s "Heimdall is the gateway that decides" framing
  is right again, but its mechanism (Heimdall calling Multica) is not.
