// Verifica el cliente Streamable HTTP contra un servidor MCP local falso.
import http from "node:http"

let sessionSeen = null
const server = http.createServer((req, res) => {
  let body = ""
  req.on("data", (chunk) => (body += chunk))
  req.on("end", () => {
    const msg = JSON.parse(body || "{}")
    if (req.headers["mcp-session-id"]) sessionSeen = req.headers["mcp-session-id"]
    if (msg.method === "initialize") {
      res.writeHead(200, {
        "content-type": "application/json",
        "mcp-session-id": "sess-http-1",
      })
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { protocolVersion: "2025-11-25", capabilities: {} },
        }),
      )
    } else if (msg.method === "notifications/initialized") {
      res.writeHead(202).end()
    } else if (msg.method === "tools/list") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            tools: [
              {
                name: "http_echo",
                description: "Repite por HTTP",
                inputSchema: { type: "object", properties: { text: { type: "string" } } },
              },
            ],
          },
        }),
      )
    } else if (msg.method === "tools/call") {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.end(
        `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: "HTTP:" + (msg.params.arguments?.text ?? "") }] },
        })}\n\n`,
      )
    } else {
      res.writeHead(404).end()
    }
  })
})
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
const port = server.address().port

const { HttpMcpClient } = await import("../src/http-client.ts")
const { resultText } = await import("../src/mcp-client.ts")
const client = new HttpMcpClient({ type: "remote", url: `http://127.0.0.1:${port}/mcp`, oauth: false })
const assert = (cond, message) => {
  if (!cond) throw new Error("FAIL: " + message)
  console.log("OK  " + message)
}

await client.initialize()
assert(client.alive === true, "initialize HTTP")
assert(sessionSeen === "sess-http-1", "mcp-session-id se conserva entre peticiones")
const tools = await client.listTools()
assert(tools[0]?.name === "http_echo", "tools/list devuelve herramientas")
const result = await client.callTool("http_echo", { text: "hola" })
assert(resultText(result) === "HTTP:hola", "tools/call en event-stream devuelve el resultado")
client.close()
server.close()
console.log("HTTP OK")
