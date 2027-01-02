// PANT-2108: the operator token on every Heimdall write endpoint.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createHttpServer } from "./http-server.js";
import {
  createOperatorTokenGuard,
  pantheonOperatorTokenResolver,
  presentedToken,
  requiresOperatorToken,
  tokenMatches,
  OPERATOR_TOKEN_TAGS,
  type OperatorTokenGuard,
} from "./operator-token.js";
import { Fleet, parseFleetConfig } from "../core/fleet.js";
import { LaneRegistry } from "../core/lane-registry.js";
import { StateStore } from "../core/state-store.js";

const TOKEN = "operator-token-under-test";
const quiet = { warn: () => {} };

// ---- unit: helpers -------------------------------------------------------

test("requiresOperatorToken: every method but GET, HEAD and OPTIONS", () => {
  for (const m of ["POST", "PATCH", "PUT", "DELETE", "post", "PROPFIND"]) assert.equal(requiresOperatorToken(m), true, m);
  for (const m of ["GET", "HEAD", "OPTIONS", "get", undefined]) assert.equal(requiresOperatorToken(m), false, String(m));
});

test("presentedToken reads the header first, then Authorization: Bearer", () => {
  assert.equal(presentedToken({ headers: { "x-pantheon-operator-token": " abc " } }), "abc");
  assert.equal(presentedToken({ headers: { authorization: "Bearer xyz" } }), "xyz");
  assert.equal(presentedToken({ headers: { authorization: "bearer   xyz" } }), "xyz");
  assert.equal(presentedToken({ headers: { "x-pantheon-operator-token": "abc", authorization: "Bearer xyz" } }), "abc");
  assert.equal(presentedToken({ headers: { authorization: "Basic Zm9vOmJhcg==" } }), undefined);
  assert.equal(presentedToken({ headers: { "x-pantheon-operator-token": "  " } }), undefined);
  assert.equal(presentedToken({ headers: {} }), undefined);
});

test("tokenMatches compares exactly, including tokens of different lengths", () => {
  assert.equal(tokenMatches("secret", "secret"), true);
  assert.equal(tokenMatches("secret", "secreT"), false);
  assert.equal(tokenMatches("secret", "secret-longer"), false);
  assert.equal(tokenMatches("secret", ""), false);
});

// ---- unit: guard modes ---------------------------------------------------

const withToken = (token?: string) => ({ headers: token === undefined ? {} : { "x-pantheon-operator-token": token } });

test("env mode: PANTHEON_OPERATOR_TOKEN set -> missing 401, wrong 401, right ok", async () => {
  const guard = createOperatorTokenGuard({ PANTHEON_OPERATOR_TOKEN: TOKEN }, { logger: quiet });
  assert.equal(guard.mode, "env");
  assert.deepEqual(await guard.check(withToken()), { ok: false, status: 401, error: "operator token required", problem: "missing" });
  assert.deepEqual(await guard.check(withToken("nope")), { ok: false, status: 401, error: "invalid operator token", problem: "invalid" });
  assert.deepEqual(await guard.check(withToken(TOKEN)), { ok: true });
  assert.deepEqual(await guard.check({ headers: { authorization: `Bearer ${TOKEN}` } }), { ok: true });
});

test("unconfigured: no token source and no dev flag -> every write 503 (fail closed)", async () => {
  const warnings: string[] = [];
  const guard = createOperatorTokenGuard({ HEIMDALL_OPERATOR_TOKEN_FILE: "/dev/null/operator-token" }, { logger: { warn: (m) => warnings.push(m) } });
  assert.equal(guard.mode, "unconfigured");
  assert.equal((await guard.check(withToken(TOKEN))).ok, false);
  const verdict = await guard.check(withToken());
  assert.equal(verdict.ok === false && verdict.status, 503);
  assert.match(warnings.join("\n"), /no operator token configured/);
});

