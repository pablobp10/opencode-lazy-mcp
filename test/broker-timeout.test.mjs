// Verifica que el timeout del broker empieza cuando la operación arranca:
// una llamada en cola no hereda el reloj de otra y el timeout nombra la llamada lenta.
import assert from "node:assert/strict"
import http from "node:http"
import net from "node:net"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.dirname(here)
const mockSlow = path.join(here, "mock-slow.cjs")

const stubDir = path.join(root, "node_modules", "@opencode", "plugin")
mkdirSync(stubDir, { recursive: true })
writeFileSync(
  path.join(stubDir, "package.json"),
  JSON.stringify({ name: "@opencode/plugin", version: "0.0.0-stub", type: "module", exports: "./index.js" }),
)
writeFileSync(path.join(stubDir, "index.js"), "export const Plugin = { define: (d) => d }\n")

const dir = mkdtempSync(path.join(tmpdir(), "lazy-broker-timeout-"))
const previous = process.env.XDG_RUNTIME_DIR
process.env.XDG_RUNTIME_DIR = dir

const { BrokerMcpClient, ensureBroker, brokerSocketPath } = await import("../src/broker-client.ts")
const { MCP_TIMEOUT_CODE, StdioMcpClient, resultText } = await import("../src/mcp-client.ts")
const { default: plugin } = await import("../src/index.ts")

assert.equal(typeof MCP_TIMEOUT_CODE, "string")

const serverConfig = () => ({
  type: "local",
  command: [process.execPath, mockSlow],
  environment: {},
  cwd: undefined,
})

// Un broker viejo escuchando en el socket anterior no debe reutilizarse.
const legacySockets = new Set()
let legacyConnections = 0
const legacyServer = net.createServer((socket) => {
  legacyConnections += 1
  legacySockets.add(socket)
  socket.on("close", () => legacySockets.delete(socket))
  socket.on("error", () => {})
})
await new Promise((resolve, reject) => {
  legacyServer.once("error", reject)
  legacyServer.listen(path.join(dir, "broker.sock"), resolve)
})

