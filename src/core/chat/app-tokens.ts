// PANT-3819 (heimdall#184): per-app tokens for the local chat endpoint.
//
// Each app that asks Heimdall for an answer gets its own token, so the owner
// can see who uses what (GET /apps) and switch one app off without touching
// the others. Heimdall keeps only a SHA-256 of the token; the token itself is
// returned once, when the app is created, and never logged.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { ChatAppRow, StateStore } from "../state-store.js";

export const APP_TOKEN_PREFIX = "hdl_app_";
const MAX_APP_NAME_LENGTH = 80;

export interface CreatedChatApp extends ChatAppRow {
  /** Shown once. Heimdall cannot show it again. */
  token: string;
}

export function hashAppToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export type CreateChatAppResult =
  | { ok: true; app: CreatedChatApp }
  | { ok: false; error: "invalid_name"; message: string };

export function createChatApp(store: StateStore, rawName: unknown, now: Date = new Date()): CreateChatAppResult {
  const name = typeof rawName === "string" ? rawName.trim() : "";
  if (name === "" || name.length > MAX_APP_NAME_LENGTH) {
    return { ok: false, error: "invalid_name", message: `name must be 1-${MAX_APP_NAME_LENGTH} characters` };
  }
  const token = `${APP_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  const row = { app_id: randomUUID(), name, token_hash: hashAppToken(token), created_at: now.toISOString() };
  store.insertChatApp(row);
  return {
    ok: true,
    app: { app_id: row.app_id, name, created_at: row.created_at, disabled_at: null, last_used_at: null, token },
  };
}

/** The bearer token a request presents (`Authorization: Bearer ...`), or null. */
export function presentedAppToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match ? match[1] : null;
}

export type AppAuthResult =
  | { ok: true; app: ChatAppRow }
  | { ok: false; status: 401 | 403; error: "missing_app_token" | "invalid_app_token" | "app_disabled" };

/**
 * Looks the token up by its hash (a hash lookup, so there is no
 * secret-dependent string comparison to time).
 */
export function authenticateChatApp(store: StateStore, req: IncomingMessage): AppAuthResult {
  const token = presentedAppToken(req);
  if (!token) return { ok: false, status: 401, error: "missing_app_token" };
  const app = store.findChatAppByTokenHash(hashAppToken(token));
  if (!app) return { ok: false, status: 401, error: "invalid_app_token" };
  if (app.disabled_at !== null) return { ok: false, status: 403, error: "app_disabled" };
  return { ok: true, app };
}
