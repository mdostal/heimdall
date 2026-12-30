// heimdall#142: `model_limit` is a per-model sub-limit ("You've reached your
// Fable limit. Switch to another model to continue."). The account can still
// serve other models, so it must never read as a lane-wide cap.
export type ClaudeCapKind = "rate_limit" | "session_limit" | "weekly_limit" | "model_limit" | "oauth_expired";

export interface ClaudeCapSignal {
  kind: ClaudeCapKind;
  /** Always set, for the lane-status timer. When `reset_at_known` is false it is a fallback window, not a provider value. */
  reset_at: string;
  /** heimdall#142: true only when the reset time came from the provider (body, header or message text). */
  reset_at_known?: boolean;
  /**
   * PANT-2109: true when `reset_at` is the generic no-reset fallback window
   * (NO_RESET_FALLBACK_BASE_MS from `now`). LanePipeline and the rotation
   * controller replace it with the lane's escalating window
   * (src/core/no-reset-fallback.ts). False for a provider value and for the
   * 5-hour session window, which is a known window length, not a guess.
   */
  reset_at_fallback?: boolean;
  /** heimdall#142: the model display name the limit names ("fable"), lowercased; null for account-wide limits. */
  model?: string | null;
  /** heimdall#142: percent used when the provider stated it; null means unknown. */
  used_percent?: number | null;
  reason: string;
}

interface HeaderLike {
  get(name: string): string | null;
}

interface ErrorLike {
  status?: unknown;
  statusCode?: unknown;
  body?: unknown;
  response?: unknown;
  message?: unknown;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
/**
 * PANT-2109 (PANT-828 Q11): a limit error with no reset time we can parse
 * benches the lane for 1 hour, not the 7 days it used to. This is only the
 * signal's own default; the lane-level window escalates from the configured
 * base up to the configured cap on repeat hits (src/core/no-reset-fallback.ts).
 */
export const NO_RESET_FALLBACK_BASE_MS = 60 * 60 * 1000;
// The Claude subscription session window is 5 hours, so a session limit with
// no readable reset time recovers well before the weekly default would say.
const SESSION_RESET_MS = 5 * 60 * 60 * 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function asStatus(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}

function asHeaderLike(value: unknown): HeaderLike | null {
  return isRecord(value) && typeof value.get === "function" ? (value as unknown as HeaderLike) : null;
}

function pickString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function getNestedString(body: unknown, path: readonly string[]): string | null {
  let cursor: unknown = body;
  for (const part of path) {
    if (!isRecord(cursor)) return null;
    cursor = cursor[part];
  }
  return pickString(cursor);
}

function extractMessage(input: unknown): string {
  const parts = [
    getNestedString(input, ["error", "message"]),
    getNestedString(input, ["error", "type"]),
    getNestedString(input, ["message"]),
    getNestedString(input, ["type"]),
  ].filter((part): part is string => part !== null);

  return parts.join(" ").toLowerCase();
}

function extractStatus(input: unknown): number | null {
  if (!isRecord(input)) return null;
  return (
    asStatus(input.status) ??
    asStatus(input.statusCode) ??
    (isRecord(input.response) ? asStatus(input.response.status) : null)
  );
}

function extractBody(input: unknown): unknown {
  if (!isRecord(input)) return input;
  if ("body" in input) return input.body;
  if (isRecord(input.response) && "body" in input.response) return input.response.body;
  return input;
}

function extractHeaders(input: unknown): HeaderLike | null {
  if (!isRecord(input)) return null;
  return (
    asHeaderLike(input.headers) ??
    (isRecord(input.response) ? asHeaderLike(input.response.headers) : null)
  );
}

// hdl-error-taxonomy: exported so every provider adapter can convert a raw
// `retry-after` header (seconds, or occasionally a date string per HTTP
// spec) into an absolute reset_at timestamp the same way, instead of each
// one either reimplementing this or — the confirmed bug this was written to
// fix — passing the raw string straight through unparsed.
export function parseRetryAfter(value: string | null, now: Date): string | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) {
    return seconds >= 0 ? new Date(now.getTime() + seconds * 1000).toISOString() : null;
  }

  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? null : new Date(timestamp).toISOString();
}

