// CLI surface for the scored routing contract (hdl-rr-03, restored against
// the refactored routing-strategies interface) — a thin wrapper around the
// same getScoredRoute() shared function POST /route and MCP route_selection
// use. No duplicated scoring/ledger/experiment-arm logic.

import {
  getScoredRoute, reportRouteOutcome, parseTaskType,
  parseAttempt, parseCandidateLanes, parsePriority, parseQueuedSince, parseTierPin, PRIORITIES,
} from "../core/route-selector.js";
import { TIERS } from "../core/routing/class-policy.js";
import type { LaneRegistry } from "../core/lane-registry.js";
import type { StateStore } from "../core/state-store.js";
import { describeCause } from "../core/model-swap.js";
import { getModelMixReport } from "../core/route-selector.js";
import { parseComplexity } from "../core/routing/complexity.js";
import { MAX_REPORT_DAYS, parseReportDays, renderModelMixReport } from "../core/routing/model-mix-report.js";

export function runRouteCommand(args: string[], registry: LaneRegistry, store: StateStore): void {
  let taskId = "";
  let rawTaskType = "";
  let estimatedCost: number | undefined;
  let workClass: string | undefined;
  let rawComplexity: string | undefined;
  let workspace: string | undefined;
  let jsonMode = false;
  // heimdall#136: route contract v2 flags.
  const v2: Record<string, string | undefined> = {};
  const V2_FLAGS = ["priority", "queued-since", "attempt", "tier-pin", "candidate-lanes"];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--json") {
      jsonMode = true;
    } else if (arg.startsWith("--task-id=")) {
      taskId = arg.split("=")[1];
    } else if (arg === "--task-id") {
      taskId = args[++i];
    } else if (arg.startsWith("--task-type=")) {
      rawTaskType = arg.split("=")[1];
    } else if (arg === "--task-type") {
      rawTaskType = args[++i];
    } else if (arg.startsWith("--estimated-cost=")) {
      estimatedCost = Number(arg.split("=")[1]);
    } else if (arg === "--estimated-cost") {
      estimatedCost = Number(args[++i]);
    } else if (arg.startsWith("--work-class=")) {
      workClass = arg.split("=")[1] || undefined;
    } else if (arg === "--work-class") {
      workClass = args[++i] || undefined;
    } else if (arg.startsWith("--complexity=")) {
      rawComplexity = arg.split("=")[1];
    } else if (arg === "--complexity") {
      rawComplexity = args[++i];
    } else if (arg.startsWith("--workspace=")) {
      workspace = arg.split("=")[1] || undefined;
    } else if (arg === "--workspace") {
      workspace = args[++i] || undefined;
    } else {
      const flag = V2_FLAGS.find((name) => arg === `--${name}` || arg.startsWith(`--${name}=`));
      if (flag) v2[flag] = arg === `--${flag}` ? args[++i] : arg.slice(flag.length + 3);
    }
  }

  if (!taskId || !rawTaskType) {
    console.error(
      "Usage: heimdall route --task-type=<type> --task-id=<id> [--work-class=<class>] [--complexity=standard|complex] [--workspace=<name>] [--estimated-cost=<cost>]" +
        " [--priority=p0|p1|p2|p3] [--queued-since=<iso>] [--attempt=<n>] [--tier-pin=premium|standard|economy] [--candidate-lanes=<lane,lane>] [--json]",
    );
    process.exit(1);
  }

  const taskType = parseTaskType(rawTaskType);
  if (!taskType) {
    console.error(`Invalid task-type: ${rawTaskType}`);
    process.exit(1);
  }

  const complexity = parseComplexity(rawComplexity);
  if (complexity === null) {
    console.error(`Invalid complexity: ${rawComplexity} (expected standard or complex)`);
    process.exit(1);
  }

  const priority = parsePriority(v2["priority"]);
  if (priority === null) fail(`Invalid priority: ${v2["priority"]} (expected ${PRIORITIES.join(", ")})`);
  const queuedSince = parseQueuedSince(v2["queued-since"]);
  if (queuedSince === null) fail(`Invalid queued-since: ${v2["queued-since"]} (expected an ISO 8601 timestamp)`);
  const attempt = v2["attempt"] === undefined ? undefined : parseAttempt(Number(v2["attempt"]));
  if (attempt === null) fail(`Invalid attempt: ${v2["attempt"]} (expected a positive integer)`);
  const tierPin = parseTierPin(v2["tier-pin"]);
  if (tierPin === null) fail(`Invalid tier-pin: ${v2["tier-pin"]} (expected ${TIERS.join(", ")})`);
  const candidateLanes = parseCandidateLanes(v2["candidate-lanes"]);
  if (candidateLanes === null) fail(`Invalid candidate-lanes: ${v2["candidate-lanes"]} (expected a comma-separated list of lane ids)`);

  const result = getScoredRoute(
    {
      task_id: taskId, task_type: taskType, estimated_cost: estimatedCost, work_class: workClass, complexity, workspace,
      ...(priority ? { priority } : {}),
      ...(queuedSince ? { queued_since: queuedSince } : {}),
      ...(attempt ? { attempt } : {}),
      ...(tierPin ? { tier_pin: tierPin } : {}),
      ...(candidateLanes ? { candidate_lanes: candidateLanes } : {}),
    },
    registry,
    store,
  );

  if (jsonMode) {
    console.error(JSON.stringify(result, null, 2));
    console.log(result.chosen_lane ?? "null");
  } else {
    console.log(`Chosen Lane: ${result.chosen_lane ?? "None"}`);
    if (result.model) {
      const swap = result.model_swap ? ` (swapped from ${result.preferred_model}: ${describeCause(result.model_swap.cause)})` : "";
      console.log(`Model: ${result.model}${swap}`);
    }
    if (result.verdict === "queue") console.log(`Verdict: queue until ${result.retry_after ?? result.resets_at ?? "unknown"}`);
    if (result.verdict === "downgrade") console.log(`Verdict: downgrade (${result.downgrade_reason ?? "no reason recorded"})`);
    if (result.verdict === "no_route" && result.class_policy) console.log(`Verdict: no_route (no lane in scope serves the ${result.class_policy.tier_floor} floor)`);
    console.log(`Rationale: ${result.rationale}`);
  }
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

