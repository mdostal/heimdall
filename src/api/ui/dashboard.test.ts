import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { renderDashboardHtml, dashboardViewForPath, DASHBOARD_VIEWS } from "./dashboard.js";

// The dashboard's client JS lives inside one server-side template literal,
// where `\"` silently collapses to a bare `"` — a SyntaxError that kills the
// whole script (every lane disappears), and nothing type-checks it. PANT-823
// shipped exactly that; these tests run the real rendered script.

function inlineScripts(html: string): string[] {
  return [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
}

for (const theme of ["mission-control", "system", "harbor-watch", "terminal"]) {
  for (const dismissed of [false, true]) {
    test(`PANT-823: every inline dashboard <script> parses (theme=${theme}, onboardingDismissed=${dismissed})`, () => {
      const scripts = inlineScripts(renderDashboardHtml(theme, dismissed));
      assert.ok(scripts.length > 0, "expected at least one inline <script>");
      for (const script of scripts) {
        assert.doesNotThrow(() => new vm.Script(script), SyntaxError);
      }
    });
  }
}

// A permissive stand-in for any DOM/browser object: every property is a
// callable stub, so the script's setup code (listeners, querySelector, ...)
// runs without a real DOM. Only innerHTML assignments are recorded.
function stub(written: Map<string, string>, id: string): unknown {
  const target = function () {} as unknown as Record<string | symbol, unknown>;
  return new Proxy(target, {
    get(_t, prop) {
      if (prop === "innerHTML") return written.get(id) ?? "";
      if (prop === Symbol.toPrimitive) return () => "";
      if (prop === "then") return undefined; // not a thenable
      return stub(written, `${id}.${String(prop)}`);
    },
    set(_t, prop, value) {
      if (prop === "innerHTML") written.set(id, String(value));
      return true;
    },
    apply() {
      return stub(written, `${id}()`);
    },
  });
}

test("PANT-823: never-probed and stale lanes render a grey 'no signal' badge; fresh lanes keep their status badge", async () => {
  const lanes = [
    { lane_id: "claude@never", provider: "claude", status: "down", signal_state: "never_probed", last_probed_at: null },
    { lane_id: "claude@stale", provider: "claude", status: "up", signal_state: "stale", last_probed_at: "2026-09-28T09:00:00.000Z" },
    { lane_id: "claude@fresh", provider: "claude", status: "down", signal_state: "fresh", last_probed_at: "2026-09-28T12:00:00.000Z" },
  ].map((lane) => ({
    reset_at: null, reason: null, error_code: null, last_updated: lane.last_probed_at ?? "1970-01-01T00:00:00.000Z",
    signal_source: "active_probe", manual_override: null, override_reason: null, credential_configured: true,
    manual_reset_at: null, model: "claude", credential_ref: lane.lane_id, priority: null, manual_headroom: null,
    manual_cost_tier: null, multica_agent_ids: [], ...lane,
  }));

  const written = new Map<string, string>();
  const document = new Proxy({}, {
    get(_t, prop) {
      if (prop === "getElementById") return (id: string) => stub(written, id);
      return stub(written, `document.${String(prop)}`);
    },
  });
  // Only GET /lanes answers; every other panel's request stays pending, so
  // this test exercises the lanes table alone.
  const fetch = (url: string) =>
    url === "/lanes" ? Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(lanes) }) : new Promise(() => {});
  const context = vm.createContext({
    document, fetch, console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    window: stub(written, "window"), localStorage: stub(written, "localStorage"), navigator: stub(written, "navigator"),
  });

  for (const script of inlineScripts(renderDashboardHtml())) {
    new vm.Script(script).runInContext(context);
  }
  // fetch -> json -> render is a few microtask hops; wait on the result, not a fixed delay.
  for (let i = 0; i < 100 && !written.has("root"); i++) await new Promise((resolve) => setImmediate(resolve));

  const table = written.get("root") ?? "";
  const rowFor = (laneId: string) => table.split("<tr>").find((row) => row.includes(`<td>${laneId}</td>`)) ?? "";
  assert.ok(rowFor("claude@never"), `lanes table didn't render: ${table.slice(0, 200)}`);

  assert.match(rowFor("claude@never"), /class="badge badge-no-signal"[^>]*>no signal</);
  assert.match(rowFor("claude@stale"), /class="badge badge-no-signal"[^>]*>no signal \(stale\)</);
  assert.match(rowFor("claude@fresh"), /class="badge badge-down">down</);
  assert.doesNotMatch(rowFor("claude@never"), /badge-down/);
});

