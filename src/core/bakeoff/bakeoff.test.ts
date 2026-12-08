import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseModelRoles, DEFAULT_BAKEOFF_RULES } from "../model-roles.js";
import type { CompletionRequest, CompletionResult } from "./gateway.js";
import { parseJudgeScore, parseReviewVerdict } from "./prompts.js";
import { applyRoleChange, roleChangesFrom, ProposalError } from "./proposal.js";
import { renderBakeoffReport, summarizeBakeoff } from "./report.js";
import { candidatesFor, judgesFor, runBakeoff } from "./runner.js";
import { parseSampleSet, SampleSetError, type SampleSet } from "./samples.js";
import { decideRole, type CandidateStats } from "./verdict.js";

// Small fixtures: the decision rules with a 3-sample floor (production is 30, founder 2026-11-30).
const RULES = { ...DEFAULT_BAKEOFF_RULES, min_samples: 3 };

test("default switch floor is 30 comparable tasks", () => {
  assert.equal(DEFAULT_BAKEOFF_RULES.min_samples, 30);
  assert.equal(parseModelRoles(ROLES_YAML).rules.min_samples, 30);
});

const ROLES_YAML = readFileSync(join(process.cwd(), "config", "model-roles.yaml"), "utf8");

function stats(model: string, meanQuality: number, costPerTask: number, extra: Partial<CandidateStats> = {}): CandidateStats {
  return { model, samples: 5, scored: 5, errors: 0, errorRate: 0, meanQuality, verdictAgreement: null, costPerTask, p50LatencyMs: 1000, ...extra };
}

test("decideRole: clear quality win that is cheaper switches; pricier needs the founder", () => {
  const holder = stats("h", 7, 0.1);
  assert.deepEqual(decideRole(holder, [stats("c", 7.6, 0.05)], RULES).decision, "switch");
  const pricey = decideRole(holder, [stats("c", 7.6, 0.2)], RULES);
  assert.equal(pricey.decision, "switch_needs_founder");
  assert.equal(pricey.winner, "c");
});

test("decideRole: inside the margin keeps the holder unless much cheaper at equal quality", () => {
  const holder = stats("h", 7, 0.1);
  assert.equal(decideRole(holder, [stats("c", 7.4, 0.09)], RULES).decision, "keep");
  assert.equal(decideRole(holder, [stats("c", 6.8, 0.05)], RULES).decision, "switch");
  assert.equal(decideRole(holder, [stats("c", 6.5, 0.01)], RULES).decision, "keep");
});

test("decideRole: error rate, sample count and holder sample count gate the verdict", () => {
  const holder = stats("h", 5, 0.1);
  assert.equal(decideRole(holder, [stats("c", 9, 0.01, { errors: 2, errorRate: 0.4 })], RULES).decision, "keep");
  assert.equal(decideRole(holder, [stats("c", 9, 0.01, { scored: 2 })], RULES).decision, "keep");
  assert.equal(decideRole(stats("h", 5, 0.1, { scored: 1 }), [stats("c", 9, 0.01)], RULES).decision, "no_verdict");
});

test("prompts: judge JSON and review VERDICT parsing", () => {
  assert.deepEqual(parseJudgeScore('```json\n{"score": 7.5, "notes": "ok"}\n```'), { score: 7.5, notes: "ok" });
  assert.equal(parseJudgeScore('{"score": 11}'), null);
  assert.equal(parseJudgeScore("no json"), null);
  assert.equal(parseReviewVerdict("blah\nVERDICT: CHANGES\n...\n**VERDICT: APPROVE**"), "approve");
  assert.equal(parseReviewVerdict("verdict: changes"), "changes");
  assert.equal(parseReviewVerdict("looks fine"), null);
});

test("samples: validation", () => {
  assert.throws(() => parseSampleSet("{}"), SampleSetError);
  const sample = { id: "a", kind: "review", source: "s", title: "t", input: "i", reference: "r" };
  assert.throws(() => parseSampleSet(JSON.stringify({ window: { from: "a", to: "b" }, samples: [sample, sample] })), /duplicated/);
  assert.throws(() => parseSampleSet(JSON.stringify({ window: { from: "a", to: "b" }, samples: [{ ...sample, kind: "code" }] })), /kind/);
  assert.equal(parseSampleSet(JSON.stringify({ window: { from: "a", to: "b" }, samples: [sample] })).samples.length, 1);
});

test("judgesFor never uses the candidate's own vendor", () => {
  const judges = ["anthropic/claude-opus-5.5", "openai/gpt-6.2-sol", "google/gemini-4-argon"];
  assert.deepEqual(judgesFor("anthropic/claude-fable-5.2", judges), ["openai/gpt-6.2-sol", "google/gemini-4-argon"]);
  assert.deepEqual(judgesFor("google/gemini-4-neon", judges), ["anthropic/claude-opus-5.5", "openai/gpt-6.2-sol"]);
  assert.equal(judgesFor("x-ai/grok-4.7", judges).length, 2);
});

