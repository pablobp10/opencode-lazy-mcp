import type { McpServerConfig } from "./mcp-client.ts"

/** Convierte configs de MCP de distintos formatos al esquema de OpenCode. */
const commandArray = (value: unknown): string[] | null => {
  if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string")) {
    return value as string[]
  }
  if (typeof value === "string" && value.trim()) return [value]
  return null
}

export const normalizeServerConfig = (raw: unknown): McpServerConfig | null => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const source = raw as Record<string, any>
  const type = typeof source.type === "string" ? source.type.toLowerCase() : undefined

  if (type === "local" || type === "stdio" || (!type && source.command != null)) {
    const command = commandArray(source.command)
    if (!command) return null
    const args = commandArray(source.args) ?? []
    const result: Record<string, unknown> = { type: "local", command: [...command, ...args] }
    if (source.cwd) result.cwd = String(source.cwd)
    const environment = source.environment ?? source.env
    if (environment && typeof environment === "object" && !Array.isArray(environment)) {
      result.environment = environment
    }
    return result as McpServerConfig
  }

  if (
    type === "remote" ||
    type === "http" ||
    type === "sse" ||
    (!type && typeof source.url === "string")
  ) {
    if (typeof source.url !== "string" || !source.url) return null
    const result: Record<string, unknown> = { type: "remote", url: source.url }
    if (source.headers && typeof source.headers === "object" && !Array.isArray(source.headers)) {
      result.headers = source.headers
    }
    if (source.oauth !== undefined) result.oauth = source.oauth
    if (type === "sse" || source.transport === "sse") result.transport = "sse"
    return result as McpServerConfig
  }

  return null
}

/** Normaliza un mapa `mcp.servers` o `mcpServers` completo. */
export const normalizeServerMap = (raw: unknown): Record<string, McpServerConfig> => {
  const result: Record<string, McpServerConfig> = {}
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return result
  for (const [name, config] of Object.entries(raw as Record<string, unknown>)) {
    const normalized = normalizeServerConfig(config)
    if (normalized) result[name] = normalized
  }
  return result
}
