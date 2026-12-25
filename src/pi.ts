import { homedir } from "node:os";
import path from "node:path";
import { createPiParser } from "./pi-parser.js";
import { overlaps, validateBackend } from "./validation.js";
import type { Adapter, AdapterPlan, PiEffort, Protocol, RunRequest } from "./types.js";

const KEY_ENV = "JS_AGENT_RUNTIME_API_KEY";
export const PI_PROVIDER = "js_agent_runtime";

const PROTOCOL_TO_PI_API: Record<Protocol, string> = {
  responses: "openai-responses",
  "anthropic-messages": "anthropic-messages",
  "chat-completions": "openai-completions",
};

const EFFORT_TO_PI_THINKING: Record<PiEffort, string> = {
  none: "off",
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
};

function piBaseUrl(protocol: Protocol, baseURL: string): string {
  const trimmed = baseURL.replace(/\/+$/u, "");
  // Pi's Anthropic SDK appends /v1/messages itself, matching Claude Code's base URL convention.
  return protocol === "anthropic-messages" ? trimmed.replace(/\/v1$/u, "") : trimmed;
}

export function piAuthDir(request: RunRequest): string {
  const backend = request.target.backend;
  if (backend.auth !== "pi-config") throw new Error("piAuthDir requires pi-config authentication");
  return typeof backend.piAgentDir === "string" ? backend.piAgentDir : path.join(homedir(), ".pi", "agent");
}

export function piAuthCheckArgs(request: RunRequest): string[] | null {
  const backend = request.target.backend;
  if (backend.auth !== "pi-config") throw new Error("piAuthCheckArgs requires pi-config authentication");
  if (backend.model === "configured") return null;
  const args = ["--agent-dir", piAuthDir(request), "auth", "check"];
  if (typeof backend.provider === "string") args.push("--provider", backend.provider);
  args.push("--model", backend.model, "--json", "--no-refresh");
  return args;
}

/**
 * Generates an explicit Pi runtime extension loaded via `--no-extensions --extension <path>`.
 * It always scrubs credential-shaped variables from shell tools, and in `workspace-write`
 * wraps `write` and `edit` via `createWriteToolDefinition` / `createEditToolDefinition`
 * custom `operations` to confine Pi's resolved target paths to the requested workspace
 * (blocking outside paths, symlinks/dangling symlinks, `file://` URLs, `edit` candidate
 * spellings, and state/auth dirs). Shell commands themselves are not OS-sandboxed by Pi.
 */
function buildRuntimeExtension(options: { workspace: string; stateDir: string; protectedDir?: string; confineFileWrites: boolean }): string {
  const config = JSON.stringify(options);
  return `import fs from "node:fs";
import fsPromises from "node:fs/promises";
import path from "node:path";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createPowerShellToolDefinition,
  createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";

const CONFIG = ${config};
const SENSITIVE_ENV = /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH|^PI_CODING_AGENT_DIR$|^PI_CODING_AGENT_SESSION_DIR$/i;

function scrubEnv(ctx) {
  const env = { ...ctx.env };
  for (const name of Object.keys(env)) {
    if (SENSITIVE_ENV.test(name)) delete env[name];
  }
  return { ...ctx, env };
}

function resolveReal(target, depth = 0) {
  if (depth > 40) throw new Error("Too many symbolic links while resolving path");
  const resolved = path.resolve(target);
  const tail = [];
  let current = resolved;
  while (true) {
    try {
      const real = fs.realpathSync.native(current);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      let stat = null;
      try { stat = fs.lstatSync(current); } catch {}
      if (stat && stat.isSymbolicLink()) {
        const linkTarget = fs.readlinkSync(current);
        const base = path.isAbsolute(linkTarget) ? linkTarget : path.resolve(resolveReal(path.dirname(current), depth + 1), linkTarget);
        return resolveReal(tail.length ? path.join(base, ...tail.reverse()) : base, depth + 1);
      }
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

function inside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel));
}

export default function jsAgentRuntimePiGuard(pi) {
  pi.registerTool(createBashToolDefinition(CONFIG.workspace, { spawnHook: scrubEnv }));
  if (process.platform === "win32") {
    pi.registerTool(createPowerShellToolDefinition(CONFIG.workspace, { spawnHook: scrubEnv }));
  }
  if (!CONFIG.confineFileWrites) return;
  const workspaceReal = resolveReal(CONFIG.workspace);
  const stateReal = resolveReal(CONFIG.stateDir);
  const protectedReal = CONFIG.protectedDir ? resolveReal(CONFIG.protectedDir) : null;
  function assertAllowedPath(targetPath) {
    if (typeof targetPath !== "string" || !targetPath) {
      throw new Error("File mutation requires a string path inside the workspace");
    }
    const resolved = resolveReal(targetPath);
    if (inside(stateReal, resolved) || (protectedReal && inside(protectedReal, resolved))) {
      throw new Error("Write into runtime state or authentication directory is denied");
    }
    if (!inside(workspaceReal, resolved)) {
      throw new Error("Write outside workspace is denied in workspace-write mode");
    }
  }
  pi.registerTool(createWriteToolDefinition(CONFIG.workspace, {
    operations: {
      mkdir: async dir => {
        assertAllowedPath(dir);
        await fsPromises.mkdir(dir, { recursive: true });
      },
      writeFile: async (filePath, content) => {
        assertAllowedPath(filePath);
        await fsPromises.writeFile(filePath, content, "utf-8");
      },
    },
  }));
  pi.registerTool(createEditToolDefinition(CONFIG.workspace, {
    operations: {
      access: async filePath => {
        assertAllowedPath(filePath);
        await fsPromises.access(filePath, fs.constants.R_OK | fs.constants.W_OK);
      },
      readFile: async filePath => {
        assertAllowedPath(filePath);
        return fsPromises.readFile(filePath);
      },
      writeFile: async (filePath, content) => {
        assertAllowedPath(filePath);
        await fsPromises.writeFile(filePath, content, "utf-8");
      },
    },
  }));
}
`;
}

