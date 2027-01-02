import { subscription } from "./lending.js";
// PANT-2954 (heimdall#141): failover binding for Multica agents.
//
// Each agent names a preferred lane plus ordered fallbacks. This module
// works out which of those lanes the agent should be on right now, and the
// env that puts it there (e.g. CLAUDE_CONFIG_DIR for a Claude lane). When the
// preferred lane recovers, the plan points back at it by itself: the plan is
// recomputed from lane state on every read, so swap-back needs no extra
// state.
//
// Heimdall only reports the plan (DEC-hdl-multica-disable-contract): the
// actuator that applies it with PUT /api/agents/{id}/env is Pantheon
// core-api's. Heimdall never writes to Multica.
//
// PANT-4999: the lane pick is chooseLane (lane-choice.ts) and the env comes
// from a LaneActuator; MulticaAgentActuator is the default, so another host
// can pass its own.
//
// The capability floor: a fallback must be at least the agent's min_level
// (premium by default), resolved from config exactly as routing does
// (levels.ts). A fallback whose level nothing binds is never assumed
// premium, so it's ineligible. The preferred lane is the operator's own
// choice for the agent and is exempt.
//
// Config: HEIMDALL_AGENT_FAILOVER_JSON, or a file at
// HEIMDALL_AGENT_FAILOVER_PATH, shaped
//   { "lane_env": { "<lane_id>": { "CLAUDE_CONFIG_DIR": "/path/to/claude-sub" } },
//     "agents": [ { "agent_id": "...", "name": "...", "lanes": ["<preferred>", "<fallback>", ...],
//                   "min_level": "premium" } ] }
// lane_env is surfaced over HTTP, so it may hold paths and names only. A key
// that looks like a credential is rejected.

import { readFileSync } from "node:fs";
import type { LaneRegistry, Lane } from "./lane-registry.js";
import type { StateStore } from "./state-store.js";
import type { LaneStatusValue } from "./status-model.js";
import { isLevel, LEVELS, resolveLevel, type Level, type LevelPolicy } from "./routing/levels.js";
import { chooseLane } from "./lane-choice.js";
import type { LaneActuator } from "./actuation/lane-actuator.js";
import { MulticaAgentActuator } from "./actuation/multica-agent-actuator.js";

export interface AgentFailoverAgent {
  agent_id: string;
  name: string | null;
  /** Preferred lane first, then fallbacks in order. */
  lanes: string[];
  /** The lowest level a fallback may be. */
  min_level: Level;
}

export interface AgentFailoverConfig {
  lane_env: Record<string, Record<string, string>>;
  agents: AgentFailoverAgent[];
}

export class AgentFailoverConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentFailoverConfigError";
  }
}

