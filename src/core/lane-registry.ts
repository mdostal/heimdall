// Lane declarations + credential resolution.
//
// Lanes are declared via HEIMDALL_LANE_<N>_{ID,PROVIDER,CREDENTIAL_REF}
// env-var triples (contiguous numbering starting at 1; loading stops at the
// first gap), or the unbounded HEIMDALL_LANES_JSON array. credential_ref
// names another env var holding the actual
// secret — see credential-source.ts. This separation lets a lane be known
// (declared) even when its credential fails to resolve, which is exactly
// what REQ-07 requires: report down/unconfigured, don't crash, don't
// silently drop the lane.

import type { LaneRunnerPolicy } from "./runner-policy.js";
import { parseRunnerPolicy } from "./runner-policy-config.js";
import { resolveCredential, type CredentialSource } from "./credential-source.js";

import { isTier, type Tier } from "./routing/class-policy.js";

export type LaneCostTier = "low" | "medium" | "high";

/**
 * heimdall#142 slice 2: one model a lane can serve, as declared in lane
 * config. `tier` is free-form operator config (slice 3 binds it to levels);
 * Heimdall keeps no list of model names or tiers of its own.
 */
export interface LaneModelConfig {
  id: string;
  tier?: string;
}

/**
 * Parses HEIMDALL_LANE_<N>_MODELS: comma-separated `model_id[=tier]`
 * entries, e.g. `claude-fable-5-2=premium,claude-opus-5-5=premium`.
 * Blank entries are skipped; a repeated id keeps its last declaration.
 */
export function parseLaneModels(raw: string | undefined | null): LaneModelConfig[] {
  if (!raw) return [];
  const byId = new Map<string, LaneModelConfig>();
  for (const entry of raw.split(",")) {
    const [id, tier] = entry.split("=").map((part) => part?.trim() ?? "");
    if (!id) continue;
    byId.set(id, tier ? { id, tier } : { id });
  }
  return [...byId.values()];
}

function parseJsonLaneModels(value: unknown): LaneModelConfig[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const byId = new Map<string, LaneModelConfig>();
  for (const entry of value) {
    if (typeof entry === "string" && entry.trim() !== "") {
      byId.set(entry.trim(), { id: entry.trim() });
    } else if (entry && typeof entry === "object" && typeof entry.id === "string" && entry.id.trim() !== "" &&
      (entry.tier === undefined || (typeof entry.tier === "string" && entry.tier.trim() !== ""))) {
      const id = entry.id.trim();
      byId.set(id, entry.tier === undefined ? { id } : { id, tier: entry.tier.trim() });
    } else {
      return null;
    }
  }
  return [...byId.values()];
}

/**
 * PANT-932 (heimdall#116): why a lane does or doesn't hold a credential.
 * `unconfigured` = no credential registered under credential_ref (final
 * until the operator adds one). `credential_unavailable` = the credential
 * source couldn't be reached (transient, e.g. core-api still booting after a
 * host reboot) — the registry keeps retrying these, see retryCredential().
 */
export type CredentialState = "resolved" | "unconfigured" | "credential_unavailable";

export interface LaneDeclaration extends LaneRunnerPolicy {
  lane_id: string;
  provider: string;
  credential_ref: string;
  model?: string;
  source?: "multica";
  multica_runtime_id?: string;
  multica_agent_ids?: string[];
  /** Optional operator-set rank override (hdl-or-04) — see routing-strategies/priority-strategy.ts. */
  priority?: number;
  /** Optional scoring inputs (hdl-rr-03) — see routing-strategies/scored-strategy.ts. Defaulted on Lane when unset. */
  headroom?: number;
  cost_tier?: LaneCostTier;
  /** Configured lane capability tier; independent of routing/scoring. */
  tier?: Tier;
  /** heimdall#142 slice 2 — models this lane serves, from config. */
  models?: LaneModelConfig[];
}

export interface Lane extends LaneDeclaration {
  /** A personal loan needs an unambiguous destination, even after hot registration. */
  runtime_shared?: boolean;
  model: string;
  headroom: number;
  cost_tier: LaneCostTier;
  models: LaneModelConfig[];
  /** Resolved secret, or null when the credential_ref didn't resolve (REQ-07: down/unconfigured). */
  credential: string | null;
  credential_state: CredentialState;
  /** Last credential_unavailable detail (never the secret), null otherwise. */
  credential_detail: string | null;
}

/** Re-resolution backoff for credential_unavailable lanes: 1s, 2s, 4s ... capped at 30s,
 * and never given up on — a reboot can leave core-api down far longer than any fixed
 * deadline (heimdall#116: 34 minutes between host boot and Colima start). */
export const CREDENTIAL_RETRY_BASE_MS = 1_000;
export const CREDENTIAL_RETRY_MAX_MS = 30_000;

export const DEFAULT_HEADROOM = 10000;
const DEFAULT_COST_TIER: LaneCostTier = "medium";
const COST_TIERS: readonly LaneCostTier[] = ["low", "medium", "high"];

