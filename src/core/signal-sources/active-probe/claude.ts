// Claude active-probe adapter — REQ-03 (hdl-csl-02 adds subscription-token
// support).
// Source: .pHive/epics/lane-health-status/docs/signal-inventory.md (lhs-00
// spike) — 402 = billing_error, 429 = rate_limit_error with structured
// anthropic-ratelimit-*-reset headers carrying an absolute reset timestamp.
//
// Uses GET /v1/models as the "minimal-cost real call" — it's an
// authenticated, lightweight list endpoint that proves the credential and
// the API are actually reachable without spending on a completion. Never
// just `--version` (PRD REQ-03's explicit requirement).
//
// hdl-csl-02: provider:"claude" lanes now support TWO credential shapes,
// auto-detected — a raw Anthropic API key (the original path below) and a
// Claude Code long-lived OAuth token (sk-ant-oat01-..., from
// `claude setup-token`). Anthropic's Messages API explicitly rejects the
// latter outside the genuine Claude Code client ("OAuth authentication is
// currently not supported") — confirmed via research, not assumed — so the
// correct, sanctioned integration path is shelling out to the real `claude`
// CLI itself, never spoofing the API directly. See
// .pHive/epics/hdl-claude-subscription-lanes/docs/research-brief.md — and
// its correction note below (probeClaudeSubscriptionLane) on which CLI
// subcommand actually validates the token vs. which one merely inspects it.

import { NodeCommandRunner, type CommandRunner } from "../../scheduler/command-runner.js";
import { parseClaudeCapSignal, type ClaudeCapSignal } from "../../error-parser.js";
import type { ErrorCode } from "../../status-model.js";
import { isModelScopedCap, limitFromClaudeCapSignal, type LimitObservation } from "../../limits.js";

export type ProbeStatusValue = "up" | "down" | "out_of_credit" | "degraded";

export interface ProbeResult {
  status: ProbeStatusValue;
  reset_at: string | null;
  reason: string | null;
  error_code: ErrorCode | null;
  /** PANT-2109: reset_at is the parser's no-reset fallback window, not a provider value. */
  reset_at_fallback?: boolean;
  /** heimdall#142: limits this probe observed (e.g. the Fable weekly sub-limit). */
  limits?: LimitObservation[];
}

const CLAUDE_MODELS_URL = "https://api.anthropic.com/v1/models";
const ANTHROPIC_API_VERSION = "2023-06-01";
const SUBSCRIPTION_TOKEN_PREFIX = "sk-ant-oat01-";

export async function probeClaudeLane(
  credential: string,
  fetchImpl: typeof fetch = fetch,
  commandRunner: CommandRunner = new NodeCommandRunner(),
): Promise<ProbeResult> {
  if (credential.startsWith(SUBSCRIPTION_TOKEN_PREFIX)) {
    return probeClaudeSubscriptionLane(credential, commandRunner);
  }
  return probeClaudeApiKeyLane(credential, fetchImpl);
}

// PANT-2954 (heimdall#141): GET /v1/models proves the key and the API, not
// the key's credit: a prepaid key with no credit left still lists models, so
// it probes `up` while every task on it fails "Credit balance is too low". So once a
// lane is flagged billing_error, LanePipeline asks this instead: a real
// one-token completion on the lane's own model, which a zero-credit key
// cannot pass. It only runs while the lane is flagged (the billing backoff is
// a day), so the cost is one token a day per out-of-credit key. A
// subscription token's normal probe is already a real completion. Returns
// null when credit can't be checked (no model id to call).
const CLAUDE_MESSAGES_URL = "https://api.anthropic.com/v1/messages";

export async function probeClaudeCredit(
  credential: string,
  model: string | null,
  fetchImpl: typeof fetch = fetch,
  commandRunner: CommandRunner = new NodeCommandRunner(),
): Promise<ProbeResult | null> {
  if (credential.startsWith(SUBSCRIPTION_TOKEN_PREFIX)) {
    return probeClaudeSubscriptionLane(credential, commandRunner);
  }
  if (!model) return null;
  let response: Response;
  try {
    response = await fetchImpl(CLAUDE_MESSAGES_URL, {
      method: "POST",
      headers: {
        "x-api-key": credential,
        "anthropic-version": ANTHROPIC_API_VERSION,
        "content-type": "application/json",
      },
      body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: "user", content: "OK" }] }),
    });
  } catch (err) {
    return {
      status: "down",
      reset_at: null,
      reason: `credit probe request failed: ${err instanceof Error ? err.message : String(err)}`,
      error_code: "network_error",
    };
  }
  if (response.ok) return { status: "up", reset_at: null, reason: null, error_code: null };
  return interpretErrorResponse(response);
}

