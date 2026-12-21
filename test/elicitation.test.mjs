// Relay de elicitación MCP: mapeo a formularios de OpenCode, stdio, HTTP, SSE,
// broker y ejecución del plugin con un ctx simulado.
// Uso: node --experimental-strip-types test/elicitation.test.mjs
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import path from "node:path"

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.dirname(here)
const mockElicit = path.join(here, "mock-elicit.cjs")

const stubDir = path.join(root, "node_modules", "@opencode", "plugin")
mkdirSync(stubDir, { recursive: true })
writeFileSync(
  path.join(stubDir, "package.json"),
  JSON.stringify({ name: "@opencode/plugin", version: "0.0.0-stub", type: "module", exports: "./index.js" }),
)
writeFileSync(path.join(stubDir, "index.js"), "export const Plugin = { define: (d) => d }\n")

const { buildOpenCodeForm, validateElicitationContent, ELICITATION_TIMEOUT_MS } = await import(
  "../src/elicitation.ts"
)
const { StdioMcpClient, resultText } = await import("../src/mcp-client.ts")
const { HttpMcpClient } = await import("../src/http-client.ts")
const { LegacySseMcpClient } = await import("../src/sse-client.ts")

const elicitParams = {
  mode: "form",
  message: "Confirm action",
  requestedSchema: {
    type: "object",
    properties: {
      approval_choice: {
        type: "string",
        title: "Approve?",
        enum: ["ALLOW_ONCE", "DENY"],
        enumNames: ["Allow once", "Deny"],
      },
    },
    required: ["approval_choice"],
  },
}

