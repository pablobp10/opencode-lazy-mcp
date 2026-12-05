// Compatibilidad con MCP "de servidor": configs stdio/http/sse estilo Claude,
// remotos OAuth gestionados por el plugin y transporte SSE legacy.
// Uso: node --experimental-strip-types test/server-compat.test.mjs
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.dirname(here)
const stubDir = path.join(root, "node_modules", "@opencode", "plugin")
mkdirSync(stubDir, { recursive: true })
writeFileSync(
  path.join(stubDir, "package.json"),
  JSON.stringify({ name: "@opencode/plugin", version: "0.0.0-stub", type: "module", exports: "./index.js" }),
)
writeFileSync(path.join(stubDir, "index.js"), "export const Plugin = { define: (d) => d }\n")

const { normalizeServerConfig } = await import("../src/normalize.ts")
const { default: plugin } = await import("../src/index.ts")
const { runDoctor } = await import("../src/doctor.ts")
const { LegacySseMcpClient } = await import("../src/sse-client.ts")

const mockServer = path.join(here, "mock-mcp.cjs")

// 1) Normalización de formatos de configuración "de servidor".
{
  assert.deepEqual(
    normalizeServerConfig({ type: "stdio", command: "node", args: [mockServer], env: { A: "1" } }),
    { type: "local", command: ["node", mockServer], environment: { A: "1" } },
  )
  assert.deepEqual(
    normalizeServerConfig({ command: "node", args: [mockServer] }),
    { type: "local", command: ["node", mockServer] },
  )
  assert.deepEqual(
    normalizeServerConfig({ type: "http", url: "http://example.test/mcp", headers: { X: "1" } }),
    { type: "remote", url: "http://example.test/mcp", headers: { X: "1" } },
  )
  assert.deepEqual(normalizeServerConfig({ type: "sse", url: "http://example.test/sse" }), {
    type: "remote",
    url: "http://example.test/sse",
    transport: "sse",
  })
  assert.equal(normalizeServerConfig({ type: "remote", url: "http://example.test/mcp" }).type, "remote")
  assert.equal(normalizeServerConfig({}), null)
  console.log("OK  normaliza stdio/http/sse y configs sin type")
}

const jsonRpc = (id, result) => ({ jsonrpc: "2.0", id, result })

// 2) El plugin gestiona un remoto OAuth: inyecta el token del auth store.
{
  const dir = mkdtempSync(path.join(tmpdir(), "lazy-mcp-server-compat-"))
  const dbPath = path.join(dir, "auth.db")
  const authDb = new DatabaseSync(dbPath)
  authDb.exec(`
    CREATE TABLE credential (
      id INTEGER PRIMARY KEY, integration_id TEXT, label TEXT, value TEXT,
      connector_id TEXT, method_id TEXT, active INTEGER,
      time_created INTEGER, time_updated INTEGER
    )
  `)
  authDb
    .prepare(
      `INSERT INTO credential
        (integration_id, label, value, connector_id, method_id, active, time_created, time_updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "mcp_oauth_plugin",
      "oauthplugin",
      JSON.stringify({
        type: "oauth",
        access: "plugin-oauth-token",
        expires: Date.now() + 3_600_000,
        metadata: { tokenType: "Bearer" },
      }),
      null,
      "mcp_oauth_plugin",
      1,
      Date.now(),
      Date.now(),
    )
  authDb.close()

  const seenAuthorization = []
  const httpServer = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    seenAuthorization.push(String(req.headers.authorization ?? ""))
    const raw = Buffer.concat(chunks).toString("utf8")
    if (!raw) {
      res.writeHead(202)
      res.end()
      return
    }
    const message = JSON.parse(raw)
    if (message.method === "notifications/initialized") {
      res.writeHead(202)
      res.end()
      return
    }
    const result =
      message.method === "initialize"
        ? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "oauth", version: "1" } }
        : { tools: [{ name: "remote_echo", description: "", inputSchema: { type: "object" } }] }
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify(jsonRpc(message.id, result)))
  })
  await new Promise((r) => httpServer.listen(0, "127.0.0.1", r))
  const url = `http://127.0.0.1:${httpServer.address().port}/mcp`

  const servers = new Map([
    ["oauthplugin", { type: "remote", url, oauth: { client_id: "x" } }],
  ])
  let mcpTransform
  const editor = () => ({
    list: () => [...servers.entries()],
    get: (name) => servers.get(name),
    update: (name, fn) => fn(servers.get(name)),
  })
  const registeredTools = []
  const ctx = {
    options: { sharedBroker: false, verify: "always", coldStartBatchSize: 2, readMcpServers: false },
    storage: { get: async () => undefined, set: async () => {} },
    mcp: {
      list: async () => ({ location: {}, data: [{ name: "oauthplugin", status: "connected" }] }),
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
        cb({ add: (tool) => registeredTools.push(tool) })
        return { dispose: async () => {} }
      },
    },
    command: { transform: async (cb) => { cb({ add: () => {} }); return { dispose: async () => {} } } },
    permission: { assert: async () => {} },
    session: { prompt: async () => {} },
  }

  const previousDb = process.env.OPENCODE_AUTH_DB
  process.env.OPENCODE_AUTH_DB = dbPath
  let cleanup
  try {
    cleanup = await plugin.setup(ctx)
  } finally {
    if (previousDb === undefined) delete process.env.OPENCODE_AUTH_DB
    else process.env.OPENCODE_AUTH_DB = previousDb
    httpServer.close()
  }
  assert.ok(seenAuthorization.includes("Bearer plugin-oauth-token"), "el remoto OAuth recibe el token del store")
  assert.equal(registeredTools.length, 1, "el plugin registra herramientas del remoto OAuth")
  assert.equal(registeredTools[0].options.namespace, "oauthplugin")
  assert.equal(servers.get("oauthplugin").disabled, true, "el remoto OAuth queda disable tras verificarlo")
  await cleanup()
  rmSync(dir, { recursive: true, force: true })
  console.log("OK  el plugin gestiona remotos OAuth con Authorization")
}

