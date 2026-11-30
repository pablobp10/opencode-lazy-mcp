import { Plugin } from "@opencode/plugin"
import { StdioMcpClient, resultText, type LocalServerConfig } from "./mcp-client.ts"

/**
 * Mantiene los MCP locales desconectados de OpenCode y registra sus herramientas
 * bajo el MISMO namespace (`tools.<servidor>.<herramienta>`). La llamada se
 * ejecuta directamente contra el proceso MCP por stdio, sin pedir un reintento.
 *
 * Los servidores remotos (HTTP) no se gestionan todavía: se dejan intactos.
 */

type LazyMcpOptions = {
  /** Servidores locales a gestionar. Por defecto, todos los configurados. */
  servers?: string[]
  /** Ms de inactividad antes de cerrar el proceso MCP. Defecto 300000. */
  idleTimeoutMs?: number
}

type CachedTool = {
  name: string
  description?: string
  inputSchema?: unknown
}

type CachedServer = {
  config: LocalServerConfig
  tools: CachedTool[]
}

type Catalog = Record<string, CachedServer>

export default Plugin.define({
  id: "opencode-lazy-mcp",

  async setup(ctx) {
    const anyCtx = ctx as any
    const opts = (ctx.options ?? {}) as LazyMcpOptions
    const idleMs = Math.max(1000, Number(opts.idleTimeoutMs ?? 300_000))
    const clients = new Map<string, StdioMcpClient>()
    const timers = new Map<string, ReturnType<typeof setTimeout>>()
    const disabled: Record<string, boolean> = {}

    const listConfigs = async (): Promise<Map<string, LocalServerConfig>> => {
      const raw: any = await anyCtx.mcp.list()
      const arr = Array.isArray(raw)
        ? raw
        : (raw?.data ?? raw?.servers ?? raw?.mcp ?? [])
      const configs = new Map<string, LocalServerConfig>()
      for (const entry of arr) {
        // MCPEditor.list() devuelve tuplas [nombre, config].
        const name = Array.isArray(entry)
          ? entry[0]
          : (entry?.name ?? entry?.id)
        const config = Array.isArray(entry)
          ? entry[1]
          : (entry?.config ?? entry)
        if (
          typeof name === "string" &&
          config?.type === "local" &&
          Array.isArray(config.command)
        ) {
          configs.set(name, config as LocalServerConfig)
        }
      }
      console.error(`[lazy-mcp] servidores locales detectados: ${configs.size}`)
      return configs
    }

    // Un único transform repetible: OpenCode desconecta los servidores en reload.
    const stateRegistration = await anyCtx.mcp.transform((editor: any) => {
      for (const [name, value] of Object.entries(disabled)) {
        if (editor.get(name)) {
          editor.update(name, (server: any) => {
            server.disabled = value
          })
        }
      }
    })

    const configs = await listConfigs()
    const managed = opts.servers?.length
      ? opts.servers.filter((name) => configs.has(name))
      : [...configs.keys()]
    for (const name of managed) disabled[name] = true
    await anyCtx.mcp.reload()

    // Catálogo de herramientas: se obtiene hablando MCP directamente, una vez.
    const stored = await ctx.storage.get("catalog")
    const catalog: Catalog = (stored as Catalog) ?? {}
    let changed = false
    for (const name of managed) {
      const config = configs.get(name)!
      const cached = catalog[name]
      if (
        cached?.tools?.length &&
        JSON.stringify(cached.config) === JSON.stringify(config)
      ) {
        continue
      }
      const probe = new StdioMcpClient(config)
      try {
        await probe.initialize()
        const tools = await probe.listTools()
        catalog[name] = {
          config,
          tools: tools.map((tool: any) => ({
            name: String(tool.name),
            description: tool.description,
            inputSchema: tool.inputSchema,
          })),
        }
        changed = true
      } catch (error) {
        console.error(`[lazy-mcp] no se pudo catalogar ${name}:`, error)
      } finally {
        probe.close()
      }
    }
    if (changed) await ctx.storage.set("catalog", catalog)

    const clientFor = async (name: string): Promise<StdioMcpClient> => {
      let client = clients.get(name)
      if (!client || (client as any).closed) {
        client = new StdioMcpClient(catalog[name].config)
        await client.initialize()
        clients.set(name, client)
      }
      const previous = timers.get(name)
      if (previous) clearTimeout(previous)
      timers.set(
        name,
        setTimeout(() => {
          const idle = clients.get(name)
          clients.delete(name)
          timers.delete(name)
          idle?.close()
        }, idleMs),
      )
      timers.get(name)?.unref?.()
      return client
    }

    const toolRegistration = await anyCtx.tool.transform((editor: any) => {
      for (const [server, entry] of Object.entries(catalog)) {
        if (!managed.includes(server)) continue
        for (const tool of entry.tools) {
          editor.add({
            name: tool.name,
            description: `[lazy:${server}] ${tool.description ?? tool.name}`,
            input:
              tool.inputSchema ??
              ({ type: "object", properties: {}, additionalProperties: true } as any),
            options: { namespace: server, codemode: true },
            execute: async (input: unknown) => {
              const client = await clientFor(server)
              const result = await client.callTool(tool.name, input)
              return { content: resultText(result) }
            },
          })
        }
      }
    })

    return async () => {
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
      for (const client of clients.values()) client.close()
      clients.clear()
      await toolRegistration.dispose()
      await stateRegistration.dispose()
    }
  },
})
