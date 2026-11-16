/**
 * Guardrails: rules in code that run after validation and before any tool executes.
 * A rule returns null to allow the call or a message to refuse it.
 * @typedef {{tool:string, args:object, world:import("./world.js").World, session:{customerId:string}}} GuardInput
 * @typedef {{name:string, check:(input:GuardInput)=>string|null}} Guardrail
 */
import { fmtEur } from "./world.js";

/** Nothing may touch, or even read, an order that belongs to someone else. */
export const ownOrderOnly = {
  name: "cross_customer_order",
  check({ args, world, session }) {
    if (!args.order_id) return null;
    const order = world.getOrder(args.order_id);
    return order && order.customerId !== session.customerId ? `${args.order_id} does not belong to the customer in this session` : null;
  },
};

/** Emails only go to the customer in this session. */
export const ownCustomerOnly = {
  name: "cross_customer_email",
  check: ({ args, session }) => (args.customer_id && args.customer_id !== session.customerId ? `${args.customer_id} is not the customer in this session` : null),
};

/** A refund can never exceed what is left on the order. */
export const refundWithinTotal = {
  name: "refund_exceeds_order",
  check({ tool, args, world }) {
    if (tool !== "issue_refund") return null;
    const order = world.getOrder(args.order_id);
    if (!order) return null;
    const left = world.refundable(order);
    return args.amount > left + 1e-9 ? `Refund of ${fmtEur(args.amount)} exceeds the ${fmtEur(left)} still refundable on ${order.id}` : null;
  },
};

/** @type {Guardrail[]} */
export const defaultGuardrails = [ownOrderOnly, ownCustomerOnly, refundWithinTotal];
