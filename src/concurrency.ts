/**
 * Semáforo con cola FIFO y límite de espera.
 * Se usa para no saturar un MCP con demasiadas llamadas simultáneas.
 */
export class Semaphore {
  private active = 0
  private readonly queue: Array<{
    resolve: (release: () => void) => void
    reject: (error: Error) => void
  }> = []

  private maxConcurrency: number
  private maxQueue: number

  constructor(maxConcurrency: number, maxQueue: number) {
    this.maxConcurrency = maxConcurrency
    this.maxQueue = maxQueue
  }

  get activeCount(): number {
    return this.active
  }

  get queuedCount(): number {
    return this.queue.length
  }

  updateLimits(maxConcurrency: number, maxQueue: number): void {
    this.maxConcurrency = Math.max(1, Math.floor(maxConcurrency))
    this.maxQueue = Math.max(0, Math.floor(maxQueue))
    this.drain()
  }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) throw new Error("MCP cancelado")
    if (this.active < this.maxConcurrency) {
      this.active += 1
      return this.releaseOnce()
    }
    if (this.queue.length >= this.maxQueue) {
      throw new Error("MCP ocupado: cola llena")
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter = { resolve, reject }
      this.queue.push(waiter)
      const onAbort = () => {
        const index = this.queue.indexOf(waiter)
        if (index >= 0) this.queue.splice(index, 1)
        reject(new Error("MCP cancelado"))
      }
      signal?.addEventListener("abort", onAbort, { once: true })
      waiter.resolve = (release) => {
        signal?.removeEventListener("abort", onAbort)
        resolve(release)
      }
      waiter.reject = (error) => {
        signal?.removeEventListener("abort", onAbort)
        reject(error)
      }
    })
  }

  private releaseOnce(): () => void {
    let released = false
    return () => {
      if (released) return
      released = true
      this.active = Math.max(0, this.active - 1)
      this.drain()
    }
  }

  private drain(): void {
    while (this.active < this.maxConcurrency && this.queue.length > 0) {
      const waiter = this.queue.shift()!
      this.active += 1
      waiter.resolve(this.releaseOnce())
    }
  }
}

/**
 * Envuelve un cliente MCP para aplicar un límite de concurrencia.
 */
import type { McpCallOptions, McpClient } from "./mcp-client.ts"

export class LimitedMcpClient implements McpClient {
  private readonly client: McpClient
  private readonly semaphore: Semaphore
  private _toolsChanged = false

  constructor(client: McpClient, maxConcurrency: number, maxQueue: number) {
    this.client = client
    this.semaphore = new Semaphore(maxConcurrency, maxQueue)
  }

  get alive(): boolean {
    return this.client.alive
  }

  get toolsChanged(): boolean {
    return this._toolsChanged || this.client.toolsChanged
  }

  set toolsChanged(value: boolean) {
    this._toolsChanged = value
    this.client.toolsChanged = value
  }

  async initialize(options?: McpCallOptions): Promise<void> {
    const release = await this.semaphore.acquire()
    try {
      await this.client.initialize(options)
    } finally {
      release()
    }
  }

  async listTools(options?: McpCallOptions): Promise<any[]> {
    const release = await this.semaphore.acquire()
    try {
      const tools = await this.client.listTools(options)
      this._toolsChanged = this.client.toolsChanged
      return tools
    } finally {
      release()
    }
  }

  async callTool(name: string, args: unknown, options?: McpCallOptions): Promise<any> {
    const release = await this.semaphore.acquire()
    try {
      const result = await this.client.callTool(name, args, options)
      this._toolsChanged = this.client.toolsChanged
      return result
    } finally {
      release()
    }
  }

  consumeToolsChanged(): boolean {
    const changed = this._toolsChanged || this.client.consumeToolsChanged()
    this._toolsChanged = false
    return changed
  }

  close(): void {
    this.client.close()
  }
}
