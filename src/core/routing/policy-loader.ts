import { existsSync, readFileSync } from "node:fs";
import { homedir as osHomedir } from "node:os";
import { join } from "node:path";
import { parseDocument } from "yaml";
import { TASK_TYPES, type TaskType } from "../task-type.js";
import { LevelConfigError, validateLevelPolicy, type LevelPolicy } from "./levels.js";
import { ComplexityConfigError, validateComplexityPolicy, type ComplexityRoutingPolicy } from "./complexity.js";
import {
  CLASS_POLICY_KEYS,
  ClassPolicyConfigError,
  validateClassPolicy,
  type ClassPolicy,
} from "./class-policy.js";

// HEIMDALL_REPO_ROOT (introduced for the docs viewer, see http-server.ts's
// docsRepoRoot) takes precedence over cwd for the same reason here: the
// desktop app sets cwd to a per-user app-data directory (for .env/DB), not
// the bundled resource root that actually contains config/. Without this,
// PolicyLoader silently can't find the real policy file when running
// packaged -- confirmed live, not hypothetical (ENOENT against the
// app-data dir). Factored into a pure function (rather than inlined into
// the module-level constant below) so the precedence is unit-testable --
// process.env is read once at module load otherwise, which a test can't
// observe changing.
//
// hdl-ao-01: a third, global-install-safe tier, same rationale as
// resolveDefaultDbPath (state-store.ts) -- a plain `npm install -g` has
// neither HEIMDALL_REPO_ROOT (desktop sidecar sets it explicitly) nor a real
// repo checkout at cwd() (the dev/`npm test` flow), so `cwd()` alone
// resolves to nonsense (grill-record H2). When HEIMDALL_REPO_ROOT is unset,
// this checks whether cwd() actually has a real config/routing-policy.yaml
// (the dev-checkout case, preserved exactly) before falling all the way
// back to a fixed per-machine config dir under the user's home directory
// (XDG-style, mirrors resolveDefaultDbPath's data dir).
export function resolveDefaultPolicyPath(
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
  homedir: string = osHomedir(),
): string {
  if (env.HEIMDALL_REPO_ROOT) {
    return join(env.HEIMDALL_REPO_ROOT, "config", "routing-policy.yaml");
  }
  const cwdPolicyPath = join(cwd, "config", "routing-policy.yaml");
  if (existsSync(cwdPolicyPath)) {
    return cwdPolicyPath;
  }
  return join(homedir, ".config", "heimdall", "routing-policy.yaml");
}

export const DEFAULT_POLICY_PATH = resolveDefaultPolicyPath();
export const POLICY_SCHEMA_VERSION = "1.0";
/** heimdall#135: additive. A "1.0" file loads exactly as before; "1.1" adds the class_policy sections. */
export const POLICY_SCHEMA_VERSIONS = ["1.0", "1.1"] as const;
export type PolicySchemaVersion = (typeof POLICY_SCHEMA_VERSIONS)[number];
export const COST_PREFERENCES = ["quality", "balanced", "economy"] as const;

export type CostPreference = (typeof COST_PREFERENCES)[number];

export interface ExperimentArm {
  split: number;
}

export interface PolicyExperiments {
  enabled: boolean;
  arms: Record<string, ExperimentArm>;
}

