import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const dir = mkdtempSync(join(tmpdir(), "lazy-mcp-doctor-"))
const mock = resolve(process.cwd(), "test/mock-mcp.cjs")
const configPath = join(dir, "opencode.json")

writeFileSync(
  configPath,
  JSON.stringify(
    {
      $schema: "https://opencode.ai/config.json",
      plugins: [{ package: "opencode-lazy-mcp", options: { sharedBroker: false, verify: "always" } }],
      mcp: {
        servers: {
          stub: { type: "local", command: [process.execPath, mock] },
        },
      },
    },
    null,
    2,
  ),
)

const { runDoctor } = await import("../src/doctor.ts")

const logs = []
const original = console.log
console.log = (...args) => logs.push(args.join(" "))
try {
  const result = await runDoctor(["--config", configPath, "--json"])
} finally {
  console.log = original
}

const output = JSON.parse(logs.join("\n"))
assert.equal(output.ok, true)
assert.equal(output.config, configPath)
assert.equal(output.options.sharedBroker, false)
assert.equal(output.servers.length, 1)
assert.equal(output.servers[0].ok, true)
assert.deepEqual(output.servers[0].tools, ["echo"])
assert.deepEqual(output.servers[0].actions, ["stub_echo"])

console.log("DOCTOR OK")
