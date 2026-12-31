import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createHttpServer } from "./http-server.js";
import { callRouteReportOutcomeTool, listLaneToolsDescriptor, ROUTE_REPORT_OUTCOME_TOOL_NAME } from "./mcp-server.js";
import { runRouteOutcomeCommand } from "../cli/route-command.js";
import { LaneRegistry } from "../core/lane-registry.js";
import { StateStore } from "../core/state-store.js";
import { RouteLedger } from "../core/routing/route-ledger.js";
import { closeRouteLedgers, getScoredRoute, onRouteOutcome, reportRouteOutcome, useRouteLedgerPath } from "../core/route-selector.js";
import { RouteOutcomeTracker, routeOutcomeToPassiveResponse } from "../core/signal-sources/route-outcome.js";
import { TEST_OPERATOR_TOKEN, useTestOperatorToken } from "../../test/helpers/operator-token.js";

useTestOperatorToken();

for (const surface of ["core", "HTTP", "MCP", "CLI", "CLI equals"] as const) {
  for (const dispatchedLane of ["codex-a", "other-lane", undefined]) {
    test(`${surface}: outcome attribution for dispatched lane ${dispatchedLane ?? "absent"}`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "heimdall-attribution-"));
      const dbPath = join(dir, "state.db");
      useRouteLedgerPath(dbPath);
      const ledger = new RouteLedger(dbPath);
      const store = new StateStore(":memory:");
      const registry = new LaneRegistry([{ lane_id: "codex-a", provider: "codex", credential_ref: "TOKEN" }], { resolve: () => "secret" });
      store.recordStatus({ lane_id: "codex-a", status: "up", reset_at: null, reason: null, signal_source: "active_probe", observed_at: new Date().toISOString() });
      const tracker = new RouteOutcomeTracker();
      let events = 0;
      const unsubscribe = onRouteOutcome((event) => {
        events++;
        const signal = routeOutcomeToPassiveResponse(event, new Date());
        if (signal) tracker.record(event.laneId, signal);
      });
      try {
        const route = getScoredRoute({ task_id: "attribution", task_type: "build" }, registry, store);
        assert.equal(route.chosen_lane, "codex-a");
        const decisionId = route.decision_id!;
        const body = { outcome: "success", dispatched_lane: dispatchedLane, agent: "builder", pass: "review" };
        if (surface === "core") {
          assert.deepEqual(reportRouteOutcome({ decisionId, outcome: "success", dispatchedLane, agent: "builder", pass: "review" }), { ok: true });
        } else if (surface === "MCP") {
          assert.deepEqual(JSON.parse(callRouteReportOutcomeTool({ decision_id: decisionId, ...body }).content[0].text), { ok: true });
        } else if (surface.startsWith("CLI")) {
          const args = Object.entries({ "decision-id": decisionId, outcome: "success", "dispatched-lane": dispatchedLane, agent: "builder", pass: "review" })
            .filter(([, value]) => value !== undefined)
            .flatMap(([key, value]) => surface === "CLI equals" ? [`--${key}=${value}`] : [`--${key}`, value!]);
          runRouteOutcomeCommand(args);
        } else {
          const server = createHttpServer(registry, store);
          await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
          try {
            const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/route/${decisionId}/outcome`, {
              method: "POST", headers: { "content-type": "application/json", "X-Pantheon-Operator-Token": TEST_OPERATOR_TOKEN }, body: JSON.stringify(body),
            });
            assert.equal(response.status, 200);
            assert.deepEqual(await response.json(), { ok: true });
          } finally {
            await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
          }
        }
        const recorded = ledger.getDecision(decisionId)!.outcome!;
        const attributed = dispatchedLane === "codex-a";
        assert.equal(recorded.outcome, "success");
        assert.equal(recorded.dispatchedLane, dispatchedLane ?? null);
        assert.equal(recorded.agent, "builder");
        assert.equal(recorded.pass, "review");
        assert.equal(recorded.attributed, attributed);
        assert.equal(events, attributed ? 1 : 0);
        assert.deepEqual(tracker.take("codex-a"), attributed ? { ok: true, classifiedStatus: "up" } : null);
        assert.equal(tracker.take("other-lane"), null);
        // A later legacy report must clear previous attribution, including the stored lane.
        reportRouteOutcome({ decisionId, outcome: "failure" });
        assert.equal(ledger.getDecision(decisionId)!.outcome!.attributed, false);
        assert.equal(ledger.getDecision(decisionId)!.outcome!.dispatchedLane, null);
        assert.equal(events, attributed ? 1 : 0);
      } finally {
        unsubscribe();
        store.close();
        ledger.close();
        closeRouteLedgers();
        useRouteLedgerPath(":memory:");
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
}

test("MCP advertises outcome attribution fields as strings", () => {
  const tool = listLaneToolsDescriptor().find((entry) => entry.name === ROUTE_REPORT_OUTCOME_TOOL_NAME)!;
  for (const key of ["dispatched_lane", "agent", "pass"]) {
    assert.equal((tool.inputSchema.properties as Record<string, { type: string }>)[key].type, "string");
  }
});
