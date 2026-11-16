/**
 * A small JSON-Schema-style validator. Supported keywords: type, enum, minimum, maximum,
 * minLength, maxLength, pattern, required, properties, additionalProperties (false only),
 * items, minItems, maxItems.
 * @typedef {{path: string, message: string}} SchemaIssue
 */

const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);

function matchesType(type, v) {
  if (type === "integer") return Number.isInteger(v);
  if (type === "number") return typeof v === "number" && Number.isFinite(v);
  return typeOf(v) === type;
}

/**
 * @param {object} schema
 * @param {unknown} value
 * @param {string} [path]
 * @returns {SchemaIssue[]} empty when valid
 */
export function validate(schema, value, path = "$") {
  const issues = [];
  const add = (message) => issues.push({ path, message });
  if (schema.type && !matchesType(schema.type, value)) {
    add(`expected ${schema.type}, got ${typeOf(value)}`);
    return issues;
  }
  if (schema.enum && !schema.enum.includes(value)) add(`must be one of ${schema.enum.join(", ")}`);
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) add(`must be at least ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) add(`must be at most ${schema.maximum}`);
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) add(`must have at least ${schema.minLength} characters`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) add(`must have at most ${schema.maxLength} characters`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) add(`must match ${schema.pattern}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) add(`must have at least ${schema.minItems} items`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) add(`must have at most ${schema.maxItems} items`);
    if (schema.items) value.forEach((item, i) => issues.push(...validate(schema.items, item, `${path}[${i}]`)));
  }
  if (typeOf(value) === "object") {
    for (const key of schema.required ?? []) {
      if (!(key in value)) issues.push({ path: `${path}.${key}`, message: "is required" });
    }
    const props = schema.properties ?? {};
    for (const [key, sub] of Object.entries(props)) {
      if (key in value) issues.push(...validate(sub, value[key], `${path}.${key}`));
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(key in props)) issues.push({ path: `${path}.${key}`, message: "is not an allowed argument" });
      }
    }
  }
  return issues;
}
