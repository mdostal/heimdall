import { RunnerPolicy, type DesiredRunnerState } from "../core/runner-policy.js";
import { loadRunnerPolicies } from "../core/runner-policy-config.js";
import { lendingStatus, observeSubscription, setLending, subscription } from "../core/lending.js";
// GET /lanes — now backed by real credential loading + SQLite state storage
// (REQ-07 + architecture.md's data model), replacing lhs-01's hardcoded
// fixture. Status values are still placeholders (down/unconfigured for every
// lane) — no real signal detection yet; that's lhs-03f.
// See .pHive/epics/lane-health-status/stories/lhs-02-credential-loading-state-storage.yaml

import { requestProbe } from "../core/probe-triggers.js";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { EnvCredentialSource, resolveCredential, type CredentialSource } from "../core/credential-source.js";
import { createMulticaHealthRefresh, MULTICA_HEALTH_INTERVAL_MS } from "../core/multica-runtime-health.js";
import { PantheonSecretCredentialSource } from "../core/pantheon-secret-credential-source.js";
import { configuredModelTiers, getLaneTier, setLaneTier, type LaneTier } from "../core/lane-tier.js";
import { DEFAULT_HEADROOM, loadLaneDeclarations, LaneRegistry, type CredentialState, type LaneCostTier, type LaneDeclaration } from "../core/lane-registry.js";
import { getLaneHeadroom, type HeadroomSource, type LaneHeadroom } from "../core/headroom.js";
import { MAX_REPORT_DAYS, parseReportDays } from "../core/routing/model-mix-report.js";
import {
  getModelMixReport,
  getModelSwapsReport,
  getRouteVerdict,
  getScoredRoute,
  reportRouteOutcome,
  parseTaskType,
  getActiveRoutingStrategyName,
  getRoutingStrategyNames,
  ROUTING_STRATEGY_SETTING_KEY,
  listRoutingDecisions,
  parseAttempt,
  parseCandidateLanes,
  parseTierPin,
  parsePriority,
  parseQueuedSince,
  parseRoutingDecisionQuery,
  PRIORITIES,
} from "../core/route-selector.js";
import { COMPLEXITIES, parseComplexity } from "../core/routing/complexity.js";
import { TIERS } from "../core/routing/class-policy.js";
import {
  BACKOFF_POLICY_SETTING_KEY,
  getBackoffPolicyNames,
  getActiveBackoffPolicyName,
  getBackoffPolicyNameForProvider,
  KNOWN_BACKOFF_OVERRIDE_PROVIDERS,
  backoffPolicyOverrideSettingKey,
  BACKOFF_PROGRESSIVE_LEVEL_CAP_SETTING_KEY,
  BACKOFF_EXPONENTIAL_MULTIPLIER_SETTING_KEY,
  BACKOFF_EXPONENTIAL_CEILING_MS_SETTING_KEY,
  getBackoffProgressiveLevelCap,
  getBackoffExponentialMultiplier,
  getBackoffExponentialCeilingMs,
  BACKOFF_NO_RESET_BASE_MS_SETTING_KEY,
  BACKOFF_NO_RESET_CAP_MS_SETTING_KEY,
  getBackoffNoResetBaseMs,
  getBackoffNoResetCapMs,
} from "../core/scheduler/backoff-policies/registry.js";
import { DEFAULT_INTERVAL_MS as BACKOFF_BASE_INTERVAL_MS } from "../core/scheduler/in-process-scheduler.js";
import { StateStore, resolveDefaultDbPath, type ManualOverride } from "../core/state-store.js";
import { LANE_STATUS_CHANGED, OPERATOR_ALERT } from "../core/lane-events.js";
import { DEFAULT_STATUS_SWAPS, getStatusView } from "../core/status-view.js";
import { Fleet, FLEET_AGENT_ROLES, type FleetAgentRole } from "../core/fleet.js";
import type { LaneStatus, LaneStatusValue } from "../core/status-model.js";
import { LANE_STATUS_VALUES } from "../core/status-model.js";
import type { LaneAgentResolver } from "../core/actuation/lane-agent-resolver.js";
import { getLaneSignal, type SignalState } from "../core/signal-state.js";
import { parseClaudeCapSignal, parseCreditExhaustion } from "../core/error-parser.js";
import { FailoverTransitionLog, loadAgentFailoverConfig, planAgentFailover, type AgentFailoverPlan } from "../core/agent-failover.js";
import { getLaneModels, listLaneModels, setLaneModelEnabled, type LaneModel } from "../core/lane-models.js";
import { getMaxUsageReport, getMaxUsageStatus, setMaxUsage, type MaxUsageStatus } from "../core/max-usage.js";
import { isModelScopedCap, limitFromClaudeCapSignal, type LaneLimit, type LimitObservation } from "../core/limits.js";
import { renderDashboardHtml, dashboardViewForPath } from "./ui/dashboard.js";
import { DOC_ENTRIES, getDocBySlug, renderDocMarkdown, renderDocsIndexHtml, renderDocPageHtml } from "./ui/docs-viewer.js";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { refreshModelCatalog, getModelCatalog, getModelFreshness, MODEL_REFRESH_INTERVAL_MS, setModelEnabled } from "../core/model-catalog.js";
import { getModelRole, getModelRoles } from "../core/model-roles.js";
import { NoHealthyAccountsAvailableError, type RotationController } from "../core/rotation-controller.js";
import { renderMetrics } from "./metrics.js";
import { createOperatorTokenGuard, requiresOperatorToken, type OperatorTokenGuard } from "./operator-token.js";
import { createChatRoutes, type ChatRoutes } from "./chat-routes.js";
import { evaluateReadiness, resolveReadinessStalenessMs } from "./readiness.js";
import type { SensingMetrics } from "../core/telemetry/sensing-metrics.js";
import type { JsonValue } from "../core/routing/route-ledger.js";
import { PolicyLoader, PolicyValidationError } from "../core/routing/policy-loader.js";

const DEFAULT_ENV_FILE_PATH = ".env";

// hdl-docs-viewer: resolved once at module load, not per-request.
// docsRepoRoot assumes cwd === repo root, true for every existing entrypoint
// (npm run dev/cli/mcp already assume this for .env loading) — the
// standalone desktop app wrapper sets this explicitly when it bundles docs/
// alongside the compiled sidecar. mermaidBundlePath uses createRequire so it
// resolves correctly regardless of node_modules hoisting/layout, not a
// hardcoded relative path.
const docsRepoRoot = process.env.HEIMDALL_REPO_ROOT ?? process.cwd();
const mermaidBundlePath = createRequire(import.meta.url).resolve("mermaid/dist/mermaid.min.js");

// hdl-icon-reconciliation: the icon-set PNGs live under a Tauri resource
// dir that's a SIBLING of (not nested inside) the Node app's own bundled
// resource dir (see app/src-tauri/tauri.conf.json's bundle.resources: both
// "resources/heimdall" -> "heimdall" and "resources/icon-sets" ->
// "icon-sets" map directly under Resources/, not one inside the other) --
// so docsRepoRoot/HEIMDALL_REPO_ROOT can't reach them. Same env-var-
// override-with-dev-fallback pattern as docsRepoRoot itself: the desktop
// app sets HEIMDALL_ICON_SETS_ROOT explicitly; headless dev/CLI usage
// falls back to the real path in this git checkout.
const iconSetsRoot =
  process.env.HEIMDALL_ICON_SETS_ROOT ?? join(process.cwd(), "app", "src-tauri", "resources", "icon-sets");

/** PANT-829: request bodies above this are rejected with 413 instead of buffered. */
export const MAX_REQUEST_BODY_BYTES = 1024 * 1024;

/**
 * How long a 413 waits for the rest of an oversized body to be discarded
 * before it is sent anyway and the connection closed.
 */
const PAYLOAD_TOO_LARGE_DRAIN_MS = 2_000;

type ReadJsonBodyResult = { ok: true; data: unknown } | { ok: false; error: "invalid_json" | "payload_too_large" };

/**
 * Collects and JSON-parses a request body. Shared by every mutation route (override, reset-at, add-lane).
 * Stops buffering once the body passes maxBytes (declared Content-Length or
 * actual bytes, whichever trips first) so one oversized request can't grow
 * memory without bound; the rest of the upload is drained and discarded.
 */
function readJsonBody(
  req: IncomingMessage,
  maxBytes: number = MAX_REQUEST_BODY_BYTES,
): Promise<ReadJsonBodyResult> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (result: ReadJsonBodyResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const declaredLength = Number(req.headers["content-length"]);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      req.resume();
      settle({ ok: false, error: "payload_too_large" });
      return;
    }

    const chunks: Buffer[] = [];
    let receivedBytes = 0;
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      receivedBytes += chunk.length;
      if (receivedBytes > maxBytes) {
        chunks.length = 0;
        settle({ ok: false, error: "payload_too_large" });
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        settle({ ok: true, data: JSON.parse(rawBody || "{}") });
      } catch {
        settle({ ok: false, error: "invalid_json" });
      }
    });
    req.on("error", () => settle({ ok: false, error: "invalid_json" }));
  });
}

/** The response for a body readJsonBody rejected: 413 when too large, 400 when not valid JSON. */
function writeBodyError(
  res: ServerResponse,
  body: Extract<ReadJsonBodyResult, { ok: false }>,
): void {
  if (body.error === "payload_too_large") {
    // The client may still be uploading. Answering and closing at once makes
    // its next write fail (EPIPE / ECONNRESET) before it reads the 413, so
    // discard the rest of the body first, for at most
    // PAYLOAD_TOO_LARGE_DRAIN_MS, then answer and close the socket.
    let sent = false;
    let timer: NodeJS.Timeout | undefined;
    const send = (): void => {
      if (sent) return;
      sent = true;
      if (timer) clearTimeout(timer);
      if (res.headersSent || res.writableEnded || res.destroyed) return;
      res.writeHead(413, { "content-type": "application/json", connection: "close" });
      res.end(JSON.stringify({ error: "payload_too_large", max_bytes: MAX_REQUEST_BODY_BYTES }));
    };
    const req = res.req;
    if (!req || req.complete || req.destroyed) {
      send();
      return;
    }
    timer = setTimeout(send, PAYLOAD_TOO_LARGE_DRAIN_MS);
    timer.unref();
    req.once("end", send);
    req.once("close", send);
    req.resume();
    return;
  }
  res.writeHead(400, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "invalid_json" }));
}

/**
 * heimdall#95: the one error response for a handler that threw. A missing or
 * invalid routing policy is the operator's config problem, not a bug, so it
 * gets its own 503 (see docs/routing.md); anything else is a 500. Either way
 * the process keeps serving every other lane.
 */
function sendHandlerError(res: ServerResponse, err: unknown): void {
  const detail = err instanceof Error ? err.message : String(err);
  const policyUnavailable = err instanceof PolicyValidationError;
  if (!policyUnavailable) console.error("[http] request handler failed:", err);
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(policyUnavailable ? 503 : 500, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: policyUnavailable ? "routing_policy_unavailable" : "internal_error", detail }));
}

/** readJsonBody + the handler, with any throw or rejection turned into sendHandlerError() instead of an unhandled rejection (heimdall#95). */
function handleJsonBody(
  req: IncomingMessage,
  res: ServerResponse,
  handler: (body: ReadJsonBodyResult) => void | Promise<void>,
): void {
  readJsonBody(req)
    .then(handler)
    .catch((err) => sendHandlerError(res, err));
}

/**
 * GET /lanes' response shape — LaneStatus plus the hdl-lo-01 manual override
 * and hdl-lm-02's credential_configured, so a UI/API consumer never needs a
 * second request to know any of them. credential_configured is a boolean
 * ONLY — the raw secret is never serialized here or anywhere else in this
 * codebase (REQ-07 invariant). model and credential_ref (hdl-or-03) let a
 * consumer group lanes that share a gateway credential (e.g. multiple
 * OpenRouter routes) — credential_ref is the env-var NAME the secret lives
 * under, not the secret itself, same non-sensitive category as
 * credential_configured already established. priority (hdl-or-04) surfaces
 * an active HEIMDALL_LANE_<N>_PRIORITY override so it's never a silent
 * behavior change — null when unset.
 */
