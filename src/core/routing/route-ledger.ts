import { DatabaseSync } from "node:sqlite";
import { SQLITE_BUSY_TIMEOUT_MS } from "../state-store.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS routing_decisions (
  decision_id TEXT PRIMARY KEY,
  request_summary TEXT NOT NULL,
  candidate_scores TEXT NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('lane','no_route','queue')),
  chosen_lane TEXT,
  policy_version TEXT NOT NULL,
  heuristic TEXT NOT NULL,
  experiment_arm TEXT,
  recorded_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS routing_outcomes (
  decision_id TEXT PRIMARY KEY REFERENCES routing_decisions(decision_id) ON DELETE CASCADE,
  outcome TEXT,
  actual_cost REAL,
  metadata TEXT NOT NULL,
  reported_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_routing_decisions_recorded_at
  ON routing_decisions(recorded_at DESC);
CREATE TABLE IF NOT EXISTS model_swap_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event TEXT NOT NULL CHECK (event IN ('swap','swap_back')),
  lane_id TEXT NOT NULL,
  from_model TEXT NOT NULL,
  to_model TEXT NOT NULL,
  cause TEXT NOT NULL,
  resolution TEXT,
  recorded_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_model_swap_events_recorded_at
  ON model_swap_events(recorded_at DESC);
`;

// PANT-2325: model-selection columns on routing_decisions, added to existing
// ledgers by migrate(). All nullable: rows recorded before PANT-2325 (or by a
// surface that doesn't annotate) carry none of them and report as "unknown".
const MODEL_SELECTION_COLUMNS = [
  "verdict",
  "complexity",
  "work_class",
  "model",
  "desired_model",
  "model_reason",
  "fallback_type",
  "workspace",
] as const;

// PANT-2956 (heimdall#138): the tier summary of a decision, added the same
// way. All nullable, so a row recorded before them reads back with nulls.
const TIER_SUMMARY_COLUMNS = [
  ["priority", "TEXT"],
  ["tier_pin", "TEXT"],
  ["tier_requested", "TEXT"],
  ["tier_served", "TEXT"],
  ["downgrade_reason", "TEXT"],
  ["queued_since", "TEXT"],
  ["wait_ms", "INTEGER"],
  ["attempt", "INTEGER"],
  ["candidate_lanes_sent", "TEXT"],
  ["candidate_lanes_after_tier", "TEXT"],
  ["policy_hash", "TEXT"],
] as const;

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
type JsonObject = { [key: string]: JsonValue };

export interface RouteRequestSummary {
  task_type?: string;
  taskType?: string;
  estimated_cost?: number;
  estimatedCost?: number;
  capabilities?: readonly string[];
  constraints?: Record<string, unknown>;
  experiment_subject?: string | null;
  experimentSubject?: string | null;
}

export interface CandidateScore {
  lane_id: string;
  score: number;
  reasons?: readonly string[];
  components?: Record<string, JsonPrimitive>;
}

/** PANT-2956: "queue" when the level gate left no lane (older ledgers recorded that as no_route). */
export type RouteDecisionResult = "lane" | "no_route" | "queue";

export interface RecordRouteDecisionInput {
  decisionId: string;
  requestSummary: RouteRequestSummary;
  candidateScores: readonly CandidateScore[];
  result: RouteDecisionResult;
  chosenLane: string | null;
  policyVersion: string;
  heuristic: string;
  experimentArm?: string | null;
  /** PANT-2956: a short hash of the routing policy the decision was scored under. */
  policyHash?: string | null;
  recordedAt?: string;
}

export interface ReportRouteOutcomeInput {
  decisionId: string;
  outcome?: string | null;
  actualCost?: number | null;
  metadata?: Record<string, JsonValue> | null;
  reportedAt?: string;
  dispatchedLane?: string | null;
  agent?: string | null;
  pass?: string | null;
  attributed?: boolean;
}

export interface RouteDecisionEntry {
  decisionId: string;
  requestSummary: JsonObject;
  candidateScores: CandidateScore[];
  result: RouteDecisionResult;
  chosenLane: string | null;
  policyVersion: string;
  heuristic: string;
  experimentArm: string | null;
  recordedAt: string;
  outcome: RouteOutcomeEntry | null;
}

/**
 * PANT-2956 (heimdall#138): what the caller asked for and which tier served
 * it, written onto the decision's row after the route is resolved. Every
 * field is optional; an omitted one is stored as null.
 */
export interface RouteTierSummaryInput {
  decisionId: string;
  priority?: string | null;
  tier_pin?: string | null;
  /** The best level the work class allows (premium > standard > economy); null with no level config. */
  tier_requested?: string | null;
  /** The level of the lane that served the decision; null with no lane. */
  tier_served?: string | null;
  downgrade_reason?: string | null;
  /** ISO time the caller started waiting for this work to dispatch. */
  queued_since?: string | null;
  /** recorded_at - queued_since in ms; null when queued_since wasn't sent. */
  wait_ms?: number | null;
  attempt?: number | null;
  candidate_lanes_sent?: readonly string[] | null;
  candidate_lanes_after_tier?: readonly string[] | null;
}

/** PANT-2956: one row of GET /routing-decisions. */
export interface RoutingDecisionRecord {
  decision_id: string;
  recorded_at: string;
  task_type: string | null;
  result: RouteDecisionResult;
  verdict: string | null;
  chosen_lane: string | null;
  work_class: string | null;
  priority: string | null;
  tier_pin: string | null;
  tier_requested: string | null;
  tier_served: string | null;
  downgrade_reason: string | null;
  queued_since: string | null;
  wait_ms: number | null;
  attempt: number | null;
  candidate_lanes_sent: string[] | null;
  candidate_lanes_after_tier: string[] | null;
  model: string | null;
  policy_version: string;
  policy_hash: string | null;
}

export interface RoutingDecisionQuery {
  work_class?: string;
  priority?: string;
  /** Inclusive lower bound on recorded_at (ISO). */
  since?: string;
  limit: number;
  /** An opaque cursor from a previous page's next_cursor. */
  cursor?: string | null;
}

export interface RoutingDecisionPage {
  decisions: RoutingDecisionRecord[];
  /** Pass back as `cursor` for the next (older) page; null on the last page. */
  next_cursor: string | null;
}

/** PANT-2956: decision counts for heimdall_route_verdicts_total. Nulls are reported as "none". */
export interface RouteVerdictCount {
  work_class: string;
  priority: string;
  verdict: string;
  tier_served: string;
  count: number;
}

export interface PremiumWaitHistogram {
  priority: string;
  /** Cumulative counts per upper bound in seconds. */
  buckets: Array<{ le: number; count: number }>;
  sum: number;
  count: number;
}

/** Upper bounds (seconds) for heimdall_premium_queue_wait_seconds. */
export const PREMIUM_WAIT_BUCKETS_SECONDS: readonly number[] = [1, 10, 60, 300, 900, 1800, 3600, 7200, 14400, 43200, 86400];

/**
 * PANT-2325: what a decision dispatched and why, written onto its ledger row
 * after the route is resolved (the scored strategy records the row before
 * the routed model is known).
 */
export interface RouteModelSelectionInput {
  decisionId: string;
  /** route | queue | no_route */
  verdict: string;
  /** The request's complexity (standard | complex). */
  complexity: string | null;
  work_class: string | null;
  /** The model dispatched; null with no lane. */
  model: string | null;
  /** The model the work class preferred at this complexity (or the lane's preferred model). */
  desired_model: string | null;
  /** Complexity routing's ModelSelectionReason; null when complexity routing didn't judge the decision. */
  model_reason: string | null;
  /** The cause type when `model` is a fallback away from `desired_model` (pacing | limit | model_disabled | not_served); else null. */
  fallback_type: string | null;
  /** The workspace/board the caller routed for (e.g. pantheon, firefly-events); null when not given. */
  workspace: string | null;
}

/** PANT-2325: one decision as the model-mix report reads it. */
export interface ModelMixRow {
  decision_id: string;
  recorded_at: string;
  result: RouteDecisionResult;
  chosen_lane: string | null;
  verdict: string | null;
  complexity: string | null;
  work_class: string | null;
  model: string | null;
  desired_model: string | null;
  model_reason: string | null;
  fallback_type: string | null;
  workspace: string | null;
}

export interface RouteOutcomeEntry {
  dispatchedLane: string | null;
  agent: string | null;
  pass: string | null;
  attributed: boolean;
  outcome: string | null;
  actualCost: number | null;
  metadata: JsonObject;
  reportedAt: string;
}

/**
 * heimdall#142 slice 4: one swap (preferred model -> another premium model on
 * the same lane) or swap-back, with the limit or toggle that caused it.
 */
export interface ModelSwapEventInput {
  event: "swap" | "swap_back";
  laneId: string;
  fromModel: string;
  toModel: string;
  /** The cause (limits or toggle) that started the swap; a swap-back carries the swap's cause. */
  cause: Record<string, JsonValue>;
  /** For a swap-back: why the preferred model is usable again. null for a swap. */
  resolution: string | null;
  recordedAt?: string;
}

export interface ModelSwapEventEntry {
  event: "swap" | "swap_back";
  laneId: string;
  fromModel: string;
  toModel: string;
  cause: JsonObject;
  resolution: string | null;
  recordedAt: string;
}

export interface RouteLedgerOptions {
  path?: string;
  database?: DatabaseSync;
  now?: () => Date;
}

interface DecisionRow {
  decision_id: string;
  request_summary: string;
  candidate_scores: string;
  result: RouteDecisionResult;
  chosen_lane: string | null;
  policy_version: string;
  heuristic: string;
  experiment_arm: string | null;
  recorded_at: string;
  outcome: string | null;
  actual_cost: number | null;
  metadata: string | null;
  reported_at: string | null;
  dispatched_lane: string | null;
  agent: string | null;
  pass: string | null;
  attributed: number;
}

const REQUEST_SUMMARY_KEYS = new Map<string, string>([
  ["task_type", "task_type"],
  ["taskType", "task_type"],
  ["estimated_cost", "estimated_cost"],
  ["estimatedCost", "estimated_cost"],
  ["capabilities", "capabilities"],
  ["constraints", "constraints"],
  ["experiment_subject", "experiment_subject"],
  ["experimentSubject", "experiment_subject"],
]);

const SENSITIVE_KEYS = new Set([
  "api_key",
  "apikey",
  "authorization",
  "body",
  "content",
  "credential",
  "credentials",
  "message",
  "messages",
  "password",
  "payload",
  "prompt",
  "raw_prompt",
  "secret",
  "text",
  "token",
  "tokens",
]);

const DECISION_SELECT = `SELECT
   d.decision_id,
   d.request_summary,
   d.candidate_scores,
   d.result,
   d.chosen_lane,
   d.policy_version,
   d.heuristic,
   d.experiment_arm,
   d.recorded_at,
   o.dispatched_lane, o.agent, o.pass, o.attributed,
   o.outcome,
   o.actual_cost,
   o.metadata,
   o.reported_at
 FROM routing_decisions d
 LEFT JOIN routing_outcomes o ON o.decision_id = d.decision_id`;

function decisionEntryFromRow(row: DecisionRow): RouteDecisionEntry {
  return {
    decisionId: row.decision_id,
    requestSummary: parseJson(row.request_summary) as JsonObject,
    candidateScores: parseJson(row.candidate_scores) as unknown as CandidateScore[],
    result: row.result,
    chosenLane: row.chosen_lane,
    policyVersion: row.policy_version,
    heuristic: row.heuristic,
    experimentArm: row.experiment_arm,
    recordedAt: row.recorded_at,
    outcome:
      row.reported_at === null
        ? null
        : {
            dispatchedLane: row.dispatched_lane,
            agent: row.agent,
            pass: row.pass,
            attributed: row.attributed === 1,
            outcome: row.outcome,
            actualCost: row.actual_cost,
            metadata: parseJson(row.metadata ?? "{}") as JsonObject,
            reportedAt: row.reported_at,
          },
  };
}

export class RouteLedger {
  private readonly db: DatabaseSync;
  private readonly ownsDatabase: boolean;
  private readonly now: () => Date;

  constructor(options: string | RouteLedgerOptions = ":memory:") {
    const normalized = typeof options === "string" ? { path: options } : options;

    this.db =
      normalized.database ??
      new DatabaseSync(normalized.path ?? ":memory:", { enableForeignKeyConstraints: true });
    this.ownsDatabase = normalized.database === undefined;
    // PANT-829: same shared-file contention as StateStore — wait for another
    // writer's lock instead of throwing SQLITE_BUSY. Only on connections we
    // open; a borrowed connection is configured by its owner.
    if (this.ownsDatabase) this.db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
    // heimdall#96 also relies on this: the ledger now shares StateStore's DB file.
    this.now = normalized.now ?? (() => new Date());
    this.db.exec(SCHEMA);
    this.migrate();
  }

  /** PANT-2325: adds the model-selection columns to a ledger created before them. */
  private migrate(): void {
    const existing = new Set(
      (this.db.prepare(`PRAGMA table_info(routing_decisions)`).all() as Array<{ name: string }>).map((column) => column.name),
    );
    for (const column of MODEL_SELECTION_COLUMNS) {
      if (!existing.has(column)) this.db.exec(`ALTER TABLE routing_decisions ADD COLUMN ${column} TEXT`);
    }
    for (const [column, type] of TIER_SUMMARY_COLUMNS) {
      if (!existing.has(column)) this.db.exec(`ALTER TABLE routing_decisions ADD COLUMN ${column} ${type}`);
    }
    const outcomeColumns = new Set(
      (this.db.prepare(`PRAGMA table_info(routing_outcomes)`).all() as Array<{ name: string }>).map((column) => column.name),
    );
    for (const [column, type] of [["dispatched_lane", "TEXT"], ["agent", "TEXT"], ["pass", "TEXT"], ["attributed", "INTEGER NOT NULL DEFAULT 0"]]) {
      if (!outcomeColumns.has(column)) this.db.exec(`ALTER TABLE routing_outcomes ADD COLUMN ${column} ${type}`);
    }
    this.migrateResultCheck();
  }

  /**
   * PANT-2956: a ledger created before "queue" has `CHECK (result IN
   * ('lane','no_route'))`. SQLite can't alter a CHECK, so the table is
   * rebuilt from its own stored definition with the wider CHECK, rows copied
   * as they are. Foreign keys are off for the swap, or dropping the old table
   * would cascade-delete every routing_outcomes row.
   */
  private migrateResultCheck(): void {
    const oldCheck = "('lane','no_route')";
    const tableSql = () =>
      (this.db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'routing_decisions'`).get() as { sql: string } | undefined)?.sql ?? "";
    if (!tableSql().includes(oldCheck)) return;

    const foreignKeys = (this.db.prepare(`PRAGMA foreign_keys`).get() as { foreign_keys: number }).foreign_keys;
    this.db.exec(`PRAGMA foreign_keys = OFF`);
    try {
      this.db.exec(`BEGIN IMMEDIATE`);
      try {
        // Another process sharing the file may have migrated it meanwhile.
        const sql = tableSql();
        if (sql.includes(oldCheck)) {
          const rebuilt = sql
            .replace(oldCheck, "('lane','no_route','queue')")
            .replace(/^CREATE TABLE\s+(?:"routing_decisions"|routing_decisions)/, "CREATE TABLE routing_decisions_pant2956");
          this.db.exec(rebuilt);
          this.db.exec(`INSERT INTO routing_decisions_pant2956 SELECT * FROM routing_decisions`);
          this.db.exec(`DROP TABLE routing_decisions`);
          this.db.exec(`ALTER TABLE routing_decisions_pant2956 RENAME TO routing_decisions`);
          this.db.exec(`CREATE INDEX IF NOT EXISTS idx_routing_decisions_recorded_at ON routing_decisions(recorded_at DESC)`);
        }
        this.db.exec(`COMMIT`);
      } catch (error) {
        this.db.exec(`ROLLBACK`);
        throw error;
      }
    } finally {
      if (foreignKeys) this.db.exec(`PRAGMA foreign_keys = ON`);
    }
  }

  /** PANT-2325: annotates a recorded decision with what it dispatched and why. False for an unknown decision id. */
  recordModelSelection(input: RouteModelSelectionInput): boolean {
    const result = this.db
      .prepare(
        `UPDATE routing_decisions
            SET verdict = ?, complexity = ?, work_class = ?, model = ?, desired_model = ?,
                model_reason = ?, fallback_type = ?, workspace = ?
          WHERE decision_id = ?`,
      )
      .run(
        input.verdict,
        input.complexity,
        input.work_class,
        input.model,
        input.desired_model,
        input.model_reason,
        input.fallback_type,
        input.workspace,
        input.decisionId,
      );
    return Number(result.changes) > 0;
  }

  /** PANT-2325: every decision in [sinceIso, untilIso), oldest first, with its model-selection columns. */
  listModelMixRows(sinceIso: string, untilIso: string, limit: number = 500_000): ModelMixRow[] {
    return this.db
      .prepare(
        `SELECT decision_id, recorded_at, result, chosen_lane, verdict, complexity, work_class, model,
                desired_model, model_reason, fallback_type, workspace
           FROM routing_decisions
          WHERE recorded_at >= ? AND recorded_at < ?
          ORDER BY recorded_at ASC
          LIMIT ?`,
      )
      .all(sinceIso, untilIso, limit) as unknown as ModelMixRow[];
  }

  recordDecision(decision: RecordRouteDecisionInput): void {
    const recordedAt = decision.recordedAt ?? this.now().toISOString();
    this.db
      .prepare(
        `INSERT INTO routing_decisions
           (decision_id, request_summary, candidate_scores, result, chosen_lane,
            policy_version, heuristic, experiment_arm, recorded_at, policy_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        decision.decisionId,
        stringifyJson(sanitizeRequestSummary(decision.requestSummary)),
        stringifyJson(decision.candidateScores),
        decision.result,
        decision.chosenLane,
        decision.policyVersion,
        decision.heuristic,
        decision.experimentArm ?? null,
        recordedAt,
        decision.policyHash ?? null,
      );
  }

  /** PANT-2956: writes a decision's tier summary onto its row. False for an unknown decision id. */
  recordTierSummary(input: RouteTierSummaryInput): boolean {
    const result = this.db
      .prepare(
        `UPDATE routing_decisions
            SET priority = ?, tier_pin = ?, tier_requested = ?, tier_served = ?, downgrade_reason = ?,
                queued_since = ?, wait_ms = ?, attempt = ?, candidate_lanes_sent = ?, candidate_lanes_after_tier = ?
          WHERE decision_id = ?`,
      )
      .run(
        input.priority ?? null,
        input.tier_pin ?? null,
        input.tier_requested ?? null,
        input.tier_served ?? null,
        input.downgrade_reason ?? null,
        input.queued_since ?? null,
        input.wait_ms ?? null,
        input.attempt ?? null,
        input.candidate_lanes_sent ? stringifyJson(input.candidate_lanes_sent) : null,
        input.candidate_lanes_after_tier ? stringifyJson(input.candidate_lanes_after_tier) : null,
        input.decisionId,
      );
    return Number(result.changes) > 0;
  }

  /**
   * PANT-2956: decisions newest first, filtered by work class, priority and
   * a recorded_at lower bound, paged by an opaque (recorded_at, decision_id)
   * cursor. Only the summarized request and tier fields are returned.
   */
  listRoutingDecisions(query: RoutingDecisionQuery): RoutingDecisionPage {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (query.work_class !== undefined) {
      where.push("work_class = ?");
      params.push(query.work_class);
    }
    if (query.priority !== undefined) {
      where.push("priority = ?");
      params.push(query.priority);
    }
    if (query.since !== undefined) {
      where.push("recorded_at >= ?");
      params.push(query.since);
    }
    if (query.cursor) {
      const after = decodeDecisionCursor(query.cursor);
      if (!after) throw new RangeError("invalid cursor");
      where.push("(recorded_at < ? OR (recorded_at = ? AND decision_id < ?))");
      params.push(after.recorded_at, after.recorded_at, after.decision_id);
    }
    const rows = this.db
      .prepare(
        `SELECT decision_id, recorded_at, request_summary, result, verdict, chosen_lane, work_class, priority,
                tier_pin, tier_requested, tier_served, downgrade_reason, queued_since, wait_ms, attempt,
                candidate_lanes_sent, candidate_lanes_after_tier, model, policy_version, policy_hash
           FROM routing_decisions
          ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
          ORDER BY recorded_at DESC, decision_id DESC
          LIMIT ?`,
      )
      .all(...params, query.limit + 1) as unknown as RoutingDecisionRow[];
    const page = rows.slice(0, query.limit).map(routingDecisionRecordFromRow);
    const last = page.at(-1);
    return {
      decisions: page,
      next_cursor: rows.length > query.limit && last ? encodeDecisionCursor(last) : null,
    };
  }

  /** PANT-2956: decision counts by work class, priority, verdict and tier served, for heimdall_route_verdicts_total. */
  getVerdictCounts(): RouteVerdictCount[] {
    // A row recorded before the verdict column has only `result`; lane maps to route.
    return this.db
      .prepare(
        `SELECT COALESCE(work_class, 'none') AS work_class,
                COALESCE(priority, 'none') AS priority,
                COALESCE(verdict, CASE result WHEN 'lane' THEN 'route' ELSE result END) AS verdict,
                COALESCE(tier_served, 'none') AS tier_served,
                COUNT(*) AS count
           FROM routing_decisions
          GROUP BY 1, 2, 3, 4
          ORDER BY 1, 2, 3, 4`,
      )
      .all() as unknown as RouteVerdictCount[];
  }

  /**
   * PANT-2956: how long premium work waited before it was served, by
   * priority. Counts decisions that requested premium, were routed, and
   * carried a queued_since (so wait_ms is known).
   */
  getPremiumWaitHistograms(bucketsSeconds: readonly number[] = PREMIUM_WAIT_BUCKETS_SECONDS): PremiumWaitHistogram[] {
    const rows = this.db
      .prepare(
        `SELECT COALESCE(priority, 'none') AS priority, wait_ms
           FROM routing_decisions
          WHERE tier_requested = 'premium' AND verdict IN ('route', 'downgrade') AND wait_ms IS NOT NULL`,
      )
      .all() as unknown as Array<{ priority: string; wait_ms: number }>;
    const byPriority = new Map<string, number[]>();
    for (const row of rows) {
      const waits = byPriority.get(row.priority) ?? [];
      waits.push(Math.max(0, row.wait_ms) / 1000);
      byPriority.set(row.priority, waits);
    }
    return [...byPriority.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([priority, waits]) => ({
        priority,
        buckets: bucketsSeconds.map((le) => ({ le, count: waits.filter((wait) => wait <= le).length })),
        sum: waits.reduce((total, wait) => total + wait, 0),
        count: waits.length,
      }));
  }

  /** PANT-2956: decisions that wanted premium and got a queue verdict, by priority (heimdall_premium_starved_total). */
  getPremiumStarvedCounts(): Array<{ priority: string; count: number }> {
    return this.db
      .prepare(
        `SELECT COALESCE(priority, 'none') AS priority, COUNT(*) AS count
           FROM routing_decisions
          WHERE tier_requested = 'premium' AND COALESCE(verdict, result) = 'queue'
          GROUP BY 1
          ORDER BY 1`,
      )
      .all() as unknown as Array<{ priority: string; count: number }>;
  }

  reportOutcome(outcome: ReportRouteOutcomeInput): boolean {
    const existing = this.db
      .prepare(`SELECT decision_id FROM routing_decisions WHERE decision_id = ?`)
      .get(outcome.decisionId);
    if (!existing) return false;

    const reportedAt = outcome.reportedAt ?? this.now().toISOString();
    this.db
      .prepare(
        `INSERT INTO routing_outcomes
           (decision_id, outcome, actual_cost, metadata, reported_at, dispatched_lane, agent, pass, attributed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(decision_id) DO UPDATE SET
           dispatched_lane = excluded.dispatched_lane,
           agent = excluded.agent,
           pass = excluded.pass,
           attributed = excluded.attributed,
           outcome = excluded.outcome,
           actual_cost = excluded.actual_cost,
           metadata = excluded.metadata,
           reported_at = excluded.reported_at`,
      )
      .run(
        outcome.decisionId,
        outcome.outcome ?? null,
        outcome.actualCost ?? null,
        stringifyJson(outcome.metadata ?? {}),
        reportedAt,
        outcome.dispatchedLane ?? null,
        outcome.agent ?? null,
        outcome.pass ?? null,
        outcome.attributed ? 1 : 0,
      );

    return true;
  }

  getDecision(decisionId: string): RouteDecisionEntry | null {
    const row = this.db
      .prepare(`${DECISION_SELECT} WHERE d.decision_id = ?`)
      .get(decisionId) as unknown as DecisionRow | undefined;
    return row ? decisionEntryFromRow(row) : null;
  }

  /**
   * PANT-1567: every decision recorded at or after `sinceIso` (oldest first), with its outcome
   * when one was reported. The weekly bake-off reads model/lane/task outcomes from here.
   */
  listDecisionsSince(sinceIso: string, limit: number = 100_000): RouteDecisionEntry[] {
    const rows = this.db
      .prepare(`${DECISION_SELECT} WHERE d.recorded_at >= ? ORDER BY d.recorded_at ASC LIMIT ?`)
      .all(sinceIso, limit) as unknown as DecisionRow[];
    return rows.map(decisionEntryFromRow);
  }

  /** hdl-ot-03: grouped decision counts by result ("lane" | "no_route" | "queue") — used by GET /metrics. */
  getDecisionCounts(): Array<{ result: RouteDecisionResult; count: number }> {
    const rows = this.db
      .prepare(`SELECT result, COUNT(*) as count FROM routing_decisions GROUP BY result`)
      .all() as unknown as Array<{ result: RouteDecisionResult; count: number }>;
    return rows;
  }

  /** heimdall#142 slice 4: logs one swap or swap-back. */
  recordModelSwapEvent(input: ModelSwapEventInput): void {
    this.db
      .prepare(
        `INSERT INTO model_swap_events (event, lane_id, from_model, to_model, cause, resolution, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.event,
        input.laneId,
        input.fromModel,
        input.toModel,
        stringifyJson(sanitizeJsonValue(input.cause) ?? {}),
        input.resolution,
        input.recordedAt ?? this.now().toISOString(),
      );
  }

  /** heimdall#142 slice 4: the most recent swaps and swap-backs, newest first. */
  listModelSwapEvents(limit: number = 50): ModelSwapEventEntry[] {
    const rows = this.db
      .prepare(
        `SELECT event, lane_id, from_model, to_model, cause, resolution, recorded_at
         FROM model_swap_events ORDER BY recorded_at DESC, id DESC LIMIT ?`,
      )
      .all(limit) as unknown as Array<{
        event: "swap" | "swap_back";
        lane_id: string;
        from_model: string;
        to_model: string;
        cause: string;
        resolution: string | null;
        recorded_at: string;
      }>;
    return rows.map((row) => ({
      event: row.event,
      laneId: row.lane_id,
      fromModel: row.from_model,
      toModel: row.to_model,
      cause: parseJson(row.cause) as JsonObject,
      resolution: row.resolution,
      recordedAt: row.recorded_at,
    }));
  }

  close(): void {
    if (this.ownsDatabase) this.db.close();
  }
}

interface RoutingDecisionRow {
  decision_id: string;
  recorded_at: string;
  request_summary: string;
  result: RouteDecisionResult;
  verdict: string | null;
  chosen_lane: string | null;
  work_class: string | null;
  priority: string | null;
  tier_pin: string | null;
  tier_requested: string | null;
  tier_served: string | null;
  downgrade_reason: string | null;
  queued_since: string | null;
  wait_ms: number | null;
  attempt: number | null;
  candidate_lanes_sent: string | null;
  candidate_lanes_after_tier: string | null;
  model: string | null;
  policy_version: string;
  policy_hash: string | null;
}

function routingDecisionRecordFromRow(row: RoutingDecisionRow): RoutingDecisionRecord {
  const summary = parseJson(row.request_summary) as JsonObject;
  return {
    decision_id: row.decision_id,
    recorded_at: row.recorded_at,
    task_type: typeof summary.task_type === "string" ? summary.task_type : null,
    result: row.result,
    verdict: row.verdict,
    chosen_lane: row.chosen_lane,
    work_class: row.work_class,
    priority: row.priority,
    tier_pin: row.tier_pin,
    tier_requested: row.tier_requested,
    tier_served: row.tier_served,
    downgrade_reason: row.downgrade_reason,
    queued_since: row.queued_since,
    wait_ms: row.wait_ms === null ? null : Number(row.wait_ms),
    attempt: row.attempt === null ? null : Number(row.attempt),
    candidate_lanes_sent: row.candidate_lanes_sent === null ? null : (parseJson(row.candidate_lanes_sent) as string[]),
    candidate_lanes_after_tier: row.candidate_lanes_after_tier === null ? null : (parseJson(row.candidate_lanes_after_tier) as string[]),
    model: row.model,
    policy_version: row.policy_version,
    policy_hash: row.policy_hash,
  };
}

function encodeDecisionCursor(record: Pick<RoutingDecisionRecord, "recorded_at" | "decision_id">): string {
  return Buffer.from(JSON.stringify([record.recorded_at, record.decision_id])).toString("base64url");
}

function decodeDecisionCursor(cursor: string): { recorded_at: string; decision_id: string } | null {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as unknown;
    if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === "string" && typeof parsed[1] === "string") {
      return { recorded_at: parsed[0], decision_id: parsed[1] };
    }
  } catch {
    // fall through
  }
  return null;
}