// hdl-rof-02: thin wrapper around the same reportRouteOutcome() shared
// function POST /route/:decisionId/outcome and MCP
// heimdall.route.reportOutcome use. No duplicated ledger logic.
export function runRouteOutcomeCommand(args: string[]): void {
  let decisionId = "";
  let outcome: string | undefined;
  let actualCost: number | undefined;
  let dispatchedLane: string | undefined;
  let agent: string | undefined;
  let pass: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith("--dispatched-lane=")) {
      dispatchedLane = arg.slice("--dispatched-lane=".length);
    } else if (arg === "--dispatched-lane") {
      dispatchedLane = args[++i];
    } else if (arg.startsWith("--agent=")) {
      agent = arg.slice("--agent=".length);
    } else if (arg === "--agent") {
      agent = args[++i];
    } else if (arg.startsWith("--pass=")) {
      pass = arg.slice("--pass=".length);
    } else if (arg === "--pass") {
      pass = args[++i];
    } else if (arg.startsWith("--decision-id=")) {
      decisionId = arg.split("=")[1];
    } else if (arg === "--decision-id") {
      decisionId = args[++i];
    } else if (arg.startsWith("--outcome=")) {
      outcome = arg.split("=")[1];
    } else if (arg === "--outcome") {
      outcome = args[++i];
    } else if (arg.startsWith("--actual-cost=")) {
      actualCost = Number(arg.split("=")[1]);
    } else if (arg === "--actual-cost") {
      actualCost = Number(args[++i]);
    }
  }

  if (!decisionId) {
    console.error("Usage: heimdall route-outcome --decision-id=<id> [--outcome=<value>] [--actual-cost=<cost>] [--dispatched-lane=<lane>] [--agent=<agent>] [--pass=<pass>]");
    process.exit(1);
  }

  const result = reportRouteOutcome({ decisionId, outcome, actualCost, dispatchedLane, agent, pass });
  if (!result.ok) {
    console.error(`Failed to report outcome: ${result.error}`);
    process.exit(1);
  }
  console.log(`Outcome recorded for decision ${decisionId}.`);
}

// PANT-2325: `heimdall report model-mix [--days N] [--format table|json]` —
// the same getModelMixReport() GET /reports/model-mix serves. Returns the exit code.
export function runReportCommand(args: string[], log: (line: string) => void = console.log, error: (line: string) => void = console.error): number {
  const [kind, ...rest] = args;
  if (kind !== "model-mix") {
    error("Usage: heimdall report model-mix [--days=<1-90>] [--format=table|json]");
    return 1;
  }
  let rawDays: string | undefined;
  let format = "json";
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg.startsWith("--days=")) rawDays = arg.split("=")[1];
    else if (arg === "--days") rawDays = rest[++i];
    else if (arg.startsWith("--format=")) format = arg.split("=")[1];
    else if (arg === "--format") format = rest[++i] ?? "json";
  }
  const days = parseReportDays(rawDays);
  if (days === null) {
    error(`Invalid --days: ${rawDays} (expected an integer from 1 to ${MAX_REPORT_DAYS})`);
    return 1;
  }
  const report = getModelMixReport(days);
  log(format === "table" ? renderModelMixReport(report) : JSON.stringify(report, null, 2));
  return 0;
}
