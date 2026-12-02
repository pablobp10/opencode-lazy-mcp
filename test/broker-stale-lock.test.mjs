// Regresión: lock con PID vivo que NO es el broker (PID reciclado) + socket muerto.
// El plugin debe descartar el lock y levantar un broker nuevo.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"

const dir = mkdtempSync(path.join(os.tmpdir(), "lazy-mcp-stale-lock-"))
process.env.XDG_RUNTIME_DIR = dir

const { ensureBroker, brokerSocketPath } = await import("../src/broker-client.ts")

const assert = (cond, message) => {
  if (!cond) throw new Error("FAIL: " + message)
  console.log("OK  " + message)
}

const socketPath = brokerSocketPath()
// PID de este proceso: vivo, pero no es un broker.
writeFileSync(socketPath + ".lock", String(process.pid))
// Socket heredado que ya no escucha.
writeFileSync(socketPath, "stale")

try {
  const result = await ensureBroker()
  assert(result === socketPath, "recupera el lock obsoleto y reutiliza la ruta del socket")

  await new Promise((resolve, reject) => {
    const probe = net.createConnection(socketPath)
    probe.on("connect", () => {
      probe.end()
      resolve()
    })
    probe.on("error", reject)
  })
  assert(true, "el broker nuevo responde en el socket")
} finally {
  try {
    const pid = Number(readFileSync(socketPath + ".pid", "utf8"))
    if (pid) process.kill(pid, "SIGTERM")
  } catch {
    /* ya no está vivo */
  }
  rmSync(dir, { recursive: true, force: true })
}

console.log("STALE LOCK OK")
