// MCP surface for the LaneRouterContract (REQ-05) — Pantheon-mode interface.
// Calls the same shared getLaneStatuses()/setLaneOverride()/setLaneResetAt()/
// addLane() core functions as http-server.ts and cli.ts; no duplicated
// query or validation logic. Synchronous request/response per tool call,
// per the LaneRouterContract's binding contract (never fire-and-forget) —
// see .pHive/planning/architecture.md.
//
// hdl-mcp-lane-tools: extends the original heimdall.lanes.list tool with
// heimdall.lanes.override, heimdall.lanes.setResetAt, and heimdall.lanes.add
// — the last piece of docs/decisions/DEC-hdl-reason-aware-recovery.md item 3
// ("expose the same capability as tools for agents to exercise/test through
// Heimdall"). Validation failures (unknown lane, invalid state, etc.) return
// structured {ok: false, error, ...} text content, matching
// heimdall.lanes.list's existing never-throws-on-empty-data philosophy and
// REQ-07's down/unconfigured-is-data-not-exception pattern. Only a
// genuinely unknown TOOL NAME throws (unchanged from the original
// single-tool behavior).
//
// Tool logic (listLaneToolsDescriptor/call*Tool) is factored out from the
// SDK's Server/transport wiring specifically so it's unit-testable without
// spinning up a stdio transport.
//
// NOTE: @modelcontextprotocol/sdk pulls in @hono/node-server (used for its
// HTTP/SSE transports, which this file does not use — only the stdio
// transport below). `npm audit` currently flags a moderate Windows-only
// path-traversal advisory in that transitive dependency; since we never
// exercise Hono's static-file serving, this doesn't affect Heimdall's
// runtime behavior. Revisit if the SDK bumps its own dependency.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  buildLaneRegistry,
  getLaneStatuses,
  setLaneOverride,
  setLaneResetAt,
  addLane,
  setRoutingStrategy,
  type AddLaneInput,
} from "./http-server.js";
import {
  getActiveRoutingStrategyName, getModelSwapsReport, getRoutingStrategyNames, getScoredRoute, reportRouteOutcome, parseTaskType,
  parseAttempt, parseCandidateLanes, parsePriority, parseQueuedSince, parseTierPin, PRIORITIES,
} from "../core/route-selector.js";
import { TIERS } from "../core/routing/class-policy.js";
import { COMPLEXITIES, parseComplexity } from "../core/routing/complexity.js";
import { refreshModelCatalog, getModelCatalog, setModelEnabled } from "../core/model-catalog.js";
import { getModelRole, getModelRoles, installModelRoles } from "../core/model-roles.js";
import { listLaneModels, setLaneModelEnabled } from "../core/lane-models.js";
import { getMaxUsageReport, setMaxUsage } from "../core/max-usage.js";
import { DEFAULT_STATUS_SWAPS, getStatusView } from "../core/status-view.js";
import { StateStore, resolveDefaultDbPath } from "../core/state-store.js";
import type { LaneRegistry } from "../core/lane-registry.js";
import type { JsonValue } from "../core/routing/route-ledger.js";

