---
title: Operations Guide
nav_order: 7
has_children: true
---

# Operations Guide
{: .no_toc }

<details open markdown="block">
  <summary>Table of contents</summary>
  {: .text-delta }
1. TOC
{:toc}
</details>

## Running in production

### Build

```bash
npm run build       # compiles TypeScript to dist/
npm start           # runs dist/main.js
```

### Environment

Heimdall reads only environment variables — no runtime config file. Put your production `.env` outside the repo directory and source it before starting:

```bash
set -a && source /etc/heimdall/prod.env && set +a
node dist/main.js
```

### Process management

Use your OS's supervisor. Example systemd unit:

```ini
[Unit]
Description=Heimdall lane gateway
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/heimdall
EnvironmentFile=/etc/heimdall/prod.env
ExecStart=/usr/bin/node /opt/heimdall/dist/main.js
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

### Port

Default: `4870`. Override with `PORT=<n>` in the environment. Heimdall binds to `0.0.0.0` by default — firewall appropriately in production.

### State store

State persists to SQLite at `HEIMDALL_DB_PATH` (default: `~/.local/share/heimdall/heimdall.db`). Back this up before upgrades. The store holds lane health history, manual overrides, routing decisions, and outcome records.

To reset all state: stop the service, delete the `.db` file, and restart.

Lane status history and telemetry events older than `HEIMDALL_RETENTION_DAYS` (default 30) are pruned at startup and once a day. Each lane's latest status row is kept however old it is. Connections wait up to 5s on another process's write lock (`PRAGMA busy_timeout`), so the server, MCP and CLI can share one DB file.

### Shutdown and limits

`SIGTERM` and `SIGINT` trigger a graceful shutdown: timers, background jobs and event subscriptions stop, the server stops accepting connections, open `GET /events` streams are ended (dashboards reconnect to the next instance), and the server waits up to 10s for other in-flight requests, the DB is closed, and the process exits 0. A second signal during shutdown exits 1 immediately. If the port can't be bound (e.g. `EADDRINUSE`), Heimdall logs the cause and exits 1.

Request bodies are capped at 1 MiB. Larger bodies get `413 {"error":"payload_too_large"}`.

## Logging

Heimdall writes structured log lines to stdout. In production, pipe to your log aggregator:

```bash
node dist/main.js 2>&1 | tee /var/log/heimdall/heimdall.log
```

Key log events:
- Lane status transitions (`lane up`, `lane down`, `out_of_credit`, `degraded`)
- Routing decisions (`route selected: <lane_id>`)
- Probe completions (`active_probe completed`)
- Actuation events (`multica_agent disabled/enabled`)

## Metrics endpoint

```bash
GET /metrics
```

Returns Prometheus-compatible text metrics. Scrape this endpoint with Prometheus or Grafana Alloy.

Metrics exported:

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `heimdall_lanes` | gauge | `provider`, `status` | Declared lanes by current status. A lane that has never been observed counts as `status="unknown"`, not `down` (PANT-823). `GET /lanes` still reports it as `down` with `signal_state: "never_probed"`. |
| `heimdall_probes_total` | counter | `lane`, `provider`, `source`, `result`, `error_code` | One per sensing cycle (`LanePipeline.refresh()`). `source` is the signal the cycle used: `active_probe`, `public_status`, `passive` (a reported route outcome, heimdall#96), or `unconfigured` (no credential, resolved without a probe). `result` is the raw pre-corroboration verdict (`up`/`down`/`out_of_credit`/`degraded`), or `error` when the refresh threw (`error_code="exception"`). `error_code` is the classified error, `unconfigured` for a lane with no credential, or `none`. |
| `heimdall_probe_duration_seconds` | histogram | `lane`, `provider` | Wall-clock duration of each **networked** sensing cycle (`source` `active_probe` or `public_status`). Buckets: 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30s. |
| `heimdall_lane_last_probe_age_seconds` | gauge | `lane` | Seconds since the lane's most recent recorded observation. Read from the state DB, so it survives restarts. **A lane that has never been observed has no sample**, so alert on `absent()` or use `GET /readyz`. |
| `heimdall_lane_signal_state` | gauge | `lane`, `state` | Whether the lane's status rests on a recent observation (PANT-823). One sample per `state` (`never_probed`, `fresh`, `stale`): `1` for the lane's current state, `0` for the others. `stale` means the last observation is older than `HEIMDALL_SIGNAL_STALE_MULTIPLIER` (default 3) × the lane's expected probe interval. See `signal_state` in [the API reference](api-reference.md#get-lanes-response-shape). |
| `heimdall_lane_status_transitions_total` | counter | `lane`, `from`, `to` | Every status change the pipeline writes. `from="none"` is a lane's first-ever status. A new `down` passes through `degraded` until it is corroborated. |
| `heimdall_scheduler_start_failures_total` | counter | `lane`, `scheduler` | A lane's scheduler (`in_process`) failed to start, or the lane's provider has no adapters. Any non-zero value means that lane is not being sensed as configured. |
| `heimdall_rotation_events_total` | counter | `provider`, `kind` | Account rotation events (`capped`/`rotated`). |
| `heimdall_model_substitutions_total` | counter | `provider` | Declared model substituted for a live, enabled alternative. |
| `heimdall_routing_decisions_total` | counter | `result` | Scored-strategy routing decisions (`lane`/`no_route`/`queue`). A ledger written before PANT-2956 recorded a level-gate queue as `no_route`. |
| `heimdall_route_verdicts_total` | counter | `work_class`, `priority`, `verdict`, `tier_served` | `POST /route` decisions by verdict (`route`/`queue`/`downgrade`/`no_route`) and the level that served them. A field the decision didn't carry reads `none` (PANT-2956). |
| `heimdall_premium_queue_wait_seconds` | histogram | `priority` | How long premium work waited (`queued_since` to dispatch) before a lane served it. Only decisions that sent `queued_since`. |
| `heimdall_premium_starved_total` | counter | `priority` | Decisions that asked for premium and got a `queue` verdict. |
| `heimdall_model_catalog_entries` | gauge | `provider`, `enabled` | Model catalog size. |

**Passive route outcomes count as sensing cycles (decision, PANT-824 × heimdall#96).** A reported route outcome that decides a lane's status goes through `refresh()` just like a probe and can change status, so it is counted in `heimdall_probes_total` with `source="passive"`. Leaving it out would make status transitions appear with no matching sensing cycle. Filter with `source!="passive"` for provider-probe volume only. Passive and `unconfigured` cycles do no network I/O and resolve in microseconds, so they are **not** timed in `heimdall_probe_duration_seconds`; timing them would pull the histogram toward zero and hide real probe latency.

Probe, duration, transition and scheduler-failure counters are held in memory and reset when the process restarts (standard Prometheus counter semantics; `rate()`/`increase()` handle the reset). The others are read from the state DB.

`heimdall_actuation_results_total` was **removed** (PANT-824). Every lane's control adapter has been `StubControlAdapter` since hdl-msh-01, and nothing calls `emitActuationResult()`, so it could only ever read zero. The stub's intended actions are logged, not counted. Downstream actuators read what to do from `GET /lanes`.

Suggested alerts:
- `increase(heimdall_scheduler_start_failures_total[1h]) > 0`: a lane isn't being scheduled.
- `heimdall_lane_last_probe_age_seconds > 900`: a lane has gone unobserved for 15 min. A healthy lane is re-probed every 5 min. An `auth_failed` lane backs off to 5 min; one with a known reset time waits until that time.
- `sum by (lane) (rate(heimdall_probes_total{result="error"}[15m])) > 0`: a probe adapter is throwing.
- `heimdall_lane_signal_state{state!="fresh"} == 1`: a lane has no live signal (never probed, or stale). Unlike `heimdall_lane_last_probe_age_seconds`, this also covers never-probed lanes and allows for a known reset time.

The dashboard's **Telemetry** panel shows a per-lane *Sensing* summary built from these metrics: probes by result, last-probe age, transitions, mean probe duration and scheduler start failures. The raw metrics table sits below it.

## Argus / OTEL telemetry

Heimdall emits spans and metrics to an OTEL collector endpoint (Argus or any compatible collector). Configure via `ARGUS_OTLP_*` env vars. If no collector is reachable, telemetry is silently dropped — the service continues operating.

See [Configuration Reference](configuration.md#argus--otel-telemetry) for the full env var list.

## Probe scheduling and Multica

Probe scheduling lives inside Heimdall: the in-process scheduler probes every never-probed lane at startup, re-probes suspect lanes every ~5s (with backoff), and refreshes healthy lanes periodically. No Multica configuration is needed for lanes to report real status. (The opt-in Multica-autopilot scheduler was deleted in PANT-2106; `MULTICA_AUTOPILOT_AGENT` and `HEIMDALL_AUTOPILOT_CRON` are now ignored.)

Heimdall owns lane policy and publishes it on `GET /lanes`, with `multica_agent_ids` per lane; Pantheon's core-api (the actuator) reads it and applies it to those Multica agents. Auriga reaches Heimdall only through core-api's route facade. **Heimdall never calls Multica itself**: see [DEC-hdl-control-plane.md](decisions/DEC-hdl-control-plane.md) for who decides and who actuates, and [DEC-hdl-multica-disable-contract.md](decisions/DEC-hdl-multica-disable-contract.md) for why Heimdall's own Multica actuation was retired.

## Backoff policy

Heimdall applies backoff when re-probing suspect lanes to avoid hammering a provider that is already struggling.

Default policy: **progressive** (increases probe interval up to a configurable level cap). Tune via:

```bash
# View current policy
curl http://localhost:4870/backoff-policy

