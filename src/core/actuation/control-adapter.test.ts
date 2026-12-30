import { test } from "node:test";
import assert from "node:assert/strict";
import { StubControlAdapter } from "./control-adapter.js";
import { LaneRegistry } from "../lane-registry.js";

const lane = new LaneRegistry([{ lane_id: "demo", provider: "claude", credential_ref: "TOKEN" }], { resolve: () => "fake" }).list()[0];

test("records the initial desired state and subsequent transitions without hypothetical actuation logs", async () => {
  const adapter = new StubControlAdapter();
  await adapter.reconcile(lane, "up");
  assert.equal(adapter.getRecordedDecisions().get("demo")?.runner_mode, "enabled");
  await adapter.reconcile(lane, "degraded");
  assert.equal(adapter.getRecordedDecisions().get("demo")?.runner_mode, "throttled");
  await adapter.reconcile(lane, "down", { reason: "provider outage", reset_at: null });
  assert.equal(adapter.getRecordedDecisions().get("demo")?.runner_mode, "archived");
  assert.equal(adapter.getRecordedDecisions().get("demo")?.reason, "provider outage");
  await adapter.reconcile(lane, "down", { reason: null, reset_at: null, manualOverride: "disabled" });
  assert.equal(adapter.getRecordedDecisions().get("demo")?.runner_mode, "paused");
});

test("records the full shared policy result in the daemon path", async () => {
  const desired = { runner_mode: "archived", failover: { lane: "backup" }, return_home: false, reason: "quota", decided_at: new Date().toISOString() } as const;
  const adapter = new StubControlAdapter(() => desired);
  await adapter.reconcile(lane, "down");
  assert.deepEqual(adapter.getRecordedDecisions().get("demo"), desired);
});
