---
title: Worker Fleet
nav_order: 15
---

# Worker Fleet

Heimdall knows the lanes (provider × account). The fleet adds where the work runs: every
*worker* is one runtime on one machine, bound to a lane, with a capacity and the agents it
serves. Heimdall is then the single answer to "which worker can take a task now", "how many
workers may this machine run" and "why not".

Heimdall decides and reports. It never starts or stops a process and never calls Multica
([role and actuation](heimdall-role-and-actuation.md)). Two clients apply its decisions:

- the **machine guard** on a shared machine posts its signals and applies the level it gets back;
- the **dispatcher** (Pantheon's autopilot) asks for an available worker before it assigns.

## Declaring the fleet

Point `HEIMDALL_FLEET_FILE` at a YAML or JSON file, or put the same structure in
`HEIMDALL_FLEET_JSON` (entries there replace the file's entry with the same id). No secrets go
in this file: a worker names its lane, and the lane holds the credential reference.

```yaml
machines:
  - machine: host-a
    label: operator@host-a          # no policy: always on at its workers' capacity
  - machine: host-b
    label: operator@host-b
    priority_user: host-b            # whose work comes first on this machine
    policy:
      max_level: 8                 # most concurrent tasks Heimdall will allow
      quiet_minutes: 5             # quiet this long before any work starts
      stop:                        # stop now, running work included
        mem_pressure_at_least: 2
        free_mem_pct_below: 20
      busy:                        # no new work; stop once idle
        free_mem_pct_below: 35
        priority_cpu_pct_above: 500
        load1_above: 10
workers:
  - worker_id: host-b-claude
    machine: host-b
    lane_id: claude@demo-work
    runtime: claude
    runtime_id: f8737250-9bab-44cf-84ee-ca5a89ae4cd9   # Multica runtime, for online/offline
    account: demo-work
    capacity: 4
    agents:
      - { name: pantheon-build-host-b, role: builder, boards: [PANT] }
      - { name: flayr-build-host-b, role: builder, boards: [FFE] }
  - worker_id: host-b-grok
    machine: host-b
    lane_id: grok
    runtime: opencode
    model: xai/grok-5              # optional pin; otherwise the routed or the lane's model
    capacity: 4
    agents: [pantheon-build-host-b-grok]
```

Policy fields: `max_level` (required), `step` (how much the level rises at a time, default
`max_level`), `step_seconds` (default 60), `quiet_minutes` (default 5), `report_stale_seconds`
(default 180), and the `stop` and `busy` thresholds, each optional. Agent `role` is `builder`
(default), `reviewer` or `other`; an agent with no `boards` serves every board.

A worker's `fallback_lanes` (optional, a list of lane ids) are the lanes that can pay for it when
`lane_id` can't, in order. Heimdall then reports the first of them that is up as the worker's lane,
so the worker keeps getting work, and goes back to `lane_id` when that lane recovers. Set it only
for a worker whose CLI asks `POST /route` with `credential_for` before each run (see
[api-reference.md](api-reference.md)); on any other worker the run would still use the lane that is
down. `GET /fleet/available` marks such a worker `per_run_lane: true`: a limit one of its runs hit says
nothing about the next run's lane, so a dispatcher follows Heimdall's answer instead of holding the agent.

A worker can also be registered at runtime with `POST /fleet/workers` (persisted in the state
DB). A declared worker wins over a registered one with the same id. An entry Heimdall can't use
is dropped and listed under `config_errors` on `GET /fleet`. A machine whose `policy` is invalid
is dropped with its workers, so a typo never leaves a shared machine always on.

## How the level is decided

For a machine with a policy, each guard report is judged in this order:

1. **stop** (memory pressure or free memory past the `stop` thresholds): level 0, action `stop`.
2. **busy** (a `busy` threshold crossed, the guard said `busy: true`, or a signal the policy needs
   is missing): level 0, action `drain`. Running tasks finish; nothing new starts.
3. **quiet**: after `quiet_minutes` without stop or busy, the level rises by `step` every
   `step_seconds` up to `max_level` (action `wait`, then `run`).

No report, or a report older than `report_stale_seconds`, is level 0: a machine Heimdall can't
see gets no work. The level is handed to the machine's workers in declared order, up to each
one's capacity, skipping a worker whose lane is not `up` or is disabled, so its share goes to the
next worker. A machine without a policy is always on at its workers' capacity.

Lane health comes from the lane, so one `out_of_credit` lane takes its workers out on every
machine at once, and each of them shows the lane's reset time (`reset_at`, or the operator's
`POST /lanes/:id/reset-at`).

## The guard's report

```bash
curl -X POST -H "X-Pantheon-Operator-Token: $PANTHEON_OPERATOR_TOKEN" http://localhost:4870/fleet/machines/host-b/report \
  -H 'Content-Type: application/json' \
  -d '{"signals":{"free_mem_pct":41,"mem_pressure":1,"priority_cpu_pct":120,"load1":3.2},
       "workers":{"host-b-claude":{"running":2,"online":true}},"reporter":"host-b-guard"}'
```

`flayr_cpu_pct` is accepted as another name for `priority_cpu_pct`. The answer is the decision:

```json
{ "machine": "host-b", "level": 8, "max_level": 8, "action": "run", "reason": "quiet for 5 min",
  "workers": [ { "worker_id": "host-b-claude", "enabled": true, "cap": 4, "reason": null },
               { "worker_id": "host-b-grok", "enabled": true, "cap": 4, "reason": null } ] }
```

The guard applies `level` as the runtime's concurrency (0 = stop the daemon when idle, `stop` =
stop it now). It should keep its own hard-stop rule and its local off switch, and fall back to
its local rules when Heimdall can't be reached: the guard may always do less than Heimdall
allows, never more.

