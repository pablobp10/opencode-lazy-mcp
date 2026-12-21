> 🌐 Languages: English | [Español](README.es.md)

![opencode-lazy-mcp](docs/banner.en.svg)

<div align="center">
  <a href="https://star-history.com/#pablobp10/opencode-lazy-mcp&Date">
    <img src="https://api.star-history.com/svg?repos=pablobp10/opencode-lazy-mcp&type=Date" alt="Star history chart" width="50%">
  </a>
</div>

<p align="center">
  <img src="https://img.shields.io/npm/v/opencode-lazy-mcp?color=3F51B5&style=flat-square&label=npm" alt="npm">
  <img src="https://img.shields.io/badge/engine-OpenCode%20V2-00BCD4?style=flat-square" alt="OpenCode V2">
  <img src="https://img.shields.io/badge/build-tests%20pass-4CAF50?style=flat-square" alt="tests">
  <img src="https://img.shields.io/badge/license-MIT-FF4081?style=flat-square" alt="MIT">
  <img src="https://img.shields.io/badge/built%20with-AI-8E44AD?style=flat-square" alt="Built with AI">
  <img src="https://img.shields.io/badge/where-Termux%20%2F%20Android-3F51B5&style=flat-square" alt="platform">
</p>

<div align="center">
  <img src="https://user-images.githubusercontent.com/73097560/115834477-dbab4500-a447-11eb-908a-139a6b914685.gif" width="100%">
</div>

> **In one sentence:** your MCP servers stop using RAM while idle, and the agent keeps calling `tools.<server>.<tool>` as if nothing changed.

---

## 💡 What problem does it solve?

| 👀 Plain English | 🔧 Technical |
|---|---|
| You have 34 MCPs configured. Even when unused, they stay there, consuming memory like 34 fridges running. On a phone this is noticeable: less RAM for the local model. | Each `type: local` MCP is a **persistent child process** that OpenCode starts during setup and keeps alive over stdio for the whole session. 34 entries → 18–32 real processes (dispatcher → `npx` → server → Python bridge), with 0.6–4.4 GiB RSS. |
| With this plugin, the fridges are off. When you need one, it turns on by itself, gets used, and shuts down after a while. | The plugin sets `disabled: true` in each MCP config via `ctx.mcp.transform`, and registers the tools itself under the **same namespace**, executing them with its own stdio MCP client. |

**Result:** no profile changes, no agent changes, no tool changes. Just fewer live processes.

---

## 🧠 How it works

```text
   OpenCode              Plugin                     Real MCP server
   (agent)             (lazy-mcp)                  (child process)
      │                   │                               │
      │ tools.github.*    │                               │  ⏰ asleep
      ├──────────────────►│                               │
      │                   │  spawn + initialize           │
      │                   ├──────────────────────────────►│  ⚡ wakes up
      │                   │  tools/call (JSON-RPC)        │
      │                   │◄──────────────────────────────┤
      │  real result      │                               │
      │◄──────────────────┤  idleTimeoutMs → SIGTERM      │  💤 goes back to sleep
```

| Step | 👀 Plain English | 🔧 Technical |
|---|---|---|
| 1 | Waits for OpenCode to register the MCPs. | The plugin loads before they exist; it polls `editor.list()` inside `ctx.mcp.transform` until configs appear (max. 60 s). |
| 2 | Turns on each fridge, checks it works, then closes it. | Health check with `initialize` + `tools/list` over stdio (**local**) or HTTP (**remote**, Streamable HTTP or legacy SSE, with OAuth token from OpenCode when present). Only responsive servers are marked healthy. |
| 3 | Keeps failed fridges on and disables only healthy ones. | Servers without a successful health check are **not added to `disabled`**: OpenCode keeps managing them normally. |
| 4 | Puts the buttons back in the usual place. | `ctx.tool.transform` registers healthy servers' tools with `options.namespace = <server>`, i.e. `tools.<server>.<tool>`. |
| 5 | When you press a button, checks permissions and runs it. | `ctx.permission.assert` with action `<server>_<tool>`; then direct `tools/call`. If the client died, it is discarded and retried once. |
| 6 | If the server announces changes, schemas are refreshed. | `notifications/tools/list_changed` triggers `tools/list` + `ctx.tool.reload()`, without restarting OpenCode. |
| 7 | If the server asks you to confirm something, a form appears. | `elicitation/create` (form mode) over stdio, Streamable HTTP, legacy SSE or the broker is mapped to `ctx.session.form` and the answer returns to the server. Without the form API or for unsupported schemas it answers `cancel`. |