function parseResetTimestamp(value: string | null): string | null {
  if (!value) return null;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) {
    if (numeric <= 0) return null;
    const millis = numeric < 10_000_000_000 ? numeric * 1000 : numeric;
    return new Date(millis).toISOString();
  }

  // Numeric strings never reach Date.parse: V8 reads "-5" or "0" as a year
  // (2001, 2000) and would turn garbage into a real-looking past reset.
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? null : new Date(timestamp).toISOString();
}

// x-ratelimit-reset is ambiguous across providers: some send an absolute
// epoch (seconds or ms), others a relative number of seconds until reset
// (e.g. "60"). Reading "60" as epoch seconds puts reset_at in 1970, so the
// lane looks recovered immediately. Rule: a numeric value below 1e9 (2001-09-09
// as epoch seconds; no real reset is that old) is relative seconds from `now`;
// anything at or above it goes through the absolute epoch rule above.
const RELATIVE_RESET_THRESHOLD = 1_000_000_000;

function parseRateLimitReset(value: string | null, now: Date): string | null {
  if (!value) return null;
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0 && numeric < RELATIVE_RESET_THRESHOLD) {
    return new Date(now.getTime() + numeric * 1000).toISOString();
  }
  return parseResetTimestamp(value);
}

// Anthropic sends one RFC 3339 reset per limit bucket; the lane is only usable
// again once every exhausted bucket has reset, so the latest one wins.
const ANTHROPIC_RESET_HEADERS = [
  "anthropic-ratelimit-requests-reset",
  "anthropic-ratelimit-tokens-reset",
  "anthropic-ratelimit-input-tokens-reset",
  "anthropic-ratelimit-output-tokens-reset",
] as const;

function parseAbsoluteDate(value: string | null): string | null {
  if (!value || Number.isFinite(Number(value))) return null;
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? null : new Date(timestamp).toISOString();
}

// Collects every reset hint the headers carry (x-ratelimit-reset, retry-after,
// anthropic-ratelimit-*-reset) and returns the latest. Unparseable values are
// skipped, so garbage falls through to the caller's next fallback.
function extractHeaderResetAt(headers: HeaderLike | null, now: Date): string | null {
  if (!headers) return null;
  const candidates = [
    parseRateLimitReset(headers.get("x-ratelimit-reset"), now),
    parseRetryAfter(headers.get("retry-after"), now),
    ...ANTHROPIC_RESET_HEADERS.map((name) => parseAbsoluteDate(headers.get(name))),
  ].filter((candidate): candidate is string => candidate !== null);
  if (candidates.length === 0) return null;
  return candidates.reduce((latest, candidate) => (Date.parse(candidate) > Date.parse(latest) ? candidate : latest));
}

// Older Claude Code builds printed the 5-hour limit as
// "Claude AI usage limit reached|<epoch seconds>".
function parsePipeEpochReset(message: string): string | null {
  const match = message.match(/limit reached\|(\d{9,13})\b/i);
  return match ? parseResetTimestamp(match[1]) : null;
}

