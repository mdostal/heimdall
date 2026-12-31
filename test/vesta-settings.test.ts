// PANT-4019: vesta-settings.yaml describes Heimdall's settings for Vesta. It must keep up with the code.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { parse, stringify } from "yaml";
import * as pipeline from "../src/core/lane-pipeline.js";
import { loadLaneDeclarations } from "../src/core/lane-registry.js";
import { FLEET_AGENT_ROLES, parseFleetConfig } from "../src/core/fleet.js";
import { COST_PREFERENCES, PolicyLoader } from "../src/core/routing/policy-loader.js";
import { resolveBillingErrorBackoffMs } from "../src/core/scheduler/in-process-scheduler.js";

interface Setting {
  key: string;
  file?: string;
  place: string[];
  type: string;
  choices?: string[];
  about?: string;
  view_only?: string;
  label?: string;
  means?: string;
  holds?: string[];
  after_change?: string;
  min?: number;
  max?: number;
  whole?: boolean;
}

const file = fileURLToPath(new URL("../vesta-settings.yaml", import.meta.url));
const load = () => {
  const data = parse(readFileSync(file, "utf8"));
  const group = (id: string) => (data.groups as Array<{ id: string; settings: Setting[] }>).find((item) => item.id === id)!.settings;
  const settings = data.settings as Setting[];
  return {
    data,
    service: settings.filter((setting) => setting.file === "env"),
    policy: settings.filter((setting) => setting.file === "policy"),
    lane: group("lane"),
    worker: group("worker"),
    machine: group("machine"),
  };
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
    "HEIMDALL_LANE_{n}_CREDENTIAL_REF", "HEIMDALL_LANE_{n}_PRIORITY", "HEIMDALL_LANE_{n}_HEADROOM", "HEIMDALL_LANE_{n}_COST_TIER",
  ]);
  assert.ok(lane[0].view_only, "other files name a lane by its id, so Vesta must not change it");
});

