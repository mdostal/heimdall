// InProcessScheduler — per-lane sensing loop: event-triggered probes first,
// timers as the declared backstop (PANT-2105, PANT-828 Q1 option C; see
// docs/decisions/DEC-hdl-event-triggered-probes.md).
//
// Event signals come first: probeNow() refreshes the lane at once when a route
// outcome is reported, an external observer pushes a status (Pantheon's
// Multica quota-failure watcher, PANT-185), or a dispatch asks for a route
// while the lane is suspect (see ../probe-triggers.ts). The timers below are
// the sanctioned exception to "nothing polls": providers cannot push their own
// health, so an idle lane's recovery is only seen by asking. They stay on as a
// backstop — a fine ~5s tick while the lane is suspect (it carries the 10s
// recovery SLA, see test/sla-harness) and a 5 min re-probe while healthy.
//
// See docs/scheduler-constraints.md: "the service's own event loop, NOT a
// standalone cron/launchd/shell daemon" — legitimate specifically because
// it's narrowly scoped (only calls LanePipeline.refresh() while a lane is
// suspect) and stops doing that expensive work the instant the lane
// recovers. The lightweight local-status poll itself keeps running (cheap
// SQLite read, no network/token cost) so a re-degradation is still caught —
// what "disengages" on recovery is the actual refresh() invocation, not the
// poll loop's existence.

import type { Scheduler } from "./scheduler.js";
import type { LanePipeline } from "../lane-pipeline.js";
import type { StateStore } from "../state-store.js";
import type { Lane } from "../lane-registry.js";
import type { ArgusEmitter } from "../telemetry/argus-client.js";
import type { ErrorCode, LaneStatusValue } from "../status-model.js";
import type { ProbeTriggerReason } from "../probe-triggers.js";
import {
  createBackoffPolicyRegistry,
  getBackoffPolicyNameForProvider,
  getBackoffPolicyConfig,
  DEFAULT_BACKOFF_POLICY_NAME,
} from "./backoff-policies/registry.js";

const SUSPECT_STATUSES: readonly LaneStatusValue[] = ["degraded", "down", "out_of_credit"];

// How often to run a full refresh() on a lane that is healthy ("up") — not
// to detect failures faster (the 5s polling loop already reads status on every
// tick and will catch any new status write the moment it lands) but to keep
// last_updated fresh so operators can see the lane is actively being monitored,
// not just sitting on a stale timestamp from when it last recovered.
export const HEALTHY_PROBE_INTERVAL_MS = 5 * 60_000;

// hdl-error-taxonomy: the fine ~5s cadence exists to catch a lane
// self-healing within the 10-second SLA (test/sla-harness's own finding:
// slower than ~5s risks missing the 2-tick corroboration window — see
// docs/vision.md's "Goals" section). That guarantee only matters for error
// classes that CAN self-heal on their own timer (rate_limit, quota_exceeded,
// server_error, network_error, unknown). auth_failed cannot — no amount of
// re-probing detects a credential fixing itself faster; only an operator
// action does. Backing off ONLY this one class is therefore safe: there is
// no self-healing event to risk missing within the SLA window. 5 minutes
// balances "stop wasting probes on a lane that won't recover on its own"
// against "notice reasonably soon once an operator does fix it".
export const AUTH_FAILED_BACKOFF_MS = 5 * 60_000;

// Credit-exhausted API keys (e.g. monthly $200 org Anthropic credit keys) do not
// include a provider reset_at timestamp. Rather than disabling them permanently
// or hammering the API every 5 seconds, recheck once every 24 hours and
// automatically re-enable the lane as soon as monthly credits refresh.
export const BILLING_ERROR_BACKOFF_MS = 24 * 60 * 60_000;

export function resolveBillingErrorBackoffMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.HEIMDALL_BILLING_RECHECK_INTERVAL_MS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : BILLING_ERROR_BACKOFF_MS;
}

// hdl-bp-04: the active BackoffPolicy is resolved fresh from the settings
// table on every tick (see computeDelayMs below) — per-lane-provider
// override falling through to the global choice, both settings-driven, so a
// live operator edit (write directly to the settings table today; a future
// HTTP route in hdl-bp-05) takes effect on this lane's very next tick,
// without a process restart. Unset settings resolve to "static" (the
// hdl-bp-03 default), which unconditionally returns baseIntervalMs (see
// static-backoff.ts) — byte-identical to the flat-interval behavior that
// predates this whole epic when nothing has been configured.

