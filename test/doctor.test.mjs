import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"

const dir = mkdtempSync(join(tmpdir(), "lazy-mcp-doctor-"))
const mock = resolve(process.cwd(), "test/mock-mcp.cjs")
const configPath = join(dir, "opencode.json")
const dbPath = join(dir, "auth.db")

const authDb = new DatabaseSync(dbPath)
authDb.exec(`
  CREATE TABLE credential (
    id INTEGER PRIMARY KEY,
    integration_id TEXT,
    label TEXT,
    value TEXT,
    connector_id TEXT,
    method_id TEXT,
    active INTEGER,
    time_created INTEGER,
    time_updated INTEGER
  )
`)
authDb
  .prepare(
    `INSERT INTO credential
      (integration_id, label, value, connector_id, method_id, active, time_created, time_updated)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  .run(
    "mcp_test_oauth_remote",
    "oauthremote",
    JSON.stringify({
      access: "test-oauth-token",
      expires: Date.now() + 3_600_000,
      metadata: { tokenType: "Bearer" },
      type: "oauth",
    }),
    null,
    "mcp_test_oauth_remote",
    1,
    Date.now(),
    Date.now(),
  )
authDb.close()

const jsonRpc = (id, result) => ({
  jsonrpc: "2.0",
  id,
  result,
})

const mcpServer = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const raw = Buffer.concat(chunks).toString("utf8")
  if (!raw) {
    res.writeHead(202)
    res.end()
    return
  }
  let message
  try {
    message = JSON.parse(raw)
  } catch {
    res.writeHead(400, { "content-type": "application/json" })
    res.end(JSON.stringify({ error: "bad json" }))
    return
  }
  const auth = String(req.headers.authorization ?? "")
  if (auth !== "Bearer test-oauth-token") {
    res.writeHead(401, { "content-type": "text/plain" })
    res.end("invalid_token")
    return
  }
  if (message.method === "notifications/initialized") {
    res.writeHead(202)
    res.end()
    return
  }
  let response
  if (message.method === "initialize") {
    response = jsonRpc(message.id, {
      protocolVersion: "2025-06-18",
      capabilities: {},
      serverInfo: { name: "oauthremote-mock", version: "1.0.0" },
    })
  } else if (message.method === "tools/list") {
    response = jsonRpc(message.id, {
      tools: [
        {
          name: "oauth_echo",
          description: "echo tool from an OAuth remote",
          inputSchema: { type: "object" },
        },
      ],
    })
  } else {
    response = {
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32601, message: "method not found" },
    }
  }
  res.writeHead(200, { "content-type": "application/json" })
  res.end(JSON.stringify(response))
})
await new Promise((resolveListen) => mcpServer.listen(0, "127.0.0.1", resolveListen))
const remoteUrl = `http://127.0.0.1:${mcpServer.address().port}/mcp`

writeFileSync(
  configPath,
  JSON.stringify(
    {
      $schema: "https://opencode.ai/config.json",
      plugins: [{ package: "opencode-lazy-mcp", options: { sharedBroker: false, verify: "always" } }],
      mcp: {
        servers: {
          stub: { type: "local", command: [process.execPath, mock] },
          oauthremote: { type: "remote", url: remoteUrl },
        },
      },
    },
    null,
    2,
  ),
)

const { runDoctor } = await import("../src/doctor.ts")

const originalAuthDb = process.env.OPENCODE_AUTH_DB
process.env.OPENCODE_AUTH_DB = dbPath
const logs = []
const original = console.log
console.log = (...args) => logs.push(args.join(" "))
let result
try {
  result = await runDoctor(["--config", configPath, "--json"])
} finally {
  console.log = original
  if (originalAuthDb === undefined) delete process.env.OPENCODE_AUTH_DB
  else process.env.OPENCODE_AUTH_DB = originalAuthDb
  mcpServer.close()
}

const output = JSON.parse(logs.join("\n"))
assert.equal(output.ok, true)
assert.equal(output.config, configPath)
assert.equal(output.options.sharedBroker, false)
assert.equal(output.servers.length, 2)

const local = output.servers.find((server) => server.name === "stub")
assert.ok(local)
assert.equal(local.ok, true)
assert.deepEqual(local.tools, ["echo"])
assert.deepEqual(local.actions, ["stub_echo"])

const remote = output.servers.find((server) => server.name === "oauthremote")
assert.ok(remote)
assert.equal(remote.ok, true, remote.error ?? "remote failed")
assert.deepEqual(remote.tools, ["oauth_echo"])
assert.deepEqual(remote.actions, ["oauthremote_oauth_echo"])

rmSync(dir, { recursive: true, force: true })
console.log("DOCTOR OK")
