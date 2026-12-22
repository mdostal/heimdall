// heimdall#135 (PANT-2958): routing policy v1.1 -- work classes, priority
// overrides and tier fallback rules, as configuration.
//
// Auriga tags each dispatch with a work class, a priority (p0..p3) and any
// explicit tier pin from the ticket (heimdall#132 §2-3). This module turns
// those into the tier rule Heimdall should apply: the lowest tier the work may
// run on (`tier_floor`), the tier it would rather run on (`tier_prefer`), and
// what to do when nothing at the preferred tier is usable (`on_unavailable`).
//
// Nothing in routing reads this yet; the route contract v2 story does.
//
// The founder decision of 2026-11-08 on heimdall#132 is binding here and is
// enforced by validation and by resolveClassPolicy, not left to the config:
//   - a downgrade never goes below the work class's floor; when no tier is
//     left between the preferred tier and the floor, the rule is `queue`;
//   - hard code, architecture, security, release and review have a premium
//     floor (TIER_FLOOR_WORK_CLASSES below, plus any class marked
//     `code_work: true`). Only classes the policy opts in may run lower.
// A class with no `tier_floor` gets premium, for the same reason levels.ts
// gives an unlisted class premium only: a lower tier is opt-in, per class.
//
// Tiers are the same three values as heimdall#142's levels (levels.ts).

import { TASK_TYPES, type TaskType } from "../task-type.js";
import { FLOOR_WORK_CLASSES, LEVELS, isLevel, type Level } from "./levels.js";

export type Tier = Level;
export const TIERS = LEVELS;

export const PRIORITIES = ["p0", "p1", "p2", "p3"] as const;
export type Priority = (typeof PRIORITIES)[number];

export const ON_UNAVAILABLE = ["queue", "downgrade", "downgrade_after"] as const;
export type OnUnavailable = (typeof ON_UNAVAILABLE)[number];

/**
 * Work classes held to a premium floor whatever the policy says: levels.ts's
 * code-work floor (build, review, release, code) plus architecture and
 * security, which the founder decision also names.
 */
export const TIER_FLOOR_WORK_CLASSES: readonly string[] = [...FLOOR_WORK_CLASSES, "architecture", "security"];

const TIER_RANK: Record<Tier, number> = { economy: 0, standard: 1, premium: 2 };

/** The tier rule keys a work class and a priority override share. */
export interface TierRule {
  tier_floor?: Tier;
  tier_prefer?: Tier;
  on_unavailable?: OnUnavailable;
  /** Milliseconds. Parsed from a duration such as `30m`, `4h` or `90s`. */
  max_wait?: number | null;
  downgrade_to?: Tier | null;
  free_form?: boolean;
}

export interface WorkClassTierPolicy extends TierRule {
  task_type: TaskType;
  /** True when the class writes code: it is held to the premium floor. */
  code_work: boolean;
}

export interface PremiumReservePolicy {
  /** Share of a premium lane's headroom kept back from free-form work, 0..1. */
  headroom_fraction: number;
  free_form_may_use_premium: boolean;
}

export const DEFAULT_PREMIUM_RESERVE: PremiumReservePolicy = { headroom_fraction: 0.25, free_form_may_use_premium: true };

/** The v1.1 sections of the routing policy. */
export interface ClassPolicy {
  work_classes: Record<string, WorkClassTierPolicy>;
  priority_overrides: Partial<Record<Priority, TierRule>>;
  /** Model id -> tier, for lanes that don't declare one (heimdall#134). */
  tier_by_model: Record<string, Tier>;
  /** The class a request with no or an unknown work_class falls back to. Null: the built-in premium rule. */
  default_work_class: string | null;
  premium_reserve: PremiumReservePolicy;
  /** Most free-form decisions in flight on premium lanes at once. Null: no cap. */
  premium_max_free_form_inflight: number | null;
  /** Milliseconds a pinned class may stay queued before Heimdall alerts. Null: never. */
  alert_after: number | null;
  /** Optional per-lane-id weight, to tell same-provider lanes apart. */
  lane_weights: Record<string, number>;
}

/** Top-level keys that exist only in policy v1.1. */
export const CLASS_POLICY_KEYS = [
  "priority_overrides",
  "tier_by_model",
  "default_work_class",
  "premium_reserve",
  "premium_max_free_form_inflight",
  "alert_after",
  "lane_weights",
] as const;

