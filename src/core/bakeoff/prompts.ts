// PANT-1567 — what a candidate is asked to do per sample kind, and how a
// judge scores it. Judges see the real reference output (and, for reviews,
// the verdict that actually stood); candidates never do.

import type { BakeoffTaskKind } from "../model-roles.js";
import type { BakeoffSample, ReviewVerdict } from "./samples.js";

export const TASK_SYSTEM: Record<BakeoffTaskKind, string> = {
  review: [
    "You are the code reviewer for a pull request. Read the ticket and the diff.",
    "List concrete defects (correctness, missing acceptance criteria, broken tests, security), most severe first,",
    "each with file and reason. Do not pad with style nits.",
    "End with exactly one line: `VERDICT: APPROVE` (merge as is) or `VERDICT: CHANGES` (send back).",
  ].join(" "),
  research: [
    "You are writing a research brief for an engineering team. Answer the request directly:",
    "findings first, each with its evidence or reasoning, then risks and a recommendation.",
    "Say plainly what you could not verify. Be concise.",
  ].join(" "),
  captions: [
    "You score short-form social video captions and hooks for a brand.",
    "For each item, give a 1-10 score, one line on why, and a sharper rewrite when it scores below 7.",
    "Finish with the single best item.",
  ].join(" "),
};

export const TASK_MAX_TOKENS: Record<BakeoffTaskKind, number> = {
  review: 2500,
  research: 3000,
  captions: 1500,
};

/**
 * Thinking budget per kind, on top of TASK_MAX_TOKENS. A 4k budget left
 * fable-5.2 out of tokens on 5 of 6 real PR reviews (finish_reason length);
 * a model must not lose a bake-off for running out of room to think.
 */
export const TASK_REASONING_TOKENS: Record<BakeoffTaskKind, number> = {
  review: 16000,
  research: 16000,
  captions: 6000,
};

export function taskUserPrompt(sample: BakeoffSample): string {
  return `# ${sample.title}\n\n${sample.input}`;
}

const RUBRIC: Record<BakeoffTaskKind, string> = {
  review:
    "Score how useful this review is to the team: real defects found (credit those that match the reference review or the verdict that stood), " +
    "false alarms (penalize), missed serious defects (penalize), and whether the verdict is right.",
  research:
    "Score accuracy (no invented facts), coverage of what the request asked compared with the reference brief, " +
    "clarity of the recommendation, and honesty about what is unverified.",
  captions:
    "Score whether the scores and reasons are sound and consistent with the reference scoring, and whether the rewrites are actually better hooks.",
};

export const JUDGE_SYSTEM =
  "You are a strict evaluator comparing an AI model's output on a real past task against what the team actually produced. " +
  "Judge substance, not length or tone. Reply with JSON only: {\"score\": <0-10 number>, \"notes\": \"<one sentence>\"}.";

export function judgeUserPrompt(sample: BakeoffSample, candidateOutput: string): string {
  const outcome = sample.expected_verdict
    ? `\n\n## What actually happened\nThe reviewed PR was ${sample.expected_verdict === "approve" ? "approved and merged" : "sent back for changes"}.`
    : "";
  return [
    `## Rubric (${sample.kind})`,
    RUBRIC[sample.kind],
    "",
    `## The task`,
    `# ${sample.title}`,
    truncate(sample.input, 30_000),
    "",
    "## What the team actually produced (reference)",
    truncate(sample.reference, 12_000),
    outcome,
    "",
    "## Candidate output to score",
    truncate(candidateOutput, 12_000),
  ].join("\n");
}

export function parseJudgeScore(text: string): { score: number; notes: string } | null {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[0]) as { score?: unknown; notes?: unknown };
    const score = typeof parsed.score === "number" ? parsed.score : Number(parsed.score);
    if (!Number.isFinite(score) || score < 0 || score > 10) return null;
    return { score, notes: typeof parsed.notes === "string" ? parsed.notes : "" };
  } catch {
    return null;
  }
}

export function parseReviewVerdict(text: string): ReviewVerdict | null {
  const matches = [...text.matchAll(/VERDICT:\s*\**\s*(APPROVE|CHANGES)/gi)];
  const last = matches.at(-1);
  if (!last) return null;
  return last[1].toUpperCase() === "APPROVE" ? "approve" : "changes";
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n\n[... truncated ${text.length - max} chars]`;
}
