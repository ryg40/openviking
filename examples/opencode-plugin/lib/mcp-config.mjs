import { resolve as resolvePath } from "node:path"
import { toMcpProxyConfig } from "./shared/mcp-proxy-config.mjs"

// The proxy ends a slow call first, so its error reaches the model.
const HOST_MARGIN_MS = 5000

export function createOpenVikingV2McpConfig(pluginRoot, config) {
  return {
    type: "local",
    command: ["node", resolvePath(pluginRoot, "servers", "mcp-proxy.mjs")],
    codemode: false,
    timeout: {
      startup: 15000,
      catalog: 15000,
      execution: toMcpProxyConfig(config).mcpToolCallTimeoutMs + HOST_MARGIN_MS,
    },
  }
}

export function openVikingSkillsDir(pluginRoot) {
  return resolvePath(pluginRoot, "skills")
}
