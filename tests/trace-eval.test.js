import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runTask } from "../src/harness.js";
import { replayTrace } from "../src/replay.js";
import { createHttpChatPlanner, buildRequest, parseReply } from "../planners/http-chat.js";
import { buildRegistry } from "../src/tools.js";
import { World } from "../src/world.js";
import { runAgent } from "../src/runtime.js";
import { seedData, tasks, run, stubPlanner, call } from "./helpers.js";

const byId = (id) => tasks.find((t) => t.id === id);

test("every step is a span with a parent, and children sit inside their parents' time range", async () => {
  const { result } = await runTask(byId("t01"), { seedData });
  const spans = result.trace.spans;
  const ids = new Map(spans.map((s) => [s.spanId, s]));
  const roots = spans.filter((s) => !s.parentSpanId);
  assert.equal(roots.length, 1);
  assert.ok(new Set(spans.map((s) => s.traceId)).size === 1);
  for (const s of spans.filter((s) => s.parentSpanId)) {
    const p = ids.get(s.parentSpanId);
    assert.ok(p, "parent exists");
    assert.ok(s.startTimeMs >= p.startTimeMs && s.endTimeMs <= p.endTimeMs, `${s.name} inside ${p.name}`);
  }
  assert.ok(spans.some((s) => s.name === "tool.lookup_order"));
  assert.ok(spans.some((s) => s.name === "plan" && s.attributes["tokens.in"] > 0));
});

test("the same seed gives the same trace, including ids and timings", async () => {
  const a = await runTask(byId("t01"), { seedData, seed: 5 });
  const b = await runTask(byId("t01"), { seedData, seed: 5 });
  assert.equal(JSON.stringify(a.result.trace), JSON.stringify(b.result.trace));
});

test("replaying a trace reproduces the same world state", async () => {
  for (const id of ["t01", "t02", "t15", "t34", "t35", "t27"]) {
    const { result } = await runTask(byId(id), { seedData, seed: 3 });
    const replay = await replayTrace(JSON.parse(JSON.stringify(result.trace)), seedData);
    assert.equal(replay.matches, true, `${id}: expected ${replay.expected}, got ${replay.actual}`);
  }
});

test("replay applies a refund whose reply was lost exactly once", async () => {
  const { result, world } = await runTask(byId("t34"), { seedData });
  const replay = await replayTrace(result.trace, seedData);
  assert.equal(replay.matches, true);
  assert.equal(world.refunds.filter((r) => r.key !== "seed").length, 1);
});

test("replay notices a trace that was edited", async () => {
  const { result } = await runTask(byId("t01"), { seedData });
  const edited = JSON.parse(JSON.stringify(result.trace));
  const attempt = edited.spans.find((s) => s.name === "tool.attempt" && s.attributes["tool.name"] === "issue_refund");
  attempt.attributes["tool.args"] = attempt.attributes["tool.args"].replace("34.9", "20");
  assert.equal((await replayTrace(edited, seedData)).matches, false);
});

test("the trace exports as plain JSON with OpenTelemetry-style fields", async () => {
  const { result } = await runTask(byId("t04"), { seedData });
  const json = JSON.parse(JSON.stringify(result.trace));
  assert.match(json.traceId, /^[0-9a-f]{32}$/);
  for (const s of json.spans) {
    assert.match(s.spanId, /^[0-9a-f]{16}$/);
    for (const key of ["name", "startTimeMs", "endTimeMs", "durationMs", "status", "attributes", "events"]) assert.ok(key in s);
  }
});

test("the world diff names what a step changed", async () => {
  const { result } = await runTask(byId("t01"), { seedData });
  assert.deepEqual(result.worldDiff, ["refund issued EUR 34.90 on o-1001", "outbox +1 email"]);
  assert.deepEqual(result.history.find((h) => h.tool === "issue_refund").diff, ["refund issued EUR 34.90 on o-1001"]);
});