> **Design note:** the health check runs on every startup, so a server that failed before can recover and vice versa. The resulting catalog is stored in `storage` (not in config), to avoid polluting your `opencode.json`. Failures are logged as `[lazy-mcp] health check failed for <name>`.

---

## 🧩 Installation

### 1. npm package

```sh
npm install -g opencode-lazy-mcp
```

### 2. Enable in OpenCode

Add the plugin to the **config of the project you work in**:

```jsonc
{
  "plugins": ["opencode-lazy-mcp"]
}
```

Or, if developing from the repo:

```jsonc
{
  "plugins": ["/path/to/opencode-lazy-mcp"]
}
```

> **Important:** plugin config is **per project**. If you work in another directory, the plugin is not loaded there. If you want it everywhere, add the entry to `~/.config/opencode/opencode.json`.

You can also use the CLI: `opencode plugin add opencode-lazy-mcp`.

---

## ⚙️ Configuration

```jsonc
{
  "plugins": [
    {
      "package": "opencode-lazy-mcp",
      "options": {
        "servers": ["github", "rea", "chrome-devtools"],
        "idleTimeoutMs": 300000
      }
    }
  ]
}
```

| Option | 👀 Plain English | 🔧 Technical | Default |
|---|---|---|---|
| `servers` | Which fridges you want managed. If omitted, all local ones. | Filters names returned by `ctx.mcp.list()`; only accepts `type: local` with a `command` array. | all local MCPs |
| `idleTimeoutMs` | How long after use before an MCP shuts down. | `unref()` timer per server; when it expires, `client.close()` (SIGTERM). | `300000` (5 min) |
| `healthConcurrency` | How many MCPs are checked at startup at once when the cache path is enabled. | Worker pool with limit (1–32) over the server queue; workers use `Promise.all`. | `16` |
| `coldStartBatchSize` | How many MCPs OpenCode connects at once on a cold start. | Every server starts disabled; each batch is enabled with `mcp.transform` + `reload`, checked, and healthy ones are disabled again before the next batch. Failed ones stay connected. | `2` |
| `coldStartBatchTimeoutMs` | Max wait for a batch to stop being `pending`. | Polls `mcp.list()` every 100 ms; if statuses are unavailable, it probes immediately. | `30000` |
| `verify` | Always verify or trust a recent check. | `"always"` tests each MCP on every startup; `"cached"` reuses `health` while not expired. | `"cached"` |
| `healthTtlMs` | How long health cache lasts with `verify: "cached"`. | Compares timestamp and config hash; if changed, verifies again. | `86400000` (24 h) |
| `enforcePermissions` | Respect OpenCode `deny` rules for MCPs. | `ctx.permission.assert` before executing each proxy tool. | `true` |
| `sharedBroker` | Reuse one MCP process across locations/sessions. | Broker client over Unix socket; daemon manages processes and idle timeout. | `true` |
| `maxConcurrentCalls` | How many simultaneous calls per MCP. | FIFO semaphore with queue; prevents overloading slow servers. Direct stdio and legacy SSE clients serialize calls per connection (one in flight). | `4` |
| `maxQueuedCalls` | How many calls may wait in queue per MCP. | If full, the call fails fast with `MCP busy`. | `16` |
| `lazyFromCache` | Opt-in fast path: trust a fresh health cache so cached MCPs never start. | Skips probing while health cache is fresh and tool schemas are stored. Disabled by default so every startup goes through the batched cold start. | `false` |
| `readMcpServers` | Also manage MCPs declared in `mcpServers` (Claude Desktop style) from the config file. | Reads `opencode.json`/`.jsonc` from the project and global config, normalizes them and exposes their tools lazily even though OpenCode does not register them. | `true` |
| `toolInclude` / `toolExclude` | Glob filters for exposed tool names, globally. | `include` wins over `exclude`; supports `*` and `?`. | none |
| `serverTools` | Per-server tool filters. | `{ server: { include?, exclude? } }`; overrides global filters for that server. | none |
| `maxLifetimeMs` | Recycle an MCP after this total age, even if active. | Lifetime timer closes the client and it restarts on next call. | `0` (off) |
| `callTimeoutMs` | Hard timeout per tool call. | `Promise.race` wrapper around `callTool`. | `0` (off) |
| `maxRetries` | Retries after a failed call. | Rebuilds the client between attempts, then parks the server if configured. | `1` |
| `retryBackoffMs` | Base backoff between retries. | Exponential: `base * 2^(attempt-1)`. | `200` |
| `parkAfterFailures` | Consecutive failures before parking a server. | Parked servers refuse calls until `parkedRetryMs` elapses. | `3` |
| `parkedRetryMs` | Wait before retrying a parked server. | Timestamp-based gate in `clientFor()`. | `300000` (5 min) |
| `sanitizeResults` | Strip invisible Unicode tag characters from results. | Removes `U+E0000–U+E007F` (prompt-injection smuggling). | `true` |
| `statusCommand` | Register the status slash command. | Was removed from docs; opt-in only. | `false` |
| `statusCommandName` | Name of the status command. | Renames `/lazy-mcp-status`. | `lazy-mcp-status` |
| `permissionResource` | Resource passed to `permission.assert`. | Default `*` so rules target the normalized action. | `*` |
| `permissionSave` | Patterns saved on “Allow always”. | Persisted with `permission.assert`. | `["*"]` |
| `permissionMetadata` | Include server/tool detail in the permission prompt. | Passed as `metadata` (not matched by rules). | `true` |
| `normalizePermissionNames` | Normalize names to `[A-Za-z0-9_-]` for permissions. | Dots and other characters become `_`, matching OpenCode. | `true` |

