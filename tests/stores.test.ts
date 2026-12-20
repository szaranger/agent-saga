import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryTraceStore } from "../src/memory-store.js";
import { SqliteTraceStore } from "../src/sqlite-store.js";
import type { TraceStore } from "../src/types.js";
import { event } from "./helpers.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function sqliteStore(): SqliteTraceStore {
  const dir = mkdtempSync(join(tmpdir(), "agent-saga-"));
  tempDirs.push(dir);
  return new SqliteTraceStore(join(dir, "trace.sqlite"));
}

async function seed(store: TraceStore): Promise<void> {
  await store.append("run-1", [
    event({
      type: "RUN_STARTED",
      stepId: "_run",
      payload: { workflowName: "checkout" },
    }),
    event({
      type: "EFFECT_DISPATCHED",
      stepId: "charge",
      timestamp: "2026-01-01T00:00:01.000Z",
      inputHash: "abc",
      payload: { input: { amount: 10 } },
    }),
    event({
      type: "EFFECT_SUCCEEDED",
      stepId: "charge",
      timestamp: "2026-01-01T00:00:02.000Z",
      payload: { result: { id: "ch_1" } },
    }),
  ]);
}

describe.each([
  ["memory", () => new MemoryTraceStore()],
  ["sqlite", sqliteStore],
] as const)("%s store", (_name, create) => {
  it("projects a successful run and lists it", async () => {
    const store = create();
    await seed(store);

    const summary = await store.getRun("run-1");
    expect(summary).toMatchObject({
      runId: "run-1",
      workflowName: "checkout",
      status: "running",
      eventCount: 3,
      pendingSteps: 0,
    });

    const listed = await store.listRuns({ workflowName: "checkout" });
    expect(listed).toHaveLength(1);

    const trace = await store.read("run-1");
    expect(trace.map((item) => item.type)).toEqual([
      "RUN_STARTED",
      "EFFECT_DISPATCHED",
      "EFFECT_SUCCEEDED",
    ]);
    expect(trace[0]?.seq).toBe(1);
    store.close();
  });

  it("keeps compensation_failed distinct from compensated", async () => {
    const store = create();
    await store.append("run-fail", [
      event({
        runId: "run-fail",
        type: "RUN_STARTED",
        stepId: "_run",
        payload: { workflowName: "checkout" },
      }),
      event({
        runId: "run-fail",
        type: "COMPENSATION_FAILED",
        stepId: "charge",
        timestamp: "2026-01-01T00:00:01.000Z",
        payload: { error: { message: "refund failed" } },
      }),
      event({
        runId: "run-fail",
        type: "RUN_ABORTED",
        stepId: "_run",
        timestamp: "2026-01-01T00:00:02.000Z",
        payload: { error: { message: "boom" }, compensationStatus: "failed" },
      }),
      event({
        runId: "run-fail",
        type: "RUN_COMPLETED",
        stepId: "_run",
        timestamp: "2026-01-01T00:00:03.000Z",
        payload: { result: null },
      }),
    ]);

    const summary = await store.getRun("run-fail");
    expect(summary?.status).toBe("compensation_failed");
    expect(summary?.compensationFailures).toBe(1);
    expect(await store.listCompensationFailedRuns()).toHaveLength(1);
    store.close();
  });

  it("quarantines zombie and prior-failure divergences", async () => {
    const store = create();
    await store.append("run-z", [
      event({
        runId: "run-z",
        type: "RUN_STARTED",
        stepId: "_run",
        payload: { workflowName: "checkout" },
      }),
      event({
        runId: "run-z",
        type: "REPLAY_DIVERGENCE",
        stepId: "charge",
        timestamp: "2026-01-01T00:00:01.000Z",
        payload: { reason: "zombie_quarantined", priorError: "incomplete dispatch" },
      }),
    ]);

    const summary = await store.getRun("run-z");
    expect(summary?.status).toBe("quarantined");
    expect(summary?.divergenceCount).toBe(1);
    expect(await store.listQuarantinedRuns()).toHaveLength(1);
    store.close();
  });
});

describe("store parity", () => {
  it("returns matching summaries for the same event sequence", async () => {
    const memory = new MemoryTraceStore();
    const sqlite = sqliteStore();
    const events = [
      event({
        type: "RUN_STARTED",
        stepId: "_run",
        payload: { workflowName: "notify" },
      }),
      event({
        type: "EFFECT_DISPATCHED",
        stepId: "email",
        timestamp: "2026-01-01T00:00:01.000Z",
      }),
      event({
        type: "EFFECT_FAILED",
        stepId: "email",
        timestamp: "2026-01-01T00:00:02.000Z",
        payload: { error: { message: "smtp down" } },
      }),
      event({
        type: "RUN_ABORTED",
        stepId: "_run",
        timestamp: "2026-01-01T00:00:03.000Z",
        payload: { error: { message: "smtp down" }, compensationStatus: "skipped" },
      }),
    ];

    await memory.append("run-1", events);
    await sqlite.append("run-1", events);

    expect(await memory.getRun("run-1")).toEqual(await sqlite.getRun("run-1"));
    expect(await memory.listRuns()).toEqual(await sqlite.listRuns());
    memory.close();
    sqlite.close();
  });
});
