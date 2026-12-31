import { lendingStatus } from "./lending.js";
// PANT-1948: the worker fleet across machines.
//
// A *worker* is one runtime on one machine, bound to a credential lane:
// "the Claude runtime on host-a using claude@demo-work", "the Opencode runtime
// on host-b using grok". Lanes stay the single source of provider health
// (up / down / out_of_credit and the reset time); the fleet adds where the
// work runs, how many tasks fit there, and whether the machine may run any.
//
// A machine with a spin policy (a shared workstation) is switched by Heimdall:
// its guard reports free memory, priority-user CPU and load, and Heimdall
// answers with the level to run at. A machine without a policy (a dedicated
// host) is always on at its declared capacity.
//
// Heimdall decides and reports; it never starts or stops a process itself
// (docs/decisions/DEC-hdl-multica-disable-contract.md). The machine's guard
// and the dispatcher apply the decision.
//
// All state lives in the store's settings table, so the HTTP server, the CLI
// and the MCP server (separate processes over one DB) see the same fleet.

import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import type { LaneRegistry } from "./lane-registry.js";
import type { StateStore } from "./state-store.js";

export const FLEET_STATE_KEY = "fleet.state";
export const FLEET_REGISTERED_KEY = "fleet.registered";

export const FLEET_AGENT_ROLES = ["builder", "reviewer", "other"] as const;
export type FleetAgentRole = (typeof FLEET_AGENT_ROLES)[number];

export interface FleetAgent {
  name: string;
  id?: string;
  role: FleetAgentRole;
  /** Boards (workspace prefixes, e.g. "PANT") the agent works; [] = any. */
  boards: string[];
}

export interface FleetWorker {
  worker_id: string;
  machine: string;
  lane_id: string;
  /**
   * PANT-4768 — lanes that can pay for this worker when lane_id can't, in
   * order. Only for a worker whose CLI asks POST /route (credential_for) for
   * each run: the view then reports the first of these lanes that is up.
   */
  fallback_lanes?: string[];
  /** Substrate runtime id (e.g. the Multica runtime UUID). */
  runtime_id?: string;
  /** Runtime kind label: claude, codex, opencode. */
  runtime?: string;
  /** Account label; defaults to the part of lane_id after "@". */
  account?: string;
  /** Model pinned for this worker; else the routed or lane model. */
  model?: string;
  /** Tasks this worker can run at once. */
  capacity: number;
  agents: FleetAgent[];
}

export interface FleetSpinPolicy {
  /** Most tasks the machine may run at once across its workers. */
  max_level: number;
  /** Levels added per raise; defaults to max_level (plain on/off). */
  step: number;
  /** Seconds between raises once the machine is quiet. */
  step_seconds: number;
  /** Quiet minutes required before the first raise. */
  quiet_minutes: number;
  /** A report older than this no longer counts. */
  report_stale_seconds: number;
  /** Stop at once, even with tasks in flight. */
  stop: { free_mem_pct_below?: number; mem_pressure_at_least?: number };
  /** Take no new work and stop when idle. */
  busy: { free_mem_pct_below?: number; priority_cpu_pct_above?: number; load1_above?: number };
}

export interface FleetMachine {
  machine: string;
  label?: string;
  /** The user whose work always comes first on this machine (display only). */
  priority_user?: string;
  policy?: FleetSpinPolicy;
}

export interface FleetConfig {
  machines: FleetMachine[];
  workers: FleetWorker[];
}

export interface FleetSignals {
  free_mem_pct?: number;
  mem_pressure?: number;
  priority_cpu_pct?: number;
  load1?: number;
  /** The guard's own "something else needs this machine" flag. */
  busy?: boolean;
  busy_reason?: string;
}

export interface FleetWorkerReport {
  running?: number;
  online?: boolean;
}

export interface FleetReport {
  signals: FleetSignals;
  workers: Record<string, FleetWorkerReport>;
  reporter?: string;
}

export type FleetAction = "run" | "wait" | "drain" | "stop";

interface MachineState {
  level: number;
  quiet_since: string | null;
  last_raise_at: string | null;
  action: FleetAction;
  reason: string;
  override: "off" | null;
  override_reason: string | null;
  report: FleetReport | null;
  reported_at: string | null;
}

interface FleetState {
  machines: Record<string, MachineState>;
  workers: Record<string, { override: "off" | null; reason: string | null }>;
  runtimes: { online: Record<string, boolean>; observed_at: string } | null;
}

/** The lane facts the fleet needs; a subset of GET /lanes. */
export interface FleetLaneInfo {
  lending?: ReturnType<typeof lendingStatus>;
  multica_runtime_id?: string;
  lane_id: string;
  provider: string;
  status: string;
  effective_enabled: boolean;
  reset_at: string | null;
  manual_reset_at?: string | null;
  manual_override?: string | null;
  model?: string;
  reason?: string | null;
}

