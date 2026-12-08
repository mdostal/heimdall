// PANT-1567 — turns a "switch" verdict into an edit of
// config/model-roles.yaml: the winner becomes the role's model and the old
// holder moves into its challengers, so next week's bake-off can win it
// back. A plain text edit (not a YAML round-trip) keeps every comment and
// folded note exactly as written; the result is re-validated before use.

import { parseModelRoles, type ModelRoleName } from "../model-roles.js";
import type { RoleResult } from "./runner.js";

export class ProposalError extends Error {}

export interface RoleChange {
  role: ModelRoleName;
  from: string;
  to: string;
  needsFounder: boolean;
  reason: string;
}

export function roleChangesFrom(roles: RoleResult[]): RoleChange[] {
  return roles
    .filter((role) => (role.decision.decision === "switch" || role.decision.decision === "switch_needs_founder") && role.decision.winner)
    .map((role) => ({
      role: role.role,
      from: role.holder,
      to: role.decision.winner as string,
      needsFounder: role.decision.decision === "switch_needs_founder",
      reason: role.decision.reason,
    }));
}

function formatList(items: string[]): string {
  return `[${items.join(", ")}]`;
}

export function applyRoleChange(yamlText: string, change: RoleChange): string {
  const lines = yamlText.split("\n");
  const rolesAt = lines.findIndex((line) => /^roles:\s*$/.test(line));
  if (rolesAt < 0) throw new ProposalError("model-roles.yaml has no top-level roles:");
  const start = lines.findIndex((line, index) => index > rolesAt && new RegExp(`^  ${change.role}:\\s*$`).test(line));
  if (start < 0) throw new ProposalError(`role ${change.role} not found under roles:`);
  let end = lines.findIndex((line, index) => index > start && /^ {0,2}\S/.test(line));
  if (end < 0) end = lines.length;

  let sawModel = false;
  let sawChallengers = false;
  for (let i = start + 1; i < end; i++) {
    const model = /^(    model:\s*)(\S+)\s*$/.exec(lines[i]);
    if (model) {
      if (model[2] !== change.from) {
        throw new ProposalError(`role ${change.role} holder is ${model[2]}, not ${change.from}; the file changed since the bake-off`);
      }
      lines[i] = `${model[1]}${change.to}`;
      sawModel = true;
      continue;
    }
    const challengers = /^(    challengers:\s*)\[(.*)\]\s*$/.exec(lines[i]);
    if (challengers) {
      const current = challengers[2].split(",").map((s) => s.trim()).filter(Boolean);
      const next = [change.from, ...current.filter((id) => id !== change.to && id !== change.from)];
      lines[i] = `${challengers[1]}${formatList(next)}`;
      sawChallengers = true;
    }
  }
  if (!sawModel) throw new ProposalError(`role ${change.role} has no single-line model: entry`);
  if (!sawChallengers) {
    const modelLine = lines.findIndex((line, index) => index > start && index < end && /^    model:/.test(line));
    lines.splice(modelLine + 1, 0, `    challengers: ${formatList([change.from])}`);
  }
  const next = lines.join("\n");
  parseModelRoles(next); // throws if the edit broke the file or the currency floor
  return next;
}

export function proposalBody(changes: RoleChange[], reportPath: string): string {
  const lines = ["## Model role change from the weekly bake-off (PANT-1567)", ""];
  for (const change of changes) {
    lines.push(`- **${change.role}**: \`${change.from}\` -> \`${change.to}\`. ${change.reason}`);
  }
  if (changes.some((c) => c.needsFounder)) {
    lines.push("");
    lines.push("**Founder approval needed:** at least one switch costs more per task than the current holder. Do not merge without the founder's OK.");
  }
  lines.push("");
  lines.push(`Full report: \`${reportPath}\`. The old holder stays as a challenger, so a later bake-off can win the role back.`);
  return lines.join("\n");
}
