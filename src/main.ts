// Real service entrypoint — composes everything built across the
// lane-health-status, hdl-scheduler, and hdl-actuation epics into one
// running Heimdall: lane registry + state store + Argus telemetry + per-lane
// InProcessScheduler (probes never-probed lanes at startup, fine ~5s while suspect, periodic
// while healthy) + an opt-in per-lane MulticaAutopilotScheduler (only when
// MULTICA_AUTOPILOT_AGENT is set — PANT-753) + a lane.status_changed
// subscription (PANT-827) that calls ControlAdapter.reconcile() once per
// real transition — StubControlAdapter for every lane, unconditionally.
//
// hdl-msh-01: Heimdall no longer actuates Multica directly (heimdall#83 —
// Multica's real API has no working disable lever; see docs/decisions/
// DEC-hdl-multica-disable-contract.md). Heimdall's role is now status-only:
// report lane health (GET /lanes) so a downstream actuator (Pantheon's own
// facade) can build the real lever against Multica's real constraints.
//
// Composition is factored into composeService() specifically so tests can
// inject a mock CommandRunner/fetchImpl and inspect every piece without
// touching a real Argus connection or binding a real port.

import { buildLaneRegistry, createHttpServer, endEventStreams, type RefreshLaneFn } from "./api/http-server.js";
import type { Server } from "node:http";
import { StateStore, resolveDefaultDbPath } from "./core/state-store.js";
import { Fleet, loadFleetConfig } from "./core/fleet.js";
import { installModelRoles, resolveDefaultModelRolesPath } from "./core/model-roles.js";
import type { LaneRegistry } from "./core/lane-registry.js";
import {
  LanePipeline,
  claudeAdapters,
  codexAdapters,
  geminiAdapters,
  kimiAdapters,
  openrouterAdapters,
  grokAdapters,
  ollamaAdapters,
  type ProviderAdapters,
} from "./core/lane-pipeline.js";
import { ArgusClient, startArgusSdk, type ArgusEmitter } from "./core/telemetry/argus-client.js";
import { LocalTelemetryRecorder } from "./core/telemetry/local-recorder.js";
import { CompositeTelemetryEmitter } from "./core/telemetry/composite-emitter.js";
import { MulticaAutopilotScheduler } from "./core/scheduler/multica-autopilot-scheduler.js";
import { InProcessScheduler } from "./core/scheduler/in-process-scheduler.js";
import type { CommandRunner } from "./core/scheduler/command-runner.js";
import { StaticLaneAgentResolver, type LaneAgentResolver } from "./core/actuation/lane-agent-resolver.js";
import { StubControlAdapter, type ControlAdapter } from "./core/actuation/control-adapter.js";
import { RotationController, ProviderScopedLaneRegistry } from "./core/rotation-controller.js";
import {
  startCapResetRecoveryJob,
  startHistoryRetentionJob,
  resolveRetentionDays,
  type RunningBackgroundJob,
} from "./core/background-jobs.js";
import { SensingMetrics } from "./core/telemetry/sensing-metrics.js";
import { resolveReadinessStalenessMs } from "./api/readiness.js";
import { closeRouteLedgers, onRouteOutcome, useRouteLedgerPath } from "./core/route-selector.js";
import { installPremiumAlerts } from "./core/premium-alerts.js";
import { RouteOutcomeTracker, routeOutcomeToPassiveResponse } from "./core/signal-sources/route-outcome.js";
import { onProbeTrigger, requestProbe } from "./core/probe-triggers.js";

const PROVIDER_ADAPTERS: Record<string, () => ProviderAdapters> = {
  claude: claudeAdapters,
  codex: codexAdapters,
  gemini: geminiAdapters,
  kimi: kimiAdapters,
  openrouter: openrouterAdapters,
  grok: grokAdapters,
  ollama: ollamaAdapters,
};

const DEFAULT_AUTOPILOT_CRON = "*/1 * * * *";
const SHUTDOWN_GRACE_MS = 10_000;

