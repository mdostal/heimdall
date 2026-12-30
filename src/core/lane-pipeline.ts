// End-to-end signal pipeline (lhs-03f Claude integration, generalized in
// lhs-04 to prove the ProviderSignalAdapter pattern actually holds across
// providers). Wires the independently-built pieces (lhs-03a passive core,
// per-provider public-status/active-probe adapters, lhs-03d escalation
// logic, lhs-03e resolution model) into one real pipeline, persisting
// through lhs-02's state-store.
//
// Originally written as a Claude-only `ClaudeLanePipeline` in lhs-03f; when
// lhs-04 needed the same pipeline for Codex, hardcoding Claude's adapter
// functions directly would have meant either duplicating this whole class
// or leaving lhs-04 unable to reuse it — exactly the interface friction
// lhs-04's design intent calls out ("gets fixed in status-model.ts/
// lane-registry.ts rather than special-cased per provider"). Generalized to
// `LanePipeline`, parameterized by a `ProviderAdapters` pair, so the same
// class serves every provider with zero per-provider branching inside it.
//
// LanePipeline.refresh() is meant to be invoked periodically by a scheduler
// (or on-demand) — NOT on every GET /lanes request, per the discovery
// brief's token-conscious design principle. GET /lanes (http-server.ts)
// just reads whatever this pipeline last persisted to the state-store.

import { observePassiveSignal, type ResponseLike } from "./signal-sources/passive.js";
import { checkClaudePublicStatus } from "./signal-sources/public-status/claude.js";
import { probeClaudeCredit, probeClaudeLane } from "./signal-sources/active-probe/claude.js";
import { checkCodexPublicStatus } from "./signal-sources/public-status/codex.js";
import { probeCodexLane } from "./signal-sources/active-probe/codex.js";
import { checkGeminiPublicStatus } from "./signal-sources/public-status/gemini.js";
import { probeGeminiLane } from "./signal-sources/active-probe/gemini.js";
import { checkKimiPublicStatus } from "./signal-sources/public-status/kimi.js";
import { probeKimiLane } from "./signal-sources/active-probe/kimi.js";
import { probeOpenRouterLane } from "./signal-sources/active-probe/openrouter.js";
import { probeSubqLane } from "./signal-sources/active-probe/subq.js";
import { probeGrokLane } from "./signal-sources/active-probe/grok.js";
import { probeOllamaLane } from "./signal-sources/active-probe/ollama.js";
import {
  decideSignalSource,
  resolveWithCorroboration,
  DEFAULT_PASSIVE_STALENESS_MS,
  DEFAULT_PUBLIC_STATUS_STALENESS_MS,
} from "./signal-sources/escalation.js";
import { resolveStatus, type ErrorCode, type LaneStatusValue, type SignalSource } from "./status-model.js";
import type { StateStore } from "./state-store.js";
import type { Lane } from "./lane-registry.js";
import type { SensingMetrics } from "./telemetry/sensing-metrics.js";
import type { LimitObservation } from "./limits.js";
import { clearNoResetFallback, resolveNoResetFallback } from "./no-reset-fallback.js";

export interface RefreshDeps {
  /** Injected clock — an ISO-8601 timestamp for "now". Never Date.now() internally. */
  now: () => string;
  /** Surfaces the last real agent response/error observed on this lane, or
   * null if nothing recent — the REQ-01 passive-observation input. Read once
   * per refresh; composeService() feeds it reported route outcomes
   * (heimdall#96) through a consume-once RouteOutcomeTracker. Returning null
   * falls through to public-status/active-probe. */
  lastPassiveResponse: (laneId: string) => ResponseLike | null;
  fetchImpl?: typeof fetch;
  /** PANT-824: monotonic milliseconds, for heimdall_probe_duration_seconds only. Defaults to performance.now(). */
  monotonicNowMs?: () => number;
  /** PANT-932: re-resolve a credential_unavailable lane's credential in place
   * (LaneRegistry.retryCredential, which throttles itself). Called on the
   * probe tick so a lane recovers once the credential source is back,
   * without a restart. Omitted: such a lane just stays credential_unavailable. */
  retryCredential?: (laneId: string) => boolean;
}

/** What one sensing cycle concluded, before corroboration — the
 * heimdall_probes_total `source`/`result`/`error_code` labels. */
