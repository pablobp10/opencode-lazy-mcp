const readline = require("node:readline")
const send = (o) => process.stdout.write(JSON.stringify(o) + "\n")
let capabilities = {}
const pending = new Map()
let nextServerId = 1000
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (msg.method === "initialize") {
    capabilities = msg.params?.capabilities ?? {}
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: {}, serverInfo: { name: "mock-elicit", version: "1" } } })
  } else if (msg.method === "notifications/initialized") {
    return
  } else if (msg.method === "tools/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { tools: [
      { name: "ask", description: "Pide confirmación", inputSchema: { type: "object", properties: {} } },
      { name: "ask_url", description: "Pide confirmación por URL", inputSchema: { type: "object", properties: {} } },
      { name: "ask_pattern", description: "Pide un código con patrón", inputSchema: { type: "object", properties: {} } },
      { name: "caps", description: "Capacidades del cliente", inputSchema: { type: "object", properties: {} } },
    ] } })
  } else if (msg.method === "tools/call") {
    if (msg.params?.name === "caps") {
      send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify(capabilities) }] } })
      return
    }
    if (msg.params?.name === "ask" || msg.params?.name === "ask_url" || msg.params?.name === "ask_pattern") {
      const elicitId = nextServerId++
      pending.set(elicitId, msg.id)
      const params =
        msg.params.name === "ask_url"
          ? { mode: "url", message: "Open this page", url: "https://example.test/confirm", elicitationId: "e1" }
          : msg.params.name === "ask_pattern"
            ? {
                mode: "form",
                message: "Enter code",
                requestedSchema: {
                  type: "object",
                  properties: { code: { type: "string", title: "Code", pattern: "^YES$" } },
                  required: ["code"],
                },
              }
            : {
                mode: "form",
                message: "Confirm action",
                requestedSchema: {
                  type: "object",
                  properties: {
                    approval_choice: { type: "string", title: "Approve?", enum: ["ALLOW_ONCE", "DENY"], enumNames: ["Allow once", "Deny"] },
                  },
                  required: ["approval_choice"],
                },
              }
      send({ jsonrpc: "2.0", id: elicitId, method: "elicitation/create", params })
      return
    }
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unknown tool" } })
  } else if (msg.id != null && pending.has(msg.id)) {
    const toolId = pending.get(msg.id)
    pending.delete(msg.id)
    const result = msg.result ?? { action: "cancel" }
    send({ jsonrpc: "2.0", id: toolId, result: { content: [{ type: "text", text: `ELICIT:${result.action}:${JSON.stringify(result.content ?? {})}` }] } })
  }
})
