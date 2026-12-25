# agent-saga examples

These patterns are the ones agents should copy. Tools shown as named functions stand in for real APIs.

## Checkout with LIFO compensation

If `ship` throws after a successful charge, compensations run as `charge` → `create-order` → `reserve-inventory`.

```ts
import { createSaga, MemoryTraceStore } from "agent-saga";

const store = new MemoryTraceStore();
const saga = createSaga({ store, workflowName: "checkout" });

const result = await saga.run({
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
      run: async ({ input: step, signal }) => chargeCard(step.orderId, step.amount, signal),
      compensate: async ({ result: charged }) => refundCharge(charged.chargeId),
    });

    await ctx.effect("ship", {
      input: { orderId: order.orderId },
      run: async ({ input: step }) => shipOrder(step.orderId),
    });

    return order;
  },
});
```

Expected failure status: `compensated`. If a refund throws, status stays `compensation_failed`.

## Retry and idempotency

```ts
import { TransientError } from "agent-saga";

await ctx.effect("charge", {
  input,
  idempotencyKey: `charge:${input.orderId}`,
  retry: { maxAttempts: 3, backoffMs: 50 },
  run: async ({ input: step }) => {
    try {
      return await chargeCard(step.orderId, step.amount);
    } catch (error) {
      if (isRetryablePaymentError(error)) {
        throw new TransientError("payment provider unavailable", { cause: error });
      }
      throw error;
    }
  },
  compensate: async ({ result: charged }) => refundCharge(charged.chargeId),
});

await ctx.effect("charge-again", {
  input,
  idempotencyKey: `charge:${input.orderId}`,
  run: async ({ input: step }) => chargeCard(step.orderId, step.amount),
});
```

The second effect reuses the first successful charge. Do not charge twice.

## Race two providers

```ts
const winner = await ctx.race([
  (raceCtx) =>
    raceCtx.effect("quote-fast", {
      input,
      run: async ({ input: step, signal }) => quoteFast(step.sku, signal),
    }),
  (raceCtx) =>
    raceCtx.effect("quote-slow", {
      input,
      run: async ({ input: step, signal }) => quoteSlow(step.sku, signal),
    }),
]);
```

Pass `signal` so the losing provider can stop.

## Fork and cancel a notification

```ts
const notify = ctx.fork("notify", (forkCtx) =>
  forkCtx.effect("email", {
    input: { orderId },
    run: async ({ input: step, signal }) => sendNotification(step.orderId, signal),
  })
);

notify.cancel("timeout");
try {
  await notify.join();
} catch {
  // cancelled on purpose; the checkout itself can still complete
}
```

## SQLite resume

```ts
import { createSaga } from "agent-saga";
import { SqliteTraceStore } from "agent-saga/sqlite";

const store = new SqliteTraceStore("./saga.sqlite");
const saga = createSaga({ store, workflowName: "checkout" });

const inspection = await saga.inspect(runId);
if (!inspection.wouldResume) {
  throw new Error(`run ${runId} is ${inspection.status}; do not resume`);
}

await saga.run({
  runId,
  input, // must match the original run input for completed steps
  workflow,
});
```

CLI workflow module (`workflow.mjs`):

```js
export const workflowName = "checkout";
export const input = { sku: "sku_123", qty: 1, amount: 1299 };

export async function workflow(ctx, runInput) {
  const reservation = await ctx.effect("reserve-inventory", {
    input: { sku: runInput.sku, qty: runInput.qty },
    run: async ({ input: step }) => reserveInventory(step.sku, step.qty),
    compensate: async ({ result }) => releaseInventory(result.reservationId),
  });
  return reservation;
}
```

```bash
agent-saga resume checkout-stalled --db ./saga.sqlite --workflow ./workflow.mjs --dry-run --json
agent-saga resume checkout-stalled --db ./saga.sqlite --workflow ./workflow.mjs --json
```

On resume, a completed `reserve-inventory` with the same input hash is not dispatched again.