interface SenseOutcome {
  result: string;
  errorCode: string;
}

/** Which signal source a sensing cycle used, set BEFORE any adapter call so
 * the throw path still knows it. `unconfigured` = a lane with no credential,
 * resolved locally without an active probe. */
type SenseSource = SignalSource | "unconfigured";

// PANT-824: only cycles that make a network call to the provider (or its
// status page) are timed in heimdall_probe_duration_seconds. A passive read
// (a reported route outcome — heimdall#96) and an unconfigured lane resolve
// in-process in microseconds; timing them would drag the histogram toward
// zero and hide real probe latency.
const TIMED_SOURCES: ReadonlySet<SenseSource> = new Set<SenseSource>(["public_status", "active_probe"]);

/** The two provider-specific functions every ProviderSignalAdapter pair must
 * supply — everything else in LanePipeline is provider-agnostic. */
export interface ProviderAdapters {
  checkPublicStatus(fetchImpl?: typeof fetch): Promise<{ status: string; reason: string | null }>;
  probe(
    credential: string,
    fetchImpl?: typeof fetch,
  ): Promise<{
    status: LaneStatusValue;
    reset_at: string | null;
    reason: string | null;
    error_code?: ErrorCode | null;
    /** PANT-2109: reset_at is the no-reset fallback, not a provider value; the pipeline swaps in the lane's escalating window. */
    reset_at_fallback?: boolean;
    /** heimdall#142: limits the probe observed; recorded as-is, never corroborated away. */
    limits?: LimitObservation[];
  }>;
  /**
   * PANT-2954: a probe that proves the credential has credit, for a provider
   * whose `probe` can pass on a key with none (Claude's GET /v1/models). Run
   * instead of `probe` for API-key admission and while billing_error is open. Resolves null
   * when it can't check (e.g. no model id to call); the lane then stays
   * out_of_credit until a routed task succeeds or an operator clears it,
   * rather than trusting a probe that can't see credit. A provider without
   * one has a `probe` that sees credit, and keeps using it.
   */
  probeCredit?(
    credential: string,
    model: string | null,
    fetchImpl?: typeof fetch,
  ): Promise<Awaited<ReturnType<ProviderAdapters["probe"]>> | null>;
}

export function claudeAdapters(): ProviderAdapters {
  return {
    checkPublicStatus: checkClaudePublicStatus,
    probe: probeClaudeLane,
    probeCredit: (credential, model, fetchImpl) => probeClaudeCredit(credential, model, fetchImpl),
  };
}

export function codexAdapters(): ProviderAdapters {
  return { checkPublicStatus: checkCodexPublicStatus, probe: probeCodexLane };
}

export function geminiAdapters(): ProviderAdapters {
  return { checkPublicStatus: checkGeminiPublicStatus, probe: probeGeminiLane };
}

export function kimiAdapters(): ProviderAdapters {
  return { checkPublicStatus: checkKimiPublicStatus, probe: probeKimiLane };
}

// No public-status/openrouter.ts exists — no confirmed machine-readable
// status feed was found for OpenRouter (see hdl-or-01's research-brief.md).
// An honest always-up stub, not an omitted field: ProviderAdapters requires
// both functions, and this is truthful about there being no real feed to
// check rather than fabricating one.
async function alwaysUpOpenRouterPublicStatus(): Promise<{ status: "up"; reason: null }> {
  return { status: "up", reason: null };
}

export function openrouterAdapters(): ProviderAdapters {
  return { checkPublicStatus: alwaysUpOpenRouterPublicStatus, probe: probeOpenRouterLane };
}

// No public-status/subq.ts — no machine-readable public status feed was
// found for SubQ (PANT-2961). Same honest always-up stub pattern as
// openrouterAdapters(); the lane's health comes from the active probe alone.
async function alwaysUpSubqPublicStatus(): Promise<{ status: "up"; reason: null }> {
  return { status: "up", reason: null };
}

export function subqAdapters(): ProviderAdapters {
  return { checkPublicStatus: alwaysUpSubqPublicStatus, probe: probeSubqLane };
}

// No public-status/grok.ts — no confirmed machine-readable status feed found
// for xAI/Grok Code (see hdl-grok-signals's research-brief.md). Same honest
// always-up stub pattern as openrouterAdapters() and ollamaAdapters().
async function alwaysUpGrokPublicStatus(): Promise<{ status: "up"; reason: null }> {
  return { status: "up", reason: null };
}

