// PANT-1567 — field data for the weekly bake-off: what each model actually
// did on real work, next to the offline bake-off scores. Three sources:
//
//   1. Heimdall routing outcomes (routing_decisions + routing_outcomes): model,
//      lane, task type, cost, latency, pass/fail, review agreement, re-runs.
//   2. Board outcomes for review agents: each verdict (approve / changes) and
//      whether it held (merge not reverted, gate passed on the merge commit,
//      no later fix PR pointing back at it; a change request the builder acted
//      on), plus run failures, duration and tokens from the agent's runs.
//   3. flayr post analytics for content roles: a model's hook/caption score
//      against the post's real watch time, skip rate and hook retention.
//
// Everything here is pure; src/cli/bakeoff-field.ts gathers the inputs.

import type { RouteDecisionEntry } from "../routing/route-ledger.js";
import type { ReviewVerdict } from "./samples.js";

/** Below this many comparable tasks a role is reported, never switched (founder, 2026-11-30). */
export const FIELD_MIN_COMPARABLE_TASKS = 30;

// ---------------------------------------------------------------- helpers

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function mean(values: number[]): number | null {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
}

function ranks(values: number[]): number[] {
  const order = values.map((v, i) => [v, i] as const).sort((a, b) => a[0] - b[0]);
  const out = new Array<number>(values.length);
  for (let i = 0; i < order.length; ) {
    let j = i;
    while (j + 1 < order.length && order[j + 1][0] === order[i][0]) j++;
    const rank = (i + j) / 2 + 1; // ties share the mean rank
    for (let k = i; k <= j; k++) out[order[k][1]] = rank;
    i = j + 1;
  }
  return out;
}

/** Spearman rank correlation; null with fewer than 3 pairs or no variance. */
export function spearman(xs: number[], ys: number[]): number | null {
  if (xs.length !== ys.length || xs.length < 3) return null;
  const rx = ranks(xs);
  const ry = ranks(ys);
  const mx = mean(rx) as number;
  const my = mean(ry) as number;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < rx.length; i++) {
    num += (rx[i] - mx) * (ry[i] - my);
    dx += (rx[i] - mx) ** 2;
    dy += (ry[i] - my) ** 2;
  }
  return dx === 0 || dy === 0 ? null : num / Math.sqrt(dx * dy);
}

