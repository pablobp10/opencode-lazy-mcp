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
const servers = new Map([
  ["stub", { type: "local", command: [process.execPath, mockServer], environment: {}, cwd: undefined }],
  ["bad", { type: "local", command: ["/no/existe/mcp-server"], environment: {}, cwd: undefined }],
])
let mcpTransform
let toolTransform
const registeredTools = []

const editor = () => ({
  list: () => [...servers.entries()],
  get: (name) => servers.get(name),
  update: (name, fn) => fn(servers.get(name)),
})

const ctx = {
  options: {},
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
    transform: async (cb) => {
      toolTransform = cb
      cb({
        add: (tool) => registeredTools.push(tool),
        namespace: () => {},
      })
      return { dispose: async () => {} }
    },
  },
}

const cleanup = await plugin.setup(ctx)

const assert = (cond, message) => {
  if (!cond) throw new Error("FAIL: " + message)
  console.log("OK  " + message)
}

assert(servers.get("stub").disabled === true, "servidor sano queda disabled tras setup")
assert(servers.get("bad").disabled === undefined, "servidor que falla NO se desactiva")
assert(registeredTools.length === 1, "registra herramientas solo del servidor sano")
const tool = registeredTools[0]
assert(tool.name === "echo", "nombre de herramienta: echo")
assert(tool.options.namespace === "stub", "namespace real: stub")
const result = await tool.execute({ text: "hola" })
assert(result.content === "ECO:hola", "tools/call devuelve el resultado real")
await cleanup()
console.log("TODO OK")