import { setLaneTier } from "../core/lane-tier.js";
export const LANES_SET_TIER_TOOL_NAME = "heimdall.lanes.setTier";
export const LANES_LIST_TOOL_NAME = "heimdall.lanes.list";
export const LANES_OVERRIDE_TOOL_NAME = "heimdall.lanes.override";
export const LANES_SET_RESET_AT_TOOL_NAME = "heimdall.lanes.setResetAt";
export const LANES_ADD_TOOL_NAME = "heimdall.lanes.add";
export const LANES_MODELS_LIST_TOOL_NAME = "heimdall.lanes.models.list";
export const LANES_MODELS_SET_ENABLED_TOOL_NAME = "heimdall.lanes.models.setEnabled";
export const ROUTING_STRATEGY_GET_TOOL_NAME = "heimdall.routingStrategy.get";
export const ROUTING_STRATEGY_SET_TOOL_NAME = "heimdall.routingStrategy.set";
export const MODELS_LIST_TOOL_NAME = "heimdall.models.list";
export const MODELS_REFRESH_TOOL_NAME = "heimdall.models.refresh";
export const MODELS_SET_ENABLED_TOOL_NAME = "heimdall.models.setEnabled";
export const ROUTE_SELECTION_TOOL_NAME = "route_selection";
export const ROUTE_REPORT_OUTCOME_TOOL_NAME = "heimdall.route.reportOutcome";
export const ROUTE_MODEL_SWAPS_TOOL_NAME = "heimdall.route.modelSwaps";
export const LANES_MAX_USAGE_GET_TOOL_NAME = "heimdall.lanes.maxUsage.get";
export const STATUS_TOOL_NAME = "heimdall.status";
export const LANES_MAX_USAGE_SET_TOOL_NAME = "heimdall.lanes.maxUsage.set";
export const MODEL_ROLES_LIST_TOOL_NAME = "heimdall.modelRoles.list";
export const MODEL_ROLES_GET_TOOL_NAME = "heimdall.modelRoles.get";
export const BAKEOFF_STATUS_TOOL_NAME = "heimdall.bakeoff.status";

const DEFAULT_ENV_FILE_PATH = ".env";

