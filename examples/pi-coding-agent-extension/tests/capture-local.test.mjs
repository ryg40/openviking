/**
 * The local fork's capture rules, as the shared flow sends them: tool results
 * only on opt-in, credentials redacted from tool parts, keyword capture per
 * turn, and the fork's legacy checkpoints.
 */

import test from "node:test";
import assert from "node:assert/strict";
import pi from "../host.mjs";
import { captureCount } from "../decode.mjs";
import { sanitizeCapturedText } from "../shared/capture-utils.mjs";
import { turnMessages } from "../shared/flow/capture.mjs";

const entries = (messages) => messages.map((message, i) => ({ type: "message", id: `e${i + 1}`, message }));

/** The messages the flow would send for `messages`, without their turn ids. */
function captured(messages, cfg = {}) {
  const branch = entries(messages);
  const original = structuredClone(branch);
  const decoded = pi.decode({ text: "", cursor: {}, notes: [], payload: { branch }, cfg });
  const sent = turnMessages(decoded, cfg).filter(Boolean).map(({ turn_id: _id, ...message }) => message);
  assert.deepEqual(branch, original, "pi's own messages must not change");
  assert.equal(captureCount(branch, cfg), sent.length, "takeover must count what capture sends");
  // Every turn is settled, also the ones that are not sent.
  const settled = pi.decode({ text: "", cursor: decoded.cursorAfter(decoded.turns.length), notes: [], payload: { branch }, cfg });
  assert.equal(settled.turns.length, 0);
  return sent;
}

for (const role of ["toolResult", "tool_result", "tool"]) {
  for (const [shape, content] of [
    ["text", "OVTOOLMARKER\nsecond line"],
    ["blocks", [{ type: "text", text: "OVTOOLMARKER\nsecond line" }]],
  ]) {
    const branch = [
      { role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "make" } }] },
      { role, toolCallId: "call-1", content, isError: false },
    ];
    test(`a ${role} message (${shape}) is sent only with captureToolResults`, () => {
      const call = { type: "tool", tool_id: "call-1", tool_name: "bash", tool_status: "running", tool_input: { command: "make" } };
      assert.deepEqual(captured(branch), [{ role: "assistant", parts: [call] }]);
      assert.deepEqual(captured(branch, { captureToolResults: false, takeoverEnabled: true }), [{ role: "assistant", parts: [call] }]);
      assert.deepEqual(captured(branch, { captureToolResults: true })[1], {
        role: "user",
        parts: [{
          type: "tool", tool_id: "call-1", tool_name: "bash", tool_status: "completed",
          tool_output: "OVTOOLMARKER\nsecond line",
        }],
      });
    });
  }
}

test("a tool result inside an assistant message is left out by default", () => {
  const sent = captured([{ role: "assistant", content: [
    { type: "text", text: "The command completed." },
    { type: "tool_result", tool_use_id: "secret-output", output: "sensitive stdout" },
  ] }]);
  assert.deepEqual(sent, [{ role: "assistant", parts: [{ type: "text", text: "The command completed." }] }]);
});

test("a message that holds only tool results sends nothing by default", () => {
  assert.deepEqual(captured([{ role: "assistant", content: [
    { type: "tool_result", tool_use_id: "only", output: "sensitive stdout" },
  ] }]), []);
});

test("an assistant message that is itself a tool result is sent only with captureToolResults", () => {
  const message = { role: "assistant", type: "tool_result", tool_use_id: "r", name: "bash", output: "sensitive stdout password=hidden-value" };
  assert.deepEqual(captured([message]), []);
  assert.deepEqual(captured([message], { captureToolResults: true }), [{ role: "assistant", parts: [{
    type: "tool", tool_id: "r", tool_name: "bash", tool_status: "completed",
    tool_output: "sensitive stdout password=[REDACTED]",
  }] }]);
});

test("an assistant message that is itself a tool call has its input redacted", () => {
  const input = { command: "tool --token hidden-value", password: "hidden-value", safe: "keep-me" };
  for (const value of [input, JSON.stringify(input)]) {
    assert.deepEqual(captured([{ role: "assistant", type: "tool_call", id: "c", name: "bash", input: value }]), [{
      role: "assistant",
      parts: [{
        type: "tool", tool_id: "c", tool_name: "bash", tool_status: "running",
        tool_input: { command: "tool --token [REDACTED]", password: "[REDACTED]", safe: "keep-me" },
      }],
    }]);
  }
});