test("standalone creates a persistent private token; legacy dev flag never opens writes", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "heimdall-auth-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "private", "operator-token");
  const warnings: string[] = [];
  const env = { HEIMDALL_OPERATOR_TOKEN_FILE: file, HEIMDALL_ALLOW_UNAUTHENTICATED_WRITES: "1" };
  const guard = createOperatorTokenGuard(env, { logger: { warn: m => warnings.push(m) } });
  const token = readFileSync(file, "utf8").trim();
  assert.equal(guard.mode, "local");
  assert.deepEqual(await guard.check(withToken()), { ok: false, status: 401, error: "operator token required", problem: "missing" });
  assert.deepEqual(await guard.check(withToken("wrong")), { ok: false, status: 401, error: "invalid operator token", problem: "invalid" });
  assert.deepEqual(await guard.check(withToken(token)), { ok: true });
  assert.ok(warnings.some(m => m.includes(file)));
  assert.ok(warnings.every(m => !m.includes(token)));
  const restarted = createOperatorTokenGuard(env, { logger: quiet });
  assert.deepEqual(await restarted.check(withToken(token)), { ok: true });
  await withServer(restarted, async base => {
    const added = await fetch(`${base}/lanes`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ lane_id: "demo", provider: "ollama", model: "demo-model", token: "local-placeholder" }) });
    assert.equal(added.status, 201);
    const disabled = await fetch(`${base}/lanes/claude/override`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ state: "disabled" }) });
    assert.equal(disabled.status, 200);
  });
});

test("a configured token wins over the dev flag", async () => {
  const guard = createOperatorTokenGuard({ PANTHEON_OPERATOR_TOKEN: TOKEN, HEIMDALL_ALLOW_UNAUTHENTICATED_WRITES: "1" }, { logger: quiet });
  assert.equal(guard.mode, "env");
  assert.equal((await guard.check(withToken())).ok, false);
});

test("the token value is never logged", async () => {
  const warnings: string[] = [];
  const logger = { warn: (m: string) => warnings.push(m) };
  const guard = createOperatorTokenGuard({ PANTHEON_OPERATOR_TOKEN: TOKEN }, { logger });
  await guard.check(withToken("wrong-guess"));
  await guard.check(withToken(TOKEN));
  for (const w of warnings) {
    assert.ok(!w.includes(TOKEN));
    assert.ok(!w.includes("wrong-guess"));
  }
});

test("rotation: a mismatch re-reads the token, at most once per refresh interval", async () => {
  let current = "old-token";
  let reads = 0;
  let clock = 0;
  const guard = createOperatorTokenGuard({}, {
    resolveToken: async () => {
      reads += 1;
      return current;
    },
    now: () => clock,
    refreshIntervalMs: 60_000,
    logger: quiet,
  });
  assert.deepEqual(await guard.check(withToken("old-token")), { ok: true });
  assert.equal(reads, 1);
  current = "new-token";
  clock = 1_000;
  // Inside the interval: no re-read, the new token is refused for now.
  assert.equal((await guard.check(withToken("new-token"))).ok, false);
  assert.equal((await guard.check(withToken("bogus"))).ok, false);
  assert.equal(reads, 1);
  clock = 61_000;
  assert.deepEqual(await guard.check(withToken("new-token")), { ok: true });
  assert.equal(reads, 2);
  assert.equal((await guard.check(withToken("old-token"))).ok, false);
});

test("a resolver that cannot read the token yields 503 until it can", async () => {
  let value: string | undefined;
  let clock = 0;
  const guard = createOperatorTokenGuard({}, { resolveToken: async () => value, now: () => clock, logger: quiet });
  const first = await guard.check(withToken(TOKEN));
  assert.equal(first.ok === false && first.status, 503);
  const missing = await guard.check(withToken());
  assert.equal(missing.ok === false && missing.status, 503);
  value = TOKEN;
  clock = 60_000;
  assert.deepEqual(await guard.check(withToken(TOKEN)), { ok: true });
});

test("concurrent checks share one resolve", async () => {
  let reads = 0;
  const guard = createOperatorTokenGuard({}, {
    resolveToken: async () => {
      reads += 1;
      await new Promise((r) => setTimeout(r, 10));
      return TOKEN;
    },
    logger: quiet,
  });
  const verdicts = await Promise.all([1, 2, 3, 4, 5].map(() => guard.check(withToken(TOKEN))));
  assert.ok(verdicts.every((v) => v.ok));
  assert.equal(reads, 1);
});

// ---- unit: core-api secrets facade --------------------------------------