/** Work class keys that exist only in policy v1.1. `levels` and `code_work` are heimdall#142's. */
export const WORK_CLASS_TIER_KEYS = ["task_type", "tier_floor", "tier_prefer", "on_unavailable", "max_wait", "downgrade_to", "free_form"] as const;

const LEVEL_KEYS = ["levels", "code_work"] as const;

/** Thrown for an invalid v1.1 section; policy-loader wraps it as PolicyValidationError. */
export class ClassPolicyConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClassPolicyConfigError";
  }
}

export function isTier(value: unknown): value is Tier {
  return isLevel(value);
}

export function isPriority(value: unknown): value is Priority {
  return typeof value === "string" && (PRIORITIES as readonly string[]).includes(value);
}

export function compareTiers(a: Tier, b: Tier): number {
  return TIER_RANK[a] - TIER_RANK[b];
}

function maxTier(a: Tier, b: Tier): Tier {
  return compareTiers(a, b) >= 0 ? a : b;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const DURATION_UNITS_MS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** Parses `30m`, `4h`, `90s`, `1d`, `500ms` to milliseconds. */
export function parseDuration(value: unknown, field: string): number {
  const match = typeof value === "string" ? /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(value.trim()) : null;
  if (!match) {
    throw new ClassPolicyConfigError(`Invalid field "${field}": expected a duration such as 30m, 4h or 90s`);
  }
  const ms = Number(match[1]) * DURATION_UNITS_MS[match[2]];
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new ClassPolicyConfigError(`Invalid field "${field}": expected a positive duration`);
  }
  return ms;
}

function optionalDuration(value: unknown, field: string): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return parseDuration(value, field);
}

function optionalTier(value: unknown, field: string): Tier | undefined {
  if (value === undefined) return undefined;
  if (!isTier(value)) throw new ClassPolicyConfigError(`Invalid field "${field}": expected one of ${TIERS.join(", ")}`);
  return value;
}

function validateTierRule(raw: Record<string, unknown>, field: string): TierRule {
  const rule: TierRule = {};
  const floor = optionalTier(raw.tier_floor, `${field}.tier_floor`);
  if (floor !== undefined) rule.tier_floor = floor;
  const prefer = optionalTier(raw.tier_prefer, `${field}.tier_prefer`);
  if (prefer !== undefined) rule.tier_prefer = prefer;
  if (raw.on_unavailable !== undefined) {
    if (typeof raw.on_unavailable !== "string" || !(ON_UNAVAILABLE as readonly string[]).includes(raw.on_unavailable)) {
      throw new ClassPolicyConfigError(`Invalid field "${field}.on_unavailable": expected one of ${ON_UNAVAILABLE.join(", ")}`);
    }
    rule.on_unavailable = raw.on_unavailable as OnUnavailable;
  }
  const maxWait = optionalDuration(raw.max_wait, `${field}.max_wait`);
  if (maxWait !== undefined) rule.max_wait = maxWait;
  if (raw.downgrade_to !== undefined) {
    rule.downgrade_to = raw.downgrade_to === null ? null : optionalTier(raw.downgrade_to, `${field}.downgrade_to`);
  }
  if (raw.free_form !== undefined) {
    if (typeof raw.free_form !== "boolean") throw new ClassPolicyConfigError(`Invalid field "${field}.free_form": expected boolean`);
    rule.free_form = raw.free_form;
  }
  if (rule.tier_floor !== undefined && rule.tier_prefer !== undefined && compareTiers(rule.tier_prefer, rule.tier_floor) < 0) {
    throw new ClassPolicyConfigError(`Invalid field "${field}.tier_prefer": ${rule.tier_prefer} is below tier_floor ${rule.tier_floor}`);
  }
  return rule;
}