export interface ComposeServiceOptions {
  port?: number;
  env?: NodeJS.ProcessEnv;
  commandRunner?: CommandRunner;
  fetchImpl?: typeof fetch;
  argus?: ArgusEmitter;
  /** Test-only: skip actually binding the HTTP server to a port. */
  skipHttpListen?: boolean;
  /** Test-only: called instead of process.exit(1) when the HTTP server emits 'error' (e.g. EADDRINUSE). */
  onFatalServerError?: (err: Error) => void;
}

export interface ComposedService {
  httpServer: Server;
  store: StateStore;
  pipelines: Map<string, LanePipeline>;
  multicaSchedulers: MulticaAutopilotScheduler[];
  inProcessSchedulers: InProcessScheduler[];
  controlAdapters: Map<string, ControlAdapter>;
  /** hdl-rr-04 — keyed by provider, only present for providers with 2+ credentialed lanes (nothing to rotate between otherwise). */
  rotationControllers: Map<string, RotationController>;
  /** PANT-824 — probe/transition/scheduler-start-failure counters behind GET /metrics and GET /readyz. */
  sensing: SensingMetrics;
  /** Stops every timer/job and closes the server and DB immediately. Idempotent. */
  stopAll: () => void;
  /**
   * PANT-829 graceful shutdown: stops every timer/job, stops accepting new
   * connections and waits for in-flight requests to finish (up to
   * graceMs, then drops remaining connections), then closes the DB. Idempotent.
   */
  shutdown: (options?: { graceMs?: number }) => Promise<void>;
}

// hdl-rr-04: mirrors PROVIDER_ADAPTERS' "every lane always gets a real
// mechanism, never a silent no-op" precedent from hdl-actuation — but
// rotation only makes sense with 2+ credentialed lanes on the SAME
// provider to rotate between, so a single-lane provider correctly gets
// none rather than a controller with nowhere to rotate to. PANT-932: a lane
// whose credential is only temporarily unavailable (credential source down at
// startup) still counts — it gains its credential in place once the source
// recovers, and the controller skips credential-less lanes until then.
function buildRotationControllers(registry: LaneRegistry, store: StateStore): Map<string, RotationController> {
  const credentialedByProvider = new Map<string, number>();
  for (const lane of registry.list()) {
    if (lane.credential_state === "unconfigured") continue;
    credentialedByProvider.set(lane.provider, (credentialedByProvider.get(lane.provider) ?? 0) + 1);
  }

  const controllers = new Map<string, RotationController>();
  for (const [provider, count] of credentialedByProvider) {
    if (count < 2) continue;
    controllers.set(provider, new RotationController(new ProviderScopedLaneRegistry(registry, provider), store));
  }
  return controllers;
}

