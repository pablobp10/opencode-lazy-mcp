import { Plugin } from "@opencode/plugin"
import {
  StdioMcpClient,
  resultText,
  type McpClient,
  type McpServerConfig,
} from "./mcp-client.ts"
import { HttpMcpClient } from "./http-client.ts"
import { LegacySseMcpClient } from "./sse-client.ts"
import { BrokerMcpClient } from "./broker-client.ts"
import { LimitedMcpClient } from "./concurrency.ts"
import { normalizeServerConfig } from "./normalize.ts"
import { fileMcpServers } from "./config-file.ts"
import { withAuthorizationHeader } from "./auth-store.ts"
import { parseOptions, type LazyMcpOptions } from "./options.ts"
import {
  ELICITATION_TIMEOUT_MS,
  buildOpenCodeForm,
  validateElicitationContent,
  type ElicitationHandler,
  type ElicitationParams,
  type ElicitationResult,
  type SessionFormApi,
} from "./elicitation.ts"

/**
 * Mantiene los MCP locales/remotos desconectados de OpenCode y registra sus
 * herramientas bajo el MISMO namespace (`tools.<servidor>.<herramienta>`).
 * Ejecuta las llamadas directamente contra el servidor (stdio, HTTP o broker
 * compartido), sin pedir un reintento al modelo.
 */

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

const makeClient = async (
  server: string,
  config: McpServerConfig,
  sharedBroker: boolean,
  maxConcurrentCalls: number,
  maxQueuedCalls: number,
  idleMs: number,
): Promise<McpClient> => {
  const effective = config.type === "remote" ? await withAuthorizationHeader(server, config) : config
  if (sharedBroker) {
    return new BrokerMcpClient(server, effective, maxConcurrentCalls, maxQueuedCalls, idleMs)
  }
  const direct =
    effective.type === "remote"
      ? effective.transport === "sse"
        ? new LegacySseMcpClient(effective)
        : new HttpMcpClient(effective)
      : new StdioMcpClient(effective)
  return new LimitedMcpClient(direct, maxConcurrentCalls, maxQueuedCalls)
}

const hash = (config: McpServerConfig): string => JSON.stringify(config)

/** Coincidencia exacta o glob simple (*, ?).
 * include gana sobre exclude cuando ambas listas aplican.
 */
export const matchesTool = (name: string, patterns?: string[]): boolean => {
  if (!patterns || patterns.length === 0) return false
  return patterns.some((pattern) => {
    if (!/[*?]/.test(pattern)) return pattern === name
    const escaped = pattern
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      .replace(/\\\*/g, ".*")
      .replace(/\\\?/g, ".")
    try {
      return new RegExp(`^${escaped}$`).test(name)
    } catch {
      return false
    }
  })
}

export const shouldExposeTool = (
  server: string,
  name: string,
  globalInclude: string[] | undefined,
  globalExclude: string[] | undefined,
  serverTools: Record<string, { include?: string[]; exclude?: string[] }> | undefined,
): boolean => {
  const filter = serverTools?.[server]
  const include = filter?.include ?? globalInclude
  const exclude = filter?.exclude ?? globalExclude
  if (include?.length) return matchesTool(name, include)
  if (exclude?.length && matchesTool(name, exclude)) return false
  return true
}

/** Elimina caracteres de etiquetas Unicode invisibles (U+E0000–U+E007F). */
/** Normaliza un nombre al convention de OpenCode: solo letras, dígitos, _ y -. */
export const permToken = (value: string, normalize: boolean): string =>
  normalize ? value.replace(/[^A-Za-z0-9_-]/g, "_") : value

export const sanitizeOutput = (text: string): string => {
  return text.replace(/[\u{E0000}-\u{E007F}]/gu, "")
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

class FormCallTimeout extends Error {}

/** Limita una llamada de `ctx.session.form` por el plazo restante y la señal de aborto. */
const boundFormCall = <T>(promise: Promise<T>, deadline: number, signal?: AbortSignal): Promise<T> => {
  if (signal?.aborted) return Promise.reject(new FormCallTimeout("aborted"))
  const remaining = deadline - Date.now()
  if (remaining <= 0) return Promise.reject(new FormCallTimeout("timeout"))
  return new Promise<T>((resolve, reject) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (callback: () => void) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      signal?.removeEventListener?.("abort", onAbort)
      callback()
    }
    const onAbort = () => finish(() => reject(new FormCallTimeout("aborted")))
    timer = setTimeout(() => finish(() => reject(new FormCallTimeout("timeout"))), remaining)
    timer.unref?.()
    signal?.addEventListener?.("abort", onAbort, { once: true })
    if (signal?.aborted) onAbort()
    promise.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    )
  })
}

