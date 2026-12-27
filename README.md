# js-agent-runtime

English | [简体中文](README.zh-CN.md)

**Run Codex, Claude Code, DeepSeek Harness, OpenCode V2, Cursor Agent, Antigravity CLI and Pi Agent from JavaScript or TypeScript.**

A Node.js library for running local AI coding agent CLIs through one `plan → probe → run` API. Choose an agent and its supported authentication mode, give it a workspace and a task, then consume structured events and a checked completion result.

[npm](https://www.npmjs.com/package/js-agent-runtime) · [Quick start](#quick-start) · [Supported agents](#supported-agents) · [Platform support](#platform-support-and-validation) · [API reference](#api) · [Changelog](CHANGELOG.md)

## Why use js-agent-runtime?

Use it when your Node.js application needs to run an installed coding agent: a developer tool, a background task worker, a file-generation workflow, or a harness for comparing agent runs.

- **One execution interface for seven agents.** Integrate planning, readiness checks, streaming events and final results once. Each adapter handles its CLI's arguments and native output format.
- **Explicit authentication and provider routing.** Use supported API endpoints or existing native logins. The runtime validates each adapter's protocol and authentication combinations before execution.
- **Execution controls and records.** Set deadlines, cancel with `AbortSignal`, bound output and optionally save redacted plans, events and results.
- **Completion checks beyond exit code zero.** Adapters require native terminal evidence. Missing usage or cost stays unknown rather than being invented.

Node.js **20+** · **ESM** · **TypeScript declarations** · **Zero production dependencies** · **MIT**

This is an execution library for existing agent CLIs. Install and authenticate the CLI separately. Your application owns orchestration, retries, artifact validation and publication; permission and sandbox capabilities depend on the selected CLI and platform.

## Supported agents

| Agent harness | `harness.adapter` | Authentication | Example configuration |
|---|---|---|---|
| **Codex CLI** | `codex` | API key with Responses; ChatGPT login | [API](examples/codex-api.json) · [Native login](examples/native-login.json) |
| **Claude Code** | `claude-code` | API key with Anthropic Messages; Claude subscription; existing user configuration | [API](examples/claude-api.json) · [User configuration](examples/claude-config.json) |
| **DeepSeek Harness (DSH)** | `deepseek-harness` | API key with Anthropic Messages | [API](examples/deepseek-api.json) |
| **OpenCode V2** | `opencode` | API key with Chat Completions | [API](examples/opencode-api.json) |
| **Cursor Agent** | `cursor-agent` | Cursor API key; macOS native login; Windows native login with explicit opt-in | [API](examples/cursor-api.json) · [Native login](examples/cursor-login.json) |
| **Antigravity CLI** | `antigravity` | Gemini API key; cached Google login | [API](examples/antigravity-api.json) · [Google login](examples/antigravity-login.json) |
| **Pi Agent** | `pi` | API key with Responses, Anthropic Messages or Chat Completions; existing Pi configuration (`pi-config`) | [API](examples/pi-api.json) · [User configuration](examples/pi-config.json) |

Choose the adapter **and** its compatible backend. Switching the adapter name alone does not make authentication, model IDs or protocols interchangeable. Cursor uses its native service; OpenCode V1 is not supported. Antigravity does not use the Responses, Messages or Chat Completions fields. See [compatibility details](#built-in-compatibility) for requirements and CLI version constraints.

Need another harness? Implement a trusted adapter with [`registerAdapter()`](#extensions-and-snapshots).

## Installation

```sh
npm install js-agent-runtime
```

Install and authenticate the selected agent CLI separately. This package is an ESM library; save examples as `.mjs` or use a project with `"type": "module"`. For repository setup, see [development](#development-and-distribution).

Source: [GitHub](https://github.com/imjszhang/js-agent-runtime) ·
[Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Release guide](RELEASING.md)

## Quick start

This example runs **Codex CLI with an existing ChatGPT login**, using a fresh temporary workspace. It makes a real model call and asks the agent to create a file.

Prerequisites: Node.js 20+, an installed and authenticated Codex CLI on PATH, and a model available to that account. The example defaults to `gpt-6.1-sol`, used in our recorded macOS smoke test; set `CODEX_MODEL` to select a different model. On Windows, the executable must be a native `.exe`; see [platform support](#platform-support-and-validation).

Save as `run-agent.mjs`:

```js
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { plan, probe, run } from 'js-agent-runtime';

const workspace = await mkdtemp(join(tmpdir(), 'agent-demo-'));
const execution = plan({
  runId: randomUUID(),
  workspace,
  prompt: 'Create hello.txt containing "Hello from Codex" in this workspace.',
  target: {
    name: 'local-codex',
    harness: {
      adapter: 'codex',
      executable: 'codex', // On Windows, use the installed native executable path.
      permission: 'workspace-write',
    },
    backend: {
      auth: 'chatgpt',
      model: process.env.CODEX_MODEL ?? 'gpt-6.1-sol',
    },
  },
  timeoutMs: 120_000,
});

const readiness = await probe(execution, {
  checkExecutable: true,
  checkLogin: true,
});
if (!readiness.ok) {
  console.error(readiness.checks);
  process.exit(1);
}

const result = await run(execution);
console.log({ status: result.status, text: result.text, workspace });
if (result.status !== 'completed') {
  console.error(result.error);
  process.exitCode = 1;
}
```

```sh
node run-agent.mjs
```

The generated file remains in the printed workspace. A `completed` result confirms the adapter's execution checks; inspect and validate the file for your application's requirements. Metadata probes alone do not verify remote service access.

For API keys, custom endpoints, cancellation, event callbacks and persisted records, see the [API example](#api). For another agent, start with its configuration in the [supported agents table](#supported-agents).

## Platform support and validation

Support and real-service validation are separate. These are the recorded checks for **0.2.2**, not a guarantee for every CLI version, provider, model or permission mode.

| Platform | Verified scope |
|---|---|
| **macOS** | One real `workspace-write` call through each of the five adapters, including file reads/writes and output verification. |
| **Linux** | Automated tests and package checks on Node 20 / 22 / 24. No real-service run is recorded here. |
| **Windows** | Automated tests and package checks on Node 22 / 24. One real Claude Code call using `claude-config` + `bypass`. Cursor native-launch integration uses a fake CLI; its shell tests execute real Windows PowerShell. |

**Cursor Agent's real Windows service call remains unverified.** Windows requires native executables rather than `.cmd` / `.bat` launchers, and its process-tree termination has limits. `bypass` provides no filesystem containment. Read the [Windows details](#windows) and [live validation record](#live-smoke-checks) before choosing a deployment configuration.

## API

The following example shows explicit API routing, cancellation, event handling and optional execution records. Replace the endpoint, model and absolute paths with your own; the workspace must already exist and the record directory must be new.

```js
import { plan, probe, run } from 'js-agent-runtime';

const execution = plan({
  runId: 'article-attempt-001',
  workspace: '/absolute/path/to/staged-workspace',
  prompt: 'Read instructions.md and produce the requested draft here.',
  target: {
    name: 'writer',
    harness: { adapter: 'codex', executable: 'codex', permission: 'workspace-write' },
    backend: {
      auth: 'api-key', provider: 'custom', model: 'your-model',
      protocol: 'responses', baseURL: 'https://gateway.example/v1',
      apiKeyEnv: 'CUSTOM_API_KEY',
    },
  },
  timeoutMs: 600_000,
});

// Static by default. Explicit metadata commands do not request a model completion.
const readiness = await probe(execution, { checkExecutable: true });
if (!readiness.ok) throw new Error('Agent is not ready');

const controller = new AbortController();
const result = await run(execution, {
  signal: controller.signal,
  runDir: '/absolute/path/to/new/runtime-record-directory',
  resolveCredential: ref => process.env[ref],
  onEvent: event => { /* append your own event projection using event.sequence */ },
});
// result.status: completed | failed | cancelled | timed_out
```

`plan(request)` is synchronous and deterministic. It validates types, protocol/auth combinations and path relationships, then returns a serializable process plan and hash. It does not inspect files or credentials, start a process, write files or make network requests. A changed plan or changed adapter is rejected by `run`; call `plan` again for a deliberate change. Passing an invalid request throws. Runtime execution failures return a failed result.

`probe(plan, options)` is static unless `checkExecutable` and/or `checkLogin` is true. Metadata checks run the selected CLI's version/login-status command with a bounded output and timeout. Native login checks report only a verdict, never credentials or raw identity metadata. API keys are resolved only at execution. Static or metadata success does not establish provider/model compatibility or artifact quality.

`run(plan, options)` starts one non-interactive attempt. Credentials come from `resolveCredential(ref)` or, by default, the named variable in `process.env`; the runtime never loads `.env`. A selected CLI may load its own environment files (see DeepSeek below). Operational `env` overrides are explicit and credential/configuration variable names are rejected. Only a small operating-system environment allowlist and the eight standard HTTP/HTTPS/ALL/NO_PROXY variables (upper and lower case) are inherited. Credential-bearing proxy URLs are redacted; operational `env` can explicitly override standard proxy values. Native authentication paths belong in `backend`, not `env`. Built-in runs first check the CLI version without API credentials, then confirm native login for ChatGPT, Claude subscription and Cursor login targets. These checks, credential resolution, execution and any OpenCode session inspection share `timeoutMs`; a failed check never falls back to another auth mode. `plan()` and a static `probe()` still start no processes.

`stateDir` is an optional new temporary directory outside the workspace. The default is an OS temporary path derived from run ID and workspace. It must not already exist and is removed when execution finishes. A crash can leave it behind; inspect and remove stale state explicitly before rerunning that same plan. Runtime never deletes a pre-existing state directory. Native authentication directories are never copied or cleaned up.

`runDir` is optional, new-only, and must not overlap the workspace or temporary state. It contains only redacted `plan.json`, `events.jsonl`, `stdout.log`, `stderr.log` and `result.json`, with restrictive file modes. Logs from native CLI internals remain in temporary state and are removed. Known credential values, encoded forms and common secret fields are redacted before callbacks or persistence. Callers should still supply only intended task data in prompts. A caller's credential-resolver exception is replaced by a generic diagnostic.

Events include `schemaVersion`, `runId`, `sequence`, `time`, `type` and `data`. Event types are `started`, `message`, `tool`, `usage`, `raw`, `diagnostic` and final statuses. Observer callbacks are invoked in sequence; observer failures terminate the attempt. Their final drain is bounded. Unknown native event types remain available as redacted raw events. Malformed JSON, a terminal failure, nonzero exit or missing terminal completion makes the run fail. Exit zero alone is not success. Claude partial messages are streamed as message/tool events; child-agent results cannot complete or replace the root response, and additional root output after its terminal result fails the run. Native zero-token placeholders do not become complete usage when output was observed.

Timeout/abort terminates the POSIX process group, allows a short grace period, then force-kills remaining descendants. A child that intentionally escapes its process group cannot be contained by this mechanism. Parent-process exit handlers also kill active groups. No automatic retry, provider fallback, privilege escalation, native session resume or publication occurs.

### Explicit MCP servers

Codex, Claude Code, DeepSeek Harness, Cursor Agent and [Antigravity ACP](#explicit-tools-over-acp) accept an optional per-run HTTP MCP allowlist. Other adapters reject a nonempty list. Omit it or pass `[]` to retain the existing isolation; the runtime never imports global or workspace MCP registration files.

```js
const execution = plan({
  ...request,
  mcpServers: [{
    name: 'comfy-hub',
    url: 'http://hub.lan:8899/mcp/comfyui',
    bearerTokenRef: 'PROJECT_HUB_TOKEN',
    enabledTools: ['server_info', 'list_assets'],
  }],
});
const result = await run(execution, { resolveCredential: ref => credentials[ref] });
```

`bearerTokenRef` uses the same caller-owned resolver as the model credential. `plan()` and `probe()` never resolve it or contact MCP servers. Plans contain `mcpCredentials: [{ref, envVar}]`; tokens are resolved only during `run()`, added to redaction, and normally provided as `JS_AGENT_RUNTIME_MCP_TOKEN_<index>` in the native CLI environment. Antigravity ACP and interactive Codex strict runs keep those tokens in the host. No token value is placed in argv or generated configuration files. The caller must keep its credential source outside model-readable files. Explicit MCP endpoint hosts are added to both `NO_PROXY` and `no_proxy` for this child process, preserving existing exclusions and leaving global settings unchanged.

`enabledTools` is an exact list of raw upstream tool names; omitted means all tools on that explicit server, and `[]` means none. Filesystem permissions do not infer MCP permissions: a read-only application must supply its own read-only tool list. URLs cannot contain user information, query parameters or fragments. Codex uses its native Streamable HTTP transport and `enabled_tools`. Claude, DSH and Cursor launch the packaged stdio MCP policy bridge through their native MCP clients; the bridge filters discovery and independently denies forbidden or unknown calls before forwarding to the single configured HTTP URL. It supports tool discovery/calls, JSON/SSE responses, session cleanup and cancellation, but not resources, prompts or server-initiated client requests. Native tool names may normalize punctuation in the server name.

Claude retains strict MCP configuration and existing file permissions, omitting `--safe-mode` only when explicit MCP is enabled. The reviewed CLI's subprocess scrub switch also suppresses explicit MCP, so MCP runs set it to `0` and use a POSIX Bash wrapper that removes model/MCP tokens and other credential-shaped variables before launching shell tools; Claude MCP requests fail closed on Windows until equivalent shell isolation is available. DSH's native subprocess environment scrub removes credential-shaped variables from shell tools, while its MCP entry explicitly passes only the selected token to the bridge. These controls prevent normal shell environment inheritance; explicit bypass is not an OS boundary against arbitrary same-user process inspection. Claude and DSH MCP call timeouts are 400 seconds, bounded by the overall run deadline; the bridge's HTTP timeout is 390 seconds. Temporary bridge configuration is removed with run state. Runtime detects DSH's inactive diagnostics for its own MCP entries and terminates the run as failed; a CLI metadata probe alone is not proof that tools connected.

Cursor adapter v6 supports explicit MCP in `read-only` and `workspace-write` mode. See the [Cursor MCP example](examples/cursor-mcp.json). Use a fresh workspace without a root `.cursor` entry. The adapter registers private stdio bridges in the run's `.cursor/mcp.json`, enables native MCP discovery and calls, and grants only the requested server/tool pairs. It does not pass `--approve-mcps`. The CLI controls native call deadlines. `bypass` is rejected with explicit MCP because it removes shell credential isolation.

Cursor locates MCP registrations via Node's `os.homedir()`, independently of `CURSOR_CONFIG_DIR`. For login runs that keep the real HOME, a task-only Node preload points that lookup at the run directory while preserving HOME for authentication. No installation or user registration is edited. Account/team plugins can still be loaded by Cursor. A successful CLI exit does not prove it used a particular tool. For integration tests, inspect completed `tool` events and check the upstream result. Avoid logging session-specific capabilities returned by tools.

### Strict local tool sessions

Use `runToolSession` to run a pinned agent with one temporary, authenticated HTTP endpoint. The [offline inventory example](examples/inventory/README.md) exercises this API with simulated Codex, Claude Code and Cursor Agent events on supported platforms. After `npm run build`, run `node examples/inventory/offline.mjs`. The example needs no account or CLI.

```js
import { runToolSession } from 'js-agent-runtime';

const { sessionId, names } = await runToolSession(
  { runId, workspace, target, prompt, timeoutMs },
  { serverName: 'inventory', tools, handle, signal, onReceipt, onExpired }
);
```

Supply a fresh workspace, a read-only target with native login and a fixed model, and a catalog of named tools with object input schemas. The runtime owns the single server, exact tool list, ephemeral bearer reference, run and plan binding, native completion checks, cancellation and cleanup. The application validates business arguments and permissions in `handle(name, args, sessionId, signal)`, returns a JSON value and verifies its effects. Never expose credentials or private records to the agent. The optional third argument replaces `run` with a trusted executor for testing and has access to the credential resolver.

- `onReceipt` observes `admitted` before execution, `returned` before replying and `link` after the native response matches. `onExpired` independently receives `{ phase: 'expired', nativeIdHash, returnedMs, ms, traceN }` even without a trace listener. Persist these facts synchronously. Throwing or returning a thenable stops the session.
- One announced request may wait after the previous local return. It cannot execute until that return is verified. The deadline starts at local return and defaults to 15 seconds (`completionTimeoutMs`, 1–120000). Replays never extend it. Conflicts, expiry and cancellation close admission. The runtime waits for admitted callbacks to settle. It never retries or rolls back business actions.
- `validToolDetail` and `validToolTrace` validate the v1 diagnostic vocabulary, digests and relative times. Error traces contain up to 24 points. Pass `true` for a full trace starting at 1. Diagnostics grant no authority to retry or resume. Keep raw events and sensitive inputs out of logs.
- When a strict session fails, optional `ToolSessionError.toolFailure.firstCall` summarizes the first business call independently of the last 24 trace points. Values are `unobserved` (no accepted start), `announced`, `rpc` (an attempted RPC, including a mismatch), `admitted`, `returned`, `linked` and `recovered` (an independently confirmed read). A later error can follow a confirmed first result. Keep the actual receipts and delivery records for verification.

For a custom integration use `openToolEndpoint` for transport alone or `createToolSession(plan, options)` with your own transport. The endpoint binds IPv4 loopback, serializes calls and limits requests to 1 MiB by default. Set `maxBodyBytes` and `integersOnly` for stricter input policies. For the low-level session, plan with `strictTools: true` and one explicit loopback server. Pass `session.event` and `session.signal` to `run`. Capture `session.capture()` after authentication at headers, then call `session.invoke(ticket, name, args, rpcId, handle)` and send the JSON result as one text block. Call `session.reject()` on invalid authenticated operations, check `session.finish(result)` and always close both resources. Compact v1 events remain supported. Set `requireRunIdentity: true` to require run IDs, result plan hash and a native terminal event, as the high-level API does.

#### Inspecting a failed tool run

On a rejected `runToolSession`, use `toolSessionTermination(error)` to read the optional frozen `ToolTermination` also available as `error.termination` on a runtime-issued `ToolSessionError`. The helper requires the same observed failure, process result and session. Missing evidence, including copied errors or results, returns `undefined`. Use `validToolTermination(value)` to check the closed v1 shape of stored JSON. This check cannot authenticate a record.

- `source` and `cause` distinguish a measured process output limit from an exit, signal, protocol, transport, provider or runtime failure. Unknown causes stay unknown. Text from the provider or stderr cannot establish a cause.
- `stdoutBytes` and `stderrBytes` count raw bytes received from the agent process, including discarded overflow. They exclude login probes and MCP traffic on separate channels. `output_limit` requires a combined count strictly above `limitBytes`. The actual `exit` and nullable `exitCode` are separate from the reason for stopping.
- `initialized` and `terminal` describe verified native session events. `outstanding` counts observed calls still awaiting confirmation or independent recovery, including pending notices and ACP declarations awaiting permission. `cleanup` describes observed process close and runtime cleanup after endpoint shutdown. A forced close deadline alone leaves cleanup unconfirmed.

These fields contain no tool inputs or log text. They cannot establish application effects or authorize a retry. Keep receipts independently and verify application state.

#### Optional recovery within one live run

For recovery, prefer `runToolSession`. With a custom transport, pass the same live session’s `signal` and unwrapped `event` as `signal` and `onEvent` to `run` exactly once for that plan. An unbound, mismatched or reused pair is rejected before startup. Your trusted endpoint must route every call through that session’s `invoke`.

Check `strictToolCapabilities(target).recovery` and supply a unique, dedicated tool. Include it explicitly in the authorized catalog. Do not give it business logic. The runtime intercepts reads before `handle`. `runToolSession` accepts a plain empty object schema for this tool. Omit arguments and schema combinators. The runtime always checks that the actual input is `{}`.

```js
const read = {
  name: 'retrieve', description: 'Read the previous result once if delivery was uncertain.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false }
};
const result = await runToolSession(
  { runId, workspace, target, prompt, timeoutMs, toolRecovery: { readTool: read.name } },
  { serverName: 'inventory', tools: [...tools, read], handle, signal, onReceipt, onDelivery }
);
```

In this mode `timeoutMs` bounds the session, including tool waits. Omit `completionTimeoutMs`. The optional synchronous `remainingMs()` returns a nonnegative integer after each application result. Use it to shorten the wait for a lease or shutdown reserve. Revoke authority with `signal` whenever it changes. A replay, reconnect or result read cannot extend the window. The host must still check permissions and current state before acting.

Only the most recent application result is held in memory as serialized JSON. It is discarded at the next application admission or on close. A single empty-argument read returns that snapshot under a distinct call ID. The application cannot fetch an earlier result or use this mechanism across runs. A regular successor may queue but cannot run until the pending delivery is verified. If that queue is already occupied, a second announcement fails. The model must request the read itself. A silent client remains subject to the deadline.

Persist `onDelivery` synchronously like `onReceipt`. It records `waiting` with a monotonic deadline, `retrieved` with both identities, and `retrieval_confirmed` only on an exact native match. `recovered: true` means the original was still outstanding at that point. A subsequent original completion is checked and reported separately as `late_completion`. Missing evidence never produces a synthetic `link`. A pending close records `unconfirmed` with the reason and timing. The session returns application `names` plus separate `reads` and `recovered` counts. Receipt data excludes raw results, IDs and credentials. Transport loss, conflicting evidence, invalid reads and storage errors stop the session. No CLI restart or business retry occurs.

#### Request a read instead of waiting

For clients that cannot request a read while another RPC is waiting, opt in with `toolRecovery: { readTool: read.name, onPending: "request_read" }`. The default remains one waiting successor. If the previous result is still unconfirmed when the next valid ordinary RPC arrives, that RPC receives a normal JSON tool reply with `status: "not_executed"`, `reason: "previous_result_unconfirmed"`, `readTool` and a message. It never enters `handle`. Ask the model to call the named read tool once with `{}` and decide afresh. The runtime never resubmits either operation.

Persist the `not_executed` and `notice_confirmed` delivery receipts separately. They bind the declined request and its exact echo to the previous result's identity. They produce no business admission or link. The summary counts these exchanges in `notices`. Only the original completion or an independently confirmed read can settle the original. A new operation also requires the notice's own completion. Neither the notice nor a late echo extends the deadline. Conflicting, repeated or incomplete recovery attempts stop the session.

#### Recover a missing notice in the same read

Choose `toolRecovery: { readTool: read.name, onPending: "recover_notice" }` if the caller can also handle a `RecoveredResult<T>` response. Ordinary calls and reads after a confirmed notice work as above. If the notice is still missing when the dedicated read is announced, that one read returns both facts. For example, after a successful inventory lookup and a declined update, the read can return

```json
{"status":"recovered_result","skipped":{"tool":"update","status":"not_executed","reason":"previous_result_unconfirmed"},"previous":{"count":42}}
```

Tell the agent to use `previous` as the original result and decide again. The skipped operation never ran. Do not repeat the read or resubmit either operation automatically. The session classifies control replies by call identity. Business data resembling this envelope has no control authority.

The notice receipt commits the expected joint response digest in `recoveryHash`. For a joint read, `retrieved` and `retrieval_confirmed` bind `noticeIdHash` and `originalOutputHash` in addition to the original identity and the exact response digest. Only the matching native completion of this read can resolve missing echoes. Count `recovered` and `noticeRecovered` independently. An intervening direct completion still counts once. Retain the original evidence gaps. A matching later echo of the skipped call produces `late_notice`, never a second confirmation. The summary separates `notices`, `recoveredNotices` and `lateNotices`. A conflicting late echo stops the session.

An outstanding notice never permits an ordinary operation. The read has empty input, a distinct identity, the original deadline and no application callback. Missing read evidence, termination, concurrent RPCs and revocation still stop the session. Bounded trace points `blocked_read` and `blocked_operation` distinguish rejected overlaps without including tool arguments. Traces alone prove no delivery.

Strict endpoints distinguish matched client cancellation (`rpc_cancelled`), bridge shutdown or timeout, transport loss (`rpc_disconnected`), simultaneous RPCs (`rpc_concurrent`), duplicate IDs, invalid authenticated requests and handler failures. The bundled stdio bridge reports only a bounded reason to a cooperating local endpoint. A lost connection alone cannot identify the cause or prove whether work ran.

#### Adapter support

`strictToolCapabilities(target)` describes static support. Use `plan` and `probe` to check platform, executable and login. CLI restrictions provide no OS sandbox guarantee.

| Built-in adapter | Explicit MCP | Strict v1 and remaining work |
| --- | --- | --- |
| Cursor Agent | Yes | Native login on macOS or Windows with explicit home opt-in on Windows. Model aliases are checked by the adapter. |
| Claude Code | Yes | Subscription login. Offline fixtures only. Default login isolation requires macOS. Linux needs a separate `claudeConfigDir`. Windows MCP is unavailable. |
| Codex | Yes | ChatGPT login and a fixed model. Strict v1 requires the isolated App Server protocol in CLI `0.179.0-alpha.5.1`. Native CLI tested offline on macOS with simulated login and model service. |
| DeepSeek Harness | Yes | Disabled. The headless API-key route cannot verify native login. Default tools and truncated events also prevent strict admission. |
| Antigravity CLI | Yes | Strict v1 on POSIX with Google login, agy 1.6.4 and gemini-helium-medium only. |
| OpenCode V2, Pi | No | No explicit MCP route in this runtime. |

A trusted extension must declare `adapter.mcp` and the host must explicitly grant `registerAdapter(adapter, { trustedMcp: true })`. Strict mode additionally requires `mcp.strict` with contract 1, a native login profile, a validated command and a decoder. Verify workspace, model, session, tool origin, arguments and exact return text, restrict built-in tools and test conflicts before granting access. The packaged JSON schema describes built-ins. Registration runs trusted code in-process.

#### Codex and DeepSeek verification

For Codex use a target such as `{ name: 'local', harness: { adapter: 'codex', executable: 'codex', permission: 'read-only' }, backend: { auth: 'chatgpt', model: 'gpt-5.4' } }`. Ordinary runs keep using `exec --json`. Strict runs check the CLI version and login, then confirm the account with `account/read`. The fixed model, provider, workspace, empty history, read-only sandbox and `isolatedDynamicTools` flag must match before the first turn. Each run uses one fresh ephemeral thread and one root turn. Any unreviewed CLI version, model reroute, approval request or foreign tool stops the run. The native login directory and CLI remain trusted inputs.

The host registers the selected tools as dynamic functions, keeps the HTTP bearer and connects directly to loopback. It matches the native start and RPC arguments before dispatch, then compares a single successful text echo against the local return. Only checked projections of the conversation reach event observers. Raw App Server stdout and stderr stay out of logs. An exact native echo proves receipt by the CLI. The application still needs to verify the effect of a write.

Optional offline checks from the source checkout use disposable profiles and loopback model services.

```sh
JS_AGENT_RUNTIME_CODEX_EXECUTABLE=/absolute/path/to/codex npm run test:codex-tools-native
JS_AGENT_RUNTIME_DSH_EXECUTABLE=/absolute/path/to/dsh npm run test:deepseek-tools-native
```

The Codex test simulates login and Responses, verifies the actual tool catalog and checks the next request against local replies up to 96 KiB. DSH `0.3.0-rc.2` disables native account components in the tested headless profile. Its standard JSON truncates long strings at 8,192 characters and can omit a large input. Default spilling can change the text sent to the model. A **test-only** profile disabled built-ins and spilling and compared hashes from pre-truncation events. Enabling strict DSH still requires verifiable native login, enforced isolation and a trusted, ordered adapter that binds the complete arguments, result, model and session before allowing further work.


### Windows

`run()` and metadata `probe()` also work on native Windows. Windows has no process groups for console children, so containment is weaker than on POSIX:

- There is no graceful phase. Timeout, abort, output-limit and parent-exit handling end the whole process tree at once with `taskkill /T /F`, and only while the root process is still running, because Windows reuses process IDs quickly. The tree follows Windows' recorded parent-process relationships, not an OS-enforced group.
- Descendants that outlive the root process are not terminated and cannot be contained. After a normal root exit the pipes are closed after the grace period; a background process started by an agent tool can keep running.
- `harness.executable` (and an extension's planned executable) must be a native executable. Planning rejects `.cmd` and `.bat` launchers because Windows can only start them through `cmd.exe` and runtime never uses a shell. npm-installed CLIs are `.cmd` shims; point the target at the native `.exe` they launch.
- Path overlap checks compare case-insensitively, as Windows paths do. `SIGTERM` is not delivered to Node on Windows; `exit` and `SIGINT` handlers still end active trees.
- Claude Code's shell sandbox is not available on native Windows, so a `claude-code` target with `workspace-write` (sandbox required, `failIfUnavailable`) is expected to fail closed. Use `bypass` with `api-key` or `claude-config` for tasks that need the shell, which provides no filesystem containment. Default Claude subscription isolation stays macOS-only. Codex, DeepSeek Harness and OpenCode sandboxes have not been verified on Windows. Cursor Agent runs on Windows when `harness.executable` is the version directory's `node.exe` (not the `agent.cmd` shim). Its shell boundary is a small `powershell.exe` placed first on PATH; it strips credential-like variables, resets tool home/application-data directories to temporary state, and runs Windows PowerShell with profiles disabled. That does not intercept a shell the CLI launches by absolute path.

## Built-in compatibility

The [agent overview](#supported-agents) lists supported authentication modes and examples. The sections below describe protocol, permission and version requirements.

API backend fields: `auth`, `provider`, `model`, `protocol`, `baseURL`, `apiKeyEnv`; `reasoningEffort` supports Codex's existing values, Claude Code API values `low`, `high`, `max` (passed as `--effort`), and Pi values `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` (mapped to `--thinking`, with `none` → `off`). It remains unsupported for Claude native modes, DeepSeek, OpenCode and Cursor. Antigravity has its own backends and accepts `low`, `medium`, `high`, `xhigh` or `max`. Native backends cannot include API provider fields. Claude's native default auth namespace preserves the real user HOME; explicitly setting `claudeConfigDir` selects that CLI namespace, including its Keychain behavior. Credentials remain owned by the native CLI. The runtime never parses native login files. Antigravity ACP stages a private file copy as described below. Authentication directory environment variables are not implicitly inherited; supply their backend fields explicitly. Claude subscription execution requires CLI 2.1.296 or newer and matching `claude.ai`/first-party login metadata. Its default namespace uses a protected macOS shell wrapper to block absolute user startup-file reads; other platforms require an explicitly selected `claudeConfigDir`. Claude subscription and ChatGPT costs remain `null`; native token-price estimates are not subscription bills.

`claude-config` deliberately lets Claude Code load its existing **user** settings, including authentication and endpoint configuration. By default runtime uses `--setting-sources user`, preserves the real HOME (also with a custom `claudeConfigDir`), and supplies no API credential or endpoint override. It never inspects, copies, hashes, or serializes user settings. `model: 'configured'` is a reserved sentinel for this auth mode: it omits `--model` so the CLI chooses its configured/default model. An explicit model string still works. The run's `responseModel` records the model reported by native init/response events; planning cannot determine it. User settings remain live CLI-owned inputs, so a plan hash does not freeze them.

```js
const localTarget = {
  name: 'local-claude',
  harness: { adapter: 'claude-code', executable: 'claude', permission: 'bypass' },
  backend: { auth: 'claude-config', model: 'configured' },
};
```

For `claude-code`, `permission: 'bypass'` is an explicit opt-in supported by `api-key` and `claude-config`; subscription targets still reject it. It maps to `--permission-mode bypassPermissions`, disables the shell sandbox and provides no filesystem containment. The workspace does not constrain the CLI's reads or writes. Fixed tools, disabled hooks, no session persistence and strict MCP configuration (empty unless explicitly supplied) still apply. Config mode and API bypass omit `--safe-mode`/`--restricted`; API authentication retains `--bare`. On the reviewed Claude Code version, `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` resets bypass to default, so explicit bypass uses `0` and gives up that subprocess environment scrubbing. Bypass is never selected automatically. DeepSeek and Cursor have their own explicit bypass mappings below.

For `claude-config`, `probe(plan, {checkLogin:true})` asks the CLI for authentication status and accepts its `loggedIn=true` verdict without requiring an OAuth/provider label. The result does not expose raw identity metadata or claim that the endpoint is Anthropic, that credentials work remotely, or that the selected model is compatible. Those require an actual execution. Claude adapter version 3 adds API effort/partial-message support, explicit API bypass and the subscription shell wrapper. Codex adapter version 3 adds credential-store selection and subscription proxy isolation. Regenerate previous execution plans before running them.

Codex native login uses an internal Responses provider pinned to `https://chatgpt.com/backend-api/codex` with `requires_openai_auth=true`. It does not override `openai_base_url` or provide an API key. Probe and execution share this route definition. Codex adapter version 2 fixes the previous API-endpoint routing of native-login attempts; old execution plans must be regenerated and failed attempts remain unchanged.

Custom endpoints must implement the adapter's real tool-capable protocol. A Chat Completions endpoint cannot automatically serve as a Responses or Messages endpoint. JSON Schema is provided under `js-agent-runtime/schema`; runtime validation is authoritative, including extension adapters and cross-path constraints.

Adapters use CLI-provided sandbox/permission controls; this package does not implement an OS container. Read-only profiles omit write/shell tools where applicable; workspace-write profiles retain native sandboxing and deny interactive escalation. Codex disables ancestor project root inference and sets the Git ceiling to the supplied workspace. Claude's non-bypass API/subscription profiles use restricted mode to confine file tools to working directories and fail closed if their configured shell sandbox is unavailable. The explicit Claude configuration/bypass exceptions are described above.

Project/user customizations, automatic skill discovery and unrelated integrations are disabled by default. Explicit `claude-config` loads user settings while still disabling hooks and importing only explicitly requested MCP servers for the task. Production consumers must put their approved instruction and skill material into the explicit prompt/workspace. The package does not interpret a project-specific skill catalog or enable arbitrary MCP servers. Cursor has native context and remote-extension limitations described below.

CLI metadata was checked against Codex `0.163.0-alpha.10.2` and Claude Code `2.1.296`. Flags and native event formats are version-sensitive; use probes and a controlled smoke test after changing CLI versions. The test suite uses fake CLIs; a fake test pass is not evidence of a successful provider connection or finished content. A separate no-model Codex sandbox check verified a nested temporary workspace can write inside itself and cannot write its ancestor repository.

On 2026-10-19, one real host integration run using Codex adapter version 2, Codex CLI `0.163.0-alpha.10.2`, `gpt-6.1-sol`, and ChatGPT native login completed successfully (exit 0, 206,131 ms) and generated six text files. The host subsequently generated the preview. This verifies that single native-login file-generation run; it does not verify other providers or models. Content review and task-specific acceptance remain the host application's responsibility.

## Extensions and snapshots

`registerAdapter({ id, version, validate, plan, createParser, probeArgs?, mcp? })` adds a trusted in-process adapter and returns an unregister function. Built-ins cannot be overwritten. An extension validates its own backend; its process plan still has to retain the requested workspace/prompt, and generated files must stay under temporary state. Adapter code is trusted executable code, not user-provided JSON. `createParser(request?)` receives the request with its resolved working directory during execution; existing zero-argument parsers remain compatible. Custom adapters do not inherit built-in version/login gates. `runProcess` is exported for thin legacy bridges; it has no business-specific persistence or scoring.

`snapshotDirectory(root, { exclude?, maxFiles?, maxBytes? })` returns a deterministic file/hash/size/mode inventory. It refuses symlinks and special files and skips `.git`, `node_modules` and `.env*`. This is a generic local inventory, not artifact acceptance. `sha256`, `hashObject` and `stableStringify` support frozen input manifests.

## Agent-specific configuration

### Native project context for Claude Code

Set `harness.contextMode: 'project'` with `auth: 'claude-config'`, and pass the actual project root as `RunRequest.workspace`. The default (`snapshot` or omitted) retains the prior restricted skill-discovery behavior. Project mode enables the native `Skill` tool, removes `--disable-slash-commands`, and selects `--setting-sources user,project,local`. Claude discovers `.claude/skills` and its native instructions from the requested working directory; it reads other project files on demand. This does not put the whole repository into the prompt. Native built-in/user-plugin skills may also be available; this option is not a project-only skill allowlist.

Permission selection remains independent: `bypass` still maps to `bypassPermissions` and provides no filesystem containment. Hooks remain disabled, MCP remains strict and empty unless explicitly supplied, and sessions are not persisted. Native skill files and user/project settings remain live inputs, not frozen by the plan hash. Callers must capture provenance and control output placement. Only project mode allows a new `runDir` strictly below the workspace; equal/ancestor paths and state-directory overlap remain prohibited. Logs in the project are accessible to the agent, so they are audit records, not tamper-proof evidence.

The production host can keep frozen input snapshots and staging outside the final delivery directory while using the project root as cwd. No project-specific staging, review or publishing behavior is implemented in this public package.

### DeepSeek Harness

Use adapter `deepseek-harness` with an installed `dsh` executable (or its absolute path), an explicit API backend and model; see [example](examples/deepseek-api.json). The integration is based on js-llmlab's native adapter and verified against DSH `0.2.0-rc.2`; the headless contract is also checked against `0.2.2-rc.5` and `0.3.0-rc.2` with a loopback provider on macOS (Node 24; note DSH `0.3.0-rc.2` declares `engines.node` `^24.22.3 || >=26.13.1`). DeepSeek Harness adapter version is now 3 (superseding v1 on 0.3/0.4 and maintenance v2 from 0.2.3/0.2.4); recreate older plans. Nothing installs or upgrades the CLI automatically. Endpoint, provider name, model and credential reference are independent. DSH's internal `deepseek-official` registry name does not constrain the provider name in your target. Set the Messages **root** (for example `https://api.deepseek.com/anthropic`); DSH appends `/v1/messages`. Other services must accept DSH's tool calls and DeepSeek request extensions; generic Messages compatibility alone is not a guarantee. Native account login, `model: configured` and `reasoningEffort` are not supported.

The adapter runs `dsh --profile headless --patch <temporary-config> --json -`, passing the prompt over stdin. An isolated HOME/DSH_HOME and an explicit profile load only the shipped base/headless bundles; account authentication, alternate model routes, telemetry, plugin installation, web providers/tools, delegation, native goal continuation, shared team coordination, external CLI account registration and upstream skill downloads are disabled. The key is resolved only at run time into `JS_AGENT_RUNTIME_API_KEY`, never into configuration files. DSH itself may load cwd `.env` values; inherited values take precedence, its bootstrap variables are forbidden there, and the adapter pins endpoint, model and credential variable. Runtime does not read, copy or validate those files. Use a staged workspace if project environment loading is unwanted.

With `contextMode: project`, pass the real project root as `workspace`. DSH loads `AGENTS.md`/`CLAUDE.md` and local overlays at that root and applicable subdirectories; an empty `projectRootMarkers` list prevents walking into parent projects. `.agents/skills` is the only native skill root; personal/default skill roots are disabled. With default `snapshot` mode, automatic project instructions are disabled, while staged `.agents/skills` remains available. The caller still supplies selected rules and task inputs. Live project files are read on demand and are not frozen by a plan hash.

`read-only` denies filesystem mutations and removes shell tools. `workspace-write` uses DSH's native filesystem and shell sandbox, permitting writes within the workspace and platform temporary directories. `bypass` explicitly maps to `danger-full-access` with no filesystem containment. All modes set approval to `never`; bypass is never selected as a fallback. Shell sandbox availability is platform dependent and failures remain failures. Read access and network access are not confined by these write permissions. DSH gets a default 4000 ms shutdown grace for its managed shells; callers may override `terminationGraceMs`.

Successful execution requires a session ID, a completed `turn_end`, a final answer and exit zero, with no malformed, duplicate or trailing terminal events. Usage sums each unique step once (including cache reads/writes); incomplete usage stays unknown. Cost and responding model identity remain `null`, since the native projection does not report them.

`npm run test:deepseek-native` runs a real installed CLI against a loopback mock Messages server with a fake key and temporary files; it does not call a paid provider. Set `JS_AGENT_RUNTIME_DSH_EXECUTABLE` to select an explicit executable. This optional check is separate from portable tests and does not establish real provider/model availability.

### OpenCode V2

Use `adapter: 'opencode'`, an installed `opencode` executable and an API backend with `protocol: 'chat-completions'`; see [example](examples/opencode-api.json). The adapter follows js-llmlab's integration of `@opencode/cli` V2 (reviewed against 2.0.32), and version checks reject V1. It runs `run --standalone --format json` with a private, temporary native server. HOME/XDG/configuration are isolated, project configuration and automatic model fetching are disabled, and a trusted local shell hook removes inherited credentials using undefined tombstones. Tool permissions are not an OS sandbox. Only `read-only` and `workspace-write` are supported.

Before reporting success, runtime performs a credential-free `session export --standalone` in the same isolated state. It verifies the session, provider/model, workspace, exact prompt, assistant messages and successful native terminal outcome. This can recover V2's missing final-stream-event race, but cannot recover malformed output, native errors or invalid sessions. The export shares the task deadline and output bound. Usage comes from exported cumulative tokens: input includes cache reads/writes; output includes reasoning. Incomplete or delegated accounting remains unknown. `cost` and `responseModel` are `null`.

### Cursor Agent

Use `adapter: 'cursor-agent'` with an independently installed `cursor-agent` or `agent` CLI and either `{auth: 'cursor-login', model}` or `{auth: 'cursor-api-key', model, apiKeyEnv?}`. Cursor uses its native service, so provider/protocol/baseURL fields are rejected; the default key reference is `CURSOR_API_KEY`. See [API example](examples/cursor-api.json) and [native login example](examples/cursor-login.json). Native login supports macOS Keychain (preserving the current user's `HOME` by default so `~/Library/Keychains/login.keychain-db` works out of the box), and on Windows the user-profile credential file when `useCurrentUserHomeForLogin: true` is set. API keys use an isolated in-memory credential store. No login/logout or credential copying occurs. On Windows, `harness.executable` must be the version directory's `node.exe`; the adapter passes the sibling `index.js`. Do not point it at `agent.cmd`.

Reviewed builds are `2026.07.23-e383d2b`, `2026.10.22-27dcf5f`, `2026.12.04-3564be9`, `2026.12.14-b001b4d`, `2026.12.15-99da7c2` and `2026.12.23-045d656`. Cursor adapter version is now 8 (retaining v6 explicit MCP support); recreate older plans. Version probes use the original CLI, isolated HOME and no key or preload. Login status confirms credential presence, not subscription entitlement. Every run rejects a workspace containing a root `.cursor` entry. A successful result requires a matching initialized session, workspace/auth source, one successful terminal result and clean exit. Native usage may contain synthesized zeros or omit retries, and the init model is a display label; aggregate `usage`, `cost` and `responseModel` remain `null`.

Standard permissions enable the native sandbox with explicit tools. Read-only runs use Ask mode unless MCP tools are granted. With explicit MCP tools, Agent mode allows authorized MCP actions while the local workspace remains read-only and shell and editing tools stay disabled. On POSIX, a trusted bash/zsh wrapper skips startup files and removes tool credentials while retaining standard proxy variables. On Windows, `powershell.exe` and `pwsh.exe` shims are placed first on PATH. Each strips credential-like variables, resets `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `HOMEDRIVE` and `HOMEPATH` to temporary state, and runs Windows PowerShell with `-NoProfile`. The parent Cursor login process retains its explicitly selected user directories. Arguments preserve backslashes, quotes and Unicode when forwarded to PowerShell. Node cannot start `.cmd` shims without a shell, so the boundary is a native executable. It still does not intercept a shell the CLI launches by absolute path. `permission: 'bypass'` explicitly selects `--force` and a disabled sandbox, retaining the native shell/PATH with no filesystem containment. With no explicit servers the default MCP deny rule stays in effect. Native account/team plugins, hooks, managed skills and ancestor context can still load. File read tools are not uniformly constrained by the shell sandbox, so this does not guarantee workspace-only reads.

Optional Cursor-only harness fields:

- `useHttp1ForAgent: true` selects the native HTTP/1.1 transport setting.
- `useCurrentUserHomeForLogin` controls whether the native login process preserves the current user's `HOME` / `USERPROFILE`. On macOS, `cursor-login` defaults this to `true` so Keychain works out of the box (set `false` to isolate `HOME` to temporary state); on Windows, `cursor-login` still requires `useCurrentUserHomeForLogin: true`. Even when real `HOME` is preserved, `cli-config.json` (via `CURSOR_CONFIG_DIR`), data/caches and standard tool shells remain isolated. Because Cursor CLI resolves per-user `sandbox.json` from `HOME/.cursor/sandbox.json`, preserving real `HOME` means the temporary `stateDir/.cursor/sandbox.json` is not loaded and any host `~/.cursor/sandbox.json` applies instead. API-key and version probes always use isolated HOME.
- `nativeStallTimeoutMs` accepts 30,000–300,000 ms. This opt-in compatibility preload changes only the `2026.07.23-e383d2b` stall default after verifying the entry filename, full bundle SHA-256 and replacement anchors. It is not an official CLI option; the installation is never modified. A mismatch, including the `2026.10.22-27dcf5f`, `2026.12.04-3564be9`, `2026.12.14-b001b4d`, `2026.12.15-99da7c2` and `2026.12.23-045d656` bundles, fails closed. The preload removes itself before tools run and does not extend the task's total deadline.

Cursor captures the launch PATH when planning its shell wrapper; metadata and execution use that same PATH, so `options.env.PATH` does not replace it. Regenerate a plan after changing PATH. Cursor, OpenCode and Antigravity use a 4,000 ms termination grace by default, like DeepSeek; `terminationGraceMs` can override it. Portable tests use fake CLIs and local fixtures; real provider checks run separately as described below.

The Windows shim source is `src/cursor-shell-win.cs`; rebuild its embedded executable with `npm run build:cursor-shell:win` on Windows (.NET Framework compiler), or `npm run build:cursor-shell:win -- --docker` on macOS/Linux. The Docker build uses the official Mono image and mounts only a temporary source/output directory. Commit the generated `src/cursor-shell-win-exe.ts` together with source changes. `npm run check:cursor-shell` (also part of `npm run check`) verifies the normalized source hash and embedded binary hash; this detects a stale generated snapshot, not reproducible compilation. Windows tests execute the shipped shim through real PowerShell to verify arguments, disabled profiles and tool directory isolation. A live Windows Cursor provider call remains unverified.

### Antigravity CLI

Use `adapter: 'antigravity'` with an installed `agy` executable and either `{auth: 'agy-login', model, reasoningEffort?}` or `{auth: 'gemini-api-key', model, apiKeyEnv?, baseURL?, reasoningEffort?}`. See the [API example](examples/antigravity-api.json) and the [Google login example](examples/antigravity-login.json). These are dedicated backends. `gemini-api-key` is not a Responses, Messages or Chat Completions protocol: the session settings set `modelProvider` to `gemini`, and the key is injected as `GEMINI_API_KEY` only when execution starts. `baseURL`, when set, becomes `GOOGLE_GEMINI_BASE_URL`. `agy-login` reuses a Google login cached by an interactive `agy` session. Strict ACP checks `agy login --status` in an isolated home before admitting tools. Other modes skip the login probe.

#### Explicit tools over ACP

Strict v1 is limited to read-only Google login on POSIX, CLI 1.6.4, model `gemini-helium-medium`, one loopback HTTP server and no extra stdio grants. The host checks the selected family and effort, waits for a native session directory match, and verifies the native inputs and both text echoes against the endpoint. Use small pages. Large results may be replaced by file links, which fail verification. Recovery requires an independent native echo. No local file reader is authorized.

When an ACP tool announcement fails the existing identity or catalog check, the runtime revokes the session and emits one `diagnostic` event with `code: "acp_tool_rejected"`. Its `titleValid` flag describes the expected title format. `catalog` is `unchecked` for a malformed title, `outside` for a name absent from the granted catalogs, `unlisted` for a granted tool whose server has yet to list it to the client, or `match` for a listed tool. `duplicateId` and `priorStage` (null for a new ID) describe reuse. `outstanding` counts prior declarations without completed status, including ones awaiting permission. These fields contain no raw identifiers or tool inputs. They cannot authorize execution, retry, or usage estimates.

In strict mode a rejected tool frame may carry a bounded `context`. Identity or catalog rejections retain the existing event fields. Other invalid declarations, permission requests and updates use `acp_tool_invalid`. A matching, immediately following ACP failure exposes this projection as `toolFailure.rejection`. It records the protocol stage, a coarse source class, title shape, server and catalog comparisons, agreement of the two argument envelopes and agreement with a prior declaration where available. Missing evidence stays unknown. No title, name, identifier, argument or provider message is copied. A match in any field leaves the full authorization checks in place.

With a nonempty `mcpServers` or `stdioMcpServers` list the v3 adapter runs `agy acp`. Regenerate earlier Antigravity plans. Use POSIX, a trusted CLI, `agy-login`, an exact model ID available to that account and a staged workspace without root `.agents`, `.agent` or `.gemini` entries. Any `reasoningEffort` must match the model suffix. API keys, `bypass` and project context are unsupported on this route. Both sandboxed permission modes deny native file, shell and web access in the session settings. Grant only the MCP actions appropriate for the task.

**ACP login storage.** The runtime sets `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true` on the ACP child and its metadata commands. This keeps OAuth refreshes in the temporary home, which may have no default macOS keychain. This CLI switch was checked on agy 1.6.4. Retest it on upgrades. Other CLI features such as plugins can still query the keychain.

Before starting a background job, provide a native file login in the host process's `~/.gemini/antigravity-cli/antigravity-oauth-token`. If the login exists only in the keychain, sign in interactively with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true agy login` under a dedicated worker home and start the worker with the same home. Keep this directory outside the workspace. A missing, empty, linked, or non-private file stops startup before tool credentials are resolved. The runtime never exports a keychain item.

Each session receives a separate copy (file mode `0600`, directory mode `0700`). Strict runs use the login checked by `agy login --status`, including any refresh it performed. Refreshed files are removed with the temporary state and never synced back to the host. If the original login expires or is revoked, renew it separately.

HTTP servers use the [existing request format](#explicit-mcp-servers). For a local stdio service, start with the [example request](examples/antigravity-mcp.json). The host binds each name to a trusted executable only at `run()`.

```js
const execution = plan({
  ...request,
  stdioMcpServers: [{ name: 'local_work', enabledTools: ['project', 'view'] }],
});
const result = await run(execution, {
  trustedStdioMcp: {
    local_work: {
      command: '/absolute/path/to/python3',
      args: ['-IB', '/absolute/path/to/trusted-server.py'],
      enabledTools: ['project', 'view'],
    },
  },
  onEvent(event) {
    if (event.type === 'tool') console.log(event.data.toolName, event.data.status);
  },
});
```

- Keep both the executable and its arguments in trusted application code. Use absolute paths and omit secrets from arguments. The plan hashes the named grants. It cannot attest to the code behind a binding. Local programs run with host privileges, a private working directory, a minimal environment and no inherited agent credentials. They must enforce their own filesystem, network and argument policies.
- The requested local tool list must be nonempty and within the host grant. HTTP and stdio can share a session with up to 16 servers total. Server names and visible tool names must be unique across the session because the permission title identifies the tool alone. Include required parameter names in the prompt when the model needs guidance.
- The runtime disables default customizations and extra credits and opens a private stdio relay for each server. HTTP bearers and local command lines stay in the host. Each call requires an `allow_once` request and an actual matching MCP invocation. Tool results retain native content blocks, including images. Failure, timeout, cancellation and normal termination revoke the relays and stop the local services.
- Inspect the `tool` events (`server`, `toolName`, `toolCallId`, `status`) and verify the application result. A completed turn requires an activated catalog, completed calls, `end_turn` and a clean process exit. It does not require a particular tool to be called. Raw protocol output is excluded from runtime logs. The selected model ID records the accepted session selection.
- One fresh ACP session has one prompt. Only a verified `session/prompt` reply with `end_turn` supplies token counts to `RunResult.usage`. Input includes cache reads (`cachedInputTokens`) and writes (`cachedWriteTokens`). Output includes thoughts (`reasoningTokens`). Missing optional counters stay `null`. When native input excludes cache, the adapter adds the two cache counts only if that exactly reconciles the native total. In the public result, total always equals input plus output. The last complete native turn update can corroborate this reply. Updates and context-window sizes never contribute tokens. Missing, inconsistent or invalid terminal counts leave usage `null` without changing the task outcome. Cost stays `null`. Print mode is unchanged.

#### Print mode

With both MCP lists absent or empty, the process is `agy --output-format stream-json --disable-slash-commands`, plus `--model`, an optional `--effort`, and `--settings` pointing at a temporary file. Print mode reads the prompt from the argument immediately after `--print`, so that flag is last. The plan also keeps the same prompt on stdin; current `agy` ignores plain stdin in print mode. Prompts longer than 100,000 bytes are rejected. `--print-timeout` follows `timeoutMs`. `reasoningEffort` must be one of `low`, `medium`, `high`, `xhigh` or `max` and must agree with the selected model slug.

`read-only` passes `--sandbox --mode plan` and denies writes, commands, web and MCP in the session settings. `workspace-write` passes `--sandbox --mode accept-edits`, allows workspace reads and writes, and denies web, MCP and writes into the temporary state directory. Commands that need to leave the sandbox are not pre-approved. In headless mode an action that still requires approval is soft-denied: the process can exit 0 with `SUCCESS`. `bypass` passes `--dangerously-skip-permissions` and adds no session deny rules. It is not a filesystem boundary. Deny rules already stored under `~/.gemini` can still apply.

Print mode cannot point `~/.gemini` at another directory. User skills, plugins, hooks, MCP servers and conversation data stay in scope. A workspace `.agents/hooks.json` can run even when that folder has never been trusted, and neither `--sandbox` nor a command deny stops those hooks. Print mode rejects `contextMode: 'project'`. The plan hash does not freeze this user-owned CLI state. Callers need a staged workspace they trust. Both print authentication modes keep the real user home so the CLI can find that state and, for Google login, the keychain.

Success requires one `init` event, one `result` with `status: "SUCCESS"`, the same conversation ID, a working directory that matches the requested workspace, and exit 0. Events after that result fail the run. Usage copies the reported input, output, thinking and cache-read counters. `cost` stays `null`. `responseModel` is the model on `init` when the CLI sends one. No Antigravity CLI version is pinned. Windows execution and Gemini API-key authentication remain unverified.

### Pi Agent

Use `adapter: 'pi'` with an installed `pi` executable (`@earendil-works/pi-coding-agent`, reviewed against `1.10.0` and `1.11.0`; Pi adapter version is now 2, recreate older plans) and either `auth: 'api-key'` or `{auth: 'pi-config', model, provider?, piAgentDir?, reasoningEffort?}`. See the [API example](examples/pi-api.json) and the [user configuration example](examples/pi-config.json).

`auth: 'api-key'` uses an isolated temporary `--agent-dir` (`PI_CODING_AGENT_DIR`) containing generated `models.json` and `settings.json`, isolated `HOME`/`XDG_*`, `retry.enabled: false`, `cacheWarming: 'off'`, and `defaultProjectTrust: 'never'`. It supports all three built-in protocols (`responses` → `openai-responses`, `anthropic-messages` → `anthropic-messages`, `chat-completions` → `openai-completions`), strips trailing `/v1` for `anthropic-messages` (matching Claude Code), and resolves the key only at execution into `JS_AGENT_RUNTIME_API_KEY` referenced as `$JS_AGENT_RUNTIME_API_KEY` in `models.json`. `reasoningEffort` accepts `none` (`--thinking off`), `minimal`, `low`, `medium`, `high`, `xhigh` or `max`; `ultra` is rejected.

`auth: 'pi-config'` points `--agent-dir` at `backend.piAgentDir` (default `~/.pi/agent`) without modifying, copying or cleaning it up, and rejects directories that overlap the workspace or temporary state. Pass an explicit `model` (with optional `provider`) or `model: 'configured'` (without `provider`) to leave model selection to Pi's agent-directory settings. For explicit models, `probe({checkLogin:true})` and `run()` preflight run `pi --agent-dir <dir> auth check [--provider <provider>] --model <model> --json --no-refresh` with `PI_OFFLINE=1` and no credentials, reporting only a readiness verdict. For `model: 'configured'`, `probe({checkLogin:true})` skips the check because `pi auth check` requires an explicit provider or model and the runtime never reads user settings files. User settings, `auth.json` and `models.json` remain live CLI-owned inputs not frozen by the plan hash.

Both modes run `pi --mode json --no-session --offline --no-extensions --no-mcp --no-skills --no-prompt-templates --no-themes --no-context-files --no-approve`, passing the prompt over stdin. Nonempty `mcpServers` and `contextMode: 'project'` are rejected. Pi gets a 4,000 ms default `terminationGraceMs`.

Pi has **no built-in OS or filesystem sandbox**. `read-only` restricts tools to `--tools read,grep,find,ls` with no write, edit or shell tools (file reads remain OS-user-scoped). `workspace-write` enables `read`, `edit`, `write`, `grep`, `find`, `ls` and the platform shell (`bash` on POSIX, `powershell` on Windows) and loads a single generated runtime extension (`--no-extensions --extension <stateDir>/pi-runtime/guard.mjs`) that scrubs credential-shaped environment variables (`JS_AGENT_RUNTIME_API_KEY`, `PI_CODING_AGENT_DIR`, `*KEY*`, `*TOKEN*`, `*SECRET*`, `*PASSWORD*`, `*CREDENTIAL*`, `*AUTH*`) from shell tools via `spawnHook` and confines `write`/`edit` via `createWriteToolDefinition`/`createEditToolDefinition` custom `operations` on Pi's actual resolved target paths (blocking writes/edits outside the workspace across `1.10.0` `@`-prefixed paths, `1.11.0` literal `@`/Unicode-space paths, `edit` candidate spellings, `file://` URLs, symlinks/dangling symlinks, and runtime state/auth directories). **Shell commands run by `bash`/`powershell` are not OS-sandboxed** and execute with the OS user's filesystem and network permissions. `bypass` enables unrestricted `write`/`edit` and shell paths while still scrubbing credential-shaped environment variables from shell tools.

Success requires a valid `session` header matching the requested workspace, assistant turn completion with terminal `stopReason: "stop"`, `agent_end` with `willRetry: false`, `agent_settled` with `aborted: false`, no events after `agent_settled`, and exit 0. Because `pi --mode json` can still exit 0 after assistant `error`, `aborted`, `length` or `deferred` stop reasons, non-`stop` terminal responses fail the run. Usage sums completed turns (`inputTokens = input + cacheRead + cacheWrite`, `outputTokens = output`, `cachedInputTokens = cacheRead`, `reasoningTokens = reasoning ?? null`), keeping aggregate usage `null` when zero-output placeholders, nested tool usage or compaction usage would make totals incomplete. `cost` stays `null` (custom models emit synthetic zeros and catalog pricing estimates are not authoritative bills). `responseModel` records the provider-reported `responseModel` when present, falling back to the assistant message's concrete `model`.

`npm run test:pi-native` runs an installed `pi` CLI (`JS_AGENT_RUNTIME_PI_EXECUTABLE`) against a loopback mock server with a fake key, covering `read-only`, `workspace-write` (including write/symlink escape blocking and shell credential scrubbing), `bypass`, all three API protocols, and `pi-config` login checks and `model: 'configured'` execution without calling a paid provider or touching `~/.pi`. Live paid-provider runs and Windows execution remain unverified.

## Live smoke checks

`npm run test:live -- --config /absolute/path/to/targets.json --output /absolute/path/to/new-check-directory` performs real model calls. Its config is `{ "targets": [/* Target objects */], "timeoutMs": 180000 }`; the output directory must be new and its parent must already exist. Supply installed executable paths, native login or the named API-key environment variables. The script does not load `.env` or install CLIs.

Each target gets one independent attempt, with at most three running concurrently and no automatic retry or fallback. After metadata probes, the native agent must read a randomly generated `input.json`, write `result.json` with the same nonce and the correct integer sum, and report the final marker. The host checks the file contents and original input hash without executing agent-generated code. `summary.json` records CLI versions, auth mode, requested/reported model, timings, tool events, exit status, artifact hashes and validation results; per-attempt redacted runtime records remain in `logs/`. Failed attempts remain available for diagnosis. This is separate from the portable fake-CLI test suite.

On 2026-10-24, all five built-in adapters passed one live `workspace-write` attempt on macOS, including tool activity, correct output files, unchanged inputs and exit code zero:

| Adapter | Installed CLI version | Tested authentication and model |
|---|---|---|
| Codex | `0.163.0-alpha.11.2` | ChatGPT login; requested `gpt-6.1-sol`, low effort |
| Claude Code | `2.1.296` | `claude-config`, configured model; reported `claude-opus-5-5` |
| DeepSeek Harness | `0.2.0-rc.2` | DeepSeek API key; requested `deepseek-flash` over Messages |
| OpenCode V2 | `2.0.32` | DeepSeek API key; requested `deepseek-flash` over Chat Completions |
| Cursor Agent | `2026.07.23-e383d2b` | Native login; requested `auto` |

Cursor used `useHttp1ForAgent: true`, `useCurrentUserHomeForLogin: true` and `nativeStallTimeoutMs: 300000`. This result covers these selected local configurations; other authentication modes and models were not part of that live run.

On 2026-10-24, one live attempt also passed on native Windows (10.0.26100 x64, Node.js 24.22.1): Claude Code `2.1.309` (native `claude.exe`), `claude-config` with the configured model (reported `claude-opus-5-5`) and `bypass` permission. Probes passed, the agent used Glob/Read/Write, the output file and unchanged input were verified, and it exited with code zero. No other adapter was tried on Windows.

On 2026-12-01, one live macOS `workspace-write` attempt passed for Antigravity CLI `1.5.20` with `agy-login` and requested `gemini-4-neon-low` (the reported model matched). The agent made six tool calls, wrote `result.json` with the correct nonce and sum, left `input.json` unchanged, returned the final marker and exited with code zero. The Node process inherited its standard `HTTPS_PROXY`. API-key authentication was not part of that run.

## Development and distribution

```sh
npm ci --ignore-scripts
npm test
npm run typecheck
npm pack
```

On Windows, tests whose fake CLIs are shebang scripts are skipped with that reason (Windows cannot start them without a shell). Cursor execution tests hard-link the current Node binary and start the sibling `index.js`, the same entry the Windows adapter uses. `tests/process.test.mjs` covers timeout, cancellation, output limits, descendant cleanup and an end-to-end extension run on every platform by using the current Node executable directly.

An optional `npm run test:sandbox` invokes the installed Codex sandbox in temporary fake repositories (API and native-login plans, read-only and workspace-write). It never requests a model or reads credentials. It is intentionally separate from the portable fake test suite.

Portable tests cover strict validation, auth isolation, all seven built-in routes using fake agents, terminal parsing, redaction, observer errors, output limits, timeout/cancel and child cleanup, extension registration, snapshots and metadata probes. New cases cover OpenCode export reconciliation, Cursor startup/permission/authentication checks, Claude partial output and unknown accounting, native preflight deadlines, subscription cost semantics, Antigravity print-mode plans, session settings and stream-json results, and Pi API/config plans, JSON stream settlement and guard/probe isolation. Config-mode regressions verify that planning performs no configuration reads, native settings remain unchanged, the configured model is inherited and its actual init value recorded, bypass arguments/scrub behavior are explicit, Codex and Claude subscription targets reject bypass, and native auth directories cannot overlap the workspace. Build produces `dist/*.js` and `dist/*.d.ts`; npm packages include only dist, schema, examples and documentation. Consumers should pin a package version or verified tarball; a local source link is for development only. No registry publication is performed by these commands.

## License

[MIT](LICENSE) © 2026 imjszhang.

## npm release automation

Releases use GitHub trusted publishing (OIDC), without stored publishing tokens or routine browser authorization. The manual workflow defaults to preparation only; explicit publication requires the exact source version. See [RELEASING.md](RELEASING.md) for source branches, one-time setup, verification and failure recovery.
