# Heimdall connection pool for Paperclip

A Paperclip plug-in that fills the AI connection router slot
(`ai.connections.route`). When a Paperclip agent runs on a connection pool, the
host asks this plug-in which account in the pool should take the run. The answer
comes from Heimdall's lane choice (`src/core/lane-choice.ts`):

- **Headroom first.** In a usage-aware pool, an account at or over the pool's
  threshold (default 90%) on any limit that applies to the agent's model is
  skipped until that limit resets. The first account under the threshold, in
  the order the operator set, takes the run.
- **Reset times.** When every account is over, the plug-in answers
  `exhausted` with the earliest time one of them frees up. Paperclip then
  schedules a **Pool exhausted** wait instead of spending a failure retry. An
  account that is over on two windows comes back when the later one resets.
- **Spill-over order.** Usage-aware pools always start from the top of the
  operator's order, so the second account only takes work once the first is
  used up, and work returns to the first when its window resets.
  Round-robin pools rotate, starting after the account used last.
- **Pinned tasks.** A task pinned to one account stays on it, or waits for it.

Paperclip's own router plug-in is private to Paperclip Cloud. This one is for
self-hosted instances.

## What it sees

The host sends account metadata (provider, auth method, model, notes) and the
usage it probed for each account. The plug-in returns a member id. It never
receives, stores or sends credentials, keeps no state between calls and makes no
network requests.

Which reported limits count for a member:

| Scope the host reports | Counts? |
| --- | --- |
| none (five-hour, weekly), `api_key`, `seat_plan` | yes, whole account |
| `seven_day_opus`, `seven_day_sonnet`, `model:<name>` | only for members on that model family |
| `group:<name>` with no model or surface | yes, its own allowance |
| `overage`, `free_models`, a `surface:`, feature limits (`code_review`, `seven_day_oauth_apps`) | no |

### Accounts without usage data

Paperclip cannot read usage for every account. Anthropic setup-token
connections report no usage at all (paperclipai/paperclip#22573), and
round-robin pools are never probed. An account with unknown usage is tried in
its place in the order, never skipped: the plug-in will not guess that an
account is used up. If such an account then fails on a rate limit, the run
fails the normal way. For a pool of setup-token accounts, usage-aware routing
therefore behaves like a fixed order until Paperclip reports usage for them.

A limit the provider reports as reached but without a reset time is skipped
for five minutes, then checked again.

## Install on a self-hosted Paperclip

Requires Node 24.11 or later and a Paperclip release whose plug-in SDK has
`onRouteAiConnection` (SDK `2026.1221.0` or later).

1. Build the plug-in from a Heimdall checkout:

   ```sh
   cd plugins/paperclip-router
   npm install
   npm run build
   ```

2. Install it into Paperclip from that path:

   ```sh
   paperclipai plugin install ./plugins/paperclip-router
   ```

   The package is not on npm yet.

3. Turn on routing. It is off by default and has no switch in the UI. As an
   instance admin:

   ```sh
   curl -X PATCH "$PAPERCLIP_URL/api/instance/settings/experimental" \
     -H 'Content-Type: application/json' \
     -d '{"enableAiConnectionRouters": true}'
   ```

   Add your instance's admin authentication as needed.

4. In Paperclip, open **Connectors → AI connection pool → Add connection pool**,
   add the accounts in the order you want them used, choose **usage aware** for
   headroom-based spill-over, and enable the pool. Installing the plug-in does
   not enable routing, and enabling routing does not enable any pool.

5. Point agents at the pool.

## Provider terms

Use a pool only for accounts that you or your organization hold
legitimately, and only in ways each provider's terms allow. In particular:

- Do not share one person's subscription among several people, and do not
  create extra accounts to get around a provider's usage limits.
- Several accounts for several people or teams, or separate API keys your
  organization pays for, are the intended use.
- Subscription plans (for example Claude Pro or Max, ChatGPT plans) have
  their own usage policies. Read them before pooling subscription accounts,
  and prefer API keys for automated, shared workloads.

This plug-in only picks among accounts the operator has already added. It does
not raise, reset or bypass any provider limit; it waits for them.

## Develop

```sh
npm test        # policy and manifest tests
npm run typecheck
npm run build
```

`src/lane-choice.ts` is copied from Heimdall's `src/core/lane-choice.ts` by
`npm run sync`, which every build and test runs first. Change the rule there,
not in the copy.

Full-app acceptance uses Paperclip's opt-in browser suite for pools
(`tests/ai-connections-app/connection-pools.spec.ts` in the Paperclip repo,
run with `PAPERCLIP_CONNECTION_POOL_E2E=1`) against a loopback `local_trusted`
instance with this plug-in installed and two authorized AI accounts.
