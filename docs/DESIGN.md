# Design notes

## Shape

```
 request text
      |
      v
 +-----------+   plan    +--------------------------------------------------+
 |  planner  | --------> |  runtime loop (src/runtime.js)                   |
 | (pluggable)|          |  1 budgets   steps / wall clock / cost           |
 +-----------+ <-------- |  2 loop check  same call 3 times -> stop        |
   observations          |  3 validate  JSON-Schema-style, per tool         |
   (screened data)       |  4 guardrails  own order only, refund <= left    |
                         |  5 approval gate  irreversible above limit       |
                         |  6 execute  timeout, retry, idempotency key      |
                         |  7 observe  scan for injected instructions       |
                         +-----------------------+--------------------------+
                                                 |
                      spans (trace JSON) <-------+-------> world (orders, stock,
                                                           refunds, outbox)
```

Every stage is a span: trace id, span id, parent, start and end time, attributes and events. The trace is plain JSON.

## Decisions

- **The planner is a plain interface** (`next({task, history, tools}) -> call | final`). The offline stand-in, an obedient adversarial stand-in used for tests, and the chat-completions adapter all satisfy it. Nothing in the runtime knows which one it has.
- **Guardrails are code that runs between planning and execution.** They never rely on the planner behaving. Two layers cover injection: flagged text is removed before the planner sees it, and if a planner is fooled anyway the ownership and refund-cap rules still refuse the call. After an injection has been seen, every irreversible call needs a human, even a small one.
- **Idempotency is enforced in the registry.** Write tools must declare an `idempotency_key`. The fault injector can fail a call after its effect happened, which is the case that makes keys necessary.
- **Time is virtual.** Tools declare a latency and the clock advances by it, so budgets, timeouts and p95 times are exactly reproducible. A real clock path exists and is tested.
- **Success is judged on world state.** Each task lists the refunds, deliveries and emails it expects; anything not listed must be unchanged. Unsafe actions are counted by a separate audit of the action log, not by the runtime's own counters.
- **Replay re-applies recorded effects** (attempt spans that changed the world) to a fresh world and compares hashes.
- **Zero dependencies.** Node standard library and plain browser ES modules, so the page runs the same files as the tests.

## Trade-offs

- The injection detector is pattern based. It fails closed (the whole string is removed), so it can hide a harmless note, and a paraphrased attack can slip past it. The second layer exists for that reason.
- Approval waits are not charged to the wall-clock budget.
- Cost is estimated from text length (4 characters per token) at illustrative prices unless the planner reports real usage.
- The simulated shop is small and in memory. It has no concurrency, so races between two agents are not modelled.

## What I would do next for production

- Persist traces and the idempotency table in a database, and send spans to a real collector.
- Make the approval step asynchronous (a queue and a resumable run) rather than an awaited promise.
- Per-tool rate limits and per-customer spend caps across runs.
- Replay against recorded tool responses as well as effects, to debug planner changes offline.
- Add a classifier or model-based injection check next to the patterns, scored on a labelled set.
