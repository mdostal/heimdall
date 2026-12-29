---
title: Security
nav_order: 16
---

# Security
{: .no_toc }

<details open markdown="block">
  <summary>Table of contents</summary>
  {: .text-delta }
1. TOC
{:toc}
</details>

## Write endpoints need the operator token (PANT-2108)

Heimdall's HTTP API changes routing for the whole fleet. It can switch lanes and workers off, clear limits, turn on max usage, change the routing strategy and accept guard reports. Before PANT-2108 anyone who could reach the port could do all of that. Every write now needs the **Pantheon operator token**, the same token and the same contract core-api enforces on its own writes (pantheon-v2 PANT-1028).

**Which requests are guarded:** every request whose method is not `GET`, `HEAD` or `OPTIONS`. That is every `POST`, `PATCH`, `PUT` and `DELETE`, including routes added later. The [API reference](api-reference.md#authentication) marks them.

**One exception, the chat routes (heimdall#184):** `POST /v1/chat/completions` takes an **app token**, not the operator token, and the operator token does not open it. `/v1/*` also answers only requests from this computer. Creating, disabling and enabling apps (`POST /apps…`) still needs the operator token. See [Chat endpoint](chat-endpoint.md#who-may-call-it).

**Open without a token:** every read, including `GET /lanes`, `/status`, `/fleet`, `/fleet/available`, `/available-route`, `/healthz`, `/readyz`, `/metrics`, `/events`, the dashboard page and `/docs`.

**How to send it:** either header works.

```bash
curl -X POST -H "X-Pantheon-Operator-Token: $PANTHEON_OPERATOR_TOKEN" \
  http://localhost:4870/lanes/claude@primary/refresh
curl -X POST -H "Authorization: Bearer $PANTHEON_OPERATOR_TOKEN" \
  http://localhost:4870/lanes/claude@primary/refresh
```

**Answers:**

| Situation | Status | Body |
|---|---|---|
| No token sent | `401` | `{"error":"operator token required"}` |
| Wrong token | `401` | `{"error":"invalid operator token"}` |
| Heimdall has no token to compare against | `503` | `{"error":"operator token not configured"}` |
| Right token | the route's own answer | |

A refused write changes nothing. Tokens are compared in constant time: both sides are SHA-256 hashed, then compared with `timingSafeEqual`, so neither content nor length leaks. The token value is never logged. A refusal logs only the method, path and whether the token was missing or invalid.

## Where Heimdall gets the token

First match wins:

1. **`PANTHEON_OPERATOR_TOKEN`**, set directly. Use this for standalone installs and the desktop app (put it in `.env`).
2. **`HEIMDALL_CREDENTIAL_SOURCE=pantheon`**, which is how the Pantheon compose deployment runs Heimdall. Heimdall asks core-api for the token (`POST /api/secrets/inject`, tags `provider=pantheon,kind=operator-token`, file target on the shared `pantheon-secrets` volume), reads it and deletes the file. Janus, Hermes and pantheon-app fetch the same token the same way. core-api exempts that route from its own guard so callers can fetch a token they can't present yet. Heimdall never talks to Portunus directly. After a miss or a mismatch Heimdall re-reads the token, at most once a minute, so vaulting or rotating it needs no restart. Concurrent requests share one read.
3. **Nothing configured: fail closed.** Every write answers `503` and Heimdall warns at startup. Reads keep working.

**Local development only:** with no token configured, `HEIMDALL_ALLOW_UNAUTHENTICATED_WRITES=1` lets writes through without a token, and Heimdall prints a warning at startup. The flag is ignored as soon as a token source is set. Never set it on a machine others can reach.

Why fail closed: an unconfigured Heimdall that accepted writes would leave the fleet open by default, which is exactly the gap PANT-828 Q8 closed. The `503` names the missing configuration, so a misconfigured deployment shows up on the first write rather than silently allowing everyone.

## Callers

| Caller | How it authenticates |
|---|---|
| Dashboard (`GET /`) | Its writes send `X-Pantheon-Operator-Token`. On the first `401` the page asks the operator for the token once, keeps it in that browser's `localStorage` (`heimdall.operatorToken`) and retries. A second `401` forgets the stored token. |
| MCP server, `heimdall` CLI | Run in-process against the SQLite database, not over HTTP, so they need no token. Access to the database file is the trust boundary there; keep `HEIMDALL_DB_PATH` readable only by the operator. |
| Desktop app (Tauri) | Runs the same server as a sidecar and only reads `GET /desktop-icon`. Its dashboard writes prompt for the token like the browser. To avoid the prompt, put `PANTHEON_OPERATOR_TOKEN` in the app's `.env`. |
| Pantheon core-api (route client, lane sync, lane breaker, fleet switches), the autopilot, the fleet guard (`hive_scaler.py`) | They live in pantheon-v2 and must send the token on their Heimdall writes before a Heimdall with this guard is deployed. Tracked in PANT-2118. |

## Other boundaries

- Lane credentials resolve through `credential_ref`. API-created lane tokens are stored in the state DB and never returned by any API. See [Configuration](configuration.md#credential-security).
- The chat routes `/v1/*` check the caller's address as well as its app token: only loopback, or exact addresses listed in `HEIMDALL_CHAT_ALLOWED_ADDRESSES`. When Heimdall runs in a container, a request from the host usually arrives from the container network's gateway address, not loopback, so list that address. Don't list an address other machines can send from. Request and answer texts are never logged or stored.
- In the Pantheon deployment, the HTTP port is published on `127.0.0.1` only. The token check is a second layer, not a replacement for keeping the port off public networks.
