# Changelog

Changes are recorded by package version. Version numbers follow Semantic Versioning;
during 0.x development, breaking changes increment the minor version.

## [Unreleased]
- Expose bounded process and tool state on verified strict session failures, with separate checks for a live error and a stored record.

- Report first-call progress on strict tool session errors. Attach bounded Antigravity ACP rejection facts for failed declarations, permissions and updates without copying private payloads or changing tool authorization.

## [0.8.0] - 2026-12-27

- Add strict v1 for Antigravity on POSIX with agy 1.6.4, read-only Google login, `gemini-helium-medium` and a single loopback HTTP MCP server. Verify model selection, session identity, tool calls, results and independent recovery evidence.
- Antigravity adapter v3 requests file-based OAuth storage in isolated ACP sessions and their login checks. A private cached login file is required. Refreshes stay in a disposable copy, preventing writes through to the source and avoiding macOS login keychain creation during token refresh. Regenerate older Antigravity plans. Print mode keeps its existing login behavior.
- Add opt-in `recover_notice` for one independently verified, same-session read of a result and a declined request when both native echoes are missing. Record late notice echoes separately and keep the original deadline.
- Add opt-in `toolRecovery.onPending: "request_read"` for strict sessions. A blocked successor can receive a verified non-execution notice so the agent can request the original result without repeating a callback.
- Distinguish explicit local MCP cancellation, bridge closure, disconnection, concurrency and invalid requests in bounded diagnostics.
- Support Cursor CLI `2026.12.23-045d656` additively with Cursor adapter version 8 (recreate older plans), retaining all prior reviewed builds (`2026.07.23-e383d2b`, `2026.10.22-27dcf5f`, `2026.12.04-3564be9`, `2026.12.14-b001b4d`, `2026.12.15-99da7c2`) and v6 explicit MCP support, plus regression tests for all allowlisted builds, `status --format json` error responses, POSIX login-shell (`-ilc`) rc suppression, and newly introduced `CURSOR_*` / `GROK_BUILD_*` credential/helper variable protection. The optional `nativeStallTimeoutMs` preload remains pinned to `2026.07.23-e383d2b` and fails closed on newer bundles.
- Adapt the `pi` adapter for `@earendil-works/pi-coding-agent@1.11.0` while preserving backward compatibility with `1.10.0`: switch `workspace-write` `guard.mjs` file confinement from `tool_call` path re-parsing to wrapped `createWriteToolDefinition`/`createEditToolDefinition` `operations` with dangling-symlink resolution, closing `1.11.0` `@`-prefix, Unicode-space, and `edit` candidate-spelling symlink escapes as well as `file://` URL and dangling-symlink writes.
- Bump Pi adapter version to `2` (recreate older plans) and expand `tests/pi.test.mjs` and `tests/native-pi.mjs` regression coverage for both `1.10.0` and `1.11.0`.

## [0.7.1] - 2026-12-20

- Emit a bounded ACP tool rejection diagnostic after revocation. Preserve the existing failure and enforcement rules. The diagnostic omits tool names, titles, identifiers, arguments and raw packets. It distinguishes an unlisted grant on one server from an unknown tool even when another server has listed its tools.

## [0.7.0] - 2026-12-20

- Report verified Antigravity ACP terminal usage with optional cache writes. Normalize separate cache counts only when the native total matches exactly. Treat updates as corroboration only. Missing or inconsistent counters leave usage unknown without changing tool behavior.
- Add opt-in session-bounded tool delivery for strict Cursor, Claude Code and Codex runs. A dedicated zero-argument tool can read the last frozen result once. Its native completion has separate evidence and never replays an application callback.
- Bind recovery runs to a single live session before startup. Reject missing, mismatched or reused session callbacks.
- Validate recovery schemas before opening the endpoint. Respect synchronous revocation at receipt and host clock boundaries. A verified match cannot also be recorded as unconfirmed on revocation.
- Accept one native ChatGPT login notification while waiting for an independent account response. Reject account changes during execution.
- Recognize structured reconnect and retry notifications in stream-json diagnostics. These events cannot release a pending call or extend its deadline.

## [0.6.0] - 2026-12-19

