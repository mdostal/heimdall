// PANT-3819 (heimdall#184): one chat request, answered on a healthy lane.
//
// Heimdall's own routing (getRouteVerdict) picks the lane. The first event of
// the answer is pulled before anything is sent to the app, so a lane that is
// out of credit (or rate limited, signed out, unreachable) before the answer
// starts is recorded and the next lane is tried. Once the first event is out,
// the answer stays on that lane.
//
// Nothing here logs, stores or labels request or answer text: lane statuses
// get fixed Heimdall reasons, telemetry gets ids and outcomes only.

import type { Lane, LaneRegistry } from "../lane-registry.js";
import { requestProbe } from "../probe-triggers.js";
import { getRouteVerdict, type TaskType } from "../route-selector.js";
import type { StateStore } from "../state-store.js";
import { ClaudeCliBackend, CLAUDE_CLI_NO_TOOLS_REASON, isClaudePlanCredential } from "./claude-cli.js";
import { OPENAI_COMPATIBLE_TARGETS, OpenAiCompatibleBackend } from "./openai-compatible.js";
import { ChatFailureError, type ChatBackend, type ChatEvent, type ChatFailure, type ChatMessage, type ChatRequest } from "./types.js";

export type BackendChoice = { backend: ChatBackend } | { backend: null; reason: string };

export interface ChatBackends {
  forLane(lane: Lane): BackendChoice;
}

export const SUBQ_EXCLUDED_REASON = "SubQ lanes are not offered for chat: their OpenAI compatibility is not verified.";
export const CODEX_CHATGPT_EXCLUDED_REASON =
  "Codex lanes signed in with ChatGPT (auth.json) run the codex CLI, which has no chat-completions mode; only Platform API key lanes are offered.";

/** The default mapping from a lane to the backend that answers on it. */
export function createChatBackends(options: { fetchImpl?: typeof fetch; claudeCli?: ChatBackend } = {}): ChatBackends {
  const claudeCli = options.claudeCli ?? new ClaudeCliBackend();
  const compatible = new Map<string, ChatBackend>();
  for (const [provider, target] of Object.entries(OPENAI_COMPATIBLE_TARGETS)) {
    compatible.set(provider, new OpenAiCompatibleBackend(target, options.fetchImpl ?? ((...args) => fetch(...args))));
  }
  return {
    forLane(lane: Lane): BackendChoice {
      if (lane.credential === null) return { backend: null, reason: "lane has no credential" };
      if (lane.provider === "claude" && isClaudePlanCredential(lane.credential)) return { backend: claudeCli };
      if (lane.provider === "codex" && lane.credential.trim().startsWith("{")) return { backend: null, reason: CODEX_CHATGPT_EXCLUDED_REASON };
      if (lane.provider === "subq") return { backend: null, reason: SUBQ_EXCLUDED_REASON };
      const backend = compatible.get(lane.provider);
      return backend ? { backend } : { backend: null, reason: `provider ${lane.provider} has no chat adapter` };
    },
  };
}

/** Every model a lane can be asked for by name. */
export function laneModels(lane: Lane): string[] {
  const ids = new Set<string>([lane.model, ...lane.models.map((m) => m.id)].filter((id) => id !== ""));
  return [...ids];
}

/** Model names that mean "let Heimdall choose". */
export const AUTO_MODELS: ReadonlySet<string> = new Set(["auto", "heimdall", "heimdall/auto"]);

export interface ChatAttempt {
  lane_id: string;
  outcome: ChatFailure["kind"];
}

export type ChatStartResult =
  | {
      ok: true;
      lane: Lane;
      model: string;
      first: ChatEvent | null;
      rest: AsyncIterator<ChatEvent>;
      attempts: ChatAttempt[];
    }
  | {
      ok: false;
      status: number;
      error: { message: string; type: string; code: string; attempts?: ChatAttempt[]; skipped?: Array<{ lane_id: string; reason: string }> };
    };

export interface ChatServiceOptions {
  taskType: TaskType;
  /** A specific model, or null to let routing choose. */
  model: string | null;
  signal: AbortSignal;
  now?: () => Date;
}

