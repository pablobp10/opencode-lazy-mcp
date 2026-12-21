# Changelog

All notable changes to this project are documented here.

## [Unreleased]

### Added
- `brokerTimeoutMs` option (default `300000`; `0` disables) for broker operations.

### Fixed
- Broker timeouts now start when an operation begins running instead of while it waits behind other calls, and timeout errors name the slow server/tool.
- The operation deadline stops when the Model Context Protocol (MCP) response returns, before the notification-settling wait; on timeout the broker aborts the request before releasing the per-server lock. Local stdio servers are terminated and replaced; remote timeout errors state that the outcome is unknown and the remote call may still run. Timed-out calls are not retried.
- A broker timeout no longer closes the shared broker client, so queued calls continue and only the timed-out call counts toward `parkAfterFailures`; a later success clears the park timer.
- The broker socket moved to `broker-v2.sock`, so clients never reuse an older already-running broker without timeout support.

## [0.1.23] - 2026-12-15

### Fixed
- `idleTimeoutMs` now reaches the shared broker. It was hardcoded to 300000 there, so managed MCPs slept after five minutes whatever the option said.

### Changed
- The TUI overlay released in 0.1.20–0.1.22 is not part of this line; it lives on the `tui` branch.

## [0.1.19] - 2026-12-07

### Fixed
- Any health-check failure now leaves the MCP enabled so OpenCode can surface the real error: the fast-path cache route, the 5-second sync and per-batch handling explicitly re-enable non-healthy servers.

## [0.1.18] - <PII type="DATE" id="43"/>

### Fixed
- The config sync re-disables manageable MCPs that are re-enabled or injected by other plugins (including remote builtins like `gh_grep`) when they appear in `mcp.transform`.

## [0.1.17] - Dec 05 2026

### Added
- Compatibility with server-style MCP configs: `stdio`/`http`/`sse` types, `command`/`args`/`env` fields and Claude Desktop `mcpServers` sections are normalized for the doctor and the plugin.
- The plugin now manages OAuth remote MCPs by reading the current token from OpenCode's credential store, and supports legacy SSE transport (event `endpoint` plus POST to that URL) for local, remote, broker and doctor clients.
- Expired OAuth access tokens are renewed with `grant_type=refresh_token` using the stored refresh token; the rotated credential is written back to OpenCode's credential store.
- `readMcpServers` (default `true`) makes the plugin read `mcpServers` from the project/global config file and expose those tools lazily, even though OpenCode does not register them.

### Fixed
- The 5-second config sync no longer drops file-sourced `mcpServers` that OpenCode does not list, and servers added at runtime are now included by the tool registration transform.

## [0.1.16] - 2026-12-04

### Added
- Cold start loads MCPs in configurable batches (`coldStartBatchSize`, default 2, and `coldStartBatchTimeoutMs`, default 30000): each batch is enabled, checked, and healthy servers are disabled before the next one. Failed servers stay connected under OpenCode's normal management.
- `lazyFromCache` is now opt-in (default `false`); the previous cache fast path is enabled explicitly with `lazyFromCache: true`.

### Fixed
- The doctor sends the OAuth `Authorization` header from OpenCode's credential store, so authenticated remote MCPs no longer report a false 401.
- Stale `catalog`/`health` entries for MCPs absent from the current config (e.g. `gh_grep` injected by another plugin) are discarded.

## [0.1.15] - 2026-12-02

### Fixed
- Cached-healthy MCPs are disabled before OpenCode's first reload, so they no longer spawn briefly at startup.

## [0.1.14] - 2026-12-02

### Added
- Normalized per-tool permission actions (`<server>_<tool>`) configurable via `permissionResource`, `permissionSave`, `permissionMetadata` and `normalizePermissionNames`.
- Runtime option validation with `parseOptions`, unknown-key warnings and a published JSON Schema (`docs/plugin-options.schema.json`).
- `npx opencode-lazy-mcp doctor` CLI for checking config, plugin options and MCP connectivity without starting OpenCode.

## [0.1.13] - 2026-12-02

### Added
- Schema-cache lazy start, global/per-server tool filters with globs, tool-call timeouts, exponential retries with parked servers, result sanitization, client max lifetime, and an opt-in configurable status command.
- All plugin features are now configuration options (see README).

### Fixed
- Stale broker lock with a recycled PID no longer blocks every health check. The lock is discarded when the socket is unreachable, so the broker respawns and MCPs get disabled again.

## [0.1.11] - 2026-12-01

### Changed
- Pinned `@opencode/plugin` to 2.4.3.
- Added `SECURITY.md`.
- Replaced unsupported sponsor webhook trigger with scheduled README sync.

## [0.1.10] - 2026-11-30

### Added
- Per-MCP concurrency semaphore and FIFO queue.
- `maxConcurrentCalls` and `maxQueuedCalls` options.

## [0.1.9] - 2026-11-30

### Added
- Shared broker for MCP processes.
- Process groups, CI packaging, live config, finer permissions, compiled JS and smart health cache.

## [0.1.6] - 2026-11-29

### Added
- Client recovery and retry.
- Permission enforcement.
- Streamable HTTP client for remote MCPs.
- `/lazy-mcp-status` command.
- Health cache and schema refresh on `tools/list_changed`.

## [0.1.3] - 2026-11-28

### Added
- Per-server health check.
- Failed servers remain under OpenCode management.

## [0.1.2] - 2026-11-27

### Added
- Direct stdio MCP client calls without retry prompt.
