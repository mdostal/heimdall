// PANT-3819: the Claude plan lane runs the owner's own, unchanged `claude`
// command, with its own tools switched off, and never leaks its error text.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ClaudeCliBackend, CLAUDE_CLI_NO_TOOLS_REASON, renderTranscript } from "./claude-cli.js";
import { ChatFailureError, type ChatEvent, type ChatFailure, type ChatRequest } from "./types.js";

const FAKE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../test/fixtures/fake-claude.mjs");
const lane = { lane_id: "claude-plan", provider: "claude", credential: "sk-ant-oat01-test-plan" };
const request = (content: string, extra: Partial<ChatRequest> = {}): ChatRequest => ({
  body: {}, messages: [{ role: "system", content: "be brief" }, { role: "user", content }], wantsTools: false, ...extra,
});

async function run(mode: string, content = "PROMPT-SECRET-123"): Promise<{ events: ChatEvent[]; failure: ChatFailure | null; record: any; spawned: { command: string; args: string[] } | null }> {
  const dir = mkdtempSync(path.join(tmpdir(), "heimdall-fake-claude-"));
  const recordPath = path.join(dir, "record.json");
  let spawned: { command: string; args: string[] } | null = null;
  const backend = new ClaudeCliBackend({
    command: "claude",
    timeoutMs: 20_000,
    spawner: (command, args, options) => {
      spawned = { command, args };
      return spawn(process.execPath, [FAKE, ...args], {
        cwd: options.cwd,
        env: { ...options.env, FAKE_CLAUDE_MODE: mode, FAKE_CLAUDE_RECORD: recordPath },
        stdio: ["pipe", "pipe", "pipe"],
      });
    },
  });
  const events: ChatEvent[] = [];
  let failure: ChatFailure | null = null;
  try {
    const stream = await backend.start(lane, "claude-opus-5-5", request(content), new AbortController().signal);
    for await (const e of stream) events.push(e);
  } catch (err) {
    if (!(err instanceof ChatFailureError)) throw err;
    failure = err.failure;
  }
  const record = existsSync(recordPath) ? JSON.parse(readFileSync(recordPath, "utf8")) : null;
  rmSync(dir, { recursive: true, force: true });
  return { events, failure, record, spawned };
}

test("starts the plain claude command with its tools, browser, MCP and settings switched off; the prompt goes on stdin", async () => {
  const { events, failure, record, spawned } = await run("answer");
  assert.equal(failure, null);
  assert.equal(spawned!.command, "claude");
  const args = record.argv as string[];
  const flag = (name: string) => args[args.indexOf(name) + 1];
  assert.ok(args.includes("-p"));
  assert.equal(flag("--tools"), "");
  assert.ok(args.includes("--no-chrome"));
  assert.ok(args.includes("--strict-mcp-config"));
  assert.equal(flag("--setting-sources"), "");
  assert.equal(flag("--model"), "claude-opus-5-5");
  assert.equal(flag("--output-format"), "stream-json");
  assert.ok(!args.join(" ").includes("PROMPT-SECRET-123"), "the prompt is not on the command line");
  assert.ok(record.stdin.includes("PROMPT-SECRET-123"));
  assert.ok(record.stdin.includes("be brief"));
  // The plan's sign-in goes only to the owner's own command, in its env.
  assert.equal(record.token, "sk-ant-oat01-test-plan");
  assert.ok(!existsSync(record.cwd), "the scratch working dir is removed afterwards");

  const text = events.flatMap((e) => (e.type === "delta" ? [e.delta.content ?? ""] : [])).join("");
  assert.equal(text, "Hello there");
  const finish = events.find((e) => e.type === "delta" && e.finish_reason);
  assert.equal(finish && finish.type === "delta" ? finish.finish_reason : null, "stop");
});

test("refuses the run when the command's first event lists any tool", async () => {
  const { events, failure } = await run("tools");
  assert.deepEqual(events, []);
  assert.equal(failure?.kind, "unavailable");
});

test("a 'Not logged in' answer is an auth failure, and its text never reaches the app", async () => {
  const { events, failure } = await run("not_logged_in");
  assert.deepEqual(events, []);
  assert.equal(failure?.kind, "auth_failed");
  assert.ok(!JSON.stringify(failure).includes("Not logged in"));
});

test("a plan usage limit is out of credit, so the request moves to the next lane", async () => {
  const { events, failure } = await run("usage_limit");
  assert.deepEqual(events, []);
  assert.equal(failure?.kind, "out_of_credit");
});

test("tool requests and non-text messages are declined up front", () => {
  const backend = new ClaudeCliBackend({ command: "claude" });
  assert.equal(backend.supportsTools, false);
  assert.equal(backend.unsupported(request("x", { wantsTools: true })), CLAUDE_CLI_NO_TOOLS_REASON);
  assert.equal(backend.unsupported(request("x")), null);
  assert.equal(renderTranscript([{ role: "tool", content: "r", tool_call_id: "c" }]), null);
  assert.equal(renderTranscript([{ role: "user", content: [{ type: "image_url", image_url: { url: "x" } }] as never }]), null);
});
