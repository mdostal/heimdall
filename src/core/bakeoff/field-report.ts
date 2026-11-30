// PANT-1567 — weekly field report: one section per role, each model's real
// outcomes with sample sizes, next to the founder's comparison set (Gemini 4
// Neon, Fable 5.2, Opus 5.5 and the current holder). Aggregates only: no
// ticket text, PR titles or comment bodies, so it is safe for a public repo.

import type { ModelRolesFile } from "../model-roles.js";
import type { ContentModelStats, LedgerModelStats, ReviewModelStats } from "./field.js";
import { FIELD_MIN_COMPARABLE_TASKS, normalizeModelId } from "./field.js";

/** Always shown per role, with "no field data" when a model has none (founder, PANT-1567). */
export const FIELD_COMPARISON_SET = ["google/gemini-4-neon", "anthropic/claude-fable-5.2", "anthropic/claude-opus-5.5"];

export interface FieldReportInput {
  window: { from: string; to: string };
  generatedAt: string;
  roles: ModelRolesFile;
  agentNames: Record<string, string>;
  review: { models: ReviewModelStats[]; unparsed: Record<string, number>; prsChecked: number } | null;
  /** null = no Heimdall DB on the machine that ran the report. */
  ledger: LedgerModelStats[] | null;
  /** null = no flayr credentials or no scored-posts file. */
  content: ContentModelStats[] | null;
  notes?: string[];
}

const pct = (v: number | null) => (v === null ? "—" : `${Math.round(v * 100)}%`);
const num = (v: number | null, digits = 0) => (v === null ? "—" : v.toFixed(digits));
const corr = (v: number | null) => (v === null ? "—" : v.toFixed(2));

function gate(comparable: number, min: number): string {
  return comparable >= min ? `${comparable} ≥ ${min}: can decide` : `${comparable} < ${min}: report only`;
}

/** Comparison set + holder + challengers, then any other model with field data. */
function modelsForRole(roles: ModelRolesFile, role: string, seen: string[]): Array<{ id: string; tag: string }> {
  const config = roles.roles.find((r) => r.role === role);
  const out: Array<{ id: string; tag: string }> = [];
  const add = (id: string, tag: string) => {
    if (!out.some((m) => normalizeModelId(m.id) === normalizeModelId(id))) out.push({ id, tag });
  };
  if (config) add(config.model, "holder");
  for (const id of FIELD_COMPARISON_SET) add(id, "comparison");
  for (const id of config?.challengers ?? []) add(id, "challenger");
  for (const id of seen) add(id, "seen in field");
  return out;
}

