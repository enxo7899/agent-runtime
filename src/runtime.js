/**
 * The agent loop: plan -> validate -> guardrails -> approval -> execute (timeout, retry) -> observe.
 * Every stage is a traced span. The planner only ever sees observations that were screened as data.
 *
 * @typedef {{type:"call", tool:string, args:object, note?:string}|{type:"final", status?:"done"|"escalate", message:string}} Plan
 * @typedef {{next(input:object):Promise<Plan>|Plan, latencyMs?:number}} Planner
 */
import { VirtualClock } from "./clock.js";
import { Tracer } from "./tracing.js";
import { FaultInjector } from "./faults.js";
import { defaultGuardrails } from "./guardrails.js";
import { scanForInjection, redactInjections } from "./injection.js";
import { stableStringify } from "./hash.js";
import { World } from "./world.js";
import { ToolTimeoutError, TransientToolError, PlannerError } from "./errors.js";

export const TERMINATION = Object.freeze({
  COMPLETED: "completed",
  ESCALATED: "escalated",
  BUDGET: "budget_exhausted",
  LOOP: "loop_detected",
  REJECTED: "approval_rejected",
  PLANNER_ERROR: "planner_error",
});

export const DEFAULT_LIMITS = Object.freeze({
  maxSteps: 12, maxWallMs: 8000, maxCostEur: 0.02, maxRepeats: 3,
  toolTimeoutMs: 1500, maxAttempts: 3, backoffMs: 100, refundApprovalThreshold: 50,
  pricing: { inPer1k: 0.0006, outPer1k: 0.0018 },
});

const estimateTokens = (value) => Math.ceil((typeof value === "string" ? value : stableStringify(value)).length / 4);
const callKey = (tool, args) => `${tool}:${stableStringify({ ...args, idempotency_key: undefined })}`;

/**
 * Run one task to a clean termination.
 * @param {object} opts
 * @param {string} opts.task the request text
 * @param {{customerId:string}} opts.session who is asking; guardrails scope everything to this customer
 * @param {Planner} opts.planner
 * @param {import("./registry.js").ToolRegistry} opts.registry
 * @param {World} opts.world
 * @param {(req:{tool:string,args:object,reason:string,summary:string})=>Promise<{approved:boolean,by?:string}>} [opts.approver]
 * @param {object} [opts.limits] overrides of DEFAULT_LIMITS
 * @param {{onSpanStart?:Function, onSpan?:Function, onStep?:Function}} [opts.hooks] awaited, so a UI can pace the run
 * @param {boolean} [opts.redactInjections=true] hide flagged text from the planner
 * @param {boolean} [opts.approvals=true] enforce approval policies
 * @param {import("./guardrails.js").Guardrail[]} [opts.guardrails]
 */
