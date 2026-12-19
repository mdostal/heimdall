// Passive observation — REQ-01 mechanism. Deliberately provider-agnostic: it
// knows nothing about Claude/Codex specifically. Provider-specific extraction
// (e.g. which header names to read) lives in each provider's adapters
// (public-status/*.ts, active-probe/*.ts), not here.
//
// This is a pure function over a normalized "last response" shape — callers
// are responsible for normalizing a raw provider response/error into
// ResponseLike before calling observePassiveSignal.

import type { ErrorCode } from "../status-model.js";
import type { LimitObservation } from "../limits.js";

export interface ResponseLike {
  ok: boolean;
  statusCode?: number;
  /** Normalized error classification, e.g. "rate_limit_error" | "billing_error". */
  errorType?: string;
  /** An absolute ISO-8601 reset timestamp, if the response exposed one. */
  resetAt?: string | null;
  /** PANT-2109: resetAt is the no-reset fallback window, not a provider value. */
  resetAtFallback?: boolean;
  message?: string;
  /** A verdict the caller already classified (e.g. a reported route outcome
   * run through error-parser). When set it wins over the errorType /
   * statusCode heuristics below, which only see a thin normalized shape. */
  classifiedStatus?: PassiveSignalValue;
  errorCode?: ErrorCode | null;
  /** heimdall#142: limits the response named (e.g. a per-model weekly sub-limit). */
  limits?: LimitObservation[];
}

export type PassiveSignalValue = "up" | "degraded" | "down" | "out_of_credit";

export interface PassiveSignal {
  status: PassiveSignalValue;
  reset_at: string | null;
  reason: string | null;
  error_code?: ErrorCode | null;
  /** PANT-2109: reset_at is the no-reset fallback window, not a provider value. */
  reset_at_fallback?: boolean;
  limits?: LimitObservation[];
}

/**
 * Returns null ("no signal") when there's nothing recent to observe — callers
 * (lhs-03d's escalation logic) decide what to do about that; this function
 * never fabricates a state out of absence.
 */
export function observePassiveSignal(response: ResponseLike | null): PassiveSignal | null {
  if (!response) return null;

  if (response.classifiedStatus) {
    return {
      status: response.classifiedStatus,
      reset_at: response.resetAt ?? null,
      reason: response.message ?? null,
      error_code: response.errorCode ?? null,
      ...(response.resetAtFallback ? { reset_at_fallback: true } : {}),
      ...(response.limits ? { limits: response.limits } : {}),
    };
  }

  if (response.errorType === "billing_error") {
    return {
      status: "out_of_credit",
      reset_at: response.resetAt ?? null,
      reason: response.message ?? "billing error",
    };
  }

  if (response.errorType === "rate_limit_error") {
    return {
      status: "degraded",
      reset_at: response.resetAt ?? null,
      reason: response.message ?? "rate limited",
    };
  }

  if (response.statusCode !== undefined && response.statusCode >= 500) {
    return {
      status: "down",
      reset_at: null,
      reason: response.message ?? `server error ${response.statusCode}`,
    };
  }

  if (response.ok) {
    return { status: "up", reset_at: null, reason: null };
  }

  return {
    status: "degraded",
    reset_at: response.resetAt ?? null,
    reason: response.message ?? "unrecognized error",
  };
}
