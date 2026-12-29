// PANT-3819 (heimdall#184): lanes whose provider speaks OpenAI's chat format.
//
// The request is forwarded with the lane's own key; the app never sees it.
// Heimdall always asks the provider to stream and re-wraps the stream, so a
// non-streaming app request is assembled from the same events.

import { parseCreditExhaustion } from "../error-parser.js";
import { ChatFailureError, type ChatBackend, type ChatEvent, type ChatFailure, type ChatLane, type ChatRequest } from "./types.js";

export interface OpenAiCompatibleTarget {
  url: string;
  headers: Record<string, string>;
}

export type TargetResolver = (lane: ChatLane) => OpenAiCompatibleTarget;

const bearer = (url: string): TargetResolver => (lane) => ({
  url,
  headers: { authorization: `Bearer ${lane.credential}` },
});

/** Same default the ollama probe uses when the credential isn't a URL. */
const DEFAULT_OLLAMA_BASE_URL = "http://localhost:11434";

/**
 * The chat URL per provider. Each is the provider's documented
 * OpenAI-compatible endpoint, at the same host its health probe already
 * calls. Anthropic's is its "OpenAI SDK compatibility" endpoint, used only
 * with API keys, never with a plan sign-in (see claude-cli.ts for plans).
 */
export const OPENAI_COMPATIBLE_TARGETS: Record<string, TargetResolver> = {
  codex: bearer("https://api.openai.com/v1/chat/completions"),
  grok: bearer("https://api.x.ai/v1/chat/completions"),
  kimi: bearer("https://api.moonshot.ai/v1/chat/completions"),
  openrouter: bearer("https://openrouter.ai/api/v1/chat/completions"),
  gemini: bearer("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions"),
  claude: bearer("https://api.anthropic.com/v1/chat/completions"),
  ollama: (lane) => {
    const base = lane.credential.startsWith("http://") || lane.credential.startsWith("https://")
      ? lane.credential.replace(/\/+$/, "")
      : DEFAULT_OLLAMA_BASE_URL;
    return { url: `${base}/v1/chat/completions`, headers: {} };
  },
};

export class OpenAiCompatibleBackend implements ChatBackend {
  readonly kind = "openai_compatible";
  readonly supportsTools = true;

  unsupported(): string | null {
    return null;
  }

  constructor(
    private readonly target: TargetResolver,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async start(lane: ChatLane, model: string, request: ChatRequest, signal: AbortSignal): Promise<AsyncIterable<ChatEvent>> {
    const { url, headers } = this.target(lane);
    const body = { ...request.body, model, stream: true };
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json", accept: "text/event-stream" },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      if (signal.aborted) throw err;
      throw new ChatFailureError({
        kind: "unavailable",
        http_status: 502,
        reason: "chat request could not reach the provider",
        error_code: "network_error",
        reset_at: null,
      });
    }
    if (!response.ok) {
      throw new ChatFailureError(await classifyHttpFailure(response));
    }
    if (!response.body) {
      throw new ChatFailureError({
        kind: "unavailable", http_status: 502, reason: "provider answered with an empty body", error_code: "server_error", reset_at: null,
      });
    }
    return readOpenAiStream(response.body);
  }
}

/** Retry-After as an absolute time, when the provider sent seconds or an HTTP date. */
function retryAfter(response: Response, now: Date): string | null {
  const raw = response.headers.get("retry-after");
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return new Date(now.getTime() + seconds * 1000).toISOString();
  const date = Date.parse(raw);
  return Number.isNaN(date) ? null : new Date(date).toISOString();
}

const QUOTA_RE = /insufficient[_ ]quota|quota exceeded|exceeded your current quota|usage limit|spend limit/i;

