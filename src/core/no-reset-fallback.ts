// PANT-2109 (PANT-828 Q11): the lane-level window for a limit error that came
// with no reset time we could parse.
//
// It used to be a flat 7 days, so one unparseable 429 benched an account for
// a week. Now it is a short window that escalates while the lane keeps
// hitting the fallback:
//
//   1st hit  -> base            (default 1 h)
//   2nd hit  -> base * 2        (2 h)
//   3rd hit  -> base * 4        (4 h) ... capped at `cap` (default 24 h)
//
// A "hit" only escalates once the previous window has run out. Further
// signals inside an active window (corroboration, other routed traffic,
// the rotation controller) reuse that window, so one outage never climbs
// the ladder by itself in minutes.
//
// Every window ends in a re-probe, never an automatic flip back to `up`:
// the in-process scheduler wakes the lane at its reset_at and probes it, and
// RotationController.restoreExpiredCaps() skips a lane whose reset_at is a
// fallback window (isNoResetFallbackWindow). Only a successful probe or
// routed request clears the escalation (clearNoResetFallback).
//
// A parsed reset time (body, reset headers from PANT-830, Claude/Codex limit
// text from heimdall#142 / PANT-841) never goes through here: it wins over the
// fallback outright, and it neither escalates nor clears the ladder.
//
// State lives in the settings table (per-lane keys), so the ladder survives a
// restart and every writer (LanePipeline, RotationController) shares it.
// Base and cap are backoff-policy settings: see
// src/core/scheduler/backoff-policies/registry.ts.

import type { StateStore } from "./state-store.js";
import { getBackoffNoResetBaseMs, getBackoffNoResetCapMs } from "./scheduler/backoff-policies/registry.js";

function levelKey(laneId: string): string {
  return `no_reset_fallback_level:${laneId}`;
}

function untilKey(laneId: string): string {
  return `no_reset_fallback_until:${laneId}`;
}

/**
 * Window length for the given 1-indexed escalation level: base * 2^(level-1),
 * never above cap. Pure, exported for the table-driven tests.
 */
export function noResetFallbackWindowMs(level: number, baseMs: number, capMs: number): number {
  const exponent = Math.max(0, Math.floor(level) - 1);
  // Cap the exponent too, so a very long streak can't overflow to Infinity.
  const window = baseMs * Math.pow(2, Math.min(exponent, 52));
  return Math.min(window, Math.max(baseMs, capMs));
}

export interface NoResetFallbackState {
  /** Consecutive fallback windows; 0 when the ladder is clear. */
  level: number;
  /** End of the current fallback window, or null. */
  until: string | null;
}

export function getNoResetFallbackState(store: StateStore, laneId: string): NoResetFallbackState {
  const level = Number(store.getSetting(levelKey(laneId)) ?? "0");
  const until = store.getSetting(untilKey(laneId));
  return {
    level: Number.isInteger(level) && level > 0 ? level : 0,
    until: until && !Number.isNaN(Date.parse(until)) ? until : null,
  };
}

/**
 * The reset_at to record for a lane that just hit the no-reset fallback.
 * Inside an active window it returns that window's end unchanged; otherwise
 * it starts the next (escalated) window and persists it.
 */
export function resolveNoResetFallback(store: StateStore, laneId: string, now: Date): string {
  const state = getNoResetFallbackState(store, laneId);
  if (state.until !== null && Date.parse(state.until) > now.getTime()) return state.until;

  const level = state.level + 1;
  const windowMs = noResetFallbackWindowMs(level, getBackoffNoResetBaseMs(store), getBackoffNoResetCapMs(store));
  const until = new Date(now.getTime() + windowMs).toISOString();
  store.setSetting(levelKey(laneId), String(level));
  store.setSetting(untilKey(laneId), until);
  return until;
}

/** A successful probe or routed request: the next fallback starts at base again. */
export function clearNoResetFallback(store: StateStore, laneId: string): void {
  const state = getNoResetFallbackState(store, laneId);
  if (state.level === 0 && state.until === null) return;
  store.setSetting(levelKey(laneId), "0");
  store.setSetting(untilKey(laneId), "");
}

/** True when `resetAt` is this lane's current fallback window (not a provider-stated reset). */
export function isNoResetFallbackWindow(store: StateStore, laneId: string, resetAt: string | null): boolean {
  if (resetAt === null) return false;
  const { until } = getNoResetFallbackState(store, laneId);
  return until !== null && Date.parse(until) === Date.parse(resetAt);
}
