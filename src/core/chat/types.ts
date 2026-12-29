// PANT-3819 (heimdall#184): shared shapes for the local chat endpoint.
//
// Every lane adapter turns its provider's answer into ChatEvents. The HTTP
// layer wraps those into OpenAI chat.completion(.chunk) objects, so the app
// sees one format whichever lane answered.

import type { LimitObservation } from "../limits.js";
import type { ErrorCode } from "../status-model.js";

/** One tool-call fragment, as in OpenAI's streamed `delta.tool_calls`. */
export interface ToolCallDelta {
  index: number;
  id?: string;
  type?: "function";
  function?: { name?: string; arguments?: string };
}

export interface ChatDelta {
  role?: "assistant";
  content?: string;
  tool_calls?: ToolCallDelta[];
}

export type ChatEvent =
  | { type: "delta"; delta: ChatDelta; finish_reason: string | null }
  | { type: "usage"; usage: Record<string, unknown> };

/**
 * Why a lane could not answer. `reason` is fixed text written by Heimdall,
 * never the provider's error body, because it is stored in lane history and
 * a provider error can quote the request. `client_message` goes only to the
 * app in the HTTP response.
 */
export type ChatFailureKind = "out_of_credit" | "rate_limited" | "auth_failed" | "unavailable" | "rejected";

export interface ChatFailure {
  kind: ChatFailureKind;
  /** HTTP status to answer with when this is the last lane tried (or `rejected`). */
  http_status: number;
  reason: string;
  error_code: ErrorCode;
  reset_at: string | null;
  client_message?: string;
  /** Set when only one model on the lane is capped: the lane stays up, the limit is recorded. */
  limit?: LimitObservation;
}

export class ChatFailureError extends Error {
  constructor(readonly failure: ChatFailure) {
    super(failure.reason);
    this.name = "ChatFailureError";
  }
}

/** The request as an adapter sees it: the app's OpenAI body, minus Heimdall's own fields. */
export interface ChatRequest {
  body: Record<string, unknown>;
  messages: ChatMessage[];
  wantsTools: boolean;
}

export interface ChatMessage {
  role: string;
  content?: unknown;
  name?: string;
  tool_calls?: unknown;
  tool_call_id?: string;
}

export interface ChatLane {
  lane_id: string;
  provider: string;
  credential: string;
}

export interface ChatBackend {
  readonly kind: string;
  readonly supportsTools: boolean;
  /** Why this backend can't serve the request (tools, images ...), or null when it can. */
  unsupported(request: ChatRequest): string | null;
  /**
   * Starts the answer. Errors that happen before the first event are thrown
   * as ChatFailureError from the iterator (or from this call), which is what
   * lets the caller move to the next lane.
   */
  start(lane: ChatLane, model: string, request: ChatRequest, signal: AbortSignal): Promise<AsyncIterable<ChatEvent>>;
}
