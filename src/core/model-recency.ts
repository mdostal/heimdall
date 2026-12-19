// Per-provider "default to newest models" heuristic — hdl-mc-03. Pure
// function, no I/O — consumes RawModelEntry[] (hdl-mc-02's fetch layer),
// produces the set of model ids that should default to enabled the first
// time they're seen. Every branch below defaults to the SAFE-OPEN choice
// (include) whenever there's no reliable signal to rank by — the harm of
// over-including a slightly-older model (operator sees one extra option,
// can disable it) is far smaller than silently hiding a model an
// operator's own lane already declares. See
// .pHive/epics/hdl-model-catalog/docs/research-brief.md for the sourced
// per-provider signal confirmation this table is built from.

import type { RawModelEntry } from "./signal-sources/model-list/claude.js";

// "Newest ones" is deliberately a top-N window, not just the single latest
// release — an operator's own explicitly-declared HEIMDALL_LANE_N_MODEL
// should very likely land inside the default-enabled set on first boot.
const RECENCY_WINDOW_SIZE = 5;

function topNByCreatedAt(entries: RawModelEntry[], n: number): Set<string> {
  const sorted = [...entries].sort((a, b) => {
    if (a.createdAt === null && b.createdAt === null) return 0;
    if (a.createdAt === null) return 1; // nulls sort last — least likely to rank as "newest"
    if (b.createdAt === null) return -1;
    return b.createdAt.localeCompare(a.createdAt); // descending — newest first
  });
  return new Set(sorted.slice(0, n).map((entry) => entry.id));
}

// Gemini has no date field — extract the leading generation number from
// the id (e.g. "gemini-3.8-flash" -> 3.8, "google/gemini-4-neon" -> 4).
//
// PANT-1567 currency floor (founder, 2026-11-30): Gemini 3.x is acceptable
// only for flash roles and never below 3.8; every other Gemini id must be
// generation 4 or later. The same predicate gates the recency default here
// AND the per-role model table (model-roles.ts), so "what Heimdall enables
// by default" and "what a role may be assigned" can never drift apart.
// Ids that don't carry a gemini-N generation (gemma, nano-banana, an
// unrecognized name) are not Gemini-generation ids and stay safe-open.
export const GEMINI_GENERATION_RE = /^(?:google\/)?gemini-(\d+(?:\.\d+)?)(?=[-:]|$)/;
export const GEMINI_FLASH_FLOOR = 3.8;
export const GEMINI_GENERAL_FLOOR = 4;

export function geminiGeneration(modelId: string): number | null {
  const match = modelId.match(GEMINI_GENERATION_RE);
  return match ? Number(match[1]) : null;
}

/** True when `modelId` is a Gemini id older than the currency floor. Non-Gemini ids are never stale. */
export function isStaleGeminiId(modelId: string): boolean {
  const generation = geminiGeneration(modelId);
  if (generation === null) return false;
  if (generation >= GEMINI_GENERAL_FLOOR) return false;
  const isFlash = /-flash(?:[-:]|$)/.test(modelId);
  return !(isFlash && generation >= GEMINI_FLASH_FLOOR);
}

function geminiDefaults(entries: RawModelEntry[]): Set<string> {
  return new Set(entries.filter((entry) => !isStaleGeminiId(entry.id)).map((entry) => entry.id));
}

export function defaultEnabledModelIds(provider: string, entries: RawModelEntry[]): Set<string> {
  if (entries.length === 0) return new Set();

  if (provider === "gemini") {
    return geminiDefaults(entries);
  }

  if (provider === "claude" || provider === "codex") {
    return topNByCreatedAt(entries, RECENCY_WINDOW_SIZE);
  }

  if (provider === "kimi" || provider === "subq") {
    const hasAnySignal = entries.some((entry) => entry.createdAt !== null);
    // No real signal to rank by across the whole list -- enable everything
    // rather than guess a subset (research-brief.md's documented fallback).
    if (!hasAnySignal) return new Set(entries.map((entry) => entry.id));
    return topNByCreatedAt(entries, RECENCY_WINDOW_SIZE);
  }

  if (provider === "openrouter" || provider === "grok") {
    return geminiDefaults(entries);
  }

  // An ungated/unrecognized provider reaching this function is not
  // expected (model-catalog.ts only calls this for a registered
  // provider) — safe-open rather than silently returning an empty set.
  return new Set(entries.map((entry) => entry.id));
}