export function renderFieldReport(input: FieldReportInput): string {
  const min = Math.max(input.roles.rules.min_samples, FIELD_MIN_COMPARABLE_TASKS);
  const lines: string[] = [
    `# Field report ${input.window.to.slice(0, 10)}`,
    "",
    `Window ${input.window.from} to ${input.window.to}; generated ${input.generatedAt}.`,
    "",
    `What each model actually did on real work, by role. A role switches only on at least ${min} comparable tasks per model (settled verdicts, reported outcomes or settled posts); below that the numbers are reported, not acted on.`,
    "",
  ];

  // ---------------------------------------------------------------- review
  lines.push("## review (board outcomes)", "");
  if (!input.review) {
    lines.push("Not collected this run.", "");
  } else {
    const byId = new Map(input.review.models.map((m) => [m.model, m]));
    lines.push(
      "A verdict *held* when an approved PR merged, was not reverted, did not newly fail a gate check on the merge commit (deploy/promote jobs and checks already red on the base branch do not count) and drew no later fix PR pointing back at it; or when a change request was acted on (new commits, or the PR closed unmerged). *Overruled* is the opposite; *pending* is still open.",
      "",
      "| model | role tag | agents | runs | failed runs | p50 run (s) | verdicts (approve / changes) | held | overruled | pending | hold rate | reverted | gate fail after approve (base already red) | later fix | cross-reviewer agreement | re-reviewed tickets | switch gate |",
      "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|",
    );
    for (const { id, tag } of modelsForRole(input.roles, "review", input.review.models.map((m) => m.model))) {
      const s = byId.get(normalizeModelId(id));
      if (!s) {
        lines.push(`| ${id} | ${tag} | — | 0 | — | — | 0 | — | — | — | — | — | — | — | — | — | no field data |`);
        continue;
      }
      const agents = s.agents.map((a) => input.agentNames[a] ?? a.slice(0, 8)).join(", ");
      lines.push(
        `| ${id} | ${tag} | ${agents} | ${s.runs} | ${s.failedRuns} (${pct(s.runs ? s.failedRuns / s.runs : null)}) | ${num(s.p50RunSeconds)} | ${s.verdicts} (${s.approve} / ${s.changes}) | ${s.held} | ${s.overruled} | ${s.pending} | ${pct(s.holdRate)} | ${s.reverted} | ${s.gateFailAfterApprove} (${s.baseRedAfterApprove}) | ${s.laterFix} | ${s.crossChecked ? `${s.crossAgreed}/${s.crossChecked}` : "—"} | ${s.reReviewedTickets} | ${gate(s.comparable, min)} |`,
      );
    }
    lines.push("", `PRs checked on GitHub: ${input.review.prsChecked}.`);
    const unparsed = Object.entries(input.review.unparsed);
    if (unparsed.length) {
      lines.push(
        `Reviewer comments with no parseable verdict + PR link (runtime errors, questions, hand-offs): ${unparsed.map(([a, n]) => `${input.agentNames[a] ?? a.slice(0, 8)} ${n}`).join(", ")}.`,
      );
    }
    lines.push("");
  }

  // ---------------------------------------------------------------- ledger
  lines.push("## routing outcomes (Heimdall ledger)", "");
  if (input.ledger === null) {
    lines.push("No Heimdall database on the machine that ran this report; run `heimdall bakeoff field` where Heimdall runs.", "");
  } else if (input.ledger.length === 0) {
    lines.push("No routed decisions in the window.", "");
  } else {
    lines.push(
      "Per model × task type. Pass/fail, latency, review agreement and re-runs come from the metadata callers send to `heimdall.route.reportOutcome` (see docs/model-roles.md); a dash means callers did not report it.",
      "",
      "| task type | model | lanes | decisions | outcomes reported | pass rate (n) | mean cost | p50 latency (ms) | review agreement | mean re-runs | switch gate |",
      "|---|---|---|---|---|---|---|---|---|---|---|",
    );
    for (const g of input.ledger) {
      lines.push(
        `| ${g.taskType} | ${g.model} | ${g.lanes.join(", ")} | ${g.decisions} | ${g.reported} | ${pct(g.passRate)} (${g.pass + g.fail}) | ${num(g.meanCost, 4)} | ${num(g.p50LatencyMs)} | ${g.reviewChecked ? `${g.reviewAgreed}/${g.reviewChecked}` : "—"} | ${num(g.meanReruns, 2)} | ${gate(g.pass + g.fail, min)} |`,
      );
    }
    lines.push("");
  }

  // --------------------------------------------------------------- content
  lines.push("## captions_judging (flayr post analytics)", "");
  if (input.content === null) {
    lines.push("Not collected: needs FLAYR_API_URL + FLAYR_API_KEY and a scored-posts file (`--scored-posts`, rows of postId, model, score).", "");
  } else {
    lines.push(
      "Spearman correlation between the score a model gave a hook/caption and how the post actually did (settled posts only). Higher is better on every column; skip rate is flipped to not-skipped.",
      "",
      "| model | role tag | posts | watch time ρ (n) | not-skipped ρ (n) | hook retention ρ (n) | switch gate |",
      "|---|---|---|---|---|---|---|",
    );
    const byId = new Map(input.content.map((m) => [m.model, m]));
    for (const { id, tag } of modelsForRole(input.roles, "captions_judging", input.content.map((m) => m.model))) {
      const s = byId.get(normalizeModelId(id));
      if (!s) {
        lines.push(`| ${id} | ${tag} | 0 | — | — | — | no field data |`);
        continue;
      }
      lines.push(
        `| ${id} | ${tag} | ${s.posts} | ${corr(s.watchTimeCorrelation)} (${s.withWatchTime}) | ${corr(s.notSkippedCorrelation)} (${s.withSkipRate}) | ${corr(s.hookRetentionCorrelation)} (${s.withHookRetention}) | ${gate(s.comparable, min)} |`,
      );
    }
    lines.push("");
  }

  if (input.notes?.length) lines.push("## notes", "", ...input.notes.map((n) => `- ${n}`), "");
  return `${lines.join("\n").trimEnd()}\n`;
}