function extractResetAt(
  input: unknown,
  headers: HeaderLike | null,
  now: Date,
  kind: ClaudeCapKind,
): { at: string; known: boolean; fallback: boolean } {
  const body = extractBody(input);
  const explicit =
    getNestedString(body, ["reset_at"]) ??
    getNestedString(body, ["resetAt"]) ??
    getNestedString(body, ["error", "reset_at"]) ??
    getNestedString(body, ["error", "resetAt"]) ??
    getNestedString(body, ["error", "reset"]);
  const parsedExplicit = parseResetTimestamp(explicit);
  if (parsedExplicit) return { at: parsedExplicit, known: true, fallback: false };

  const headerReset = extractHeaderResetAt(headers, now);
  if (headerReset) return { at: headerReset, known: true, fallback: false };

  // CLI error messages (e.g. "resets 7pm (America/Chicago)") carry the reset
  // time as human-readable text rather than a header or structured field —
  // try to extract it before falling back to the generic no-reset window.
  const rawMsg = [
    getNestedString(input, ["message"]),
    getNestedString(body, ["message"]),
  ]
    .filter(Boolean)
    .join(" ");
  const isSession = kind === "session_limit";
  const cliReset = parseCliStyleResetTime(rawMsg, now, isSession ? DAY_MS : WEEK_MS);
  if (cliReset) return { at: cliReset, known: true, fallback: false };
  const pipeReset = parsePipeEpochReset(rawMsg);
  if (pipeReset) return { at: pipeReset, known: true, fallback: false };

  return {
    at: new Date(now.getTime() + (isSession ? SESSION_RESET_MS : NO_RESET_FALLBACK_BASE_MS)).toISOString(),
    known: false,
    fallback: !isSession,
  };
}

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

// Parses "resets 7pm (America/Chicago)" or "resets 7:30pm (America/Chicago)"
// from a CLI error message into an absolute ISO-8601 reset timestamp. Returns
// null if the pattern is absent or the timezone is unrecognized — callers fall
// through to the no-reset fallback in that case. Exported so tests can cover it
// directly without needing a full probeClaudeSubscriptionLane round-trip.
// `rollover` is how far a reset time that already passed today moves forward:
// a week for the weekly cap, a day for the 5-hour session limit.
export function parseCliStyleResetTime(message: string, now: Date, rollover: number = WEEK_MS): string | null {
  // Provider dates take precedence over recurring clocks, including year rollover.
  const dated = message.match(/resets\s+([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?(?:,?\s+|\s+at\s+)(\d{1,2})(?::(\d{2}))?\s*([ap]m)\s*\(([^)]+)\)/i);
  if (dated) {
    const [, monthName, dayText, yearText, hourText, minuteText = "0", ampm, zone] = dated;
    const month = MONTHS.indexOf(monthName.slice(0, 3).toLowerCase());
    const day = Number(dayText), clock = Number(hourText), minute = Number(minuteText);
    if (month < 0 || day < 1 || clock < 1 || clock > 12 || minute > 59) return null;
    const hour = clock % 12 + (ampm.toLowerCase() === "pm" ? 12 : 0);
    try {
      const fmt = new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", hourCycle: "h23" });
      for (const year of yearText ? [Number(yearText)] : [now.getUTCFullYear(), now.getUTCFullYear() + 1]) {
        const wall = Date.UTC(year, month, day, hour, minute);
        if (new Date(wall).getUTCMonth() !== month) continue;
        let instant = wall;
        for (let i = 0; i < 3; i++) {
          const parts = Object.fromEntries(fmt.formatToParts(new Date(instant)).map(p => [p.type, p.value]));
          const rendered = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute));
          const delta = wall - rendered;
          instant += delta;
          if (!delta) {
            if (yearText || instant > now.getTime()) return new Date(instant).toISOString();
            break;
          }
        }
      }
    } catch { return null; }
    return null;
  }
  // heimdall#142: weekly resets name the day too ("resets Fri 1pm (America/Chicago)").
  const match = message.match(
    /resets\s+(?:(sun|mon|tue|wed|thu|fri|sat)[a-z]*,?\s+)?(\d{1,2})(?::(\d{2}))?\s*([ap]m)\s*\(([^)]+)\)/i,
  );
  if (!match) return null;
  const [, weekdayStr, hourStr, minStr = "00", ampm, tz] = match;
  let hour = parseInt(hourStr, 10);
  const minute = parseInt(minStr, 10);
  if (Number.isNaN(hour) || Number.isNaN(minute)) return null;
  if (ampm.toLowerCase() === "pm" && hour < 12) hour += 12;
  else if (ampm.toLowerCase() === "am" && hour === 12) hour = 0;

  try {
    // Get the current local time components in the target timezone.
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false,
    });
    const parts = Object.fromEntries(fmt.formatToParts(now).map(({ type, value }) => [type, value]));
    const nowLocalH = parseInt(parts.hour, 10);
    const nowLocalMin = parseInt(parts.minute, 10);
    if (Number.isNaN(nowLocalH) || Number.isNaN(nowLocalMin)) return null;

    // deltaMinutes = target local time – current local time (same timezone).
    // Adding this to now.getTime() gives the UTC instant when local time will
    // be hour:minute today. A negative delta means the reset already passed
    // today; in that case it moves forward by `rollover`.
    const deltaMinutes = (hour * 60 + minute) - (nowLocalH * 60 + nowLocalMin);
    let targetMs = now.getTime() + deltaMinutes * 60_000;
    if (weekdayStr) {
      const targetDay = WEEKDAYS.indexOf(weekdayStr.toLowerCase());
      const nowDay = WEEKDAYS.indexOf(String(parts.weekday).slice(0, 3).toLowerCase());
      if (targetDay === -1 || nowDay === -1) return null;
      targetMs += ((targetDay - nowDay + 7) % 7) * DAY_MS;
      if (targetMs <= now.getTime()) targetMs += 7 * DAY_MS;
    } else if (targetMs <= now.getTime()) {
      targetMs += rollover;
    }
    return new Date(targetMs).toISOString();
  } catch {
    return null;
  }
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

