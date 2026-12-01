import { Plugin } from "@opencode/plugin"
import {
  StdioMcpClient,
  resultText,
  type McpClient,
  type McpServerConfig,
} from "./mcp-client.ts"
import { HttpMcpClient } from "./http-client.ts"
import { BrokerMcpClient } from "./broker-client.ts"
import { LimitedMcpClient } from "./concurrency.ts"

/**
 * Mantiene los MCP locales/remotos desconectados de OpenCode y registra sus
 * herramientas bajo el MISMO namespace (`tools.<servidor>.<herramienta>`).
 * Ejecuta las llamadas directamente contra el servidor (stdio, HTTP o broker
 * compartido), sin pedir un reintento al modelo.
 */

type LazyMcpOptions = {
  /** Servidores a gestionar. Por defecto, todos los configurados. */
  servers?: string[]
  /** Ms de inactividad antes de cerrar el cliente. Defecto 300000. */
  idleTimeoutMs?: number
  /** Cuántos health checks corren a la vez. Defecto 16. */
  healthConcurrency?: number
  /** Verificar todos en cada arranque, o reutilizar caché reciente. */
  verify?: "always" | "cached"
  /** TTL de la caché de salud cuando verify=cached. Defecto 24 h. */
  healthTtlMs?: number
  /** Llamar a ctx.permission.assert antes de ejecutar. Defecto true. */
  enforcePermissions?: boolean
  /** Usar un broker compartido entre ubicaciones/sesiones. Defecto true. */
  sharedBroker?: boolean
  /** Cuántas llamadas simultáneas por MCP. Defecto 4. */
  maxConcurrentCalls?: number
  /** Cuántas llamadas pueden esperar en cola por MCP. Defecto 16. */
  maxQueuedCalls?: number
}

type CachedTool = {
  name: string
  description?: string
  inputSchema?: unknown
}

type CachedServer = {
  config: McpServerConfig
  tools: CachedTool[]
}

type Catalog = Record<string, CachedServer>

type HealthEntry = { ok: boolean; hash: string }
type HealthStore = { at: number; results: Record<string, HealthEntry> }

const makeClient = (
  server: string,
  config: McpServerConfig,
  sharedBroker: boolean,
  maxConcurrentCalls: number,
  maxQueuedCalls: number,
): McpClient => {
  if (sharedBroker) {
    return new BrokerMcpClient(server, config, maxConcurrentCalls, maxQueuedCalls)
  }
  const direct =
    config.type === "remote"
      ? new HttpMcpClient(config)
      : new StdioMcpClient(config)
  return new LimitedMcpClient(direct, maxConcurrentCalls, maxQueuedCalls)
}

const hash = (config: McpServerConfig): string => JSON.stringify(config)
const canVerify = (config: McpServerConfig): boolean => {
  return config.type === "local" || config.oauth === false || config.oauth == null
}

