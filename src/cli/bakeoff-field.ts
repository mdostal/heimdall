// PANT-1567 — gathers the field data for `heimdall bakeoff field`:
//   board    — each review agent's runs (`multica agent tasks`: model, status,
//              duration, tokens) and verdict comments, then GitHub facts per
//              PR: merged?, gate on the merge commit, reverted?, later fix?
//   ledger   — Heimdall's own routing_decisions/routing_outcomes since the
//              window start (local DB).
//   content  — flayr GET /api/v2/posts/{id}/analytics for posts whose hook or
//              caption a model scored (input file of {postId, model, score}).
// All shell-outs go through a CommandRunner; HTTP goes through `fetchImpl`.

import { existsSync } from "node:fs";
import type { RouteDecisionEntry } from "../core/routing/route-ledger.js";
import { RouteLedger } from "../core/routing/route-ledger.js";
import type { AgentRun, GateResult, PostAnalytics, PostOutcome, PrFacts, ReviewVerdictRecord, ScoredPost } from "../core/bakeoff/field.js";
import { postOutcome } from "../core/bakeoff/field.js";
import { classifyReviewComment, type CommandRunner, type CommentRow } from "./bakeoff-collect.js";

function json<T>(runner: CommandRunner, cmd: string, args: string[]): T | null {
  const result = runner.run(cmd, args);
  if (result.status !== 0) return null;
  try {
    return JSON.parse(result.stdout) as T;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ board

export interface TaskRow {
  id: string;
  agent_id: string;
  issue_id: string;
  status: string;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  delivered_comment_ids?: string[] | null;
  usage?: Array<{ model: string; input_tokens?: number; output_tokens?: number }> | null;
}

/** The run's model: the usage entry with the most output tokens (a run can touch a helper model). */
export function runFromTask(task: TaskRow): AgentRun {
  const usage = task.usage ?? [];
  type Usage = NonNullable<TaskRow["usage"]>[number];
  const main = usage.reduce<Usage | null>((best, u) => (!best || (u.output_tokens ?? 0) > (best.output_tokens ?? 0) ? u : best), null);
  return {
    agent: task.agent_id,
    issueId: task.issue_id,
    model: main?.model ?? null,
    status: task.status,
    startedAt: task.started_at ?? task.created_at,
    completedAt: task.completed_at,
    inputTokens: usage.reduce((sum, u) => sum + (u.input_tokens ?? 0), 0),
    outputTokens: usage.reduce((sum, u) => sum + (u.output_tokens ?? 0), 0),
    deliveredCommentIds: task.delivered_comment_ids ?? [],
  };
}

/** The run that wrote the comment: delivered_comment_ids, else the run on that issue spanning the comment time, else the latest earlier one. */
export function attributeComment(comment: CommentRow, issueId: string, runs: AgentRun[]): AgentRun | null {
  const onIssue = runs.filter((r) => r.issueId === issueId);
  const delivered = onIssue.find((r) => r.deliveredCommentIds.includes(comment.id));
  if (delivered) return delivered;
  const at = Date.parse(comment.created_at);
  const spanning = onIssue.find((r) => r.startedAt && Date.parse(r.startedAt) <= at && (!r.completedAt || at <= Date.parse(r.completedAt) + 120_000));
  if (spanning) return spanning;
  const earlier = onIssue.filter((r) => r.startedAt && Date.parse(r.startedAt) <= at).sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? ""));
  return earlier[0] ?? null;
}

export interface BoardOptions {
  reviewerIds: string[];
  from: string;
  to: string;
  log: (message: string) => void;
}

export interface BoardData {
  runs: AgentRun[];
  verdicts: ReviewVerdictRecord[];
  /** Verdict-shaped comments with no PR link, and runtime-error comments, per agent. */
  unparsed: Record<string, number>;
}

