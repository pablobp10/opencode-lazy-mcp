// Verifica el broker compartido contra un MCP stdio real.
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const mockServer = path.join(here, "mock-mcp.cjs")

const { BrokerMcpClient, ensureBroker, brokerSocketPath } = await import("../src/broker-client.ts")
const { resultText } = await import("../src/mcp-client.ts")

const assert = (cond, message) => {
  if (!cond) throw new Error("FAIL: " + message)
  console.log("OK  " + message)
}

const socketPath = await ensureBroker()
console.log("broker socket:", socketPath)

const client = new BrokerMcpClient("stub", {
  type: "local",
  command: [process.execPath, mockServer],
  environment: {},
  cwd: undefined,
})

await client.initialize()
const tools = await client.listTools()
assert(tools[0]?.name === "echo", "broker: tools/list")
const result = await client.callTool("echo", { text: "hola" })
assert(resultText(result) === "ECO:hola", "broker: tools/call")
await new Promise((resolve) => setTimeout(resolve, 100))
assert(client.consumeToolsChanged() === true, "broker: consume notificación")
client.close()

// Limpieza del daemon para no dejarlo vivo tras el test.
const pidFile = brokerSocketPath() + ".pid"
try {
  const pid = Number(readFileSync(pidFile, "utf8"))
  if (pid) process.kill(pid, "SIGTERM")
} catch {
  /* ya no está vivo */
}

console.log("BROKER OK")
