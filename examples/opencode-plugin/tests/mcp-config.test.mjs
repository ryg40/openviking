import test from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { dirname, join, resolve } from "node:path"
import { loadConfig } from "../lib/config.mjs"
import { createOpenVikingV2McpConfig } from "../lib/mcp-config.mjs"
import { readProxyConfig } from "../servers/mcp-proxy.mjs"

const testDir = dirname(fileURLToPath(import.meta.url))

test("OpenCode v2 MCP config uses the local server schema", () => {
  const entry = createOpenVikingV2McpConfig("/tmp/ov", loadConfig("/tmp/ov", testDir))

  assert.equal(entry.type, "local")
  assert.equal(entry.command[0], "node")
  assert.match(entry.command[1], /servers[\\/]mcp-proxy\.mjs$/)
  assert.equal(entry.enabled, undefined)
  assert.equal(entry.codemode, false)
  assert.equal(entry.timeout.startup, 15000)
  assert.equal(entry.timeout.catalog, 15000)
  // The host must not end a tool call that the proxy still waits for.
  for (const env of [{}, { OPENVIKING_TIMEOUT_MS: "120000" }]) {
    const { timeout } = createOpenVikingV2McpConfig("/tmp/ov", loadConfig("/tmp/ov", testDir, { env }))
    assert.ok(timeout.execution >= readProxyConfig(env).mcpToolCallTimeoutMs)
  }
})

test("OpenCode plugin exports a v2 setup without importing @opencode/plugin", async () => {
  const source = await readFile(join(testDir, "../index.mjs"), "utf8")

  assert.match(source, /id:\s*"openviking"/)
  assert.match(source, /async setup\(ctx\)/)
  assert.match(source, /async server\(input\)/)
  assert.doesNotMatch(source, /@opencode\/plugin/)
})