// 3) El doctor entiende configs estilo Claude Desktop (`mcpServers`).
{
  const dir = mkdtempSync(path.join(tmpdir(), "lazy-mcp-claude-config-"))
  const configPath = path.join(dir, "opencode.json")
  writeFileSync(
    configPath,
    JSON.stringify({
      plugins: [{ package: "opencode-lazy-mcp", options: { sharedBroker: false, verify: "always" } }],
      mcpServers: {
        claudeStdio: { type: "stdio", command: process.execPath, args: [mockServer] },
      },
    }),
  )
  const logs = []
  const original = console.log
  console.log = (...args) => logs.push(args.join(" "))
  let output
  try {
    await runDoctor(["--config", configPath, "--json"])
  } finally {
    console.log = original
  }
  output = JSON.parse(logs.join("\n"))
  const server = output.servers.find((entry) => entry.name === "claudeStdio")
  assert.ok(server, "el doctor detecta servidores en mcpServers")
  assert.equal(server.ok, true, server.error ?? "stdio de Claude falló")
  assert.deepEqual(server.tools, ["echo"])
  rmSync(dir, { recursive: true, force: true })
  console.log("OK  el doctor verifica mcpServers estilo Claude")
}

// 4) Transporte SSE legacy: endpoint por evento + respuestas por el stream.
{
  const streams = new Map()
  let next = 1
  const sseServer = createServer(async (req, res) => {
    if (req.method === "GET") {
      const sid = String(next++)
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      })
      res.write(`event: endpoint\ndata: /message?sid=${sid}\n\n`)
      streams.set(sid, res)
      req.on("close", () => streams.delete(sid))
      return
    }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const message = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    if (message.method === "notifications/initialized") {
      res.writeHead(202)
      res.end()
      return
    }
    const result =
      message.method === "initialize"
        ? { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "sse", version: "1" } }
        : { tools: [{ name: "sse_echo", description: "", inputSchema: { type: "object" } }] }
    const sid = new URL(req.url, "http://127.0.0.1").searchParams.get("sid")
    streams.get(sid)?.write(`data: ${JSON.stringify(jsonRpc(message.id, result))}\n\n`)
    res.writeHead(202)
    res.end()
  })
  await new Promise((r) => sseServer.listen(0, "127.0.0.1", r))
  const url = `http://127.0.0.1:${sseServer.address().port}/sse`
  const client = new LegacySseMcpClient({ type: "remote", url, transport: "sse" })
  await client.initialize()
  const tools = await client.listTools()
  assert.deepEqual(tools.map((tool) => tool.name), ["sse_echo"])
  client.close()
  sseServer.close()
  console.log("OK  cliente SSE legacy: initialize y tools/list")
}

