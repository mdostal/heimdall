import type { LaneRegistry } from "./lane-registry.js";
import type { StateStore } from "./state-store.js";

export const MULTICA_HEALTH_INTERVAL_MS = 60_000;

/** Pantheon owns the Multica credential and publishes the runtime heartbeat snapshot. */
export function createMulticaHealthRefresh(
  registry: LaneRegistry,
  store: StateStore,
  pantheonApiUrl: string,
  fetchImpl: typeof fetch,
  lifetime: AbortSignal,
  // PANT-1948: the fleet watches the same snapshot for its workers' runtimes.
  fleet?: { watches: () => boolean; note: (online: Record<string, boolean>) => void },
): () => Promise<void> {
  let pending: Promise<void> | undefined;
  return async () => {
    if (lifetime.aborted || !(registry.list().some((lane) => lane.source === "multica") || fleet?.watches())) return;
    pending ??= refresh().finally(() => { pending = undefined; });
    await pending;
  };

  async function refresh(): Promise<void> {
    let online: Record<string, boolean>;
    try {
      const response = await fetchImpl(
        `${pantheonApiUrl.replace(/\/+$/, "")}/api/runners/failover-routes`,
        { signal: AbortSignal.any([lifetime, AbortSignal.timeout(3_000)]) },
      );
      if (!response.ok) return;
      const snapshot = await response.json() as { enabled?: boolean; runtimes?: { online?: Record<string, boolean> } };
      const values = snapshot?.runtimes?.online;
      if (snapshot?.enabled !== true || !values || typeof values !== "object" || Array.isArray(values)
        || Object.values(values).some((value) => typeof value !== "boolean")) return;
      online = values;
    } catch {
      // A failed read carries no evidence about a runtime's state.
      return;
    }

    if (lifetime.aborted) return;
    fleet?.note(online);
    const observed_at = new Date().toISOString();
    for (const lane of registry.list()) {
      if (lane.source !== "multica" || !lane.multica_runtime_id) continue;
      const id = lane.multica_runtime_id;
      const runtimeOnline = Object.hasOwn(online, id) ? online[id] : undefined;
      store.recordStatus({
        lane_id: lane.lane_id,
        status: runtimeOnline ? "up" : "down",
        reason: runtimeOnline === undefined ? "Multica runtime is not registered" : runtimeOnline ? null : "Multica runtime is offline",
        reset_at: null,
        signal_source: "active_probe",
        observed_at,
      });
    }
  }
}
