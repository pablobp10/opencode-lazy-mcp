import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

export type StoredCredential = {
  access: string
  tokenType: string
  expires: number | null
  refresh?: string
  tokenEndpoint?: string
  clientId?: string
  clientSecret?: string
  scope?: string
  resource?: string
}

const defaultDbPath = (): string =>
  process.env.OPENCODE_AUTH_DB || join(homedir(), ".local", "share", "opencode", "opencode-stable.db")

type CredentialRow = { id: number; value: string }

const readRow = (serverName: string, dbPath: string): { id: number; raw: any } | null => {
  if (!dbPath || !existsSync(dbPath)) return null
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const row = db
      .prepare(
        "SELECT id, value FROM credential WHERE label = ? AND active = 1 ORDER BY time_updated DESC, id DESC LIMIT 1",
      )
      .get(serverName) as CredentialRow | undefined
    if (!row || typeof row.value !== "string") return null
    const raw = JSON.parse(row.value)
    if (!raw || raw.type !== "oauth" || typeof raw.access !== "string" || !raw.access) return null
    return { id: row.id, raw }
  } catch {
    return null
  } finally {
    db?.close()
  }
}

const asStored = (row: { id: number; raw: any }): StoredCredential => {
  const metadata = row.raw.metadata && typeof row.raw.metadata === "object" ? row.raw.metadata : {}
  const discovery = metadata.discovery && typeof metadata.discovery === "object" ? metadata.discovery : {}
  const authorizationServer =
    discovery.authorizationServer && typeof discovery.authorizationServer === "object"
      ? discovery.authorizationServer
      : {}
  const client = metadata.client && typeof metadata.client === "object" ? metadata.client : {}
  const rawTokenType = typeof metadata.tokenType === "string" ? metadata.tokenType.trim() : ""
  const tokenEndpoint =
    typeof authorizationServer.token_endpoint === "string" && authorizationServer.token_endpoint
      ? authorizationServer.token_endpoint
      : typeof discovery.token_endpoint === "string"
        ? discovery.token_endpoint
        : typeof metadata.issuer === "string"
          ? `${metadata.issuer.replace(/\/$/, "")}/.well-known/oauth-authorization-server`
          : undefined
  return {
    access: row.raw.access,
    tokenType: rawTokenType || "Bearer",
    expires: typeof row.raw.expires === "number" ? row.raw.expires : null,
    refresh: typeof row.raw.refresh === "string" ? row.raw.refresh : undefined,
    tokenEndpoint,
    clientId: typeof client.client_id === "string" ? client.client_id : undefined,
    clientSecret: typeof client.client_secret === "string" ? client.client_secret : undefined,
    scope: typeof metadata.scope === "string" ? metadata.scope : undefined,
    resource: typeof discovery.resource === "string" ? discovery.resource : undefined,
  }
}

const persist = (dbPath: string, id: number, raw: unknown): void => {
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(dbPath)
    db.exec("PRAGMA busy_timeout = 1000")
    db.prepare("UPDATE credential SET value = ?, time_updated = ? WHERE id = ?").run(
      JSON.stringify(raw),
      Date.now(),
      id,
    )
  } catch {
    // OpenCode puede tener la BD ocupada: el token renovado se usa en memoria.
  } finally {
    db?.close()
  }
}

/** Credencial vigente, renovando con el refresh token si ha caducado. */
export const effectiveOAuthCredential = async (
  serverName: string,
  dbPath: string = defaultDbPath(),
): Promise<StoredCredential | null> => {
  const row = readRow(serverName, dbPath)
  if (!row) return null
  const credential = asStored(row)
  if (credential.expires == null || Date.now() < credential.expires - 60_000) return credential
  if (!credential.refresh || !credential.tokenEndpoint || !credential.clientId) return null

  try {
    let endpoint = credential.tokenEndpoint
    if (endpoint.includes("/.well-known/")) {
      const discovery = await fetch(endpoint, { headers: { accept: "application/json" } })
      if (!discovery.ok) return null
      const metadata: any = await discovery.json()
      if (typeof metadata?.token_endpoint !== "string") return null
      endpoint = metadata.token_endpoint
    }
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: credential.refresh,
      client_id: credential.clientId,
    })
    if (credential.clientSecret) body.set("client_secret", credential.clientSecret)
    if (credential.scope) body.set("scope", credential.scope)
    if (credential.resource) body.set("resource", credential.resource)
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body,
    })
    if (!response.ok) return null
    const token: any = await response.json()
    if (typeof token?.access_token !== "string" || !token.access_token) return null

    const expires = Date.now() + (Number(token.expires_in) > 0 ? Number(token.expires_in) * 1000 : 3_600_000)
    const tokenType = typeof token.token_type === "string" ? token.token_type : credential.tokenType
    const refreshed: StoredCredential = {
      ...credential,
      access: token.access_token,
      refresh: typeof token.refresh_token === "string" ? token.refresh_token : credential.refresh,
      tokenType,
      expires,
    }
    persist(dbPath, row.id, {
      ...row.raw,
      access: refreshed.access,
      refresh: refreshed.refresh,
      expires,
      metadata: { ...(row.raw.metadata ?? {}), tokenType },
    })
    return refreshed
  } catch {
    return null
  }
}

/** Credencial OAuth vigente de OpenCode para un MCP remoto, sin exponer secrets en errores. */
export const readOAuthCredential = async (
  serverName: string,
  dbPath: string = defaultDbPath(),
): Promise<StoredCredential | null> => effectiveOAuthCredential(serverName, dbPath)

export const authorizationHeaderForServer = async (
  serverName: string,
  dbPath?: string,
): Promise<string | null> => {
  const credential = await effectiveOAuthCredential(serverName, dbPath)
  return credential ? `${credential.tokenType} ${credential.access}` : null
}

/** Añade el Authorization del store a una config remota si no trae uno. */
export const withAuthorizationHeader = async <T extends { headers?: Record<string, string> }>(
  serverName: string,
  config: T,
): Promise<T> => {
  const headers = config.headers ?? {}
  if (Object.keys(headers).some((key) => key.toLowerCase() === "authorization")) return config
  const authorization = await authorizationHeaderForServer(serverName)
  if (!authorization) return config
  return { ...config, headers: { ...headers, Authorization: authorization } }
}
