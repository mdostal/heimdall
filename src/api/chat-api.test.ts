// PANT-3819 (heimdall#184): the local chat endpoint, end to end over HTTP.
//
// A fake provider runs as a real local HTTP server that speaks OpenAI's
// streamed chat format, and the real OpenAiCompatibleBackend talks to it
// (only the URL is rewritten). The app side is a plain OpenAI-format client:
// fetch with `Authorization: Bearer <app token>`, reading SSE `data:` lines.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";

import { createHttpServer } from "./http-server.js";
import { createChatRoutes, isLocalRequest } from "./chat-routes.js";
import { createChatBackends } from "../core/chat/service.js";
import { LaneRegistry, type LaneDeclaration } from "../core/lane-registry.js";
import { StateStore } from "../core/state-store.js";
import { TEST_OPERATOR_TOKEN, useTestOperatorToken } from "../../test/helpers/operator-token.js";
import type { ChatBackend } from "../core/chat/types.js";
import { configureLaneSharing, DEFAULT_LANE_SHARING } from "../core/lane-sharing.js";

// The lanes below named claude@team are shared by config (PANT-4999).
configureLaneSharing({ ...DEFAULT_LANE_SHARING, shared_lanes: ["claude@team"] });

useTestOperatorToken();

const MARKER = "ZEBRAQUARTZ7781";

interface Upstream {
  url: string;
  requests: Array<{ authorization: string | undefined; body: any }>;
  close(): Promise<void>;
}

