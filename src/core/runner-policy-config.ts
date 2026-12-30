import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { parse } from "yaml";
import type { FailoverTarget, LaneRunnerPolicy } from "./runner-policy.js";

/** Invalid policy fails startup: dropping an allow-list could enable unintended failover. */
export function parseRunnerPolicy(raw: unknown): LaneRunnerPolicy {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Lane runner policy must be a mapping");
  const value = raw as Record<string, unknown>;
  if (value.personal !== undefined && typeof value.personal !== "boolean") throw new Error("personal must be boolean");
  const result: LaneRunnerPolicy = value.personal === undefined ? {} : { personal: value.personal };
  if (value.failover !== undefined) {
    const block = value.failover as Record<string, unknown>;
    if (!block || typeof block !== "object" || Array.isArray(block) || !Array.isArray(block.to)) throw new Error("failover.to must be an array");
    if (block.return_home !== undefined && typeof block.return_home !== "boolean") throw new Error("return_home must be boolean");
    if (block.return_after_ms !== undefined && (typeof block.return_after_ms !== "number" || !Number.isInteger(block.return_after_ms) || block.return_after_ms < 0)) throw new Error("return_after_ms must be a non-negative integer");
    const to: FailoverTarget[] = block.to.map((raw) => {
      const target = typeof raw === "string" ? { lane: raw } : raw;
      if (!target || typeof target.lane !== "string" || !target.lane.trim() || (target.model !== undefined && typeof target.model !== "string")) throw new Error("Invalid failover target");
      return { lane: target.lane.trim(), ...(target.model !== undefined ? { model: target.model.trim() } : {}) };
    });
    result.failover = { to, return_home: block.return_home !== false,
      ...(block.return_after_ms !== undefined ? { return_after_ms: block.return_after_ms as number } : {}) };
  }
  return result;
}

export function loadRunnerPolicies(env: NodeJS.ProcessEnv): Record<string, LaneRunnerPolicy> {
  const local = join(env.HEIMDALL_REPO_ROOT ?? process.cwd(), "config", "lane-policy.yaml");
  const path = env.HEIMDALL_LANE_POLICY_PATH ?? (existsSync(local) ? local : join(homedir(), ".config", "heimdall", "lane-policy.yaml"));
  if (!existsSync(path) && !env.HEIMDALL_LANE_POLICY_PATH) return {};
  const doc = parse(readFileSync(path, "utf8"));
  if (!doc?.lanes || typeof doc.lanes !== "object" || Array.isArray(doc.lanes)) throw new Error("Lane policy config needs a lanes mapping");
  return Object.fromEntries(Object.entries(doc.lanes).map(([id, raw]) => [id, parseRunnerPolicy(raw)]));
}
