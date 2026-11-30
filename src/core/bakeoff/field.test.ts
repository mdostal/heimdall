import { test } from "node:test";
import assert from "node:assert/strict";
import { parseModelRoles } from "../model-roles.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RouteLedger } from "../routing/route-ledger.js";
import {
  normalizeModelId, postOutcome, spearman, summarizeContent, summarizeLedger, summarizeReviewField, verdictOutcome,
  type AgentRun, type PrFacts, type ReviewVerdictRecord,
} from "./field.js";
import { renderFieldReport } from "./field-report.js";
import { attributeComment, collectBoard, combineGate, mentionsPr, PrFactsCollector, runFromTask } from "../../cli/bakeoff-field.js";
import type { CommandRunner } from "../../cli/bakeoff-collect.js";

const PR = { owner: "o", repo: "r", number: 7, url: "https://github.com/o/r/pull/7" };

function verdict(extra: Partial<ReviewVerdictRecord> = {}): ReviewVerdictRecord {
  return { agent: "a1", model: "gemini-4-argon", ticket: "T-1", issueId: "i1", commentId: "c1", at: "2026-11-25T10:00:00Z", verdict: "approve", pr: PR, ...extra };
}

function facts(extra: Partial<PrFacts> = {}): PrFacts {
  return { state: "MERGED", mergedAt: "2026-11-25T10:05:00Z", mergeSha: "abcdef1234", commitDates: ["2026-11-25T09:00:00Z"], gate: "pass", revertedBy: null, laterFix: null, ...extra };
}

test("normalizeModelId: agent and gateway ids compare equal", () => {
  assert.equal(normalizeModelId("claude-opus-5-5"), normalizeModelId("anthropic/claude-opus-5.5"));
  assert.equal(normalizeModelId("google/gemini-4-neon"), "gemini-4-neon");
  assert.equal(normalizeModelId("claude-haiku-4-5-20251001"), "claude-haiku-4.5-20251001");
});

test("spearman: perfect, inverse, too few and constant", () => {
  assert.equal(spearman([1, 2, 3, 4], [10, 20, 30, 40]), 1);
  assert.equal(spearman([1, 2, 3, 4], [4, 3, 2, 1]), -1);
  assert.equal(spearman([1, 2], [1, 2]), null);
  assert.equal(spearman([1, 2, 3], [5, 5, 5]), null);
});

test("verdictOutcome: approve held / reverted / gate fail / later fix / pending", () => {
  assert.equal(verdictOutcome(verdict(), facts()).outcome, "held");
  assert.equal(verdictOutcome(verdict(), facts({ revertedBy: "1234567" })).outcome, "overruled");
  assert.equal(verdictOutcome(verdict(), facts({ gate: "fail" })).outcome, "overruled");
  assert.equal(verdictOutcome(verdict(), facts({ gate: "base_red" })).outcome, "held");
  assert.equal(verdictOutcome(verdict(), facts({ laterFix: "o/r#9" })).outcome, "overruled");
  assert.equal(verdictOutcome(verdict(), facts({ state: "OPEN", mergedAt: null })).outcome, "pending");
  assert.equal(verdictOutcome(verdict(), null).outcome, "unknown");
});

test("verdictOutcome: change request held when acted on, overruled when merged untouched", () => {
  const changes = verdict({ verdict: "changes" });
  assert.equal(verdictOutcome(changes, facts({ commitDates: ["2026-11-25T11:00:00Z"] })).outcome, "held");
  assert.equal(verdictOutcome(changes, facts({ state: "CLOSED", mergedAt: null })).outcome, "held");
  assert.equal(verdictOutcome(changes, facts()).outcome, "overruled");
  assert.equal(verdictOutcome(changes, facts({ state: "OPEN", mergedAt: null })).outcome, "pending");
});