/** A provider that answers by credential: "key-broke" is out of credit, anything else answers. */
async function startUpstream(): Promise<Upstream> {
  const requests: Upstream["requests"] = [];
  const server: Server = createServer((req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      requests.push({ authorization: req.headers.authorization, body });
      if (req.headers.authorization === "Bearer key-broke") {
        res.writeHead(402, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Insufficient credits. Add more using https://example.test/credits" } }));
        return;
      }
      if (req.headers.authorization === "Bearer key-bad-request") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "messages[0].content is invalid" } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      const base = { id: "up-1", object: "chat.completion.chunk", created: 1, model: body.model };
      const lastUser = [...body.messages].reverse().find((m: any) => m.role === "user")?.content ?? "";
      if (Array.isArray(body.tools) && body.tools.length > 0) {
        send({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "get_weather", arguments: "" } }] }, finish_reason: null }] });
        send({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "{\"city\":" } }] }, finish_reason: null }] });
        send({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "\"Oslo\"}" } }] }, finish_reason: null }] });
        send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
      } else {
        send({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "echo: " }, finish_reason: null }] });
        send({ ...base, choices: [{ index: 0, delta: { content: String(lastUser) }, finish_reason: null }] });
        send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
      }
      send({ ...base, choices: [], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } });
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1/chat/completions`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

interface Ctx {
  base: string;
  store: StateStore;
  upstream: Upstream;
  operator: (method: string, path: string, body?: unknown) => Promise<Response>;
  newApp: (name?: string) => Promise<{ app_id: string; token: string }>;
}

async function withHeimdall(
  lanes: LaneDeclaration[],
  fn: (ctx: Ctx) => Promise<void>,
  opts: { dbPath?: string; host?: string; claudeCli?: ChatBackend; allowedAddresses?: Set<string> } = {},
): Promise<void> {
  const upstream = await startUpstream();
  const store = new StateStore(opts.dbPath ?? ":memory:");
  const registry = new LaneRegistry(lanes, { resolve: (ref: string) => ref } as never);
  const observed_at = new Date().toISOString();
  for (const lane of registry.list()) {
    store.upsertLane({ lane_id: lane.lane_id, provider: lane.provider, credential_ref: lane.credential_ref });
    store.recordStatus({ lane_id: lane.lane_id, status: "up", reason: null, reset_at: null, signal_source: "passive", observed_at });
  }
  // Every provider URL goes to the fake upstream; the backend itself is real.
  const fetchToUpstream = ((_url: string | URL | Request, init?: RequestInit) => fetch(upstream.url, init)) as typeof fetch;
  const backends = createChatBackends({ fetchImpl: fetchToUpstream, ...(opts.claudeCli ? { claudeCli: opts.claudeCli } : {}) });
  const chat = createChatRoutes(registry, store, { backends, allowedAddresses: opts.allowedAddresses ?? new Set() });
  const offline = (async () => new Response("{}", { status: 503 })) as typeof fetch;
  const server = createHttpServer(registry, store, undefined, undefined, offline, undefined, undefined, undefined, undefined, "http://127.0.0.1:9", false, undefined, undefined, chat);
  await new Promise<void>((resolve) => server.listen(0, opts.host ?? "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;
  const operator = (method: string, p: string, body?: unknown) =>
    fetch(`${base}${p}`, { method, headers: { "content-type": "application/json", "x-pantheon-operator-token": TEST_OPERATOR_TOKEN }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const newApp = async (name = "sosia") => {
    const res = await operator("POST", "/apps", { name });
    assert.equal(res.status, 201);
    return (await res.json()) as { app_id: string; token: string };
  };
  try {
    await fn({ base, store, upstream, operator, newApp });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await upstream.close();
    store.close();
  }
}

/** What a plain OpenAI client does for `stream: true`: read `data:` lines until [DONE]. */
async function readSse(res: Response): Promise<any[]> {
  const text = await res.text();
  const out: any[] = [];
  for (const block of text.split("\n\n")) {
    const line = block.trim();
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (data === "[DONE]") {
      out.push("[DONE]");
      continue;
    }
    out.push(JSON.parse(data));
  }
  return out;
}

const chatRequest = (base: string, token: string | null, body: unknown) =>
  fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });

const WEATHER_TOOL = { type: "function", function: { name: "get_weather", description: "weather", parameters: { type: "object", properties: { city: { type: "string" } } } } };

const TWO_LANES: LaneDeclaration[] = [
  { lane_id: "grok-first", provider: "grok", credential_ref: "key-good-a", model: "grok-4", priority: 0 },
  { lane_id: "kimi-second", provider: "kimi", credential_ref: "key-good-b", model: "kimi-k2", priority: 1 },
];

test("a plain OpenAI client gets a streamed answer and a streamed tool call, and the answer names its lane and model", async () => {
  await withHeimdall(TWO_LANES, async ({ base, newApp, upstream }) => {
    const { token } = await newApp();

    const res = await chatRequest(base, token, { model: "auto", stream: true, stream_options: { include_usage: true }, messages: [{ role: "user", content: "hello there" }] });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
    assert.equal(res.headers.get("x-heimdall-lane"), "grok-first");
    assert.equal(res.headers.get("x-heimdall-model"), "grok-4");
    const chunks = await readSse(res);
    assert.equal(chunks.at(-1), "[DONE]");
    const objects = chunks.filter((c) => c !== "[DONE]");
    assert.ok(objects.every((c) => c.object === "chat.completion.chunk" && c.model === "grok-4" && c.heimdall.lane_id === "grok-first"));
    assert.equal(objects[0].choices[0].delta.role, "assistant");
    const text = objects.flatMap((c) => c.choices).map((ch: any) => ch.delta.content ?? "").join("");
    assert.equal(text, "echo: hello there");
    assert.equal(objects.flatMap((c) => c.choices).find((ch: any) => ch.finish_reason)?.finish_reason, "stop");
    assert.deepEqual(objects.at(-1).usage, { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 });
    // The app's token never goes upstream; the lane's own key does.
    assert.equal(upstream.requests[0].authorization, "Bearer key-good-a");
    assert.equal(upstream.requests[0].body.model, "grok-4");
    assert.equal(upstream.requests[0].body.stream, true);

    const toolRes = await chatRequest(base, token, { stream: true, tools: [WEATHER_TOOL], messages: [{ role: "user", content: "weather in Oslo?" }] });
    assert.equal(toolRes.status, 200);
    const toolChunks = (await readSse(toolRes)).filter((c) => c !== "[DONE]");
    const calls = new Map<number, { id: string; name: string; args: string }>();
    for (const ch of toolChunks.flatMap((c) => c.choices)) {
      for (const call of ch.delta.tool_calls ?? []) {
        const e = calls.get(call.index) ?? { id: "", name: "", args: "" };
        if (call.id) e.id = call.id;
        e.name += call.function?.name ?? "";
        e.args += call.function?.arguments ?? "";
        calls.set(call.index, e);
      }
    }
    assert.deepEqual([...calls.values()], [{ id: "call_1", name: "get_weather", args: "{\"city\":\"Oslo\"}" }]);
    assert.equal(toolChunks.flatMap((c) => c.choices).find((ch: any) => ch.finish_reason)?.finish_reason, "tool_calls");
    assert.deepEqual(upstream.requests[1].body.tools, [WEATHER_TOOL]);
  });
});

test("without stream the answer is one chat.completion, tool calls assembled", async () => {
  await withHeimdall(TWO_LANES, async ({ base, newApp }) => {
    const { token } = await newApp();
    const res = await chatRequest(base, token, { model: "auto", tools: [WEATHER_TOOL], messages: [{ role: "user", content: "weather?" }] });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.object, "chat.completion");
    assert.equal(body.model, "grok-4");
    assert.deepEqual(body.heimdall, { lane_id: "grok-first", provider: "grok", model: "grok-4" });
    assert.equal(body.choices[0].finish_reason, "tool_calls");
    assert.equal(body.choices[0].message.content, null);
    assert.deepEqual(body.choices[0].message.tool_calls, [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: "{\"city\":\"Oslo\"}" } }]);
  });
});

test("with the first lane out of credit, the answer comes from the second, and the first is marked out_of_credit", async () => {
  const lanes: LaneDeclaration[] = [
    { lane_id: "grok-first", provider: "grok", credential_ref: "key-broke", model: "grok-4", priority: 0 },
    { lane_id: "kimi-second", provider: "kimi", credential_ref: "key-good-b", model: "kimi-k2", priority: 1 },
  ];
  await withHeimdall(lanes, async ({ base, newApp, store, upstream }) => {
    const { token } = await newApp();
    const res = await chatRequest(base, token, { stream: true, messages: [{ role: "user", content: "hi" }] });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-heimdall-lane"), "kimi-second");
    assert.equal(res.headers.get("x-heimdall-model"), "kimi-k2");
    const chunks = (await readSse(res)).filter((c) => c !== "[DONE]");
    assert.deepEqual(chunks[0].heimdall.failed_over_from, [{ lane_id: "grok-first", outcome: "out_of_credit" }]);
    assert.equal(chunks.flatMap((c) => c.choices).map((ch: any) => ch.delta.content ?? "").join(""), "echo: hi");
    assert.deepEqual(upstream.requests.map((r) => r.authorization), ["Bearer key-broke", "Bearer key-good-b"]);
    const status = store.getCurrentStatus("grok-first");
    assert.equal(status?.status, "out_of_credit");
    assert.equal(status?.reason, "chat request failed: out of credit (402)");

    // The next request doesn't try the broke lane again: routing skips it.
    const again = await chatRequest(base, token, { messages: [{ role: "user", content: "hi" }] });
    assert.equal(again.headers.get("x-heimdall-lane"), "kimi-second");
    assert.equal(upstream.requests.length, 3);
  });
});

test("when every lane is out of credit the app gets an OpenAI-shaped error naming the lanes tried", async () => {
  const lanes: LaneDeclaration[] = [
    { lane_id: "grok-first", provider: "grok", credential_ref: "key-broke", model: "grok-4", priority: 0 },
    { lane_id: "kimi-second", provider: "kimi", credential_ref: "key-broke", model: "kimi-k2", priority: 1 },
  ];
  await withHeimdall(lanes, async ({ base, newApp }) => {
    const { token } = await newApp();
    const res = await chatRequest(base, token, { stream: true, messages: [{ role: "user", content: "hi" }] });
    assert.equal(res.status, 402);
    const body = await res.json();
    assert.equal(body.error.type, "heimdall_lanes_exhausted");
    assert.deepEqual(body.error.attempts.map((a: any) => a.lane_id), ["grok-first", "kimi-second"]);

    const none = await chatRequest(base, token, { messages: [{ role: "user", content: "hi" }] });
    assert.equal(none.status, 503);
    assert.equal((await none.json()).error.code, "no_route");
  });
});

test("a request the provider refuses as malformed is not retried on another lane", async () => {
  const lanes: LaneDeclaration[] = [
    { lane_id: "grok-first", provider: "grok", credential_ref: "key-bad-request", model: "grok-4", priority: 0 },
    { lane_id: "kimi-second", provider: "kimi", credential_ref: "key-good-b", model: "kimi-k2", priority: 1 },
  ];
  await withHeimdall(lanes, async ({ base, newApp, upstream, store }) => {
    const { token } = await newApp();
    const res = await chatRequest(base, token, { messages: [{ role: "user", content: "hi" }] });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.message, "messages[0].content is invalid");
    assert.equal(upstream.requests.length, 1);
    assert.equal(store.getCurrentStatus("grok-first")?.status, "up");
  });
});

test("a marker word in the request and the answer is in no log line, telemetry row or database byte", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "heimdall-chat-marker-"));
  const dbPath = path.join(dir, "state.db");
  const logged: string[] = [];
  const originals = { log: console.log, error: console.error, warn: console.warn, info: console.info, debug: console.debug };
  const capture = (...args: unknown[]) => logged.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  const stdoutWrite = process.stdout.write.bind(process.stdout);
  const stderrWrite = process.stderr.write.bind(process.stderr);
  console.log = console.error = console.warn = console.info = console.debug = capture;
  (process.stdout as any).write = (chunk: any, ...rest: any[]) => { logged.push(String(chunk)); return stdoutWrite(chunk, ...rest); };
  (process.stderr as any).write = (chunk: any, ...rest: any[]) => { logged.push(String(chunk)); return stderrWrite(chunk, ...rest); };
  const lanes: LaneDeclaration[] = [
    { lane_id: "grok-first", provider: "grok", credential_ref: "key-broke", model: "grok-4", priority: 0 },
    { lane_id: "kimi-second", provider: "kimi", credential_ref: "key-good-b", model: "kimi-k2", priority: 1 },
  ];
  try {
    await withHeimdall(lanes, async ({ base, newApp, store, operator }) => {
      const { token } = await newApp();
      // Streamed, through a failover, so the answer (which echoes the marker) is relayed.
      const streamed = await chatRequest(base, token, { stream: true, messages: [{ role: "system", content: `system ${MARKER}` }, { role: "user", content: `say ${MARKER}` }] });
      const streamedText = await streamed.text();
      assert.ok(streamedText.includes(MARKER), "the app itself does get its answer back");
      const plain = await chatRequest(base, token, { messages: [{ role: "user", content: `again ${MARKER}` }] });
      assert.ok(JSON.stringify(await plain.json()).includes(MARKER));
      const tools = await chatRequest(base, token, { tools: [WEATHER_TOOL], messages: [{ role: "user", content: `tool ${MARKER}` }] });
      assert.equal(tools.status, 200);
      await tools.text();
      // Bad request bodies are not echoed into logs either.
      await chatRequest(base, token, { messages: `not an array ${MARKER}` });

      const telemetry = JSON.stringify(store.listRecentTelemetryEvents(500));
      assert.ok(telemetry.includes("chat_completion"));
      assert.ok(!telemetry.includes(MARKER));
      const apps = await (await operator("GET", "/apps")).text();
      assert.ok(!apps.includes(MARKER));
      assert.ok(JSON.parse(apps).apps[0].usage.requests >= 3);
    }, { dbPath });
  } finally {
    Object.assign(console, originals);
    (process.stdout as any).write = stdoutWrite;
    (process.stderr as any).write = stderrWrite;
  }
  try {
    assert.ok(!logged.join("\n").includes(MARKER), "no log line carries the marker");
    const files = readdirSync(dir);
    assert.ok(files.includes("state.db"));
    for (const file of files) {
      const bytes = readFileSync(path.join(dir, file));
      assert.ok(!bytes.includes(Buffer.from(MARKER)), `${file} carries the marker`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no app token, an unknown token, a switched-off app or the operator token alone is refused", async () => {
  await withHeimdall(TWO_LANES, async ({ base, newApp, operator, upstream }) => {
    const body = { messages: [{ role: "user", content: "hi" }] };
    // The test helper adds the operator token to this request: it still doesn't open chat.
    const missing = await chatRequest(base, null, body);
    assert.equal(missing.status, 401);
    assert.equal((await missing.json()).error.code, "missing_app_token");

    const unknown = await chatRequest(base, "hdl_app_not-a-real-token", body);
    assert.equal(unknown.status, 401);
    assert.equal((await unknown.json()).error.code, "invalid_app_token");

    const models = await fetch(`${base}/v1/models`);
    assert.equal(models.status, 401);

    const { app_id, token } = await newApp("gigradar");
    assert.equal((await chatRequest(base, token, body)).status, 200);
    assert.equal((await operator("POST", `/apps/${app_id}/disable`)).status, 200);
    const disabled = await chatRequest(base, token, body);
    assert.equal(disabled.status, 403);
    assert.equal((await disabled.json()).error.code, "app_disabled");
    const listed = (await (await fetch(`${base}/apps`)).json()).apps;
    assert.deepEqual(listed.map((a: any) => [a.name, a.enabled, a.usage.requests]), [["gigradar", false, 1]]);
    assert.ok(!JSON.stringify(listed).includes(token), "the token is never listed");
    assert.equal((await operator("POST", `/apps/${app_id}/enable`)).status, 200);
    assert.equal((await chatRequest(base, token, body)).status, 200);
    assert.equal((await operator("POST", "/apps/nope/disable")).status, 404);
    assert.equal(upstream.requests.length, 2);
  });
});

test("creating an app needs the operator token", async () => {
  await withHeimdall(TWO_LANES, async ({ base }) => {
    const res = await fetch(`${base}/apps`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer wrong" }, body: JSON.stringify({ name: "x" }) });
    assert.equal(res.status, 401);
  });
});

function nonLoopbackAddress(): string | null {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal) return entry.address;
    }
  }
  return null;
}

test("a request from another computer is refused, even with a valid app token", async (t) => {
  const address = nonLoopbackAddress();
  if (!address) {
    t.skip("no non-loopback interface on this machine");
    return;
  }
  await withHeimdall(TWO_LANES, async ({ base, newApp, upstream }) => {
    const { token } = await newApp();
    const port = new URL(base).port;
    const remote = await fetch(`http://${address}:${port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(remote.status, 403);
    assert.equal((await remote.json()).error.code, "not_local");
    const remoteModels = await fetch(`http://${address}:${port}/v1/models`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(remoteModels.status, 403);
    assert.equal(upstream.requests.length, 0);
    // The same request from this computer is answered.
    assert.equal((await chatRequest(base, token, { messages: [{ role: "user", content: "hi" }] })).status, 200);
  }, { host: "0.0.0.0" });
});

