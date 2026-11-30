import { Plugin } from "@opencode/plugin"
import { StdioMcpClient, resultText, type LocalServerConfig } from "./mcp-client.ts"

/**
 * Mantiene los MCP locales desconectados de OpenCode y registra sus herramientas
 * bajo el MISMO namespace (`tools.<servidor>.<herramienta>`). La llamada se
 * ejecuta directamente contra el proceso MCP por stdio, sin pedir un reintento.
 *
 * Importante: el plugin se carga ANTES de que OpenCode registre los MCP, así
 * que la inicialización se reintenta hasta que `editor.list()` los expone.
 *
 * Los servidores remotos (HTTP) no se gestionan todavía: se dejan intactos.
 */

type LazyMcpOptions = {
  /** Servidores locales a gestionar. Por defecto, todos los configurados. */
  servers?: string[]
  /** Ms de inactividad antes de cerrar el proceso MCP. Defecto 300000. */
  idleTimeoutMs?: number
  /** Cuántos health checks corren a la vez. Defecto 16. */
  healthConcurrency?: number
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
    const healthConcurrency = Math.max(1, Math.min(32, Number(opts.healthConcurrency ?? 16)))
    const clients = new Map<string, StdioMcpClient>()
    const timers = new Map<string, ReturnType<typeof setTimeout>>()
    const disabled: Record<string, boolean> = {}

    // ctx.mcp.list() es la API de ESTADO ({ data: Mcp.Server[] }), no da la
    // configuración. La configuración está en editor.list() del transform.
    const configs = new Map<string, LocalServerConfig>()

    // Un único transform repetible: OpenCode desconecta los servidores en reload.
    const stateRegistration = await anyCtx.mcp.transform((editor: any) => {
      for (const [name, config] of editor.list()) {
        if (
          typeof name === "string" &&
          config?.type === "local" &&
          Array.isArray(config.command)
        ) {
          configs.set(name, config as LocalServerConfig)
        }
      }
      for (const [name, value] of Object.entries(disabled)) {
        if (editor.get(name)) {
          editor.update(name, (server: any) => {
            server.disabled = value
          })
        }
      }
    })

    let initialized = false
    let toolRegistration: any = null
    let pollTimer: ReturnType<typeof setInterval> | null = null

    const initialize = async (): Promise<void> => {
      if (initialized) return
      await anyCtx.mcp.reload()
      if (configs.size === 0) return
      initialized = true

      const managed = opts.servers?.length
        ? opts.servers.filter((name) => configs.has(name))
        : [...configs.keys()]

      // Health check: arrancar cada MCP, verificar initialize + tools/list y
      // cerrarlo enseguida. Solo se apaga el que pasa la comprobación.
      const stored = await ctx.storage.get("catalog")
      const catalog: Catalog = (stored as Catalog) ?? {}
      const healthy = new Set<string>()
      const queue = [...managed]
      let cursor = 0
      const worker = async () => {
        while (cursor < queue.length) {
          const name = queue[cursor++]
          const config = configs.get(name)!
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
            healthy.add(name)
          } catch (error) {
            console.error(
              `[lazy-mcp] health check falló para ${name}: se deja bajo gestión normal de OpenCode`,
              error,
            )
            delete catalog[name]
          } finally {
            probe.close()
          }
        }
      }
      await Promise.all(
        Array.from({ length: Math.min(healthConcurrency, queue.length) }, () => worker()),
      )
      await ctx.storage.set("catalog", catalog)

      // Apagar solo los verificados. Los fallidos siguen conectados por OpenCode.
      for (const name of healthy) disabled[name] = true
      await anyCtx.mcp.reload()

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

      toolRegistration = await anyCtx.tool.transform((editor: any) => {
        for (const [server, entry] of Object.entries(catalog)) {
          if (!healthy.has(server)) continue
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
    }

    await initialize()
    if (!initialized) {
      let attempts = 0
      pollTimer = setInterval(async () => {
        if (initialized || ++attempts > 60) {
          if (pollTimer) clearInterval(pollTimer)
          return
        }
        try {
          await initialize()
        } catch {
          /* se reintenta en el siguiente tick */
        }
      }, 1000)
      pollTimer.unref?.()
    }

    return async () => {
      if (pollTimer) clearInterval(pollTimer)
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
      for (const client of clients.values()) client.close()
      clients.clear()
      if (toolRegistration) await toolRegistration.dispose()
      await stateRegistration.dispose()
    }
  },
})
