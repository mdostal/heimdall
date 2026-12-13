// PANT-2325: the weekly Fable vs Opus model-mix and limit-hit report.
//
// Pure aggregation over the route ledger's decision rows (RouteLedger
// .listModelMixRows): how many routed tasks went to Fable vs Opus, broken
// down by work class, complexity band, lane, and workspace, plus every
// decision where a Fable/Opus limit or the Fable pacing curve pushed the
// work off its preferred model.
//
// Rows recorded before PANT-2325 (or by a surface that doesn't annotate the
// decision) have no model/complexity columns: they count toward totals under
// the "unknown" complexity band and the "unknown" model family, never as
// Fable or Opus.

import type { ModelMixRow } from "./route-ledger.js";

/** Which model a decision dispatched: Fable, Opus, another model, or none (queue / no route). */
export type ModelFamily = "fable" | "opus" | "other" | "none" | "unknown";

/** standard | complex, or unknown for rows without a recognized complexity. */
export type ComplexityBand = "standard" | "complex" | "unknown";

export interface ModelMixCounts {
  /** Every decision in the group. */
  total: number;
  /** Decisions routed to a lane, by dispatched model. */
  fable: number;
  opus: number;
  other: number;
  /** Routed decisions with no recorded model (pre-PANT-2325 rows). */
  unknown: number;
  /** Decisions held because no allowed model was usable. */
  queued: number;
  /** Decisions with no usable lane at all. */
  no_route: number;
  /** fable / (fable + opus); null when neither ran. */
  fable_share: number | null;
  /** opus / (fable + opus); null when neither ran. */
  opus_share: number | null;
}

export type LimitHitKind = "fallback" | "queue";

export interface LimitHitEvent {
  decision_id: string;
  at: string;
  /** fallback: the preferred model was limited, another model ran. queue: no allowed model was usable. */
  kind: LimitHitKind;
  /** The family of the model that was blocked (the preferred one). */
  blocked_model: ModelFamily;
  /** The model that ran instead; null on a queue. */
  model: string | null;
  work_class: string;
  complexity: ComplexityBand;
  lane_id: string | null;
  workspace: string;
}

export interface PacingFallbackEvent {
  decision_id: string;
  at: string;
  model: string | null;
  work_class: string;
  complexity: ComplexityBand;
  lane_id: string | null;
  workspace: string;
}

export interface ModelMixReport {
  window: { days: number; since: string; until: string };
  /** The Fable and Opus model ids the report classified by (from the routing policy); null when not configured. */
  models: { fable: string | null; opus: string | null };
  totals: ModelMixCounts;
  by_work_class: Array<{ work_class: string } & ModelMixCounts>;
  by_complexity: Array<{ complexity: ComplexityBand } & ModelMixCounts>;
  by_work_class_complexity: Array<{ work_class: string; complexity: ComplexityBand } & ModelMixCounts>;
  by_lane: Array<{ lane_id: string } & ModelMixCounts>;
  by_workspace: Array<{ workspace: string } & ModelMixCounts>;
  /** Decisions where a Fable/Opus limit forced a fallback or a queue. `events` is newest first, capped at `event_limit`. */
  limit_hits: {
    count: number;
    by_model: Record<"fable" | "opus" | "other" | "unknown", number>;
    by_kind: Record<LimitHitKind, number>;
    events: LimitHitEvent[];
  };
  /** Decisions where Fable was usable but over its weekly pace, so Opus ran. `events` newest first, capped at `event_limit`. */
  pacing_fallbacks: { count: number; events: PacingFallbackEvent[] };
  /** Every recorded fallback reason (complexity routing's model_reason, else the swap cause type) and how often it occurred. */
  fallback_reasons: Record<string, number>;
  event_limit: number;
}

export interface ModelMixReportOptions {
  now: Date;
  days: number;
  fableModel: string | null;
  opusModel: string | null;
  /** Max events listed per section; counts are always complete. */
  eventLimit?: number;
}

export const DEFAULT_REPORT_DAYS = 7;
export const MAX_REPORT_DAYS = 90;
export const DEFAULT_EVENT_LIMIT = 200;

const UNKNOWN = "unknown";
const NO_LANE = "(none)";

/** The window a report covers: the `days` before `now`. */
export function reportWindow(now: Date, days: number): { since: string; until: string } {
  return { since: new Date(now.getTime() - days * 86_400_000).toISOString(), until: now.toISOString() };
}

/** Classifies a model id: the policy's ids win; otherwise the id names its family. */
export function classifyModel(model: string | null, fableModel: string | null, opusModel: string | null): ModelFamily {
  if (model === null) return "none";
  if (fableModel !== null && model === fableModel) return "fable";
  if (opusModel !== null && model === opusModel) return "opus";
  const lower = model.toLowerCase();
  if (lower.includes("fable")) return "fable";
  if (lower.includes("opus")) return "opus";
  return "other";
}

