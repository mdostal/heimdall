// PANT-1567 — `heimdall bakeoff <collect|run|propose>`.
//
//   heimdall bakeoff collect --out samples.json [--days 7] [--max-review 4] [--max-research 3] [--max-captions 3]
//   heimdall bakeoff run --samples samples.json [--out docs/bakeoffs/YYYY-MM-DD.md] [--json result.json]
//                        [--reason "weekly"] [--only review,research] [--triggered] [--record] [--propose] [--public]
//   heimdall bakeoff propose --result result.json --report docs/bakeoffs/YYYY-MM-DD.md
//
// `run` needs OPENROUTER_API_KEY (or HEIMDALL_BAKEOFF_API_KEY with
// HEIMDALL_BAKEOFF_BASE_URL for another OpenAI-compatible gateway).
// `--triggered` adds pending bake-off triggers (new gateway model ids seen
// by the recency heuristic) as candidates and resolves them; `--record`
// writes the run into the state store so GET /bakeoff and MCP
// heimdall.bakeoff.status show it. `propose` opens one PR against `dev` per
// run that changes config/model-roles.yaml; a switch that costs more goes in
// with a founder-approval banner and the `founder-approval` label.
// HEIMDALL_COMMIT_TRAILERS adds attribution lines to that commit.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createGatewayClient, DEFAULT_GATEWAY_BASE_URL, fetchGatewayPrices } from "../core/bakeoff/gateway.js";
import { applyRoleChange, proposalBody, roleChangesFrom } from "../core/bakeoff/proposal.js";
import { renderBakeoffReport, summarizeBakeoff } from "../core/bakeoff/report.js";
import { runBakeoff, type BakeoffResult } from "../core/bakeoff/runner.js";
import { loadSampleSet } from "../core/bakeoff/samples.js";
import { loadModelRoles, resolveDefaultModelRolesPath, MODEL_ROLES, type ModelRoleName } from "../core/model-roles.js";
import { StateStore, resolveDefaultDbPath } from "../core/state-store.js";
import { collectSamples, realRunner, type CommandRunner } from "./bakeoff-collect.js";
import { collectBoard, collectPrFacts, fetchPostOutcomes, readLedger } from "./bakeoff-field.js";
import { summarizeContent, summarizeLedger, summarizeReviewField, type ScoredPost } from "../core/bakeoff/field.js";
import { renderFieldReport } from "../core/bakeoff/field-report.js";

/** Review agents whose verdict comments become review samples (auriga-review, auriga-review-gemini, flayr-review). */
export const DEFAULT_REVIEWER_IDS = [
  "7545f9ad-41da-4bd9-9674-f0dc223236b9",
  "4912c5e8-9275-493b-a465-c30ffd7ebac3",
  "e2943c26-cff8-42f6-9cb8-329e53edc1b4",
];

