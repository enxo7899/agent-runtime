// Run one request through the runtime and print the trace summary.
//   npm run task -- "Refund o-1001 EUR 20, damaged." c-01
//   CHAT_API_URL=... CHAT_API_KEY=... CHAT_MODEL=... npm run task -- "..." c-01 --planner http
import { readFileSync } from "node:fs";
import { World } from "../src/world.js";
import { buildRegistry } from "../src/tools.js";
import { runAgent } from "../src/runtime.js";
import { SystemClock, VirtualClock } from "../src/clock.js";
import { createScriptedPlanner } from "../planners/scripted.js";
import { createHttpChatPlanner } from "../planners/http-chat.js";

const args = process.argv.slice(2);
const live = args.includes("--planner") && args[args.indexOf("--planner") + 1] === "http";
const [text, customer = "c-01"] = args.filter((a) => a !== "--planner" && a !== "http");
if (!text) { console.error('usage: npm run task -- "<request>" [customer-id] [--planner http]'); process.exit(2); }

const seedData = JSON.parse(readFileSync(new URL("../data/world-seed.json", import.meta.url), "utf8"));
const world = new World(seedData);
const result = await runAgent({
  task: text, session: { customerId: customer }, registry: buildRegistry(), world,
  planner: live ? createHttpChatPlanner() : createScriptedPlanner(),
  clock: live ? new SystemClock() : new VirtualClock(),
  approver: async (req) => { console.log(`approval requested: ${req.reason} -> auto-approved in this CLI`); return { approved: true, by: "cli" }; },
});
for (const h of result.history) console.log(`step ${h.step}  ${h.tool}  ${JSON.stringify(h.args)}  ${h.ok ? "ok" : `refused: ${h.error.type}`}${h.diff.length ? `  [${h.diff.join("; ")}]` : ""}`);
console.log(`\n${result.termination}: ${result.reason}\n${result.finalMessage}\nworld: ${result.worldDiff.join("; ") || "no change"}`);
