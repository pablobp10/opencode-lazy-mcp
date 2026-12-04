import { homedir } from "node:os"
import { existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { StdioMcpClient, type McpClient, type McpServerConfig } from "./mcp-client.ts"
import { HttpMcpClient } from "./http-client.ts"
import { authorizationHeaderForServer } from "./auth-store.ts"
import { permToken, shouldExposeTool } from "./index.ts"
import { parseOptions, type LazyMcpOptions } from "./options.ts"

type DoctorResult = {
  ok: boolean
  config: string | null
  options: LazyMcpOptions | null
  servers: Array<{
    name: string
    ok: boolean
    tools: string[]
    actions: string[]
    error?: string
  }>
  warnings: string[]
}

const stripJsonc = (text: string): string =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1")
    .replace(/,\s*([}\]])/g, "$1")

const readConfig = (path: string): any => {
  const parsed = JSON.parse(stripJsonc(readFileSync(path, "utf8")))
  return parsed ?? {}
}

const findConfig = (explicit: string | undefined, cwd: string): string | null => {
  if (explicit) {
    const path = resolve(explicit)
    if (!existsSync(path)) throw new Error(`No existe el archivo de configuración: ${path}`)
    return path
  }
  const candidates = [
    join(cwd, "opencode.json"),
    join(cwd, "opencode.jsonc"),
    join(cwd, ".opencode", "opencode.json"),
    join(cwd, ".opencode", "opencode.jsonc"),
    join(homedir(), ".config", "opencode", "opencode.json"),
    join(homedir(), ".config", "opencode", "opencode.jsonc"),
  ]
  return candidates.find(existsSync) ?? null
}

const pluginOptions = (config: any): unknown => {
  const plugins = config?.plugins ?? []
  for (const entry of plugins) {
    if (typeof entry === "string" && entry.includes("opencode-lazy-mcp")) return {}
    if (entry && typeof entry === "object") {
      const pkg = String(entry.package ?? "")
      if (pkg.includes("opencode-lazy-mcp") || String(entry.path ?? "").includes("opencode-lazy-mcp")) {
        return entry.options ?? {}
      }
    }
  }
  return null
}

const mcpServers = (config: any): Record<string, McpServerConfig> => {
  const raw = config?.mcp?.servers ?? config?.mcpServers ?? {}
  return raw && typeof raw === "object" ? (raw as Record<string, McpServerConfig>) : {}
}

const canVerify = (config: McpServerConfig): boolean =>
  config.type === "local" || config.oauth === false || config.oauth == null

const hasAuthorizationHeader = (headers?: Record<string, string>): boolean =>
  Boolean(headers && Object.keys(headers).some((key) => key.toLowerCase() === "authorization"))

const makeClient = (config: McpServerConfig): McpClient =>
  config.type === "remote" ? new HttpMcpClient(config) : new StdioMcpClient(config)

export const runDoctor = async (argv: string[] = process.argv.slice(2)): Promise<DoctorResult> => {
  const flags = new Set(argv.filter((a) => a.startsWith("--")))
  const value = (name: string): string | undefined => {
    const i = argv.indexOf(name)
    return i >= 0 ? argv[i + 1] : undefined
  }
  const json = flags.has("--json")
  const verbose = flags.has("--verbose")
  const cwd = value("--cwd") ?? process.cwd()
  const configPath = findConfig(value("--config"), cwd)

  const result: DoctorResult = {
    ok: true,
    config: configPath,
    options: null,
    servers: [],
    warnings: [],
  }

  if (!configPath) {
    result.ok = false
    result.warnings.push("No se encontró opencode.json/.jsonc ni configuración global")
    return print(result, json, verbose)
  }

  const config = readConfig(configPath)
  const rawOptions = pluginOptions(config)
  if (rawOptions === null) {
    result.ok = false
    result.warnings.push("El plugin opencode-lazy-mcp no está configurado en este proyecto")
    return print(result, json, verbose)
  }

  const opts = parseOptions(rawOptions)
  result.options = opts
  if (!opts.enforcePermissions) {
    result.warnings.push("enforcePermissions:false desactiva el control por herramienta")
  }

  const allServers = mcpServers(config)
  const names = opts.servers?.length ? opts.servers.filter((n) => allServers[n]) : Object.keys(allServers)

  for (const name of names) {
    const serverConfig = allServers[name]
    if (!serverConfig || !canVerify(serverConfig)) {
      result.warnings.push(`${name}: servidor remoto con OAuth, se deja a OpenCode`)
      continue
    }
    let effectiveConfig = serverConfig
    if (serverConfig.type === "remote" && !hasAuthorizationHeader(serverConfig.headers)) {
      const authorization = authorizationHeaderForServer(name)
      if (authorization) {
        effectiveConfig = {
          ...serverConfig,
          headers: { ...(serverConfig.headers ?? {}), Authorization: authorization },
        }
      } else {
        result.warnings.push(`${name}: no se encontró credencial OAuth vigente en el store de OpenCode`)
      }
    }

    let client: McpClient | undefined
    try {
      client = makeClient(effectiveConfig)
      await client.initialize()
      const tools = await client.listTools()
      const exposed = tools
        .map((tool: any) => String(tool.name))
        .filter((toolName: string) =>
          shouldExposeTool(name, toolName, opts.toolInclude, opts.toolExclude, opts.serverTools),
        )
      result.servers.push({
        name,
        ok: true,
        tools: exposed,
        actions: exposed.map((toolName) =>
          `${permToken(name, opts.normalizePermissionNames !== false)}_${permToken(toolName, opts.normalizePermissionNames !== false)}`,
        ),
      })
    } catch (error) {
      result.ok = false
      result.servers.push({
        name,
        ok: false,
        tools: [],
        actions: [],
        error: error instanceof Error ? error.message : String(error),
      })
    } finally {
      client?.close()
    }
  }

  return print(result, json, verbose)
}

const print = (result: DoctorResult, json: boolean, verbose: boolean): DoctorResult => {
  if (json) {
    console.log(JSON.stringify(result, null, 2))
    return result
  }
  console.log("opencode-lazy-mcp doctor")
  console.log(`config: ${result.config ?? "—"}`)
  if (result.options) {
    console.log(`verify: ${result.options.verify} · broker: ${result.options.sharedBroker} · permissions: ${result.options.enforcePermissions}`)
  }
  for (const server of result.servers) {
    if (server.ok) {
      console.log(`✔ ${server.name}: ${server.tools.length} herramienta(s)`)
      if (verbose) for (const action of server.actions) console.log(`    ${action}`)
    } else {
      console.log(`✘ ${server.name}: ${server.error ?? "falló"}`)
    }
  }
  for (const warning of result.warnings) console.log(`! ${warning}`)
  if (result.servers.some((s) => s.ok && s.actions.length)) {
    console.log("Reglas de permisos de ejemplo:")
    console.log('  { "action": "servidor_*", "resource": "*", "effect": "deny" }')
  }
  return result
}
