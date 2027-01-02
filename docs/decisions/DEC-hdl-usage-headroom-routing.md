---
title: DEC-hdl-usage-headroom-routing
parent: Decision Records
nav_order: 11
---

# DEC-hdl-usage-headroom-routing

**Status:** Proposed (2027-01-01), PANT-4922. A plan to review with the operator (Hive collaborative review) before any implementation. Nothing here is built yet.
**Relates to:** PANT-4625 (route contract v2), PANT-4563 (lending idle weekly subscription capacity), PANT-2954 (credit-exhausted API lane failover), PANT-2957 (fairness / premium reserve), PANT-2107 (inferred headroom), [`DEC-hdl-event-triggered-probes.md`](DEC-hdl-event-triggered-probes.md) ("nothing polls", probe timers as the backstop).

## The ask

Whatever the binding type (subscription, API key, OAuth/CLI account), Heimdall should:

1. check remaining usage and limits on a safe cadence,
2. chart usage, limits and reset times per lane, so it is obvious what just reset, what is running low and how to stagger work,
3. route on that live headroom, shifting traffic before a lane hits a hard wall.

## What already exists (checked in the code on `dev` at `4e59ac3`)

Most of the plumbing exists. The gaps are history, charts, some feeds and how routing weighs headroom.

| Piece | Where | State |
|---|---|---|
| Limit model: `five_hour`, `weekly_all_models`, `weekly_model:<id>`, `credits`, `spend_cap`, with `used_percent`, `resets_at`, `source` | `src/core/limits.ts` | exists |
| Storage | `lane_limits` in `src/core/state-store.ts`, primary key `(lane_id, kind)` | **latest reading only, no history** |
| Claude subscription usage | `bin/subscription-report.js` reads the Claude Code status line `rate_limits.{seven_day,five_hour}` and pushes to `POST /lanes/:id/subscription-usage` | exists, push-based, Claude only |
| Claude cap text (session / weekly / per-model) | `parseClaudeCapSignal` in `limits.ts` | exists, passive |
| Codex cap text ("try again at") | `active-probe/codex.ts` | reset time only, no used% |
| API rate-limit headers | `error-parser.ts` | **reset headers only**; `*-remaining` / `*-limit` not parsed (the comment in `codex.ts` calls this a "future enhancement") |
| OpenRouter credits | `active-probe/openrouter.ts` (`GET /api/v1/key`, `limit_remaining`) | used for `out_of_credit`, not stored as a `credits` limit |
| Effective headroom = configured × (100 − tightest used%) | `src/core/headroom.ts` | exists; "never estimate a number the provider did not report" |
| Lending gate, premium reserve, Fable pacing curve | `lending.ts`, `class-routing.ts`, `routing/complexity.ts` | exist; pacing is the only place that compares used% with time elapsed in the window |
| Scorer | `routing/scorer.ts` | headroom is **only a floor** (−50 below `headroom_floor`); more headroom never raises a score |
| Dashboard | `src/api/ui/dashboard.ts` | per-limit meter bar + relative reset; **no time series, no chart** |
| Prometheus `/metrics` | `src/api/metrics.ts` | **no gauge for used% or headroom** |

## Proposal

Four slices, each its own PR off `dev`, each useful alone.

### Slice 1: record history and expose it (no routing change)

- New table `lane_limit_samples (lane_id, kind, model, state, used_percent, resets_at, source, observed_at)`, append-only, written inside `recordLimit()` next to the existing upsert. Deduplicate: skip a sample when state, used% (to 0.5 pt) and `resets_at` are unchanged and the last sample is under 5 min old, so the table grows with change, not with probe ticks.
- Prune it in the existing `history-retention` background job (same `retentionDays`).
- `GET /lanes/:id/limits/history?since=&kind=` and `GET /usage` (all lanes, latest plus a short series) for the dashboard and Pantheon.
- Prometheus gauges: `heimdall_lane_limit_used_percent{lane,kind}`, `heimdall_lane_limit_resets_in_seconds{lane,kind}`, `heimdall_lane_effective_headroom{lane}`.

