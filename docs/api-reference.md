---
title: API Reference
nav_order: 6
---

# API Reference
{: .no_toc }

Heimdall exposes three query surfaces: **HTTP** (primary), **MCP** (for LLM agents), and **CLI** (for shell scripting and human use).

<details open markdown="block">
  <summary>Table of contents</summary>
  {: .text-delta }
1. TOC
{:toc}
</details>

## HTTP API

Base URL: `http://localhost:4870` (override with `PORT`).

All request/response bodies are JSON. Errors return `{"error":"<message>"}` with an appropriate HTTP status code.

### Authentication

Every write (any `POST`, `PATCH`, `PUT` or `DELETE` below) needs the Pantheon operator token (PANT-2108). Send it as `X-Pantheon-Operator-Token: <token>` or `Authorization: Bearer <token>`. Every `GET` is open.

| Answer | When |
|---|---|
| `401 {"error":"operator token required"}` | No token sent. |
| `401 {"error":"invalid operator token"}` | Wrong token. |
| `503 {"error":"operator token not configured"}` | Heimdall has no token to compare against (fail closed; see `HEIMDALL_ALLOW_UNAUTHENTICATED_WRITES` for local development). |

```bash
curl -X POST -H "X-Pantheon-Operator-Token: $PANTHEON_OPERATOR_TOKEN" \
  -H "Content-Type: application/json" -d '{"strategy":"priority"}' \
  http://localhost:4870/routing-strategy
```

Where Heimdall reads the token from, and who sends it: [Security](security.md). The MCP server and the CLI work in-process on the database and need no token.

### Health

