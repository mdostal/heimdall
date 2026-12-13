import { DatabaseSync } from "node:sqlite";
import { SQLITE_BUSY_TIMEOUT_MS } from "../state-store.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS routing_decisions (
  decision_id TEXT PRIMARY KEY,
  request_summary TEXT NOT NULL,
  candidate_scores TEXT NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('lane','no_route')),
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

export type RouteDecisionResult = "lane" | "no_route";

export interface RecordRouteDecisionInput {
  decisionId: string;
  requestSummary: RouteRequestSummary;
  candidateScores: readonly CandidateScore[];
  result: RouteDecisionResult;
  chosenLane: string | null;
  policyVersion: string;
  heuristic: string;
  experimentArm?: string | null;
  recordedAt?: string;
}

export interface ReportRouteOutcomeInput {
  decisionId: string;
  outcome?: string | null;
  actualCost?: number | null;
  metadata?: Record<string, JsonValue> | null;
  reportedAt?: string;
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
            policy_version, heuristic, experiment_arm, recorded_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      );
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
           (decision_id, outcome, actual_cost, metadata, reported_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(decision_id) DO UPDATE SET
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

  /** hdl-ot-03: grouped decision counts by result ("lane" | "no_route") — used by GET /metrics. */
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