test("PANT-2107: the headroom cell shows the effective value, its source, and the inferred and manual values", async () => {
  const lanes = [
    { lane_id: "claude@inferred", provider: "claude", status: "up", signal_state: "fresh", last_probed_at: "2026-09-28T12:00:00.000Z",
      manual_headroom: 4000, effective_headroom: 3000, headroom_source: "inferred", inferred_headroom: 3000, configured_headroom: 4000,
      headroom_inferred_from: { kind: "weekly_all_models", used_percent: 25, resets_at: null } },
    { lane_id: "claude@manual", provider: "claude", status: "up", signal_state: "fresh", last_probed_at: "2026-09-28T12:00:00.000Z",
      manual_headroom: 2000, effective_headroom: 2000, headroom_source: "manual", inferred_headroom: null, configured_headroom: 2000,
      headroom_inferred_from: null },
  ].map((lane) => ({
    reset_at: null, reason: null, error_code: null, last_updated: lane.last_probed_at ?? "1970-01-01T00:00:00.000Z",
    signal_source: "active_probe", manual_override: null, override_reason: null, credential_configured: true,
    manual_reset_at: null, model: "claude", credential_ref: lane.lane_id, priority: null, manual_headroom: null,
    manual_cost_tier: null, multica_agent_ids: [], ...lane,
  }));

  const written = new Map<string, string>();
  const document = new Proxy({}, {
    get(_t, prop) {
      if (prop === "getElementById") return (id: string) => stub(written, id);
      return stub(written, `document.${String(prop)}`);
    },
  });
  // Only GET /lanes answers; every other panel's request stays pending, so
  // this test exercises the lanes table alone.
  const fetch = (url: string) =>
    url === "/lanes" ? Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(lanes) }) : new Promise(() => {});
  const context = vm.createContext({
    document, fetch, console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    window: stub(written, "window"), localStorage: stub(written, "localStorage"), navigator: stub(written, "navigator"),
  });

  for (const script of inlineScripts(renderDashboardHtml())) {
    new vm.Script(script).runInContext(context);
  }
  // fetch -> json -> render is a few microtask hops; wait on the result, not a fixed delay.
  for (let i = 0; i < 100 && !written.has("root"); i++) await new Promise((resolve) => setImmediate(resolve));

  const table = written.get("root") ?? "";
  const rowFor = (laneId: string) => table.split("<tr>").find((row) => row.includes(`<td>${laneId}</td>`)) ?? "";
  assert.ok(rowFor("claude@inferred"), `lanes table didn't render: ${table.slice(0, 200)}`);
  assert.match(rowFor("claude@inferred"), /<div>3000<span class="override-badge">inferred<\/span>/);
  assert.match(rowFor("claude@inferred"), /inferred: 3000 \(weekly_all_models 25% used\) &middot; manual: 4000/);
  assert.match(rowFor("claude@manual"), /<div>2000<span class="override-badge">manual<\/span>/);
  assert.match(rowFor("claude@manual"), /inferred: none reported &middot; manual: 2000/);
});

