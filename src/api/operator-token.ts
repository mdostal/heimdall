// PANT-2108 (PANT-828 Q8): the Pantheon operator token on every Heimdall
// mutation endpoint.
//
// Same contract core-api enforces on its own writes (pantheon-v2
// core/api/middleware/operator-token.ts, PANT-1028):
//   - the caller sends `X-Pantheon-Operator-Token: <token>`, or
//     `Authorization: Bearer <token>`;
//   - the token is the one vaulted in Portunus under the tags
//     `provider=pantheon,kind=operator-token`;
//   - a missing or wrong token gets 401, compared in constant time; a token
//     the guard cannot read gets 503 ("operator token not configured").
//
// Every request whose method is not GET, HEAD or OPTIONS is guarded, so a
// route added later is covered without anyone remembering to list it. Reads
// (GET /lanes, /status, /health*, /readyz, /metrics, /events, the dashboard
// page and docs) stay open.
//
// Where the expected token comes from, first match wins:
//   1. PANTHEON_OPERATOR_TOKEN, when set and non-empty (standalone installs,
//      and any deployment that injects it as an env var).
//   2. HEIMDALL_CREDENTIAL_SOURCE=pantheon (the Pantheon compose deployment):
//      core-api's secrets facade, POST /api/secrets/inject with a file target
//      on the shared pantheon-secrets volume. That is the path Heimdall
//      already uses for lane credentials and the one Janus, Hermes and
//      pantheon-app use for this same token. The route is exempt from
//      core-api's guard exactly so a caller can fetch the token it cannot yet
//      present. Heimdall never talks to Portunus directly.
//   3. Standalone: a private, persisted local token, created at startup.
//      Failure to create/read it leaves writes closed with 503.
//
// The token value is never logged.

import { ensureLocalOperatorToken, localOperatorTokenPath, readLocalOperatorToken } from "./local-operator-token.js";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile as readFileAsync, unlink } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import path from "node:path";

/** Header carrying the token (Node lower-cases header names). `Authorization: Bearer` works too. */
export const OPERATOR_TOKEN_HEADER = "x-pantheon-operator-token";
/** Portunus tags the operator token is vaulted under (same selector core-api resolves). */
export const OPERATOR_TOKEN_TAGS = "provider=pantheon,kind=operator-token";
/** Env var holding the token directly. */
export const OPERATOR_TOKEN_ENV = "PANTHEON_OPERATOR_TOKEN";
/** Retired escape hatch: ignored; writes always require authentication. */
export const ALLOW_UNAUTHENTICATED_WRITES_ENV = "HEIMDALL_ALLOW_UNAUTHENTICATED_WRITES";

/** After a miss or a mismatch, re-read the token from core-api at most this often (core-api uses 60 s too). */
export const DEFAULT_REFRESH_INTERVAL_MS = 60_000;
/** core-api's own inject budget is 30 s (PANTHEON_SECRETS_INJECT_TIMEOUT_MS); wait a little longer. */
const INJECT_TIMEOUT_MS = 40_000;

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** True for every method that can change state: anything but GET, HEAD and OPTIONS. */
export function requiresOperatorToken(method: string | undefined): boolean {
  return !READ_METHODS.has((method ?? "GET").toUpperCase());
}

/** The token a request presents (the operator-token header, else a bearer token), or undefined. */
export function presentedToken(req: Pick<IncomingMessage, "headers">): string | undefined {
  const header = req.headers[OPERATOR_TOKEN_HEADER];
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value === "string" && value.trim().length > 0) return value.trim();
  const auth = req.headers.authorization;
  if (typeof auth === "string" && /^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, "").trim() || undefined;
  return undefined;
}

/** Constant-time comparison. Both sides are hashed first, so neither the content nor the length leaks through timing. */
export function tokenMatches(expected: string, given: string): boolean {
  const a = createHash("sha256").update(expected).digest();
  const b = createHash("sha256").update(given).digest();
  return timingSafeEqual(a, b);
}

export type OperatorTokenVerdict =
  | { ok: true }
  | { ok: false; status: 401 | 503; error: string; problem: "missing" | "invalid" | "unconfigured" };

export interface OperatorTokenGuard {
  /** Token source. `open` is reserved for explicit embedded/test guards; environment configuration never selects it. */
  readonly mode: "env" | "pantheon" | "local" | "open" | "unconfigured";
  /** Judges one request. Reads never reach this; call it only when requiresOperatorToken() is true. */
  check(req: Pick<IncomingMessage, "headers">): Promise<OperatorTokenVerdict>;
}

/** Resolves the expected token, or undefined when none can be read right now. */
export type TokenResolver = () => Promise<string | undefined>;

export interface OperatorTokenGuardOptions {
  /** Overrides the env-derived resolver (tests, or a caller with its own source). */
  resolveToken?: TokenResolver;
  fetchImpl?: typeof fetch;
  now?: () => number;
  refreshIntervalMs?: number;
  readFile?: (filePath: string) => Promise<string>;
  deleteFile?: (filePath: string) => Promise<void>;
  generateId?: () => string;
  logger?: { warn(message: string): void };
}

/**
 * Reads the operator token through core-api's secrets facade (POST /api/secrets/inject, file
 * target on the shared secrets volume), then deletes the file. Undefined when core-api is
 * unreachable, refuses, or wrote nothing. Never logs a value.
 */