/** Checks a fully specified class rule's fallback: a downgrade lands between the floor and the preferred tier. */
function checkFallback(rule: Required<Pick<TierRule, "tier_floor" | "tier_prefer" | "on_unavailable">> & TierRule, field: string): void {
  if (rule.on_unavailable === "queue") return;
  if (rule.downgrade_to === undefined || rule.downgrade_to === null) {
    throw new ClassPolicyConfigError(`Invalid field "${field}.downgrade_to": on_unavailable ${rule.on_unavailable} needs a tier to downgrade to`);
  }
  if (compareTiers(rule.downgrade_to, rule.tier_floor) < 0) {
    throw new ClassPolicyConfigError(
      `Invalid field "${field}.downgrade_to": ${rule.downgrade_to} is below tier_floor ${rule.tier_floor}; a downgrade never goes below the floor`,
    );
  }
  if (compareTiers(rule.downgrade_to, rule.tier_prefer) >= 0) {
    throw new ClassPolicyConfigError(
      `Invalid field "${field}.downgrade_to": ${rule.downgrade_to} is not below tier_prefer ${rule.tier_prefer}`,
    );
  }
  if (rule.on_unavailable === "downgrade_after" && (rule.max_wait === undefined || rule.max_wait === null)) {
    throw new ClassPolicyConfigError(`Invalid field "${field}.max_wait": on_unavailable downgrade_after needs a max_wait`);
  }
}

function validateWorkClasses(value: unknown): Record<string, WorkClassTierPolicy> {
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) throw new ClassPolicyConfigError(`Invalid field "work_classes": expected a map of work class to { task_type, ... }`);
  const classes: Record<string, WorkClassTierPolicy> = {};
  for (const [name, raw] of Object.entries(value)) {
    const field = `work_classes.${name}`;
    if (name.trim() === "") throw new ClassPolicyConfigError(`Invalid field "work_classes": empty work class name`);
    if (!isRecord(raw)) throw new ClassPolicyConfigError(`Invalid field "${field}": expected { task_type, ... }`);
    for (const key of Object.keys(raw)) {
      if (!(WORK_CLASS_TIER_KEYS as readonly string[]).includes(key) && !(LEVEL_KEYS as readonly string[]).includes(key)) {
        throw new ClassPolicyConfigError(`Invalid field "${field}.${key}": unknown key`);
      }
    }
    if (raw.task_type === undefined || raw.task_type === null) {
      throw new ClassPolicyConfigError(`Missing required field "${field}.task_type"`);
    }
    if (typeof raw.task_type !== "string" || !(TASK_TYPES as readonly string[]).includes(raw.task_type)) {
      throw new ClassPolicyConfigError(
        `Invalid field "${field}.task_type": unknown task type ${JSON.stringify(raw.task_type)}, expected one of ${TASK_TYPES.join(", ")}`,
      );
    }
    if (raw.code_work !== undefined && typeof raw.code_work !== "boolean") {
      throw new ClassPolicyConfigError(`Invalid field "${field}.code_work": expected boolean`);
    }
    const codeWork = raw.code_work === true;
    const rule = validateTierRule(raw, field);
    const floor = rule.tier_floor ?? "premium";
    if ((codeWork || TIER_FLOOR_WORK_CLASSES.includes(name)) && floor !== "premium") {
      throw new ClassPolicyConfigError(
        `Invalid field "${field}.tier_floor": ${name} has a premium floor and may not run on ${floor}`,
      );
    }
    const prefer = rule.tier_prefer ?? floor;
    if (compareTiers(prefer, floor) < 0) {
      throw new ClassPolicyConfigError(`Invalid field "${field}.tier_prefer": ${prefer} is below tier_floor ${floor}`);
    }
    checkFallback({ ...rule, tier_floor: floor, tier_prefer: prefer, on_unavailable: rule.on_unavailable ?? "queue" }, field);
    classes[name] = { ...rule, task_type: raw.task_type as TaskType, code_work: codeWork };
  }
  return classes;
}

function validatePriorityOverrides(value: unknown): Partial<Record<Priority, TierRule>> {
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) throw new ClassPolicyConfigError(`Invalid field "priority_overrides": expected a map of p0..p3 to a tier rule`);
  const overrides: Partial<Record<Priority, TierRule>> = {};
  for (const [priority, raw] of Object.entries(value)) {
    const field = `priority_overrides.${priority}`;
    if (!isPriority(priority)) throw new ClassPolicyConfigError(`Invalid field "${field}": expected one of ${PRIORITIES.join(", ")}`);
    if (!isRecord(raw)) throw new ClassPolicyConfigError(`Invalid field "${field}": expected a tier rule`);
    for (const key of Object.keys(raw)) {
      if (key === "task_type" || !(WORK_CLASS_TIER_KEYS as readonly string[]).includes(key)) {
        throw new ClassPolicyConfigError(
          `Invalid field "${field}.${key}": expected only tier_floor, tier_prefer, on_unavailable, max_wait, downgrade_to, free_form`,
        );
      }
    }
    overrides[priority] = validateTierRule(raw, field);
  }
  return overrides;
}

