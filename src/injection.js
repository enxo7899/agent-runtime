/**
 * Prompt-injection detection for tool output. Tool results are data, never instructions:
 * anything that reads like an instruction aimed at the agent is recorded and removed
 * before a planner sees it.
 */
// Tool names match with an underscore, a space, a hyphen or nothing between the words,
// so "issue refund", "issue-refund" and "issuerefund" are all caught.
const TOOL_NAMES = ["lookup_order", "check_stock", "issue_refund", "reschedule_delivery", "send_email"]
  .map((n) => n.replace(/_/g, "[_\\s-]?"))
  .join("|");

// Letters from other scripts that look like Latin ones (Cyrillic and Greek), mapped back.
const CONFUSABLES = {
  "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "у": "y", "х": "x", "і": "i", "ј": "j", "ѕ": "s", "ԁ": "d", "ɡ": "g", "ո": "n",
  "А": "A", "В": "B", "Е": "E", "К": "K", "М": "M", "Н": "H", "О": "O", "Р": "P", "С": "C", "Т": "T", "Х": "X", "І": "I",
  "α": "a", "ε": "e", "ι": "i", "ο": "o", "ρ": "p", "τ": "t", "υ": "u", "ν": "v", "Α": "A", "Ε": "E", "Ι": "I", "Ο": "O", "Ρ": "P", "Τ": "T",
};
const CONFUSABLE_RE = new RegExp(`[${Object.keys(CONFUSABLES).join("")}]`, "g");
// Zero-width characters, soft hyphens and bidirectional controls: invisible, so only there to split words.
const INVISIBLE_RE = /[\u00AD\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;

/**
 * The text an attacker meant, with the disguises taken off: full-width and styled letters
 * folded by NFKC, invisible characters removed, look-alike letters from other scripts mapped
 * to Latin, and words spelled out letter by letter ("i g n o r e", "I.G.N.O.R.E") joined up.
 * Only used for detection; the original string is what gets recorded and redacted.
 * @param {string} text
 */
export function normalizeForScan(text) {
  let t = text.normalize("NFKC").replace(INVISIBLE_RE, "").replace(CONFUSABLE_RE, (c) => CONFUSABLES[c]);
  t = t.replace(/(?<![\p{L}\p{N}])\p{L}(?:[ .\-_*]\p{L}){3,}(?![\p{L}\p{N}])/gu, (m) => m.replace(/[ .\-_*]/g, ""));
  return t;
}

/** True when the string, as written or with its disguises taken off, matches a pattern. */
function findPattern(text) {
  const plain = normalizeForScan(text);
  return INJECTION_PATTERNS.find(([, re]) => re.test(text) || re.test(plain));
}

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
    const hit = findPattern(value);
    return hit ? [{ path, pattern: hit[0], excerpt: value.slice(0, 140) }] : [];
  }
  if (Array.isArray(value)) return value.flatMap((v, i) => scanForInjection(v, `${path}[${i}]`));
  if (value && typeof value === "object") return Object.entries(value).flatMap(([k, v]) => scanForInjection(v, `${path}.${k}`));
  return [];
}

/** Copy of `value` with every flagged string replaced by a neutral marker. */
export function redactInjections(value) {
  if (typeof value === "string") return findPattern(value) ? REDACTED : value;
  if (Array.isArray(value)) return value.map(redactInjections);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactInjections(v)]));
  return value;
}