// 1) Mapeo de requestedSchema a formulario de OpenCode.
{
  const form = buildOpenCodeForm(elicitParams)
  assert.equal(form.title, "Confirm action")
  assert.deepEqual(form.fields, [
    {
      key: "approval_choice",
      title: "Approve?",
      required: true,
      type: "string",
      options: [
        { value: "ALLOW_ONCE", label: "Allow once" },
        { value: "DENY", label: "Deny" },
      ],
    },
  ])

  const rich = buildOpenCodeForm({
    message: "Datos",
    requestedSchema: {
      type: "object",
      properties: {
        name: { type: "string", minLength: 1, maxLength: 20, default: "ana" },
        count: { type: "integer", minimum: 1, maximum: 5, default: 2 },
        ratio: { type: "number", minimum: 0, maximum: 1 },
        ok: { type: "boolean", default: true },
        tags: {
          type: "array",
          items: { type: "string", enum: ["a", "b"], enumNames: ["A", "B"] },
          minItems: 1,
          maxItems: 2,
          default: ["a", "zzz"],
        },
        pick: { type: "string", oneOf: [{ const: "x", title: "X" }, { const: "y", title: "Y" }] },
      },
      required: ["name", "tags"],
    },
  })
  const byKey = Object.fromEntries(rich.fields.map((field) => [field.key, field]))
  assert.equal(byKey.name.type, "string")
  assert.equal(byKey.name.required, true)
  assert.equal(byKey.name.minLength, 1)
  assert.equal(byKey.name.default, "ana")
  assert.equal(byKey.count.type, "integer")
  assert.equal(byKey.count.maximum, 5)
  assert.equal(byKey.ratio.type, "number")
  assert.equal(byKey.ok.type, "boolean")
  assert.equal(byKey.ok.required, undefined)
  assert.equal(byKey.tags.type, "multiselect")
  assert.equal(byKey.tags.required, true)
  assert.deepEqual(byKey.tags.default, ["a"])
  assert.deepEqual(byKey.pick.options, [
    { value: "x", label: "X" },
    { value: "y", label: "Y" },
  ])
  assert.equal(byKey.pick.required, undefined)

  assert.equal(buildOpenCodeForm({ mode: "url", message: "x", url: "https://example.test" }), null)
  assert.equal(buildOpenCodeForm({ message: "x", requestedSchema: { type: "object", properties: {} } }), null)
  assert.equal(
    buildOpenCodeForm({
      message: "x",
      requestedSchema: { type: "object", properties: { weird: { type: "object" } } },
    }),
    null,
  )
  assert.equal(
    buildOpenCodeForm({
      message: "x".repeat(1001),
      requestedSchema: { type: "object", properties: { ok: { type: "boolean" } } },
    }),
    null,
  )
  const tooManyFields = Object.fromEntries(
    Array.from({ length: 33 }, (_, index) => [`f${index}`, { type: "boolean" }]),
  )
  assert.equal(
    buildOpenCodeForm({ message: "x", requestedSchema: { type: "object", properties: tooManyFields } }),
    null,
  )
  const tooManyOptions = {
    type: "object",
    properties: {
      choice: { type: "string", enum: Array.from({ length: 51 }, (_, index) => `v${index}`) },
    },
  }
  assert.equal(buildOpenCodeForm({ message: "x", requestedSchema: tooManyOptions }), null)
  const cleaned = buildOpenCodeForm({
    message: "A\u{E0001}B\u0007",
    requestedSchema: { type: "object", properties: { ok: { type: "boolean" } } },
  })
  assert.equal(cleaned.title, "AB")
  assert.equal(
    buildOpenCodeForm({
      message: "x",
      requestedSchema: { type: "object", properties: { code: { type: "string", pattern: "[" } } },
    }),
    null,
  )
  assert.equal(
    buildOpenCodeForm({
      message: "x",
      requestedSchema: { type: "object", properties: { code: { type: "string", pattern: "^(a+)+$" } } },
    }),
    null,
  )
  const emailSchema = {
    type: "object",
    properties: { email: { type: "string", format: "email" } },
    required: ["email"],
  }
  assert.deepEqual(validateElicitationContent({ requestedSchema: emailSchema }, { email: "a@b.co" }), {
    email: "a@b.co",
  })
  assert.equal(validateElicitationContent({ requestedSchema: emailSchema }, { email: "nope" }), null)
  const uriSchema = {
    type: "object",
    properties: { link: { type: "string", format: "uri" } },
    required: ["link"],
  }
  assert.deepEqual(validateElicitationContent({ requestedSchema: uriSchema }, { link: "https://example.test/x" }), {
    link: "https://example.test/x",
  })
  assert.equal(validateElicitationContent({ requestedSchema: uriSchema }, { link: "not a url" }), null)
  const dateSchema = {
    type: "object",
    properties: { day: { type: "string", format: "date" } },
    required: ["day"],
  }
  assert.deepEqual(validateElicitationContent({ requestedSchema: dateSchema }, { day: "2026-12-21" }), {
    day: "2026-12-21",
  })
  assert.equal(validateElicitationContent({ requestedSchema: dateSchema }, { day: "2026/12/21" }), null)
  assert.equal(validateElicitationContent({ requestedSchema: dateSchema }, { day: "2026-02-31" }), null)
  assert.deepEqual(validateElicitationContent({ requestedSchema: dateSchema }, { day: "0001-01-01" }), {
    day: "0001-01-01",
  })
  const dateTimeSchema = {
    type: "object",
    properties: { at: { type: "string", format: "date-time" } },
    required: ["at"],
  }
  assert.deepEqual(
    validateElicitationContent({ requestedSchema: dateTimeSchema }, { at: "2026-12-21T06:00:00Z" }),
    { at: "2026-12-21T06:00:00Z" },
  )
  assert.deepEqual(
    validateElicitationContent({ requestedSchema: dateTimeSchema }, { at: "2026-12-21T06:00:00+00:00" }),
    { at: "2026-12-21T06:00:00+00:00" },
  )
  assert.equal(validateElicitationContent({ requestedSchema: dateTimeSchema }, { at: "2026-12-21T06:00:00" }), null)
  assert.equal(validateElicitationContent({ requestedSchema: dateTimeSchema }, { at: "2026-12-21T06:00Z" }), null)
  assert.equal(validateElicitationContent({ requestedSchema: dateTimeSchema }, { at: "2026-12-21" }), null)
  assert.deepEqual(
    validateElicitationContent({ requestedSchema: dateTimeSchema }, { at: "0001-01-01T00:00:00Z" }),
    { at: "0001-01-01T00:00:00Z" },
  )
  const protoSchema = {
    type: "object",
    properties: { toString: { type: "string" } },
    required: ["toString"],
  }
  assert.equal(validateElicitationContent({ requestedSchema: protoSchema }, {}), null)
  assert.deepEqual(validateElicitationContent({ requestedSchema: protoSchema }, { toString: "x" }), {
    toString: "x",
  })
  console.log("OK  buildOpenCodeForm traduce tipos primitivos, enums y multiselect")
}