test("provider catalog Create route fills the Add lane form and submits the listed model", async () => {
  for (const provider of ["openrouter", "grok", "subq"]) {
    const written = new Map<string, string>();
    const listeners = new Map<string, (event: any) => void>();
    let focused = false;
    const form = {
      provider: { value: "" }, model: { value: "" },
      lane_id: { value: provider + "@ops", focus: () => { focused = true; } },
      token: { value: "secret" }, scrollIntoView() {}, reset() {},
    };
    const document = new Proxy({}, {
      get(_t, prop) {
        if (prop === "getElementById") return (id: string) => {
          if (id === "add-lane-form") return new Proxy(form, {
            get(target, key) {
              if (key === "addEventListener") return (name: string, fn: (event: any) => void) => listeners.set(id + ":" + name, fn);
              return target[key as keyof typeof target];
            },
          });
          if (id === "model-catalog-root") return {
            set innerHTML(value: string) { written.set(id, value); },
            addEventListener: (name: string, fn: (event: any) => void) => listeners.set(id + ":" + name, fn),
          };
          return stub(written, id);
        };
        return stub(written, String(prop));
      },
    });
    const model = provider === "openrouter" ? "anthropic/claude-sonnet-4" : provider === "grok" ? "grok-code-fast-1" : "subq-snap-preview";
    let submitted: any;
    const fetch = (url: string, init?: RequestInit) => {
      if (url === "/models") return Promise.resolve({ json: async () => [{ provider, model_id: model, enabled: true }] });
      if (url === "/lanes" && init?.method === "POST") {
        submitted = JSON.parse(String(init.body));
      }
      return new Promise(() => {});
    };
    const context = vm.createContext({
      document, fetch, console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
      window: stub(written, "window"), localStorage: stub(written, "localStorage"), navigator: stub(written, "navigator"),
    });
    for (const script of inlineScripts(renderDashboardHtml())) new vm.Script(script).runInContext(context);
    for (let i = 0; i < 100 && !written.has("model-catalog-root"); i++) await new Promise(resolve => setImmediate(resolve));
    assert.match(written.get("model-catalog-root") ?? "", /Create route/);
    const button = { getAttribute: (key: string) => key === "data-use-provider" ? provider : model };
    listeners.get("model-catalog-root:click")!({ target: { closest: () => button } });
    assert.equal(form.provider.value, provider);
    assert.equal(form.model.value, model);
    assert.ok(focused);
    listeners.get("add-lane-form:submit")!({ preventDefault() {}, target: form });
    assert.deepEqual(submitted, { lane_id: provider + "@ops", provider, model, token: "secret" });
  }
});

