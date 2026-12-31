import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { LaneRegistry, loadLaneDeclarations } from "../core/lane-registry.js";
import { StateStore } from "../core/state-store.js";
import { getLaneTier, setLaneTier } from "../core/lane-tier.js";
import { createHttpServer, getLaneStatuses } from "./http-server.js";
import { buildToolDispatch, dispatchToolCall, LANES_SET_TIER_TOOL_NAME } from "./mcp-server.js";
import { useTestOperatorToken } from "../../test/helpers/operator-token.js";

useTestOperatorToken();
const declaration = { lane_id: "test@lane", provider: "claude", credential_ref: "TOKEN", model: "claude-opus-5-5" };
const registry = () => new LaneRegistry([{ ...declaration, tier: "economy" }], { resolve: () => "secret" });

test("lane tier precedence and existing model tiers", () => {
  const store = new StateStore(":memory:");
  try {
    const lane = { ...declaration, tier: "economy" as const };
    store.setManualTier(lane.lane_id, "premium");
    assert.deepEqual(getLaneTier(lane, store), { tier: "premium", tier_source: "manual" });
    store.setManualTier(lane.lane_id, null);
    assert.deepEqual(getLaneTier(lane, store), { tier: "economy", tier_source: "env" });
    assert.deepEqual(getLaneTier(declaration, store), { tier: "premium", tier_source: "derived" });
    assert.deepEqual(getLaneTier({ ...declaration, model: "toString" }, store, {}), { tier: "standard", tier_source: "default" });
    assert.deepEqual(getLaneTier(declaration, store, {}), { tier: "standard", tier_source: "default" });
    assert.deepEqual(getLaneTier({ ...declaration, models: [{ id: declaration.model, tier: "economy" }] }, store),
      { tier: "economy", tier_source: "derived" });
    assert.deepEqual(getLaneTier({ ...declaration, model: "unknown", models: [{ id: "cheap", tier: "economy" }, { id: "best", tier: "premium" }] }, store, {}),
      { tier: "premium", tier_source: "derived" });
    assert.deepEqual(getLaneTier({ ...declaration, models: [{ id: "cheap", tier: "economy" }] }, store),
      { tier: "premium", tier_source: "derived" });
  } finally { store.close(); }
});

test("numbered env validates tier and continues after a malformed lane; JSON supports tier", () => {
  const env = {
    HEIMDALL_LANE_1_ID: "bad", HEIMDALL_LANE_1_PROVIDER: "claude", HEIMDALL_LANE_1_CREDENTIAL_REF: "TOKEN", HEIMDALL_LANE_1_TIER: "gold",
    HEIMDALL_LANE_2_ID: "good", HEIMDALL_LANE_2_PROVIDER: "claude", HEIMDALL_LANE_2_CREDENTIAL_REF: "TOKEN", HEIMDALL_LANE_2_TIER: "standard",
  };
  assert.deepEqual(loadLaneDeclarations(env).map(l => [l.lane_id, l.tier]), [["good", "standard"]]);
  assert.equal(loadLaneDeclarations({ HEIMDALL_LANES_JSON: JSON.stringify([{ ...declaration, tier: "premium" }]) })[0].tier, "premium");
  assert.throws(() => loadLaneDeclarations({ HEIMDALL_LANES_JSON: JSON.stringify([{ ...declaration, tier: "gold" }]) }), /Invalid lane/);
});