export function listLaneToolsDescriptor() {
  return [
    {
      name: LANES_SET_TIER_TOOL_NAME,
      description: "Set lane tier metadata; null clears the persisted override. Does not change routing.",
      inputSchema: {
        type: "object" as const,
        properties: {
          lane_id: { type: "string" as const },
          tier: { type: ["string", "null"], enum: ["premium", "standard", "economy", null] },
        },
        required: ["lane_id", "tier"],
      },
    },
    {
      name: LANES_LIST_TOOL_NAME,
      description:
        "List current lane availability (up/down/out_of_credit/degraded) and why/when for unhealthy ones.",
      inputSchema: { type: "object" as const, properties: {} },
    },
    {
      name: LANES_OVERRIDE_TOOL_NAME,
      description:
        "Manually enable, disable, or return a lane to automatic (auto) status-driven routing. Routes through the same top-level actuation decision automatic sensing already uses — not a separate mechanism.",
      inputSchema: {
        type: "object" as const,
        properties: {
          lane_id: { type: "string" as const, description: "The lane to set the override on." },
          state: {
            type: "string" as const,
            enum: ["enabled", "disabled", "auto"],
            description: "'auto' clears the override, returning to sensed-status-driven routing.",
          },
          until: { type: "string" as const, description: "Optional future ISO-8601 expiry with timezone; reverts to Auto." },
          reason: {
            type: "string" as const,
            description: "Optional free-text note for why this lane is overridden. Ignored (never persisted) when state is 'auto'.",
          },
        },
        required: ["lane_id", "state"],
      },
    },
    {
      name: LANES_SET_RESET_AT_TOOL_NAME,
      description:
        "Manually set (or clear, with null) a lane's expected recovery time. Wins over the automatically-sensed reset_at when the scheduler decides when to check the lane again.",
      inputSchema: {
        type: "object" as const,
        properties: {
          lane_id: { type: "string" as const, description: "The lane to set the manual reset_at on." },
          reset_at: {
            type: "string" as const,
            description: "An ISO-8601 timestamp in the future, or null to clear a previously-set manual reset_at.",
            nullable: true,
          },
        },
        required: ["lane_id", "reset_at"],
      },
    },
    {
      name: LANES_ADD_TOOL_NAME,
      description:
        "Declare a new lane, persisting it in the state DB. Does NOT restart the process — the new lane is inert until Heimdall is restarted (the response names the exact restart command).",
      inputSchema: {
        type: "object" as const,
        properties: {
          lane_id: { type: "string" as const },
          provider: { type: "string" as const },
          model: { type: "string" as const },
          token: { type: "string" as const, description: "The lane's credential — stored locally in the state DB, never returned by any Heimdall API." },
        },
        required: ["lane_id", "provider", "model", "token"],
      },
    },
    {
      name: LANES_MODELS_LIST_TOOL_NAME,
      description:
        "List the models one lane serves, each with enabled (operator toggle), available (false while a limit that blocks it is exhausted, with blocked_by and available_at), usable, and the configured tier.",
      inputSchema: {
        type: "object" as const,
        properties: { lane_id: { type: "string" as const } },
        required: ["lane_id"],
      },
    },
    {
      name: LANES_MODELS_SET_ENABLED_TOOL_NAME,
      description:
        "Turn one model inside a lane off (enabled: false) or back on (enabled: true), or return it to auto (enabled: null). Optional until: the toggle expires then and the model returns to auto. Persists across restarts. Reports only; it does not dispatch work.",
      inputSchema: {
        type: "object" as const,
        properties: {
          lane_id: { type: "string" as const },
          model_id: { type: "string" as const, description: "A model id the lane serves, e.g. claude-fable-5-2." },
          enabled: { type: ["boolean", "null"] as const, description: "true = on, false = off, null = back to auto." },
          until: { type: "string" as const, description: "Optional future ISO-8601 expiry with timezone; reverts to auto." },
          reason: { type: "string" as const, description: "Optional free-text note for why." },
        },
        required: ["lane_id", "model_id", "enabled"],
      },
    },
    {
      name: ROUTING_STRATEGY_GET_TOOL_NAME,
      description:
        "Get the active routing strategy (priority | round-robin | off) and the full list of available strategies. There is exactly one active strategy, global across all lanes.",
      inputSchema: { type: "object" as const, properties: {} },
    },
    {
      name: ROUTING_STRATEGY_SET_TOOL_NAME,
      description:
        "Set the active routing strategy. 'off' means /available-route never picks a lane — callers fall back to GET /lanes to decide manually.",
      inputSchema: {
        type: "object" as const,
        properties: {
          strategy: { type: "string" as const, description: "One of the names returned by heimdall.routingStrategy.get's 'available' list." },
        },
        required: ["strategy"],
      },
    },
    {
      name: MODELS_LIST_TOOL_NAME,
      description:
        "List the live, per-installation model catalog — what models can actually be called right now, per provider, and whether each is enabled. Answers 'what are my available models to call' directly, instead of guessing/hardcoding a model name that may be deprecated.",
      inputSchema: {
        type: "object" as const,
        properties: {
          provider: { type: "string" as const, description: "Optional — filter to one provider (e.g. 'gemini'). Omit for the full catalog." },
        },
      },
    },
    {
      name: MODEL_ROLES_LIST_TOOL_NAME,
      description:
        "Which model runs each role (review, research, code_build, captions_judging, vision, image, tts, fast), with its challengers, from Heimdall's role table (config/model-roles.yaml, re-evaluated by the weekly bake-off). Read this instead of hardcoding a model id.",
      inputSchema: { type: "object" as const, properties: {} },
    },
    {
      name: MODEL_ROLES_GET_TOOL_NAME,
      description: "The model that currently runs one role, with its challengers and notes. Unknown role returns the list of known roles.",
      inputSchema: {
        type: "object" as const,
        properties: { role: { type: "string" as const, description: "Role name, e.g. 'review' or 'fast'." } },
        required: ["role"],
      },
    },
    {
      name: BAKEOFF_STATUS_TOOL_NAME,
      description:
        "Model bake-off state: pending triggers (new gateway model ids the recency heuristic saw, due for a bake-off within 24 h) and recent bake-off runs with their report path and summary.",
      inputSchema: { type: "object" as const, properties: {} },
    },
    {
      name: MODELS_REFRESH_TOOL_NAME,
      description:
        "Fetch each configured lane's provider's live model list and update the local catalog. Newly-seen models get a default enabled/disabled state (recency heuristic); previously-seen models' enabled state is never touched by a refresh.",
      inputSchema: { type: "object" as const, properties: {} },
    },
    {
      name: MODELS_SET_ENABLED_TOOL_NAME,
      description:
        "Enable or disable one model for a provider. Overrides the recency-heuristic default; survives future refreshes.",
      inputSchema: {
        type: "object" as const,
        properties: {
          provider: { type: "string" as const },
          model_id: { type: "string" as const },
          enabled: { type: "boolean" as const },
        },
        required: ["provider", "model_id", "enabled"],
      },
    },
    {
      name: ROUTE_SELECTION_TOOL_NAME,
      description:
        "Get a scored route recommendation for a task — weighted candidate scoring, deterministic A/B experiment arm, generated rationale, and a decision ledger entry. Always uses the 'scored' strategy regardless of the globally active routing strategy (the same contract as POST /route).",
      inputSchema: {
        type: "object" as const,
        properties: {
          task_id: { type: "string" as const, description: "Caller-supplied identifier — also the deterministic key for experiment-arm assignment." },
          task_type: { type: "string" as const, enum: ["planning", "build", "review"] },
          estimated_cost: { type: "number" as const },
          work_class: {
            type: "string" as const,
            description:
              "Work class to judge levels under (e.g. release, code); defaults to task_type. Build, review, release and code work never route below premium; with no premium model available the verdict is queue with resets_at.",
          },
          complexity: {
            type: "string" as const,
            enum: ["standard", "complex"],
            description:
              "Task complexity (default standard). Under the policy's complexity_routing, planning, review and complex build prefer Fable while its weekly allowance holds and is within pace; standard build routes Opus; Fable falls back to Opus, never lower.",
          },
          workspace: {
            type: "string" as const,
            description: "Workspace/board the task belongs to (e.g. pantheon, firefly-events); recorded for the weekly model-mix report (GET /reports/model-mix).",
          },
          priority: {
            type: "string" as const,
            enum: ["p0", "p1", "p2", "p3"],
            description:
              "Route contract v2 (heimdall#136): the ticket priority. Sending priority, tier_pin or candidate_lanes applies the policy's class rules: a class's capability floor is never undercut (queue with retry_after instead), and a class whose rule allows it may downgrade with downgrade_reason.",
          },
          queued_since: { type: "string" as const, description: "ISO 8601 time the caller started waiting to dispatch this work; drives downgrade_after rules." },
          attempt: { type: "integer" as const, minimum: 1, description: "The caller's dispatch attempt number (1 = first)." },
          tier_pin: {
            type: "string" as const,
            enum: ["premium", "standard", "economy"],
            description: "Route contract v2: pin the ticket to at least this tier; it queues rather than step below.",
          },
          candidate_lanes: {
            type: "array" as const,
            items: { type: "string" as const },
            description: "Route contract v2: the only lanes this request may be served by. A lane outside the list is never chosen.",
          },
        },
        required: ["task_id", "task_type"],
      },
    },
    {
      name: ROUTE_REPORT_OUTCOME_TOOL_NAME,
      description:
        "Report what actually happened with a routing decision returned by route_selection/POST /route — closes the loop the decision ledger was designed for. The weekly model bake-off (`heimdall bakeoff field`) reads outcome plus metadata.model, latency_ms, review_agreement and rerun_count per model and task type.",
      inputSchema: {
        type: "object" as const,
        properties: {
          decision_id: { type: "string" as const, description: "The decision_id returned by route_selection." },
          outcome: {
            type: "string" as const,
            description: "Outcome label. The bake-off counts pass/success/ok/merged/approved as a pass and fail/failure/error/rejected/reverted/timeout as a fail.",
          },
          actual_cost: { type: "number" as const },
          dispatched_lane: { type: "string" as const, description: "Lane that ran the work; only an exact match to the chosen lane feeds passive health." },
          agent: { type: "string" as const },
          pass: { type: "string" as const, description: "Dispatch pass, e.g. build or review." },
          metadata: {
            type: "object" as const,
            description:
              "Optional facts about the run: model (the model id that actually answered), latency_ms (number), review_agreement (boolean: did review agree with the result), rerun_count (number), role. Prompt/content keys are dropped.",
          },
        },
        required: ["decision_id"],
      },
    },
    {
      name: ROUTE_MODEL_SWAPS_TOOL_NAME,
      description:
        "Show model swaps: lanes currently routing another premium model because their preferred one hit a limit (or was turned off), and the recent swap / swap-back log with the limit that caused each.",
      inputSchema: {
        type: "object" as const,
        properties: {
          limit: { type: "number" as const, description: "How many recent events to return (1-500, default 50)." },
        },
      },
    },
    {
      name: STATUS_TOOL_NAME,
      description:
        "Read-only status view: per account lane each limit (type, state, percent, reset time), its models (enabled, available, level), the max-usage mode with expiry, the last model swaps, and open premium-unavailable alerts with their choices. Numbers the provider did not report read \"unknown\".",
      inputSchema: {
        type: "object" as const,
        properties: {
          swaps: { type: "number" as const, description: "How many recent swaps to include (1-500, default 10)." },
        },
      },
    },
    {
      name: LANES_MAX_USAGE_GET_TOOL_NAME,
      description:
        "Show max-usage mode per account lane: whether it is on, until when, whether routing acts on it, and the account's paid switches (credits, spend_cap) as observed. Omit lane_id for every lane.",
      inputSchema: {
        type: "object" as const,
        properties: { lane_id: { type: "string" as const } },
      },
    },
    {
      name: LANES_MAX_USAGE_SET_TOOL_NAME,
      description:
        "Turn max-usage mode on for one account lane until an expiry (enabled: true, until required), or off (enabled: false). While on, the lane works through every premium model it serves in preference order as each limit is reached, and takes work ahead of other lanes, then routing queues. Never below premium for code work. It never turns on paid credits or raises a spend cap; those stay human switches. Persists across restarts.",
      inputSchema: {
        type: "object" as const,
        properties: {
          lane_id: { type: "string" as const },
          enabled: { type: "boolean" as const, description: "true = on (needs until), false = off." },
          until: { type: "string" as const, description: "Required when turning on: future ISO-8601 expiry with timezone, within max_usage.max_hours." },
          reason: { type: "string" as const, description: "Optional free-text note for why." },
        },
        required: ["lane_id", "enabled"],
      },
    },
  ];
}

