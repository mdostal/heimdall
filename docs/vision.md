---
title: Vision
nav_order: 11
---

# Heimdall — Vision

Heimdall is the **health-aware lane gateway and router** for Pantheon.
This document is the trajectory: where it is now, what's next, and where it grows
to. Contributors can pick a rung and jump in.

A lane is a `provider × account × runtime` triple — `claude@demo-lane`,
`claude@demo-lane`, `codex`, `gemini-3-pro`, `openrouter/grok`, `ollama-local`
— each with its own long-lived credentials. Heimdall's job is to know which lanes
are healthy and to act on that knowledge.

---

## ① Current — where it is (v0.36.0)

Heimdall runs as a headless Node/TypeScript service on **`http://localhost:4870`**
(override with `PORT`). Everything below actually runs today.

**Sensing — 6/6 north-star providers.** Layered signal sources (`passive`,
`public_status`, `active_probe`) resolve every lane to `up`, `down`,
`out_of_credit`, or `degraded` via `resolveStatus()`, a pure function that never
throws on malformed input. A corroboration policy guards against provider
false-positives. Adapters exist for **Claude** (both raw API keys and Claude Code
subscription OAuth tokens — the latter shells out to the real `claude` CLI, the
only active-probe in the codebase that spends real inference, since there's no
free way to validate that credential type), **Codex**, **Gemini**, **Kimi K3**,
**OpenRouter** (nests as a gateway with independently-toggleable routes under one
credential, not a flat lane), and **Ollama** (liveness-only — no auth, no
degraded/out_of_credit concept for local inference). State persists to a
**`node:sqlite`** store (`HEIMDALL_DB_PATH`, default `~/.local/share/heimdall/heimdall.db`
via `resolveDefaultDbPath()` — a real per-machine persistent file, not
in-memory, so the dashboard server, an MCP process, and the CLI can all open
the same DB at once). SLA-verified:
status correctness within 10 seconds of an actual state change, *measured* by
`test/sla-harness/`.

**Full error codes, not just a status.** Every lane carries a normalized
`ErrorCode` (`rate_limit | quota_exceeded | billing_error | auth_failed |
server_error | network_error | unknown`) *alongside* the free-text native
`reason` — never one instead of the other. `GET /lanes` and the dashboard
surface both. This isn't just richer display: `InProcessScheduler` uses the
code to take real scheduling action — `auth_failed` lanes back off to a fixed
5-minute recheck instead of the fine ~5s cadence, since an auth failure has
no self-healing event to miss (only an operator fixing the credential helps);
every other error class keeps the SLA-driven cadence unchanged.

**Model catalog.** Each installation fetches its own live model list per
configured provider and stores a local enable/disable per model — newest
generation on by default, older generations available but off, never shipped in
git (an OSS install has its own real provider access). `GET /available-route`
and `POST /route` both substitute automatically when a declared model is
disabled or has vanished from the live catalog.

**Scheduling.** Pluggable per-lane `Scheduler`, with one backend:
`InProcessScheduler` (probes never-probed lanes at startup, fine ~5s while a
lane is suspect, periodic while healthy, backs off immediately on recovery,
reset_at-aware when a real recovery time is known). It runs inside the Heimdall
process, so there is no local box runner. The earlier Multica-autopilot cron
backend was removed (PANT-2106): every trigger dispatched a full LLM session
just to check health. The flat ~5s cadence for suspect lanes with an *unknown* reset_at is
**load-bearing for the 10-second SLA**, not an arbitrary default — the SLA
harness's own finding is that a scheduler ticking slower than ~5s risks missing
the 2-tick corroboration window. Backing this off further trades away a shipped,
tested guarantee and isn't a routine tuning pass (see "Goals" below).

**Event-triggered probes first; timers are the declared backstop.** Heimdall
doesn't poll for status changes ("nothing polls", PANT-827). The probe timers
above are the one sanctioned exception, because providers can't push their own
health. Even so, events come first. A reported route outcome, a pushed lane
status (`PATCH /lanes/:id`, e.g. the Multica quota-failure watcher), or a
dispatch that hits a suspect lane probes that lane at once, without waiting
for a timer tick. The timers stay as the backstop that keeps the 10-second SLA
when no event arrives. Dispatch probes are throttled to one per ~5s and respect
the auth_failed and reset_at deferrals. See
`docs/decisions/DEC-hdl-event-triggered-probes.md` (PANT-828 Q1, PANT-2105).

**Control plane — Heimdall decides, core-api actuates.** Heimdall owns route
policy: which lanes take work, where a lane's runners fail over, which tier
serves which work. Pantheon's core-api applies those decisions to Multica
with the levers Multica really has, and Heimdall never calls Multica itself
(`docs/decisions/DEC-hdl-control-plane.md`, superseding the pure-sensor
contract in `DEC-hdl-multica-disable-contract.md`). Today every lane's
`ControlAdapter` is `StubControlAdapter` (loud logging via `ActuationStub`)
and core-api still derives the decision from `GET /lanes` itself; the next
step is Heimdall publishing each lane's desired state there.

