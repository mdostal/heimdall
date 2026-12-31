import type { LaneDeclaration, LaneRegistry } from "./lane-registry.js";
import type { StateStore } from "./state-store.js";
import { isTier, TIERS, type Tier } from "./routing/class-policy.js";
import { PolicyLoader } from "./routing/policy-loader.js";

export interface LaneTier {
  tier: Tier;
  tier_source: "manual" | "env" | "derived" | "default";
}

/** A broken/missing routing policy must not hide lane availability. */
export function configuredModelTiers(): Record<string, Tier> {
  try { return PolicyLoader.load().class_policy?.tier_by_model ?? {}; }
  catch { return {}; }
}

/** Primary model first; without one, report the highest declared model tier. */
export function getLaneTier(
  lane: LaneDeclaration, store: StateStore, tiers: Record<string, Tier> = configuredModelTiers(),
): LaneTier {
  const manual = store.getManualTier(lane.lane_id);
  if (manual !== null) return { tier: manual, tier_source: "manual" };
  if (lane.tier !== undefined) return { tier: lane.tier, tier_source: "env" };
  const modelTier = (id: string): Tier | undefined => {
    const configured = lane.models?.find((model) => model.id === id)?.tier;
    const policyTier = tiers[id];
    return isTier(configured) ? configured : isTier(policyTier) ? policyTier : undefined;
  };
  const primary = lane.model && lane.model !== lane.provider ? modelTier(lane.model) : undefined;
  const derived = primary ?? TIERS.find((tier) => lane.models?.some((model) => modelTier(model.id) === tier));
  return derived ? { tier: derived, tier_source: "derived" } : { tier: "standard", tier_source: "default" };
}

/** null clears the persisted override and restores configured/derived metadata. */
export function setLaneTier(registry: LaneRegistry, store: StateStore, laneId: string, tier: unknown) {
  if (!registry.get(laneId)) return { ok: false as const, error: "unknown_lane", lane_id: laneId };
  if (tier !== null && !isTier(tier)) {
    return { ok: false as const, error: "invalid_tier", allowed_tiers: [...TIERS] };
  }
  store.setManualTier(laneId, tier);
  return { ok: true as const, lane_id: laneId, manual_tier: tier };
}
