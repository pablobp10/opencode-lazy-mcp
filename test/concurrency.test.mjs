// Verifica el semáforo y la cola FIFO sin depender de MCP reales.
import { Semaphore } from "../src/concurrency.ts"

const assert = (cond, message) => {
  if (!cond) throw new Error("FAIL: " + message)
  console.log("OK  " + message)
}

const sem = new Semaphore(2, 3)
let active = 0
let maxActive = 0
const results = []

const workers = Array.from({ length: 5 }, (_, index) =>
  (async () => {
    const release = await sem.acquire()
    active += 1
    maxActive = Math.max(maxActive, active)
    await new Promise((resolve) => setTimeout(resolve, 50))
    active -= 1
    release()
    results.push(index)
  })(),
)

await Promise.all(workers)
assert(maxActive <= 2, "nunca supera el límite de concurrencia")
assert(results.length === 5, "todas las tareas terminan")

const full = new Semaphore(1, 0)
const first = await full.acquire()
let rejected = false
try {
  await full.acquire()
} catch (error) {
  rejected = /cola llena/.test(String(error))
}
first()
assert(rejected === true, "cola llena falla rápido")

console.log("CONCURRENCY OK")