---

## ✅ Tests

| Test | 👀 Plain English | 🔧 Command / result |
|---|---|---|
| Syntax | That the code has no writing errors. | `node --experimental-strip-types --check src/*.ts` → OK |
| stdio client | That it can speak JSON-RPC and detect changes. | `initialize`/`tools/list`/`tools/call` + `notifications/tools/list_changed` → OK |
| HTTP client | That it works with remote MCPs. | Fake HTTP server with `mcp-session-id` and SSE → `HTTP:hola` |
| Robustness | That a dead process does not hang for 60 s. | `exit` marks `failure` and the call fails instantly → OK |
| Full plugin | Permissions, status command, healthy/failed and real result. | `npm test` → 28 assertions OK |
| Shared broker | One daemon manages MCPs across locations. | `broker.test.mjs` → `BROKER OK` |
| Server compatibility | `stdio`/`http`/`sse` config formats, OAuth remotes and legacy SSE. | `server-compat.test.mjs` → `TODO OK` |
| OAuth refresh | Renews an expired token and persists the rotated credential. | `oauth-refresh.test.mjs` → `OAUTH REFRESH OK` |
| Elicitation | Server confirmation requests become session forms and return the answer. | `elicitation.test.mjs` → `ELICITATION OK` |
| Load in OpenCode | That the host recognizes it as a plugin. | `opencode plugin list` → `opencode-lazy-mcp  0.1.7  opencode-lazy-mcp` |

The test uses a simulated `ctx` (`mcp`, `tool`, `storage`) and a real stdio MCP server, so it does not depend on network or loaded models.

---

## ⚠️ Limitations (honesty before magic)

| 👀 Plain English | 🔧 Technical |
|---|---|
| OAuth refresh needs a refresh token and a token endpoint. | `local` (stdio) and `remote` (Streamable HTTP and legacy SSE) are managed. For OAuth remotes the plugin reads OpenCode's credential store, renews an expired access token via `grant_type=refresh_token` and writes the rotated credential back. It does not perform the interactive authorization flow: if the refresh token is revoked or the server requires a client secret/DPoP, re-authorize in OpenCode. `mcpServers` configs (`stdio`/`http`/`sse`, `command`/`args`/`env`) are normalized by the doctor and, with `readMcpServers`, exposed live by the plugin too. |
| Startup takes a few seconds; with many MCPs it is deliberately staggered. | Cold start loads `coldStartBatchSize` MCPs at a time (2 by default), checks each batch and disables healthy ones before continuing. The old cache fast path is opt-in with `lazyFromCache: true`. |
| Form elicitation needs OpenCode's session form API. | Requires an OpenCode host that exposes `ctx.session.form` (verified with OpenCode v2.5.1); older hosts answer `cancel`. URL-mode elicitation is not supported and is answered with `cancel`. |
| An `npx` server leaves orphan processes. | The stdio client launches the process in its own group and kills the whole group (`SIGTERM`, then `SIGKILL`). |
| A very old server might not be understood. | Handshake negotiates `protocolVersion: 2025-11-25`. |
| On Android, directory watching is not supported. | OpenCode watches `src/*.ts` with the `node` backend; directories report `watcher backend not supported`, but plugin loading works (verified in the log). |

