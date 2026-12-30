import { subscription } from "../core/lending.js";
// PANT-3819 (heimdall#184): the local chat endpoint.
//
//   POST /v1/chat/completions  OpenAI's format, streamed or not, tool calls included
//   GET  /v1/models            what can be asked for, and which lanes can do tool calls
//   GET  /health               whether this Heimdall has the chat endpoint at all
//   POST /apps, GET /apps, POST /apps/:id/disable|enable   per-app tokens (operator)
//
// The /v1 routes take an app token (`Authorization: Bearer hdl_app_...`), not
// the operator token, and answer only requests from this computer (loopback,
// or an address listed in HEIMDALL_CHAT_ALLOWED_ADDRESSES for a container
// setup). The app never sees a provider key or a plan sign-in.
//
// Request and answer texts are never logged, put in telemetry or stored. The
// only record of a chat request is a telemetry row with app, lane, model and
// outcome, and the app's last_used_at.

import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { authenticateChatApp, createChatApp } from "../core/chat/app-tokens.js";
import { ChatAccumulator, ChatService, createChatBackends, laneModels, parseChatBody, type ChatBackends } from "../core/chat/service.js";
import { ChatFailureError, type ChatEvent } from "../core/chat/types.js";
import type { LaneRegistry } from "../core/lane-registry.js";
import type { StateStore } from "../core/state-store.js";

/** Chat bodies carry whole conversations; larger than the 1 MiB other routes allow. */
export const MAX_CHAT_BODY_BYTES = 8 * 1024 * 1024;

const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

export function parseAllowedAddresses(raw: string | undefined): Set<string> {
  return new Set((raw ?? "").split(",").map((entry) => entry.trim()).filter((entry) => entry !== ""));
}

export function isLocalRequest(req: IncomingMessage, allowed: ReadonlySet<string>): boolean {
  const address = req.socket.remoteAddress ?? "";
  return LOOPBACK.has(address) || address.startsWith("127.") || allowed.has(address) || allowed.has(address.replace(/^::ffff:/, ""));
}

export interface ChatRoutesOptions {
  backends?: ChatBackends;
  fetchImpl?: typeof fetch;
  allowedAddresses?: ReadonlySet<string>;
  now?: () => Date;
}

type Json = (res: ServerResponse, code: number, body: unknown) => void;

const sendJson: Json = (res, code, body) => {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

function openAiError(res: ServerResponse, code: number, message: string, type: string, errorCode: string, extra: Record<string, unknown> = {}): void {
  sendJson(res, code, { error: { message, type, code: errorCode, param: null, ...extra } });
}

/** Collects a body up to maxBytes. The text stays in memory only. */
function readBody(req: IncomingMessage, maxBytes: number): Promise<{ ok: true; data: unknown } | { ok: false; error: "payload_too_large" | "invalid_json" }> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (value: { ok: true; data: unknown } | { ok: false; error: "payload_too_large" | "invalid_json" }) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      settle({ ok: false, error: "payload_too_large" });
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBytes) {
        chunks.length = 0;
        settle({ ok: false, error: "payload_too_large" });
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        settle({ ok: true, data: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") });
      } catch {
        settle({ ok: false, error: "invalid_json" });
      }
    });
    req.on("error", () => settle({ ok: false, error: "invalid_json" }));
  });
}

export interface ChatRoutes {
  /** Routes that skip the operator token: the /v1 chat routes and GET /health. True when handled. */
  handlePublic(req: IncomingMessage, res: ServerResponse): boolean;
  /** /apps management, behind the operator token like every other write. True when handled. */
  handleOperator(req: IncomingMessage, res: ServerResponse): boolean;
}

