import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PolicyLoader, PolicyValidationError } from "./policy-loader.js";
import {
  ClassPolicyConfigError,
  parseDuration,
  resolveClassPolicy,
  validateClassPolicy,
  type ClassPolicy,
  type Priority,
  type ResolvedClassPolicy,
  type Tier,
} from "./class-policy.js";

const BASE = `task_type_weights:
  planning: { claude: 100 }
  build: { codex: 100 }
  review: { claude: 100 }
headroom_floor: 1000
cost_preference: balanced
experiments:
  enabled: false
  arms:
    control: { split: 1 }
`;

function writePolicy(content: string): string {
  const path = join(mkdtempSync(join(tmpdir(), "heimdall-class-policy-")), "routing-policy.yaml");
  writeFileSync(path, content, "utf8");
  return path;
}

function load(version: string, extra: string) {
  return PolicyLoader.load(writePolicy(`version: "${version}"\n${BASE}${extra}`));
}

const MIN = 60_000;
const HOUR = 60 * MIN;

// The shipped defaults: the config this story checks in.
const DEFAULTS = PolicyLoader.load().class_policy as ClassPolicy;

test("heimdall#135: the checked-in policy is 1.1 and ships the work-class defaults", () => {
  const policy = PolicyLoader.load();
  assert.equal(policy.version, "1.1");
  assert.equal(policy.levels, null, "tier rules alone must not turn level routing on");
  assert.ok(DEFAULTS);
  for (const name of ["release", "security", "architecture", "incident", "review", "build"]) {
    assert.equal(DEFAULTS.work_class_tiers[name].tier_floor, "premium", name);
  }
  assert.equal(DEFAULTS.work_class_tiers.docs.free_form, true);
  assert.equal(DEFAULTS.work_class_tiers.test.free_form, true);
  assert.equal(DEFAULTS.default_work_class, "build");
  assert.equal(DEFAULTS.tier_by_model["claude-opus-5-5"], "premium");
  assert.equal(DEFAULTS.tier_by_model["claude-haiku-5-5"], "economy");
  assert.equal(DEFAULTS.alert_after, 2 * HOUR);
  assert.deepEqual(DEFAULTS.priority_overrides.p1, {
    tier_prefer: "premium",
    on_unavailable: "downgrade_after",
    max_wait: 30 * MIN,
    downgrade_to: "standard",
  });
});

test("heimdall#135: a 1.0 file loads without class_policy, exactly as before", () => {
  const policy = load("1.0", "");
  assert.equal(policy.version, "1.0");
  assert.equal("class_policy" in policy, false);
});

test("heimdall#135: a 1.0 file with heimdall#142 work_classes still feeds the level policy", () => {
  const policy = load("1.0", `levels:\n  models: { claude-opus-5-5: premium }\nwork_classes:\n  docs: { levels: [standard] }\n`);
  assert.deepEqual(policy.levels?.work_classes.docs, { levels: ["standard"], code_work: false });
});

test("heimdall#135: a 1.0 file using a 1.1 key is rejected, not silently ignored", () => {
  assert.throws(() => load("1.0", "tier_by_model: { claude-opus-5-5: premium }\n"), {
    name: "PolicyValidationError",
    message: /"tier_by_model": requires version "1.1"/,
  });
  assert.throws(() => load("1.0", "work_class_tiers:\n  docs: { task_type: build }\n"), {
    name: "PolicyValidationError",
    message: /"work_class_tiers": requires version "1.1"/,
  });
});

test("heimdall#135: a tier rule put under work_classes (the levels section) says where it belongs", () => {
  assert.throws(() => load("1.1", "work_classes:\n  security: { task_type: build, tier_floor: premium }\n"), {
    name: "PolicyValidationError",
    message: /"work_classes.security.task_type": tier rules go under work_class_tiers.security/,
  });
});

test("heimdall#135: an unknown version is rejected", () => {
  assert.throws(() => load("1.2", ""), { name: "PolicyValidationError", message: /expected one of "1.0", "1.1"/ });
});

