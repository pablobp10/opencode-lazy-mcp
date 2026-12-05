// Prueba determinista del plugin con un ctx simulado y un MCP stdio real.
// Uso: node --experimental-strip-types test/plugin.test.mjs
import { mkdirSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import path from "node:path"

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

const mockServer = path.join(here, "mock-mcp.cjs")
const stored = new Map()
// Entradas huérfanas de una sesión anterior: gh_grep NO está en la config
// (lo inyecta oh-my-opencode-slim) y no debe quedar en catálogo/health.
stored.set("catalog", {
  gh_grep: {
    config: { type: "remote", url: "https://mcp.grep.app" },
    tools: [{ name: "orphan", description: "", inputSchema: {} }],
  },
})
stored.set("health", {
  at: Date.now(),
  results: { gh_grep: { ok: false, hash: "orphan" } },
})
const servers = new Map([
  ["stub", { type: "local", command: [process.execPath, mockServer], environment: {}, cwd: undefined }],
  ["bad", { type: "local", command: ["/no/existe/mcp-server"], environment: {}, cwd: undefined }],
])
let mcpTransform
let toolTransform
const registeredTools = []
const registeredCommands = []
const permissionChecks = []

const editor = () => ({
  list: () => [...servers.entries()],
  get: (name) => servers.get(name),
  update: (name, fn) => fn(servers.get(name)),
})

const ctx = {
  options: { sharedBroker: false, verify: "always", statusCommand: true, readMcpServers: false },
  storage: {
    get: async (key) => stored.get(key),
    set: async (key, value) => stored.set(key, value),
  },
  mcp: {
    list: async () => ({ location: {}, data: [] }),
    transform: async (cb) => {
      mcpTransform = cb
      cb(editor())
      return { dispose: async () => {} }
    },
    reload: async () => {
      if (!mcpTransform) return
      mcpTransform(editor())
    },
  },
  tool: {
    list: async () => [],
    reload: async () => {},
    transform: async (cb) => {
      toolTransform = cb
      cb({
        add: (tool) => registeredTools.push(tool),
        namespace: () => {},
      })
      return { dispose: async () => {} }
    },
  },
  command: {
    transform: async (cb) => {
      cb({ add: (command) => registeredCommands.push(command) })
      return { dispose: async () => {} }
    },
  },
  permission: {
    assert: async (input) => {
      permissionChecks.push(input)
    },
  },
  session: {
    prompt: async () => {},
  },
}

const cleanup = await plugin.setup(ctx)

const assert = (cond, message) => {
  if (!cond) throw new Error("FAIL: " + message)
  console.log("OK  " + message)
}

const catalogAfter = stored.get("catalog") ?? {}
const healthAfter = stored.get("health")?.results ?? {}
assert(!("gh_grep" in catalogAfter), "catálogo descarta MCPs huérfanos ausentes en config")
assert(!("gh_grep" in healthAfter), "health descarta MCPs huérfanos ausentes en config")
assert(servers.get("stub").disabled === true, "servidor sano queda disabled tras setup")
assert(servers.get("bad").disabled !== true, "servidor que falla NO se desactiva")
assert(registeredTools.length === 1, "registra herramientas solo del servidor sano")
const tool = registeredTools[0]
assert(tool.name === "echo", "nombre de herramienta: echo")
assert(tool.options.namespace === "stub", "namespace real: stub")
const toolContext = {
  sessionID: "ses_test",
  agent: "build",
  messageID: "msg_test",
  id: "call_test",
  signal: new AbortController().signal,
}
const result = await tool.execute({ text: "hola" }, toolContext)
assert(result.content === "ECO:hola", "tools/call devuelve el resultado real")
assert(permissionChecks.length === 1, "permission.assert se ejecuta antes de la herramienta")
assert(permissionChecks[0].action === "stub_echo", "la acción de permiso es <servidor>_<tool>")
assert(permissionChecks[0].resources[0] === "*", "el recurso de permiso es *")
assert(permissionChecks[0].save[0] === "*", "Allow always guarda *")
assert(registeredCommands.length === 1, "registra el comando /lazy-mcp-status")
await registeredCommands[0].execute({ sessionID: "ses_test", delivery: "steer" })
assert(true, "el comando de estado genera el informe")

// P1-6: la notificación tools/list_changed se consume una sola vez.
const { StdioMcpClient } = await import("../src/mcp-client.ts")
const probe = new StdioMcpClient({ type: "local", command: [process.execPath, mockServer] })
await probe.initialize()
await probe.listTools()
await probe.callTool("echo", { text: "x" })
await new Promise((resolve) => setTimeout(resolve, 100))
assert(probe.consumeToolsChanged() === true, "consume la notificación tools/list_changed")
assert(probe.consumeToolsChanged() === false, "la notificación se consume solo una vez")
probe.close()

// P0-1: un proceso que muere queda marcado como no vivo y falla al instante.
const exitClient = new StdioMcpClient({
  type: "local",
  command: [process.execPath, path.join(here, "mock-exit.cjs")],
})
await exitClient.initialize()
await new Promise((resolve) => setTimeout(resolve, 100))
assert(exitClient.alive === false, "proceso muerto se marca como no vivo")
let diedFast = false
try {
  await exitClient.listTools()
} catch {
  diedFast = true
}
assert(diedFast === true, "llamada sobre cliente muerto falla de inmediato")
exitClient.close()

await cleanup()
console.log("TODO OK")