test("PANT-1325: each lane row shows max usage (state, expiry, On/Off) and its paid switches read-only", async () => {
  const base = {
    provider: "claude", status: "up", signal_state: "fresh", last_probed_at: "2026-11-24T12:00:00.000Z",
    reset_at: null, reason: null, error_code: null, last_updated: "2026-11-24T12:00:00.000Z",
    signal_source: "active_probe", manual_override: null, override_reason: null, credential_configured: true,
    manual_reset_at: null, model: "claude", priority: null, manual_headroom: null, manual_cost_tier: null, multica_agent_ids: [],
  };
  const paid = [
    { kind: "credits", reported: true, state: "exhausted", used_percent: null, resets_at: null, source: "operator", observed_at: null, reason: null },
    { kind: "spend_cap", reported: false, state: null, used_percent: null, resets_at: null, source: null, observed_at: null, reason: null },
  ];
  const lanes = [
    { ...base, lane_id: "claude@max", credential_ref: "claude@max", max_usage: {
      lane_id: "claude@max", enabled: true, reason: "release week", until: "2026-11-25T12:00:00.000Z", set_at: "2026-11-24T12:00:00.000Z",
      effective: true, ineffective_reason: null, paid_switches: paid, paid_switches_note: "Reported only.",
    } },
    { ...base, lane_id: "claude@off", credential_ref: "claude@off", max_usage: {
      lane_id: "claude@off", enabled: false, reason: null, until: null, set_at: null,
      effective: false, ineffective_reason: "off", paid_switches: paid, paid_switches_note: "Reported only.",
    } },
  ];
  const written = new Map<string, string>();
  const document = new Proxy({}, {
    get(_t, prop) {
      if (prop === "getElementById") return (id: string) => stub(written, id);
      return stub(written, `document.${String(prop)}`);
    },
  });
  const fetch = (url: string) =>
    url === "/lanes" ? Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(lanes) }) : new Promise(() => {});
  const context = vm.createContext({
    document, fetch, console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    window: stub(written, "window"), localStorage: stub(written, "localStorage"), navigator: stub(written, "navigator"),
  });
  for (const script of inlineScripts(renderDashboardHtml())) new vm.Script(script).runInContext(context);
  for (let i = 0; i < 100 && !written.has("root"); i++) await new Promise((resolve) => setImmediate(resolve));

  const table = written.get("root") ?? "";
  const rowFor = (laneId: string) => table.split("<tr>").find((row) => row.includes(`<td>${laneId}</td>`)) ?? "";
  assert.match(rowFor("claude@max"), /Max usage: on until [^<]*\(release week\)/);
  assert.match(rowFor("claude@max"), /class="active" data-lane="claude@max" data-max-usage="on">On</);
  assert.match(rowFor("claude@off"), /Max usage: off/);
  assert.match(rowFor("claude@off"), /class="active" data-lane="claude@off" data-max-usage="off">Off</);
  assert.match(rowFor("claude@max"), /Paid switches \(report only\): .*credits: exhausted.*spend_cap: not reported/);
  // No control to change credits or a spend cap exists.
  assert.doesNotMatch(table, /data-(credits|spend)/);
});

test("PANT-1326: the alerts banner lists the open alert with its choices, and the last swaps panel renders", async () => {
  const view = {
    generated_at: "2026-11-24T12:00:00.000Z", routing_strategy: "scored", levels: "configured", levels_error: null,
    accounts: [],
    last_swaps: [{ event: "swap", laneId: "demo-work", fromModel: "claude-fable-5-2", toModel: "claude-opus-5-5", cause: "limit", resolution: null, recordedAt: "2026-11-24T11:00:00.000Z" }],
    alerts: {
      open: [{
        id: 1, type: "premium_unavailable", lane_id: "demo-work", limit_kind: "weekly_model:claude-fable-5-2",
        message: "claude-fable-5-2 unavailable on demo-work",
        choices: [
          { action: "swap", available: true, options: [{ lane_id: "demo-work", model_id: "claude-opus-5-5", level: "premium", same_account: true }] },
          { action: "wait", until: "unknown" },
          { action: "human_reset", path: "/lanes/demo-work/limits/clear", body: { kind: "weekly_model:claude-fable-5-2" } },
        ],
      }],
      recent: [],
    },
  };
  const written = new Map<string, string>();
  const document = new Proxy({}, {
    get(_t, prop) {
      if (prop === "getElementById") return (id: string) => stub(written, id);
      return stub(written, `document.${String(prop)}`);
    },
  });
  // Only GET /status answers: the panels must render without /lanes.
  const fetch = (url: string) =>
    url === "/status" ? Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(view) }) : new Promise(() => {});
  const context = vm.createContext({
    document, fetch, console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    window: stub(written, "window"), localStorage: stub(written, "localStorage"), navigator: stub(written, "navigator"),
  });
  for (const script of inlineScripts(renderDashboardHtml())) new vm.Script(script).runInContext(context);
  for (let i = 0; i < 100 && !written.has("last-swaps-root"); i++) await new Promise((resolve) => setImmediate(resolve));

  const alerts = written.get("alerts-root") ?? "";
  assert.match(alerts, /claude-fable-5-2 unavailable on demo-work/);
  assert.match(alerts, /Swap now to claude-opus-5-5/);
  assert.match(alerts, /Wait: reset time unknown/);
  assert.match(alerts, /Human reset: POST \/lanes\/demo-work\/limits\/clear/);
  assert.match(written.get("last-swaps-root") ?? "", /demo-work: swap claude-fable-5-2 -> claude-opus-5-5 \(limit\)/);
});

