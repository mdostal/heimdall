import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { buildLaneRegistry, createHttpServer, getLaneStatuses } from "./http-server.js";
import { StateStore } from "../core/state-store.js";

test("GET /lanes publishes desired for every row, preserves status, and recomputes after override/limit/target changes", async () => {
  const store = new StateStore(":memory:");
  const registry = buildLaneRegistry({ HEIMDALL_LANES_JSON: JSON.stringify([
    { lane_id: "home", provider: "claude", credential_ref: "TOKEN", failover: { to: ["backup"], return_after_ms: 0 } },
    { lane_id: "backup", provider: "claude", credential_ref: "TOKEN" },
    { lane_id: "missing", provider: "claude", credential_ref: "ABSENT" },
  ]), TOKEN: "secret-not-for-api" }, store);
  const now = new Date();
  getLaneStatuses(registry, store, undefined, now);
  const status = (lane_id: string, value: "up" | "down") => store.recordStatus({ lane_id, status: value, reset_at: null, reason: null, signal_source: "active_probe", observed_at: now.toISOString() });
  status("home", "down"); status("backup", "up");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/lanes`);
    assert.equal(response.status, 200);
    const rows = await response.json();
    assert.equal(rows.length, 3);
    for (const row of rows) {
      assert.ok(row.desired.decided_at);
      assert.equal(typeof row.desired.return_home, "boolean");
      assert.equal(typeof row.effective_enabled, "boolean");
    }
    assert.equal(rows.find((row: any) => row.lane_id === "home").status, "down");
    assert.deepEqual(rows.find((row: any) => row.lane_id === "home").desired.failover, { lane: "backup" });
    assert.doesNotMatch(JSON.stringify(rows), /secret-not-for-api/);
    const desired = () => getLaneStatuses(registry, store, undefined, now).find((row) => row.lane_id === "home")!.desired;
    store.setManualOverride("backup", "disabled");
    assert.equal(desired().failover, null);
    store.setManualOverride("home", "disabled");
    assert.equal(desired().runner_mode, "paused");
    store.setManualOverride("home", null);
    status("home", "up");
    assert.equal(desired().runner_mode, "enabled");
    assert.equal(desired().return_home, true);
    store.recordLimit("home", { kind: "credits", scope: "account", model: null, state: "exhausted", used_percent: 100, resets_at: new Date(+now + 1000).toISOString(), reason: "spent" }, "passive", now.toISOString());
    assert.equal(desired().runner_mode, "archived");
    assert.equal(getLaneStatuses(registry, store, undefined, new Date(+now + 1001)).find((row) => row.lane_id === "home")!.desired.runner_mode, "enabled");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});