export interface Policy {
  version: PolicySchemaVersion;
  task_type_weights: Record<TaskType, Record<string, number>>;
  headroom_floor: number;
  cost_preference: CostPreference;
  experiments: PolicyExperiments;
  /** heimdall#123: lane ids that must never be routed to, under any strategy. Optional in the file; [] when absent. */
  excluded_lanes: string[];
  /**
   * PANT-4768: per provider, the lanes that may pay for one already-dispatched
   * run, in strict order (POST /route with `credential_for`). Optional; {} when
   * absent, which answers every such request with no lane.
   */
  credential_order: Record<string, string[]>;
  /**
   * heimdall#142 slice 3: level bindings and work-class levels, from the
   * optional `levels` and `work_classes` sections. null when neither is
   * present: level routing is off. See levels.ts.
   */
  levels: LevelPolicy | null;
  /**
   * heimdall#142 slice 4: whether a lane whose preferred model is blocked may
   * route another model it serves at the same or a higher level. Optional in
   * the file; on when absent. Only acts when `levels` is configured, because
   * without level bindings Heimdall can't tell a premium model from a lower one.
   */
  model_swap: { enabled: boolean };
  /**
   * heimdall#142 slice 5: limits for the per-account "max usage" switch.
   * Optional in the file. `max_hours` caps how far ahead an operator may set
   * its expiry (default 168, one weekly window); `prefer_account` (default
   * true) routes work to a max-usage account ahead of other lanes while it
   * has a usable premium model.
   */
  max_usage: MaxUsagePolicy;
  /**
   * PANT-2324: complexity-aware Fable/Opus selection and Fable pacing, from
   * the optional `complexity_routing` section. null when absent: off.
   */
  complexity_routing: ComplexityRoutingPolicy | null;
  /**
   * heimdall#135: work classes, priority overrides and tier fallback rules
   * (class-policy.ts). Present only on a "1.1" policy, so a "1.0" policy
   * loads, and serializes on GET /routing-policy, exactly as before. Nothing
   * in routing reads it yet.
   */
  class_policy?: ClassPolicy;
}

export interface MaxUsagePolicy {
  max_hours: number;
  prefer_account: boolean;
}

export const DEFAULT_MAX_USAGE_POLICY: MaxUsagePolicy = { max_hours: 168, prefer_account: true };

export class PolicyLoader {
  static load(path: string = DEFAULT_POLICY_PATH): Policy {
    let parsed: unknown;

    try {
      const document = parseDocument(readFileSync(path, "utf8"), { prettyErrors: false });
      if (document.errors.length > 0) {
        throw new PolicyValidationError(`Invalid YAML: ${document.errors[0].message}`);
      }
      parsed = document.toJSON();
    } catch (error) {
      if (error instanceof PolicyValidationError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new PolicyValidationError(`Failed to load routing policy from ${path}: ${message}`);
    }

    return validatePolicy(parsed);
  }
}

export class PolicyValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyValidationError";
  }
}

function validatePolicy(value: unknown): Policy {
  const policy = requireRecord(value, "policy");
  const version = requireString(policy, "version");
  if (!isPolicySchemaVersion(version)) {
    throw new PolicyValidationError(`Invalid field "version": expected one of ${POLICY_SCHEMA_VERSIONS.map((v) => `"${v}"`).join(", ")}`);
  }
  if (version === "1.0") rejectV11Fields(policy);
  else rejectTierRulesInWorkClasses(policy);

  const classPolicy = version === "1.1" ? validateClassPolicySections(policy) : undefined;

  return {
    version,
    task_type_weights: validateTaskTypeWeights(requireRecord(policy.task_type_weights, "task_type_weights")),
    headroom_floor: requireNonNegativeNumber(policy, "headroom_floor"),
    cost_preference: validateCostPreference(requireString(policy, "cost_preference")),
    experiments: validateExperiments(requireRecord(policy.experiments, "experiments")),
    excluded_lanes: validateExcludedLanes(policy.excluded_lanes),
    credential_order: validateCredentialOrder(policy.credential_order),
    levels: validateLevels(policy.levels, policy.work_classes),
    model_swap: validateModelSwap(policy.model_swap),
    max_usage: validateMaxUsage(policy.max_usage),
    complexity_routing: validateComplexityRouting(policy.complexity_routing),
    ...(classPolicy ? { class_policy: classPolicy } : {}),
  };
}

function isPolicySchemaVersion(value: string): value is PolicySchemaVersion {
  return (POLICY_SCHEMA_VERSIONS as readonly string[]).includes(value);
}

// A 1.0 file that uses a 1.1 key would otherwise have it silently ignored.
function rejectV11Fields(policy: Record<string, unknown>): void {
  for (const key of CLASS_POLICY_KEYS) {
    if (policy[key] !== undefined) {
      throw new PolicyValidationError(`Invalid field "${key}": requires version "1.1"`);
    }
  }
}

// work_classes is heimdall#142's levels section; a tier rule put there would
// otherwise fail with a levels error that doesn't say where it belongs.
const TIER_RULE_KEYS = ["task_type", "tier_floor", "tier_prefer", "on_unavailable", "max_wait", "downgrade_to", "free_form"];

