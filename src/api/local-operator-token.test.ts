import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ensureLocalOperatorToken } from "./local-operator-token.js";

test("simultaneous first starts all use the same complete token", async t => {
  const dir = mkdtempSync(path.join(tmpdir(), "heimdall-token-race-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "private", "token");
  const moduleUrl = new URL("./local-operator-token.ts", import.meta.url).href;
  const results = await Promise.all(Array.from({ length: 4 }, () => new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
      `import { ensureLocalOperatorToken } from ${JSON.stringify(moduleUrl)}; process.stdout.write(ensureLocalOperatorToken(process.argv[1]));`, file]);
    let output = "";
    let error = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { error += chunk; });
    child.on("error", reject);
    child.on("close", code => code === 0 ? resolve(output) : reject(new Error(error)));
  })));
  assert.equal(new Set(results).size, 1);
  assert.match(results[0], /^[a-f0-9]{64}$/);
  assert.equal(results[0], readFileSync(file, "utf8").trim());
});

test("local token persists, is random, and has private permissions", t => {
  const dir = mkdtempSync(path.join(tmpdir(), "heimdall-token-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "private", "token");
  const token = ensureLocalOperatorToken(file);
  assert.match(token, /^[a-f0-9]{64}$/);
  assert.equal(ensureLocalOperatorToken(file), token);
  assert.notEqual(ensureLocalOperatorToken(path.join(dir, "other", "token")), token);
  if (process.platform !== "win32") {
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(path.dirname(file)).mode & 0o777, 0o700);
  }
});

test("malformed and unsafe existing files are refused, never overwritten", { skip: process.platform === "win32" }, t => {
  const dir = mkdtempSync(path.join(tmpdir(), "heimdall-token-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "token");
  writeFileSync(file, "invalid", { mode: 0o600 });
  assert.throws(() => ensureLocalOperatorToken(file), /invalid local/);
  assert.equal(readFileSync(file, "utf8"), "invalid");
  writeFileSync(file, "a".repeat(64));
  chmodSync(file, 0o644);
  assert.throws(() => ensureLocalOperatorToken(file), /private/);
  chmodSync(file, 0o600);
  const link = path.join(dir, "link");
  symlinkSync(file, link);
  assert.throws(() => ensureLocalOperatorToken(link));
  chmodSync(dir, 0o777);
  assert.throws(() => ensureLocalOperatorToken(file), /directory/);
  chmodSync(dir, 0o700);
});