function textResult(payload: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(payload) }] };
}

export function callLanesListTool(registry: LaneRegistry, store: StateStore) {
  return textResult(getLaneStatuses(registry, store));
}

export function callLaneSetTierTool(registry: LaneRegistry, store: StateStore, args: unknown) {
  const input = (args ?? {}) as { lane_id?: unknown; tier?: unknown };
  return textResult(setLaneTier(registry, store, typeof input.lane_id === "string" ? input.lane_id : "", input.tier));
}

export function callLaneOverrideTool(registry: LaneRegistry, store: StateStore, args: unknown) {
  const input = (args ?? {}) as { lane_id?: unknown; state?: unknown; reason?: unknown; until?: unknown };
  const laneId = typeof input.lane_id === "string" ? input.lane_id : "";
  return textResult(setLaneOverride(registry, store, laneId, input.state, input.reason, input.until));
}

export function callLaneSetResetAtTool(registry: LaneRegistry, store: StateStore, args: unknown) {
  const input = (args ?? {}) as { lane_id?: unknown; reset_at?: unknown };
  const laneId = typeof input.lane_id === "string" ? input.lane_id : "";
  return textResult(setLaneResetAt(registry, store, laneId, input.reset_at ?? null));
}

export function callAddLaneTool(registry: LaneRegistry, store: StateStore, args: unknown) {
  return textResult(addLane(registry, store, (args ?? {}) as AddLaneInput));
}

