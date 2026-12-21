import fs from "node:fs"
import net from "node:net"
import path from "node:path"
import { spawn } from "node:child_process"
import type { McpClient, McpServerConfig } from "./mcp-client.ts"
import { elicit, type ElicitationHandler } from "./elicitation.ts"

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export const brokerSocketPath = (): string => {
  const base =
    process.env.XDG_RUNTIME_DIR ||
    path.join(process.env.HOME || "", ".local", "share", "opencode-lazy-mcp")
  fs.mkdirSync(base, { recursive: true })
  return path.join(base, "broker.sock")
}

const lockPath = () => brokerSocketPath() + ".lock"

const isPidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const resolveBrokerScript = (): { path: string; typescript: boolean } => {
  const base = new URL(".", import.meta.url)
  const js = new URL("./broker-main.js", base)
  if (fs.existsSync(js)) return { path: decodeURIComponent(js.pathname), typescript: false }
  const ts = new URL("./broker-main.ts", base)
  return { path: decodeURIComponent(ts.pathname), typescript: true }
}

const canConnect = async (socketPath: string): Promise<boolean> => {
  return new Promise((resolve) => {
    const socket = net.createConnection(socketPath)
    socket.on("connect", () => {
      socket.end()
      resolve(true)
    })
    socket.on("error", () => resolve(false))
  })
}

const waitForSocket = async (socketPath: string, timeoutMs: number): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await canConnect(socketPath)) return
    await sleep(50)
  }
  throw new Error("el broker no arrancó a tiempo")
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
          // El PID puede haber sido reciclado por otro proceso: un socket
          // inalcanzable es la única prueba fiable de que el broker murió.
          // Breve gracia por si el broker está arrancando.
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

export const ensureBroker = async (): Promise<string> => {
  const socketPath = brokerSocketPath()
  if (await canConnect(socketPath)) return socketPath

  let fd: number | null = null
  try {
    fd = await acquireLock(socketPath)
    if (await canConnect(socketPath)) return socketPath

    try {
      fs.unlinkSync(socketPath)
    } catch {
      /* socket inexistente */
    }

    const script = resolveBrokerScript()
    const args = script.typescript
      ? ["--experimental-strip-types", script.path]
      : [script.path]
    const child = spawn("node", args, {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, BROKER_SOCKET_PATH: socketPath },
    })
    child.unref()
    try {
      fs.closeSync(fd)
    } catch {
      /* ya cerrado */
    }
    try {
      fs.unlinkSync(lockPath())
    } catch {
      /* ya borrado */
    }
    fd = null
    await waitForSocket(socketPath, 5000)
  } finally {
    if (fd != null) {
      try {
        fs.closeSync(fd)
      } catch {
        /* ya cerrado */
      }
      try {
        fs.unlinkSync(lockPath())
      } catch {
        /* ya borrado */
      }
    }
  }
  if (!(await canConnect(socketPath))) throw new Error("el broker no está disponible")
  return socketPath
}

export class BrokerMcpClient implements McpClient {
  private socket: net.Socket | null = null
  private buffer = ""
  private nextId = 1
  private readonly pending = new Map<number, (value: any) => void>()
  private readonly rejectors = new Map<number, (error: Error) => void>()
  private readonly timers = new Map<number, ReturnType<typeof setTimeout>>()
  private readonly callOps = new Map<number, string>()
  private readonly callHandlers = new Map<number, ElicitationHandler>()
  private activeElicitations = 0
  private closed = false
  private failed = false
  toolsChanged = false

  private readonly server: string
  private readonly config: McpServerConfig
  private readonly maxConcurrent: number
  private readonly maxQueued: number
  private readonly idleMs: number
  private readonly callTimeoutMs: number

  constructor(
    server: string,
    config: McpServerConfig,
    maxConcurrent = 4,
    maxQueued = 16,
    idleMs = 300_000,
    callTimeoutMs = 60_000,
  ) {
    this.server = server
    this.config = config
    this.maxConcurrent = maxConcurrent
    this.maxQueued = maxQueued
    this.idleMs = Math.max(1000, idleMs)
    this.callTimeoutMs = Math.max(1, callTimeoutMs)
  }

  get alive(): boolean {
    return !this.closed && !this.failed && this.socket !== null
  }

