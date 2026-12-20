import type { TraceEvent } from "../src/types.js";

export function event(
  partial: Partial<TraceEvent> & Pick<TraceEvent, "type" | "stepId">
): TraceEvent {
  return {
    runId: partial.runId ?? "run-1",
    timestamp: partial.timestamp ?? "2026-01-01T00:00:00.000Z",
    payload: partial.payload ?? {},
    ...partial,
  };
}

export function createClock(start = "2026-01-01T00:00:00.000Z"): () => string {
  let tick = Date.parse(start);
  return () => {
    const iso = new Date(tick).toISOString();
    tick += 1000;
    return iso;
  };
}