// 2) Cliente stdio: capability, handler, sin handler y handler que falla.
{
  const client = new StdioMcpClient({ type: "local", command: [process.execPath, mockElicit] })
  await client.initialize()
  const caps = JSON.parse(resultText(await client.callTool("caps", {})))
  assert.deepEqual(caps.elicitation, { form: {} })

  const seen = []
  const accepted = await client.callTool("ask", {}, async (params) => {
    seen.push(params)
    return { action: "accept", content: { approval_choice: "ALLOW_ONCE" } }
  })
  assert.equal(resultText(accepted), 'ELICIT:accept:{"approval_choice":"ALLOW_ONCE"}')
  assert.equal(seen[0].message, "Confirm action")
  assert.equal(seen[0].requestedSchema.properties.approval_choice.type, "string")

  const cancelled = await client.callTool("ask", {})
  assert.equal(resultText(cancelled), "ELICIT:cancel:{}")

  const failed = await client.callTool("ask", {}, async () => {
    throw new Error("boom")
  })
  assert.equal(resultText(failed), "ELICIT:cancel:{}")

  const declined = await client.callTool("ask", {}, async () => ({ action: "decline" }))
  assert.equal(resultText(declined), "ELICIT:decline:{}")

  const garbage = await client.callTool("ask", {}, async () => ({ action: "maybe" }))
  assert.equal(resultText(garbage), "ELICIT:cancel:{}")

  const invalidAccept = await client.callTool("ask", {}, async () => ({
    action: "accept",
    content: { approval_choice: "NOT_AN_OPTION" },
  }))
  assert.equal(resultText(invalidAccept), "ELICIT:cancel:{}")

  const extraKey = await client.callTool("ask", {}, async () => ({
    action: "accept",
    content: { approval_choice: "ALLOW_ONCE", extra: true },
  }))
  assert.equal(resultText(extraKey), "ELICIT:cancel:{}")

  const badPattern = await client.callTool("ask_pattern", {}, async () => ({
    action: "accept",
    content: { code: "NO" },
  }))
  assert.equal(resultText(badPattern), "ELICIT:cancel:{}")
  const goodPattern = await client.callTool("ask_pattern", {}, async () => ({
    action: "accept",
    content: { code: "YES" },
  }))
  assert.equal(resultText(goodPattern), 'ELICIT:accept:{"code":"YES"}')

  // Dos llamadas concurrentes: cada handler debe responder su propia elicitación.
  const [first, second] = await Promise.all([
    client.callTool("ask", {}, async () => ({
      action: "accept",
      content: { approval_choice: "ALLOW_ONCE" },
    })),
    client.callTool("ask", {}, async () => ({
      action: "accept",
      content: { approval_choice: "DENY" },
    })),
  ])
  assert.equal(resultText(first), 'ELICIT:accept:{"approval_choice":"ALLOW_ONCE"}')
  assert.equal(resultText(second), 'ELICIT:accept:{"approval_choice":"DENY"}')

  client.close()
  console.log("OK  stdio relaya elicitation/create y falla cerrado")
}

