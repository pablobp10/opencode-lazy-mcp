import type { McpClient, RemoteServerConfig } from "./mcp-client.ts"
import {
  ELICITATION_CAPABILITY,
  elicit,
  type ElicitationHandler,
} from "./elicitation.ts"

type Pending = {
  resolve: (value: any) => void
  reject: (error: Error) => void
  method: string
  timer: ReturnType<typeof setTimeout> | null
}

/**
 * Cliente para el transporte SSE legacy de MCP: el servidor abre un stream
 * `text/event-stream`, anuncia la URL de mensajes con el evento `endpoint` y
 * devuelve las respuestas JSON-RPC por ese mismo stream.
 */
export class LegacySseMcpClient implements McpClient {
  private nextId = 1
  private controller: AbortController | null = null
  private endpoint: string | null = null
  private resolveEndpoint!: (url: string) => void
  private readonly endpointPromise: Promise<string>
  private readonly pending = new Map<number, Pending>()
  private readonly elicitationHandlers: ElicitationHandler[] = []
  private activeElicitations = 0
  private callQueue: Promise<void> = Promise.resolve()
  private readonly headers: Record<string, string>
  private failure: Error | null = null
  toolsChanged = false

  private readonly config: RemoteServerConfig

  constructor(config: RemoteServerConfig) {
    this.config = config
    this.headers = {}
    for (const [key, value] of Object.entries(config.headers ?? {})) {
      this.headers[key] = value.replace(/\{env:([^}]+)\}/g, (_m, name: string) => process.env[name] ?? "")
    }
    this.endpointPromise = new Promise<string>((resolve) => {
      this.resolveEndpoint = resolve
    })
  }

  get alive(): boolean {
    return this.failure === null && this.controller !== null
  }

  private fail(error: Error): void {
    this.failure = error
    for (const entry of this.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.pending.clear()
  }

  private async readStream(body: ReadableStream<Uint8Array>): Promise<void> {
    const reader = body.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    let event = ""
    let data = ""
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) return
        buffer += decoder.decode(value, { stream: true })
        let cut: number
        while ((cut = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, cut).replace(/\r$/, "")
          buffer = buffer.slice(cut + 1)
          if (!line) {
            if (event === "endpoint" && data) {
              this.endpoint = new URL(data.trim(), this.config.url).toString()
              this.resolveEndpoint(this.endpoint)
            } else if (data) {
              this.dispatch(JSON.parse(data))
            }
            event = ""
            data = ""
            continue
          }
          if (line.startsWith("event:")) event = line.slice(6).trim()
          else if (line.startsWith("data:")) data += line.slice(5).trim()
        }
      }
    } catch (error) {
      this.fail(error as Error)
    }
  }

  private dispatch(message: any): void {
    if (message?.method === "notifications/tools/list_changed") {
      this.toolsChanged = true
      return
    }
    if (typeof message?.method === "string" && message.id != null) {
      void this.handleServerRequest(message).catch(() => {})
      return
    }
    const entry = message?.id != null ? this.pending.get(Number(message.id)) : undefined
    if (!entry) return
    this.pending.delete(Number(message.id))
    if (entry.timer) clearTimeout(entry.timer)
    if (message.error) entry.reject(new Error(JSON.stringify(message.error)))
    else entry.resolve(message.result)
  }

  private pauseTimers(): void {
    for (const entry of this.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer)
      entry.timer = null
    }
  }

  private resumeTimers(): void {
    if (this.activeElicitations > 0) return
    for (const [id, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer)
      entry.timer = setTimeout(() => {
        this.pending.delete(id)
        entry.reject(new Error(`MCP SSE timeout: ${entry.method}`))
      }, 60_000)
      entry.timer.unref?.()
    }
  }

  private async handleServerRequest(message: any): Promise<void> {
    if (message.method !== "elicitation/create") {
      await this.respond({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32601, message: `método no soportado: ${message.method}` },
      })
      return
    }
    this.activeElicitations += 1
    this.pauseTimers()
    let result
    try {
      const handler = this.elicitationHandlers[this.elicitationHandlers.length - 1]
      result = await elicit(handler, message.params)
    } finally {
      this.activeElicitations -= 1
      this.resumeTimers()
    }
    await this.respond({ jsonrpc: "2.0", id: message.id, result })
  }

  private async respond(payload: Record<string, unknown>): Promise<void> {
    const endpoint = await this.connect()
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", ...this.headers },
      body: JSON.stringify(payload),
    })
    if (!response.ok && response.status !== 202) {
      throw new Error(`MCP SSE POST ${response.status}: ${await response.text()}`)
    }
    await response.text()
  }

  private async connect(): Promise<string> {
    if (this.endpoint) return this.endpoint
    if (this.failure) throw this.failure
    if (!this.controller) {
      this.controller = new AbortController()
      try {
        const response = await fetch(this.config.url, {
          headers: { accept: "text/event-stream", ...this.headers },
          signal: this.controller.signal,
        })
        if (!response.ok || !response.body) throw new Error(`MCP SSE ${response.status}`)
        void this.readStream(response.body)
      } catch (error) {
        this.fail(error as Error)
      }
    }
    return this.endpointPromise
  }

  private async request(payload: Record<string, unknown>, notification = false): Promise<any> {
    if (this.failure) throw this.failure
    const endpoint = await this.connect()
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", ...this.headers },
      body: JSON.stringify({ jsonrpc: "2.0", ...payload }),
    })
    if (!response.ok && response.status !== 202) {
      throw new Error(`MCP SSE POST ${response.status}: ${await response.text()}`)
    }
    if (notification) return undefined
    const id = Number(payload.id)
    const method = String(payload.method ?? "request")
    return new Promise<any>((resolve, reject) => {
      const entry: Pending = { resolve, reject, method, timer: null }
      if (this.activeElicitations === 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id)
          reject(new Error(`MCP SSE timeout: ${method}`))
        }, 60_000)
        entry.timer.unref?.()
      }
      this.pending.set(id, entry)
    })
  }

  private async withCallLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.callQueue
    let release!: () => void
    this.callQueue = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    try {
      return await fn()
    } finally {
      release()
    }
  }

  async initialize(): Promise<void> {
    const result = await this.request({
      id: this.nextId++,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: { ...ELICITATION_CAPABILITY },
        clientInfo: { name: "opencode-lazy-mcp", version: "0.1.17" },
      },
    })
    if (!result) throw new Error("initialize no devolvió resultado")
    await this.request({ method: "notifications/initialized", params: {} }, true)
  }

  async listTools(): Promise<any[]> {
    return this.withCallLock(async () => {
      const result = await this.request({ id: this.nextId++, method: "tools/list", params: {} })
      return Array.isArray(result?.tools) ? result.tools : []
    })
  }

  async callTool(name: string, args: unknown, onElicitation?: ElicitationHandler): Promise<any> {
    return this.withCallLock(async () => {
      if (onElicitation) this.elicitationHandlers.push(onElicitation)
      try {
        return await this.request({
          id: this.nextId++,
          method: "tools/call",
          params: { name, arguments: args ?? {} },
        })
      } finally {
        if (onElicitation) {
          const index = this.elicitationHandlers.lastIndexOf(onElicitation)
          if (index >= 0) this.elicitationHandlers.splice(index, 1)
        }
      }
    })
  }

  consumeToolsChanged(): boolean {
    const changed = this.toolsChanged
    this.toolsChanged = false
    return changed
  }

  close(): void {
    this.controller?.abort()
    this.controller = null
    this.endpoint = null
    this.fail(new Error("cliente SSE cerrado"))
  }
}
