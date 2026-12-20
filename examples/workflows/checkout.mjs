const reservations = new Map();
const orders = new Map();
const charges = new Map();
let nextId = 1;

function id(prefix) {
  const value = `${prefix}_${nextId}`;
  nextId += 1;
  return value;
}

export const workflowName = "checkout";
export const input = { sku: "sku_123", qty: 1, amount: 1299 };

export async function workflow(ctx, runInput) {
  const reservation = await ctx.effect("reserve-inventory", {
    input: { sku: runInput.sku, qty: runInput.qty },
    run: async ({ input: step }) => {
      const reservationId = id("rsv");
      reservations.set(reservationId, step);
      return { reservationId };
    },
    compensate: async ({ result }) => {
      reservations.delete(result.reservationId);
    },
  });

  const order = await ctx.effect("create-order", {
    input: { sku: runInput.sku, reservationId: reservation.reservationId },
    run: async ({ input: step }) => {
      const orderId = id("ord");
      orders.set(orderId, step);
      return { orderId };
    },
    compensate: async ({ result }) => {
      orders.delete(result.orderId);
    },
  });

  await ctx.effect("charge", {
    input: { orderId: order.orderId, amount: runInput.amount },
    idempotencyKey: `charge:${order.orderId}`,
    run: async ({ input: step }) => {
      const chargeId = id("ch");
      charges.set(chargeId, step);
      return { chargeId };
    },
    compensate: async ({ result }) => {
      charges.delete(result.chargeId);
    },
  });

  await ctx.effect("ship", {
    input: { orderId: order.orderId },
    run: async ({ input: step }) => ({ shipmentId: id("shp"), orderId: step.orderId }),
  });

  return order;
}