test("summarizeReviewField: per-model runs, hold rate, cross-reviewer agreement, failed runs charged to the serving model", () => {
  const runs: AgentRun[] = [
    { agent: "a1", issueId: "i1", model: "gemini-4-argon", status: "completed", startedAt: "2026-11-25T09:50:00Z", completedAt: "2026-11-25T10:00:30Z", inputTokens: 1, outputTokens: 100, deliveredCommentIds: [] },
    { agent: "a1", issueId: "i2", model: null, status: "failed", startedAt: "2026-11-25T12:00:00Z", completedAt: "2026-11-25T12:00:05Z", inputTokens: 0, outputTokens: 0, deliveredCommentIds: [] },
    { agent: "a2", issueId: "i1", model: "claude-opus-5-5", status: "completed", startedAt: "2026-11-25T09:00:00Z", completedAt: "2026-11-25T09:10:00Z", inputTokens: 1, outputTokens: 300, deliveredCommentIds: [] },
  ];
  const verdicts = [
    verdict(),
    verdict({ agent: "a2", model: "claude-opus-5-5", commentId: "c2", at: "2026-11-25T09:10:00Z" }),
    verdict({ commentId: "c3", issueId: "i3", pr: { ...PR, number: 8, url: "https://github.com/o/r/pull/8" }, verdict: "changes" }),
  ];
  const prFacts = new Map<string, PrFacts | null>([[PR.url, facts()], ["https://github.com/o/r/pull/8", facts()]]);
  const { models } = summarizeReviewField(runs, verdicts, prFacts);
  const argon = models.find((m) => m.model === "gemini-4-argon");
  assert.ok(argon);
  assert.equal(argon.runs, 2);
  assert.equal(argon.failedRuns, 1);
  assert.equal(argon.p50RunSeconds, 630);
  assert.equal(argon.verdicts, 2);
  assert.equal(argon.held, 1);
  assert.equal(argon.overruled, 1);
  assert.equal(argon.holdRate, 0.5);
  assert.equal(argon.crossChecked, 1);
  assert.equal(argon.crossAgreed, 1);
  assert.equal(models.find((m) => m.model === "claude-opus-5.5")?.comparable, 1);
});

test("summarizeLedger: groups by model x task type, reads the outcome metadata contract", () => {
  const ledger = new RouteLedger(":memory:");
  const decide = (id: string, lane: string, taskType: string) =>
    ledger.recordDecision({ decisionId: id, requestSummary: { taskType }, candidateScores: [], result: "lane", chosenLane: lane, policyVersion: "1", heuristic: "scored", recordedAt: "2026-11-26T00:00:00Z" });
  decide("d1", "claude", "review");
  decide("d2", "claude", "review");
  decide("d3", "gemini", "review");
  ledger.recordDecision({ decisionId: "old", requestSummary: { taskType: "review" }, candidateScores: [], result: "lane", chosenLane: "claude", policyVersion: "1", heuristic: "scored", recordedAt: "2026-11-01T00:00:00Z" });
  ledger.reportOutcome({ decisionId: "d1", outcome: "pass", actualCost: 0.2, metadata: { model: "anthropic/claude-opus-5.5", latency_ms: 1000, review_agreement: true, rerun_count: 0 } });
  ledger.reportOutcome({ decisionId: "d2", outcome: "fail", actualCost: 0.4, metadata: { model: "claude-opus-5-5", latency_ms: 3000, review_agreement: false, rerun_count: 2 } });
  const entries = ledger.listDecisionsSince("2026-11-20T00:00:00Z");
  ledger.close();
  assert.equal(entries.length, 3);
  const rows = summarizeLedger(entries);
  const opus = rows.find((r) => r.model === "claude-opus-5.5");
  assert.ok(opus);
  assert.equal(opus.decisions, 2);
  assert.equal(opus.passRate, 0.5);
  assert.ok(Math.abs((opus.meanCost ?? 0) - 0.3) < 1e-9);
  assert.equal(opus.p50LatencyMs, 2000);
  assert.equal(opus.reviewAgreed, 1);
  assert.equal(opus.meanReruns, 1);
  assert.equal(rows.find((r) => r.model === "lane:gemini")?.reported, 0);
});

