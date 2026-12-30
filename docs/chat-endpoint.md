# Chat endpoint: connecting an app

Heimdall answers chat requests in OpenAI's format on this computer, using whichever lane is healthy (heimdall#184, PANT-3819). An app such as Sosia, GigRadar, Suada or Cardea points a plain OpenAI client at Heimdall. It never holds a provider key or a sign-in. Heimdall chooses the lane with its usual routing, and if a lane turns out to be out of credit before the answer starts, the request moves on to the next lane.

## Connecting in three steps

1. **The owner creates a token for the app** (this needs the operator token, the same as any other write):

    ```bash
    curl -s -X POST http://127.0.0.1:4870/apps \
      -H "X-Pantheon-Operator-Token: $PANTHEON_OPERATOR_TOKEN" \
      -H 'content-type: application/json' -d '{"name":"sosia"}'
    # {"app_id":"app_...","name":"sosia","token":"hdl_app_...","created_at":"..."}
    ```

    The token is shown once. Heimdall keeps only its SHA-256, so a lost token can't be recovered; create a new app instead. Store it the way you store other secrets (Portunus).

2. **The app checks that this Heimdall can do it.** `GET /health` is open and reports:

    ```json
    {"status":"ok","chat":{"chat_completions":"/v1/chat/completions","models":"/v1/models",
      "app_token_required":true,"local_only":true,"available":true}}
    ```

    An older Heimdall has no `chat` field, and its `/v1/models` returns 404. `available` is true when at least one lane that can serve chat is usable right now.

3. **The app uses any OpenAI client** with `base_url = http://127.0.0.1:4870/v1` and its app token as the API key:

    ```ts
    import OpenAI from "openai";
    const client = new OpenAI({ baseURL: "http://127.0.0.1:4870/v1", apiKey: process.env.HEIMDALL_APP_TOKEN });
    const stream = await client.chat.completions.create({
      model: "auto",            // or a model id from GET /v1/models
      stream: true,
      messages: [{ role: "user", content: "Hello" }],
      tools: [/* OpenAI function tools, optional */],
    });
    for await (const chunk of stream) process.stdout.write(chunk.choices[0]?.delta?.content ?? "");
    ```

    ```python
    from openai import OpenAI
    client = OpenAI(base_url="http://127.0.0.1:4870/v1", api_key=os.environ["HEIMDALL_APP_TOKEN"])
    ```

## Routes