export function loadLaneDeclarations(
  env: NodeJS.ProcessEnv = process.env,
): LaneDeclaration[] {
  const declarations: LaneDeclaration[] = [];
  for (let i = 1; ; i++) {
    const laneId = env[`HEIMDALL_LANE_${i}_ID`];
    if (!laneId) break; // contiguous numbering; stop at the first gap

    const provider = env[`HEIMDALL_LANE_${i}_PROVIDER`];
    const credentialRef = env[`HEIMDALL_LANE_${i}_CREDENTIAL_REF`];
    const model = env[`HEIMDALL_LANE_${i}_MODEL`];
    const rawPriority = env[`HEIMDALL_LANE_${i}_PRIORITY`];
    const rawHeadroom = env[`HEIMDALL_LANE_${i}_HEADROOM`];
    const rawTier = env[`HEIMDALL_LANE_${i}_TIER`];
    const rawCostTier = env[`HEIMDALL_LANE_${i}_COST_TIER`];
    const models = parseLaneModels(env[`HEIMDALL_LANE_${i}_MODELS`]);
    const personal = env[`HEIMDALL_LANE_${i}_PERSONAL`];
    if (personal !== undefined && personal !== "true" && personal !== "false") {
      throw new Error(`HEIMDALL_LANE_${i}_PERSONAL must be true or false`);
    }
    const failover = env[`HEIMDALL_LANE_${i}_FAILOVER`];
    if (!provider || !credentialRef) {
      // Malformed declaration (missing a required field) — skip this lane
      // rather than crashing the whole service.
      continue;
    }
    // hdl-or-04: an invalid priority value (non-numeric, negative, non-integer)
    // falls back to unset rather than crashing lane loading for the whole
    // service — same defensive posture as every other field in this loop.
    const parsedPriority = rawPriority !== undefined ? Number(rawPriority) : undefined;
    const priority =
      parsedPriority !== undefined && Number.isInteger(parsedPriority) && parsedPriority >= 0
        ? parsedPriority
        : undefined;

    // hdl-rr-03: unlike priority, an explicitly-declared but invalid
    // headroom/cost_tier skips the WHOLE lane (ported from dev's original
    // contract) — a scoring input the operator got visibly wrong is treated
    // as a malformed declaration, not silently defaulted away.
    if (rawHeadroom !== undefined) {
      const parsedHeadroom = Number(rawHeadroom);
      if (!Number.isFinite(parsedHeadroom) || parsedHeadroom < 0) {
        console.warn(`HEIMDALL_LANE_${i}_HEADROOM must be a finite non-negative number, got "${rawHeadroom}" — skipping lane ${laneId}`);
        continue;
      }
    }
    if (rawCostTier !== undefined && !COST_TIERS.includes(rawCostTier as LaneCostTier)) {
      console.warn(`HEIMDALL_LANE_${i}_COST_TIER must be one of low|medium|high, got "${rawCostTier}" — skipping lane ${laneId}`);
      continue;
    }

    if (rawTier !== undefined && !isTier(rawTier)) {
      console.warn(`HEIMDALL_LANE_${i}_TIER must be premium|standard|economy — skipping lane ${laneId}`);
      continue;
    }

    declarations.push({
      lane_id: laneId,
      provider,
      credential_ref: credentialRef,
      ...(rawTier !== undefined ? { tier: rawTier as Tier } : {}),
      ...(model ? { model } : {}),
      ...(priority !== undefined ? { priority } : {}),
      ...(rawHeadroom !== undefined ? { headroom: Number(rawHeadroom) } : {}),
      ...(rawCostTier !== undefined ? { cost_tier: rawCostTier as LaneCostTier } : {}),
      ...(models.length > 0 ? { models } : {}),
      ...parseRunnerPolicy({
        ...(personal !== undefined ? { personal: personal === "true" } : {}),
        ...(failover !== undefined ? { failover: JSON.parse(failover) } : {}),
      }),
    });
  }
  // A single JSON value crosses container boundaries without numbered compose slots.
  if (env.HEIMDALL_LANES_JSON) {
    const values: unknown = JSON.parse(env.HEIMDALL_LANES_JSON);
    if (!Array.isArray(values)) throw new Error("HEIMDALL_LANES_JSON must be an array");
    for (const value of values) {
      if (!value || typeof value !== "object" ||
          !["lane_id", "provider", "credential_ref"].every((key) =>
            typeof value[key] === "string" && value[key].length > 0) ||
          (value.model !== undefined && typeof value.model !== "string") ||
          (value.priority !== undefined && (!Number.isInteger(value.priority) || value.priority < 0)) ||
          (value.headroom !== undefined && (typeof value.headroom !== "number" || !Number.isFinite(value.headroom) || value.headroom < 0)) ||
          (value.tier !== undefined && !isTier(value.tier)) ||
          (value.cost_tier !== undefined && !COST_TIERS.includes(value.cost_tier))) {
        throw new Error("Invalid lane declaration in HEIMDALL_LANES_JSON");
      }
      const models = parseJsonLaneModels(value.models);
      if (models === null) {
        throw new Error("Invalid models in HEIMDALL_LANES_JSON: expected an array of model ids or { id, tier } objects");
      }
      const { lane_id, provider, credential_ref, model, priority, headroom, cost_tier, tier } = value;
      const lane: LaneDeclaration = { ...parseRunnerPolicy(value), lane_id, provider, credential_ref, model, priority, headroom, cost_tier, tier, ...(models.length > 0 ? { models } : {}) };
      const index = declarations.findIndex((entry) => entry.lane_id === lane_id);
      if (index < 0) declarations.push(lane);
      else declarations[index] = lane;
    }
  }
  return declarations;
}