/** Model ids from agent runs ("claude-opus-5-5") and the gateway ("anthropic/claude-opus-5.5") compare equal. */
export function normalizeModelId(model: string): string {
  return model.replace(/^[\w-]+\//, "").replace(/(\d)-(\d)(?!\d)/g, "$1.$2").toLowerCase();
}

// ---------------------------------------------------------- 2. board outcomes

export interface AgentRun {
  agent: string;
  issueId: string;
  /** The model the run billed most output tokens to; null when the run never reached a model. */
  model: string | null;
  status: "completed" | "failed" | "cancelled" | string;
  startedAt: string | null;
  completedAt: string | null;
  inputTokens: number;
  outputTokens: number;
  deliveredCommentIds: string[];
}

export interface ReviewVerdictRecord {
  agent: string;
  model: string | null;
  ticket: string;
  issueId: string;
  commentId: string;
  at: string;
  verdict: ReviewVerdict;
  pr: { owner: string; repo: string; number: number; url: string };
}

/** base_red: every gate check that failed on the merge commit was already failing on the base it merged into. */
export type GateResult = "pass" | "fail" | "base_red" | "none";

export interface PrFacts {
  state: "MERGED" | "CLOSED" | "OPEN" | string;
  mergedAt: string | null;
  mergeSha: string | null;
  /** Commit dates on the PR branch (to see whether the builder acted on a change request). */
  commitDates: string[];
  /** Checks on the merge commit. */
  gate: GateResult;
  /** A later "Revert ..." commit on the base branch that names this PR, its title or merge commit. */
  revertedBy: string | null;
  /** A later merged fix/bug/regression PR whose title or body points back at this PR. */
  laterFix: string | null;
}

export type VerdictOutcome = "held" | "overruled" | "pending" | "unknown";

/**
 * Did the verdict hold?
 *   approve: held when the PR merged, no revert, the gate did not fail on the
 *            merge commit and no later fix PR points back at it; overruled
 *            otherwise; pending while it is still open.
 *   changes: held when the builder pushed commits after the request or the PR
 *            was closed unmerged; overruled when it merged with no new commits;
 *            pending while open with nothing pushed.
 */
export function verdictOutcome(verdict: ReviewVerdictRecord, facts: PrFacts | null): { outcome: VerdictOutcome; why: string } {
  if (!facts) return { outcome: "unknown", why: "PR not readable" };
  if (verdict.verdict === "approve") {
    if (facts.state === "OPEN") return { outcome: "pending", why: "PR still open" };
    if (facts.state !== "MERGED") return { outcome: "overruled", why: "approved but closed unmerged" };
    if (facts.revertedBy) return { outcome: "overruled", why: `reverted (${facts.revertedBy})` };
    if (facts.gate === "fail") return { outcome: "overruled", why: "gate failed on the merge commit" };
    if (facts.laterFix) return { outcome: "overruled", why: `later fix ${facts.laterFix}` };
    const why = { pass: "merged, gate passed", base_red: "merged; the failing checks were already red on the base", none: "merged, no gate checks on the merge commit", fail: "" }[facts.gate];
    return { outcome: "held", why };
  }
  const acted = facts.commitDates.some((date) => date > verdict.at);
  if (acted) return { outcome: "held", why: "builder pushed commits after the request" };
  if (facts.state === "CLOSED") return { outcome: "held", why: "closed unmerged" };
  if (facts.state === "MERGED") return { outcome: "overruled", why: "merged with no new commits" };
  return { outcome: "pending", why: "open, nothing pushed yet" };
}

export interface ReviewModelStats {
  model: string;
  agents: string[];
  runs: number;
  failedRuns: number;
  p50RunSeconds: number | null;
  meanOutputTokens: number | null;
  verdicts: number;
  approve: number;
  changes: number;
  held: number;
  overruled: number;
  pending: number;
  unknown: number;
  /** held / (held + overruled): the share of settled verdicts that stood. */
  holdRate: number | null;
  reverted: number;
  gateFailAfterApprove: number;
  /** Approved, merged, and the base branch was already red on the same checks (not counted against the model). */
  baseRedAfterApprove: number;
  laterFix: number;
  /** Tickets this model gave more than one verdict on (a re-review). */
  reReviewedTickets: number;
  /** The same PR reviewed by another agent: how often the verdicts matched. */
  crossChecked: number;
  crossAgreed: number;
  /** Settled verdicts: the count the switch gate looks at. */
  comparable: number;
}

export interface ReviewOutcomeRow {
  verdict: ReviewVerdictRecord;
  outcome: VerdictOutcome;
  why: string;
}

export function summarizeReviewField(runs: AgentRun[], verdicts: ReviewVerdictRecord[], facts: Map<string, PrFacts | null>): {
  models: ReviewModelStats[];
  rows: ReviewOutcomeRow[];
} {
  const rows: ReviewOutcomeRow[] = verdicts.map((verdict) => ({ verdict, ...verdictOutcome(verdict, facts.get(verdict.pr.url) ?? null) }));
  const byModel = new Map<string, ReviewModelStats>();
  const stats = (model: string): ReviewModelStats => {
    let s = byModel.get(model);
    if (!s) {
      s = {
        model, agents: [], runs: 0, failedRuns: 0, p50RunSeconds: null, meanOutputTokens: null,
        verdicts: 0, approve: 0, changes: 0, held: 0, overruled: 0, pending: 0, unknown: 0, holdRate: null,
        reverted: 0, gateFailAfterApprove: 0, baseRedAfterApprove: 0, laterFix: 0, reReviewedTickets: 0, crossChecked: 0, crossAgreed: 0, comparable: 0,
      };
      byModel.set(model, s);
    }
    return s;
  };

  // A failed run that never reached a model is charged to the agent's model at that time (the
  // nearest attributed run), so a flaky runtime counts against the model it was serving.
  const durations = new Map<string, number[]>();
  const tokens = new Map<string, number[]>();
  const runsByAgent = new Map<string, AgentRun[]>();
  for (const run of runs) runsByAgent.set(run.agent, [...(runsByAgent.get(run.agent) ?? []), run]);
  for (const [agent, agentRuns] of runsByAgent) {
    const sorted = [...agentRuns].sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? ""));
    let last: string | null = sorted.find((r) => r.model)?.model ?? null;
    for (const run of sorted) {
      if (run.model) last = run.model;
      const model = run.model ?? last;
      if (!model || run.status === "cancelled") continue;
      const s = stats(normalizeModelId(model));
      if (!s.agents.includes(agent)) s.agents.push(agent);
      s.runs++;
      if (run.status === "failed") s.failedRuns++;
      if (run.status === "completed" && run.startedAt && run.completedAt) {
        const list = durations.get(s.model) ?? [];
        list.push((Date.parse(run.completedAt) - Date.parse(run.startedAt)) / 1000);
        durations.set(s.model, list);
        const t = tokens.get(s.model) ?? [];
        t.push(run.outputTokens);
        tokens.set(s.model, t);
      }
    }
  }

  const perTicket = new Map<string, number>();
  for (const row of rows) {
    const s = stats(normalizeModelId(row.verdict.model ?? "unattributed"));
    if (!s.agents.includes(row.verdict.agent)) s.agents.push(row.verdict.agent);
    s.verdicts++;
    s[row.verdict.verdict === "approve" ? "approve" : "changes"]++;
    s[row.outcome]++;
    const f = facts.get(row.verdict.pr.url);
    if (row.verdict.verdict === "approve" && f) {
      if (f.revertedBy) s.reverted++;
      if (f.state === "MERGED" && f.gate === "fail") s.gateFailAfterApprove++;
      if (f.state === "MERGED" && f.gate === "base_red") s.baseRedAfterApprove++;
      if (f.laterFix) s.laterFix++;
    }
    const key = `${s.model}|${row.verdict.issueId}`;
    perTicket.set(key, (perTicket.get(key) ?? 0) + 1);
    const others = rows.filter((o) => o.verdict.pr.url === row.verdict.pr.url && o.verdict.agent !== row.verdict.agent);
    if (others.length) {
      // the other agent's verdict closest in time
      const nearest = others.reduce((a, b) =>
        Math.abs(Date.parse(a.verdict.at) - Date.parse(row.verdict.at)) <= Math.abs(Date.parse(b.verdict.at) - Date.parse(row.verdict.at)) ? a : b,
      );
      s.crossChecked++;
      if (nearest.verdict.verdict === row.verdict.verdict) s.crossAgreed++;
    }
  }
  for (const [key, count] of perTicket) if (count > 1) stats(key.split("|")[0]).reReviewedTickets++;

  for (const s of byModel.values()) {
    s.p50RunSeconds = median(durations.get(s.model) ?? []);
    s.meanOutputTokens = mean(tokens.get(s.model) ?? []);
    s.comparable = s.held + s.overruled;
    s.holdRate = s.comparable ? s.held / s.comparable : null;
  }
  return { models: [...byModel.values()].sort((a, b) => b.verdicts - a.verdicts || b.runs - a.runs), rows };
}