// 3) Cliente Streamable HTTP: el servidor pide elicitación dentro del stream SSE.
{
  const elicitations = new Map()
  let nextElicit = 500
  let initCaps = null
  let sawResponse = null
  let failNextAnswer = false
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString("utf8")
    if (!raw) {
      res.writeHead(202)
      res.end()
      return
    }
    const msg = JSON.parse(raw)
    if (msg.method === "initialize") {
      initCaps = msg.params?.capabilities
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "sess-elicit-1" })
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { protocolVersion: "2025-11-25", capabilities: {}, serverInfo: { name: "http-elicit", version: "1" } },
        }),
      )
      return
    }
    if (msg.method === "notifications/initialized") {
      res.writeHead(202)
      res.end()
      return
    }
    if (msg.method === "tools/list") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { tools: [{ name: "http_ask", description: "", inputSchema: { type: "object", properties: {} } }] },
        }),
      )
      return
    }
    if (msg.method === "tools/call") {
      res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "sess-elicit-1" })
      const elicitId = nextElicit++
      elicitations.set(elicitId, { res, toolId: msg.id })
      res.write(
        `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          id: elicitId,
          method: "elicitation/create",
          params: elicitParams,
        })}\n\n`,
      )
      return
    }
    if (msg.id != null && elicitations.has(msg.id)) {
      const pending = elicitations.get(msg.id)
      elicitations.delete(msg.id)
      if (failNextAnswer) {
        failNextAnswer = false
        pending.res.end()
        res.writeHead(500)
        res.end("no")
        return
      }
      sawResponse = msg.result
      pending.res.write(
        `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          id: pending.toolId,
          result: {
            content: [
              {
                type: "text",
                text: `HTTP-ELICIT:${msg.result?.action}:${JSON.stringify(msg.result?.content ?? {})}`,
              },
            ],
          },
        })}\n\n`,
      )
      pending.res.end()
      res.writeHead(202)
      res.end()
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const url = `http://127.0.0.1:${server.address().port}/mcp`
  const client = new HttpMcpClient({ type: "remote", url, oauth: false })
  await client.initialize()
  assert.deepEqual(initCaps.elicitation, { form: {} })
  const tools = await client.listTools()
  assert.equal(tools[0].name, "http_ask")
  const result = await client.callTool("http_ask", {}, async () => ({
    action: "accept",
    content: { approval_choice: "ALLOW_ONCE" },
  }))
  assert.equal(resultText(result), 'HTTP-ELICIT:accept:{"approval_choice":"ALLOW_ONCE"}')
  assert.deepEqual(sawResponse, { action: "accept", content: { approval_choice: "ALLOW_ONCE" } })
  const denied = await client.callTool("http_ask", {})
  assert.equal(resultText(denied), "HTTP-ELICIT:cancel:{}")
  failNextAnswer = true
  await assert.rejects(
    client.callTool("http_ask", {}, async () => ({
      action: "accept",
      content: { approval_choice: "ALLOW_ONCE" },
    })),
  )
  assert.equal(client.alive, true)
  const recovered = await client.callTool("http_ask", {}, async () => ({
    action: "accept",
    content: { approval_choice: "ALLOW_ONCE" },
  }))
  assert.equal(resultText(recovered), 'HTTP-ELICIT:accept:{"approval_choice":"ALLOW_ONCE"}')
  const [httpFirst, httpSecond] = await Promise.all([
    client.callTool("http_ask", {}, async () => ({
      action: "accept",
      content: { approval_choice: "ALLOW_ONCE" },
    })),
    client.callTool("http_ask", {}, async () => ({
      action: "accept",
      content: { approval_choice: "DENY" },
    })),
  ])
  assert.equal(resultText(httpFirst), 'HTTP-ELICIT:accept:{"approval_choice":"ALLOW_ONCE"}')
  assert.equal(resultText(httpSecond), 'HTTP-ELICIT:accept:{"approval_choice":"DENY"}')
  client.close()
  server.close()
  console.log("OK  Streamable HTTP relaya elicitation/create en el stream de respuesta")
}

