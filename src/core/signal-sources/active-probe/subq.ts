// SubQ active-probe adapter — PANT-2961 (heimdall#121, Pantheon PANT-1105).
//
// Uses GET https://api.subq.ai/v1/models as the minimal-cost real call, the
// same list-models liveness check active-probe/kimi.ts and grok.ts use.
// Bearer auth. Checked against the live service 2026-10-16: 200 with one
// model, `subq-snap-preview`. The credential is Portunus `provider=subq,
// project=ffevents`, injected as SUBQ_API_KEY.
//
// Only the statuses that could be confirmed are mapped:
//   200            -> up
//   401 / 403      -> down, auth_failed
//   429            -> degraded, rate_limit, reset_at null (no documented
//                     reset header was found, so none is read; a guessed
//                     timestamp is worse than an honest null)
//   5xx / network  -> down
// Anything else falls through to degraded/unknown.
//
// UNCONFIRMED (flagged, same honesty posture as openrouter.ts): whether the
// API signals credit exhaustion (out_of_credit) at all, or in what shape.
// Billing is input-only (0.05 USD per 1M input tokens, output free). No
// status code or error body is mapped to out_of_credit until one is
// confirmed; an unrecognised status (e.g. a 402) lands in the degraded/
// unknown fallback rather than a guessed classification. The error body
// shape is also unconfirmed, so it is not parsed.
//
// No public-status/subq.ts exists — no machine-readable public status feed
// was found. lane-pipeline.ts pairs this probe with an honest always-up
// public-status stub, as it does for openrouter.

import type { ErrorCode } from "../../status-model.js";

export type ProbeStatusValue = "up" | "down" | "out_of_credit" | "degraded";

export interface ProbeResult {
  status: ProbeStatusValue;
  reset_at: string | null;
  reason: string | null;
  error_code: ErrorCode | null;
}

export const SUBQ_MODELS_URL = "https://api.subq.ai/v1/models";

export async function probeSubqLane(
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ProbeResult> {
  let response: Response;
  try {
    response = await fetchImpl(SUBQ_MODELS_URL, {
      method: "GET",
      headers: { authorization: `Bearer ${apiKey}` },
    });
  } catch (err) {
    return {
      status: "down",
      reset_at: null,
      reason: `probe request failed: ${err instanceof Error ? err.message : String(err)}`,
      error_code: "network_error",
    };
  }

  if (response.status === 401 || response.status === 403) {
    return { status: "down", reset_at: null, reason: `auth failed (${response.status})`, error_code: "auth_failed" };
  }

  if (response.status === 429) {
    return { status: "degraded", reset_at: null, reason: "rate limited (429)", error_code: "rate_limit" };
  }

  if (response.status >= 500) {
    return { status: "down", reset_at: null, reason: `server error (${response.status})`, error_code: "server_error" };
  }

  if (response.ok) {
    return { status: "up", reset_at: null, reason: null, error_code: null };
  }

  return { status: "degraded", reset_at: null, reason: `unexpected status ${response.status}`, error_code: "unknown" };
}
