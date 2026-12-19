import { createCodexApp } from "./codex-app.js";
import { CODEX_PROVIDER, codexStrictTools } from "./codex-tools.js";
import { claudeStrictTools } from "./claude-tools.js";
import path from "node:path";
import { homedir } from "node:os";
import { createParser } from "./parsers.js";
import { nativeCodexProviderConfig } from "./codex-native.js";
import { planClaudeSubscriptionShell } from "./claude-shell.js";
import { mcpBridgeArgs, mcpTokenEnv, planMcpShell } from "./mcp.js";
import { deepseekAdapter } from "./deepseek.js";
import { opencodeAdapter } from "./opencode.js";
import { cursorAdapter } from "./cursor.js";
import { antigravityAdapter } from "./antigravity.js";
import { piAdapter } from "./pi.js";
import { overlaps, validateBackend } from "./validation.js";
import type { Adapter, AdapterPlan, RunRequest } from "./types.js";

function environment(state: string): Record<string, string> {
  return { HOME: state, USERPROFILE: state, XDG_CONFIG_HOME: path.join(state, ".config"), XDG_CACHE_HOME: path.join(state, ".cache"), XDG_DATA_HOME: path.join(state, ".local/share"), XDG_STATE_HOME: path.join(state, ".local/state"), NO_COLOR: "1" };
}
function codexPlan(request: RunRequest, stateDir: string): AdapterPlan {
  const b = validateBackend(request.target), subscription = b.auth === "chatgpt";
  if (b.auth !== "api-key" && b.auth !== "chatgpt") throw new Error("Invalid Codex authentication");
  const authDir = b.auth === "chatgpt" ? b.codexHome ?? path.join(homedir(), ".codex") : path.join(stateDir, "codex");
  if (subscription && (overlaps(authDir, request.workspace) || overlaps(authDir, stateDir))) throw new Error("Codex authentication directory must not overlap workspace or temporary state");
  const env = { ...environment(stateDir), CODEX_HOME: authDir, GIT_CEILING_DIRECTORIES: request.workspace };
  const config: Record<string, unknown> = {
    approval_policy: "never", cli_auth_credentials_store: b.auth === "chatgpt" ? b.credentialsStore ?? "auto" : "file",
    "shell_environment_policy.inherit": "core", "shell_environment_policy.ignore_default_excludes": false,
    "shell_environment_policy.exclude": ["*KEY*", "*TOKEN*", "*SECRET*", "*PASSWORD*", "CODEX_HOME", ...(subscription ? ["*PROXY*", "*proxy*"] : [])],
    project_doc_max_bytes: 0, project_root_markers: [], check_for_update_on_startup: false, "features.plugins": false, "features.hooks": false,
    "features.apps": false, "features.memories": false, "features.skip_host_skill_discovery": true,
    "features.skill_search": false, "features.skill_mcp_dependency_install": false,
    "agents.enabled": false, "analytics.enabled": false, "feedback.enabled": false,
    "history.persistence": "none", web_search: "disabled", mcp_servers: {},
    sqlite_home: path.join(stateDir, "codex-state"), log_dir: path.join(stateDir, "codex-logs"),
    [`projects.${JSON.stringify(request.workspace)}.trust_level`]: "untrusted",
  };
  if (b.auth === "chatgpt") {
    Object.assign(config, nativeCodexProviderConfig(CODEX_PROVIDER));
    if (!request.strictTools) Object.assign(config, {
      default_permissions: "js_agent_runtime",
      "permissions.js_agent_runtime.extends": request.target.harness.permission === "workspace-write" ? ":workspace" : ":read-only",
    });
  } else Object.assign(config, {
    model_provider: "js_agent_runtime", "model_providers.js_agent_runtime.name": "js-agent-runtime",
    "model_providers.js_agent_runtime.base_url": b.baseURL.replace(/\/+$/u, ""),
    "model_providers.js_agent_runtime.env_key": "JS_AGENT_RUNTIME_API_KEY",
    "model_providers.js_agent_runtime.wire_api": "responses", "model_providers.js_agent_runtime.requires_openai_auth": false,
  });
  if (b.reasoningEffort !== undefined) config.model_reasoning_effort = b.reasoningEffort;
  if (request.strictTools) {
    // One isolated App Server thread. Register no MCP servers inside the CLI.
    // Its host translates validated dynamic calls to the one declared endpoint.
    Object.assign(config, {
      // The CLI otherwise shortens the tool text before the next model
      // request, even when item/completed still echoes the original. The
      // process byte budget is a conservative upper bound on text tokens.
      tool_output_token_limit: request.maxOutputBytes ?? 16_777_216,
      "features.shell_tool": false, "features.view_image": false, "features.multi_agent": false,
      "features.multi_agent_v2": false, "features.step_model_switching": false,
      "features.tool_suggest": false, "features.sleep_tool": false,
      "otel.log_user_prompt": false, "otel.exporter": "none",
      [`model_providers.${CODEX_PROVIDER}.request_max_retries`]: 0,
      [`model_providers.${CODEX_PROVIDER}.stream_max_retries`]: 0,
    });
    const args = ["--no-daemon", "app-server", "--listen", "stdio://",
      ...Object.entries(config).flatMap(([key, value]) => ["-c", key + "=" + JSON.stringify(value)])];
    return { files: [], process: { executable: request.target.harness.executable, args, cwd: request.workspace, stdin: request.prompt, env } };
  }
  for (const [index, server] of (request.mcpServers ?? []).entries()) {
    const prefix = `mcp_servers.${server.name}`;
    Object.assign(config, { [`${prefix}.url`]: server.url, [`${prefix}.bearer_token_env_var`]: mcpTokenEnv(index),
      [`${prefix}.startup_timeout_sec`]: 30, [`${prefix}.tool_timeout_sec`]: 400,
      ...(server.enabledTools !== undefined ? { [`${prefix}.enabled_tools`]: server.enabledTools } : {}) });
  }
  const args = ["--no-daemon", "exec", "--json", "--ephemeral", "--skip-git-repo-check", "--ignore-user-config", "--ignore-rules", ...(subscription ? [] : ["--sandbox", request.target.harness.permission]), "--model", b.model];
  for (const [key, value] of Object.entries(config)) args.push("-c", `${key}=${JSON.stringify(value)}`);
  if (subscription) args.push("-c", `permissions.js_agent_runtime.filesystem={ ${JSON.stringify(authDir)} = "deny" }`);
  args.push("-");
  return { files: [], process: { executable: request.target.harness.executable, args, cwd: request.workspace, stdin: request.prompt, env }, ...(b.auth === "api-key" ? { credential: { ref: b.apiKeyEnv, envVar: "JS_AGENT_RUNTIME_API_KEY" } } : {}) };
}
function claudePlan(request: RunRequest, stateDir: string): AdapterPlan {
  const b = validateBackend(request.target), configured = b.auth === "claude-config", native = b.auth === "claude-subscription" || configured;
  if (b.auth !== "api-key" && b.auth !== "claude-subscription" && b.auth !== "claude-config") throw new Error("Invalid Claude authentication");
  const bypass = request.target.harness.permission === "bypass";
  const projectContext = request.target.harness.contextMode === "project";
  const authDir = b.auth !== "api-key" ? b.claudeConfigDir ?? path.join(homedir(), ".claude") : path.join(stateDir, "claude");
  if (native && (overlaps(authDir, request.workspace) || overlaps(authDir, stateDir))) throw new Error("Claude authentication directory must not overlap workspace or temporary state");
  const env: Record<string, string> = {
    ...environment(stateDir), GIT_CEILING_DIRECTORIES: request.workspace, DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1",
    // Claude 2.1.296 forces permissionMode=default and suppresses explicit MCP
    // when scrub=1. MCP uses the credential-scrubbing shell wrapper below.
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: bypass || request.mcpServers?.length ? "0" : "1",
    CLAUDE_CODE_TMPDIR: path.join(stateDir, "tmp"), CLAUDE_CODE_DEBUG_LOGS_DIR: path.join(stateDir, "claude-debug.log"),
    ...(configured ? {} : { ANTHROPIC_BASE_URL: b.auth === "api-key" ? b.baseURL.replace(/\/+$/u, "").replace(/\/v1$/u, "") : "https://api.anthropic.com" }),
  };
  // Explicitly setting the default directory changes native macOS Keychain identity.
  if (configured || (b.auth === "claude-subscription" && b.claudeConfigDir === undefined)) { env.HOME = homedir(); env.USERPROFILE = homedir(); }
  if (b.auth === "api-key" || b.claudeConfigDir !== undefined) env.CLAUDE_CONFIG_DIR = authDir;
  const nativeShell = b.auth === "claude-subscription" && b.claudeConfigDir === undefined
    ? planClaudeSubscriptionShell(authDir, stateDir) : { env: {}, files: [] };
  const mcpShell = planMcpShell(request, stateDir, nativeShell.env.CLAUDE_CODE_SHELL);
  const shell = { env: { ...nativeShell.env, ...mcpShell.env }, files: [...nativeShell.files, ...mcpShell.files] };
  Object.assign(env, shell.env);
  const tools = request.strictTools ? "" : (request.target.harness.permission !== "read-only" ? "Read,Glob,Grep,Edit,Write,Bash" : "Read,Glob,Grep") + (projectContext ? ",Skill" : "");
  const mcpServers = Object.fromEntries((request.mcpServers ?? []).map((server, index) => [server.name, {
    type: "stdio", command: process.execPath, args: mcpBridgeArgs(server, index), env: { [mcpTokenEnv(index)]: `\${${mcpTokenEnv(index)}}`, NODE_USE_ENV_PROXY: "0" },
  }]));
  const allowedTools = [...(tools ? [tools] : []), ...(request.mcpServers ?? []).flatMap(server => server.enabledTools === undefined
    ? [`mcp__${server.name}__*`] : server.enabledTools.map(tool => `mcp__${server.name}__${tool}`))].join(",");
  const settingsPath = path.join(stateDir, "settings.json");
  const protectedPaths = native ? [authDir, path.join(path.dirname(authDir), ".claude.json"), path.join(homedir(), "Library/Keychains")] : [];
  const settings = {
    disableAllHooks: true,
    permissions: bypass ? { defaultMode: "bypassPermissions" } : { defaultMode: "dontAsk", blockReadsOutsideWorkingDirectories: true },
    ...(bypass ? { sandbox: { enabled: false } } : request.target.harness.permission === "workspace-write" ? { sandbox: {
      enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false, excludedCommands: [],
      filesystem: { denyRead: protectedPaths, denyWrite: [...protectedPaths, settingsPath, ...(shell.files.length ? [path.join(stateDir, "claude-shell")] : [])] },
      credentials: { envVars: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR",
        ...(request.mcpServers ?? []).map((_, index) => mcpTokenEnv(index)),
        ...(b.auth === "claude-subscription" ? ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "all_proxy", "no_proxy"] : [])].map(name => ({ name, mode: "deny" })) },
    } } : {}),
  };
  return {
    files: [{ path: settingsPath, content: JSON.stringify(settings, null, 2) + "\n", mode: 0o600 }, ...shell.files],
    process: { executable: request.target.harness.executable,
      args: ["-p", "--output-format", "stream-json", ...(b.auth === "api-key" ? ["--include-partial-messages"] : []), "--verbose", ...(native ? [] : ["--bare"]),
        ...(configured || bypass ? [] : [...(request.mcpServers?.length ? [] : ["--safe-mode"]), "--restricted"]), ...(projectContext ? [] : ["--disable-slash-commands"]), "--no-chrome", "--no-session-persistence",
        "--permission-mode", bypass ? "bypassPermissions" : "dontAsk", "--permission-prompts", "none", "--tools", tools, "--allowedTools", allowedTools,
        "--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers }), "--settings", settingsPath, "--setting-sources", projectContext ? "user,project,local" : configured ? "user" : "",
        ...(configured && b.model === "configured" ? [] : ["--model", b.model]),
        ...(b.auth === "api-key" && b.reasoningEffort !== undefined ? ["--effort", b.reasoningEffort] : [])],
      cwd: request.workspace, stdin: request.prompt, env },
    ...(b.auth === "api-key" ? { credential: { ref: b.apiKeyEnv, envVar: "ANTHROPIC_API_KEY" } } : {}),
  };
}
export const builtInAdapters: Adapter[] = [
  { ...deepseekAdapter, mcp: {} },
  opencodeAdapter,
  cursorAdapter,
  antigravityAdapter,
  piAdapter,
  { id: "codex", version: "3", mcp: { strict: codexStrictTools }, validate: target => { validateBackend(target); },
    plan: (request, c) => codexPlan(request, c.stateDir),
    createParser: request => request?.strictTools ? createCodexApp(request) : createParser("codex"), probeArgs: ["--version"] },
  { id: "claude-code", version: "3", mcp: { strict: claudeStrictTools }, validate: target => { validateBackend(target); }, plan: (request, c) => claudePlan(request, c.stateDir), createParser: () => createParser("claude-code"), probeArgs: ["--version"] },
];