test("pantheon mode: reads the token through core-api /api/secrets/inject and deletes the file", async () => {
  const calls: { url: string; body: any }[] = [];
  const deleted: string[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init.body)) });
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;
  const guard = createOperatorTokenGuard(
    { HEIMDALL_CREDENTIAL_SOURCE: "pantheon", PANTHEON_API_URL: "http://core-api:3012/", PANTHEON_SECRETS_SHARED_DIR: "/shared" },
    {
      fetchImpl,
      generateId: () => "fixed-id",
      readFile: async (p) => {
        assert.equal(p, "/shared/fixed-id.secret");
        return `VALUE="${TOKEN}"\n`;
      },
      deleteFile: async (p) => {
        deleted.push(p);
      },
      logger: quiet,
    },
  );
  assert.equal(guard.mode, "pantheon");
  assert.deepEqual(await guard.check(withToken(TOKEN)), { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://core-api:3012/api/secrets/inject");
  assert.deepEqual(calls[0].body, { tags: OPERATOR_TOKEN_TAGS, target: "file", path: "/shared/fixed-id.secret", format: "env", key: "VALUE" });
  assert.deepEqual(deleted, ["/shared/fixed-id.secret"]);
});

test("pantheon resolver: core-api refusing or unreachable -> undefined, still cleans up, no value logged", async () => {
  const warnings: string[] = [];
  const deleted: string[] = [];
  const logger = { warn: (m: string) => warnings.push(m) };
  const deleteFile = async (p: string) => {
    deleted.push(p);
  };
  const refusing = pantheonOperatorTokenResolver({}, { fetchImpl: (async () => new Response("no", { status: 404 })) as unknown as typeof fetch, deleteFile, logger });
  assert.equal(await refusing(), undefined);
  const down = pantheonOperatorTokenResolver({}, {
    fetchImpl: (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch,
    deleteFile,
    logger,
  });
  assert.equal(await down(), undefined);
  const empty = pantheonOperatorTokenResolver({}, { fetchImpl: (async () => new Response("{}")) as unknown as typeof fetch, readFile: async () => "VALUE=\n", deleteFile, logger });
  assert.equal(await empty(), undefined);
  assert.equal(deleted.length, 3);
  assert.match(warnings.join("\n"), /HTTP 404/);
  assert.match(warnings.join("\n"), /ECONNREFUSED/);
});

// ---- HTTP: every write route ---------------------------------------------

const FLEET = {
  machines: [{ machine: "host-b", policy: { max_level: 4, quiet_minutes: 0 } }],
  workers: [{ worker_id: "host-b-claude", machine: "host-b", lane_id: "claude", runtime: "claude", capacity: 4, agents: [{ name: "a", boards: ["PANT"] }] }],
};

async function withServer(guard: OperatorTokenGuard, fn: (base: string) => Promise<void>): Promise<void> {
  const store = new StateStore(":memory:");
  const registry = new LaneRegistry([{ lane_id: "claude", provider: "claude", credential_ref: "T" }], { resolve: () => "secret" });
  store.upsertLane({ lane_id: "claude", provider: "claude", credential_ref: "T" });
  store.recordStatus({ lane_id: "claude", status: "up", reason: null, reset_at: null, signal_source: "passive", observed_at: new Date().toISOString() });
  const offline = (async () => new Response("{}", { status: 503 })) as typeof fetch;
  const server = createHttpServer(registry, store, undefined, undefined, offline, undefined, undefined, undefined, undefined, "http://127.0.0.1:9", false, new Fleet(store, parseFleetConfig(FLEET)), guard);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
}

/** Every write route Heimdall serves (method, path). New routes are guarded by method anyway. */
const WRITE_ROUTES: [string, string][] = [
  ["POST", "/lanes"],
  ["PATCH", "/lanes/claude"],
  ["POST", "/lanes/claude/refresh"],
  ["POST", "/lanes/claude/override"],
  ["POST", "/lanes/claude/reset-at"],
  ["POST", "/lanes/claude/headroom"],
  ["POST", "/lanes/claude/cost-tier"],
  ["POST", "/lanes/claude/max-usage"],
  ["POST", "/lanes/claude/limits/clear"],
  ["POST", "/lanes/claude/models/claude-fable-5-2"],
  ["POST", "/routing-strategy"],
  ["POST", "/backoff-policy"],
  ["POST", "/backoff-policy/override/claude"],
  ["POST", "/backoff-policy/progressive-level-cap"],
  ["POST", "/backoff-policy/exponential-multiplier"],
  ["POST", "/backoff-policy/exponential-ceiling-ms"],
  ["POST", "/theme"],
  ["POST", "/desktop-icon"],
  ["POST", "/agent-onboarding-dismissed"],
  ["POST", "/models/refresh"],
  ["POST", "/models/claude/claude-fable-5-2"],
  ["POST", "/route"],
  ["POST", "/route/some-decision/outcome"],
  ["POST", "/rotation/claude/rotate"],
  ["POST", "/fleet/machines/host-b/report"],
  ["POST", "/fleet/machines/host-b/override"],
  ["POST", "/fleet/workers/host-b-claude/override"],
  ["POST", "/fleet/workers"],
  ["POST", "/fleet/machines"],
  ["DELETE", "/fleet/workers/host-b-claude"],
  ["PUT", "/lanes/claude"],
];

const send = (base: string, method: string, path: string, headers: Record<string, string> = {}) =>
  fetch(`${base}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: "{}" });

test("every write route: no token 401, wrong token 401, valid token gets past the guard", async () => {
  const guard = createOperatorTokenGuard({ PANTHEON_OPERATOR_TOKEN: TOKEN }, { logger: quiet });
  await withServer(guard, async (base) => {
    for (const [method, path] of WRITE_ROUTES) {
      const none = await send(base, method, path);
      assert.equal(none.status, 401, `${method} ${path} without a token`);
      assert.deepEqual(await none.json(), { error: "operator token required" });

      const wrong = await send(base, method, path, { "x-pantheon-operator-token": "wrong" });
      assert.equal(wrong.status, 401, `${method} ${path} with a wrong token`);
      assert.deepEqual(await wrong.json(), { error: "invalid operator token" });

      const wrongBearer = await send(base, method, path, { authorization: "Bearer wrong" });
      assert.equal(wrongBearer.status, 401, `${method} ${path} with a wrong bearer token`);

      // Past the guard the route answers on its own terms (200, 400 for the
      // empty body, 404 for an unknown id), never the guard's 401/503.
      for (const headers of [{ "x-pantheon-operator-token": TOKEN }, { authorization: `Bearer ${TOKEN}` }]) {
        const ok = await send(base, method, path, headers);
        await ok.text();
        assert.ok(ok.status !== 401 && ok.status !== 503, `${method} ${path} with a valid token answered ${ok.status}`);
      }
    }
  });
});

test("a refused write changes nothing", async () => {
  const guard = createOperatorTokenGuard({ PANTHEON_OPERATOR_TOKEN: TOKEN }, { logger: quiet });
  await withServer(guard, async (base) => {
    const before = await (await fetch(`${base}/routing-strategy`)).json();
    const target = before.active === "priority" ? "round-robin" : "priority";
    const refused = await fetch(`${base}/routing-strategy`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ strategy: target }) });
    assert.equal(refused.status, 401);
    assert.deepEqual(await (await fetch(`${base}/routing-strategy`)).json(), before);
    const allowed = await fetch(`${base}/routing-strategy`, { method: "POST", headers: { "content-type": "application/json", "x-pantheon-operator-token": TOKEN }, body: JSON.stringify({ strategy: target }) });
    assert.equal(allowed.status, 200);
    assert.equal((await (await fetch(`${base}/routing-strategy`)).json()).active, target);
  });
});

test("reads stay open without a token: GET /lanes, /healthz, /readyz, /metrics, /status, /fleet, /, /events", async () => {
  const guard = createOperatorTokenGuard({ PANTHEON_OPERATOR_TOKEN: TOKEN }, { logger: quiet });
  await withServer(guard, async (base) => {
    for (const path of ["/lanes", "/healthz", "/readyz", "/metrics", "/status", "/fleet", "/routing-strategy", "/"]) {
      const res = await fetch(`${base}${path}`);
      await res.text();
      // /readyz may honestly answer 503 (not ready); it must never be the guard's 401.
      assert.notEqual(res.status, 401, `GET ${path}`);
      if (path !== "/readyz") assert.equal(res.status, 200, `GET ${path}`);
    }
    const controller = new AbortController();
    const events = await fetch(`${base}/events`, { signal: controller.signal });
    assert.equal(events.status, 200);
    controller.abort();
  });
});

test("unconfigured server: writes 503, reads still work", async () => {
  const guard = createOperatorTokenGuard({ HEIMDALL_OPERATOR_TOKEN_FILE: "/dev/null/operator-token" }, { logger: quiet });
  await withServer(guard, async (base) => {
    const res = await send(base, "POST", "/lanes/claude/override", { "x-pantheon-operator-token": TOKEN });
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { error: "operator token not configured" });
    assert.equal((await fetch(`${base}/lanes`)).status, 200);
  });
});
