// PANT-1567 — runs the bake-off: every candidate for a role answers every
// sample of that role's kind; a judge panel (never from the candidate's own
// vendor) scores each answer against what the team actually produced.
// Answers and scores are cached per (model, sample), so two roles judged on
// the same kind (captions_judging and fast) don't pay twice.

import { currencyViolation, type ModelRoleConfig, type ModelRoleName, type ModelRolesFile, type BakeoffTaskKind } from "../model-roles.js";
import type { CompleteFn, CompletionResult } from "./gateway.js";
import { JUDGE_SYSTEM, TASK_MAX_TOKENS, TASK_REASONING_TOKENS, TASK_SYSTEM, judgeUserPrompt, parseJudgeScore, parseReviewVerdict, taskUserPrompt } from "./prompts.js";
import type { BakeoffSample, ReviewVerdict, SampleSet } from "./samples.js";
import { decideRole, type CandidateStats, type RoleDecision } from "./verdict.js";

export const DEFAULT_JUDGES = ["anthropic/claude-opus-5.5", "openai/gpt-6.2-sol", "google/gemini-4-argon"];
export const JUDGES_PER_ANSWER = 2;

export interface SampleOutcome {
  sampleId: string;
  ok: boolean;
  error?: string;
  quality: number | null;
  judgeNotes: string[];
  verdict: ReviewVerdict | null;
  verdictMatch: boolean | null;
  costUsd: number;
  latencyMs: number;
}

export interface RoleResult {
  role: ModelRoleName;
  kind: BakeoffTaskKind;
  holder: string;
  candidates: Array<CandidateStats & { outcomes: SampleOutcome[] }>;
  skipped: Array<{ model: string; reason: string }>;
  decision: RoleDecision;
}

export interface BakeoffResult {
  window: SampleSet["window"];
  startedAt: string;
  finishedAt: string;
  reason: string;
  sampleCounts: Record<BakeoffTaskKind, number>;
  roles: RoleResult[];
  /** Roles with no bake-off kind, or with no samples of their kind this week. */
  notJudged: Array<{ role: ModelRoleName; reason: string }>;
  candidateSpendUsd: number;
  judgeSpendUsd: number;
}

export interface RunBakeoffOptions {
  roles: ModelRolesFile;
  samples: SampleSet;
  complete: CompleteFn;
  reason: string;
  /** Newly-seen gateway ids (bake-off triggers) tried in every judged role. */
  triggeredModels?: string[];
  judges?: string[];
  concurrency?: number;
  /** Only run these roles (default: every role with a bake-off kind). */
  onlyRoles?: ModelRoleName[];
  now?: () => Date;
  log?: (message: string) => void;
}

export function vendorOf(modelId: string): string {
  const slash = modelId.indexOf("/");
  return slash > 0 ? modelId.slice(0, slash) : modelId;
}

export function judgesFor(candidate: string, judges: string[]): string[] {
  return judges.filter((judge) => vendorOf(judge) !== vendorOf(candidate)).slice(0, JUDGES_PER_ANSWER);
}

export function candidatesFor(role: ModelRoleConfig, file: ModelRolesFile, triggered: string[]): {
  candidates: string[];
  skipped: Array<{ model: string; reason: string }>;
} {
  const all = [...new Set([role.model, ...file.contenders, ...role.challengers, ...triggered])];
  const candidates: string[] = [];
  const skipped: Array<{ model: string; reason: string }> = [];
  for (const model of all) {
    const violation = currencyViolation(role.role, model);
    if (violation) skipped.push({ model, reason: violation });
    else candidates.push(model);
  }
  return { candidates, skipped };
}