const withTimeout = async <T>(promise: Promise<T>, ms: number, label: string): Promise<T> => {
  if (!ms || ms <= 0) return promise
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export default Plugin.define({
  id: "opencode-lazy-mcp",

  async setup(ctx) {
    const anyCtx = ctx as any
    const opts = parseOptions(ctx.options ?? {})
    const idleMs = Math.max(1000, Number(opts.idleTimeoutMs ?? 300_000))
    const healthConcurrency = Math.max(1, Math.min(32, Number(opts.healthConcurrency ?? 16)))
    const coldStartBatchSize = Math.max(1, Math.floor(Number(opts.coldStartBatchSize ?? 2)))
    const coldStartBatchTimeoutMs = Math.max(100, Number(opts.coldStartBatchTimeoutMs ?? 30_000))
    const healthTtlMs = Math.max(1000, Number(opts.healthTtlMs ?? 86_400_000))
    const verify = opts.verify === "always" ? "always" : "cached"
    const enforcePermissions = opts.enforcePermissions !== false
    const sharedBroker = opts.sharedBroker !== false
    const maxConcurrentCalls = Math.max(1, Math.floor(Number(opts.maxConcurrentCalls ?? 4)))
    const maxQueuedCalls = Math.max(0, Math.floor(Number(opts.maxQueuedCalls ?? 16)))
    const lazyFromCache = opts.lazyFromCache !== false
    const maxLifetimeMs = Math.max(0, Number(opts.maxLifetimeMs ?? 0))
    const callTimeoutMs = Math.max(0, Number(opts.callTimeoutMs ?? 0))
    const maxRetries = Math.max(0, Math.floor(Number(opts.maxRetries ?? 1)))
    const retryBackoffMs = Math.max(0, Number(opts.retryBackoffMs ?? 200))
    const parkAfterFailures = Math.max(1, Math.floor(Number(opts.parkAfterFailures ?? 3)))
    const parkedRetryMs = Math.max(1000, Number(opts.parkedRetryMs ?? 300_000))
    const sanitizeResults = opts.sanitizeResults !== false
    const statusCommand = opts.statusCommand === true
    const statusCommandName = String(opts.statusCommandName ?? "lazy-mcp-status")
    const permissionResource = String(opts.permissionResource ?? "*")
    const permissionSave = opts.permissionSave ?? ["*"]
    const permissionMetadata = opts.permissionMetadata !== false
    const normalizePermissionNames = opts.normalizePermissionNames !== false

    const clients = new Map<string, McpClient>()
    const timers = new Map<string, ReturnType<typeof setTimeout>>()
    const lifetimes = new Map<string, ReturnType<typeof setTimeout>>()
    const consecutiveFailures: Record<string, number> = {}
    const parkedUntil: Record<string, number> = {}
    const disabled: Record<string, boolean> = {}
    const configs = new Map<string, McpServerConfig>()
    const fileOnly = new Set<string>()
    const directory = String(anyCtx.location?.directory ?? process.cwd())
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

    const cancelForm = async (form: SessionFormApi, sessionID: string, formID: string, message: string) => {
      if (!form.cancel) return
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          Promise.resolve(form.cancel({ sessionID, formID, message })).catch(() => {}),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 2000)
            timer.unref?.()
          }),
        ])
      } catch {
        /* el formulario ya está cerrado o no existe */
      } finally {
        if (timer) clearTimeout(timer)
      }
    }

    /** Muestra la elicitación del servidor como formulario de sesión de OpenCode. */
    const promptElicitation = async (
      server: string,
      sessionID: string,
      params: ElicitationParams,
      signal?: AbortSignal,
    ): Promise<ElicitationResult> => {
      const form = (anyCtx.session as { form?: SessionFormApi } | undefined)?.form
      if (!form?.create || !form?.get) return { action: "cancel" }
      if (signal?.aborted) return { action: "cancel" }
      const mapped = buildOpenCodeForm(params)
      if (!mapped) return { action: "cancel" }
      const deadline = Date.now() + ELICITATION_TIMEOUT_MS
      let formID: string | null = null
      let createDone = false
      try {
        const createPromise = form.create({
          sessionID,
          title: `${server}: ${mapped.title}`,
          fields: mapped.fields,
        })
        const trackedCreate = createPromise.then(
          (created) => {
            if (createDone) {
              void cancelForm(form, sessionID, created.id, "Form created after request ended")
            } else {
              formID = created.id
            }
            return created
          },
          (error) => {
            throw error
          },
        )
        const created = await boundFormCall(trackedCreate, deadline, signal)
        formID = created.id
        while (true) {
          if (signal?.aborted) {
            await cancelForm(form, sessionID, formID, "Tool call aborted")
            return { action: "cancel" }
          }
          if (Date.now() > deadline) {
            await cancelForm(form, sessionID, formID, "Timed out waiting for confirmation")
            return { action: "cancel" }
          }
          const detail = await boundFormCall(form.get({ sessionID, formID }), deadline, signal)
          const status = detail?.state?.status
          if (status === "answered") {
            const content = validateElicitationContent(params, detail.state?.answer)
            return content === null ? { action: "cancel" } : { action: "accept", content }
          }
          if (status === "cancelled") return { action: "cancel" }
          if (status !== "pending") {
            await cancelForm(form, sessionID, formID, "Form closed unexpectedly")
            return { action: "cancel" }
          }
          await sleep(150)
        }
      } catch (error) {
        createDone = true
        const aborted =
          signal?.aborted === true || (error instanceof FormCallTimeout && error.message === "aborted")
        const message = aborted
          ? "Tool call aborted"
          : error instanceof FormCallTimeout
            ? "Timed out waiting for confirmation"
            : "Form request failed"
        if (formID) await cancelForm(form, sessionID, formID, message)
        if (!(error instanceof FormCallTimeout)) {
          console.error(`[lazy-mcp] no se pudo mostrar la confirmación de ${server}`, error)
        }
        return { action: "cancel" }
      }
    }

    const stateRegistration = await anyCtx.mcp.transform((editor: any) => {
      for (const [name, config] of editor.list()) {
        if (typeof name !== "string") continue
        const normalized = normalizeServerConfig(config)
        if (!normalized) continue
        // Todo arranca desactivado: el plugin habilita un lote, lo comprueba
        // y vuelve a desactivar los sanos antes de pasar al siguiente.
        if (!configs.has(name)) disabled[name] = true
        configs.set(name, normalized)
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
            lazyFromCache &&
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
          const probe = await makeClient(name, config, sharedBroker, maxConcurrentCalls, maxQueuedCalls, idleMs)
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

    /** Espera a que ningún servidor del lote siga en `pending`. */
    const waitForStagedStatuses = async (names: string[]): Promise<Map<string, string>> => {
      const deadline = Date.now() + coldStartBatchTimeoutMs
      while (true) {
        const listed = await anyCtx.mcp.list()
        const byName = new Map<string, string>(
          (listed?.data ?? []).map((server: any) => [String(server.name), String(server.status)]),
        )
        const pending = names.filter((name) => byName.get(name) === "pending")
        if (pending.length === 0) return byName
        if (Date.now() >= deadline) {
          throw new Error(`timeout esperando estados: ${pending.join(", ")}`)
        }
        await sleep(100)
      }
    }

    /** Carga los MCP de uno en un lote configurable, comprueba cada lote y
     *  desactiva los sanos antes de habilitar el siguiente. Los fallidos se
     *  dejan conectados bajo la gestión normal de OpenCode. */
    const runStagedHealthCheck = async (names: string[]): Promise<{
      healthy: Set<string>
      healthResults: Record<string, HealthEntry>
    }> => {
      const healthy = new Set<string>()
      const healthResults: Record<string, HealthEntry> = {}
      for (let cursor = 0; cursor < names.length; cursor += coldStartBatchSize) {
        const batch = names.slice(cursor, cursor + coldStartBatchSize)
        for (const name of batch) disabled[name] = false
        await anyCtx.mcp.reload()

        let statuses = new Map<string, string>()
        try {
          statuses = await waitForStagedStatuses(batch)
        } catch (error) {
          console.error(`[lazy-mcp] no se pudo confirmar el estado del lote ${batch.join(", ")}`, error)
        }

        for (const name of batch) {
          const config = configs.get(name)!
          const status = statuses.get(name)
          if (status === "failed" || status === "needs_auth") {
            console.error(`[lazy-mcp] health check falló para ${name}: ${status}`)
            delete catalog[name]
            healthResults[name] = { ok: false, hash: hash(config) }
            continue
          }
          const probe = await makeClient(name, config, sharedBroker, maxConcurrentCalls, maxQueuedCalls, idleMs)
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
          if (healthy.has(name)) disabled[name] = true
          else disabled[name] = false
        }
        await anyCtx.mcp.reload()
      }
      return { healthy, healthResults }
    }

    const initialize = async (): Promise<void> => {
      if (initialized) return
      await anyCtx.mcp.reload()
      if (opts.readMcpServers !== false) {
        for (const [name, config] of Object.entries(fileMcpServers(directory))) {
          if (configs.has(name)) continue
          disabled[name] = true
          configs.set(name, config)
          fileOnly.add(name)
        }
      }
      if (configs.size === 0) return
      initialized = true

      const managed = opts.servers?.length
        ? opts.servers.filter((name) => configs.has(name))
        : [...configs.keys()]

      // Descarta entradas de sesiones anteriores cuyo servidor ya no está en
      // la config (p. ej. gh_grep, inyectado por otro plugin): no son
      // gestionables y antes se propagaban como fallidos para siempre.
      for (const name of Object.keys(catalog)) {
        if (!configs.has(name)) delete catalog[name]
      }
      if (healthStore?.results) {
        for (const name of Object.keys(healthStore.results)) {
          if (!configs.has(name)) delete healthStore.results[name]
        }
      }

      // Con caché fresca se reutiliza la salud guardada (opción explícita);
      // por defecto el arranque siempre es por lotes y se comprueba en vivo.
      const cacheFresh =
        verify === "cached" &&
        lazyFromCache &&
        healthStore != null &&
        Date.now() - healthStore.at < healthTtlMs
      const { healthy, healthResults } = cacheFresh
        ? await runHealthCheck(managed)
        : await runStagedHealthCheck(managed)

      stats.healthy = [...healthy]
      stats.failed = managed.filter((name) => !healthy.has(name))
      stats.lastHealth = Date.now()
      await ctx.storage.set("catalog", catalog as any)
      healthStore = { at: stats.lastHealth, results: { ...(healthStore?.results ?? {}), ...healthResults } }
      await ctx.storage.set("health", healthStore as any)

      for (const name of healthy) disabled[name] = true
      for (const name of managed) {
        if (!healthy.has(name)) disabled[name] = false
      }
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

      const closeClient = (server: string) => {
        const idle = clients.get(server)
        clients.delete(server)
        const idleTimer = timers.get(server)
        if (idleTimer) clearTimeout(idleTimer)
        timers.delete(server)
        const lifeTimer = lifetimes.get(server)
        if (lifeTimer) clearTimeout(lifeTimer)
        lifetimes.delete(server)
        idle?.close()
      }

      const clientFor = async (server: string): Promise<McpClient> => {
        const parked = parkedUntil[server] ?? 0
        if (parked > Date.now()) {
          throw new Error(`MCP ${server} aparcado hasta ${new Date(parked).toISOString()}`)
        }
        delete parkedUntil[server]

        let client = clients.get(server)
        if (!client || !client.alive) {
          closeClient(server)
          client = await makeClient(
            server,
            catalog[server].config,
            sharedBroker,
            maxConcurrentCalls,
            maxQueuedCalls,
            idleMs,
          )
          await client.initialize()
          clients.set(server, client)
          stats.spawns[server] = (stats.spawns[server] ?? 0) + 1
          consecutiveFailures[server] = 0
          if (maxLifetimeMs > 0) {
            const life = setTimeout(() => closeClient(server), maxLifetimeMs)
            life.unref?.()
            lifetimes.set(server, life)
          }
        }
        const previous = timers.get(server)
        if (previous) clearTimeout(previous)
        const idle = setTimeout(() => closeClient(server), idleMs)
        idle.unref?.()
        timers.set(server, idle)
        return client
      }

      toolRegistration = await anyCtx.tool.transform((editor: any) => {
        for (const [server, entry] of Object.entries(catalog)) {
          if (disabled[server] !== true) continue
          for (const tool of entry.tools) {
            if (!shouldExposeTool(server, tool.name, opts.toolInclude, opts.toolExclude, opts.serverTools)) continue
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
                  const action = `${permToken(server, normalizePermissionNames)}_${permToken(tool.name, normalizePermissionNames)}`
                  await anyCtx.permission.assert({
                    sessionID: toolContext.sessionID,
                    agent: toolContext.agent,
                    source: {
                      type: "tool",
                      messageID: toolContext.messageID,
                      id: toolContext.id,
                    },
                    action,
                    resources: [permissionResource],
                    save: permissionSave,
                    metadata: permissionMetadata
                      ? { server, tool: tool.name, arguments: input }
                      : undefined,
                  })
                }
                const onAbort = () => closeClient(server)
                toolContext?.signal?.addEventListener?.("abort", onAbort, { once: true })
                const sessionID = toolContext?.sessionID
                const signal = toolContext?.signal as AbortSignal | undefined
                const onElicitation: ElicitationHandler | undefined = sessionID
                  ? (params) => promptElicitation(server, String(sessionID), params, signal)
                  : undefined
                try {
                  let lastError: unknown
                  for (let attempt = 0; attempt <= maxRetries; attempt++) {
                    if (attempt > 0) {
                      const wait = retryBackoffMs * 2 ** (attempt - 1)
                      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
                    }
                    try {
                      const client = await clientFor(server)
                      await refreshSchemas(server, client)
                      const result = await withTimeout(
                        client.callTool(tool.name, input, onElicitation),
                        callTimeoutMs,
                        `MCP ${server}/${tool.name}`,
                      )
                      consecutiveFailures[server] = 0
                      const text = resultText(result)
                      return { content: sanitizeResults ? sanitizeOutput(text) : text }
                    } catch (error) {
                      lastError = error
                      stats.failures[server] = (stats.failures[server] ?? 0) + 1
                      consecutiveFailures[server] = (consecutiveFailures[server] ?? 0) + 1
                      closeClient(server)
                      if (consecutiveFailures[server] >= parkAfterFailures) {
                        parkedUntil[server] = Date.now() + parkedRetryMs
                        break
                      }
                    }
                  }
                  throw lastError ?? new Error(`MCP ${server}/${tool.name} falló`)
                } finally {
                  toolContext?.signal?.removeEventListener?.("abort", onAbort)
                }
              },
            })
          }
        }
      })

      if (statusCommand) {
        commandRegistration = await anyCtx.command.transform((editor: any) => {
        editor.add({
          name: statusCommandName,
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
      }

      const syncConfigs = async () => {
        if (syncInProgress || !initialized) return
        syncInProgress = true
        try {
          let changed = false
          const toVerify: string[] = []
          const fileServers = opts.readMcpServers !== false ? fileMcpServers(directory) : {}
          for (const [name, config] of Object.entries(fileServers)) {
            const existing = configs.get(name)
            if (!existing) {
              disabled[name] = true
              configs.set(name, config)
              fileOnly.add(name)
              toVerify.push(name)
              changed = true
            } else if (fileOnly.has(name) && hash(existing) !== hash(config)) {
              disabled[name] = true
              configs.set(name, config)
              toVerify.push(name)
              changed = true
            }
          }
          for (const name of [...fileOnly]) {
            if (fileServers[name]) continue
            fileOnly.delete(name)
            configs.delete(name)
            delete catalog[name]
            closeClient(name)
            disabled[name] = false
            stats.healthy = stats.healthy.filter((entry) => entry !== name)
            stats.failed = stats.failed.filter((entry) => entry !== name)
            changed = true
          }
          await anyCtx.mcp.transform((editor: any) => {
            for (const [name, config] of editor.list()) {
              if (typeof name !== "string") continue
              const normalized = normalizeServerConfig(config)
              if (!normalized) continue
              const existing = configs.get(name)
              if (!existing) {
                disabled[name] = true
                configs.set(name, normalized)
                toVerify.push(name)
                changed = true
              } else if (hash(existing) !== hash(normalized)) {
                disabled[name] = true
                configs.set(name, normalized)
                toVerify.push(name)
                changed = true
              } else if (disabled[name] !== false && (config as any)?.disabled !== true) {
                // MCP inyectado/rehabilitado por otro plugin: volver a desactivarlo.
                disabled[name] = true
                changed = true
              }
            }
            for (const name of [...configs.keys()]) {
              if (!editor.get(name) && !fileServers[name]) {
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
            const { healthy, healthResults } = await runStagedHealthCheck(toVerify)
            for (const name of healthy) disabled[name] = true
            for (const name of toVerify) {
              if (!healthy.has(name)) disabled[name] = false
            }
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
      for (const timer of lifetimes.values()) clearTimeout(timer)
      lifetimes.clear()
      for (const client of clients.values()) client.close()
      clients.clear()
      if (commandRegistration) await commandRegistration.dispose()
      if (toolRegistration) await toolRegistration.dispose()
      await stateRegistration.dispose()
    }
  },
})