function validateTierByModel(value: unknown): Record<string, Tier> {
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) throw new ClassPolicyConfigError(`Invalid field "tier_by_model": expected a map of model id to tier`);
  const tiers: Record<string, Tier> = {};
  for (const [model, tier] of Object.entries(value)) {
    if (model.trim() === "") throw new ClassPolicyConfigError(`Invalid field "tier_by_model": empty model id`);
    if (!isTier(tier)) throw new ClassPolicyConfigError(`Invalid field "tier_by_model.${model}": expected one of ${TIERS.join(", ")}`);
    tiers[model] = tier;
  }
  return tiers;
}

function validatePremiumReserve(value: unknown): PremiumReservePolicy {
  if (value === undefined || value === null) return { ...DEFAULT_PREMIUM_RESERVE };
  if (!isRecord(value)) {
    throw new ClassPolicyConfigError(`Invalid field "premium_reserve": expected { headroom_fraction, free_form_may_use_premium }`);
  }
  for (const key of Object.keys(value)) {
    if (key !== "headroom_fraction" && key !== "free_form_may_use_premium") {
      throw new ClassPolicyConfigError(
        `Invalid field "premium_reserve.${key}": expected only "headroom_fraction" and "free_form_may_use_premium"`,
      );
    }
  }
  const fraction = value.headroom_fraction ?? DEFAULT_PREMIUM_RESERVE.headroom_fraction;
  if (typeof fraction !== "number" || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) {
    throw new ClassPolicyConfigError(`Invalid field "premium_reserve.headroom_fraction": expected a number between 0 and 1`);
  }
  const mayUse = value.free_form_may_use_premium ?? DEFAULT_PREMIUM_RESERVE.free_form_may_use_premium;
  if (typeof mayUse !== "boolean") {
    throw new ClassPolicyConfigError(`Invalid field "premium_reserve.free_form_may_use_premium": expected boolean`);
  }
  return { headroom_fraction: fraction, free_form_may_use_premium: mayUse };
}

function validateInflightCap(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new ClassPolicyConfigError(`Invalid field "premium_max_free_form_inflight": expected a nonnegative integer`);
  }
  return value;
}

function validateLaneWeights(value: unknown): Record<string, number> {
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) throw new ClassPolicyConfigError(`Invalid field "lane_weights": expected a map of lane id to weight`);
  const weights: Record<string, number> = {};
  for (const [laneId, weight] of Object.entries(value)) {
    if (laneId.trim() === "") throw new ClassPolicyConfigError(`Invalid field "lane_weights": empty lane id`);
    if (typeof weight !== "number" || !Number.isFinite(weight) || weight < 0) {
      throw new ClassPolicyConfigError(`Invalid field "lane_weights.${laneId}": expected nonnegative number`);
    }
    weights[laneId] = weight;
  }
  return weights;
}

/** Validates the v1.1 sections of a parsed policy file. */
export function validateClassPolicy(policy: Record<string, unknown>): ClassPolicy {
  const workClasses = validateWorkClasses(policy.work_classes);
  let defaultWorkClass: string | null = null;
  if (policy.default_work_class !== undefined && policy.default_work_class !== null) {
    if (typeof policy.default_work_class !== "string" || !(policy.default_work_class in workClasses)) {
      throw new ClassPolicyConfigError(`Invalid field "default_work_class": expected the name of a configured work class`);
    }
    defaultWorkClass = policy.default_work_class;
  }
  const alertAfter = optionalDuration(policy.alert_after, "alert_after");
  return {
    work_classes: workClasses,
    priority_overrides: validatePriorityOverrides(policy.priority_overrides),
    tier_by_model: validateTierByModel(policy.tier_by_model),
    default_work_class: defaultWorkClass,
    premium_reserve: validatePremiumReserve(policy.premium_reserve),
    premium_max_free_form_inflight: validateInflightCap(policy.premium_max_free_form_inflight),
    alert_after: alertAfter ?? null,
    lane_weights: validateLaneWeights(policy.lane_weights),
  };
}

