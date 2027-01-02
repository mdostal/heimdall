// PANT-4563. A loan is a decision for a single dispatch to the owner's
// runtime. It is never permission to export a login or rebind an agent.
import type { Lane } from "./lane-registry.js";
import type { StateStore } from "./state-store.js";
import { isClaudePlanCredential } from "./chat/claude-cli.js";
import { laneSharing, type LaneSharingRules } from "./lane-sharing.js";

const FRESH_MS = 60_000;
const HOUR = 3_600_000;

// PANT-4999: which lanes are shared or personal comes from config (lane-sharing.ts).
export function subscription(lane: Lane, rules: LaneSharingRules = laneSharing()): "shared" | "personal" | null {
  if (lane.provider !== "claude") return null;
  if (lane.credential?.trim().startsWith("sk-ant-api")) return null;
  if (rules.shared_lanes.includes(lane.lane_id)) return "shared";
  const startsWith = (prefixes: string[]) => prefixes.some(prefix => lane.lane_id.startsWith(prefix));
  if (startsWith(rules.personal_lane_prefixes) ||
      (lane.source === "multica" && !startsWith(rules.api_lane_prefixes)) ||
      (lane.credential && isClaudePlanCredential(lane.credential.trim()))) return "personal";
  return null;
}

interface Policy {
  enabled: boolean;
  window_hours: number;
  below_percent: number;
  reserve_percent: number;
}

function validPolicy(p: Record<string, unknown>): p is Policy & Record<string, unknown> {
  return Object.keys(p).length === 4 && typeof p.enabled === "boolean" &&
    typeof p.window_hours === "number" && p.window_hours > 0 && p.window_hours < 168 &&
    typeof p.below_percent === "number" && p.below_percent > 0 && p.below_percent <= 100 &&
    typeof p.reserve_percent === "number" && p.reserve_percent >= 0 && p.reserve_percent < 100;
}

function key(lane: Lane) {
  return JSON.stringify(["subscription", lane.lane_id, lane.multica_runtime_id ?? lane.credential_ref]);
}

function policy(store: StateStore, lane: Lane): Policy | null {
  const raw = store.getSetting(key(lane));
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw);
    return validPolicy(value) ? value : null;
  } catch { return null; }
}

export function setLending(store: StateStore, lane: Lane, input: Record<string, unknown>): boolean {
  if (subscription(lane) !== "personal") return false;
  if (input.enabled === false && Object.keys(input).length === 1) {
    const previous = policy(store, lane);
    if (previous) store.setSetting(key(lane), JSON.stringify({ ...previous, enabled: false }));
    return true;
  }
  if (!validPolicy(input) || lane.runtime_shared || !lane.multica_runtime_id || lane.source !== "multica") return false;
  store.setSetting(key(lane), JSON.stringify(input));
  return true;
}

function instant(value: unknown): number {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)) return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0,19) === value.slice(0,19) ? ms : NaN;
}

function percent(n: unknown): n is number {
  return typeof n === "number" && n >= 0 && n <= 100;
}

const kinds = ["weekly_all_models", "five_hour"] as const;

// Replace both observations together. An absent window invalidates the
// previous sample. Only normalized numbers and timestamps reach storage.
export function observeSubscription(store: StateStore, lane: Lane, input: Record<string, unknown>, now = new Date()): boolean {
  const at = instant(input.observed_at);
  if ((input.runtime_id ?? null) !== (lane.multica_runtime_id ?? null)) return false;
  if (!subscription(lane) || !Number.isFinite(at) || at > now.getTime() ||
      Object.keys(input).some(k => !["observed_at", "operator_active", "runtime_id", ...kinds].includes(k))) return false;
  const db = store.database;
  db.exec("BEGIN IMMEDIATE");
  try {
    const active = typeof input.operator_active === "boolean" ? Number(input.operator_active) : null;
    const result = db.prepare(`INSERT INTO subscription_activity(binding, observed_ms, active) VALUES (?, ?, ?)
      ON CONFLICT(binding) DO UPDATE SET observed_ms=excluded.observed_ms, active=excluded.active
      WHERE excluded.observed_ms > subscription_activity.observed_ms
        OR (excluded.observed_ms = subscription_activity.observed_ms AND excluded.active IS NOT 0)`).run(key(lane), at, active);
    if (!result.changes) {
      db.exec("ROLLBACK");
      return false;
    }
    for (const kind of kinds) {
      const value = input[kind] as Record<string, unknown> | undefined;
      const used = percent(value?.used_percent) ? value.used_percent : null;
      const reset = instant(value?.resets_at);
      store.recordLimit(lane.lane_id, {
        kind, scope: "account", model: null, reason: null,
        state: used === null ? "unknown" : used === 100 ? "exhausted" : "available",
        used_percent: used, resets_at: Number.isFinite(reset) ? new Date(reset).toISOString() : null,
      }, "active_probe", new Date(at).toISOString());
    }
    db.exec("COMMIT");
    return true;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function lendingStatus(store: StateStore, lane: Lane, now = new Date()) {
  const role = subscription(lane);
  if (!role) return null;
  const settings = role === "personal" ? policy(store, lane) : null;
  const activity = store.database.prepare("SELECT observed_ms, active FROM subscription_activity WHERE binding=?")
    .get(key(lane)) as { observed_ms: number; active: number | null } | undefined;
  const time = now.getTime();
  const fresh = (ms: number) => ms <= time && time - ms < FRESH_MS;
  const active = activity && fresh(activity.observed_ms) ? activity.active : null;
  const limits = store.getLimits(lane.lane_id, now);
  const [week, session] = kinds.map(kind => limits.find(l => l.kind === kind));
  // A previous window's percentage is never current after its reset.
  function current(limit: typeof week) {
    if (!limit) return null;
    if (instant(limit.resets_at) <= time) return { ...limit, used_percent: null, state: "unknown" as const };
    return limit;
  }
  const reset = instant(week?.resets_at);
  const reason = (): string => {
    if (role === "shared") return "shared_default";
    if (!settings?.enabled) return "off";
    if (lane.runtime_shared || lane.source !== "multica" || !lane.multica_runtime_id) return "dedicated_runtime_required";
    if (active === 1) return "operator_active";
    if (active !== 0 || !activity) return "activity_unknown";
    if (reset <= time) return "weekly_reset";
    if (instant(session?.resets_at) <= time) return "session_reset";
    if (!week || !session) return "usage_unknown";
    for (const limit of [week, session]) {
      if (limit.state === "unknown" || !percent(limit.used_percent) ||
          !Number.isFinite(instant(limit.resets_at)) || instant(limit.observed_at) !== activity.observed_ms) return "usage_unknown";
      if (limit.state === "exhausted" || 100 - limit.used_percent <= settings.reserve_percent) return "reserve";
    }
    if (reset - time > settings.window_hours * HOUR) return "outside_window";
    if ((week.used_percent ?? 100) >= settings.below_percent) return "threshold";
    if (store.getManualOverride(lane.lane_id) === "disabled" ||
        store.getCurrentStatus(lane.lane_id)?.status !== "up") return "unavailable";
    return "lending";
  };
  const why = reason();
  return { role, enabled: settings?.enabled ?? false, settings, lending: why === "lending", reason: why,
    operator_active: active === null ? null : active === 1,
    weekly_all_models: current(week), five_hour: current(session) };
}

export function permitsDispatch(store: StateStore, lane: Lane, now = new Date()): boolean {
  return subscription(lane) !== "personal" || lendingStatus(store, lane, now)?.lending === true;
}