const SECRET_KEY_RE = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseAgentFailoverConfig(raw: unknown): AgentFailoverConfig {
  if (!isRecord(raw)) throw new AgentFailoverConfigError("agent failover config must be an object { lane_env, agents }");
  const laneEnv: Record<string, Record<string, string>> = {};
  if (raw.lane_env !== undefined) {
    if (!isRecord(raw.lane_env)) throw new AgentFailoverConfigError(`"lane_env" must map lane ids to env objects`);
    for (const [laneId, env] of Object.entries(raw.lane_env)) {
      if (!isRecord(env)) throw new AgentFailoverConfigError(`"lane_env.${laneId}" must be an object of env vars`);
      const entries: Record<string, string> = {};
      for (const [key, value] of Object.entries(env)) {
        if (typeof value !== "string") throw new AgentFailoverConfigError(`"lane_env.${laneId}.${key}" must be a string`);
        if (SECRET_KEY_RE.test(key)) {
          throw new AgentFailoverConfigError(`"lane_env.${laneId}.${key}" looks like a credential; lane_env is served over HTTP and may hold paths and names only`);
        }
        entries[key] = value;
      }
      laneEnv[laneId] = entries;
    }
  }
  if (!Array.isArray(raw.agents)) throw new AgentFailoverConfigError(`"agents" must be an array`);
  const seen = new Set<string>();
  const agents = raw.agents.map((entry, index): AgentFailoverAgent => {
    const field = `agents.${index}`;
    if (!isRecord(entry)) throw new AgentFailoverConfigError(`"${field}" must be an object`);
    if (typeof entry.agent_id !== "string" || entry.agent_id.trim() === "") {
      throw new AgentFailoverConfigError(`"${field}.agent_id" must be a non-empty string`);
    }
    if (seen.has(entry.agent_id)) throw new AgentFailoverConfigError(`"${field}.agent_id" ${entry.agent_id} is listed twice`);
    seen.add(entry.agent_id);
    if (!Array.isArray(entry.lanes) || entry.lanes.length === 0 || !entry.lanes.every((lane) => typeof lane === "string" && lane !== "")) {
      throw new AgentFailoverConfigError(`"${field}.lanes" must be a non-empty list of lane ids, preferred first`);
    }
    for (const laneId of entry.lanes as string[]) {
      if (!laneEnv[laneId]) throw new AgentFailoverConfigError(`"${field}.lanes" names ${laneId}, which has no lane_env entry to swap to`);
    }
    if (entry.min_level !== undefined && !isLevel(entry.min_level)) {
      throw new AgentFailoverConfigError(`"${field}.min_level" must be one of ${LEVELS.join(", ")}`);
    }
    if (entry.name !== undefined && entry.name !== null && typeof entry.name !== "string") {
      throw new AgentFailoverConfigError(`"${field}.name" must be a string`);
    }
    return {
      agent_id: entry.agent_id,
      name: typeof entry.name === "string" ? entry.name : null,
      lanes: [...new Set(entry.lanes as string[])],
      min_level: (entry.min_level as Level | undefined) ?? "premium",
    };
  });
  return { lane_env: laneEnv, agents };
}