try {
  await ensureBroker()
  assert.equal(legacyConnections, 0, "no debe conectarse al broker viejo")
  assert.equal(path.basename(brokerSocketPath()), "broker-v2.sock")
  const config = serverConfig()

  // 1) A tarda más que el timeout de B, pero B está en cola: el reloj de B
  //    no arranca hasta que A termina y B se ejecuta con éxito.
  const slowClient = new BrokerMcpClient("slow", config, 4, 16, 300_000, 2000)
  const queuedClient = new BrokerMcpClient("slow", config, 4, 16, 300_000, 250)
  await slowClient.initialize()
  await queuedClient.initialize()
  const slowPromise = slowClient.callTool("slow", { ms: 400, text: "a" })
  await new Promise((resolve) => setTimeout(resolve, 30))
  const queuedStarted = Date.now()
  const queuedResult = await queuedClient.callTool("echo", { text: "b" })
  const queuedElapsed = Date.now() - queuedStarted
  assert.equal(resultText(queuedResult), "ECO:b")
  assert.ok(queuedElapsed >= 300, `la llamada en cola esperó a la lenta (${queuedElapsed}ms)`)
  const slowResult = await slowPromise
  assert.equal(resultText(slowResult), "SLOW:a")
  slowClient.close()
  queuedClient.close()
  console.log("OK  la llamada en cola no hereda el timeout de la llamada lenta")

  // 1b) brokerTimeoutMs: 0 desactiva el timeout del broker.
  const noTimeoutClient = new BrokerMcpClient("slow", config, 4, 16, 300_000, 0)
  await noTimeoutClient.initialize()
  const noTimeoutResult = await noTimeoutClient.callTool("slow", { ms: 200, text: "zero" })
  assert.equal(resultText(noTimeoutResult), "SLOW:zero")
  noTimeoutClient.close()
  console.log("OK  brokerTimeoutMs:0 desactiva el timeout del broker")

  // 1c) El timer interno del cliente stdio no dispara cuando el broker controla
  //     el deadline mediante AbortSignal; sin signal conserva su límite.
  const direct = new StdioMcpClient(config, 80)
  await direct.initialize()
  const directResult = await direct.callTool(
    "slow",
    { ms: 150, text: "direct" },
    { signal: new AbortController().signal },
  )
  assert.equal(resultText(directResult), "SLOW:direct")
  direct.close()
  const capped = new StdioMcpClient(config, 80)
  await capped.initialize()
  let cappedError
  try {
    await capped.callTool("slow", { ms: 200, text: "cap" })
  } catch (error) {
    cappedError = error
  }
  assert.match(cappedError?.message ?? "", /MCP timeout: tools\/call/)
  capped.close()
  console.log("OK  el broker controla el deadline del cliente stdio")

  // 2) La llamada que sí corre más que su timeout falla con un error que la
  //    nombra, el proceso lento se mata (sin efectos tardíos) y la siguiente
  //    en cola arranca en un proceso nuevo y continúa.
  const marker = path.join(dir, "slow-marker")
  const timeoutClient = new BrokerMcpClient("slow", config, 4, 16, 300_000, 300)
  await timeoutClient.initialize()
  const timedPromise = timeoutClient.callTool("slow", { ms: 600, text: "c", marker })
  await new Promise((resolve) => setTimeout(resolve, 30))
  const nextPromise = timeoutClient.callTool("echo", { text: "d" })
  let timeoutError
  try {
    await timedPromise
  } catch (error) {
    timeoutError = error
  }
  assert.ok(timeoutError instanceof Error)
  assert.ok(
    timeoutError.message.includes("MCP slow/slow timed out after 300ms"),
    `mensaje inesperado: ${timeoutError.message}`,
  )
  assert.equal(timeoutError.code, MCP_TIMEOUT_CODE)
  const nextResult = await nextPromise
  assert.equal(resultText(nextResult), "ECO:d")
  assert.equal(timeoutClient.alive, true)
  timeoutClient.close()
  await new Promise((resolve) => setTimeout(resolve, 400))
  assert.equal(existsSync(marker), false, "la llamada lenta no debe seguir ejecutándose")
  console.log("OK  el timeout mata la llamada lenta y la siguiente en cola continúa")

  // 2b) El timeout termina cuando vuelve la operación MCP; la espera de 100 ms
  //     para notificaciones no convierte una llamada completada en timeout.
  const settleClient = new BrokerMcpClient("slow-settle", config, 4, 16, 300_000, 250)
  await settleClient.initialize()
  const settleResult = await settleClient.callTool("slow", { ms: 200, text: "settle" })
  assert.equal(resultText(settleResult), "SLOW:settle")
  settleClient.close()
  console.log("OK  el timeout no incluye la espera de notificaciones")

  // 3) En el plugin, el timeout de A cuenta como fallo de A pero B no se
  //    cierra ni cuenta para parkAfterFailures; la siguiente llamada funciona.
  const counterFile = path.join(dir, "plugin-slow-count.txt")
  const servers = new Map([
    [
      "plug",
      {
        type: "local",
        command: [process.execPath, mockSlow],
        environment: { SLOW_COUNTER_FILE: counterFile },
        cwd: undefined,
      },
    ],
  ])
  let mcpTransform
  const registeredTools = []
  const editor = () => ({
    list: () => [...servers.entries()],
    get: (name) => servers.get(name),
    update: (name, fn) => fn(servers.get(name)),
  })
  const ctx = {
    options: {
      sharedBroker: true,
      verify: "always",
      readMcpServers: false,
      brokerTimeoutMs: 300,
      parkAfterFailures: 1,
      maxRetries: 1,
      enforcePermissions: false,
    },
    storage: { get: async () => undefined, set: async () => {} },
    mcp: {
      list: async () => ({ location: {}, data: [] }),
      transform: async (cb) => {
        mcpTransform = cb
        cb(editor())
        return { dispose: async () => {} }
      },
      reload: async () => mcpTransform?.(editor()),
    },
    tool: {
      list: async () => [],
      reload: async () => {},
      transform: async (cb) => {
        cb({ add: (tool) => registeredTools.push(tool), namespace: () => {} })
        return { dispose: async () => {} }
      },
    },
    command: { transform: async (cb) => { cb({ add: () => {} }); return { dispose: async () => {} } } },
    permission: { assert: async () => {} },
    session: { prompt: async () => {} },
  }
  const cleanup = await plugin.setup(ctx)
  const slowTool = registeredTools.find((entry) => entry.name === "slow")
  const echoTool = registeredTools.find((entry) => entry.name === "echo")
  assert.ok(slowTool && echoTool)
  const toolContext = () => ({
    sessionID: "ses_test",
    agent: "build",
    messageID: "msg_test",
    id: "call_test",
  })
  const slowOutcome = slowTool.execute({ ms: 600, text: "e" }, toolContext()).then(
    () => null,
    (error) => error,
  )
  await new Promise((resolve) => setTimeout(resolve, 30))
  const echoResult = await echoTool.execute({ text: "f" }, toolContext())
  assert.equal(echoResult.content, "ECO:f")
  const slowError = await slowOutcome
  assert.ok(slowError instanceof Error, "la llamada lenta debe fallar")
  assert.match(slowError.message, /MCP plug\/slow timed out after 300ms/)
  assert.equal(readFileSync(counterFile, "utf8").length, 1, "el timeout no debe reintentar la llamada lenta")
  const echoAgain = await echoTool.execute({ text: "g" }, toolContext())
  assert.equal(echoAgain.content, "ECO:g")
  await cleanup()
  console.log("OK  el plugin no reintenta ni aparca el servidor por una llamada en cola")

  // 4) El mismo timeout funciona sobre transporte HTTP: una llamada lenta se
  //    aborta al vencer y la siguiente en cola continúa. El efecto remoto
  //    puede seguir ocurriendo: el error lo declara como resultado desconocido.
  let httpSideEffect = false
  const httpServer = http.createServer((req, res) => {
    let body = ""
    req.on("data", (chunk) => (body += chunk))
    req.on("end", () => {
      const message = JSON.parse(body)
      const reply = (payload) => {
        if (res.destroyed) return
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...payload }))
      }
      if (message.method === "initialize") {
        res.setHeader("mcp-session-id", "http-test")
        reply({
          result: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            serverInfo: { name: "http-slow", version: "1" },
          },
        })
      } else if (message.method === "notifications/initialized") {
        res.writeHead(202)
        res.end()
      } else if (message.method === "tools/list") {
        reply({
          result: {
            tools: [
              { name: "echo", description: "Eco", inputSchema: { type: "object" } },
              { name: "slow", description: "Lento", inputSchema: { type: "object" } },
            ],
          },
        })
      } else if (message.method === "tools/call" && message.params?.name === "slow") {
        const ms = Math.max(0, Number(message.params?.arguments?.ms ?? 0))
        setTimeout(() => {
          httpSideEffect = true
          reply({ result: { content: [{ type: "text", text: "SLOW:http" }] } })
        }, ms)
      } else if (message.method === "tools/call" && message.params?.name === "echo") {
        reply({ result: { content: [{ type: "text", text: "ECO:http" }] } })
      } else {
        reply({ error: { code: -32601, message: "not found" } })
      }
    })
  })
  await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve))
  try {
    const httpConfig = {
      type: "remote",
      url: `http://127.0.0.1:${httpServer.address().port}/mcp`,
    }
    const httpClient = new BrokerMcpClient("http-slow", httpConfig, 4, 16, 300_000, 150)
    await httpClient.initialize()
    const httpTimed = httpClient.callTool("slow", { ms: 250 }).then(
      () => null,
      (error) => error,
    )
    await new Promise((resolve) => setTimeout(resolve, 30))
    const httpNext = httpClient.callTool("echo", {})
    const httpError = await httpTimed
    assert.equal(httpError?.code, MCP_TIMEOUT_CODE)
    assert.match(
      httpError?.message ?? "",
      /MCP http-slow\/slow timed out after 150ms; remote operation may still be running/,
    )
    assert.equal(resultText(await httpNext), "ECO:http")
    assert.equal(httpClient.alive, true)
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.equal(httpSideEffect, true, "el servidor remoto puede seguir ejecutando tras el aborto")
    httpClient.close()
  } finally {
    httpServer.closeAllConnections?.()
    await new Promise((resolve) => httpServer.close(resolve))
  }
  console.log("OK  el timeout del broker también aplica sobre HTTP")
} finally {
  for (const socket of legacySockets) socket.destroy()
  await new Promise((resolve) => legacyServer.close(() => resolve()))
  const pidFile = brokerSocketPath() + ".pid"
  try {
    const pid = Number(readFileSync(pidFile, "utf8"))
    if (pid) process.kill(pid, "SIGTERM")
  } catch {
    /* broker ya detenido */
  }
  await new Promise((resolve) => setTimeout(resolve, 200))
  if (previous === undefined) delete process.env.XDG_RUNTIME_DIR
  else process.env.XDG_RUNTIME_DIR = previous
  rmSync(dir, { recursive: true, force: true })
}

console.log("BROKER TIMEOUT OK")