export function grokAdapters(): ProviderAdapters {
  return { checkPublicStatus: alwaysUpGrokPublicStatus, probe: probeGrokLane };
}

// No public-status/ollama.ts — it's local infra, not a hosted service, so no
// status page exists to check. Same honest always-up stub pattern as
// openrouterAdapters().
async function alwaysUpOllamaPublicStatus(): Promise<{ status: "up"; reason: null }> {
  return { status: "up", reason: null };
}

export function ollamaAdapters(): ProviderAdapters {
  return { checkPublicStatus: alwaysUpOllamaPublicStatus, probe: probeOllamaLane };
}

/**
 * Owns per-lane corroboration state (the last RAW, pre-corroboration verdict
 * seen for each lane) across repeated refresh calls. Deliberately
 * instance-scoped rather than a module-level global — each service process
 * (or each test) gets its own tracker, so state doesn't leak across tests or
 * across independently-configured pipelines. Not persisted to SQLite:
 * resetting on restart is an acceptable, conservative tradeoff — the first
 * down/out_of_credit signal after a restart always requires one more
 * corroborating read before being trusted.
 *
 * Corroboration compares against the actual PRIOR RAW signal, not the
 * (possibly downgraded) status that was displayed — otherwise a lane
 * genuinely stuck receiving real "down" signals would never resolve past
 * "degraded", since each comparison would be against its own downgraded output.
 */
export class LanePipeline {
  private readonly lastRawVerdictByLane = new Map<string, LaneStatusValue>();

  constructor(
    private readonly store: StateStore,
    private readonly deps: RefreshDeps,
    private readonly adapters: ProviderAdapters,
    /** PANT-824: optional so existing callers/tests keep working; main.ts always passes the service-wide instance. */
    private readonly sensing?: SensingMetrics,
  ) {}

  async refresh(lane: Lane): Promise<void> {
    const monotonicNowMs = this.deps.monotonicNowMs ?? (() => performance.now());
    const startedMs = monotonicNowMs();
    const attempt: { source: SenseSource } = { source: "active_probe" };
    let outcome: SenseOutcome = { result: "error", errorCode: "exception" };
    try {
      outcome = await this.sense(lane, attempt);
    } finally {
      // Recorded on the throw path too — an adapter that throws is exactly
      // the "sensing silently broken" case these counters exist to expose.
      this.sensing?.recordProbe({
        lane: lane.lane_id,
        provider: lane.provider,
        source: attempt.source,
        result: outcome.result,
        errorCode: outcome.errorCode,
        durationSeconds: TIMED_SOURCES.has(attempt.source)
          ? Math.max(0, (monotonicNowMs() - startedMs) / 1000)
          : null,
      });
    }
  }

  private async sense(lane: Lane, attempt: { source: SenseSource }): Promise<SenseOutcome> {
    const now = this.deps.now();

    // heimdall#96: a passive observation waiting to be read (e.g. a reported
    // route outcome) is the freshest evidence about this lane there is, so it
    // decides the status ahead of the staleness-based choice below. Its
    // recorded "passive" row then makes the next refresh see a fresh passive
    // signal; with nothing new pending, that path falls back to a probe.
    const pending = observePassiveSignal(this.deps.lastPassiveResponse(lane.lane_id));
    if (pending) {
      attempt.source = "passive";
      this.recordLimits(lane.lane_id, pending.limits, "passive", now);
      return this.persistResolved(lane.lane_id, resolveStatus(pending), "passive", now, pending.reset_at_fallback === true);
    }

    const decision = decideSignalSource({
      now,
      passiveSignalAt: this.store.getLastObservedAt(lane.lane_id, "passive"),
      publicStatusSignalAt: this.store.getLastObservedAt(lane.lane_id, "public_status"),
      passiveStalenessMs: DEFAULT_PASSIVE_STALENESS_MS,
      publicStatusStalenessMs: DEFAULT_PUBLIC_STATUS_STALENESS_MS,
    });

    if (decision.action === "use-passive") {
      // Thought passive was fresh but there's nothing to observe (the
      // lastPassiveResponse read above came back empty) — defensive fallback
      // rather than trusting a null read.
      return this.refreshViaProbe(lane, now, attempt);
    }

    if (decision.action === "use-public-status") {
      attempt.source = "public_status";
      const signal = await this.adapters.checkPublicStatus(this.deps.fetchImpl);
      return this.persistResolved(lane.lane_id, resolveStatus(signal), "public_status", now);
    }

    return this.refreshViaProbe(lane, now, attempt);
  }

