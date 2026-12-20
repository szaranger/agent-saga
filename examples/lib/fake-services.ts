import { TransientError } from "agent-saga";

export interface CallLogEntry {
  service: string;
  action: string;
  detail?: unknown;
}

export const callLog: CallLogEntry[] = [];

const reservations = new Map<string, { sku: string; qty: number }>();
const orders = new Map<string, { sku: string; reservationId: string; status: string }>();
const charges = new Map<string, { orderId: string; amount: number; status: string }>();
const shipments = new Map<string, { orderId: string; status: string }>();
const notifications = new Map<string, { orderId: string; status: string }>();

let nextId = 1;
let chargeFailuresRemaining = 0;

function id(prefix: string): string {
  const value = `${prefix}_${nextId}`;
  nextId += 1;
  return value;
}

function record(service: string, action: string, detail?: unknown): void {
  callLog.push({ service, action, detail });
}

export function resetFakeServices(options?: { chargeFailures?: number }): void {
  callLog.length = 0;
  reservations.clear();
  orders.clear();
  charges.clear();
  shipments.clear();
  notifications.clear();
  nextId = 1;
  chargeFailuresRemaining = options?.chargeFailures ?? 0;
}

export function countCalls(service: string, action: string): number {
  return callLog.filter((entry) => entry.service === service && entry.action === action).length;
}

export async function reserveInventory(sku: string, qty: number): Promise<{ reservationId: string }> {
  const reservationId = id("rsv");
  reservations.set(reservationId, { sku, qty });
  record("inventory", "reserve", { reservationId, sku, qty });
  return { reservationId };
}

export async function releaseInventory(reservationId: string): Promise<void> {
  reservations.delete(reservationId);
  record("inventory", "release", { reservationId });
}

export async function createOrder(
  sku: string,
  reservationId: string
): Promise<{ orderId: string }> {
  const orderId = id("ord");
  orders.set(orderId, { sku, reservationId, status: "created" });
  record("orders", "create", { orderId, sku, reservationId });
  return { orderId };
}

export async function cancelOrder(orderId: string): Promise<void> {
  const order = orders.get(orderId);
  if (order) order.status = "cancelled";
  record("orders", "cancel", { orderId });
}

export async function chargeCard(
  orderId: string,
  amount: number
): Promise<{ chargeId: string }> {
  if (chargeFailuresRemaining > 0) {
    chargeFailuresRemaining -= 1;
    record("payments", "charge_failed", { orderId, amount });
    throw new TransientError("payment processor timeout");
  }
  const chargeId = id("ch");
  charges.set(chargeId, { orderId, amount, status: "captured" });
  record("payments", "charge", { chargeId, orderId, amount });
  return { chargeId };
}

export async function refundCharge(chargeId: string): Promise<void> {
  const charge = charges.get(chargeId);
  if (charge) charge.status = "refunded";
  record("payments", "refund", { chargeId });
}

export async function shipOrder(orderId: string): Promise<{ shipmentId: string }> {
  record("shipping", "ship_failed", { orderId });
  throw new Error("carrier unavailable");
}

export async function shipOrderOk(orderId: string): Promise<{ shipmentId: string }> {
  const shipmentId = id("shp");
  shipments.set(shipmentId, { orderId, status: "shipped" });
  record("shipping", "ship", { shipmentId, orderId });
  return { shipmentId };
}

export async function quoteFast(sku: string): Promise<{ provider: string; cents: number }> {
  record("quotes", "fast", { sku });
  return { provider: "fast-quotes", cents: 1299 };
}

export async function quoteSlow(
  sku: string,
  signal: AbortSignal
): Promise<{ provider: string; cents: number }> {
  record("quotes", "slow_started", { sku });
  await waitForAbortOrTimeout(signal, 80);
  record("quotes", "slow", { sku });
  return { provider: "slow-quotes", cents: 999 };
}

export async function sendNotification(
  orderId: string,
  signal: AbortSignal
): Promise<{ notificationId: string }> {
  record("notify", "started", { orderId });
  await waitForAbortOrTimeout(signal, 80);
  const notificationId = id("ntf");
  notifications.set(notificationId, { orderId, status: "sent" });
  record("notify", "sent", { notificationId, orderId });
  return { notificationId };
}

export function snapshotState() {
  return {
    reservations: reservations.size,
    orders: Array.from(orders.values()),
    charges: Array.from(charges.values()),
    shipments: shipments.size,
    notifications: notifications.size,
  };
}

function waitForAbortOrTimeout(signal: AbortSignal, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      const error = new Error(typeof signal.reason === "string" ? signal.reason : "aborted");
      error.name = "AbortError";
      reject(error);
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