export interface LaneStatusWithOverride extends LaneStatus, LaneTier {
  desired: DesiredRunnerState;
  manual_override: ManualOverride;
  override_until: string | null;
  effective_enabled: boolean;
  override_reason: string | null;
  credential_configured: boolean;
  /** PANT-932 — why credential_configured is what it is: `unconfigured` (no
   * credential registered under credential_ref) vs `credential_unavailable`
   * (the credential source is unreachable right now; Heimdall keeps retrying).
   * A host reboot must not read as "no accounts configured". */
  credential_state: CredentialState;
  manual_reset_at: string | null;
  model: string;
  credential_ref: string;
  priority: number | null;
  /** hdl-bp-01 — live-editable per-lane scoring inputs, same "null means
   * unset, env-var default decides" shape as manual_reset_at above. */
  manual_headroom: number | null;
  /** PANT-2107 — the headroom route scoring uses, and where it came from:
   * `inferred` from provider-reported limits (configured budget scaled by the
   * share left on the tightest live limit), else `manual`, else `default`
   * (HEIMDALL_LANE_<N>_HEADROOM or 10000). `inferred_headroom` is null when
   * no live limit reports usage; nothing is ever estimated. */
  effective_headroom: number;
  headroom_source: HeadroomSource;
  inferred_headroom: number | null;
  configured_headroom: number;
  headroom_inferred_from: LaneHeadroom["inferred_from"];
  manual_cost_tier: LaneCostTier | null;
  /** hdl-msh-02 — which Multica agent(s) this lane's status corresponds to
   * (HEIMDALL_LANE_<N>_MULTICA_AGENT_IDS), so a downstream actuator (e.g.
   * Pantheon's own facade) can act on it. Always an array, [] when no
   * mapping is configured — never omitted. Heimdall itself no longer acts
   * on this mapping (see docs/decisions/DEC-hdl-multica-disable-contract.md). */
  multica_agent_ids: string[];
  source?: "multica";
  multica_runtime_id?: string;
  /** PANT-823 — whether `status` rests on a recent observation. never_probed
   * and stale lanes keep their `status` (REQ-07) but carry no live signal —
   * a consumer must not treat their "down" as a sensed outage. */
  signal_state: SignalState;
  last_probed_at: string | null;
  /** heimdall#142 — the account's separate limits (5-hour, weekly, per-model
   * weekly, credits, spend cap) with type, state, percent and reset time.
   * `used_percent`/`resets_at` are null when unknown, never estimated.
   * Always an array, [] when nothing has been observed. */
  limits: LaneLimit[];
  /** heimdall#142 slice 2 — the models this lane serves, each with the
   * operator toggle (`enabled`), the limit-derived `available`, and the
   * configured `tier` (null when none is configured). */
  models: LaneModel[];
  /** heimdall#142 slice 5 — the account's max-usage switch (with expiry)
   * and its paid switches (`credits`, `spend_cap`), reported only. */
  max_usage: MaxUsageStatus;
  lending: ReturnType<typeof lendingStatus>;
}

const VALID_OVERRIDE_STATES = new Set(["enabled", "disabled", "auto"]);

// hdl-mcp-01: shared mutation functions — extracted from the HTTP routes'
// former inline logic so both the HTTP layer AND the MCP tools (mcp-server.ts)
// call ONE implementation each, mirroring getLaneStatuses's existing role.
// Discriminated results, never exceptions, matching REQ-07's
// data-not-exception philosophy — lets every caller (HTTP status code, or
// an MCP tool's structured content) translate the same result its own way.

export type SetOverrideResult =
  | { ok: true; lane_id: string; manual_override: ManualOverride; override_reason: string | null; override_until: string | null }
  | { ok: false; error: "unknown_lane"; lane_id: string }
  | { ok: false; error: "invalid_override_state"; allowed_states: string[] }
  | { ok: false; error: "invalid_reason"; message: string }
  | { ok: false; error: "invalid_until"; message: string };

export function setLaneOverride(
  registry: LaneRegistry,
  store: StateStore,
  laneId: string,
  rawState: unknown,
  rawReason?: unknown,
  rawUntil?: unknown,
): SetOverrideResult {
  if (!registry.get(laneId)) {
    return { ok: false, error: "unknown_lane", lane_id: laneId };
  }
  if (typeof rawState !== "string" || !VALID_OVERRIDE_STATES.has(rawState)) {
    return { ok: false, error: "invalid_override_state", allowed_states: [...VALID_OVERRIDE_STATES] };
  }
  if (rawReason !== undefined && rawReason !== null && typeof rawReason !== "string") {
    return { ok: false, error: "invalid_reason", message: "reason must be a string or null" };
  }
  if (rawUntil !== undefined && rawUntil !== null &&
      (typeof rawUntil !== "string" || !/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(rawUntil) || !Number.isFinite(Date.parse(rawUntil)) || Date.parse(rawUntil) <= Date.now())) {
    return { ok: false, error: "invalid_until", message: "until must be a future ISO-8601 timestamp with timezone" };
  }
  const until = typeof rawUntil === "string" ? new Date(rawUntil).toISOString() : null;
  const value: ManualOverride = rawState === "auto" ? null : (rawState as "enabled" | "disabled");
  const reason = typeof rawReason === "string" && rawReason.trim() !== "" ? rawReason : null;
  store.setManualOverride(laneId, value, reason, until);
  return { ok: true, lane_id: laneId, manual_override: value, override_reason: store.getOverrideReason(laneId), override_until: store.getOverrideUntil(laneId) };
}

export type SetResetAtResult =
  | { ok: true; lane_id: string; manual_reset_at: string | null }
  | { ok: false; error: "unknown_lane"; lane_id: string }
  | { ok: false; error: "invalid_reset_at"; message: string }
  | { ok: false; error: "reset_at_in_the_past"; message: string };

export function setLaneResetAt(
  registry: LaneRegistry,
  store: StateStore,
  laneId: string,
  rawResetAt: unknown,
): SetResetAtResult {
  if (!registry.get(laneId)) {
    return { ok: false, error: "unknown_lane", lane_id: laneId };
  }
  if (rawResetAt === null) {
    store.setManualResetAt(laneId, null);
    return { ok: true, lane_id: laneId, manual_reset_at: null };
  }
  if (typeof rawResetAt !== "string") {
    return { ok: false, error: "invalid_reset_at", message: "reset_at must be an ISO-8601 string or null" };
  }
  const parsedMs = Date.parse(rawResetAt);
  if (Number.isNaN(parsedMs)) {
    return { ok: false, error: "invalid_reset_at", message: "reset_at is not a valid ISO-8601 timestamp" };
  }
  if (parsedMs <= Date.now()) {
    return { ok: false, error: "reset_at_in_the_past", message: "reset_at must be in the future" };
  }
  store.setManualResetAt(laneId, rawResetAt);
  return { ok: true, lane_id: laneId, manual_reset_at: rawResetAt };
}

export type SetHeadroomResult =
  | { ok: true; lane_id: string; manual_headroom: number | null }
  | { ok: false; error: "unknown_lane"; lane_id: string }
  | { ok: false; error: "invalid_headroom"; message: string };

// hdl-bp-01: live-edit validation rejects with a structured 400 rather than
// mirroring lane-registry.ts's startup-time "warn and skip the lane"
// behavior for a malformed env var — a bad live HTTP edit has an operator
// right there who should get an immediate, actionable rejection instead
// (grill finding U1, design-discussion.md §3 item 7). Never drops the lane.
export function setLaneHeadroom(
  registry: LaneRegistry,
  store: StateStore,
  laneId: string,
  rawHeadroom: unknown,
): SetHeadroomResult {
  if (!registry.get(laneId)) {
    return { ok: false, error: "unknown_lane", lane_id: laneId };
  }
  if (rawHeadroom === null) {
    store.setManualHeadroom(laneId, null);
    return { ok: true, lane_id: laneId, manual_headroom: null };
  }
  if (typeof rawHeadroom !== "number" || !Number.isFinite(rawHeadroom) || rawHeadroom < 0) {
    return {
      ok: false,
      error: "invalid_headroom",
      message: "headroom must be a finite, non-negative number, or null to clear the override",
    };
  }
  store.setManualHeadroom(laneId, rawHeadroom);
  return { ok: true, lane_id: laneId, manual_headroom: rawHeadroom };
}

const VALID_COST_TIERS = new Set<string>(["low", "medium", "high"]);

export type SetCostTierResult =
  | { ok: true; lane_id: string; manual_cost_tier: LaneCostTier | null }
  | { ok: false; error: "unknown_lane"; lane_id: string }
  | { ok: false; error: "invalid_cost_tier"; allowed_cost_tiers: string[] };

export function setLaneCostTier(
  registry: LaneRegistry,
  store: StateStore,
  laneId: string,
  rawCostTier: unknown,
): SetCostTierResult {
  if (!registry.get(laneId)) {
    return { ok: false, error: "unknown_lane", lane_id: laneId };
  }
  if (rawCostTier === null) {
    store.setManualCostTier(laneId, null);
    return { ok: true, lane_id: laneId, manual_cost_tier: null };
  }
  if (typeof rawCostTier !== "string" || !VALID_COST_TIERS.has(rawCostTier)) {
    return { ok: false, error: "invalid_cost_tier", allowed_cost_tiers: [...VALID_COST_TIERS] };
  }
  store.setManualCostTier(laneId, rawCostTier as LaneCostTier);
  return { ok: true, lane_id: laneId, manual_cost_tier: rawCostTier as LaneCostTier };
}

export interface AddLaneInput {
  lane_id?: unknown;
  provider?: unknown;
  model?: unknown;
  token?: unknown;
  source?: unknown;
  multica_runtime_id?: unknown;
  multica_agent_ids?: unknown;
}

export type AddLaneResult =
  | { ok: true; lane_id: string; credential_ref: string; restart_required: true; restart_command: string }
  | { ok: true; lane_id: string; restart_required: false }
  | { ok: false; error: "missing_field" | "invalid_field"; field: string }
  | { ok: false; error: "lane_already_declared"; lane_id: string; lane: Omit<LaneDeclaration, "credential_ref"> };

export function addLane(
  registry: LaneRegistry,
  store: StateStore,
  input: AddLaneInput,
): AddLaneResult {
  if (!input || typeof input !== "object") return { ok: false, error: "missing_field", field: "lane_id" };
  const multica = input.source === "multica";
  if (input.source !== undefined && !multica) return { ok: false, error: "invalid_field", field: "source" };
  const required = multica
    ? ["lane_id", "provider", "model", "multica_runtime_id"] as const
    : ["lane_id", "provider", "model", "token"] as const;
  const missing = required.find(
    (field) => typeof input[field] !== "string" || input[field] === "",
  );
  if (missing) return { ok: false, error: "missing_field", field: missing };

  const laneId = input.lane_id as string;
  const existing = registry.get(laneId);
  if (existing) return laneConflict(existing);

  const agentIds: unknown = input.multica_agent_ids;
  if (multica && (!Array.isArray(agentIds) || agentIds.some((id) => typeof id !== "string" || !id.trim()))) {
    return { ok: false, error: "invalid_field", field: "multica_agent_ids" };
  }

  const credentialRef = multica ? "" : `HEIMDALL_API_LANE_${Buffer.from(laneId).toString("hex")}`;
  const declaration = {
    lane_id: laneId,
    provider: input.provider as string,
    model: input.model as string,
    credential_ref: credentialRef,
    ...(multica ? {
      source: "multica" as const,
      multica_runtime_id: input.multica_runtime_id as string,
      multica_agent_ids: [...new Set(agentIds as string[])],
    } : {}),
  };
  const created = store.addLaneDeclaration({ ...declaration, token: multica ? "" : input.token as string });
  if (!created) return laneConflict(store.getLaneDeclarations().find((lane) => lane.lane_id === laneId)!);
  if (multica) {
    registry.register(declaration);
    store.upsertLane(declaration);
    return { ok: true, lane_id: laneId, restart_required: false };
  }

  return {
    ok: true,
    lane_id: laneId,
    credential_ref: credentialRef,
    restart_required: true,
    restart_command: "npm run dev",
  };
}

function laneConflict(lane: LaneDeclaration): AddLaneResult {
  return {
    ok: false,
    error: "lane_already_declared",
    lane_id: lane.lane_id,
    lane: {
      lane_id: lane.lane_id,
      provider: lane.provider,
      model: lane.model ?? lane.provider,
      ...(lane.source === "multica" ? {
        source: lane.source,
        multica_runtime_id: lane.multica_runtime_id,
        multica_agent_ids: lane.multica_agent_ids,
      } : {}),
    },
  };
}

export type SetRoutingStrategyResult =
  | { ok: true; active: string }
  | { ok: false; error: "invalid_strategy"; allowed_strategies: string[] };

export function setRoutingStrategy(store: StateStore, rawName: unknown): SetRoutingStrategyResult {
  const allowedStrategies = getRoutingStrategyNames();
  if (typeof rawName !== "string" || !allowedStrategies.includes(rawName)) {
    return { ok: false, error: "invalid_strategy", allowed_strategies: allowedStrategies };
  }
  store.setSetting(ROUTING_STRATEGY_SETTING_KEY, rawName);
  return { ok: true, active: rawName };
}

export type SetBackoffPolicyResult =
  | { ok: true; active: string }
  | { ok: false; error: "invalid_policy"; allowed_policies: string[] };