function rejectTierRulesInWorkClasses(policy: Record<string, unknown>): void {
  if (!isRecord(policy.work_classes)) return;
  for (const [name, raw] of Object.entries(policy.work_classes)) {
    if (!isRecord(raw)) continue;
    const key = TIER_RULE_KEYS.find((k) => raw[k] !== undefined);
    if (key) {
      throw new PolicyValidationError(
        `Invalid field "work_classes.${name}.${key}": tier rules go under work_class_tiers.${name}; work_classes holds levels`,
      );
    }
  }
}

function validateClassPolicySections(policy: Record<string, unknown>): ClassPolicy {
  try {
    return validateClassPolicy(policy);
  } catch (error) {
    if (error instanceof ClassPolicyConfigError) throw new PolicyValidationError(error.message);
    throw error;
  }
}

function validateComplexityRouting(value: unknown): ComplexityRoutingPolicy | null {
  try {
    return validateComplexityPolicy(value);
  } catch (error) {
    if (error instanceof ComplexityConfigError) throw new PolicyValidationError(error.message);
    throw error;
  }
}

function validateMaxUsage(value: unknown): MaxUsagePolicy {
  if (value === undefined || value === null) return { ...DEFAULT_MAX_USAGE_POLICY };
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new PolicyValidationError(`Invalid field "max_usage": expected { max_hours, prefer_account }`);
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "max_hours" && key !== "prefer_account") {
      throw new PolicyValidationError(`Invalid field "max_usage.${key}": expected only "max_hours" and "prefer_account"`);
    }
  }
  const maxHours = record.max_hours ?? DEFAULT_MAX_USAGE_POLICY.max_hours;
  if (typeof maxHours !== "number" || !Number.isFinite(maxHours) || maxHours <= 0) {
    throw new PolicyValidationError(`Invalid field "max_usage.max_hours": expected a positive number`);
  }
  const prefer = record.prefer_account ?? DEFAULT_MAX_USAGE_POLICY.prefer_account;
  if (typeof prefer !== "boolean") throw new PolicyValidationError(`Invalid field "max_usage.prefer_account": expected boolean`);
  return { max_hours: maxHours, prefer_account: prefer };
}

function validateModelSwap(value: unknown): Policy["model_swap"] {
  if (value === undefined || value === null) return { enabled: true };
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new PolicyValidationError(`Invalid field "model_swap": expected { enabled: true | false }`);
  }
  for (const key of Object.keys(value)) {
    if (key !== "enabled") throw new PolicyValidationError(`Invalid field "model_swap.${key}": expected only "enabled"`);
  }
  const enabled = (value as Record<string, unknown>).enabled;
  if (enabled === undefined) return { enabled: true };
  if (typeof enabled !== "boolean") throw new PolicyValidationError(`Invalid field "model_swap.enabled": expected boolean`);
  return { enabled };
}

function validateLevels(levels: unknown, workClasses: unknown): LevelPolicy | null {
  try {
    return validateLevelPolicy(levels, workClasses);
  } catch (error) {
    if (error instanceof LevelConfigError) throw new PolicyValidationError(error.message);
    throw error;
  }
}

function validateTaskTypeWeights(value: Record<string, unknown>): Policy["task_type_weights"] {
  const weights = {} as Policy["task_type_weights"];

  for (const taskType of TASK_TYPES) {
    const providerWeights = requireRecord(value[taskType], `task_type_weights.${taskType}`);
    const entries = Object.entries(providerWeights);
    if (entries.length === 0) {
      throw new PolicyValidationError(`Invalid field "task_type_weights.${taskType}": expected at least one provider`);
    }

    weights[taskType] = {};
    for (const [provider, weight] of entries) {
      weights[taskType][provider] = requireNonNegativeNumber(providerWeights, provider, `task_type_weights.${taskType}.${provider}`);
    }
  }

  return weights;
}

