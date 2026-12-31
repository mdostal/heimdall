#!/usr/bin/env node
// CLI surface for the LaneRouterContract (REQ-05) — calls the same shared
// getLaneStatuses() core function as http-server.ts and mcp-server.ts; no
// duplicated query logic. `--format table` for a human-readable table,
// JSON (default) for scripting.

import { setLaneTier } from "../core/lane-tier.js";
import { buildLaneRegistry, getLaneStatuses } from "./http-server.js";
import { StateStore, resolveDefaultDbPath } from "../core/state-store.js";
import type { LaneStatus } from "../core/status-model.js";
import type { SignalState } from "../core/signal-state.js";
import { runReportCommand, runRouteCommand, runRouteOutcomeCommand } from "../cli/route-command.js";
import { useRouteLedgerPath } from "../core/route-selector.js";
import { runAgentCommand } from "../cli/agent-command.js";
import { runBakeoffCommand } from "../cli/bakeoff-command.js";
import { getStatusView, renderStatusText } from "../core/status-view.js";

// PANT-823: getLaneStatuses() always sets signal_state; optional here so a
// bare LaneStatus (tests, older callers) still renders, as "-".
type CliLane = LaneStatus & { signal_state?: SignalState };

export function formatAsTable(lanes: readonly CliLane[]): string {
  if (lanes.length === 0) return "No lanes configured.";

  const headers = ["LANE_ID", "PROVIDER", "STATUS", "SIGNAL", "RESET_AT", "REASON", "LAST_UPDATED", "SOURCE"];
  const rows = lanes.map((lane) => [
    lane.lane_id,
    lane.provider,
    lane.status,
    lane.signal_state ?? "-",
    lane.reset_at ?? "-",
    lane.reason ?? "-",
    lane.last_updated,
    lane.signal_source,
  ]);
  const widths = headers.map((header, col) =>
    Math.max(header.length, ...rows.map((row) => row[col].length)),
  );
  const formatRow = (cells: string[]) => cells.map((cell, i) => cell.padEnd(widths[i])).join("  ");

  return [formatRow(headers), ...rows.map(formatRow)].join("\n");
}

export function formatAsJson(lanes: readonly CliLane[]): string {
  return JSON.stringify(lanes, null, 2);
}

export type OutputFormat = "json" | "table";

export function renderLanes(lanes: readonly CliLane[], format: OutputFormat): string {
  return format === "table" ? formatAsTable(lanes) : formatAsJson(lanes);
}

export function parseFormatFlag(argv: string[]): OutputFormat {
  const index = argv.indexOf("--format");
  const value = index !== -1 ? argv[index + 1] : undefined;
  return value === "table" ? "table" : "json";
}

const isMainModule =
  process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`;

if (isMainModule) {
  const args = process.argv.slice(2);
  const command = args[0] && !args[0].startsWith("--") ? args[0] : "lanes";

  // PANT-1567: async, opens its own store only when it needs one.
  if (command === "bakeoff") {
    runBakeoffCommand(args.slice(1)).then(
      (code) => process.exit(code),
      (error) => {
        console.error(error instanceof Error ? error.message : String(error));
        process.exit(1);
      },
    );
  } else {

  const store = new StateStore(resolveDefaultDbPath());
  const registry = buildLaneRegistry(process.env, store);
  
  try {
    if (command === "lanes" && args[1] === "set-tier") {
      const result = setLaneTier(registry, store, args[2] ?? "", args[3] === "auto" ? null : args[3]);
      console.log(JSON.stringify(result, null, 2));
      process.exitCode = result.ok ? 0 : 1;
    } else if (command === "route") {
      runRouteCommand(args.slice(1), registry, store);
    } else if (command === "report") {
      // PANT-2325: reads the same ledger file the service writes.
      useRouteLedgerPath(resolveDefaultDbPath());
      process.exitCode = runReportCommand(args.slice(1));
    } else if (command === "route-outcome") {
      runRouteOutcomeCommand(args.slice(1));
    } else if (command === "agent") {
      runAgentCommand(args.slice(1));
    } else if (command === "status") {
      // heimdall#142 slice 6: limits / models / mode / swaps / alerts.
      const view = getStatusView(registry, store);
      console.log(parseFormatFlag(args) === "table" ? renderStatusText(view) : JSON.stringify(view, null, 2));
    } else {
      const lanes = getLaneStatuses(registry, store);
      console.log(renderLanes(lanes, parseFormatFlag(args)));
    }
  } finally {
    store.close();
  }
  }
}
