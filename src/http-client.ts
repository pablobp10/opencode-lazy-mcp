import type { McpClient, RemoteServerConfig } from "./mcp-client.ts"
import {
  ELICITATION_CAPABILITY,
  elicit,
  type ElicitationHandler,
} from "./elicitation.ts"

type JsonRpc = {
  jsonrpc?: string
  id?: number
  method?: string
  result?: any
  error?: any
  params?: any
}

/** Fallo al enviar la respuesta de elicitación: no invalida la sesión HTTP. */
class ElicitationAnswerError extends Error {}

/**
 * Cliente MCP mínimo sobre Streamable HTTP (JSON-RPC). Soporta respuestas
 * `application/json` y `text/event-stream`, conserva `mcp-session-id` y atiende
 * solicitudes del servidor (`elicitation/create`) durante el stream de respuesta.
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

  private requestHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-11-25",
      ...this.headers,
    }
    if (this.sessionId) headers["mcp-session-id"] = this.sessionId
    return headers
  }

  private async request(
    payload: Record<string, unknown>,
    notification = false,
    onElicitation?: ElicitationHandler,
  ): Promise<any> {
    if (this.failure) throw this.failure
    const headers = this.requestHeaders()
    try {
      const response = await fetch(this.config.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", ...payload }),
      })
      const sid = response.headers.get("mcp-session-id")
      if (sid) this.sessionId = sid
      if (!response.ok && response.status !== 202) {
        throw new Error(`MCP HTTP ${response.status}: ${await response.text()}`)
      }
      if (notification) {
        await response.text()
        return undefined
      }
      const contentType = response.headers.get("content-type") ?? ""
      if (contentType.includes("text/event-stream") && response.body) {
        return await this.readStream(response.body, Number(payload.id), headers, onElicitation)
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
      if (!(error instanceof ElicitationAnswerError)) this.failure = error as Error
      throw error
    }
  }

  private async readStream(
    body: ReadableStream<Uint8Array>,
    requestId: number,
    headers: Record<string, string>,
    onElicitation?: ElicitationHandler,
  ): Promise<any> {
    const reader = body.getReader()
    const decoder = new TextDecoder()
    let buffer = ""
    let data = ""
    let result: any
    let settled = false
    const handle = async (message: JsonRpc): Promise<boolean> => {
      if (message.method === "notifications/tools/list_changed") {
        this.toolsChanged = true
        return false
      }
      if (typeof message.method === "string" && message.id != null) {
        await this.answerServerRequest(message, headers, onElicitation)
        return false
      }
      if (message.id != null && Number(message.id) === requestId) {
        if (message.error) throw new Error(JSON.stringify(message.error))
        result = message.result
        return true
      }
      return false
    }
    try {
      while (!settled) {
        const chunk = await reader.read()
        if (chunk.done) break
        buffer += decoder.decode(chunk.value, { stream: true })
        let cut: number
        while ((cut = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, cut).replace(/\r$/, "")
          buffer = buffer.slice(cut + 1)
          if (!line) {
            if (data) {
              let message: JsonRpc | null = null
              try {
                message = JSON.parse(data)
              } catch {
                message = null
              }
              data = ""
              if (message && (await handle(message))) {
                settled = true
                break
              }
            }
            continue
          }
          if (line.startsWith("data:")) data += line.slice(5).trim()
        }
      }
    } finally {
      try {
        await reader.cancel()
      } catch {
        /* stream ya cerrado */
      }
    }
    return result
  }

  private async answerServerRequest(
    message: JsonRpc,
    headers: Record<string, string>,
    onElicitation?: ElicitationHandler,
  ): Promise<void> {
    const payload =
      message.method === "elicitation/create"
        ? { jsonrpc: "2.0", id: message.id, result: await elicit(onElicitation, message.params) }
        : {
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32601, message: `método no soportado: ${message.method}` },
          }
    let response: Response
    try {
      response = await fetch(this.config.url, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      })
    } catch (error) {
      throw new ElicitationAnswerError(error instanceof Error ? error.message : String(error))
    }
    const sid = response.headers.get("mcp-session-id")
    if (sid) this.sessionId = sid
    if (!response.ok && response.status !== 202) {
      throw new ElicitationAnswerError(`MCP HTTP ${response.status}: ${await response.text()}`)
    }
    try {
      await response.text()
    } catch (error) {
      throw new ElicitationAnswerError(error instanceof Error ? error.message : String(error))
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

  async initialize(): Promise<void> {
    const result = await this.request({
      id: this.nextId++,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: { ...ELICITATION_CAPABILITY },
        clientInfo: { name: "opencode-lazy-mcp", version: "0.1.6" },
      },
    })
    if (!result) throw new Error("initialize no devolvió resultado")
    await this.request({ method: "notifications/initialized", params: {} }, true)
  }

  async listTools(): Promise<any[]> {
    const result = await this.request({ id: this.nextId++, method: "tools/list", params: {} })
    return Array.isArray(result?.tools) ? result.tools : []
  }

  async callTool(name: string, args: unknown, onElicitation?: ElicitationHandler): Promise<any> {
    return this.request(
      {
        id: this.nextId++,
        method: "tools/call",
        params: { name, arguments: args ?? {} },
      },
      false,
      onElicitation,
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
