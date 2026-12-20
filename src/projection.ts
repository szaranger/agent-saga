import type { SagaRunStatus, SagaRunSummary, TraceEvent } from "./types.js";

export interface RunProjectionState {
  workflowName: string;
  status: SagaRunStatus;
  startedAt: string;
  lastActivityAt: string;
  completedAt: string | null;
  eventCount: number;
  pendingSteps: number;
  divergenceCount: number;
  compensationFailures: number;
  lastError: string | null;
}

function payloadWorkflowName(payload: unknown): string | undefined {
  if (payload && typeof payload === "object" && "workflowName" in payload) {
    const value = (payload as { workflowName?: unknown }).workflowName;
    if (typeof value === "string") return value;
  }
  return undefined;
}

function errorMessage(payload: unknown, fallback: string): string {
  if (payload && typeof payload === "object" && "error" in payload) {
    const error = (payload as { error?: { message?: unknown } }).error;
    if (error && typeof error.message === "string") return error.message;
  }
  return fallback;
}

export function createInitialProjection(
  firstEvent: TraceEvent,
  existing?: RunProjectionState | null
): RunProjectionState {
  const payloadWorkflow = payloadWorkflowName(firstEvent.payload);
  return {
    workflowName:
      existing?.workflowName ?? firstEvent.workflowName ?? payloadWorkflow ?? "unknown",
    status: existing?.status ?? "running",
    startedAt: existing?.startedAt ?? firstEvent.timestamp,
    lastActivityAt: existing?.lastActivityAt ?? firstEvent.timestamp,
    completedAt: existing?.completedAt ?? null,
    eventCount: existing?.eventCount ?? 0,
    pendingSteps: existing?.pendingSteps ?? 0,
    divergenceCount: existing?.divergenceCount ?? 0,
    compensationFailures: existing?.compensationFailures ?? 0,
    lastError: existing?.lastError ?? null,
  };
}

export function applyTraceEvent(
  state: RunProjectionState,
  event: TraceEvent
): RunProjectionState {
  const next: RunProjectionState = {
    ...state,
    eventCount: state.eventCount + 1,
    lastActivityAt: event.timestamp,
    workflowName: event.workflowName ?? state.workflowName,
  };

  switch (event.type) {
    case "RUN_STARTED": {
      const workflowName = payloadWorkflowName(event.payload);
      if (workflowName) next.workflowName = workflowName;
      if (next.status !== "compensation_failed") {
        next.status = "running";
        next.completedAt = null;
      }
      break;
    }
    case "EFFECT_DISPATCHED": {
      next.pendingSteps += 1;
      break;
    }
    case "EFFECT_SUCCEEDED":
    case "EFFECT_FAILED":
    case "RECONCILIATION_RESOLVED": {
      next.pendingSteps = Math.max(0, next.pendingSteps - 1);
      if (event.type === "EFFECT_FAILED") {
        next.lastError = errorMessage(event.payload, "effect_failed");
      }
      break;
    }
    case "REPLAY_DIVERGENCE": {
      next.divergenceCount += 1;
      const payload = event.payload as { reason?: string; priorError?: string } | null;
      if (
        payload?.reason === "quarantined_prior_failure" ||
        payload?.reason === "zombie_quarantined"
      ) {
        next.status = "quarantined";
        next.lastError = payload.priorError ?? payload.reason;
      }
      break;
    }
    case "COMPENSATION_FAILED": {
      next.compensationFailures += 1;
      next.status = "compensation_failed";
      next.lastError = errorMessage(event.payload, "compensation_failed");
      break;
    }
    case "RUN_ABORTED": {
      const payload = event.payload as {
        error?: { message?: string };
        compensationStatus?: string;
      } | null;
      next.completedAt = event.timestamp;
      next.lastError = payload?.error?.message ?? next.lastError;
      if (next.compensationFailures > 0 || payload?.compensationStatus === "failed") {
        next.status = "compensation_failed";
      } else if (next.status !== "quarantined") {
        next.status = "compensated";
      }
      break;
    }
    case "RUN_COMPLETED": {
      next.completedAt = event.timestamp;
      if (next.compensationFailures === 0 && next.divergenceCount === 0) {
        next.status = "completed";
        next.lastError = null;
      }
      break;
    }
    default:
      break;
  }

  return next;
}

export function toRunSummary(runId: string, state: RunProjectionState): SagaRunSummary {
  return {
    runId,
    workflowName: state.workflowName,
    status: state.status,
    startedAt: state.startedAt,
    lastActivityAt: state.lastActivityAt,
    completedAt: state.completedAt,
    eventCount: state.eventCount,
    pendingSteps: state.pendingSteps,
    divergenceCount: state.divergenceCount,
    compensationFailures: state.compensationFailures,
    lastError: state.lastError,
  };
}

export function projectionFromSummary(summary: SagaRunSummary): RunProjectionState {
  return {
    workflowName: summary.workflowName,
    status: summary.status,
    startedAt: summary.startedAt,
    lastActivityAt: summary.lastActivityAt,
    completedAt: summary.completedAt,
    eventCount: summary.eventCount,
    pendingSteps: summary.pendingSteps,
    divergenceCount: summary.divergenceCount,
    compensationFailures: summary.compensationFailures,
    lastError: summary.lastError,
  };
}
