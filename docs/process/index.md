# How Heimdall was designed

Heimdall is built in the open with [plugin-hive](https://firefly-events.github.io/plugin-hive/): every change starts as a
plan, is pressure-tested before any code is written, and leaves its reasoning in the repo under `.pHive/`. This section
publishes the parts of that record that tell the design story. The pages are read from `.pHive/` each time the site is
built, so they are never a stale copy.

Each record describes the thinking at the time it was written. Where a later decision replaced it, the later page says
so. For how Heimdall works today, read the [usage docs](../overview.md) and the [architecture](../architecture.md).

## 1. The problem

An operator running a fleet of AI agents hand-picks which provider account takes which task. Work piles onto one
account while others sit idle, an account silently breaks or runs out of credit, and the fleet stalls. Nothing on the
market answered "which lanes can take work right now, and why not the others?" as an API an outside orchestrator could
ask.

- [Product discovery brief](planning/product-discovery-brief.md): the problem, the competitive landscape (LiteLLM,
  OmniRoute, OpenRouter, Vercel AI Gateway) and why Heimdall is built rather than adopted.
- [Product brief](planning/product-brief.md): the prioritised summary handed to planning.
- [PRD](planning/prd.md): the requirements (REQ-00 to REQ-07) for the first version.
- [Architecture (v1)](planning/architecture.md): Node and TypeScript, a local HTTP API plus CLI and MCP server, SQLite
  state, and the alternatives that were turned down.

## 2. Knowing a lane's health

The first version only reports health. Signals are layered so they cost as few tokens as possible: watch real
responses first, read provider status pages next, and probe only when a lane looks suspect.

- [Lane health and status (v1)](epics/lane-health-status.md)
- [Error taxonomy](epics/hdl-error-taxonomy.md): one set of error codes across providers, keeping each provider's
  native detail.
- [Claude subscription lanes](epics/hdl-claude-subscription-lanes.md): subscription tokens alongside raw API keys.

## 3. Acting on it

Once health was trustworthy, Heimdall started deciding when to look again and where work should go.

- [Per-lane scheduler](epics/hdl-scheduler.md) and [backoff policies](epics/hdl-backoff-policies.md): how often to
  check a lane, and how to back off.
- [Reason-aware recovery](epics/hdl-reason-aware-recovery.md): retry at the provider's reset time instead of a flat
  interval.
- [Routing strategies](epics/hdl-routing-strategies.md) and [routing reconciliation](epics/hdl-routing-reconciliation.md):
  pluggable strategies (priority, round-robin, scored) behind one interface.
- [Model catalog](epics/hdl-model-catalog.md): a live, local list of every lane's models.

## 4. Where the lever lives

Heimdall first switched agents on and off itself. That turned out to be the wrong owner: Heimdall now reports status
and the platform pulls the lever.

- [Actuation](epics/hdl-actuation.md): the first control-adapter layer.
- [Multica status handoff](epics/hdl-multica-status-handoff.md): retiring direct actuation and handing over status
  instead.
- [Own telemetry](epics/hdl-own-telemetry.md): Heimdall keeps its own record, and other tools read from it.

## 5. Putting it in people's hands

- [Agent onboarding](epics/hdl-agent-onboarding.md): a real install, a packaged CLI, and the get-started path for
  agents and harnesses.
- [Unified dashboard](epics/hdl-unified-dashboard.md): one dashboard on a three-theme token system.
- [Desktop app](epics/hdl-desktop-app.md): a Tauri shell for a one-step install.

## Decisions, bake-offs and brand

- [Decision records](../decisions/index.md): the choices that outlived their epic, with the alternatives considered.
- Bake-offs: [2026-11-30](../bakeoffs/2026-11-30.md) and [2026-12-07](../bakeoffs/2026-12-07.md) compare lanes on the
  same work, with field notes for each.
- Brand: the [brand guide](brand/brand-guide.html) and the [token preview](brand/tokens-preview.html), the HTML
  sidecars from the brand work. The tokens are generated from `src/api/ui/design-tokens.ts` and themed the dashboard,
  the landing page and this site.

## What is not published

Per-story specs, grill records and horizontal and vertical plans stay in `.pHive/epics/` as working notes. They are
public in the [repository](https://github.com/mdostal/heimdall/tree/dev/.pHive) for anyone who wants the full detail.