// hdl-bp-04/hdl-bp-05: mirrors setRoutingStrategy's exact validation/return
// shape — the write side + wire format for BACKOFF_POLICY_SETTING_KEY
// (src/core/scheduler/backoff-policies/registry.ts owns the setting key and
// the read side, getActiveBackoffPolicyName, the same split ownership
// routing_strategy already establishes). Wired to GET/POST /backoff-policy
// below.
export function setBackoffPolicy(store: StateStore, rawName: unknown): SetBackoffPolicyResult {
  const allowedPolicies = getBackoffPolicyNames();
  if (typeof rawName !== "string" || !allowedPolicies.includes(rawName)) {
    return { ok: false, error: "invalid_policy", allowed_policies: allowedPolicies };
  }
  store.setSetting(BACKOFF_POLICY_SETTING_KEY, rawName);
  return { ok: true, active: rawName };
}

// hdl-bp-05: per-provider override — whole-policy replacement, one flat
// settings key per known provider (design-discussion.md §3 item 6). The
// provider itself is validated against KNOWN_BACKOFF_OVERRIDE_PROVIDERS
// here, in the shared function, not just the route — the same "validation
// lives in the function, the HTTP layer only translates the result to a
// status code" discipline as setLaneOverride/setLaneHeadroom above. Passing
// `null` clears the override back to the global choice; stored as "" rather
// than deleted (StateStore's settings table has no delete — matches
// getBackoffPolicyNameForProvider's existing `override && policies[override]`
// falsy-on-empty-string fallthrough exactly).
export type SetBackoffPolicyOverrideResult =
  | { ok: true; provider: string; override: string | null }
  | { ok: false; error: "unknown_provider"; known_providers: string[] }
  | { ok: false; error: "invalid_policy"; allowed_policies: string[] };

export function setBackoffPolicyOverride(
  store: StateStore,
  rawProvider: string,
  rawPolicy: unknown,
): SetBackoffPolicyOverrideResult {
  if (!(KNOWN_BACKOFF_OVERRIDE_PROVIDERS as readonly string[]).includes(rawProvider)) {
    return { ok: false, error: "unknown_provider", known_providers: [...KNOWN_BACKOFF_OVERRIDE_PROVIDERS] };
  }
  if (rawPolicy === null) {
    store.setSetting(backoffPolicyOverrideSettingKey(rawProvider), "");
    return { ok: true, provider: rawProvider, override: null };
  }
  const allowedPolicies = getBackoffPolicyNames();
  if (typeof rawPolicy !== "string" || !allowedPolicies.includes(rawPolicy)) {
    return { ok: false, error: "invalid_policy", allowed_policies: allowedPolicies };
  }
  store.setSetting(backoffPolicyOverrideSettingKey(rawProvider), rawPolicy);
  return { ok: true, provider: rawProvider, override: rawPolicy };
}

/** Raw stored override value, normalized: "" (the clear-sentinel above) and
 * an absent row both read back as null — matching every other "null means
 * unset" field in this file (manual_reset_at, manual_headroom, ...). */
export function getBackoffPolicyOverride(store: StateStore, provider: string): string | null {
  const raw = store.getSetting(backoffPolicyOverrideSettingKey(provider));
  return raw && raw !== "" ? raw : null;
}

// hdl-bp-05: per-policy parameters (progressive's levelCap, exponential's
// multiplier/ceilingMs) — each independently GET/POST-able, own flat
// settings key, matching every other settings row in this table
// (design-discussion.md §3 item 6). Validation per the story spec: levelCap
// a positive integer, multiplier > 1, ceilingMs a positive number greater
// than the actual scheduler base interval (BACKOFF_BASE_INTERVAL_MS) — a
// ceiling at or below the base interval would make exponential's delay
// sequence never actually grow past the first tick, defeating the whole
// point of picking it over `static`.
export type SetBackoffLevelCapResult =
  | { ok: true; value: number }
  | { ok: false; error: "invalid_level_cap"; message: string };

export function setBackoffProgressiveLevelCap(store: StateStore, rawValue: unknown): SetBackoffLevelCapResult {
  if (typeof rawValue !== "number" || !Number.isInteger(rawValue) || rawValue <= 0) {
    return { ok: false, error: "invalid_level_cap", message: "level_cap must be a positive integer" };
  }
  store.setSetting(BACKOFF_PROGRESSIVE_LEVEL_CAP_SETTING_KEY, String(rawValue));
  return { ok: true, value: rawValue };
}

export type SetBackoffMultiplierResult =
  | { ok: true; value: number }
  | { ok: false; error: "invalid_multiplier"; message: string };

export function setBackoffExponentialMultiplier(store: StateStore, rawValue: unknown): SetBackoffMultiplierResult {
  if (typeof rawValue !== "number" || !Number.isFinite(rawValue) || rawValue <= 1) {
    return { ok: false, error: "invalid_multiplier", message: "multiplier must be a finite number greater than 1" };
  }
  store.setSetting(BACKOFF_EXPONENTIAL_MULTIPLIER_SETTING_KEY, String(rawValue));
  return { ok: true, value: rawValue };
}

export type SetBackoffCeilingMsResult =
  | { ok: true; value: number }
  | { ok: false; error: "invalid_ceiling_ms"; message: string };

export function setBackoffExponentialCeilingMs(store: StateStore, rawValue: unknown): SetBackoffCeilingMsResult {
  if (typeof rawValue !== "number" || !Number.isFinite(rawValue) || rawValue <= BACKOFF_BASE_INTERVAL_MS) {
    return {
      ok: false,
      error: "invalid_ceiling_ms",
      message: `ceiling_ms must be a finite number greater than the base interval (${BACKOFF_BASE_INTERVAL_MS}ms)`,
    };
  }
  store.setSetting(BACKOFF_EXPONENTIAL_CEILING_MS_SETTING_KEY, String(rawValue));
  return { ok: true, value: rawValue };
}

// PANT-2109 (PANT-828 Q11): the no-reset fallback ladder. A limit error with
// no parseable reset benches the lane for base, then base*2, base*4 ... up to
// cap on consecutive hits (src/core/no-reset-fallback.ts). Base must be a
// positive integer number of ms no larger than the current cap; cap must be
// at least the current base, so the ladder never shrinks below its first step.
export type SetBackoffNoResetMsResult =
  | { ok: true; value: number }
  | { ok: false; error: "invalid_no_reset_base_ms" | "invalid_no_reset_cap_ms"; message: string };

export function setBackoffNoResetBaseMs(store: StateStore, rawValue: unknown): SetBackoffNoResetMsResult {
  const cap = getBackoffNoResetCapMs(store);
  if (typeof rawValue !== "number" || !Number.isInteger(rawValue) || rawValue <= 0 || rawValue > cap) {
    return {
      ok: false,
      error: "invalid_no_reset_base_ms",
      message: `no_reset_base_ms must be a positive integer no larger than the cap (${cap}ms)`,
    };
  }
  store.setSetting(BACKOFF_NO_RESET_BASE_MS_SETTING_KEY, String(rawValue));
  return { ok: true, value: rawValue };
}

export function setBackoffNoResetCapMs(store: StateStore, rawValue: unknown): SetBackoffNoResetMsResult {
  const base = getBackoffNoResetBaseMs(store);
  if (typeof rawValue !== "number" || !Number.isInteger(rawValue) || rawValue < base) {
    return {
      ok: false,
      error: "invalid_no_reset_cap_ms",
      message: `no_reset_cap_ms must be an integer at least the base (${base}ms)`,
    };
  }
  store.setSetting(BACKOFF_NO_RESET_CAP_MS_SETTING_KEY, String(rawValue));
  return { ok: true, value: rawValue };
}

// hdl-unified-dashboard: dashboard visual theme, persisted the same way
// routing_strategy is (a global settings-table key, mirrors
// ROUTING_STRATEGY_SETTING_KEY/setRoutingStrategy exactly). Mission
// Control is the default per operator direction during the UI-redesign
// synthesis — the CSS itself also defaults to it (bare :root, no
// [data-theme] override needed), so an unset setting and an explicit
// "mission-control" setting render byte-identically.
export const THEME_SETTING_KEY = "dashboard_theme";
// "system" (ui-overhaul-1218) follows the OS: Mission Control when it asks
// for dark, the brand's Daylight palette when it asks for light. It is an
// opt-in choice; Mission Control stays the default.
export const DASHBOARD_THEMES = ["mission-control", "system", "harbor-watch", "terminal"] as const;
export const DEFAULT_DASHBOARD_THEME = "mission-control";

export function getActiveTheme(store: StateStore): string {
  const stored = store.getSetting(THEME_SETTING_KEY);
  return stored && (DASHBOARD_THEMES as readonly string[]).includes(stored) ? stored : DEFAULT_DASHBOARD_THEME;
}

export type SetThemeResult =
  | { ok: true; active: string }
  | { ok: false; error: "invalid_theme"; allowed_themes: string[] };

export function setTheme(store: StateStore, rawName: unknown): SetThemeResult {
  if (typeof rawName !== "string" || !(DASHBOARD_THEMES as readonly string[]).includes(rawName)) {
    return { ok: false, error: "invalid_theme", allowed_themes: [...DASHBOARD_THEMES] };
  }
  store.setSetting(THEME_SETTING_KEY, rawName);
  return { ok: true, active: rawName };
}

// hdl-desktop-icon-settings: which of the 3 bundled app-icon concepts the
// desktop shell should use. Persisted here (same settings-table pattern)
// so it's a single source of truth the Rust sidecar reads on startup --
// this Node service has no way to reach into the Tauri process directly,
// and the dashboard must keep working identically headless or wrapped, so
// the preference lives on the server side, not in Tauri-only IPC. Watchtower
// is the operator-chosen default (2026-08-18, same synthesis message that
// picked Mission Control as the default theme).
export const ICON_SETTING_KEY = "desktop_icon";
export const DESKTOP_ICONS = ["watchtower", "routing-lanes", "signal-horn"] as const;
export const DEFAULT_DESKTOP_ICON = "watchtower";

export function getActiveIcon(store: StateStore): string {
  const stored = store.getSetting(ICON_SETTING_KEY);
  return stored && (DESKTOP_ICONS as readonly string[]).includes(stored) ? stored : DEFAULT_DESKTOP_ICON;
}

export type SetIconResult =
  | { ok: true; active: string }
  | { ok: false; error: "invalid_icon"; allowed_icons: string[] };

export function setIcon(store: StateStore, rawName: unknown): SetIconResult {
  if (typeof rawName !== "string" || !(DESKTOP_ICONS as readonly string[]).includes(rawName)) {
    return { ok: false, error: "invalid_icon", allowed_icons: [...DESKTOP_ICONS] };
  }
  store.setSetting(ICON_SETTING_KEY, rawName);
  return { ok: true, active: rawName };
}

// hdl-ao-07: whether the operator has dismissed the dashboard's "get
// started" agent-onboarding panel (the install curl one-liner + `heimdall
// agent init`). Same settings-table persistence as THEME_SETTING_KEY/
// ICON_SETTING_KEY -- server-side, not localStorage, so the panel's
// collapsed state is consistent whether the dashboard is loaded via a plain
// browser or the desktop app's webview (both hit the same HTTP server).
// Unset defaults to false (shown/expanded) so a first-time visitor with no
// stored setting sees the panel.
export const AGENT_ONBOARDING_DISMISSED_KEY = "agent_onboarding_dismissed";

export function getAgentOnboardingDismissed(store: StateStore): boolean {
  return store.getSetting(AGENT_ONBOARDING_DISMISSED_KEY) === "true";
}

export type SetAgentOnboardingDismissedResult =
  | { ok: true; dismissed: boolean }
  | { ok: false; error: "invalid_dismissed" };

export function setAgentOnboardingDismissed(store: StateStore, rawValue: unknown): SetAgentOnboardingDismissedResult {
  if (typeof rawValue !== "boolean") {
    return { ok: false, error: "invalid_dismissed" };
  }
  store.setSetting(AGENT_ONBOARDING_DISMISSED_KEY, rawValue ? "true" : "false");
  return { ok: true, dismissed: rawValue };
}

// Plugin-mode credential resolution (heimdall/docs/decisions/
// DEC-hdl-portunus-deferral.md): explicit opt-in only, via
// HEIMDALL_CREDENTIAL_SOURCE=pantheon -- standalone-mode's default
// (EnvCredentialSource, local .env) is completely unchanged when this is
// unset, matching that decision's own "What this does NOT change"
// constraint verbatim. When set, resolves through Pantheon Core's real
// secrets facade exclusively (PantheonSecretCredentialSource) -- never
// Portunus directly.
function buildCredentialSource(env: NodeJS.ProcessEnv): CredentialSource {
  if (env.HEIMDALL_CREDENTIAL_SOURCE === "pantheon") {
    return new PantheonSecretCredentialSource({
      pantheonApiUrl: env.PANTHEON_API_URL,
      sharedSecretsDir: env.PANTHEON_SECRETS_SHARED_DIR,
    });
  }
  return new EnvCredentialSource(env);
}

