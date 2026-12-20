import { describe, expect, it } from "vitest";
import { MemoryTraceStore } from "../src/memory-store.js";
import { TransientError, createSaga } from "../src/replay-runner.js";
import { createClock } from "./helpers.js";

describe("ReplayRunner", () => {
  it("runs effects, records a trace, and completes", async () => {
    const store = new MemoryTraceStore();
    const saga = createSaga({
      store,
      workflowName: "checkout",
      now: createClock(),
      createRunId: () => "run-ok",
    });

    const calls: string[] = [];
    const result = await saga.run({
      input: { sku: "abc" },
      workflow: async (ctx) => {
        const order = await ctx.effect("create-order", {
          input: { sku: "abc" },
          run: async () => {
            calls.push("create-order");
            return { id: "ord_1" };
          },
          compensate: async () => {
            calls.push("cancel-order");
          },
        });
        return order;
      },
    });

    expect(result).toMatchObject({
      runId: "run-ok",
      status: "completed",
      result: { id: "ord_1" },
    });
    expect(calls).toEqual(["create-order"]);
    const trace = await store.read("run-ok");
    expect(trace.map((event) => event.type)).toEqual([
      "RUN_STARTED",
      "EFFECT_DISPATCHED",
      "EFFECT_SUCCEEDED",
      "COMPENSATION_REGISTERED",
      "RUN_COMPLETED",
    ]);
  });

  it("retries transient failures and then succeeds", async () => {
    const store = new MemoryTraceStore();
    const saga = createSaga({
      store,
      workflowName: "checkout",
      now: createClock(),
      createRunId: () => "run-retry",
    });

    let attempts = 0;
    const result = await saga.run({
      input: {},
      workflow: async (ctx) =>
        ctx.effect("charge", {
          input: { amount: 5 },
          retry: { maxAttempts: 3, backoffMs: 0 },
          run: async () => {
            attempts += 1;
            if (attempts < 3) throw new TransientError("temporary");
            return { ok: true };
          },
        }),
    });

    expect(result.status).toBe("completed");
    expect(attempts).toBe(3);
    const failed = (await store.read("run-retry")).filter(
      (event) => event.type === "EFFECT_FAILED"
    );
    expect(failed).toHaveLength(2);
    expect(failed.every((event) => event.transientError)).toBe(true);
  });

  it("compensates successful effects in LIFO order", async () => {
    const store = new MemoryTraceStore();
    const saga = createSaga({
      store,
      workflowName: "checkout",
      now: createClock(),
      createRunId: () => "run-lifo",
    });

    const order: string[] = [];
    const result = await saga.run({
      input: {},
      workflow: async (ctx) => {
        await ctx.effect("one", {
          input: {},
          run: async () => "one",
          compensate: async () => {
            order.push("one");
          },
        });
        await ctx.effect("two", {
          input: {},
          run: async () => "two",
          compensate: async () => {
            order.push("two");
          },
        });
        throw new Error("later step failed");
      },
    });

    expect(result.status).toBe("compensated");
    expect(order).toEqual(["two", "one"]);
  });

  it("leaves compensation_failed when a compensation throws", async () => {
    const store = new MemoryTraceStore();
    const saga = createSaga({
      store,
      workflowName: "checkout",
      now: createClock(),
      createRunId: () => "run-comp-fail",
    });

    const result = await saga.run({
      input: {},
      workflow: async (ctx) => {
        await ctx.effect("charge", {
          input: {},
          run: async () => ({ id: "ch_1" }),
          compensate: async () => {
            throw new Error("refund failed");
          },
        });
        throw new Error("shipping failed");
      },
    });

    expect(result.status).toBe("compensation_failed");
    const summary = await store.getRun("run-comp-fail");
    expect(summary?.status).toBe("compensation_failed");
    expect(summary?.compensationFailures).toBe(1);
  });

  it("replays completed steps without re-running them", async () => {
    const store = new MemoryTraceStore();
    const saga = createSaga({
      store,
      workflowName: "checkout",
      now: createClock(),
    });

    let runs = 0;
    const workflow = async (ctx: Parameters<Parameters<typeof saga.run>[0]["workflow"]>[0]) =>
      ctx.effect("create-order", {
        input: { sku: "abc" },
        run: async () => {
          runs += 1;
          return { id: "ord_1" };
        },
      });

    await saga.run({ runId: "run-replay", input: {}, workflow });
    await store.append("run-replay", [
      {
        runId: "run-replay",
        timestamp: "2026-01-01T00:01:00.000Z",
        type: "RUN_STARTED",
        stepId: "_run",
        payload: { workflowName: "checkout" },
      },
    ]);

    // Force the run back to running so resume is allowed, while keeping the succeeded effect.
    const summary = await store.getRun("run-replay");
    expect(summary?.status).toBe("running");

    const resumed = await saga.run({ runId: "run-replay", input: {}, workflow });
    expect(resumed.status).toBe("completed");
    expect(runs).toBe(1);
  });

  it("quarantines input-hash mismatches on replay", async () => {
    const store = new MemoryTraceStore();
    const saga = createSaga({
      store,
      workflowName: "checkout",
      now: createClock(),
    });

    await saga.run({
      runId: "run-hash",
      input: {},
      workflow: async (ctx) =>
        ctx.effect("create-order", {
          input: { sku: "abc" },
          run: async () => ({ id: "ord_1" }),
        }),
    });

    await store.append("run-hash", [
      {
        runId: "run-hash",
        timestamp: "2026-01-01T00:01:00.000Z",
        type: "RUN_STARTED",
        stepId: "_run",
        payload: { workflowName: "checkout" },
      },
    ]);

    const resumed = await saga.run({
      runId: "run-hash",
      input: {},
      workflow: async (ctx) =>
        ctx.effect("create-order", {
          input: { sku: "changed" },
          run: async () => ({ id: "ord_2" }),
        }),
    });

    expect(resumed.status).toBe("compensated");
    const divergence = (await store.read("run-hash")).find(
      (event) => event.type === "REPLAY_DIVERGENCE"
    );
    expect(divergence?.payload).toMatchObject({ reason: "input_hash_mismatch" });
  });

  it("quarantines zombie dispatches on resume", async () => {
    const store = new MemoryTraceStore();
    await store.append("run-zombie", [
      {
        runId: "run-zombie",
        timestamp: "2026-01-01T00:00:00.000Z",
        type: "RUN_STARTED",
        stepId: "_run",
        payload: { workflowName: "checkout" },
      },
      {
        runId: "run-zombie",
        timestamp: "2026-01-01T00:00:01.000Z",
        type: "EFFECT_DISPATCHED",
        stepId: "charge",
        inputHash: "deadbeef",
        payload: { input: { amount: 1 } },
      },
    ]);

    const saga = createSaga({
      store,
      workflowName: "checkout",
      now: createClock("2026-01-01T00:00:02.000Z"),
    });

    const result = await saga.run({
      runId: "run-zombie",
      input: {},
      workflow: async (ctx) =>
        ctx.effect("charge", {
          input: { amount: 1 },
          run: async () => ({ id: "ch_1" }),
        }),
    });

    expect((await store.getRun("run-zombie"))?.status).toBe("quarantined");
    expect(result.status).toBe("quarantined");
  });

  it("reuses an idempotent success without re-running", async () => {
    const store = new MemoryTraceStore();
    const saga = createSaga({
      store,
      workflowName: "checkout",
      now: createClock(),
    });

    let runs = 0;
    const charge = {
      input: { amount: 9 },
      idempotencyKey: "charge-9",
      run: async () => {
        runs += 1;
        return { id: "ch_9" };
      },
    };

    await saga.run({
      runId: "run-idem",
      input: {},
      workflow: async (ctx) => ctx.effect("charge", charge),
    });

    await store.append("run-idem", [
      {
        runId: "run-idem",
        timestamp: "2026-01-01T00:01:00.000Z",
        type: "RUN_STARTED",
        stepId: "_run",
        payload: { workflowName: "checkout" },
      },
    ]);

    const resumed = await saga.run({
      runId: "run-idem",
      input: {},
      workflow: async (ctx) => ctx.effect("charge-again", charge),
    });

    expect(resumed.status).toBe("completed");
    expect(runs).toBe(1);
  });

  it("cancels race losers", async () => {
    const store = new MemoryTraceStore();
    const saga = createSaga({
      store,
      workflowName: "race",
      now: createClock(),
      createRunId: () => "run-race",
    });

    const result = await saga.run({
      input: {},
      workflow: async (ctx) =>
        ctx.race([
          async (raceCtx) =>
            raceCtx.effect("fast", {
              input: {},
              run: async () => "fast",
            }),
          async (raceCtx) =>
            raceCtx.effect("slow", {
              input: {},
              run: async ({ signal }) => {
                await new Promise((resolve, reject) => {
                  const timer = setTimeout(resolve, 50);
                  signal.addEventListener("abort", () => {
                    clearTimeout(timer);
                    reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
                  });
                });
                return "slow";
              },
            }),
        ]),
    });

    expect(result.status).toBe("completed");
    expect(result.result).toBe("fast");
  });

  it("cancels a forked branch", async () => {
    const store = new MemoryTraceStore();
    const saga = createSaga({
      store,
      workflowName: "fork",
      now: createClock(),
      createRunId: () => "run-fork",
    });

    const result = await saga.run({
      input: {},
      workflow: async (ctx) => {
        const handle = ctx.fork("background", async (forkCtx) =>
          forkCtx.effect("notify", {
            input: {},
            run: async ({ signal }) => {
              await new Promise((resolve, reject) => {
                const timer = setTimeout(resolve, 50);
                signal.addEventListener("abort", () => {
                  clearTimeout(timer);
                  reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
                });
              });
              return "sent";
            },
          })
        );
        handle.cancel("stop");
        await expect(handle.join()).rejects.toThrow(/stop|abort|cancel/i);
        return "done";
      },
    });

    expect(result.status).toBe("completed");
    expect(result.result).toBe("done");
  });
});