test("postOutcome + summarizeContent: view-weighted metrics, settling posts excluded", () => {
  const outcome = postOutcome({
    postId: "p",
    networks: [
      { isVideo: true, metrics: { views: 300, avgWatchTimeMs: 4000, skipRate: 40 }, retention: { hookRetention: 60 } },
      { isVideo: true, metrics: { views: 100, avgWatchTimeMs: 8000, skipRate: 20 }, retention: null },
    ],
  });
  assert.equal(outcome.avgWatchTimeMs, 5000);
  assert.equal(outcome.skipRate, 35);
  assert.equal(outcome.hookRetention, 60);
  const outcomes = new Map(
    [1, 2, 3, 4].map((i) => [`p${i}`, { postId: `p${i}`, avgWatchTimeMs: i * 1000, skipRate: 50 - i, hookRetention: i, settling: i === 4 }]),
  );
  const [stats] = summarizeContent([1, 2, 3, 4].map((i) => ({ postId: `p${i}`, model: "google/gemini-4-neon", score: i })), outcomes);
  assert.equal(stats.posts, 4);
  assert.equal(stats.withWatchTime, 3);
  assert.equal(stats.watchTimeCorrelation, 1);
  assert.equal(stats.notSkippedCorrelation, 1);
});

test("runFromTask / attributeComment: main model by output tokens; delivered ids, then time span", () => {
  const run = runFromTask({
    id: "t", agent_id: "a", issue_id: "i", status: "completed", created_at: "2026-11-25T10:00:00Z", started_at: "2026-11-25T10:00:00Z", completed_at: "2026-11-25T10:05:00Z",
    usage: [{ model: "helper", output_tokens: 5 }, { model: "google/gemini-4-neon", output_tokens: 500, input_tokens: 10 }],
  });
  assert.equal(run.model, "google/gemini-4-neon");
  assert.equal(run.outputTokens, 505);
  const other = { ...run, model: "x", startedAt: "2026-11-25T11:00:00Z", completedAt: "2026-11-25T11:05:00Z", deliveredCommentIds: ["c9"] };
  const comment = { id: "c1", author_type: "agent", author_id: "a", content: "", created_at: "2026-11-25T10:04:00Z" };
  assert.equal(attributeComment(comment, "i", [other, run])?.model, "google/gemini-4-neon");
  assert.equal(attributeComment({ ...comment, id: "c9" }, "i", [run, other])?.model, "x");
  assert.equal(attributeComment(comment, "elsewhere", [run]), null);
});

test("combineGate and mentionsPr", () => {
  const ok = (name: string) => ({ name, conclusion: "success" });
  const bad = (name: string) => ({ name, conclusion: "failure" });
  assert.equal(combineGate([ok("test"), bad("lint")], null), "fail");
  assert.equal(combineGate([ok("test")], null), "pass");
  assert.equal(combineGate([ok("test"), bad("promote")], null), "pass");
  assert.equal(combineGate([bad("deploy-preview")], null), "none");
  assert.equal(combineGate([bad("lint")], [bad("lint")]), "base_red");
  assert.equal(combineGate([bad("lint"), bad("test")], [bad("lint")]), "fail");
  assert.equal(combineGate([{ name: "x", conclusion: "skipped" }], null), "none");
  assert.ok(mentionsPr("Revert \"feat\" (#7)", PR, null, null));
  assert.ok(!mentionsPr("closes #70", PR, null, null));
  assert.ok(mentionsPr("Revert abcdef1 because", PR, "abcdef1234", null));
});

function fakeRunner(routes: Array<[RegExp, unknown]>): CommandRunner & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    run(cmd, args) {
      const line = `${cmd} ${args.join(" ")}`;
      calls.push(line);
      const hit = routes.find(([re]) => re.test(line));
      return hit ? { status: 0, stdout: JSON.stringify(hit[1]), stderr: "" } : { status: 1, stdout: "", stderr: "no route" };
    },
  };
}