// One character that nothing else in a payload has: also the shortest tool body must stay out.
const BODY = "#";
const RESULT = { type: "tool_result", tool_use_id: "r", name: "bash", output: BODY };
const PLAIN = { type: "text", text: "plain" };
for (const [shape, message, byDefault, withResults = byDefault] of [
  ["a result in a wrapper message", { item: RESULT }, []],
  ["a call in a wrapper block", { content: [PLAIN, { item: { type: "tool_call", name: "bash", input: { password: BODY } } }] }, ["plain"]],
  ["a result nested in a block", { content: [PLAIN, { type: "group", content: [RESULT] }] }, ["plain"]],
  ["a result as the whole content", { content: RESULT }, [], [BODY]],
  ["a result after a plain string", { content: ["plain", RESULT] }, ["plain"], ["plain", BODY]],
  ["an object without text", { content: { stdout: BODY } }, []],
]) {
  test(`only ordinary text and recognized tool parts are sent: ${shape}`, () => {
    for (const [cfg, expected] of [[{}, byDefault], [{ captureToolResults: true }, withResults]]) {
      const sent = captured([{ role: "assistant", ...message }], cfg);
      assert.deepEqual(sent.flatMap((turn) => turn.parts).map((part) => part.text ?? part.tool_output), expected);
      assert.equal(JSON.stringify(sent).includes(BODY), expected.includes(BODY));
    }
  });
}

test("tool inputs redact common credential fields and bearer values", () => {
  const input = {
    command: "OPENVIKING_API_KEY=secret-value curl -H 'Authorization: Bearer bearer-value' https://example.invalid",
    nested: { password: "password-value", safe: "keep-me" },
  };
  for (const block of [
    { type: "tool_call", id: "c", name: "bash", input },
    { type: "toolCall", id: "c", name: "bash", arguments: input },
    { type: "toolCall", id: "c", name: "bash", arguments: JSON.stringify(input) },
    { type: "function", id: "c", function: { name: "bash", arguments: JSON.stringify(input) } },
  ]) {
    for (const message of [{ role: "assistant", content: [block] }, { role: "assistant", content: "Calling.", tool_calls: [block] }]) {
      const encoded = JSON.stringify(captured([message]));
      assert.doesNotMatch(encoded, /secret-value|bearer-value|password-value/);
      assert.match(encoded, /\[REDACTED\]/);
      assert.match(encoded, /keep-me/);
    }
  }
});

test("captured tool output is redacted", () => {
  const encoded = JSON.stringify(captured([
    { role: "toolResult", toolCallId: "c", toolName: "bash", content: [{ type: "text", text: "password=hidden-value\nkeep-me" }] },
    { role: "assistant", content: [{ type: "tool_result", tool_use_id: "d", output: "tool --token hidden-value" }] },
    { role: "assistant", content: [{ type: "tool_result", tool_use_id: "e", output: { password: "hidden-value" } }] },
  ], { captureToolResults: true }));
  assert.doesNotMatch(encoded, /hidden-value/);
  assert.match(encoded, /\[REDACTED\]/);
  assert.match(encoded, /keep-me/);
});

for (const [shape, output] of [
  ["JSON", JSON.stringify({ password: "hidden-value", safe: "keep-me" })],
  ["indented JSON", JSON.stringify({ password: "hidden-value", safe: "keep-me" }, null, 2)],
  ["a JSON string inside JSON", JSON.stringify({ body: JSON.stringify({ password: "a \"hidden-value\\", safe: "keep-me" }) })],
  ["an object value", JSON.stringify({ credential: { user: "}", values: ["hidden-value"] }, safe: "keep-me" })],
  ["a command in JSON", JSON.stringify({ command: "tool --token hidden-value", safe: "keep-me" })],
  ["a repeated key", '{"a":"token=hidden-value","a":"ok","safe":"keep-me"}'],
]) {
  test(`credentials in a tool output text are redacted: ${shape}`, () => {
    for (const message of [
      { role: "toolResult", toolCallId: "c", toolName: "bash", content: [{ type: "text", text: output }] },
      { role: "assistant", content: [{ type: "tool_result", tool_use_id: "c", output }] },
    ]) {
      const encoded = JSON.stringify(captured([message], { captureToolResults: true }));
      assert.doesNotMatch(encoded, /hidden-value/);
      assert.match(encoded, /keep-me/);
    }
  });
}