export interface InProcessSchedulerOptions {
  lane: Lane;
  pipeline: LanePipeline;
  store: StateStore;
  argus: ArgusEmitter;
  intervalMs?: number;
  /** Daily recheck backoff for billing_error with no reset_at. Defaults to BILLING_ERROR_BACKOFF_MS (24h). */
  billingErrorBackoffMs?: number;
  /** Delay before the first poll after start(). Defaults to intervalMs.
   * main.ts passes 0 so every lane is probed right at startup instead of
   * sitting on StateStore's "no status recorded yet" (down) fallback. */
  initialDelayMs?: number;
  setTimeoutImpl?: typeof setTimeout;
  clearTimeoutImpl?: typeof clearTimeout;
  onError?: (err: unknown, lane: Lane) => void;
  /** Injected clock — an ISO-8601 timestamp for "now". Never Date.now() internally (matches lane-pipeline.ts's convention). */
  nowImpl?: () => string;
}

// hdl-bp-05: exported so http-server.ts can validate a new ceiling_ms
// against the actual base interval, rather than a second hardcoded copy of
// this number — main.ts never passes intervalMs, so this constant is the
// real effective base interval for every existing deployment today.
export const DEFAULT_INTERVAL_MS = 5_000;

/**
 * What probeNow() did:
 *   - "probed":    a refresh ran for this event.
 *   - "queued":    a refresh was already running; one follow-up refresh ran
 *                  right after it (the returned promise settles after it).
 *   - "throttled": a dispatch trigger landed within one base interval of the
 *                  last refresh, so that refresh's result already answers it.
 *   - "skipped":   a dispatch trigger for a lane that is not suspect, or whose
 *                  next probe is deliberately deferred (auth_failed backoff, a
 *                  known or operator-set reset time still in the future), or
 *                  that arrived while a refresh was already running.
 */
export type ProbeNowResult = "probed" | "queued" | "throttled" | "skipped";

export class InProcessScheduler implements Scheduler {
  private readonly intervalMs: number;
  private readonly billingErrorBackoffMs: number;
  private readonly setTimeoutImpl: typeof setTimeout;
  private readonly clearTimeoutImpl: typeof clearTimeout;
  private readonly onError: (err: unknown, lane: Lane) => void;
  private readonly nowImpl: () => string;

  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;
  private refreshInFlight = false;
  // PANT-2105: the in-flight refresh (timer- or event-started) and the one
  // follow-up probe queued behind it, so an event that lands mid-refresh is
  // probed right after instead of being dropped until the next tick.
  private currentRefresh: Promise<void> | null = null;
  private followUp: Promise<ProbeNowResult> | null = null;
  private lastRefreshStartedMs: number | null = null;
  private lastKnownStatus: LaneStatusValue | null = null;
  // hdl-bp-03: 1-indexed count of consecutive suspect ticks (see
  // backoff-policies/types.ts's BackoffContext doc for the convention).
  // Incremented BEFORE the delay computation in poll() whenever
  // stillSuspect is true, and reset to exactly 0 the instant it's false —
  // this reset is the epic's single most safety-critical property (the
  // "backs off immediately on recovery" guarantee documented in this
  // file's header comment and docs/scheduler-constraints.md). Exposed via
  // the read-only `consecutiveSuspectTicks` getter below (mirrors
  // state-store.ts's `get database()` pattern) so tests can verify the
  // reset-on-recovery guarantee directly instead of only inferring it
  // indirectly through delay values.
  private _consecutiveSuspectTicks = 0;

  /** Read-only: current consecutive-suspect-tick count (see field doc above). */
  get consecutiveSuspectTicks(): number {
    return this._consecutiveSuspectTicks;
  }

  constructor(private readonly opts: InProcessSchedulerOptions) {
    this.intervalMs = opts.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.billingErrorBackoffMs = opts.billingErrorBackoffMs ?? resolveBillingErrorBackoffMs();
    this.setTimeoutImpl = opts.setTimeoutImpl ?? setTimeout;
    this.clearTimeoutImpl = opts.clearTimeoutImpl ?? clearTimeout;
    this.onError = opts.onError ?? ((err) => console.error("[in-process-scheduler] tick failed:", err));
    this.nowImpl = opts.nowImpl ?? (() => new Date().toISOString());
  }