export default Plugin.define({
  id: "opencode-lazy-mcp",

  async setup(ctx) {
    const anyCtx = ctx as any
    const opts = (ctx.options ?? {}) as LazyMcpOptions
    const idleMs = Math.max(1000, Number(opts.idleTimeoutMs ?? 300_000))
    const healthConcurrency = Math.max(1, Math.min(32, Number(opts.healthConcurrency ?? 16)))
    const healthTtlMs = Math.max(1000, Number(opts.healthTtlMs ?? 86_400_000))
    const verify = opts.verify === "cached" ? "cached" : "always"
    const enforcePermissions = opts.enforcePermissions !== false
    const sharedBroker = opts.sharedBroker !== false
    const maxConcurrentCalls = Math.max(1, Math.floor(Number(opts.maxConcurrentCalls ?? 4)))
    const maxQueuedCalls = Math.max(0, Math.floor(Number(opts.maxQueuedCalls ?? 16)))

    const clients = new Map<string, McpClient>()
    const timers = new Map<string, ReturnType<typeof setTimeout>>()
    const disabled: Record<string, boolean> = {}
    const configs = new Map<string, McpServerConfig>()
    const stats = {
      startedAt: Date.now(),
      calls: {} as Record<string, number>,
      spawns: {} as Record<string, number>,
      failures: {} as Record<string, number>,
      healthy: [] as string[],
      failed: [] as string[],
      lastHealth: 0,
    }

    const storedCatalog = (await ctx.storage.get("catalog")) as Catalog | undefined
    const catalog: Catalog = storedCatalog ?? {}
    let healthStore = (await ctx.storage.get("health")) as HealthStore | undefined

    const stateRegistration = await anyCtx.mcp.transform((editor: any) => {
      for (const [name, config] of editor.list()) {
        if (typeof name === "string" && config && canVerify(config)) {
          configs.set(name, config as McpServerConfig)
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
    let commandRegistration: any = null
    let pollTimer: ReturnType<typeof setInterval> | null = null
    let syncTimer: ReturnType<typeof setInterval> | null = null
    let syncInProgress = false

    const runHealthCheck = async (names: string[]) => {
      const healthy = new Set<string>()
      const healthResults: Record<string, HealthEntry> = {}
      const queue = [...names]
      let cursor = 0
      const worker = async () => {
        while (cursor < queue.length) {
          const name = queue[cursor++]
          const config = configs.get(name)!
          const cachedHealth = healthStore?.results?.[name]
          const cacheFresh =
            verify === "cached" &&
            healthStore != null &&
            Date.now() - healthStore.at < healthTtlMs
          if (
            cacheFresh &&
            cachedHealth?.ok &&
            cachedHealth.hash === hash(config) &&
            catalog[name]?.tools?.length
          ) {
            healthy.add(name)
            healthResults[name] = cachedHealth
            continue
          }
          const probe = makeClient(name, config, sharedBroker, maxConcurrentCalls, maxQueuedCalls)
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
            healthResults[name] = { ok: true, hash: hash(config) }
          } catch (error) {
            console.error(
              `[lazy-mcp] health check falló para ${name}: se deja bajo gestión normal de OpenCode`,
              error,
            )
            delete catalog[name]
            healthResults[name] = { ok: false, hash: hash(config) }
          } finally {
            probe.close()
          }
        }
      }
      await Promise.all(
        Array.from({ length: Math.min(healthConcurrency, queue.length) }, () => worker()),
      )
      return { healthy, healthResults }
    }

    const initialize = async (): Promise<void> => {
      if (initialized) return
      await anyCtx.mcp.reload()
      if (configs.size === 0) return
      initialized = true

      const managed = opts.servers?.length
        ? opts.servers.filter((name) => configs.has(name))
        : [...configs.keys()]

      const { healthy, healthResults } = await runHealthCheck(managed)

      stats.healthy = [...healthy]
      stats.failed = managed.filter((name) => !healthy.has(name))
      stats.lastHealth = Date.now()
      await ctx.storage.set("catalog", catalog as any)
      healthStore = { at: stats.lastHealth, results: { ...(healthStore?.results ?? {}), ...healthResults } }
      await ctx.storage.set("health", healthStore as any)

      for (const name of healthy) disabled[name] = true
      await anyCtx.mcp.reload()

      const refreshSchemas = async (server: string, client: McpClient) => {
        if (!client.consumeToolsChanged() || !catalog[server]) return
        const tools = await client.listTools()
        catalog[server].tools = tools.map((tool: any) => ({
          name: String(tool.name),
          description: tool.description,
          inputSchema: tool.inputSchema,
        }))
        await ctx.storage.set("catalog", catalog as any)
        await anyCtx.tool.reload()
      }

      const clientFor = async (server: string): Promise<McpClient> => {
        let client = clients.get(server)
        if (!client || !client.alive) {
          if (client) client.close()
          clients.delete(server)
          client = makeClient(server, catalog[server].config, sharedBroker, maxConcurrentCalls, maxQueuedCalls)
          await client.initialize()
          clients.set(server, client)
          stats.spawns[server] = (stats.spawns[server] ?? 0) + 1
        }
        const previous = timers.get(server)
        if (previous) clearTimeout(previous)
        timers.set(
          server,
          setTimeout(() => {
            const idle = clients.get(server)
            clients.delete(server)
            timers.delete(server)
            idle?.close()
          }, idleMs),
        )
        timers.get(server)?.unref?.()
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
              execute: async (input: unknown, toolContext: any) => {
                stats.calls[server] = (stats.calls[server] ?? 0) + 1
                if (enforcePermissions && toolContext?.sessionID && anyCtx.permission?.assert) {
                  await anyCtx.permission.assert({
                    sessionID: toolContext.sessionID,
                    agent: toolContext.agent,
                    source: {
                      type: "tool",
                      messageID: toolContext.messageID,
                      id: toolContext.id,
                    },
                    action: `${server}_${tool.name}`,
                    resources: [`${server}:${tool.name}`],
                    save: [],
                    metadata: {
                      server,
                      tool: tool.name,
                      arguments: input,
                    },
                  })
                }
                const onAbort = () => {
                  const client = clients.get(server)
                  clients.delete(server)
                  client?.close()
                }
                toolContext?.signal?.addEventListener?.("abort", onAbort, { once: true })
                try {
                  let client = await clientFor(server)
                  await refreshSchemas(server, client)
                  try {
                    const result = await client.callTool(tool.name, input)
                    return { content: resultText(result) }
                  } catch (error) {
                    stats.failures[server] = (stats.failures[server] ?? 0) + 1
                    const dead = clients.get(server)
                    clients.delete(server)
                    dead?.close()
                    client = await clientFor(server)
                    const result = await client.callTool(tool.name, input)
                    return { content: resultText(result) }
                  }
                } finally {
                  toolContext?.signal?.removeEventListener?.("abort", onAbort)
                }
              },
            })
          }
        }
      })

      commandRegistration = await anyCtx.command.transform((editor: any) => {
        editor.add({
          name: "lazy-mcp-status",
          description: "Muestra el estado, salud y métricas de opencode-lazy-mcp",
          execute: async ({ sessionID, delivery }: any) => {
            const mins = Math.round((Date.now() - stats.startedAt) / 60000)
            const lines = [
              "**opencode-lazy-mcp**",
              `· verify: ${verify} · uptime: ${mins} min · último health: ${
                stats.lastHealth ? new Date(stats.lastHealth).toLocaleTimeString() : "—"
              }`,
              `· sanos (${stats.healthy.length}): ${stats.healthy.join(", ") || "—"}`,
              `· fallidos (${stats.failed.length}): ${stats.failed.join(", ") || "—"}`,
              `· clientes vivos: ${[...clients.values()].filter((c) => c.alive).length}`,
              `· llamadas: ${JSON.stringify(stats.calls)}`,
              `· reintentos: ${JSON.stringify(stats.failures)}`,
            ]
            await ctx.session.prompt({ sessionID, text: lines.join("\n"), delivery })
          },
        })
      })

      const syncConfigs = async () => {
        if (syncInProgress || !initialized) return
        syncInProgress = true
        try {
          let changed = false
          const toVerify: string[] = []
          await anyCtx.mcp.transform((editor: any) => {
            for (const [name, config] of editor.list()) {
              if (typeof name !== "string" || !config || !canVerify(config)) continue
              const existing = configs.get(name)
              if (!existing) {
                configs.set(name, config as McpServerConfig)
                toVerify.push(name)
                changed = true
              } else if (hash(existing) !== hash(config as McpServerConfig)) {
                configs.set(name, config as McpServerConfig)
                toVerify.push(name)
                changed = true
              }
            }
            for (const name of [...configs.keys()]) {
              if (!editor.get(name)) {
                configs.delete(name)
                delete catalog[name]
                changed = true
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
          if (!changed) return
          if (toVerify.length > 0) {
            const { healthy, healthResults } = await runHealthCheck(toVerify)
            for (const name of healthy) disabled[name] = true
            healthStore = {
              at: Date.now(),
              results: { ...(healthStore?.results ?? {}), ...healthResults },
            }
            await ctx.storage.set("health", healthStore as any)
            stats.healthy = [...new Set([...stats.healthy, ...healthy])]
            stats.failed = [...new Set([...stats.failed, ...toVerify.filter((name) => !healthy.has(name))])]
            stats.lastHealth = Date.now()
          }
          await ctx.storage.set("catalog", catalog as any)
          await anyCtx.mcp.reload()
          await anyCtx.tool.reload()
        } catch (error) {
          console.error("[lazy-mcp] error sincronizando configuración", error)
        } finally {
          syncInProgress = false
        }
      }

      syncTimer = setInterval(() => {
        void syncConfigs()
      }, 5000)
      syncTimer.unref?.()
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
      if (syncTimer) clearInterval(syncTimer)
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
      for (const client of clients.values()) client.close()
      clients.clear()
      if (commandRegistration) await commandRegistration.dispose()
      if (toolRegistration) await toolRegistration.dispose()
      await stateRegistration.dispose()
    }
  },
})