export interface LaneRegistryOptions {
  policies?: Record<string, LaneRunnerPolicy>;
  /** Injected clock (epoch ms) for the credential retry backoff. Defaults to Date.now. */
  nowMs?: () => number;
}

export class LaneRegistry {
  private readonly lanes: Lane[];
  readonly policies: Record<string, LaneRunnerPolicy>;
  private readonly nowMs: () => number;
  private readonly retryState = new Map<string, { attempts: number; nextAttemptAtMs: number }>();

  constructor(
    declarations: LaneDeclaration[],
    private readonly credentialSource: CredentialSource,
    options: LaneRegistryOptions = {},
  ) {
    this.nowMs = options.nowMs ?? Date.now;
    this.policies = { ...options.policies };
    this.lanes = [];
    for (const declaration of declarations) this.register(declaration);
  }

  register(declaration: LaneDeclaration): void {
    const configured = this.policies[declaration.lane_id] ?? {};
    this.policies[declaration.lane_id] = { ...configured,
      ...(declaration.personal !== undefined ? { personal: declaration.personal } : {}),
      ...(declaration.failover !== undefined ? { failover: declaration.failover } : {}) };
    const lane: Lane = {
      ...declaration,
      model: declaration.model ?? declaration.provider,
      headroom: declaration.headroom ?? DEFAULT_HEADROOM,
      cost_tier: declaration.cost_tier ?? DEFAULT_COST_TIER,
      models: declaration.models ?? [],
      credential: null,
      credential_state: "unconfigured",
      credential_detail: null,
    };
    if (lane.source !== "multica") this.applyResolution(lane);
    if (lane.multica_runtime_id) {
      for (const existing of this.lanes) {
        if (existing.multica_runtime_id === lane.multica_runtime_id) {
          existing.runtime_shared = lane.runtime_shared = true;
        }
      }
    }
    this.lanes.push(lane);
  }

  list(): Lane[] {
    return this.lanes;
  }

  get(laneId: string): Lane | null {
    return this.lanes.find((lane) => lane.lane_id === laneId) ?? null;
  }

  /**
   * PANT-932: re-resolve a credential_unavailable lane's credential, updating
   * the Lane object IN PLACE (schedulers, pipelines and rotation views hold
   * references to it). Throttled by an exponential backoff per lane, so a
   * probe tick every few seconds doesn't turn into a blocking curl every few
   * seconds. No-op for resolved and unconfigured lanes. Returns true when the
   * lane now holds a credential.
   */
  retryCredential(laneId: string): boolean {
    const lane = this.get(laneId);
    if (!lane) return false;
    if (lane.credential_state !== "credential_unavailable") return lane.credential !== null;
    const retry = this.retryState.get(laneId);
    if (retry && this.nowMs() < retry.nextAttemptAtMs) return false;
    if (this.applyResolution(lane) === "resolved") {
      console.log(`[lane-registry] credential for lane ${lane.lane_id} resolved after credential source recovered.`);
    }
    return lane.credential !== null;
  }

  private applyResolution(lane: Lane): CredentialState {
    const resolution = resolveCredential(this.credentialSource, lane.credential_ref);
    switch (resolution.state) {
      case "resolved":
        lane.credential = resolution.value;
        lane.credential_state = "resolved";
        lane.credential_detail = null;
        this.retryState.delete(lane.lane_id);
        return lane.credential_state;
      case "unconfigured":
        lane.credential = null;
        lane.credential_state = "unconfigured";
        lane.credential_detail = null;
        this.retryState.delete(lane.lane_id);
        return lane.credential_state;
      case "unavailable": {
        lane.credential = null;
        lane.credential_state = "credential_unavailable";
        lane.credential_detail = resolution.detail;
        const attempts = (this.retryState.get(lane.lane_id)?.attempts ?? 0) + 1;
        const delayMs = Math.min(CREDENTIAL_RETRY_MAX_MS, CREDENTIAL_RETRY_BASE_MS * 2 ** (attempts - 1));
        this.retryState.set(lane.lane_id, { attempts, nextAttemptAtMs: this.nowMs() + delayMs });
        return lane.credential_state;
      }
    }
  }
}