- Antigravity adapter v2 selects native ACP for explicit MCP with a cached Google login on POSIX. Recreate older plans. Requests with empty or omitted lists keep print mode, including Gemini API key support.
- Support HTTP grants and named local `stdioMcpServers` with host-only `run(..., { trustedStdioMcp })` bindings. The runtime filters discovery and calls, retains image content, keeps HTTP credentials outside the agent and revokes access on termination. Strict v1 remains unavailable for Antigravity.
- Add ACP protocol, permission, cancellation, packaging and transport tests. Document the new request format and execution boundaries in both READMEs.

## [0.5.1] - 2026-12-19

- Add an optional authenticated loopback endpoint, a single-call strict session API, independent expiry receipts and v1 diagnostic validators. The low-level session API remains available.
- Move MCP declarations, native evidence decoding and model matching to the adapters. Extensions require explicit host approval.
- Add strict v1 support for the pinned Codex App Server with ChatGPT login, an isolated dynamic tool catalog, host-owned loopback credentials and verified call and return evidence. Ordinary Codex runs retain their existing exec route.
- Exercise one inventory application through three simulated protocols and the installed tarball. Verify the native Codex CLI against a local Responses fixture with simulated login.
- Add a separate headless DeepSeek feasibility check for native login, tool isolation, event truncation and large results. Strict support stays disabled.

## [0.5.0] - 2026-12-19

- Add opt-in strict loopback tool sessions with native identity checks, ordered admission and return receipts, a single bounded wait, and redacted phase diagnostics. Cursor Agent and Claude Code subscription encodings have portable fixture coverage. Existing MCP callers retain their original permissions.

## [0.4.2] - 2026-12-16

- Support Cursor CLI `2026.12.15-99da7c2` additively with Cursor adapter version 7 (recreate older plans), retaining all prior reviewed builds (`2026.07.23-e383d2b`, `2026.10.22-27dcf5f`, `2026.12.04-3564be9`, `2026.12.14-b001b4d`) and v6 explicit MCP support, plus regression tests for all allowlisted builds, `status --format json` DPoP metadata redaction, `apiKeySource: "file"` fail-closed validation, and `CURSOR_API_KEY_FILE` operational-env/shell protection. The optional `nativeStallTimeoutMs` preload remains pinned to `2026.07.23-e383d2b` and fails closed on newer bundles.
- Adapt `deepseek-harness` for `@deepseek-ai/dsh@0.3.0-rc.2` while preserving full backward compatibility with `0.2.0-rc.2` and `0.2.2-rc.5`: disable newly added `cli-account` and `upstream-skills` plugins, disable `web-deepseek-api` (eliminating the inactive-plugin stderr warning), and align `main` with the one-attempt execution boundary by disabling `goal`, `goal-round-driver`, `command-goal`, `tool-goal`, `agent-team`, and `tool-agent-team` while retaining required `0.3.0-rc.2` core services (`deepseek-auth`, `session-data-persisted`, `working-directory-context`, `agent-preset-registry`).
- Bump DeepSeek Harness adapter version to `3` (superseding v1 on 0.3/0.4 and maintenance v2 from 0.2.3/0.2.4); recreate older plans. Add mode-matrix regression coverage and native loopback checks for forbidden tools, zero inactive-plugin warnings, and `apply_patch` sandbox boundaries.

## [0.4.1] - 2026-12-15

- Cursor adapter v6 supports per-run HTTP `mcpServers` via the native MCP client and filtered stdio bridge in sandboxed modes. Recreate older plans. No global registration or blanket approval is required.
- Support Cursor CLI `2026.12.14-b001b4d` incrementally with Cursor adapter version 5 (recreate older plans), retaining all prior reviewed builds (`2026.07.23-e383d2b`, `2026.10.22-27dcf5f`, `2026.12.04-3564be9`) and regression tests across all allowlisted builds. The optional `nativeStallTimeoutMs` preload remains pinned to `2026.07.23-e383d2b` and fails closed on newer bundles.

## [0.4.0] - 2026-12-15

