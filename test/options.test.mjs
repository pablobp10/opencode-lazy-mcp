import assert from "node:assert/strict"

const { matchesTool, shouldExposeTool, sanitizeOutput, permToken } = await import("../src/index.ts")
const { parseOptions } = await import("../src/options.ts")

assert.equal(matchesTool("create_issue", ["create_*"]), true)
assert.equal(matchesTool("delete_issue", ["create_*"]), false)
assert.equal(matchesTool("echo", ["echo"]), true)
assert.equal(shouldExposeTool("srv", "echo", undefined, ["ech*"], undefined), false)
assert.equal(shouldExposeTool("srv", "echo", ["echo"], ["echo"], undefined), true)
assert.equal(shouldExposeTool("srv", "echo", undefined, undefined, { srv: { exclude: ["echo"] } }), false)
assert.equal(sanitizeOutput("hola\u{E0001}mundo"), "holamundo")

console.log("OPTIONS OK")

assert.equal(permToken("mcp.atlassian", true), "mcp_atlassian")
assert.equal(parseOptions({}).verify, "cached")
assert.equal(parseOptions({ verify: "always" }).verify, "always")
assert.deepEqual(parseOptions({}).permissionSave, ["*"])
assert.throws(() => parseOptions({ idleTimeoutMs: "x" }), /opción inválida/)

console.log("OPTIONS VALIDATION OK")