export interface FleetWorkerView {
  worker_id: string;
  machine: string;
  lane_id: string;
  provider: string | null;
  account: string;
  runtime: string | null;
  runtime_id: string | null;
  model: string | null;
  /** The lane's health: up, down, out_of_credit, degraded, or unregistered. */
  status: string;
  /** When the lane is expected back (operator-set or sensed); null if unknown. */
  reset_at: string | null;
  capacity: number;
  /** Tasks Heimdall allows on this worker right now. */
  cap: number;
  /** Tasks last reported running; null when no fresh report covers it. */
  running: number | null;
  free: number;
  online: boolean | null;
  available: boolean;
  /** Why it is not available; null when it is. */
  reason: string | null;
  /**
   * True when the worker is healthy and only has no room right now (its
   * machine's level, or it is full): give it no new work, leave its work in
   * place. False when the worker itself is out (lane, switch, runtime).
   */
  hold: boolean;
  override: "off" | null;
  agents: FleetAgent[];
  /** Present when the worker has fallback_lanes: one failed run says nothing about the next one's lane. */
  per_run_lane?: true;
}

export interface FleetMachineView {
  machine: string;
  label: string | null;
  priority_user: string | null;
  /** True when Heimdall switches this machine from guard reports. */
  managed: boolean;
  level: number;
  max_level: number;
  action: FleetAction;
  reason: string;
  override: "off" | null;
  override_reason: string | null;
  reported_at: string | null;
  report_stale: boolean;
  signals: FleetSignals | null;
  running: number | null;
  workers: FleetWorkerView[];
}

export interface FleetView {
  generated_at: string;
  configured: boolean;
  config_errors: string[];
  machines: FleetMachineView[];
}

export interface FleetDecision {
  machine: string;
  decided_at: string;
  level: number;
  max_level: number;
  action: FleetAction;
  reason: string;
  workers: Array<{ worker_id: string; enabled: boolean; cap: number; reason: string | null }>;
}

export interface FleetCandidate {
  worker_id: string;
  machine: string;
  lane_id: string;
  provider: string | null;
  account: string;
  runtime: string | null;
  runtime_id: string | null;
  model: string | null;
  free: number;
  cap: number;
  running: number | null;
  agents: FleetAgent[];
  /** Each run asks Heimdall which lane pays, so callers must not hold this worker for an earlier run's limit. */
  per_run_lane?: true;
}

export interface FleetAvailability {
  generated_at: string;
  configured: boolean;
  board: string | null;
  role: FleetAgentRole | null;
  /** Heimdall's pick: the first candidate, or null when nothing has room. */
  pick: FleetCandidate | null;
  candidates: FleetCandidate[];
  /** Agents that must get no new work now, with the reason. */
  unavailable_agents: Array<{ name: string; role: FleetAgentRole; worker_id: string; reason: string; hold: boolean; per_run_lane?: true }>;
}

const POLICY_DEFAULTS = { step_seconds: 60, quiet_minutes: 5, report_stale_seconds: 180 };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function optionalThreshold(source: Record<string, unknown>, key: string, where: string, errors: string[]): number | undefined {
  const value = source[key];
  if (value === undefined || value === null) return undefined;
  if (!finiteNumber(value) || value < 0) {
    errors.push(`${where}.${key} must be a number >= 0`);
    return undefined;
  }
  return value;
}

function parsePolicy(raw: unknown, where: string, errors: string[]): FleetSpinPolicy | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) {
    errors.push(`${where} must be an object`);
    return undefined;
  }
  if (!Number.isInteger(raw.max_level) || (raw.max_level as number) < 1) {
    errors.push(`${where}.max_level must be an integer >= 1`);
    return undefined;
  }
  const max_level = raw.max_level as number;
  const positive = (key: "step" | "step_seconds" | "quiet_minutes" | "report_stale_seconds", fallback: number, min: number): number => {
    const value = raw[key];
    if (value === undefined || value === null) return fallback;
    if (!finiteNumber(value) || value < min) {
      errors.push(`${where}.${key} must be a number >= ${min}; using ${fallback}`);
      return fallback;
    }
    return value;
  };
  const stopRaw = isRecord(raw.stop) ? raw.stop : {};
  const busyRaw = isRecord(raw.busy) ? raw.busy : {};
  return {
    max_level,
    step: Math.min(max_level, Math.floor(positive("step", max_level, 1))),
    step_seconds: positive("step_seconds", POLICY_DEFAULTS.step_seconds, 0),
    quiet_minutes: positive("quiet_minutes", POLICY_DEFAULTS.quiet_minutes, 0),
    report_stale_seconds: positive("report_stale_seconds", POLICY_DEFAULTS.report_stale_seconds, 1),
    stop: {
      free_mem_pct_below: optionalThreshold(stopRaw, "free_mem_pct_below", `${where}.stop`, errors),
      mem_pressure_at_least: optionalThreshold(stopRaw, "mem_pressure_at_least", `${where}.stop`, errors),
    },
    busy: {
      free_mem_pct_below: optionalThreshold(busyRaw, "free_mem_pct_below", `${where}.busy`, errors),
      priority_cpu_pct_above: optionalThreshold(busyRaw, "priority_cpu_pct_above", `${where}.busy`, errors),
      load1_above: optionalThreshold(busyRaw, "load1_above", `${where}.busy`, errors),
    },
  };
}