export async function classifyHttpFailure(response: Response, now: Date = new Date()): Promise<ChatFailure> {
  const text = await response.text().catch(() => "");
  let clientMessage = `provider answered ${response.status}`;
  try {
    const parsed = JSON.parse(text) as { error?: { message?: unknown } | string; message?: unknown };
    const message = typeof parsed.error === "string" ? parsed.error : parsed.error?.message ?? parsed.message;
    if (typeof message === "string" && message.trim() !== "") clientMessage = message.trim();
  } catch {
    // Not JSON: keep the generic message.
  }
  const status = response.status;
  const credit = status === 402 || parseCreditExhaustion(text) !== null;
  if (credit) {
    return {
      kind: "out_of_credit", http_status: 402, reason: `chat request failed: out of credit (${status})`,
      error_code: "billing_error", reset_at: null, client_message: clientMessage,
    };
  }
  if (status === 429) {
    const quota = QUOTA_RE.test(text);
    return {
      kind: quota ? "out_of_credit" : "rate_limited",
      http_status: 429,
      reason: quota ? "chat request failed: quota exceeded (429)" : "chat request failed: rate limited (429)",
      error_code: quota ? "quota_exceeded" : "rate_limit",
      reset_at: retryAfter(response, now),
      client_message: clientMessage,
    };
  }
  if (status === 401 || status === 403) {
    return { kind: "auth_failed", http_status: 502, reason: `chat request failed: auth failed (${status})`, error_code: "auth_failed", reset_at: null };
  }
  if (status >= 500) {
    return { kind: "unavailable", http_status: 502, reason: `chat request failed: server error (${status})`, error_code: "server_error", reset_at: null };
  }
  // Any other 4xx is about the request itself: another lane would refuse it too.
  return { kind: "rejected", http_status: status, reason: `chat request rejected (${status})`, error_code: "unknown", reset_at: null, client_message: clientMessage };
}

/** Splits an SSE byte stream into `data:` payloads. */
export async function* sseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let boundary: number;
    while ((boundary = buffer.search(/\r?\n\r?\n/)) >= 0) {
      const rawEvent = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary).replace(/^\r?\n\r?\n/, "");
      const data = rawEvent
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n");
      if (data !== "") yield data;
    }
  }
  buffer += decoder.decode();
  const tail = buffer
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).replace(/^ /, ""))
    .join("\n");
  if (tail !== "") yield tail;
}

interface OpenAiChunk {
  choices?: Array<{ delta?: Record<string, unknown>; finish_reason?: string | null }>;
  usage?: Record<string, unknown> | null;
  error?: { message?: unknown; code?: unknown } | string;
}

async function* readOpenAiStream(body: ReadableStream<Uint8Array>): AsyncGenerator<ChatEvent> {
  for await (const data of sseData(body)) {
    if (data.trim() === "[DONE]") return;
    let chunk: OpenAiChunk;
    try {
      chunk = JSON.parse(data) as OpenAiChunk;
    } catch {
      continue;
    }
    if (chunk.error) {
      // Some providers (OpenRouter) send an error inside a 200 stream. Before
      // the first event this still lets the caller move on to the next lane.
      const message = typeof chunk.error === "string" ? chunk.error : String(chunk.error.message ?? "provider error");
      const credit = parseCreditExhaustion(message) !== null;
      throw new ChatFailureError({
        kind: credit ? "out_of_credit" : "unavailable",
        http_status: credit ? 402 : 502,
        reason: credit ? "chat stream failed: out of credit" : "chat stream failed: provider error",
        error_code: credit ? "billing_error" : "server_error",
        reset_at: null,
        client_message: message,
      });
    }
    const choice = chunk.choices?.[0];
    if (choice) {
      const raw = choice.delta ?? {};
      const delta: ChatEvent & { type: "delta" } = { type: "delta", delta: {}, finish_reason: choice.finish_reason ?? null };
      if (typeof raw.content === "string" && raw.content !== "") delta.delta.content = raw.content;
      if (Array.isArray(raw.tool_calls) && raw.tool_calls.length > 0) delta.delta.tool_calls = raw.tool_calls as never;
      if (delta.delta.content !== undefined || delta.delta.tool_calls !== undefined || delta.finish_reason !== null) yield delta;
    }
    if (chunk.usage) yield { type: "usage", usage: chunk.usage };
  }
}