| Route | Who | What |
| --- | --- | --- |
| `GET /health` | anyone | Says whether chat is offered here (see above). |
| `GET /v1/models` | local + app token | OpenAI model list: `auto`, then each model a chat-capable lane serves. Each entry has `heimdall.available`, `heimdall.tool_calls` and `heimdall.lanes[]` (`lane_id`, `provider`, `status`, `available`, `tool_calls`, and `tool_calls_reason` when tool calls aren't supported). Top-level `heimdall.excluded_lanes[]` lists lanes that can't serve chat at all, each with a `reason`. |
| `POST /v1/chat/completions` | local + app token | OpenAI chat completions with `stream` true or false, `tools` / `tool_choice`, and `stream_options.include_usage`. Other OpenAI fields pass through to the provider unchanged. |
| `POST /apps` | operator token | Creates an app and returns its token once. |
| `GET /apps` | open read, like the rest of Heimdall's reads | Lists apps (`app_id`, `name`, `enabled`, `created_at`, `last_used_at`, `disabled_at`) and usage (`requests`, `by_lane`). Tokens are never listed. |
| `POST /apps/:id/disable`, `POST /apps/:id/enable` | operator token | Switches an app off or back on. A disabled app gets `403 app_disabled`. |

### Choosing the model and task type

- `model: "auto"` (also `heimdall` or `heimdall/auto`), or leaving `model` out, lets routing pick the lane and that lane's model.
- A model id from `/v1/models` limits the request to lanes that serve that model.
- `heimdall: {"task_type": "build"}` (default `build`; any task type `/route` accepts) picks the routing profile. Heimdall removes this field before it calls the provider.

### Which model and lane answered

Every answer says where it came from:

- Headers: `X-Heimdall-Lane`, `X-Heimdall-Provider`, `X-Heimdall-Model`.
- `model` in the body (and in each stream chunk) is the provider model that answered.
- A `heimdall` field in the body (and in each chunk): `{"lane_id", "provider", "model", "failed_over_from": [{"lane_id", "outcome"}]}`. `failed_over_from` appears only when an earlier lane failed first.

### Failover

Heimdall reads the first event from a lane before it sends anything to the app. If that lane fails first with out of credit (402, or a quota 429), rate limiting, an auth failure or a 5xx/network error, Heimdall:

- records the lane's state, the same way a passive signal does: `out_of_credit` / `degraded` / `down` with a fixed reason and any limit reported, then asks for a probe (`chat_failure`);
- moves to the next lane routing offers.

A request the provider rejects as malformed (another 4xx) goes back to the app without being retried. Once the answer has started, a failure ends the stream with an OpenAI `error` event and is not retried. When every lane fails, the app gets the last failure's status with `error.type: "heimdall_lanes_exhausted"` and the lanes tried. With no lane at all, it gets `503 heimdall_no_route`.

## Who may call it

- **This computer only.** `/v1/*` answers requests from loopback addresses only (`127.0.0.0/8`, `::1`). Anything else gets `403 not_local`, even with a valid token. When Heimdall itself runs in a container (as in the Pantheon deployment), requests from apps on the host usually arrive from the container network's gateway address, not from loopback. To allow those, or an app in another container on the same machine, list that address in `HEIMDALL_CHAT_ALLOWED_ADDRESSES` (comma separated, exact addresses, e.g. `172.17.0.1`). Heimdall sends no CORS headers, so web pages in a browser can't read the answers.
- **One token per app.** No token or an unknown token gets `401` (`missing_app_token` / `invalid_app_token`). The operator token does not open chat.

## Which lanes can answer

| Lane | Chat | Tool calls |
| --- | --- | --- |
| codex (OpenAI Platform API key), grok, kimi, openrouter, gemini, ollama | Yes, through the provider's OpenAI-compatible chat endpoint with the lane's key | Yes |
| claude with an API key | Yes, through Anthropic's OpenAI SDK compatibility endpoint (`https://api.anthropic.com/v1/chat/completions`). **Not verified live yet:** no Anthropic API key lane was available while this was built. | Yes, as far as that endpoint supports them |
| claude with a plan sign-in (`sk-ant-oat01-…`) | Yes, text only, through the owner's own `claude` command (below) | **No.** The lane is skipped for requests that carry `tools` or tool messages, and `/v1/models` says why. |
| codex signed in with ChatGPT (`auth.json`) | No: the codex CLI has no chat-completions mode. Listed under `excluded_lanes`. | — |
| subq | No: its OpenAI compatibility is not verified. Listed under `excluded_lanes`. | — |

### Claude plan lanes

Only the shared subscription is eligible for local chat. See [subscription lending and migration](configuration.md#subscription-lending) before upgrading.

Claude plans are used only the way the health check already uses them: Heimdall runs the owner's own, unchanged `claude` command on the owner's own computer, for the owner's own apps. The plan's sign-in token is never used for direct API calls, and must not be shared with other people ([Anthropic's terms](https://code.claude.com/docs/en/legal-and-compliance)). Don't expose this endpoint to anyone else.

The command runs with its own tools switched off:

```text
claude -p --output-format stream-json --verbose --include-partial-messages \
  --tools "" --no-chrome --strict-mcp-config --setting-sources "" \
  --no-session-persistence --max-turns 1 --model <model> --system-prompt <fixed>
```

- The conversation goes in on stdin, never on the command line.
- The command runs in a fresh, empty directory that is removed afterwards.
- Heimdall checks the tool list in the command's first (`init`) event. If it names any tool or MCP server, the run is stopped and counts as a lane failure.
- Without `--no-chrome`, browser tools came in (claude 2.1.358).
- `HEIMDALL_CLAUDE_COMMAND` sets the command (default `claude`).

Because the command can't hand a tool call back to the app, Claude plan lanes don't take tool calls.

## What is never stored

Request and answer texts are never written to logs, telemetry or the database. Heimdall records:

- per request, a `chat_completion` telemetry event with `app_id`, `lane_id`, `model`, `outcome` and `stream`;
- the app's `last_used_at`;
- for a lane failure, its state with a fixed reason (for example `chat request failed: out of credit (402)`), never the provider's or the CLI's own text.

A test sends a marker word through a failover, a stream, a tool call and a bad request, then checks that it appears in no console or stdout/stderr line, no telemetry row and no byte of the SQLite file or its WAL (`src/api/chat-api.test.ts`).