  private async refreshViaProbe(lane: Lane, now: string, attempt: { source: SenseSource }): Promise<SenseOutcome> {
    if (!lane.credential && lane.credential_state === "credential_unavailable") {
      this.deps.retryCredential?.(lane.lane_id);
    }

    if (!lane.credential) {
      attempt.source = "unconfigured";
      if (lane.credential_state === "credential_unavailable") {
        // PANT-932: the credential source is unreachable (e.g. core-api still
        // booting after a reboot) — transient, retried on later ticks, and
        // must not read as "no credential registered".
        this.recordStatus({
          lane_id: lane.lane_id,
          status: "down",
          reset_at: null,
          reason: `credential_unavailable — credential source unreachable, retrying${lane.credential_detail ? ` (${lane.credential_detail})` : ""}`,
          signal_source: "active_probe",
          observed_at: now,
        });
        return { result: "down", errorCode: "credential_unavailable" };
      }
      // REQ-07: missing/invalid credential — report down/unconfigured, never crash.
      this.recordStatus({
        lane_id: lane.lane_id,
        status: "down",
        reset_at: null,
        reason: "unconfigured — no credential available for active probe",
        signal_source: "active_probe",
        observed_at: now,
      });
      return { result: "down", errorCode: "unconfigured" };
    }

    attempt.source = "active_probe";
    if (this.adapters.probeCredit && this.store.hasOpenBillingError(lane.lane_id)) {
      return this.refreshBillingFlagged(lane, lane.credential, now);
    }
    // A model listing proves authentication, but not prepaid credit. Check a
    // real completion before admitting an API-key lane, including its first probe.
    const probe: Awaited<ReturnType<ProviderAdapters["probe"]>> = this.adapters.probeCredit && !lane.credential.startsWith("sk-ant-oat01-")
      ? await this.adapters.probeCredit(lane.credential, probeModelId(lane), this.deps.fetchImpl)
        ?? { status: "degraded" as const, reset_at: null, reason: "no model to verify credit with", error_code: "unknown" as const }
      : await this.adapters.probe(lane.credential, this.deps.fetchImpl);
    this.recordLimits(lane.lane_id, probe.limits, "active_probe", now);
    return this.persistResolved(lane.lane_id, resolveStatus(probe), "active_probe", now, probe.reset_at_fallback === true);
  }

  /**
   * PANT-2954: a lane with an open billing error is re-checked with the credit
   * probe only. The routine probe can't see credit, so it is no evidence the
   * key was topped up. The flag clears only when the credit probe comes back
   * up (or an operator pushes up); anything else holds it.
   */
  private async refreshBillingFlagged(lane: Lane, credential: string, now: string): Promise<SenseOutcome> {
    const stored = this.store.getCurrentStatus(lane.lane_id);
    if (stored?.status === "out_of_credit" && this.lastRawVerdictByLane.get(lane.lane_id) !== "out_of_credit") {
      // The stored out_of_credit came from an independent signal (a pushed
      // task failure, or a verdict from before a restart). It counts as the
      // first observation, so a credit probe that agrees corroborates it
      // instead of demoting the lane to degraded for a tick.
      this.lastRawVerdictByLane.set(lane.lane_id, "out_of_credit");
    }
    const probe = await this.adapters.probeCredit!(credential, probeModelId(lane), this.deps.fetchImpl);
    if (probe) this.recordLimits(lane.lane_id, probe.limits, "active_probe", now);
    if (probe && (probe.status === "up" || probe.error_code === "billing_error")) {
      return this.persistResolved(lane.lane_id, resolveStatus(probe), "active_probe", now, probe.reset_at_fallback === true);
    }
    // Inconclusive (5xx, 429, network) or no model to probe with: keep the
    // stored status and the billing flag. The hold is not a new observation,
    // so it neither escalates the status nor counts toward corroboration.
    const why = probe ? `credit probe inconclusive (${probe.status}${probe.reason ? `: ${probe.reason}` : ""})` : "no model to verify credit with";
    this.recordStatus({
      lane_id: lane.lane_id,
      status: stored?.status ?? "degraded",
      reset_at: stored?.reset_at ?? null,
      reason: `billing error still open, ${why}; holding until a credit probe returns up or an operator clears it`,
      error_code: "billing_error",
      signal_source: "active_probe",
      observed_at: now,
    });
    return { result: stored?.status ?? "degraded", errorCode: "billing_error" };
  }

