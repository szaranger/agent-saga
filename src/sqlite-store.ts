import Database from "better-sqlite3";
import {
  applyTraceEvent,
  createInitialProjection,
  toRunSummary,
  type RunProjectionState,
} from "./projection.js";
import type {
  RunQueryFilter,
  SagaRunStatus,
  SagaRunSummary,
  TraceEvent,
  TraceEventType,
  TraceStore,
} from "./types.js";

export type {
  RunQueryFilter,
  SagaRunStatus,
  SagaRunSummary,
  TraceEvent,
  TraceEventType,
  TraceStore,
} from "./types.js";
export { hashInput } from "./hash.js";

interface RunRow {
  run_id: string;
  workflow_name: string;
  status: SagaRunStatus;
  started_at: string;
  last_activity_at: string;
  completed_at: string | null;
  event_count: number;
  pending_steps: number;
  divergence_count: number;
  compensation_failures: number;
  last_error: string | null;
}

export class SqliteTraceStore implements TraceStore {
  private readonly db: Database.Database;

  constructor(filename = ":memory:") {
    this.db = new Database(filename);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.db.pragma("busy_timeout = 5000");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS saga_traces (
        run_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        timestamp TEXT NOT NULL,
        type TEXT NOT NULL,
        step_id TEXT NOT NULL,
        idempotency_key TEXT,
        input_hash TEXT,
        transient_error INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT NOT NULL,
        PRIMARY KEY (run_id, seq)
      );

      CREATE INDEX IF NOT EXISTS idx_saga_traces_step
        ON saga_traces (run_id, step_id);

      CREATE TABLE IF NOT EXISTS saga_runs (
        run_id TEXT PRIMARY KEY,
        workflow_name TEXT NOT NULL,
        status TEXT NOT NULL CHECK (
          status IN ('running', 'completed', 'compensated', 'compensation_failed', 'quarantined')
        ),
        started_at TEXT NOT NULL,
        last_activity_at TEXT NOT NULL,
        completed_at TEXT,
        event_count INTEGER NOT NULL DEFAULT 0,
        pending_steps INTEGER NOT NULL DEFAULT 0,
        divergence_count INTEGER NOT NULL DEFAULT 0,
        compensation_failures INTEGER NOT NULL DEFAULT 0,
        last_error TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_saga_runs_status_activity
        ON saga_runs (status, last_activity_at DESC);

      CREATE INDEX IF NOT EXISTS idx_saga_runs_workflow_status
        ON saga_runs (workflow_name, status, last_activity_at DESC);

      CREATE INDEX IF NOT EXISTS idx_saga_runs_comp_failures
        ON saga_runs (compensation_failures, last_activity_at DESC)
        WHERE compensation_failures > 0;

      CREATE INDEX IF NOT EXISTS idx_saga_runs_divergences
        ON saga_runs (divergence_count, last_activity_at DESC)
        WHERE divergence_count > 0;
    `);
  }

  async append(runId: string, events: TraceEvent[]): Promise<TraceEvent[]> {
    if (events.length === 0) return [];

    const insertTraceStmt = this.db.prepare(`
      INSERT INTO saga_traces (
        run_id, seq, timestamp, type, step_id,
        idempotency_key, input_hash, transient_error, payload_json
      ) VALUES (
        @run_id, @seq, @timestamp, @type, @step_id,
        @idempotency_key, @input_hash, @transient_error, @payload_json
      )
    `);

    const maxSeqStmt = this.db.prepare(
      `SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM saga_traces WHERE run_id = ?`
    );

    const getRunStmt = this.db.prepare(`
      SELECT
        run_id, workflow_name, status, started_at, last_activity_at,
        completed_at, event_count, pending_steps, divergence_count,
        compensation_failures, last_error
      FROM saga_runs
      WHERE run_id = ?
    `);

    const upsertRunStmt = this.db.prepare(`
      INSERT INTO saga_runs (
        run_id, workflow_name, status, started_at, last_activity_at,
        completed_at, event_count, pending_steps, divergence_count,
        compensation_failures, last_error
      ) VALUES (
        @run_id, @workflow_name, @status, @started_at, @last_activity_at,
        @completed_at, @event_count, @pending_steps, @divergence_count,
        @compensation_failures, @last_error
      )
      ON CONFLICT(run_id) DO UPDATE SET
        workflow_name = excluded.workflow_name,
        status = excluded.status,
        last_activity_at = excluded.last_activity_at,
        completed_at = excluded.completed_at,
        event_count = excluded.event_count,
        pending_steps = excluded.pending_steps,
        divergence_count = excluded.divergence_count,
        compensation_failures = excluded.compensation_failures,
        last_error = excluded.last_error
    `);

    const tx = this.db.transaction((batch: TraceEvent[]) => {
      const { maxSeq } = maxSeqStmt.get(runId) as { maxSeq: number };
      let nextSeq = maxSeq;
      const persisted: TraceEvent[] = [];

      const existing = getRunStmt.get(runId) as RunRow | undefined;
      let projection: RunProjectionState = existing
        ? {
            workflowName: existing.workflow_name,
            status: existing.status,
            startedAt: existing.started_at,
            lastActivityAt: existing.last_activity_at,
            completedAt: existing.completed_at,
            eventCount: existing.event_count,
            pendingSteps: existing.pending_steps,
            divergenceCount: existing.divergence_count,
            compensationFailures: existing.compensation_failures,
            lastError: existing.last_error,
          }
        : createInitialProjection(batch[0]);

      for (const ev of batch) {
        nextSeq += 1;
        projection = applyTraceEvent(projection, ev);

        insertTraceStmt.run({
          run_id: runId,
          seq: nextSeq,
          timestamp: ev.timestamp,
          type: ev.type,
          step_id: ev.stepId,
          idempotency_key: ev.idempotencyKey ?? null,
          input_hash: ev.inputHash ?? null,
          transient_error: ev.transientError ? 1 : 0,
          payload_json: JSON.stringify(ev.payload ?? null),
        });
        persisted.push({
          ...ev,
          runId,
          workflowName: projection.workflowName,
          seq: nextSeq,
          transientError: Boolean(ev.transientError),
        });
      }

      const summary = toRunSummary(runId, projection);
      upsertRunStmt.run({
        run_id: runId,
        workflow_name: summary.workflowName,
        status: summary.status,
        started_at: summary.startedAt,
        last_activity_at: summary.lastActivityAt,
        completed_at: summary.completedAt,
        event_count: summary.eventCount,
        pending_steps: summary.pendingSteps,
        divergence_count: summary.divergenceCount,
        compensation_failures: summary.compensationFailures,
        last_error: summary.lastError,
      });

      return persisted;
    });

    return tx.immediate(events);
  }

  async read(runId: string): Promise<TraceEvent[]> {
    const summary = await this.getRun(runId);
    const rows = this.db
      .prepare(
        `SELECT run_id, seq, timestamp, type, step_id,
                idempotency_key, input_hash, transient_error, payload_json
         FROM saga_traces
         WHERE run_id = ?
         ORDER BY seq ASC`
      )
      .all(runId) as Array<{
      run_id: string;
      seq: number;
      timestamp: string;
      type: TraceEventType;
      step_id: string;
      idempotency_key: string | null;
      input_hash: string | null;
      transient_error: number;
      payload_json: string;
    }>;

    return rows.map((r) => ({
      runId: r.run_id,
      workflowName: summary?.workflowName,
      seq: r.seq,
      timestamp: r.timestamp,
      type: r.type,
      stepId: r.step_id,
      idempotencyKey: r.idempotency_key ?? undefined,
      inputHash: r.input_hash ?? undefined,
      transientError: r.transient_error === 1,
      payload: parsePayload(r.payload_json),
    }));
  }

  async getRun(runId: string): Promise<SagaRunSummary | null> {
    const row = this.db
      .prepare(
        `SELECT
          run_id, workflow_name, status, started_at, last_activity_at,
          completed_at, event_count, pending_steps, divergence_count,
          compensation_failures, last_error
         FROM saga_runs
         WHERE run_id = ?`
      )
      .get(runId) as Record<string, unknown> | undefined;

    return row ? this.mapRunRow(row) : null;
  }

  async listRuns(filter: RunQueryFilter = {}): Promise<SagaRunSummary[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filter.statuses && filter.statuses.length > 0) {
      clauses.push(`status IN (${filter.statuses.map(() => "?").join(", ")})`);
      params.push(...filter.statuses);
    }
    if (filter.workflowName) {
      clauses.push(`workflow_name = ?`);
      params.push(filter.workflowName);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = filter.limit ?? 50;
    const offset = filter.offset ?? 0;

    const rows = this.db
      .prepare(
        `SELECT
          run_id, workflow_name, status, started_at, last_activity_at,
          completed_at, event_count, pending_steps, divergence_count,
          compensation_failures, last_error
         FROM saga_runs
         ${where}
         ORDER BY last_activity_at DESC, run_id ASC
         LIMIT ? OFFSET ?`
      )
      .all(...params, limit, offset) as Array<Record<string, unknown>>;

    return rows.map((r) => this.mapRunRow(r));
  }

  async listQuarantinedRuns(limit = 50): Promise<SagaRunSummary[]> {
    return this.listRuns({ statuses: ["quarantined"], limit });
  }

  async listCompensationFailedRuns(limit = 50): Promise<SagaRunSummary[]> {
    const rows = this.db
      .prepare(
        `SELECT
          run_id, workflow_name, status, started_at, last_activity_at,
          completed_at, event_count, pending_steps, divergence_count,
          compensation_failures, last_error
         FROM saga_runs
         WHERE status = 'compensation_failed' OR compensation_failures > 0
         ORDER BY last_activity_at DESC, run_id ASC
         LIMIT ?`
      )
      .all(limit) as Array<Record<string, unknown>>;

    return rows.map((r) => this.mapRunRow(r));
  }

  async listStalledRuns(olderThanIso: string, limit = 50): Promise<SagaRunSummary[]> {
    const rows = this.db
      .prepare(
        `SELECT
          run_id, workflow_name, status, started_at, last_activity_at,
          completed_at, event_count, pending_steps, divergence_count,
          compensation_failures, last_error
         FROM saga_runs
         WHERE status = 'running'
           AND last_activity_at <= ?
         ORDER BY last_activity_at ASC, run_id ASC
         LIMIT ?`
      )
      .all(olderThanIso, limit) as Array<Record<string, unknown>>;

    return rows.map((r) => this.mapRunRow(r));
  }

  close(): void {
    this.db.close();
  }

  private mapRunRow(r: Record<string, unknown>): SagaRunSummary {
    return {
      runId: String(r.run_id),
      workflowName: String(r.workflow_name),
      status: r.status as SagaRunStatus,
      startedAt: String(r.started_at),
      lastActivityAt: String(r.last_activity_at),
      completedAt: (r.completed_at as string | null) ?? null,
      eventCount: Number(r.event_count),
      pendingSteps: Number(r.pending_steps),
      divergenceCount: Number(r.divergence_count),
      compensationFailures: Number(r.compensation_failures),
      lastError: (r.last_error as string | null) ?? null,
    };
  }
}

function parsePayload(payloadJson: string): unknown {
  try {
    return JSON.parse(payloadJson);
  } catch {
    return { error: { message: "invalid_payload_json" }, raw: payloadJson };
  }
}