/** Small promise pool: at most `limit` tasks in flight. */
async function pool<T>(items: Array<() => Promise<T>>, limit: number): Promise<T[]> {
  const results: T[] = new Array(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < items.length) {
      const index = next++;
      results[index] = await items[index]();
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return results;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function summarize(model: string, outcomes: SampleOutcome[]): CandidateStats {
  const scored = outcomes.filter((o) => o.quality !== null);
  const errors = outcomes.filter((o) => !o.ok).length;
  const verdicts = outcomes.filter((o) => o.verdictMatch !== null);
  return {
    model,
    samples: outcomes.length,
    scored: scored.length,
    errors,
    errorRate: outcomes.length ? errors / outcomes.length : 0,
    meanQuality: scored.length ? scored.reduce((sum, o) => sum + (o.quality as number), 0) / scored.length : null,
    verdictAgreement: verdicts.length ? verdicts.filter((o) => o.verdictMatch).length / verdicts.length : null,
    costPerTask: outcomes.length ? outcomes.reduce((sum, o) => sum + o.costUsd, 0) / outcomes.length : 0,
    p50LatencyMs: median(outcomes.filter((o) => o.ok).map((o) => o.latencyMs)),
  };
}

export async function runBakeoff(options: RunBakeoffOptions): Promise<BakeoffResult> {
  const now = options.now ?? (() => new Date());
  const log = options.log ?? (() => {});
  const judges = options.judges ?? DEFAULT_JUDGES;
  const concurrency = options.concurrency ?? 4;
  const triggered = options.triggeredModels ?? [];
  const startedAt = now().toISOString();

  const byKind = new Map<BakeoffTaskKind, BakeoffSample[]>();
  for (const sample of options.samples.samples) {
    byKind.set(sample.kind, [...(byKind.get(sample.kind) ?? []), sample]);
  }
  const sampleCounts = { review: 0, research: 0, captions: 0 } as Record<BakeoffTaskKind, number>;
  for (const [kind, list] of byKind) sampleCounts[kind] = list.length;

  let candidateSpendUsd = 0;
  let judgeSpendUsd = 0;
  const cache = new Map<string, Promise<SampleOutcome>>();

  const evaluate = (model: string, sample: BakeoffSample): Promise<SampleOutcome> => {
    const key = `${model}\u0000${sample.id}`;
    let pending = cache.get(key);
    if (!pending) {
      pending = (async () => {
        const answer: CompletionResult = await options.complete({
          model,
          system: TASK_SYSTEM[sample.kind],
          user: taskUserPrompt(sample),
          maxTokens: TASK_MAX_TOKENS[sample.kind],
          reasoningTokens: TASK_REASONING_TOKENS[sample.kind],
        });
        candidateSpendUsd += answer.costUsd;
        const base = { sampleId: sample.id, costUsd: answer.costUsd, latencyMs: answer.latencyMs };
        if (!answer.ok || answer.text.trim() === "") {
          log(`[bakeoff] ${model} failed ${sample.id}: ${answer.error ?? "empty answer"}`);
          return { ...base, ok: false, error: answer.error ?? "empty answer", quality: null, judgeNotes: [], verdict: null, verdictMatch: null };
        }
        const verdict = sample.kind === "review" ? parseReviewVerdict(answer.text) : null;
        const verdictMatch = sample.expected_verdict ? verdict === sample.expected_verdict : null;
        const scores: number[] = [];
        const judgeNotes: string[] = [];
        for (const judge of judgesFor(model, judges)) {
          const judged = await options.complete({ model: judge, system: JUDGE_SYSTEM, user: judgeUserPrompt(sample, answer.text), maxTokens: 600, reasoningTokens: 2000 });
          judgeSpendUsd += judged.costUsd;
          const parsed = judged.ok ? parseJudgeScore(judged.text) : null;
          if (parsed) {
            scores.push(parsed.score);
            judgeNotes.push(`${judge}: ${parsed.score} — ${parsed.notes}`);
          } else {
            judgeNotes.push(`${judge}: no score (${judged.error ?? "unparseable reply"})`);
          }
        }
        const quality = scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : null;
        return { ...base, ok: true, quality, judgeNotes, verdict, verdictMatch };
      })();
      cache.set(key, pending);
    }
    return pending;
  };

  const roles: RoleResult[] = [];
  const notJudged: BakeoffResult["notJudged"] = [];
  for (const role of options.roles.roles) {
    if (options.onlyRoles && !options.onlyRoles.includes(role.role)) continue;
    if (!role.bakeoff) {
      notJudged.push({ role: role.role, reason: "no text bake-off for this role yet" });
      continue;
    }
    const samples = byKind.get(role.bakeoff) ?? [];
    if (samples.length === 0) {
      notJudged.push({ role: role.role, reason: `no ${role.bakeoff} samples in this window` });
      continue;
    }
    const { candidates, skipped } = candidatesFor(role, options.roles, triggered);
    log(`[bakeoff] ${role.role}: ${candidates.length} candidates x ${samples.length} ${role.bakeoff} samples`);
    const jobs = candidates.flatMap((model) => samples.map((sample) => () => evaluate(model, sample)));
    const outcomes = await pool(jobs, concurrency);
    const perCandidate = candidates.map((model, index) => {
      const mine = outcomes.slice(index * samples.length, (index + 1) * samples.length);
      return { ...summarize(model, mine), outcomes: mine };
    });
    const holder = perCandidate.find((c) => c.model === role.model) as CandidateStats & { outcomes: SampleOutcome[] };
    roles.push({
      role: role.role,
      kind: role.bakeoff,
      holder: role.model,
      candidates: perCandidate,
      skipped,
      decision: decideRole(holder, perCandidate.filter((c) => c.model !== role.model), options.roles.rules),
    });
  }

  return {
    window: options.samples.window,
    startedAt,
    finishedAt: now().toISOString(),
    reason: options.reason,
    sampleCounts,
    roles,
    notJudged,
    candidateSpendUsd,
    judgeSpendUsd,
  };
}
