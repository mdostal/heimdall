// PANT-1567 — the per-role model table. config/model-roles.yaml is the
// source of truth (changed only by reviewed PR); at startup it is validated
// and copied into the catalog (StateStore model_roles) so HTTP/MCP callers
// can ask "which model runs <role>?" instead of hard-coding an id.

import { existsSync, readFileSync } from "node:fs";
import { homedir as osHomedir } from "node:os";
import { join } from "node:path";
import { parseDocument } from "yaml";
import { isStaleGeminiId } from "./model-recency.js";
import type { ModelRoleEntry, StateStore } from "./state-store.js";

export const MODEL_ROLES = [
  "review",
  "research",
  "code_build",
  "captions_judging",
  "vision",
  "image",
  "tts",
  "fast",
] as const;
export type ModelRoleName = (typeof MODEL_ROLES)[number];

export const BAKEOFF_TASK_KINDS = ["review", "research", "captions"] as const;
export type BakeoffTaskKind = (typeof BAKEOFF_TASK_KINDS)[number];

/** Roles whose holder is a flash-class model: Gemini 3.x (>= 3.8) is allowed only here. */
export const FLASH_ROLES: ReadonlySet<ModelRoleName> = new Set(["fast", "tts"]);

export interface ModelRoleConfig {
  role: ModelRoleName;
  provider: string;
  model: string;
  challengers: string[];
  bakeoff: BakeoffTaskKind | null;
  notes: string | null;
}

export interface BakeoffRules {
  quality_margin: number;
  tie_band: number;
  cost_ratio: number;
  max_error_rate: number;
  min_samples: number;
}

export interface ModelRolesFile {
  version: "1.0";
  contenders: string[];
  rules: BakeoffRules;
  roles: ModelRoleConfig[];
}

export const DEFAULT_BAKEOFF_RULES: BakeoffRules = {
  quality_margin: 0.5,
  tie_band: 0.25,
  cost_ratio: 0.7,
  max_error_rate: 0.1,
  min_samples: 30,
};

export class ModelRolesConfigError extends Error {}

/** Same precedence as resolveDefaultPolicyPath (routing/policy-loader.ts). */
export function resolveDefaultModelRolesPath(
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
  homedir: string = osHomedir(),
): string {
  if (env.HEIMDALL_MODEL_ROLES_PATH) return env.HEIMDALL_MODEL_ROLES_PATH;
  if (env.HEIMDALL_REPO_ROOT) return join(env.HEIMDALL_REPO_ROOT, "config", "model-roles.yaml");
  const cwdPath = join(cwd, "config", "model-roles.yaml");
  if (existsSync(cwdPath)) return cwdPath;
  return join(homedir, ".config", "heimdall", "model-roles.yaml");
}

/**
 * The PANT-1567 currency floor for a role: Gemini below 3.8 is never
 * allowed, and Gemini 3.x (>= 3.8) only in a flash role. Returns an error
 * message, or null when the id is acceptable for the role.
 */
export function currencyViolation(role: ModelRoleName, modelId: string): string | null {
  if (isStaleGeminiId(modelId)) {
    return `${modelId} is older than the Gemini floor (flash >= 3.8, everything else >= 4)`;
  }
  const generation = /^(?:google\/)?gemini-(\d+(?:\.\d+)?)/.exec(modelId);
  if (generation && Number(generation[1]) < 4 && !FLASH_ROLES.has(role)) {
    return `${modelId} is a Gemini 3.x flash model; role "${role}" is not a flash role and needs Gemini 4+`;
  }
  return null;
}

function asStringList(value: unknown, where: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.trim() === "")) {
    throw new ModelRolesConfigError(`${where} must be a list of model ids`);
  }
  return value as string[];
}

function asNumber(value: unknown, fallback: number, where: string, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new ModelRolesConfigError(`${where} must be a number from ${min} to ${max}`);
  }
  return value;
}