# Set exponential ceiling to 5 minutes
curl -X POST -H "X-Pantheon-Operator-Token: $PANTHEON_OPERATOR_TOKEN" http://localhost:4870/backoff-policy/exponential-ceiling-ms \
  -H 'Content-Type: application/json' \
  -d '{"value":300000}'
```

Per-provider overrides are also supported (`/backoff-policy/override/:provider`).

### No-reset fallback

When a limit error (429, quota, weekly limit) carries no reset time Heimdall can parse, the lane goes `out_of_credit` for a fallback window instead of a provider-stated reset:

| Consecutive fallback hit | Window (defaults) |
|---|---|
| 1st | 1 h (base) |
| 2nd | 2 h |
| 3rd | 4 h |
| 4th | 8 h |
| 5th | 16 h |
| 6th and later | 24 h (cap) |

- A hit escalates only after the previous window has run out. Signals inside an active window reuse it.
- Each window ends in a re-probe, not an automatic flip back to `up`. The scheduler probes the lane when the window ends, and the rotation controller does not restore a fallback window on its own.
- A successful probe or routed request clears the escalation, so the next fallback starts at the base again.
- A parsed reset time (body `reset_at`, `anthropic-ratelimit-*-reset`, `retry-after`, Claude limit text such as "resets 7pm") always wins over the fallback and leaves the escalation alone. A session limit with no reset keeps its 5 h window.
- The level is stored per lane in SQLite (`no_reset_fallback_level:<lane>`, `no_reset_fallback_until:<lane>`) and survives restarts.

Base and cap are backoff-policy settings:

```bash
curl http://localhost:4870/backoff-policy/no-reset-base-ms   # {"value":3600000}
curl -X POST http://localhost:4870/backoff-policy/no-reset-cap-ms \
  -H 'Content-Type: application/json' \
  -d '{"value":43200000}'