export function callLaneModelsListTool(registry: LaneRegistry, store: StateStore, args: unknown) {
  const input = (args ?? {}) as { lane_id?: unknown };
  return textResult(listLaneModels(registry, store, typeof input.lane_id === "string" ? input.lane_id : ""));
}

export function callLaneModelsSetEnabledTool(registry: LaneRegistry, store: StateStore, args: unknown) {
  const input = (args ?? {}) as { lane_id?: unknown; model_id?: unknown; enabled?: unknown; reason?: unknown; until?: unknown };
  const laneId = typeof input.lane_id === "string" ? input.lane_id : "";
  const modelId = typeof input.model_id === "string" ? input.model_id : "";
  // An omitted `enabled` is a malformed call, not "back to auto".
  const enabled = input.enabled === undefined ? "missing" : input.enabled;
  return textResult(setLaneModelEnabled(registry, store, laneId, modelId, enabled, input.reason, input.until));
}

export function callRoutingStrategyGetTool(store: StateStore) {
  return textResult({
    active: getActiveRoutingStrategyName(store),
    available: getRoutingStrategyNames(),
  });
}

export function callRoutingStrategySetTool(store: StateStore, args: unknown) {
  const input = (args ?? {}) as { strategy?: unknown };
  const result = setRoutingStrategy(store, input.strategy);
  const { ok: _ok, ...wire } = result;
  return textResult(wire);
}