- Add a built-in Pi Agent (`pi`) adapter for `@earendil-works/pi-coding-agent` (reviewed against `1.10.0`), supporting isolated `api-key` routing across Responses (`openai-responses`), Anthropic Messages (`anthropic-messages`), and Chat Completions (`openai-completions`), plus `pi-config` using an existing agent directory (`piAgentDir` or `~/.pi/agent`) with explicit models or `model: "configured"`, offline `pi auth check --json --no-refresh` probes, and `reasoningEffort` (`none`→`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`).
- Support `read-only` (`--tools read,grep,find,ls`), `workspace-write`, and `bypass` permission profiles for Pi. In `workspace-write` and `bypass`, a generated runtime extension loaded via `--no-extensions --extension` scrubs credential-shaped environment variables from `bash`/`powershell` tools; `workspace-write` also blocks `write`/`edit` mutations outside the workspace, while documenting that Pi has no built-in OS sandbox for shell commands. Reject `contextMode: "project"` and nonempty `mcpServers`.
- Parse `pi --mode json` streams strictly, requiring a workspace-matching `session` header, terminal assistant `stopReason: "stop"`, `agent_end` (`willRetry: false`), `agent_settled` (`aborted: false`), and clean exit while keeping unknown/incomplete usage and catalog-estimated costs `null`. Add portable tests (`tests/pi.test.mjs`), example configs (`examples/pi-api.json`, `examples/pi-config.json`), schema definitions, and an opt-in loopback native CLI smoke test (`npm run test:pi-native`).
- Default macOS `cursor-login` to preserving the current user's `HOME` / `USERPROFILE` when `harness.useCurrentUserHomeForLogin` is omitted so macOS Keychain works out of the box (matching `claude-subscription` and `agy-login`), while keeping `cursor-api-key` and version probes isolated, Windows explicit opt-in required, and explicit macOS `useCurrentUserHomeForLogin: false` supported with an actionable failure diagnostic. Cursor adapter version is now 4; recreate older plans.
- Improve Cursor Agent stream parser diagnostics so empty stream error or failed result payloads fall back to non-empty error messages.
- Add Cursor Agent regression tests for default macOS real-HOME login, explicit opt-out diagnostics, `stderr` CLI tip notices, fail-closed `stdout` preambles, the `agent` executable alias, and `2026.12.04-3564be9` stream events; document the `HOME/.cursor/sandbox.json` caveat in READMEs.

## [0.3.2] - 2026-12-05

- Support Cursor CLI `2026.12.04-3564be9` with Cursor adapter version 3. Verified native login and a read-only file task on macOS.

## [0.3.1] - 2026-12-02

- Fix the trusted publishing workflow test on Windows by accepting CRLF line endings while retaining its OIDC permission and token safety checks. The release workflow and runtime behavior are unchanged.
- Make the preflight deadline regression test reliably reach the login phase on macOS Node 24.

## [0.3.0] - 2026-12-01

- Add an Antigravity CLI adapter for headless `agy` print mode, with cached Google login, Gemini API keys, per-run permission settings and stream-json results. User state under `~/.gemini` cannot be isolated. On 2026-12-01, one macOS `workspace-write` call with CLI `1.5.20`, `agy-login` and `gemini-4-neon-low` passed through the inherited HTTPS proxy. Windows execution and API-key authentication remain unverified.
- Include the previously unpublished MCP preview listed under 0.2.3-mcp.1. Maintenance releases through 0.2.4 do not contain it.
- Refresh the English README with an agent overview, quick start and platform validation summary; add a complete Simplified Chinese README with language links and include both in the npm package.

## [0.2.3-mcp.1] - 2026-11-14 (unpublished preview)

- Add explicit per-run HTTP MCP servers for Codex, Claude Code and DeepSeek Harness, credential references resolved only at execution, and exact tool allowlists. Empty configuration keeps prior isolation; unrelated global and project MCP registrations remain excluded.
- Use native Codex HTTP tools and a packaged native-stdio-to-HTTP policy bridge for Claude/DSH. Filter both discovery and invocation, redact upstream credential echoes, support JSON/SSE, cancellation and session cleanup, and keep bearer values out of plans, argv and configuration files.
- Remove MCP tokens from Claude POSIX Bash environments and use DSH's native credential scrub with explicit bridge-only environment injection. Add explicit MCP hosts to child-only proxy exclusions. Treat DSH's inactive runtime MCP entry diagnostics as execution failure.
- Add portable validation, credential lifecycle, shell isolation and protocol regression tests. This preview is distributed only as a pinned local npm tarball; no registry publication is included.

## [0.2.2] - 2026-10-25