test("PANT-1948: the worker fleet panel shows each machine and worker with running / allowed / capacity and the reset time", async () => {
  const worker = (over: Record<string, unknown>) => ({
    worker_id: "host-b-claude", machine: "host-b", lane_id: "claude@demo-work", provider: "claude", account: "demo-work", runtime: "claude", runtime_id: null,
    model: "claude-fable-5-2", status: "up", reset_at: null, capacity: 4, cap: 4, running: 2, free: 2, online: true, available: true, reason: null, override: "auto", agents: [], ...over,
  });
  const view = {
    generated_at: "2026-12-05T12:00:00.000Z", routing_strategy: "scored", levels: "configured", levels_error: null, accounts: [], last_swaps: [], alerts: { open: [], recent: [] },
    fleet: {
      generated_at: "2026-12-05T12:00:00.000Z", configured: true, config_errors: [],
      machines: [
        { machine: "host-a", label: null, priority_user: null, managed: false, level: 6, max_level: 6, action: "run", reason: "", override: "auto", override_reason: null, reported_at: null, report_stale: false, signals: null, running: null,
          workers: [worker({ worker_id: "host-a-claude", machine: "host-a", status: "out_of_credit", reset_at: "2026-12-10T00:00:00.000Z", cap: 0, capacity: 6, running: null, available: false, reason: "lane claude@demo-work is out_of_credit" })] },
        { machine: "host-b", label: "operator@host-b", priority_user: "host-b", managed: true, level: 8, max_level: 8, action: "run", reason: "quiet", override: "auto", override_reason: null, reported_at: "2026-12-05T11:59:30.000Z", report_stale: false, signals: null, running: 2,
          workers: [worker({})] },
      ],
    },
  };
  const written = new Map<string, string>();
  const document = new Proxy({}, {
    get(_t, prop) {
      if (prop === "getElementById") return (id: string) => stub(written, id);
      return stub(written, `document.${String(prop)}`);
    },
  });
  const fetch = (url: string) =>
    url === "/status" ? Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(view) }) : new Promise(() => {});
  const context = vm.createContext({
    document, fetch, console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval: () => {},
    window: stub(written, "window"), localStorage: stub(written, "localStorage"), navigator: stub(written, "navigator"),
  });
  for (const script of inlineScripts(renderDashboardHtml())) new vm.Script(script).runInContext(context);
  for (let i = 0; i < 100 && !written.has("worker-fleet-root"); i++) await new Promise((resolve) => setImmediate(resolve));

  const html = written.get("worker-fleet-root") ?? "";
  assert.match(html, /<strong>host-a<\/strong>: running \?, always on, capacity 6, run/);
  assert.match(html, /<td>host-a-claude<\/td><td>claude@demo-work<\/td><td>claude \/ demo-work<\/td>.*<td>out_of_credit<\/td><td>\? \/ 0 \/ 6<\/td><td>[^<]+<\/td><td>lane claude@demo-work is out_of_credit<\/td>/);
  assert.match(html, /<strong>host-b<\/strong> \(operator@host-b\): running 2, level 8\/8, run: quiet/);
  assert.match(html, /<td>host-b-claude<\/td>.*<td>2 \/ 4 \/ 4<\/td><td><\/td><td>available<\/td>/);
});