| Method | Path | Description |
|---|---|---|
| `GET` | `/healthz` | Liveness check. Always returns `{"status":"ok"}`. |
| `GET` | `/readyz` | Readiness check: are lanes actually being sensed? `200 {"status":"ready"}` or `503 {"status":"degraded","reasons":[...]}` with per-check detail. See [operations](operations.md#health-and-readiness-endpoints). |
| `GET` | `/metrics` | Prometheus-compatible metrics scrape endpoint. |
| `GET` | `/health` | Liveness plus what chat this Heimdall offers (`chat.chat_completions`, `chat.models`, `chat.available`). See [Chat endpoint](chat-endpoint.md). |

### Chat for apps (heimdall#184, PANT-3819)

OpenAI-format chat answered on a healthy lane, for apps on this computer. Full guide: [Chat endpoint](chat-endpoint.md).

| Method | Path | Auth | Description |
|---|---|---|---|
| `GET` | `/v1/models` | local + app token | Models the chat-capable lanes serve, with per-lane availability and tool-call support; `heimdall.excluded_lanes` names lanes that can't do chat and why. |
| `POST` | `/v1/chat/completions` | local + app token | OpenAI chat completions, streamed or not, with tool calls. Fails over to the next lane before the answer starts. Answers carry `X-Heimdall-Lane`, `X-Heimdall-Provider`, `X-Heimdall-Model` and a `heimdall` field. |
| `POST` | `/apps` | operator token | `{"name"}` → `201` with the app's token, shown once. |
| `GET` | `/apps` | open read | Apps with `enabled`, `last_used_at` and usage per lane. Tokens are never listed. |
| `POST` | `/apps/:id/disable`, `/apps/:id/enable` | operator token | Switch an app off or on. |

### Lanes

| Method | Path | Description |
|---|---|---|
| `GET` | `/lanes` | List all lanes with current health state. |
| `POST` | `/lanes` | Persist a lane declaration in SQLite. Multica-backed lanes register immediately. |
| `POST` | `/lanes/:id/refresh` | Trigger an immediate health re-probe. |
| `POST` | `/lanes/:id/override` | Set or clear a manual health override. |
| `POST` | `/lanes/:id/reset-at` | Set or clear the scheduled reset time. |
| `POST` | `/lanes/:id/headroom` | Update the lane's headroom scoring input. |
| `POST` | `/lanes/:id/tier` | Set capability tier (`premium`, `standard`, `economy`); `null` clears. See [precedence and CLI/MCP](lane-management.md#lane-capability-tier). |
| `POST` | `/lanes/:id/cost-tier` | Update the lane's cost tier scoring input. |
| `PATCH` | `/lanes/:id` | Passive status push from an external observer: `{ "status": "...", "error"?: "<provider error text>" }`. See [Limits](#limits-heimdall142). |
| `GET` | `/lanes/:id/models` | The lane's models with `enabled` / `available`. 200 `{ lane_id, models }`, 404 `unknown_lane`. See [Lane models](#lane-models-heimdall142). |
| `GET` | `/max-usage` | Max-usage status of every lane: `{ lanes: [{ lane_id, enabled, reason, until, set_at, effective, ineffective_reason, paid_switches, paid_switches_note }] }`. See [routing.md](routing.md#max-usage-per-account-heimdall142-slice-5). |
| `GET` | `/lanes/:id/max-usage` | One lane's max-usage status. 200, 404 `unknown_lane`. |
| `POST` | `/lanes/:id/max-usage` | `{ "enabled": true, "until": "<ISO-8601 with zone>", "reason"?: "..." }` turns max usage on, `{ "enabled": false }` off. 200 `{ lane_id, max_usage }`, 400 `invalid_enabled` / `invalid_until` / `invalid_reason` / `unknown_field` / `not_a_heimdall_switch` (any credits / spend-cap field), 404 `unknown_lane`, 503 `invalid_policy`. Never changes credits or a spend cap. |
| `POST` | `/lanes/:id/models/:model` | Turn one model on or off on this lane: `{ "enabled": true \| false \| null, "until"?: "<ISO-8601 with zone>", "reason"?: "..." }`. `null` returns to auto. 200 `{ lane_id, model }`, 400 `invalid_enabled` / `invalid_until` / `invalid_reason`, 404 `unknown_lane` / `unknown_model`. |
| `POST` | `/lanes/:id/limits/clear` | Remove one recorded limit: `{ "kind": "weekly_model:claude-fable-5-2" }`. 200 with the lane's remaining `limits`, 400 `invalid_kind`, 404 `unknown_lane` / `unknown_limit`. |

#### Multica-backed lane declarations

Send `lane_id`, `provider`, `model`, `source: "multica"`, `multica_runtime_id` and a `multica_agent_ids` array of strings in `POST /lanes`. The tokenless lane appears immediately in `GET /lanes` and the create response returns `201` with `restart_required: false`. A duplicate returns `409` with `error: "lane_already_declared"` and the existing declaration in `lane`.

Heimdall checks Pantheon's `GET /api/runners/failover-routes` on registration and every 60 seconds. The snapshot comes from Pantheon's runner reconciler. Set `PANTHEON_API_URL` to reach a different core-api address than the default `http://core-api:3012`. An online runtime makes the lane healthy, while an offline or unregistered runtime makes it down. A failed snapshot read leaves the previous observation in place. Manual overrides take precedence in `effective_enabled` and are exposed as `manual_override`.

#### `GET /lanes` response shape

Every row includes `desired`, Heimdall's routing policy decision for core-api to
apply. Existing observed status and override fields are unchanged:

```json
{
  "runner_mode": "archived",
  "failover": { "lane": "codex", "model": "" },
  "return_home": false,
  "reason": "account limit exhausted; failover to codex",
  "decided_at": "2026-12-30T12:00:00.000Z"
}
```

| `desired` field | Meaning |
| --- | --- |
| `runner_mode` | `up` → `enabled`, `degraded` → `throttled`, `down` / `out_of_credit` → `archived`. An operator hold → `paused`; an enabled override forces `enabled`. |
| `failover` | First eligible target `{ lane, model? }`, or `null`. Offered only for an archived lane, never for an operator pause. A cross-provider target without a configured model carries `model: ""` to select its runtime default. |
| `return_home` | Whether runners away from this home lane may return now: policy permits it and the lane has remained freshly up for `return_after_ms`. |
| `reason` | Human-readable explanation of the decision. |
| `decided_at` | ISO timestamp when the decision last changed. Repeated identical reads preserve it. |

Overrides honor `override_until` even before the expiry timer clears the stored
flag. An invalid expiry keeps the override. For parity with Pantheon,
`effective_enabled: false` holds an otherwise-up lane; it does not turn a
degraded lane's throttle into a pause. Exhausted **account-wide** limits archive
a lane unless manually enabled; model-only limits do not archive the lane.
Limit reset times use the existing `limits` view. Target selection excludes
held, exhausted, degraded, stale and never-probed lanes (an explicit force-on
retains Pantheon's override behavior).

Configure routing policy in `config/lane-policy.yaml`, or set
`HEIMDALL_LANE_POLICY_PATH` to a YAML file with a `lanes` mapping. Default lookup
uses `HEIMDALL_REPO_ROOT/config` when set (otherwise the working directory's
`config`), then
`~/.config/heimdall`. A missing default file means legacy policy; an explicitly
configured missing file or invalid policy fails startup. Deploy the supplied
file to preserve Pantheon's existing empty allow-lists and personal-account
exclusion. Runtime and runner mappings remain in Pantheon.

```yaml
lanes:
  work:
    failover:
      to: [backup, { lane: codex, model: gpt-5-codex }]
      return_home: true
      return_after_ms: 60000
  backup:
    personal: true
```

`failover.to` is ordered; `[]` forbids failover. With no failover block, only
same-provider, non-personal lanes are candidates and return-home is disabled
(sticky failover). A named allow-list can cross providers and include personal
accounts. `return_home` defaults to true inside a failover block;
`return_after_ms` defaults to 60000, Pantheon's default debounce window.
HTTP, CLI and MCP readers using the same SQLite database share the last
decision and healthy interval. Opening a new reader preserves both. Starting
the Heimdall daemon resets the healthy interval so downtime cannot satisfy
the return delay. Decisions refresh on status/limit events and reads, including
time-based changes.

The same `personal` and `failover` fields can be supplied per lane in
`HEIMDALL_LANES_JSON`, or as `HEIMDALL_LANE_<N>_PERSONAL=true|false` and
`HEIMDALL_LANE_<N>_FAILOVER` (JSON object). Explicit inline fields override the
file's fields; file policy also applies to lanes registered later via the API.

Heimdall holds no Multica credentials. core-api retains runtime availability,
consent/spend gates, drain/retry and lever mechanics. During the paired actuator
migration, retain Pantheon's fallback config until its consumers use `desired`.


```json
[
  {
    "lane_id": "claude@primary",
    "provider": "claude",
    "model": "claude-sonnet",
    "status": "up",
    "reset_at": null,
    "reason": null,
    "error_code": null,
    "last_updated": "2026-09-27T00:00:00.000Z",
    "signal_source": "passive",
    "manual_override": "auto",
    "override_reason": null,
    "manual_reset_at": null,
    "manual_headroom": null,
    "effective_headroom": 10000,
    "headroom_source": "default",
    "inferred_headroom": null,
    "configured_headroom": 10000,
    "headroom_inferred_from": null,
    "manual_cost_tier": null,
    "multica_agent_ids": ["abc123"],
    "credential_configured": true,
    "credential_state": "resolved",
    "signal_state": "fresh",
    "last_probed_at": "2026-09-27T00:00:00.000Z",
    "limits": [
      {
        "lane_id": "claude@primary",
        "kind": "weekly_model:claude-fable-5-2",
        "scope": "model",
        "model": "claude-fable-5-2",
        "state": "exhausted",
        "used_percent": null,
        "resets_at": "2026-11-20T19:00:00.000Z",
        "reason": "You've reached your Fable limit · resets Fri 1pm (America/Chicago)",
        "source": "passive",
        "observed_at": "2026-11-15T15:00:00.000Z"
      }
    ]
  }
]
```

`status` values: `"up"` | `"down"` | `"out_of_credit"` | `"degraded"`

`signal_source` values: `"passive"` | `"public_status"` | `"active_probe"`

`error_code` values: `"rate_limit"` | `"quota_exceeded"` | `"billing_error"` | `"auth_failed"` | `"server_error"` | `"network_error"` | `"unknown"` | `null`

`credential_state` values: `"resolved"` | `"unconfigured"` | `"credential_unavailable"` (PANT-932)

`credential_state` says why `credential_configured` is what it is. `unconfigured` means no credential exists under the lane's `credential_ref`. `credential_unavailable` means the credential source couldn't be reached. With `HEIMDALL_CREDENTIAL_SOURCE=pantheon` that is Pantheon core-api being down or answering 5xx, typically right after a host reboot, when every container restarts at once. Heimdall retries these lanes on its probe ticks (backoff 1s, 2s, 4s … capped at 30s, no deadline), and the lane recovers without a restart once core-api answers. Until then the lane reads `down` with a reason starting `credential_unavailable —`. A lane that is `unconfigured` is not retried.

`signal_state` values: `"never_probed"` | `"fresh"` | `"stale"` (PANT-823)

`signal_state` says whether `status` rests on a recent observation. It is on every lane in `GET /lanes`, the `heimdall.lanes.list` MCP tool and the `heimdall` CLI's JSON output, alongside `last_probed_at`.

| `signal_state` | Meaning | `last_probed_at` |
|---|---|---|
| `never_probed` | No observation has ever been recorded for this lane. `status` is the REQ-07 fallback (`"down"`, reason `unconfigured — no status recorded yet`, `last_updated` 1970-01-01), **not** an observed outage. | `null` |
| `fresh` | The last observation is within the staleness window. `status` is a live reading. | timestamp of the last observation |
| `stale` | The last observation is older than N × the lane's expected probe interval. `status` is the last verdict Heimdall saw, and nothing has confirmed it since. | timestamp of the last observation |

`status` is never changed by `signal_state`, so REQ-07 still holds: every declared lane is reported, and a lane with no signal still reads `down`. **Consumers that act on `down` (e.g. Pantheon's lane reconciler, PANT-763) should act only when `signal_state` is `"fresh"`.** Treat `never_probed` and `stale` as "no signal".

#### Limits (heimdall#142)

A subscription account has several separate limits, and one being exhausted does not mean the others are. `limits` lists the ones Heimdall has observed for the lane. It is on every lane in `GET /lanes`, the `heimdall.lanes.list` MCP tool and the CLI JSON, and the dashboard shows it under the lane's reason.

| Field | Values |
|---|---|
| `kind` | `five_hour` · `weekly_all_models` · `weekly_model:<model id>` · `credits` · `spend_cap` |
| `scope` | `account`, or `model` for `weekly_model:*` |
| `state` | `exhausted` (the provider said so) · `available` · `unknown` |
| `used_percent` | 0–100 when the provider reported it, else `null` (unknown). Never estimated. |
| `resets_at` | The provider's own reset time, else `null` (unknown). An `exhausted` limit whose `resets_at` has passed reads `available`. |
| `source` | `active_probe` · `passive` · `operator` |

Limits come from the Claude probe, reported route outcomes, rotation-controller cap handling, and the optional `error` on `PATCH /lanes/:id`. A message naming one model ("You've reached your Fable limit") records only `weekly_model:<id>` as exhausted and leaves the lane `up` (`error_code: "quota_exceeded"`), because the account still serves its other models. A `PATCH` carrying such an error does not change the lane's status, even if it asks for `out_of_credit`. Model names map to ids through `HEIMDALL_CLAUDE_MODEL_ALIASES` (see `docs/configuration.md`). An account-wide weekly or session limit still sets the lane `out_of_credit`, and also records `weekly_all_models` / `five_hour`.

The staleness window:

- The expected probe interval is the longest routine gap the in-process scheduler leaves between two refreshes of the lane: the 5-minute healthy re-probe, the 5-minute `auth_failed` backoff, or the active backoff policy's ceiling for the lane's provider, whichever is longest.
- N is `HEIMDALL_SIGNAL_STALE_MULTIPLIER` (default `3`), so the default window is 15 minutes.
- While a lane is `degraded`/`down`/`out_of_credit` with a known reset time (`manual_reset_at`, else `reset_at`), the scheduler deliberately waits until that time before re-probing. The window then starts at the reset time instead of the last observation.
- Any recorded observation counts, including a passive status push or a reported route outcome.

#### Lane models (heimdall#142)

Every lane in `GET /lanes` (and `heimdall.lanes.list`) carries `models`: the models it can serve. The list comes from config, never constants: the lane's `HEIMDALL_LANE_<N>_MODELS` / JSON `models` (with `tier`), its own `model`, the provider's enabled catalog models when the lane declares no `models`, and any model a recorded `weekly_model:<id>` limit names.

| Field | Meaning |
|---|---|
| `model_id`, `tier` | `tier` is the operator-configured value, else `null`. Pass-through only. |
| `source` | `lane_config` · `lane_model` · `catalog` · `limit` |
| `enabled` | The operator toggle if set, else the provider-wide catalog flag (`POST /models/:provider/:model`) if the catalog knows the model, else `true`. |
| `manual`, `override_reason`, `override_until` | The lane toggle (`enabled` / `disabled` / `null` = auto), its reason and its expiry. |
| `available` | `false` while an exhausted limit blocks the model: its own `weekly_model:<id>`, or an account-wide `five_hour` / `weekly_all_models`. Turns `true` once `resets_at` passes or the limit is cleared. |
| `blocked_by`, `available_at` | The blocking limit kinds, and the latest of their `resets_at` (`null` if any reset time is unknown). |
| `usable` | `enabled && available` |

"Turn Fable off" is one call: `POST /lanes/:id/models/claude-fable-5-2 { "enabled": false }`, the MCP tool `heimdall.lanes.models.setEnabled`, or the dashboard's per-model On / Off / Auto buttons. An optional `until` makes the toggle time-boxed (the #126 override pattern): after it passes the model returns to auto. Toggles persist in SQLite (`lane_model_toggles`) and survive a restart. This slice only reports: routing and spend do not read these fields yet, and a toggle change does not emit `lane.status_changed` (the dashboard re-polls after a click).

### Credit exhaustion and agent failover (PANT-2954, heimdall#141)

An API key with no credit still passes the routine Claude probe (`GET /v1/models` answers 200). Heimdall therefore learns about credit from task failures:

- A route outcome (`POST /route/:decisionId/outcome`) or a `PATCH /lanes/:id` whose error reads "Credit balance is too low" (the 400 Anthropic returns), `insufficient_quota`, "out of credits", or a 402 records the lane `out_of_credit` with `error_code: "billing_error"`. This happens whatever non-`up` status the observer sent.
- The flag is sticky: it stays open until an `up` is recorded for the lane (a credit probe that succeeds, a routed task that succeeds, or an operator's `PATCH /lanes/:id` with `up`). Later non-billing rows, such as a push with other error text, don't clear it.
- While the flag is open, the lane's probe is a 1-token `POST /v1/messages` on the lane's model, which does see credit. When the probe agrees, it corroborates the stored verdict. When it succeeds, the lane goes back to `up`.
- When the credit probe is inconclusive (5xx, 429, network error), or the lane names no model to call, Heimdall holds: it records the lane's current status again with `error_code: "billing_error"`. A hold is not a new observation, so it never escalates a lane still awaiting corroboration (`degraded`) to `out_of_credit` and never falls back to `/v1/models`.

| Method | Path | Description |
|---|---|---|
| `GET` | `/agent-failover` | Per configured agent: `{ agent_id, name, preferred_lane, assigned_lane, failed_over, held, reason, env, candidates: [{ lane_id, role, status, error_code, level, eligible, reason }] }`. 200 `{ configured, policy_error, agents }`, 503 `invalid_failover_config`. |

Each agent lists a preferred lane and ordered fallbacks (`HEIMDALL_AGENT_FAILOVER_JSON`, see [configuration.md](configuration.md#agent-failover-pant-2954)). `assigned_lane` is the first eligible lane in that list. A lane is eligible when it is `up`, or operator-`enabled`, and not operator-`disabled`.

A fallback must also meet the agent's `min_level` (`premium` by default). Its level is resolved like routing does: the lane's model tier first, then the policy's `levels`. A fallback that nothing binds to a level is never assumed premium, so hard work is never moved below Opus/Fable. The preferred lane is exempt.

The plan is recomputed on every read, so once the preferred lane is `up` again the plan points back at it (swap-back). Each change of `assigned_lane` is logged as `agent-failover: ...`. When no listed lane is eligible, `held` is `true` and the plan keeps the preferred lane, so nothing is swapped.

Heimdall only reports the plan (DEC-hdl-multica-disable-contract). Pantheon core-api applies `env` to the agent with `PUT /api/agents/{id}/env`.

### Status view and operator alerts (heimdall#142, slice 6)

| Method | Path | Description |
|---|---|---|
| `GET` | `/status[?swaps=N]` | One read-only view: per account lane each limit (`kind`, `state`, `used_percent`, `resets_at`), its models (`enabled`, `available`, `level`), the max-usage `mode` with its expiry, `current_swap`, the last `N` swaps (default 10, 1-500; else 400 `invalid_swaps`) and `alerts` (`open`, `recent`). |

No estimates: a percent or reset time the provider did not report reads `"unknown"`. A model's `level` is `"unbound"` when the policy has no `levels` section for it.

When a model at an alert level (`HEIMDALL_ALERT_LEVELS`, default `premium`) becomes unavailable on an enabled lane, Heimdall raises one `premium_unavailable` operator alert for the limit that caused it. The same limit reported again never raises a second alert; it closes itself (`limit_reset`, `limit_cleared` or `limit_available`) and a later exhaustion is a new alert. Each alert carries `choices`:

- `swap`: other usable models at the same level, on this account first (`same_account: true`) then on other lanes;
- `wait`: `until` the limit's `resets_at`, or `"unknown"`;
- `human_reset`: `POST /lanes/:id/limits/clear` with the limit `kind`, once a person has lifted it;
- `credits`: only when the account reports a `credits` limit. Heimdall never turns credits on itself.

Alerts are evaluated on every limit change and every `HEIMDALL_ALERT_EVAL_INTERVAL_MS`, stored in SQLite (`operator_alerts`), recorded as `operator_alert` telemetry, streamed on `GET /events` as `event: operator.alert`, shown as a banner on the dashboard and, when `HEIMDALL_ALERT_WEBHOOK_URL` is set, POSTed there as JSON. The webhook URL is never logged.

### Worker fleet (PANT-1948)

| Method | Path | Description |
|---|---|---|
| `GET` | `/fleet` | Every machine and its workers: level, action, reason, last signals; per worker lane, provider, account, runtime, model, lane `status`, `running`, `cap` (allowed now), `capacity`, `reset_at`, `available`, `reason`. Also the `fleet` section of `GET /status`. |
| `GET` | `/fleet/available[?board=&role=&task-type=&work-class=]` | Workers that can take a task now, best first (`candidates`, `pick`), and `unavailable_agents` with reasons. `role` is `builder`, `reviewer` or `other` (else 400 `invalid_role`). With `task-type` (`planning`, `build`, `review`; else 400 `invalid_task_type`) the order and model follow the route selector. |
| `POST` | `/fleet/machines/:machine/report` | A machine guard's signals and running counts: `{ "signals": { "free_mem_pct", "mem_pressure", "priority_cpu_pct", "load1", "busy"? }, "workers": { "<worker_id>": { "running", "online" } } }`. Returns the decision: `level`, `action` (`run`, `wait`, `drain`, `stop`), `reason` and each worker's `enabled` and `cap`. 404 `unknown_machine`. |
| `POST` | `/fleet/machines/:machine/override` | `{ "state": "off" \| "auto", "reason"? }`. `off` holds the machine at level 0. |
| `POST` | `/fleet/workers/:worker_id/override` | The same switch for one worker. |
| `POST` | `/fleet/workers` | Register or replace a worker at runtime (persisted). 201, or 400 `invalid_declaration`. A worker declared in config wins (`shadowed: true`). |
| `POST` | `/fleet/machines` | Register or replace a machine, with or without a spin `policy`. |
| `DELETE` | `/fleet/workers/:worker_id` | Remove a runtime-registered worker. 409 `declared_in_config` for a declared one. |

Heimdall only decides and reports; the guard and the dispatcher apply it. See [Worker Fleet](fleet.md).

### Routing

| Method | Path | Description |
|---|---|---|
| `GET` | `/available-route` | Get a route without recording a decision. |
| `POST` | `/route` | Get a route and record the decision for outcome feedback. |
| `POST` | `/route/:decisionId/outcome` | Report the outcome of a decision. |
| `GET` | `/routing-decisions` | Recorded decisions with their tier summary, newest first, paged (PANT-2956). |
| `GET` | `/routing-strategy` | Get current strategy and available options. |
| `POST` | `/routing-strategy` | Change the active strategy. |
| `GET` | `/routing-policy` | Get the routing policy (health state eligibility). |

#### `GET /available-route` query params

| Param | Required | Description |
|---|---|---|
| `task-type` | Yes | `planning` \| `build` \| `review`. Anything else is `400 invalid_task_type` with `allowed_task_types`. |
| `complexity` | No | `standard` (default) \| `complex`. Picks Fable or Opus when `complexity_routing` is on (PANT-2324). |

#### `POST /route` request body

```json
{
  "task_id": "my-task-001",
  "task_type": "build"
}
```

`task_id` and `task_type` are required. `task_type` is `planning`, `build` or `review`; anything
else is `400 { "error": "invalid_request", "required": [...], "allowed_task_types": [...] }`.

`POST /route` always uses the `scored` strategy, whatever strategy `GET /routing-strategy`
reports as active; only `GET /available-route` follows the active strategy. The score is the
provider's `task_type_weights` entry, minus 50 below `headroom_floor`, plus a small cost-preference
nudge (see `docs/routing.md#scored`). `estimated_cost` is accepted but currently unused: it
doesn't change the score and isn't recorded.

The answer names the decision (`decision_id`, `chosen_lane`, `verdict`, `rationale`, ...) and
what to dispatch with: `model`, `provider` (the chosen lane's declared provider) and `cli` (the
agent CLI for that provider: `claude`, `codex`, or `opencode` for gemini, grok, openrouter and
opencode; `null` for an unknown provider). All three are `null` when no lane was chosen.

Optional `complexity` (`standard` default, or `complex`) feeds complexity routing (PANT-2324,
see `docs/routing.md#complexity-routing-fable-and-opus-pant-2324`). The answer then also carries
`complexity`, `preferred_model`, `model_swap` (why Fable was passed over) and `model_selection`.
An unknown value is `400 { "error": "invalid_complexity", "allowed_complexities": [...] }`.

Optional `priority` (`p0`..`p3`), `queued_since` (ISO 8601, when the caller started waiting
to dispatch this work) and `attempt` (a positive integer) are recorded on the decision's ledger
row (PANT-2956); `wait_ms` is the time from `queued_since` to the decision. Routing doesn't act
on them yet (heimdall#136). A bad value is `400` with `invalid_priority`, `invalid_queued_since`
or `invalid_attempt`.

Optional `credential_for` (a provider, e.g. `claude`; PANT-4768) asks a different question: which
lane pays for a run whose CLI is already chosen. The policy's `credential_order` answers it: the
first listed lane that can take the run, with no work-class level, score or headroom floor. Send
the run's `model` too, and a lane whose limit blocks that model is skipped. The answer adds
`credential_ref`, the chosen lane's credential reference (a selector, never a value). With no
usable lane the verdict is `queue` and `resets_at` is the earliest known reset. Report the run's
outcome on the decision as usual. A blank or non-string value is `400 invalid_credential_for` or
`400 invalid_model`.

#### `GET /routing-decisions` query params

| Param | Required | Description |
|---|---|---|
| `work_class` | No | Only decisions judged under this work class. |
| `priority` | No | `p0` \| `p1` \| `p2` \| `p3`. |
| `since` | No | ISO 8601; only decisions recorded at or after it. |
| `limit` | No | 1-500, default 50. |
| `cursor` | No | `next_cursor` from the previous page. |

The answer is `{ "decisions": [...], "next_cursor": "..." | null }`. Each decision carries
`decision_id`, `recorded_at`, `task_type`, `result` (`lane`/`no_route`/`queue`), `verdict`,
`chosen_lane`, `model`, `work_class`, `priority`, `tier_pin`, `tier_requested` (the best level
the work class allows), `tier_served`, `downgrade_reason`, `queued_since`, `wait_ms`, `attempt`,
`candidate_lanes_sent`, `candidate_lanes_after_tier`, `policy_version` and `policy_hash`.
Decisions recorded before a field existed read back with it `null`; `tier_pin`,
`candidate_lanes_sent` and `downgrade_reason` stay `null` until the route contract carries them
(heimdall#136). Only the summarized request is stored, with sensitive keys removed.

#### `POST /route/:id/outcome` request body

```json
{
  "outcome": "success",
  "actual_cost": 1243
}
```

`outcome` values: `"success"` | `"failure"` | `"timeout"` | `"credit_exhausted"`

### Models

| Method | Path | Description |
|---|---|---|
| `GET` | `/models` | List known models, optionally filtered by provider. |
| `GET` | `/models/freshness` | Tracking mode, last successful catalog timestamp, and provider and lane model selections. |
| `POST` | `/models/refresh` | Refresh the model catalog from provider APIs. |
| `POST` | `/models/:provider/:model` | Enable or disable a specific model. |
| `GET` | `/model-roles` | Which model runs each role: `{ roles: [{ role, provider, model_id, challengers, bakeoff_task, notes, synced_at }] }`. See [Model roles](model-roles.md). |
| `GET` | `/model-roles/:role` | One role. 404 `{ ok: false, error: "unknown_role", known }`. |
| `GET` | `/bakeoff` | Bake-off state: `{ triggers, runs }`. A trigger is a new gateway model id due for a bake-off within 24 h. |

### Rotation

| Method | Path | Description |
|---|---|---|
| `GET` | `/rotation/:provider` | Get the active account for a provider. |
| `POST` | `/rotation/:provider/rotate` | Manually trigger rotation to the next account. |

### Backoff policy

| Method | Path | Description |
|---|---|---|
| `GET` | `/backoff-policy` | Get the current backoff policy. |
| `POST` | `/backoff-policy` | Update the backoff policy. |
| `GET` | `/backoff-policy/progressive-level-cap` | Get progressive level cap. |
| `POST` | `/backoff-policy/progressive-level-cap` | Set progressive level cap. |
| `GET` | `/backoff-policy/exponential-multiplier` | Get exponential multiplier. |
| `POST` | `/backoff-policy/exponential-multiplier` | Set exponential multiplier. |
| `GET` | `/backoff-policy/exponential-ceiling-ms` | Get ceiling for exponential backoff. |
| `POST` | `/backoff-policy/exponential-ceiling-ms` | Set ceiling for exponential backoff. |
| `GET` | `/backoff-policy/no-reset-base-ms` | Get the first no-reset fallback window (default 3600000, 1 h). |
| `POST` | `/backoff-policy/no-reset-base-ms` | Set it: a positive integer ms, no larger than the cap. 400 `invalid_no_reset_base_ms` otherwise. |
| `GET` | `/backoff-policy/no-reset-cap-ms` | Get the longest no-reset fallback window (default 86400000, 24 h). |
| `POST` | `/backoff-policy/no-reset-cap-ms` | Set it: an integer ms, at least the base. 400 `invalid_no_reset_cap_ms` otherwise. |
| `GET` | `/backoff-policy/override/:provider` | Get per-provider backoff override. |
| `POST` | `/backoff-policy/override/:provider` | Set per-provider backoff override. |

### UI / misc

| Method | Path | Description |
|---|---|---|
| `GET` | `/` | Dashboard HTML (if the UI build is present). |
| `GET` | `/theme` | Get the current UI theme. |
| `POST` | `/theme` | Set the UI theme (`light` or `dark`). |
| `GET` | `/desktop-icon` | Get registered desktop icon state. |
| `POST` | `/desktop-icon` | Register/update desktop icon. |
| `GET` | `/docs` | List embedded documentation pages. |
| `GET` | `/docs/:page` | Fetch a specific embedded doc page. |

---

## MCP Server

The MCP server exposes Heimdall's routing and lane management as tools callable by LLM agents (Claude Code, Codex, etc.).

Start the MCP server:
```bash
node bin/heimdall-mcp.js
# or via npm script: npm run mcp
```

Register with your harness:
```bash
# Claude Code
claude mcp add heimdall -- node /path/to/heimdall/bin/heimdall-mcp.js

# Or use the built-in setup
npx heimdall agent init
```

### MCP tools

| Tool name | Description |
|---|---|
| `heimdall.lanes.list` | List all lanes with current health state (same shape as `GET /lanes`, including `signal_state`/`last_probed_at`) |
| `heimdall.lanes.override` | Set or clear a manual health override on a lane |
| `heimdall.lanes.setResetAt` | Set or clear a scheduled reset time on a lane |
| `heimdall.lanes.add` | Add a new lane at runtime |
| `heimdall.lanes.models.list` | List one lane's models with `enabled` / `available` (`{ lane_id }`) |
| `heimdall.lanes.maxUsage.get` | Max-usage status per lane, with its credits / spend-cap state (report only) (`{ lane_id? }`) |
| `heimdall.lanes.maxUsage.set` | Turn max usage on until an expiry, or off (`{ lane_id, enabled, until?, reason? }`) |
| `heimdall.lanes.models.setEnabled` | Turn one model on a lane on, off, or back to auto (`{ lane_id, model_id, enabled: true\|false\|null, until?, reason? }`) |
| `heimdall.status` | The slice-6 status view (same shape as `GET /status`): limits, models with level, mode, last swaps and open alerts (`{ swaps? }`) |
| `heimdall.routingStrategy.get` | Get the current strategy and available options |
| `heimdall.routingStrategy.set` | Change the active routing strategy |
| `heimdall.models.list` | List known models (optionally filter by provider) |
| `heimdall.models.refresh` | Refresh the model catalog |
| `heimdall.models.setEnabled` | Enable or disable a specific model |
| `heimdall.modelRoles.list` | Which model runs each role (same as `GET /model-roles`) |
| `heimdall.modelRoles.get` | One role (`{ role }`); unknown role returns `{ error: "unknown_role", known }` |
| `heimdall.bakeoff.status` | Pending bake-off triggers and recent runs (same as `GET /bakeoff`) |
| `route_selection` | Select the best available lane for a task |
| `heimdall.route.reportOutcome` | Report the outcome of a routed task |

---

## CLI

The `heimdall` CLI surfaces a subset of the HTTP API for shell use.

```bash
# Agent setup — register heimdall as MCP server with detected harnesses
heimdall agent init [--harness <claude|codex>]
heimdall agent status

# Status view: limits, models, mode, last swaps and alerts (JSON, or text with --format table)
heimdall status [--format table]

# Route selection
heimdall route --task-type=<type> --task-id=<id> [--estimated-cost=<n>] [--json]

# Outcome reporting
heimdall route-outcome --decision-id=<id> [--outcome=<value>] [--actual-cost=<n>]
```

`task-type` values: `planning` | `build` | `review`. `heimdall route` always uses the scored
strategy, like `POST /route`. `--estimated-cost` is accepted but currently unused.

The `--json` flag on `heimdall route` writes the chosen lane ID to stdout and the full JSON result to stderr, so scripts can capture just the lane ID cleanly.
