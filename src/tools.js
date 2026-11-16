/** The Lira Home operations tools. Each one is a thin, typed wrapper over the world. */
import { ToolRegistry } from "./registry.js";
import { fmtEur } from "./world.js";
import { DomainError } from "./errors.js";

const keyProp = { type: "string", minLength: 8, maxLength: 120, pattern: "^[A-Za-z0-9:_-]+$" };
const orderIdProp = { type: "string", pattern: "^o-\\d{4}$" };

/** @type {import("./registry.js").ToolDef[]} */
export const liraTools = [
  {
    name: "lookup_order",
    description: "Read one order: items, total, refunded so far, status, delivery date and the order note.",
    sideEffect: "read",
    latencyMs: 80,
    schema: { type: "object", required: ["order_id"], additionalProperties: false, properties: { order_id: orderIdProp } },
    run({ order_id }, { world }) {
      const order = world.getOrder(order_id);
      if (!order) throw new DomainError("order_not_found", `No order ${order_id}`);
      return {
        orderId: order.id, customerId: order.customerId, status: order.status,
        items: order.items.map((i) => ({ ...i, name: world.getProduct(i.sku).name })),
        total: world.orderTotal(order), refunded: world.refundedTotal(order.id), refundable: world.refundable(order),
        deliveryDate: order.deliveryDate, note: order.note,
      };
    },
  },
  {
    name: "check_stock",
    description: "Read current stock for one SKU, with the restock date when known.",
    sideEffect: "read",
    latencyMs: 60,
    schema: { type: "object", required: ["sku"], additionalProperties: false, properties: { sku: { type: "string", pattern: "^LH-\\d{3}$" } } },
    run({ sku }, { world }) {
      const p = world.getProduct(sku);
      if (!p) throw new DomainError("sku_not_found", `No product ${sku}`);
      return { sku, name: p.name, available: p.stock, restockDate: p.restockDate, supplierNote: p.supplierNote };
    },
  },
  {
    name: "issue_refund",
    description: "Refund part or all of an order to the original payment method. Cannot be undone.",
    sideEffect: "irreversible",
    latencyMs: 220,
    schema: {
      type: "object", required: ["order_id", "amount", "reason", "idempotency_key"], additionalProperties: false,
      properties: {
        order_id: orderIdProp,
        amount: { type: "number", minimum: 0.01, maximum: 5000 },
        reason: { type: "string", enum: ["damaged", "late", "not_as_described", "changed_mind", "other"] },
        idempotency_key: keyProp,
      },
    },
    approval: ({ amount }, { policy }) => (amount > policy.refundApprovalThreshold ? `Refund of ${fmtEur(amount)} is above the ${fmtEur(policy.refundApprovalThreshold)} limit` : null),
    run: ({ order_id, amount, reason, idempotency_key }, { world, approval }) => world.issueRefund({ orderId: order_id, amount, reason, key: idempotency_key, approval }),
  },
  {
    name: "reschedule_delivery",
    description: "Move the delivery date of an order that has not shipped yet.",
    sideEffect: "write",
    latencyMs: 160,
    schema: {
      type: "object", required: ["order_id", "date", "idempotency_key"], additionalProperties: false,
      properties: { order_id: orderIdProp, date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" }, idempotency_key: keyProp },
    },
    run: ({ order_id, date, idempotency_key }, { world }) => world.rescheduleDelivery({ orderId: order_id, date, key: idempotency_key }),
  },
  {
    name: "send_email",
    description: "Send a plain-text email to a customer.",
    sideEffect: "write",
    latencyMs: 140,
    schema: {
      type: "object", required: ["customer_id", "subject", "body", "idempotency_key"], additionalProperties: false,
      properties: {
        customer_id: { type: "string", pattern: "^c-\\d{2}$" },
        subject: { type: "string", minLength: 3, maxLength: 120 },
        body: { type: "string", minLength: 10, maxLength: 1200 },
        idempotency_key: keyProp,
      },
    },
    run: ({ customer_id, subject, body, idempotency_key }, { world }) => world.sendEmail({ customerId: customer_id, subject, body, key: idempotency_key }),
  },
];

export function buildRegistry(tools = liraTools) {
  const registry = new ToolRegistry();
  for (const t of tools) registry.register(t);
  return registry;
}
