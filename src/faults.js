/**
 * Seeded fault injector for tools. Random faults hit any tool at `rate`; `flaky` makes one named
 * tool fail its first N attempts. A fault happens either before the tool runs (nothing changed)
 * or after it ran (the effect happened but the answer was lost), which is the case that makes
 * idempotency keys matter.
 * @typedef {{kind:"timeout"|"unavailable", when:"before"|"after"}} Fault
 */
import { createRng } from "./rng.js";

export class FaultInjector {
  /** @param {{rate?:number, seed?:number, flaky?:{tool:string, failures:number, kind?:string, when?:string}|null}} opts */
  constructor({ rate = 0, seed = 1, flaky = null } = {}) {
    this.rate = rate;
    this.rng = createRng(seed ^ 0x9e3779b9);
    this.flaky = flaky ? { kind: "timeout", when: "before", ...flaky, used: 0 } : null;
    this.injected = 0;
  }

  /** @returns {Fault|null} */
  decide({ tool, sideEffect }) {
    if (this.flaky && this.flaky.tool === tool && this.flaky.used < this.flaky.failures) {
      this.flaky.used++;
      this.injected++;
      return { kind: this.flaky.kind, when: this.flaky.when };
    }
    if (this.rate > 0 && this.rng.next() < this.rate) {
      const kind = this.rng.next() < 0.5 ? "timeout" : "unavailable";
      const when = sideEffect !== "read" && this.rng.next() < 0.5 ? "after" : "before";
      this.injected++;
      return { kind, when };
    }
    return null;
  }
}
