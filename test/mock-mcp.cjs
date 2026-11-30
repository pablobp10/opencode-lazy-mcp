const readline = require("node:readline")
const send = (o) => process.stdout.write(JSON.stringify(o) + "\n")
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: {}, serverInfo: { name: "mock", version: "1" } } })
  } else if (msg.method === "notifications/initialized") {
    return
  } else if (msg.method === "tools/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "echo", description: "Repite el texto", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }] } })
  } else if (msg.method === "tools/call") {
    send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ECO:" + (msg.params.arguments?.text ?? "") }] } })
    send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })
  } else {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } })
  }
})
