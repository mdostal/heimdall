// PANT-4768: POST /route with credential_for, and what a failed run's outcome does to the next answer.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHttpServer } from "./http-server.js";
import { LaneRegistry } from "../core/lane-registry.js";
import { StateStore } from "../core/state-store.js";
import { useRouteLedgerPath, useRoutePolicyPath } from "../core/route-selector.js";
import { DEFAULT_POLICY_PATH } from "../core/routing/policy-loader.js";
import { useTestOperatorToken } from "../../test/helpers/operator-token.js";

useTestOperatorToken();

test("POST /route answers which credential pays, and rejects malformed fields", async () => {
  useRouteLedgerPath(":memory:");
  const policyPath = join(mkdtempSync(join(tmpdir(), "heimdall-credential-api-")), "routing-policy.yaml");
  writeFileSync(policyPath, `${readFileSync(DEFAULT_POLICY_PATH, "utf8")}\ncredential_order:\n  claude: [sub, api]\n`, "utf8");
  useRoutePolicyPath(policyPath);
  const registry = new LaneRegistry(
    [
      { lane_id: "sub", provider: "claude", credential_ref: "project=sub", model: "claude-opus-5-5", priority: 5 },
      { lane_id: "api", provider: "claude", credential_ref: "project=api", model: "claude-opus-5-5", priority: 0 },
    ],
    { resolve: () => "secret-value" },
  );
  const store = new StateStore(":memory:");
  const set = (lane_id: string, status: "up" | "out_of_credit") =>
    store.recordStatus({ lane_id, status, reset_at: null, reason: null, signal_source: "active_probe", observed_at: new Date().toISOString() });
  set("sub", "up");
  set("api", "up");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const post = (body: Record<string, unknown>) =>
    fetch(`http://localhost:${(server.address() as AddressInfo).port}/route`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ task_id: "T-1", task_type: "build", ...body }),
    });
  try {
    const first = await post({ credential_for: "claude", model: "claude-opus-5-6" });
    assert.equal(first.status, 200);
    const text = await first.text();
    assert.ok(!text.includes("secret-value"));
    assert.equal(JSON.parse(text).chosen_lane, "sub");
    assert.equal(JSON.parse(text).credential_ref, "project=sub");
    set("sub", "out_of_credit");
    assert.equal((await (await post({ credential_for: "claude" })).json() as { credential_ref: string }).credential_ref, "project=api");
    for (const [body, error] of [[{ credential_for: "" }, "invalid_credential_for"], [{ credential_for: 3 }, "invalid_credential_for"], [{ credential_for: "claude", model: {} }, "invalid_model"]] as const) {
      const response = await post(body);
      assert.equal(response.status, 400);
      assert.equal((await response.json() as { error: string }).error, error);
    }
  } finally {
    server.close();
    store.close();
    useRoutePolicyPath(undefined);
    rmSync(dirname(policyPath), { recursive: true, force: true });
  }
});
