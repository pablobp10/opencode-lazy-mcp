import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { McpServerConfig } from "./mcp-client.ts"
import { normalizeServerMap } from "./normalize.ts"

export const stripJsonc = (text: string): string =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1")
    .replace(/,\s*([}\]])/g, "$1")

export const readConfigFile = (path: string): any => {
  const parsed = JSON.parse(stripJsonc(readFileSync(path, "utf8")))
  return parsed ?? {}
}

export const findConfigFile = (directory: string): string | null => {
  const candidates = [
    join(directory, "opencode.json"),
    join(directory, "opencode.jsonc"),
    join(directory, ".opencode", "opencode.json"),
    join(directory, ".opencode", "opencode.jsonc"),
    join(homedir(), ".config", "opencode", "opencode.json"),
    join(homedir(), ".config", "opencode", "opencode.jsonc"),
  ]
  return candidates.find(existsSync) ?? null
}

/** Servidores definidos en el archivo de configuración, en cualquier formato. */
export const fileMcpServers = (directory: string): Record<string, McpServerConfig> => {
  const path = findConfigFile(directory)
  if (!path) return {}
  const config = readConfigFile(path)
  return normalizeServerMap(config?.mcpServers ?? config?.mcp?.servers ?? {})
}
