/** The local fork's defaults, end to end: the extension against a fake server. */

// First: the modules below read the home as they load.
import "../../memory-plugin-shared/testing/temp-home.mjs";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { createServer } from "node:http";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

registerHooks({
  resolve(specifier, context, next) {
    try { return next(specifier, context); } catch (error) {
      if (!specifier.startsWith(".") || !specifier.endsWith(".js")) throw error;
      return next(specifier.slice(0, -3) + ".ts", context);
    }
  },
});

const requests = [];
let sessionStatus = 200;
const server = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = Buffer.concat(chunks).toString("utf8");
  requests.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : null });
  const refused = req.url.includes("auto_create=true") && sessionStatus !== 200;
  res.writeHead(refused ? sessionStatus : 200, { "content-type": "application/json" });
  res.end(JSON.stringify(refused ? { status: "error", error: { message: "refused" } } : { status: "ok", result: {} }));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const dir = mkdtempSync(join(tmpdir(), "ov-pi-local-fork-"));
for (const name of Object.keys(process.env)) if (/^(OV_|OPENVIKING_)/.test(name)) delete process.env[name];
Object.assign(process.env, {
  OPENVIKING_CREDENTIAL_SOURCE: "env",
  OPENVIKING_URL: `http://127.0.0.1:${server.address().port}`,
  OPENVIKING_API_KEY: "pi-local-fork-key",
  OPENVIKING_CLI_CONFIG_FILE: join(dir, "ovcli.conf"),
  OPENVIKING_CONFIG_FILE: join(dir, "ov.conf"),
});
const { default: extension } = await import("../index.ts");

after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

let boots = 0;
async function boot(settings, branch) {
  const pendingDir = join(dir, `pending-${boots}`);
  process.env.OPENVIKING_HOOK_STATE_DIR = join(dir, `state-${boots}`);
  process.env.OPENVIKING_PENDING_DIR = pendingDir;
  writeFileSync(process.env.OPENVIKING_CLI_CONFIG_FILE, JSON.stringify({ plugin: { pi: { mcpEnabled: false, ...settings } } }));
  const sessionId = `fork-${boots++}`;
  requests.length = 0;
  const handlers = new Map();
  const notices = [];
  await extension({
    on: (event, handler) => handlers.set(event, handler),
    registerTool() {}, registerCommand() {}, appendEntry() {}, getAllTools: () => [], sendMessage() {},
  });
  const ctx = {
    sessionManager: { getSessionId: () => sessionId, getBranch: () => branch, getLeafId: () => branch.at(-1)?.id ?? null, getHeader: () => ({}) },
    ui: { notify: (_message, level) => notices.push(level), setStatus() {} },
    getContextUsage: () => ({ tokens: 0, contextWindow: 262144, percent: 0 }),
  };
  const fire = (event, payload = {}) => handlers.get(event)({ type: event, ...payload }, ctx);
  return {
    notices,
    sessionId: `pi-${sessionId}`,
    prompt: () => fire("before_agent_start", { prompt: "hello", systemPrompt: "BASE" }),
    turnEnd: () => fire("turn_end"),
    compact: () => fire("session_before_compact", { preparation: { firstKeptEntryId: "u1", tokensBefore: 1 } }),
    queued: () => { try { return readdirSync(pendingDir); } catch { return []; } },
  };
}

const sentMessages = () => requests.filter((r) => r.method === "POST" && /\/messages/.test(r.url))
  .flatMap((r) => r.body.messages ?? [r.body]);

const message = (id, value) => ({ type: "message", id, message: value });
const BRANCH = [
  message("u1", { role: "user", content: "Run the build please." }),
  message("a1", { role: "assistant", content: [
    { type: "text", text: "Running it." },
    { type: "toolCall", id: "c1", name: "bash", arguments: { command: "make --token hidden-input" } },
  ] }),
  message("t1", { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "stdout password=hidden-output" }] }),
  message("a2", { role: "assistant", content: "I will remember the decision." }),
];

test("by default tool output stays home and tool input is redacted", async () => {
  const session = await boot({}, BRANCH);
  await session.prompt();
  await session.turnEnd();
  const sent = sentMessages();
  assert.deepEqual(sent.map((m) => m.turn_id), ["u1", "a1", "a2"]);
  assert.doesNotMatch(JSON.stringify(requests), /hidden-input|hidden-output|stdout/);
  assert.equal(sent[1].parts[1].tool_input.command, "make --token [REDACTED]");
});

test("captureToolResults sends the output, redacted", async () => {
  const session = await boot({ captureToolResults: true }, BRANCH);
  await session.prompt();
  await session.turnEnd();
  assert.equal(sentMessages()[2].parts[0].tool_output, "stdout password=[REDACTED]");
  assert.doesNotMatch(JSON.stringify(requests), /hidden-input|hidden-output/);
});

test("keyword mode sends the triggered turn even when the user said nothing to keep", async () => {
  const session = await boot({ captureMode: "keyword" }, BRANCH);
  await session.prompt();
  await session.turnEnd();
  assert.deepEqual(sentMessages().map((m) => m.turn_id), ["a2"]);
});

test("takeover stays off until a setting or OPENVIKING_TAKEOVER asks for it", async () => {
  const off = await boot({}, BRANCH);
  await off.prompt();
  assert.equal(await off.compact(), undefined, "pi keeps its own compaction");
  const commits = () => requests.filter((r) => r.url.endsWith("/commit"));
  assert.deepEqual(commits().map((r) => r.body), [{ keep_recent_count: 0 }]);

  const on = await boot({ takeoverEnabled: true, takeoverOverviewPollMax: 1 }, BRANCH);
  await on.prompt();
  await on.compact();
  assert.equal(commits()[0]?.body.enable_working_memory, true, "takeover commits with Working Memory");
});

test("a session the server refuses fails closed, and the next prompt tries again", async () => {
  sessionStatus = 503;
  const session = await boot({}, BRANCH);
  await session.prompt();
  await session.turnEnd();
  assert.deepEqual(sentMessages(), []);
  assert.deepEqual(session.queued(), []);
  assert.deepEqual(session.notices, ["error"]);
  sessionStatus = 200;
  await session.prompt();
  await session.turnEnd();
  assert.ok(requests.some((r) => r.method === "GET" && r.url === `/api/v1/sessions/${session.sessionId}?auto_create=true`));
  assert.deepEqual(sentMessages().map((m) => m.turn_id), ["u1", "a1", "a2"]);
});
