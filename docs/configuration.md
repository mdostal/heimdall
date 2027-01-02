---
title: Configuration Reference
nav_order: 3
---

# Configuration Reference
{: .no_toc }

Startup configuration is supplied through environment variables (optionally loaded from `.env`). API-created lanes are also loaded from the state DB.

<details open markdown="block">
  <summary>Table of contents</summary>
  {: .text-delta }
1. TOC
{:toc}
</details>

## Lane declaration

Lanes are declared as **contiguous numbered triples** starting at 1. Loading stops at the first missing `HEIMDALL_LANE_<N>_ID`.

| Variable | Required | Description |
|---|---|---|
| `HEIMDALL_LANE_<N>_ID` | Yes | Unique lane identifier. Convention: `provider@account` (e.g. `claude@demo-lane`). |
| `HEIMDALL_LANE_<N>_PROVIDER` | Yes | Provider name: `claude`, `codex`, `gemini`, `kimi`, `openrouter`, `subq`, `grok`, `ollama`. A `subq` lane is health-sensed by active probe only (`GET https://api.subq.ai/v1/models`, Bearer); point `CREDENTIAL_REF` at `SUBQ_API_KEY`. |
| `HEIMDALL_LANE_<N>_MODEL` | Yes | Model identifier (e.g. `claude-sonnet`, `gpt-codex`, `gemini-2-pro`). |
| `HEIMDALL_LANE_<N>_CREDENTIAL_REF` | Yes | Name of *another* env var that holds the actual secret. The indirection keeps secrets out of lane declarations. |
| `HEIMDALL_LANE_<N>_HEADROOM` | No | Scoring input — the lane's token budget. Default: `10000`. When the provider reports usage on an account-wide limit, routing scales this by the share left (see `docs/routing.md#headroom-inferred-manual-default`). |
| `HEIMDALL_LANE_<N>_COST_TIER` | No | `low` \| `medium` \| `high`. Used by the scored strategy. Default: `medium`. |
| `HEIMDALL_LANE_<N>_TIER` | No | Optional capability tier: `premium`, `standard`, or `economy`; invalid values skip the lane. See [lane tier precedence](lane-management.md#lane-capability-tier). |
| `HEIMDALL_LANE_<N>_PRIORITY` | No | Integer rank for the priority strategy. Lower = higher priority. Unset = treated as last. |
| `HEIMDALL_LANE_<N>_MODELS` | No | The models this lane can serve, as comma-separated `id[=tier]` entries, e.g. `claude-fable-5-2=premium,claude-opus-5-5=premium`. `tier` is passed through as reported, nothing in Heimdall acts on it yet. Each model gets an operator toggle and a limit-derived `available` (see `docs/api-reference.md#lane-models-heimdall142`). Unset: the lane lists its `MODEL` plus the provider's enabled catalog models. |
| `HEIMDALL_LANE_<N>_MULTICA_AGENT_IDS` | No | Comma-separated Multica agent IDs bound to this lane. Reported on `GET /lanes` for downstream actuators. |

### Unbounded JSON declarations

`HEIMDALL_LANES_JSON` accepts an array with `lane_id`, `provider`,
`credential_ref`, and optional `model`, `models`, `priority`, `headroom`, `cost_tier`, `tier`.
`models` is an array of model ids or `{ "id": "...", "tier": "..." }` objects
(same meaning as `HEIMDALL_LANE_<N>_MODELS`).
It removes the need for a numbered compose slot per lane:

```dotenv
HEIMDALL_LANES_JSON='[{"lane_id":"sixth","provider":"gemini","model":"gemini-pro","credential_ref":"GEMINI_TOKEN"}]'
```

JSON declarations override numbered env declarations with the same ID (the last
JSON occurrence wins). Both override persisted API declarations with the same ID.
Malformed JSON or invalid JSON lane fields fail startup with a configuration error.
API declarations and tokens are stored in SQLite and loaded after a restart; keep
`HEIMDALL_DB_PATH` on persistent storage. See [Lane Management](lane-management.md).
The `HEIMDALL_API_LANE_` credential-ref prefix is reserved for API credentials.

### Example

```dotenv
HEIMDALL_LANE_1_ID=claude@primary
HEIMDALL_LANE_1_PROVIDER=claude
HEIMDALL_LANE_1_MODEL=claude-opus
HEIMDALL_LANE_1_CREDENTIAL_REF=CLAUDE_PRIMARY_TOKEN
HEIMDALL_LANE_1_HEADROOM=50000
HEIMDALL_LANE_1_COST_TIER=high
HEIMDALL_LANE_1_MULTICA_AGENT_IDS=abc123,def456
CLAUDE_PRIMARY_TOKEN=sk-ant-...

HEIMDALL_LANE_2_ID=claude@secondary
HEIMDALL_LANE_2_PROVIDER=claude
HEIMDALL_LANE_2_MODEL=claude-sonnet
HEIMDALL_LANE_2_CREDENTIAL_REF=CLAUDE_SECONDARY_TOKEN
CLAUDE_SECONDARY_TOKEN=sk-ant-...

HEIMDALL_LANE_3_ID=ollama-local
HEIMDALL_LANE_3_PROVIDER=ollama
HEIMDALL_LANE_3_MODEL=llama3
HEIMDALL_LANE_3_CREDENTIAL_REF=OLLAMA_DUMMY
OLLAMA_DUMMY=local
```

## Service settings

| Variable | Default | Description |
|---|---|---|
| `PORT` | `4870` | HTTP server port. |
| `HEIMDALL_DB_PATH` | `~/.local/share/heimdall/heimdall.db` | SQLite state store path. Set to `:memory:` for ephemeral (tests only). |
| `HEIMDALL_RETENTION_DAYS` | `30` | Days of `lane_status_history` and `telemetry_events` to keep. Older rows are pruned at startup and daily; each lane's latest status row is always kept. Non-positive or non-numeric values fall back to the default. |
| `HEIMDALL_HOME` | `~/.heimdall` | Root directory for Heimdall local state (token registry, etc). |
| `HEIMDALL_TOKEN_REGISTRY_PATH` | `$HEIMDALL_HOME/token-registry.json` | Path to the multi-account token registry file. |
| `HEIMDALL_CODEX_HOME_ROOT` | `$HEIMDALL_HOME/codex` | Where Heimdall keeps its own `CODEX_HOME` for each ChatGPT-login codex lane. Put it on a persistent volume. See [Codex credentials](#codex-credentials). |
| `HEIMDALL_SIGNAL_STALE_MULTIPLIER` | `3` | A lane's `signal_state` becomes `stale` when its last observation is older than this many × its expected probe interval (PANT-823). With the default 5-minute interval that is 15 min. |
| `HEIMDALL_CLAUDE_MODEL_ALIASES` | _(empty)_ | Maps model display names in Claude limit messages to model ids, as comma-separated `name=model_id` pairs, e.g. `fable=claude-fable-5-2,opus=claude-opus-5-5`. Names match case-insensitively. "You've reached your Fable limit" then records the limit `weekly_model:claude-fable-5-2`. An unmapped name is kept as its lowercase display name (`weekly_model:fable`). See heimdall#142. |
| `HEIMDALL_CLAUDE_COMMAND` | `claude` | The command a Claude plan lane runs to answer chat requests (heimdall#184). Heimdall starts it with its tools, browser, MCP servers and settings switched off. See [Chat endpoint](chat-endpoint.md#claude-plan-lanes). |
| `HEIMDALL_CHAT_ALLOWED_ADDRESSES` | _(empty)_ | Comma-separated exact client addresses, besides loopback, that may call `/v1/*`: for example the container gateway when Heimdall runs in a container. See [Chat endpoint](chat-endpoint.md#who-may-call-it). |
| `HEIMDALL_ALERT_LEVELS` | `premium` | Comma-separated levels whose models raise an operator alert when they become unavailable (`premium`, `standard`, `economy`; unknown names are ignored). See heimdall#142 slice 6. |
| `HEIMDALL_ALERT_EVAL_INTERVAL_MS` | `30000` | How often alerts are re-evaluated besides on every limit change (catches resets passing). Values under 1000 fall back to the default. |
| `HEIMDALL_ALERT_WEBHOOK_URL` | _(unset)_ | When set, each new operator alert is POSTed here as JSON. Treated as a secret: never logged or printed. |
| `HEIMDALL_READINESS_STALENESS_MS` | `900000` (15 min) | `GET /readyz` reports `degraded` if no lane has been observed within this window. |
| `HEIMDALL_MODEL_TRACKING` | `configured` | With `best`, a Claude, Codex or Gemini lane uses the newest model of its own family that the account can use, instead of `HEIMDALL_LANE_<N>_MODEL`. Any other value means `configured`. Pantheon's Compose file sets `best`, and its core-runners reads this too. |
| `HEIMDALL_BILLING_RECHECK_INTERVAL_MS` | `86400000` (24 h) | How long to wait before a lane that ran out of credit is tried again. A value that isn't above 0 falls back to the default. |
| `HEIMDALL_FLEET_FILE` | _(unset)_ | YAML or JSON file declaring the worker fleet: machines (with an optional spin policy) and workers (runtime on a machine, bound to a lane). No secrets. See [Worker Fleet](fleet.md). |
| `HEIMDALL_FLEET_JSON` | _(unset)_ | The same structure as JSON in one variable; its entries replace the file's entries with the same id. |

## Changing settings with Vesta (PANT-4019)

`vesta-settings.yaml`, at the top of this repo, describes some of these settings for [Vesta](https://github.com/mdostal/vesta), so that Vesta can show them by name and change them. It covers:

- **The numbered lanes**: `_PROVIDER`, `_MODEL`, `_MODELS`, `_PRIORITY`, `_HEADROOM`, `_COST_TIER` and `_CREDENTIAL_REF`. `_ID` is only shown.
- **The service**: `HEIMDALL_MODEL_TRACKING` and `HEIMDALL_BILLING_RECHECK_INTERVAL_MS`.
- **The fleet file** (`HEIMDALL_FLEET_FILE`): each worker's `capacity`, and `max_level` and `quiet_minutes` of each machine with a policy.
- **The routing policy**: both models, complexity routing, model swap, pacing, the headroom floor and the cost preference.

`_CREDENTIAL_REF` says which credential a lane uses, never the credential itself. Vesta shows and changes it only if it is a list of tags, such as `provider=anthropic,kind=api-key`, before and after the change. If it is the name of a variable or anything else, Vesta says only that it doesn't fit, and leaves it alone. Vesta never looks a credential up.

It holds no values, and Heimdall works the same without Vesta.

```bash
vesta tool add heimdall --from vesta-settings.yaml --file env=.env --file fleet=fleet.yaml --file policy=config/routing-policy.yaml
vesta tool settings heimdall
```

It lists every setting and asks first. With Docker Compose, also add `--defaults docker-compose.yml`, so Vesta shows the defaults and which names reach Heimdall.

This needs Vesta 0.10.0 or newer. Credentials, tokens and settings that decide access are left out on purpose. If you add a provider or change how lanes are read, update the file: `test/vesta-settings.test.ts` compares it with the code.

## Lane sharing (PANT-4999)

Which Claude subscription lanes anyone may use, and which belong to one person, is config. By default no lane is shared.

| Variable | Default | Description |
|---|---|---|
| `HEIMDALL_LANE_SHARING_JSON` | _(unset)_ | Sharing rules; every key is optional. |
| `HEIMDALL_LANE_SHARING_PATH` | _(unset)_ | The same JSON from a file; used when `HEIMDALL_LANE_SHARING_JSON` is unset. |

```json
{
  "shared_lanes": ["claude@team"],
  "personal_lane_prefixes": ["claude-personal@"],
  "api_lane_prefixes": ["claude-api@"]
}
```

- `shared_lanes`: lanes anyone may dispatch to; they need no lending policy. Default `[]`.
- `personal_lane_prefixes`: a lane whose id starts with one of these is personal. Default `["claude-personal@"]`.
- `api_lane_prefixes`: a runtime-bound lane whose id starts with one of these is an API lane, never personal. Default `["claude-api@"]`.

A Claude plan lane that isn't listed in `shared_lanes` counts as personal, so it only takes work while its owner lends it. A deployment that had shared lanes before this setting existed must list them here to keep them shared. Bad config stops Heimdall at start.

### Choosing a lane without Heimdall's runtime

`chooseLane` in `src/core/lane-choice.ts` is a plain function: give it the lanes in preference order, each lane's usage windows (`used_percent`, `resets_at`) and the limits (`max_used_percent`, default 100), and it returns the lane to use, or `wait_until` when every usable lane is at its limit. A lane drains while a window is at its limit and comes back when that window resets.

Acting on the choice goes through one interface, `LaneActuator` (`src/core/actuation/lane-actuator.ts`): `binding(lane)` gives what a consumer needs to run on a lane, and `apply(change)` carries out a switch. `LaneSwitcher` calls it whenever a consumer's lane changes. `MulticaAgentActuator` is the Multica implementation used by agent failover; `RecordingLaneActuator` only records.

## Agent failover (PANT-2954)

| Variable | Default | Description |
|---|---|---|
| `HEIMDALL_AGENT_FAILOVER_JSON` | _(unset)_ | Failover bindings for Multica agents, served by `GET /agent-failover`. |
| `HEIMDALL_AGENT_FAILOVER_PATH` | _(unset)_ | The same JSON from a file; used when `HEIMDALL_AGENT_FAILOVER_JSON` is unset. |

```json
{
  "lane_env": {
    "claude@demo-lane": { "CLAUDE_CONFIG_DIR": "/path/to/claude-api" },
    "claude@demo-work": { "CLAUDE_CONFIG_DIR": "/path/to/claude-sub" }
  },
  "agents": [
    { "agent_id": "<multica agent id>", "name": "build-agent-b",
      "lanes": ["claude@demo-lane", "claude@demo-work"], "min_level": "premium" }
  ]
}
```

`lanes` lists the preferred lane first, then the fallbacks in order. Every listed lane needs a `lane_env` entry. `min_level` defaults to `premium`. A fallback lane needs a level: either a `tier` on its model (`HEIMDALL_LANE_<N>_MODELS=claude-opus-5-5=premium`) or a binding in the routing policy's `levels`.

`lane_env` is served over HTTP, so it may hold paths and names only. A key containing `KEY`, `TOKEN`, `SECRET`, `PASSWORD` or `CREDENTIAL` is rejected. Invalid config makes `GET /agent-failover` return 503 `invalid_failover_config`.

## Write authentication (PANT-2108)

Every write endpoint (any `POST`, `PATCH`, `PUT` or `DELETE`) needs the Pantheon operator token. Reads stay open. See [Security](security.md).

| Variable | Default | Description |
|---|---|---|
| `PANTHEON_OPERATOR_TOKEN` | _(unset)_ | The operator token, given directly. Wins over every other source. Standalone installs and the desktop app set it here (or in `.env`). Never logged. |
| `HEIMDALL_CREDENTIAL_SOURCE` | _(unset)_ | With `pantheon` and no `PANTHEON_OPERATOR_TOKEN`, Heimdall reads the token through core-api (`POST /api/secrets/inject`, tags `provider=pantheon,kind=operator-token`, file target on the shared secrets volume), the same way Janus, Hermes and pantheon-app do. It is re-read at most once a minute after a miss or a mismatch, so a rotation needs no restart. |
| `PANTHEON_API_URL` | `http://core-api:3012` | core-api base URL for that read. |
| `PANTHEON_SECRETS_SHARED_DIR` | `/pantheon-secrets` | The shared secrets volume core-api writes the token file to. Heimdall deletes the file after reading it. |
| `HEIMDALL_OPERATOR_TOKEN_FILE` | `~/.heimdall/operator-token` | Standalone token file, generated on first server start with private permissions (0600; directory 0700). Reused across restarts. Startup prints the path, never the value. Creation/read failures deny writes with 503; missing or incorrect request tokens return 401. Environment and Pantheon sources take precedence. |

The former `HEIMDALL_ALLOW_UNAUTHENTICATED_WRITES` bypass is ignored. Writes always require a token. On Windows, keep the token directory protected by your user account's ACL. To rotate a local token, stop the service, delete the token file, then restart and update clients.

## Argus / OTEL telemetry

| Variable | Default | Description |
|---|---|---|
| `ARGUS_OTLP_PROTOCOL` | `grpc` | `grpc` or `http`. |
| `ARGUS_OTLP_HOST` | `localhost` | OTEL collector host. |
| `ARGUS_OTLP_GRPC_PORT` | `4327` | gRPC collector port. |
| `ARGUS_OTLP_HTTP_PORT` | `4328` | HTTP collector port. |

Heimdall emits spans and metrics to this endpoint. If no collector is reachable, telemetry is silently dropped — the service continues operating.

## OpenRouter sub-routes

OpenRouter lanes nest multiple independently-toggled routes under one credential. Declare with `HEIMDALL_LANE_<N>_PROVIDER=openrouter`. The lane's `MODEL` is the OpenRouter model slug. Each OpenRouter lane is a separate entry in the registry — they share no state.

## Codex credentials

A `codex` lane's credential can take one of two shapes. Heimdall picks the probe from the shape:

| Credential | How it is probed |
|---|---|
| OpenAI Platform API key (`sk-...`) | `GET https://api.openai.com/v1/models`. Free. |
| A full Codex CLI `auth.json` (JSON with `tokens.id_token`, `access_token`, `refresh_token`) | Runs the real `codex` CLI: `codex exec --ephemeral "reply with the single word OK"`. It spends a small amount of inference, like Claude subscription lanes. |

A bare ChatGPT access token (`eyJ...`) is reported `down`/`auth_failed` without making a network call. `api.openai.com` rejects it (403 `Missing scopes: api.model.read`), and the CLI can't run on it without the id and refresh tokens.

**Give Heimdall its own login.** Codex refreshes the session in `auth.json` itself, and each refresh token can be used once. If Heimdall's probe and another runtime (for example Multica's codex agents) share one session, whichever refreshes second fails with `refresh token was already used`. Create a separate session for Heimdall and vault that file:

```bash
CODEX_HOME="$(mktemp -d)" codex login --device-auth
jq -c . "$CODEX_HOME/auth.json"   # store this one line as the lane's secret, then delete the directory
```

Store it on one line: `HEIMDALL_CREDENTIAL_SOURCE=pantheon` reads the secret back from a `VALUE=<secret>` line.

Never store a copy of another runtime's `~/.codex/auth.json`.

Heimdall writes the seed once to `$HEIMDALL_CODEX_HOME_ROOT/<hash of seed>/auth.json` (mode 600). After that the CLI owns the file and keeps its refreshed tokens there. Probes of one session run one at a time. A new seed (a new login) gets a new directory. If that directory is lost, the original seed is written again, and its refresh token may already have been spent. The lane then reports `auth_failed` with a re-provision hint until you vault a fresh login.

The `codex` CLI must be on `PATH` (`npm install -g @openai/codex`).

## Credential security

- Writes need the Pantheon operator token; see [Write authentication](#write-authentication-pant-2108) and [Security](security.md).
- Env lanes resolve credentials through the configured credential backend. API-created lane tokens are stored in the state DB, never returned by any Heimdall API. Restrict access to the DB and its backups.
- The `credential_ref` indirection means lane IDs (logged, reported) never contain the secret itself.
- `HEIMDALL_TOKEN_REGISTRY_PATH` is chmod 600 by `scripts/setup-token-registry.sh`.
- Never commit `.env` — it is in `.gitignore`.

## Subscription lending

Use one Claude subscription lane per account. The shared subscription uses
`claude@ffevents` or `claude@ff.events`. Keep each API key in its own
`claude-api@<account>` lane with a separate Portunus reference. Key routing
has no lending switch.

**Migration.** Heimdall treats other Claude OAuth credentials as private.
They cannot supply a local chat backend, rotate into another account, run
scheduled probes or lend via credential substitution. Check existing lane
names before rollout. Never rename a personal lane to a shared ID.

Register each personal subscription through the existing operator
`POST /lanes` with a distinct runtime. For example, the following declaration
starts with lending off.

```json
{
  "lane_id": "claude@owner-a",
  "provider": "claude",
  "model": "claude-opus-5-5",
  "source": "multica",
  "multica_runtime_id": "dedicated-runtime-a",
  "multica_agent_ids": []
}
```

The runtime must already run on that account's box with its own login and
config directory. No subscription token belongs in the declaration. Match
the fleet worker's `runtime_id` to that runtime. Send new jobs only to the
returned `multica_runtime_id`, rechecking availability at dispatch. A loan
has an empty token reference. Never substitute the dispatcher's login.
A shared runtime, missing runtime or changed binding cannot inherit an offer.

### Observations

On each box, combine the [Claude Code status line](https://code.claude.com/docs/en/statusline)
`rate_limits` object with a UTC `observed_at` from the actual sample, the
registered `runtime_id` (null for a credential-backed shared subscription)
and the box guard's observed `operator_active` boolean. Pipe the JSON into
`node bin/subscription-report.js` locally. Only the two usage windows,
resets, timestamp, runtime ID and activity leave this filter. Never forward
the raw status line or a login. Missing measurements stay unknown.

Have a trusted relay send the filtered output to
`POST /lanes/<encoded-lane-id>/subscription-usage` with the Portunus
operator header. On a trusted host, the helper can also take the original
observation on stdin and post directly with `--post <lane-id>` using
`HEIMDALL_URL` (HTTPS or loopback) and a Portunus-injected
`PANTHEON_OPERATOR_TOKEN`. Keep the operator secret away from personal
sessions. The helper is a one-shot reader. Wire the guard to send a new
observation immediately on activity, even if usage is missing. Send fresh
idle evidence more often than once a minute. Never refresh a timestamp on
cached measurements. With no guard feed, lending stays closed.

### Controls and inspection

Read `GET /lanes/<encoded-lane-id>/lending`, `GET /status`, the dashboard
or `heimdall status`. The reason explains whether the account offers
capacity before task policy and model selection. To configure a personal
lane while leaving it off, the operator can POST the following to its
`/lending` endpoint. These are example values only.

```json
{"enabled":false,"window_hours":3,"below_percent":55,"reserve_percent":20}
```

Only an explicit authenticated operator write with all four fields can
enable lending. Send `{"enabled":false}` to stop new work immediately.
SQLite stores the switch and thresholds per lane and runtime. Startup
invalidates idle evidence. The open development mode cannot change these
controls or submit observations.

The final window includes its start and excludes reset. Weekly usage must
be strictly below the threshold. Both windows must have strictly more
than the reserve remaining. Activity, missing data, samples aged 60 seconds
or more, either reset, or a disabled or unhealthy lane close the offer.
Running jobs finish. No paid settings change.