### Slice 2: widen the feeds, without burning quota

Rule: a feed may only read what a provider reports from a call Heimdall already makes, or from a call that costs no completion tokens. No estimates from the local ledger.

| Binding | Feed | Cost |
|---|---|---|
| Anthropic API key | parse `anthropic-ratelimit-{requests,tokens,input-tokens,output-tokens}-{limit,remaining}` on probe and chat responses into a new short-window kind | free: headers on calls already made |
| OpenAI / Codex API key | parse `x-ratelimit-{limit,remaining}-{requests,tokens}` and the `6m0s` reset durations | free |
| OpenRouter | store `limit_remaining` / `limit` from the existing probe as a `credits` limit | free: already fetched |
| Claude subscription (OAuth) | keep the status-line push (`subscription-report.js`); install it on every Pantheon worker that runs Claude, not just one | free: Claude Code already computes it |
| Codex / ChatGPT subscription | **open question Q3**: no confirmed read-only usage source yet; until one is verified, reset-time from cap text only | — |
| Gemini / Antigravity subscription | **open question Q3**: same | — |

Cadence: no new timers. Header feeds ride on existing probes and real traffic; the status-line push arrives whenever Claude Code renders it. This keeps the "nothing polls" rule from DEC-hdl-event-triggered-probes. A sample older than a staleness limit (proposed 30 min for 5-hour windows, 6 h for weekly) shows as stale on the chart and is ignored by routing.

### Slice 3: chart it

- Dashboard "Usage" panel: one row per lane, a small line per limit kind (used% over the current window) with a dashed vertical at `resets_at` and a dotted "even pace" diagonal (the same line the Fable pacing curve uses, generalised). Recently reset lanes and lanes ahead of pace are called out at the top.
- Server-rendered inline SVG, same as the current meter bars. No chart library, no new build step; the Tauri app gets it for free.

### Slice 4: route on headroom

- Replace the single "max used% across all limits" in `applyRequestClassPolicy` with **pace headroom**: for each live limit, `pace = used% − expected% at this point in the window`; a lane running ahead of pace is penalised in proportion, a lane with a reset coming soon is preferred for work that fits before it.
- Add a proportional term to `scoreCandidate` (bounded, e.g. 0 to +20 from effective headroom), so spare capacity attracts traffic instead of only a floor repelling it. Keep `headroom_floor` as the hard stop.
- Behind a `routing-policy.yaml` switch (`headroom_routing: off | shadow | on`). `shadow` records what it would have chosen in the route ledger (`routing_decisions`) so the operator can compare before turning it on.
- Lending (PANT-4563), premium reserve and credit failover (PANT-2954) keep their current gates; this only reorders lanes that pass them.

## Open questions for the grill

1. **Scope of the first PR.** Start with Slice 1 (history + gauges) alone, or Slices 1+3 together so there is something to look at?
2. **Routing strength.** Should headroom only break ties between otherwise equal lanes, or actively move work off the operator's main subscription once it runs ahead of pace?
3. **Codex / Gemini / Antigravity subscriptions.** Is there an approved read-only usage source (for example a CLI status command) we may call, and how often? If not, those lanes stay "reset time only". Not verified yet: whether any of these CLIs expose usage without spending quota.
4. **Shared worker view.** Should Pantheon workers (hive, dragon) each push their own Claude status line, with Heimdall keeping the freshest per account? Both share one subscription.
5. **Retention.** Is the current `retentionDays` long enough to see weekly patterns (at least 2 weeks)?
6. **Where the chart lives.** Heimdall dashboard only, or also a Janus / Pantheon UI panel fed by `GET /usage`?

## Not in scope

- Estimating usage from token counts in the route ledger.
- Calling any provider endpoint that spends completion tokens just to read usage.
- Changing lending, premium reserve or failover policy.