// ------------------------------------------------------ 1. routing outcomes

/**
 * Metadata keys a caller passes to heimdall.route.reportOutcome so the
 * bake-off can read them (all optional): model, latency_ms, review_agreement
 * (boolean), rerun_count (number), role. `outcome` is pass/success/ok/merged/
 * approved for a pass and fail/failure/error/rejected/reverted for a fail.
 */
export const OUTCOME_METADATA_KEYS = ["model", "latency_ms", "review_agreement", "rerun_count", "role"] as const;

const PASS = /^(pass|passed|success|succeeded|ok|merged|approved|completed|done)$/i;
const FAIL = /^(fail|failed|failure|error|rejected|reverted|timeout|cancelled)$/i;

export interface LedgerModelStats {
  model: string;
  taskType: string;
  lanes: string[];
  decisions: number;
  reported: number;
  pass: number;
  fail: number;
  passRate: number | null;
  meanCost: number | null;
  p50LatencyMs: number | null;
  reviewChecked: number;
  reviewAgreed: number;
  meanReruns: number | null;
}

export function summarizeLedger(entries: RouteDecisionEntry[], laneModel: (laneId: string) => string | null = () => null): LedgerModelStats[] {
  const groups = new Map<string, LedgerModelStats & { costs: number[]; latencies: number[]; reruns: number[] }>();
  for (const entry of entries) {
    if (entry.result !== "lane" || !entry.chosenLane) continue;
    const meta = entry.outcome?.metadata ?? {};
    const model = typeof meta.model === "string" && meta.model ? meta.model : laneModel(entry.chosenLane) ?? `lane:${entry.chosenLane}`;
    const taskType = typeof entry.requestSummary.task_type === "string" ? entry.requestSummary.task_type : "unspecified";
    const key = `${normalizeModelId(model)}|${taskType}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        model: normalizeModelId(model), taskType, lanes: [], decisions: 0, reported: 0, pass: 0, fail: 0, passRate: null,
        meanCost: null, p50LatencyMs: null, reviewChecked: 0, reviewAgreed: 0, meanReruns: null, costs: [], latencies: [], reruns: [],
      };
      groups.set(key, g);
    }
    if (!g.lanes.includes(entry.chosenLane)) g.lanes.push(entry.chosenLane);
    g.decisions++;
    if (!entry.outcome) continue;
    g.reported++;
    const label = entry.outcome.outcome ?? "";
    if (PASS.test(label)) g.pass++;
    else if (FAIL.test(label)) g.fail++;
    if (typeof entry.outcome.actualCost === "number") g.costs.push(entry.outcome.actualCost);
    if (typeof meta.latency_ms === "number") g.latencies.push(meta.latency_ms);
    if (typeof meta.review_agreement === "boolean") {
      g.reviewChecked++;
      if (meta.review_agreement) g.reviewAgreed++;
    }
    if (typeof meta.rerun_count === "number") g.reruns.push(meta.rerun_count);
  }
  return [...groups.values()]
    .map(({ costs, latencies, reruns, ...g }) => ({
      ...g,
      passRate: g.pass + g.fail ? g.pass / (g.pass + g.fail) : null,
      meanCost: mean(costs),
      p50LatencyMs: median(latencies),
      meanReruns: mean(reruns),
    }))
    .sort((a, b) => a.taskType.localeCompare(b.taskType) || b.decisions - a.decisions);
}

// ------------------------------------------------------ 3. content analytics

/** One scored post: the score a model gave its hook/caption before posting. */
export interface ScoredPost {
  postId: string;
  model: string;
  score: number;
}

/** The parts of flayr's GET /api/v2/posts/{id}/analytics the bake-off reads. */
export interface PostAnalytics {
  postId: string;
  networks: Array<{
    isVideo?: boolean;
    settling?: boolean;
    metrics?: { views?: number | null; avgWatchTimeMs?: number | null; skipRate?: number | null } | null;
    retention?: { hookRetention?: number | null } | null;
  }>;
}

export interface PostOutcome {
  postId: string;
  avgWatchTimeMs: number | null;
  skipRate: number | null;
  hookRetention: number | null;
  settling: boolean;
}

/** View-weighted across the video networks that report each metric. */
export function postOutcome(analytics: PostAnalytics): PostOutcome {
  const weighted = (pick: (n: PostAnalytics["networks"][number]) => number | null | undefined) => {
    let sum = 0;
    let weight = 0;
    for (const n of analytics.networks) {
      const value = pick(n);
      if (n.isVideo === false || typeof value !== "number") continue;
      const w = typeof n.metrics?.views === "number" && n.metrics.views > 0 ? n.metrics.views : 1;
      sum += value * w;
      weight += w;
    }
    return weight ? sum / weight : null;
  };
  return {
    postId: analytics.postId,
    avgWatchTimeMs: weighted((n) => n.metrics?.avgWatchTimeMs),
    skipRate: weighted((n) => n.metrics?.skipRate),
    hookRetention: weighted((n) => n.retention?.hookRetention),
    settling: analytics.networks.some((n) => n.settling),
  };
}

export interface ContentModelStats {
  model: string;
  posts: number;
  /** Posts with settled numbers for the metric. */
  withWatchTime: number;
  watchTimeCorrelation: number | null;
  withSkipRate: number;
  /** Correlation with (100 - skip rate): positive = higher scores, fewer skips. */
  notSkippedCorrelation: number | null;
  withHookRetention: number;
  hookRetentionCorrelation: number | null;
  comparable: number;
}

export function summarizeContent(scored: ScoredPost[], outcomes: Map<string, PostOutcome>): ContentModelStats[] {
  const byModel = new Map<string, ScoredPost[]>();
  for (const post of scored) byModel.set(normalizeModelId(post.model), [...(byModel.get(normalizeModelId(post.model)) ?? []), post]);
  return [...byModel.entries()].map(([model, posts]) => {
    const settled = posts.map((p) => ({ p, o: outcomes.get(p.postId) })).filter((x) => x.o && !x.o.settling) as Array<{ p: ScoredPost; o: PostOutcome }>;
    const pairs = (pick: (o: PostOutcome) => number | null) => settled.filter((x) => pick(x.o) !== null).map((x) => [x.p.score, pick(x.o) as number] as const);
    const watch = pairs((o) => o.avgWatchTimeMs);
    const skip = pairs((o) => (o.skipRate === null ? null : 100 - o.skipRate));
    const hook = pairs((o) => o.hookRetention);
    const corr = (xy: ReadonlyArray<readonly [number, number]>) => spearman(xy.map((v) => v[0]), xy.map((v) => v[1]));
    return {
      model,
      posts: posts.length,
      withWatchTime: watch.length,
      watchTimeCorrelation: corr(watch),
      withSkipRate: skip.length,
      notSkippedCorrelation: corr(skip),
      withHookRetention: hook.length,
      hookRetentionCorrelation: corr(hook),
      comparable: Math.max(watch.length, skip.length, hook.length),
    };
  });
}
