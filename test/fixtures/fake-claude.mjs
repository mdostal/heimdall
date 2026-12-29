#!/usr/bin/env node
// A stand-in for the `claude` command in chat tests (PANT-3819).
// It records how it was started, then prints the stream FAKE_CLAUDE_MODE asks for.
import { writeFileSync, readFileSync } from "node:fs";

const stdin = readFileSync(0, "utf8");
if (process.env.FAKE_CLAUDE_RECORD) {
  writeFileSync(process.env.FAKE_CLAUDE_RECORD, JSON.stringify({
    argv: process.argv.slice(2),
    stdin,
    cwd: process.cwd(),
    token: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null,
  }));
}
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const mode = process.env.FAKE_CLAUDE_MODE ?? "answer";
const tools = mode === "tools" ? ["Bash", "mcp__claude-in-chrome__navigate"] : [];
out({ type: "system", subtype: "init", tools, mcp_servers: [], model: "claude-test" });
if (mode === "not_logged_in") {
  out({ type: "assistant", message: { model: "<synthetic>", content: [{ type: "text", text: "Not logged in · Please run /login" }] } });
  out({ type: "result", subtype: "success", is_error: true, result: "Not logged in · Please run /login" });
  process.exit(1);
}
if (mode === "usage_limit") {
  out({ type: "result", subtype: "success", is_error: true, result: "Claude AI usage limit reached|1893456000" });
  process.exit(1);
}
const ev = (event) => out({ type: "stream_event", event });
ev({ type: "message_start", message: { model: "claude-test" } });
ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello " } });
ev({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "there" } });
ev({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 4, output_tokens: 2 } });
out({ type: "assistant", message: { model: "claude-test", content: [{ type: "text", text: "Hello there" }] } });
out({ type: "result", subtype: "success", is_error: false, result: "Hello there" });