/** The configured failover bindings; null when none are configured. Throws AgentFailoverConfigError on bad config. */
export function loadAgentFailoverConfig(env: NodeJS.ProcessEnv = process.env): AgentFailoverConfig | null {
  let text: string | null = null;
  if (env.HEIMDALL_AGENT_FAILOVER_JSON?.trim()) {
    text = env.HEIMDALL_AGENT_FAILOVER_JSON;
  } else if (env.HEIMDALL_AGENT_FAILOVER_PATH?.trim()) {
    try {
      text = readFileSync(env.HEIMDALL_AGENT_FAILOVER_PATH, "utf8");
    } catch (error) {
      throw new AgentFailoverConfigError(`cannot read HEIMDALL_AGENT_FAILOVER_PATH: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (text === null) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new AgentFailoverConfigError(`agent failover config is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  return parseAgentFailoverConfig(raw);
}

export interface FailoverCandidate {
  lane_id: string;
  role: "preferred" | "fallback";
  status: LaneStatusValue | null;
  error_code: string | null;
  level: Level | null;
  eligible: boolean;
  /** Why the lane can't take the agent; null when eligible. */
  reason: string | null;
}

export interface AgentFailoverPlan {
  agent_id: string;
  name: string | null;
  preferred_lane: string;
  /** The lane the agent should be on now. */
  assigned_lane: string;
  /** True when assigned_lane is a fallback. */
  failed_over: boolean;
  /** True when no listed lane is eligible: the agent stays on its preferred lane and nothing should be swapped. */
  held: boolean;
  reason: string;
  /** The env to set on the agent for assigned_lane. */
  env: Record<string, string>;
  candidates: FailoverCandidate[];
}

const LEVEL_RANK: Record<Level, number> = { premium: 3, standard: 2, economy: 1 };
const EMPTY_LEVEL_POLICY: LevelPolicy = { models: {}, lanes: {}, work_classes: {} };

/** The model a lane routes to: its own model, else its first declared one; "" when it names none (then only a lane binding can give it a level). */
function laneModelId(lane: Lane): string {
  if (lane.model && lane.model !== lane.provider) return lane.model;
  return lane.models?.[0]?.id ?? "";
}

function assess(
  laneId: string,
  role: FailoverCandidate["role"],
  agent: AgentFailoverAgent,
  registry: LaneRegistry,
  store: StateStore,
  levelPolicy: LevelPolicy,
): FailoverCandidate {
  const lane = registry.get(laneId);
  if (!lane) {
    return { lane_id: laneId, role, status: null, error_code: null, level: null, eligible: false, reason: "unknown lane" };
  }
  const level = resolveLevel(levelPolicy, lane, laneModelId(lane)).level;
  const current = store.hasRecordedStatus(laneId) ? store.getCurrentStatus(laneId) : null;
  const status = current?.status ?? null;
  const base = { lane_id: laneId, role, status, error_code: current?.error_code ?? null, level };
  if (subscription(lane) === "personal") {
    return { ...base, eligible: false, reason: "personal subscriptions require per-task runtime dispatch" };
  }
  const override = store.getManualOverride(laneId);
  if (override === "disabled") return { ...base, eligible: false, reason: "disabled by operator" };
  if (override !== "enabled" && status !== "up") {
    const detail = current?.error_code ? ` (${current.error_code})` : "";
    return { ...base, eligible: false, reason: status === null ? "never probed" : `lane is ${status}${detail}` };
  }
  if (role === "fallback" && (level === null || LEVEL_RANK[level] < LEVEL_RANK[agent.min_level])) {
    return {
      ...base,
      eligible: false,
      reason: level === null
        ? `no level is configured for this lane, so it can't be shown to meet the ${agent.min_level} floor`
        : `level ${level} is below the agent's ${agent.min_level} floor`,
    };
  }
  return { ...base, eligible: true, reason: null };
}

export function planAgentFailover(
  config: AgentFailoverConfig,
  registry: LaneRegistry,
  store: StateStore,
  levelPolicy: LevelPolicy | null,
  actuator: LaneActuator = new MulticaAgentActuator(config.lane_env),
): AgentFailoverPlan[] {
  const policy = levelPolicy ?? EMPTY_LEVEL_POLICY;
  return config.agents.map((agent) => {
    const [preferred] = agent.lanes;
    const candidates = agent.lanes.map((laneId, index) =>
      assess(laneId, index === 0 ? "preferred" : "fallback", agent, registry, store, policy),
    );
    const pick = chooseLane({ lanes: candidates.map((c) => ({ lane_id: c.lane_id, available: c.eligible })) }).lane_id;
    const chosen = candidates.find((candidate) => candidate.lane_id === pick);
    const preferredCandidate = candidates[0];
    if (!chosen) {
      const preferredLane = registry.get(preferred);
      return {
        agent_id: agent.agent_id,
        name: agent.name,
        preferred_lane: preferred,
        assigned_lane: preferred,
        failed_over: false,
        held: true,
        reason: "no listed lane is eligible; staying on the preferred lane",
        env: preferredLane && subscription(preferredLane) === "personal" ? {} : actuator.binding(preferred),
        candidates,
      };
    }
    const failedOver = chosen.lane_id !== preferred;
    return {
      agent_id: agent.agent_id,
      name: agent.name,
      preferred_lane: preferred,
      assigned_lane: chosen.lane_id,
      failed_over: failedOver,
      held: false,
      reason: failedOver ? `preferred lane ${preferred}: ${preferredCandidate.reason}` : "preferred lane is up",
      env: actuator.binding(chosen.lane_id),
      candidates,
    };
  });
}

/**
 * Logs each agent's lane change between successive plans, so a failover and
 * its swap-back both leave a line in the service log. The line itself is
 * the actuator's (MulticaAgentActuator by default).
 */
export class FailoverTransitionLog {
  private readonly lastAssigned = new Map<string, string>();
  private readonly actuator: LaneActuator;

  constructor(log: ((line: string) => void) | LaneActuator = (line) => console.log(line)) {
    this.actuator = typeof log === "function" ? new MulticaAgentActuator({}, log) : log;
  }

  observe(plans: AgentFailoverPlan[]): void {
    for (const plan of plans) {
      const previous = this.lastAssigned.get(plan.agent_id);
      if (previous !== undefined && previous !== plan.assigned_lane) {
        void Promise.resolve(this.actuator.apply({
          consumer_id: plan.agent_id,
          consumer_name: plan.name,
          preferred: plan.preferred_lane,
          from: previous,
          to: plan.assigned_lane,
          wait_until: null,
          reason: plan.reason,
        })).catch((error) => console.error(`agent-failover: ${this.actuator.kind} actuator failed: ${error instanceof Error ? error.message : String(error)}`));
      }
      this.lastAssigned.set(plan.agent_id, plan.assigned_lane);
    }
  }
}
