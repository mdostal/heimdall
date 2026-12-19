// PANT-1567 — the weekly bake-off report (markdown), committed under
// docs/bakeoffs/ and linked from the role-change PRs it triggers.

import type { BakeoffResult, RoleResult } from "./runner.js";

const DECISION_LABEL: Record<RoleResult["decision"]["decision"], string> = {
  keep: "keep holder",
  switch: "switch (PR to dev)",
  switch_needs_founder: "switch, costs more: founder decides",
  no_verdict: "no verdict (too few samples)",
};

function fmt(value: number | null, digits = 2): string {
  return value === null ? "–" : value.toFixed(digits);
}

function pct(value: number | null): string {
  return value === null ? "–" : `${Math.round(value * 100)}%`;
}

function seconds(ms: number | null): string {
  return ms === null ? "–" : `${(ms / 1000).toFixed(1)}s`;
}

export interface ReportOptions {
  /** Per-sample judge notes. Off for a report committed to a public repo: notes quote private PRs. */
  includeNotes?: boolean;
}

export function renderBakeoffReport(result: BakeoffResult, options: ReportOptions = {}): string {
  const includeNotes = options.includeNotes ?? true;
  const lines: string[] = [];
  lines.push(`# Model bake-off: ${result.finishedAt.slice(0, 10)}`);
  lines.push("");
  lines.push(`- Reason: ${result.reason}`);
  lines.push(`- Sample window: ${result.window.from} to ${result.window.to}`);
  lines.push(
    `- Samples: ${result.sampleCounts.review} review, ${result.sampleCounts.research} research, ${result.sampleCounts.captions} captions`,
  );
  lines.push(
    `- Spend: $${result.candidateSpendUsd.toFixed(2)} on candidate answers, $${result.judgeSpendUsd.toFixed(2)} on judging`,
  );
  lines.push(`- Ran ${result.startedAt} to ${result.finishedAt}`);
  lines.push("");
  lines.push("## Verdicts");
  lines.push("");
  lines.push("| Role | Holder | Decision | Why |");
  lines.push("|---|---|---|---|");
  for (const role of result.roles) {
    lines.push(`| ${role.role} | \`${role.holder}\` | ${DECISION_LABEL[role.decision.decision]} | ${role.decision.reason.replace(/\|/g, "\\|")} |`);
  }
  for (const item of result.notJudged) {
    lines.push(`| ${item.role} | – | not judged | ${item.reason} |`);
  }
  lines.push("");
  lines.push(
    "Quality is the mean judge score (0-10) against what the team actually produced; each answer is scored by two judges from other vendors than the candidate's. Cost is the gateway's reported cost per task. Latency is the median of successful answers.",
  );

  for (const role of result.roles) {
    lines.push("");
    lines.push(`## ${role.role} (${role.kind} samples)`);
    lines.push("");
    const verdictColumn = role.kind === "review";
    lines.push(`| Model | Quality | ${verdictColumn ? "Verdict match | " : ""}Cost/task | p50 latency | Errors | Scored |`);
    lines.push(`|---|---|${verdictColumn ? "---|" : ""}---|---|---|---|`);
    const sorted = [...role.candidates].sort((a, b) => (b.meanQuality ?? -1) - (a.meanQuality ?? -1));
    for (const c of sorted) {
      const name = c.model === role.holder ? `\`${c.model}\` (holder)` : `\`${c.model}\``;
      lines.push(
        `| ${name} | ${fmt(c.meanQuality)} | ${verdictColumn ? `${pct(c.verdictAgreement)} | ` : ""}$${c.costPerTask.toFixed(4)} | ${seconds(c.p50LatencyMs)} | ${c.errors}/${c.samples} | ${c.scored} |`,
      );
    }
    if (role.skipped.length > 0) {
      lines.push("");
      lines.push(`Not run (currency floor): ${role.skipped.map((s) => `\`${s.model}\``).join(", ")}`);
    }
    if (!includeNotes) continue;
    lines.push("");
    lines.push("<details><summary>Judge notes per sample</summary>");
    lines.push("");
    for (const c of sorted) {
      lines.push(`**${c.model}**`);
      lines.push("");
      for (const outcome of c.outcomes) {
        const head = outcome.ok
          ? `${outcome.sampleId}: ${fmt(outcome.quality)}${outcome.verdict ? `, verdict ${outcome.verdict}${outcome.verdictMatch === null ? "" : outcome.verdictMatch ? " (matches)" : " (does not match)"}` : ""}`
          : `${outcome.sampleId}: failed (${outcome.error})`;
        lines.push(`- ${head}`);
        for (const note of outcome.judgeNotes) lines.push(`  - ${note.replace(/\s+/g, " ")}`);
      }
      lines.push("");
    }
    lines.push("</details>");
  }
  lines.push("");
  return lines.join("\n");
}

export function summarizeBakeoff(result: BakeoffResult): string {
  const parts = result.roles.map((role) =>
    role.decision.winner ? `${role.role}: ${role.decision.decision} -> ${role.decision.winner}` : `${role.role}: ${role.decision.decision}`,
  );
  return `${parts.join("; ")} (spend $${(result.candidateSpendUsd + result.judgeSpendUsd).toFixed(2)})`;
}