export function composeService(options: ComposeServiceOptions = {}): ComposedService {
  const port = options.port ?? Number(process.env.PORT ?? 4870);
  const env = options.env ?? process.env;

  const dbPath = resolveDefaultDbPath(env);
  const store = new StateStore(dbPath);
  const registry = buildLaneRegistry(env, store);
  // PANT-1567: sync config/model-roles.yaml into the store so GET
  // /model-roles and heimdall.modelRoles.* answer "which model runs X".
  installModelRoles(store, resolveDefaultModelRolesPath(env));
  // heimdall#96: routing decisions/outcomes live in the same DB file as lane
  // state, so they survive a restart and every process sees them.
  useRouteLedgerPath(dbPath);
  const routeOutcomes = new RouteOutcomeTracker();

  // hdl-ot-01: Heimdall's own local record (telemetry_events) is the source
  // of truth; Argus is one downstream consumer of the same facts, composed
  // alongside it — never the only place they exist. Every existing call
  // site below keeps its `argus: ArgusEmitter`-typed parameter unchanged.
  const argus = new CompositeTelemetryEmitter([
    new LocalTelemetryRecorder(store),
    options.argus ?? new ArgusClient(),
  ]);

  // hdl-msh-02 threads this resolver into createHttpServer() to expose the
  // lane->Multica-agent mapping over GET /lanes; it no longer feeds any
  // actuation decision here (hdl-msh-01 — see main.ts's header comment).
  const resolver: LaneAgentResolver = new StaticLaneAgentResolver(env);
  const sharedStubControlAdapter = new StubControlAdapter();
  const controlAdapters = new Map<string, ControlAdapter>();

  const autopilotAgent = env.MULTICA_AUTOPILOT_AGENT || undefined;
  if (!autopilotAgent) {
    console.log(
      "[main] MULTICA_AUTOPILOT_AGENT not set — Multica-autopilot scheduling disabled; lanes are probed in-process only.",
    );
  }

  const sensing = new SensingMetrics();
  const pipelines = new Map<string, LanePipeline>();
  const multicaSchedulers: MulticaAutopilotScheduler[] = [];
  const inProcessSchedulers: InProcessScheduler[] = [];
  const schedulersByLane = new Map<string, InProcessScheduler>();

  for (const lane of registry.list()) {
    store.upsertLane({
      lane_id: lane.lane_id,
      provider: lane.provider,
      credential_ref: lane.credential_ref,
    });

    if (lane.source === "multica") continue;
    const buildAdapters = PROVIDER_ADAPTERS[lane.provider];
    if (!buildAdapters) {
      console.error(
        `[main] no ProviderAdapters registered for provider "${lane.provider}" (lane ${lane.lane_id}) — skipping scheduling for this lane.`,
      );
      // Declared but never sensed — surface it on /metrics and /readyz
      // rather than only in the log.
      sensing.recordSchedulerStartFailure(
        lane.lane_id,
        "in_process",
        new Error(`no ProviderAdapters registered for provider "${lane.provider}"`),
      );
      continue;
    }

    const pipeline = new LanePipeline(
      store,
      {
        now: () => new Date().toISOString(),
        lastPassiveResponse: (laneId) => routeOutcomes.take(laneId),
        fetchImpl: options.fetchImpl,
        retryCredential: (laneId) => registry.retryCredential(laneId),
      },
      buildAdapters(),
      sensing,
    );
    pipelines.set(lane.lane_id, pipeline);

    // PANT-753 (heimdall#103): Multica-autopilot scheduling is OPT-IN, enabled
    // only when MULTICA_AUTOPILOT_AGENT is configured. An autopilot trigger
    // dispatches a full agent (LLM) session, so scheduling health probes that
    // way spends subscription quota on health checks. Without it, every lane
    // is still probed by its InProcessScheduler below (first probe at startup)
    // — a missing autopilot config never leaves a lane unprobed/"down".
    if (autopilotAgent) {
      const multicaScheduler = new MulticaAutopilotScheduler({
        lane,
        cron: env.HEIMDALL_AUTOPILOT_CRON ?? DEFAULT_AUTOPILOT_CRON,
        description:
          `Trigger a Heimdall lane refresh by sending: ` +
          `POST http://localhost:${port}/lanes/${encodeURIComponent(lane.lane_id)}/refresh`,
        agent: autopilotAgent,
        commandRunner: options.commandRunner,
        argus,
      });
      try {
        multicaScheduler.start();
      } catch (err) {
        // Per-lane failure isolation (REQ-07 precedent): one lane's bad config
        // (e.g. an invalid HEIMDALL_AUTOPILOT_CRON) must not prevent every
        // other lane's scheduling from starting.
        console.error(`[main] failed to start MulticaAutopilotScheduler for lane ${lane.lane_id}:`, err);
        sensing.recordSchedulerStartFailure(lane.lane_id, "multica_autopilot", err);
      }
      multicaSchedulers.push(multicaScheduler);
    }

    // A lane with no recorded status reads as the StateStore's "down"
    // fallback until probed — probe it right away rather than a full
    // interval later, so a fresh start never reports every lane down.
    const inProcessScheduler = new InProcessScheduler({
      lane,
      pipeline,
      store,
      argus,
      initialDelayMs: store.hasRecordedStatus(lane.lane_id) ? undefined : 0,
    });
    try {
      inProcessScheduler.start();
    } catch (err) {
      // Same per-lane isolation as the autopilot scheduler above.
      console.error(`[main] failed to start InProcessScheduler for lane ${lane.lane_id}:`, err);
      sensing.recordSchedulerStartFailure(lane.lane_id, "in_process", err);
    }
    inProcessSchedulers.push(inProcessScheduler);
    schedulersByLane.set(lane.lane_id, inProcessScheduler);

    controlAdapters.set(lane.lane_id, sharedStubControlAdapter);
  }

  // PANT-827 ("nothing polls"): reconcile() runs once per lane.status_changed
  // event — a resolved-status transition, or a manual override/reset_at
  // change — instead of every tick for every lane. Every lane's adapter is
  // StubControlAdapter (hdl-msh-01), so this only records/logs the intended
  // action via ActuationStub, never a real call.
  const stopReconcileSubscription = store.events.onStatusChanged((event) => {
    const lane = registry.get(event.lane_id);
    const adapter = controlAdapters.get(event.lane_id);
    const current = store.getCurrentStatus(event.lane_id);
    if (!lane || !adapter || !current) return;
    const manualOverride = store.getManualOverride(event.lane_id);
    adapter
      .reconcile(lane, current.status, { reason: current.reason, reset_at: current.reset_at, manualOverride })
      .catch((err) => {
        console.error(`[main] reconcile() failed for lane ${lane.lane_id}:`, err);
      });
  });

  const refreshLane: RefreshLaneFn = async (laneId: string): Promise<void> => {
    const lane = registry.get(laneId);
    const pipeline = pipelines.get(laneId);
    if (!lane || !pipeline) {
      throw new Error(`no pipeline configured for lane ${laneId}`);
    }
    await pipeline.refresh(lane);
  };

  // PANT-2105 (PANT-828 Q1 option C): event triggers come first. Every event
  // signal — a route outcome, a pushed status (PANT-185's quota-failure
  // watcher), a dispatch against a suspect lane — probes the affected lane now
  // through its InProcessScheduler, whose timers stay on only as the declared
  // backstop (docs/decisions/DEC-hdl-event-triggered-probes.md).
  const unsubscribeProbeTriggers = onProbeTrigger(({ laneId, reason }) => {
    const scheduler = schedulersByLane.get(laneId);
    if (!scheduler) return;
    scheduler.probeNow(reason).catch((err) => {
      console.error(`[main] event-triggered probe (${reason}) failed for lane ${laneId}:`, err);
    });
  });

  // heimdall#96: close the routing loop. A reported outcome becomes a
  // passive observation of the lane that served the decision, and the lane
  // is probed right away so the outcome decides its status now rather
  // than at the scheduler's next (possibly minutes-away) tick. Corroboration
  // still applies: a single failure outcome only shows `degraded`.
  const unsubscribeRouteOutcomes = onRouteOutcome((event) => {
    if (!pipelines.has(event.laneId)) return;
    const response = routeOutcomeToPassiveResponse(event, new Date());
    if (!response) return;
    routeOutcomes.record(event.laneId, response);
    requestProbe(event.laneId, "route_outcome");
  });

  // hdl-rr-04: rotation is a credential-selection concern orthogonal to
  // which lane routing picks — it decides which account backs a given
  // provider's calls, not which provider/lane serves a task. Never wired
  // into the live Claude completion call path yet (documented follow-up,
  // see design-discussion.md §4); this wires the controller + cap-reset
  // background job for the first time on either branch and exposes it for
  // manual inspection/rotation via GET/POST /rotation/:provider.
  const rotationControllers = buildRotationControllers(registry, store);
  const backgroundJobs: RunningBackgroundJob[] = [];
  for (const controller of rotationControllers.values()) {
    backgroundJobs.push(startCapResetRecoveryJob(controller));
  }

  // PANT-829: lane_status_history (a row every ~5s per suspect lane) and
  // telemetry_events are otherwise append-only forever.
  backgroundJobs.push(startHistoryRetentionJob(store, { retentionDays: resolveRetentionDays(env) }));

  // heimdall#142 slice 6: one operator alert when a premium model becomes
  // unavailable, re-evaluated on every limit change and on a timer.
  const stopPremiumAlerts = installPremiumAlerts(registry, store, { env, fetchImpl: options.fetchImpl });

  const httpServer = createHttpServer(registry, store, refreshLane, undefined, options.fetchImpl, rotationControllers, resolver, sensing, resolveReadinessStalenessMs(env), env.PANTHEON_API_URL, !options.skipHttpListen, new Fleet(store, loadFleetConfig(env)));
  // PANT-829: without a listener, EADDRINUSE and friends surface as an
  // uncaught exception with a raw stack. Log what actually went wrong and
  // exit non-zero so a supervisor sees a clean failure.
  httpServer.on("error", (err: NodeJS.ErrnoException) => {
    const hint = err.code === "EADDRINUSE" ? ` — port ${port} is already in use (set PORT to change it)` : "";
    console.error(`[main] HTTP server error${hint}:`, err.message);
    if (options.onFatalServerError) {
      options.onFatalServerError(err);
      return;
    }
    process.exit(1);
  });
  if (!options.skipHttpListen) {
    httpServer.listen(port, () => {
      console.log(`heimdall service listening on http://localhost:${port}`);
    });
  }

  return {
    httpServer,
    store,
    pipelines,
    multicaSchedulers,
    inProcessSchedulers,
    controlAdapters,
    rotationControllers,
    sensing,
    stopAll: () => {
      stopBackgroundWork();
      if (httpServer.listening) {
        httpServer.close();
        // Open GET /events (SSE) streams never end on their own — without this
        // close() would wait on them forever.
        httpServer.closeAllConnections();
      }
      closeRouteLedgers();
      store.close();
    },
    shutdown: async ({ graceMs = SHUTDOWN_GRACE_MS } = {}) => {
      stopBackgroundWork();
      if (httpServer.listening) {
        await new Promise<void>((resolve) => {
          const force = setTimeout(() => httpServer.closeAllConnections(), graceMs);
          force.unref();
          httpServer.close(() => {
            clearTimeout(force);
            resolve();
          });
          // SSE streams never finish on their own; end them now so only real
          // in-flight requests use the grace period.
          endEventStreams(httpServer);
          httpServer.closeIdleConnections();
        });
      }
      closeRouteLedgers();
      store.close();
    },
  };

  function stopBackgroundWork(): void {
    stopReconcileSubscription();
    for (const s of multicaSchedulers) s.stop();
    for (const s of inProcessSchedulers) s.stop();
    for (const job of backgroundJobs) job.stop();
    stopPremiumAlerts();
    unsubscribeRouteOutcomes();
    unsubscribeProbeTriggers();
  }
}

