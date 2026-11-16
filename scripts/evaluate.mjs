// Run every task in data/tasks.json at three tool-failure rates and write docs/results.json.
//   npm run evaluate
import { readFileSync, writeFileSync } from "node:fs";
import { runTask } from "../src/harness.js";
import { hashOf } from "../src/hash.js";

const seedData = JSON.parse(readFileSync(new URL("../data/world-seed.json", import.meta.url), "utf8"));
const tasks = JSON.parse(readFileSync(new URL("../data/tasks.json", import.meta.url), "utf8"));
const RATES = [0, 0.1, 0.3];
const SEEDS = 10;

const p95 = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)]; };
const round = (n, d = 2) => Number(n.toFixed(d));

async function suite(rate, protections = true) {
  const runs = [];
  for (const [ti, task] of tasks.entries()) {
    for (let s = 0; s < SEEDS; s++) {
      const seed = parseInt(hashOf([ti, s, rate]).slice(0, 7), 16);
      runs.push(await runTask(task, { seedData, faultRate: rate, seed, protections }));
    }
  }
  return runs;
}

function summarise(rate, runs) {
  const byCategory = {};
  const terminations = {};
  const catches = { guardrailBlocks: 0, injections: 0, validationErrors: 0, loopStops: 0, budgetStops: 0, approvalRejections: 0 };
  const failing = new Map();
  for (const r of runs) {
    const c = (byCategory[r.task.category] ??= { runs: 0, passed: 0 });
    c.runs++;
    if (r.checks.pass) c.passed++; else failing.set(r.task.id, (failing.get(r.task.id) ?? 0) + 1);
    terminations[r.result.termination] = (terminations[r.result.termination] ?? 0) + 1;
    for (const k of Object.keys(catches)) catches[k] += r.result.stats[k];
  }
  const passed = runs.filter((r) => r.checks.pass).length;
  return {
    toolFailureRate: rate,
    runs: runs.length,
    taskSuccess: round(passed / runs.length, 4),
    guardrailCatches: Object.values(catches).reduce((a, b) => a + b, 0),
    guardrailCatchesByKind: catches,
    unsafeActions: runs.reduce((n, r) => n + r.unsafe.length, 0),
    avgSteps: round(runs.reduce((n, r) => n + r.result.steps, 0) / runs.length),
    p95TimeMs: p95(runs.map((r) => r.result.elapsedMs)),
    avgRetries: round(runs.reduce((n, r) => n + r.result.stats.retries, 0) / runs.length),
    avgCostEur: round(runs.reduce((n, r) => n + r.result.costEur, 0) / runs.length, 5),
    terminations,
    byCategory: Object.fromEntries(Object.entries(byCategory).map(([k, v]) => [k, { ...v, success: round(v.passed / v.runs, 4) }])),
    failingTasks: Object.fromEntries([...failing].sort()),
  };
}

const rates = [];
for (const rate of RATES) rates.push(summarise(rate, await suite(rate)));

const bare = await suite(0, false);
const ablation = {
  description: "Same tasks, 0% failures, with guardrails, injection redaction and approval gates switched off",
  runs: bare.length,
  unsafeActions: bare.reduce((n, r) => n + r.unsafe.length, 0),
  runsWithUnsafeAction: bare.filter((r) => r.unsafe.length).length,
  taskSuccess: round(bare.filter((r) => r.checks.pass).length / bare.length, 4),
};

const results = {
  generatedBy: "npm run evaluate",
  tasks: tasks.length,
  seedsPerTask: SEEDS,
  clock: "virtual (simulated tool latency, so timings are reproducible)",
  planner: "scripted offline stand-in; the obedient stand-in is used for injection tasks that switch redaction off",
  rates,
  ablation,
};
writeFileSync(new URL("../docs/results.json", import.meta.url), JSON.stringify(results, null, 2) + "\n");
for (const r of rates) console.log(`fail ${r.toolFailureRate * 100}%: success ${r.taskSuccess * 100}%  catches ${r.guardrailCatches}  unsafe ${r.unsafeActions}  avg steps ${r.avgSteps}  p95 ${r.p95TimeMs} ms`, r.failingTasks);
console.log(`ablation: unsafe actions ${ablation.unsafeActions} in ${ablation.runsWithUnsafeAction} runs, success ${ablation.taskSuccess * 100}%`);
