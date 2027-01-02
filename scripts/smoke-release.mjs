// Run against a staged release in a clean Node >=22.13 environment.
// No dev dependencies, Pantheon services, or provider credentials required.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createReadStream, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

const assets = path.resolve(process.argv[2] || "release");
const work = mkdtempSync(path.join(tmpdir(), "heimdall-smoke-"));
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(PANTHEON_|HEIMDALL_|NODE_OPTIONS$)/.test(key)));
Object.assign(env, { HOME: work, npm_config_prefix: path.join(work, "npm"), PATH: `${path.join(work, "npm", "bin")}:${process.env.PATH}` });
const assetsServer = createServer((req, res) => {
  const name = req.url === "/install.sh" ? "install.sh" : req.url === "/pantheon-heimdall.tgz" ? "pantheon-heimdall.tgz" : null;
  if (!name) { res.writeHead(404).end(); return; }
  createReadStream(path.join(assets, name)).on("error", () => res.destroy()).pipe(res);
});
assetsServer.listen(0, "127.0.0.1");
await once(assetsServer, "listening");
const assetUrl = `http://127.0.0.1:${assetsServer.address().port}`;

async function run(command, args, extra = {}) {
  const child = spawn(command, args, { cwd: work, env: { ...env, ...extra }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", b => { output += b; });
  child.stderr.on("data", b => { output += b; });
  const [code] = await once(child, "exit");
  assert.equal(code, 0, output);
  return output;
}

let service;
let serviceExit;
let base;
let logs = "";
async function stop() {
  if (!service) return;
  if (service.exitCode === null) service.kill("SIGTERM");
  const timer = setTimeout(() => {
    try { process.kill(-service.pid, "SIGKILL"); } catch {}
  }, 10_000);
  try {
    const [code] = await serviceExit;
    assert.equal(code, 0, "service shim must forward shutdown and exit cleanly");
  } finally {
    clearTimeout(timer);
    service = undefined;
  }
}
async function start() {
  // Reserve an available port, then let the service bind it.
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  base = `http://127.0.0.1:${port}`;
  service = spawn("heimdall", ["serve"], { cwd: work, env: { ...env, PORT: String(port) }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  serviceExit = once(service, "exit");
  service.stdout.on("data", b => { logs += b; });
  service.stderr.on("data", b => { logs += b; });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(300) })).ok) return; } catch {}
    if (service.exitCode !== null) throw new Error(`Service exited: ${logs}`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Service did not become ready: ${logs}`);
}

try {
  const install = await run("bash", ["-o", "pipefail", "-c", `curl -fsSL ${assetUrl}/install.sh | bash`], { HEIMDALL_INSTALL_SOURCE: `${assetUrl}/pantheon-heimdall.tgz` });
  assert.match(install, /Heimdall is installed/);
  assert.match(await run("heimdall", ["--help"]), /Usage: heimdall/);
  await start();
  const tokenFile = path.join(work, ".heimdall", "operator-token");
  const token = readFileSync(tokenFile, "utf8").trim();
  assert.match(token, /^[a-f0-9]{64}$/);
  const post = (endpoint, body, auth = token) => fetch(`${base}${endpoint}`, { method: "POST", headers: { "content-type": "application/json", ...(auth ? { authorization: `Bearer ${auth}` } : {}) }, body: JSON.stringify(body) });
  const lane = { lane_id: "demo", provider: "ollama", model: "demo-model", token: "local-placeholder" };
  assert.equal((await post("/lanes", lane, "")).status, 401);
  assert.equal((await post("/lanes", lane, "wrong")).status, 401);
  assert.equal((await post("/lanes", lane)).status, 201);
  await stop();
  await start();
  assert.equal(readFileSync(tokenFile, "utf8").trim(), token);
  const disabled = await post("/lanes/demo/override", { state: "disabled" });
  assert.equal(disabled.status, 200);
  assert.equal((await disabled.json()).manual_override, "disabled");
  const lanes = await (await fetch(`${base}/lanes`)).json();
  assert.equal(lanes.find(l => l.lane_id === "demo").effective_enabled, false);
  assert.ok(logs.includes(tokenFile));
  assert.ok(!logs.includes(token));
  console.log("PASS: curl installer, CLI help, local token, denied unauthenticated writes, lane add, restart, and disable.");
} finally {
  await stop();
  await new Promise(resolve => assetsServer.close(resolve));
  rmSync(work, { recursive: true, force: true });
}
