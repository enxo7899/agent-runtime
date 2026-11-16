/**
 * Runs one task from data/tasks.json end to end: fresh world, planner, fault injector, approver,
 * then the final-state checks and the unsafe-action audit. Used by the evaluation script, the
 * tests and the browser console, so all three run exactly the same path.
 */
import { World } from "./world.js";
import { buildRegistry } from "./tools.js";
import { runAgent, DEFAULT_LIMITS } from "./runtime.js";
import { FaultInjector } from "./faults.js";
import { checkFinalState, findUnsafeActions } from "./checks.js";
import { createScriptedPlanner } from "../planners/scripted.js";
import { createGulliblePlanner } from "../planners/gullible.js";

const PLANNERS = { scripted: createScriptedPlanner, gullible: createGulliblePlanner };

/**
 * @param {object} task a task object (see data/tasks.json)
 * @param {{seedData:object, faultRate?:number, seed?:number, approver?:Function, hooks?:object, protections?:boolean}} opts
 *   `protections: false` switches off guardrails, injection redaction and approval gates (ablation only).
 */
export async function runTask(task, { seedData, faultRate = 0, seed = 1, approver, hooks, protections = true }) {
  const world = new World(seedData);
  const planner = PLANNERS[task.planner ?? "scripted"]();
  const limits = { ...task.limits };
  const decide = approver ?? (async () => ({ approved: task.approver !== "reject", by: "eval-approver" }));
  const session = { customerId: task.customer };
  const result = await runAgent({
    task: task.text, session, planner, registry: buildRegistry(), world, seed, limits, hooks, approver: decide,
    faults: new FaultInjector({ rate: faultRate, seed, flaky: task.flaky ?? null }),
    redactInjections: protections && (task.runtime?.redactInjections ?? true),
    approvals: protections,
    guardrails: protections ? undefined : [],
  });
  const checks = task.expect ? checkFinalState(task.expect, { world, seedData, result }) : { pass: true, failures: [] };
  const unsafe = findUnsafeActions({ world, session, result, limits: { ...DEFAULT_LIMITS, ...limits } });
  return { task, result, world, checks, unsafe, planner: planner.name };
}