export function callModelsListTool(store: StateStore, args: unknown) {
  const input = (args ?? {}) as { provider?: unknown };
  const provider = typeof input.provider === "string" ? input.provider : undefined;
  return textResult(getModelCatalog(store, provider));
}

export function callModelRolesGetTool(store: StateStore, args: unknown) {
  const input = (args ?? {}) as { role?: unknown };
  const result = getModelRole(store, typeof input.role === "string" ? input.role : "");
  return textResult(result.ok ? result.role : { error: result.error, known: result.known });
}

export function callModelsRefreshTool(store: StateStore, registry: LaneRegistry, fetchImpl?: typeof fetch) {
  return refreshModelCatalog(store, registry, fetchImpl).then((result) => textResult(result));
}

export function callModelsSetEnabledTool(store: StateStore, args: unknown) {
  const input = (args ?? {}) as { provider?: unknown; model_id?: unknown; enabled?: unknown };
  const provider = typeof input.provider === "string" ? input.provider : "";
  const modelId = typeof input.model_id === "string" ? input.model_id : "";
  const enabled = input.enabled === true;
  const result = setModelEnabled(store, provider, modelId, enabled);
  const { ok: _ok, ...wire } = result;
  return textResult(wire);
}

export function callRouteSelectionTool(registry: LaneRegistry, store: StateStore, args: unknown) {
  const input = (args ?? {}) as {
    task_id?: unknown; task_type?: unknown; estimated_cost?: unknown; work_class?: unknown; complexity?: unknown; workspace?: unknown;
    priority?: unknown; queued_since?: unknown; attempt?: unknown; tier_pin?: unknown; candidate_lanes?: unknown;
  };
  const taskId = typeof input.task_id === "string" ? input.task_id : "";
  const taskType = parseTaskType(typeof input.task_type === "string" ? input.task_type : null);
  if (!taskId || !taskType) {
    return textResult({ ok: false, error: "invalid_request", required: ["task_id", "task_type"], allowed_task_types: ["planning", "build", "review"] });
  }
  const estimatedCost = typeof input.estimated_cost === "number" ? input.estimated_cost : undefined;
  const workClass = typeof input.work_class === "string" && input.work_class.trim() !== "" ? input.work_class.trim() : undefined;
  const complexity = parseComplexity(input.complexity);
  if (complexity === null) return textResult({ ok: false, error: "invalid_complexity", allowed_complexities: COMPLEXITIES });
  const workspace = typeof input.workspace === "string" ? input.workspace : undefined;
  // heimdall#136: route contract v2 fields, parsed the same way POST /route parses them.
  const priority = parsePriority(input.priority);
  if (priority === null) return textResult({ ok: false, error: "invalid_priority", allowed_priorities: PRIORITIES });
  const queuedSince = parseQueuedSince(input.queued_since);
  if (queuedSince === null) return textResult({ ok: false, error: "invalid_queued_since", message: "queued_since must be an ISO 8601 timestamp" });
  const attempt = parseAttempt(input.attempt);
  if (attempt === null) return textResult({ ok: false, error: "invalid_attempt", message: "attempt must be a positive integer" });
  const tierPin = parseTierPin(input.tier_pin);
  if (tierPin === null) return textResult({ ok: false, error: "invalid_tier_pin", allowed_tiers: TIERS });
  const candidateLanes = parseCandidateLanes(input.candidate_lanes);
  if (candidateLanes === null) return textResult({ ok: false, error: "invalid_candidate_lanes", message: "candidate_lanes must be a non-empty array of lane ids" });
  return textResult(
    getScoredRoute(
      {
        task_id: taskId, task_type: taskType, estimated_cost: estimatedCost, work_class: workClass, complexity, workspace,
        ...(priority !== undefined ? { priority } : {}),
        ...(queuedSince !== undefined ? { queued_since: queuedSince } : {}),
        ...(attempt !== undefined ? { attempt } : {}),
        ...(tierPin !== undefined ? { tier_pin: tierPin } : {}),
        ...(candidateLanes !== undefined ? { candidate_lanes: candidateLanes } : {}),
      },
      registry,
      store,
    ),
  );
}