**Routing — pluggable, scored, and closed-loop.** Route selection sits behind a
`RoutingStrategy` interface: `priority` (default), `round-robin`, `scored`
(weighted candidate scoring against `config/routing-policy.yaml`, deterministic
A/B experiment arms, generated rationale, a decision ledger), and `off`. Manual
lane override gates candidacy the same way actuation does. A caller that gets a
`decision_id` from `POST /route` can report back what actually happened via
`POST /route/:decisionId/outcome` — the ledger now records outcomes, not just
decisions.

**Multi-account rotation.** `RotationController` is wired into the live service
for any provider with 2+ credentialed lanes — detects Claude-specific cap
signals, marks the account capped, and can rotate to the next healthy one,
manually or via `GET`/`POST /rotation/:provider[/rotate]`. Not wired into the
live completion-call path itself (deliberately — see "Long-term vision", the
"avoid a full gateway" boundary).

**Heimdall's own telemetry.** `GET /metrics` (Prometheus text format) and a
dashboard Telemetry panel, aggregated entirely from local state — actuation
results, rotation events, model substitutions, routing decisions, lane counts.
Argus (or anything else OTEL/Prometheus-compatible) is a downstream consumer,
composed alongside the local recorder, never Heimdall's only source of truth.

**UI.** A self-contained dashboard (no build step, no framework) — live lane
status, per-lane override/reset-at controls, add-lane form, routing-strategy
picker, model-catalog toggles, a read-only routing-policy panel (per-task-
type weights, headroom floor, cost preference, experiment status — the same
`config/routing-policy.yaml` the scored strategy reads, made visible without
reading YAML), and the telemetry panel. `GET /docs` and `GET /docs/:slug`
render the project's own markdown docs in-app, with Mermaid diagrams
rendered client-side against a locally-vendored bundle — no CDN, no network
call, docs and diagrams browsable from the running service itself.

**Standalone desktop app.** A real, installable macOS app (Tauri v2,
`app/`) — a genuine single point of install, not just the headless service.
A Rust shell spawns Heimdall's own compiled service as a sidecar (captures
the real login-shell PATH, binds a free port, wires a stable per-user
app-data directory for the SQLite DB and `.env`), health-checks it before
showing the dashboard, and provides a tray icon with close-to-tray behavior
and gh-CLI-backed self-update. Ad-hoc signed, single-machine target — no
Apple Developer Program distribution. Live-verified end to end, including
the actual release `.app` bundle installed and run standalone, not just the
dev-mode wrapper.

**Pantheon integration.** Heimdall's real L2 descriptor (capabilities,
`healthz`, port, transport) is registered in `pantheon-v2`.

**Installable CLI and agent onboarding.** Heimdall installs as a real global
CLI, not just a repo checkout — one-liner: `curl -fsSL
https://mdostal.github.io/heimdall/install.sh | bash`. Not yet on the npm
registry (`pantheon-heimdall` isn't published there yet — tracked as t-003
in `.pHive/triage/queue.yaml`); the install script installs straight from
this repo's `main` branch (`npm install -g git+https://github.com/mdostal/
heimdall.git#main`), which npm builds locally via this package's own
`prepare` script. Same end result for the operator either way — switching
`scripts/install.sh`'s `INSTALL_SOURCE` back to the plain package name is
the only change needed once publishing catches up. The `heimdall` bin
(`bin/heimdall.js`) is a cross-platform shim that
dispatches to the compiled CLI — `heimdall lanes`/`route`/`route-outcome` for
one-shot calls, and `heimdall mcp` to speak the MCP protocol over stdio.
`heimdall agent init` is the onboarding command: it detects which coding
harnesses (`claude`, `codex`) are actually installed on the machine,
idempotently registers Heimdall as an MCP server with each one (`heimdall
agent status` reports current registration state without changing anything),
and installs the four real usage skills (`heimdall-lanes`, `heimdall-routing`,
`heimdall-models`, `heimdall-status`) into the harness's skills directory —
turning "clone the repo and read the source" into "install, run one command,
start asking your agent about lane health." `scripts/install.sh` wraps the
same two steps (global install + `agent init`) with Node-version and PATH
error handling for the curl-to-bash path.

**Honest gaps.**
- Heimdall's lane decisions are not published yet. Under
  `DEC-hdl-control-plane.md` Heimdall owns route policy and Pantheon's
  core-api applies it to Multica, but `GET /lanes` does not carry the
  per-lane `desired` block yet, so core-api still derives runner state from
  the reported status itself. Tracked in heimdall#176 (Heimdall publishes
  `desired`) and pantheon-v2#994 (core-api applies it and drops its own
  policy).