// hdl-csl-02 CORRECTION (found via live adversarial testing, 2026-08-13):
// `claude auth status --json` is NOT a real liveness check — it reports
// loggedIn:true for a syntactically-shaped but entirely fabricated token,
// even in a fully isolated HOME with no keychain/cache to fall back to. It
// only checks the token's local shape, never validates it against
// Anthropic's servers. Confirmed instead: a real minimal completion call
// (`claude -p "..." --max-turns 1`) correctly rejects an invalid token
// ("Failed to authenticate. API Error: 401 OAuth access token is invalid.",
// non-zero exit) and correctly succeeds for a genuine token — verified live
// against both a fabricated token and a real long-lived token, in both an
// isolated environment AND a normal one with a separate real login already
// present (ruling out keychain fallback masking the result either way).
//
// UNLIKE every other adapter's free list-models-style check, this ONE real
// call costs a small amount of genuine inference — there is no free
// equivalent for validating a Claude Code OAuth token's liveness. Kept to
// the smallest reasonable prompt + --max-turns 1 (no tool use, no
// multi-turn loop) to minimize that cost, but it is not zero. Documented as
// an accepted, real tradeoff — see design-discussion.md's follow-up note on
// probe-frequency tuning for subscription lanes specifically.
const SUBSCRIPTION_PROBE_PROMPT = "reply with the single word OK";

// A weekly cap or a 5-hour session limit leaves the lane unusable until its
// reset time, so both read as out_of_credit rather than a transient 429.
function isQuotaCap(signal: ClaudeCapSignal | null): signal is ClaudeCapSignal {
  return signal?.kind === "weekly_limit" || signal?.kind === "session_limit";
}

// execFile (via CommandRunner) rejects on a non-zero exit code — the CLI's
// own exit code IS the liveness signal here; no stdout parsing needed for
// either outcome.
export async function probeClaudeSubscriptionLane(
  credential: string,
  commandRunner: CommandRunner,
): Promise<ProbeResult> {
  try {
    await commandRunner.run("claude", ["-p", SUBSCRIPTION_PROBE_PROMPT, "--max-turns", "1"], {
      env: { CLAUDE_CODE_OAUTH_TOKEN: credential },
    });
  } catch (err) {
    // A non-zero exit from the Claude CLI can mean two different things:
    // - Real auth failure (invalid/expired token) → auth_failed, down
    // - Weekly or 5-hour session cap hit → quota_exceeded, out_of_credit
    // parseClaudeCapSignal inspects the error message and distinguishes them.
    // PANT-1156: `claude -p` prints its error -- the session-limit text
    // included -- to STDOUT, and execFile's err.message is only
    // "Command failed: claude -p ...". Confirmed live against the real CLI
    // (2.1.301): stdout "Failed to authenticate. API Error: 401 ...", stderr
    // empty. Reading err.message alone filed every session limit as
    // auth_failed, so the CLI's own output is what gets classified.
    const output = cliOutput(err);
    const capSignal = parseClaudeCapSignal(new Error(output));
    // heimdall#142: "You've reached your Fable limit" is one model's
    // sub-limit. Before this it fell through to auth_failed/down and took
    // the whole account out of routing while Opus still had room.
    if (capSignal && isModelScopedCap(capSignal)) {
      return modelLimitResult(capSignal);
    }
    if (isQuotaCap(capSignal)) {
      return {
        status: "out_of_credit",
        reset_at: capSignal.reset_at,
        reset_at_fallback: capSignal.reset_at_fallback === true,
        reason: capSignal.reason,
        error_code: "quota_exceeded",
        limits: limitsOf(capSignal),
      };
    }
    return {
      status: "down",
      reset_at: null,
      reason: `claude CLI auth check failed: ${output}`,
      error_code: "auth_failed",
    };
  }

  return { status: "up", reset_at: null, reason: null, error_code: null };
}

function limitsOf(signal: ClaudeCapSignal): LimitObservation[] {
  const limit = limitFromClaudeCapSignal(signal);
  return limit ? [limit] : [];
}

// heimdall#142: the account is reachable and serves its other models, so the
// lane stays `up`; the exhausted model shows in `limits` and in the reason.
// reset_at stays null: it is the lane-wide timer, and the lane is not capped.
function modelLimitResult(signal: ClaudeCapSignal): ProbeResult {
  const limits = limitsOf(signal);
  const kind = limits[0]?.kind ?? `weekly_model:${signal.model}`;
  return {
    status: "up",
    reset_at: null,
    reason: `${kind} exhausted; other models on this account not affected: ${signal.reason}`,
    error_code: "quota_exceeded",
    limits,
  };
}

// The CLI's own words from a failed run: stdout and stderr (where execFile
// puts them on its error), then err.message as a fallback for a spawn
// failure such as ENOENT or a timeout kill, which has no CLI output.
function cliOutput(err: unknown): string {
  const streams = [(err as { stdout?: unknown })?.stdout, (err as { stderr?: unknown })?.stderr]
    .filter((s): s is string => typeof s === "string")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (streams.length > 0) return streams.join(" ");
  return err instanceof Error ? err.message : String(err);
}

