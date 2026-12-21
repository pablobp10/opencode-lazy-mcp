import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { StdioMcpClient } from "./mcp-client.ts"
import { HttpMcpClient } from "./http-client.ts"
import { LegacySseMcpClient } from "./sse-client.ts"
import { Semaphore } from "./concurrency.ts"
import type { McpClient, McpServerConfig } from "./mcp-client.ts"
import { MCP_TIMEOUT_CODE } from "./mcp-client.ts"

class BrokerTimeoutError extends Error {
  readonly code = MCP_TIMEOUT_CODE
  constructor(server: string, op: string, toolName: string, timeoutMs: number, remote = false) {
    const label = op === "callTool" && toolName ? `${server}/${toolName}` : `${server}/${op}`
    const suffix = remote ? "; remote operation may still be running" : ""
    super(`MCP ${label} timed out after ${timeoutMs}ms${suffix}`)
  }
}

export const brokerSocketPath = (): string => {
  const base =
    process.env.XDG_RUNTIME_DIR ||
    path.join(os.homedir(), ".local", "share", "opencode-lazy-mcp")
  fs.mkdirSync(base, { recursive: true })
  return path.join(base, "broker-v2.sock")
}

const lockPath = () => brokerSocketPath() + ".lock"
const pidPath = () => brokerSocketPath() + ".pid"

type ProcessEntry = {
  key: string
  server: string
  config: McpServerConfig
  client: McpClient
  semaphore: Semaphore
  maxConcurrent: number
  maxQueued: number
  initialized: boolean
  lastTools: any[]
  toolsChanged: boolean
  inFlight: number
  lock: Promise<void>
  timer: ReturnType<typeof setTimeout> | null
  retired: boolean
}

const processes = new Map<string, ProcessEntry>()
const connections = new Set<net.Socket>()
let brokerStarted = false

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const hash = (config: McpServerConfig): string => JSON.stringify(config)

const keyFor = (server: string, config: McpServerConfig): string =>
  `${server}\u0000${hash(config)}`

const makeClient = (config: McpServerConfig): McpClient => {
  if (config.type === "remote") {
    return config.transport === "sse" ? new LegacySseMcpClient(config) : new HttpMcpClient(config)
  }
  return new StdioMcpClient(config)
}

const withLock = async <T>(entry: ProcessEntry, fn: () => Promise<T>): Promise<T> => {
  const previous = entry.lock
  let release!: () => void
  entry.lock = new Promise<void>((resolve) => {
    release = resolve
  })
  await previous
  entry.inFlight += 1
  try {
    return await fn()
  } finally {
    entry.inFlight -= 1
    release()
  }
}

const resetIdle = (entry: ProcessEntry, idleMs: number) => {
  if (entry.timer) clearTimeout(entry.timer)
  entry.timer = setTimeout(() => {
    if (entry.inFlight > 0) {
      resetIdle(entry, idleMs)
      return
    }
    entry.client.close()
    processes.delete(entry.key)
  }, idleMs)
  entry.timer.unref?.()
}

const getEntry = (server: string, config: McpServerConfig, maxConcurrent: number, maxQueued: number): ProcessEntry => {
  const key = keyFor(server, config)
  let entry = processes.get(key)
  if (entry && entry.client.alive) {
    entry.maxConcurrent = maxConcurrent
    entry.maxQueued = maxQueued
    entry.semaphore.updateLimits(maxConcurrent, maxQueued)
    return entry
  }
  if (entry) entry.client.close()
  entry = {
    key,
    server,
    config,
    client: makeClient(config),
    semaphore: new Semaphore(maxConcurrent, maxQueued),
    maxConcurrent,
    maxQueued,
    initialized: false,
    lastTools: [],
    toolsChanged: false,
    inFlight: 0,
    lock: Promise.resolve(),
    timer: null,
    retired: false,
  }
  processes.set(key, entry)
  return entry
}

const retireEntry = (entry: ProcessEntry): void => {
  entry.retired = true
  if (processes.get(entry.key) === entry) processes.delete(entry.key)
  if (entry.timer) {
    clearTimeout(entry.timer)
    entry.timer = null
  }
}

const ensureInitialized = async (entry: ProcessEntry, signal?: AbortSignal): Promise<void> => {
  if (entry.initialized) return
  await entry.client.initialize({ signal })
  entry.initialized = true
}

