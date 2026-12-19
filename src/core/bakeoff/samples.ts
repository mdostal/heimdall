// PANT-1567 — the bake-off's input: last week's real tasks. A sample is one
// task Pantheon actually did (a PR review verdict, a research brief, a
// caption score), with what the incumbent produced and, where one exists,
// the ground-truth outcome (did the reviewed PR merge, or go back?).
// Samples are collected outside Heimdall (scripts/bakeoff/collect-multica.ts
// reads them from Multica) and handed in as one JSON file.

import { readFileSync } from "node:fs";
import { BAKEOFF_TASK_KINDS, type BakeoffTaskKind } from "../model-roles.js";

export type ReviewVerdict = "approve" | "changes";

export interface BakeoffSample {
  id: string;
  kind: BakeoffTaskKind;
  /** Where it came from, e.g. "PANT-1556 / https://github.com/o/r/pull/216". */
  source: string;
  title: string;
  /** The task as the candidate sees it (ticket + diff, brief request, captions to score). */
  input: string;
  /** What the incumbent actually produced last week. Shown to judges, never to candidates. */
  reference: string;
  /** Review samples only: the verdict that actually stood. */
  expected_verdict?: ReviewVerdict;
}

export interface SampleSet {
  window: { from: string; to: string };
  collected_at: string;
  samples: BakeoffSample[];
}

export class SampleSetError extends Error {}

export function parseSampleSet(text: string): SampleSet {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new SampleSetError(`sample set is not JSON: ${(error as Error).message}`);
  }
  const set = raw as Partial<SampleSet>;
  if (!set || !Array.isArray(set.samples) || !set.window?.from || !set.window?.to) {
    throw new SampleSetError("sample set needs window.from, window.to and samples[]");
  }
  const seen = new Set<string>();
  for (const [index, sample] of set.samples.entries()) {
    const where = `samples[${index}]`;
    for (const field of ["id", "kind", "source", "title", "input", "reference"] as const) {
      if (typeof sample?.[field] !== "string" || sample[field].trim() === "") {
        throw new SampleSetError(`${where}.${field} must be a non-empty string`);
      }
    }
    if (!(BAKEOFF_TASK_KINDS as readonly string[]).includes(sample.kind)) {
      throw new SampleSetError(`${where}.kind must be one of ${BAKEOFF_TASK_KINDS.join(", ")}`);
    }
    if (sample.expected_verdict !== undefined && sample.expected_verdict !== "approve" && sample.expected_verdict !== "changes") {
      throw new SampleSetError(`${where}.expected_verdict must be "approve" or "changes"`);
    }
    if (seen.has(sample.id)) throw new SampleSetError(`${where}.id "${sample.id}" is duplicated`);
    seen.add(sample.id);
  }
  return { window: set.window, collected_at: set.collected_at ?? new Date().toISOString(), samples: set.samples };
}

export function loadSampleSet(path: string): SampleSet {
  return parseSampleSet(readFileSync(path, "utf8"));
}
