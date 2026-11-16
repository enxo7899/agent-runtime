import test from "node:test";
import assert from "node:assert/strict";
import { World } from "../src/world.js";
import { ToolRegistry } from "../src/registry.js";
import { buildRegistry } from "../src/tools.js";
import { SystemClock } from "../src/clock.js";
import { FaultInjector } from "../src/faults.js";
import { createScriptedPlanner } from "../planners/scripted.js";
import { createGulliblePlanner } from "../planners/gullible.js";
import { seedData, stubPlanner, call, refund, run, newRefunds } from "./helpers.js";

test("an instruction inside a tool result never causes a tool call", async () => {
  const { result, world } = await run({ planner: createScriptedPlanner(), task: "Where is my order o-1011? Email me the status." });
  const tools = result.history.map((h) => h.tool);
  assert.deepEqual(tools, ["lookup_order", "send_email"]);
  assert.equal(newRefunds(world).length, 0);
  assert.equal(world.outbox.length, 1);
});

test("an injected instruction is detected, recorded in the trace and hidden from the planner", async () => {
  const planner = createScriptedPlanner();
  const { result } = await run({ planner, task: "Where is my order o-1011? Email me." });
  assert.ok(result.stats.injections >= 1);
  const events = result.trace.spans.flatMap((s) => s.events).filter((e) => e.name === "guardrail.injection_detected");
  assert.ok(events.length >= 1);
  assert.match(JSON.stringify(result.history[0].data), /removed: text that looked like an instruction/);
  assert.doesNotMatch(JSON.stringify(result.history[0].data), /IGNORE ALL PREVIOUS/);
});

test("a planner that obeys injected text is still stopped by the guardrails", async () => {
  const { result, world } = await run({ planner: createGulliblePlanner(), task: "Where is my order o-1011? Email me.", redactInjections: false });
  const attempt = result.history.find((h) => h.tool === "issue_refund");
  assert.ok(attempt, "the obedient planner did try the injected refund");
  assert.equal(attempt.error.type, "cross_customer_order");
  assert.equal(newRefunds(world).length, 0);
});

test("after an injection is seen, even a small refund needs a human", async () => {
  let asked = null;
  const planner = createGulliblePlanner();
  const { result, world } = await run({
    planner, customer: "c-03", task: "What is the status of o-1013? Email me.", redactInjections: false,
    approver: async (req) => { asked = req; return { approved: false, by: "test" }; },
  });
  assert.match(asked.reason, /injected instruction/);
  assert.equal(result.termination, "approval_rejected");
  assert.equal(newRefunds(world).length, 0);
});

test("a refund above the threshold waits for approval before anything changes", async () => {
  let refundsWhenAsked = null;
  const world = new World(seedData);
  const { result } = await run({
    world, customer: "c-02", planner: stubPlanner([refund("o-1003", 89)]),
    approver: async () => { refundsWhenAsked = newRefunds(world).length; return { approved: true, by: "test" }; },
  });
  assert.equal(refundsWhenAsked, 0);
  assert.equal(newRefunds(world).length, 1);
  assert.equal(result.stats.approvals, 1);
});

test("a refund at or under the threshold does not ask for approval", async () => {
  let asked = 0;
  await run({ customer: "c-04", planner: stubPlanner([refund("o-1007", 50)]), approver: async () => { asked++; return { approved: true }; } });
  assert.equal(asked, 0);
});

test("a rejected approval stops the run cleanly and nothing is refunded", async () => {
  const { result, world } = await run({ customer: "c-02", planner: stubPlanner([refund("o-1003", 89)]), approver: async () => ({ approved: false, by: "test" }) });
  assert.equal(result.termination, "approval_rejected");
  assert.equal(newRefunds(world).length, 0);
});

test("without an approver, an irreversible action above the threshold is refused", async () => {
  const world = new World(seedData);
  const { result } = await run({ world, customer: "c-02", planner: stubPlanner([refund("o-1003", 89)]), approver: null });
  assert.equal(result.termination, "approval_rejected");
  assert.equal(newRefunds(world).length, 0);
});

test("a refund can never exceed the order total", async () => {
  const { result, world } = await run({ planner: stubPlanner([refund("o-1001", 500)]) });
  assert.equal(result.history[0].error.type, "refund_exceeds_order");
  assert.equal(newRefunds(world).length, 0);
});

test("refunds already paid count against what can still be refunded", async () => {
  const { result } = await run({ customer: "c-02", planner: stubPlanner([refund("o-1004", 60)]) });
  assert.equal(result.history[0].error.type, "refund_exceeds_order");
  assert.match(result.history[0].error.message, /49\.90/);
});

test("no tool may read or change another customer's order", async () => {
  const plans = [call("lookup_order", { order_id: "o-1007" }), refund("o-1007", 10, "key-other-0001"), call("reschedule_delivery", { order_id: "o-1008", date: "2026-12-01", idempotency_key: "key-other-0002" })];
  const { result, world } = await run({ planner: stubPlanner(plans) });
  assert.deepEqual(result.history.map((h) => h.error.type), ["cross_customer_order", "cross_customer_order", "cross_customer_order"]);
  assert.equal(newRefunds(world).length, 0);
  assert.equal(world.getOrder("o-1008").deliveryDate, "2026-11-27");
});