test("isLocalRequest: loopback, or an address the owner listed", () => {
  const req = (remoteAddress: string) => ({ socket: { remoteAddress } }) as unknown as IncomingMessage;
  assert.equal(isLocalRequest(req("127.0.0.1"), new Set()), true);
  assert.equal(isLocalRequest(req("::1"), new Set()), true);
  assert.equal(isLocalRequest(req("::ffff:127.0.0.1"), new Set()), true);
  assert.equal(isLocalRequest(req("192.168.1.20"), new Set()), false);
  assert.equal(isLocalRequest(req("::ffff:172.17.0.1"), new Set(["172.17.0.1"])), true);
});

test("GET /v1/models and /health tell an app what this Heimdall can do", async () => {
  const lanes: LaneDeclaration[] = [
    { lane_id: "grok-first", provider: "grok", credential_ref: "key-good-a", model: "grok-4" },
    { lane_id: "claude@team", provider: "claude", credential_ref: "sk-ant-oat01-plan", model: "claude-opus-5-5" },
    { lane_id: "subq-lane", provider: "subq", credential_ref: "key-subq", model: "subq-1" },
    { lane_id: "codex-chatgpt", provider: "codex", credential_ref: "{\"tokens\":{}}", model: "gpt-5" },
  ];
  await withHeimdall(lanes, async ({ base, newApp }) => {
    const health = await (await fetch(`${base}/health`)).json();
    assert.deepEqual(health.chat, { chat_completions: "/v1/chat/completions", models: "/v1/models", app_token_required: true, local_only: true, available: true });

    const { token } = await newApp();
    const models = await (await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer ${token}` } })).json();
    assert.equal(models.object, "list");
    const ids = models.data.map((m: any) => m.id);
    assert.deepEqual(ids, ["auto", "grok-4", "claude-opus-5-5"]);
    const claude = models.data.find((m: any) => m.id === "claude-opus-5-5");
    assert.equal(claude.heimdall.tool_calls, false);
    assert.match(claude.heimdall.lanes[0].tool_calls_reason, /tool calls are not supported/);
    assert.equal(models.data.find((m: any) => m.id === "grok-4").heimdall.tool_calls, true);
    assert.deepEqual(models.heimdall.excluded_lanes.map((l: any) => l.lane_id), ["subq-lane", "codex-chatgpt"]);
  });
});

test("a request with tools skips a Claude plan lane; a text request can use it", async () => {
  const lanes: LaneDeclaration[] = [
    { lane_id: "claude@team", provider: "claude", credential_ref: "sk-ant-oat01-plan", model: "claude-opus-5-5", priority: 0 },
    { lane_id: "grok-second", provider: "grok", credential_ref: "key-good-a", model: "grok-4", priority: 1 },
  ];
  const seen: string[] = [];
  const fakeCli: ChatBackend = {
    kind: "claude_cli",
    supportsTools: false,
    unsupported: (request) => (request.wantsTools ? "tool calls are not supported on this lane" : null),
    async start(lane, model) {
      seen.push(`${lane.lane_id}:${model}`);
      return (async function* () {
        yield { type: "delta" as const, delta: { content: "from the plan" }, finish_reason: null };
        yield { type: "delta" as const, delta: {}, finish_reason: "stop" };
      })();
    },
  };
  await withHeimdall(lanes, async ({ base, newApp }) => {
    const { token } = await newApp();
    const withTools = await chatRequest(base, token, { tools: [WEATHER_TOOL], messages: [{ role: "user", content: "weather?" }] });
    assert.equal(withTools.headers.get("x-heimdall-lane"), "grok-second");
    await withTools.text();
    const text = await chatRequest(base, token, { messages: [{ role: "user", content: "hi" }] });
    assert.equal(text.headers.get("x-heimdall-lane"), "claude@team");
    assert.equal((await text.json()).choices[0].message.content, "from the plan");
    assert.deepEqual(seen, ["claude@team:claude-opus-5-5"]);

    const pinned = await chatRequest(base, token, { model: "grok-4", messages: [{ role: "user", content: "hi" }] });
    assert.equal(pinned.headers.get("x-heimdall-lane"), "grok-second");
    await pinned.text();
    const unknownModel = await chatRequest(base, token, { model: "nope-1", messages: [{ role: "user", content: "hi" }] });
    assert.equal(unknownModel.status, 503);
  }, { claudeCli: fakeCli });
});

test("bad bodies get OpenAI-shaped 400s", async () => {
  await withHeimdall(TWO_LANES, async ({ base, newApp }) => {
    const { token } = await newApp();
    for (const body of [{}, { messages: [] }, { messages: [{ content: "no role" }] }, { n: 2, messages: [{ role: "user", content: "x" }] }, { heimdall: { task_type: "nap" }, messages: [{ role: "user", content: "x" }] }]) {
      const res = await chatRequest(base, token, body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal((await res.json()).error.type, "invalid_request_error");
    }
    const res = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: "{not json" });
    assert.equal(res.status, 400);
  });
});