export function parseModelRoles(text: string): ModelRolesFile {
  const doc = parseDocument(text);
  if (doc.errors.length > 0) {
    throw new ModelRolesConfigError(`model-roles.yaml is not valid YAML: ${doc.errors[0].message}`);
  }
  const raw = doc.toJS() as Record<string, unknown> | null;
  if (!raw || typeof raw !== "object") throw new ModelRolesConfigError("model-roles.yaml is empty");
  if (raw.version !== "1.0") throw new ModelRolesConfigError(`model-roles.yaml version must be "1.0"`);

  const rulesRaw = (raw.rules ?? {}) as Record<string, unknown>;
  const rules: BakeoffRules = {
    quality_margin: asNumber(rulesRaw.quality_margin, DEFAULT_BAKEOFF_RULES.quality_margin, "rules.quality_margin", 0, 10),
    tie_band: asNumber(rulesRaw.tie_band, DEFAULT_BAKEOFF_RULES.tie_band, "rules.tie_band", 0, 10),
    cost_ratio: asNumber(rulesRaw.cost_ratio, DEFAULT_BAKEOFF_RULES.cost_ratio, "rules.cost_ratio", 0, 1),
    max_error_rate: asNumber(rulesRaw.max_error_rate, DEFAULT_BAKEOFF_RULES.max_error_rate, "rules.max_error_rate", 0, 1),
    min_samples: asNumber(rulesRaw.min_samples, DEFAULT_BAKEOFF_RULES.min_samples, "rules.min_samples", 1, 1000),
  };

  const contenders = asStringList(raw.contenders, "contenders");
  const rolesRaw = raw.roles as Record<string, Record<string, unknown>> | undefined;
  if (!rolesRaw || typeof rolesRaw !== "object") throw new ModelRolesConfigError("model-roles.yaml has no roles");

  const errors: string[] = [];
  const roles: ModelRoleConfig[] = [];
  for (const [name, entry] of Object.entries(rolesRaw)) {
    if (!(MODEL_ROLES as readonly string[]).includes(name)) {
      errors.push(`unknown role "${name}" (known: ${MODEL_ROLES.join(", ")})`);
      continue;
    }
    const role = name as ModelRoleName;
    if (!entry || typeof entry.model !== "string" || typeof entry.provider !== "string") {
      errors.push(`role "${role}" needs string provider and model`);
      continue;
    }
    const bakeoff = entry.bakeoff ?? null;
    if (bakeoff !== null && !(BAKEOFF_TASK_KINDS as readonly string[]).includes(bakeoff as string)) {
      errors.push(`role "${role}" bakeoff must be one of ${BAKEOFF_TASK_KINDS.join(", ")}`);
      continue;
    }
    const violation = currencyViolation(role, entry.model);
    if (violation) errors.push(`role "${role}": ${violation}`);
    const challengers = asStringList(entry.challengers, `roles.${role}.challengers`);
    for (const challenger of challengers) {
      const challengerViolation = currencyViolation(role, challenger);
      if (challengerViolation) errors.push(`role "${role}" challenger: ${challengerViolation}`);
    }
    roles.push({
      role,
      provider: entry.provider,
      model: entry.model,
      challengers,
      bakeoff: bakeoff as BakeoffTaskKind | null,
      notes: typeof entry.notes === "string" ? entry.notes.trim() : null,
    });
  }
  for (const required of MODEL_ROLES) {
    if (!roles.some((role) => role.role === required) && !errors.some((e) => e.includes(`"${required}"`))) {
      errors.push(`role "${required}" is missing`);
    }
  }
  if (errors.length > 0) throw new ModelRolesConfigError(`model-roles.yaml: ${errors.join("; ")}`);
  return { version: "1.0", contenders, rules, roles };
}

export function loadModelRoles(path: string = resolveDefaultModelRolesPath()): ModelRolesFile {
  return parseModelRoles(readFileSync(path, "utf8"));
}

/** Copies the validated file into the catalog. */
export function syncModelRolesToStore(store: StateStore, file: ModelRolesFile, now: string = new Date().toISOString()): void {
  store.replaceModelRoles(
    file.roles.map((role) => ({
      role: role.role,
      provider: role.provider,
      model_id: role.model,
      challengers: role.challengers,
      bakeoff_task: role.bakeoff,
      notes: role.notes,
    })),
    now,
  );
}

/**
 * Startup hook: load + sync, never fatal. A missing or invalid file keeps
 * the previously-synced catalog rows (logged), so one bad edit can't take
 * the router down.
 */
export function installModelRoles(
  store: StateStore,
  path: string = resolveDefaultModelRolesPath(),
  log: (message: string) => void = (message) => console.warn(message),
): ModelRolesFile | null {
  if (!existsSync(path)) {
    log(`[model-roles] no role table at ${path}; keeping the catalog as is`);
    return null;
  }
  try {
    const file = loadModelRoles(path);
    syncModelRolesToStore(store, file);
    return file;
  } catch (error) {
    log(`[model-roles] ${error instanceof Error ? error.message : String(error)}; keeping the catalog as is`);
    return null;
  }
}

export function getModelRoles(store: StateStore): ModelRoleEntry[] {
  return store.getModelRoles();
}

export type GetModelRoleResult =
  | { ok: true; role: ModelRoleEntry }
  | { ok: false; error: "unknown_role"; known: readonly string[] };

export function getModelRole(store: StateStore, role: string): GetModelRoleResult {
  const entry = store.getModelRoles().find((row) => row.role === role);
  return entry ? { ok: true, role: entry } : { ok: false, error: "unknown_role", known: MODEL_ROLES };
}