export function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function writeFile(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

export async function runBakeoffCommand(args: string[], runner: CommandRunner = realRunner): Promise<number> {
  const sub = args[0];
  if (sub === "collect") {
    const out = flag(args, "out") ?? `bakeoff-samples-${today()}.json`;
    const set = collectSamples(runner, {
      days: Number(flag(args, "days") ?? 7),
      now: new Date(),
      reviewerIds: (flag(args, "reviewers") ?? DEFAULT_REVIEWER_IDS.join(",")).split(","),
      maxPerKind: {
        review: Number(flag(args, "max-review") ?? 4),
        research: Number(flag(args, "max-research") ?? 3),
        captions: Number(flag(args, "max-captions") ?? 3),
      },
      maxIssuePages: Number(flag(args, "max-pages") ?? 3),
      maxDiffChars: Number(flag(args, "max-diff-chars") ?? 40_000),
      log: (message) => console.error(message),
    });
    writeFile(out, `${JSON.stringify(set, null, 2)}\n`);
    console.log(out);
    return 0;
  }

  if (sub === "run") {
    const samplesPath = flag(args, "samples");
    if (!samplesPath) {
      console.error("bakeoff run: --samples <file> is required");
      return 2;
    }
    const apiKey = process.env.HEIMDALL_BAKEOFF_API_KEY ?? process.env.OPENROUTER_API_KEY;
    if (!apiKey) {
      console.error("bakeoff run: set OPENROUTER_API_KEY (or HEIMDALL_BAKEOFF_API_KEY)");
      return 2;
    }
    const baseUrl = process.env.HEIMDALL_BAKEOFF_BASE_URL ?? DEFAULT_GATEWAY_BASE_URL;
    const roles = loadModelRoles(flag(args, "roles") ?? resolveDefaultModelRolesPath());
    const samples = loadSampleSet(samplesPath);
    const only = flag(args, "only")?.split(",").filter((r): r is ModelRoleName => (MODEL_ROLES as readonly string[]).includes(r));
    const store = args.includes("--record") || args.includes("--triggered") ? new StateStore(resolveDefaultDbPath()) : null;
    try {
      const pending = args.includes("--triggered") && store ? store.getBakeoffTriggers("pending") : [];
      const triggeredModels = pending.filter((t) => t.provider === "openrouter").map((t) => t.model_id);
      const runId = `bakeoff-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      const reason = flag(args, "reason") ?? (triggeredModels.length ? `new model ids: ${triggeredModels.join(", ")}` : "weekly");
      store?.startBakeoffRun(runId, reason, new Date().toISOString());
      const prices = await fetchGatewayPrices(apiKey, baseUrl);
      const result = await runBakeoff({
        roles,
        samples,
        reason,
        triggeredModels,
        onlyRoles: only,
        concurrency: Number(flag(args, "concurrency") ?? 4),
        complete: createGatewayClient({ apiKey, baseUrl, prices }),
        log: (message) => console.error(message),
      });
      const out = flag(args, "out") ?? `docs/bakeoffs/${today()}.md`;
      // --public: no per-sample judge notes (they quote private PRs); the full JSON is still written to --json.
      writeFile(out, renderBakeoffReport(result, { includeNotes: !args.includes("--public") }));
      const jsonOut = flag(args, "json") ?? out.replace(/\.md$/, ".json");
      writeFile(jsonOut, `${JSON.stringify(result, null, 2)}\n`);
      const summary = summarizeBakeoff(result);
      if (store) {
        store.finishBakeoffRun(runId, new Date().toISOString(), out, summary);
        if (pending.length) {
          store.resolveBakeoffTriggers(
            pending.map((t) => ({ provider: t.provider, model_id: t.model_id })),
            "done",
            runId,
          );
        }
      }
      console.log(summary);
      console.log(out);
      if (args.includes("--propose")) return propose(result, out, runner);
      return 0;
    } finally {
      store?.close();
    }
  }

  if (sub === "propose") {
    const resultPath = flag(args, "result");
    const report = flag(args, "report");
    if (!resultPath || !report) {
      console.error("bakeoff propose: --result <json> and --report <md> are required");
      return 2;
    }
    return propose(JSON.parse(readFileSync(resultPath, "utf8")) as BakeoffResult, report, runner);
  }

  if (sub === "field") return field(args, runner);

  console.error("usage: heimdall bakeoff <collect|run|propose|field> (see src/cli/bakeoff-command.ts)");
  return 2;
}

/** Opens one PR against dev with every role change; nothing to do when every role keeps its holder. */
export function propose(result: BakeoffResult, reportPath: string, runner: CommandRunner, rolesPath: string = resolveDefaultModelRolesPath()): number {
  const changes = roleChangesFrom(result.roles);
  if (changes.length === 0) {
    console.log("bakeoff propose: every role keeps its holder; no PR");
    return 0;
  }
  const branch = `bakeoff/${result.finishedAt.slice(0, 10)}-${changes.map((c) => c.role).join("-")}`;
  const needsFounder = changes.some((c) => c.needsFounder);
  const title = `${needsFounder ? "[founder approval] " : ""}model roles: ${changes.map((c) => `${c.role} -> ${c.to}`).join(", ")} (PANT-1567 bake-off)`;
  const git = (...gitArgs: string[]) => {
    const r = runner.run("git", gitArgs);
    if (r.status !== 0) throw new Error(`git ${gitArgs.join(" ")} failed: ${r.stderr.trim()}`);
    return r.stdout;
  };
  git("fetch", "origin", "dev");
  git("checkout", "-b", branch, "origin/dev");
  let yaml = readFileSync(rolesPath, "utf8");
  for (const change of changes) yaml = applyRoleChange(yaml, change);
  writeFileSync(rolesPath, yaml);
  git("add", rolesPath, reportPath);
  // HEIMDALL_COMMIT_TRAILERS (newline-separated) lets the agent running this add its own attribution lines.
  const trailers = (process.env.HEIMDALL_COMMIT_TRAILERS ?? "").split("\\n").join("\n").trim();
  git("commit", "-m", `${title}\n\n${changes.map((c) => `${c.role}: ${c.reason}`).join("\n")}\n\nRefs: PANT-1567${trailers ? `\n${trailers}` : ""}`);
  git("push", "-u", "origin", branch);
  const prArgs = ["pr", "create", "--base", "dev", "--head", branch, "--title", title, "--body", proposalBody(changes, reportPath)];
  if (needsFounder) prArgs.push("--label", "founder-approval");
  let pr = runner.run("gh", prArgs);
  if (pr.status !== 0 && needsFounder) pr = runner.run("gh", prArgs.slice(0, -2)); // label may not exist; the title and body still say it
  if (pr.status !== 0) throw new Error(`gh pr create failed: ${pr.stderr.trim()}`);
  console.log(pr.stdout.trim());
  return 0;
}

/**
 * `heimdall bakeoff field [--days 14] [--reviewers a,b] [--out docs/bakeoffs/field-<date>.md]
 *   [--json <file>] [--db <heimdall.db>] [--scored-posts <file>] [--no-board]`
 * Real outcomes per model and role. The markdown holds aggregates only (public-safe); the JSON
 * with per-verdict rows (tickets, PR links) goes to --json, by default outside docs/.
 */
export async function field(args: string[], runner: CommandRunner): Promise<number> {
  const now = new Date();
  const days = Number(flag(args, "days") ?? 14);
  const from = new Date(now.getTime() - days * 86_400_000).toISOString();
  const to = now.toISOString();
  const log = (message: string) => console.error(message);
  const roles = loadModelRoles(flag(args, "roles") ?? resolveDefaultModelRolesPath());
  const agentNames: Record<string, string> = {};
  const agents = runner.run("multica", ["agent", "list", "--output", "json"]);
  if (agents.status === 0) {
    try {
      for (const a of JSON.parse(agents.stdout) as Array<{ id: string; name: string }>) agentNames[a.id] = a.name;
    } catch {
      // names are cosmetic; ids are shown instead
    }
  }

  let review = null;
  let reviewRows: unknown[] = [];
  if (!args.includes("--no-board")) {
    const board = collectBoard(runner, { reviewerIds: (flag(args, "reviewers") ?? DEFAULT_REVIEWER_IDS.join(",")).split(","), from, to, log });
    const facts = collectPrFacts(runner, board.verdicts, from, log);
    const summary = summarizeReviewField(board.runs, board.verdicts, facts);
    review = { models: summary.models, unparsed: board.unparsed, prsChecked: facts.size };
    reviewRows = summary.rows;
  }

  const entries = readLedger(flag(args, "db") ?? resolveDefaultDbPath(), from);
  const ledger = entries ? summarizeLedger(entries) : null;

  let content = null;
  const scoredPath = flag(args, "scored-posts");
  const baseUrl = process.env.FLAYR_API_URL;
  const apiKey = process.env.FLAYR_API_KEY;
  if (scoredPath && baseUrl && apiKey) {
    const scored = JSON.parse(readFileSync(scoredPath, "utf8")) as ScoredPost[];
    content = summarizeContent(scored, await fetchPostOutcomes(scored, { baseUrl, apiKey, log }));
  } else if (scoredPath) {
    log("field: --scored-posts given but FLAYR_API_URL / FLAYR_API_KEY are not set; content skipped");
  }

  const out = flag(args, "out") ?? `docs/bakeoffs/field-${today()}.md`;
  writeFile(out, renderFieldReport({ window: { from, to }, generatedAt: to, roles, agentNames, review, ledger, content }));
  const jsonOut = flag(args, "json") ?? `bakeoff-field-${today()}.json`;
  writeFile(jsonOut, `${JSON.stringify({ window: { from, to }, review, reviewRows, ledger, content }, null, 2)}\n`);
  console.log(out);
  console.log(jsonOut);
  return 0;
}
