// PANT-4019: vesta-settings.yaml describes Heimdall's settings for Vesta. It must keep up with the code.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { parse } from "yaml";
import * as pipeline from "../src/core/lane-pipeline.js";
import { loadLaneDeclarations } from "../src/core/lane-registry.js";
import { resolveBillingErrorBackoffMs } from "../src/core/scheduler/in-process-scheduler.js";

interface Setting {
  key: string;
  place: string[];
  type: string;
  choices?: string[];
  about?: string;
  view_only?: string;
}

const file = fileURLToPath(new URL("../vesta-settings.yaml", import.meta.url));
const load = () => {
  const data = parse(readFileSync(file, "utf8"));
  const [lane] = data.groups as Array<{ settings: Setting[] }>;
  return { data, service: data.settings as Setting[], lane: lane.settings };
};
const names = (settings: Setting[]) => settings.map((setting) => setting.place[0]);

const MODELS_LANES = [2, 4, 6, 7, 8];
/** Eight lanes as they stand in a .env, with made-up accounts. */
const env = () => {
  const lanes = [
    ["codex", "codex", "codex-1"],
    ["claude@me", "claude", "claude-sonnet-4-6"],
    ["gemini", "gemini", "gemini-3.1-pro"],
    ["claude@work", "claude", "claude-sonnet-4-6"],
    ["openrouter", "openrouter", "openrouter/auto"],
    ["claude-api@me", "claude", "claude-sonnet-4-6"],
    ["claude-api@work", "claude", "claude-sonnet-4-6"],
    ["grok", "grok", "grok-4.7"],
  ];
  const out: Record<string, string> = {};
  lanes.forEach(([id, provider, model], index) => {
    const name = `HEIMDALL_LANE_${index + 1}`;
    Object.assign(out, { [`${name}_ID`]: id, [`${name}_PROVIDER`]: provider, [`${name}_MODEL`]: model });
    out[`${name}_CREDENTIAL_REF`] = "FAKE_REF";
    if (MODELS_LANES.includes(index + 1)) out[`${name}_MODELS`] = "claude-opus-5-5,claude-fable-5-2";
  });
  return out;
};

test("describes the lanes and the two service settings", () => {
  const { service, lane } = load();
  assert.deepEqual(names(service), ["HEIMDALL_MODEL_TRACKING", "HEIMDALL_BILLING_RECHECK_INTERVAL_MS"]);
  assert.deepEqual(names(lane), [
    "HEIMDALL_LANE_{n}_ID", "HEIMDALL_LANE_{n}_PROVIDER", "HEIMDALL_LANE_{n}_MODEL", "HEIMDALL_LANE_{n}_MODELS",
  ]);
  assert.ok(lane[0].view_only, "other files name a lane by its id, so Vesta must not change it");
});

test("each changeable lane setting changes exactly that lane", () => {
  const { lane } = load();
  const fields: Record<string, [string, string, unknown]> = {
    PROVIDER: ["provider", "kimi", "kimi"],
    MODEL: ["model", "qwen/qwen3-coder", "qwen/qwen3-coder"],
    MODELS: ["models", "claude-opus-5-5=premium", [{ id: "claude-opus-5-5", tier: "premium" }]],
  };
  const changeable = lane.filter((setting) => !setting.view_only).map((setting) => setting.place[0].split("_").at(-1)!);
  assert.deepEqual(changeable, Object.keys(fields));
  const before = loadLaneDeclarations(env());
  assert.equal(before.length, 8);
  for (const suffix of changeable) {
    const [field, text, parsed] = fields[suffix];
    for (let n = 1; n <= 8; n++) {
      const after = loadLaneDeclarations({ ...env(), [`HEIMDALL_LANE_${n}_${suffix}`]: text });
      const expected = before.map((item, index) => (index === n - 1 ? { ...item, [field]: parsed } : item));
      assert.deepEqual(after, expected, `lane ${n} ${suffix}`);
    }
  }
});

test("offers every provider Heimdall has a pipeline for, and no other", () => {
  const known = Object.keys(pipeline).filter((name) => name.endsWith("Adapters")).map((name) => name.replace("Adapters", ""));
  const provider = load().lane.find((setting) => setting.place[0].endsWith("_PROVIDER"));
  assert.deepEqual([...(provider?.choices ?? [])].sort(), known.sort());
});

test("the text for a lane's model says when another model is used", () => {
  const { service, lane } = load();
  assert.deepEqual(service[0].choices, ["best", "configured"]);
  assert.match(lane.find((setting) => setting.place[0].endsWith("_MODEL"))?.about ?? "", /tracking is `best`.*newest/s);
});

test("the texts warn before a change that sends a key elsewhere or is undone", () => {
  const { service, lane } = load();
  assert.match(lane.find((setting) => setting.place[0].endsWith("_PROVIDER"))?.about ?? "", /sends the lane's key.*credential\s+reference first/s);
  assert.match(service[0].about ?? "", /core-runners/);
  assert.doesNotMatch(service[0].about ?? "", /core-api/);
});

test("the recheck interval is read in milliseconds", () => {
  assert.equal(resolveBillingErrorBackoffMs({ HEIMDALL_BILLING_RECHECK_INTERVAL_MS: "3600000" }), 3_600_000);
  assert.equal(load().service[1].type, "number");
});

test("nothing that decides access or leads to a secret is in it", () => {
  const { service, lane } = load();
  for (const name of names([...service, ...lane])) {
    assert.doesNotMatch(name, /UNAUTHENTICATED|CREDENTIAL|ALLOWED_ADDRESSES|WEBHOOK|TOKEN/);
  }
});

// `vesta declaration` came after Vesta 0.6.0. VESTA_BIN names a program that isn't on the PATH.
const vesta = process.env.VESTA_BIN ?? "vesta";
const hasVesta = spawnSync(vesta, ["declaration", "--help"]).status === 0;
test("Vesta accepts it", { skip: hasVesta ? false : "no Vesta with `declaration check` here" }, () => {
  const result = spawnSync(vesta, ["declaration", "check", file], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