const handleRequest = async (socket: net.Socket, request: any): Promise<void> => {
  const id = request?.id
  try {
    const server = String(request?.server ?? "")
    const config = request?.config as McpServerConfig
    if (!server || !config) throw new Error("solicitud MCP inválida")
    const maxConcurrent = Math.max(1, Number(request?.maxConcurrent ?? 4))
    const maxQueued = Math.max(0, Number(request?.maxQueued ?? 16))
    const op = String(request?.op ?? "")
    const toolName = String(request?.params?.name ?? "")
    const rawTimeout = Number(request?.timeoutMs ?? 0)
    const timeoutMs = Number.isFinite(rawTimeout)
      ? Math.min(Math.max(0, Math.floor(rawTimeout)), 2_147_483_647)
      : 0
    const idleMs = Math.max(1000, Number(request?.idleMs ?? 300_000))
    let result: any
    let toolsChanged = false
    let complete = false
    while (!complete) {
      const entry = getEntry(server, config, maxConcurrent, maxQueued)
      const releaseSemaphore = await entry.semaphore.acquire()
      try {
        const stale = await withLock(entry, async (): Promise<boolean> => {
          if (entry.retired) return true
          const runOp = async (
            signal: AbortSignal,
          ): Promise<{ settleMs: number; skipFinalize?: boolean }> => {
            await ensureInitialized(entry, signal)
            if (op === "initialize") {
              result = { ok: true }
              return { settleMs: 0 }
            } else if (op === "listTools") {
              const tools = await entry.client.listTools({ signal })
              entry.lastTools = tools
              result = { tools, toolsChanged: false }
              return { settleMs: 50 }
            } else if (op === "callTool") {
              const toolResult = await entry.client.callTool(
                toolName,
                request?.params?.arguments,
                { signal },
              )
              result = { result: toolResult, toolsChanged: false }
              return { settleMs: 100 }
            } else if (op === "consumeToolsChanged") {
              await ensureInitialized(entry, signal)
              toolsChanged = entry.client.consumeToolsChanged()
              result = { toolsChanged }
              return { settleMs: 0 }
            } else if (op === "close") {
              entry.client.close()
              processes.delete(entry.key)
              result = { ok: true }
              return { settleMs: 0, skipFinalize: true }
            } else if (op === "status") {
              result = { ok: true }
              return { settleMs: 0 }
            } else {
              throw new Error(`operación MCP desconocida: ${op}`)
            }
          }
          // El timeout cubre solo la operación MCP; la espera para recibir
          // notificaciones de tools/list_changed ocurre después de parar el reloj.
          const controller = new AbortController()
          let timer: ReturnType<typeof setTimeout> | null = null
          let timedOut = false
          if (timeoutMs > 0) {
            timer = setTimeout(() => {
              timedOut = true
              controller.abort()
            }, timeoutMs)
            timer.unref?.()
          }
          let outcome: { settleMs: number; skipFinalize?: boolean } | null = null
          let failure: unknown = null
          try {
            outcome = await runOp(controller.signal)
          } catch (error) {
            failure = error
          } finally {
            if (timer) clearTimeout(timer)
          }
          if (timedOut) {
            if (config.type === "local" && entry.client.terminate) {
              await entry.client.terminate()
              retireEntry(entry)
            }
            throw new BrokerTimeoutError(
              server,
              op,
              toolName,
              timeoutMs,
              config.type === "remote",
            )
          }
          if (failure) throw failure
          if (outcome && outcome.settleMs > 0) {
            await sleep(outcome.settleMs)
            toolsChanged = entry.client.toolsChanged
            if (op === "listTools" || op === "callTool") result.toolsChanged = toolsChanged
          }
          if (!outcome?.skipFinalize) {
            entry.toolsChanged = toolsChanged
            resetIdle(entry, idleMs)
          }
          return false
        })
        if (!stale) complete = true
      } finally {
        releaseSemaphore()
      }
    }
    socket.write(JSON.stringify({ id, result, toolsChanged }) + "\n")
    if (toolsChanged) {
      const notice = JSON.stringify({
        type: "notification",
        server,
        method: "notifications/tools/list_changed",
      })
      for (const connection of connections) {
        connection.write(notice + "\n")
      }
    }
  } catch (error) {
    const payload: any = {
      id,
      error: { message: error instanceof Error ? error.message : String(error) },
    }
    if (error instanceof BrokerTimeoutError) payload.error.code = error.code
    socket.write(JSON.stringify(payload) + "\n")
  }
}