async function probeClaudeApiKeyLane(
  apiKey: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ProbeResult> {
  let response: Response;
  try {
    response = await fetchImpl(CLAUDE_MODELS_URL, {
      method: "GET",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": ANTHROPIC_API_VERSION,
      },
    });
  } catch (err) {
    // Network-level failure (DNS, connection refused, timeout) — the caller
    // (lhs-03d) decides whether one failure is enough to flag `down`; this
    // adapter just reports what happened, it never throws.
    return {
      status: "down",
      reset_at: null,
      reason: `probe request failed: ${err instanceof Error ? err.message : String(err)}`,
      error_code: "network_error",
    };
  }

  if (response.ok) {
    return { status: "up", reset_at: null, reason: null, error_code: null };
  }
  return interpretErrorResponse(response);
}

// A non-2xx Anthropic API response, from either probe.
async function interpretErrorResponse(response: Response): Promise<ProbeResult> {
  if (response.status === 402) {
    return { status: "out_of_credit", reset_at: null, reason: "billing error (402)", error_code: "billing_error" };
  }

  // Anthropic reports zero-credit API keys as HTTP 400 invalid_request_error with
  // "Your credit balance is too low to access the Anthropic API...". Classify that
  // as out_of_credit / billing_error so the 24h daily recheck engages instead of
  // marking the lane degraded/unknown.
  if (response.status === 400) {
    const billingReason = await extractAnthropicBillingReason(response);
    if (billingReason !== null) {
      return { status: "out_of_credit", reset_at: null, reason: billingReason, error_code: "billing_error" };
    }
  }

  if (response.status === 429) {
    return await interpretRateLimitResponse(response);
  }

  if (response.status === 401 || response.status === 403) {
    return { status: "down", reset_at: null, reason: `auth failed (${response.status})`, error_code: "auth_failed" };
  }

  if (response.status >= 500) {
    return { status: "down", reset_at: null, reason: `server error (${response.status})`, error_code: "server_error" };
  }

  return { status: "degraded", reset_at: null, reason: `unexpected status ${response.status}`, error_code: "unknown" };
}

// DEC-hdl-429-corroboration, resolved (operator, 2026-08-16): keep the
// immediate verdict on a single 429 (no multi-tick corroboration) — the
// real reason text already carries enough diagnostic weight on its own.
// Real research confirmed Anthropic sends far more than a bare status code
// on a 429: a real `error.message` body and several `anthropic-ratelimit-*`
// headers (docs.anthropic.com/api/rate-limits). Reuses the same
// parseClaudeCapSignal() extraction rotation-controller's cap-signal
// detection already relies on — one implementation for "what does this
// Claude error actually mean", not a second one. A message naming a
// "weekly limit" reads as `out_of_credit` (won't recover until reset, same
// severity class as billing 402) rather than `degraded` (transient) — using
// the multiple statuses AND the reason field together, as designed.
async function interpretRateLimitResponse(response: Response): Promise<ProbeResult> {
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    // Not JSON, or an empty body — parseClaudeCapSignal degrades gracefully
    // to its own generic fallback reason; never crash the probe over this.
  }

  const signal = parseClaudeCapSignal({ status: response.status, headers: response.headers, body });
  if (signal && isModelScopedCap(signal)) {
    return modelLimitResult(signal);
  }
  const status: ProbeStatusValue = isQuotaCap(signal) ? "out_of_credit" : "degraded";
  // The specific Anthropic header first (proven-correct, already shipped
  // behavior); parseClaudeCapSignal's own reset_at (retry-after-based, per
  // research) as a fallback when that specific header is absent.
  const requestsReset = response.headers.get("anthropic-ratelimit-requests-reset");
  const resetAt = requestsReset ?? signal?.reset_at ?? null;

  return {
    status,
    reset_at: resetAt,
    // PANT-2109: only the parser's no-reset window is a fallback.
    reset_at_fallback: requestsReset === null && signal?.reset_at_fallback === true,
    reason: signal?.reason ?? "rate limited (429)",
    error_code: isQuotaCap(signal) ? "quota_exceeded" : "rate_limit",
    limits: signal ? limitsOf(signal) : [],
  };
}

const ANTHROPIC_BILLING_RE = /credit balance|out of credit|insufficient[_ ]quota|billing/i;

async function extractAnthropicBillingReason(response: Response): Promise<string | null> {
  try {
    const body = (await response.json()) as { error?: { message?: unknown } } | null;
    const msg = typeof body?.error?.message === "string" ? body.error.message.trim() : "";
    if (msg && ANTHROPIC_BILLING_RE.test(msg)) return msg;
  } catch {
    // Non-JSON or empty 400 body — fall through to generic degraded handling.
  }
  return null;
}