test("each changeable lane setting changes exactly that lane", () => {
  const { lane } = load();
  const fields: Record<string, [string, string, unknown]> = {
    PROVIDER: ["provider", "kimi", "kimi"],
    MODEL: ["model", "qwen/qwen3-coder", "qwen/qwen3-coder"],
    MODELS: ["models", "claude-opus-5-5=premium", [{ id: "claude-opus-5-5", tier: "premium" }]],
    CREDENTIAL_REF: ["credential_ref", "provider=anthropic,project=other", "provider=anthropic,project=other"],
    PRIORITY: ["priority", "3", 3],
    HEADROOM: ["headroom", "500", 500],
    COST_TIER: ["cost_tier", "high", "high"],
  };
  const changeable = lane.filter((setting) => !setting.view_only).map((setting) => setting.place[0].replace("HEIMDALL_LANE_{n}_", ""));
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

const set = (data: any, place: string[], value: unknown) => {
  const copy = structuredClone(data);
  const parent = place.slice(0, -1).reduce((node, name) => node[name], copy);
  assert.ok(place.at(-1)! in parent, `${place.join("/")} is in the file`);
  parent[place.at(-1)!] = value;
  return copy;
};
const at = (data: any, place: string[]) => place.reduce((node, name) => node[name], data);

test("each setting of the policy is where the loader reads it", () => {
  const { policy } = load();
  const source = fileURLToPath(new URL("../config/routing-policy.yaml", import.meta.url));
  // The shipped policy leaves this one to its default.
  const before = { model_swap: { enabled: true }, ...parse(readFileSync(source, "utf8")) };
  const folder = mkdtempSync(join(tmpdir(), "vesta-settings-"));
  const file = join(folder, "routing-policy.yaml");
  const read = (data: unknown) => {
    writeFileSync(file, stringify(data));
    return PolicyLoader.load(file);
  };
  const values: Record<string, unknown> = { number: 42, "true-false": null, text: "claude-other-9", choice: "economy" };
  try {
    for (const { place, type, choices } of policy) {
      const value = values[type] ?? !at(before, place);
      assert.deepEqual(at(read(set(before, place, value)), place), value, place.join("/"));
      if (type !== "text") assert.throws(() => read(set(before, place, "wrong")), undefined, `${place.join("/")} is checked`);
      if (choices) assert.deepEqual(choices, [...COST_PREFERENCES]);
    }
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test("the lists of the lanes and the policy stand for the same two models", () => {
  const { policy, lane } = load();
  const single = policy.filter((setting) => setting.means);
  assert.deepEqual(single.map((setting) => [setting.place.at(-1), setting.means]), [["opus_model", "model.opus"], ["fable_model", "model.fable"]]);
  assert.deepEqual(lane.filter((setting) => setting.holds).map((setting) => [setting.place[0], setting.holds]), [
    ["HEIMDALL_LANE_{n}_MODELS", ["model.opus", "model.fable"]],
  ]);
  // The names under levels.models are the ids too, and Vesta can't change a name.
  for (const setting of single) assert.match(setting.after_change ?? "", /levels with models/);
});

test("the limits of a number are those of the policy loader", () => {
  const { policy } = load();
  const source = parse(readFileSync(fileURLToPath(new URL("../config/routing-policy.yaml", import.meta.url)), "utf8"));
  const folder = mkdtempSync(join(tmpdir(), "vesta-settings-"));
  const file = join(folder, "routing-policy.yaml");
  try {
    for (const { place, min, max } of policy.filter((setting) => setting.type === "number")) {
      assert.notEqual(min, undefined, `${place.join("/")} has no limit`);
      const read = (value: number) => {
        writeFileSync(file, stringify(set(source, place, value)));
        return at(PolicyLoader.load(file), place);
      };
      assert.equal(read(min!), min);
      // Below a fraction, such as 0.01 for "more than 0", comes 0.
      assert.throws(() => read(Math.ceil(min!) - 1), undefined, place.join("/"));
      if (max !== undefined) {
        assert.equal(read(max), max);
        assert.throws(() => read(max + 1), undefined, place.join("/"));
      }
    }
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test("the lanes name the setting that decides which model they use", () => {
  const { data, service } = load();
  const group = data.groups.find((item: { id: string }) => item.id === "lane");
  assert.equal(group.affected_by, "heimdall.model_tracking");
  // Vesta shows this text above the lanes, so it has to say all that matters there.
  const about = service.find((setting) => setting.key === group.affected_by)?.about ?? "";
  for (const said of ["`best`", "`configured`", "newest model", "core-runners"]) assert.ok(about.includes(said), said);
});

test("everything has a name for the screen", () => {
  const { data, service, lane, policy, worker, machine } = load();
  assert.ok([data, ...data.groups, ...service, ...lane, ...policy, ...worker, ...machine].every((item) => item.label));
});

test("each setting of a worker and a machine is where the fleet file has it", () => {
  const { data, worker, machine } = load();
  assert.deepEqual(data.groups.map((group: any) => group.each.by).slice(0, 2), ["worker_id", "machine"]);
  const fleet = {
    machines: [{ machine: "host-b", policy: { max_level: 4, quiet_minutes: 5, stop: {}, busy: {} } }],
    workers: [{
      worker_id: "w1", machine: "host-b", lane_id: "claude@work", runtime: "claude", capacity: 4,
      agents: [{ name: "a", role: FLEET_AGENT_ROLES[0], boards: ["X"] }],
    }],
  };
  assert.deepEqual(parseFleetConfig(fleet).errors, []);
  for (const [list, settings] of [["workers", worker], ["machines", machine]] as const) {
    for (const { place, type, min, whole } of settings.filter((setting) => !setting.view_only)) {
      assert.equal(type, "number");
      const { config, errors } = parseFleetConfig(set(fleet, [list, "0", ...place], 7));
      assert.deepEqual(errors, []);
      assert.equal(at(config, [list, "0", ...place]), 7);
      const problems = (value: unknown) => parseFleetConfig(set(fleet, [list, "0", ...place], value)).errors.length;
      assert.notEqual(problems("7"), 0);
      // With a wrong number, the reader leaves out the worker or the machine's policy, so Vesta has to refuse it.
      assert.equal(problems(min), 0, place.join("/"));
      assert.notEqual(problems(min! - 1), 0, place.join("/"));
      assert.equal(problems(4.5) > 0, whole === true, place.join("/"));
    }
  }
  assert.deepEqual(names(worker.filter((setting) => setting.view_only)), ["lane_id", "runtime"]);
});

test("nothing that decides access or leads to a secret is in it", () => {
  const { service, lane, policy, worker, machine } = load();
  for (const name of [...service, ...lane, ...policy, ...worker, ...machine].flatMap((setting) => setting.place)) {
    assert.doesNotMatch(name, /UNAUTHENTICATED|CREDENTIAL(?!_REF$)|ALLOWED_ADDRESSES|WEBHOOK|TOKEN/);
  }
  const refs = [...service, ...lane].filter((setting) => setting.place[0].endsWith("CREDENTIAL_REF"));
  // With this type Vesta shows only tags, and hides anything else that stands there.
  assert.deepEqual(refs.map((setting) => setting.type), ["reference"]);
});

// `vesta declaration` came after Vesta 0.6.0. VESTA_BIN names a program that isn't on the PATH.
const vesta = process.env.VESTA_BIN ?? "vesta";
const hasVesta = spawnSync(vesta, ["declaration", "--help"]).status === 0;
test("Vesta accepts it", { skip: hasVesta ? false : "no Vesta with `declaration check` here" }, () => {
  const result = spawnSync(vesta, ["declaration", "check", file], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
