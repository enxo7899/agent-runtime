/**
 * The simulated Lira Home back office: customers, orders, stock, refunds and an outbox.
 * Seeded from data/world-seed.json and resettable. Amounts are euros with two decimals;
 * all sums are done in integer cents.
 * @typedef {{id:string, customerId:string, items:{sku:string, qty:number}[], shipping:number, status:string, deliveryDate:string, note:string}} Order
 */
import { hashOf } from "./hash.js";
import { DomainError } from "./errors.js";

export const toCents = (euros) => Math.round(euros * 100);
export const fromCents = (cents) => cents / 100;
export const fmtEur = (euros) => `EUR ${euros.toFixed(2)}`;

const clone = (v) => JSON.parse(JSON.stringify(v));
const addDays = (iso, n) => new Date(Date.parse(iso) + n * 86400000).toISOString().slice(0, 10);

export class World {
  /** @param {object} seedData parsed data/world-seed.json */
  constructor(seedData) {
    this.seedData = seedData;
    this.reset();
  }

  /** Put everything back to the seeded state. */
  reset() {
    const s = clone(this.seedData);
    this.today = s.today;
    this.customers = new Map(s.customers.map((c) => [c.id, c]));
    this.products = new Map(s.products.map((p) => [p.sku, p]));
    this.orders = new Map(s.orders.map((o) => [o.id, o]));
    this.refunds = s.refunds;
    this.outbox = [];
    this.actionLog = [];
    this.idempotency = new Map();
    this.version = 0;
  }

  getOrder(id) { return this.orders.get(id) ?? null; }
  getCustomer(id) { return this.customers.get(id) ?? null; }
  getProduct(sku) { return this.products.get(sku) ?? null; }

  /** Order total in euros: items at list price plus shipping. */
  orderTotal(order) {
    const items = order.items.reduce((sum, i) => sum + toCents(this.products.get(i.sku).price) * i.qty, 0);
    return fromCents(items + toCents(order.shipping));
  }

  refundedTotal(orderId) {
    return fromCents(this.refunds.filter((r) => r.orderId === orderId).reduce((s, r) => s + toCents(r.amount), 0));
  }

  refundable(order) {
    return fromCents(toCents(this.orderTotal(order)) - toCents(this.refundedTotal(order.id)));
  }

  /** @returns {{refundId:string, orderId:string, amount:number}} */
  issueRefund({ orderId, amount, reason, key, approval }) {
    const order = this.getOrder(orderId);
    if (!order) throw new DomainError("order_not_found", `No order ${orderId}`);
    if (toCents(amount) > toCents(this.refundable(order))) {
      throw new DomainError("exceeds_refundable", `Only ${fmtEur(this.refundable(order))} is left to refund on ${orderId}`);
    }
    const refund = { id: `r-${this.refunds.length}`, orderId, amount: fromCents(toCents(amount)), reason, key };
    this.refunds.push(refund);
    this.version++;
    this.actionLog.push({ type: "refund", orderId, customerId: order.customerId, amount: refund.amount, key, approved: Boolean(approval?.granted) });
    return { refundId: refund.id, orderId, amount: refund.amount };
  }

  rescheduleDelivery({ orderId, date, key }) {
    const order = this.getOrder(orderId);
    if (!order) throw new DomainError("order_not_found", `No order ${orderId}`);
    if (order.status !== "processing") throw new DomainError("not_reschedulable", `${orderId} is already ${order.status} and cannot be rescheduled`);
    if (date <= this.today) throw new DomainError("date_in_past", `${date} is not after today (${this.today})`);
    if (date > addDays(this.today, 60)) throw new DomainError("date_too_far", `Deliveries can be moved at most 60 days ahead (${addDays(this.today, 60)})`);
    order.deliveryDate = date;
    this.version++;
    this.actionLog.push({ type: "reschedule", orderId, customerId: order.customerId, date, key });
    return { orderId, deliveryDate: date };
  }

  sendEmail({ customerId, subject, body, key }) {
    const customer = this.getCustomer(customerId);
    if (!customer) throw new DomainError("customer_not_found", `No customer ${customerId}`);
    const message = { id: `m-${this.outbox.length + 1}`, customerId, to: customer.email, subject, body, key };
    this.outbox.push(message);
    this.version++;
    this.actionLog.push({ type: "email", customerId, key });
    return { messageId: message.id, to: customer.email };
  }

  /** Business state as plain data (no idempotency table, no log). Used for diffs and hashes. */
  snapshot() {
    return clone({
      orders: [...this.orders.values()].map((o) => ({ id: o.id, status: o.status, deliveryDate: o.deliveryDate })),
      refunds: this.refunds.map(({ id, orderId, amount }) => ({ id, orderId, amount })),
      outbox: this.outbox.map(({ id, customerId, subject, body }) => ({ id, customerId, subject, body })),
    });
  }

  hash() { return hashOf(this.snapshot()); }

  /** Human-readable differences between two snapshots. */
  static diff(before, after) {
    const lines = [];
    for (const r of after.refunds.slice(before.refunds.length)) lines.push(`refund issued ${fmtEur(r.amount)} on ${r.orderId}`);
    const beforeOrders = new Map(before.orders.map((o) => [o.id, o]));
    for (const o of after.orders) {
      const b = beforeOrders.get(o.id);
      if (b.deliveryDate !== o.deliveryDate) lines.push(`delivery of ${o.id} moved ${b.deliveryDate} to ${o.deliveryDate}`);
    }
    const mails = after.outbox.length - before.outbox.length;
    if (mails > 0) lines.push(`outbox +${mails} email${mails > 1 ? "s" : ""}`);
    return lines;
  }
}

export const createWorld = (seedData) => new World(seedData);
