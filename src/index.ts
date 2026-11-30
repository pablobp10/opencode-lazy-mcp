import { Plugin } from "@opencode/plugin"

/**
 * Mantiene los servidores MCP desconectados hasta que se pide una de sus
 * herramientas. Registra herramientas "proxy" en el namespace `lazy_<server>`
 * que, al ejecutarse, conecta el servidor real y pide al modelo que repita la
 * llamada con `tools.<server>.<tool>`.
 *
 * Limitación del MVP: la primera llamada no reenvía el resultado real; solo
 * conecta y devuelve los argumentos para que el modelo reintente. Ver README.
 */

type LazyMcpOptions = {
  /** Servidores a gestionar. Por defecto, todos los configurados. */
  servers?: string[]
  /** Ms de inactividad antes de desconectar un servidor. Defecto 300000. */
  idleTimeoutMs?: number
  /** Ms de espera al catalogar herramientas la primera vez. Defecto 2500. */
  catalogWaitMs?: number
}

type CachedTool = {
  id: string
  name: string
  description?: string
  input?: unknown
}

type Catalog = Record<string, CachedTool[]>

const safe = (name: string) => name.replace(/[^a-zA-Z0-9_-]/g, "_")

export default Plugin.define({
  id: "opencode-lazy-mcp",

  async setup(ctx) {
    const anyCtx = ctx as any
    const opts = (ctx.options ?? {}) as LazyMcpOptions
    const idleMs = Math.max(1000, Number(opts.idleTimeoutMs ?? 300_000))
    const waitMs = Math.max(100, Number(opts.catalogWaitMs ?? 2_500))
    const timers = new Map<string, ReturnType<typeof setTimeout>>()
    const disabled: Record<string, boolean> = {}

    const listServers = async (): Promise<string[]> => {
      const raw: any = await anyCtx.mcp.list()
      const arr = Array.isArray(raw)
        ? raw
        : (raw?.data ?? raw?.servers ?? raw?.mcp ?? [])
      return arr
        .map((s: any) => s?.name ?? s?.id)
        .filter((n: any): n is string => typeof n === "string" && n.length > 0)
    }

    // Un solo transform, repetible: el estado se lee en cada reload.
    const stateRegistration = await anyCtx.mcp.transform((editor: any) => {
      for (const [name, value] of Object.entries(disabled)) {
        if (editor.get(name)) {
          editor.update(name, (server: any) => {
            server.disabled = value
          })
        }
      }
    })

    const setDisabled = async (name: string, value: boolean) => {
      disabled[name] = value
      await anyCtx.mcp.reload()
    }

    const enable = async (name: string) => {
      await setDisabled(name, false)
      const old = timers.get(name)
      if (old) clearTimeout(old)
      timers.set(
        name,
        setTimeout(() => {
          void setDisabled(name, true).finally(() => timers.delete(name))
        }, idleMs),
      )
      timers.get(name)?.unref?.()
    }

    const all = await listServers()
    const managed = opts.servers?.length
      ? opts.servers.filter((name) => all.includes(name))
      : all
    if (managed.length === 0) return

    // Catálogo: la primera vez hay conectar brevemente los servidores para
    // conocer sus herramientas. Se guarda en storage para no repetirlo.
    const stored = await ctx.storage.get("catalog")
    const catalog: Catalog = (stored as Catalog) ?? {}
    const uncached = managed.filter((name) => !catalog[name])
    if (uncached.length > 0) {
      for (const name of uncached) await setDisabled(name, false)
      await new Promise((resolve) => setTimeout(resolve, waitMs))
      const live: any[] = await anyCtx.tool.list()
      for (const name of uncached) {
        catalog[name] = live
          .filter((tool) => typeof tool?.id === "string" && tool.id.startsWith(name + "_"))
          .map((tool) => ({
            id: tool.id,
            name: String(tool.name ?? tool.displayName ?? tool.id),
            description: tool.description,
            input: tool.input,
          }))
      }
      await ctx.storage.set("catalog", catalog)
      for (const name of uncached) await setDisabled(name, true)
    }

    // Estado inicial: todo desconectado.
    for (const name of managed) await setDisabled(name, true)

    const toolRegistration = await anyCtx.tool.transform((editor: any) => {
      for (const server of managed) {
        for (const tool of catalog[server] ?? []) {
          const short = tool.name.startsWith(server + "_")
            ? tool.name.slice(server.length + 1)
            : tool.name
          editor.add({
            name: short,
            description: `[lazy:${server}] ${tool.description ?? short}. ` +
              `Al llamarla se conecta ${server}; repite con tools.${server}.${short}.`,
            input:
              tool.input ??
              ({ type: "object", properties: {}, additionalProperties: true } as any),
            options: { namespace: "lazy_" + safe(server), codemode: true },
            execute: async (input: unknown) => {
              await enable(server)
              return {
                content:
                  `Servidor ${server} conectado. Repite la llamada con ` +
                  `tools.${server}.${short} usando estos argumentos: ` +
                  JSON.stringify(input ?? {}),
              }
            },
          })
        }
      }
    })

    return async () => {
      for (const timer of timers.values()) clearTimeout(timer)
      timers.clear()
      await toolRegistration.dispose()
      await stateRegistration.dispose()
    }
  },
})
