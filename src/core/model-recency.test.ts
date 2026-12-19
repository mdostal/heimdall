import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultEnabledModelIds, isStaleGeminiId } from "./model-recency.js";
import type { RawModelEntry } from "./signal-sources/model-list/claude.js";

function entry(id: string, createdAt: string | null): RawModelEntry {
  return { id, createdAt };
}

test("claude/codex: returns the top-N most recently created entries, not an arbitrary subset", () => {
  const entries = [
    entry("model-oldest", "2024-01-01T00:00:00Z"),
    entry("model-newest", "2026-08-01T00:00:00Z"),
    entry("model-middle", "2025-06-01T00:00:00Z"),
  ];
  const enabled = defaultEnabledModelIds("claude", entries);
  assert.ok(enabled.has("model-newest"));
  assert.ok(enabled.has("model-middle"));
  assert.ok(enabled.has("model-oldest")); // window (5) is larger than this list — all 3 fit
});

test("claude/codex: a window smaller than the list excludes the oldest entries", () => {
  const entries = Array.from({ length: 8 }, (_, i) =>
    entry(`model-${i}`, new Date(2026, 0, i + 1).toISOString()),
  );
  const enabled = defaultEnabledModelIds("codex", entries);
  assert.equal(enabled.size, 5);
  assert.ok(enabled.has("model-7"), "the most recently created entry must be included");
  assert.ok(!enabled.has("model-0"), "the oldest entry must be excluded once the window is full");
});

test("kimi: every createdAt null across the board -> enable ALL entries (no signal, never guess a subset)", () => {
  const entries = [entry("kimi-a", null), entry("kimi-b", null), entry("kimi-c", null)];
  const enabled = defaultEnabledModelIds("kimi", entries);
  assert.deepEqual([...enabled].sort(), ["kimi-a", "kimi-b", "kimi-c"]);
});

test("kimi: createdAt present -> behaves like the claude/codex top-N case", () => {
  const entries = Array.from({ length: 8 }, (_, i) => entry(`kimi-${i}`, new Date(2026, 0, i + 1).toISOString()));
  const enabled = defaultEnabledModelIds("kimi", entries);
  assert.equal(enabled.size, 5);
  assert.ok(enabled.has("kimi-7"));
});

test("gemini (PANT-1567): 4+ enabled for every role, 3.x only for flash at 3.8 or later", () => {
  const entries = [
    entry("gemini-2.5-pro", null),
    entry("gemini-2.5-flash", null),
    entry("gemini-3-pro-preview", null),
    entry("gemini-3-flash-preview", null),
    entry("gemini-3.7-flash", null),
    entry("gemini-3.8-flash", null),
    entry("gemini-3.8-flash-tts", null),
    entry("gemini-3.8-live", null),
    entry("gemini-4-neon", null),
  ];
  const enabled = defaultEnabledModelIds("gemini", entries);
  assert.deepEqual([...enabled].sort(), ["gemini-3.8-flash", "gemini-3.8-flash-tts", "gemini-4-neon"]);
});

test("gemini: an id that doesn't match the generation pattern defaults to INCLUDED, not silently excluded", () => {
  const entries = [entry("gemini-4-neon", null), entry("some-unrecognized-model-name", null)];
  const enabled = defaultEnabledModelIds("gemini", entries);
  assert.ok(enabled.has("gemini-4-neon"));
  assert.ok(enabled.has("some-unrecognized-model-name"), "unparseable ids must default to included (safe-open)");
});

test("an empty entries array for any provider returns an empty set without throwing", () => {
  assert.deepEqual(defaultEnabledModelIds("claude", []), new Set());
  assert.deepEqual(defaultEnabledModelIds("gemini", []), new Set());
  assert.deepEqual(defaultEnabledModelIds("kimi", []), new Set());
  assert.deepEqual(defaultEnabledModelIds("codex", []), new Set());
});

test("stale Gemini stays disabled even when no newer generation is listed (gemini + openrouter)", () => {
  assert.equal(defaultEnabledModelIds("gemini", [entry("gemini-2.5-pro", null)]).size, 0);
  const enabled = defaultEnabledModelIds("openrouter", [
    entry("google/gemini-2.5-pro", null), entry("google/gemini-3-pro", null),
    entry("google/gemini-3.8-flash:batch", null), entry("google/gemini-4-neon", null),
    entry("anthropic/claude-sonnet-4", null),
  ]);
  assert.deepEqual([...enabled], ["google/gemini-3.8-flash:batch", "google/gemini-4-neon", "anthropic/claude-sonnet-4"]);
});

test("isStaleGeminiId: the PANT-1567 floor, and non-Gemini ids are never stale", () => {
  for (const id of ["gemini-2.5-pro", "gemini-3-pro-preview", "gemini-3.1-pro-preview", "gemini-3.7-flash", "google/gemini-2.5-flash", "gemini-3.8-pro"]) {
    assert.equal(isStaleGeminiId(id), true, id);
  }
  for (const id of ["gemini-4-neon", "google/gemini-4-argon:batch", "gemini-3.8-flash", "gemini-3.8-flash-lite-tts", "gemini-nano-banana-2.1", "gemma-4-31b-it", "claude-opus-5-5"]) {
    assert.equal(isStaleGeminiId(id), false, id);
  }
});