export function createChatRoutes(registry: LaneRegistry, store: StateStore, options: ChatRoutesOptions = {}): ChatRoutes {
  const backends = options.backends ?? createChatBackends({ fetchImpl: options.fetchImpl });
  const service = new ChatService(registry, store, backends);
  const allowed = options.allowedAddresses ?? parseAllowedAddresses(process.env.HEIMDALL_CHAT_ALLOWED_ADDRESSES);
  const now = options.now ?? (() => new Date());

  const record = (appId: string, laneId: string, model: string, outcome: string, stream: boolean): void => {
    try {
      store.recordTelemetryEvent("chat_completion", { app_id: appId, lane_id: laneId, model, outcome, stream: String(stream) });
      store.touchChatApp(appId, now().toISOString());
    } catch (err) {
      console.error("[chat] could not record usage:", err instanceof Error ? err.name : "error");
    }
  };

  /** Local + app token. Answers the refusal itself and returns null when refused. */
  const admit = (req: IncomingMessage, res: ServerResponse): { app_id: string } | null => {
    if (!isLocalRequest(req, allowed)) {
      openAiError(res, 403, "this endpoint only answers requests from this computer", "permission_error", "not_local");
      return null;
    }
    const auth = authenticateChatApp(store, req);
    if (!auth.ok) {
      const message =
        auth.error === "missing_app_token" ? "an app token is required (Authorization: Bearer hdl_app_...)" :
        auth.error === "invalid_app_token" ? "the app token is not known to this Heimdall" :
        "this app has been switched off by the owner";
      openAiError(res, auth.status, message, auth.status === 401 ? "authentication_error" : "permission_error", auth.error);
      return null;
    }
    return { app_id: auth.app.app_id };
  };

  const modelsBody = () => {
    const excluded: Array<{ lane_id: string; provider: string; reason: string }> = [];
    const byModel = new Map<string, Array<Record<string, unknown>>>();
    let anyUsable = false;
    for (const lane of registry.list()) {
      if (subscription(lane) === "personal") continue;
      const choice = backends.forLane(lane);
      if (choice.backend === null) {
        excluded.push({ lane_id: lane.lane_id, provider: lane.provider, reason: choice.reason });
        continue;
      }
      const status = store.getCurrentStatus(lane.lane_id)?.status ?? "unknown";
      const override = store.getManualOverride(lane.lane_id);
      const available = override === "enabled" || (override !== "disabled" && status === "up");
      if (available) anyUsable = true;
      const toolsReason = choice.backend.supportsTools ? null : choice.backend.unsupported({ body: {}, messages: [], wantsTools: true });
      for (const model of laneModels(lane)) {
        const entry = {
          lane_id: lane.lane_id,
          provider: lane.provider,
          status,
          available,
          tool_calls: choice.backend.supportsTools,
          ...(toolsReason ? { tool_calls_reason: toolsReason } : {}),
        };
        byModel.set(model, [...(byModel.get(model) ?? []), entry]);
      }
    }
    const data = [
      {
        id: "auto",
        object: "model",
        created: 0,
        owned_by: "heimdall",
        heimdall: { description: "Heimdall picks a healthy lane with its current routing", available: anyUsable },
      },
      ...[...byModel.entries()].map(([id, lanes]) => ({
        id,
        object: "model",
        created: 0,
        owned_by: String(lanes[0].provider),
        heimdall: {
          available: lanes.some((l) => l.available === true),
          tool_calls: lanes.some((l) => l.tool_calls === true),
          lanes,
        },
      })),
    ];
    return { object: "list", data, heimdall: { chat_completions: true, excluded_lanes: excluded } };
  };

  const completions = async (req: IncomingMessage, res: ServerResponse, appId: string): Promise<void> => {
    const raw = await readBody(req, MAX_CHAT_BODY_BYTES);
    if (!raw.ok) {
      openAiError(res, raw.error === "payload_too_large" ? 413 : 400, raw.error === "payload_too_large" ? "request body too large" : "request body is not valid JSON", "invalid_request_error", raw.error);
      return;
    }
    const parsed = parseChatBody(raw.data);
    if (!parsed.ok) {
      openAiError(res, 400, parsed.message, "invalid_request_error", "invalid_request", parsed.param ? { param: parsed.param } : {});
      return;
    }
    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) abort.abort();
    });
    let started;
    try {
      started = await service.start(parsed.request, { taskType: parsed.taskType, model: parsed.model, signal: abort.signal, now });
    } catch {
      if (abort.signal.aborted) {
        record(appId, "none", parsed.model ?? "auto", "client_closed", parsed.stream);
        return;
      }
      record(appId, "none", parsed.model ?? "auto", "error", parsed.stream);
      openAiError(res, 500, "chat request failed inside Heimdall", "server_error", "internal_error");
      return;
    }
    if (!started.ok) {
      record(appId, started.error.attempts?.at(-1)?.lane_id ?? "none", parsed.model ?? "auto", started.error.code, parsed.stream);
      sendJson(res, started.status, { error: { ...started.error, param: null } });
      return;
    }

    const { lane, model, first, rest, attempts } = started;
    const id = `chatcmpl-${randomBytes(12).toString("hex")}`;
    const created = Math.floor(now().getTime() / 1000);
    const source = { lane_id: lane.lane_id, provider: lane.provider, model, ...(attempts.length > 0 ? { failed_over_from: attempts } : {}) };
    const headers = {
      "x-heimdall-lane": lane.lane_id,
      "x-heimdall-provider": lane.provider,
      "x-heimdall-model": model,
    };
    async function* events(): AsyncGenerator<ChatEvent> {
      if (first) yield first;
      for (;;) {
        const next = await rest.next();
        if (next.done) return;
        yield next.value;
      }
    }

    if (!parsed.stream) {
      const acc = new ChatAccumulator();
      try {
        for await (const event of events()) acc.add(event);
      } catch (err) {
        if (abort.signal.aborted) {
          record(appId, lane.lane_id, model, "client_closed", false);
          return;
        }
        const kind = err instanceof ChatFailureError ? err.failure.kind : "unavailable";
        record(appId, lane.lane_id, model, `failed_mid_answer:${kind}`, false);
        openAiError(res, 502, "the lane failed part-way through the answer", "server_error", "lane_failed_mid_answer", { heimdall: source });
        return;
      }
      record(appId, lane.lane_id, model, "ok", false);
      res.writeHead(200, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify({
        id,
        object: "chat.completion",
        created,
        model,
        choices: [{ index: 0, message: acc.message(), finish_reason: acc.finishReason ?? "stop", logprobs: null }],
        ...(acc.usage ? { usage: acc.usage } : {}),
        heimdall: source,
      }));
      return;
    }

    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      ...headers,
    });
    const chunk = (choices: unknown[], extra: Record<string, unknown> = {}) =>
      res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices, ...extra, heimdall: source })}\n\n`);
    chunk([{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null, logprobs: null }]);
    let usage: Record<string, unknown> | null = null;
    try {
      for await (const event of events()) {
        if (event.type === "usage") {
          usage = event.usage;
          continue;
        }
        chunk([{ index: 0, delta: event.delta, finish_reason: event.finish_reason, logprobs: null }]);
      }
    } catch (err) {
      if (abort.signal.aborted) {
        record(appId, lane.lane_id, model, "client_closed", true);
        return;
      }
      const kind = err instanceof ChatFailureError ? err.failure.kind : "unavailable";
      record(appId, lane.lane_id, model, `failed_mid_answer:${kind}`, true);
      res.write(`data: ${JSON.stringify({ error: { message: "the lane failed part-way through the answer", type: "server_error", code: "lane_failed_mid_answer" }, heimdall: source })}\n\n`);
      res.end();
      return;
    }
    if (parsed.includeUsage) chunk([], { usage });
    res.write("data: [DONE]\n\n");
    res.end();
    record(appId, lane.lane_id, model, "ok", true);
  };

  const appsList = () => {
    const usage = new Map<string, { requests: number; by_lane: Record<string, number> }>();
    for (const row of store.getTelemetryEventCounts("chat_completion")) {
      const appId = row.labels.app_id;
      if (!appId) continue;
      const entry = usage.get(appId) ?? { requests: 0, by_lane: {} };
      entry.requests += row.count;
      const laneId = row.labels.lane_id ?? "none";
      entry.by_lane[laneId] = (entry.by_lane[laneId] ?? 0) + row.count;
      usage.set(appId, entry);
    }
    return {
      apps: store.listChatApps().map((app) => ({
        ...app,
        enabled: app.disabled_at === null,
        usage: usage.get(app.app_id) ?? { requests: 0, by_lane: {} },
      })),
    };
  };

  const fail = (res: ServerResponse) => (err: unknown) => {
    console.error("[chat] request failed:", err instanceof Error ? err.name : "error");
    if (res.headersSent) res.destroy();
    else sendJson(res, 500, { error: "internal_error" });
  };

  return {
    handlePublic(req, res) {
      const path = (req.url ?? "").split("?")[0];
      if (req.method === "GET" && path === "/health") {
        const models = modelsBody();
        sendJson(res, 200, {
          status: "ok",
          chat: {
            chat_completions: "/v1/chat/completions",
            models: "/v1/models",
            app_token_required: true,
            local_only: true,
            available: models.data[0].heimdall.available,
          },
        });
        return true;
      }
      if (path === "/v1/models" && req.method === "GET") {
        if (admit(req, res)) sendJson(res, 200, modelsBody());
        return true;
      }
      if (path === "/v1/chat/completions") {
        if (req.method !== "POST") {
          openAiError(res, 405, "use POST", "invalid_request_error", "method_not_allowed");
          return true;
        }
        const app = admit(req, res);
        if (!app) {
          req.resume();
          return true;
        }
        completions(req, res, app.app_id).catch(fail(res));
        return true;
      }
      if (path.startsWith("/v1/")) {
        if (admit(req, res)) openAiError(res, 404, "not found", "invalid_request_error", "not_found");
        return true;
      }
      return false;
    },

    handleOperator(req, res) {
      const path = (req.url ?? "").split("?")[0];
      if (path === "/apps" && req.method === "GET") {
        sendJson(res, 200, appsList());
        return true;
      }
      if (path === "/apps" && req.method === "POST") {
        readBody(req, 64 * 1024).then((body) => {
          if (!body.ok) {
            sendJson(res, body.error === "payload_too_large" ? 413 : 400, { error: body.error });
            return;
          }
          const name = body.data && typeof body.data === "object" ? (body.data as { name?: unknown }).name : undefined;
          const result = createChatApp(store, name, now());
          if (!result.ok) {
            sendJson(res, 400, { error: result.error, message: result.message });
            return;
          }
          sendJson(res, 201, { ...result.app, enabled: true, note: "The token is shown once. Heimdall keeps only its hash." });
        }).catch(fail(res));
        return true;
      }
      const match = /^\/apps\/([^/]+)\/(disable|enable)$/.exec(path);
      if (match && req.method === "POST") {
        req.resume();
        const appId = decodeURIComponent(match[1]);
        const disable = match[2] === "disable";
        if (!store.setChatAppDisabled(appId, disable, now().toISOString())) {
          sendJson(res, 404, { error: "unknown_app", app_id: appId });
          return true;
        }
        sendJson(res, 200, { app_id: appId, enabled: !disable });
        return true;
      }
      return false;
    },
  };
}
