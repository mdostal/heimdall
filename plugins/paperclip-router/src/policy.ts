// PANT-5000. Paperclip's router request in, a member id out, decided by
// Heimdall's chooseLane. This file only translates: pool order becomes lane
// order, the host's usage observations become usage windows, the pool
// threshold becomes the lane limit.
//
// The host never sends credentials and checks the answer itself: the member
// must be one of the candidates, and a pinned task must keep its member.
import type { AiConnectionRouterRequest, AiConnectionRouterResult } from "@paperclipai/plugin-sdk";
import { chooseLane, type UsageWindow } from "./lane-choice.js";

type Candidate = AiConnectionRouterRequest["candidates"][number];
type Usage = NonNullable<Candidate["usage"]>;
type UsageLimit = Usage["limits"][number];

/**
 * A limit at its cap without a reset time still stops the account; we look
 * again after this long. The host caches usage for 60 seconds, so a shorter
 * wait would only see the same answer.
 */
export const UNKNOWN_RESET_RECHECK_MS = 5 * 60_000;

/**
 * Spill-over order. `usage_aware` always starts from the operator's order, so
 * the first account takes work until it reaches the threshold, then the next.
 * `round_robin` starts after the member used last. A pinned task has only its
 * own member.
 */
export function memberOrder(request: AiConnectionRouterRequest): string[] {
  const candidates = new Set(request.candidates.map((c) => c.member.id));
  if (request.pinnedMemberId) return candidates.has(request.pinnedMemberId) ? [request.pinnedMemberId] : [];
  const ordered = request.memberOrder.filter((id) => candidates.has(id));
  for (const id of candidates) if (!ordered.includes(id)) ordered.push(id);
  if (request.pool.mode !== "round_robin" || !request.lastMemberId) return ordered;
  // The last member may have left the candidates; rotate from its place in the full order.
  const full = request.memberOrder;
  const lastAt = full.indexOf(request.lastMemberId);
  if (lastAt < 0) return ordered;
  const after = full.slice(lastAt + 1).concat(full.slice(0, lastAt + 1));
  return after.filter((id) => candidates.has(id)).concat(ordered.filter((id) => !full.includes(id)));
}

function usedPercent(limit: UsageLimit): number | null {
  if (limit.limitReached === true || limit.allowed === false) return 100;
  if (typeof limit.usedPercent === "number") return limit.usedPercent;
  if (typeof limit.remainingPercent === "number") return 100 - limit.remainingPercent;
  if (typeof limit.used === "number" && typeof limit.limit === "number" && limit.limit > 0) return (limit.used / limit.limit) * 100;
  return null;
}

/** Account-wide limits always count; a limit named for a model counts only for members on that model. */
function applies(limit: UsageLimit, model: string): boolean {
  return limit.scope === null || model.toLowerCase().includes(limit.scope.toLowerCase());
}

/**
 * Usage windows for one member. Usage the host could not read (no probe,
 * `unsupported`, `error`, as with Anthropic setup-token connections, see
 * paperclipai/paperclip#22573) gives no windows: an unknown account is tried,
 * never skipped.
 */
export function usageWindows(candidate: Candidate, threshold: number, now: Date): UsageWindow[] {
  const usage = candidate.usage;
  if (!usage || usage.status !== "ok") return [];
  const windows: UsageWindow[] = [];
  for (const limit of usage.limits) {
    if (!applies(limit, candidate.member.profile.model)) continue;
    const used = usedPercent(limit);
    if (used === null) continue;
    const resetsAt = limit.resetsAt ?? (used >= threshold ? new Date(now.getTime() + UNKNOWN_RESET_RECHECK_MS).toISOString() : null);
    windows.push({ kind: limit.label || limit.id, used_percent: used, resets_at: resetsAt });
  }
  return windows;
}

export function routeAiConnection(request: AiConnectionRouterRequest): AiConnectionRouterResult {
  const now = new Date(request.now);
  const threshold = request.pool.mode === "usage_aware" ? request.pool.thresholdPercent : 100;
  const order = memberOrder(request);
  const byId = new Map(request.candidates.map((c) => [c.member.id, c]));
  const usage: Record<string, UsageWindow[]> = {};
  for (const id of order) usage[id] = usageWindows(byId.get(id)!, threshold, now);

  const choice = chooseLane({
    lanes: order.map((lane_id) => ({ lane_id })),
    usage,
    limits: { default: { max_used_percent: threshold } },
    now,
  });

  const skipped: Record<string, string> = {};
  for (const id of request.memberOrder) if (!byId.has(id)) skipped[id] = "Not permitted or not compatible for this agent";
  for (const d of choice.drained) skipped[d.lane_id] = `${d.kind ?? "Usage"} is at or over ${threshold}% until ${d.until}`;

  if (choice.lane_id) return { kind: "selected", memberId: choice.lane_id, ...(Object.keys(skipped).length ? { skipped } : {}) };
  if (choice.wait_until) return { kind: "exhausted", retryAt: choice.wait_until, skipped };
  return { kind: "unavailable", skipped };
}
