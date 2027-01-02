#!/usr/bin/env node
// Cross-platform CLI shim. Deliberately NOT a shebang-flag entrypoint and
// NOT NODE_OPTIONS-based: npm's generated cmd-shim on Windows does not
// forward shebang flags at all, and NODE_OPTIONS leaks into any child
// process the CLI itself spawns. spawnSync against process.execPath is the
// only approach that behaves identically on macOS/Linux/Windows.
//
// tsconfig.json's rootDir: "." + outDir: "dist" preserves the src/ prefix
// in the compiled output, so the real entrypoints are dist/src/api/cli.js
// and dist/src/api/mcp-server.js, not bare dist/cli.js / dist/mcp-server.js.
//
// `heimdall mcp` is special-cased to the stdio MCP server entrypoint
// (mcp-server.ts speaks the MCP protocol over stdin/stdout and never
// returns) rather than cli.ts's one-shot argv dispatcher — this is the
// exact invocation (`heimdall mcp`) that `heimdall agent init` registers
// with Claude Code / Codex, so it has to actually start the MCP server.
// Every other verb goes to cli.ts's existing dispatcher (lanes/route/
// route-outcome).

import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const apiDir = join(__dirname, "..", "dist", "src", "api");

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h") || args[0] === "help") {
  console.log(`Usage: heimdall <command>

Commands:
  serve           Start the HTTP service (default port 4870)
  lanes           List configured lanes
  status          Show lane health and routing status
  route           Select a lane for a task
  report          Show route outcome reports
  route-outcome   Record a route outcome
  agent init      Register agent integrations (optional)
  mcp             Start the MCP server
  bakeoff         Compare lane performance

Standalone writes require the local operator token. The service prints its
file location at startup; default: ~/.heimdall/operator-token.
`);
  process.exit(0);
}
const isMcp = args[0] === "mcp";
const isServe = args[0] === "serve";
const targetPath = join(apiDir, isServe ? "../main.js" : isMcp ? "mcp-server.js" : "cli.js");
const forwardedArgs = isMcp || isServe ? args.slice(1) : args;

if (isServe) {
  // Service supervisors may signal only this shim, not the process group.
  const child = spawn(process.execPath, [targetPath, ...forwardedArgs], { stdio: "inherit" });
  process.on("SIGTERM", () => child.kill("SIGTERM"));
  process.on("SIGINT", () => child.kill("SIGINT"));
  child.on("error", error => {
    console.error(error.message);
    process.exit(1);
  });
  child.on("exit", (code, signal) => process.exit(signal ? 1 : (code ?? 0)));
} else {
  const result = spawnSync(process.execPath, [targetPath, ...forwardedArgs], {
    stdio: "inherit",
  });

  if (result.error) {
    throw result.error;
  }

  process.exit(result.signal ? 1 : (result.status ?? 0));
}
