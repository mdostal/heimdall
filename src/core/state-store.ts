// SQLite state storage — see .pHive/planning/architecture.md "Data Model".
// Uses Node's built-in node:sqlite (experimental as of Node 22.9 — requires
// the --experimental-sqlite flag, wired into package.json's dev/test scripts).
//
// "Current status = latest row per lane_id in lane_status_history" —
// getCurrentStatus's "no row yet" fallback (down/unconfigured) is what a
// lane reports until its first real status is recorded by the signal
// pipeline (lane-pipeline.ts, lhs-03f).

import { mkdirSync } from "node:fs";
import { homedir as osHomedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Tier } from "./routing/class-policy.js";
import type { LaneCostTier, LaneDeclaration } from "./lane-registry.js";
import { LaneEvents, type LaneStatusChangeCause } from "./lane-events.js";
import { effectiveLimit, type LaneLimit, type LimitObservation, type LimitSource } from "./limits.js";
import type { ErrorCode, LaneStatus, LaneStatusValue, SignalSource } from "./status-model.js";

// hdl-ao-01 — same shape as resolveDefaultPolicyPath (routing/policy-loader.ts):
// honors HEIMDALL_DB_PATH when explicitly set, otherwise resolves to a fixed
// per-machine path under the user's home directory (XDG-style data dir),
// creating the parent directory if it doesn't exist yet. Before this, every
// one of the four StateStore construction sites (main.ts, http-server.ts,
// mcp-server.ts, cli.ts) fell back to `":memory:"` when no `.env` was
// present — fine for dev processes sharing one `.env`, but a
// globally-installed `heimdall mcp` spawned by an agent harness with no
// shared `.env` got an empty, ephemeral, disconnected database (grill-record
// H1). Factored as a pure-shaped function (env/homedir both injectable) for
// the same reason resolveDefaultPolicyPath is: process.env is read once at
// module load otherwise, which a test can't observe changing.
export function resolveDefaultDbPath(
  env: Record<string, string | undefined> = process.env,
  homedir: string = osHomedir(),
): string {
  if (env.HEIMDALL_DB_PATH) {
    return env.HEIMDALL_DB_PATH;
  }
  const dbPath = join(homedir, ".local", "share", "heimdall", "heimdall.db");
  mkdirSync(dirname(dbPath), { recursive: true });
  return dbPath;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS subscription_activity (binding TEXT PRIMARY KEY, observed_ms INTEGER NOT NULL, active INTEGER);
CREATE TABLE IF NOT EXISTS api_lane_declarations (
  lane_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  credential_ref TEXT NOT NULL,
  token TEXT NOT NULL,
  multica_runtime_id TEXT,
  multica_agent_ids TEXT
);
CREATE TABLE IF NOT EXISTS lanes (
  lane_id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  credential_ref TEXT NOT NULL,
  manual_override TEXT CHECK (manual_override IN ('enabled','disabled') OR manual_override IS NULL),
  manual_reset_at TEXT,
  override_reason TEXT,
  manual_headroom REAL,
  manual_cost_tier TEXT CHECK (manual_cost_tier IN ('low','medium','high') OR manual_cost_tier IS NULL)
);
CREATE TABLE IF NOT EXISTS lane_status_history (
  lane_id TEXT NOT NULL REFERENCES lanes(lane_id),
  status TEXT NOT NULL CHECK (status IN ('up','down','out_of_credit','degraded')),
  reset_at TEXT,
  reason TEXT,
  error_code TEXT,
  signal_source TEXT NOT NULL CHECK (signal_source IN ('passive','public_status','active_probe')),
  observed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lane_status_latest ON lane_status_history(lane_id, observed_at DESC);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS model_catalog (
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  provider_created_at TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  PRIMARY KEY (provider, model_id)
);
-- PANT-1567: the per-role model table (config/model-roles.yaml is the
-- source of truth; this is its catalog copy, readable over HTTP/MCP).
CREATE TABLE IF NOT EXISTS model_roles (
  role TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  challengers TEXT NOT NULL,
  bakeoff_task TEXT,
  notes TEXT,
  synced_at TEXT NOT NULL
);
-- PANT-1567: a newly-seen model id owes a bake-off within 24 h.
CREATE TABLE IF NOT EXISTS bakeoff_triggers (
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  detected_at TEXT NOT NULL,
  due_by TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','done','skipped')),
  run_id TEXT,
  PRIMARY KEY (provider, model_id)
);
CREATE TABLE IF NOT EXISTS bakeoff_runs (
  run_id TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  report_path TEXT,
  summary TEXT
);
CREATE TABLE IF NOT EXISTS telemetry_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type TEXT NOT NULL,
  labels TEXT NOT NULL,
  occurred_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_telemetry_events_type_time ON telemetry_events(event_type, occurred_at DESC);
CREATE TABLE IF NOT EXISTS chat_apps (
  app_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  disabled_at TEXT,
  last_used_at TEXT
);
CREATE TABLE IF NOT EXISTS lane_limits (
  lane_id TEXT NOT NULL REFERENCES lanes(lane_id),
  kind TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('account','model')),
  model TEXT,
  state TEXT NOT NULL CHECK (state IN ('available','exhausted','unknown')),
  used_percent REAL,
  resets_at TEXT,
  reason TEXT,
  source TEXT NOT NULL CHECK (source IN ('active_probe','passive','operator')),
  observed_at TEXT NOT NULL,
  PRIMARY KEY (lane_id, kind)
);
CREATE TABLE IF NOT EXISTS lane_model_toggles (
  lane_id TEXT NOT NULL REFERENCES lanes(lane_id),
  model_id TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  reason TEXT,
  until TEXT,
  set_at TEXT NOT NULL,
  PRIMARY KEY (lane_id, model_id)
);
CREATE TABLE IF NOT EXISTS lane_model_swaps (
  lane_id TEXT PRIMARY KEY,
  preferred_model TEXT NOT NULL,
  swapped_to TEXT NOT NULL,
  cause TEXT NOT NULL,
  swapped_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS lane_max_usage (
  lane_id TEXT PRIMARY KEY,
  reason TEXT,
  until TEXT NOT NULL,
  set_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS operator_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  lane_id TEXT NOT NULL,
  limit_kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  raised_at TEXT NOT NULL,
  resolved_at TEXT,
  resolution TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_operator_alerts_open
  ON operator_alerts(type, lane_id, limit_kind) WHERE resolved_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_operator_alerts_raised ON operator_alerts(raised_at DESC);
`;

export type ManualOverride = "enabled" | "disabled" | null;

/** heimdall#142 slice 2: an operator's on/off for one model inside one lane. */
export interface LaneModelToggle {
  lane_id: string;
  model_id: string;
  enabled: boolean;
  reason: string | null;
  /** ISO-8601 expiry; the toggle is deleted (back to auto) once it passes. null = until cleared. */
  until: string | null;
  set_at: string;
}

/** heimdall#142 slice 5: an operator's time-boxed "max usage" switch for one account lane. */
export interface LaneMaxUsage {
  lane_id: string;
  reason: string | null;
  /** ISO-8601 expiry; always set. The row is deleted (back to off) once it passes. */
  until: string;
  set_at: string;
}

/**
 * heimdall#142 slice 4: a lane currently routing a model other than its
 * preferred one. `cause` is the JSON-encoded ModelSwapCause (see
 * model-swap.ts); the store keeps it opaque.
 */
/** heimdall#142 slice 6: one stored operator alert. `payload` is the alert JSON. */
export interface OperatorAlertRow {
  id: number;
  type: string;
  lane_id: string;
  limit_kind: string;
  payload: string;
  raised_at: string;
  resolved_at: string | null;
  resolution: string | null;
}

export interface LaneModelSwapRow {
  lane_id: string;
  preferred_model: string;
  swapped_to: string;
  cause: string;
  swapped_at: string;
}

interface LaneRow {
  lane_id: string;
  provider: string;
  credential_ref: string;
}

interface StatusRow {
  status: LaneStatusValue;
  reset_at: string | null;
  reason: string | null;
  error_code: ErrorCode | null;
  signal_source: SignalSource;
  observed_at: string;
}

interface ModelCatalogRow {
  provider: string;
  model_id: string;
  enabled: 0 | 1;
  provider_created_at: string | null;
  first_seen_at: string;
  last_seen_at: string;
}

export interface ModelCatalogEntry {
  provider: string;
  model_id: string;
  enabled: boolean;
  provider_created_at: string | null;
  first_seen_at: string;
  last_seen_at: string;
}

export interface ModelRoleEntry {
  role: string;
  provider: string;
  model_id: string;
  challengers: string[];
  bakeoff_task: string | null;
  notes: string | null;
  synced_at: string;
}

export interface BakeoffTrigger {
  provider: string;
  model_id: string;
  detected_at: string;
  due_by: string;
  status: "pending" | "done" | "skipped";
  run_id: string | null;
}

export interface BakeoffRun {
  run_id: string;
  reason: string;
  started_at: string;
  finished_at: string | null;
  report_path: string | null;
  summary: unknown;
}

interface TelemetryEventRow {
  event_type: string;
  labels: string;
  occurred_at: string;
}

/** PANT-3819: one app allowed to use the local chat endpoint (never the token itself). */
export interface ChatAppRow {
  app_id: string;
  name: string;
  created_at: string;
  disabled_at: string | null;
  last_used_at: string | null;
}

export interface TelemetryEvent {
  event_type: string;
  labels: Record<string, string>;
  occurred_at: string;
}

/** PANT-829: how long a connection waits on another writer's lock before SQLITE_BUSY. */
export const SQLITE_BUSY_TIMEOUT_MS = 5000;

export interface PruneHistoryResult {
  lane_status_history: number;
  telemetry_events: number;
}

export class StateStore {
  private readonly db: DatabaseSync;
  private closed = false;
  private overrideTimer?: ReturnType<typeof setTimeout>;

  /** PANT-827 — lane.status_changed, emitted by recordStatus/setManualOverride/setManualResetAt only on a real change. */
  readonly events = new LaneEvents();

  constructor(path: string = ":memory:") {
    // node:sqlite's default for foreign-key enforcement varies by Node
    // version (observed OFF on Node 22.9, ON on the build host's Node build) —
    // pinned explicitly so behavior is deterministic across environments.
    this.db = new DatabaseSync(path, { enableForeignKeyConstraints: true });
    // PANT-829: the HTTP server, MCP and CLI processes share this one WAL
    // file. Without a busy timeout a write that collides with another
    // process's write throws SQLITE_BUSY immediately instead of waiting its
    // turn. Set before journal_mode, which itself needs the write lock.
    this.db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
    // hdl-ao-01: WAL mode is required for safe concurrent multi-process
    // access — the whole point of resolveDefaultDbPath's shared per-machine
    // default is that the dashboard server (http-server.ts), an MCP process
    // (mcp-server.ts), and the CLI (cli.ts) can all open the same DB file at
    // once. A no-op (SQLite reports "memory") against ":memory:" — WAL
    // requires a real file, which is exactly the case that matters here.
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec(SCHEMA);
    for (const column of ["multica_runtime_id", "multica_agent_ids"]) {
      try {
        this.db.exec(`ALTER TABLE api_lane_declarations ADD COLUMN ${column} TEXT`);
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes("duplicate column")) throw error;
      }
    }
    // Defensive migration (hdl-lo-01): CREATE TABLE IF NOT EXISTS only
    // affects fresh databases — a pre-existing persisted DB file created
    // before this column existed needs it added explicitly. No formal
    // migration system in this repo; ignore "duplicate column" on DBs
    // that already have it (fresh DBs get it via SCHEMA above already).
    try {
      this.db.exec(
        `ALTER TABLE lanes ADD COLUMN manual_override TEXT CHECK (manual_override IN ('enabled','disabled') OR manual_override IS NULL)`,
      );
    } catch {
      // Column already exists — expected on every fresh DB (added via
      // SCHEMA) and on any DB this migration already ran against.
    }
    try {
      this.db.exec(`ALTER TABLE lanes ADD COLUMN override_until TEXT`);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("duplicate column")) throw error;
    }
    // hdl-lm-03: same defensive migration, second column (mirrors manual_override).
    try {
      this.db.exec(`ALTER TABLE lanes ADD COLUMN manual_reset_at TEXT`);
    } catch {
      // Column already exists — same reasoning as manual_override above.
    }
    // hdl-error-taxonomy: same defensive migration pattern, on lane_status_history this time.
    try {
      this.db.exec(`ALTER TABLE lane_status_history ADD COLUMN error_code TEXT`);
    } catch {
      // Column already exists — same reasoning as manual_override above.
    }
    // hdl-override-reason: same defensive migration pattern, third lanes column.
    try {
      this.db.exec(`ALTER TABLE lanes ADD COLUMN override_reason TEXT`);
    } catch {
      // Column already exists — same reasoning as manual_override above.
    }
    // hdl-bp-01: same defensive migration pattern, fourth/fifth lanes columns
    // (mirrors manual_override/manual_reset_at exactly).
    try {
      this.db.exec(`ALTER TABLE lanes ADD COLUMN manual_headroom REAL`);
    } catch {
      // Column already exists — same reasoning as manual_override above.
    }
    try {
      this.db.exec(
        `ALTER TABLE lanes ADD COLUMN manual_cost_tier TEXT CHECK (manual_cost_tier IN ('low','medium','high') OR manual_cost_tier IS NULL)`,
      );
    } catch {
      // Column already exists — same reasoning as manual_override above.
    }
    try {
      this.db.exec(`ALTER TABLE lanes ADD COLUMN manual_tier TEXT CHECK (manual_tier IN ('premium','standard','economy') OR manual_tier IS NULL)`);
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("duplicate column")) throw error;
    }
    this.scheduleOverrideExpiry();
  }

  /** Check persisted deadlines on startup and while running, including writes by other processes. */
  private scheduleOverrideExpiry(): void {
    if (this.overrideTimer) clearTimeout(this.overrideTimer);
    if (this.closed) return;
    // heimdall#142 slice 2: per-model toggles share this timer and the #126 expiry pattern.
    const row = this.db.prepare(`SELECT MIN(deadline) AS deadline FROM (
      SELECT MIN(override_until) AS deadline FROM lanes WHERE manual_override IS NOT NULL
      UNION ALL SELECT MIN(until) FROM lane_model_toggles
      UNION ALL SELECT MIN(until) FROM lane_max_usage)`).get() as { deadline: string | null };
    const delay = row.deadline ? Math.max(1, Math.min(1000, Date.parse(row.deadline) - Date.now())) : 1000;
    this.overrideTimer = setTimeout(() => {
      this.expireOverrides();
      this.expireModelToggles();
      this.expireMaxUsage();
      this.scheduleOverrideExpiry();
    }, delay);
    this.overrideTimer.unref();
  }

  expireOverrides(now: Date = new Date()): void {
    const rows = this.db.prepare(`UPDATE lanes SET manual_override = NULL, override_reason = NULL, override_until = NULL
      WHERE manual_override IS NOT NULL AND override_until <= ? RETURNING lane_id`).all(now.toISOString()) as { lane_id: string }[];
    for (const row of rows) this.emitStatusChanged(row.lane_id, this.currentStatusValue(row.lane_id), "override_expired");
  }

  /** heimdall#142 slice 2: drop model toggles whose expiry has passed. Returns how many expired. */
  expireModelToggles(now: Date = new Date()): number {
    const result = this.db.prepare(`DELETE FROM lane_model_toggles WHERE until IS NOT NULL AND until <= ?`).run(now.toISOString());
    return Number(result.changes);
  }

  /**
   * heimdall#142 slice 2: set (true/false) or clear (null, back to auto) one
   * model's toggle inside a lane. `until` is an ISO-8601 expiry after which
   * the toggle is dropped. Persisted, so it survives a restart.
   */
  setLaneModelToggle(
    laneId: string,
    modelId: string,
    enabled: boolean | null,
    reason: string | null = null,
    until: string | null = null,
    now: Date = new Date(),
  ): void {
    if (until !== null && !Number.isFinite(Date.parse(until))) throw new Error("Invalid model toggle expiry");
    if (enabled === null) {
      this.db.prepare(`DELETE FROM lane_model_toggles WHERE lane_id = ? AND model_id = ?`).run(laneId, modelId);
    } else {
      this.db
        .prepare(
          `INSERT INTO lanes (lane_id, provider, credential_ref) VALUES (?, '', '')
           ON CONFLICT(lane_id) DO NOTHING`,
        )
        .run(laneId);
      this.db
        .prepare(
          `INSERT INTO lane_model_toggles (lane_id, model_id, enabled, reason, until, set_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(lane_id, model_id) DO UPDATE SET
             enabled = excluded.enabled, reason = excluded.reason, until = excluded.until, set_at = excluded.set_at`,
        )
        .run(laneId, modelId, enabled ? 1 : 0, reason, until === null ? null : new Date(until).toISOString(), now.toISOString());
    }
    this.scheduleOverrideExpiry();
  }

  /**
   * heimdall#142 slice 4: records that `laneId` now routes `swappedTo` instead
   * of `preferredModel`. Returns true only when this changed the stored swap,
   * so a transition is logged once even when several processes (HTTP, MCP,
   * CLI) share the database and route at the same moment.
   */
  startLaneModelSwap(laneId: string, preferredModel: string, swappedTo: string, cause: string, now: Date = new Date()): boolean {
    const result = this.db
      .prepare(
        `INSERT INTO lane_model_swaps (lane_id, preferred_model, swapped_to, cause, swapped_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(lane_id) DO UPDATE SET
           preferred_model = excluded.preferred_model, swapped_to = excluded.swapped_to,
           cause = excluded.cause, swapped_at = excluded.swapped_at
         WHERE lane_model_swaps.preferred_model <> excluded.preferred_model
            OR lane_model_swaps.swapped_to <> excluded.swapped_to`,
      )
      .run(laneId, preferredModel, swappedTo, cause, now.toISOString());
    return Number(result.changes) > 0;
  }

  /** heimdall#142 slice 4: the lane's current swap, or null when it routes its preferred model. */
  getLaneModelSwap(laneId: string): LaneModelSwapRow | null {
    const row = this.db.prepare(`SELECT * FROM lane_model_swaps WHERE lane_id = ?`).get(laneId) as unknown as LaneModelSwapRow | undefined;
    return row ? { ...row } : null;
  }

  /** heimdall#142 slice 4: every lane's current swap. */
  getLaneModelSwaps(): LaneModelSwapRow[] {
    const rows = this.db.prepare(`SELECT * FROM lane_model_swaps ORDER BY lane_id`).all() as unknown as LaneModelSwapRow[];
    return rows.map((row) => ({ ...row }));
  }

  /**
   * heimdall#142 slice 4: ends exactly the swap `expected` describes. Returns
   * false when another process already ended or replaced it, so the
   * swap-back is logged once.
   */
  endLaneModelSwap(expected: LaneModelSwapRow): boolean {
    const result = this.db
      .prepare(`DELETE FROM lane_model_swaps WHERE lane_id = ? AND preferred_model = ? AND swapped_to = ? AND swapped_at = ?`)
      .run(expected.lane_id, expected.preferred_model, expected.swapped_to, expected.swapped_at);
    return Number(result.changes) > 0;
  }

  /** heimdall#142 slice 5: drop max-usage switches whose expiry has passed. Returns how many expired. */
  expireMaxUsage(now: Date = new Date()): number {
    const rows = this.db
      .prepare(`DELETE FROM lane_max_usage WHERE until <= ? RETURNING lane_id, until`)
      .all(now.toISOString()) as unknown as Array<{ lane_id: string; until: string }>;
    for (const row of rows) this.recordTelemetryEvent("max_usage_expired", { laneId: row.lane_id, until: row.until }, row.until);
    return rows.length;
  }

  /**
   * heimdall#142 slice 5: turn an account lane's max-usage switch on until
   * `until` (required: max usage is always time-boxed). Persisted, so it
   * survives a restart. Touches nothing but its own row: never a limit, a
   * credit or a spend cap.
   */
  setLaneMaxUsage(laneId: string, reason: string | null, until: string, now: Date = new Date()): void {
    if (!Number.isFinite(Date.parse(until))) throw new Error("Invalid max usage expiry");
    this.db
      .prepare(
        `INSERT INTO lanes (lane_id, provider, credential_ref) VALUES (?, '', '')
         ON CONFLICT(lane_id) DO NOTHING`,
      )
      .run(laneId);
    this.db
      .prepare(
        `INSERT INTO lane_max_usage (lane_id, reason, until, set_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(lane_id) DO UPDATE SET reason = excluded.reason, until = excluded.until, set_at = excluded.set_at`,
      )
      .run(laneId, reason, new Date(until).toISOString(), now.toISOString());
    this.scheduleOverrideExpiry();
  }

  /** heimdall#142 slice 5: turn max usage off for a lane. Returns true when it was on. */
  clearLaneMaxUsage(laneId: string): boolean {
    const result = this.db.prepare(`DELETE FROM lane_max_usage WHERE lane_id = ?`).run(laneId);
    this.scheduleOverrideExpiry();
    return Number(result.changes) > 0;
  }

  /** heimdall#142 slice 5: live (unexpired) max-usage switches, for one lane or all lanes. */
  getLaneMaxUsage(laneId?: string, now: Date = new Date()): LaneMaxUsage[] {
    this.expireMaxUsage(now);
    const rows = (
      laneId === undefined
        ? this.db.prepare(`SELECT * FROM lane_max_usage ORDER BY lane_id`).all()
        : this.db.prepare(`SELECT * FROM lane_max_usage WHERE lane_id = ?`).all(laneId)
    ) as unknown as LaneMaxUsage[];
    return rows.map((row) => ({ ...row }));
  }

  /** heimdall#142 slice 2: live (unexpired) model toggles, for one lane or all lanes. */
  getLaneModelToggles(laneId?: string, now: Date = new Date()): LaneModelToggle[] {
    this.expireModelToggles(now);
    const rows = (
      laneId === undefined
        ? this.db.prepare(`SELECT * FROM lane_model_toggles ORDER BY lane_id, model_id`).all()
        : this.db.prepare(`SELECT * FROM lane_model_toggles WHERE lane_id = ? ORDER BY model_id`).all(laneId)
    ) as unknown as Array<Omit<LaneModelToggle, "enabled"> & { enabled: 0 | 1 }>;
    return rows.map((row) => ({ ...row, enabled: row.enabled === 1 }));
  }

  getOverrideUntil(laneId: string): string | null {
    this.expireOverrides();
    const row = this.db.prepare(`SELECT override_until FROM lanes WHERE lane_id = ?`).get(laneId) as { override_until: string | null } | undefined;
    return row?.override_until ?? null;
  }

  get database(): DatabaseSync {
    return this.db;
  }

  /** API declarations and credentials are private state, never status response fields. */
  addLaneDeclaration(lane: LaneDeclaration & { model: string; token: string }): boolean {
    return this.db.prepare(`INSERT INTO api_lane_declarations
      (lane_id, provider, model, credential_ref, token, multica_runtime_id, multica_agent_ids)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(lane_id) DO NOTHING`).run(
        lane.lane_id, lane.provider, lane.model, lane.credential_ref, lane.token,
        lane.multica_runtime_id ?? null, lane.multica_agent_ids ? JSON.stringify(lane.multica_agent_ids) : null,
      ).changes > 0;
  }

  getLaneDeclarations(): Array<LaneDeclaration & { token: string }> {
    const rows = this.db.prepare(`SELECT * FROM api_lane_declarations ORDER BY rowid`).all() as unknown as Array<
      Omit<LaneDeclaration, "multica_runtime_id" | "multica_agent_ids"> & {
        token: string;
        multica_runtime_id: string | null;
        multica_agent_ids: string | null;
      }
    >;
    return rows.map(({ multica_runtime_id, multica_agent_ids, ...lane }) => multica_runtime_id === null ? lane : {
      ...lane,
      source: "multica",
      multica_runtime_id,
      multica_agent_ids: JSON.parse(multica_agent_ids ?? "[]") as string[],
    });
  }

  upsertLane(lane: LaneRow): void {
    this.db
      .prepare(
        `INSERT INTO lanes (lane_id, provider, credential_ref) VALUES (?, ?, ?)
         ON CONFLICT(lane_id) DO UPDATE SET
           provider = excluded.provider,
           credential_ref = excluded.credential_ref`,
      )
      .run(lane.lane_id, lane.provider, lane.credential_ref);
  }

  recordStatus(entry: {
    lane_id: string;
    status: LaneStatusValue;
    reset_at: string | null;
    reason: string | null;
    /** hdl-error-taxonomy — optional, defaults to null. Most call sites (tests, a genuine "up" status) have no error to classify. */
    error_code?: ErrorCode | null;
    signal_source: SignalSource;
    observed_at: string;
  }): void {
    const before = this.hasRecordedStatus(entry.lane_id) ? this.getCurrentStatus(entry.lane_id)?.status ?? null : null;

    // Guard the FK to lanes(lane_id) regardless of call order — a no-op via
    // ON CONFLICT DO NOTHING when the caller already upserted the lane (the
    // normal path), but never a foreign-key violation if it didn't.
    this.db
      .prepare(
        `INSERT INTO lanes (lane_id, provider, credential_ref) VALUES (?, '', '')
         ON CONFLICT(lane_id) DO NOTHING`,
      )
      .run(entry.lane_id);

    this.db
      .prepare(
        `INSERT INTO lane_status_history
           (lane_id, status, reset_at, reason, error_code, signal_source, observed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.lane_id,
        entry.status,
        entry.reset_at,
        entry.reason,
        entry.error_code ?? null,
        entry.signal_source,
        entry.observed_at,
      );

    // Compared against the resolved latest row, not the entry just written —
    // an out-of-order (older observed_at) entry doesn't change the current
    // status, so it must not emit either.
    const after = this.getCurrentStatus(entry.lane_id);
    if (after && after.status !== before) {
      this.emitStatusChanged(entry.lane_id, before, "status");
    }
  }

  private emitStatusChanged(laneId: string, from: LaneStatusValue | null, cause: LaneStatusChangeCause): void {
    const current = this.getCurrentStatus(laneId);
    if (!current) return;
    this.events.emitStatusChanged({
      lane_id: laneId,
      from,
      to: current.status,
      error_code: current.error_code,
      // Same precedence InProcessScheduler applies: an operator's manual reset_at wins over the sensed one.
      reset_at: this.getManualResetAt(laneId) ?? current.reset_at,
      observed_at: new Date().toISOString(),
      cause,
    });
  }

  /** The lane's resolved status for a manual-lever event (no status transition — from === to). */
  private currentStatusValue(laneId: string): LaneStatusValue | null {
    return this.getCurrentStatus(laneId)?.status ?? null;
  }

  listLanes(): LaneRow[] {
    return this.db
      .prepare(`SELECT lane_id, provider, credential_ref FROM lanes`)
      .all() as unknown as LaneRow[];
  }

  getCurrentStatus(laneId: string): LaneStatus | null {
    const lane = this.db
      .prepare(`SELECT lane_id, provider, credential_ref FROM lanes WHERE lane_id = ?`)
      .get(laneId) as unknown as LaneRow | undefined;
    if (!lane) return null;

    const row = this.db
      .prepare(
        `SELECT status, reset_at, reason, error_code, signal_source, observed_at
         FROM lane_status_history
         WHERE lane_id = ?
         ORDER BY observed_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(laneId) as unknown as StatusRow | undefined;

    if (!row) {
      // Declared lane, no status recorded yet (lhs-02 scope — real signal
      // detection lands in lhs-03f). REQ-07: report down/unconfigured, never
      // omit the lane or crash.
      return {
        lane_id: lane.lane_id,
        provider: lane.provider,
        status: "down",
        reset_at: null,
        reason: "unconfigured — no status recorded yet",
        error_code: null,
        last_updated: new Date(0).toISOString(),
        signal_source: "passive",
      };
    }

    return {
      lane_id: lane.lane_id,
      provider: lane.provider,
      status: row.status,
      reset_at: row.reset_at,
      reason: row.reason,
      error_code: row.error_code,
      last_updated: row.observed_at,
      signal_source: row.signal_source,
    };
  }

  /** True once any status has been recorded for this lane — false while
   * getCurrentStatus is still returning its "no status recorded yet"
   * fallback. main.ts uses this to probe never-probed lanes at startup. */
  hasRecordedStatus(laneId: string): boolean {
    return (
      this.db.prepare(`SELECT 1 FROM lane_status_history WHERE lane_id = ? LIMIT 1`).get(laneId) !== undefined
    );
  }

  /**
   * PANT-2954: true while the lane has a billing_error with no `up` recorded
   * after it. Later non-billing rows (an inconclusive probe, a push with other
   * error text) don't clear it; only an `up` does.
   */
  hasOpenBillingError(laneId: string): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM lane_status_history b
           WHERE b.lane_id = ? AND b.error_code = 'billing_error'
             AND NOT EXISTS (
               SELECT 1 FROM lane_status_history u
               WHERE u.lane_id = b.lane_id AND u.status = 'up'
                 AND (u.observed_at > b.observed_at OR (u.observed_at = b.observed_at AND u.rowid > b.rowid))
             )
           LIMIT 1`,
        )
        .get(laneId) !== undefined
    );
  }

  /** Timestamp of the most recent status entry recorded from a specific
   * signal source for this lane, or null if none exists yet. Used by
   * escalation.ts (via lane-pipeline.ts) to decide staleness per source. */
  getLastObservedAt(laneId: string, source: SignalSource): string | null {
    const row = this.db
      .prepare(
        `SELECT observed_at FROM lane_status_history
         WHERE lane_id = ? AND signal_source = ?
         ORDER BY observed_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(laneId, source) as unknown as { observed_at: string } | undefined;
    return row?.observed_at ?? null;
  }

  getAllCurrentStatuses(): LaneStatus[] {
    return this.listLanes()
      .map((lane) => this.getCurrentStatus(lane.lane_id))
      .filter((status): status is LaneStatus => status !== null);
  }

  /**
   * Manual override (hdl-lo-01) — a top-level operator directive that, when
   * set, wins outright over the sensed status in ControlAdapter.reconcile's
   * desiredEnabled decision. null (the default) means "automatic" — status
   * alone decides, unchanged from pre-hdl-lo-01 behavior.
   */
  /**
   * `reason` (hdl-override-reason) is optional free-text the operator gives
   * for WHY a lane is overridden — surfaced next to the toggle so a second
   * operator (or the same one, later) doesn't have to guess. Forced to
   * `null` whenever `value` is `null` (auto) — a reason with no active
   * override is meaningless and would be stale leftover text the next time
   * the lane IS overridden.
   */
  setManualOverride(laneId: string, value: ManualOverride, reason: string | null = null, until: string | null = null): void {
    if (until !== null && !Number.isFinite(Date.parse(until))) throw new Error("Invalid override expiry");
    // Guard the row's existence regardless of call order (same pattern as
    // recordStatus) — a no-op via ON CONFLICT DO NOTHING when the lane was
    // already upserted, but never silently affects 0 rows if it wasn't.
    this.db
      .prepare(
        `INSERT INTO lanes (lane_id, provider, credential_ref) VALUES (?, '', '')
         ON CONFLICT(lane_id) DO NOTHING`,
      )
      .run(laneId);
    const previous = this.getManualOverride(laneId);
    const effectiveReason = value === null ? null : reason;
    this.db
      .prepare(`UPDATE lanes SET manual_override = ?, override_reason = ?, override_until = ? WHERE lane_id = ?`)
      .run(value, effectiveReason, value === null || until === null ? null : new Date(until).toISOString(), laneId);
    this.scheduleOverrideExpiry();
    if (value !== previous) {
      this.emitStatusChanged(laneId, this.currentStatusValue(laneId), "manual_override");
    }
  }

  getManualOverride(laneId: string): ManualOverride {
    this.expireOverrides();
    const row = this.db
      .prepare(`SELECT manual_override FROM lanes WHERE lane_id = ?`)
      .get(laneId) as unknown as { manual_override: ManualOverride } | undefined;
    return row?.manual_override ?? null;
  }

  getOverrideReason(laneId: string): string | null {
    this.expireOverrides();
    const row = this.db
      .prepare(`SELECT override_reason FROM lanes WHERE lane_id = ?`)
      .get(laneId) as unknown as { override_reason: string | null } | undefined;
    return row?.override_reason ?? null;
  }

  /**
   * Manual reset_at (hdl-lm-03) — "change the times." An operator-supplied
   * ISO-8601 timestamp that, when set, wins over the sensed reset_at in
   * InProcessScheduler's delay computation (hdl-rar-01). null (the default)
   * means the sensed reset_at alone decides, unchanged from
   * pre-hdl-lm-03 behavior. Mirrors setManualOverride/getManualOverride
   * exactly — same guard, same shape, second application of the pattern.
   */
  setManualResetAt(laneId: string, value: string | null): void {
    this.db
      .prepare(
        `INSERT INTO lanes (lane_id, provider, credential_ref) VALUES (?, '', '')
         ON CONFLICT(lane_id) DO NOTHING`,
      )
      .run(laneId);
    const previous = this.getManualResetAt(laneId);
    this.db.prepare(`UPDATE lanes SET manual_reset_at = ? WHERE lane_id = ?`).run(value, laneId);
    if (value !== previous) {
      this.emitStatusChanged(laneId, this.currentStatusValue(laneId), "manual_reset_at");
    }
  }

  getManualResetAt(laneId: string): string | null {
    const row = this.db
      .prepare(`SELECT manual_reset_at FROM lanes WHERE lane_id = ?`)
      .get(laneId) as unknown as { manual_reset_at: string | null } | undefined;
    return row?.manual_reset_at ?? null;
  }

  /**
   * Manual headroom (hdl-bp-01) — an operator-supplied override that, when
   * set, wins over LaneRegistry's env-var-parsed default headroom in
   * ScoredStrategy's headroom_floor gating (routing-strategies/
   * scored-strategy.ts). null (the default) means the env-var default alone
   * decides, unchanged from pre-hdl-bp-01 behavior. Mirrors
   * setManualResetAt/getManualResetAt exactly — same guard, same shape,
   * same precedence pattern manual_override already established.
   */
  setManualHeadroom(laneId: string, value: number | null): void {
    this.db
      .prepare(
        `INSERT INTO lanes (lane_id, provider, credential_ref) VALUES (?, '', '')
         ON CONFLICT(lane_id) DO NOTHING`,
      )
      .run(laneId);
    this.db.prepare(`UPDATE lanes SET manual_headroom = ? WHERE lane_id = ?`).run(value, laneId);
  }

  getManualHeadroom(laneId: string): number | null {
    const row = this.db
      .prepare(`SELECT manual_headroom FROM lanes WHERE lane_id = ?`)
      .get(laneId) as unknown as { manual_headroom: number | null } | undefined;
    return row?.manual_headroom ?? null;
  }

  /**
   * Manual cost tier (hdl-bp-01) — same precedence shape as
   * setManualHeadroom/getManualHeadroom above, wins over LaneRegistry's
   * env-var-parsed default cost_tier.
   */
  setManualCostTier(laneId: string, value: LaneCostTier | null): void {
    this.db
      .prepare(
        `INSERT INTO lanes (lane_id, provider, credential_ref) VALUES (?, '', '')
         ON CONFLICT(lane_id) DO NOTHING`,
      )
      .run(laneId);
    this.db.prepare(`UPDATE lanes SET manual_cost_tier = ? WHERE lane_id = ?`).run(value, laneId);
  }

  getManualCostTier(laneId: string): LaneCostTier | null {
    const row = this.db
      .prepare(`SELECT manual_cost_tier FROM lanes WHERE lane_id = ?`)
      .get(laneId) as unknown as { manual_cost_tier: LaneCostTier | null } | undefined;
    return row?.manual_cost_tier ?? null;
  }

  setManualTier(laneId: string, value: Tier | null): void {
    this.db.prepare(`INSERT INTO lanes (lane_id, provider, credential_ref) VALUES (?, '', '')
      ON CONFLICT(lane_id) DO NOTHING`).run(laneId);
    this.db.prepare(`UPDATE lanes SET manual_tier = ? WHERE lane_id = ?`).run(value, laneId);
  }

  getManualTier(laneId: string): Tier | null {
    const row = this.db.prepare(`SELECT manual_tier FROM lanes WHERE lane_id = ?`)
      .get(laneId) as { manual_tier: Tier | null } | undefined;
    return row?.manual_tier ?? null;
  }

  /**
   * heimdall#142: records the current observation of one limit on a lane.
   * One row per (lane, kind): a newer observation replaces the older one; an
   * older (out-of-order) observation is ignored. Returns true when stored.
   */
  recordLimit(laneId: string, limit: LimitObservation, source: LimitSource, observedAt: string): boolean {
    this.db
      .prepare(
        `INSERT INTO lanes (lane_id, provider, credential_ref) VALUES (?, '', '')
         ON CONFLICT(lane_id) DO NOTHING`,
      )
      .run(laneId);
    const result = this.db
      .prepare(
        `INSERT INTO lane_limits
           (lane_id, kind, scope, model, state, used_percent, resets_at, reason, source, observed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(lane_id, kind) DO UPDATE SET
           scope = excluded.scope,
           model = excluded.model,
           state = excluded.state,
           used_percent = excluded.used_percent,
           resets_at = excluded.resets_at,
           reason = excluded.reason,
           source = excluded.source,
           observed_at = excluded.observed_at
         WHERE excluded.observed_at >= lane_limits.observed_at`,
      )
      .run(
        laneId,
        limit.kind,
        limit.scope,
        limit.model,
        limit.state,
        limit.used_percent,
        limit.resets_at,
        limit.reason,
        source,
        observedAt,
      );
    const stored = Number(result.changes) > 0;
    if (stored) this.events.emitLimitsChanged({ lane_id: laneId, kind: limit.kind, cause: "observed" });
    return stored;
  }

  /**
   * heimdall#142: a lane's limits as they stand at `now` (an exhausted limit
   * whose reset time passed reads as available). Sorted by kind.
   */
  getLimits(laneId: string, now: Date = new Date()): LaneLimit[] {
    const rows = this.db
      .prepare(`SELECT * FROM lane_limits WHERE lane_id = ? ORDER BY kind`)
      .all(laneId) as unknown as LaneLimit[];
    return rows.map((row) => effectiveLimit({ ...row }, now));
  }

  /** heimdall#142: every lane's limits, keyed by lane id. Lanes with none are absent. */
  getAllLimits(now: Date = new Date()): Map<string, LaneLimit[]> {
    const rows = this.db
      .prepare(`SELECT * FROM lane_limits ORDER BY lane_id, kind`)
      .all() as unknown as LaneLimit[];
    const byLane = new Map<string, LaneLimit[]>();
    for (const row of rows) {
      const list = byLane.get(row.lane_id) ?? [];
      list.push(effectiveLimit({ ...row }, now));
      byLane.set(row.lane_id, list);
    }
    return byLane;
  }

  /** heimdall#142: operator clear of one limit. Returns false when the lane had no such limit. */
  clearLimit(laneId: string, kind: string): boolean {
    const result = this.db.prepare(`DELETE FROM lane_limits WHERE lane_id = ? AND kind = ?`).run(laneId, kind);
    const cleared = Number(result.changes) > 0;
    if (cleared) this.events.emitLimitsChanged({ lane_id: laneId, kind, cause: "cleared" });
    return cleared;
  }

  /**
   * heimdall#142 slice 6: raises an operator alert unless one is already open
   * for the same (type, lane, limit kind). Returns the new alert's id, or
   * null when an open one exists. The partial unique index makes this hold
   * across processes sharing the database, so one limit raises one alert.
   */
  raiseOperatorAlert(type: string, laneId: string, limitKind: string, payload: string, raisedAt: string): number | null {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO operator_alerts (type, lane_id, limit_kind, payload, raised_at) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(type, laneId, limitKind, payload, raisedAt);
    return Number(result.changes) > 0 ? Number(result.lastInsertRowid) : null;
  }

  /** heimdall#142 slice 6: closes one open alert. Returns false when it was already resolved. */
  resolveOperatorAlert(id: number, resolution: string, resolvedAt: string): boolean {
    const result = this.db
      .prepare(`UPDATE operator_alerts SET resolved_at = ?, resolution = ? WHERE id = ? AND resolved_at IS NULL`)
      .run(resolvedAt, resolution, id);
    return Number(result.changes) > 0;
  }

  /** heimdall#142 slice 6: alerts newest first; open ones only when `openOnly`. */
  listOperatorAlerts(options: { openOnly?: boolean; limit?: number } = {}): OperatorAlertRow[] {
    const where = options.openOnly ? "WHERE resolved_at IS NULL" : "";
    const rows = this.db
      .prepare(`SELECT * FROM operator_alerts ${where} ORDER BY raised_at DESC, id DESC LIMIT ?`)
      .all(options.limit ?? 50) as unknown as OperatorAlertRow[];
    return rows.map((row) => ({ ...row }));
  }

  /**
   * Generic global (not per-lane) key-value settings (hdl-rs-03). The
   * active routing strategy is the first consumer, but this table isn't
   * routing-specific — a future global setting doesn't need its own schema
   * migration.
   */
  setSetting(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);
  }

  getSetting(key: string): string | null {
    const row = this.db
      .prepare(`SELECT value FROM settings WHERE key = ?`)
      .get(key) as unknown as { value: string } | undefined;
    return row?.value ?? null;
  }

  /**
   * hdl-mc-01 — records a model as seen for a provider. On a genuinely NEW
   * (provider, model_id) pair, `enabled` is set to `defaultEnabled` (the
   * caller's recency-heuristic decision, model-catalog.ts). On an
   * ALREADY-KNOWN pair, `enabled` is deliberately left untouched — only
   * `provider_created_at`/`last_seen_at` refresh. This is the single most
   * important correctness property of the whole model-catalog epic: an
   * operator's explicit setModelEnabled choice must survive every future
   * refresh, never get silently reset by the recency default recomputing.
   */
  upsertModelSeen(entry: {
    provider: string;
    model_id: string;
    default_enabled: boolean;
    provider_created_at: string | null;
    seen_at: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO model_catalog (provider, model_id, enabled, provider_created_at, first_seen_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(provider, model_id) DO UPDATE SET
           provider_created_at = excluded.provider_created_at,
           last_seen_at = excluded.last_seen_at`,
      )
      .run(
        entry.provider,
        entry.model_id,
        entry.default_enabled ? 1 : 0,
        entry.provider_created_at,
        entry.seen_at,
        entry.seen_at,
      );
  }

  /** Explicit operator override. Returns false (no-op) if the (provider,
   * model_id) pair has never been seen — the caller (model-catalog.ts)
   * uses this to report an "unknown_model" error rather than silently
   * doing nothing. */
  setModelEnabled(provider: string, modelId: string, enabled: boolean): boolean {
    const result = this.db
      .prepare(`UPDATE model_catalog SET enabled = ? WHERE provider = ? AND model_id = ?`)
      .run(enabled ? 1 : 0, provider, modelId);
    return result.changes > 0;
  }

  getModelCatalog(provider?: string): ModelCatalogEntry[] {
    const rows = (
      provider
        ? this.db
            .prepare(`SELECT * FROM model_catalog WHERE provider = ? ORDER BY provider, model_id`)
            .all(provider)
        : this.db.prepare(`SELECT * FROM model_catalog ORDER BY provider, model_id`).all()
    ) as unknown as ModelCatalogRow[];
    return rows.map((row) => ({
      provider: row.provider,
      model_id: row.model_id,
      enabled: row.enabled === 1,
      provider_created_at: row.provider_created_at,
      first_seen_at: row.first_seen_at,
      last_seen_at: row.last_seen_at,
    }));
  }

  /** PANT-1567: replace the role table with `roles` (the YAML file is the source of truth). */
  replaceModelRoles(roles: Array<Omit<ModelRoleEntry, "synced_at">>, syncedAt: string): void {
    this.db.exec("BEGIN");
    try {
      this.db.exec("DELETE FROM model_roles");
      const insert = this.db.prepare(
        `INSERT INTO model_roles (role, provider, model_id, challengers, bakeoff_task, notes, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const role of roles) {
        insert.run(role.role, role.provider, role.model_id, JSON.stringify(role.challengers), role.bakeoff_task, role.notes, syncedAt);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getModelRoles(): ModelRoleEntry[] {
    const rows = this.db.prepare(`SELECT * FROM model_roles ORDER BY role`).all() as unknown as Array<
      Omit<ModelRoleEntry, "challengers"> & { challengers: string }
    >;
    return rows.map((row) => ({ ...row, challengers: JSON.parse(row.challengers) as string[] }));
  }

  /** PANT-1567: records that a new model id owes a bake-off. A pair already queued (any status) is left alone. Returns true when newly queued. */
  enqueueBakeoffTrigger(provider: string, modelId: string, detectedAt: string, dueBy: string): boolean {
    const result = this.db
      .prepare(
        `INSERT INTO bakeoff_triggers (provider, model_id, detected_at, due_by, status) VALUES (?, ?, ?, ?, 'pending')
         ON CONFLICT(provider, model_id) DO NOTHING`,
      )
      .run(provider, modelId, detectedAt, dueBy);
    return result.changes > 0;
  }

  getBakeoffTriggers(status?: BakeoffTrigger["status"]): BakeoffTrigger[] {
    return (
      status
        ? this.db.prepare(`SELECT * FROM bakeoff_triggers WHERE status = ? ORDER BY due_by`).all(status)
        : this.db.prepare(`SELECT * FROM bakeoff_triggers ORDER BY due_by`).all()
    ) as unknown as BakeoffTrigger[];
  }

  resolveBakeoffTriggers(keys: Array<{ provider: string; model_id: string }>, status: "done" | "skipped", runId: string | null): void {
    const update = this.db.prepare(`UPDATE bakeoff_triggers SET status = ?, run_id = ? WHERE provider = ? AND model_id = ?`);
    for (const key of keys) update.run(status, runId, key.provider, key.model_id);
  }

  startBakeoffRun(runId: string, reason: string, startedAt: string): void {
    this.db.prepare(`INSERT INTO bakeoff_runs (run_id, reason, started_at) VALUES (?, ?, ?)`).run(runId, reason, startedAt);
  }

  finishBakeoffRun(runId: string, finishedAt: string, reportPath: string | null, summary: unknown): void {
    this.db
      .prepare(`UPDATE bakeoff_runs SET finished_at = ?, report_path = ?, summary = ? WHERE run_id = ?`)
      .run(finishedAt, reportPath, JSON.stringify(summary ?? null), runId);
  }

  getBakeoffRuns(limit = 20): BakeoffRun[] {
    const rows = this.db
      .prepare(`SELECT * FROM bakeoff_runs ORDER BY started_at DESC LIMIT ?`)
      .all(limit) as unknown as Array<Omit<BakeoffRun, "summary"> & { summary: string | null }>;
    return rows.map((row) => ({ ...row, summary: row.summary ? JSON.parse(row.summary) : null }));
  }

  // hdl-ot-01: Heimdall's own local record of events that previously only
  // existed as Argus OTEL spans (fire-and-forget, no local trace). Labels
  // are stored as a JSON object — small, finite label sets in practice
  // (provider, success, kind, ...), same simplicity precedent as
  // model_catalog's flat columns.
  recordTelemetryEvent(eventType: string, labels: Record<string, string>, occurredAt?: string): void {
    this.db
      .prepare(`INSERT INTO telemetry_events (event_type, labels, occurred_at) VALUES (?, ?, ?)`)
      .run(eventType, JSON.stringify(labels), occurredAt ?? new Date().toISOString());
  }

  // PANT-3819 (heimdall#184): app tokens for the local chat endpoint. Only a
  // SHA-256 of each token is kept; the token itself is shown once, at creation.
  insertChatApp(app: { app_id: string; name: string; token_hash: string; created_at: string }): void {
    this.db
      .prepare(`INSERT INTO chat_apps (app_id, name, token_hash, created_at) VALUES (?, ?, ?, ?)`)
      .run(app.app_id, app.name, app.token_hash, app.created_at);
  }

  findChatAppByTokenHash(tokenHash: string): ChatAppRow | null {
    const row = this.db
      .prepare(`SELECT app_id, name, created_at, disabled_at, last_used_at FROM chat_apps WHERE token_hash = ?`)
      .get(tokenHash) as unknown as ChatAppRow | undefined;
    return row ?? null;
  }

  listChatApps(): ChatAppRow[] {
    return this.db
      .prepare(`SELECT app_id, name, created_at, disabled_at, last_used_at FROM chat_apps ORDER BY created_at, app_id`)
      .all() as unknown as ChatAppRow[];
  }

  /** Switches an app off (disabled=true) or back on. False for an unknown app. */
  setChatAppDisabled(appId: string, disabled: boolean, at: string = new Date().toISOString()): boolean {
    const result = this.db
      .prepare(`UPDATE chat_apps SET disabled_at = ? WHERE app_id = ?`)
      .run(disabled ? at : null, appId);
    return Number(result.changes) > 0;
  }

  touchChatApp(appId: string, at: string = new Date().toISOString()): void {
    this.db.prepare(`UPDATE chat_apps SET last_used_at = ? WHERE app_id = ?`).run(at, appId);
  }

  /** Grouped counts for one event type — one row per distinct label combination seen. Used by GET /metrics. */
  getTelemetryEventCounts(eventType: string): Array<{ labels: Record<string, string>; count: number }> {
    const rows = this.db
      .prepare(`SELECT labels, COUNT(*) as count FROM telemetry_events WHERE event_type = ? GROUP BY labels`)
      .all(eventType) as unknown as Array<{ labels: string; count: number }>;
    return rows.map((row) => ({ labels: JSON.parse(row.labels) as Record<string, string>, count: row.count }));
  }

  listRecentTelemetryEvents(limit: number = 50): TelemetryEvent[] {
    const rows = this.db
      .prepare(`SELECT event_type, labels, occurred_at FROM telemetry_events ORDER BY occurred_at DESC LIMIT ?`)
      .all(limit) as unknown as TelemetryEventRow[];
    return rows.map((row) => ({
      event_type: row.event_type,
      labels: JSON.parse(row.labels) as Record<string, string>,
      occurred_at: row.occurred_at,
    }));
  }

  /**
   * PANT-829 retention: deletes lane_status_history and telemetry_events
   * rows observed/occurred strictly before `cutoffIso`. A lane's latest
   * status row is always kept, however old: current status is "latest row
   * per lane" (getCurrentStatus), so pruning it would flip a long-stable
   * lane back to the "no status recorded yet" fallback.
   */
  pruneHistoryOlderThan(cutoffIso: string): PruneHistoryResult {
    const history = this.db
      .prepare(
        `DELETE FROM lane_status_history
         WHERE observed_at < ?
           AND observed_at < (
             SELECT MAX(h.observed_at) FROM lane_status_history h
             WHERE h.lane_id = lane_status_history.lane_id
           )`,
      )
      .run(cutoffIso);
    const telemetry = this.db.prepare(`DELETE FROM telemetry_events WHERE occurred_at < ?`).run(cutoffIso);
    return {
      lane_status_history: Number(history.changes),
      telemetry_events: Number(telemetry.changes),
    };
  }

  /** PANT-824 readiness: attempts a real write inside a savepoint and rolls
   * it back, so nothing persists. Returns the error message if the DB can't
   * be written (read-only file, closed handle, locked, disk I/O), else null. */
  checkWritable(): string | null {
    try {
      this.db.exec("SAVEPOINT heimdall_readiness");
      try {
        this.db
          .prepare(`INSERT INTO settings (key, value) VALUES ('__readiness_probe__', '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
          .run();
      } finally {
        this.db.exec("ROLLBACK TO heimdall_readiness");
        this.db.exec("RELEASE heimdall_readiness");
      }
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  close(): void {
    // Idempotent: graceful shutdown and stopAll() may both reach here.
    if (this.closed) return;
    this.closed = true;
    if (this.overrideTimer) clearTimeout(this.overrideTimer);
    this.db.close();
  }
}