/** Records what a failed attempt says about the lane. Fixed reasons only. */
export function recordChatFailure(store: StateStore, laneId: string, failure: ChatFailure, now: Date): void {
  const observedAt = now.toISOString();
  if (failure.limit) store.recordLimit(laneId, failure.limit, "passive", observedAt);
  const modelScoped = failure.limit?.scope === "model";
  const status =
    failure.kind === "out_of_credit" ? "out_of_credit" :
    failure.kind === "rate_limited" ? "degraded" :
    failure.kind === "auth_failed" ? "down" : null;
  if (status !== null && !modelScoped) {
    store.recordStatus({
      lane_id: laneId,
      status,
      reset_at: failure.reset_at,
      reason: failure.reason,
      error_code: failure.error_code,
      signal_source: "passive",
      observed_at: observedAt,
    });
  }
  if (failure.kind !== "rejected") requestProbe(laneId, "chat_failure");
}

export class ChatService {
  constructor(
    private readonly registry: LaneRegistry,
    private readonly store: StateStore,
    private readonly backends: ChatBackends,
  ) {}

  async start(request: ChatRequest, options: ChatServiceOptions): Promise<ChatStartResult> {
    const now = options.now ?? (() => new Date());
    const skip = new Set<string>();
    const skipped: Array<{ lane_id: string; reason: string }> = [];
    for (const lane of this.registry.list()) {
      const choice = this.backends.forLane(lane);
      const reason =
        choice.backend === null ? choice.reason :
        options.model !== null && !laneModels(lane).includes(options.model) ? `lane does not serve model ${options.model}` :
        choice.backend.unsupported(request);
      if (reason !== null) {
        skip.add(lane.lane_id);
        if (lane.credential !== null) skipped.push({ lane_id: lane.lane_id, reason });
      }
    }

    const attempts: ChatAttempt[] = [];
    let lastFailure: ChatFailure | null = null;
    for (;;) {
      const verdict = getRouteVerdict(options.taskType, this.registry, this.store, { excludeLanes: skip, now: now() });
      if (verdict.verdict !== "route") break;
      const lane = this.registry.get(verdict.route.lane_id);
      if (!lane || lane.credential === null) {
        skip.add(verdict.route.lane_id);
        continue;
      }
      skip.add(lane.lane_id);
      const choice = this.backends.forLane(lane);
      if (choice.backend === null) continue;
      const model = options.model ?? verdict.route.model;
      try {
        const iterable = await choice.backend.start({ lane_id: lane.lane_id, provider: lane.provider, credential: lane.credential }, model, request, options.signal);
        const rest = iterable[Symbol.asyncIterator]();
        const first = await rest.next();
        return { ok: true, lane, model, first: first.done ? null : first.value, rest, attempts };
      } catch (err) {
        if (options.signal.aborted) throw err;
        const failure: ChatFailure = err instanceof ChatFailureError
          ? err.failure
          : { kind: "unavailable", http_status: 502, reason: "chat request failed unexpectedly", error_code: "unknown", reset_at: null };
        attempts.push({ lane_id: lane.lane_id, outcome: failure.kind });
        recordChatFailure(this.store, lane.lane_id, failure, now());
        if (failure.kind === "rejected") {
          return {
            ok: false,
            status: failure.http_status,
            error: { message: failure.client_message ?? "the provider rejected the request", type: "invalid_request_error", code: "provider_rejected", attempts },
          };
        }
        lastFailure = failure;
      }
    }

    if (lastFailure) {
      return {
        ok: false,
        status: lastFailure.http_status,
        error: {
          message: `no lane could answer: ${attempts.length} lane(s) tried, the last was ${lastFailure.kind.replace("_", " ")}`,
          type: "heimdall_lanes_exhausted",
          code: lastFailure.kind,
          attempts,
          ...(skipped.length > 0 ? { skipped } : {}),
        },
      };
    }
    const toolsOnly = request.wantsTools && skipped.some((s) => s.reason === CLAUDE_CLI_NO_TOOLS_REASON);
    return {
      ok: false,
      status: 503,
      error: {
        message: toolsOnly
          ? "no healthy lane can answer this request with tool calls"
          : "no healthy lane can answer this request right now",
        type: "heimdall_no_route",
        code: "no_route",
        ...(skipped.length > 0 ? { skipped } : {}),
      },
    };
  }
}

