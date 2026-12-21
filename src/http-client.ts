import type { McpCallOptions, McpClient, RemoteServerConfig } from "./mcp-client.ts"

type JsonRpc = {
  jsonrpc?: string
  id?: number
  method?: string
  result?: any
  error?: any
}

/**
 * Cliente MCP mínimo sobre Streamable HTTP (JSON-RPC). Soporta respuestas
 * `application/json` y `text/event-stream`, y conserva `mcp-session-id`.
 * No hay proceso que cerrar: `close()` es un no-op.
 */
export class HttpMcpClient implements McpClient {
  private nextId = 1
  private sessionId: string | null = null
  private failure: Error | null = null
  private readonly headers: Record<string, string>
  toolsChanged = false

  private readonly config: RemoteServerConfig

  constructor(config: RemoteServerConfig) {
    this.config = config
    this.headers = {}
    for (const [key, value] of Object.entries(config.headers ?? {})) {
      this.headers[key] = value.replace(/\{env:([^}]+)\}/g, (_m, name: string) => {
        return process.env[name] ?? ""
      })
    }
  }

  get alive(): boolean {
    return this.failure === null
  }

  private async request(
    payload: Record<string, unknown>,
    notification = false,
    options?: McpCallOptions,
  ): Promise<any> {
    if (this.failure) throw this.failure
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-11-25",
      ...this.headers,
    }
    if (this.sessionId) headers["mcp-session-id"] = this.sessionId
    const signal = options?.signal
    try {
      const response = await fetch(this.config.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", ...payload }),
        signal,
      })
      const sid = response.headers.get("mcp-session-id")
      if (sid) this.sessionId = sid
      if (!response.ok && response.status !== 202) {
        throw new Error(`MCP HTTP ${response.status}: ${await response.text()}`)
      }
      // 202 es respuesta estándar a notificaciones; puede no traer body.
      const text = await response.text()
      if (!text.trim()) return undefined
      const message = this.parse(text)
      if (!message) return undefined
      if (message.method === "notifications/tools/list_changed") this.toolsChanged = true
      if (message.error) throw new Error(JSON.stringify(message.error))
      return message.result
    } catch (error) {
      if (!signal?.aborted) this.failure = error as Error
      throw error
    }
  }

  private parse(text: string): JsonRpc | null {
    const trimmed = text.trim()
    if (trimmed.startsWith("{")) {
      try {
        return JSON.parse(trimmed)
      } catch {
        return null
      }
    }
    // Event Stream: el último evento `data:` con un JSON-RPC completo.
    let found: JsonRpc | null = null
    for (const line of trimmed.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue
      try {
        const parsed = JSON.parse(line.slice(5).trim())
        if (parsed && typeof parsed === "object") found = parsed
      } catch {
        /* ignora eventos no-JSON */
      }
    }
    return found
  }

  async initialize(options?: McpCallOptions): Promise<void> {
    const result = await this.request(
      {
        id: this.nextId++,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "opencode-lazy-mcp", version: "0.1.6" },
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
    /* sin proceso hijo */
  }
}
