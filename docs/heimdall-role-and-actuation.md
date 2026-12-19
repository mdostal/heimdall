---
title: Role & Actuation
nav_order: 10
---

# Heimdall — role + actuation

What Heimdall decides, and who acts on it. Decision of record:
[`DEC-hdl-control-plane`](decisions/DEC-hdl-control-plane.md) (2026-12-19),
which supersedes the pure-sensor contract in
[`DEC-hdl-multica-disable-contract`](decisions/DEC-hdl-multica-disable-contract.md)
and keeps the policy role from
[`DEC-hdl-role-actuation`](decisions/DEC-hdl-role-actuation.md).

## Heimdall decides, core-api actuates, Auriga dispatches

| Role | Owner | Does |
|---|---|---|
| Policy | **Heimdall** | Senses lane health and limits, and decides which lanes (provider x account x model) may take work, the desired runner state per lane, failover targets, and the per-task route verdict. |
| Actuation | **Pantheon core-api** (`core-runners`) | Reads Heimdall's decisions from `GET /lanes` and applies them to Multica with the lever Multica really has. Holds the Multica PAT. |
| Dispatch | **Auriga** | Decides what runs and on which agent, asking Heimdall for a route verdict through core-api's facade. |

Heimdall never runs work, never replaces Multica's dispatch, and never calls
Multica or holds its credentials.

## Why the actuator is not Heimdall

Heimdall used to call Multica itself (`MulticaControlAdapter`, setting
`max_concurrent_tasks: 0`). Multica rejects 0, a concurrency of 1 still
claims new work, and archive cancels in-flight tasks, so there was no working
lever (heimdall#83). Pantheon's core-api now owns the levers:

- `paused`: `POST /agents/:id/pause`. No new work, in-flight work finishes.
- `throttled`: concurrency at Multica's floor of 1. Still takes work.
- `archived`: stops dispatch and cancels in-flight work. Only for a lane
  Heimdall marks `archived`.
- Failover: rebind a runner to another runtime, optionally with a different
  model.

## Contract

`GET /lanes` is the channel. Today it reports `status`, `reason`, `reset_at`,
`manual_override`, `override_until`, `effective_enabled` and
`multica_agent_ids`, and core-api still derives the runner state from those
itself (`core/runners/mode.ts`, `lane-policy.ts` in pantheon-v2). The next
step is a per-lane `desired` block (`runner_mode`, `failover`, `reason`,
`decided_at`) that core-api applies as given. The migration steps are in the
decision record.

## Two kinds of consumer

- **Persistent substrates** (Multica): agents live in the substrate, so a
  lane decision turns into runner state. core-api actuates it.
- **Ephemeral consumers** (agent harnesses over MCP, HTTP callers): they spin
  up their own agents, so they ask Heimdall which lane to use
  (`GET /available-route`, `POST /route`, `heimdall.lanes.list`) and route
  themselves.

Same sense and policy core for both.

## Pipeline

```
scheduler tick / event → refresh(lane) → status + limits → lane policy → GET /lanes
                                                                      ↓
                                              core-api reconciler → Multica lever
```

Heimdall's in-process `ControlAdapter` (every lane on `StubControlAdapter`
today) is where the lane decision is recorded; it does not call any
substrate.
