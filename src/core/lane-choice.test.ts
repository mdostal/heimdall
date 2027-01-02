// PANT-4999: Heimdall picks, drains and restores lanes with no Multica configured.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chooseLane } from "./lane-choice.js";
import { LaneSwitcher, RecordingLaneActuator } from "./actuation/lane-actuator.js";
import { MulticaAgentActuator } from "./actuation/multica-agent-actuator.js";
import { DEFAULT_LANE_SHARING, LaneSharingConfigError, loadLaneSharing, parseLaneSharing } from "./lane-sharing.js";
import { subscription } from "./lending.js";
import type { Lane } from "./lane-registry.js";

const now = new Date("2027-01-02T12:00:00Z");
const at = (hours: number) => new Date(now.getTime() + hours * 3_600_000);
const iso = (hours: number) => at(hours).toISOString();

test("chooseLane picks the first usable lane, drains at the limit and restores after the reset", () => {
  const lanes = [{ lane_id: "a" }, { lane_id: "b" }];
  assert.equal(chooseLane({ lanes, now }).lane_id, "a");

  const usage = { a: [{ kind: "five_hour", used_percent: 100, resets_at: iso(1) }] };
  const drained = chooseLane({ lanes, usage, now });
  assert.equal(drained.lane_id, "b");
  assert.deepEqual(drained.drained, [{ lane_id: "a", until: iso(1), kind: "five_hour" }]);

  assert.equal(chooseLane({ lanes, usage, now: at(1) }).lane_id, "a", "restored at its reset time");
});

test("chooseLane answers wait-until when every lane is at its limit", () => {
  const lanes = [{ lane_id: "a" }, { lane_id: "b" }, { lane_id: "down", available: false }];
  const usage = {
    a: [{ used_percent: 100, resets_at: iso(5) }, { used_percent: 30, resets_at: iso(1) }],
    b: [{ used_percent: 85, resets_at: iso(2) }],
    down: [{ used_percent: 100, resets_at: iso(0.5) }],
  };
  const choice = chooseLane({ lanes, usage, limits: { lanes: { b: { max_used_percent: 80 } } }, now });
  assert.equal(choice.lane_id, null);
  assert.equal(choice.wait_until, iso(2), "the earliest available lane to reset; an unavailable lane doesn't count");
  assert.equal(chooseLane({ lanes: [{ lane_id: "x", available: false }], now }).wait_until, null);
});

test("chooseLane ignores unknown usage and windows with no reset time", () => {
  const lanes = [{ lane_id: "a" }];
  for (const window of [{ used_percent: null, resets_at: iso(1) }, { used_percent: 100 }, { used_percent: 100, resets_at: "soon" }]) {
    assert.equal(chooseLane({ lanes, usage: { a: [window] }, now }).lane_id, "a");
  }
  assert.equal(chooseLane({ lanes, usage: { a: [{ used_percent: 60, resets_at: iso(1) }] }, limits: { default: { max_used_percent: 60 } }, now }).lane_id, null);
});

test("a switcher drains and restores through a non-Multica actuator", async () => {
  const actuator = new RecordingLaneActuator({ b: { WORKDIR: "/srv/b" } });
  const switcher = new LaneSwitcher([{ id: "worker", lanes: ["a", "b"] }], actuator);

  await switcher.step({ now });
  assert.equal(switcher.laneOf("worker"), "a");

  const full = (hours: number) => [{ used_percent: 100, resets_at: iso(hours) }];
  await switcher.step({ usage: { a: full(1) }, now });
  assert.equal(switcher.laneOf("worker"), "b");
  assert.deepEqual(actuator.binding("b"), { WORKDIR: "/srv/b" });

  await switcher.step({ usage: { a: full(1), b: full(3) }, now });
  assert.equal(switcher.laneOf("worker"), null);

  await switcher.step({ usage: { a: full(1), b: full(3) }, now: at(1) });
  assert.equal(switcher.laneOf("worker"), "a");

  await switcher.step({ usage: { a: full(1), b: full(3) }, now: at(1.5) });
  assert.deepEqual(actuator.applied.map(({ from, to, wait_until }) => ({ from, to, wait_until })), [
    { from: null, to: "a", wait_until: null },
    { from: "a", to: "b", wait_until: null },
    { from: "b", to: null, wait_until: iso(1) },
    { from: null, to: "a", wait_until: null },
  ], "an unchanged decision is not re-applied");
});

test("MulticaAgentActuator keeps the failover log lines", () => {
  const lines: string[] = [];
  const actuator = new MulticaAgentActuator({ a: { CLAUDE_CONFIG_DIR: "/a" } }, (line) => lines.push(line));
  const base = { consumer_id: "id", consumer_name: "builder", preferred: "a", wait_until: null, reason: "preferred lane a: lane is down" };
  actuator.apply({ ...base, from: null, to: "a" });
  actuator.apply({ ...base, from: "a", to: "b" });
  actuator.apply({ ...base, from: "b", to: "a" });
  assert.deepEqual(lines, [
    "agent-failover: builder a -> b (preferred lane a: lane is down)",
    "agent-failover: builder back to preferred lane a (was b)",
  ]);
  assert.deepEqual(actuator.binding("a"), { CLAUDE_CONFIG_DIR: "/a" });
});

test("lane sharing is config: nothing is shared by default", () => {
  const lane = { lane_id: "claude@team", provider: "claude", credential: "sk-ant-oat01-plan", credential_ref: "" } as Lane;
  assert.deepEqual(loadLaneSharing({}), DEFAULT_LANE_SHARING);
  assert.equal(subscription(lane, loadLaneSharing({})), "personal");
  const rules = loadLaneSharing({ HEIMDALL_LANE_SHARING_JSON: JSON.stringify({ shared_lanes: ["claude@team"] }) });
  assert.equal(subscription(lane, rules), "shared");
  assert.equal(subscription({ ...lane, lane_id: "mine@x", credential: null } as Lane, parseLaneSharing({ personal_lane_prefixes: ["mine@"] })), "personal");
  assert.equal(subscription({ ...lane, lane_id: "bot@x", credential: null, source: "multica" } as Lane, parseLaneSharing({ api_lane_prefixes: ["bot@"] })), null);
  for (const bad of ["[]", "{\"shared\":[]}", "{\"shared_lanes\":[1]}", "nope"]) {
    assert.throws(() => loadLaneSharing({ HEIMDALL_LANE_SHARING_JSON: bad }), LaneSharingConfigError);
  }
});