test("tier migrates old DB, survives restart/upsert, and clears", () => {
  const dir = mkdtempSync(join(tmpdir(), "heimdall-lane-tier-"));
  const dbPath = join(dir, "state.db");
  try {
    const old = new DatabaseSync(dbPath);
    old.exec("CREATE TABLE lanes (lane_id TEXT PRIMARY KEY, provider TEXT NOT NULL, credential_ref TEXT NOT NULL)");
    old.close();
    let store = new StateStore(dbPath);
    assert.equal(setLaneTier(registry(), store, declaration.lane_id, "premium").ok, true);
    store.close();
    store = new StateStore(dbPath);
    try {
      store.upsertLane(declaration);
      assert.equal(store.getManualTier(declaration.lane_id), "premium");
      assert.equal(setLaneTier(registry(), store, declaration.lane_id, null).ok, true);
      assert.equal(store.getManualTier(declaration.lane_id), null);
      assert.equal(setLaneTier(registry(), store, "missing", "premium").ok, false);
    } finally { store.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("HTTP setter and GET /lanes expose all four sources; reject malformed and unknown writes", async () => {
  const lanes = new LaneRegistry([
    { ...declaration, tier: "economy" },
    { ...declaration, lane_id: "derived" },
    { ...declaration, lane_id: "default", model: "unknown" },
  ], { resolve: () => "secret" });
  const store = new StateStore(":memory:");
  const server = createHttpServer(lanes, store);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (id: string, body: unknown) => fetch(`${base}/lanes/${encodeURIComponent(id)}/tier`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  try {
    const listed = await (await fetch(`${base}/lanes`)).json() as Array<{ tier: string; tier_source: string }>;
    assert.deepEqual(listed.map(l => [l.tier, l.tier_source]).sort(), [["economy", "env"], ["premium", "derived"], ["standard", "default"]].sort());
    assert.equal((await post(declaration.lane_id, { tier: "premium" })).status, 200);
    const updated = await (await fetch(`${base}/lanes`)).json() as Array<{ lane_id: string; tier: string; tier_source: string }>;
    assert.equal(updated.find(l => l.lane_id === declaration.lane_id)?.tier_source, "manual");
    for (const body of [{}, { tier: "gold" }, { tier: 3 }, { tier: false }, null]) {
      assert.equal((await post(declaration.lane_id, body)).status, 400);
    }
    assert.equal(store.getManualTier(declaration.lane_id), "premium");
    assert.equal((await post("unknown", { tier: "premium" })).status, 404);
    assert.equal((await post(declaration.lane_id, { tier: null })).status, 200);
    assert.equal(getLaneStatuses(lanes, store).find(l => l.lane_id === declaration.lane_id)?.tier_source, "env");
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    store.close();
  }
});

test("MCP registered setter validates, persists and clears", async () => {
  const store = new StateStore(":memory:");
  const dispatch = buildToolDispatch(registry(), store);
  const call = async (args: unknown) => JSON.parse((await dispatchToolCall(dispatch, LANES_SET_TIER_TOOL_NAME, args)).content[0].text);
  try {
    assert.equal((await call({ lane_id: declaration.lane_id, tier: "standard" })).ok, true);
    assert.equal(store.getManualTier(declaration.lane_id), "standard");
    for (const tier of [undefined, "gold", 1]) assert.equal((await call({ lane_id: declaration.lane_id, tier })).error, "invalid_tier");
    assert.equal((await call({ lane_id: "missing", tier: "standard" })).error, "unknown_lane");
    assert.equal((await call({ lane_id: declaration.lane_id, tier: null })).ok, true);
    assert.equal(store.getManualTier(declaration.lane_id), null);
  } finally { store.close(); }
});

test("CLI setter persists across processes, clears with auto and returns failing exit codes", () => {
  const dir = mkdtempSync(join(tmpdir(), "heimdall-tier-cli-"));
  const dbPath = join(dir, "state.db");
  const env = { ...process.env, HEIMDALL_DB_PATH: dbPath, HEIMDALL_CREDENTIAL_SOURCE: "env", HEIMDALL_LANES_JSON: JSON.stringify([declaration]), TOKEN: "secret" };
  const run = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", "src/api/cli.ts", "lanes", "set-tier", ...args], { env, encoding: "utf8" });
  try {
    const result = run(declaration.lane_id, "premium");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).manual_tier, "premium");
    let store = new StateStore(dbPath);
    assert.equal(store.getManualTier(declaration.lane_id), "premium");
    store.close();
    for (const args of [[declaration.lane_id, "gold"], [declaration.lane_id], ["missing", "premium"]]) assert.equal(run(...args).status, 1);
    assert.equal(run(declaration.lane_id, "auto").status, 0);
    store = new StateStore(dbPath);
    assert.equal(store.getManualTier(declaration.lane_id), null);
    store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