A dispatcher that knows what each worker is running can post just
`{"workers":{"<id>":<running>}}` for any machine, so the fleet view shows running counts.
Worker entries merge field by field with what the guard said. On a machine with a policy, a
report without `signals` is counts only: it never moves the level and never makes the guard's
last report look fresh.

## Asking for a worker

```bash
curl 'http://localhost:4870/fleet/available?board=PANT&role=builder&task-type=build'
```

Returns `candidates` (workers with room, best first; each with its `agents`, `free`, `lane_id`,
`provider`, `model`), `pick` (the first one, or `null`) and `unavailable_agents` (agents that
must not be given work now, each with its `role`, the reason and `hold`: `true` when the worker is healthy
and only has no room now (its machine's level, or it is full), so its work stays where it is;
`false` when the worker itself is out (lane down or out of credit, switched off, runtime
offline), so a dispatcher may move its work to another worker). With `task-type` (and optional `work-class`)
the order and each worker's model follow the route selector, so the active routing strategy
(for example `scored`) decides which provider and model the task gets. Without it, candidates
keep the declared order. `routing` reports the verdict and lane order that were used.

## Switching things off

```bash
curl -X POST -H "X-Pantheon-Operator-Token: $PANTHEON_OPERATOR_TOKEN" http://localhost:4870/fleet/machines/host-b/override \
  -H 'Content-Type: application/json' -d '{"state":"off","reason":"host-b is rendering all week"}'
curl -X POST -H "X-Pantheon-Operator-Token: $PANTHEON_OPERATOR_TOKEN" http://localhost:4870/fleet/workers/host-b-grok/override \
  -H 'Content-Type: application/json' -d '{"state":"auto"}'
```

`off` holds a machine or one worker at 0 until `auto`. `auto` never lifts a machine past what
its guard's signals allow. To take a provider out everywhere, override the lane instead
([lane management](lane-management.md#manual-overrides)).

## Seeing the fleet

`GET /fleet`, the `fleet` section of `GET /status`, `heimdall status --format table` and the
dashboard's Worker fleet panel show, per machine: level, action and reason, the last signals and
whether the report is stale; and per worker: lane, provider, account, runtime, model, lane
status, running / allowed now / capacity, the reset time, and why it is unavailable.
