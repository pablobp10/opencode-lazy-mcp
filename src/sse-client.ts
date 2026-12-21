import type { McpCallOptions, McpClient, RemoteServerConfig } from "./mcp-client.ts"

type Pending = { resolve: (value: any) => void; reject: (error: Error) => void; cleanup: () => void }

const awaitAbortable = async <T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> => {
  if (!signal) return promise
  if (signal.aborted) throw new Error("MCP operation aborted")
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("MCP operation aborted"))
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      },
    )
  })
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
  private readonly timeoutMs: number
  private readonly headers: Record<string, string>
  private failure: Error | null = null
  toolsChanged = false

  private readonly config: RemoteServerConfig

  constructor(config: RemoteServerConfig, timeoutMs = 60_000) {
    this.config = config
    this.timeoutMs = Math.max(0, timeoutMs)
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
    for (const entry of this.pending.values()) entry.reject(error)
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
    const entry = message?.id != null ? this.pending.get(Number(message.id)) : undefined
    if (!entry) return
    this.pending.delete(Number(message.id))
    if (message.error) entry.reject(new Error(JSON.stringify(message.error)))
    else entry.resolve(message.result)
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
    if (this.failure) throw this.failure
    return this.endpointPromise
  }

  private async request(
    payload: Record<string, unknown>,
    notification = false,
    options?: McpCallOptions,
  ): Promise<any> {
    if (this.failure) throw this.failure
    const signal = options?.signal
    if (signal?.aborted) throw new Error("MCP operation aborted")
    const endpoint = await awaitAbortable(this.connect(), signal)
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", ...this.headers },
      body: JSON.stringify({ jsonrpc: "2.0", ...payload }),
      signal,
    })
    if (!response.ok && response.status !== 202) {
      throw new Error(`MCP SSE POST ${response.status}: ${await response.text()}`)
    }
    if (notification) return undefined
    const id = Number(payload.id)
    return new Promise<any>((resolve, reject) => {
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
      const entry: Pending = {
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
          reject(new Error(`MCP SSE timeout: ${payload.method ?? "request"}`))
        }, this.timeoutMs)
        timer.unref?.()
      }
      this.pending.set(id, entry)
      signal?.addEventListener?.("abort", onAbort, { once: true })
      if (signal?.aborted) onAbort()
    })
  }

  async initialize(options?: McpCallOptions): Promise<void> {
    const result = await this.request(
      {
        id: this.nextId++,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "opencode-lazy-mcp", version: "0.1.17" },
        },
      },
      false,
      options,
    )
    if (!result) throw new Error("initialize no devolvió resultado")
    await this.request({ method: "notifications/initialized", params: {} }, true, options)
  }

  async listTools(options?: McpCallOptions): Promise<any[]> {
    const result = await this.request(
      { id: this.nextId++, method: "tools/list", params: {} },
      false,
      options,
    )
    return Array.isArray(result?.tools) ? result.tools : []
  }

  async callTool(name: string, args: unknown, options?: McpCallOptions): Promise<any> {
    return this.request(
      {
        id: this.nextId++,
        method: "tools/call",
        params: { name, arguments: args ?? {} },
      },
      false,
      options,
    )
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
