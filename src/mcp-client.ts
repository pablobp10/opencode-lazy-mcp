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

/** Interfaz común para clientes stdio y HTTP. */
export interface McpClient {
  readonly alive: boolean
  toolsChanged: boolean
  initialize(): Promise<void>
  listTools(): Promise<any[]>
  callTool(name: string, args: unknown): Promise<any>
  consumeToolsChanged(): boolean
  close(): void
}

type Pending = {
  resolve: (value: any) => void
  reject: (error: Error) => void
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

  constructor(config: LocalServerConfig) {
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

  private send(method: string, params: unknown, notification = false): Promise<any> {
    if (this.closed) return Promise.reject(new Error("MCP client cerrado"))
    if (this.failure) return Promise.reject(this.failure)
    const id = notification ? undefined : this.nextId++
    const payload: Record<string, unknown> = { jsonrpc: "2.0", method, params }
    if (id !== undefined) payload.id = id
    this.proc.stdin?.write(JSON.stringify(payload) + "\n")
    if (id === undefined) return Promise.resolve(undefined)
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`MCP timeout: ${method}`))
      }, 60_000)
      timer.unref?.()
    })
  }

  async initialize(): Promise<void> {
    await this.send("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "opencode-lazy-mcp", version: "0.1.0" },
    })
    await this.send("notifications/initialized", {}, true)
  }

  async listTools(): Promise<any[]> {
    const result = await this.send("tools/list", {})
    return Array.isArray(result?.tools) ? result.tools : []
  }

  async callTool(name: string, args: unknown): Promise<any> {
    return this.send("tools/call", { name, arguments: args ?? {} })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    const pid = this.proc.pid
    if (pid && pid > 1) {
      try {
        process.kill(-pid, "SIGTERM")
      } catch {
        try {
          this.proc.kill("SIGTERM")
        } catch {
          /* ya murió */
        }
      }
      const killer = setTimeout(() => {
        try {
          process.kill(-pid, "SIGKILL")
        } catch {
          try {
            this.proc.kill("SIGKILL")
          } catch {
            /* ya murió */
          }
        }
      }, 5000)
      killer.unref?.()
    } else {
      try {
        this.proc.kill("SIGTERM")
      } catch {
        /* ya murió */
      }
    }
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