function parseAgents(raw: unknown, where: string, errors: string[]): FleetAgent[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    errors.push(`${where} must be an array`);
    return [];
  }
  const agents: FleetAgent[] = [];
  for (const [index, entry] of raw.entries()) {
    const value = typeof entry === "string" ? { name: entry } : entry;
    if (!isRecord(value) || !nonEmptyString(value.name)) {
      errors.push(`${where}[${index}] needs a name`);
      continue;
    }
    const role = value.role === undefined ? "builder" : value.role;
    if (!FLEET_AGENT_ROLES.includes(role as FleetAgentRole)) {
      errors.push(`${where}[${index}].role must be one of ${FLEET_AGENT_ROLES.join(", ")}`);
      continue;
    }
    const boards = Array.isArray(value.boards) ? value.boards.filter(nonEmptyString).map((board) => board.toUpperCase()) : [];
    agents.push({ name: value.name, ...(nonEmptyString(value.id) ? { id: value.id } : {}), role: role as FleetAgentRole, boards });
  }
  return agents;
}

/** Why a lane can't take this worker's runs now; null when it can. */
function laneBlock(worker: FleetWorker, laneId: string, lane: FleetLaneInfo | undefined): string | null {
  if (!lane) return `lane ${laneId} is not registered in Heimdall`;
  if (lane.lending?.role === "personal" && (!lane.lending.lending || !worker.runtime_id || worker.runtime_id !== lane.multica_runtime_id)) {
    return lane.lending.lending ? "personal runtime mismatch" : lane.lending.reason;
  }
  if (lane.effective_enabled) return null;
  return lane.manual_override === "disabled"
    ? `lane ${lane.lane_id} is disabled by the operator`
    : `lane ${lane.lane_id} is ${lane.status}${lane.reason ? `: ${lane.reason}` : ""}`;
}

/** The first of the worker's lanes that can take work; its own lane, with every reason, when none can. */
function payingLane(worker: FleetWorker, lanes: readonly FleetLaneInfo[]): { laneId: string; lane: FleetLaneInfo | undefined; blocked: string | null } {
  const tried = [worker.lane_id, ...(worker.fallback_lanes ?? [])].map((laneId) => {
    const lane = lanes.find((known) => known.lane_id === laneId);
    return { laneId, lane, blocked: laneBlock(worker, laneId, lane) };
  });
  return tried.find((entry) => entry.blocked === null) ?? { ...tried[0]!, blocked: tried.map((entry) => entry.blocked).join("; ") };
}

/** Parses one worker; returns null (with errors) when it cannot be used. */
export function parseFleetWorker(raw: unknown, where: string, errors: string[]): FleetWorker | null {
  if (!isRecord(raw)) {
    errors.push(`${where} must be an object`);
    return null;
  }
  const missing = (["worker_id", "machine", "lane_id"] as const).filter((key) => !nonEmptyString(raw[key]));
  if (missing.length > 0) {
    errors.push(`${where} needs ${missing.join(", ")}`);
    return null;
  }
  if (!Number.isInteger(raw.capacity) || (raw.capacity as number) < 0) {
    errors.push(`${where}.capacity must be an integer >= 0`);
    return null;
  }
  const fallback = raw.fallback_lanes;
  if (fallback !== undefined && fallback !== null && !(Array.isArray(fallback) && fallback.every(nonEmptyString))) {
    errors.push(`${where}.fallback_lanes must be a list of lane ids`);
    return null;
  }
  return {
    worker_id: raw.worker_id as string,
    machine: raw.machine as string,
    lane_id: raw.lane_id as string,
    ...(Array.isArray(fallback) && fallback.length > 0 ? { fallback_lanes: fallback as string[] } : {}),
    ...(nonEmptyString(raw.runtime_id) ? { runtime_id: raw.runtime_id } : {}),
    ...(nonEmptyString(raw.runtime) ? { runtime: raw.runtime } : {}),
    ...(nonEmptyString(raw.account) ? { account: raw.account } : {}),
    ...(nonEmptyString(raw.model) ? { model: raw.model } : {}),
    capacity: raw.capacity as number,
    agents: parseAgents(raw.agents, `${where}.agents`, errors),
  };
}

export function parseFleetMachine(raw: unknown, where: string, errors: string[]): FleetMachine | null {
  if (!isRecord(raw) || !nonEmptyString(raw.machine)) {
    errors.push(`${where} needs a machine name`);
    return null;
  }
  const policy = parsePolicy(raw.policy, `${where}.policy`, errors);
  // A policy that was declared but is unusable must not silently turn a
  // shared machine into an always-on one.
  if (raw.policy !== undefined && raw.policy !== null && !policy) return null;
  return {
    machine: raw.machine,
    ...(nonEmptyString(raw.label) ? { label: raw.label } : {}),
    ...(nonEmptyString(raw.priority_user) ? { priority_user: raw.priority_user } : {}),
    ...(policy ? { policy } : {}),
  };
}

/**
 * Parses a fleet document: `{ machines: [...], workers: [...] }`. Entries
 * that cannot be used are dropped and named in `errors`; a worker on a
 * machine whose declaration was dropped is dropped with it, so a broken spin
 * policy never leaves that machine's workers always on.
 */