// Parses Codex CLI's usage-limit reset text into an absolute ISO-8601 reset
// timestamp. Codex (codex-rs/protocol/src/error.rs, format_retry_timestamp)
// renders the reset in the LOCAL timezone of the machine running the CLI and
// names no zone, in one of two forms:
//   "try again at Oct 13th, 2026 8:25 PM."  (reset on a later local day)
//   "try again at 8:25 PM."                 (reset later the same local day)
// So the text is read in this process's local timezone, which is correct when
// Heimdall runs on the same host as the CLI. Returns null if the pattern is
// absent or names an impossible date.
export function parseTryAgainAtResetTime(message: string, now: Date): string | null {
  const match = message.match(
    /try again at\s+(?:([a-z]{3})\w*\s+(\d{1,2})(?:st|nd|rd|th)?,\s*(\d{4})\s+)?(\d{1,2}):(\d{2})\s*([ap]m)/i,
  );
  if (!match) return null;
  const [, monStr, dayStr, yearStr, hourStr, minStr, ampm] = match;
  let hour = parseInt(hourStr, 10);
  const minute = parseInt(minStr, 10);
  if (hour < 1 || hour > 12 || minute > 59) return null;
  if (ampm.toLowerCase() === "pm" && hour < 12) hour += 12;
  else if (ampm.toLowerCase() === "am" && hour === 12) hour = 0;

  let year = now.getFullYear();
  let month = now.getMonth();
  let day = now.getDate();
  if (monStr) {
    month = MONTHS.indexOf(monStr.toLowerCase());
    if (month === -1) return null;
    year = parseInt(yearStr, 10);
    day = parseInt(dayStr, 10);
  }
  const reset = new Date(year, month, day, hour, minute);
  // Reject rollovers such as "Feb 30th".
  if (reset.getMonth() !== month || reset.getDate() !== day) return null;
  return reset.toISOString();
}

// Words that name a limit window rather than a model in "your X limit".
const NON_MODEL_LIMIT_WORDS = new Set([
  "weekly", "session", "usage", "daily", "monthly", "hourly", "rate", "spend", "spending",
  "credit", "credits", "plan", "token", "tokens", "request", "requests", "api", "org", "organization",
  "account", "current", "overall", "all-models", "extra",
]);

/**
 * heimdall#142: the model a Claude Code limit message names, lowercased, or
 * null. "You've reached your Fable limit" -> "fable"; "your weekly Opus
 * limit" -> "opus"; "your weekly limit" / "your session limit" -> null.
 */
