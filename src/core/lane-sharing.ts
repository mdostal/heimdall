// PANT-4999. Which subscription lanes are shared by default, and which are
// someone's own, is deployment config, not code. The defaults are neutral:
// no lane is shared until the operator names it.
//
// Config: HEIMDALL_LANE_SHARING_JSON, or a file at HEIMDALL_LANE_SHARING_PATH,
// shaped
//   { "shared_lanes": ["<lane_id>", ...],
//     "personal_lane_prefixes": ["claude-personal@"],
//     "api_lane_prefixes": ["claude-api@"] }
// Every key is optional; an omitted key keeps its default.
import { readFileSync } from "node:fs";

export interface LaneSharingRules {
  /** Lanes anyone may dispatch to; they never need a lending policy. */
  shared_lanes: string[];
  /** A lane whose id starts with one of these is personal. */
  personal_lane_prefixes: string[];
  /** A runtime-bound lane whose id starts with one of these is an API lane, never personal. */
  api_lane_prefixes: string[];
}

export const DEFAULT_LANE_SHARING: Readonly<LaneSharingRules> = Object.freeze({
  shared_lanes: [],
  personal_lane_prefixes: ["claude-personal@"],
  api_lane_prefixes: ["claude-api@"],
});

export class LaneSharingConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LaneSharingConfigError";
  }
}

const KEYS = ["shared_lanes", "personal_lane_prefixes", "api_lane_prefixes"] as const;

export function parseLaneSharing(raw: unknown): LaneSharingRules {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new LaneSharingConfigError("lane sharing config must be an object");
  }
  const input = raw as Record<string, unknown>;
  const unknown = Object.keys(input).filter((key) => !(KEYS as readonly string[]).includes(key));
  if (unknown.length > 0) throw new LaneSharingConfigError(`unknown lane sharing key(s): ${unknown.join(", ")}`);
  const rules: LaneSharingRules = {
    shared_lanes: [...DEFAULT_LANE_SHARING.shared_lanes],
    personal_lane_prefixes: [...DEFAULT_LANE_SHARING.personal_lane_prefixes],
    api_lane_prefixes: [...DEFAULT_LANE_SHARING.api_lane_prefixes],
  };
  for (const key of KEYS) {
    const value = input[key];
    if (value === undefined) continue;
    if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && item.trim() !== "")) {
      throw new LaneSharingConfigError(`"${key}" must be a list of non-empty strings`);
    }
    rules[key] = [...new Set(value.map((item: string) => item.trim()))];
  }
  return rules;
}

/** The configured rules, or the neutral defaults when nothing is configured. Throws LaneSharingConfigError on bad config. */
export function loadLaneSharing(env: NodeJS.ProcessEnv = process.env): LaneSharingRules {
  let text: string | null = null;
  if (env.HEIMDALL_LANE_SHARING_JSON?.trim()) {
    text = env.HEIMDALL_LANE_SHARING_JSON;
  } else if (env.HEIMDALL_LANE_SHARING_PATH?.trim()) {
    try {
      text = readFileSync(env.HEIMDALL_LANE_SHARING_PATH, "utf8");
    } catch (error) {
      throw new LaneSharingConfigError(`cannot read HEIMDALL_LANE_SHARING_PATH: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (text === null) return parseLaneSharing({});
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new LaneSharingConfigError(`lane sharing config is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  return parseLaneSharing(raw);
}

let active: LaneSharingRules | null = null;

/** The rules in force: set by configureLaneSharing, else read once from process.env. */
export function laneSharing(): LaneSharingRules {
  active ??= loadLaneSharing();
  return active;
}

/** Replace the rules in force; null re-reads process.env on next use. */
export function configureLaneSharing(rules: LaneSharingRules | null): void {
  active = rules;
}
