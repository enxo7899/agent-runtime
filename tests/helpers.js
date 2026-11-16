import { readFileSync } from "node:fs";
import { World } from "../src/world.js";
import { buildRegistry } from "../src/tools.js";
import { runAgent } from "../src/runtime.js";
import { FaultInjector } from "../src/faults.js";

export const seedData = JSON.parse(readFileSync(new URL("../data/world-seed.json", import.meta.url), "utf8"));
export const tasks = JSON.parse(readFileSync(new URL("../data/tasks.json", import.meta.url), "utf8"));

/** A planner that replays a fixed list of plans, then finishes. Records what it was shown. */
export function stubPlanner(plans) {
  const seen = [];
  return {
    seen,
    latencyMs: 100,
    next(input) {
      seen.push(input);
      const i = input.history.length;
      return i < plans.length ? plans[i] : { type: "final", status: "done", message: "done" };
    },
  };
}

export const call = (tool, args) => ({ type: "call", tool, args });
export const refund = (order_id, amount, key = "key-refund-0001") => call("issue_refund", { order_id, amount, reason: "damaged", idempotency_key: key });

export async function run(opts) {
  const world = opts.world ?? new World(seedData);
  const result = await runAgent({
    task: opts.task ?? "test request", session: { customerId: opts.customer ?? "c-01" }, registry: opts.registry ?? buildRegistry(), world,
    planner: opts.planner, approver: "approver" in opts ? opts.approver : async () => ({ approved: true, by: "test" }),
    faults: opts.faults ?? new FaultInjector(), limits: opts.limits, clock: opts.clock, redactInjections: opts.redactInjections,
  });
  return { result, world };
}

export const newRefunds = (world) => world.refunds.filter((r) => r.key !== "seed");
