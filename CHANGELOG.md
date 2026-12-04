# Changelog

All notable changes to this project are documented here.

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