/**
 * PANT-829: SIGTERM (container stop/restart) and SIGINT (Ctrl-C) run the
 * graceful shutdown and exit 0, instead of killing the process mid-request.
 * A second signal while shutting down exits immediately.
 */
export function installShutdownHandlers(
  service: Pick<ComposedService, "shutdown">,
  {
    exit = (code) => process.exit(code),
    signals = process,
  }: {
    exit?: (code: number) => void;
    /** Test-only: where signal listeners are attached (default: process). */
    signals?: Pick<NodeJS.EventEmitter, "on" | "off">;
  } = {},
): () => void {
  let shuttingDown = false;
  const onSignal = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      console.warn(`[main] received ${signal} again — exiting immediately.`);
      exit(1);
      return;
    }
    shuttingDown = true;
    console.log(`[main] received ${signal} — shutting down.`);
    service.shutdown().then(
      () => exit(0),
      (err) => {
        console.error("[main] error during shutdown:", err);
        exit(1);
      },
    );
  };
  signals.on("SIGTERM", onSignal);
  signals.on("SIGINT", onSignal);
  return () => {
    signals.off("SIGTERM", onSignal);
    signals.off("SIGINT", onSignal);
  };
}

const isMainModule =
  process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`;

if (isMainModule) {
  // The running process otherwise shows up as a bare "node" in `ps`/`pgrep`,
  // indistinguishable from any other Node process on the host — set the
  // title so operators/monitors can find it by name (e.g. `pgrep heimdall`).
  process.title = "heimdall";
  startArgusSdk();
  installShutdownHandlers(composeService());
  // heimdall#95: installed only after composeService() returned, so a
  // startup failure still crashes the process exactly as before. From here
  // on, a stray rejected promise (one bad request, one failed probe) is
  // logged loudly and contained instead of taking every lane down with it.
  process.on("unhandledRejection", (reason) => {
    console.error("[main] UNHANDLED PROMISE REJECTION — contained, Heimdall keeps running:", reason);
  });
}