export function parseFleetConfig(raw: unknown): { config: FleetConfig; errors: string[] } {
  const errors: string[] = [];
  const config: FleetConfig = { machines: [], workers: [] };
  if (raw === undefined || raw === null) return { config, errors };
  if (!isRecord(raw)) return { config, errors: ["fleet config must be an object with machines and workers"] };
  const rejectedMachines = new Set<string>();
  for (const [index, entry] of (Array.isArray(raw.machines) ? raw.machines : []).entries()) {
    const machine = parseFleetMachine(entry, `machines[${index}]`, errors);
    if (!machine) {
      if (isRecord(entry) && nonEmptyString(entry.machine)) rejectedMachines.add(entry.machine);
      continue;
    }
    if (config.machines.some((known) => known.machine === machine.machine)) {
      errors.push(`machines[${index}] repeats machine ${machine.machine}`);
      continue;
    }
    config.machines.push(machine);
  }
  for (const [index, entry] of (Array.isArray(raw.workers) ? raw.workers : []).entries()) {
    const worker = parseFleetWorker(entry, `workers[${index}]`, errors);
    if (!worker) continue;
    if (rejectedMachines.has(worker.machine)) {
      errors.push(`workers[${index}] dropped: machine ${worker.machine} has an invalid declaration`);
      continue;
    }
    if (config.workers.some((known) => known.worker_id === worker.worker_id)) {
      errors.push(`workers[${index}] repeats worker_id ${worker.worker_id}`);
      continue;
    }
    config.workers.push(worker);
  }
  return { config, errors };
}

/**
 * Loads the declared fleet from HEIMDALL_FLEET_FILE (YAML or JSON) and
 * HEIMDALL_FLEET_JSON; an entry in the JSON variable replaces the file's
 * entry with the same id. A file or value that cannot be read is reported in
 * `errors` and skipped: a broken fleet document must not stop lane sensing.
 */