function piPlan(request: RunRequest, stateDir: string): AdapterPlan {
  const backend = validateBackend(request.target);
  if (backend.auth !== "api-key" && backend.auth !== "pi-config") throw new Error("Pi requires api-key or pi-config authentication");
  const permission = request.target.harness.permission;
  const isApi = backend.auth === "api-key";
  const agentDir = isApi ? path.join(stateDir, "pi-agent") : piAuthDir(request);
  if (!isApi && (overlaps(agentDir, request.workspace) || overlaps(agentDir, stateDir))) {
    throw new Error("Pi authentication directory must not overlap workspace or temporary state");
  }

  const files: AdapterPlan["files"] = [];
  if (isApi) {
    const reasoningEnabled = backend.reasoningEffort !== undefined && backend.reasoningEffort !== "none";
    const modelEntry: Record<string, unknown> = {
      id: backend.model,
      name: backend.model,
      ...(reasoningEnabled ? { reasoning: true, thinkingLevelMap: { xhigh: "xhigh", max: "max" } } : {}),
    };
    const modelsJson = {
      providers: {
        [PI_PROVIDER]: {
          baseUrl: piBaseUrl(backend.protocol, backend.baseURL),
          api: PROTOCOL_TO_PI_API[backend.protocol],
          apiKey: `$${KEY_ENV}`,
          models: [modelEntry],
        },
      },
    };
    const settingsJson = {
      defaultProjectTrust: "never",
      cacheWarming: "off",
      retry: { enabled: false },
      enableAnalytics: false,
      quietStartup: true,
    };
    files.push(
      { path: path.join(agentDir, "models.json"), content: JSON.stringify(modelsJson, null, 2) + "\n", mode: 0o600 },
      { path: path.join(agentDir, "settings.json"), content: JSON.stringify(settingsJson, null, 2) + "\n", mode: 0o600 },
    );
  }

  const readOnly = permission === "read-only";
  const shellTool = process.platform === "win32" ? "powershell" : "bash";
  const tools = readOnly ? "read,grep,find,ls" : `read,${shellTool},edit,write,grep,find,ls`;
  const guardPath = path.join(stateDir, "pi-runtime", "guard.mjs");
  if (!readOnly) {
    files.push({
      path: guardPath,
      content: buildRuntimeExtension({
        workspace: request.workspace,
        stateDir,
        ...(isApi ? {} : { protectedDir: agentDir }),
        confineFileWrites: permission === "workspace-write",
      }),
      mode: 0o600,
    });
  }

  const args = [
    "--agent-dir", agentDir,
    "--mode", "json",
    "--no-session",
    "--offline",
    "--no-extensions",
    ...(readOnly ? [] : ["--extension", guardPath]),
    "--no-mcp",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--no-context-files",
    "--no-approve",
    "--tools", tools,
  ];
  if (isApi) {
    args.push("--provider", PI_PROVIDER, "--model", backend.model);
  } else if (backend.model !== "configured") {
    if (backend.provider !== undefined) args.push("--provider", backend.provider);
    args.push("--model", backend.model);
  }
  if (backend.reasoningEffort !== undefined) {
    const thinking = EFFORT_TO_PI_THINKING[backend.reasoningEffort as PiEffort];
    if (!thinking) throw new Error("Unsupported Pi reasoningEffort");
    args.push("--thinking", thinking);
  }

  const env: Record<string, string> = {
    HOME: stateDir,
    USERPROFILE: stateDir,
    XDG_CONFIG_HOME: path.join(stateDir, ".config"),
    XDG_CACHE_HOME: path.join(stateDir, ".cache"),
    XDG_DATA_HOME: path.join(stateDir, ".local/share"),
    XDG_STATE_HOME: path.join(stateDir, ".local/state"),
    GIT_CEILING_DIRECTORIES: request.workspace,
    PI_CODING_AGENT_DIR: agentDir,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    NO_COLOR: "1",
  };

  return {
    files,
    process: {
      executable: request.target.harness.executable,
      args,
      cwd: request.workspace,
      stdin: request.prompt,
      env,
    },
    ...(isApi ? { credential: { ref: backend.apiKeyEnv, envVar: KEY_ENV } } : {}),
  };
}

export const piAdapter: Adapter = {
  id: "pi",
  version: "2",
  validate: target => { validateBackend(target); },
  plan: (request, context) => piPlan(request, context.stateDir),
  createParser: createPiParser,
  probeArgs: ["--version"],
};