export function collectBoard(runner: CommandRunner, options: BoardOptions): BoardData {
  const runs: AgentRun[] = [];
  const verdicts: ReviewVerdictRecord[] = [];
  const unparsed: Record<string, number> = {};
  const issueKeys = new Map<string, string>();
  for (const agent of options.reviewerIds) {
    const tasks = json<TaskRow[]>(runner, "multica", ["agent", "tasks", agent, "--output", "json"]) ?? [];
    const inWindow = tasks.filter((t) => t.created_at >= options.from && t.created_at < options.to).map(runFromTask);
    // Runs that started just before the window may still have written a comment inside it.
    const lookback = new Date(Date.parse(options.from) - 86_400_000).toISOString();
    const context = tasks.filter((t) => t.created_at >= lookback && t.created_at < options.to).map(runFromTask);
    runs.push(...inWindow);
    options.log(`board: ${agent}: ${inWindow.length} runs in window`);
    for (const issueId of new Set(inWindow.map((r) => r.issueId))) {
      const response = json<{ comments?: CommentRow[] } | CommentRow[]>(runner, "multica", ["issue", "comment", "list", issueId, "--output", "json", "--compact"]);
      const comments = (Array.isArray(response) ? response : response?.comments ?? []).filter(
        (c) => c.author_id === agent && c.created_at >= options.from && c.created_at < options.to,
      );
      for (const comment of comments) {
        const parsed = classifyReviewComment(comment.content);
        if (!parsed) {
          unparsed[agent] = (unparsed[agent] ?? 0) + 1;
          continue;
        }
        let ticket = issueKeys.get(issueId);
        if (!ticket) {
          ticket = json<{ identifier?: string }>(runner, "multica", ["issue", "get", issueId, "--output", "json"])?.identifier ?? issueId;
          issueKeys.set(issueId, ticket);
        }
        verdicts.push({
          agent,
          model: attributeComment(comment, issueId, context)?.model ?? null,
          ticket,
          issueId,
          commentId: comment.id,
          at: comment.created_at,
          verdict: parsed.verdict,
          pr: parsed.pr,
        });
      }
    }
  }
  return { runs, verdicts, unparsed };
}

// --------------------------------------------------------------- PR facts

interface PrView {
  state: string;
  title: string;
  mergedAt: string | null;
  mergeCommit: { oid: string } | null;
  baseRefName: string;
  commits: Array<{ committedDate: string }>;
}

const FIX_TITLE_RE = /\b(fix|fixes|bug|regress\w*|hotfix|revert)\b/i;

/** Deploy/promotion jobs say nothing about whether the change was right; they don't count as the gate. */
export const NON_GATE_CHECK_RE = /\b(promote|deploy\w*|release|publish|sync|preview|vercel|pages)\b/i;

const FAILED = new Set(["failure", "timed_out", "cancelled", "action_required", "error"]);

export interface CheckResult {
  name: string;
  conclusion: string | null;
}

/** Names of the gate checks (deploy jobs excluded) that failed. */
export function failingGateChecks(checks: CheckResult[]): Set<string> {
  return new Set(checks.filter((c) => !NON_GATE_CHECK_RE.test(c.name) && FAILED.has(c.conclusion ?? "")).map((c) => c.name));
}

/**
 * The gate on a merge commit. A check that failed there but also failed on the base commit it
 * merged into (first parent) was already red: "base_red", not the reviewer's miss.
 */
export function combineGate(merge: CheckResult[], base: CheckResult[] | null): GateResult {
  const gate = merge.filter((c) => !NON_GATE_CHECK_RE.test(c.name));
  const failing = failingGateChecks(gate);
  if (failing.size) {
    const baseFailing = base ? failingGateChecks(base) : new Set<string>();
    return [...failing].every((name) => baseFailing.has(name)) ? "base_red" : "fail";
  }
  return gate.some((c) => c.conclusion === "success") ? "pass" : "none";
}

/** True when `text` names this PR: its URL, "#N" as a whole token, its merge sha (7+ chars) or its exact title. */
export function mentionsPr(text: string, pr: { url: string; number: number }, mergeSha: string | null, title: string | null): boolean {
  if (text.includes(pr.url)) return true;
  if (new RegExp(`(^|[^\\w/])#${pr.number}(?!\\d)`).test(text)) return true;
  if (mergeSha && text.includes(mergeSha.slice(0, 7))) return true;
  return Boolean(title && title.length > 12 && text.includes(title));
}

export class PrFactsCollector {
  private readonly baseCommits = new Map<string, Array<{ sha: string; message: string; date: string }>>();
  private readonly mergedPrs = new Map<string, Array<{ number: number; title: string; body: string; mergedAt: string }>>();

  constructor(private readonly runner: CommandRunner, private readonly from: string) {}

  facts(pr: { owner: string; repo: string; number: number; url: string }): PrFacts | null {
    const repo = `${pr.owner}/${pr.repo}`;
    const view = json<PrView>(this.runner, "gh", ["pr", "view", String(pr.number), "--repo", repo, "--json", "state,title,mergedAt,mergeCommit,baseRefName,commits"]);
    if (!view) return null;
    const mergeSha = view.mergeCommit?.oid ?? null;
    let gate: GateResult = "none";
    let revertedBy: string | null = null;
    let laterFix: string | null = null;
    if (view.state === "MERGED" && mergeSha) {
      gate = combineGate(this.checks(repo, mergeSha) ?? [], this.parentChecks(repo, mergeSha));
      const revert = this.commitsOn(repo, view.baseRefName).find(
        (c) => c.date > (view.mergedAt ?? "") && /^Revert\b/.test(c.message) && mentionsPr(c.message, pr, mergeSha, view.title),
      );
      if (revert) revertedBy = revert.sha.slice(0, 7);
      const fix = this.mergedOn(repo).find(
        (p) => p.number !== pr.number && p.mergedAt > (view.mergedAt ?? "") && FIX_TITLE_RE.test(p.title) && mentionsPr(`${p.title}\n${p.body}`, pr, mergeSha, null),
      );
      if (fix) laterFix = `${repo}#${fix.number}`;
    }
    return { state: view.state, mergedAt: view.mergedAt, mergeSha, commitDates: view.commits.map((c) => c.committedDate), gate, revertedBy, laterFix };
  }