/** Builds the adapter-facing request from the app's OpenAI body. Returns an error message when the body is unusable. */
export function parseChatBody(raw: unknown): { ok: true; request: ChatRequest; model: string | null; stream: boolean; includeUsage: boolean; taskType: TaskType } | { ok: false; message: string; param?: string } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, message: "body must be a JSON object" };
  const body = { ...(raw as Record<string, unknown>) };
  const messages = body.messages;
  if (!Array.isArray(messages) || messages.length === 0) return { ok: false, message: "messages must be a non-empty array", param: "messages" };
  for (const message of messages) {
    if (!message || typeof message !== "object" || typeof (message as { role?: unknown }).role !== "string") {
      return { ok: false, message: "every message needs a string role", param: "messages" };
    }
  }
  if (body.n !== undefined && body.n !== 1) return { ok: false, message: "only n=1 is supported", param: "n" };
  if (body.model !== undefined && typeof body.model !== "string") return { ok: false, message: "model must be a string", param: "model" };
  let taskType: TaskType = "build";
  const heimdall = body.heimdall;
  if (heimdall !== undefined) {
    if (heimdall === null || typeof heimdall !== "object") return { ok: false, message: "heimdall must be an object", param: "heimdall" };
    const t = (heimdall as { task_type?: unknown }).task_type;
    if (t !== undefined) {
      if (t !== "planning" && t !== "build" && t !== "review") return { ok: false, message: "heimdall.task_type must be planning, build or review", param: "heimdall.task_type" };
      taskType = t;
    }
  }
  delete body.heimdall;
  const stream = body.stream === true;
  const streamOptions = body.stream_options as { include_usage?: unknown } | undefined;
  const includeUsage = streamOptions?.include_usage === true;
  delete body.stream;
  delete body.stream_options;
  const requested = typeof body.model === "string" && body.model.trim() !== "" && !AUTO_MODELS.has(body.model.trim()) ? body.model.trim() : null;
  delete body.model;
  const tools = body.tools;
  const wantsTools = Array.isArray(tools) && tools.length > 0 || (messages as ChatMessage[]).some((m) => m.role === "tool" || m.tool_calls !== undefined);
  return { ok: true, request: { body, messages: messages as ChatMessage[], wantsTools }, model: requested, stream, includeUsage, taskType };
}

/** Assembles streamed events into one assistant message, for apps that didn't ask to stream. */
export class ChatAccumulator {
  content = "";
  sawContent = false;
  finishReason: string | null = null;
  usage: Record<string, unknown> | null = null;
  private readonly toolCalls = new Map<number, { id: string; type: "function"; function: { name: string; arguments: string } }>();

  add(event: ChatEvent): void {
    if (event.type === "usage") {
      this.usage = event.usage;
      return;
    }
    if (event.delta.content !== undefined) {
      this.content += event.delta.content;
      this.sawContent = true;
    }
    for (const call of event.delta.tool_calls ?? []) {
      const entry = this.toolCalls.get(call.index) ?? { id: "", type: "function" as const, function: { name: "", arguments: "" } };
      if (call.id) entry.id = call.id;
      if (call.function?.name) entry.function.name += call.function.name;
      if (call.function?.arguments) entry.function.arguments += call.function.arguments;
      this.toolCalls.set(call.index, entry);
    }
    if (event.finish_reason) this.finishReason = event.finish_reason;
  }

  message(): Record<string, unknown> {
    const calls = [...this.toolCalls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
    return {
      role: "assistant",
      content: this.sawContent || calls.length === 0 ? this.content : null,
      ...(calls.length > 0 ? { tool_calls: calls } : {}),
    };
  }
}