  /** heimdall#142: a limit is a provider statement, not a lane verdict, so
   * it is stored straight away rather than waiting for corroboration. */
  private recordLimits(
    laneId: string,
    limits: LimitObservation[] | undefined,
    source: "active_probe" | "passive",
    now: string,
  ): void {
    for (const limit of limits ?? []) {
      this.store.recordLimit(laneId, limit, source, now);
    }
  }

  /** store.recordStatus plus heimdall_lane_status_transitions_total — the
   * one place this pipeline writes status, so every change it makes is
   * counted, whichever scheduler (or manual refresh) triggered it. A lane's
   * first-ever status counts as a transition from "none". */
  private recordStatus(entry: Parameters<StateStore["recordStatus"]>[0]): void {
    const from = this.store.hasRecordedStatus(entry.lane_id)
      ? (this.store.getCurrentStatus(entry.lane_id)?.status ?? "none")
      : "none";
    this.store.recordStatus(entry);
    if (from !== entry.status) {
      this.sensing?.recordStatusTransition(entry.lane_id, from, entry.status);
    }
  }

  private persistResolved(
    laneId: string,
    resolved: {
      status: LaneStatusValue;
      reset_at: string | null;
      reason: string | null;
      error_code?: ErrorCode | null;
    },
    source: SignalSource,
    now: string,
    resetAtFallback = false,
  ): SenseOutcome {
    // PANT-2109: a probe or routed request that came back `up` clears the
    // no-reset escalation; a fallback reset_at becomes the lane's escalating
    // window (1 h, 2 h, 4 h ... up to the cap). A public status page says
    // nothing about this account, so it does neither.
    if (source !== "public_status") {
      if (resolved.status === "up") {
        clearNoResetFallback(this.store, laneId);
      } else if (resetAtFallback && resolved.reset_at !== null) {
        resolved = { ...resolved, reset_at: resolveNoResetFallback(this.store, laneId, new Date(now)) };
      }
    }
    const priorRawVerdict = this.lastRawVerdictByLane.get(laneId) ?? null;
    // An authenticated billing rejection is definitive account evidence.
    // Keep corroboration for transient failures and public status signals.
    const corroboration = source !== "public_status" && resolved.status === "out_of_credit" && resolved.error_code === "billing_error"
      ? { verdict: resolved.status, corroborated: true }
      : resolveWithCorroboration({
      latestVerdict: resolved.status,
      priorVerdict: priorRawVerdict,
    });
    this.lastRawVerdictByLane.set(laneId, resolved.status);

    // hdl-error-taxonomy fix: reset_at/error_code are diagnostic DETAIL, not
    // themselves a verdict — they used to be dropped (reset_at → null)
    // pending corroboration, discarding real timer/classification info for
    // a full extra cycle even though the underlying signal was real. Only
    // the STATUS stays conservative (downgraded to `degraded` until
    // corroborated) — "OUR state could be one of the 3 [suspect states] ...
    // but then with full details underneath" (operator, 2026-08-16).
    this.recordStatus({
      lane_id: laneId,
      status: corroboration.verdict,
      reset_at: resolved.reset_at,
      reason: corroboration.corroborated
        ? resolved.reason
        : `${resolved.reason ?? "signal received"} (awaiting corroboration before treating as ${resolved.status})`,
      error_code: resolved.error_code ?? null,
      signal_source: source,
      observed_at: now,
    });
    return { result: resolved.status, errorCode: resolved.error_code ?? "none" };
  }
}

/** The model a credit probe calls: the lane's own model, else its first declared one. A lane's `model` defaults to its provider name, which is not a model id. */
function probeModelId(lane: Lane): string | null {
  if (lane.model && lane.model !== lane.provider) return lane.model;
  return lane.models?.[0]?.id ?? null;
}