test("heimdall#135: a minimal 1.1 file loads with defaults", () => {
  const policy = load("1.1", "");
  assert.deepEqual(policy.class_policy, {
    work_class_tiers: {},
    priority_overrides: {},
    tier_by_model: {},
    default_work_class: null,
    premium_reserve: { headroom_fraction: 0.25, free_form_may_use_premium: true },
    premium_max_free_form_inflight: null,
    alert_after: null,
    lane_weights: {},
  });
  assert.equal(policy.levels, null);
});

test("heimdall#135: work_classes (levels) and work_class_tiers load side by side", () => {
  const policy = load(
    "1.1",
    `levels:\n  models: { claude-sonnet-5-5: standard }\nwork_classes:\n  docs: { levels: [standard, economy] }\nwork_class_tiers:\n  docs: { task_type: build, tier_floor: economy, free_form: true }\n`,
  );
  assert.deepEqual(policy.levels?.work_classes, { docs: { levels: ["standard", "economy"], code_work: false } });
  assert.equal(policy.class_policy?.work_class_tiers.docs.tier_floor, "economy");
});

test("heimdall#135: a class marked code_work in work_classes keeps the premium floor in work_class_tiers", () => {
  assert.throws(
    () =>
      load(
        "1.1",
        `levels:\n  models: {}\nwork_classes:\n  refactor: { levels: [premium], code_work: true }\nwork_class_tiers:\n  refactor: { task_type: build, tier_floor: standard }\n`,
      ),
    { name: "PolicyValidationError", message: /refactor has a premium floor/ },
  );
});

