import {
  applyTraceEvent,
  createInitialProjection,
  projectionFromSummary,
  toRunSummary,
  type RunProjectionState,
} from "./projection.js";
import type {
  RunQueryFilter,
  SagaRunSummary,
  TraceEvent,
  TraceStore,
} from "./types.js";

interface StoredRunState {
  traces: TraceEvent[];
  summary: SagaRunSummary;
}

export class MemoryTraceStore implements TraceStore {
  private readonly runs = new Map<string, StoredRunState>();

  async append(runId: string, events: TraceEvent[]): Promise<TraceEvent[]> {
    if (events.length === 0) return [];

    const existing = this.runs.get(runId);
    let nextSeq = existing ? existing.traces.length : 0;
    let projection: RunProjectionState = existing
      ? projectionFromSummary(existing.summary)
      : createInitialProjection(events[0]);

    const persisted: TraceEvent[] = [];
    const traces = existing ? [...existing.traces] : [];

    for (const ev of events) {
      nextSeq += 1;
      projection = applyTraceEvent(projection, ev);

      const clonedPayload = structuredClone(ev.payload ?? null);
      const record: TraceEvent = {
        ...ev,
        runId,
        workflowName: projection.workflowName,
        seq: nextSeq,
        transientError: Boolean(ev.transientError),
        payload: clonedPayload,
      };
      traces.push(record);
      persisted.push(structuredClone(record));
    }

    this.runs.set(runId, {
      traces,
      summary: toRunSummary(runId, projection),
    });
    return persisted;
  }

  async read(runId: string): Promise<TraceEvent[]> {
    const state = this.runs.get(runId);
    if (!state) return [];
    return state.traces.map((ev) => structuredClone(ev));
  }

  async getRun(runId: string): Promise<SagaRunSummary | null> {
    const state = this.runs.get(runId);
    return state ? { ...state.summary } : null;
  }

  async listRuns(filter: RunQueryFilter = {}): Promise<SagaRunSummary[]> {
    const statusSet = filter.statuses ? new Set(filter.statuses) : null;
    const offset = filter.offset ?? 0;
    const limit = filter.limit ?? 50;

    return Array.from(this.runs.values())
      .map((s) => s.summary)
      .filter((s) => {
        if (statusSet && statusSet.size > 0 && !statusSet.has(s.status)) return false;
        if (filter.workflowName && s.workflowName !== filter.workflowName) return false;
        return true;
      })
      .sort(
        (a, b) =>
          b.lastActivityAt.localeCompare(a.lastActivityAt) || a.runId.localeCompare(b.runId)
      )
      .slice(offset, offset + limit)
      .map((s) => ({ ...s }));
  }

  async listQuarantinedRuns(limit = 50): Promise<SagaRunSummary[]> {
    return this.listRuns({ statuses: ["quarantined"], limit });
  }

  async listCompensationFailedRuns(limit = 50): Promise<SagaRunSummary[]> {
    return Array.from(this.runs.values())
      .map((s) => s.summary)
      .filter((s) => s.status === "compensation_failed" || s.compensationFailures > 0)
      .sort(
        (a, b) =>
          b.lastActivityAt.localeCompare(a.lastActivityAt) || a.runId.localeCompare(b.runId)
      )
      .slice(0, limit)
      .map((s) => ({ ...s }));
  }

  async listStalledRuns(olderThanIso: string, limit = 50): Promise<SagaRunSummary[]> {
    return Array.from(this.runs.values())
      .map((s) => s.summary)
      .filter((s) => s.status === "running" && s.lastActivityAt <= olderThanIso)
      .sort(
        (a, b) =>
          a.lastActivityAt.localeCompare(b.lastActivityAt) || a.runId.localeCompare(b.runId)
      )
      .slice(0, limit)
      .map((s) => ({ ...s }));
  }

  close(): void {
    this.runs.clear();
  }
}
