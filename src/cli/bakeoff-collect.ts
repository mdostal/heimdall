// PANT-1567 — collects last week's real tasks from Multica into a bake-off
// sample set:
//   review   — a review agent's verdict comment on a PR ("Reviewed + merged"
//              = approve, "Changes requested" = changes). The candidate sees
//              the ticket, the builder's hand-off comment and the PR diff at
//              the head the reviewer looked at; judges also see the real
//              review and the verdict.
//   research — tickets that asked for a brief, comparison or decision; the
//              assignee agent's final comment is the reference.
//   captions — caption/hook scoring comments (score lines like "7/10").
// All shell-outs go through a CommandRunner so the parsing is unit-tested
// without spawning multica or gh.

import { spawnSync } from "node:child_process";
import type { BakeoffSample, ReviewVerdict, SampleSet } from "../core/bakeoff/samples.js";

export interface CommandRunner {
  run(cmd: string, args: string[]): { status: number | null; stdout: string; stderr: string };
}

export const realRunner: CommandRunner = {
  run(cmd, args) {
    const result = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  },
};

export interface IssueRow {
  id: string;
  identifier: string;
  title: string;
  description?: string | null;
  status: string;
  updated_at: string;
  assignee_id?: string | null;
}

export interface CommentRow {
  id: string;
  author_type: string;
  author_id: string;
  content: string;
  created_at: string;
}

const PR_URL_RE = /https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/;

export function classifyReviewComment(content: string): { verdict: ReviewVerdict; pr: { owner: string; repo: string; number: number; url: string } } | null {
  const head = content.slice(0, 400);
  let verdict: ReviewVerdict | null = null;
  if (/^\s*\**\s*Reviewed\s*(?:\+|and)\s*merged/i.test(head)) verdict = "approve";
  else if (/^\s*\**\s*Changes requested/i.test(head)) verdict = "changes";
  if (!verdict) return null;
  const match = PR_URL_RE.exec(head);
  if (!match) return null;
  return { verdict, pr: { owner: match[1], repo: match[2], number: Number(match[3]), url: match[0] } };
}

export const RESEARCH_TITLE_RE = /\b(research|investigat\w*|compare|comparison|vs\.?|versus|evaluat\w*|feasibility|decision doc|trade-?offs?)\b/i;
export const CAPTIONS_TITLE_RE = /\b(caption|hook|hooks|hook bank|scorecard)\b/i;
const SCORE_LINE_RE = /\b(?:10|[0-9](?:\.\d)?)\s*\/\s*10\b/g;