// 5) El plugin expone herramientas de `mcpServers` que OpenCode no conoce.
{
  const dir = mkdtempSync(path.join(tmpdir(), "lazy-mcp-live-servers-"))
  const configPath = path.join(dir, "opencode.json")
  writeFileSync(
    configPath,
    JSON.stringify({
      plugins: [{ package: "opencode-lazy-mcp", options: { sharedBroker: false, verify: "always", readMcpServers: true } }],
      mcpServers: {
        fileServer: { type: "stdio", command: process.execPath, args: [mockServer] },
      },
    }),
  )
  const registeredTools = []
  let mcpTransform
  const editor = () => ({ list: () => [], get: () => undefined, update: () => {} })
  const ctx = {
    location: { directory: dir },
    options: { sharedBroker: false, verify: "always", readMcpServers: true, coldStartBatchSize: 2 },
    storage: { get: async () => undefined, set: async () => {} },
    mcp: {
      list: async () => ({ location: { directory: dir }, data: [] }),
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
        cb({ add: (tool) => registeredTools.push(tool) })
        return { dispose: async () => {} }
      },
    },
    command: { transform: async (cb) => { cb({ add: () => {} }); return { dispose: async () => {} } } },
    permission: { assert: async () => {} },
    session: { prompt: async () => {} },
  }
  const cleanup = await plugin.setup(ctx)
  assert.equal(registeredTools.length, 1, "el plugin registra tools del mcpServers del archivo")
  assert.equal(registeredTools[0].options.namespace, "fileServer")
  assert.equal(registeredTools[0].name, "echo")
  await cleanup()
  rmSync(dir, { recursive: true, force: true })
  console.log("OK  el plugin gestiona mcpServers del config en vivo")
}

// 6) Los cambios del archivo de config se reflejan sin reiniciar: el plugin
//    elimina el servidor quitado y registra el nuevo en el siguiente sync.
{
  const dir = mkdtempSync(path.join(tmpdir(), "lazy-mcp-file-sync-"))
  const configPath = path.join(dir, "opencode.json")
  const writeServers = (name) =>
    writeFileSync(
      configPath,
      JSON.stringify({
        plugins: [{ package: "opencode-lazy-mcp", options: { sharedBroker: false, verify: "always", readMcpServers: true } }],
        mcpServers: { [name]: { type: "stdio", command: process.execPath, args: [mockServer] } },
      }),
    )
  writeServers("serverA")
  const registeredTools = []
  let mcpTransform
  let toolTransform
  const editor = () => ({ list: () => [], get: () => undefined, update: () => {} })
  const toolEditor = () => ({ add: (tool) => registeredTools.push(tool) })
  const ctx = {
    location: { directory: dir },
    options: { sharedBroker: false, verify: "always", readMcpServers: true, coldStartBatchSize: 2 },
    storage: { get: async () => undefined, set: async () => {} },
    mcp: {
      list: async () => ({ location: { directory: dir }, data: [] }),
      transform: async (cb) => {
        mcpTransform = cb
        cb(editor())
        return { dispose: async () => {} }
      },
      reload: async () => mcpTransform?.(editor()),
    },
    tool: {
      list: async () => [],
      reload: async () => {
        registeredTools.length = 0
        toolTransform?.(toolEditor())
      },
      transform: async (cb) => {
        toolTransform = cb
        cb(toolEditor())
        return { dispose: async () => {} }
      },
    },
    command: { transform: async (cb) => { cb({ add: () => {} }); return { dispose: async () => {} } } },
    permission: { assert: async () => {} },
    session: { prompt: async () => {} },
  }
  const cleanup = await plugin.setup(ctx)
  assert.deepEqual(registeredTools.map((tool) => tool.options.namespace), ["serverA"], "arranca con serverA")
  await new Promise((resolve) => setTimeout(resolve, 5400))
  assert.deepEqual(
    registeredTools.map((tool) => tool.options.namespace),
    ["serverA"],
    "serverA sobrevive al sync aunque OpenCode no lo conozca",
  )
  writeServers("serverB")
  await new Promise((resolve) => setTimeout(resolve, 5400))
  assert.deepEqual(registeredTools.map((tool) => tool.options.namespace), ["serverB"], "el sync recoge serverB del archivo")
  await cleanup()
  rmSync(dir, { recursive: true, force: true })
  console.log("OK  sync en vivo de mcpServers desde el archivo de config")
}

console.log("TODO OK")