test("collectBoard + PrFactsCollector against a fake multica/gh", () => {
  const runner = fakeRunner([
    [/^multica agent tasks a1/, [
      { id: "t1", agent_id: "a1", issue_id: "i1", status: "completed", created_at: "2026-11-25T10:00:00Z", started_at: "2026-11-25T10:00:00Z", completed_at: "2026-11-25T10:05:00Z", delivered_comment_ids: ["c1"], usage: [{ model: "google/gemini-4-neon", output_tokens: 10 }] },
      { id: "t0", agent_id: "a1", issue_id: "i0", status: "completed", created_at: "2026-10-01T10:00:00Z", started_at: null, completed_at: null, usage: [] },
    ]],
    [/^multica issue comment list i1/, [
      { id: "c1", author_type: "agent", author_id: "a1", content: "Reviewed + merged https://github.com/o/r/pull/7", created_at: "2026-11-25T10:04:00Z" },
      { id: "c2", author_type: "agent", author_id: "a1", content: "opencode exited with error", created_at: "2026-11-25T10:04:30Z" },
      { id: "c3", author_type: "member", author_id: "m", content: "Reviewed + merged https://github.com/o/r/pull/7", created_at: "2026-11-25T10:06:00Z" },
    ]],
    [/^multica issue get i1/, { identifier: "T-1" }],
    [/^gh pr view 7/, { state: "MERGED", title: "feat: thing", mergedAt: "2026-11-25T10:05:00Z", mergeCommit: { oid: "abcdef1234" }, baseRefName: "dev", commits: [{ committedDate: "2026-11-25T09:00:00Z" }] }],
    [/check-runs/, { check_runs: [{ name: "test", conclusion: "success" }] }],
    [/\/status$/, { state: "pending", statuses: [] }],
    [/commits\/abcdef1234$/, { parents: [{ sha: "base000" }] }],
    [/repos\/o\/r\/commits\?sha=dev/, [{ sha: "9999999aaa", commit: { message: "Revert \"feat: thing\" (#7)", committer: { date: "2026-11-26T00:00:00Z" } } }]],
    [/^gh pr list --repo o\/r/, []],
  ]);
  const board = collectBoard(runner, { reviewerIds: ["a1"], from: "2026-11-20T00:00:00Z", to: "2026-11-30T00:00:00Z", log: () => {} });
  assert.equal(board.runs.length, 1);
  assert.equal(board.verdicts.length, 1);
  assert.equal(board.verdicts[0].model, "google/gemini-4-neon");
  assert.equal(board.verdicts[0].ticket, "T-1");
  assert.deepEqual(board.unparsed, { a1: 1 });
  const f = new PrFactsCollector(runner, "2026-11-20T00:00:00Z").facts(PR);
  assert.ok(f);
  assert.equal(f.gate, "pass");
  assert.equal(f.revertedBy, "9999999");
  assert.equal(verdictOutcome(board.verdicts[0], f).outcome, "overruled");
});

test("renderFieldReport: comparison set always shown, gate at 30, no ledger / content explained", () => {
  const roles = parseModelRoles(readFileSync(join(process.cwd(), "config", "model-roles.yaml"), "utf8"));
  const runs: AgentRun[] = [];
  const { models } = summarizeReviewField(runs, [verdict()], new Map([[PR.url, facts()]]));
  const md = renderFieldReport({
    window: { from: "2026-11-16T00:00:00Z", to: "2026-11-30T00:00:00Z" }, generatedAt: "2026-11-30T00:00:00Z", roles,
    agentNames: { a1: "auriga-review-gemini" }, review: { models, unparsed: {}, prsChecked: 1 }, ledger: null, content: null,
  });
  assert.match(md, /google\/gemini-4-neon \| comparison .* no field data/);
  assert.match(md, /anthropic\/claude-fable-5\.2/);
  assert.match(md, /gemini-4-argon \| seen in field \| auriga-review-gemini/);
  assert.match(md, /1 < 30: report only/);
  assert.match(md, /No Heimdall database/);
  assert.match(md, /FLAYR_API_URL/);
  assert.doesNotMatch(md, /T-1|github\.com/);
});
