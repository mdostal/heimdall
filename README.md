<p><img src="docs/assets/brand/heimdall-lockup.svg" alt="Heimdall" height="48"></p>

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

**The health-aware lane gateway for Pantheon.**

Heimdall watches every LLM/runtime *lane* — a `provider × account × runtime`
triple like `claude@demo-lane`, `codex`, or `gemini-3-pro` — reports whether
each one is **up, down, out of credit, or degraded**, and decides which lanes
Pantheon may route work to. Pantheon's core-api applies those decisions to the
lane's Multica agents ([`DEC-hdl-control-plane`](docs/decisions/DEC-hdl-control-plane.md)).

📖 **[Read the Documentation Site](https://mdostal.github.io/heimdall/)**: usage docs, plus
[how Heimdall was designed](https://mdostal.github.io/heimdall/process/index.html) (the planning
briefs, design discussions and decision records behind it). Rebuilt on every release.

```
curl -fsSL https://mdostal.github.io/heimdall/install.sh | bash
```

The installer uses a prebuilt release archive (available after owner-approved
publication). Run `heimdall --help`, then `heimdall serve`. On first standalone
start, the service prints the location of a private local operator-token file;
use its contents in the dashboard prompt to change settings. No Pantheon
variables are required. See [Getting Started](docs/getting-started.md).

## What & why

Agent fleets stall for boring reasons: one account hits its weekly cap while
others sit idle, a runtime silently breaks (the classic codex OAuth hang) and
keeps accepting work it can't finish, or an agent keeps calling a model
generation the provider already deprecated. A `--version` check is not proof a
lane is alive; only a real signal is. Heimdall exists as its own service so
that this sensing-and-routing-policy loop lives in **one** place with **one**
contract, instead of being re-implemented ad hoc inside every orchestrator,
script, and daemon.

Today Heimdall is the **gateway plus advisory-router half** of that vision: it
*senses* lane health across 6 providers (Claude, Codex, Gemini, Kimi K3,
OpenRouter, Ollama), *decides* which lanes take work (core-api actuates it on
Multica), keeps
each installation's own live model catalog so agents stop calling deprecated
models, and answers "given this task, which healthy lane should I use?"
through a pluggable, swappable routing strategy. See
[`docs/vision.md`](docs/vision.md) for the full roadmap.

## Architecture

```mermaid
flowchart TB
    subgraph Pantheon
        Auriga["Auriga (dispatcher)"]
        CoreAPI["core-api\n(actuator, holds Multica PAT)"]
        Vesta["Vesta (config)"]
        Portunus["Portunus (secrets — future)"]
        Argus["Argus (OTEL observability)"]
    end

    subgraph Heimdall["Heimdall service (:4870)"]
        direction TB
        Reg["Lane Registry\n(env-declared lanes)"]
        Sched["InProcess scheduler\n(~5s suspect lanes, periodic healthy)"]
        Pipe["Lane Pipeline\n(per-lane sense loop)"]
        subgraph Signals["Signal sources (layered)"]
            Passive["passive\n(observed traffic)"]
            Public["public_status\n(provider status page)"]
            Probe["active_probe\n(cheap real call)"]
        end
        Model["status-model\n(4-state resolve +\ncorroboration)"]
        Store["State Store\n(node:sqlite)"]
        Route["Route Selector\n(pluggable strategy)"]
        Ctrl["Lane policy\n(ControlAdapter: decides desired\nrunner state per lane)"]
        API["Query surfaces\nHTTP · CLI · MCP · Dashboard"]
    end

    Multica["Multica REST API\n(agents / runtimes)"]

    Vesta -. lane + agent config .-> Reg
    Portunus -. tokens (future) .-> Reg
    Sched --> Pipe
    Pipe --> Signals
    Signals --> Model
    Model --> Store
    Store --> API
    Store --> Route
    Route --> API
    Store --> Ctrl
    Ctrl --> API
    CoreAPI -->|GET /lanes, POST /route| API
    CoreAPI -->|pause / throttle / archive / rebind| Multica
    Auriga -->|route verdicts via core-api facade| CoreAPI
    Sched -. cron trigger .-> Multica
    Multica -. POST /lanes/:id/refresh .-> API
    Heimdall -->|OTEL spans| Argus
```

Internally the loop is: **schedulers** tick a lane → the **lane pipeline** gathers
layered **signals** (passive observation, provider status-page piggybacking, sparse
active probes) → **status-model** resolves them into one of four states with a
corroboration guard against provider false-positives → the result is persisted to
the **SQLite state store** → the shared status-watcher calls the lane's
**ControlAdapter**, which records the lane's policy decision. Pantheon's core-api
reads it from `GET /lanes` and applies it to Multica. Every tick and status flip
emits OTEL to Argus.

For full architectural details, see [`docs/architecture.md`](docs/architecture.md).

## How it fits

Heimdall is one god in **Pantheon**, a set of single-purpose services
named after gods. It runs fine on its own. It reports lane health for the orchestration substrate — **Multica**
([firefly-events/multica](https://github.com/firefly-events/multica)) — and
probes lanes from inside its own process, with no separate cron or box runner.
Multica dispatches the SDLC work planned by
**plugin-hive** ([firefly-events.github.io/plugin-hive](https://firefly-events.github.io/plugin-hive/)).
Sibling gods: **Auriga** and **Minerva** (consumers of `GET /available-route` /
`POST /route` per dispatch; in Pantheon, Auriga reaches them through
core-api's route facade), **Vesta** (owns lane/agent config in Pantheon),
**Portunus** (will own the long-lived per-lane tokens), and **Argus** (receives
Heimdall's telemetry).

## Quickstart

Requires **Node.js >= 22.13.0** (uses the built-in `node:sqlite` module — the
scripts pass `--experimental-sqlite`).

```bash
npm install
cp .env.example .env        # declare lanes + fill in tokens (never commit .env)
```

`.env` is loaded automatically (`--env-file-if-exists=.env` on `dev`,
`dev:http-only`, `cli`, `mcp` — tolerant of a missing file, so a fresh clone
without `.env` yet still runs, just with zero declared lanes).

Lanes are declared as contiguous `HEIMDALL_LANE_<N>_{ID,PROVIDER,CREDENTIAL_REF}`
triples starting at `1`, with optional `HEIMDALL_LANE_<N>_MODEL` for advisory
routing and `HEIMDALL_LANE_<N>_PRIORITY` to break same-provider ties;
`CREDENTIAL_REF` names another env var holding the actual secret (or, for
Ollama, a base URL). A lane with a missing or empty credential is still
reported by `GET /lanes` — as `down` with an `unconfigured` reason — rather
than crashing the service or silently disappearing. `POST /lanes` (see the
dashboard section below) writes new lanes in this exact shape.

**Never commit `.env`** — it's gitignored; only `.env.example` (with empty
secret values) is tracked. This is the REQ-07 local-secrets stopgap; Portunus
is the planned future fix for secret storage, not yet built.

## Run the real service

```bash
npm run dev            # full composed service on http://localhost:4870
npm run dev:http-only  # HTTP server only, no scheduling (isolated debugging)
```

Runs `src/main.ts` — the full composed service: lane registry + SQLite state
store + Argus OTEL telemetry + a per-lane `InProcessScheduler` (probes
never-probed lanes at startup, fine ~5s while suspect, periodic while healthy)
+ the HTTP server on `http://localhost:4870` (override with `PORT=<n>`). See
[`docs/decisions/DEC-hdl-scheduler-backend.md`](docs/decisions/DEC-hdl-scheduler-backend.md)
for the scheduler design and the `multica-native-no-box-runners` HARD LAW it
satisfies.

`GET /lanes` reads the SQLite state store (override the DB path with
`HEIMDALL_DB_PATH`, default in-memory), reflecting whatever each provider's
signal pipeline (`src/core/lane-pipeline.ts`) last persisted. `POST
/lanes/:laneId/refresh` triggers a real refresh on demand.

`GET /available-route?task-type=planning|build|review` returns one usable
advisory route backed by the same lane state. It only chooses lanes with an `up`
status and a resolved credential (a `manual_override: "disabled"` lane is
always excluded, and `"enabled"` always included, regardless of sensed
status), and returns the credential reference handle (`token-ref`) rather than
the secret — plus `model_substituted: true` when the declared model was
deprecated/disabled and the model catalog swapped in a live replacement.
*Which* eligible lane it picks is decided by the active **routing strategy** —
pluggable, not hard-coded (`src/core/routing-strategies/`):

| Strategy | Behavior |
|---|---|
| `priority` (default) | A fixed provider-priority order per task type, overridable per-lane via `HEIMDALL_LANE_<N>_PRIORITY`. |
| `round-robin` | Cycles through eligible lanes, one further per call. |
| `scored` | Weighted candidate scoring against `config/routing-policy.yaml`, deterministic A/B experiment arms, a decision ledger, and generated rationale. Also backs `POST /route` for Auriga/Minerva's existing contract. |
| `off` | Never picks — `GET /available-route` always returns `no_available_route`; the caller uses `GET /lanes` and decides for itself. |

`GET /routing-strategy` / `POST /routing-strategy` (`{"strategy": "priority"\|"round-robin"\|"scored"\|"off"}`)
read/set the active strategy — a global setting, not per-lane. Strategies are
easy to add: implement `RoutingStrategy` (`src/core/routing-strategies/types.ts`)
and register it — the four above are examples, not a ceiling.

## Model catalog — stop calling deprecated models

The service refreshes its model catalog at startup and every 24 hours.
Use `POST /models/refresh` to refresh on demand and `GET /models/freshness`
to see when each provider last returned models and which provider and lane
models rank highest. If Claude, Codex, or Gemini credentials cannot list
models directly, Heimdall uses the public OpenRouter catalog for discovery.
That catalog describes releases. Subscription access still depends on the
lane's account.

Set `HEIMDALL_MODEL_TRACKING=best` to prefer the highest-ranked model from
the latest successful catalog refresh. Claude ranks Fable, Opus, then Sonnet.
Gemini ranks generation first and prefers Neon over Argon within a generation.
Routing still applies lane model controls and work-class policy.

## Query lane status — CLI, HTTP, MCP, and the dashboard

Writes (`POST`/`PATCH`/`PUT`/`DELETE`) need the Pantheon operator token in `X-Pantheon-Operator-Token` (or `Authorization: Bearer`); reads are open. Set `PANTHEON_OPERATOR_TOKEN` (or run with `HEIMDALL_CREDENTIAL_SOURCE=pantheon`). With no token configured every write answers 503, unless `HEIMDALL_ALLOW_UNAUTHENTICATED_WRITES=1` for local development. See [docs/security.md](docs/security.md).

```bash
# HTTP
curl http://localhost:4870/lanes
curl -X POST -H "X-Pantheon-Operator-Token: $PANTHEON_OPERATOR_TOKEN" http://localhost:4870/lanes/<laneId>/refresh   # force a refresh
curl http://localhost:4870/healthz                          # liveness only, no lane data
curl http://localhost:4870/readyz                           # readiness: 503 + reasons if lanes aren't being sensed
curl -X POST -H "X-Pantheon-Operator-Token: $PANTHEON_OPERATOR_TOKEN" http://localhost:4870/lanes/<laneId>/override \
  -H "content-type: application/json" -d '{"state":"disabled"}'   # manual override: enabled | disabled | auto
curl -X POST -H "X-Pantheon-Operator-Token: $PANTHEON_OPERATOR_TOKEN" http://localhost:4870/lanes/<laneId>/reset-at \
  -H "content-type: application/json" -d '{"reset_at":"2026-08-13T18:00:00.000Z"}'   # or {"reset_at":null} to clear
curl -X POST -H "X-Pantheon-Operator-Token: $PANTHEON_OPERATOR_TOKEN" http://localhost:4870/lanes \
  -H "content-type: application/json" \
  -d '{"lane_id":"gemini@ops","provider":"gemini","model":"gemini-3-pro","token":"..."}'   # add a lane
curl http://localhost:4870/routing-strategy
curl -X POST -H "X-Pantheon-Operator-Token: $PANTHEON_OPERATOR_TOKEN" http://localhost:4870/routing-strategy \
  -H "content-type: application/json" -d '{"strategy":"round-robin"}'   # priority | round-robin | scored | off
curl -X POST -H "X-Pantheon-Operator-Token: $PANTHEON_OPERATOR_TOKEN" http://localhost:4870/route -H "Content-Type: application/json" \
  -d '{"task_id":"abc","task_type":"build"}'   # always scored — Auriga/Minerva's dispatch contract

# CLI
npm run cli                     # JSON (default)
npm run cli -- --format table   # human-readable table
npm run cli -- route --task-type=build --task-id=abc            # rationale to stdout
npm run cli -- route --task-type=build --task-id=abc --json     # JSON to stderr, lane to stdout

# MCP (stdio server — see src/api/mcp-server.ts for the full tool list)
npm run mcp
```

**Dashboard** — `GET /` (open `http://localhost:4870/` in a browser) serves a
self-contained live lane-status view: no build step, no framework, no
external network calls — it's a pure consumer of Heimdall's own HTTP
endpoints, kept current by the `GET /events` stream (with a 5s poll as the
fallback; the top-bar pill says which is in use).

It has five views, each with its own URL, so reload and deep links work:
**Lanes** (`/`), **Fleet** (`/dashboard/fleet`), **Models**
(`/dashboard/models`), **Routing** (`/dashboard/routing`) and **Settings**
(`/dashboard/settings`). Press <kbd>g</kbd> then the view's first letter to
switch from the keyboard. The status tiles above the lanes table filter it.
Themes: Mission Control (default), Match system (follows the OS light/dark
setting), Harbor Watch and Terminal. All of them meet WCAG AA contrast, and
the colours come from the design tokens in `src/api/ui/design-tokens.ts`
(exported to `.pHive/brand/tokens.json`).

- **Routing strategy** — a settings panel to pick the active strategy.
  Selecting `off` is clearly flagged — it means `/available-route` will stop
  making picks, never a silent neutral state.
- **Model catalog** — grouped by provider, per-model enable/disable toggles,
  and a Refresh button pulling each configured provider's live model list on
  demand.
- **On/off** — per-lane enable/disable/auto controls, backed by
  `POST /lanes/:laneId/override`. The override wins outright over the sensed
  status until cleared back to `auto`, routed through the same
  `ControlAdapter.reconcile()` lane decision the automatic status-driven
  path already uses (Pantheon's core-api applies it). Always shown as a distinct "manual: …" badge, never silent.
- **Add lane** — a form backed by `POST /lanes`, which writes a new
  `HEIMDALL_LANE_<N>_*` block (+ its secret line) to the local, gitignored
  `.env` (see `src/core/env-file.ts`). Does **not** restart the process —
  the response names the exact command to run (`npm run dev`); the new lane
  is inert until then.
- **Token status** — a "configured" / "token missing" chip per lane
  (`credential_configured`). The raw secret is never sent to the browser
  under any field.
- **Change the times** — an editable reset-at control per lane, backed by
  `POST /lanes/:laneId/reset-at`, preferred by `InProcessScheduler` over the
  sensed `reset_at` when set (scheduling-only — doesn't touch actuation).

**MCP tools** — `npm run mcp` exposes lane, routing-strategy, and model-catalog
operations as MCP tools (an agent, not just a human at the dashboard, can
exercise/test Heimdall). Every tool calls the exact same shared functions the
HTTP routes do — no duplicated validation logic between the two surfaces. A
validation failure (unknown lane, invalid state, a duplicate lane_id, etc.)
returns structured `{ok: false, error, ...}` text content; only a genuinely
unrecognized tool *name* throws a real MCP protocol error.

Other scripts: `npm test` (Node built-in test runner via `tsx`),
`npm run build` (type-check + compile to `dist/`), `npm run sla-report`
(status-correctness SLA harness; the only thing that rewrites the tracked
`test/sla-harness/report.md`).

**Control plane.** Heimdall owns route policy; Pantheon's core-api actuates it
on Multica, and Heimdall itself never calls Multica or holds its credentials
([`DEC-hdl-control-plane`](docs/decisions/DEC-hdl-control-plane.md)).
`HEIMDALL_LANE_<N>_MULTICA_AGENT_IDS` maps a lane to its Multica agents and is
reported on `GET /lanes` as `multica_agent_ids` for the actuator. Every lane's
in-process adapter is `StubControlAdapter` (log-only, never a silent no-op)
until it publishes the lane's desired state. See [`.env.example`](.env.example)
for every knob.

## Support & OSS

We welcome contributions and value community involvement!

- Read our [Contributing Guide](CONTRIBUTING.md) to get started.
- See the [Vision & Roadmap](docs/vision.md) to understand where Heimdall is headed.

### Support this project

Heimdall is free, open-source, and built in the open by [Mathew Dostal](https://github.com/mdostal). If it — or anything else in this stack — is useful to you, here's how to help out, in whatever way fits:

- 🛠️ **Use it.** Run Heimdall, open issues, send PRs — real usage is its own kind of support.
- 💼 **Hire me to consult.** Multi-agent orchestration, LLM infra, or anything adjacent — [get in touch](https://mdostal.com/contact).
- 🤝 **Work with me.** Open to collaborating on Pantheon or related projects — same [contact page](https://mdostal.com/contact) works.
- ☕ **Buy a coffee.** If you just like the tools or the content, that's genuinely appreciated too.

| | |
|---|---|
| ❤️ Sponsor | **[github.com/sponsors/mdostal](https://github.com/sponsors/mdostal)** |
| ☕ Buy Me A Coffee | **[buymeacoffee.com/mdostal](https://www.buymeacoffee.com/mdostal)** |
| 📬 Consulting / collab | **[mdostal.com/contact](https://mdostal.com/contact)** |

Lane overrides can be time-boxed: `POST /lanes/:id/override` accepts
`{"state":"disabled","reason":"maintenance","until":"2027-01-01T12:00:00Z"}`.
`until` must be a future ISO-8601 timestamp with a timezone; omit it (or use
`null`) for an indefinite override. Both enabled and disabled overrides revert
to Auto when the deadline passes, including after downtime. Expiry clears the
reason and emits `lane.status_changed` with cause `override_expired`.
`GET /lanes` includes `override_until` and `effective_enabled` (credential
configured and either forced enabled or automatically up). The dashboard's
optional **Override until** field uses local time and displays the saved deadline.

## License

MIT. See [LICENSE](LICENSE). Copyright (c) 2026 Mathew Dostal.
