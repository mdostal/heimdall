// PANT-3819 (heimdall#184): Claude plan lanes answer through the owner's own
// `claude` command, the same way the health probe checks them.
//
// Anthropic's terms allow a plan sign-in only through Claude Code itself, for
// the plan's owner (https://code.claude.com/docs/en/legal-and-compliance).
// So this backend never calls an API with the plan token: it runs the
// unchanged `claude` CLI with the token in its environment, exactly as
// probeClaudeSubscriptionLane does, on the owner's computer.
//
// The CLI brings tools of its own (file edits, shell, browser via Chrome,
// MCP servers from settings). They are all switched off with
// `--tools "" --no-chrome --strict-mcp-config --setting-sources ""`, and the
// tool list in the first (system/init) event is checked: if anything is
// still there the run is killed and the lane counts as unavailable.
//
// Tool calls for the *app* cannot be done cleanly this way (the CLI runs
// its own tools, it doesn't hand tool calls back), so this lane is text only
// and /v1/models says so. A request that carries `tools` skips these lanes.
//
// The request text goes in on stdin only: never in argv (visible in `ps`),
// never in a file. The CLI runs in a fresh empty directory, removed after.

import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

import { parseClaudeCapSignal } from "../error-parser.js";
import { isModelScopedCap, limitFromClaudeCapSignal, type LimitObservation } from "../limits.js";
import { ChatFailureError, type ChatBackend, type ChatEvent, type ChatFailure, type ChatLane, type ChatMessage, type ChatRequest } from "./types.js";

export const CLAUDE_SUBSCRIPTION_PREFIX = "sk-ant-oat01-";

export function isClaudePlanCredential(credential: string): boolean {
  return credential.startsWith(CLAUDE_SUBSCRIPTION_PREFIX);
}

/** The flags that switch off every tool the CLI would bring. Exported for tests and docs. */
export const CLAUDE_CLI_ISOLATION_FLAGS = ["--tools", "", "--no-chrome", "--strict-mcp-config", "--setting-sources", ""] as const;

const SYSTEM_PROMPT =
  "You are answering one chat request relayed by a local app. The conversation is given below. " +
  "Reply as the assistant to the last user turn. Answer with text only.";

export const CLAUDE_CLI_NO_TOOLS_REASON =
  "Claude plan lanes answer through the owner's own `claude` command, which runs its own tools and cannot hand tool calls back to the app, so tool calls are not supported on this lane.";

export const CLAUDE_CLI_DEFAULT_TIMEOUT_MS = 300_000;

export type Spawner = (command: string, args: string[], options: { env: NodeJS.ProcessEnv; cwd: string }) => ChildProcess;

export interface ClaudeCliOptions {
  command?: string;
  spawner?: Spawner;
  timeoutMs?: number;
  now?: () => Date;
}

const defaultSpawner: Spawner = (command, args, options) =>
  spawn(command, args, { env: options.env, cwd: options.cwd, stdio: ["pipe", "pipe", "pipe"] });

function messageText(message: ChatMessage): string | null {
  const content = message.content;
  if (content === null || content === undefined) return "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const part of content as unknown[]) {
    if (part && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string") {
      parts.push((part as { text: string }).text);
    } else {
      return null;
    }
  }
  return parts.join("\n");
}

/** The conversation as one plain-text prompt. Null when it has anything but text. */
export function renderTranscript(messages: readonly ChatMessage[]): string | null {
  const lines: string[] = [];
  for (const message of messages) {
    const text = messageText(message);
    if (text === null) return null;
    const role = typeof message.role === "string" ? message.role : "user";
    if (role === "tool" || message.tool_calls !== undefined) return null;
    lines.push(`<${role}>\n${text}\n</${role}>`);
  }
  return lines.join("\n\n");
}

function failure(partial: Partial<ChatFailure> & Pick<ChatFailure, "kind" | "reason">): ChatFailure {
  return {
    http_status: 502,
    error_code: "unknown",
    reset_at: null,
    ...partial,
  };
}

// The limit as observed, with a fixed reason: the CLI's text never gets stored.
function chatLimit(signal: NonNullable<ReturnType<typeof parseClaudeCapSignal>>): LimitObservation | undefined {
  const limit = limitFromClaudeCapSignal(signal);
  return limit ? { ...limit, reason: "reported by the claude CLI on a chat request" } : undefined;
}

