---
title: Lane Management
nav_order: 4
---

# Lane Management
{: .no_toc }

<details open markdown="block">
  <summary>Table of contents</summary>
  {: .text-delta }
1. TOC
{:toc}
</details>

## What is a lane?

A *lane* is a `provider × account × runtime` triple — e.g. `claude@demo-lane`, `codex`, `gemini-2-pro`. Each lane has its own credential, model, and health state. Heimdall tracks all declared lanes and routes tasks only to healthy ones.

## Declaring lanes

Lanes are declared statically in `.env` via numbered triples. See [Configuration Reference](configuration.md#lane-declaration) for the full field list.

```dotenv
HEIMDALL_LANE_1_ID=claude@primary
HEIMDALL_LANE_1_PROVIDER=claude
HEIMDALL_LANE_1_MODEL=claude-sonnet
HEIMDALL_LANE_1_CREDENTIAL_REF=MY_TOKEN
MY_TOKEN=sk-ant-...
```

You can also add a lane through the API (restart Heimdall after creation) via the API:

```bash
curl -X POST -H "X-Pantheon-Operator-Token: $PANTHEON_OPERATOR_TOKEN" http://localhost:4870/lanes \
  -H 'Content-Type: application/json' \
  -d '{"lane_id":"gemini@new","provider":"gemini","model":"gemini-2-pro","token":"AIza..."}'
```

This persists the declaration and token in the state DB (`HEIMDALL_DB_PATH`). Back up and restrict access to this file as it contains credentials. The response reports `restart_required: true`; restart Heimdall to load new lanes. **The token is never returned by any API after this call.**

For container deployments, set `HEIMDALL_LANES_JSON` to a JSON array of declarations
(`lane_id`, `provider`, `credential_ref`, optional `model`, `priority`, `headroom`,
`cost_tier`, `tier`). This supports any number of lanes through one compose variable.
Numbered env declarations remain supported. JSON declarations override numbered
declarations with the same ID; env declarations override API declarations with
that ID. Removing an env override reveals the saved API declaration on restart.
API duplicate IDs return 409, including additions pending a restart. Tokens are
resolved from the saved API credential regardless of the configured credential
backend. Env-only credentials still use the configured backend. Existing `.env`
declarations keep working; they are not automatically imported into the DB.

Persist the DB directory (including SQLite WAL files) across container recreates.
The paired Pantheon compose configuration mounts `heimdall-state` for this purpose.

## Health states

Every lane is in exactly one of four states:

| State | Meaning |
|---|---|
| `up` | Healthy — route tasks here. |
| `down` | Unreachable or returning hard errors — do not route. |
| `out_of_credit` | Usage cap hit — do not route until the cap resets. |
| `degraded` | Responding but slower or with elevated error rates — route only as fallback. |

### Signal sources (layered)

Heimdall resolves health from three layered signal sources, checked in order:

1. **`passive`** — observed traffic: errors returned during real task execution bubble up into lane state without a separate probe.
2. **`public_status`** — provider status page: Heimdall polls the provider's machine-readable status feed.
3. **`active_probe`** — cheap real call: a minimal inference call to confirm credentials and service liveness. This is the most expensive signal (spends real inference for Claude Code OAuth tokens — the only credential type with no cheaper validation path).

`signal_source` in the lane status response tells you which source determined the current state.

### Corroboration

A single failure does not immediately flip a lane `down`. Heimdall's corroboration policy requires multiple consistent signals before transitioning to a suspect state. This prevents false positives from transient network hiccups.

See [DEC-hdl-429-corroboration.md](decisions/DEC-hdl-429-corroboration.md) for the policy detail.

## Querying lane status

```bash
# All lanes
curl http://localhost:4870/lanes

# Example response (one lane)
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
    "multica_agent_ids": ["abc123"]
  }
]
```

## Manual overrides

You can force a lane into a specific state, bypassing the sensed health:

```bash
# Force a lane down (e.g. during maintenance)
curl -X POST -H "X-Pantheon-Operator-Token: $PANTHEON_OPERATOR_TOKEN" http://localhost:4870/lanes/claude@primary/override \
  -H 'Content-Type: application/json' \
  -d '{"state":"down","reason":"Scheduled maintenance"}'

# Return to automatic sensing
curl -X POST -H "X-Pantheon-Operator-Token: $PANTHEON_OPERATOR_TOKEN" http://localhost:4870/lanes/claude@primary/override \
  -H 'Content-Type: application/json' \
  -d '{"state":"auto"}'
```

`manual_override` values: `"auto"` (no override) | `"up"` | `"down"` | `"out_of_credit"` | `"degraded"`.

## Recovery timers

When a lane goes `out_of_credit`, Heimdall can schedule an automatic recovery check at a known reset time. Set `reset_at` to let the router know when to re-probe:

```bash
curl -X POST -H "X-Pantheon-Operator-Token: $PANTHEON_OPERATOR_TOKEN" http://localhost:4870/lanes/claude@primary/reset-at \
  -H 'Content-Type: application/json' \
  -d '{"reset_at":"2026-09-28T00:00:00.000Z"}'

# Clear a previously-set reset_at
curl -X POST -H "X-Pantheon-Operator-Token: $PANTHEON_OPERATOR_TOKEN" http://localhost:4870/lanes/claude@primary/reset-at \
  -H 'Content-Type: application/json' \
  -d '{"reset_at":null}'
```

## Manual headroom and cost tier

Override the scoring inputs for a lane without editing `.env`:

```bash
# Adjust headroom (the lane's remaining token budget)
curl -X POST -H "X-Pantheon-Operator-Token: $PANTHEON_OPERATOR_TOKEN" http://localhost:4870/lanes/claude@primary/headroom \
  -H 'Content-Type: application/json' \
  -d '{"headroom":5000}'

# Adjust cost tier
curl -X POST -H "X-Pantheon-Operator-Token: $PANTHEON_OPERATOR_TOKEN" http://localhost:4870/lanes/claude@primary/cost-tier \
  -H 'Content-Type: application/json' \
  -d '{"cost_tier":"low"}'
```

When the provider reports usage on an account-wide limit, Heimdall infers the
headroom from it and uses that instead: the manual value (or the default) is
treated as the full budget and scaled by the share left on the tightest live
limit. The manual value is in effect only when no live limit reports usage.
`GET /lanes` shows `effective_headroom` and `headroom_source`. See
[routing.md](routing.md#headroom-inferred-manual-default).

## Triggering a manual refresh

Force an immediate health re-probe for a lane:

```bash
curl -X POST -H "X-Pantheon-Operator-Token: $PANTHEON_OPERATOR_TOKEN" http://localhost:4870/lanes/claude@primary/refresh
```

## Account rotation

When two or more lanes share the same provider and one goes `out_of_credit`, the rotation controller automatically promotes the next healthy lane as the active account. Query rotation state:

```bash
curl http://localhost:4870/rotation/claude
# {"ok":true,"active_lane_id":"claude@secondary"}

# Manually trigger rotation
curl -X POST -H "X-Pantheon-Operator-Token: $PANTHEON_OPERATOR_TOKEN" http://localhost:4870/rotation/claude/rotate
```

## MCP surface

All lane management operations are also available as MCP tools when Heimdall is registered as an MCP server:

| Tool | Description |
|---|---|
| `heimdall.lanes.list` | List all lanes with health state |
| `heimdall.lanes.override` | Set or clear a manual override |
| `heimdall.lanes.setResetAt` | Schedule a reset_at time |
| `heimdall.lanes.add` | Add a new lane at runtime |

## Lane capability tier

Every entry in `GET /lanes` includes `tier` (`premium`, `standard`, or
`economy`) and `tier_source`. Resolution order:

1. State DB override (`manual`), persisted across restarts.
2. `HEIMDALL_LANE_<N>_TIER`, or `tier` in `HEIMDALL_LANES_JSON` (`env`).
3. The primary model's existing per-model tier, then its `tier_by_model` entry
   in `config/routing-policy.yaml` (`derived`). If the primary model has no
   known tier, use the highest known tier among the lane's declared models,
   checking each model's explicit tier before the policy map.
4. `standard` (`default`). A missing or invalid policy leaves configured
   per-model tiers usable and otherwise falls back to this default.

An invalid numbered env tier skips that lane, just like invalid `COST_TIER`.
Invalid JSON declarations are rejected. Pantheon-v2's compose file must forward
`HEIMDALL_LANE_<N>_TIER` for each numbered lane; alternatively forward
`HEIMDALL_LANES_JSON` with the tier included.

Set an override with the existing operator-token authentication:

```bash
curl -X POST -H "X-Pantheon-Operator-Token: $PANTHEON_OPERATOR_TOKEN" \
  http://localhost:4870/lanes/claude%40primary/tier \
  -H 'Content-Type: application/json' -d '{"tier":"premium"}'
heimdall lanes set-tier claude@primary premium
heimdall lanes set-tier claude@primary auto
```

The MCP tool is `heimdall.lanes.setTier` with `{ "lane_id": "claude@primary",
"tier": "premium" }`. HTTP/MCP accept `tier: null` to clear the override;
CLI uses `auto`. Missing/invalid tiers are errors; unknown lanes are rejected.
CLI and MCP use their configured local state DB, so point `HEIMDALL_DB_PATH`
at the service's DB when editing its lanes.

This is capability metadata only: it does not change routing, model toggles,
or the independent `cost_tier` scoring input.