export function extractLimitModel(message: string): string | null {
  const match = message.toLowerCase().match(/(?:reached|hit)\s+your\s+((?:[a-z][\w.-]*\s+){0,2}?[a-z][\w.-]*)\s+limit\b/);
  if (!match) return null;
  const words = match[1].split(/\s+/).filter((word) => !NON_MODEL_LIMIT_WORDS.has(word) && !/^\d/.test(word));
  return words.length > 0 ? words.join(" ") : null;
}

function classify(status: number | null, message: string, model: string | null): ClaudeCapKind | null {
  if (message.includes("oauth") && (message.includes("expired") || message.includes("invalid"))) {
    return "oauth_expired";
  }
  if (message.includes("weekly") && (message.includes("limit") || message.includes("cap"))) {
    return "weekly_limit";
  }
  if (model !== null) {
    return "model_limit";
  }
  // Claude Code 2.1.x prints "You've hit your session limit · resets 3pm (tz)"
  // (the binary builds it from "You've hit your " + "session limit"); older
  // builds said "5-hour limit" or "Claude AI usage limit reached|<epoch>".
  if (/session limit|5-hour (?:usage )?limit|usage limit reached/.test(message)) {
    return "session_limit";
  }
  if (status === 429) {
    return message.includes("weekly") ? "weekly_limit" : "rate_limit";
  }
  return null;
}

export function parseClaudeCapSignal(input: unknown, now: Date = new Date()): ClaudeCapSignal | null {
  const body = extractBody(input);
  const message = [extractMessage(input), extractMessage(body)].join(" ").trim();
  const status = extractStatus(input) ?? extractStatus(body);
  const model = extractLimitModel(message);
  const kind = classify(status, message, model);
  if (!kind) return null;

  const reason =
    getNestedString(body, ["error", "message"]) ??
    getNestedString(body, ["message"]) ??
    (kind === "oauth_expired" ? "Claude OAuth token expired" : "Claude API limit reached");

  const reset = extractResetAt(input, extractHeaders(input), now, kind);
  return {
    kind,
    reset_at: reset.at,
    reset_at_known: reset.known,
    reset_at_fallback: reset.fallback,
    model: kind === "model_limit" || kind === "weekly_limit" ? model : null,
    used_percent: null,
    reason,
  };
}

export function isClaudeCapError(error: unknown): error is ErrorLike {
  return parseClaudeCapSignal(error) !== null;
}

// PANT-2954 (heimdall#141): a prepaid API key with no credit left. Anthropic
// answers every completion with HTTP 400 invalid_request_error "Your credit
// balance is too low to access the Anthropic API..." (or a 402), and Claude
// Code passes that text through as the task's failure. It is not a cap with a
// reset time: the lane stays dead until someone tops the key up.
const CREDIT_EXHAUSTED_RE =
  /credit balance (?:is )?too low|insufficient_quota|out of (?:api )?credits\b/i;

export interface CreditExhaustionSignal {
  /** The provider's own words, or a generic reason for a bare 402. */
  reason: string;
}

/**
 * Accepts the same shapes as parseClaudeCapSignal (an Error, a response-like
 * object, a parsed body) plus a plain string, which is how a reported task
 * failure usually arrives.
 */
export function parseCreditExhaustion(input: unknown): CreditExhaustionSignal | null {
  const body = extractBody(input);
  const texts = [
    typeof input === "string" ? input : null,
    typeof body === "string" && body !== input ? body : null,
    getNestedString(body, ["error", "message"]),
    getNestedString(body, ["message"]),
    getNestedString(input, ["error", "message"]),
    getNestedString(input, ["message"]),
  ].filter((text): text is string => text !== null);
  const match = texts.find((text) => CREDIT_EXHAUSTED_RE.test(text));
  if (match) return { reason: match.trim() };
  const status = extractStatus(input) ?? extractStatus(body);
  return status === 402 ? { reason: "billing error (402)" } : null;
}