/** Turns the CLI's own failure text into a ChatFailure. The text itself is never stored. */
export function classifyCliFailure(text: string, now: Date): ChatFailure {
  const signal = parseClaudeCapSignal({ message: text }, now);
  if (signal) {
    if (signal.kind === "oauth_expired") {
      return failure({ kind: "auth_failed", reason: "claude CLI chat failed: sign-in expired", error_code: "auth_failed" });
    }
    if (isModelScopedCap(signal)) {
      return failure({
        kind: "out_of_credit", http_status: 429, reason: "claude CLI chat failed: model limit reached",
        error_code: "quota_exceeded", reset_at: signal.reset_at,
        limit: chatLimit(signal),
      });
    }
    if (signal.kind === "rate_limit") {
      return failure({ kind: "rate_limited", http_status: 429, reason: "claude CLI chat failed: rate limited", error_code: "rate_limit", reset_at: signal.reset_at });
    }
    return failure({
      kind: "out_of_credit", http_status: 429, reason: `claude CLI chat failed: ${signal.kind.replace("_", " ")} reached`,
      error_code: "quota_exceeded", reset_at: signal.reset_at,
      limit: chatLimit(signal),
    });
  }
  if (/401|authenticat|invalid api key|not logged in|please run \/login/i.test(text)) {
    return failure({ kind: "auth_failed", reason: "claude CLI chat failed: auth failed", error_code: "auth_failed" });
  }
  return failure({ kind: "unavailable", reason: "claude CLI chat failed", error_code: "server_error" });
}

const STOP_REASONS: Record<string, string> = { end_turn: "stop", stop_sequence: "stop", max_tokens: "length", refusal: "content_filter" };

interface CliEvent {
  type?: string;
  subtype?: string;
  tools?: unknown;
  mcp_servers?: unknown;
  is_error?: boolean;
  result?: unknown;
  usage?: Record<string, unknown>;
  event?: { type?: string; delta?: { type?: string; text?: string; stop_reason?: string } };
  message?: { content?: Array<{ type?: string; text?: string }>; stop_reason?: string };
}

function usageFrom(raw: Record<string, unknown> | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  const input = Number(raw.input_tokens ?? 0) + Number(raw.cache_read_input_tokens ?? 0) + Number(raw.cache_creation_input_tokens ?? 0);
  const output = Number(raw.output_tokens ?? 0);
  if (!Number.isFinite(input) || !Number.isFinite(output)) return null;
  return { prompt_tokens: input, completion_tokens: output, total_tokens: input + output };
}

export class ClaudeCliBackend implements ChatBackend {
  readonly kind = "claude_cli";
  readonly supportsTools = false;
  private readonly command: string;
  private readonly spawner: Spawner;
  private readonly timeoutMs: number;
  private readonly now: () => Date;

  constructor(options: ClaudeCliOptions = {}) {
    this.command = options.command ?? process.env.HEIMDALL_CLAUDE_COMMAND ?? "claude";
    this.spawner = options.spawner ?? defaultSpawner;
    this.timeoutMs = options.timeoutMs ?? CLAUDE_CLI_DEFAULT_TIMEOUT_MS;
    this.now = options.now ?? (() => new Date());
  }

  unsupported(request: ChatRequest): string | null {
    if (request.wantsTools) return CLAUDE_CLI_NO_TOOLS_REASON;
    if (renderTranscript(request.messages) === null) return "Claude plan lanes take text messages only.";
    return null;
  }

  async start(lane: ChatLane, model: string, request: ChatRequest, signal: AbortSignal): Promise<AsyncIterable<ChatEvent>> {
    const prompt = renderTranscript(request.messages);
    if (prompt === null) {
      throw new ChatFailureError(failure({ kind: "rejected", http_status: 400, reason: "chat request not text only", client_message: "Claude plan lanes take text messages only." }));
    }
    const cwd = await mkdtemp(path.join(tmpdir(), "heimdall-chat-"));
    const args = [
      "-p",
      "--output-format", "stream-json",
      "--verbose",
      "--include-partial-messages",
      ...CLAUDE_CLI_ISOLATION_FLAGS,
      "--no-session-persistence",
      "--max-turns", "1",
      "--model", model,
      "--system-prompt", SYSTEM_PROMPT,
    ];
    let child: ChildProcess;
    try {
      child = this.spawner(this.command, args, { env: { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: lane.credential }, cwd });
    } catch {
      await rm(cwd, { recursive: true, force: true });
      throw new ChatFailureError(failure({ kind: "unavailable", reason: "claude CLI could not start", error_code: "server_error" }));
    }
    child.stdin?.on("error", () => {});
    child.stdin?.end(prompt);
    return this.read(child, cwd, signal);
  }

