---
title: Getting Started
nav_order: 2
---

# Getting Started
{: .no_toc }

<details open markdown="block">
  <summary>Table of contents</summary>
  {: .text-delta }
1. TOC
{:toc}
</details>

## Prerequisites

- **Node.js** >= 22.13.0
- A running [Multica](https://github.com/firefly-events/multica) workspace (optional: Heimdall reports lane status to it)
- At least one LLM API credential (Claude, Codex, Gemini, Kimi, OpenRouter, or a local Ollama instance)

## Install

### Option 1 — Clone and run locally

```bash
git clone https://github.com/mdostal/heimdall.git
cd heimdall
npm install
```

### Option 2 — Prebuilt release (after owner-approved publication)

```bash
curl -fsSL https://mdostal.github.io/heimdall/install.sh | bash
heimdall --help
heimdall serve
```

The installer downloads `pantheon-heimdall.tgz` from the latest release.
It needs Node and npm, but no Git checkout or TypeScript compiler. Agent
registration is optional: run `heimdall agent init` when you want it.

On first standalone server start, Heimdall creates a token in
`~/.heimdall/operator-token` and prints the file location. Paste its contents
into the dashboard prompt to add lanes or change settings. API clients send
`Authorization: Bearer <token>`. No Pantheon environment variables are needed.
The token survives restarts and is never printed. Set
`HEIMDALL_OPERATOR_TOKEN_FILE` to choose another private file location.
If the file cannot be created or read securely, writes remain closed.

API-created lanes currently require a service restart before they appear in
the active registry. After adding a lane, stop and restart `heimdall serve`,
then switch it off in the dashboard or POST `{"state":"disabled"}` to
`/lanes/<lane-id>/override` with the same token.

Release maintainers: see [release preparation](release-preparation.md).

## First-time setup

### 1. Create your `.env`

```bash
cp .env.example .env
```

Open `.env` and fill in at least one lane. Example for a single Claude lane:

```dotenv
HEIMDALL_LANE_1_ID=claude@you
HEIMDALL_LANE_1_PROVIDER=claude
HEIMDALL_LANE_1_MODEL=claude-sonnet
HEIMDALL_LANE_1_CREDENTIAL_REF=MY_CLAUDE_TOKEN
MY_CLAUDE_TOKEN=sk-ant-...
```

See the [Configuration Reference](configuration.md) for the full list of env vars.

### 2. Register the MCP server (optional but recommended)

If you want LLM agents to query Heimdall directly via MCP:

**Claude Code:**
```bash
claude mcp add heimdall -- node /path/to/heimdall/bin/heimdall-mcp.js
```

**Codex:**
```bash
codex mcp add heimdall node /path/to/heimdall/bin/heimdall-mcp.js
```

Or use the built-in agent setup command:
```bash
npx heimdall agent init
```

## Start the service

```bash
npm run dev          # development mode (tsx watch)
npm start            # compiled JS
```

The service binds to `http://localhost:4870` by default. Override with `PORT=<n>` in `.env`.

Verify it's running:
```bash
curl http://localhost:4870/healthz
# {"ok":true}
```

Check lane status:
```bash
curl http://localhost:4870/lanes
```

## Quick smoke test

```bash
# Get a route for a task
curl -X POST -H "X-Pantheon-Operator-Token: $PANTHEON_OPERATOR_TOKEN" http://localhost:4870/route \
  -H 'Content-Type: application/json' \
  -d '{"task_id":"smoke-01","task_type":"code"}'
```

A response like `{"chosen_lane":"claude@you","rationale":"..."}` means everything is wired up.

## Next steps

- [Configuration Reference](configuration.md) — tune every knob
- [Lane Management](lane-management.md) — add more lanes, override health
- [Operations Guide](operations.md) — run in production