test("candidatesFor applies the currency floor per role", () => {
  const file = parseModelRoles(ROLES_YAML);
  const review = file.roles.find((r) => r.role === "review")!;
  const { candidates, skipped } = candidatesFor(review, file, ["google/gemini-3.8-flash", "google/gemini-2.5-pro", "anthropic/claude-opus-5.5"]);
  assert.equal(candidates[0], "anthropic/claude-opus-5.5");
  assert.ok(candidates.includes("google/gemini-4-neon"));
  assert.equal(candidates.filter((c) => c === "anthropic/claude-opus-5.5").length, 1);
  assert.deepEqual(skipped.map((s) => s.model).sort(), ["google/gemini-2.5-pro", "google/gemini-3.8-flash"]);
  const fast = file.roles.find((r) => r.role === "fast")!;
  assert.ok(candidatesFor(fast, file, ["google/gemini-3.8-flash"]).candidates.includes("google/gemini-3.8-flash"));
});

test("runBakeoff end to end with a fake gateway: neon wins review, report and proposal follow", async () => {
  const file = { ...parseModelRoles(ROLES_YAML), rules: RULES };
  const quality: Record<string, number> = { "google/gemini-4-neon": 9 };
  const calls: CompletionRequest[] = [];
  const complete = async (request: CompletionRequest): Promise<CompletionResult> => {
    calls.push(request);
    if (request.system.startsWith("You are a strict evaluator")) {
      const candidate = /CANDIDATE=(\S+)/.exec(request.user)?.[1] ?? "";
      return { ok: true, text: JSON.stringify({ score: quality[candidate] ?? 7, notes: "n" }), inputTokens: 1, outputTokens: 1, costUsd: 0.001, latencyMs: 10 };
    }
    if (request.model === "x-ai/grok-4.7") return { ok: false, text: "", inputTokens: 0, outputTokens: 0, costUsd: 0, latencyMs: 5, error: "HTTP 500" };
    const cost = request.model === "google/gemini-4-neon" ? 0.01 : 0.02;
    return { ok: true, text: `CANDIDATE=${request.model}\nVERDICT: APPROVE`, inputTokens: 1, outputTokens: 1, costUsd: cost, latencyMs: 100 };
  };
  const samples: SampleSet = {
    window: { from: "2026-11-23", to: "2026-11-30" },
    collected_at: "2026-11-30T00:00:00Z",
    samples: [1, 2, 3].map((n) => ({ id: `r${n}`, kind: "review" as const, source: "s", title: "t", input: "i", reference: "r", expected_verdict: "approve" as const })),
  };
  const result = await runBakeoff({ roles: file, samples, complete, reason: "test", onlyRoles: ["review", "research", "code_build"], concurrency: 3 });
  assert.equal(result.roles.length, 1);
  const review = result.roles[0];
  assert.equal(review.decision.decision, "switch");
  assert.equal(review.decision.winner, "google/gemini-4-neon");
  const grok = review.candidates.find((c) => c.model === "x-ai/grok-4.7")!;
  assert.equal(grok.errorRate, 1);
  assert.equal(review.candidates.find((c) => c.model === "google/gemini-4-neon")!.verdictAgreement, 1);
  assert.deepEqual(result.notJudged.map((n) => n.role).sort(), ["code_build", "research"]);
  // Every answer judged by two non-self-vendor judges.
  const judgeCalls = calls.filter((c) => c.system.startsWith("You are a strict evaluator"));
  assert.ok(judgeCalls.every((c) => !(c.model.startsWith("google/") && c.user.includes("CANDIDATE=google/"))));

  const report = renderBakeoffReport(result);
  assert.match(report, /\| review \| `anthropic\/claude-opus-5.5` \| switch \(PR to dev\)/);
  assert.match(report, /x-ai\/grok-4.7.*\| 3\/3 \|/);
  assert.match(report, /Judge notes per sample/);
  assert.doesNotMatch(renderBakeoffReport(result, { includeNotes: false }), /Judge notes per sample|r1:/);
  assert.match(summarizeBakeoff(result), /review: switch -> google\/gemini-4-neon/);

  const [change] = roleChangesFrom(result.roles);
  const next = applyRoleChange(ROLES_YAML, change);
  const reparsed = parseModelRoles(next).roles.find((r) => r.role === "review")!;
  assert.equal(reparsed.model, "google/gemini-4-neon");
  assert.deepEqual(reparsed.challengers, ["anthropic/claude-opus-5.5", "openai/gpt-6.2-sol", "x-ai/grok-4.7"]);
  assert.equal(parseModelRoles(next).roles.find((r) => r.role === "research")!.model, "anthropic/claude-opus-5.5", "other roles untouched");
  assert.ok(next.includes("# Per-role model table (PANT-1567)"), "comments kept");
});

test("applyRoleChange refuses a stale holder and a floor-breaking winner", () => {
  assert.throws(
    () => applyRoleChange(ROLES_YAML, { role: "review", from: "openai/gpt-6.2-sol", to: "google/gemini-4-neon", needsFounder: false, reason: "" }),
    ProposalError,
  );
  assert.throws(() =>
    applyRoleChange(ROLES_YAML, { role: "review", from: "anthropic/claude-opus-5.5", to: "google/gemini-3.8-flash", needsFounder: false, reason: "" }),
  );
});