// PANT-2108: the dashboard's writes carry the operator token.
test("PANT-2108: dashboard writes send the operator token, ask for it once on 401, and leave reads alone", async () => {
  const wrapper = inlineScripts(renderDashboardHtml()).find((s) => s.includes("heimdallOperatorToken"));
  assert.ok(wrapper, "expected the operator-token fetch wrapper script");

  const storage = new Map<string, string>();
  const calls: { url: string; init?: any }[] = [];
  let expected = "right-token";
  let prompts: string[] = [];
  let answer = "right-token";
  const context = vm.createContext({
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => void storage.set(k, v),
      removeItem: (k: string) => void storage.delete(k),
    },
    prompt: (message: string) => {
      prompts.push(message);
      return answer;
    },
    fetch: (url: string, init?: any) => {
      calls.push({ url, init });
      const write = init?.method && init.method !== "GET";
      const ok = !write || init.headers?.["x-pantheon-operator-token"] === expected;
      return Promise.resolve({ status: ok ? 200 : 401 });
    },
  });
  vm.runInContext("var window = this;", context);
  new vm.Script(wrapper).runInContext(context);
  const fetch = (url: string, init?: any) => vm.runInContext("fetch", context)(url, init);

  // Reads: untouched, no prompt.
  assert.equal((await fetch("/lanes")).status, 200);
  assert.equal(calls.at(-1)!.init, undefined);

  // First write without a stored token: 401 -> prompt -> retry with the token, stored.
  const init = { method: "POST", headers: { "content-type": "application/json" }, body: "{}" };
  assert.equal((await fetch("/lanes/x/override", init)).status, 200);
  assert.equal(prompts.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1)!.init.headers)), { "content-type": "application/json", "x-pantheon-operator-token": "right-token" });
  assert.equal(storage.get("heimdall.operatorToken"), "right-token");
  assert.deepEqual(init.headers, { "content-type": "application/json" }, "the caller's init is not mutated");

  // Next write uses the stored token straight away.
  const before = calls.length;
  assert.equal((await fetch("/theme", { method: "POST", body: "{}" })).status, 200);
  assert.equal(calls.length, before + 1);
  assert.equal(prompts.length, 1);

  // Token rotated and the operator types a wrong one: the 401 comes back and the stored token is dropped.
  expected = "rotated";
  answer = "still-wrong";
  assert.equal((await fetch("/theme", { method: "POST", body: "{}" })).status, 401);
  assert.equal(storage.has("heimdall.operatorToken"), false);

  // Operator cancels the prompt: the 401 is returned, nothing retried.
  prompts = [];
  answer = "";
  const count = calls.length;
  assert.equal((await fetch("/theme", { method: "DELETE" })).status, 401);
  assert.equal(calls.length, count + 1);
  assert.equal(prompts.length, 1);
});

test("ui-overhaul: each dashboard view has its own URL and renders with only that view shown", () => {
  assert.equal(dashboardViewForPath("/"), "lanes");
  assert.equal(dashboardViewForPath("/dashboard/settings"), "settings");
  assert.equal(dashboardViewForPath("/dashboard/fleet/"), "fleet");
  assert.equal(dashboardViewForPath("/dashboard/nope"), null);
  assert.equal(dashboardViewForPath("/lanes"), null, "the JSON API path is never a dashboard view");
  for (const view of DASHBOARD_VIEWS) {
    const html = renderDashboardHtml("mission-control", false, view);
    const shown = [...html.matchAll(/<section class="view" data-view="([a-z]+)"[^>]*?( hidden)?>/g)];
    assert.equal(shown.length, DASHBOARD_VIEWS.length);
    for (const [, name, hidden] of shown) assert.equal(Boolean(hidden), name !== view, `${view}: ${name}`);
    assert.match(html, new RegExp(`data-view-link="${view}" aria-current="page"`));
  }
  // An unknown view falls back to Lanes instead of rendering nothing.
  assert.match(renderDashboardHtml("mission-control", false, "bogus"), /<section class="view" data-view="lanes" aria-labelledby="h-lanes">/);
});

test("ui-overhaul: the system theme is accepted; an unknown theme falls back to Mission Control", () => {
  assert.match(renderDashboardHtml("system"), /<html lang="en" data-theme="system">/);
  assert.match(renderDashboardHtml("<script>"), /<html lang="en">/);
});
