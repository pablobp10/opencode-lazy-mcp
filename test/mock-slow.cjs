const fs = require("node:fs")
const readline = require("node:readline")
const send = (o) => process.stdout.write(JSON.stringify(o) + "\n")
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: {}, serverInfo: { name: "mock-slow", version: "1" } } })
  } else if (msg.method === "notifications/initialized") {
    return
  } else if (msg.method === "tools/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { tools: [
      { name: "echo", description: "Eco", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
      { name: "slow", description: "Lento", inputSchema: { type: "object", properties: { ms: { type: "number" }, text: { type: "string" }, marker: { type: "string" } } } },
    ] } })
  } else if (msg.method === "tools/call") {
    const args = msg.params?.arguments ?? {}
    if (msg.params?.name === "slow") {
      if (process.env.SLOW_COUNTER_FILE) fs.appendFileSync(process.env.SLOW_COUNTER_FILE, "x")
      const ms = Math.max(0, Number(args.ms ?? 0))
      setTimeout(() => {
        if (args.marker) fs.writeFileSync(args.marker, "done")
        send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "SLOW:" + (args.text ?? "") }] } })
      }, ms)
    } else if (msg.params?.name === "echo") {
      send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ECO:" + (args.text ?? "") }] } })
    } else {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unknown tool" } })
    }
  } else if (msg.id != null) {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } })
  }
})
