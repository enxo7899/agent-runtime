/**
 * Typed tool registry.
 * @typedef {"read"|"write"|"irreversible"} SideEffect
 * @typedef {object} ToolDef
 * @property {string} name
 * @property {string} description
 * @property {SideEffect} sideEffect
 * @property {object} schema JSON-Schema-style argument schema
 * @property {number} [latencyMs] simulated latency for the virtual clock
 * @property {(args: object, ctx: object) => string|null} [approval] returns a reason when a human must approve
 * @property {(args: object, ctx: object) => Promise<object>|object} run
 */
import { validate } from "./schema.js";
import { hashOf } from "./hash.js";
import { UnknownToolError, IdempotencyConflict } from "./errors.js";

export const SIDE_EFFECTS = ["read", "write", "irreversible"];

export class ToolRegistry {
  constructor() { /** @type {Map<string, ToolDef>} */ this.tools = new Map(); }

  /** @param {ToolDef} def */
  register(def) {
    if (this.tools.has(def.name)) throw new Error(`Tool ${def.name} is already registered`);
    if (!SIDE_EFFECTS.includes(def.sideEffect)) throw new Error(`Tool ${def.name} needs a sideEffect of read, write or irreversible`);
    const keyed = def.schema.required?.includes("idempotency_key") && def.schema.properties?.idempotency_key;
    if (def.sideEffect !== "read" && !keyed) throw new Error(`Tool ${def.name} has side effects, so its schema must require idempotency_key`);
    this.tools.set(def.name, def);
    return this;
  }

  has(name) { return this.tools.has(name); }

  get(name) {
    const tool = this.tools.get(name);
    if (!tool) throw new UnknownToolError(name);
    return tool;
  }

  /** Function-calling style descriptions, safe to hand to a planner. */
  describe() {
    return [...this.tools.values()].map((t) => ({ name: t.name, description: t.description, sideEffect: t.sideEffect, parameters: t.schema }));
  }

  /** @returns {{path:string, message:string}[]} */
  validate(name, args) { return validate(this.get(name).schema, args); }

  /**
   * Run a tool. Write and irreversible tools are idempotent: a second call with the same key and
   * the same arguments returns the first result and does nothing; the same key with different
   * arguments is refused.
   */
  async invoke(name, args, ctx) {
    const tool = this.get(name);
    if (tool.sideEffect === "read") return { value: await tool.run(args, ctx), replayed: false };
    const store = ctx.world.idempotency;
    const key = args.idempotency_key;
    const fingerprint = hashOf({ name, args: { ...args, idempotency_key: undefined } });
    const seen = store.get(key);
    if (seen) {
      if (seen.fingerprint !== fingerprint) throw new IdempotencyConflict(key);
      return { value: seen.value, replayed: true };
    }
    const value = await tool.run(args, ctx);
    store.set(key, { fingerprint, value });
    return { value, replayed: false };
  }
}