// heimdall#123: optional so every existing policy file stays valid. Lane
// ids are not checked against the registry here -- the policy is loaded
// without one, and an id for a lane this deployment doesn't declare simply
// never matches a candidate.
function validateExcludedLanes(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new PolicyValidationError(`Invalid field "excluded_lanes": expected list of lane ids`);
  }
  return value.map((laneId, index) => {
    if (typeof laneId !== "string" || laneId.trim() === "") {
      throw new PolicyValidationError(`Invalid field "excluded_lanes.${index}": expected non-empty lane id`);
    }
    return laneId;
  });
}

// PANT-4768: like excluded_lanes, ids are not checked against the registry; an
// undeclared lane is simply never a candidate.
function validateCredentialOrder(value: unknown): Record<string, string[]> {
  if (value === undefined || value === null) return {};
  const order: Record<string, string[]> = {};
  for (const [provider, lanes] of Object.entries(requireRecord(value, "credential_order"))) {
    const field = `credential_order.${provider}`;
    if (!Array.isArray(lanes)) throw new PolicyValidationError(`Invalid field "${field}": expected list of lane ids`);
    lanes.forEach((laneId, index) => {
      if (typeof laneId !== "string" || laneId.trim() === "") {
        throw new PolicyValidationError(`Invalid field "${field}.${index}": expected non-empty lane id`);
      }
      if (lanes.indexOf(laneId) !== index) throw new PolicyValidationError(`Invalid field "${field}.${index}": "${laneId}" is listed twice`);
    });
    order[provider] = lanes as string[];
  }
  return order;
}

function validateCostPreference(value: string): CostPreference {
  if (!isCostPreference(value)) {
    throw new PolicyValidationError(
      `Invalid field "cost_preference": expected one of ${COST_PREFERENCES.join(", ")}`,
    );
  }
  return value;
}

function validateExperiments(value: Record<string, unknown>): PolicyExperiments {
  const arms = requireRecord(value.arms, "experiments.arms");
  const entries = Object.entries(arms);
  if (entries.length === 0) {
    throw new PolicyValidationError(`Invalid field "experiments.arms": expected at least one arm`);
  }

  return {
    enabled: requireBoolean(value, "enabled", "experiments.enabled"),
    arms: Object.fromEntries(
      entries.map(([armName, armConfig]) => {
        const arm = requireRecord(armConfig, `experiments.arms.${armName}`);
        return [armName, { split: requireSplitRatio(arm, "split", `experiments.arms.${armName}.split`) }];
      }),
    ),
  };
}

function requireRecord(value: unknown, field: string): Record<string, unknown> {
  if (value === undefined || value === null) {
    throw new PolicyValidationError(`Missing required field "${field}"`);
  }
  if (!isRecord(value)) {
    throw new PolicyValidationError(`Invalid field "${field}": expected object`);
  }
  return value;
}

function requireString(record: Record<string, unknown>, field: string): string {
  const value = record[field];
  if (value === undefined || value === null) {
    throw new PolicyValidationError(`Missing required field "${field}"`);
  }
  if (typeof value !== "string") {
    throw new PolicyValidationError(`Invalid field "${field}": expected string`);
  }
  return value;
}

function requireBoolean(record: Record<string, unknown>, field: string, fieldPath: string = field): boolean {
  const value = record[field];
  if (value === undefined || value === null) {
    throw new PolicyValidationError(`Missing required field "${fieldPath}"`);
  }
  if (typeof value !== "boolean") {
    throw new PolicyValidationError(`Invalid field "${fieldPath}": expected boolean`);
  }
  return value;
}

function requireNonNegativeNumber(record: Record<string, unknown>, field: string, fieldPath: string = field): number {
  const value = record[field];
  if (value === undefined || value === null) {
    throw new PolicyValidationError(`Missing required field "${fieldPath}"`);
  }
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new PolicyValidationError(`Invalid field "${fieldPath}": expected nonnegative number`);
  }
  return value;
}

function requireSplitRatio(record: Record<string, unknown>, field: string, fieldPath: string): number {
  const value = requireNonNegativeNumber(record, field, fieldPath);
  if (value > 1) {
    throw new PolicyValidationError(`Invalid field "${fieldPath}": expected value between 0 and 1`);
  }
  return value;
}

function isCostPreference(value: string): value is CostPreference {
  return COST_PREFERENCES.includes(value as CostPreference);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