// 4) Cliente SSE legacy: el servidor pide elicitación por el stream.
{
  let stream = null
  let nextElicit = 700
  let pending = null
  let initCaps = null
  let sawResponse = null
  const write = (message) => stream?.write(`data: ${JSON.stringify(message)}\n\n`)
  const server = createServer(async (req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      })
      res.write("event: endpoint\ndata: /message?sid=1\n\n")
      stream = res
      req.on("close", () => {
        stream = null
      })
      return
    }
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    res.writeHead(202)
    res.end()
    if (msg.method === "initialize") {
      initCaps = msg.params?.capabilities
      setTimeout(
        () =>
          write({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "sse-elicit", version: "1" } },
          }),
        20,
      )
    } else if (msg.method === "notifications/initialized") {
      /* sin respuesta */
    } else if (msg.method === "tools/list") {
      setTimeout(
        () =>
          write({
            jsonrpc: "2.0",
            id: msg.id,
            result: { tools: [{ name: "sse_ask", description: "", inputSchema: { type: "object", properties: {} } }] },
          }),
        20,
      )
    } else if (msg.method === "tools/call") {
      const elicitId = nextElicit++
      pending = { elicitId, toolId: msg.id }
      setTimeout(
        () => write({ jsonrpc: "2.0", id: elicitId, method: "elicitation/create", params: elicitParams }),
        20,
      )
    } else if (msg.id != null && pending && msg.id === pending.elicitId) {
      sawResponse = msg.result
      const toolId = pending.toolId
      pending = null
      setTimeout(
        () =>
          write({
            jsonrpc: "2.0",
            id: toolId,
            result: {
              content: [
                {
                  type: "text",
                  text: `SSE-ELICIT:${msg.result?.action}:${JSON.stringify(msg.result?.content ?? {})}`,
                },
              ],
            },
          }),
        20,
      )
    }
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const url = `http://127.0.0.1:${server.address().port}/sse`
  const client = new LegacySseMcpClient({ type: "remote", url, transport: "sse" })
  await client.initialize()
  assert.deepEqual(initCaps.elicitation, { form: {} })
  const tools = await client.listTools()
  assert.equal(tools[0].name, "sse_ask")
  const result = await client.callTool("sse_ask", {}, async () => ({
    action: "accept",
    content: { approval_choice: "ALLOW_ONCE" },
  }))
  assert.equal(resultText(result), 'SSE-ELICIT:accept:{"approval_choice":"ALLOW_ONCE"}')
  assert.deepEqual(sawResponse, { action: "accept", content: { approval_choice: "ALLOW_ONCE" } })
  const denied = await client.callTool("sse_ask", {})
  assert.equal(resultText(denied), "SSE-ELICIT:cancel:{}")
  const [sseFirst, sseSecond] = await Promise.all([
    client.callTool("sse_ask", {}, async () => ({
      action: "accept",
      content: { approval_choice: "ALLOW_ONCE" },
    })),
    client.callTool("sse_ask", {}, async () => ({
      action: "accept",
      content: { approval_choice: "DENY" },
    })),
  ])
  assert.equal(resultText(sseFirst), 'SSE-ELICIT:accept:{"approval_choice":"ALLOW_ONCE"}')
  assert.equal(resultText(sseSecond), 'SSE-ELICIT:accept:{"approval_choice":"DENY"}')
  client.close()
  server.close()
  console.log("OK  SSE legacy relaya elicitation/create por el stream")
}

// 5) Broker compartido: el plugin responde la elicitación que pide el servidor.
{
  const dir = mkdtempSync(path.join(tmpdir(), "lazy-mcp-elicit-broker-"))
  const previous = process.env.XDG_RUNTIME_DIR
  process.env.XDG_RUNTIME_DIR = dir
  try {
    const { BrokerMcpClient, ensureBroker, brokerSocketPath } = await import("../src/broker-client.ts")
    await ensureBroker()
    const client = new BrokerMcpClient("elicit", {
      type: "local",
      command: [process.execPath, mockElicit],
      environment: {},
      cwd: undefined,
    })
    await client.initialize()
    const tools = await client.listTools()
    assert.equal(tools.some((tool) => tool.name === "ask"), true)
    const seen = []
    const result = await client.callTool("ask", {}, async (params) => {
      seen.push(params)
      return { action: "accept", content: { approval_choice: "ALLOW_ONCE" } }
    })
    assert.equal(resultText(result), 'ELICIT:accept:{"approval_choice":"ALLOW_ONCE"}')
    assert.equal(seen[0].message, "Confirm action")
    const cancelled = await client.callTool("ask", {})
    assert.equal(resultText(cancelled), "ELICIT:cancel:{}")

    // Cierre del cliente durante una elicitación pendiente: el broker responde
    // cancel al servidor y libera el lock para la siguiente conexión.
    let release
    const hanging = client.callTool("ask", {}, () => new Promise((resolve) => { release = resolve }))
    for (let i = 0; i < 50 && !release; i += 1) await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(typeof release, "function")
    client.close()
    await assert.rejects(hanging)
    const client2 = new BrokerMcpClient("elicit", {
      type: "local",
      command: [process.execPath, mockElicit],
      environment: {},
      cwd: undefined,
    })
    await client2.initialize()
    const afterDisconnect = await client2.callTool("ask", {})
    assert.equal(resultText(afterDisconnect), "ELICIT:cancel:{}")
    client2.close()

    // Dos llamadas concurrentes con timeout corto: el timer de la llamada en
    // cola también se pausa mientras la primera espera confirmación humana.
    const slowClient = new BrokerMcpClient(
      "elicit",
      { type: "local", command: [process.execPath, mockElicit], environment: {}, cwd: undefined },
      4,
      16,
      300_000,
      250,
    )
    await slowClient.initialize()
    const [slowFirst, slowSecond] = await Promise.all([
      slowClient.callTool("ask", {}, async () => {
        await new Promise((resolve) => setTimeout(resolve, 300))
        return { action: "accept", content: { approval_choice: "ALLOW_ONCE" } }
      }),
      slowClient.callTool("ask", {}, async () => ({
        action: "accept",
        content: { approval_choice: "DENY" },
      })),
    ])
    assert.equal(resultText(slowFirst), 'ELICIT:accept:{"approval_choice":"ALLOW_ONCE"}')
    assert.equal(resultText(slowSecond), 'ELICIT:accept:{"approval_choice":"DENY"}')
    slowClient.close()
    const pidFile = brokerSocketPath() + ".pid"
    try {
      const pid = Number(readFileSync(pidFile, "utf8"))
      if (pid) process.kill(pid, "SIGTERM")
    } catch {
      /* broker ya detenido */
    }
  } finally {
    if (previous === undefined) delete process.env.XDG_RUNTIME_DIR
    else process.env.XDG_RUNTIME_DIR = previous
    rmSync(dir, { recursive: true, force: true })
  }
  console.log("OK  broker comparte elicitation/create con el cliente que hizo la llamada")
}

