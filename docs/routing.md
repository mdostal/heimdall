---
title: Routing Strategies
nav_order: 5
---

# Routing Strategies
{: .no_toc }

<details open markdown="block">
  <summary>Table of contents</summary>
  {: .text-delta }
1. TOC
{:toc}
</details>

## Overview

Heimdall uses a *pluggable strategy* to select which lane to route a task to. The strategy is applied only over the healthy lanes (those with `status: "up"` or `"degraded"` when no `up` lanes remain). Unhealthy lanes (`down`, `out_of_credit`) are never candidates.

## Built-in strategies

### `scored`

The scored strategy gives each candidate lane a score and picks the highest one
that is at or above the headroom floor. The score
(`src/core/routing/scorer.ts`) adds up three factors:

- **Provider weight.** `task_type_weights[<task_type>][<provider>]` from
  `config/routing-policy.yaml`, or `0` when the policy doesn't list that
  provider. Weights are keyed by provider family, so two lanes of the same
  provider always get the same weight.
- **Headroom-floor penalty.** `-50` when the lane's effective headroom is
  below `headroom_floor`. A lane below the floor is also never chosen, even
  if it ranks first. Above the floor, more headroom doesn't raise the score.
  See [Headroom: inferred, manual, default](#headroom-inferred-manual-default).
- **Cost-preference nudge.** This applies only when the lane has a
  `cost_tier`. With `cost_preference: economy` a `high` lane gets `-20`. With
  `cost_preference: quality` a `low` lane gets `-10`. `balanced` (the shipped
  value) changes nothing.

Equal scores are ordered by lane id. Each candidate's factors show up in the
rationale (`task_type_weight(claude)=100, headroom_penalty(...)`,
`cost_tier_penalty(high)=-20`).

The score doesn't use error rates, past outcomes or the caller's
`estimated_cost`. When `experiments.enabled` is true in the policy, the
decision gets an experiment arm, a deterministic split keyed on `task_id`.
The arm is recorded and returned, but it doesn't change which lane is chosen.
It is off in the shipped policy.

Every scored decision is recorded in the outcome ledger. Callers can report
how a route went via `POST /route/:decisionId/outcome`. The outcome is stored
on the decision's ledger row, and it doesn't feed back into the score.

### `priority` (default)

The active strategy when none has been set. Routes to the lowest-numbered priority value among healthy lanes. Ties are broken by lane declaration order. Configure per-lane priority with `HEIMDALL_LANE_<N>_PRIORITY`.

### `round-robin`

Cycles through healthy lanes in declaration order. Simple and stateless.

### `off`

Disables strategy routing. `GET /available-route` returns no lane. `POST /route` isn't affected, because it always uses the scored strategy (see [Requesting a route](#requesting-a-route)). Useful for maintenance windows.


## Headroom: inferred, manual, default

PANT-2107 (PANT-828 Q4). The headroom the scored strategy uses is the lane's **effective headroom**:

1. **Inferred**, when the provider reported usage on any live account-wide limit (`five_hour`, `weekly_all_models`, `credits`, `spend_cap`; see `limits` on `GET /lanes`). Heimdall takes the tightest one, the highest `used_percent`, and scales the configured budget by the share left: `configured_headroom × (100 − used_percent) / 100`. A limit the provider reported as `exhausted` counts as 100% used.
2. **Manual**, the operator's value from `POST /lanes/:id/headroom` or the dashboard, when no live limit reports usage.
3. **Default**, `HEIMDALL_LANE_<N>_HEADROOM` or `10000`, when there is neither.

`configured_headroom` is the manual value when set, else the default. It is the lane's full budget, and the inferred value scales it.

Rules:

- Heimdall never estimates. A limit with `used_percent: null` adds nothing (unless it is `exhausted`), and if nothing is left, the manual or default value is used.
- Once a limit's `resets_at` passes, its usage is ignored: that window is over.
- Per-model caps (`weekly_model:<id>`) don't change lane headroom. Model swap handles them (see [Model swap](#model-swap-within-an-account-heimdall142-slice-4)). Counting them here would push the whole lane under the floor when it only needs to switch models.

Example: configured 4000, `weekly_all_models` 25% used (resets tomorrow), `five_hour` with no percent. Effective headroom is 3000, source `inferred`.

`GET /lanes` reports `effective_headroom`, `headroom_source` (`inferred` | `manual` | `default`), `inferred_headroom` (null when nothing was inferred), `manual_headroom`, `configured_headroom` and `headroom_inferred_from` (`{kind, used_percent, resets_at}` or null). `GET /status` carries the same object per account as `headroom`, and `heimdall status` prints a `headroom:` line. The dashboard's Headroom column shows the effective value with its source badge, and the inferred and manual values under it.

## Viewing and changing strategy

```bash
# Current strategy
curl http://localhost:4870/routing-strategy
# {"strategy":"priority","available":["scored","priority","round-robin","off"]}

# Switch strategy
curl -X POST -H "X-Pantheon-Operator-Token: $PANTHEON_OPERATOR_TOKEN" http://localhost:4870/routing-strategy \
  -H 'Content-Type: application/json' \
  -d '{"strategy":"priority"}'
```

## Routing policy

The routing policy controls which health states are eligible for routing:

```bash
curl http://localhost:4870/routing-policy
```

By default, only `up` lanes are candidates. When no `up` lanes exist, `degraded` lanes are used as fallback.

### Excluding a lane

`task_type_weights` are keyed by provider family, so two lanes of the same
provider (for example two Claude accounts) always score the same. To keep a
lane out of routing entirely, list its id under `excluded_lanes` in
`config/routing-policy.yaml`:

```yaml
excluded_lanes:
  - claude@demo-lane
```

- The exclusion is applied to the candidate list before any strategy runs:
  `priority`, `round-robin` and `scored` all see the lane as absent. It wins
  over a manual `enabled` override.
- If the only healthy lane is excluded, the answer is "no route"
  (`chosen_lane: null`, or `404 no_available_route`). Heimdall never falls back
  to the excluded lane.
- Withheld lanes are reported, so an operator can tell "withheld" apart from
  "outscored". `POST /route` returns `excluded_lanes` (always a list), and
  `GET /available-route` includes it when it's non-empty. The scored rationale
  ends with `Withheld by policy excluded_lanes: <ids>.`, and the ledger row
  records them in `request_summary.constraints.excluded_lanes`.
- The field is optional. When the policy file is missing, nothing is excluded
  and `priority`/`round-robin` route as before. When the file exists but fails
  validation, every strategy answers `503 routing_policy_unavailable` rather
  than routing without the exclusions.
- The list is read once per process, like the rest of the policy, so restart
  Heimdall after you change it.

### Levels and the premium floor (heimdall#142, slice 3)

Every model a lane routes to can be bound to a level: `premium`, `standard` or
`economy`. Work classes then say which levels they may run on. The section is
optional. Without `levels` and `work_classes`, routing is exactly as before.

```yaml
levels:
  models:                       # model id -> level
    claude-fable-5-2: premium
    claude-opus-5-5: premium
    claude-sonnet-5-5: standard
    claude-haiku-5-5: economy
  lanes: {}                     # lane id -> level, for a lane whose model has no binding
work_classes:
  planning:
    levels: [premium, standard] # opt-in to a lower level
  summaries:
    levels: [economy]
  migrations:
    levels: [premium]
    code_work: true             # held to the premium floor like build/review
```

- **Bindings come from config only.** A model's level is, most specific first:
  the `tier` the lane declares for that model (`HEIMDALL_LANE_<N>_MODELS`
  `id=premium`, or `models[].tier` in `HEIMDALL_LANES_JSON`), then
  `levels.models`, then `levels.lanes`. A model nothing binds is unbound and
  never treated as premium.
- **Lower levels are opt-in per work class.** A request's work class defaults
  to its task type. A class the policy doesn't list may run on premium only.
- **The premium floor.** `build`, `review`, `release`, `code` and any class
  with `code_work: true` never run below premium. A policy that configures one
  of them with anything other than `[premium]` is invalid. When the task type
  is `build` or `review`, the floor holds even if the caller names a looser
  work class.
- **Queue, never a silent downgrade.** A premium model is unavailable when the
  operator turned it off for the lane, or its `weekly_model:<id>` (or
  account-wide) limit is exhausted. If no lane can serve an allowed level, the
  verdict is `queue` with the earliest known `resets_at` (`null` when no reset
  time is known). Heimdall does not fall back to Sonnet or Haiku.
- **Invalid config blocks routing.** An invalid `levels` / `work_classes`
  section, or a lane `tier` that is not a level, answers
  `503 routing_policy_unavailable` under every strategy, the same as a broken
  `excluded_lanes`.
- **Reported everywhere.** Pass the work class as `work_class` on `POST /route`
  and the MCP `heimdall.route_selection` tool, `?work-class=` on
  `GET /available-route`, or `--work-class` on `heimdall route`. Routes then
  carry `level`, `work_class`, `allowed_levels` and `level_withheld` (lanes
  skipped and why: `level_not_allowed`, `unbound`, `model_disabled`,
  `model_unavailable`). `POST /route` adds `verdict` (`route`, `queue` or
  `no_route`), `resets_at` and `chosen_level`. On a queue,
  `GET /available-route` answers `404` with `verdict: "queue"`, `resets_at`,
  `allowed_levels` and `level_withheld`. The scored rationale and the ledger's
  `request_summary.constraints` record the gate too.
- Before you turn levels on, bind every lane's model. A lane on an unbound
  model (for example the placeholder ids in `.env.example`) can only serve a
  work class once something binds it.

### Model swap within an account (heimdall#142, slice 4)

A lane is an account, and one account often serves several premium models (a
Claude subscription serves Fable and Opus). When the lane's preferred model is
blocked, Heimdall routes the lane's next premium model instead of queueing.
When the block lifts it routes the preferred model again, with no manual step.

- **Preference and order come from config.** The preferred model is the lane's
  `model` (after any catalog substitution). The swap candidates are the lane's
  declared `models` (`HEIMDALL_LANE_<N>_MODELS` or `models` in
  `HEIMDALL_LANES_JSON`), tried in the order you list them.
- **When it swaps.** The preferred model's `weekly_model:<id>` limit is
  exhausted, or the operator turned the model off for the lane. An account-wide
  limit (`five_hour`, `weekly_all_models`) blocks every model on the lane, so it
  never causes a swap.
- **Where it swaps to.** The first declared model that is enabled, available,
  at a level the work class allows, and no lower than the preferred model's
  level. **A swap never goes below premium**, and never below the preferred
  model's level for any work class. If no model qualifies, slice 3 applies: the
  lane is withheld, and the queue's `resets_at` also counts the lane's
  alternatives.
- **Swap-back is automatic.** Every decision is recomputed. Once `resets_at`
  passes, or `POST /lanes/:id/limits/clear` removes the limit, or the model is
  turned back on, the next route names the preferred model again.
- **Needs levels.** A swap only happens when the policy configures `levels`,
  because Heimdall can't tell a premium model from a lower one without them.
  To keep slice 3 behavior (queue, no swap), set:

  ```yaml
  model_swap:
    enabled: false   # default true
  ```

- **The verdict names the model.** `POST /route`, MCP
  `heimdall.route_selection` and `heimdall route` return `model` (dispatch
  with this), `preferred_model` and `model_swap` (`null` unless swapped; it
  holds the swapped-to `level` and the `cause`: `type` `limit` or
  `model_disabled`, the blocking `limits` with `kind`, `resets_at` and the
  provider's own `reason`, and `preferred_available_at`). `GET /available-route`
  carries `model`, plus `preferred_model` and `model_swap` when swapped. The
  agent's own model setting stays the preference. A dispatcher such as Auriga
  passes `model` as a per-task override. The scored rationale and the ledger's
  `request_summary.constraints.model_swaps` record the swap too.
- **Every swap and swap-back is logged once,** with the limit that caused it:
  in the route ledger (`model_swap_events`), as telemetry events `model_swap` /
  `model_swap_back` (labels `provider`, `laneId`, `fromModel`, `toModel`,
  `cause`, and `resolution` on swap-back: `limit_reset`, `limit_cleared`,
  `limit_available`, `model_enabled` or `preference_changed`), and in
  `/metrics` as `heimdall_model_swaps_total{event,provider,lane_id,cause}`.
  `GET /model-swaps[?limit=N]` and the MCP tool `heimdall.route.modelSwaps`
  list the lanes swapped right now (`current`) and the recent events
  (`events`, newest first).

### Max usage per account (heimdall#142, slice 5)

"Get the max usage out of this account" is an operator switch, per lane (one
lane is one account), always time-boxed and off by default.

- **Turning it on.** `POST /lanes/:id/max-usage` with
  `{ "enabled": true, "until": "<ISO-8601 with zone>", "reason"?: "..." }`,
  the MCP tool `heimdall.lanes.maxUsage.set` (same fields plus `lane_id`), or
  the dashboard's Max usage On button (pick an until time first). `until` is
  required, must be in the future, and may be at most `max_usage.max_hours`
  ahead (default 168). `{ "enabled": false }` turns it off.
- **What it does to routing.**
  1. The lane runs the slice-4 swap even when `model_swap.enabled` is false:
     as each premium model's limit is reached, the next one it declares (same
     level or higher) is routed.
  2. With `max_usage.prefer_account: true` (default), work goes to max-usage
     lanes ahead of other lanes while any of them has a usable model at an
     allowed level, whatever the strategy would otherwise pick. Routes carry
     `max_usage: true` and `max_usage_preferred: true`.
  3. Once every allowed model on those lanes is exhausted, the other lanes
     route exactly as they would with max usage off; with nothing left at an
     allowed level the verdict is `queue` (it lists `max_usage_lanes`).
- **The floor holds.** Code work never routes below premium, and like the
  slice-4 swap max usage never steps below the preferred model's level.
- **Paid switches are reported, never changed.** Heimdall never turns on paid
  credits or raises a spend cap. The status shows the lane's `credits` and
  `spend_cap` limits under `paid_switches` (`reported`, `state`,
  `used_percent`, `resets_at`) with a note saying so, and a request carrying
  any field about credits, spend, caps, budget or overage is refused with
  `not_a_heimdall_switch` (other unknown fields: `unknown_field`).
- **Expiry and restarts.** The switch is stored in SQLite
  (`lane_max_usage`), so it survives a restart. It turns itself off when
  `until` passes (a timer, plus a check on every read) and records the
  telemetry event `max_usage_expired`; turning it on or off records
  `max_usage_on` / `max_usage_off`.
- **Needs levels.** Without a `levels` section Heimdall can't tell premium
  from lower models, so max usage doesn't act; the status says
  `effective: false, ineffective_reason: "levels_not_configured"`.
- **Reading it.** `GET /max-usage` (every lane), `GET /lanes/:id/max-usage`,
  `max_usage` on each lane in `GET /lanes`, and the MCP tool
  `heimdall.lanes.maxUsage.get`.

  ```yaml
  max_usage:
    max_hours: 168        # longest expiry an operator may set
    prefer_account: true  # false = per-lane swap only, no account preference
  ```

### Complexity routing: Fable and Opus (PANT-2324)

Requests may name a `complexity`: `standard` (the default) or `complex`. With
the `complexity_routing` section enabled, the work class and complexity pick
the model:

| Work class | `standard` | `complex` |
|---|---|---|
| `planning` | Fable | Fable |
| `review` | Fable | Fable |
| `build` | Opus | Fable |

Work classes the section doesn't list route exactly as before.

- **Fable while it's in budget.** Fable is chosen on any lane that serves it,
  has it enabled, isn't at an exhausted limit and is within weekly pace.
  Another account's Fable is used before falling back to Opus.
- **Opus fallback, subscriptions first.** When no lane can run Fable (spent,
  over pace, disabled or not served), the route uses Opus, preferring lanes
  not listed in `paid_lanes`. The route carries `preferred_model: <fable>`,
  `model: <opus>` and a `model_swap` whose `cause.type` is `limit`, `pacing`
  (with `cause.pace`), `model_disabled` or `not_served`.
- **Never below Opus.** Lanes that serve neither model are withheld as
  `model_not_served`. When Opus is spent as well the verdict is `queue` with
  `resets_at`.
- **Weekly pacing.** Fable's `weekly_model:<fable>` limit is judged against a
  curve: `allowed = 100 * elapsed^curve_exponent + slack_percent`, where
  `elapsed` is the share of the `window_hours` window ending at `resets_at`.
  Fable is over pace while `used_percent` is above `allowed`. When
  `used_percent` or `resets_at` is unknown, pacing can't be judged and only an
  exhausted limit stops Fable.
- **The answer.** `POST /route`, `GET /available-route` and MCP
  `heimdall.route_selection` return `complexity`, `model`, `preferred_model`,
  `model_swap` and `model_selection` (`work_class`, `complexity`,
  `desired_model`, `model`, `reason`: `preferred` | `fable_over_pace` |
  `fable_exhausted` | `fable_disabled` | `fable_not_served`, `fable_pace`,
  `subscriptions_preferred`). An unknown complexity is `400 invalid_complexity`.
- **Not persisted.** These choices are per request; they don't enter the
  slice-4 lane swap state, so the next request is judged afresh.

  ```yaml
  complexity_routing:
    enabled: false              # shipped off; PANT-2327 turns it on
    fable_model: claude-fable-5-2
    opus_model: claude-opus-5-5
    work_classes:
      planning: { standard: fable, complex: fable }
      review:   { standard: fable, complex: fable }
      build:    { standard: opus,  complex: fable }
    paid_lanes: []              # lanes billed per use, tried after subscriptions
    pacing:
      enabled: true
      window_hours: 168
      curve_exponent: 1         # <1 front-loads the week, >1 back-loads it
      slack_percent: 5
  ```

### Weekly model-mix report (PANT-2325)

Every routed, queued or unroutable decision now records in the ledger (`routing_decisions`) its `verdict`, `complexity`, `work_class`, the routed `model`, the `desired_model`, `model_reason` (`preferred`, `fable_over_pace`, `fable_exhausted`, `fable_disabled`, `fable_not_served`), `fallback_type` (`limit`, `pacing`, `model_disabled`, `not_served`) and the caller's `workspace` (optional on `POST /route`, MCP `heimdall.route_selection` and `heimdall route --workspace`). Older ledgers gain the columns on open; their rows count as `unknown`.

`GET /reports/model-mix?days=7` (1 to 90, default 7; anything else is `400 invalid_days`) and `heimdall report model-mix [--days N] [--format table|json]` aggregate the window ending now:

- `totals`, `by_work_class`, `by_complexity`, `by_work_class_complexity`, `by_lane` and `by_workspace`, each with `total`, `fable`, `opus`, `other`, `unknown`, `queued`, `no_route`, `fable_share` and `opus_share` (shares of routed decisions with a known model; `null` when none).
- `limit_hits`: routed work sent to Opus because Fable's limit was hit (`by_kind.fallback`) plus decisions queued because the wanted model was exhausted (`by_kind.queue`), with `by_model` and timestamped `events`.
- `pacing_fallbacks`: routed work sent to Opus because Fable was over pace, with timestamped `events`.
- `fallback_reasons`: counts per `model_reason`.

Counts always cover the whole window; `events` lists are newest first and capped at `event_limit` (200). Model families come from `complexity_routing.fable_model` / `opus_model`, else from the model name.

### Work classes, priority overrides and tier fallback (policy 1.1, heimdall#135)

Policy `version: "1.1"` adds the tier rule for each work class: which tier
(`premium`, `standard`, `economy`) the work may run on, and what happens when
nothing at its preferred tier is usable. It is additive: a `"1.0"` file loads
exactly as before, and a `"1.0"` file that uses a 1.1 key is rejected rather
than having it ignored. Route contract v2 (heimdall#136, below) reads these
sections when a request sends `priority`, `tier_pin` or `candidate_lanes`.

```yaml
version: "1.1"
work_class_tiers:
  security: { task_type: build, tier_floor: premium, on_unavailable: queue }
  docs:     { task_type: build, tier_floor: economy, tier_prefer: standard, free_form: true }
priority_overrides:
  p0: { tier_floor: premium, on_unavailable: queue }
  p1: { tier_prefer: premium, on_unavailable: downgrade_after, max_wait: 30m, downgrade_to: standard }
default_work_class: build
tier_by_model: { claude-opus-5-5: premium, claude-sonnet-5-5: standard }
premium_reserve: { headroom_fraction: 0.25, free_form_may_use_premium: true }
premium_max_free_form_inflight: 1
alert_after: 2h
lane_weights: {}
```

| Key | Meaning |
|---|---|
| `work_class_tiers.<name>.task_type` | required; `planning`, `build` or `review` |
| `tier_floor` | lowest tier the class may run on; default `premium` |
| `tier_prefer` | tier it would rather run on; default the floor |
| `on_unavailable` | `queue` (default), `downgrade`, or `downgrade_after` (needs `max_wait`) |
| `max_wait` | a duration: `90s`, `30m`, `4h`, `1d` |
| `downgrade_to` | at or above the floor and below `tier_prefer` |
| `free_form` | the class may be scored across every tier from its floor up |
| `priority_overrides.<p0..p3>` | the same keys except `task_type`, applied on top of the class |
| `default_work_class` | the class for a request with none, or an unlisted one |
| `tier_by_model` | model id to tier, for lanes that declare none (heimdall#134) |
| `premium_reserve`, `premium_max_free_form_inflight` | how much premium free-form work may take |
| `alert_after` | how long a premium-pinned class may queue before `premium_starved` |
| `lane_weights` | optional weight per lane id, for two lanes of one provider |

The founder rule of 2026-11-08 (heimdall#132) is enforced by the loader and by
`resolveClassPolicy`, not left to the file: a downgrade never goes below the
floor, and with nothing usable at or above it the answer is `queue`.
`build`, `review`, `release`, `code`, `architecture`, `security` and any
`code_work: true` class have a premium floor the file can't lower.

`resolveClassPolicy(policy, work_class, priority, tier_pin)`
(`src/core/routing/class-policy.ts`) returns the effective `tier_floor`,
`tier_prefer`, `on_unavailable`, `max_wait` (ms) and `downgrade_to`. A
priority override replaces the keys it sets but only ever raises the floor
and preferred tier. A tier pin raises both to the pinned tier and makes the
rule `queue`. A downgrade target that no longer fits becomes `queue`.

The tier rules live in their own `work_class_tiers` section, keyed by work
class name like heimdall#142's `work_classes` (the levels each class may run
on), which is unchanged. The two can name the same class. A class marked
`code_work: true` in `work_classes` keeps the premium floor in
`work_class_tiers` too. A tier rule key put under `work_classes` is rejected
with a message naming `work_class_tiers`, and the tier rules alone never turn
level routing on.

### Route contract v2: route, queue or downgrade (heimdall#136)

`POST /route`, MCP `heimdall.route_selection` and `heimdall route` take these
optional fields (CLI flags in brackets):

| Field | Meaning |
|---|---|
| `work_class` | the class to look up in `work_class_tiers`; else `task_type`, else `default_work_class` |
| `priority` (`--priority`) | `p0`..`p3`; applies `priority_overrides` |
| `queued_since` (`--queued-since`) | ISO time the work first queued; drives `downgrade_after` |
| `attempt` (`--attempt`) | integer ≥ 1; recorded |
| `tier_pin` (`--tier-pin`) | `premium`, `standard` or `economy`; floor and preference become that tier, and the rule `queue` |
| `candidate_lanes` (`--candidate-lanes a,b`) | the only lanes that may be chosen |

A bad value is `400` (`invalid_tier_pin`, `invalid_candidate_lanes`, ...) over
HTTP, `{ok:false, error}` over MCP and exit 1 in the CLI.

`candidate_lanes` always narrows the candidates. The class step runs when the
request sends `priority`, `tier_pin` or `candidate_lanes` **and** the policy is
1.1. A request with none of them, or `work_class` alone, routes exactly as
before and its answer has no new keys.

The class step takes `resolveClassPolicy(work_class, priority, tier_pin)` and
raises its floor to the lowest level heimdall#142's `work_classes` gate
allows: **the stricter floor wins**. A lane's tier comes from its level, else
`tier_by_model`, else `standard`. Then:

- **route**: a usable lane at the preferred tier or above. A free-form class
  instead takes the cheapest healthy tier at or above its floor, and uses a
  premium lane only when `premium_reserve.free_form_may_use_premium` allows and
  no observed limit event puts its `used_percent` into the reserved
  `headroom_fraction` (usage is never estimated; with no observed limit the
  lane counts as having headroom).
- **downgrade** (`on_unavailable: downgrade`, or `downgrade_after` once
  `queued_since` is older than `max_wait`): a lane at `downgrade_to`, never
  below the floor. The answer carries `downgrade_reason`.
- **queue**: nothing usable at or above the floor (or `downgrade_after` still
  waiting). The answer carries `retry_after` and `retry_after_source`:
  `observed_reset` (the earliest future reset an in-scope lane at the target
  tier reported: manual reset, status `reset_at`, exhausted limit
  `resets_at`), `max_wait` (when `downgrade_after` will downgrade), or
  `poll_interval` (now + 5 minutes).
- **no_route**: only when `candidate_lanes` was sent and no lane in it serves
  the floor. A class whose floor lane is simply down queues.

Nothing is ever served below its floor, and no lane outside `candidate_lanes`
is ever chosen or ranked. The answer adds `class_policy` (`work_class`,
`tier_floor`, `tier_prefer`, `on_unavailable`, `free_form`, `tier_target`,
`tier_served`, `candidate_lanes`), and the ledger fills `tier_pin`,
`candidate_lanes_sent` and `downgrade_reason`, with `tier_requested` set to the
preferred tier. `premium_max_free_form_inflight` and `alert_after` are not
enforced yet (heimdall#137).

## Requesting a route

```bash
# GET — uses the active strategy, no ledger entry
GET /available-route?task-type=build

# POST — always scored, records the decision in the outcome ledger
POST /route
{
  "task_id": "my-task-001",
  "task_type": "build"
}
```

`task_type` values: `planning` | `build` | `review`
(`src/core/task-type.ts`). Any other value is `400`: `invalid_task_type` on
`GET /available-route`, `invalid_request` on `POST /route`, both with
`allowed_task_types`.

The two endpoints don't pick lanes the same way:

- `GET /available-route` uses the active strategy from `GET /routing-strategy`.
- `POST /route` (and the MCP `route_selection` tool and `heimdall route`)
  always uses the `scored` strategy, whatever strategy is active. The
  candidate filtering is the same for both (health, manual overrides,
  `excluded_lanes`, levels).

`estimated_cost` is accepted on `POST /route`, MCP `route_selection` and
`heimdall route --estimated-cost`, but nothing uses it yet: it doesn't change
the score and isn't recorded in the ledger. `GET /available-route` doesn't
read an `estimated-cost` parameter at all.

Response:

```json
{
  "ok": true,
  "decision_id": "dec-abc123",
  "chosen_lane": "codex@primary",
  "rationale": "Chose codex@primary (score 100). Reasons: task_type_weight(codex)=100. Rejected: claude@primary (score 80, task_type_weight(claude)=80).",
  "experiment_arm": null
}
```

If the routing policy file is missing or invalid, Heimdall does **not** fall
back to another strategy. `POST /route`, and `GET /available-route` while the
`scored` strategy is active, answer `503` and keep serving every other
request:

```json
{
  "error": "routing_policy_unavailable",
  "detail": "Failed to load routing policy from /path/to/config/routing-policy.yaml: ENOENT ..."
}
```

Deploy `config/routing-policy.yaml` (or set `HEIMDALL_REPO_ROOT`) to fix it.
The policy is retried on the next request, so no restart is needed. Any other
handler error answers `500 {"error": "internal_error", "detail": ...}`, and
the process stays up.

When no healthy lane is available:

```json
{
  "ok": false,
  "chosen_lane": null,
  "rationale": "No healthy lanes available"
}
```

## Reporting outcomes

Record how a routed task went. The outcome is stored on the decision's ledger row. Only a `dispatched_lane` that exactly matches the chosen lane feeds passive lane health; mismatched or absent lanes are stored with `attributed: false` and feed no health signal. `agent` and `pass` are optional strings identifying the worker and dispatch pass (for example, `build` or `review`). HTTP and MCP accept all three fields; CLI flags use `--dispatched-lane`, `--agent`, and `--pass`.

```bash
curl -X POST -H "X-Pantheon-Operator-Token: $PANTHEON_OPERATOR_TOKEN" http://localhost:4870/route/dec-abc123/outcome \
  -H 'Content-Type: application/json' \
  -d '{"outcome":"success","actual_cost":1243,"dispatched_lane":"claude@demo-lane","agent":"builder","pass":"build"}'
```

`outcome` values: `success` | `failure` | `timeout` | `credit_exhausted`.

## MCP surface

| Tool | Description |
|---|---|
| `route_selection` | Select the best available route for a task |
| `heimdall.route.reportOutcome` | Report the result of a routed task |
| `heimdall.route.modelSwaps` | Current model swaps per lane and the recent swap / swap-back log |
| `heimdall.lanes.maxUsage.get` | Max-usage status per lane, with its paid switches (report only) |
| `heimdall.lanes.maxUsage.set` | Turn max usage on for a lane until an expiry, or off |
| `heimdall.routingStrategy.get` | Get the current strategy and available options |
| `heimdall.routingStrategy.set` | Change the active strategy |

## CLI surface

```bash
# Get a route
heimdall route --task-type=build --task-id=my-task-001 [--json]

# Report an outcome
heimdall route-outcome --decision-id=dec-abc123 --outcome=success --dispatched-lane=claude@demo-lane [--agent=builder] [--pass=build] [--actual-cost=1243]

# Weekly Fable vs Opus mix, limit hits and pacing fallbacks
heimdall report model-mix [--days=7] [--format=table|json]
```

## Writing a custom strategy

All built-in strategies implement a shared `RoutingStrategy` interface from `src/core/routing-strategies/`. To add your own:

1. Create `src/core/routing-strategies/my-strategy.ts` implementing the interface.
2. Register it in `src/core/route-selector.ts`'s strategy registry.
3. It will appear in the `available` list from `GET /routing-strategy`.

Strategies receive the full lane registry, the current state store, and the task request. They must return a `LaneStrategyResult` with `chosen_lane` (or null) and a human-readable `rationale`.