const acquireLock = async (socketPath: string): Promise<number> => {
  const file = socketPath + ".lock"
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const fd = fs.openSync(file, "wx")
      fs.writeFileSync(file, String(process.pid))
      return fd
    } catch {
      let stale = false
      try {
        const pid = Number(fs.readFileSync(file, "utf8"))
        if (!pid || !isPidAlive(pid)) {
          stale = true
        } else if (!(await canConnect(socketPath))) {
          // PID reciclado: solo un socket que responde prueba que el broker vive.
          await sleep(200)
          stale = !(await canConnect(socketPath))
        }
      } catch {
        stale = true
      }
      if (stale) {
        try {
          fs.unlinkSync(file)
        } catch {
          /* carrera inofensiva */
        }
        continue
      }
      await sleep(100)
    }
  }
  throw new Error("no se pudo adquirir el lock del broker")
}

const isPidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const canConnect = async (socketPath: string): Promise<boolean> =>
  new Promise((resolve) => {
    const probe = net.createConnection(socketPath)
    probe.on("connect", () => {
      probe.end()
      resolve(true)
    })
    probe.on("error", () => resolve(false))
  })

export const runBroker = async (): Promise<void> => {
  const socketPath = brokerSocketPath()
  const lock = await acquireLock(socketPath)
  try {
    // Si ya hay un broker vivo, salir sin hacer nada.
    try {
      await new Promise<void>((resolve, reject) => {
        const probe = net.createConnection(socketPath)
        probe.on("connect", () => {
          probe.end()
          resolve()
        })
        probe.on("error", reject)
      })
      process.exit(0)
    } catch {
      try {
        fs.unlinkSync(socketPath)
      } catch {
        /* socket inexistente o ya borrado */
      }
    }

    const server = net.createServer((socket) => {
      socket.setEncoding("utf8")
      const connection = { socket, buffer: "" }
      connections.add(socket)
      socket.on("data", (chunk: string) => {
        connection.buffer += chunk
        let cut: number
        while ((cut = connection.buffer.indexOf("\n")) >= 0) {
          const line = connection.buffer.slice(0, cut).trim()
          connection.buffer = connection.buffer.slice(cut + 1)
          if (!line) continue
          let request: any
          try {
            request = JSON.parse(line)
          } catch {
            socket.write(JSON.stringify({ id: null, error: { message: "JSON inválido" } }) + "\n")
            continue
          }
          void handleRequest(socket, request)
        }
      })
      socket.on("close", () => connections.delete(socket))
      socket.on("error", () => connections.delete(socket))
    })

    await new Promise<void>((resolve, reject) => {
      server.listen(socketPath, () => {
        try {
          fs.chmodSync(socketPath, 0o600)
        } catch {
          /* chmod no disponible en todos los sistemas */
        }
        try {
          fs.writeFileSync(pidPath(), String(process.pid))
        } catch {
          /* informativo */
        }
        resolve()
      })
      server.on("error", reject)
    })

    fs.writeFileSync(lockPath(), String(process.pid))

    const idleExit = setInterval(() => {
      if (connections.size === 0 && processes.size === 0) process.exit(0)
    }, 300_000)
    idleExit.unref?.()

    const shutdown = () => {
      for (const entry of processes.values()) entry.client.close()
      processes.clear()
      server.close()
      try {
        fs.unlinkSync(socketPath)
      } catch {
        /* ya borrado */
      }
      try {
        fs.unlinkSync(pidPath())
      } catch {
        /* ya borrado */
      }
      try {
        fs.closeSync(lock)
        fs.unlinkSync(lockPath())
      } catch {
        /* ya borrado */
      }
      process.exit(0)
    }
    process.on("SIGTERM", shutdown)
    process.on("SIGINT", shutdown)
  } catch (error) {
    try {
      fs.closeSync(lock)
    } catch {
      /* ya cerrado */
    }
    try {
      fs.unlinkSync(lockPath())
    } catch {
      /* ya borrado */
    }
    console.error("[opencode-lazy-mcp broker]", error)
    process.exit(1)
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  void runBroker()
}