  /** Check runs and commit statuses on a commit, as one list; null when GitHub would not say. */
  private checks(repo: string, sha: string): CheckResult[] | null {
    const runs = json<{ check_runs: Array<{ name: string; conclusion: string | null }> }>(this.runner, "gh", ["api", `repos/${repo}/commits/${sha}/check-runs?per_page=100`]);
    const status = json<{ statuses?: Array<{ context: string; state: string }> }>(this.runner, "gh", ["api", `repos/${repo}/commits/${sha}/status`]);
    if (!runs && !status) return null;
    return [
      ...(runs?.check_runs ?? []).map((c) => ({ name: c.name, conclusion: c.conclusion })),
      ...(status?.statuses ?? []).map((st) => ({ name: st.context, conclusion: st.state === "success" ? "success" : st.state === "pending" ? null : st.state })),
    ];
  }

  private parentChecks(repo: string, sha: string): CheckResult[] | null {
    const commit = json<{ parents?: Array<{ sha: string }> }>(this.runner, "gh", ["api", `repos/${repo}/commits/${sha}`]);
    const parent = commit?.parents?.[0]?.sha;
    return parent ? this.checks(repo, parent) : null;
  }

  private commitsOn(repo: string, base: string): Array<{ sha: string; message: string; date: string }> {
    const key = `${repo}@${base}`;
    let cached = this.baseCommits.get(key);
    if (!cached) {
      const rows = json<Array<{ sha: string; commit: { message: string; committer: { date: string } } }>>(this.runner, "gh", [
        "api", `repos/${repo}/commits?sha=${encodeURIComponent(base)}&since=${this.from}&per_page=100`, "--paginate",
      ]);
      cached = (rows ?? []).map((r) => ({ sha: r.sha, message: r.commit.message, date: r.commit.committer.date }));
      this.baseCommits.set(key, cached);
    }
    return cached;
  }

  private mergedOn(repo: string): Array<{ number: number; title: string; body: string; mergedAt: string }> {
    let cached = this.mergedPrs.get(repo);
    if (!cached) {
      cached =
        json<Array<{ number: number; title: string; body: string; mergedAt: string }>>(this.runner, "gh", [
          "pr", "list", "--repo", repo, "--state", "merged", "--search", `merged:>=${this.from.slice(0, 10)}`,
          "--json", "number,title,body,mergedAt", "--limit", "500",
        ]) ?? [];
      this.mergedPrs.set(repo, cached);
    }
    return cached;
  }
}

export function collectPrFacts(runner: CommandRunner, verdicts: ReviewVerdictRecord[], from: string, log: (m: string) => void): Map<string, PrFacts | null> {
  const collector = new PrFactsCollector(runner, from);
  const out = new Map<string, PrFacts | null>();
  for (const v of verdicts) {
    if (out.has(v.pr.url)) continue;
    out.set(v.pr.url, collector.facts(v.pr));
  }
  log(`board: ${out.size} PRs checked`);
  return out;
}

// ----------------------------------------------------------------- ledger

/** Decisions since `from` from Heimdall's DB, or null when there is no DB on this machine. */
export function readLedger(dbPath: string, from: string): RouteDecisionEntry[] | null {
  if (dbPath !== ":memory:" && !existsSync(dbPath)) return null;
  const ledger = new RouteLedger(dbPath);
  try {
    return ledger.listDecisionsSince(from);
  } finally {
    ledger.close();
  }
}

// ---------------------------------------------------------------- content

export async function fetchPostOutcomes(
  posts: ScoredPost[],
  options: { baseUrl: string; apiKey: string; fetchImpl?: typeof fetch; log: (m: string) => void },
): Promise<Map<string, PostOutcome>> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const out = new Map<string, PostOutcome>();
  for (const postId of new Set(posts.map((p) => p.postId))) {
    const response = await fetchImpl(`${options.baseUrl.replace(/\/$/, "")}/api/v2/posts/${encodeURIComponent(postId)}/analytics`, {
      headers: { authorization: `Bearer ${options.apiKey}`, accept: "application/json" },
    });
    if (!response.ok) {
      options.log(`content: post ${postId}: HTTP ${response.status}`);
      continue;
    }
    const body = (await response.json()) as PostAnalytics & { data?: PostAnalytics };
    out.set(postId, postOutcome(body.data ?? body));
  }
  return out;
}