export function buildLaneRegistry(env: NodeJS.ProcessEnv = process.env, store?: StateStore): LaneRegistry {
  // Explicit env declarations win over persisted API lanes with the same ID.
  const declarations = loadLaneDeclarations(env);
  const ids = new Set(declarations.map((lane) => lane.lane_id));
  const persisted = (store?.getLaneDeclarations() ?? []).filter((lane) => !ids.has(lane.lane_id));
  const source = buildCredentialSource(env);
  const tokens = new Map(persisted.filter((lane) => lane.source !== "multica").map((lane) => [lane.credential_ref, lane.token]));
  return new LaneRegistry([...declarations, ...persisted.map(({ token: _token, ...lane }) => lane)], {
    resolve: (ref) => tokens.get(ref) ?? source.resolve(ref),
    resolveDetailed: (ref) => tokens.has(ref) ? { state: "resolved", value: tokens.get(ref)! } : resolveCredential(source, ref),
  }, { policies: loadRunnerPolicies(env) });
}

// hdl-rr-04: rotation status/action for one provider — never returns the
// resolved credential (ActiveClaudeAccount.token), matching every other
// credential-handling path in this codebase.
export type RotationStatusResult =
  | { ok: true; active_lane_id: string }
  | { ok: false; error: "unknown_provider" }
  | { ok: false; error: "no_healthy_accounts" };

export function getRotationStatus(rotationControllers: Map<string, RotationController> | undefined, provider: string): RotationStatusResult {
  const controller = rotationControllers?.get(provider);
  if (!controller) return { ok: false, error: "unknown_provider" };
  try {
    return { ok: true, active_lane_id: controller.getActiveAccount().lane_id };
  } catch (error) {
    if (error instanceof NoHealthyAccountsAvailableError) return { ok: false, error: "no_healthy_accounts" };
    throw error;
  }
}

export function rotateProvider(rotationControllers: Map<string, RotationController> | undefined, provider: string): RotationStatusResult {
  const controller = rotationControllers?.get(provider);
  if (!controller) return { ok: false, error: "unknown_provider" };
  try {
    const account = controller.rotateToNextHealthy();
    return { ok: true, active_lane_id: account.lane_id };
  } catch (error) {
    if (error instanceof NoHealthyAccountsAvailableError) return { ok: false, error: "no_healthy_accounts" };
    throw error;
  }
}

export function getLaneStatuses(
  registry: LaneRegistry,
  store: StateStore,
  resolver?: LaneAgentResolver,
  now: Date = new Date(),
): LaneStatusWithOverride[] {
  // Ensure every declared lane is present in the store (REQ-07: a lane with a
  // missing/invalid credential is still known — it just resolves to
  // down/unconfigured via StateStore's "no status row yet" fallback).
  for (const lane of registry.list()) {
    store.upsertLane({
      lane_id: lane.lane_id,
      provider: lane.provider,
      credential_ref: lane.credential_ref,
    });
    // PANT-932: the MCP server and CLI build their own registry and never run
    // the probe tick, so re-check a transiently unavailable credential here
    // (throttled by the registry's backoff) rather than report it forever.
    if (lane.credential_state === "credential_unavailable") registry.retryCredential(lane.lane_id);
  }
  return RunnerPolicy.publish(store, registry.policies, now, () => readLaneRows(registry, store, resolver, now));
}

function readLaneRows(registry: LaneRegistry, store: StateStore, resolver: LaneAgentResolver | undefined, now: Date) {
  const tiers = configuredModelTiers();
  const limitsByLane = store.getAllLimits(now);
  return store.getAllCurrentStatuses().map((status) => {
    const declared = registry.get(status.lane_id);
    const lending = declared ? lendingStatus(store, declared, now) : null;
    const override = store.getManualOverride(status.lane_id);
    const limits = limitsByLane.get(status.lane_id) ?? [];
    const headroom = getLaneHeadroom(
      {
        lane_id: status.lane_id,
        headroom: declared?.headroom ?? DEFAULT_HEADROOM,
      },
      store,
      now,
      limits,
    );
    return {
      ...status,
      ...getLaneTier(declared ?? { lane_id: status.lane_id, provider: status.provider, credential_ref: "" }, store, tiers),
      manual_override: override,
      override_until: store.getOverrideUntil(status.lane_id),
      lending,
      effective_enabled: (lending?.role !== "personal" || lending.lending) && (declared?.source === "multica" || declared?.credential != null) && (override === "enabled" || (override === null && status.status === "up")),
      override_reason: store.getOverrideReason(status.lane_id),
      credential_configured: declared?.credential != null,
      credential_state: declared?.credential_state ?? "unconfigured",
      manual_reset_at: store.getManualResetAt(status.lane_id),
      model: declared?.model ?? status.provider,
      credential_ref: declared?.credential_ref ?? "",
      priority: declared?.priority ?? null,
      manual_headroom: headroom.manual_headroom,
      effective_headroom: headroom.effective_headroom,
      headroom_source: headroom.headroom_source,
      inferred_headroom: headroom.inferred_headroom,
      configured_headroom: headroom.configured_headroom,
      headroom_inferred_from: headroom.inferred_from,
      manual_cost_tier: store.getManualCostTier(status.lane_id),
      multica_agent_ids: declared?.multica_agent_ids ?? resolver?.resolve(status.lane_id) ?? [],
      ...(declared?.source === "multica" ? {
        source: declared.source,
        multica_runtime_id: declared.multica_runtime_id,
      } : {}),
      ...getLaneSignal(store, status.lane_id, { now }),
      limits,
      models: declared ? getLaneModels(declared, store, now) : [],
      max_usage: getMaxUsageStatus(store, status.lane_id, now),
    };
  });
}

/**
 * Optional: triggers a real refresh for one lane on demand (an operator's
 * `curl -X POST`, see docs/lane-management.md). Omitted (undefined) in tests/contexts that don't need it — the
 * POST /lanes/:laneId/refresh route responds 501 when no refresh function
 * is wired, rather than silently 404ing (distinguishes "not implemented
 * here" from "no such route").
 */
export type RefreshLaneFn = (laneId: string) => Promise<void>;

export type PushLaneStatusResult =
  | {
      ok: true;
      lane_id: string;
      status: LaneStatusValue;
      signal_source: "passive";
      /** heimdall#142 — the limit parsed from the pushed `error` text, or null. */
      limit: LimitObservation | null;
    }
  | { ok: false; error: "unknown_lane"; lane_id: string }
  | { ok: false; error: "invalid_status"; allowed_statuses: readonly LaneStatusValue[] }
  | { ok: false; error: "invalid_error"; message: string };

/**
 * Records an externally-pushed lane status as `signal_source: "passive"`.
 * Used by Pantheon's quota-failure watcher (PANT-185) to push
 * `out_of_credit` the moment a task fails, rather than waiting for the next
 * active probe cycle.  A resulting status change emits lane.status_changed
 * (PANT-827), which reconciles immediately and streams over GET /events.
 */
/**
 * heimdall#142: the observer may also send the provider's own error text as
 * `error` ("You've reached your Fable limit. Switch to another model to
 * continue."). It is parsed into the limit it names and recorded. When it
 * names one model's limit, the lane's status is left as it is: the account
 * still serves its other models, and pushing `out_of_credit` for it is what
 * idled every agent on 11/15.
 */
export function pushLaneStatus(
  registry: LaneRegistry,
  store: StateStore,
  laneId: string,
  rawStatus: unknown,
  rawError?: unknown,
  now: Date = new Date(),
): PushLaneStatusResult {
  if (!registry.get(laneId)) {
    return { ok: false, error: "unknown_lane", lane_id: laneId };
  }
  if (typeof rawStatus !== "string" || !(LANE_STATUS_VALUES as readonly string[]).includes(rawStatus)) {
    return { ok: false, error: "invalid_status", allowed_statuses: LANE_STATUS_VALUES };
  }
  if (rawError !== undefined && rawError !== null && typeof rawError !== "string") {
    return { ok: false, error: "invalid_error", message: "error must be the provider's error text (a string) or null" };
  }
  const observedAt = now.toISOString();
  const cap = typeof rawError === "string" && rawError.trim() !== "" ? parseClaudeCapSignal(new Error(rawError), now) : null;
  const limit = cap ? limitFromClaudeCapSignal(cap) : null;
  if (limit) store.recordLimit(laneId, limit, "passive", observedAt);
  if (cap && isModelScopedCap(cap)) {
    const current = store.getCurrentStatus(laneId)?.status ?? (rawStatus as LaneStatusValue);
    return { ok: true, lane_id: laneId, status: current, signal_source: "passive", limit };
  }
  // PANT-2954: "Credit balance is too low" arrives as a 400, which observers
  // tend to push as down or degraded. It is a billing error: record it as
  // out_of_credit so failover sees it, and so the probe that follows checks
  // credit instead of the credit-blind model list.
  const credit = rawStatus !== "up" && typeof rawError === "string" ? parseCreditExhaustion(rawError) : null;
  const status: LaneStatusValue = credit ? "out_of_credit" : (rawStatus as LaneStatusValue);
  store.recordStatus({
    lane_id: laneId,
    status,
    reset_at: cap && cap.reset_at_known !== false && rawStatus !== "up" ? cap.reset_at : null,
    reason: credit
      ? `pushed by external observer: ${credit.reason}`
      : cap ? `pushed by external observer: ${cap.reason}` : "pushed by external observer",
    ...(credit ? { error_code: "billing_error" as const } : {}),
    signal_source: "passive",
    observed_at: observedAt,
  });
  // PANT-2105: a pushed status is an event signal — probe the lane now
  // rather than at its scheduler's next tick (no-op outside composeService).
  requestProbe(laneId, "status_push");
  return { ok: true, lane_id: laneId, status, signal_source: "passive", limit };
}

export type AgentFailoverResult =
  | { ok: true; configured: boolean; policy_error: string | null; agents: AgentFailoverPlan[] }
  | { ok: false; error: "invalid_failover_config"; message: string };

/**
 * PANT-2954: the failover plan for every configured agent. A routing policy
 * that fails to load only drops its level bindings, which can make a
 * fallback ineligible but never eligible, so the plan still stands and
 * policy_error says why.
 */
export function getAgentFailover(registry: LaneRegistry, store: StateStore, env: NodeJS.ProcessEnv = process.env): AgentFailoverResult {
  let config;
  try {
    config = loadAgentFailoverConfig(env);
  } catch (error) {
    return { ok: false, error: "invalid_failover_config", message: error instanceof Error ? error.message : String(error) };
  }
  if (!config) return { ok: true, configured: false, policy_error: null, agents: [] };
  let levels = null;
  let policyError: string | null = null;
  try {
    levels = PolicyLoader.load().levels;
  } catch (error) {
    policyError = error instanceof Error ? error.message : String(error);
  }
  return { ok: true, configured: true, policy_error: policyError, agents: planAgentFailover(config, registry, store, levels) };
}

export type ClearLimitResult =
  | { ok: true; lane_id: string; kind: string; limits: LaneLimit[] }
  | { ok: false; error: "unknown_lane"; lane_id: string }
  | { ok: false; error: "invalid_kind"; message: string }
  | { ok: false; error: "unknown_limit"; lane_id: string; kind: string };

/** heimdall#142: operator clear of one recorded limit (e.g. after a manual reset). */
export function clearLaneLimit(
  registry: LaneRegistry,
  store: StateStore,
  laneId: string,
  rawKind: unknown,
): ClearLimitResult {
  if (!registry.get(laneId)) {
    return { ok: false, error: "unknown_lane", lane_id: laneId };
  }
  if (typeof rawKind !== "string" || rawKind.trim() === "") {
    return { ok: false, error: "invalid_kind", message: "kind must be a limit kind such as weekly_model:claude-fable-5-2" };
  }
  if (!store.clearLimit(laneId, rawKind)) {
    return { ok: false, error: "unknown_limit", lane_id: laneId, kind: rawKind };
  }
  return { ok: true, lane_id: laneId, kind: rawKind, limits: store.getLimits(laneId) };
}

// PANT-829: open GET /events responses per server, so a graceful shutdown can
// end them up front instead of waiting out the whole grace period on streams
// that never finish by themselves.
const openEventStreams = new WeakMap<Server, Set<ServerResponse>>();

/** Ends every open GET /events (SSE) stream on `server`. Clients reconnect to the next instance. */
export function endEventStreams(server: Server): void {
  for (const res of openEventStreams.get(server) ?? []) res.end();
}

