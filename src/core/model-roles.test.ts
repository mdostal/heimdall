import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  MODEL_ROLES,
  ModelRolesConfigError,
  currencyViolation,
  getModelRole,
  installModelRoles,
  parseModelRoles,
  syncModelRolesToStore,
} from "./model-roles.js";
import { StateStore } from "./state-store.js";

const REAL_FILE = join(process.cwd(), "config", "model-roles.yaml");

function minimal(overrides: Record<string, string> = {}): string {
  const models: Record<string, string> = {
    review: "anthropic/claude-opus-5.5",
    research: "anthropic/claude-opus-5.5",
    code_build: "anthropic/claude-opus-5.5",
    captions_judging: "google/gemini-4-argon",
    vision: "google/gemini-4-carbon",
    image: "google/gemini-nano-banana-2.1",
    tts: "gemini-3.8-flash-tts",
    fast: "google/gemini-3.8-flash",
    ...overrides,
  };
  return [
    'version: "1.0"',
    "contenders: [google/gemini-4-neon]",
    "roles:",
    ...Object.entries(models).map(([role, model]) => `  ${role}:\n    provider: openrouter\n    model: ${model}`),
  ].join("\n");
}

test("the shipped config/model-roles.yaml is valid and covers every role", () => {
  const file = parseModelRoles(readFileSync(REAL_FILE, "utf8"));
  assert.deepEqual(file.roles.map((role) => role.role).sort(), [...MODEL_ROLES].sort());
  assert.ok(file.contenders.includes("google/gemini-4-neon"));
  assert.ok(file.roles.filter((role) => role.bakeoff !== null).length >= 3);
});

test("currency floor: stale Gemini rejected everywhere, 3.8 flash only in flash roles", () => {
  assert.match(currencyViolation("review", "google/gemini-3-pro-preview") ?? "", /older than the Gemini floor/);
  assert.match(currencyViolation("fast", "google/gemini-3.7-flash") ?? "", /older/);
  assert.match(currencyViolation("vision", "google/gemini-3.8-flash") ?? "", /not a flash role/);
  assert.equal(currencyViolation("fast", "google/gemini-3.8-flash"), null);
  assert.equal(currencyViolation("tts", "gemini-3.8-flash-tts"), null);
  assert.equal(currencyViolation("review", "google/gemini-4-neon"), null);
  assert.equal(currencyViolation("image", "google/gemini-nano-banana-2.1"), null);
});

test("parseModelRoles rejects a stale holder, an unknown role and a missing role", () => {
  assert.throws(() => parseModelRoles(minimal({ research: "google/gemini-2.5-pro" })), ModelRolesConfigError);
  assert.throws(() => parseModelRoles(minimal() + "\n  karaoke:\n    provider: x\n    model: y"), /unknown role "karaoke"/);
  assert.throws(() => parseModelRoles(minimal().replace(/  fast:\n.*\n.*$/, "")), /role "fast" is missing/);
});

test("rules default when absent and are range-checked when present", () => {
  assert.equal(parseModelRoles(minimal()).rules.quality_margin, 0.5);
  assert.throws(() => parseModelRoles(minimal() + "\nrules:\n  cost_ratio: 3"), /cost_ratio/);
});

test("sync puts the table in the catalog; getModelRole answers and rejects unknown roles", () => {
  const store = new StateStore(":memory:");
  syncModelRolesToStore(store, parseModelRoles(minimal()), "2026-11-30T00:00:00Z");
  const review = getModelRole(store, "review");
  assert.ok(review.ok && review.role.model_id === "anthropic/claude-opus-5.5");
  assert.deepEqual(getModelRole(store, "nope"), { ok: false, error: "unknown_role", known: MODEL_ROLES });
});

test("installModelRoles keeps the previous catalog when the file is invalid", () => {
  const store = new StateStore(":memory:");
  syncModelRolesToStore(store, parseModelRoles(minimal()), "2026-11-30T00:00:00Z");
  const logs: string[] = [];
  assert.equal(installModelRoles(store, "/nonexistent/model-roles.yaml", (m) => logs.push(m)), null);
  assert.equal(store.getModelRoles().length, MODEL_ROLES.length);
  assert.match(logs[0], /no role table/);
});