const INVALID: Array<{ name: string; yaml: string; message: RegExp }> = [
  { name: "unknown task_type", yaml: "work_class_tiers:\n  security: { task_type: code }\n", message: /"work_class_tiers.security.task_type": unknown task type "code"/ },
  { name: "missing task_type", yaml: "work_class_tiers:\n  docs: { tier_floor: economy }\n", message: /Missing required field "work_class_tiers.docs.task_type"/ },
  { name: "bad tier enum", yaml: "work_class_tiers:\n  docs: { task_type: build, tier_floor: cheap }\n", message: /"work_class_tiers.docs.tier_floor": expected one of premium, standard, economy/ },
  { name: "bad on_unavailable enum", yaml: "work_class_tiers:\n  docs: { task_type: build, tier_floor: economy, on_unavailable: wait }\n", message: /"work_class_tiers.docs.on_unavailable": expected one of queue, downgrade, downgrade_after/ },
  { name: "unknown class key", yaml: "work_class_tiers:\n  docs: { task_type: build, tier: economy }\n", message: /"work_class_tiers.docs.tier": unknown key/ },
  { name: "bad duration", yaml: "work_class_tiers:\n  docs: { task_type: build, max_wait: soon }\n", message: /"work_class_tiers.docs.max_wait": expected a duration/ },
  { name: "floor class below premium", yaml: "work_class_tiers:\n  review: { task_type: review, tier_floor: standard }\n", message: /review has a premium floor/ },
  { name: "security below premium", yaml: "work_class_tiers:\n  security: { task_type: build, tier_floor: economy }\n", message: /security has a premium floor/ },
  { name: "code_work below premium", yaml: "work_class_tiers:\n  refactor: { task_type: build, tier_floor: standard, code_work: true }\n", message: /refactor has a premium floor/ },
  { name: "prefer below floor", yaml: "work_class_tiers:\n  docs: { task_type: build, tier_floor: standard, tier_prefer: economy }\n", message: /tier_prefer": economy is below tier_floor standard/ },
  { name: "downgrade without target", yaml: "work_class_tiers:\n  docs: { task_type: build, tier_floor: economy, tier_prefer: premium, on_unavailable: downgrade }\n", message: /needs a tier to downgrade to/ },
  { name: "downgrade below floor", yaml: "work_class_tiers:\n  docs: { task_type: build, tier_floor: standard, tier_prefer: premium, on_unavailable: downgrade, downgrade_to: economy }\n", message: /never goes below the floor/ },
  { name: "downgrade on a premium floor", yaml: "work_class_tiers:\n  release: { task_type: build, on_unavailable: downgrade, downgrade_to: standard }\n", message: /never goes below the floor/ },
  { name: "downgrade_after without max_wait", yaml: "work_class_tiers:\n  docs: { task_type: build, tier_floor: economy, tier_prefer: premium, on_unavailable: downgrade_after, downgrade_to: standard }\n", message: /needs a max_wait/ },
  { name: "unknown priority", yaml: "priority_overrides:\n  urgent: { tier_floor: premium }\n", message: /"priority_overrides.urgent": expected one of p0, p1, p2, p3/ },
  { name: "task_type in an override", yaml: "priority_overrides:\n  p0: { task_type: build }\n", message: /"priority_overrides.p0.task_type": expected only/ },
  { name: "bad tier_by_model", yaml: "tier_by_model:\n  claude-opus-5-5: top\n", message: /"tier_by_model.claude-opus-5-5": expected one of/ },
  { name: "default class not configured", yaml: "default_work_class: build\n", message: /"default_work_class": expected the name of a configured work class/ },
  { name: "reserve out of range", yaml: "premium_reserve: { headroom_fraction: 1.5 }\n", message: /"premium_reserve.headroom_fraction": expected a number between 0 and 1/ },
  { name: "inflight not an integer", yaml: "premium_max_free_form_inflight: 1.5\n", message: /"premium_max_free_form_inflight": expected a nonnegative integer/ },
  { name: "negative lane weight", yaml: "lane_weights: { claude@a: -1 }\n", message: /"lane_weights.claude@a": expected nonnegative number/ },
];

for (const { name, yaml, message } of INVALID) {
  test(`heimdall#135: load rejects ${name} with a PolicyValidationError`, () => {
    assert.throws(() => load("1.1", yaml), (error: unknown) => {
      assert.ok(error instanceof PolicyValidationError, `expected PolicyValidationError, got ${String(error)}`);
      assert.match(error.message, message);
      return true;
    });
  });
}

test("heimdall#135: validateClassPolicy throws its own error type for callers outside the loader", () => {
  assert.throws(() => validateClassPolicy({ work_class_tiers: { x: { task_type: "chat" } } }), ClassPolicyConfigError);
});

test("heimdall#135: parseDuration", () => {
  assert.equal(parseDuration("30m", "f"), 30 * MIN);
  assert.equal(parseDuration("4h", "f"), 4 * HOUR);
  assert.equal(parseDuration("90s", "f"), 90_000);
  assert.equal(parseDuration("1d", "f"), 24 * HOUR);
  assert.equal(parseDuration("500ms", "f"), 500);
  assert.throws(() => parseDuration(30, "f"), ClassPolicyConfigError);
  assert.throws(() => parseDuration("0m", "f"), ClassPolicyConfigError);
});

function rule(
  tier_floor: Tier,
  tier_prefer: Tier,
  on_unavailable: ResolvedClassPolicy["on_unavailable"],
  max_wait: number | null,
  downgrade_to: Tier | null,
): Omit<ResolvedClassPolicy, "work_class" | "free_form"> {
  return { tier_floor, tier_prefer, on_unavailable, max_wait, downgrade_to };
}

const RESOLVE_CASES: Array<{
  name: string;
  work_class: string | null;
  priority: Priority | null;
  tier_pin: Tier | null;
  expected: Omit<ResolvedClassPolicy, "work_class" | "free_form">;
  class?: string | null;
  free_form?: boolean;
}> = [
  { name: "pinned class", work_class: "security", priority: null, tier_pin: null, expected: rule("premium", "premium", "queue", null, null) },
  { name: "free-form class", work_class: "docs", priority: null, tier_pin: null, expected: rule("economy", "standard", "queue", null, null), free_form: true },
  { name: "p0 raises a free-form class to premium", work_class: "docs", priority: "p0", tier_pin: null, expected: rule("premium", "premium", "queue", null, null), free_form: false },
  { name: "p1 prefers premium and downgrades to standard after 30m", work_class: "docs", priority: "p1", tier_pin: null, expected: rule("economy", "premium", "downgrade_after", 30 * MIN, "standard"), free_form: true },
  { name: "p1 never downgrades a premium-floor class", work_class: "review", priority: "p1", tier_pin: null, expected: rule("premium", "premium", "queue", 30 * MIN, null) },
  { name: "p2 has no override", work_class: "test", priority: "p2", tier_pin: null, expected: rule("economy", "standard", "queue", null, null), free_form: true },
  { name: "premium pin on a free-form class queues on premium", work_class: "docs", priority: "p1", tier_pin: "premium", expected: rule("premium", "premium", "queue", 30 * MIN, null), free_form: false },
  { name: "a lower pin never lowers the floor", work_class: "release", priority: null, tier_pin: "economy", expected: rule("premium", "premium", "queue", null, null) },
  { name: "standard pin on docs", work_class: "docs", priority: null, tier_pin: "standard", expected: rule("standard", "standard", "queue", null, null), free_form: false },
  { name: "unknown class falls back to default_work_class", work_class: "triage", priority: null, tier_pin: null, expected: rule("premium", "premium", "queue", null, null), class: "build" },
  { name: "no class falls back to default_work_class", work_class: null, priority: null, tier_pin: null, expected: rule("premium", "premium", "queue", null, null), class: "build" },
];

for (const c of RESOLVE_CASES) {
  test(`heimdall#135: resolveClassPolicy (shipped defaults): ${c.name}`, () => {
    const resolved = resolveClassPolicy(DEFAULTS, c.work_class, c.priority, c.tier_pin);
    const { work_class, free_form, ...tierRule } = resolved;
    assert.deepEqual(tierRule, c.expected);
    assert.equal(work_class, c.class === undefined ? c.work_class : c.class);
    assert.equal(free_form, c.free_form ?? false);
  });
}

test("heimdall#135: resolveClassPolicy keeps the premium floor for an unconfigured floor class whose fallback is looser", () => {
  const policy = validateClassPolicy({
    work_class_tiers: { docs: { task_type: "build", tier_floor: "economy", free_form: true } },
    default_work_class: "docs",
  });
  assert.equal(resolveClassPolicy(policy, "security", null, null).tier_floor, "premium");
  assert.equal(resolveClassPolicy(policy, "security", null, null).free_form, false);
  assert.equal(resolveClassPolicy(policy, "chore", null, null).tier_floor, "economy");
});

test("heimdall#135: resolveClassPolicy with no class and no default is premium, queue", () => {
  const policy = validateClassPolicy({});
  assert.deepEqual(resolveClassPolicy(policy, "docs", "p3", null), {
    work_class: null,
    tier_floor: "premium",
    tier_prefer: "premium",
    on_unavailable: "queue",
    max_wait: null,
    downgrade_to: null,
    free_form: false,
  });
});

test("heimdall#135: a class's own downgrade rule resolves as configured", () => {
  const policy = validateClassPolicy({
    work_class_tiers: {
      chore: { task_type: "build", tier_floor: "standard", tier_prefer: "premium", on_unavailable: "downgrade", downgrade_to: "standard" },
    },
  });
  assert.deepEqual(resolveClassPolicy(policy, "chore", null, null), {
    work_class: "chore",
    tier_floor: "standard",
    tier_prefer: "premium",
    on_unavailable: "downgrade",
    max_wait: null,
    downgrade_to: "standard",
    free_form: false,
  });
  // A p0 override raising the floor to premium leaves nothing to downgrade to.
  const withP0 = validateClassPolicy({
    work_class_tiers: policy.work_class_tiers as unknown as Record<string, unknown>,
    priority_overrides: { p0: { tier_floor: "premium" } },
  });
  assert.equal(resolveClassPolicy(withP0, "chore", "p0", null).on_unavailable, "queue");
  assert.equal(resolveClassPolicy(withP0, "chore", "p0", null).downgrade_to, null);
});