- Run Cursor Agent on native Windows. Point `harness.executable` at the version directory's `node.exe` (the `agent.cmd` shim is still rejected). The adapter starts the sibling `index.js` without a shell. `cursor-login` reads the Windows user credential file only when `useCurrentUserHomeForLogin` is set and never copies it. Workspace-write puts a PowerShell PATH shim ahead of the host shell to strip credential-like variables. Reviewed builds are `2026.07.23-e383d2b` and `2026.10.22-27dcf5f`. Cursor adapter version is now 2; recreate older plans. The stall-timeout preload remains bound to the first build and fails closed on any other bundle.
- Preserve Windows PowerShell arguments without doubling ordinary backslashes; isolate tool home/application-data directories and force `-NoProfile` while retaining native login inputs only in the parent Cursor process.
- Add Windows regression tests that execute the shipped shim through real PowerShell, covering command/file arguments, empty strings, UNC paths, Unicode, profile suppression, directory isolation, credential removal and proxy preservation. Add rebuild tooling and source/binary freshness checks for the embedded shim.
- Validation covers fake Cursor CLI integration, real Windows PowerShell execution, and package checks on Windows Node 22/24 plus macOS/Linux Node 20/22/24. A live Windows Cursor provider call remains unverified. PATH shims do not intercept shells launched by absolute path; native sandbox restrictions and Windows process-tree limitations still apply.

## [0.2.1] - 2026-10-25

- Add basic native Windows execution support. Live Windows validation covers Claude Code with `claude-config` and `bypass` only; other adapters and sandbox modes remain unverified on Windows, and Cursor remains POSIX-only.
- Support native Windows for `run()` and metadata `probe()`: children start hidden without a shell, and timeout, abort, output-limit and parent-exit handling end the process tree with `taskkill /T /F` while the root is still running. Windows has no graceful termination phase and does not contain descendants that outlive the root; see the README.
- On Windows, reject `.cmd`/`.bat` executables at planning time (they need a shell; point targets at the native `.exe`). Path overlap checks are case-insensitive there, as before.
- Add cross-platform process lifecycle tests, skip shebang fake-CLI and Cursor bash tests on Windows with explicit reasons, run `test:package` on Windows, and add Windows to CI. Verified one live Claude Code `claude-config` attempt on Windows.

## [0.2.0] - 2026-10-24

- Align local agent execution with js-llmlab: add OpenCode V2 and Cursor Agent adapters, examples and request-schema definitions.
- Verify OpenCode completion using credential-free native session exports; preserve unknown Cursor usage, cost and model identity.
- Add Cursor transport/login compatibility options, guarded stall-timeout support, and explicit full-access permission mapping.
- Support Claude API reasoning effort, partial output and explicit bypass; keep incomplete token accounting unknown and isolate child results from root completion.
- Add native version/login preflight checks within the execution deadline, Codex credential-store selection, and protected Claude subscription shell startup.
- Keep subscription costs unknown, inherit standard proxy variables with redaction, and compare native workspaces using resolved paths.
- Codex and Claude adapter versions are now 3; recreate older plans. Default Claude subscription login now requires macOS shell isolation; other POSIX platforms must select an explicit authentication directory.
- Add an opt-in live smoke runner with randomized file input/output checks and redacted records; verify one real workspace-write call through each of the five built-in adapters on macOS.

## [0.1.0] - 2026-10-24

- Initial public source release with deterministic planning, metadata probes, and local CLI execution.
- Built-in Codex, Claude Code, and DeepSeek Harness adapters.
- Explicit authentication and permission profiles, redacted execution records, cancellation, and timeouts.
- Adapter extensions, directory snapshots, request schema, ESM exports, and TypeScript declarations.
- Portable fake-CLI tests and optional native integration checks.

This records the GitHub source release; npm availability is tracked separately.

[Unreleased]: https://github.com/imjszhang/js-agent-runtime/compare/v0.4.2...HEAD
[0.4.2]: https://github.com/imjszhang/js-agent-runtime/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/imjszhang/js-agent-runtime/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/imjszhang/js-agent-runtime/compare/v0.3.2...v0.4.0
[0.3.2]: https://github.com/imjszhang/js-agent-runtime/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/imjszhang/js-agent-runtime/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/imjszhang/js-agent-runtime/compare/v0.2.2...v0.3.0
[0.2.2]: https://github.com/imjszhang/js-agent-runtime/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/imjszhang/js-agent-runtime/compare/v0.1.0...v0.2.1
[0.1.0]: https://github.com/imjszhang/js-agent-runtime/releases/tag/v0.1.0
