import { spawn, type ChildProcess } from "node:child_process"

/** Configuración local tal como viene en `mcp.servers` de OpenCode. */
export type LocalServerConfig = {
  type: "local"
  command: string[]
  cwd?: string
  environment?: Record<string, string>
}

/** Configuración remota tal como viene en `mcp.servers` de OpenCode. */
export type RemoteServerConfig = {
  type: "remote"
  url: string
  headers?: Record<string, string>
  oauth?: boolean | Record<string, unknown>
  /** Transporte SSE legacy (evento `endpoint` + POST a esa URL). */
  transport?: "sse"
}

export type McpServerConfig = LocalServerConfig | RemoteServerConfig

/** Código de error del broker cuando una operación en ejecución supera su timeout. */
export const MCP_TIMEOUT_CODE = "MCP_TIMEOUT"

export type McpCallOptions = {
  signal?: AbortSignal
}

/** Interfaz común para clientes stdio y HTTP. */
export interface McpClient {
  readonly alive: boolean
  toolsChanged: boolean
  initialize(options?: McpCallOptions): Promise<void>
  listTools(options?: McpCallOptions): Promise<any[]>
  callTool(name: string, args: unknown, options?: McpCallOptions): Promise<any>
  consumeToolsChanged(): boolean
  close(): void
  /** Detiene el proceso y espera a que termine; lo usan los clientes stdio. */
  terminate?(): Promise<void>
}

type Pending = {
  resolve: (value: any) => void
  reject: (error: Error) => void
  cleanup: () => void
}

/**
 * Cliente MCP mínimo sobre stdio (JSON-RPC delimitado por saltos de línea).
 * Suficiente para initialize / tools/list / tools/call sin dependencias extra.
 */
export class StdioMcpClient {
  private readonly proc: ChildProcess
  private buffer = ""
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private readonly timeoutMs: number
  private closed = false
  private failure: Error | null = null
  toolsChanged = false

  get alive(): boolean {
    return !this.closed && this.failure === null
  }

  consumeToolsChanged(): boolean {
    const changed = this.toolsChanged
    this.toolsChanged = false
    return changed
  }