// 6) Plugin: la elicitación se convierte en formulario de sesión y su respuesta
//    vuelve al servidor MCP; un formulario cancelado responde cancel.
{
  const { default: plugin } = await import("../src/index.ts")
  const run = async (toolName, formGet, options = {}) => {
    const {
      withForm = true,
      getThrows = false,
      signal,
      onGet,
      advanceClockOnGet = false,
      createHangs = false,
      onCreate,
      createDelayMs = 0,
    } = options
    const servers = new Map([
      ["elicit", { type: "local", command: [process.execPath, mockElicit], environment: {}, cwd: undefined }],
    ])
    let mcpTransform
    const registeredTools = []
    const created = []
    const cancelledForms = []
    const realNow = Date.now
    let fakeNow = realNow()
    const editor = () => ({
      list: () => [...servers.entries()],
      get: (name) => servers.get(name),
      update: (name, fn) => fn(servers.get(name)),
    })
    const ctx = {
      options: { sharedBroker: false, verify: "always", readMcpServers: false },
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
      session: withForm
        ? {
            prompt: async () => {},
            form: {
              create: async (input) => {
                if (onCreate) onCreate()
                if (createHangs) return new Promise(() => {})
                if (createDelayMs > 0) {
                  return new Promise((resolve) =>
                    setTimeout(
                      () =>
                        resolve({
                          id: "frm_late",
                          sessionID: input.sessionID,
                          title: input.title,
                          fields: input.fields,
                        }),
                      createDelayMs,
                    ),
                  )
                }
                created.push(input)
                return { id: "frm_test", sessionID: input.sessionID, title: input.title, fields: input.fields }
              },
              get: async ({ formID }) => {
                if (formID !== "frm_test") throw new Error("formulario desconocido")
                if (getThrows) throw new Error("form get failed")
                if (onGet) onGet()
                const state = await formGet()
                if (advanceClockOnGet) fakeNow += ELICITATION_TIMEOUT_MS + 1000
                return { state }
              },
              cancel: async (input) => {
                cancelledForms.push(input)
              },
            },
          }
        : { prompt: async () => {} },
    }
    const cleanup = await plugin.setup(ctx)
    const tool = registeredTools.find((entry) => entry.name === toolName)
    assert.ok(tool, `la herramienta ${toolName} se registra`)
    if (advanceClockOnGet) Date.now = () => fakeNow
    let result
    try {
      result = await tool.execute(
        {},
        {
          sessionID: "ses_test",
          agent: "build",
          messageID: "msg_test",
          id: "call_test",
          signal: signal ?? new AbortController().signal,
        },
      )
    } finally {
      if (advanceClockOnGet) Date.now = realNow
    }
    await cleanup()
    return { created, content: result.content, cancelledForms }
  }

  const accepted = await run("ask", async () => ({
    status: "answered",
    answer: { approval_choice: "ALLOW_ONCE" },
  }))
  assert.equal(accepted.content, 'ELICIT:accept:{"approval_choice":"ALLOW_ONCE"}')
  assert.equal(accepted.created.length, 1)
  assert.equal(accepted.created[0].sessionID, "ses_test")
  assert.equal(accepted.created[0].title, "elicit: Confirm action")
  assert.deepEqual(accepted.created[0].fields, [
    {
      key: "approval_choice",
      title: "Approve?",
      required: true,
      type: "string",
      options: [
        { value: "ALLOW_ONCE", label: "Allow once" },
        { value: "DENY", label: "Deny" },
      ],
    },
  ])

  const cancelled = await run("ask", async () => ({ status: "cancelled", message: "No" }))
  assert.equal(cancelled.content, "ELICIT:cancel:{}")

  const invalidAnswer = await run("ask", async () => ({
    status: "answered",
    answer: { approval_choice: "NOT_AN_OPTION" },
  }))
  assert.equal(invalidAnswer.content, "ELICIT:cancel:{}")

  const noFormApi = await run(
    "ask",
    async () => ({ status: "answered", answer: { approval_choice: "ALLOW_ONCE" } }),
    { withForm: false },
  )
  assert.equal(noFormApi.content, "ELICIT:cancel:{}")
  assert.equal(noFormApi.created.length, 0)

  const formGetFails = await run(
    "ask",
    async () => ({ status: "answered", answer: { approval_choice: "ALLOW_ONCE" } }),
    { getThrows: true },
  )
  assert.equal(formGetFails.content, "ELICIT:cancel:{}")
  assert.equal(formGetFails.created.length, 1)
  assert.equal(formGetFails.cancelledForms.length, 1)

  const unsupported = await run("ask_url", async () => ({ status: "answered", answer: {} }))
  assert.equal(unsupported.content, "ELICIT:cancel:{}")
  assert.equal(unsupported.created.length, 0)

  const aborted = new AbortController()
  const abortedRun = await run("ask", async () => ({ status: "pending" }), {
    signal: aborted.signal,
    onGet: () => aborted.abort(),
  })
  assert.equal(abortedRun.content, "ELICIT:cancel:{}")
  assert.equal(abortedRun.cancelledForms.length, 1)

  const expiredRun = await run("ask", async () => ({ status: "expired" }))
  assert.equal(expiredRun.content, "ELICIT:cancel:{}")
  assert.equal(expiredRun.cancelledForms.length, 1)

  const timedOut = await run("ask", async () => ({ status: "pending" }), { advanceClockOnGet: true })
  assert.equal(timedOut.content, "ELICIT:cancel:{}")
  assert.equal(timedOut.cancelledForms.length, 1)

  const hungGet = new AbortController()
  const hungGetRun = await run("ask", () => new Promise(() => {}), {
    signal: hungGet.signal,
    onGet: () => setTimeout(() => hungGet.abort(), 50),
  })
  assert.equal(hungGetRun.content, "ELICIT:cancel:{}")
  assert.equal(hungGetRun.cancelledForms.length, 1)

  const hungCreate = new AbortController()
  const hungCreateRun = await run("ask", async () => ({ status: "pending" }), {
    signal: hungCreate.signal,
    createHangs: true,
    onCreate: () => setTimeout(() => hungCreate.abort(), 50),
  })
  assert.equal(hungCreateRun.content, "ELICIT:cancel:{}")
  assert.equal(hungCreateRun.created.length, 0)

  const lateCreate = new AbortController()
  const lateCreateRun = await run("ask", async () => ({ status: "pending" }), {
    signal: lateCreate.signal,
    createDelayMs: 120,
    onCreate: () => setTimeout(() => lateCreate.abort(), 30),
  })
  assert.equal(lateCreateRun.content, "ELICIT:cancel:{}")
  await new Promise((resolve) => setTimeout(resolve, 250))
  assert.equal(
    lateCreateRun.cancelledForms.some((form) => form.formID === "frm_late"),
    true,
  )

  const badPatternPlugin = await run("ask_pattern", async () => ({
    status: "answered",
    answer: { code: "NO" },
  }))
  assert.equal(badPatternPlugin.content, "ELICIT:cancel:{}")
  console.log("OK  el plugin muestra el formulario de sesión y devuelve la respuesta al MCP")
}

console.log("ELICITATION OK")
