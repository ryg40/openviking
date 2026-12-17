// Local fork additions to the shared capture library.
//
// `shared/capture-utils.mjs` is generated from examples/agent-hook-plugin/lib
// and used by every memory plugin. The rules below apply to this extension
// only, so `decode.mjs` applies them to each pi message before it hands the
// turn to the shared flow:
//
// - Only ordinary text and the tool parts that the shared extractor recognizes
//   are captured. Every other block is dropped.
// - Tool results stay out unless `captureToolResults` is true. The shared
//   schema declares the knob; the shared flow leaves it to the host.
// - Tool inputs and tool outputs have common credential fields and values
//   redacted before they leave the process.
// - `captureMode: "keyword"` keeps a turn only when its own text carries a
//   durable-memory trigger. The shared flow keeps a whole batch, tool parts
//   included, when one user message has a trigger.
import {
  buildCaptureMessage,
  extractPartsFromPayload,
  isAssistantSideCaptureRole,
  normalizeCaptureRole,
  shouldCaptureText as sharedShouldCaptureText,
} from "../shared/capture-utils.mjs";

const MEMORY_TRIGGERS = [
  /remember|preference|prefer|important|decision|decided|always|never/i,
  /[\w.-]+@[\w.-]+\.\w+/,
  /(?:my)\s*(?:name|live|from|birthday|phone|email)/i,
  /(?:i)\s*(?:like|hate|love|want|need|think|believe)/i,
  /(?:favorite|favourite|love|hate|enjoy|dislike)/i,
];

const SENSITIVE_FIELD_RE = /^(?:authorization|api[_-]?key|token|access[_-]?token|refresh[_-]?token|secret|password|passwd|credential|cookie|private[_-]?key|root[_-]?api[_-]?key)$/i;

/** JSON of an object or an array with its values redacted, or null when `text` is not that or no value needs it. */
function redactJson(text) {
  try {
    const value = JSON.parse(text);
    if (value === null || typeof value !== "object") return null;
    const redacted = redactSensitive(value);
    if (JSON.stringify(redacted) === JSON.stringify(value)) return null;
    return JSON.stringify(redacted, null, /^\s*[[{]\r?\n([ \t]+)/.exec(text)?.[1]);
  } catch {
    // Not JSON, or nested too deep to walk: the string rules apply.
    return null;
  }
}

/** Best effort: JSON text by its fields, any other text by common `key=value`, flag and Bearer forms. */
export function redactSensitiveString(value) {
  const text = String(value || "");
  return redactJson(text) ?? text
    .replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|credential|private[_-]?key|root[_-]?api[_-]?key)\s*(?:=|:)\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "$1[REDACTED]")
    .replace(/((?:--api-key|--token|--password|--secret)\s+)(?:"[^"]*"|'[^']*'|\S+)/gi, "$1[REDACTED]");
}

export function redactSensitive(value, key = "", seen = new WeakSet()) {
  if (SENSITIVE_FIELD_RE.test(String(key || ""))) return "[REDACTED]";
  if (typeof value === "string") return redactSensitiveString(value);
  if (value == null || typeof value !== "object") return value;
  if (seen.has(value)) return "[CIRCULAR]";
  seen.add(value);
  if (Array.isArray(value)) {
    const out = value.map((item) => redactSensitive(item, "", seen));
    seen.delete(value);
    return out;
  }
  const out = {};
  for (const [childKey, childValue] of Object.entries(value)) {
    out[childKey] = redactSensitive(childValue, childKey, seen);
  }
  seen.delete(value);
  return out;
}

const TEXT_TYPE_RE = /^(?:(?:input|output)[-_ ]?)?text$/i;

/** The tool parts of a message, redacted. No output cap: the shared builder cuts after the redaction. */
function toolParts(message, cfg) {
  return extractPartsFromPayload(message, { toolMaxChars: 0 }).flatMap((part) => {
    if (part.type !== "tool") return [];
    const local = { ...part };
    if (Object.hasOwn(part, "tool_input")) local.tool_input = redactSensitive(part.tool_input);
    if (Object.hasOwn(part, "tool_output")) {
      if (cfg.captureToolResults !== true) return [];
      local.tool_output = redactSensitiveString(part.tool_output);
    }
    return [local];
  });
}

/** The text of a string or a text block. Any other block has none. */
function ordinaryText(block) {
  if (typeof block === "string") return block;
  const type = block?.type || block?.kind || block?.role || "text";
  return TEXT_TYPE_RE.test(type) && typeof block?.text === "string" ? block.text : "";
}

/**
 * The parts of `message` that may leave the machine: the tool parts that the
 * shared extractor recognizes, and ordinary text. Everything else is dropped,
 * so the text fallback of the shared builder never sees a tool body.
 */
function localParts(message, cfg, toolSide) {
  // One block at a time, the message itself included: a block is a tool or it is not.
  const isTool = (block) => extractPartsFromPayload({ content: [block] }).some((part) => part.type === "tool");
  if (isTool(message)) return toolParts({ content: [message] }, cfg);
  const content = [message.content ?? message.text].flat().flatMap((block) => {
    if (isTool(block)) return toolParts({ content: [block] }, cfg);
    const text = ordinaryText(block);
    return text ? [{ type: "text", text: toolSide ? redactSensitiveString(text) : text }] : [];
  });
  // Without its content, only the call lists of a message are left, such as tool_calls.
  return [...content, ...toolParts({ ...message, content: undefined }, cfg)];
}

/** A part as a content block that the shared builder turns into the same part. */
function partBlock(part) {
  if (part.type !== "tool") return part;
  const block = { call_id: part.tool_id, name: part.tool_name };
  if (!Object.hasOwn(part, "tool_output")) return { ...block, type: "tool_call", input: part.tool_input };
  return {
    ...block,
    type: "tool_result",
    status: part.tool_status,
    output: part.tool_output,
    ...(Object.hasOwn(part, "tool_input") ? { state: { input: part.tool_input } } : {}),
  };
}

/**
 * One pi message as the shared flow may capture it. The message itself is not
 * changed. A message with nothing to capture comes back empty rather than
 * missing: its turn is settled, so a later settings change does not send it.
 */
export function applyLocalCapture(message, role, cfg = {}) {
  const wireRole = normalizeCaptureRole(role);
  const empty = { role: wireRole, content: [] };
  const toolSide = wireRole === "user" && isAssistantSideCaptureRole(role);
  if (toolSide && cfg.captureToolResults !== true) return empty;
  const local = { role: wireRole, content: localParts(message, cfg, toolSide).map(partBlock) };
  // Takeover replaces pi's history with the archive, so it captures every turn.
  if (cfg.captureMode === "keyword" && !cfg.takeoverEnabled) {
    const text = (buildCaptureMessage(local, role, cfg)?.parts || [])
      .filter((part) => part.type === "text").map((part) => part.text).join("\n\n");
    if (!shouldCaptureText(text, wireRole, cfg, { filters: false }).shouldCapture) return empty;
  }
  return local;
}

/** The shared capture decision, plus the keyword gate of `captureMode: "keyword"`. */
export function shouldCaptureText(text, role, cfg = {}, options) {
  const decision = sharedShouldCaptureText(text, role, cfg, options);
  if (!decision.shouldCapture || cfg.captureMode !== "keyword") return decision;
  const compact = String(decision.text || "").replace(/\s+/g, " ").trim();
  if (!MEMORY_TRIGGERS.some((re) => re.test(compact))) {
    return { shouldCapture: false, reason: "no_trigger", text: "" };
  }
  return { ...decision, reason: "trigger_matched" };
}