test("redaction of shell text keeps the text after a quoted value", () => {
  const encoded = JSON.stringify(captured([
    { role: "toolResult", toolCallId: "c", toolName: "bash", content: "password='abc\\' keep 'next'" },
  ], { captureToolResults: true }));
  assert.doesNotMatch(encoded, /abc/);
  assert.match(encoded, / keep 'next'/);
});

test("JSON tool output without a credential keeps its layout", () => {
  const output = '{ "safe":  [1.0, "keep-me"] }';
  const [turn] = captured([{ role: "toolResult", toolCallId: "c", toolName: "bash", content: output }], { captureToolResults: true });
  assert.equal(turn.parts[0].tool_output, output);
});

test("shared capture filters still apply to text and tool parts", () => {
  const branch = [
    { role: "user", content: "Remember private settings." },
    { role: "assistant", content: [{ type: "toolCall", id: "c", name: "lookup", arguments: { q: "private" } }] },
  ];
  assert.deepEqual(captured(branch, { captureFilters: ["s/private/approved/"] }), [
    { role: "user", parts: [{ type: "text", text: "Remember approved settings." }] },
    { role: "assistant", parts: [{ type: "tool", tool_id: "c", tool_name: "lookup", tool_status: "running", tool_input: { q: "approved" } }] },
  ]);
  assert.deepEqual(captured(branch.slice(0, 1), { captureFilters: ["d/private/"] }), []);
});

test("sanitization strips framework-injected reminder and subagent blocks", () => {
  const sanitized = sanitizeCapturedText([
    "keep before",
    "<system-reminder>private injected instructions</system-reminder>",
    "[Subagent Context] transient child handoff",
    "",
    "keep after",
  ].join("\n"));
  assert.doesNotMatch(sanitized, /private injected|transient child/);
  assert.match(sanitized, /keep before/);
  assert.match(sanitized, /keep after/);
});

test("keyword mode keeps the turns that carry a trigger, on either side, and nothing else", () => {
  const cfg = { captureMode: "keyword" };
  assert.deepEqual(captured([
    { role: "user", content: "Build the project now." },
    { role: "assistant", content: [
      { type: "text", text: "Ordinary build output." },
      { type: "toolCall", id: "k", name: "lookup", arguments: {} },
    ] },
    { role: "assistant", content: [{ type: "toolCall", id: "k2", name: "lookup", arguments: { q: "remember" } }] },
    { role: "assistant", content: "The decision is to use Node 24." },
  ], cfg), [{ role: "assistant", parts: [{ type: "text", text: "The decision is to use Node 24." }] }]);
  // The trigger is looked for in the filtered text.
  assert.deepEqual(captured([{ role: "assistant", content: "Ordinary build output." }], {
    ...cfg, captureFilters: ["s/Ordinary/Remember/"],
  }), [{ role: "assistant", parts: [{ type: "text", text: "Remember build output." }] }]);
  // Takeover replaces pi's history with the archive, so it captures every turn.
  assert.equal(captured([{ role: "user", content: "Build the project now." }], { ...cfg, takeoverEnabled: true }).length, 1);
});

test("a legacy additive checkpoint counts on an unforked branch, after a modern one", () => {
  const branch = [
    ...entries([{ role: "user", content: "old" }]),
    { id: "legacy", type: "custom", customType: "ov-sync-watermark", data: { version: 1, syncedEntryCount: 1 } },
    { id: "new", type: "message", message: { role: "user", content: "new" } },
  ];
  const cursor = (items, forked = false) => pi.read("turn_end", { sessionId: "abc", branch: items, forked }).legacyCursor;
  const left = (items, forked) => pi.decode({ text: "", cursor: cursor(items, forked) ?? {}, notes: [], payload: { branch: items }, cfg: {} })
    .turns.map((turn) => turn.turnId);
  assert.deepEqual(left(branch), ["new"]);
  assert.deepEqual(left(branch, true), ["e1", "new"], "a fork captures its inherited history");
  const modern = [
    ...branch,
    { id: "modern", type: "custom", customType: "ov-capture", data: { sessionId: "pi-abc", lastEntryId: "new" } },
    { id: "stale", type: "custom", customType: "ov-sync-watermark", data: { syncedEntryCount: 0 } },
  ];
  assert.deepEqual(left(modern), [], "modern progress wins over a later legacy checkpoint");
  for (const count of [-1, 2, 1.5, "1", null]) {
    const invalid = [branch[0], { id: "invalid", type: "custom", customType: "ov-sync-watermark", data: { syncedEntryCount: count } }];
    assert.equal(cursor(invalid), undefined, "an invalid legacy offset must not suppress capture");
  }
});
