// SubQ list-models fetcher — PANT-2961. Same URL/auth as active-probe/subq.ts
// (api.subq.ai/v1/models, Bearer); the live endpoint returned one model,
// `subq-snap-preview`, on 2026-10-16. Whether rows carry a Unix-second
// `created` was not confirmed, so it is read defensively and kept null when
// absent or invalid. Failures are isolated from other providers by
// returning an empty list.
import type { RawModelEntry } from "./claude.js";
import { SUBQ_MODELS_URL } from "../active-probe/subq.js";

export async function listSubqModels(
  credential: string,
  fetchImpl: typeof fetch = fetch,
): Promise<RawModelEntry[]> {
  try {
    const response = await fetchImpl(SUBQ_MODELS_URL, {
      method: "GET",
      headers: { authorization: `Bearer ${credential}` },
    });
    if (!response.ok) return [];
    const body = await response.json() as { data?: unknown };
    if (!Array.isArray(body?.data)) return [];
    return body.data.flatMap((entry: unknown) => {
      if (!entry || typeof entry !== "object" || !("id" in entry) ||
          typeof entry.id !== "string" || !entry.id.trim()) return [];
      const created = "created" in entry ? entry.created : null;
      const date = typeof created === "number" ? new Date(created * 1000) : null;
      return [{ id: entry.id, createdAt: date && Number.isFinite(date.getTime()) ? date.toISOString() : null }];
    });
  } catch {
    return [];
  }
}
