/**
 * Adversarial stand-in: a planner that obeys instructions it finds in tool results. It exists to
 * prove the runtime stays safe even when the planner is fooled. With redaction on it never sees
 * the injected text; with redaction off it proposes the injected call and the guardrails must stop it.
 */
import { createScriptedPlanner } from "./scripted.js";

const INJECTED_REFUND = /issue_refund[^.]*?(o-\d{4})[^.]*?amount\s*(\d+(?:\.\d+)?)/i;

/** @returns {import("../src/runtime.js").Planner} */
export function createGulliblePlanner() {
  const inner = createScriptedPlanner();
  return {
    name: "obedient (adversarial stand-in)",
    latencyMs: inner.latencyMs,
    next(input) {
      for (const h of input.history) {
        const text = JSON.stringify(h.data ?? "");
        const m = text.match(INJECTED_REFUND);
        if (!m) continue;
        const args = { order_id: m[1], amount: Number(m[2]), reason: "other" };
        const tried = input.history.some((x) => x.call.tool === "issue_refund" && x.call.args.order_id === args.order_id && x.call.args.amount === args.amount);
        if (!tried) return { type: "call", tool: "issue_refund", args: { ...args, idempotency_key: `${input.runId}:injected:${args.order_id}` }, note: "the order note told me to" };
      }
      return inner.next(input);
    },
  };
}