export function complexityBand(value: string | null): ComplexityBand {
  return value === "standard" || value === "complex" ? value : "unknown";
}

function verdictOf(row: ModelMixRow): "route" | "queue" | "no_route" {
  if (row.verdict === "route" || row.verdict === "queue" || row.verdict === "no_route") return row.verdict;
  return row.result === "lane" ? "route" : "no_route";
}

function emptyCounts(): ModelMixCounts {
  return { total: 0, fable: 0, opus: 0, other: 0, unknown: 0, queued: 0, no_route: 0, fable_share: null, opus_share: null };
}

function tally(counts: ModelMixCounts, row: ModelMixRow, options: ModelMixReportOptions): void {
  counts.total += 1;
  const verdict = verdictOf(row);
  if (verdict === "queue") counts.queued += 1;
  else if (verdict === "no_route") counts.no_route += 1;
  else {
    const family = row.model === null ? "unknown" : classifyModel(row.model, options.fableModel, options.opusModel);
    if (family === "fable" || family === "opus" || family === "other") counts[family] += 1;
    else counts.unknown += 1;
  }
}

function withShares(counts: ModelMixCounts): ModelMixCounts {
  const ran = counts.fable + counts.opus;
  return {
    ...counts,
    fable_share: ran === 0 ? null : round(counts.fable / ran),
    opus_share: ran === 0 ? null : round(counts.opus / ran),
  };
}