function sanitizeRequestSummary(summary: RouteRequestSummary): JsonObject {
  const sanitized: JsonObject = {};
  for (const [key, value] of Object.entries(summary)) {
    const persistedKey = REQUEST_SUMMARY_KEYS.get(key);
    if (!persistedKey) continue;

    const sanitizedValue = sanitizeJsonValue(value);
    if (sanitizedValue !== undefined) sanitized[persistedKey] = sanitizedValue;
  }
  return sanitized;
}

function sanitizeJsonValue(value: unknown): JsonValue | undefined {
  if (value === null) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (Array.isArray(value)) {
    return value
      .map((item) => sanitizeJsonValue(item))
      .filter((item): item is JsonValue => item !== undefined);
  }
  if (typeof value === "object") {
    const sanitized: JsonObject = {};
    for (const [key, nestedValue] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveKey(key)) continue;

      const sanitizedValue = sanitizeJsonValue(nestedValue);
      if (sanitizedValue !== undefined) sanitized[key] = sanitizedValue;
    }
    return sanitized;
  }
  return undefined;
}

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEYS.has(key.toLowerCase().replaceAll("-", "_"));
}

function stringifyJson(value: unknown): string {
  return JSON.stringify(value);
}

function parseJson(value: string): JsonValue {
  return JSON.parse(value) as JsonValue;
}