  private async *read(child: ChildProcess, cwd: string, signal: AbortSignal): AsyncGenerator<ChatEvent> {
    const stderrChunks: string[] = [];
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (stderrChunks.join("").length < 16_384) stderrChunks.push(chunk);
    });
    const exited = new Promise<number | null>((resolve) => {
      child.once("close", (code) => resolve(code));
      child.once("error", () => resolve(-1));
    });
    const kill = () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    };
    const timer = setTimeout(kill, this.timeoutMs);
    signal.addEventListener("abort", kill, { once: true });

    let sawInit = false;
    let sawPartialText = false;
    let finish: string | null = null;
    let resultEvent: CliEvent | null = null;
    let fallbackText = "";
    const nonJsonOutput: string[] = [];
    try {
      const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity });
      for await (const line of lines) {
        if (line.trim() === "") continue;
        let event: CliEvent;
        try {
          event = JSON.parse(line) as CliEvent;
        } catch {
          if (nonJsonOutput.join("").length < 16_384) nonJsonOutput.push(line);
          continue;
        }
        if (!sawInit) {
          if (event.type !== "system" || event.subtype !== "init") {
            if (event.type === "result") {
              resultEvent = event;
              break;
            }
            continue;
          }
          sawInit = true;
          const tools = Array.isArray(event.tools) ? event.tools : null;
          const mcp = Array.isArray(event.mcp_servers) ? event.mcp_servers : [];
          if (tools === null || tools.length > 0 || mcp.length > 0) {
            kill();
            throw new ChatFailureError(failure({
              kind: "unavailable", reason: "claude CLI started with tools despite isolation flags; refused", error_code: "server_error",
            }));
          }
          continue;
        }
        if (event.type === "stream_event" && event.event) {
          const inner = event.event;
          if (inner.type === "content_block_delta" && inner.delta?.type === "text_delta" && typeof inner.delta.text === "string") {
            sawPartialText = true;
            yield { type: "delta", delta: { content: inner.delta.text }, finish_reason: null };
          } else if (inner.type === "message_delta" && inner.delta?.stop_reason) {
            finish = STOP_REASONS[inner.delta.stop_reason] ?? "stop";
          }
          continue;
        }
        if (event.type === "assistant" && !sawPartialText && event.message?.content) {
          // Held until the result says success: on a failure (not logged in,
          // limit reached) the CLI puts its error text in a synthetic
          // assistant message, which must never reach the app as an answer.
          fallbackText += event.message.content.filter((b) => b.type === "text" && typeof b.text === "string").map((b) => b.text).join("");
          if (event.message.stop_reason) finish = STOP_REASONS[event.message.stop_reason] ?? "stop";
          continue;
        }
        if (event.type === "result") {
          resultEvent = event;
          break;
        }
      }
      const code = await exited;
      if (signal.aborted) return;
      const failed = resultEvent === null ? code !== 0 : resultEvent.is_error === true || (resultEvent.subtype !== undefined && resultEvent.subtype !== "success");
      if (failed) {
        const text = [typeof resultEvent?.result === "string" ? resultEvent.result : "", ...nonJsonOutput, ...stderrChunks].join("\n");
        throw new ChatFailureError(classifyCliFailure(text, this.now()));
      }
      if (!sawInit) {
        throw new ChatFailureError(failure({ kind: "unavailable", reason: "claude CLI gave no init event; refused", error_code: "server_error" }));
      }
      if (!sawPartialText && fallbackText !== "") yield { type: "delta", delta: { content: fallbackText }, finish_reason: null };
      yield { type: "delta", delta: {}, finish_reason: finish ?? "stop" };
      const usage = usageFrom(resultEvent?.usage);
      if (usage) yield { type: "usage", usage };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", kill);
      kill();
      await rm(cwd, { recursive: true, force: true }).catch(() => {});
    }
  }
}