export function createHttpServer(
  registry: LaneRegistry,
  store: StateStore,
  refreshLane?: RefreshLaneFn,
  _envFilePath: string = DEFAULT_ENV_FILE_PATH,
  fetchImpl?: typeof fetch,
  rotationControllers?: Map<string, RotationController>,
  // hdl-msh-02: which Multica agent(s) a lane maps to, surfaced on GET
  // /lanes so a downstream actuator (Pantheon's facade) can act on it.
  laneAgentResolver?: LaneAgentResolver,
  // PANT-824: the service-wide sensing counters (probes, transitions,
  // scheduler start failures) — feeds GET /metrics and GET /readyz.
  sensing?: SensingMetrics,
  readinessStalenessMs: number = resolveReadinessStalenessMs(),
  pantheonApiUrl: string = process.env.PANTHEON_API_URL ?? "http://core-api:3012",
  scheduleModelRefresh = false,
  // PANT-1948: the worker fleet (machines, workers, guard reports).
  fleet: Fleet = new Fleet(store),
  // PANT-2108: the Pantheon operator token on every write (operator-token.ts).
  operatorToken: OperatorTokenGuard = createOperatorTokenGuard(process.env),
  // PANT-3819: the local chat endpoint (/v1/chat/completions, /v1/models, /health, /apps).
  chat: ChatRoutes = createChatRoutes(registry, store, { fetchImpl }),
): Server {
  const eventStreams = new Set<ServerResponse>();
  const failoverTransitions = new FailoverTransitionLog();
  const multicaHealthLifetime = new AbortController();
  const refreshMulticaHealth = createMulticaHealthRefresh(registry, store, pantheonApiUrl, fetchImpl ?? fetch, multicaHealthLifetime.signal, {
    watches: () => fleet.watchesRuntimes(),
    note: (online) => fleet.noteRuntimes(online),
  });
  for (const error of fleet.configErrors()) console.error(`[fleet] config: ${error}`);
  const json = (res: ServerResponse, code: number, body: unknown): void => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const checkMulticaHealth = () => {
    void refreshMulticaHealth().catch((error) => console.error("[multica-health] could not record runtime status:", error));
  };
  const catalogLifetime = new AbortController();
  let catalogRefresh: ReturnType<typeof refreshModelCatalog> | undefined;
  const refreshCatalog = () => {
    catalogRefresh ??= refreshModelCatalog(store, registry, fetchImpl, undefined, catalogLifetime.signal)
      .finally(() => { catalogRefresh = undefined; });
    return catalogRefresh;
  };
  const refreshCatalogInBackground = () => {
    void refreshCatalog().catch((error) => console.error("[model-catalog] refresh failed:", error));
  };
  const handleRequest = (req: IncomingMessage, res: ServerResponse): void => {
    // PANT-3819: app management (operator token on writes, like every route).
    if (chat.handleOperator(req, res)) return;

    // Liveness alias — distinct from /lanes on purpose: a monitor (e.g.
    // Salus) should be able to confirm the process is up and serving HTTP
    // without that check depending on lane declarations or StateStore reads.
    if (req.method === "GET" && req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }

    // PANT-824: readiness — is Heimdall actually sensing? 200 "ready" or
    // 503 "degraded" with reasons; see readiness.ts for the checks.
    if (req.method === "GET" && req.url === "/readyz") {
      let report;
      try {
        report = evaluateReadiness({ registry, store, sensing, stalenessMs: readinessStalenessMs });
      } catch (err) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "degraded", reasons: [`readiness check failed — ${err instanceof Error ? err.message : String(err)}`] }));
        return;
      }
      res.writeHead(report.status === "ready" ? 200 : 503, { "content-type": "application/json" });
      res.end(JSON.stringify(report));
      return;
    }

    // hdl-ot-03: Heimdall's own metrics, entirely local — Prometheus text
    // format so any OTEL/Prometheus-compatible scraper (Argus included) can
    // pull it later without Heimdall depending on any of them being present.
    // PANT-827: Server-Sent Events stream of lane.status_changed — the
    // dashboard subscribes here instead of polling GET /lanes every 5s.
    // Fed by the StateStore's in-process emitter, so it only sends when a
    // lane's resolved status or manual override/reset_at actually changes.
    if (req.method === "GET" && req.url === "/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      // An initial comment flushes the headers so EventSource fires "open" now, not on the first event.
      res.write(": connected\n\n");
      const unsubscribe = store.events.onStatusChanged((event) => {
        res.write(`event: ${LANE_STATUS_CHANGED}\ndata: ${JSON.stringify(event)}\n\n`);
      });
      // heimdall#142 slice 6: premium-unavailable alerts, once per limit.
      const unsubscribeAlerts = store.events.onOperatorAlert((alert) => {
        res.write(`event: ${OPERATOR_ALERT}\ndata: ${JSON.stringify(alert)}\n\n`);
      });
      eventStreams.add(res);
      res.on("close", () => {
        unsubscribe();
        unsubscribeAlerts();
        eventStreams.delete(res);
      });
      return;
    }

    if (req.method === "GET" && req.url === "/metrics") {
      res.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" });
      res.end(renderMetrics(registry, store, sensing));
      return;
    }

    // Read-only live-status dashboard (hdl-ui-01) — first vertical slice of
    // the standalone-mode UI requirement (has_ui: true). Pure consumer of
    // GET /lanes below; adds no new backend query logic.
    // ui-overhaul-1218: each dashboard view has its own URL (/, /dashboard/fleet,
    // /dashboard/models, /dashboard/routing, /dashboard/settings); all render
    // the same document with that view shown.
    const dashboardView = req.method === "GET" ? dashboardViewForPath((req.url ?? "").split("?")[0]) : null;
    if (dashboardView) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(renderDashboardHtml(getActiveTheme(store), getAgentOnboardingDismissed(store), dashboardView));
      return;
    }

    // hdl-unified-dashboard: dashboard visual theme, same read/write shape
    // as /routing-strategy.
    if (req.method === "GET" && req.url === "/theme") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ active: getActiveTheme(store), available: [...DASHBOARD_THEMES] }));
      return;
    }

    if (req.method === "POST" && req.url === "/theme") {
      handleJsonBody(req, res, (body) => {
        if (!body.ok) {
          writeBodyError(res, body);
          return;
        }
        const result = setTheme(store, (body.data as { theme?: unknown }).theme);
        if (!result.ok) {
          const { ok: _ok, ...wire } = result;
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify(wire));
          return;
        }
        const { ok: _ok, ...wire } = result;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(wire));
      });
      return;
    }

    // hdl-ao-07: dismiss state for the dashboard's "get started" agent-
    // onboarding panel, same read/write shape as /theme and /desktop-icon.
    if (req.method === "GET" && req.url === "/agent-onboarding-dismissed") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ dismissed: getAgentOnboardingDismissed(store) }));
      return;
    }

    if (req.method === "POST" && req.url === "/agent-onboarding-dismissed") {
      handleJsonBody(req, res, (body) => {
        if (!body.ok) {
          writeBodyError(res, body);
          return;
        }
        const result = setAgentOnboardingDismissed(store, (body.data as { dismissed?: unknown }).dismissed);
        if (!result.ok) {
          const { ok: _ok, ...wire } = result;
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify(wire));
          return;
        }
        const { ok: _ok, ...wire } = result;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(wire));
      });
      return;
    }

    // hdl-docs-viewer: "see and navigate the docs and work with the
    // diagrams" from inside the running service itself — the same content
    // that ships in docs/, rendered locally (markdown server-side, Mermaid
    // diagrams client-side against the vendored copy below — no CDN, no
    // network call, matching the dashboard's own "no external calls" bar).
    if (req.method === "GET" && req.url === "/docs") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(renderDocsIndexHtml(getActiveTheme(store)));
      return;
    }

    const docMatch = req.method === "GET" && req.url?.match(/^\/docs\/([^/]+)$/);
    if (docMatch) {
      const doc = getDocBySlug(decodeURIComponent(docMatch[1]));
      if (!doc) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unknown_doc" }));
        return;
      }
      const bodyHtml = renderDocMarkdown(doc, docsRepoRoot);
      if (bodyHtml === null) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "doc_file_missing", path: doc.path }));
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(renderDocPageHtml(doc, bodyHtml, getActiveTheme(store)));
      return;
    }

    // Vendored locally (see package.json's "marked"/"mermaid" dependencies)
    // and served from node_modules directly — no build step, no CDN.
    if (req.method === "GET" && req.url === "/vendor/mermaid.min.js") {
      try {
        res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
        res.end(readFileSync(mermaidBundlePath));
      } catch {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "mermaid_bundle_missing" }));
      }
      return;
    }

    if (req.method === "GET" && req.url === "/lanes") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(getLaneStatuses(registry, store, laneAgentResolver)));
      return;
    }

    // Persist before acknowledging; boot loads declarations from the shared state DB.
    if (req.method === "POST" && req.url === "/lanes") {
      handleJsonBody(req, res, (body) => {
        if (!body.ok) {
          writeBodyError(res, body);
          return;
        }
        const result = addLane(registry, store, body.data as AddLaneInput);
        if (!result.ok) {
          const status = result.error === "lane_already_declared" ? 409 : 400;
          const { ok: _ok, ...wire } = result;
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(wire));
          return;
        }
        if (!result.restart_required) checkMulticaHealth();
        const { ok: _ok, ...wire } = result;
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify(wire));
      });
      return;
    }

    // PANT-1948: the worker fleet. Heimdall decides and reports; the
    // machine guard and the dispatcher apply the decision (it never starts
    // or stops a process itself).
    if (req.url === "/fleet" || req.url?.startsWith("/fleet/") || req.url?.startsWith("/fleet?")) {
      const url = new URL(req.url, "http://localhost");
      const segments = url.pathname.split("/").filter(Boolean).map((segment) => {
        try { return decodeURIComponent(segment); } catch { return segment; }
      });
      const lanes = () => getLaneStatuses(registry, store, laneAgentResolver);

      // Per machine, per worker: running/cap, provider, account, reset time.
      if (req.method === "GET" && segments.length === 1) {
        json(res, 200, fleet.view(lanes()));
        return;
      }

      // Which workers can take a task now, best first. With task-type the
      // order and the model follow the route selector (scored routing).
      if (req.method === "GET" && segments.length === 2 && segments[1] === "available") {
        const rawRole = url.searchParams.get("role");
        if (rawRole !== null && !FLEET_AGENT_ROLES.includes(rawRole as FleetAgentRole)) {
          json(res, 400, { error: "invalid_role", allowed_roles: FLEET_AGENT_ROLES });
          return;
        }
        const rawTaskType = url.searchParams.get("task-type");
        const taskType = parseTaskType(rawTaskType);
        if (rawTaskType !== null && !taskType) {
          json(res, 400, { error: "invalid_task_type", allowed_task_types: ["planning", "build", "review"] });
          return;
        }
        let laneRank: string[] = [];
        const laneModels = new Map<string, string>();
        let routing: Record<string, unknown> | null = null;
        if (taskType) {
          try {
            const workClass = url.searchParams.get("work-class")?.trim() || undefined;
            const complexity = parseComplexity(url.searchParams.get("complexity")) ?? undefined;
            const verdict = getRouteVerdict(taskType, registry, store, { workClass, complexity });
            if (verdict.verdict === "route") {
              laneRank = [...new Set([verdict.route.lane_id, ...(verdict.route.ranked_candidates ?? []).map((candidate) => candidate.laneId)])];
              laneModels.set(verdict.route.lane_id, verdict.route.model);
            }
            routing = { task_type: taskType, verdict: verdict.verdict, strategy: getActiveRoutingStrategyName(store), lane_rank: laneRank };
          } catch (error) {
            // A missing routing policy must not hide which workers have room.
            routing = { task_type: taskType, verdict: "error", detail: error instanceof Error ? error.message : String(error), lane_rank: [] };
          }
        }
        json(res, 200, {
          ...fleet.available(lanes(), { board: url.searchParams.get("board"), role: rawRole as FleetAgentRole | null, laneRank, laneModels }),
          routing,
        });
        return;
      }

      // A machine's guard (or the dispatcher) reports its signals and running
      // counts; the answer is the level Heimdall allows there now.
      if (req.method === "POST" && segments.length === 4 && segments[1] === "machines" && segments[3] === "report") {
        handleJsonBody(req, res, (body) => {
          if (!body.ok) { writeBodyError(res, body); return; }
          const decision = fleet.report(segments[2], body.data, lanes());
          if (!decision) { json(res, 404, { error: "unknown_machine", machine: segments[2] }); return; }
          json(res, 200, decision);
        });
        return;
      }

      // Operator switch: { "state": "off" | "auto", "reason"? } for a
      // machine or one worker.
      if (req.method === "POST" && segments.length === 4 && (segments[1] === "machines" || segments[1] === "workers") && segments[3] === "override") {
        handleJsonBody(req, res, (body) => {
          if (!body.ok) { writeBodyError(res, body); return; }
          const value = (body.data ?? {}) as { state?: unknown; reason?: unknown };
          if (value.state !== "off" && value.state !== "auto") {
            json(res, 400, { error: "invalid_state", allowed_states: ["off", "auto"] });
            return;
          }
          const reason = typeof value.reason === "string" && value.reason.trim() ? value.reason.trim().slice(0, 200) : null;
          const known = segments[1] === "machines"
            ? fleet.setMachineOverride(segments[2], value.state, reason)
            : fleet.setWorkerOverride(segments[2], value.state, reason);
          if (!known) { json(res, 404, { error: segments[1] === "machines" ? "unknown_machine" : "unknown_worker" }); return; }
          json(res, 200, { ok: true, state: value.state, fleet: fleet.view(lanes()) });
        });
        return;
      }

      // Register (or replace) a worker or a machine at runtime; persisted.
      if (req.method === "POST" && segments.length === 2 && (segments[1] === "workers" || segments[1] === "machines")) {
        handleJsonBody(req, res, (body) => {
          if (!body.ok) { writeBodyError(res, body); return; }
          const result = segments[1] === "workers" ? fleet.registerWorker(body.data) : fleet.registerMachine(body.data);
          if (!result.ok) { json(res, 400, { error: "invalid_declaration", details: result.errors }); return; }
          json(res, 201, result);
        });
        return;
      }

      if (req.method === "DELETE" && segments.length === 3 && segments[1] === "workers") {
        const outcome = fleet.removeWorker(segments[2]);
        if (outcome === "removed") json(res, 200, { ok: true });
        else if (outcome === "declared") json(res, 409, { error: "declared_in_config", message: "this worker is declared in HEIMDALL_FLEET_FILE / HEIMDALL_FLEET_JSON; remove it there" });
        else json(res, 404, { error: "unknown_worker" });
        return;
      }

      json(res, 404, { error: "not_found" });
      return;
    }

    if (req.method === "GET" && req.url?.startsWith("/available-route")) {
      const url = new URL(req.url, "http://localhost");
      if (url.pathname !== "/available-route") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
        return;
      }

      const taskType = parseTaskType(url.searchParams.get("task-type"));
      if (!taskType) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: "invalid_task_type",
            allowed_task_types: ["planning", "build", "review"],
          }),
        );
        return;
      }

      // heimdall#142 slice 3: optional work class for the level gate
      // (defaults to the task type). A queue is still a 404 for callers that
      // only know "no route", with verdict/resets_at for those that wait.
      const workClass = url.searchParams.get("work-class")?.trim() || undefined;
      // PANT-2324: optional complexity (standard | complex) for complexity routing.
      const complexity = parseComplexity(url.searchParams.get("complexity"));
      if (complexity === null) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_complexity", allowed_complexities: COMPLEXITIES }));
        return;
      }
      const verdict = getRouteVerdict(taskType, registry, store, { workClass, complexity });
      if (verdict.verdict === "queue") {
        const { verdict: _kind, task_type: _taskType, ...rest } = verdict;
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "no_available_route", task_type: taskType, verdict: "queue", ...rest }));
        return;
      }
      if (verdict.verdict === "no_route") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "no_available_route", task_type: taskType }));
        return;
      }

      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(verdict.route));
      return;
    }

    // hdl-rs-03: which strategy /available-route delegates ranking/picking
    // to (priority | round-robin | off — see src/core/routing-strategies/).
    // A global setting, not per-lane — unset defaults to "priority",
    // byte-identical to every caller that never touches this route.
    // heimdall#142 slice 4: current model swaps per lane, and the recent
    // swap / swap-back log with the limit that caused each one.
    // heimdall#142 slice 6: the status view — per account limits (type,
    // state, percent, reset), models with enabled/available/level, the
    // max-usage mode, the last swaps and the operator alerts. Every number
    // is observed or "unknown".
    if (req.method === "GET" && (req.url === "/status" || req.url?.startsWith("/status?"))) {
      const url = new URL(req.url, "http://localhost");
      const rawSwaps = url.searchParams.get("swaps");
      const swaps = rawSwaps === null ? DEFAULT_STATUS_SWAPS : Number(rawSwaps);
      if (!Number.isInteger(swaps) || swaps < 1 || swaps > 500) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_swaps", message: "swaps must be an integer from 1 to 500" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(getStatusView(registry, store, { swaps, fleet })));
      return;
    }

    if (req.method === "GET" && (req.url === "/model-swaps" || req.url?.startsWith("/model-swaps?"))) {
      const url = new URL(req.url, "http://localhost");
      const rawLimit = url.searchParams.get("limit");
      const limit = rawLimit === null ? 50 : Number(rawLimit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_limit", message: "limit must be an integer from 1 to 500" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(getModelSwapsReport(store, limit)));
      return;
    }

    // PANT-2325: weekly Fable vs Opus model mix and limit hits from the route ledger.
    if (req.method === "GET" && (req.url === "/reports/model-mix" || req.url?.startsWith("/reports/model-mix?"))) {
      const url = new URL(req.url, "http://localhost");
      const days = parseReportDays(url.searchParams.get("days"));
      if (days === null) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_days", message: `days must be an integer from 1 to ${MAX_REPORT_DAYS}` }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(getModelMixReport(days)));
      return;
    }

    // PANT-2956 (heimdall#138): the per-decision ledger, newest first, paged.
    if (req.method === "GET" && (req.url === "/routing-decisions" || req.url?.startsWith("/routing-decisions?"))) {
      const url = new URL(req.url, "http://localhost");
      const query = parseRoutingDecisionQuery(url.searchParams);
      if (!query.ok) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: query.error, message: query.message }));
        return;
      }
      try {
        const page = listRoutingDecisions(query.query);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(page));
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_cursor", message: "cursor must be a next_cursor from a previous page" }));
      }
      return;
    }

    if (req.method === "GET" && req.url === "/routing-strategy") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          active: getActiveRoutingStrategyName(store),
          available: getRoutingStrategyNames(),
        }),
      );
      return;
    }

    if (req.method === "POST" && req.url === "/routing-strategy") {
      handleJsonBody(req, res, (body) => {
        if (!body.ok) {
          writeBodyError(res, body);
          return;
        }
        const result = setRoutingStrategy(store, (body.data as { strategy?: unknown }).strategy);
        if (!result.ok) {
          const { ok: _ok, ...wire } = result;
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify(wire));
          return;
        }
        const { ok: _ok, ...wire } = result;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(wire));
      });
      return;
    }

    // hdl-bp-05: which BackoffPolicy InProcessScheduler resolves to for a
    // suspect lane's next-poll delay (static | progressive | exponential —
    // see src/core/scheduler/backoff-policies/). Same read/write shape as
    // /routing-strategy exactly (GET returns {active, available}, POST
    // validates and returns a structured {error, allowed_policies} on an
    // invalid name rather than throwing).
    if (req.method === "GET" && req.url === "/backoff-policy") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          active: getActiveBackoffPolicyName(store),
          available: getBackoffPolicyNames(),
        }),
      );
      return;
    }

    if (req.method === "POST" && req.url === "/backoff-policy") {
      handleJsonBody(req, res, (body) => {
        if (!body.ok) {
          writeBodyError(res, body);
          return;
        }
        const result = setBackoffPolicy(store, (body.data as { policy?: unknown }).policy);
        if (!result.ok) {
          const { ok: _ok, ...wire } = result;
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify(wire));
          return;
        }
        const { ok: _ok, ...wire } = result;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(wire));
      });
      return;
    }

    // hdl-bp-05: per-provider whole-policy override (design-discussion.md
    // §3 item 6) — :provider validated against the real known-provider list
    // (KNOWN_BACKOFF_OVERRIDE_PROVIDERS), 404 for anything else, same
    // discipline as /desktop-icon/:name/thumbnail.png's allowlist check
    // above. `effective` on GET is the resolved policy this provider's
    // lanes actually use right now (override-or-global), so a caller never
    // needs a second request to know what's really in effect.
    const backoffOverrideMatch = req.url?.match(/^\/backoff-policy\/override\/([^/]+)$/);
    if (req.method === "GET" && backoffOverrideMatch) {
      const provider = decodeURIComponent(backoffOverrideMatch[1]);
      if (!(KNOWN_BACKOFF_OVERRIDE_PROVIDERS as readonly string[]).includes(provider)) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unknown_provider", known_providers: [...KNOWN_BACKOFF_OVERRIDE_PROVIDERS] }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          provider,
          override: getBackoffPolicyOverride(store, provider),
          effective: getBackoffPolicyNameForProvider(store, provider),
        }),
      );
      return;
    }

    if (req.method === "POST" && backoffOverrideMatch) {
      const provider = decodeURIComponent(backoffOverrideMatch[1]);
      handleJsonBody(req, res, (body) => {
        if (!body.ok) {
          writeBodyError(res, body);
          return;
        }
        const result = setBackoffPolicyOverride(store, provider, (body.data as { policy?: unknown }).policy);
        if (!result.ok) {
          const status = result.error === "unknown_provider" ? 404 : 400;
          const { ok: _ok, ...wire } = result;
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(wire));
          return;
        }
        const { ok: _ok, ...wire } = result;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(wire));
      });
      return;
    }

    // hdl-bp-05: progressive's levelCap — independently GET/POST-able, same
    // {value} wire shape as the two exponential parameter routes below.
    if (req.method === "GET" && req.url === "/backoff-policy/progressive-level-cap") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ value: getBackoffProgressiveLevelCap(store) }));
      return;
    }

    if (req.method === "POST" && req.url === "/backoff-policy/progressive-level-cap") {
      handleJsonBody(req, res, (body) => {
        if (!body.ok) {
          writeBodyError(res, body);
          return;
        }
        const result = setBackoffProgressiveLevelCap(store, (body.data as { value?: unknown }).value);
        if (!result.ok) {
          const { ok: _ok, ...wire } = result;
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify(wire));
          return;
        }
        const { ok: _ok, ...wire } = result;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(wire));
      });
      return;
    }

    // hdl-bp-05: exponential's multiplier.
    if (req.method === "GET" && req.url === "/backoff-policy/exponential-multiplier") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ value: getBackoffExponentialMultiplier(store) }));
      return;
    }

    if (req.method === "POST" && req.url === "/backoff-policy/exponential-multiplier") {
      handleJsonBody(req, res, (body) => {
        if (!body.ok) {
          writeBodyError(res, body);
          return;
        }
        const result = setBackoffExponentialMultiplier(store, (body.data as { value?: unknown }).value);
        if (!result.ok) {
          const { ok: _ok, ...wire } = result;
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify(wire));
          return;
        }
        const { ok: _ok, ...wire } = result;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(wire));
      });
      return;
    }

    // hdl-bp-05: exponential's ceilingMs.
    if (req.method === "GET" && req.url === "/backoff-policy/exponential-ceiling-ms") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ value: getBackoffExponentialCeilingMs(store) }));
      return;
    }

    if (req.method === "POST" && req.url === "/backoff-policy/exponential-ceiling-ms") {
      handleJsonBody(req, res, (body) => {
        if (!body.ok) {
          writeBodyError(res, body);
          return;
        }
        const result = setBackoffExponentialCeilingMs(store, (body.data as { value?: unknown }).value);
        if (!result.ok) {
          const { ok: _ok, ...wire } = result;
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify(wire));
          return;
        }
        const { ok: _ok, ...wire } = result;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(wire));
      });
      return;
    }

    // PANT-2109: no-reset fallback ladder.
    if (req.method === "GET" && req.url === "/backoff-policy/no-reset-base-ms") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ value: getBackoffNoResetBaseMs(store) }));
      return;
    }

    if (req.method === "POST" && req.url === "/backoff-policy/no-reset-base-ms") {
      handleJsonBody(req, res, (body) => {
        if (!body.ok) {
          writeBodyError(res, body);
          return;
        }
        const result = setBackoffNoResetBaseMs(store, (body.data as { value?: unknown }).value);
        const { ok, ...wire } = result;
        res.writeHead(ok ? 200 : 400, { "content-type": "application/json" });
        res.end(JSON.stringify(wire));
      });
      return;
    }

    // PANT-2109: no-reset fallback ladder.
    if (req.method === "GET" && req.url === "/backoff-policy/no-reset-cap-ms") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ value: getBackoffNoResetCapMs(store) }));
      return;
    }

    if (req.method === "POST" && req.url === "/backoff-policy/no-reset-cap-ms") {
      handleJsonBody(req, res, (body) => {
        if (!body.ok) {
          writeBodyError(res, body);
          return;
        }
        const result = setBackoffNoResetCapMs(store, (body.data as { value?: unknown }).value);
        const { ok, ...wire } = result;
        res.writeHead(ok ? 200 : 400, { "content-type": "application/json" });
        res.end(JSON.stringify(wire));
      });
      return;
    }

    // hdl-desktop-icon-settings: which bundled desktop-app icon concept is
    // preferred. The Node service only persists the preference — it has no
    // way to actually swap the running Tauri process's icon; the Rust
    // sidecar reads this on startup (tray icon: live; Dock icon: next
    // rebuild only, a real macOS/Tauri v2 limitation, not a gap in this
    // implementation).
    if (req.method === "GET" && req.url === "/desktop-icon") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ active: getActiveIcon(store), available: [...DESKTOP_ICONS] }));
      return;
    }

    if (req.method === "POST" && req.url === "/desktop-icon") {
      handleJsonBody(req, res, (body) => {
        if (!body.ok) {
          writeBodyError(res, body);
          return;
        }
        const result = setIcon(store, (body.data as { icon?: unknown }).icon);
        if (!result.ok) {
          const { ok: _ok, ...wire } = result;
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify(wire));
          return;
        }
        const { ok: _ok, ...wire } = result;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(wire));
      });
      return;
    }

    // hdl-icon-reconciliation: real thumbnail preview for the Settings
    // picker -- it previously showed generic emoji standing in for each
    // option, not the actual designed artwork the operator reviewed and
    // picked between. :name is validated against the DESKTOP_ICONS
    // allowlist before touching the filesystem (same discipline as the
    // docs viewer's :slug handling -- never resolve an arbitrary
    // caller-supplied path).
    const iconThumbMatch = req.method === "GET" && req.url?.match(/^\/desktop-icon\/([^/]+)\/thumbnail\.png$/);
    if (iconThumbMatch) {
      const name = decodeURIComponent(iconThumbMatch[1]);
      if (!(DESKTOP_ICONS as readonly string[]).includes(name)) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unknown_icon" }));
        return;
      }
      try {
        const png = readFileSync(join(iconSetsRoot, name, "128x128.png"));
        res.writeHead(200, { "content-type": "image/png", "cache-control": "public, max-age=86400" });
        res.end(png);
      } catch {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "thumbnail_missing" }));
      }
      return;
    }

    // Read-only view of config/routing-policy.yaml (the scored strategy's
    // hand-edited policy file) so the dashboard doesn't require reading YAML
    // to see the active task-type weights/experiments. Loaded fresh on every
    // request (never cached) so a hand-edit is reflected immediately.
    if (req.method === "GET" && req.url === "/routing-policy") {
      try {
        const policy = PolicyLoader.load();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(policy));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "policy_unavailable", message }));
      }
      return;
    }

    // PANT-2954 (heimdall#141): which lane each configured agent should be
    // on now, and the env that puts it there. Read-only: core-api's actuator
    // applies it (PUT /api/agents/{id}/env). Config is re-read per request,
    // like the routing policy above.
    if (req.method === "GET" && req.url === "/agent-failover") {
      const result = getAgentFailover(registry, store);
      if (result.ok) failoverTransitions.observe(result.agents);
      res.writeHead(result.ok ? 200 : 503, { "content-type": "application/json" });
      res.end(JSON.stringify(result.ok ? { configured: result.configured, policy_error: result.policy_error, agents: result.agents } : { error: result.error, message: result.message }));
      return;
    }

    // hdl-rr-03: always scored, regardless of the globally active strategy —
    // a caller hitting this endpoint is explicitly asking for the scored
    // contract (Auriga/Minerva's existing dispatch shape). GET
    // /available-route is the strategy-driven surface; this is not that.
    if (req.method === "POST" && req.url === "/route") {
      handleJsonBody(req, res, (body) => {
        if (!body.ok) {
          writeBodyError(res, body);
          return;
        }
        const data = body.data as {
          task_id?: unknown;
          task_type?: unknown;
          estimated_cost?: unknown;
          work_class?: unknown;
          credential_for?: unknown;
          model?: unknown;
          complexity?: unknown;
          workspace?: unknown;
          priority?: unknown;
          queued_since?: unknown;
          attempt?: unknown;
          tier_pin?: unknown;
          candidate_lanes?: unknown;
        };
        const taskId = typeof data.task_id === "string" ? data.task_id : null;
        const taskType = parseTaskType(typeof data.task_type === "string" ? data.task_type : null);
        if (!taskId || !taskType) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: "invalid_request",
              required: ["task_id", "task_type"],
              allowed_task_types: ["planning", "build", "review"],
            }),
          );
          return;
        }
        const estimatedCost = typeof data.estimated_cost === "number" ? data.estimated_cost : undefined;
        const workClass = typeof data.work_class === "string" && data.work_class.trim() !== "" ? data.work_class.trim() : undefined;
        // PANT-2324: optional complexity, standard when omitted.
        const complexity = parseComplexity(data.complexity);
        if (complexity === null) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_complexity", allowed_complexities: COMPLEXITIES }));
          return;
        }
        // PANT-2325: optional workspace label, recorded for the model-mix report.
        const workspace = typeof data.workspace === "string" ? data.workspace : undefined;
        // PANT-2956: optional priority, queued_since and attempt, recorded on the ledger row.
        const priority = parsePriority(data.priority);
        const queuedSince = parseQueuedSince(data.queued_since);
        const attempt = parseAttempt(data.attempt);
        if (priority === null || queuedSince === null || attempt === null) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(
            JSON.stringify(
              priority === null
                ? { error: "invalid_priority", allowed_priorities: PRIORITIES }
                : queuedSince === null
                  ? { error: "invalid_queued_since", message: "queued_since must be an ISO 8601 timestamp" }
                  : { error: "invalid_attempt", message: "attempt must be a positive integer" },
            ),
          );
          return;
        }
        // PANT-4768: "which credential pays for this run", in the policy's credential_order.
        const optionalName = (value: unknown): string | undefined | null =>
          value === undefined || value === null ? undefined : typeof value === "string" && value.trim() !== "" ? value.trim() : null;
        const credentialFor = optionalName(data.credential_for);
        const model = optionalName(data.model);
        if (credentialFor === null || model === null) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: credentialFor === null ? "invalid_credential_for" : "invalid_model", message: "expected a non-empty string" }));
          return;
        }
        // heimdall#136: route contract v2's tier pin and candidate lane list.
        const tierPin = parseTierPin(data.tier_pin);
        const candidateLanes = parseCandidateLanes(data.candidate_lanes);
        if (tierPin === null || candidateLanes === null) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(
            JSON.stringify(
              tierPin === null
                ? { error: "invalid_tier_pin", allowed_tiers: TIERS }
                : { error: "invalid_candidate_lanes", message: "candidate_lanes must be a non-empty array of lane ids" },
            ),
          );
          return;
        }
        const result = getScoredRoute(
          {
            task_id: taskId, task_type: taskType, estimated_cost: estimatedCost, work_class: workClass, complexity, workspace, priority,
            queued_since: queuedSince, attempt, credential_for: credentialFor, model,
            ...(tierPin !== undefined ? { tier_pin: tierPin } : {}),
            ...(candidateLanes !== undefined ? { candidate_lanes: candidateLanes } : {}),
          },
          registry,
          store,
        );
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(result));
      });
      return;
    }

    // hdl-rof-01: closes the loop RouteLedger was always designed for — a
    // caller that got a decision_id from POST /route reports back what
    // actually happened. 404 for an unrecognized decision id, never a crash.
    const routeOutcomeMatch = req.method === "POST" && req.url?.match(/^\/route\/([^/]+)\/outcome$/);
    if (routeOutcomeMatch) {
      const decisionId = decodeURIComponent(routeOutcomeMatch[1]);
      handleJsonBody(req, res, (body) => {
        if (!body.ok) {
          writeBodyError(res, body);
          return;
        }
        const data = body.data as { outcome?: unknown; actual_cost?: unknown; dispatched_lane?: unknown; agent?: unknown; pass?: unknown; metadata?: unknown };
        const outcome = typeof data.outcome === "string" ? data.outcome : undefined;
        const actualCost = typeof data.actual_cost === "number" ? data.actual_cost : undefined;
        const dispatchedLane = typeof data.dispatched_lane === "string" ? data.dispatched_lane : undefined;
        const agent = typeof data.agent === "string" ? data.agent : undefined;
        const pass = typeof data.pass === "string" ? data.pass : undefined;
        const metadata =
          typeof data.metadata === "object" && data.metadata !== null && !Array.isArray(data.metadata)
            ? (data.metadata as Record<string, JsonValue>)
            : undefined;
        const result = reportRouteOutcome({ decisionId, outcome, actualCost, metadata, dispatchedLane, agent, pass });
        if (!result.ok) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify(result));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(result));
      });
      return;
    }

    if (req.method === "GET" && req.url === "/models/freshness") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(getModelFreshness(store, registry)));
      return;
    }

    // hdl-mc-05: "what models can I actually call right now" — the live,
    // locally-stored, per-installation catalog (see
    // .pHive/epics/hdl-model-catalog/docs/design-discussion.md).
    if (req.method === "GET" && req.url?.startsWith("/models")) {
      const url = new URL(req.url, "http://localhost");
      if (url.pathname !== "/models") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
        return;
      }
      const provider = url.searchParams.get("provider") ?? undefined;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(getModelCatalog(store, provider)));
      return;
    }

    // PANT-1567: which model runs each role (config/model-roles.yaml, synced
    // into the store at startup), and the bake-off triggers/runs behind it.
    if (req.method === "GET" && req.url?.startsWith("/model-roles")) {
      const path = new URL(req.url, "http://localhost").pathname;
      if (path === "/model-roles") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ roles: getModelRoles(store) }));
        return;
      }
      const match = /^\/model-roles\/([\w-]+)$/.exec(path);
      const result = match ? getModelRole(store, match[1]) : null;
      if (!result || !result.ok) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify(result ?? { error: "not_found" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(result.role));
      return;
    }

    if (req.method === "GET" && (req.url === "/bakeoff" || req.url?.startsWith("/bakeoff?"))) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ triggers: store.getBakeoffTriggers(), runs: store.getBakeoffRuns() }));
      return;
    }

    if (req.method === "POST" && req.url === "/models/refresh") {
      refreshCatalog()
        .then((result) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(result));
        })
        .catch(() => {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "refresh_failed" }));
        });
      return;
    }

    const modelEnabledMatch = req.method === "POST" && req.url?.match(/^\/models\/([^/]+)\/([^/]+)$/);
    if (modelEnabledMatch) {
      const provider = decodeURIComponent(modelEnabledMatch[1]);
      const modelId = decodeURIComponent(modelEnabledMatch[2]);
      handleJsonBody(req, res, (body) => {
        if (!body.ok) {
          writeBodyError(res, body);
          return;
        }
        const enabled = (body.data as { enabled?: unknown }).enabled;
        if (typeof enabled !== "boolean") {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "invalid_enabled_value" }));
          return;
        }
        const result = setModelEnabled(store, provider, modelId, enabled);
        if (!result.ok) {
          const { ok: _ok, ...wire } = result;
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify(wire));
          return;
        }
        const { ok: _ok, ...wire } = result;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(wire));
      });
      return;
    }

    const refreshMatch = req.method === "POST" && req.url?.match(/^\/lanes\/([^/]+)\/refresh$/);
    if (refreshMatch) {
      const laneId = decodeURIComponent(refreshMatch[1]);
      if (!refreshLane) {
        res.writeHead(501, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "refresh_not_configured" }));
        return;
      }
      if (!registry.get(laneId)) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unknown_lane", lane_id: laneId }));
        return;
      }
      refreshLane(laneId)
        .then(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ lane_id: laneId, refreshed: true }));
        })
        .catch((err) => {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "refresh_failed", message: String(err) }));
        });
      return;
    }

    // hdl-lo-01: manual lane override — routes through the SAME
    // ControlAdapter.reconcile() decision as automatic status-driven
    // actuation (see MulticaControlAdapter's desiredEnabled computation),
    // not a separate mechanism. Takes effect immediately: a changed override
    // emits lane.status_changed (PANT-827), which triggers reconcile().
    const overrideMatch = req.method === "POST" && req.url?.match(/^\/lanes\/([^/]+)\/override$/);
    if (overrideMatch) {
      const laneId = decodeURIComponent(overrideMatch[1]);
      handleJsonBody(req, res, (body) => {
        if (!body.ok) {
          writeBodyError(res, body);
          return;
        }
        const { state, reason, until } = body.data as { state?: unknown; reason?: unknown; until?: unknown };
        const result = setLaneOverride(registry, store, laneId, state, reason, until);
        if (!result.ok) {
          const status = result.error === "unknown_lane" ? 404 : 400;
          const { ok: _ok, ...wire } = result;
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(wire));
          return;
        }
        const { ok: _ok, ...wire } = result;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(wire));
      });
      return;
    }

    // hdl-lm-03: manual reset_at ("change the times") — mirrors the
    // override route exactly. Scheduling-only: InProcessScheduler prefers
    // this over the sensed reset_at (hdl-rar-01); does not touch
    // ControlAdapter/ReconcileContext/Argus.
    const resetAtMatch = req.method === "POST" && req.url?.match(/^\/lanes\/([^/]+)\/reset-at$/);
    if (resetAtMatch) {
      const laneId = decodeURIComponent(resetAtMatch[1]);
      handleJsonBody(req, res, (body) => {
        if (!body.ok) {
          writeBodyError(res, body);
          return;
        }
        const resetAt = (body.data as { reset_at?: unknown }).reset_at;
        const result = setLaneResetAt(registry, store, laneId, resetAt);
        if (!result.ok) {
          const status = result.error === "unknown_lane" ? 404 : 400;
          const { ok: _ok, ...wire } = result;
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(wire));
          return;
        }
        const { ok: _ok, ...wire } = result;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(wire));
      });
      return;
    }

    // hdl-bp-01: manual headroom — live-editable per-lane scoring input,
    // same route shape as /reset-at above. Wins over LaneRegistry's
    // env-var-parsed default in ScoredStrategy's headroom_floor gating
    // (src/core/routing-strategies/scored-strategy.ts). Rejects a
    // non-finite/negative headroom with a structured 400 — never silently
    // drops the lane the way a malformed startup-time env var does (grill
    // finding U1).
    const headroomMatch = req.method === "POST" && req.url?.match(/^\/lanes\/([^/]+)\/headroom$/);
    if (headroomMatch) {
      const laneId = decodeURIComponent(headroomMatch[1]);
      handleJsonBody(req, res, (body) => {
        if (!body.ok) {
          writeBodyError(res, body);
          return;
        }
        const headroom = (body.data as { headroom?: unknown }).headroom;
        const result = setLaneHeadroom(registry, store, laneId, headroom);
        if (!result.ok) {
          const status = result.error === "unknown_lane" ? 404 : 400;
          const { ok: _ok, ...wire } = result;
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(wire));
          return;
        }
        const { ok: _ok, ...wire } = result;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(wire));
      });
      return;
    }

    // hdl-bp-01: manual cost tier — same route shape and validation
    // discipline as /headroom above.
    const costTierMatch = req.method === "POST" && req.url?.match(/^\/lanes\/([^/]+)\/cost-tier$/);
    if (costTierMatch) {
      const laneId = decodeURIComponent(costTierMatch[1]);
      handleJsonBody(req, res, (body) => {
        if (!body.ok) {
          writeBodyError(res, body);
          return;
        }
        const costTier = (body.data as { cost_tier?: unknown }).cost_tier;
        const result = setLaneCostTier(registry, store, laneId, costTier);
        if (!result.ok) {
          const status = result.error === "unknown_lane" ? 404 : 400;
          const { ok: _ok, ...wire } = result;
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(wire));
          return;
        }
        const { ok: _ok, ...wire } = result;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(wire));
      });
      return;
    }

    const tierMatch = req.method === "POST" && req.url?.match(/^\/lanes\/([^/]+)\/tier$/);
    if (tierMatch) {
      const laneId = decodeURIComponent(tierMatch[1]);
      handleJsonBody(req, res, (body) => {
        if (!body.ok) {
          writeBodyError(res, body);
          return;
        }
        const tier = (body.data as { tier?: unknown } | null)?.tier;
        const result = setLaneTier(registry, store, laneId, tier);
        if (!result.ok) {
          const status = result.error === "unknown_lane" ? 404 : 400;
          const { ok: _ok, ...wire } = result;
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(wire));
          return;
        }
        const { ok: _ok, ...wire } = result;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(wire));
      });
      return;
    }

    // hdl-rr-04: multi-account rotation status/action, one provider at a
    // time. Only present for providers with 2+ credentialed lanes — a
    // provider with 0 or 1 (or entirely unrecognized) reports
    // unknown_provider, never a crash.
    const rotationStatusMatch = req.method === "GET" && req.url?.match(/^\/rotation\/([^/]+)$/);
    if (rotationStatusMatch) {
      const provider = decodeURIComponent(rotationStatusMatch[1]);
      const result = getRotationStatus(rotationControllers, provider);
      const status = result.ok ? 200 : result.error === "unknown_provider" ? 404 : 409;
      const { ok: _ok, ...wire } = result;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(wire));
      return;
    }

    const rotationRotateMatch = req.method === "POST" && req.url?.match(/^\/rotation\/([^/]+)\/rotate$/);
    if (rotationRotateMatch) {
      const provider = decodeURIComponent(rotationRotateMatch[1]);
      const result = rotateProvider(rotationControllers, provider);
      const status = result.ok ? 200 : result.error === "unknown_provider" ? 404 : 409;
      const { ok: _ok, ...wire } = result;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(wire));
      return;
    }

    // heimdall#142 slice 2: a lane's models (enabled / available / tier).
    const laneModelsMatch = req.method === "GET" && req.url?.match(/^\/lanes\/([^/]+)\/models$/);
    if (laneModelsMatch) {
      const result = listLaneModels(registry, store, decodeURIComponent(laneModelsMatch[1]));
      const { ok, ...wire } = result;
      res.writeHead(ok ? 200 : 404, { "content-type": "application/json" });
      res.end(JSON.stringify(wire));
      return;
    }

    // heimdall#142 slice 2: turn one model in a lane off or on, with an
    // optional expiry. Body: { enabled: true | false | null, reason?, until? }.
    const laneModelToggleMatch = req.method === "POST" && req.url?.match(/^\/lanes\/([^/]+)\/models\/([^/]+)$/);
    if (laneModelToggleMatch) {
      const laneId = decodeURIComponent(laneModelToggleMatch[1]);
      const modelId = decodeURIComponent(laneModelToggleMatch[2]);
      handleJsonBody(req, res, (body) => {
        if (!body.ok) {
          writeBodyError(res, body);
          return;
        }
        const { enabled, reason, until } = body.data as { enabled?: unknown; reason?: unknown; until?: unknown };
        const result = setLaneModelEnabled(registry, store, laneId, modelId, enabled, reason, until);
        const { ok, ...wire } = result;
        const httpStatus = ok ? 200 : result.error === "unknown_lane" || result.error === "unknown_model" ? 404 : 400;
        res.writeHead(httpStatus, { "content-type": "application/json" });
        res.end(JSON.stringify(wire));
      });
      return;
    }

    // heimdall#142 slice 5: max-usage mode per account lane.
    // GET /max-usage lists every lane; GET /lanes/:id/max-usage one lane.
    if (req.method === "GET" && req.url === "/max-usage") {
      const { ok: _ok, ...wire } = getMaxUsageReport(registry, store);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(wire));
      return;
    }
    const loan = req.url?.match(/^\/lanes\/([^/]+)\/(lending|subscription-usage)$/);
    if (loan && (req.method === "POST" || req.method === "GET")) {
      const lane = registry.get(decodeURIComponent(loan[1]));
      if (!lane || !subscription(lane)) return json(res, 404, { error: "unknown_subscription" });
      if (req.method === "GET") return json(res, 200, lendingStatus(store, lane));
      // Even local development's open-write mode cannot grant consent or report idle.
      if (operatorToken.mode === "open") return json(res, 403, { error: "operator_required" });
      handleJsonBody(req, res, (body) => {
        if (!body.ok) return writeBodyError(res, body);
        if (!body.data || typeof body.data !== "object" || Array.isArray(body.data)) return json(res, 400, { error: "invalid_input" });
        const input = body.data as Record<string, unknown>;
        const ok = loan[2] === "lending" ? setLending(store, lane, input) : observeSubscription(store, lane, input);
        if (!ok) return json(res, 400, { error: "invalid_or_outdated_report_or_policy" });
        json(res, 200, lendingStatus(store, lane));
      });
      return;
    }

    const maxUsageGetMatch = req.method === "GET" && req.url?.match(/^\/lanes\/([^/]+)\/max-usage$/);
    if (maxUsageGetMatch) {
      const result = getMaxUsageReport(registry, store, decodeURIComponent(maxUsageGetMatch[1]));
      const { ok, ...wire } = result;
      res.writeHead(ok ? 200 : 404, { "content-type": "application/json" });
      res.end(JSON.stringify(ok ? result.lanes[0] : wire));
      return;
    }
    // Body: { enabled: true, until, reason? } to turn on, { enabled: false } to turn off.
    const maxUsageSetMatch = req.method === "POST" && req.url?.match(/^\/lanes\/([^/]+)\/max-usage$/);
    if (maxUsageSetMatch) {
      const laneId = decodeURIComponent(maxUsageSetMatch[1]);
      handleJsonBody(req, res, (body) => {
        if (!body.ok) {
          writeBodyError(res, body);
          return;
        }
        const data = typeof body.data === "object" && body.data !== null && !Array.isArray(body.data) ? (body.data as Record<string, unknown>) : {};
        const result = setMaxUsage(registry, store, laneId, data);
        const { ok, ...wire } = result;
        const httpStatus = ok ? 200 : result.error === "unknown_lane" ? 404 : result.error === "invalid_policy" ? 503 : 400;
        res.writeHead(httpStatus, { "content-type": "application/json" });
        res.end(JSON.stringify(wire));
      });
      return;
    }

    // heimdall#142: operator clear of one recorded limit.
    const clearLimitMatch = req.method === "POST" && req.url?.match(/^\/lanes\/([^/]+)\/limits\/clear$/);
    if (clearLimitMatch) {
      const laneId = decodeURIComponent(clearLimitMatch[1]);
      handleJsonBody(req, res, (body) => {
        if (!body.ok) {
          writeBodyError(res, body);
          return;
        }
        const { kind } = body.data as { kind?: unknown };
        const result = clearLaneLimit(registry, store, laneId, kind);
        const { ok, ...wire } = result;
        const httpStatus = ok ? 200 : result.error === "invalid_kind" ? 400 : 404;
        res.writeHead(httpStatus, { "content-type": "application/json" });
        res.end(JSON.stringify(wire));
      });
      return;
    }

    // PANT-185: passive lane-status push — external observers (Pantheon's
    // quota-failure watcher) send PATCH /lanes/:id with { status: "..." }
    // to update Heimdall's StateStore immediately, without waiting for the
    // next active probe cycle.  signal_source is fixed to "passive" so the
    // dashboard / CLI can distinguish pushed updates from probed ones.
    const laneStatusPushMatch = req.method === "PATCH" && req.url?.match(/^\/lanes\/([^/]+)$/);
    if (laneStatusPushMatch) {
      const laneId = decodeURIComponent(laneStatusPushMatch[1]);
      handleJsonBody(req, res, (body) => {
        if (!body.ok) {
          writeBodyError(res, body);
          return;
        }
        const { status, error } = body.data as { status?: unknown; error?: unknown };
        const result = pushLaneStatus(registry, store, laneId, status, error);
        if (!result.ok) {
          const httpStatus = result.error === "unknown_lane" ? 404 : 400;
          const { ok: _ok, ...wire } = result;
          res.writeHead(httpStatus, { "content-type": "application/json" });
          res.end(JSON.stringify(wire));
          return;
        }
        const { ok: _ok, ...wire } = result;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(wire));
      });
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  };

  // heimdall#95: a synchronous throw in any route answers that one request
  // with an error; it never reaches the process as an uncaught exception.
  const dispatch = (req: IncomingMessage, res: ServerResponse): void => {
    try {
      handleRequest(req, res);
    } catch (err) {
      sendHandlerError(res, err);
    }
  };
  const server = createServer((req, res) => {
    // PANT-3819: the chat routes take an app token and answer only local
    // requests (chat-routes.ts); an app never holds the operator token.
    try {
      if (chat.handlePublic(req, res)) return;
    } catch (err) {
      sendHandlerError(res, err);
      return;
    }
    // PANT-2108: every write (any method but GET/HEAD/OPTIONS) needs the
    // Pantheon operator token, checked before any route sees the request.
    if (!requiresOperatorToken(req.method)) {
      dispatch(req, res);
      return;
    }
    operatorToken.check(req).then(
      (verdict) => {
        if (verdict.ok) {
          dispatch(req, res);
          return;
        }
        const route = `${req.method} ${(req.url ?? "").split("?")[0]}`;
        console.warn(verdict.problem === "unconfigured"
          ? `[operator-token] operator token unavailable; rejecting ${route} (503)`
          : `[operator-token] operator token ${verdict.problem} on ${route} (refused 401)`);
        json(res, verdict.status, { error: verdict.error });
      },
      (err) => sendHandlerError(res, err),
    );
  });
  server.once("listening", () => {
    checkMulticaHealth();
    if (scheduleModelRefresh) {
      refreshCatalogInBackground();
      const catalogTimer = setInterval(refreshCatalogInBackground, MODEL_REFRESH_INTERVAL_MS).unref();
      server.once("close", () => clearInterval(catalogTimer));
    }
    const timer = setInterval(checkMulticaHealth, MULTICA_HEALTH_INTERVAL_MS).unref();
    server.once("close", () => {
      clearInterval(timer);
      multicaHealthLifetime.abort();
      catalogLifetime.abort();
    });
  });
  openEventStreams.set(server, eventStreams);
  return server;
}

const isMainModule =
  process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`;

if (isMainModule) {
  const store = new StateStore(resolveDefaultDbPath());
  RunnerPolicy.resetHealthWindow(store);
  const registry = buildLaneRegistry(process.env, store);
  const port = Number(process.env.PORT ?? 4870);
  createHttpServer(registry, store, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, true).listen(port, () => {
    console.log(`heimdall dev server listening on http://localhost:${port}`);
  });
}