  start(): void {
    this.stopped = false;
    this.scheduleNext(this.opts.initialDelayMs ?? this.intervalMs);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      this.clearTimeoutImpl(this.timer);
      this.timer = null;
    }
  }

  /**
   * Delay computation, checked in this exact order (hdl-bp-03):
   *
   *   1. errorCode === "auth_failed" → fixed AUTH_FAILED_BACKOFF_MS
   *      (UNCHANGED from pre-hdl-bp-03 behavior).
   *   2. a known resetAt → wait until (or shortly after) it instead of the
   *      flat interval — no point probing a lane we already know won't
   *      recover until a specific time. Floored at this.intervalMs so a
   *      past/near/malformed resetAt (clock skew, stale data) can never
   *      produce a zero/negative/busy-loop delay. No ceiling — a resetAt
   *      far in the future is honored in full, that's the point.
   *      (UNCHANGED from pre-hdl-bp-03 behavior.)
   *   3. Otherwise → delegate to the active BackoffPolicy. Both checks
   *      above are hard, pre-policy invariants (grill finding H1: a
   *      pluggable policy must never get the chance to silently ignore a
   *      known resetAt or override the auth_failed safety backoff) — a
   *      policy only ever sees the "ordinary self-healing error, no known
   *      reset time" case. The active policy (hdl-bp-04) is resolved fresh
   *      from settings on every call — this lane's provider-specific
   *      override if present and valid, else the global choice — with its
   *      matching config (levelCap / multiplier+ceilingMs / {} for static).
   *      Unset settings resolve to "static" with config {}, which makes
   *      this branch byte-identical to the flat this.intervalMs it
   *      replaces.
   */
  private computeDelayMs(resetAt: string | null, errorCode: ErrorCode | null): number {
    if (errorCode === "auth_failed") return AUTH_FAILED_BACKOFF_MS;
    if (resetAt) {
      const resetAtMs = Date.parse(resetAt);
      if (!Number.isNaN(resetAtMs)) {
        const nowMs = Date.parse(this.nowImpl());
        return Math.max(this.intervalMs, resetAtMs - nowMs);
      }
    }
    if (errorCode === "billing_error") return Math.max(this.intervalMs, this.billingErrorBackoffMs);
    const policies = createBackoffPolicyRegistry();
    const policyName = getBackoffPolicyNameForProvider(this.opts.store, this.opts.lane.provider);
    const policy = policies[policyName] ?? policies[DEFAULT_BACKOFF_POLICY_NAME];
    const config = getBackoffPolicyConfig(this.opts.store, policyName);
    return policy.nextDelayMs({
      consecutiveSuspectTicks: this._consecutiveSuspectTicks,
      baseIntervalMs: this.intervalMs,
      config,
    });
  }

  private scheduleNext(delayMs: number): void {
    // Always clear any existing timer first — poll() can be invoked
    // manually (tests do this for determinism) while start()'s own timer is
    // still pending; without this, the manual call's reschedule overwrites
    // `this.timer`'s reference without cancelling the original underlying
    // timer, leaking it to fire later regardless of subsequent stop() calls.
    if (this.timer) {
      this.clearTimeoutImpl(this.timer);
      this.timer = null;
    }
    if (this.stopped) return;
    this.timer = this.setTimeoutImpl(() => {
      void this.poll();
    }, delayMs);
  }

  /**
   * Exposed for tests to drive one poll cycle deterministically without
   * waiting on real timers. Intentionally does NOT gate on `this.stopped` —
   * a manually-invoked poll() should always execute; it's scheduleNext()'s
   * job (below) to stop future automatic scheduling after stop().
   */
  async poll(): Promise<void> {
    const current = this.opts.store.getCurrentStatus(this.opts.lane.lane_id);
    const isSuspect = current !== null && SUSPECT_STATUSES.includes(current.status);

    if (isSuspect && !this.refreshInFlight) {
      await this.runRefresh("in_process_scheduler");
    } else if (current?.status === "up" && !this.refreshInFlight) {
      // Healthy lane — still refresh periodically so last_updated stays
      // current and operators can tell the lane is actively being monitored.
      // The lane itself decides the escalation path (passive → public-status →
      // active probe via decideSignalSource), keeping the probe cost low.
      const lastUpdatedMs = Date.parse(current.last_updated);
      const nowMs = Date.parse(this.nowImpl());
      if (nowMs - lastUpdatedMs >= HEALTHY_PROBE_INTERVAL_MS) {
        await this.runRefresh(null);
      }
    }
    // A refresh is already in-flight (overlap guard): no refresh() call this
    // cycle. The expensive work (refresh) is throttled; only the cheap local
    // status read continues.

    // Re-read after any refresh() above so a fresh reset_at (or recovery)
    // informs the NEXT delay. A healthy lane always gets the flat interval
    // — reset_at only matters while still suspect.
    const latest = this.opts.store.getCurrentStatus(this.opts.lane.lane_id);
    const stillSuspect = latest !== null && SUSPECT_STATUSES.includes(latest.status);
    // hdl-bp-03: increment BEFORE the delay computation below so the first
    // suspect tick passes consecutiveSuspectTicks = 1 (1-indexed, matching
    // hdl-bp-02's BackoffContext convention) into computeDelayMs's policy
    // delegation. Reset to exactly 0 the instant the lane is no longer
    // suspect — this is the "backs off immediately on recovery" guarantee;
    // it must happen unconditionally on every non-suspect poll, not just
    // decrement or hold.
    if (stillSuspect) {
      this._consecutiveSuspectTicks += 1;
    } else {
      this._consecutiveSuspectTicks = 0;
    }
    // hdl-lm-03: an operator-supplied manual_reset_at ("change the times")
    // wins over the sensed reset_at, same precedence as manual_override
    // wins over sensed status in MulticaControlAdapter — scheduling-only,
    // does not touch ReconcileContext/ControlAdapter/Argus.
    // hdl-lm-03: an operator-supplied manual_reset_at wins outright — over
    // BOTH the sensed reset_at and the auth_failed backoff below. An
    // explicit operator signal is always the highest-precedence input,
    // matching every other override in this codebase (manual_override,
    // priority, etc.) — never silently overridden by an automatic
    // error-code-driven heuristic.
    const manualResetAt = this.opts.store.getManualResetAt(this.opts.lane.lane_id);
    const delayMs = !stillSuspect
      ? this.intervalMs
      : manualResetAt !== null
        ? this.computeDelayMs(manualResetAt, null)
        : this.computeDelayMs(latest!.reset_at, latest!.error_code);
    this.scheduleNext(delayMs);
  }

  /**
   * PANT-2105: event-triggered probe — refresh this lane now instead of at the
   * next timer tick. Never touches the backstop timer: the scheduled tick
   * still fires on its own cadence, so the 10s SLA and the backoff counters
   * behave exactly as without events.
   *
   * route_outcome and status_push are new evidence about the lane and always
   * probe (one follow-up queued behind an in-flight refresh). dispatch_suspect
   * is demand, not evidence, and can arrive on every dispatch, so it only
   * probes a suspect lane whose next probe isn't deliberately deferred, and at
   * most once per base interval (see ProbeNowResult).
   */
  probeNow(reason: ProbeTriggerReason): Promise<ProbeNowResult> {
    if (reason === "dispatch_suspect") {
      if (this.refreshInFlight || !this.dispatchProbeWanted()) return Promise.resolve("skipped");
      const nowMs = Date.parse(this.nowImpl());
      if (this.lastRefreshStartedMs !== null && nowMs - this.lastRefreshStartedMs < this.intervalMs) {
        return Promise.resolve("throttled");
      }
    }
    if (this.refreshInFlight && this.currentRefresh) {
      this.followUp ??= this.currentRefresh.then(async () => {
        this.followUp = null;
        const result = await this.probeNow(reason);
        return result === "probed" ? "queued" : result;
      });
      return this.followUp;
    }
    return this.runRefresh(`event_trigger:${reason}`).then(() => "probed");
  }

  /** dispatch_suspect only: is the lane suspect, with no deliberate deferral in force? */
  private dispatchProbeWanted(): boolean {
    const current = this.opts.store.getCurrentStatus(this.opts.lane.lane_id);
    if (!current || !SUSPECT_STATUSES.includes(current.status)) return false;
    const manualResetAt = this.opts.store.getManualResetAt(this.opts.lane.lane_id);
    if (manualResetAt === null && (current.error_code === "auth_failed" || current.error_code === "billing_error")) return false;
    const resetAtMs = Date.parse(manualResetAt ?? current.reset_at ?? "");
    if (!Number.isNaN(resetAtMs) && resetAtMs > Date.parse(this.nowImpl())) return false;
    return true;
  }

  /**
   * The one place refresh() is invoked, for timer ticks and events alike, so
   * the overlap guard covers both. tickSource null = the quiet healthy-lane
   * refresh (no tick/flip telemetry, as before PANT-2105).
   */
  private runRefresh(tickSource: string | null): Promise<void> {
    const beforeStatus = this.opts.store.getCurrentStatus(this.opts.lane.lane_id)?.status ?? null;
    this.refreshInFlight = true;
    this.lastRefreshStartedMs = Date.parse(this.nowImpl());
    const run = (async () => {
      try {
        await this.opts.pipeline.refresh(this.opts.lane);
        if (tickSource) {
          this.opts.argus.emitTick({
            laneId: this.opts.lane.lane_id,
            provider: this.opts.lane.provider,
            source: tickSource,
          });
          const after = this.opts.store.getCurrentStatus(this.opts.lane.lane_id);
          if (beforeStatus !== null && after && after.status !== beforeStatus) {
            this.opts.argus.emitStatusFlip({
              laneId: this.opts.lane.lane_id,
              provider: this.opts.lane.provider,
              from: beforeStatus,
              to: after.status,
            });
          }
        }
      } catch (err) {
        // One bad refresh must not wedge the loop — caught here, next poll still scheduled.
        this.onError(err, this.opts.lane);
      } finally {
        this.refreshInFlight = false;
        this.currentRefresh = null;
      }
    })();
    this.currentRefresh = run;
    return run;
  }
}