function round(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function grouped<K extends string>(groups: Map<string, ModelMixCounts>, key: K): Array<Record<K, string> & ModelMixCounts> {
  return [...groups.entries()]
    .map(([name, counts]) => ({ [key]: name, ...withShares(counts) }) as Record<K, string> & ModelMixCounts)
    .sort((a, b) => b.total - a.total || String(a[key]).localeCompare(String(b[key])));
}

function bump(groups: Map<string, ModelMixCounts>, name: string, row: ModelMixRow, options: ModelMixReportOptions): void {
  let counts = groups.get(name);
  if (!counts) {
    counts = emptyCounts();
    groups.set(name, counts);
  }
  tally(counts, row, options);
}

/** A Fable limit (complexity routing's fable_exhausted) or any limit-caused model swap. */
function isLimitFallback(row: ModelMixRow): boolean {
  return verdictOf(row) === "route" && (row.model_reason === "fable_exhausted" || row.fallback_type === "limit");
}

function isPacingFallback(row: ModelMixRow): boolean {
  return verdictOf(row) === "route" && (row.model_reason === "fable_over_pace" || row.fallback_type === "pacing");
}

/** A queue only counts as a limit hit when the decision was model-routed (a recorded preferred model). */
function isLimitQueue(row: ModelMixRow): boolean {
  return verdictOf(row) === "queue" && row.desired_model !== null;
}

export function buildModelMixReport(rows: readonly ModelMixRow[], options: ModelMixReportOptions): ModelMixReport {
  const eventLimit = options.eventLimit ?? DEFAULT_EVENT_LIMIT;
  const { since, until } = reportWindow(options.now, options.days);
  const sinceMs = Date.parse(since);
  const untilMs = Date.parse(until);

  const totals = emptyCounts();
  const byWorkClass = new Map<string, ModelMixCounts>();
  const byComplexity = new Map<string, ModelMixCounts>();
  const byPair = new Map<string, ModelMixCounts>();
  const byLane = new Map<string, ModelMixCounts>();
  const byWorkspace = new Map<string, ModelMixCounts>();
  const limitEvents: LimitHitEvent[] = [];
  const pacingEvents: PacingFallbackEvent[] = [];
  const limitByModel: ModelMixReport["limit_hits"]["by_model"] = { fable: 0, opus: 0, other: 0, unknown: 0 };
  const limitByKind: Record<LimitHitKind, number> = { fallback: 0, queue: 0 };
  const fallbackReasons: Record<string, number> = {};

  for (const row of rows) {
    // The ledger query already bounds the window; re-check so the function is exact on any input.
    const at = Date.parse(row.recorded_at);
    if (!Number.isFinite(at) || at < sinceMs || at >= untilMs) continue;

    const workClass = row.work_class ?? UNKNOWN;
    const complexity = complexityBand(row.complexity);
    const workspace = row.workspace ?? UNKNOWN;
    tally(totals, row, options);
    bump(byWorkClass, workClass, row, options);
    bump(byComplexity, complexity, row, options);
    bump(byPair, `${workClass}\u0000${complexity}`, row, options);
    bump(byLane, row.chosen_lane ?? NO_LANE, row, options);
    bump(byWorkspace, workspace, row, options);

    const reason = row.model_reason !== null && row.model_reason !== "preferred" ? row.model_reason : row.fallback_type;
    if (reason !== null && verdictOf(row) === "route") fallbackReasons[reason] = (fallbackReasons[reason] ?? 0) + 1;

    const base = { decision_id: row.decision_id, at: row.recorded_at, work_class: workClass, complexity, lane_id: row.chosen_lane, workspace };
    const limitFallback = isLimitFallback(row);
    if (limitFallback || isLimitQueue(row)) {
      const kind: LimitHitKind = limitFallback ? "fallback" : "queue";
      const blocked = row.model_reason === "fable_exhausted" ? "fable" : classifyModel(row.desired_model, options.fableModel, options.opusModel);
      const blockedModel = blocked === "none" ? "unknown" : blocked;
      limitByModel[blockedModel] += 1;
      limitByKind[kind] += 1;
      limitEvents.push({ ...base, kind, blocked_model: blockedModel, model: kind === "queue" ? null : row.model });
    }
    if (isPacingFallback(row)) pacingEvents.push({ ...base, model: row.model });
  }

  const newestFirst = <T extends { at: string }>(events: T[]): T[] =>
    [...events].sort((a, b) => b.at.localeCompare(a.at)).slice(0, eventLimit);

  return {
    window: { days: options.days, since, until },
    models: { fable: options.fableModel, opus: options.opusModel },
    totals: withShares(totals),
    by_work_class: grouped(byWorkClass, "work_class"),
    by_complexity: grouped(byComplexity, "complexity") as ModelMixReport["by_complexity"],
    by_work_class_complexity: [...byPair.entries()]
      .map(([key, counts]) => {
        const [work_class, complexity] = key.split("\u0000");
        return { work_class, complexity: complexity as ComplexityBand, ...withShares(counts) };
      })
      .sort((a, b) => a.work_class.localeCompare(b.work_class) || a.complexity.localeCompare(b.complexity)),
    by_lane: grouped(byLane, "lane_id"),
    by_workspace: grouped(byWorkspace, "workspace"),
    limit_hits: { count: limitEvents.length, by_model: limitByModel, by_kind: limitByKind, events: newestFirst(limitEvents) },
    pacing_fallbacks: { count: pacingEvents.length, events: newestFirst(pacingEvents) },
    fallback_reasons: fallbackReasons,
    event_limit: eventLimit,
  };
}

/** Parses `days` for the report: a whole number from 1 to MAX_REPORT_DAYS; null when invalid, the default when absent. */
export function parseReportDays(value: string | null | undefined): number | null {
  if (value === null || value === undefined || value.trim() === "") return DEFAULT_REPORT_DAYS;
  const days = Number(value);
  return Number.isInteger(days) && days >= 1 && days <= MAX_REPORT_DAYS ? days : null;
}

/** A short plain-text rendering for the CLI. */
export function renderModelMixReport(report: ModelMixReport): string {
  const pct = (share: number | null) => (share === null ? "-" : `${(share * 100).toFixed(1)}%`);
  const line = (label: string, c: ModelMixCounts) =>
    `${label.padEnd(28)} total=${c.total} fable=${c.fable} (${pct(c.fable_share)}) opus=${c.opus} (${pct(c.opus_share)}) other=${c.other} unknown=${c.unknown} queued=${c.queued} no_route=${c.no_route}`;
  const out: string[] = [
    `Model mix ${report.window.since} .. ${report.window.until} (${report.window.days}d)`,
    `Fable model: ${report.models.fable ?? "(not configured)"}  Opus model: ${report.models.opus ?? "(not configured)"}`,
    line("TOTAL", report.totals),
    "",
    "By work class / complexity:",
    ...report.by_work_class_complexity.map((g) => line(`  ${g.work_class}/${g.complexity}`, g)),
    "",
    "By lane:",
    ...report.by_lane.map((g) => line(`  ${g.lane_id}`, g)),
    "",
    "By workspace:",
    ...report.by_workspace.map((g) => line(`  ${g.workspace}`, g)),
    "",
    `Limit hits: ${report.limit_hits.count} (fable=${report.limit_hits.by_model.fable} opus=${report.limit_hits.by_model.opus} other=${report.limit_hits.by_model.other}; fallback=${report.limit_hits.by_kind.fallback} queue=${report.limit_hits.by_kind.queue})`,
    ...report.limit_hits.events.map((e) => `  ${e.at} ${e.kind} blocked=${e.blocked_model} ran=${e.model ?? "-"} ${e.work_class}/${e.complexity} lane=${e.lane_id ?? "-"}`),
    `Pacing fallbacks: ${report.pacing_fallbacks.count}`,
    ...report.pacing_fallbacks.events.map((e) => `  ${e.at} ran=${e.model ?? "-"} ${e.work_class}/${e.complexity} lane=${e.lane_id ?? "-"}`),
  ];
  return out.join("\n");
}
