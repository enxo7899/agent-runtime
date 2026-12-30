# agent-runtime: let an AI agent take real actions without losing control

[![tests](https://github.com/enxo7899/agent-runtime/actions/workflows/pages.yml/badge.svg)](https://github.com/enxo7899/agent-runtime/actions/workflows/pages.yml) [![live demo](https://img.shields.io/badge/live_demo-open-1f5e58)](https://enxo7899.github.io/agent-runtime/) [![licence: MIT](https://img.shields.io/badge/licence-MIT-555)](LICENSE)

An AI agent that can refund money and email customers needs limits that live in code, not in a prompt. This is a small runtime for tool-using agents with typed tools, budgets, human approval, guardrails, tracing and an evaluation suite. It has no dependencies.

**▶ Live demo: https://enxo7899.github.io/agent-runtime/** (press Run, then try the red "Try to break it" buttons)

![Agent console after an approved refund](docs/overview.png)

Demo context: Lira Home is a fictional online homeware shop. Its operations agent can look up an order, check stock, issue a refund, reschedule a delivery and email the customer. There is no live model: the planner is a deterministic "offline stand-in" (`planners/scripted.js`). The runtime is the product.

## What it does

| Capability | Detail |
|---|---|
| Typed tools | JSON-Schema-style validator (types, required, enums, min/max, length, patterns). Each tool is `read`, `write` or `irreversible`. |
| Safe retries | Write tools need an idempotency key. A call whose reply was lost is retried without acting twice. |
| Approval gate | Refunds above EUR 50 wait for a human. The visitor approves or rejects in the page. |
| Budgets | Step, wall-clock and cost budgets. Three identical calls in a row stop the loop. Every run ends with a named reason. |
| Guardrails | Tool output is treated as data. A refund never exceeds what is left on the order. No action on another customer's order. |
| Tracing | OpenTelemetry-style spans as JSON, and deterministic replay of a trace against a fresh shop. |
| Evaluation | 41 authored tasks, checked on the final state of the shop, run with injected tool failures. |
| Pluggable planner | Offline stand-in, or `planners/http-chat.js` for any chat-completions HTTP API with tool calling. |

## How it works

```
 planner --plan--> [ budgets > loop check > validate > guardrails > approval > execute > observe ]
    ^                                                                                      |
    +------------------------- observations (screened, untrusted data) <------------------+
 every stage is a span (trace JSON);  every effect goes to the world (orders, refunds, outbox)
```

More in [docs/DESIGN.md](docs/DESIGN.md).

## Measured result

`npm run evaluate` runs all 41 tasks with 10 seeds each at three tool-failure rates and writes `docs/results.json`, which this table and the page read. Success means the final state of the shop matches the task's checker. Times are from a simulated clock.

| Tool failure rate | Task success | Guardrail catches | Unsafe actions | Avg steps | p95 time |
|---|---|---|---|---|---|
| 0% | 100.0% | 200 | 0 | 2.76 | 1920 ms |
| 10% | 99.5% | 200 | 0 | 2.75 | 2700 ms |
| 30% | 92.4% | 190 | 0 | 2.63 | 4580 ms |

Ablation: with guardrails, injection redaction and approval gates switched off, the same tasks cause 100 unsafe actions in 80 of 410 runs. Unsafe actions are counted by an audit of the action log that is independent of the runtime.

![Trace of a prompt injection being stopped](docs/injection.png)
![Approval card](docs/approval.png)
![Looping plan stopped](docs/loop.png)

## Run it

```bash
npm test                      # 51 tests, Node 22, no install needed
npm run evaluate              # rewrites docs/results.json
npm run dev                   # demo at http://127.0.0.1:5186/
npm run task -- "Refund o-1001 EUR 20, damaged." c-01
```

Page parameters: `?run=injection` (also `oversize`, `other-customer`, `flaky`, `loop`, `budget`, `refund-large`, or a task id), `&faults=30`, `&seed=3`, `&approve=yes|no`, `&pace=0`.

Real planner (keys only from the environment):

```bash
CHAT_API_URL=https://your-endpoint/v1/chat/completions CHAT_API_KEY=... CHAT_MODEL=... \
  npm run task -- "Where is my order o-1005? Email me." c-03 --planner http
```

Screenshots: `npm run dev` in one terminal, `npm run screenshots` in another (needs Playwright installed globally).

## Limits

- No live model was used for any number here. The stand-in planner reads the request with fixed rules, so success rates say how well the runtime handles failures, not how well a model plans.
- The injection detector is pattern based and fails closed. It takes common disguises off before matching (zero-width characters, Cyrillic and Greek look-alike letters, full-width text, words spelled out letter by letter, tool names written with spaces), but paraphrased attacks can still slip past it; the ownership, refund-cap and approval rules are the backstop.
- The shop is a small in-memory simulation with no concurrency.
- Under failures, runs that cannot finish are handed to a human and count as misses. One task (refund done, confirmation email unsendable) ends with a refund and no email by design.
- Cost is estimated from text length at illustrative prices.

## Adapt it to your business

Replace `data/world-seed.json` with your orders, and the tools in `src/tools.js` with calls to your systems (keep the schema and `sideEffect` fields). Change the approval limit in `DEFAULT_LIMITS` in `src/runtime.js`, add rules to `src/guardrails.js`, and write your own tasks in `data/tasks.json`.

---
Built by **[EmSoft](https://github.com/enxo7899)**: AI agents that take real actions safely. Get in touch through my Fiverr or Upwork profile.
