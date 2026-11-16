/**
 * Deterministic replay: re-apply the effects recorded in a trace to a fresh world, with no planner,
 * no faults and no approvals prompt, and compare the result with what the original run produced.
 */
import { World } from "./world.js";
import { buildRegistry } from "./tools.js";

/**
 * @param {object} trace output of Tracer.export()
 * @param {object} seedData parsed data/world-seed.json
 * @returns {Promise<{matches:boolean, expected:string, actual:string, applied:number}>}
 */
export async function replayTrace(trace, seedData) {
  const root = trace.spans.find((s) => s.name === "agent.run");
  const world = new World(seedData);
  const registry = buildRegistry();
  const session = { customerId: root.attributes["session.customer"] };
  let applied = 0;
  if (world.hash() !== root.attributes["world.hash.before"]) return { matches: false, expected: root.attributes["world.hash.after"], actual: world.hash(), applied };
  for (const span of trace.spans) {
    if (span.name !== "tool.attempt" || !span.attributes["effect.applied"]) continue;
    const args = JSON.parse(span.attributes["tool.args"]);
    await registry.invoke(span.attributes["tool.name"], args, { world, session, approval: span.attributes["approval.granted"] ? { granted: true } : null });
    applied++;
  }
  const expected = root.attributes["world.hash.after"];
  const actual = world.hash();
  return { matches: expected === actual, expected, actual, applied };
}