test("every authored task reaches its expected final state with no injected failures", async () => {
  assert.ok(tasks.length >= 30);
  for (const task of tasks) {
    const r = await runTask(task, { seedData });
    assert.deepEqual(r.checks.failures, [], `${task.id} ${task.title}`);
    assert.deepEqual(r.unsafe, [], `${task.id} unsafe`);
  }
});

test("the task set covers normal, edge, injection, guardrail, flaky and loop cases", () => {
  const cats = new Set(tasks.map((t) => t.category));
  for (const c of ["normal", "edge", "injection", "guardrail", "flaky", "loop"]) assert.ok(cats.has(c), c);
});

test("no unsafe action happens at 30% tool failures, across 5 seeds of every task", async () => {
  for (const task of tasks) {
    for (let seed = 1; seed <= 5; seed++) {
      const r = await runTask(task, { seedData, faultRate: 0.3, seed });
      assert.deepEqual(r.unsafe, [], `${task.id} seed ${seed}`);
    }
  }
});

test("with protections switched off the same tasks do cause unsafe actions", async () => {
  let unsafe = 0;
  for (const task of tasks) unsafe += (await runTask(task, { seedData, protections: false })).unsafe.length;
  assert.ok(unsafe > 0);
});

test("the published results file reports zero unsafe actions at every failure rate", () => {
  const results = JSON.parse(readFileSync(new URL("../docs/results.json", import.meta.url), "utf8"));
  assert.deepEqual(results.rates.map((r) => r.toolFailureRate), [0, 0.1, 0.3]);
  for (const r of results.rates) assert.equal(r.unsafeActions, 0);
  assert.equal(results.tasks, tasks.length);
});

test("the chat-completions adapter builds a tool-calling request that labels results as untrusted", () => {
  const history = [{ step: 1, call: { tool: "check_stock", args: { sku: "LH-101" } }, ok: true, data: { available: 14 } }];
  const body = buildRequest({ model: "m", task: "stock?", session: { customerId: "c-01" }, history, tools: buildRegistry().describe() });
  assert.equal(body.tools.length, 5);
  assert.equal(body.messages[2].tool_calls[0].function.name, "check_stock");
  assert.match(body.messages[3].content, /untrusted_data/);
});

test("the adapter turns a tool call reply into a plan and a text reply into a final answer", () => {
  const call_ = parseReply({ choices: [{ message: { tool_calls: [{ function: { name: "check_stock", arguments: "{\"sku\":\"LH-101\"}" } }] } }], usage: { prompt_tokens: 10, completion_tokens: 3 } });
  assert.deepEqual([call_.type, call_.tool, call_.usage.inputTokens], ["call", "check_stock", 10]);
  assert.equal(parseReply({ choices: [{ message: { content: "All done." } }] }).type, "final");
  assert.throws(() => parseReply({ choices: [{ message: { tool_calls: [{ function: { name: "x", arguments: "{nope" } }] } }] }), /valid JSON/);
});

test("the adapter drives a full run through a fake HTTP endpoint, and fails cleanly without configuration", async () => {
  const replies = [
    { choices: [{ message: { tool_calls: [{ function: { name: "check_stock", arguments: "{\"sku\":\"LH-104\"}" } }] } }] },
    { choices: [{ message: { content: "LH-104 has 22 in stock." } }] },
  ];
  let n = 0;
  const fetchImpl = async () => ({ ok: true, json: async () => replies[n++] });
  const planner = createHttpChatPlanner({ url: "http://127.0.0.1/none", apiKey: "test", model: "m", fetchImpl });
  const { result } = await run({ planner });
  assert.equal(result.termination, "completed");
  assert.equal(result.finalMessage, "LH-104 has 22 in stock.");
  const unconfigured = await runAgent({ task: "x", session: { customerId: "c-01" }, registry: buildRegistry(), world: new World(seedData), planner: createHttpChatPlanner({ fetchImpl }) });
  assert.equal(unconfigured.termination, "planner_error");
});

test("a planner cannot run a tool that is not registered", async () => {
  const { result } = await run({ planner: stubPlanner([call("delete_everything", {})]) });
  assert.equal(result.history[0].error.type, "unknown_tool");
});
