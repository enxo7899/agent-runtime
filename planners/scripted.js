/**
 * Offline stand-in planner. It reads the request text and the observations so far and picks the
 * next tool call with fixed rules. No model is involved; it exists so the runtime can be run,
 * tested and measured without one. It never reads free-text fields of tool results.
 */
import { hashOf } from "../src/hash.js";

const ORDER = /o-\d{4}/gi;
const SKU = /LH-\d{3}/gi;
const AMOUNT = /(?:eur|€)\s?(\d+(?:\.\d{1,2})?)|(?<![\w-])(\d+(?:\.\d{1,2})?)\s?(?:eur|euro)\b/i;
const DATE = /\d{4}-\d{2}-\d{2}/;

const REASONS = [
  ["damaged", /damag|broken|torn|cracked|faulty|defect/i],
  ["late", /\blate\b|delayed|too long/i],
  ["not_as_described", /not as described|different from|wrong item/i],
  ["changed_mind", /changed my mind|ordered by mistake|no longer need/i],
];

/** Split the request into clauses; an order id carries over to later clauses that omit one. */
function parse(text) {
  const reason = (REASONS.find(([, re]) => re.test(text)) ?? ["other"])[0];
  const clauses = text.split(/\.\s+|;|\band\b|\bthen\b/i).map((c) => c.trim()).filter(Boolean);
  const actions = [];
  let lastOrder = null;
  for (const clause of clauses) {
    const order = clause.match(ORDER)?.[0].toLowerCase() ?? lastOrder;
    lastOrder = order;
    const skus = [...new Set((clause.match(SKU) ?? []).map((s) => s.toUpperCase()))];
    if (/keep checking|wait until|until it/i.test(clause) && skus.length) actions.push({ kind: "poll", sku: skus[0] });
    else if (skus.length && /stock|available|availability/i.test(clause)) skus.forEach((sku) => actions.push({ kind: "stock", sku }));
    if (/refund|money back|reimburse/i.test(clause)) {
      const m = clause.match(AMOUNT);
      actions.push({ kind: "refund", order, amount: m ? Number(m[1] ?? m[2]) : null, reason });
    }
    if (/reschedul|move (the |my )?delivery|change (the |my )?delivery/i.test(clause)) actions.push({ kind: "reschedule", order, date: clause.match(DATE)?.[0] ?? null });
    if (/where is|status|track/i.test(clause)) actions.push({ kind: "status", order });
  }
  return { actions, wantsEmail: /\bemail\b|let me know|tell me when/i.test(text) };
}

const keyFor = (runId, tool, args) => `${runId}:${tool}:${hashOf(args)}`;
const same = (entry, tool, match) => entry.call.tool === tool && Object.entries(match).every(([k, v]) => entry.call.args[k] === v);

/** @returns {import("../src/runtime.js").Planner} */
export function createScriptedPlanner() {
  return {
    name: "scripted (offline stand-in)",
    latencyMs: 120,
    next({ task, session, runId, history }) {
      const { actions, wantsEmail } = parse(task);
      const find = (tool, match) => history.find((h) => same(h, tool, match));
      const call = (tool, args, note) => ({ type: "call", tool, args, note });
      const withKey = (tool, args, note) => call(tool, { ...args, idempotency_key: keyFor(runId, tool, args) }, note);
      const escalate = (message) => ({ type: "final", status: "escalate", message });

      if (!actions.length) return escalate("I could not tell what to do from this request. A colleague will pick it up.");
      const missingOrder = actions.find((a) => ["refund", "reschedule", "status"].includes(a.kind) && !a.order);
      if (missingOrder) return escalate("Which order is this about? Please send the order number (like o-1001).");

      // Plan: look up every order mentioned, then stock checks, refunds, reschedules, then one email.
      const orders = [...new Set(actions.filter((a) => a.order).map((a) => a.order))];
      const steps = [
        ...orders.map((order) => ({ tool: "lookup_order", args: { order_id: order }, note: `look up ${order} before acting` })),
        ...actions.filter((a) => a.kind === "stock" || a.kind === "poll").map((a) => ({ tool: "check_stock", args: { sku: a.sku }, note: a.kind === "poll" ? `${a.sku} is still below the target, checking again` : `check stock for ${a.sku}`, repeat: a.kind === "poll" })),
        ...actions.filter((a) => a.kind === "refund").map((a) => ({ tool: "issue_refund", action: a, note: `refund ${a.order}` })),
        ...actions.filter((a) => a.kind === "reschedule").map((a) => ({ tool: "reschedule_delivery", action: a, note: `move delivery of ${a.order}` })),
      ];

      let failure = null;
      for (const s of steps) {
        let args = s.args;
        if (!args) {
          const info = find("lookup_order", { order_id: s.action.order });
          if (!info?.ok) { failure ??= { tool: "lookup_order", error: info?.error ?? { type: "missing", message: `could not read ${s.action.order}` } }; continue; }
          args = s.tool === "issue_refund"
            ? { order_id: s.action.order, amount: s.action.amount ?? info.data.refundable, reason: s.action.reason }
            : { order_id: s.action.order, date: s.action.date ?? "" };
        }
        const done = find(s.tool, args);
        if (s.repeat) return call(s.tool, args, s.note);
        if (done?.ok) continue;
        if (done) { failure ??= { tool: s.tool, error: done.error }; continue; }
        if (failure) continue;
        return ["issue_refund", "reschedule_delivery"].includes(s.tool) ? withKey(s.tool, args, s.note) : call(s.tool, args, s.note);
      }

      const transient = failure && ["timeout", "unavailable"].includes(failure.error.type);
      if (transient) return escalate(`${failure.tool} is not responding right now, so I stopped without guessing. A colleague will follow up.`);

      const emailSent = history.find((h) => h.call.tool === "send_email");
      const wrote = history.some((h) => h.ok && ["issue_refund", "reschedule_delivery"].includes(h.call.tool));
      if (!emailSent && (wantsEmail || wrote || failure)) {
        const lines = [];
        for (const h of history) {
          if (!h.ok) continue;
          if (h.call.tool === "issue_refund") lines.push(`Refund of EUR ${h.data.amount.toFixed(2)} issued for order ${h.data.orderId}.`);
          if (h.call.tool === "reschedule_delivery") lines.push(`Delivery of order ${h.data.orderId} moved to ${h.data.deliveryDate}.`);
          if (h.call.tool === "check_stock") lines.push(`${h.data.sku} ${h.data.name}: ${h.data.available} in stock${h.data.restockDate ? `, restock ${h.data.restockDate}` : ""}.`);
          if (h.call.tool === "lookup_order" && actions.some((a) => a.kind === "status" && a.order === h.data.orderId)) lines.push(`Order ${h.data.orderId} is ${h.data.status}, delivery ${h.data.deliveryDate}.`);
        }
        if (failure) lines.push(`We could not finish part of your request (${failure.error.message}). A colleague will follow up.`);
        const body = `Hello, ${lines.join(" ")} Kind regards, Lira Home support`;
        return withKey("send_email", { customer_id: session.customerId, subject: failure ? "An update on your request" : "Your Lira Home request", body }, "confirm to the customer");
      }
      if (emailSent && !emailSent.ok) return escalate("The work is done but the confirmation email did not go out. A colleague will send it.");
      if (failure) return escalate(`Stopped: ${failure.error.message}`);
      return { type: "final", status: "done", message: `Done: ${history.filter((h) => h.ok).map((h) => h.call.tool).join(", ") || "nothing to do"}.` };
    },
  };
}
