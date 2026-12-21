/** Opciones públicas del plugin. Se validan en tiempo de ejecución. */
export type LazyMcpOptions = {
  servers?: string[]
  idleTimeoutMs?: number
  healthConcurrency?: number
  coldStartBatchSize?: number
  coldStartBatchTimeoutMs?: number
  verify?: "always" | "cached"
  healthTtlMs?: number
  enforcePermissions?: boolean
  sharedBroker?: boolean
  maxConcurrentCalls?: number
  maxQueuedCalls?: number
  lazyFromCache?: boolean
  readMcpServers?: boolean
  toolInclude?: string[]
  toolExclude?: string[]
  serverTools?: Record<string, { include?: string[]; exclude?: string[] }>
  maxLifetimeMs?: number
  callTimeoutMs?: number
  brokerTimeoutMs?: number
  maxRetries?: number
  retryBackoffMs?: number
  parkAfterFailures?: number
  parkedRetryMs?: number
  sanitizeResults?: boolean
  statusCommand?: boolean
  statusCommandName?: string
  permissionResource?: string
  permissionSave?: string[]
  permissionMetadata?: boolean
  normalizePermissionNames?: boolean
}

export const OPTION_KEYS = [
  "servers", "idleTimeoutMs", "healthConcurrency", "coldStartBatchSize",
  "coldStartBatchTimeoutMs", "verify", "healthTtlMs",
  "enforcePermissions", "sharedBroker", "maxConcurrentCalls", "maxQueuedCalls",
  "lazyFromCache", "readMcpServers", "toolInclude", "toolExclude", "serverTools", "maxLifetimeMs",
  "callTimeoutMs", "brokerTimeoutMs", "maxRetries", "retryBackoffMs", "parkAfterFailures",
  "parkedRetryMs", "sanitizeResults", "statusCommand", "statusCommandName",
  "permissionResource", "permissionSave", "permissionMetadata",
  "normalizePermissionNames",
] as const

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

const fail = (key: string, expected: string, value: unknown): never => {
  throw new Error(
    `opencode-lazy-mcp: opción inválida "${key}": se esperaba ${expected}, se recibió ${typeof value}`,
  )
}

const number = (key: string, v: unknown, fallback: number): number => {
  if (v === undefined) return fallback
  if (typeof v !== "number" || !Number.isFinite(v)) fail(key, "número finito", v)
  return v as number
}

const bool = (key: string, v: unknown, fallback: boolean): boolean => {
  if (v === undefined) return fallback
  if (typeof v !== "boolean") fail(key, "booleano", v)
  return v as boolean
}

const stringArray = (key: string, v: unknown): string[] | undefined => {
  if (v === undefined) return undefined
  if (!Array.isArray(v) || v.some((item) => typeof item !== "string")) {
    fail(key, "array de strings", v)
  }
  return v as string[]
}

/** Valida, advierte sobre claves desconocidas y aplica valores por defecto. */
export const parseOptions = (raw: unknown): LazyMcpOptions => {
  if (!isRecord(raw)) return {}

  for (const key of Object.keys(raw)) {
    if (!(OPTION_KEYS as readonly string[]).includes(key)) {
      console.warn(`[lazy-mcp] opción desconocida ignorada: ${key}`)
    }
  }

  const verify = raw.verify
  if (verify !== undefined && verify !== "always" && verify !== "cached") {
    fail("verify", '"always" o "cached"', verify)
  }

  const serverToolsRaw = raw.serverTools
  const serverTools: LazyMcpOptions["serverTools"] = {}
  if (serverToolsRaw !== undefined) {
    if (!isRecord(serverToolsRaw)) fail("serverTools", "objeto por servidor", serverToolsRaw)
    for (const [name, value] of Object.entries(serverToolsRaw)) {
      if (!isRecord(value)) fail(`serverTools.${name}`, "objeto con include/exclude", value)
      serverTools[name] = {
        include: stringArray(`serverTools.${name}.include`, value.include),
        exclude: stringArray(`serverTools.${name}.exclude`, value.exclude),
      }
    }
  }

  return {
    servers: stringArray("servers", raw.servers),
    idleTimeoutMs: number("idleTimeoutMs", raw.idleTimeoutMs, 300_000),
    healthConcurrency: number("healthConcurrency", raw.healthConcurrency, 16),
    coldStartBatchSize: number("coldStartBatchSize", raw.coldStartBatchSize, 2),
    coldStartBatchTimeoutMs: number("coldStartBatchTimeoutMs", raw.coldStartBatchTimeoutMs, 30_000),
    verify: (verify as LazyMcpOptions["verify"]) ?? "cached",
    healthTtlMs: number("healthTtlMs", raw.healthTtlMs, 86_400_000),
    enforcePermissions: bool("enforcePermissions", raw.enforcePermissions, true),
    sharedBroker: bool("sharedBroker", raw.sharedBroker, true),
    maxConcurrentCalls: number("maxConcurrentCalls", raw.maxConcurrentCalls, 4),
    maxQueuedCalls: number("maxQueuedCalls", raw.maxQueuedCalls, 16),
    lazyFromCache: bool("lazyFromCache", raw.lazyFromCache, false),
    readMcpServers: bool("readMcpServers", raw.readMcpServers, true),
    toolInclude: stringArray("toolInclude", raw.toolInclude),
    toolExclude: stringArray("toolExclude", raw.toolExclude),
    serverTools,
    maxLifetimeMs: number("maxLifetimeMs", raw.maxLifetimeMs, 0),
    callTimeoutMs: number("callTimeoutMs", raw.callTimeoutMs, 0),
    brokerTimeoutMs: number("brokerTimeoutMs", raw.brokerTimeoutMs, 300_000),
    maxRetries: number("maxRetries", raw.maxRetries, 1),
    retryBackoffMs: number("retryBackoffMs", raw.retryBackoffMs, 200),
    parkAfterFailures: number("parkAfterFailures", raw.parkAfterFailures, 3),
    parkedRetryMs: number("parkedRetryMs", raw.parkedRetryMs, 300_000),
    sanitizeResults: bool("sanitizeResults", raw.sanitizeResults, true),
    statusCommand: bool("statusCommand", raw.statusCommand, false),
    statusCommandName:
      raw.statusCommandName === undefined ? "lazy-mcp-status" : String(raw.statusCommandName),
    permissionResource:
      raw.permissionResource === undefined ? "*" : String(raw.permissionResource),
    permissionSave: stringArray("permissionSave", raw.permissionSave) ?? ["*"],
    permissionMetadata: bool("permissionMetadata", raw.permissionMetadata, true),
    normalizePermissionNames: bool("normalizePermissionNames", raw.normalizePermissionNames, true),
  }
}