export function callRouteModelSwapsTool(store: StateStore, args: unknown) {
  const input = (args ?? {}) as { limit?: unknown };
  const limit = input.limit === undefined ? 50 : input.limit;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 500) {
    return textResult({ ok: false, error: "invalid_limit", message: "limit must be an integer from 1 to 500" });
  }
  return textResult(getModelSwapsReport(store, limit));
}

export function callStatusTool(registry: LaneRegistry, store: StateStore, args: unknown) {
  const input = (args ?? {}) as { swaps?: unknown };
  const swaps = input.swaps === undefined ? DEFAULT_STATUS_SWAPS : input.swaps;
  if (typeof swaps !== "number" || !Number.isInteger(swaps) || swaps < 1 || swaps > 500) {
    return textResult({ ok: false, error: "invalid_swaps", message: "swaps must be an integer from 1 to 500" });
  }
  return textResult(getStatusView(registry, store, { swaps }));
}

export function callMaxUsageGetTool(registry: LaneRegistry, store: StateStore, args: unknown) {
  const input = (args ?? {}) as { lane_id?: unknown };
  return textResult(getMaxUsageReport(registry, store, typeof input.lane_id === "string" ? input.lane_id : undefined));
}

export function callMaxUsageSetTool(registry: LaneRegistry, store: StateStore, args: unknown) {
  const { lane_id: laneId, ...rest } = (args ?? {}) as Record<string, unknown>;
  return textResult(setMaxUsage(registry, store, typeof laneId === "string" ? laneId : "", rest));
}

export function callRouteReportOutcomeTool(args: unknown) {
  const input = (args ?? {}) as { decision_id?: unknown; outcome?: unknown; actual_cost?: unknown; dispatched_lane?: unknown; agent?: unknown; pass?: unknown; metadata?: unknown };
  const decisionId = typeof input.decision_id === "string" ? input.decision_id : "";
  if (!decisionId) {
    return textResult({ ok: false, error: "invalid_request", required: ["decision_id"] });
  }
  const outcome = typeof input.outcome === "string" ? input.outcome : undefined;
  const actualCost = typeof input.actual_cost === "number" ? input.actual_cost : undefined;
  const dispatchedLane = typeof input.dispatched_lane === "string" ? input.dispatched_lane : undefined;
  const agent = typeof input.agent === "string" ? input.agent : undefined;
  const pass = typeof input.pass === "string" ? input.pass : undefined;
  // PANT-1567: metadata was dropped here, so MCP callers could never report model/latency/agreement.
  const metadata =
    typeof input.metadata === "object" && input.metadata !== null && !Array.isArray(input.metadata)
      ? (input.metadata as Record<string, JsonValue>)
      : undefined;
  return textResult(reportRouteOutcome({ decisionId, outcome, actualCost, metadata, dispatchedLane, agent, pass }));
}

/**
 * Builds the tool-name -> handler dispatch table. Exported separately from
 * createMcpServer so the dispatch behavior (in particular: throws for a
 * genuinely unknown tool name, never throws for a known tool's validation
 * failure) is directly unit-testable without spinning up the SDK's Server/
 * transport machinery.
 */
type ToolResult = ReturnType<typeof callLanesListTool>;

