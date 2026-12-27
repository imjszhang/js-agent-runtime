import { antigravityStrict } from "./antigravity-tools.js";
import path from "node:path";
import { homedir } from "node:os";
import { createAntigravityParser } from "./antigravity-parser.js";
import { AntigravityAcp } from "./antigravity-acp.js";
import { overlaps, validateBackend } from "./validation.js";
import type { Adapter, AdapterPlan, RunRequest, Target } from "./types.js";

/** One argv string stays under Linux MAX_ARG_STRLEN (131072). Print mode does not read plain stdin. */
export const ANTIGRAVITY_PROMPT_MAX_BYTES = 100_000;

function rulePath(value: string, label: string): string {
  if (/[()*?\u0000-\u001f\u007f]/u.test(value)) throw new Error(`${label} contains characters Antigravity permission rules cannot express`);
  return value;
}

function settings(request: RunRequest, stateDir: string, apiKey: boolean): Record<string, unknown> {
  const permission = request.target.harness.permission;
  const common = { disableSlashCommands: true, ...(apiKey ? { modelProvider: "gemini" } : {}) };
  if (permission === "bypass") return { ...common, toolPermission: "always-proceed" };
  const workspace = rulePath(request.workspace, "workspace");
  const network = ["mcp(*)", "read_url(*)", "execute_url(*)", "download_url(*)"];
  if (permission === "read-only") return {
    ...common, agentMode: "plan", toolPermission: "request-review", enableTerminalSandbox: true, allowNonWorkspaceAccess: false,
    permissions: { allow: [`read_file(${workspace})`], deny: ["write_file(*)", "command(*)", ...network] },
  };
  const state = rulePath(stateDir, "stateDir");
  return {
    ...common, agentMode: "accept-edits", toolPermission: "proceed-in-sandbox", enableTerminalSandbox: true, allowNonWorkspaceAccess: false,
    permissions: {
      allow: [`read_file(${workspace})`, `write_file(${workspace})`],
      deny: [`write_file(${state})`, ...network],
    },
  };
}

function validateAcp(target: Target): void {
  if (target.backend.auth !== "agy-login" || target.harness.permission === "bypass")
    throw new Error("Explicit MCP on Antigravity requires agy-login and sandboxed permissions");
  const { model, reasoningEffort } = target.backend;
  if (reasoningEffort && (typeof model !== "string" || typeof reasoningEffort !== "string" || !model.endsWith("-" + reasoningEffort)))
    throw new Error("Antigravity ACP selects effort through the exact model ID");
}

const useAcp = (r: RunRequest) => !!(r.mcpServers?.length || r.stdioMcpServers?.length);

function planAcp(request: RunRequest, stateDir: string): AdapterPlan {
  validateAcp(request.target);
  if (request.strictTools && (request.stdioMcpServers?.length || process.platform === "win32"))
    throw new Error("Strict Antigravity requires one POSIX loopback server");
  const home = path.join(stateDir, "home");
  // No ambient registration, extra credits, blanket approvals or model fallback.
  const config = {
    useG1Credits: false, disableSlashCommands: true, allowNonWorkspaceAccess: false,
    toolPermission: "request-review", enableTerminalSandbox: true,
    permissions: { allow: [], deny: ["command(*)", "read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "download_url(*)", "search_web(*)"] },
  };
  return {
    files: [{ path: path.join(home, ".gemini", "antigravity-cli", "settings.json"), mode: 0o600, content: JSON.stringify(config) + "\n" }],
    process: {
      executable: request.target.harness.executable, cwd: request.workspace, stdin: request.prompt,
      args: ["acp", "--sandbox", "--include-default-customizations=false", "--disable-telemetry"],
      // Also inherited by the isolated login check. A temporary HOME has no
      // default macOS keychain in which to save a refreshed Google login.
      env: { HOME: home, USERPROFILE: home, TMPDIR: home + path.sep, NO_COLOR: "1",
        GIT_CEILING_DIRECTORIES: request.workspace, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true" },
    },
  };
}

export function planAntigravity(request: RunRequest, stateDir: string): AdapterPlan {
  const backend = validateBackend(request.target);
  if (backend.auth !== "agy-login" && backend.auth !== "gemini-api-key") throw new Error("Antigravity requires agy-login or gemini-api-key authentication");
  if (overlaps(stateDir, request.workspace)) throw new Error("Antigravity stateDir must not overlap workspace");
  if (useAcp(request)) return planAcp(request, stateDir);
  if (Buffer.byteLength(request.prompt) > ANTIGRAVITY_PROMPT_MAX_BYTES) throw new Error(`Antigravity print mode takes the prompt as one argument and rejects prompts over ${ANTIGRAVITY_PROMPT_MAX_BYTES} bytes`);
  const apiKey = backend.auth === "gemini-api-key";
  const bypass = request.target.harness.permission === "bypass";
  const settingsPath = path.join(stateDir, "antigravity-settings.json");
  const seconds = Math.max(1, Math.ceil(request.timeoutMs / 1000));
  const args = ["--output-format", "stream-json", "--disable-slash-commands", "--model", backend.model];
  if (backend.reasoningEffort !== undefined) args.push("--effort", backend.reasoningEffort);
  if (bypass) args.push("--dangerously-skip-permissions");
  else args.push("--sandbox", "--mode", request.target.harness.permission === "read-only" ? "plan" : "accept-edits");
  // `--print` consumes the next argv element. Every other flag stays before it.
  // stdin repeats the prompt so the plan retains it; print mode ignores plain stdin.
  args.push("--settings", settingsPath, "--print-timeout", `${seconds}s`, "--print", request.prompt);
  const env: Record<string, string> = { HOME: homedir(), USERPROFILE: homedir(), NO_COLOR: "1", GIT_CEILING_DIRECTORIES: request.workspace };
  if (backend.auth === "gemini-api-key" && backend.baseURL !== undefined) env.GOOGLE_GEMINI_BASE_URL = backend.baseURL.replace(/\/+$/u, "");
  return {
    files: [{ path: settingsPath, content: JSON.stringify(settings(request, stateDir, apiKey), null, 2) + "\n", mode: 0o600 }],
    process: { executable: request.target.harness.executable, args, cwd: request.workspace, stdin: request.prompt, env },
    ...(apiKey ? { credential: { ref: backend.apiKeyEnv ?? "GEMINI_API_KEY", envVar: "GEMINI_API_KEY" } } : {}),
  };
}

export const antigravityAdapter: Adapter = {
  id: "antigravity", version: "3", validate: target => { validateBackend(target); },
  mcp: { validate: validateAcp, strict: antigravityStrict },
  plan: (request, context) => planAntigravity(request, context.stateDir),
  createParser: request => request && useAcp(request) ? new AntigravityAcp(request) : createAntigravityParser(request),
  probeArgs: ["--version"],
};
