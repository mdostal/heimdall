// PANT-2324: complexity-aware Fable/Opus selection and weekly Fable pacing.
//
// The 2026-12-12 ops decision (PANT-1881, reversible): Fable runs planning,
// review, and build work flagged `complexity: complex`; Opus runs standard
// build work and is the fallback when Fable's allowance is spent. Never
// below Opus: when neither model is usable the verdict is `queue`.
//
// This module holds the policy section (`complexity_routing` in
// routing-policy.yaml), its validation, and the pacing arithmetic. The
// candidate narrowing that acts on it lives in route-selector.ts.
//
// Pacing: Fable's weekly allowance is reported per account as the
// `weekly_model:<fable>` limit, with `used_percent` and `resets_at` when the
// provider says them. Burning it in the first two days leaves complex work
// on Opus for the rest of the week, so Fable is "over pace" while
// used_percent exceeds the share of the window that has elapsed (shaped by
// `curve_exponent`, plus `slack_percent`). When used_percent or resets_at is
// unknown, pacing can't be judged and only an exhausted limit stops Fable.

import type { LaneLimit } from "../limits.js";

export const COMPLEXITIES = ["standard", "complex"] as const;
export type Complexity = (typeof COMPLEXITIES)[number];
export const DEFAULT_COMPLEXITY: Complexity = "standard";

/** Which of the two models a work class prefers at a complexity. */
export type ComplexityModelChoice = "fable" | "opus";

export interface ComplexityPacingPolicy {
  enabled: boolean;
  /** Length of the allowance window that ends at `resets_at` (one week). */
  window_hours: number;
  /** 1 = linear; below 1 allows more early in the window, above 1 less. */
  curve_exponent: number;
  /** Percentage points of allowance Fable may run ahead of the curve. */
  slack_percent: number;
}

export interface ComplexityRoutingPolicy {
  enabled: boolean;
  fable_model: string;
  opus_model: string;
  /** Work class -> the model it prefers at each complexity. Classes not listed are untouched. */
  work_classes: Record<string, Record<Complexity, ComplexityModelChoice>>;
  /** Lanes billed per use (API keys, credits); subscription lanes are preferred over them. */
  paid_lanes: string[];
  pacing: ComplexityPacingPolicy;
}

export const DEFAULT_PACING_POLICY: ComplexityPacingPolicy = {
  enabled: true,
  window_hours: 168,
  curve_exponent: 1,
  slack_percent: 5,
};

export class ComplexityConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ComplexityConfigError";
  }
}

/** The complexity a request names; null for anything that isn't one (undefined/empty means the default). */
export function parseComplexity(value: unknown): Complexity | null {
  if (value === undefined || value === null) return DEFAULT_COMPLEXITY;
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  if (trimmed === "") return DEFAULT_COMPLEXITY;
  return (COMPLEXITIES as readonly string[]).includes(trimmed) ? (trimmed as Complexity) : null;
}

const FIELD = "complexity_routing";

/** null when the section is absent: complexity routing is off. */
export function validateComplexityPolicy(value: unknown): ComplexityRoutingPolicy | null {
  if (value === undefined || value === null) return null;
  const record = requireRecord(value, FIELD);
  allowOnly(record, FIELD, ["enabled", "fable_model", "opus_model", "work_classes", "paid_lanes", "pacing"]);
  const enabled = record.enabled ?? true;
  if (typeof enabled !== "boolean") throw new ComplexityConfigError(`Invalid field "${FIELD}.enabled": expected boolean`);
  const fable = requireModelId(record, "fable_model");
  const opus = requireModelId(record, "opus_model");
  if (fable === opus) throw new ComplexityConfigError(`Invalid field "${FIELD}.opus_model": must differ from fable_model`);
  return {
    enabled,
    fable_model: fable,
    opus_model: opus,
    work_classes: validateWorkClasses(record.work_classes),
    paid_lanes: validatePaidLanes(record.paid_lanes),
    pacing: validatePacing(record.pacing),
  };
}

function validateWorkClasses(value: unknown): ComplexityRoutingPolicy["work_classes"] {
  const field = `${FIELD}.work_classes`;
  const record = requireRecord(value, field);
  const entries = Object.entries(record);
  if (entries.length === 0) throw new ComplexityConfigError(`Invalid field "${field}": expected at least one work class`);
  const result: ComplexityRoutingPolicy["work_classes"] = {};
  for (const [workClass, raw] of entries) {
    const classField = `${field}.${workClass}`;
    const choices = requireRecord(raw, classField);
    allowOnly(choices, classField, COMPLEXITIES);
    const parsed = {} as Record<Complexity, ComplexityModelChoice>;
    for (const complexity of COMPLEXITIES) {
      const choice = choices[complexity];
      if (choice !== "fable" && choice !== "opus") {
        throw new ComplexityConfigError(`Invalid field "${classField}.${complexity}": expected "fable" or "opus"`);
      }
      parsed[complexity] = choice;
    }
    result[workClass] = parsed;
  }
  return result;
}

