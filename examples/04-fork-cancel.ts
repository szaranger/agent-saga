import { createSaga, MemoryTraceStore } from "agent-saga";
import {
  createOrder,
  reserveInventory,
  resetFakeServices,
  sendNotification,
  shipOrderOk,
} from "./lib/fake-services.js";

resetFakeServices();

const store = new MemoryTraceStore();
const saga = createSaga({ store, workflowName: "checkout-notify" });

const result = await saga.run({
  runId: "fork-cancel",
  input: { sku: "sku_123", qty: 1 },
  workflow: async (ctx, input) => {
    const reservation = await ctx.effect("reserve-inventory", {
      input,
      run: async ({ input: step }) => reserveInventory(step.sku, step.qty),
    });
    const order = await ctx.effect("create-order", {
      input: { sku: input.sku, reservationId: reservation.reservationId },
      run: async ({ input: step }) => createOrder(step.sku, step.reservationId),
    });
    await ctx.effect("ship", {
      input: { orderId: order.orderId },
      run: async ({ input: step }) => shipOrderOk(step.orderId),
    });

    const notify = ctx.fork("notify", (forkCtx) =>
      forkCtx.effect("email", {
        input: { orderId: order.orderId },
        run: async ({ input: step, signal }) => sendNotification(step.orderId, signal),
      })
    );

    notify.cancel("timeout");
    let cancelled = false;
    try {
      await notify.join();
    } catch {
      cancelled = true;
    }

    return { orderId: order.orderId, cancelled };
  },
});

console.log("04 fork and cancel");
console.log(JSON.stringify({ status: result.status, result: result.result }, null, 2));

if (result.status !== "completed") {
  throw new Error(`expected completed, got ${result.status}`);
}
if (!result.result?.cancelled) {
  throw new Error("expected the forked notification to be cancelled");
}

store.close();