export function pantheonOperatorTokenResolver(
  env: NodeJS.ProcessEnv,
  options: Pick<OperatorTokenGuardOptions, "fetchImpl" | "readFile" | "deleteFile" | "generateId" | "logger"> = {},
): TokenResolver {
  const baseUrl = (env.PANTHEON_API_URL ?? "http://core-api:3012").replace(/\/+$/, "");
  const sharedDir = env.PANTHEON_SECRETS_SHARED_DIR ?? "/pantheon-secrets";
  const fetchImpl = options.fetchImpl ?? fetch;
  const readFile = options.readFile ?? ((p: string) => readFileAsync(p, "utf8"));
  const deleteFile = options.deleteFile ?? ((p: string) => unlink(p));
  const generateId = options.generateId ?? randomUUID;
  const logger = options.logger ?? console;
  return async () => {
    const filePath = path.join(sharedDir, `${generateId()}.secret`);
    try {
      const response = await fetchImpl(`${baseUrl}/api/secrets/inject`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tags: OPERATOR_TOKEN_TAGS, target: "file", path: filePath, format: "env", key: "VALUE" }),
        signal: AbortSignal.timeout(INJECT_TIMEOUT_MS),
      });
      if (!response.ok) {
        logger.warn(`[operator-token] core-api secrets inject answered HTTP ${response.status} for ${OPERATOR_TOKEN_TAGS}`);
        return undefined;
      }
      const content = (await readFile(filePath)).trim();
      const eqIdx = content.indexOf("=");
      const value = eqIdx === -1 ? "" : content.slice(eqIdx + 1).trim().replace(/^"(.*)"$/, "$1");
      return value.length > 0 ? value : undefined;
    } catch (err) {
      logger.warn(`[operator-token] could not read the operator token through core-api at ${baseUrl}: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    } finally {
      try {
        await deleteFile(filePath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") logger.warn(`[operator-token] failed to delete ${filePath}`);
      }
    }
  };
}

/**
 * Builds the guard from the environment (see the header comment for the order). The resolved
 * token is cached; after a miss or a mismatch it is re-read at most once per refresh interval,
 * so vaulting or rotating the token needs no restart and a flood of bad tokens cannot hammer
 * core-api.
 */
export function createOperatorTokenGuard(env: NodeJS.ProcessEnv = process.env, options: OperatorTokenGuardOptions = {}): OperatorTokenGuard {
  const logger = options.logger ?? console;
  const now = options.now ?? Date.now;
  const refreshIntervalMs = options.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS;

  const staticToken = env[OPERATOR_TOKEN_ENV]?.trim();
  let mode: OperatorTokenGuard["mode"];
  let resolveToken: TokenResolver | undefined = options.resolveToken;
  if (resolveToken) mode = "env";
  else if (staticToken) {
    mode = "env";
    resolveToken = async () => staticToken;
  } else if (env.HEIMDALL_CREDENTIAL_SOURCE === "pantheon") {
    mode = "pantheon";
    resolveToken = pantheonOperatorTokenResolver(env, options);
  } else {
    const file = localOperatorTokenPath(env);
    try {
      ensureLocalOperatorToken(file);
      mode = "local";
      logger.warn(`[operator-token] local operator token: ${file}. Paste its contents into the dashboard prompt or send Authorization: Bearer <token>.`);
      resolveToken = async () => {
        try { return readLocalOperatorToken(file); } catch { return undefined; }
      };
    } catch {
      mode = "unconfigured";
      logger.warn(`[operator-token] cannot create/read private token file ${file}; check ownership and permissions. Writes remain closed.`);
    }
  }

  if (mode === "unconfigured" || !resolveToken) {
    logger.warn(`[operator-token] no operator token configured (set ${OPERATOR_TOKEN_ENV}, HEIMDALL_OPERATOR_TOKEN_FILE to a private writable location, or HEIMDALL_CREDENTIAL_SOURCE=pantheon): every write endpoint answers 503. Reads are unaffected.`);
    return {
      mode: "unconfigured",
      check: async () => ({ ok: false, status: 503, error: "operator token not configured", problem: "unconfigured" }),
    };
  }

  const resolver = resolveToken;
  let cached: string | undefined;
  let lastResolveAt = Number.NEGATIVE_INFINITY;
  let inFlight: Promise<string | undefined> | undefined;

  /** The expected token. `forceRefresh` re-reads it, but no more than once per interval. */
  const expectedToken = async (forceRefresh: boolean): Promise<string | undefined> => {
    const due = cached === undefined || forceRefresh;
    if (!due || now() - lastResolveAt < refreshIntervalMs) return cached;
    inFlight ??= (async () => {
      try {
        const value = await resolver();
        lastResolveAt = now();
        if (value !== undefined) cached = value;
        return cached;
      } finally {
        inFlight = undefined;
      }
    })();
    return inFlight;
  };

  return {
    mode,
    async check(req) {
      const given = presentedToken(req);
      let expected = await expectedToken(false);
      if (!given) {
        return expected === undefined
          ? { ok: false, status: 503, error: "operator token not configured", problem: "unconfigured" }
          : { ok: false, status: 401, error: "operator token required", problem: "missing" };
      }
      if (expected !== undefined && tokenMatches(expected, given)) return { ok: true };
      // A rotated token: re-read once (rate-limited) before refusing.
      expected = await expectedToken(true);
      if (expected === undefined) return { ok: false, status: 503, error: "operator token not configured", problem: "unconfigured" };
      return tokenMatches(expected, given) ? { ok: true } : { ok: false, status: 401, error: "invalid operator token", problem: "invalid" };
    },
  };
}