---

## 📁 Structure

```text
opencode-lazy-mcp/
├── docs/banner.svg       # visual header (Material style)
├── src/
│   ├── index.ts          # plugin: config, health, permissions, command, metrics
│   ├── elicitation.ts    # MCP elicitation types, capability and form mapping
│   ├── mcp-client.ts     # stdio MCP client + common types (process groups)
│   ├── http-client.ts    # Streamable HTTP MCP client (JSON / SSE)
│   ├── broker.ts         # shared daemon managing MCP processes
│   └── broker-client.ts  # broker client over Unix socket
├── test/
│   ├── plugin.test.mjs   # full plugin with simulated ctx
│   ├── http-client.test.mjs # fake HTTP server (session + event stream)
│   ├── broker.test.mjs   # shared broker against a real MCP
│   ├── elicitation.test.mjs # elicitation across stdio/HTTP/SSE/broker and forms
│   ├── mock-mcp.cjs      # test stdio server
│   ├── mock-elicit.cjs   # test stdio server that requests elicitation
│   └── mock-exit.cjs     # server that dies after initialize
├── .github/workflows/ci.yml # build + tests on every push/PR
├── package.json
├── tsconfig.json
└── README.md
```

---

## 🚀 Publication

- **GitHub:** `github.com/pablobp10/opencode-lazy-mcp`
- **npm:** `opencode-lazy-mcp`

The package publishes `src/` as-is (TypeScript). OpenCode loads it directly from the `.` export, like local plugins.

---

## 🤖 Built with AI

> [!NOTE]
> This repository was developed with AI assistance and human review. Code, tests and documentation are validated with `npm test` before publishing.

---

## 💖 Support

Support is optional and simple:

- Any donation is acknowledged in the project.
- Any subscription gets priority handling for issues (best-effort).

### Support links

- [GitHub Sponsors](https://github.com/sponsors/pablobp10)
- [Ko-fi](https://ko-fi.com/pablobp10)

Sponsor recognition and issue priority are automated with GitHub Actions.

<!-- sponsors -->
<!-- sponsors -->

---

## 🔐 Permissions

Proxy tools assert `<server>_<tool>` actions, so you can control them with OpenCode V2 rules:

```jsonc
{
  "permissions": [
    { "action": "github_*", "resource": "*", "effect": "deny" },
    { "action": "github_get_issue", "resource": "*", "effect": "allow" }
  ]
}
```

Actions are normalized to letters, digits, `_` and `-`. Use `enforcePermissions: false` only if you intentionally want no per-tool control.

The full option schema is available at [`docs/plugin-options.schema.json`](docs/plugin-options.schema.json) for editor tooling.

---

## 🩺 Doctor

```sh
npx opencode-lazy-mcp doctor --config ./opencode.json --json
```

Checks config, discovers MCP servers, lists exposed tools and prints copy-pasteable permission actions. Exit code is `1` on errors.

---

## 🤝 Contributing

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) and [CHANGELOG.md](CHANGELOG.md).

---

## 📄 License

MIT — you can use, modify and publish it; just keep the copyright notice.

<div align="center">

**opencode-lazy-mcp** — Built with AI and ❤️

[![Stars](https://img.shields.io/github/stars/pablobp10/opencode-lazy-mcp?style=social)](https://github.com/pablobp10/opencode-lazy-mcp/stargazers)
[![Forks](https://img.shields.io/github/forks/pablobp10/opencode-lazy-mcp?style=social)](https://github.com/pablobp10/opencode-lazy-mcp/network/members)
[![Issues](https://img.shields.io/github/issues/pablobp10/opencode-lazy-mcp?style=social)](https://github.com/pablobp10/opencode-lazy-mcp/issues)

</div>
