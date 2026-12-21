import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { StdioMcpClient } from "./mcp-client.ts"
import { HttpMcpClient } from "./http-client.ts"
import { LegacySseMcpClient } from "./sse-client.ts"
import { Semaphore } from "./concurrency.ts"
import type { McpClient, McpServerConfig } from "./mcp-client.ts"
import {
  ELICITATION_TIMEOUT_MS,
  asElicitationResult,
  type ElicitationParams,
  type ElicitationResult,
} from "./elicitation.ts"

export const brokerSocketPath = (): string => {
  const base =
    process.env.XDG_RUNTIME_DIR ||
    path.join(os.homedir(), ".local", "share", "opencode-lazy-mcp")
  fs.mkdirSync(base, { recursive: true })
  return path.join(base, "broker.sock")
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
}

type PendingElicitation = {
  resolve: (result: ElicitationResult) => void
  timer: ReturnType<typeof setTimeout>
}

const processes = new Map<string, ProcessEntry>()
const connections = new Set<net.Socket>()
const pendingElicitations = new Map<net.Socket, Map<string, PendingElicitation>>()
let nextElicitationId = 1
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
  }
  processes.set(key, entry)
  return entry
}

const ensureInitialized = async (entry: ProcessEntry): Promise<void> => {
  if (entry.initialized) return
  await entry.client.initialize()
  entry.initialized = true
}

const relayElicitation = (
  socket: net.Socket,
  callId: unknown,
  server: string,
  params: ElicitationParams,
): Promise<ElicitationResult> =>
  new Promise((resolve) => {
    if (socket.destroyed) {
      resolve({ action: "cancel" })
      return
    }
    let pending = pendingElicitations.get(socket)
    if (!pending) {
      pending = new Map()
      pendingElicitations.set(socket, pending)
    }
    const id = `elicit-${nextElicitationId++}`
    const timer = setTimeout(() => {
      if (pending?.delete(id)) resolve({ action: "cancel" })
    }, ELICITATION_TIMEOUT_MS)
    timer.unref?.()
    pending.set(id, { resolve, timer })
    try {
      socket.write(JSON.stringify({ type: "elicitation", id, callId, server, params }) + "\n")
    } catch {
      if (pending.delete(id)) clearTimeout(timer)
      resolve({ action: "cancel" })
    }
  })

const handleRequest = async (socket: net.Socket, request: any): Promise<void> => {
  const id = request?.id
  try {
    const server = String(request?.server ?? "")
    const config = request?.config as McpServerConfig
    if (!server || !config) throw new Error("solicitud MCP inválida")
    const maxConcurrent = Math.max(1, Number(request?.maxConcurrent ?? 4))
    const maxQueued = Math.max(0, Number(request?.maxQueued ?? 16))
    const entry = getEntry(server, config, maxConcurrent, maxQueued)
    const op = String(request?.op ?? "")
    const idleMs = Math.max(1000, Number(request?.idleMs ?? 300_000))
    let result: any
    let toolsChanged = false
    const releaseSemaphore = await entry.semaphore.acquire()
    try {
      await withLock(entry, async () => {
        await ensureInitialized(entry)
        if (op === "initialize") {
          result = { ok: true }
        } else if (op === "listTools") {
          const tools = await entry.client.listTools()
          entry.lastTools = tools
          await sleep(50)
          toolsChanged = entry.client.toolsChanged
          result = { tools, toolsChanged }
        } else if (op === "callTool") {
          const toolResult = await entry.client.callTool(
            String(request?.params?.name ?? ""),
            request?.params?.arguments,
            (params) => relayElicitation(socket, id, server, params),
          )
          await sleep(100)
          toolsChanged = entry.client.toolsChanged
          result = { result: toolResult, toolsChanged }
        } else if (op === "consumeToolsChanged") {
          await ensureInitialized(entry)
          toolsChanged = entry.client.consumeToolsChanged()
          result = { toolsChanged }
        } else if (op === "close") {
          entry.client.close()
          processes.delete(entry.key)
          result = { ok: true }
          return
        } else if (op === "status") {
          result = { ok: true }
        } else {
          throw new Error(`operación MCP desconocida: ${op}`)
        }
        entry.toolsChanged = toolsChanged
        resetIdle(entry, idleMs)
      })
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
    } finally {
      releaseSemaphore()
    }
  } catch (error) {
    socket.write(
      JSON.stringify({
        id,
        error: { message: error instanceof Error ? error.message : String(error) },
      }) + "\n",
    )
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
          if (request?.type === "elicitationResponse") {
            const pending = pendingElicitations.get(socket)
            const key = String(request.id ?? "")
            const entry = pending?.get(key)
            if (pending && entry) {
              pending.delete(key)
              clearTimeout(entry.timer)
              entry.resolve(asElicitationResult(request.result))
            }
            continue
          }
          void handleRequest(socket, request)
        }
      })
      const cleanup = () => {
        connections.delete(socket)
        const pending = pendingElicitations.get(socket)
        if (pending) {
          pendingElicitations.delete(socket)
          for (const entry of pending.values()) {
            clearTimeout(entry.timer)
            entry.resolve({ action: "cancel" })
          }
        }
      }
      socket.on("close", cleanup)
      socket.on("error", cleanup)
    })

    const previousUmask = process.umask(0o077)
    try {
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
    } finally {
      process.umask(previousUmask)
    }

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
