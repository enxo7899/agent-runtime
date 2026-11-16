/** Error types. Every error carries a stable `code` that ends up in traces and observations. */

export class AgentError extends Error {
  /**
   * @param {string} code stable machine-readable code
   * @param {string} message human-readable explanation
   * @param {object} [details] extra structured data
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.details = details;
  }
}

/** The planner proposed arguments that do not match the tool schema. */
export class ValidationError extends AgentError {
  constructor(message, details) { super("validation", message, details); }
}

/** The planner named a tool that is not registered. */
export class UnknownToolError extends AgentError {
  constructor(name) { super("unknown_tool", `No tool named "${name}"`, { tool: name }); }
}

/** A code-level rule refused the call. `code` is the rule name. */
export class GuardrailViolation extends AgentError {
  constructor(rule, message) { super(rule, message, { rule }); }
}

/** The tool ran and reported a business-level failure. Retrying will not help. */
export class DomainError extends AgentError {
  constructor(code, message) { super(code, message); this.retryable = false; }
}

/** The tool could not be reached or answered badly. Retrying may help. */
export class TransientToolError extends AgentError {
  constructor(message = "Tool temporarily unavailable") { super("unavailable", message); this.retryable = true; }
}

/** The tool did not answer within the per-call timeout. */
export class ToolTimeoutError extends TransientToolError {
  constructor(tool, ms) { super(`${tool} timed out after ${ms} ms`); this.code = "timeout"; }
}

/** An idempotency key was reused with different arguments. */
export class IdempotencyConflict extends AgentError {
  constructor(key) { super("idempotency_conflict", `Idempotency key "${key}" was already used with different arguments`, { key }); this.retryable = false; }
}

/** The planner failed or returned something that is not a valid plan. */
export class PlannerError extends AgentError {
  constructor(message) { super("planner_error", message); }
}
