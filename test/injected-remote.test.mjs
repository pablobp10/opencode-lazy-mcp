// Un MCP remoto inyectado por otro plugin debe quedar desactivado cuando lazy-mcp lo ve.
// Uso: node --experimental-strip-types test/injected-remote.test.mjs
import { mkdirSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"
import { createServer } from "node:http"

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.dirname(here)
const stubDir = path.join(root, "node_modules", "@opencode", "plugin")
mkdirSync(stubDir, { recursive: true })
writeFileSync(
  path.join(stubDir, "package.json"),
  JSON.stringify({ name: "@opencode/plugin", version: "0.0.0-stub", type: "module", exports: "./index.js" }),
)
writeFileSync(path.join(stubDir, "index.js"), "export const Plugin = { define: (d) => d }\n")

const { default: plugin } = await import("../src/index.ts")

import assert from "node:assert/strict"
const ok = (cond, message) => {
  assert.ok(cond, message)
  console.log("OK  " + message)
}

const jsonRpc = (id, result) => ({ jsonrpc: "2.0", id, result })
const httpServer = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const raw = Buffer.concat(chunks).toString("utf8")
  if (!raw) { res.writeHead(202); res.end(); return }
  const message = JSON.parse(raw)
  if (message.method === "notifications/initialized") { res.writeHead(202); res.end(); return }
  const result = message.method === "initialize"
    ? { protocolVersion: "2025-11-25", capabilities: {}, serverInfo: { name: "r", version: "1" } }
    : { tools: [{ name: "search", description: "", inputSchema: { type: "object" } }] }
  res.writeHead(200, { "content-type": "application/json" })
  res.end(JSON.stringify(jsonRpc(message.id, result)))
})
await new Promise((r) => httpServer.listen(0, "127.0.0.1", r))
const url = `http://127.0.0.1:${httpServer.address().port}/mcp`

const servers = new Map()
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
    list: async () => ({ location: {}, data: [...servers.entries()].map(([name, config]) => ({ name, status: config.disabled === true ? "disabled" : "connected" })) }),
    transform: async (cb) => { mcpTransform = cb; cb(editor()); return { dispose: async () => {} } },
    reload: async () => mcpTransform?.(editor()),
  },
  tool: {
    list: async () => [],
    reload: async () => { /* noop */ },
    transform: async (cb) => { cb({ add: (tool) => registeredTools.push(tool) }); return { dispose: async () => {} } },
  },
  command: { transform: async (cb) => { cb({ add: () => {} }); return { dispose: async () => {} } } },
  permission: { assert: async () => {} },
  session: { prompt: async () => {} },
}

const cleanup = await plugin.setup(ctx)

// Otro plugin inyecta un MCP remoto después del arranque.
servers.set("gh_grep", { type: "remote", url, oauth: false })
// Simula el siguiente ciclo de sync.
await new Promise((r) => setTimeout(r, 5400))

assert.equal(servers.get("gh_grep").disabled, true, "gh_grep remoto inyectado queda disabled")
assert.equal(registeredTools.some((t) => t.options?.namespace === "gh_grep"), true, "gh_grep queda registrado como proxy lazy")

// Si otro plugin lo vuelve a habilitar, el siguiente sync lo apaga otra vez.
servers.get("gh_grep").disabled = false
await new Promise((r) => setTimeout(r, 5400))
assert.equal(servers.get("gh_grep").disabled, true, "gh_grep re-habilitado vuelve a disabled")

await cleanup()
httpServer.close()
console.log("TODO OK")