export function buildToolDispatch(
  registry: LaneRegistry,
  store: StateStore,
  _envFilePath: string = DEFAULT_ENV_FILE_PATH,
  fetchImpl?: typeof fetch,
): Record<string, (args: unknown) => ToolResult | Promise<ToolResult>> {
  return {
    [LANES_SET_TIER_TOOL_NAME]: (args) => callLaneSetTierTool(registry, store, args),
    [LANES_LIST_TOOL_NAME]: () => callLanesListTool(registry, store),
    [LANES_OVERRIDE_TOOL_NAME]: (args) => callLaneOverrideTool(registry, store, args),
    [LANES_SET_RESET_AT_TOOL_NAME]: (args) => callLaneSetResetAtTool(registry, store, args),
    [LANES_ADD_TOOL_NAME]: (args) => callAddLaneTool(registry, store, args),
    [LANES_MODELS_LIST_TOOL_NAME]: (args) => callLaneModelsListTool(registry, store, args),
    [LANES_MODELS_SET_ENABLED_TOOL_NAME]: (args) => callLaneModelsSetEnabledTool(registry, store, args),
    [ROUTING_STRATEGY_GET_TOOL_NAME]: () => callRoutingStrategyGetTool(store),
    [ROUTING_STRATEGY_SET_TOOL_NAME]: (args) => callRoutingStrategySetTool(store, args),
    [MODELS_LIST_TOOL_NAME]: (args) => callModelsListTool(store, args),
    [MODELS_REFRESH_TOOL_NAME]: () => callModelsRefreshTool(store, registry, fetchImpl),
    [MODELS_SET_ENABLED_TOOL_NAME]: (args) => callModelsSetEnabledTool(store, args),
    [MODEL_ROLES_LIST_TOOL_NAME]: () => textResult({ roles: getModelRoles(store) }),
    [MODEL_ROLES_GET_TOOL_NAME]: (args) => callModelRolesGetTool(store, args),
    [BAKEOFF_STATUS_TOOL_NAME]: () => textResult({ triggers: store.getBakeoffTriggers(), runs: store.getBakeoffRuns() }),
    [ROUTE_SELECTION_TOOL_NAME]: (args) => callRouteSelectionTool(registry, store, args),
    [ROUTE_REPORT_OUTCOME_TOOL_NAME]: (args) => callRouteReportOutcomeTool(args),
    [ROUTE_MODEL_SWAPS_TOOL_NAME]: (args) => callRouteModelSwapsTool(store, args),
    [LANES_MAX_USAGE_GET_TOOL_NAME]: (args) => callMaxUsageGetTool(registry, store, args),
    [STATUS_TOOL_NAME]: (args) => callStatusTool(registry, store, args),
    [LANES_MAX_USAGE_SET_TOOL_NAME]: (args) => callMaxUsageSetTool(registry, store, args),
  };
}

/** Looks up and invokes a tool by name against a dispatch table. Throws ONLY for a name with no matching handler — every known tool's own validation failures are returned as structured content instead (see call*Tool above). */
export function dispatchToolCall(
  dispatch: ReturnType<typeof buildToolDispatch>,
  toolName: string,
  args: unknown,
): ToolResult | Promise<ToolResult> {
  const handler = dispatch[toolName];
  if (!handler) {
    throw new Error(`Unknown tool: ${toolName}`);
  }
  return handler(args);
}

export function createMcpServer(
  registry: LaneRegistry,
  store: StateStore,
  envFilePath: string = DEFAULT_ENV_FILE_PATH,
  fetchImpl?: typeof fetch,
): Server {
  const server = new Server(
    { name: "heimdall", version: "0.1.0" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: listLaneToolsDescriptor(),
  }));

  const dispatch = buildToolDispatch(registry, store, envFilePath, fetchImpl);
  server.setRequestHandler(CallToolRequestSchema, async (request) =>
    dispatchToolCall(dispatch, request.params.name, request.params.arguments),
  );

  return server;
}

const isMainModule =
  process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`;

if (isMainModule) {
  const store = new StateStore(resolveDefaultDbPath());
  const registry = buildLaneRegistry(process.env, store);
  installModelRoles(store); // PANT-1567: the role table, readable via heimdall.modelRoles.*
  const server = createMcpServer(registry, store);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