- Credentials come from **local env vars** (`.env`) by default — standalone
  mode's behavior, unchanged. Plugin-mode credential resolution through
  Portunus now has a real path: `PantheonSecretCredentialSource` (opt-in via
  `HEIMDALL_CREDENTIAL_SOURCE=pantheon`) calls Pantheon Core's own secrets
  facade, never Portunus directly. `DEC-hdl-portunus-deferral.md`'s
  prerequisite is fully met, and the shared `pantheon-secrets` volume is
  wired between Portunus, core-api and Heimdall in `pantheon-v2`'s
  `docker-compose.yml` (808b8c0, activated in pantheon-v2#196). Live-verified
  on the build host 2026-10-11 (PANT-1001): every lane, including the two separate
  Claude accounts, reads `credential_state: "resolved"`.

---

## ② Goals — near-term next steps

Both items previously listed here (probe-cadence tuning; headroom/cost-tier
defaults) are done — closed by the `hdl-backoff-policies` epic: a pluggable
`BackoffPolicy` (static/progressive/exponential-progressive, operator-chosen,
per-provider overridable) replaces the flat cadence, and headroom/cost-tier
are now live-editable per-lane settings instead of env-var-only.

- **Automatic headroom inference: done (PANT-2107).** The operator chose to
  infer headroom from the limits providers report (PANT-828 Q4, option A,
  2026-12-08). The configured budget is scaled by the share left on the
  tightest live account-wide limit, usage from a window whose `resets_at`
  has passed is ignored, and the manual (or default) value applies wherever
  the provider reports nothing. See `docs/routing.md#headroom-inferred-manual-default`.

---

## ③ Long-term vision

Heimdall grows from a health **gateway** into a full **health-aware router**: the
component Auriga calls on every dispatch — input `{task-type, est-cost,
constraints}`, output `{chosen lane + creds handle}`, with the loop closed by
outcome feedback.

- **Full multi-lane token routing.** Every runner is used, routed by *live
  health* and headroom — premium/architecture work to Claude/Fable, bulk/grunt to
  cheaper lanes, images to the right image model, and never real feature work to a
  distrusted cheap tier. On rate-limit, **swap lanes, don't halt; recover, don't
  recreate.**
- **Rotation stays credential-selection, not call-wrapping.** The north star's
  own `avoid` clause rules out Heimdall becoming a full LLM proxy — rotation
  answers "which account," not "make this call for me." That boundary is
  deliberate, not a gap to close.
- **An SLA harness as a first-class product surface,** not just a test:
  continuously proving that routing decisions honor per-lane correctness and
  latency guarantees.
- **Per-account long-lived tokens via Portunus** — the prerequisite that makes
  cross-account sharing real. Delivery is done: each lane's `credential_ref`
  is a Portunus tag filter (e.g. `provider=anthropic,project=demo-work`),
  resolved through core-api's `/api/secrets/inject` into the shared
  `pantheon-secrets` volume. Live on the build host since pantheon-v2#196, verified
  2026-10-11 (PANT-1001). Minting new account tokens and storing them in
  Portunus stays harness-side, not owned here.
- **Two distribution modes, always.** Like every Pantheon god, Heimdall is
  open-source and ships **standalone** — now a real installable desktop app
  (`app/`), carrying its own dashboard/docs UI, usable from any harness that
  can spin up multiple agents — *and* as a **Pantheon plugin** (config through
  Vesta/Multica). Same core, two front doors — the descriptor is registered,
  the standalone side is real and dogfoodable, and plugin-side credential
  resolution is live (`PantheonSecretCredentialSource` over the shared
  `pantheon-secrets` volume, `DEC-hdl-portunus-deferral.md`), per account,
  on the build host.

Platform-wide, this rides Pantheon's core principle: **everything is swappable.**
Any language, model, plugin, or god can be toggled on/off and compared on metrics
at every step — Heimdall is exactly the god that makes "compare lanes on live
health and cost, then route" a first-class, measurable operation.

---

## Good first contributions

- **Widen the CLI `--format table`** output or add a `--watch` mode over the
  existing `getLaneStatuses()` core.
- **Extend the SLA harness** (`test/sla-harness/`) with new state-transition
  scenarios.
- **Make the routing-policy panel editable**, not just read-only — the current
  panel (`GET /routing-policy`) is a deliberate read-only-first scope; a
  `POST` that writes back to `config/routing-policy.yaml` (with the same
  validation `PolicyLoader` already does) would close the loop.
- **Harden `resolveStatus()`** against additional malformed-signal shapes with
  new table-driven tests in `src/core/status-model.test.ts`.

New to the codebase? Start at `src/main.ts` (`composeService()`) — it wires every
piece together and is the fastest map of how sensing, scheduling, routing, and
actuation compose into the running service.