export function loadFleetConfig(env: NodeJS.ProcessEnv = process.env): { config: FleetConfig; errors: string[] } {
  const errors: string[] = [];
  const merged: FleetConfig = { machines: [], workers: [] };
  const sources: Array<[string, () => unknown]> = [];
  if (env.HEIMDALL_FLEET_FILE) sources.push(["HEIMDALL_FLEET_FILE", () => parseYaml(readFileSync(env.HEIMDALL_FLEET_FILE!, "utf8"))]);
  if (env.HEIMDALL_FLEET_JSON) sources.push(["HEIMDALL_FLEET_JSON", () => JSON.parse(env.HEIMDALL_FLEET_JSON!)]);
  for (const [name, read] of sources) {
    let raw: unknown;
    try {
      raw = read();
    } catch (error) {
      errors.push(`${name} could not be read: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const parsed = parseFleetConfig(raw);
    errors.push(...parsed.errors.map((message) => `${name}: ${message}`));
    mergeConfig(merged, parsed.config);
  }
  return { config: merged, errors };
}

function mergeConfig(target: FleetConfig, source: FleetConfig): void {
  for (const machine of source.machines) {
    const index = target.machines.findIndex((known) => known.machine === machine.machine);
    if (index < 0) target.machines.push(machine);
    else target.machines[index] = machine;
  }
  for (const worker of source.workers) {
    const index = target.workers.findIndex((known) => known.worker_id === worker.worker_id);
    if (index < 0) target.workers.push(worker);
    else target.workers[index] = worker;
  }
}

function parseSignals(raw: unknown): FleetSignals {
  const signals: FleetSignals = {};
  if (!isRecord(raw)) return signals;
  // flayr_cpu_pct is the name the host-b guard has always used for the
  // priority user's CPU.
  const cpu = raw.priority_cpu_pct ?? raw.flayr_cpu_pct;
  if (finiteNumber(raw.free_mem_pct)) signals.free_mem_pct = raw.free_mem_pct;
  if (finiteNumber(raw.mem_pressure)) signals.mem_pressure = raw.mem_pressure;
  if (finiteNumber(cpu)) signals.priority_cpu_pct = cpu;
  if (finiteNumber(raw.load1)) signals.load1 = raw.load1;
  if (typeof raw.busy === "boolean") signals.busy = raw.busy;
  if (nonEmptyString(raw.busy_reason)) signals.busy_reason = raw.busy_reason.slice(0, 200);
  return signals;
}

/** Normalizes a machine report body. Unknown fields are ignored. */
export function parseFleetReport(raw: unknown): FleetReport {
  const body = isRecord(raw) ? raw : {};
  const workers: Record<string, FleetWorkerReport> = {};
  if (isRecord(body.workers)) {
    for (const [workerId, value] of Object.entries(body.workers)) {
      const entry: FleetWorkerReport = {};
      if (finiteNumber(value)) entry.running = Math.max(0, Math.floor(value));
      else if (isRecord(value)) {
        if (finiteNumber(value.running)) entry.running = Math.max(0, Math.floor(value.running));
        if (typeof value.online === "boolean") entry.online = value.online;
      }
      workers[workerId] = entry;
    }
  }
  return {
    signals: parseSignals(body.signals),
    workers,
    ...(nonEmptyString(body.reporter) ? { reporter: body.reporter.slice(0, 120) } : {}),
  };
}

function emptyMachineState(): MachineState {
  return { level: 0, quiet_since: null, last_raise_at: null, action: "wait", reason: "no report yet", override: null, override_reason: null, report: null, reported_at: null };
}

function seconds(from: string, to: Date): number {
  return (to.getTime() - Date.parse(from)) / 1000;
}

/**
 * The spin decision for a policy machine from one fresh report. Pure: takes
 * the previous level / quiet clock and returns the next.
 *
 * Order matters: stop beats busy beats quiet, and a signal the policy needs
 * but the report lacks counts as busy, so a guard that cannot measure the
 * priority user's load never gets Pantheon work.
 */
export function decideLevel(
  policy: FleetSpinPolicy,
  previous: Pick<MachineState, "level" | "quiet_since" | "last_raise_at">,
  signals: FleetSignals,
  now: Date,
): Pick<MachineState, "level" | "quiet_since" | "last_raise_at" | "action" | "reason"> {
  const down = (action: FleetAction, reason: string) => ({ level: 0, quiet_since: null, last_raise_at: null, action, reason });
  const { stop, busy } = policy;

  if (stop.mem_pressure_at_least !== undefined && signals.mem_pressure !== undefined && signals.mem_pressure >= stop.mem_pressure_at_least) {
    return down("stop", `memory pressure ${signals.mem_pressure} (stop at ${stop.mem_pressure_at_least})`);
  }
  if (stop.free_mem_pct_below !== undefined && signals.free_mem_pct !== undefined && signals.free_mem_pct < stop.free_mem_pct_below) {
    return down("stop", `free memory ${signals.free_mem_pct}% (stop under ${stop.free_mem_pct_below}%)`);
  }

  const needed: Array<[keyof FleetSignals, boolean]> = [
    ["free_mem_pct", stop.free_mem_pct_below !== undefined || busy.free_mem_pct_below !== undefined],
    ["mem_pressure", stop.mem_pressure_at_least !== undefined],
    ["priority_cpu_pct", busy.priority_cpu_pct_above !== undefined],
    ["load1", busy.load1_above !== undefined],
  ];
  const missing = needed.filter(([key, required]) => required && signals[key] === undefined).map(([key]) => key);
  if (missing.length > 0) return down("drain", `report is missing ${missing.join(", ")}`);

  if (signals.busy === true) return down("drain", signals.busy_reason ?? "guard reports the machine busy");
  if (busy.free_mem_pct_below !== undefined && signals.free_mem_pct! < busy.free_mem_pct_below) {
    return down("drain", `free memory ${signals.free_mem_pct}% (busy under ${busy.free_mem_pct_below}%)`);
  }
  if (busy.priority_cpu_pct_above !== undefined && signals.priority_cpu_pct! > busy.priority_cpu_pct_above) {
    return down("drain", `priority user CPU ${signals.priority_cpu_pct}% (busy over ${busy.priority_cpu_pct_above}%)`);
  }
  if (busy.load1_above !== undefined && signals.load1! > busy.load1_above) {
    return down("drain", `load ${signals.load1} (busy over ${busy.load1_above})`);
  }

  const quiet_since = previous.quiet_since ?? now.toISOString();
  const quietSeconds = seconds(quiet_since, now);
  let level = Math.min(previous.level, policy.max_level);
  let last_raise_at = previous.last_raise_at;
  if (quietSeconds >= policy.quiet_minutes * 60 && level < policy.max_level
      && (last_raise_at === null || seconds(last_raise_at, now) >= policy.step_seconds)) {
    level = Math.min(policy.max_level, level + policy.step);
    last_raise_at = now.toISOString();
  }
  if (level > 0) return { level, quiet_since, last_raise_at, action: "run", reason: `quiet for ${Math.floor(quietSeconds / 60)} min` };
  return { level, quiet_since, last_raise_at, action: "wait", reason: `quiet for ${Math.floor(quietSeconds / 60)} of ${policy.quiet_minutes} min` };
}

export class Fleet {
  private readonly declared: FleetConfig;
  private readonly declaredErrors: string[];

  constructor(private readonly store: StateStore, declared: { config: FleetConfig; errors: string[] } = loadFleetConfig()) {
    this.declared = declared.config;
    this.declaredErrors = declared.errors;
  }

  /** Declared (env / file) entries win over API-registered ones with the same id. */
  config(): FleetConfig {
    const merged: FleetConfig = { machines: [], workers: [] };
    mergeConfig(merged, this.registered());
    mergeConfig(merged, this.declared);
    // A worker may name a machine nobody declared: it is an always-on host.
    for (const worker of merged.workers) {
      if (!merged.machines.some((machine) => machine.machine === worker.machine)) merged.machines.push({ machine: worker.machine });
    }
    return merged;
  }

  configErrors(): string[] {
    return [...this.declaredErrors];
  }

  private registered(): FleetConfig {
    const raw = this.store.getSetting(FLEET_REGISTERED_KEY);
    if (!raw) return { machines: [], workers: [] };
    try {
      return parseFleetConfig(JSON.parse(raw)).config;
    } catch {
      return { machines: [], workers: [] };
    }
  }

  private saveRegistered(config: FleetConfig): void {
    this.store.setSetting(FLEET_REGISTERED_KEY, JSON.stringify(config));
  }

  /** Registers or replaces a worker at runtime; persisted, no restart needed. */
  registerWorker(raw: unknown): { ok: true; worker: FleetWorker; shadowed: boolean } | { ok: false; errors: string[] } {
    const errors: string[] = [];
    const worker = parseFleetWorker(raw, "worker", errors);
    if (!worker) return { ok: false, errors };
    const registered = this.registered();
    mergeConfig(registered, { machines: [], workers: [worker] });
    this.saveRegistered(registered);
    return { ok: true, worker, shadowed: this.declared.workers.some((known) => known.worker_id === worker.worker_id) };
  }

  removeWorker(workerId: string): "removed" | "declared" | "unknown" {
    const registered = this.registered();
    const remaining = registered.workers.filter((worker) => worker.worker_id !== workerId);
    if (remaining.length !== registered.workers.length) {
      this.saveRegistered({ ...registered, workers: remaining });
      return "removed";
    }
    return this.declared.workers.some((worker) => worker.worker_id === workerId) ? "declared" : "unknown";
  }

  registerMachine(raw: unknown): { ok: true; machine: FleetMachine; shadowed: boolean } | { ok: false; errors: string[] } {
    const errors: string[] = [];
    const machine = parseFleetMachine(raw, "machine", errors);
    if (!machine) return { ok: false, errors };
    const registered = this.registered();
    mergeConfig(registered, { machines: [machine], workers: [] });
    this.saveRegistered(registered);
    return { ok: true, machine, shadowed: this.declared.machines.some((known) => known.machine === machine.machine) };
  }

  private loadState(): FleetState {
    const empty: FleetState = { machines: {}, workers: {}, runtimes: null };
    const raw = this.store.getSetting(FLEET_STATE_KEY);
    if (!raw) return empty;
    try {
      const parsed = JSON.parse(raw) as Partial<FleetState>;
      return {
        machines: isRecord(parsed.machines) ? (parsed.machines as FleetState["machines"]) : {},
        workers: isRecord(parsed.workers) ? (parsed.workers as FleetState["workers"]) : {},
        runtimes: isRecord(parsed.runtimes) ? (parsed.runtimes as FleetState["runtimes"]) : null,
      };
    } catch {
      return empty;
    }
  }

  private saveState(state: FleetState): void {
    this.store.setSetting(FLEET_STATE_KEY, JSON.stringify(state));
  }

  hasMachine(machine: string): boolean {
    return this.config().machines.some((known) => known.machine === machine);
  }

  hasWorker(workerId: string): boolean {
    return this.config().workers.some((known) => known.worker_id === workerId);
  }

  /** True when any worker names a substrate runtime Heimdall should watch. */
  watchesRuntimes(): boolean {
    return this.config().workers.some((worker) => worker.runtime_id !== undefined);
  }

  /** Records which substrate runtimes are online (from the Pantheon snapshot). */
  noteRuntimes(online: Record<string, boolean>, now: Date = new Date()): void {
    const state = this.loadState();
    state.runtimes = { online: { ...online }, observed_at: now.toISOString() };
    this.saveState(state);
  }

  /** Operator switch for a whole machine: "off" holds it at level 0. */
  setMachineOverride(machine: string, value: "off" | "auto", reason: string | null = null): boolean {
    if (!this.hasMachine(machine)) return false;
    const state = this.loadState();
    const current = state.machines[machine] ?? emptyMachineState();
    state.machines[machine] = { ...current, override: value === "off" ? "off" : null, override_reason: value === "off" ? reason : null };
    this.saveState(state);
    return true;
  }

  /** Operator switch for one worker: "off" gives it no work. */
  setWorkerOverride(workerId: string, value: "off" | "auto", reason: string | null = null): boolean {
    if (!this.hasWorker(workerId)) return false;
    const state = this.loadState();
    if (value === "off") state.workers[workerId] = { override: "off", reason };
    else delete state.workers[workerId];
    this.saveState(state);
    return true;
  }

  /**
   * Takes a machine's report and returns Heimdall's decision for it. For a
   * policy machine the report drives the level; for any machine it carries
   * the per-worker running counts shown in the fleet view.
   */
  report(machineName: string, raw: unknown, lanes: readonly FleetLaneInfo[], now: Date = new Date()): FleetDecision | null {
    const config = this.config();
    const machine = config.machines.find((known) => known.machine === machineName);
    if (!machine) return null;
    const parsed = parseFleetReport(raw);
    const state = this.loadState();
    const previous = state.machines[machineName] ?? emptyMachineState();
    // Two reporters can cover one machine: its guard (signals, every minute)
    // and a dispatcher that knows what each worker is running. Worker entries
    // merge field by field, so neither wipes what the other said.
    const workers: Record<string, FleetWorkerReport> = { ...(previous.report?.workers ?? {}) };
    for (const [workerId, entry] of Object.entries(parsed.workers)) workers[workerId] = { ...workers[workerId], ...entry };
    // On a machine Heimdall switches, a report without signals only carries
    // counts: it is not the guard's word, so it neither moves the level nor
    // makes the guard's last report look fresh.
    const countsOnly = Boolean(machine.policy) && !(isRecord(raw) && isRecord(raw.signals));
    const report: FleetReport = countsOnly
      ? { ...(previous.report ?? { signals: {} }), workers }
      : { ...parsed, workers };
    const next: MachineState = { ...previous, report, reported_at: countsOnly ? previous.reported_at : now.toISOString() };
    if (machine.policy && !countsOnly) Object.assign(next, decideLevel(machine.policy, previous, report.signals, now));
    state.machines[machineName] = next;
    this.saveState(state);
    const view = this.machineView(machine, config, state, lanes, now);
    return {
      machine: machineName,
      decided_at: now.toISOString(),
      level: view.level,
      max_level: view.max_level,
      action: view.action,
      reason: view.reason,
      workers: view.workers.map((worker) => ({ worker_id: worker.worker_id, enabled: worker.cap > 0, cap: worker.cap, reason: worker.cap > 0 ? null : worker.reason })),
    };
  }

  view(lanes: readonly FleetLaneInfo[], now: Date = new Date()): FleetView {
    const config = this.config();
    const state = this.loadState();
    return {
      generated_at: now.toISOString(),
      configured: config.workers.length > 0,
      config_errors: this.configErrors(),
      machines: config.machines.map((machine) => this.machineView(machine, config, state, lanes, now)),
    };
  }

  private machineView(machine: FleetMachine, config: FleetConfig, state: FleetState, lanes: readonly FleetLaneInfo[], now: Date): FleetMachineView {
    const workers = config.workers.filter((worker) => worker.machine === machine.machine);
    const saved = state.machines[machine.machine] ?? emptyMachineState();
    const policy = machine.policy;
    const staleAfter = policy?.report_stale_seconds ?? POLICY_DEFAULTS.report_stale_seconds;
    const reportFresh = saved.reported_at !== null && seconds(saved.reported_at, now) <= staleAfter;
    const totalCapacity = workers.reduce((sum, worker) => sum + worker.capacity, 0);

    let level: number;
    let action: FleetAction;
    let reason: string;
    if (saved.override === "off") {
      level = 0;
      action = "drain";
      reason = saved.override_reason ? `switched off in Heimdall: ${saved.override_reason}` : "switched off in Heimdall";
    } else if (!policy) {
      level = totalCapacity;
      action = "run";
      reason = "always on";
    } else if (!reportFresh) {
      // No fresh word from the guard: Heimdall cannot see the priority
      // user's load, so the machine gets nothing new.
      level = 0;
      action = "drain";
      reason = saved.reported_at === null
        ? "no report from the machine guard yet"
        : `last guard report is ${Math.floor(seconds(saved.reported_at, now) / 60)} min old`;
    } else {
      level = Math.min(saved.level, policy.max_level);
      action = saved.action;
      reason = saved.reason;
    }

    const runtimes = state.runtimes && seconds(state.runtimes.observed_at, now) <= POLICY_DEFAULTS.report_stale_seconds ? state.runtimes.online : null;
    let remaining = level;
    const workerViews = workers.map((worker): FleetWorkerView => {
      const { laneId, lane, blocked: laneBlocked } = payingLane(worker, lanes);
      const override = state.workers[worker.worker_id]?.override ?? null;
      const reported = reportFresh ? saved.report?.workers[worker.worker_id] : undefined;
      const running = reported?.running ?? null;
      let online: boolean | null = reported?.online ?? null;
      // Core's snapshot may cover only one workspace. An absent ID is no
      // observation, not evidence that another workspace's runtime is offline.
      if (online === null && runtimes && worker.runtime_id && Object.hasOwn(runtimes, worker.runtime_id)) {
        online = runtimes[worker.runtime_id];
      }

      let blocked: string | null = null;
      if (override === "off") {
        const why = state.workers[worker.worker_id]?.reason;
        blocked = why ? `worker switched off in Heimdall: ${why}` : "worker switched off in Heimdall";
      } else blocked = laneBlocked;

      // The machine's level goes to its workers in declared order; a worker
      // whose lane is out passes its share on to the next one.
      const cap = blocked ? 0 : Math.min(worker.capacity, remaining);
      remaining -= cap;
      const free = Math.max(0, cap - (running ?? 0));
      let unavailable = blocked;
      let hold = false;
      if (!unavailable && cap === 0) {
        unavailable = level === 0 ? `machine ${machine.machine}: ${reason}` : worker.capacity === 0 ? "capacity is 0" : `machine ${machine.machine} level ${level} is used by earlier workers`;
        hold = worker.capacity > 0;
      }
      if (!unavailable && online === false) unavailable = "runtime is offline";
      if (!unavailable && free === 0) {
        unavailable = `full (${running}/${cap})`;
        hold = true;
      }

      return {
        worker_id: worker.worker_id,
        machine: worker.machine,
        lane_id: laneId,
        provider: lane?.provider ?? null,
        account: (laneId === worker.lane_id ? worker.account : undefined) ?? (laneId.includes("@") ? laneId.slice(laneId.indexOf("@") + 1) : laneId),
        runtime: worker.runtime ?? null,
        runtime_id: worker.runtime_id ?? null,
        model: worker.model ?? lane?.model ?? null,
        status: lane?.status ?? "unregistered",
        reset_at: lane ? (lane.manual_reset_at ?? lane.reset_at ?? null) : null,
        capacity: worker.capacity,
        cap,
        running,
        free,
        online,
        available: unavailable === null,
        reason: unavailable,
        hold,
        override,
        agents: worker.agents,
        ...(worker.fallback_lanes ? { per_run_lane: true as const } : {}),
      };
    });

    const runningCounts = workerViews.map((worker) => worker.running).filter((value): value is number => value !== null);
    return {
      machine: machine.machine,
      label: machine.label ?? null,
      priority_user: machine.priority_user ?? null,
      managed: policy !== undefined,
      level,
      max_level: policy ? policy.max_level : totalCapacity,
      action,
      reason,
      override: saved.override,
      override_reason: saved.override_reason,
      reported_at: saved.reported_at,
      report_stale: saved.reported_at !== null && !reportFresh,
      signals: reportFresh ? (saved.report?.signals ?? null) : null,
      running: runningCounts.length > 0 ? runningCounts.reduce((sum, value) => sum + value, 0) : null,
      workers: workerViews,
    };
  }

  /**
   * Workers with room right now, best first. `laneRank` is the routing
   * order of lanes for the task (best first) and `laneModels` the model the
   * router chose per lane; both come from the route selector, so the
   * provider and model follow Heimdall's routing rather than a static list.
   */
  available(
    lanes: readonly FleetLaneInfo[],
    options: { board?: string | null; role?: FleetAgentRole | null; laneRank?: readonly string[]; laneModels?: ReadonlyMap<string, string>; now?: Date } = {},
  ): FleetAvailability {
    const now = options.now ?? new Date();
    const board = options.board ? options.board.toUpperCase() : null;
    const role = options.role ?? null;
    const view = this.view(lanes, now);
    const pins = new Map(this.config().workers.filter((worker) => worker.model).map((worker) => [worker.worker_id, worker.model!]));
    const matches = (agent: FleetAgent) => (role === null || agent.role === role) && (board === null || agent.boards.length === 0 || agent.boards.includes(board));
    const rank = options.laneRank ?? [];
    const rankOf = (laneId: string) => {
      const index = rank.indexOf(laneId);
      return index < 0 ? rank.length : index;
    };

    const candidates: Array<FleetCandidate & { order: number }> = [];
    const unavailable_agents: FleetAvailability["unavailable_agents"] = [];
    let order = 0;
    for (const machine of view.machines) {
      for (const worker of machine.workers) {
        order += 1;
        const agents = worker.agents.filter(matches);
        if (agents.length === 0) continue;
        if (!worker.available) {
          for (const agent of agents) unavailable_agents.push({ name: agent.name, role: agent.role, worker_id: worker.worker_id, reason: worker.reason ?? "unavailable", hold: worker.hold, ...(worker.per_run_lane ? { per_run_lane: true as const } : {}) });
          continue;
        }
        candidates.push({
          worker_id: worker.worker_id,
          machine: worker.machine,
          lane_id: worker.lane_id,
          provider: worker.provider,
          account: worker.account,
          runtime: worker.runtime,
          runtime_id: worker.runtime_id,
          // A worker's own pin wins; else the router's model for the lane.
          model: pins.get(worker.worker_id) ?? options.laneModels?.get(worker.lane_id) ?? worker.model,
          free: worker.free,
          cap: worker.cap,
          running: worker.running,
          agents,
          ...(worker.per_run_lane ? { per_run_lane: true as const } : {}),
          order,
        });
      }
    }
    candidates.sort((a, b) => rankOf(a.lane_id) - rankOf(b.lane_id) || a.order - b.order);
    const ordered = candidates.map(({ order: _order, ...candidate }) => candidate);
    return { generated_at: view.generated_at, configured: view.configured, board, role, pick: ordered[0] ?? null, candidates: ordered, unavailable_agents };
  }
}

/**
 * The lane facts the fleet needs, read straight from the registry and store,
 * for callers (status view, CLI, MCP) that do not go through GET /lanes.
 * effective_enabled follows the same rule as GET /lanes.
 */
export function getFleetLanes(registry: LaneRegistry, store: StateStore, now = new Date()): FleetLaneInfo[] {
  return registry.list().map((lane) => {
    const status = store.getCurrentStatus(lane.lane_id);
    const override = store.getManualOverride(lane.lane_id);
    const value = status?.status ?? "down";
    const lending = lendingStatus(store, lane, now);
    return {
      lane_id: lane.lane_id,
      provider: lane.provider,
      status: value,
      ...(lending ? { lending, multica_runtime_id: lane.multica_runtime_id } : {}),
      effective_enabled: (lending?.role !== "personal" || lending.lending) && (lane.source === "multica" || lane.credential != null) && (override === "enabled" || (override === null && value === "up")),
      reset_at: status?.reset_at ?? null,
      manual_reset_at: store.getManualResetAt(lane.lane_id),
      manual_override: override,
      model: lane.model,
      reason: status?.reason ?? null,
    };
  });
}

/** Plain-text fleet table for `heimdall status` / `heimdall fleet`. */
export function renderFleetText(view: FleetView): string {
  const lines: string[] = ["FLEET"];
  if (!view.configured) {
    lines.push("  no workers registered");
    return lines.join("\n");
  }
  for (const error of view.config_errors) lines.push(`  ! config: ${error}`);
  for (const machine of view.machines) {
    const running = machine.running === null ? "?" : String(machine.running);
    const head = machine.managed
      ? `level ${machine.level}/${machine.max_level}, ${machine.action}: ${machine.reason}`
      : machine.override === "off" ? machine.reason : `always on, capacity ${machine.max_level}`;
    lines.push(`  ${machine.machine}${machine.label ? ` (${machine.label})` : ""}: running ${running}, ${head}`);
    for (const worker of machine.workers) {
      const count = `${worker.running === null ? "?" : worker.running}/${worker.cap}`;
      const reset = worker.reset_at ? `, resets ${worker.reset_at}` : "";
      const state = worker.available ? "available" : `unavailable: ${worker.reason}`;
      lines.push(`    ${worker.worker_id}: ${worker.lane_id} (${worker.provider ?? "?"}${worker.model ? `, ${worker.model}` : ""}) ${worker.status}${reset}, running ${count} of ${worker.capacity}, ${state}`);
    }
  }
  return lines.join("\n");
}