function validatePaidLanes(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new ComplexityConfigError(`Invalid field "${FIELD}.paid_lanes": expected list of lane ids`);
  return value.map((laneId, index) => {
    if (typeof laneId !== "string" || laneId.trim() === "") {
      throw new ComplexityConfigError(`Invalid field "${FIELD}.paid_lanes.${index}": expected non-empty lane id`);
    }
    return laneId;
  });
}

function validatePacing(value: unknown): ComplexityPacingPolicy {
  const field = `${FIELD}.pacing`;
  if (value === undefined || value === null) return { ...DEFAULT_PACING_POLICY };
  const record = requireRecord(value, field);
  allowOnly(record, field, ["enabled", "window_hours", "curve_exponent", "slack_percent"]);
  const enabled = record.enabled ?? DEFAULT_PACING_POLICY.enabled;
  if (typeof enabled !== "boolean") throw new ComplexityConfigError(`Invalid field "${field}.enabled": expected boolean`);
  const number = (key: keyof ComplexityPacingPolicy, positive: boolean, max?: number): number => {
    const raw = record[key] ?? DEFAULT_PACING_POLICY[key];
    if (typeof raw !== "number" || !Number.isFinite(raw) || (positive ? raw <= 0 : raw < 0) || (max !== undefined && raw > max)) {
      const range = `${positive ? "a positive" : "a nonnegative"} number${max !== undefined ? ` up to ${max}` : ""}`;
      throw new ComplexityConfigError(`Invalid field "${field}.${key}": expected ${range}`);
    }
    return raw;
  };
  return {
    enabled,
    window_hours: number("window_hours", true),
    curve_exponent: number("curve_exponent", true),
    slack_percent: number("slack_percent", false, 100),
  };
}

/** The model a work class prefers at `complexity`, or null when the policy doesn't cover the class. */
export function desiredModel(
  policy: ComplexityRoutingPolicy,
  workClass: string,
  complexity: Complexity,
): { choice: ComplexityModelChoice; model: string } | null {
  const choices = policy.work_classes[workClass];
  if (!choices) return null;
  const choice = choices[complexity];
  return { choice, model: choice === "fable" ? policy.fable_model : policy.opus_model };
}

/** How one account's Fable allowance stands against the pace curve. */
export interface FablePace {
  /** Fable's weekly used_percent as last reported; null when the provider didn't say. */
  used_percent: number | null;
  /** The used_percent the curve allows at `now`; null when pacing can't be judged. */
  allowed_percent: number | null;
  /** When the weekly window resets; null when unknown. */
  resets_at: string | null;
  /** True only when both numbers are known and used_percent is above the curve. */
  over_pace: boolean;
  /** Why pacing was or wasn't judged. */
  basis: "paced" | "pacing_disabled" | "no_limit_reported" | "used_percent_unknown" | "resets_at_unknown";
}

/**
 * Judges `limit` (the lane's `weekly_model:<fable>` limit as it stands now, or
 * undefined when none is recorded) against the pacing curve. Never throws and
 * never reports over pace without both numbers: an unknown stays unknown.
 */
export function judgeFablePace(limit: LaneLimit | undefined, pacing: ComplexityPacingPolicy, now: Date): FablePace {
  const used = limit?.used_percent ?? null;
  const resetsAt = limit?.resets_at ?? null;
  const base = { used_percent: used, resets_at: resetsAt, allowed_percent: null, over_pace: false };
  if (!pacing.enabled) return { ...base, basis: "pacing_disabled" };
  if (!limit) return { ...base, basis: "no_limit_reported" };
  if (used === null) return { ...base, basis: "used_percent_unknown" };
  const resetMs = resetsAt === null ? Number.NaN : Date.parse(resetsAt);
  if (!Number.isFinite(resetMs)) return { ...base, basis: "resets_at_unknown" };
  const windowMs = pacing.window_hours * 3_600_000;
  const elapsed = Math.min(1, Math.max(0, (now.getTime() - (resetMs - windowMs)) / windowMs));
  const allowed = Math.min(100, 100 * Math.pow(elapsed, pacing.curve_exponent) + pacing.slack_percent);
  const allowedPercent = Math.round(allowed * 100) / 100;
  return { ...base, allowed_percent: allowedPercent, over_pace: used > allowed, basis: "paced" };
}

function requireRecord(value: unknown, field: string): Record<string, unknown> {
  if (value === undefined || value === null) throw new ComplexityConfigError(`Missing required field "${field}"`);
  if (typeof value !== "object" || Array.isArray(value)) throw new ComplexityConfigError(`Invalid field "${field}": expected object`);
  return value as Record<string, unknown>;
}

function requireModelId(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new ComplexityConfigError(`Invalid field "${FIELD}.${key}": expected a model id`);
  }
  return value.trim();
}

function allowOnly(record: Record<string, unknown>, field: string, keys: readonly string[]): void {
  for (const key of Object.keys(record)) {
    if (!keys.includes(key)) {
      throw new ComplexityConfigError(`Invalid field "${field}.${key}": expected only ${keys.map((k) => `"${k}"`).join(", ")}`);
    }
  }
}
