import { createSaga, MemoryTraceStore } from "agent-saga";
import {
  callLog,
  cancelOrder,
  chargeCard,
  createOrder,
  refundCharge,
  releaseInventory,
  reserveInventory,
  resetFakeServices,
  shipOrder,
  snapshotState,
} from "./lib/fake-services.js";

resetFakeServices();

const store = new MemoryTraceStore();
const saga = createSaga({ store, workflowName: "checkout" });

const result = await saga.run({
  runId: "checkout-compensate",
  input: { sku: "sku_123", qty: 1, amount: 1299 },
  workflow: async (ctx, input) => {
    const reservation = await ctx.effect("reserve-inventory", {
      input: { sku: input.sku, qty: input.qty },
      run: async ({ input: step }) => reserveInventory(step.sku, step.qty),
      compensate: async ({ result: reserved }) => releaseInventory(reserved.reservationId),
    });

    const order = await ctx.effect("create-order", {
      input: { sku: input.sku, reservationId: reservation.reservationId },
      run: async ({ input: step }) => createOrder(step.sku, step.reservationId),
      compensate: async ({ result: created }) => cancelOrder(created.orderId),
    });

    await ctx.effect("charge", {
      input: { orderId: order.orderId, amount: input.amount },
      idempotencyKey: `charge:${order.orderId}`,
      run: async ({ input: step }) => chargeCard(step.orderId, step.amount),
      compensate: async ({ result: charged }) => refundCharge(charged.chargeId),
    });

    await ctx.effect("ship", {
      input: { orderId: order.orderId },
      run: async ({ input: step }) => shipOrder(step.orderId),
    });

    return order;
  },
});

const trace = await store.read(result.runId);
const compensations = trace
  .filter((event) => event.type === "COMPENSATION_SUCCEEDED")
  .map((event) => event.stepId);

console.log("01 checkout compensation");
console.log(JSON.stringify({ status: result.status, error: result.error, compensations }, null, 2));
console.log("call log:", callLog.map((entry) => `${entry.service}.${entry.action}`).join(" -> "));
console.log("remaining state:", snapshotState());

if (result.status !== "compensated") {
  throw new Error(`expected compensated, got ${result.status}`);
}
if (compensations.join(",") !== "charge,create-order,reserve-inventory") {
  throw new Error(`unexpected compensation order: ${compensations.join(",")}`);
}

store.close();
