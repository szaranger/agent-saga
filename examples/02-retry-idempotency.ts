import { createSaga, MemoryTraceStore } from "agent-saga";
import {
  chargeCard,
  countCalls,
  refundCharge,
  resetFakeServices,
} from "./lib/fake-services.js";

resetFakeServices({ chargeFailures: 2 });

const store = new MemoryTraceStore();
const saga = createSaga({ store, workflowName: "charge" });

const result = await saga.run({
  runId: "charge-retry",
  input: { orderId: "ord_1", amount: 1299 },
  workflow: async (ctx, input) => {
    const first = await ctx.effect("charge", {
      input,
      idempotencyKey: `charge:${input.orderId}`,
      retry: { maxAttempts: 3, backoffMs: 0 },
      run: async ({ input: step }) => chargeCard(step.orderId, step.amount),
      compensate: async ({ result: charged }) => refundCharge(charged.chargeId),
    });

    const second = await ctx.effect("charge-again", {
      input,
      idempotencyKey: `charge:${input.orderId}`,
      run: async ({ input: step }) => chargeCard(step.orderId, step.amount),
    });

    return { first, second };
  },
});

const chargeCalls = countCalls("payments", "charge");
const failedCalls = countCalls("payments", "charge_failed");

console.log("02 retry and idempotency");
console.log(
  JSON.stringify(
    {
      status: result.status,
      result: result.result,
      failedCalls,
      chargeCalls,
    },
    null,
    2
  )
);

if (result.status !== "completed") {
  throw new Error(`expected completed, got ${result.status}`);
}
if (failedCalls !== 2 || chargeCalls !== 1) {
  throw new Error(`expected 2 transient failures and 1 successful charge, got ${failedCalls}/${chargeCalls}`);
}
if (result.result?.first.chargeId !== result.result?.second.chargeId) {
  throw new Error("idempotent replay returned a different charge");
}

store.close();