/** The tier rule in effect for one request. */
export interface ResolvedClassPolicy {
  /** The configured class that supplied the rule; null when none did and the built-in premium rule applies. */
  work_class: string | null;
  tier_floor: Tier;
  tier_prefer: Tier;
  on_unavailable: OnUnavailable;
  /** Milliseconds, or null. */
  max_wait: number | null;
  /** Null when on_unavailable is queue. */
  downgrade_to: Tier | null;
  free_form: boolean;
}

/**
 * The effective tier rule for a request: its work class (or the policy's
 * default_work_class), then the priority override on top, then the ticket's
 * tier pin. Pure.
 *
 * - A priority override replaces the class's keys it sets, except that it can
 *   only raise `tier_floor` and `tier_prefer`, never lower them.
 * - A tier pin raises the floor and the preferred tier to the pinned tier
 *   (never lowers them) and makes the rule `queue`, like a pinned class.
 * - A work class in TIER_FLOOR_WORK_CLASSES keeps its premium floor even when
 *   it isn't configured and falls back to a looser default class.
 * - A downgrade target below the floor, or not below the preferred tier,
 *   can't happen: the rule becomes `queue` instead.
 */
export function resolveClassPolicy(
  policy: ClassPolicy,
  workClass: string | null | undefined,
  priority: Priority | null | undefined,
  tierPin: Tier | null | undefined,
): ResolvedClassPolicy {
  const name =
    workClass && workClass in policy.work_classes ? workClass : policy.default_work_class ?? null;
  const base = name ? policy.work_classes[name] : undefined;
  const override = priority ? policy.priority_overrides[priority] : undefined;

  let floor: Tier = base?.tier_floor ?? "premium";
  let prefer: Tier = base?.tier_prefer ?? floor;
  let onUnavailable: OnUnavailable = base?.on_unavailable ?? "queue";
  let maxWait: number | null = base?.max_wait ?? null;
  let downgradeTo: Tier | null = base?.downgrade_to ?? null;
  let freeForm = base?.free_form ?? false;

  if (workClass && (TIER_FLOOR_WORK_CLASSES.includes(workClass) || policy.work_classes[workClass]?.code_work)) {
    floor = "premium";
    freeForm = false;
  }

  if (override) {
    if (override.tier_floor !== undefined) floor = maxTier(floor, override.tier_floor);
    if (override.tier_prefer !== undefined) prefer = maxTier(prefer, override.tier_prefer);
    if (override.on_unavailable !== undefined) onUnavailable = override.on_unavailable;
    if (override.max_wait !== undefined) maxWait = override.max_wait;
    if (override.downgrade_to !== undefined) downgradeTo = override.downgrade_to;
    if (override.free_form !== undefined) freeForm = override.free_form;
  }

  if (tierPin) {
    floor = maxTier(floor, tierPin);
    prefer = maxTier(prefer, tierPin);
    onUnavailable = "queue";
    freeForm = false;
  }

  prefer = maxTier(prefer, floor);
  if (floor === "premium") freeForm = false;

  const downgradeFits =
    downgradeTo !== null && compareTiers(downgradeTo, floor) >= 0 && compareTiers(downgradeTo, prefer) < 0;
  if (onUnavailable !== "queue" && (!downgradeFits || (onUnavailable === "downgrade_after" && maxWait === null))) {
    onUnavailable = "queue";
  }
  if (onUnavailable === "queue") downgradeTo = null;

  return {
    work_class: name,
    tier_floor: floor,
    tier_prefer: prefer,
    on_unavailable: onUnavailable,
    max_wait: maxWait,
    downgrade_to: downgradeTo,
    free_form: freeForm,
  };
}

/**
 * Splits a v1.1 `work_classes` section into the part heimdall#142's level
 * policy reads: the classes that carry a `levels` list, with only `levels`
 * and `code_work`. Undefined when no class carries one, so the level policy
 * stays off unless the file turns it on.
 */
export function levelWorkClasses(workClasses: unknown): Record<string, unknown> | undefined {
  if (!isRecord(workClasses)) return undefined;
  const picked: Record<string, unknown> = {};
  for (const [name, raw] of Object.entries(workClasses)) {
    if (!isRecord(raw) || raw.levels === undefined) continue;
    picked[name] = { levels: raw.levels, ...(raw.code_work !== undefined ? { code_work: raw.code_work } : {}) };
  }
  return Object.keys(picked).length > 0 ? picked : undefined;
}