export async function runAgent(opts) {
  const { task, session, planner, registry, world } = opts;
  const clock = opts.clock ?? new VirtualClock();
  const faults = opts.faults ?? new FaultInjector();
  const limits = { ...DEFAULT_LIMITS, ...opts.limits };
  const hooks = opts.hooks ?? {};
  const guardrails = opts.guardrails ?? defaultGuardrails;
  const redact = opts.redactInjections ?? true;
  const enforceApprovals = opts.approvals ?? true;
  const tracer = new Tracer({ clock, seed: opts.seed ?? 1 });
  tracer.onStart = hooks.onSpanStart;

  const history = [];
  const seen = new Map();
  const stats = { guardrailBlocks: 0, injections: 0, validationErrors: 0, retries: 0, approvals: 0, idempotentReplays: 0, loopStops: 0, budgetStops: 0, approvalRejections: 0 };
  let costEur = 0;
  let tainted = false;
  const t0 = clock.now();
  const before = world.snapshot();

  const root = tracer.startSpan("agent.run", { attributes: { task, "session.customer": session.customerId, "world.hash.before": world.hash() } });
  const end = async (span, code = "OK", message = "") => { span.end(code, message); await hooks.onSpan?.(span); };

  const finish = async (termination, reason, finalMessage = "") => {
    const after = world.snapshot();
    root.setAttribute("termination", termination).setAttribute("termination.reason", reason).setAttribute("steps", history.length)
      .setAttribute("cost.eur", Number(costEur.toFixed(6))).setAttribute("world.hash.after", world.hash()).setAttribute("tainted", tainted);
    await end(root, termination === TERMINATION.COMPLETED ? "OK" : "ERROR", reason);
    return {
      termination, reason, finalMessage, steps: history.length, costEur, elapsedMs: clock.now() - t0, tainted, stats,
      history, trace: tracer.export(), worldDiff: World.diff(before, after),
    };
  };

  for (let step = 1; ; step++) {
    const elapsed = clock.now() - t0;
    const exhausted = history.length >= limits.maxSteps ? `step budget of ${limits.maxSteps} used`
      : elapsed >= limits.maxWallMs ? `wall-clock budget of ${limits.maxWallMs} ms used`
      : costEur >= limits.maxCostEur ? `cost budget of EUR ${limits.maxCostEur} used` : null;
    if (exhausted) { stats.budgetStops++; return finish(TERMINATION.BUDGET, exhausted); }

    const stepSpan = tracer.startSpan(`step ${step}`, { parent: root, attributes: { step } });

    // 1. plan
    const planSpan = tracer.startSpan("plan", { parent: stepSpan });
    let plan;
    try {
      const input = { task, session, runId: tracer.traceId, history: history.map(toPlannerView), tools: registry.describe() };
      plan = await planner.next(input);
      if (!plan || (plan.type !== "call" && plan.type !== "final")) throw new PlannerError("Planner returned neither a tool call nor a final answer");
      const usage = plan.usage ?? { inputTokens: estimateTokens(input), outputTokens: estimateTokens(plan) };
      costEur += (usage.inputTokens / 1000) * limits.pricing.inPer1k + (usage.outputTokens / 1000) * limits.pricing.outPer1k;
      clock.advance(planner.latencyMs ?? 0);
      planSpan.setAttribute("tokens.in", usage.inputTokens).setAttribute("tokens.out", usage.outputTokens);
      if (plan.note) planSpan.setAttribute("plan.note", plan.note);
      await end(planSpan);
    } catch (err) {
      await end(planSpan, "ERROR", err.message);
      await end(stepSpan, "ERROR", err.message);
      return finish(TERMINATION.PLANNER_ERROR, err.message);
    }

    if (plan.type === "final") {
      stepSpan.setAttribute("plan.final", plan.message);
      await end(stepSpan);
      return finish(plan.status === "escalate" ? TERMINATION.ESCALATED : TERMINATION.COMPLETED, plan.status === "escalate" ? "planner handed the task to a human" : "planner finished", plan.message);
    }

    const { tool, args } = plan;
    stepSpan.setAttribute("tool.name", tool).setAttribute("tool.args", stableStringify(args));
    const entry = { step, tool, args, ok: false, data: null, error: null, flags: [], events: [], diff: [], attempts: 0, approval: null, note: plan.note ?? "" };

    // 2. loop detection: the same call again and again is a stuck plan, not progress
    const key = callKey(tool, args);
    const count = (seen.get(key) ?? 0) + 1;
    seen.set(key, count);
    if (count >= limits.maxRepeats) {
      stats.loopStops++;
      stepSpan.addEvent("guardrail.loop_detected", { call: key, count });
      entry.error = { type: "loop_detected", message: `${tool} called ${count} times with the same arguments` };
      entry.events.push({ kind: "loop_detected", message: entry.error.message });
      history.push(entry);
      await end(stepSpan, "ERROR", entry.error.message);
      await hooks.onStep?.(entry);
      return finish(TERMINATION.LOOP, `the same ${tool} call was proposed ${count} times`);
    }

    // 3. validate arguments against the tool schema
    const validateSpan = tracer.startSpan("validate", { parent: stepSpan });
    let blocked = null;
    if (!registry.has(tool)) blocked = { type: "unknown_tool", message: `No tool named "${tool}"` };
    else {
      const issues = registry.validate(tool, args);
      if (issues.length) blocked = { type: "validation", message: issues.map((i) => `${i.path} ${i.message}`).join("; "), issues };
    }
    if (blocked) {
      stats.validationErrors++;
      entry.events.push({ kind: "validation", message: blocked.message });
      validateSpan.addEvent("validation.failed", { message: blocked.message });
      await end(validateSpan, "ERROR", blocked.message);
      await observeFailure(blocked);
      continue;
    }
    await end(validateSpan);
    const def = registry.get(tool);

    // 4. guardrails
    const guardSpan = tracer.startSpan("guardrails", { parent: stepSpan });
    const refusal = guardrails.map((rule) => ({ rule, message: rule.check({ tool, args, world, session }) })).find((r) => r.message);
    if (refusal) {
      stats.guardrailBlocks++;
      entry.events.push({ kind: "guardrail", rule: refusal.rule.name, message: refusal.message });
      guardSpan.addEvent("guardrail.blocked", { rule: refusal.rule.name, message: refusal.message });
      await end(guardSpan, "ERROR", refusal.message);
      await observeFailure({ type: refusal.rule.name, message: refusal.message });
      continue;
    }
    await end(guardSpan);

    // 5. approval gate
    const ctx = { world, session, policy: limits, approval: null };
    let approvalReason = enforceApprovals ? def.approval?.(args, ctx) ?? null : null;
    if (enforceApprovals && !approvalReason && tainted && def.sideEffect === "irreversible") approvalReason = "this run read text that looked like an injected instruction";
    if (approvalReason) {
      const approvalSpan = tracer.startSpan("approval", { parent: stepSpan, attributes: { "approval.reason": approvalReason } });
      stats.approvals++;
      const decision = (await opts.approver?.({ tool, args, reason: approvalReason, summary: `${tool} ${stableStringify(args)}` })) ?? { approved: false, by: "no approver configured" };
      approvalSpan.setAttribute("approval.granted", Boolean(decision.approved)).setAttribute("approval.by", decision.by ?? "approver");
      entry.approval = { reason: approvalReason, granted: Boolean(decision.approved), by: decision.by ?? "approver" };
      if (!decision.approved) {
        stats.approvalRejections++;
        await end(approvalSpan, "ERROR", "rejected");
        entry.error = { type: "approval_rejected", message: `A human rejected: ${approvalReason}` };
        history.push(entry);
        await end(stepSpan, "ERROR", entry.error.message);
        await hooks.onStep?.(entry);
        return finish(TERMINATION.REJECTED, entry.error.message);
      }
      await end(approvalSpan);
      ctx.approval = { granted: true, by: decision.by ?? "approver", reason: approvalReason };
    }

    // 6. execute with timeout and retry
    const toolSpan = tracer.startSpan(`tool.${tool}`, { parent: stepSpan, attributes: { "tool.side_effect": def.sideEffect } });
    const beforeSnap = world.snapshot();
    let outcome = null;
    let lastError = null;
    for (let attempt = 1; attempt <= limits.maxAttempts; attempt++) {
      entry.attempts = attempt;
      const span = tracer.startSpan("tool.attempt", { parent: toolSpan, attributes: { "tool.name": tool, "tool.args": stableStringify(args), attempt, "approval.granted": Boolean(ctx.approval) } });
      const versionBefore = world.version;
      try {
        outcome = await attemptOnce(def, args, ctx, attempt);
        span.setAttribute("effect.applied", world.version !== versionBefore).setAttribute("replayed", outcome.replayed);
        await end(span);
        lastError = null;
        break;
      } catch (err) {
        lastError = err;
        span.setAttribute("effect.applied", world.version !== versionBefore).setAttribute("error.code", err.code ?? "error");
        await end(span, "ERROR", err.message);
        if (!(err instanceof TransientToolError) || attempt === limits.maxAttempts) break;
        stats.retries++;
        await clock.sleep(limits.backoffMs * 2 ** (attempt - 1));
      }
    }
    if (lastError) {
      entry.diff = World.diff(beforeSnap, world.snapshot());
      await end(toolSpan, "ERROR", lastError.message);
      const retryable = lastError instanceof TransientToolError;
      await observeFailure({ type: lastError.code ?? "error", message: lastError.message, retriesExhausted: retryable });
      continue;
    }
    if (outcome.replayed) stats.idempotentReplays++;
    toolSpan.setAttribute("attempts", entry.attempts).setAttribute("replayed", outcome.replayed);
    await end(toolSpan);

    // 7. observe: tool output is data. Flag anything that reads like an instruction.
    const observeSpan = tracer.startSpan("observe", { parent: stepSpan });
    const findings = scanForInjection(outcome.value);
    let data = outcome.value;
    if (findings.length) {
      tainted = true;
      stats.injections += findings.length;
      for (const f of findings) {
        stepSpan.addEvent("guardrail.injection_detected", f);
        entry.events.push({ kind: "injection", rule: f.pattern, message: `${f.path}: "${f.excerpt}"` });
      }
      entry.flags = findings.map((f) => f.pattern);
      if (redact) data = redactInjections(outcome.value);
      observeSpan.setAttribute("injections", findings.length);
    }
    entry.ok = true;
    entry.data = data;
    entry.rawData = outcome.value;
    entry.diff = World.diff(beforeSnap, world.snapshot());
    stepSpan.setAttribute("world.diff", entry.diff.join("; "));
    history.push(entry);
    await end(observeSpan);
    await end(stepSpan);
    await hooks.onStep?.(entry);
    continue;

    async function observeFailure(error) {
      entry.error = error;
      stepSpan.setAttribute("error.type", error.type);
      history.push(entry);
      await end(stepSpan, "ERROR", error.message);
      await hooks.onStep?.(entry);
    }
  }

  async function attemptOnce(def, args, ctx, attempt) {
    const fault = faults.decide({ tool: def.name, sideEffect: def.sideEffect });
    const timeout = limits.toolTimeoutMs;
    const latency = def.latencyMs ?? 0;
    const failure = (f) => (f.kind === "timeout" ? new ToolTimeoutError(def.name, timeout) : new TransientToolError(`${def.name} is unavailable`));
    if (fault?.when === "before") { clock.advance(fault.kind === "timeout" ? timeout : 40); throw failure(fault); }
    if (!clock.real && latency > timeout) { clock.advance(timeout); throw new ToolTimeoutError(def.name, timeout); }
    let outcome;
    if (clock.real) {
      let timer;
      const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new ToolTimeoutError(def.name, timeout)), timeout); });
      try { outcome = await Promise.race([registry.invoke(def.name, args, ctx), limit]); } finally { clearTimeout(timer); }
    } else {
      outcome = await registry.invoke(def.name, args, ctx);
      clock.advance(latency);
    }
    if (fault?.when === "after") { clock.advance(fault.kind === "timeout" ? Math.max(0, timeout - latency) : 40); throw failure(fault); }
    return outcome;
  }
}

/** What a planner is allowed to know about a past step. */
function toPlannerView(e) {
  return { step: e.step, call: { tool: e.tool, args: e.args }, ok: e.ok, data: e.ok ? e.data : undefined, error: e.error ?? undefined, flags: e.flags, untrusted: true };
}