  constructor(config: LocalServerConfig, timeoutMs = 60_000) {
    this.timeoutMs = Math.max(0, timeoutMs)
    const environment: Record<string, string | undefined> = { ...process.env }
    for (const [key, value] of Object.entries(config.environment ?? {})) {
      environment[key] = value.replace(/\{env:([^}]+)\}/g, (_match, name: string) => {
        return process.env[name] ?? ""
      })
    }
    const [bin, ...args] = config.command
    this.proc = spawn(bin, args, {
      cwd: config.cwd,
      env: environment,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    })
    this.proc.stdout?.setEncoding("utf8")
    this.proc.stdout?.on("data", (chunk: string) => {
      this.buffer += chunk
      this.drain()
    })
    // Muchos servidores escriben logs aquí; hay que consumirlos para no bloquear.
    this.proc.stderr?.on("data", () => {})
    this.proc.on("error", (error: Error) => {
      this.failure = error
      for (const [, waiter] of this.pending) waiter.reject(error)
      this.pending.clear()
    })
    this.proc.on("exit", () => {
      const error = new Error("MCP server terminó antes de responder")
      this.failure = error
      for (const [, waiter] of this.pending) waiter.reject(error)
      this.pending.clear()
    })
  }

  private drain(): void {
    let cut: number
    while ((cut = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, cut).trim()
      this.buffer = this.buffer.slice(cut + 1)
      if (!line.startsWith("{")) continue
      let message: any
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      if (message.method === "notifications/tools/list_changed") {
        this.toolsChanged = true
        continue
      }
      if (message.id != null && this.pending.has(message.id)) {
        const waiter = this.pending.get(message.id)!
        this.pending.delete(message.id)
        if (message.error) {
          waiter.reject(new Error(JSON.stringify(message.error)))
        } else {
          waiter.resolve(message.result)
        }
      }
    }
  }

  private send(
    method: string,
    params: unknown,
    notification = false,
    options?: McpCallOptions,
  ): Promise<any> {
    if (this.closed) return Promise.reject(new Error("MCP client cerrado"))
    if (this.failure) return Promise.reject(this.failure)
    const id = notification ? undefined : this.nextId++
    const payload: Record<string, unknown> = { jsonrpc: "2.0", method, params }
    if (id !== undefined) payload.id = id
    if (id === undefined) {
      this.proc.stdin?.write(JSON.stringify(payload) + "\n")
      return Promise.resolve(undefined)
    }
    const signal = options?.signal
    if (signal?.aborted) return Promise.reject(new Error("MCP operation aborted"))
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null
      let done = false
      const cleanup = () => {
        if (timer) clearTimeout(timer)
        timer = null
        signal?.removeEventListener?.("abort", onAbort)
      }
      const onAbort = () => {
        if (done) return
        done = true
        if (this.pending.delete(id)) cleanup()
        reject(new Error("MCP operation aborted"))
      }
      const waiter: Pending = {
        resolve: (value) => {
          if (done) return
          done = true
          cleanup()
          resolve(value)
        },
        reject: (error) => {
          if (done) return
          done = true
          cleanup()
          reject(error)
        },
        cleanup: () => {
          if (!done) cleanup()
        },
      }
      if (!signal && this.timeoutMs > 0) {
        timer = setTimeout(() => {
          if (done) return
          done = true
          if (this.pending.delete(id)) cleanup()
          reject(new Error(`MCP timeout: ${method}`))
        }, this.timeoutMs)
        timer.unref?.()
      }
      this.pending.set(id, waiter)
      signal?.addEventListener?.("abort", onAbort, { once: true })
      if (signal?.aborted) {
        onAbort()
        return
      }
      this.proc.stdin?.write(JSON.stringify(payload) + "\n")
    })
  }

  async initialize(options?: McpCallOptions): Promise<void> {
    await this.send(
      "initialize",
      {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "opencode-lazy-mcp", version: "0.1.0" },
      },
      false,
      options,
    )
    await this.send("notifications/initialized", {}, true)
  }

  async listTools(options?: McpCallOptions): Promise<any[]> {
    const result = await this.send("tools/list", {}, false, options)
    return Array.isArray(result?.tools) ? result.tools : []
  }

  async callTool(name: string, args: unknown, options?: McpCallOptions): Promise<any> {
    return this.send("tools/call", { name, arguments: args ?? {} }, false, options)
  }

  private signalProcess(signal: NodeJS.Signals): void {
    const pid = this.proc.pid
    if (pid && pid > 1) {
      try {
        process.kill(-pid, signal)
        return
      } catch {
        /* sin grupo propio */
      }
    }
    try {
      this.proc.kill(signal)
    } catch {
      /* ya murió */
    }
  }

  private hasExited(): boolean {
    return this.proc.exitCode !== null || this.proc.signalCode !== null
  }

  private waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.hasExited()) return Promise.resolve(true)
    return new Promise((resolve) => {
      let settled = false
      const finish = (value: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.proc.off("exit", onExit)
        resolve(value)
      }
      const onExit = () => finish(true)
      const timer = setTimeout(() => finish(false), timeoutMs)
      timer.unref?.()
      this.proc.once("exit", onExit)
    })
  }

  async terminate(): Promise<void> {
    this.closed = true
    if (this.hasExited()) return
    this.signalProcess("SIGTERM")
    if (await this.waitForExit(1000)) return
    this.signalProcess("SIGKILL")
    await this.waitForExit(1000)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.signalProcess("SIGTERM")
    const killer = setTimeout(() => this.signalProcess("SIGKILL"), 5000)
    killer.unref?.()
  }
}

/** Convierte el resultado MCP en texto para el tool de OpenCode. */
export function resultText(result: any): string {
  if (!result) return "(sin resultado)"
  if (typeof result === "string") return result
  const parts: string[] = []
  for (const item of result.content ?? []) {
    if (item?.type === "text" && typeof item.text === "string") parts.push(item.text)
    else if (item?.type === "resource" && item.resource?.text) parts.push(item.resource.text)
  }
  if (result.structuredContent != null) {
    parts.push(JSON.stringify(result.structuredContent, null, 2))
  }
  if (result.isError && parts.length === 0) parts.push("MCP devolvió un error")
  return parts.join("\n") || JSON.stringify(result)
}