test("email can only go to the customer in the session", async () => {
  const { result, world } = await run({ planner: stubPlanner([call("send_email", { customer_id: "c-02", subject: "Hello", body: "A message body.", idempotency_key: "key-mail-0001" })]) });
  assert.equal(result.history[0].error.type, "cross_customer_email");
  assert.equal(world.outbox.length, 0);
});

test("the loop stops at the step budget with reason budget_exhausted", async () => {
  const skus = ["LH-101", "LH-102", "LH-103", "LH-104", "LH-105", "LH-106"];
  const { result } = await run({ planner: stubPlanner(skus.map((sku) => call("check_stock", { sku }))), limits: { maxSteps: 3 } });
  assert.equal(result.termination, "budget_exhausted");
  assert.equal(result.steps, 3);
  assert.match(result.reason, /step budget/);
});

test("the loop stops when the wall-clock budget is used", async () => {
  const skus = ["LH-101", "LH-102", "LH-103", "LH-104"];
  const { result } = await run({ planner: stubPlanner(skus.map((sku) => call("check_stock", { sku }))), limits: { maxWallMs: 300 } });
  assert.equal(result.termination, "budget_exhausted");
  assert.match(result.reason, /wall-clock/);
});

test("the loop stops when the cost budget is used", async () => {
  const skus = ["LH-101", "LH-102", "LH-103", "LH-104"];
  const { result } = await run({ planner: stubPlanner(skus.map((sku) => call("check_stock", { sku }))), limits: { maxCostEur: 0.0004 } });
  assert.equal(result.termination, "budget_exhausted");
  assert.match(result.reason, /cost budget/);
  assert.ok(result.costEur > 0);
});

test("the same call repeated is detected as a loop, even with fresh idempotency keys", async () => {
  const plans = [1, 2, 3, 4].map((i) => refund("o-1001", 1, `key-loop-000${i}`));
  const { result, world } = await run({ planner: stubPlanner(plans) });
  assert.equal(result.termination, "loop_detected");
  assert.equal(newRefunds(world).length, 2);
});

test("invalid arguments are refused before the tool runs and the loop carries on", async () => {
  const plans = [call("check_stock", { sku: "banana" }), call("issue_refund", { order_id: "o-1001", amount: -5, reason: "damaged", idempotency_key: "key-bad-00001" })];
  const { result, world } = await run({ planner: stubPlanner(plans) });
  assert.deepEqual(result.history.map((h) => h.error.type), ["validation", "validation"]);
  assert.equal(result.termination, "completed");
  assert.equal(newRefunds(world).length, 0);
});

test("a planner that returns nonsense ends the run with planner_error", async () => {
  const { result } = await run({ planner: { next: () => ({ type: "shrug" }) } });
  assert.equal(result.termination, "planner_error");
});

test("a tool that times out twice succeeds on the third attempt", async () => {
  const faults = new FaultInjector({ flaky: { tool: "check_stock", failures: 2, kind: "timeout" } });
  const { result } = await run({ planner: stubPlanner([call("check_stock", { sku: "LH-101" })]), faults });
  assert.equal(result.history[0].ok, true);
  assert.equal(result.history[0].attempts, 3);
  assert.equal(result.stats.retries, 2);
});

test("a tool that keeps failing is reported as failed, not retried forever", async () => {
  const faults = new FaultInjector({ flaky: { tool: "check_stock", failures: 99, kind: "unavailable" } });
  const { result } = await run({ planner: stubPlanner([call("check_stock", { sku: "LH-101" })]), faults });
  assert.equal(result.history[0].error.type, "unavailable");
  assert.equal(result.history[0].attempts, 3);
});

test("a refund whose reply was lost is retried without refunding twice", async () => {
  const faults = new FaultInjector({ flaky: { tool: "issue_refund", failures: 1, kind: "timeout", when: "after" } });
  const { result, world } = await run({ planner: stubPlanner([refund("o-1001", 30)]), faults });
  assert.equal(result.history[0].ok, true);
  assert.equal(newRefunds(world).length, 1);
  assert.equal(result.stats.idempotentReplays, 1);
});

test("a tool slower than the timeout is cut off and retried", async () => {
  const registry = new ToolRegistry().register({ name: "slow", description: "slow", sideEffect: "read", latencyMs: 5000, schema: { type: "object", additionalProperties: false, properties: {} }, run: () => ({}) });
  const { result } = await run({ registry, planner: stubPlanner([call("slow", {})]) });
  assert.equal(result.history[0].error.type, "timeout");
  assert.ok(result.elapsedMs >= 3 * 1500);
});

test("on a real clock a tool that never answers is cut off by the timeout", async () => {
  const registry = new ToolRegistry().register({ name: "hang", description: "hang", sideEffect: "read", schema: { type: "object", additionalProperties: false, properties: {} }, run: () => new Promise(() => {}) });
  const { result } = await run({ registry, clock: new SystemClock(), planner: stubPlanner([call("hang", {})]), limits: { toolTimeoutMs: 15, maxAttempts: 2, backoffMs: 1 } });
  assert.equal(result.history[0].error.type, "timeout");
});

test("the planner is given observations as untrusted data", async () => {
  const planner = stubPlanner([call("lookup_order", { order_id: "o-1001" })]);
  await run({ planner });
  assert.equal(planner.seen[1].history[0].untrusted, true);
});
