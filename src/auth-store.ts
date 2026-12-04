import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

export type StoredCredential = {
  access: string
  tokenType: string
  expires: number | null
}

const defaultDbPath = (): string =>
  process.env.OPENCODE_AUTH_DB || join(homedir(), ".local", "share", "opencode", "opencode-stable.db")

/** Lee la credencial OAuth vigente de OpenCode para un MCP remoto, sin devolver secrets en errores. */
export const readOAuthCredential = (serverName: string, dbPath: string = defaultDbPath()): StoredCredential | null => {
  if (!dbPath || !existsSync(dbPath)) return null
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const row = db
      .prepare(
        "SELECT value FROM credential WHERE label = ? AND active = 1 ORDER BY time_updated DESC, id DESC LIMIT 1",
      )
      .get(serverName) as { value?: unknown } | undefined
    if (!row || typeof row.value !== "string") return null
    const parsed = JSON.parse(row.value)
    if (!parsed || parsed.type !== "oauth" || typeof parsed.access !== "string" || !parsed.access) return null
    const expires = typeof parsed.expires === "number" ? parsed.expires : null
    if (expires != null && Date.now() >= expires) return null
    const metadata = parsed.metadata && typeof parsed.metadata === "object" ? parsed.metadata : {}
    const rawTokenType = typeof metadata.tokenType === "string" ? metadata.tokenType.trim() : ""
    return { access: parsed.access, tokenType: rawTokenType || "Bearer", expires }
  } catch {
    return null
  } finally {
    db?.close()
  }
}

/** Construye el header Authorization para el doctor usando el store de OpenCode. */
export const authorizationHeaderForServer = (serverName: string, dbPath?: string): string | null => {
  const credential = readOAuthCredential(serverName, dbPath)
  return credential ? `${credential.tokenType} ${credential.access}` : null
}
