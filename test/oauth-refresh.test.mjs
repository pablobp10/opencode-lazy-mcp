// Renueva un token OAuth caducado usando el refresh token guardado por
// OpenCode y persiste el resultado en la misma credencial.
// Uso: node --experimental-strip-types test/oauth-refresh.test.mjs
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

const { effectiveOAuthCredential } = await import("../src/auth-store.ts")

const dir = mkdtempSync(join(tmpdir(), "lazy-mcp-oauth-refresh-"))
const dbPath = join(dir, "auth.db")
const db = new DatabaseSync(dbPath)
db.exec(`
  CREATE TABLE credential (
    id INTEGER PRIMARY KEY, integration_id TEXT, label TEXT, value TEXT,
    connector_id TEXT, method_id TEXT, active INTEGER,
    time_created INTEGER, time_updated INTEGER
  )
`)
let tokenEndpoint = ""
const dbRow = {
  type: "oauth",
  methodID: "mcp_refresh_test",
  refresh: "refresh-v1",
  access: "expired-token",
  expires: Date.now() - 1000,
  metadata: {
    tokenType: "Bearer",
    client: { client_id: "client-1", issuer: "http://issuer.test" },
    discovery: { authorizationServer: { token_endpoint: "" }, resource: "http://resource.test" },
  },
}
db.prepare(
  `INSERT INTO credential
    (integration_id, label, value, connector_id, method_id, active, time_created, time_updated)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
).run("mcp_refresh_test", " refreshtest ".trim(), JSON.stringify(dbRow), null, "mcp_refresh_test", 1, Date.now(), Date.now())
db.close()

const forms = []
const tokenServer = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  forms.push(new URLSearchParams(Buffer.concat(chunks).toString("utf8")))
  res.writeHead(200, { "content-type": "application/json" })
  res.end(
    JSON.stringify({
      access_token: "new-access-token",
      refresh_token: "refresh-v2",
      expires_in: 3600,
      token_type: "Bearer",
    }),
  )
})
await new Promise((r) => tokenServer.listen(0, "127.0.0.1", r))
tokenEndpoint = `http://127.0.0.1:${tokenServer.address().port}/token`
{
  const rw = new DatabaseSync(dbPath)
  const row = rw.prepare("SELECT value FROM credential WHERE label = ?").get("refreshtest")
  const value = JSON.parse(row.value)
  value.metadata.discovery.authorizationServer.token_endpoint = tokenEndpoint
  rw.prepare("UPDATE credential SET value = ? WHERE label = ?").run(JSON.stringify(value), "refreshtest")
  rw.close()
}

const first = await effectiveOAuthCredential("refreshtest", dbPath)
assert.equal(first?.access, "new-access-token", "devuelve el access token renovado")
assert.equal(first?.tokenType, "Bearer")
assert.ok(first.expires > Date.now(), "calcula el nuevo vencimiento")
assert.equal(forms.length, 1, "llama una sola vez al endpoint de token")
assert.equal(forms[0].get("grant_type"), "refresh_token")
assert.equal(forms[0].get("refresh_token"), "refresh-v1")
assert.equal(forms[0].get("client_id"), "client-1")

const rw = new DatabaseSync(dbPath, { readOnly: true })
const stored = JSON.parse(rw.prepare("SELECT value FROM credential WHERE label = ?").get("refreshtest").value)
rw.close()
assert.equal(stored.access, "new-access-token", "persiste el access token renovado")
assert.equal(stored.refresh, "refresh-v2", "persiste el refresh token rotado")
assert.ok(stored.expires > Date.now())

const second = await effectiveOAuthCredential("refreshtest", dbPath)
assert.equal(second?.access, "new-access-token")
assert.equal(forms.length, 1, "no renueva de nuevo mientras el token siga vigente")

tokenServer.close()
rmSync(dir, { recursive: true, force: true })
console.log("OAUTH REFRESH OK")
