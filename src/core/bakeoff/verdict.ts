// PANT-1567 — does a challenger take a role? The rules live in
// config/model-roles.yaml (`rules:`), so the margin is reviewed like any
// other config. A win that costs more per task than the holder is never
// applied automatically: it goes to the founder.

import type { BakeoffRules } from "../model-roles.js";

export interface CandidateStats {
  model: string;
  /** Samples attempted. */
  samples: number;
  /** Samples with a judged quality score. */
  scored: number;
  errors: number;
  errorRate: number;
  /** Mean judged quality, 0-10; null when nothing was scored. */
  meanQuality: number | null;
  /** Review samples only: share whose VERDICT line matched the verdict that stood. */
  verdictAgreement: number | null;
  /** Mean gateway cost per attempted task, USD. */
  costPerTask: number;
  p50LatencyMs: number | null;
}

export type RoleDecisionKind = "keep" | "switch" | "switch_needs_founder" | "no_verdict";

export interface RoleDecision {
  decision: RoleDecisionKind;
  winner: string | null;
  reason: string;
}

function eligible(stats: CandidateStats, rules: BakeoffRules): boolean {
  return stats.scored >= rules.min_samples && stats.errorRate <= rules.max_error_rate && stats.meanQuality !== null;
}

/**
 * A challenger wins when it is eligible (enough scored samples, error rate
 * within bounds) and either beats the holder's quality by `quality_margin`,
 * or is within `tie_band` of it while costing at most `cost_ratio` of the
 * holder per task. Among several winners the highest quality wins, then the
 * cheapest.
 */
export function decideRole(holder: CandidateStats, challengers: CandidateStats[], rules: BakeoffRules): RoleDecision {
  if (holder.scored < rules.min_samples || holder.meanQuality === null) {
    return {
      decision: "no_verdict",
      winner: null,
      reason: `holder ${holder.model} has ${holder.scored} scored samples (< min_samples ${rules.min_samples}); report only`,
    };
  }
  const holderQuality = holder.meanQuality;
  const winners = challengers
    .filter((c) => c.model !== holder.model && eligible(c, rules))
    .filter((c) => {
      const quality = c.meanQuality as number;
      const clearlyBetter = quality >= holderQuality + rules.quality_margin;
      const asGoodAndCheaper =
        quality >= holderQuality - rules.tie_band && c.costPerTask <= holder.costPerTask * rules.cost_ratio;
      return clearlyBetter || asGoodAndCheaper;
    })
    .sort((a, b) => (b.meanQuality as number) - (a.meanQuality as number) || a.costPerTask - b.costPerTask);

  const winner = winners[0];
  if (!winner) {
    return { decision: "keep", winner: null, reason: `no challenger beat ${holder.model} (${holderQuality.toFixed(2)}) by the margin` };
  }
  const quality = winner.meanQuality as number;
  const delta = quality - holderQuality;
  const how =
    delta >= rules.quality_margin
      ? `quality ${quality.toFixed(2)} vs ${holderQuality.toFixed(2)} (+${delta.toFixed(2)} >= margin ${rules.quality_margin})`
      : `quality ${quality.toFixed(2)} vs ${holderQuality.toFixed(2)} (within tie band) at ${formatRatio(winner.costPerTask, holder.costPerTask)} of the cost`;
  if (winner.costPerTask > holder.costPerTask) {
    return {
      decision: "switch_needs_founder",
      winner: winner.model,
      reason: `${winner.model} wins on ${how}, but costs $${winner.costPerTask.toFixed(4)}/task vs $${holder.costPerTask.toFixed(4)}: founder approval needed`,
    };
  }
  return { decision: "switch", winner: winner.model, reason: `${winner.model} wins on ${how}` };
}

function formatRatio(a: number, b: number): string {
  return b > 0 ? `${Math.round((a / b) * 100)}%` : "n/a";
}
