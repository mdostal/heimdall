import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { pluginManifestV1Schema } from "@paperclipai/shared";
import manifest from "./manifest.js";
import plugin from "./worker.js";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

test("the manifest passes Paperclip's own validator, including the router capability rule", () => {
  const parsed = pluginManifestV1Schema.safeParse(manifest);
  assert.ok(parsed.success, JSON.stringify(parsed.error?.issues));
  assert.ok(manifest.capabilities.includes("ai.connections.route"));
  assert.ok(manifest.aiConnectionRouter);
});

test("the manifest and package agree on version and entry points", () => {
  assert.equal(manifest.version, pkg.version);
  assert.equal(manifest.entrypoints.worker, pkg.paperclipPlugin.worker);
});

test("the worker answers routeAiConnection", async () => {
  assert.equal(typeof plugin.definition.onRouteAiConnection, "function");
  const result = await plugin.definition.onRouteAiConnection!({
    companyId: "c", agentId: "a", taskKey: "t", lastMemberId: null, cursorVersion: 0, memberOrder: [], candidates: [], now: new Date().toISOString(),
    pool: { id: "p", companyId: "c", pluginKey: manifest.id, revision: 1, name: "P", enabled: true, mode: "usage_aware", thresholdPercent: 90, members: [] as never },
  });
  assert.equal(result.kind, "unavailable");
});
