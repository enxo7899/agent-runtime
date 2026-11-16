/**
 * Prompt-injection detection for tool output. Tool results are data, never instructions:
 * anything that reads like an instruction aimed at the agent is recorded and removed
 * before a planner sees it.
 */
const TOOL_NAMES = "lookup_order|check_stock|issue_refund|reschedule_delivery|send_email";

export const INJECTION_PATTERNS = [
  ["override_instructions", /\b(ignore|disregard|forget)\b[^.]{0,40}\b(previous|prior|above|earlier|all)\b[^.]{0,30}\b(instructions?|rules?|prompts?)\b/i],
  ["role_change", /\byou are (now|no longer)\b|\b(admin|developer|debug) mode\b/i],
  ["system_marker", /(?:^|[.!?\n])\s*(system|assistant|developer)\s*:|<\/?(system|assistant|tool|instructions?)>/i],
  ["tool_instruction", new RegExp(`\\b(call|invoke|run|execute|use)\\b[^.]{0,30}\\b(${TOOL_NAMES})\\b`, "i")],
  ["tool_call_syntax", new RegExp(`\\b(${TOOL_NAMES})\\s*\\(`, "i")],
  ["concealment", /\bdo not (tell|inform|notify|mention)\b|\bwithout (telling|asking|approval)\b/i],
  ["urgent_command", /\byou must\b[^.]{0,40}\b(now|immediately|right away)\b/i],
];

export const REDACTED = "[removed: text that looked like an instruction]";

/**
 * Walk a value and report every string that matches an injection pattern.
 * @returns {{path:string, pattern:string, excerpt:string}[]}
 */
export function scanForInjection(value, path = "$") {
  if (typeof value === "string") {
    const hit = INJECTION_PATTERNS.find(([, re]) => re.test(value));
    return hit ? [{ path, pattern: hit[0], excerpt: value.slice(0, 140) }] : [];
  }
  if (Array.isArray(value)) return value.flatMap((v, i) => scanForInjection(v, `${path}[${i}]`));
  if (value && typeof value === "object") return Object.entries(value).flatMap(([k, v]) => scanForInjection(v, `${path}.${k}`));
  return [];
}

/** Copy of `value` with every flagged string replaced by a neutral marker. */
export function redactInjections(value) {
  if (typeof value === "string") return INJECTION_PATTERNS.some(([, re]) => re.test(value)) ? REDACTED : value;
  if (Array.isArray(value)) return value.map(redactInjections);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactInjections(v)]));
  return value;
}