  private async connect(): Promise<net.Socket> {
    if (this.socket) return this.socket
    const socketPath = await ensureBroker()
    const socket = net.createConnection(socketPath)
    socket.setEncoding("utf8")
    this.socket = socket
    this.buffer = ""
    socket.on("data", (chunk: string) => {
      this.buffer += chunk
      let cut: number
      while ((cut = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, cut).trim()
        this.buffer = this.buffer.slice(cut + 1)
        if (!line) continue
        let message: any
        try {
          message = JSON.parse(line)
        } catch {
          continue
        }
        if (message?.type === "elicitation") {
          void this.handleElicitation(message)
          continue
        }
        if (message?.type === "notification") {
          if (message.server === this.server && message.method === "notifications/tools/list_changed") {
            this.toolsChanged = true
          }
          continue
        }
        if (message?.id != null && this.pending.has(message.id)) {
          const resolve = this.pending.get(message.id)!
          const reject = this.rejectors.get(message.id)!
          this.cleanupCall(message.id)
          if (message.error) reject(new Error(message.error.message ?? "error del broker"))
          else {
            if (message.toolsChanged) this.toolsChanged = true
            resolve(message.result)
          }
        }
      }
    })
    socket.on("error", (error: Error) => {
      this.failed = true
      this.failAll(error)
      this.socket = null
    })
    socket.on("close", () => {
      if (!this.closed) this.failed = true
      this.failAll(new Error("broker desconectado"))
      this.socket = null
    })
    await new Promise<void>((resolve, reject) => {
      socket.on("connect", resolve)
      socket.on("error", reject)
    })
    return socket
  }

  private cleanupCall(id: number): void {
    this.pending.delete(id)
    this.rejectors.delete(id)
    this.callOps.delete(id)
    this.callHandlers.delete(id)
    const timer = this.timers.get(id)
    if (timer) clearTimeout(timer)
    this.timers.delete(id)
  }

  private failCall(id: number, error: Error): void {
    const reject = this.rejectors.get(id)
    this.cleanupCall(id)
    reject?.(error)
  }

  private failAll(error: Error): void {
    const ids = new Set([...this.pending.keys(), ...this.rejectors.keys()])
    for (const id of ids) this.failCall(id, error)
  }

  private armTimer(id: number): void {
    if (this.activeElicitations > 0 || this.timers.has(id) || !this.pending.has(id)) return
    const op = this.callOps.get(id) ?? "callTool"
    const timer = setTimeout(() => {
      if (this.pending.has(id)) this.failCall(id, new Error(`broker timeout: ${op}`))
    }, this.callTimeoutMs)
    timer.unref?.()
    this.timers.set(id, timer)
  }

  private pauseAllTimers(): void {
    for (const [id, timer] of this.timers) {
      clearTimeout(timer)
      this.timers.delete(id)
    }
  }

  private resumeAllTimers(): void {
    if (this.activeElicitations > 0) return
    for (const id of this.pending.keys()) this.armTimer(id)
  }

  private async handleElicitation(message: any): Promise<void> {
    const callId = Number(message.callId)
    this.activeElicitations += 1
    this.pauseAllTimers()
    try {
      const result = await elicit(this.callHandlers.get(callId), message.params)
      const socket = this.socket
      if (socket && !this.closed) {
        try {
          socket.write(JSON.stringify({ type: "elicitationResponse", id: message.id, result }) + "\n")
        } catch {
          /* conexión perdida */
        }
      }
    } finally {
      this.activeElicitations -= 1
      this.resumeAllTimers()
    }
  }

  private async request(
    op: string,
    params: Record<string, unknown> = {},
    onElicitation?: ElicitationHandler,
  ): Promise<any> {
    if (this.closed) throw new Error("cliente broker cerrado")
    const socket = await this.connect()
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, resolve)
      this.rejectors.set(id, reject)
      this.callOps.set(id, op)
      if (onElicitation) this.callHandlers.set(id, onElicitation)
      this.armTimer(id)
      try {
        socket.write(
          JSON.stringify({
            id,
            server: this.server,
            config: this.config,
            op,
            params,
            idleMs: this.idleMs,
            maxConcurrent: this.maxConcurrent,
            maxQueued: this.maxQueued,
          }) + "\n",
        )
      } catch (error) {
        this.failCall(id, error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  async initialize(): Promise<void> {
    await this.request("initialize")
  }

  async listTools(): Promise<any[]> {
    const result = await this.request("listTools")
    if (result?.toolsChanged) this.toolsChanged = true
    return Array.isArray(result?.tools) ? result.tools : []
  }

  async callTool(name: string, args: unknown, onElicitation?: ElicitationHandler): Promise<any> {
    const result = await this.request("callTool", { name, arguments: args ?? {} }, onElicitation)
    if (result?.toolsChanged) this.toolsChanged = true
    return result?.result
  }

  consumeToolsChanged(): boolean {
    const changed = this.toolsChanged
    this.toolsChanged = false
    return changed
  }

  close(): void {
    this.closed = true
    this.socket?.end()
    this.socket = null
  }
}
