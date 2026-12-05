// Arranque en frío por lotes: comprueba que OpenCode nunca tiene más de N MCP
// conectados a la vez y que la ruta con caché es opcional (desactivada por defecto).
// Uso: node --experimental-strip-types test/cold-start.test.mjs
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

const assert = (cond, message) => {
  if (!cond) throw new Error("FAIL: " + message)
  console.log("OK  " + message)
}

const harness = ({ names, options, stored = new Map() }) => {
  const servers = new Map()
  const statuses = new Map()
  for (const name of names) {
    servers.set(name, {
      type: "local",
      command: name === "bad" ? ["/no/existe/mcp-server"] : [process.execPath, mockServer],
      environment: {},
    })
    statuses.set(name, name === "bad" ? "failed" : "connected")
  }
  const enabledAt = []
  const reloads = []
  const registeredTools = []
  let mcpTransform

  const editor = () => ({
    list: () =>
      [...servers.entries()].map(([name, config]) => {
        const { disabled, ...clean } = config
        return [name, clean]
      }),
    get: (name) => servers.get(name),
    update: (name, fn) => fn(servers.get(name)),
  })

  const ctx = {
    options,
    storage: {
      get: async (key) => stored.get(key),
      set: async (key, value) => stored.set(key, value),
    },
    mcp: {
      list: async () => ({
        location: {},
        data: [...servers.entries()].map(([name, config]) => ({
          name,
          status: config.disabled === true ? "disabled" : statuses.get(name),
        })),
      }),
      transform: async (cb) => {
        mcpTransform = cb
        cb(editor())
        return { dispose: async () => {} }
      },
      reload: async () => {
        if (mcpTransform) mcpTransform(editor())
        enabledAt.push([...servers.entries()].filter(([, c]) => c.disabled !== true).map(([n]) => n))
        reloads.push(Date.now())
      },
    },
    tool: {
      list: async () => [],
      reload: async () => {},
      transform: async (cb) => {
        cb({ add: (tool) => registeredTools.push(tool) })
        return { dispose: async () => {} }
      },
    },
    command: {
      transform: async (cb) => {
        cb({ add: () => {} })
        return { dispose: async () => {} }
      },
    },
    permission: { assert: async () => {} },
    session: { prompt: async () => {} },
  }
  return { ctx, servers, enabledAt, reloads, registeredTools, stored }
}

// 1) Arranque frío: los MCP se activan como máximo de 2 en 2, se comprueban y
//    los sanos se desactivan antes de pasar al siguiente lote.
{
  const h = harness({
    names: ["s1", "s2", "s3", "s4", "bad"],
    options: {
      sharedBroker: false,
      verify: "always",
      coldStartBatchSize: 2,
      coldStartBatchTimeoutMs: 2000,
      readMcpServers: false,
    },
  })
  const cleanup = await plugin.setup(h.ctx)
  const maxConcurrent = Math.max(0, ...h.enabledAt.map((names) => names.length))
  assert(maxConcurrent === 2, `como máximo 2 MCP conectados a la vez (visto ${maxConcurrent})`)
  assert(h.reloads.length >= 6, `un reload por lote al activar y otro al apagar (vistos ${h.reloads.length})`)
  for (const name of ["s1", "s2", "s3", "s4"]) {
    assert(h.servers.get(name).disabled === true, `${name} queda disabled tras verificarlo`)
  }
  assert(h.servers.get("bad").disabled !== true, "bad NO se desactiva: queda bajo gestión de OpenCode")
  assert(h.registeredTools.length === 4, "solo se registran herramientas de los 4 servidores sanos")
  await cleanup()
}

// 2) Con caché fresca y opción por defecto, NO se usa la ruta rápida: el
//    arranque sigue siendo por lotes (lazyFromCache debe default a false).
{
  const h = harness({
    names: ["s1", "s2", "s3"],
    options: {
      sharedBroker: false,
      verify: "cached",
      coldStartBatchSize: 2,
      coldStartBatchTimeoutMs: 2000,
      readMcpServers: false,
    },
  })
  for (const name of ["s1", "s2", "s3"]) {
    const config = h.servers.get(name)
    const { disabled, ...clean } = config
    h.stored.set("catalog", {
      ...(h.stored.get("catalog") ?? {}),
      [name]: { config: clean, tools: [{ name: "echo", description: "", inputSchema: {} }] },
    })
  }
  const healthBefore = { at: Date.now(), results: {} }
  for (const name of ["s1", "s2", "s3"]) {
    const { disabled, ...clean } = h.servers.get(name)
    healthBefore.results[name] = { ok: true, hash: JSON.stringify(clean) }
  }
  h.stored.set("health", healthBefore)

  const cleanup = await plugin.setup(h.ctx)
  const maxConcurrent = Math.max(0, ...h.enabledAt.map((names) => names.length))
  assert(maxConcurrent === 2, `con caché fresca por defecto se sigue cargando por lotes (visto ${maxConcurrent})`)
  assert(h.reloads.length >= 4, "la ruta con caché no se activa por defecto")
  await cleanup()
}

// 3) La ruta rápida con caché sigue disponible cuando se activa explícitamente.
{
  const h = harness({
    names: ["s1", "s2", "s3"],
    options: {
      sharedBroker: false,
      verify: "cached",
      lazyFromCache: true,
      coldStartBatchSize: 2,
      coldStartBatchTimeoutMs: 2000,
      readMcpServers: false,
    },
  })
  for (const name of ["s1", "s2", "s3"]) {
    const { disabled, ...clean } = h.servers.get(name)
    h.stored.set("catalog", {
      ...(h.stored.get("catalog") ?? {}),
      [name]: { config: clean, tools: [{ name: "echo", description: "", inputSchema: {} }] },
    })
  }
  const healthBefore = { at: Date.now(), results: {} }
  for (const name of ["s1", "s2", "s3"]) {
    const { disabled, ...clean } = h.servers.get(name)
    healthBefore.results[name] = { ok: true, hash: JSON.stringify(clean) }
  }
  h.stored.set("health", healthBefore)

  const cleanup = await plugin.setup(h.ctx)
  const maxConcurrent = Math.max(0, ...h.enabledAt.map((names) => names.length))
  assert(maxConcurrent === 0, "con lazyFromCache:true los servidores cacheados nunca arrancan")
  await cleanup()
}

console.log("TODO OK")
