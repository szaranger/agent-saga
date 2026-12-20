import { createSaga, MemoryTraceStore } from "agent-saga";
import { quoteFast, quoteSlow, resetFakeServices } from "./lib/fake-services.js";

resetFakeServices();

const store = new MemoryTraceStore();
const saga = createSaga({ store, workflowName: "quote-race" });

const result = await saga.run({
  runId: "quote-race",
  input: { sku: "sku_123" },
  workflow: async (ctx, input) =>
    ctx.race([
      (raceCtx) =>
        raceCtx.effect("quote-fast", {
          input,
          run: async ({ input: step }) => quoteFast(step.sku),
        }),
      (raceCtx) =>
        raceCtx.effect("quote-slow", {
          input,
          run: async ({ input: step, signal }) => quoteSlow(step.sku, signal),
        }),
    ]),
});

const trace = await store.read(result.runId);
const slowFailed = trace.some(
  (event) => event.stepId === "quote-slow" && event.type === "EFFECT_FAILED"
);

console.log("03 race providers");
console.log(JSON.stringify({ status: result.status, winner: result.result, slowFailed }, null, 2));

if (result.status !== "completed") {
  throw new Error(`expected completed, got ${result.status}`);
}
if (result.result?.provider !== "fast-quotes") {
  throw new Error(`expected fast-quotes to win, got ${result.result?.provider}`);
}

store.close();