```

The base must be a positive integer number of ms no larger than the cap. The cap must be at least the base.

## Health and readiness endpoints

```bash
GET /healthz
# {"status":"ok"}
```

Liveness only: the process is up and serving HTTP. Use it for restart decisions and the desktop app's sidecar startup check. It always returns 200, even when lanes are unhealthy or sensing is broken.

```bash
GET /readyz
# 200 {"status":"ready","reasons":[],"checks":{...}}
# 503 {"status":"degraded","reasons":["lane codex: in_process scheduler failed to start — ..."],"checks":{...}}
```

Readiness asks whether Heimdall is actually sensing. It returns `503` with `status: "degraded"` and human-readable `reasons` when any of these checks fail:

| Check | Degraded when |
|---|---|
| `schedulers` | Any lane's scheduler failed to start, or the lane's provider has no adapters. `failed_lanes` names them. |
| `state_db` | A rolled-back test write to the state DB fails (read-only file, locked, disk error). |
| `probe_freshness` | Lanes are declared but **no** lane has been observed within the staleness window (default 15 min, `HEIMDALL_READINESS_STALENESS_MS`), or none has ever been observed. Per-lane staleness is left to `heimdall_lane_last_probe_age_seconds`. |

With no lanes declared, `probe_freshness` passes because there is nothing to sense. Lane *health* (a lane being `down`) never affects readiness; that is reported via `GET /lanes`.

## Dashboard UI

If the UI build is present (`app/dist/`), Heimdall serves a web dashboard at `GET /`. Open `http://localhost:4870` in a browser to see lane status, routing decisions, and telemetry at a glance.

## Token rotation setup

For multi-account rotation (e.g. two Claude API accounts), run the token registry setup script once:

```bash
./scripts/setup-token-registry.sh
```

This creates `~/.heimdall/token-registry.json` (chmod 600) with the primary and secondary tokens. See [ops/token-rotation-setup.md](ops/token-rotation-setup.md) for the full procedure.

## Upgrading

1. Pull the latest release: `git pull && npm install && npm run build`
2. Review the [CHANGELOG.md](https://github.com/mdostal/heimdall/blob/dev/CHANGELOG.md) for breaking changes.
3. Back up `HEIMDALL_DB_PATH` before restarting.
4. Restart the service.

Schema migrations run automatically on startup.