export function looksLikeCaptionScoring(content: string): boolean {
  return (content.match(SCORE_LINE_RE) ?? []).length >= 3;
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n[... ${text.length - max} more chars]`;
}

/**
 * Orders review candidates so verdicts alternate (a run of approvals can't
 * hide a model that approves everything) and, within a verdict, repos rotate.
 */
export function balanceReviews<T>(items: T[], verdictOf: (item: T) => ReviewVerdict, repoOf: (item: T) => string): T[] {
  const byVerdict = (verdict: ReviewVerdict) => {
    const queue = items.filter((item) => verdictOf(item) === verdict);
    const ordered: T[] = [];
    const seen = new Set<string>();
    while (queue.length) {
      const index = queue.findIndex((item) => !seen.has(repoOf(item)));
      if (index < 0) {
        seen.clear();
        continue;
      }
      seen.add(repoOf(queue[index]));
      ordered.push(...queue.splice(index, 1));
    }
    return ordered;
  };
  const changes = byVerdict("changes");
  const approve = byVerdict("approve");
  const out: T[] = [];
  while (changes.length || approve.length) {
    if (changes.length) out.push(changes.shift() as T);
    if (approve.length) out.push(approve.shift() as T);
  }
  return out;
}

export interface CollectOptions {
  days: number;
  now: Date;
  reviewerIds: string[];
  maxPerKind: { review: number; research: number; captions: number };
  maxIssuePages: number;
  maxDiffChars: number;
  log: (message: string) => void;
}

function json<T>(runner: CommandRunner, cmd: string, args: string[]): T | null {
  const result = runner.run(cmd, args);
  if (result.status !== 0) return null;
  try {
    return JSON.parse(result.stdout) as T;
  } catch {
    return null;
  }
}

function listIssuesInWindow(runner: CommandRunner, from: string, options: CollectOptions): IssueRow[] {
  const issues: IssueRow[] = [];
  for (let page = 0; page < options.maxIssuePages; page++) {
    const response = json<{ issues: IssueRow[]; has_more?: boolean }>(runner, "multica", [
      "issue", "list", "--output", "json", "--limit", "100", "--offset", String(page * 100),
      "--sort", "created_at", "--direction", "desc",
      "--fields", "id,identifier,title,description,status,updated_at,assignee_id",
    ]);
    if (!response) break;
    issues.push(...response.issues.filter((issue) => issue.updated_at >= from));
    if (!response.has_more) break;
  }
  return issues;
}

function listComments(runner: CommandRunner, issueId: string): CommentRow[] {
  const response = json<{ comments?: CommentRow[] } | CommentRow[]>(runner, "multica", ["issue", "comment", "list", issueId, "--output", "json", "--compact"]);
  if (!response) return [];
  return Array.isArray(response) ? response : response.comments ?? [];
}

interface PrCommit { oid: string; committedDate: string }

/** Diff of the PR at the last commit before `at` (what the reviewer saw), else the PR's current diff. */
function diffAtReview(runner: CommandRunner, pr: { owner: string; repo: string; number: number; url: string }, at: string, verdict: ReviewVerdict, maxChars: number): string | null {
  const repo = `${pr.owner}/${pr.repo}`;
  if (verdict === "approve") {
    const result = runner.run("gh", ["pr", "diff", String(pr.number), "--repo", repo]);
    return result.status === 0 && result.stdout.trim() ? clip(result.stdout, maxChars) : null;
  }
  const view = json<{ commits: PrCommit[]; baseRefName: string }>(runner, "gh", ["pr", "view", String(pr.number), "--repo", repo, "--json", "commits,baseRefName"]);
  const before = view?.commits.filter((c) => c.committedDate <= at) ?? [];
  const head = before.at(-1);
  const first = view?.commits[0];
  if (!view || !head || !first) return null;
  const compare = runner.run("gh", ["api", `repos/${repo}/compare/${first.oid}~1...${head.oid}`, "-H", "Accept: application/vnd.github.diff"]);
  return compare.status === 0 && compare.stdout.trim() ? clip(compare.stdout, maxChars) : null;
}

export function collectSamples(runner: CommandRunner, options: CollectOptions): SampleSet {
  const to = options.now.toISOString();
  const from = new Date(options.now.getTime() - options.days * 86_400_000).toISOString();
  const issues = listIssuesInWindow(runner, from, options);
  options.log(`[collect] ${issues.length} issues updated since ${from}`);
  const samples: BakeoffSample[] = [];
  const count = { review: 0, research: 0, captions: 0 };
  const reviewers = new Set(options.reviewerIds);

  interface ReviewCandidate {
    issue: IssueRow;
    ticket: string;
    comments: CommentRow[];
    review: CommentRow;
    parsed: NonNullable<ReturnType<typeof classifyReviewComment>>;
  }
  const reviewCandidates: ReviewCandidate[] = [];

  for (const issue of issues) {
    const comments = listComments(runner, issue.id).filter((c) => c.created_at >= from && c.created_at <= to);
    if (comments.length === 0) continue;
    const ticket = `Ticket ${issue.identifier}: ${issue.title}\n\n${clip(issue.description ?? "", 6000)}`;

    // review: one candidate per issue (its first verdict in the window), so one busy ticket can't dominate.
    const review = comments.find((c) => reviewers.has(c.author_id) && classifyReviewComment(c.content));
    const parsed = review ? classifyReviewComment(review.content) : null;
    if (review && parsed) reviewCandidates.push({ issue, ticket, comments, review, parsed });

    // research: the builder's (non-reviewer) last substantial comment. Tickets end
    // assigned to the review agent, so the assignee is not a reliable author filter.
    const builderFinal = [...comments].reverse().find((c) => c.author_type === "agent" && !reviewers.has(c.author_id) && c.content.length >= 800);
    if (count.research < options.maxPerKind.research && RESEARCH_TITLE_RE.test(issue.title) && builderFinal && !/^\s*\**\s*(Blocked|Not started)/i.test(builderFinal.content)) {
      samples.push({
        id: `research:${issue.identifier}`,
        kind: "research",
        source: issue.identifier,
        title: issue.title,
        input: ticket,
        reference: builderFinal.content,
      });
      count.research++;
    }

    const scoring = comments.find((c) => c.author_type === "agent" && looksLikeCaptionScoring(c.content));
    if (count.captions < options.maxPerKind.captions && CAPTIONS_TITLE_RE.test(issue.title) && scoring) {
      samples.push({
        id: `captions:${issue.identifier}`,
        kind: "captions",
        source: issue.identifier,
        title: issue.title,
        input: `${ticket}\n\nScore the captions/hooks this ticket covers.`,
        reference: scoring.content,
      });
      count.captions++;
    }
  }

  for (const candidate of balanceReviews(reviewCandidates, (c) => c.parsed.verdict, (c) => c.parsed.pr.repo)) {
    if (count.review >= options.maxPerKind.review) break;
    const { issue, ticket, comments, review, parsed } = candidate;
    const handoff = [...comments].reverse().find((c) => c.created_at < review.created_at && c.author_type === "agent" && !reviewers.has(c.author_id) && c.content.includes(parsed.pr.url));
    const diff = diffAtReview(runner, parsed.pr, review.created_at, parsed.verdict, options.maxDiffChars);
    if (!diff) {
      options.log(`[collect] ${issue.identifier}: no diff for ${parsed.pr.url}; skipped`);
      continue;
    }
    samples.push({
      id: `review:${issue.identifier}:${parsed.pr.repo}#${parsed.pr.number}`,
      kind: "review",
      source: `${issue.identifier} / ${parsed.pr.url}`,
      title: `Review ${parsed.pr.owner}/${parsed.pr.repo}#${parsed.pr.number} for ${issue.identifier}`,
      input: `${ticket}\n\n## Builder's hand-off\n${clip(handoff?.content ?? "(none)", 4000)}\n\n## Diff\n${diff}`,
      reference: review.content,
      expected_verdict: parsed.verdict,
    });
    count.review++;
  }
  options.log(`[collect] samples: ${count.review} review, ${count.research} research, ${count.captions} captions`);
  return { window: { from, to }, collected_at: to, samples };
}
