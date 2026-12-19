import path from "node:path";
import type { Backend, RunRequest, Target } from "./types.js";

export function record(value: unknown, label = "value"): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`);
  return value as Record<string, unknown>;
}
export function keys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error(`Unknown ${label} field: ${key}`);
}
export function text(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim() || /[\u0000-\u001f\u007f]/u.test(value)) throw new Error(`${label} must be a non-empty single-line string`);
  return value;
}
export function name(value: unknown, label: string): string {
  const result = text(value, label);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u.test(result) || result.includes("..")) throw new Error(`${label} must be a safe identifier`);
  return result;
}
export function absolute(value: unknown, label: string): string {
  const result = text(value, label);
  if (!path.isAbsolute(result)) throw new Error(`${label} must be absolute`);
  return path.resolve(result);
}
export function integer(value: unknown, label: string, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) throw new Error(`${label} must be an integer between ${min} and ${max}`);
  return value;
}
export function envName(value: unknown, label: string): string {
  const result = text(value, label);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(result)) throw new Error(`${label} must be an environment variable name`);
  return result;
}
/** Windows only starts .cmd/.bat files through cmd.exe; runtime never uses a shell. */
export function nativeExecutable(value: unknown, label: string): string {
  const result = text(value, label);
  if (process.platform === "win32" && /\.(?:cmd|bat)[.\s]*$/iu.test(result)) throw new Error(`${label} must be a native executable on Windows; .cmd and .bat launchers (such as npm shims) require a shell`);
  return result;
}
/** Windows path.relative compares case-insensitively, so differently cased aliases still overlap. */
export function overlaps(a: string, b: string): boolean {
  const inside = (parent: string, child: string): boolean => { const r = path.relative(parent, child); return r === "" || (!r.startsWith(`..${path.sep}`) && r !== ".." && !path.isAbsolute(r)); };
  return inside(a, b) || inside(b, a);
}
export function validateTarget(value: unknown): Target {
  const raw = record(value, "target"); keys(raw, ["name", "harness", "backend"], "target");
  const h = record(raw.harness, "harness"); keys(h, ["adapter", "executable", "permission", "contextMode", "useHttp1ForAgent", "nativeStallTimeoutMs", "useCurrentUserHomeForLogin"], "harness");
  if (h.permission !== "read-only" && h.permission !== "workspace-write" && h.permission !== "bypass") throw new Error("harness.permission must be read-only, workspace-write or bypass");
  if (h.permission === "bypass" && h.adapter !== "claude-code" && h.adapter !== "deepseek-harness" && h.adapter !== "cursor-agent" && h.adapter !== "antigravity" && h.adapter !== "pi") throw new Error("bypass permission is only supported by Claude Code, DeepSeek Harness, Cursor Agent, Antigravity or Pi");
  if (h.contextMode !== undefined && (typeof h.contextMode !== "string" || !["snapshot", "project"].includes(h.contextMode))) throw new Error("Invalid harness.contextMode");
  if (h.contextMode === "project" && h.adapter !== "claude-code" && h.adapter !== "deepseek-harness") throw new Error("project context requires Claude Code or DeepSeek Harness");
  for (const key of ["useHttp1ForAgent", "nativeStallTimeoutMs", "useCurrentUserHomeForLogin"] as const) {
    if (h[key] === undefined) continue;
    if (h.adapter !== "cursor-agent") throw new Error(`harness.${key} requires Cursor Agent`);
    if (key === "nativeStallTimeoutMs") integer(h[key], `harness.${key}`, 30_000, 300_000);
    else if (typeof h[key] !== "boolean") throw new Error(`harness.${key} must be boolean`);
  }
  return { name: name(raw.name, "target.name"), harness: { ...h, adapter: name(h.adapter, "harness.adapter"), executable: nativeExecutable(h.executable, "harness.executable"), permission: h.permission } as Target["harness"], backend: structuredClone(record(raw.backend, "backend")) as Target["backend"] };
}
export function validateBackend(target: Target): Backend {
  const raw = record(target.backend, "backend");
  const deepseek = target.harness.adapter === "deepseek-harness";
  if (deepseek && raw.auth !== "api-key") throw new Error("DeepSeek Harness requires api-key authentication");
  if (target.harness.adapter === "opencode" && raw.auth !== "api-key") throw new Error("OpenCode requires api-key authentication");
  if (target.harness.adapter === "cursor-agent" && raw.auth !== "cursor-login" && raw.auth !== "cursor-api-key") throw new Error("Cursor Agent requires native cursor-login or cursor-api-key authentication");
  if (target.harness.adapter === "antigravity" && raw.auth !== "agy-login" && raw.auth !== "gemini-api-key") throw new Error("Antigravity requires agy-login or gemini-api-key authentication");
  if (target.harness.adapter === "pi" && raw.auth !== "api-key" && raw.auth !== "pi-config") throw new Error("Pi requires api-key or pi-config authentication");
  if (target.harness.contextMode === "project" && !deepseek && raw.auth !== "claude-config") throw new Error("project context requires claude-config authentication");
  const model = text(raw.model, "backend.model");
  if (model === "configured" && raw.auth !== "claude-config" && raw.auth !== "pi-config") throw new Error("model configured is reserved for claude-config or pi-config authentication");
  if (target.harness.permission === "bypass" && target.harness.adapter === "claude-code" && raw.auth !== "claude-config" && raw.auth !== "api-key") throw new Error("Claude bypass permission requires claude-config or api-key authentication");
  const effort = (): void => { if (raw.reasoningEffort !== undefined && (typeof raw.reasoningEffort !== "string" || !["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"].includes(raw.reasoningEffort))) throw new Error("Unsupported reasoningEffort"); };
  if (raw.auth === "api-key") {
    keys(raw, ["auth", "model", "provider", "protocol", "baseURL", "apiKeyEnv", "reasoningEffort"], "API backend");
    name(raw.provider, "backend.provider"); envName(raw.apiKeyEnv, "backend.apiKeyEnv");
    const endpoint = text(raw.baseURL, "backend.baseURL");
    const url = new URL(endpoint);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || endpoint.trim() !== endpoint) throw new Error("backend.baseURL must be an HTTP(S) endpoint without credentials, query or fragment");
    if (target.harness.adapter === "pi") {
      if (raw.protocol !== "responses" && raw.protocol !== "anthropic-messages" && raw.protocol !== "chat-completions") throw new Error("Pi api-key protocol must be responses, anthropic-messages or chat-completions");
    } else {
      const protocol = target.harness.adapter === "codex" ? "responses" : target.harness.adapter === "opencode" ? "chat-completions" : "anthropic-messages";
      if (raw.protocol !== protocol) throw new Error(`${target.harness.adapter} requires ${protocol}`);
    }
    if (raw.reasoningEffort !== undefined && target.harness.adapter !== "codex") {
      if (target.harness.adapter === "claude-code") {
        if (!["low", "high", "max"].includes(String(raw.reasoningEffort))) throw new Error("Claude Code API reasoningEffort must be low, high or max");
      } else if (target.harness.adapter === "pi") {
        if (!["none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(String(raw.reasoningEffort))) throw new Error("Pi reasoningEffort must be none, minimal, low, medium, high, xhigh or max");
      } else throw new Error("reasoningEffort is only supported by Codex, Claude Code API or Pi backends");
    }
    effort();
  } else if (raw.auth === "chatgpt") {
    keys(raw, ["auth", "model", "reasoningEffort", "codexHome", "credentialsStore"], "ChatGPT backend");
    if (target.harness.adapter !== "codex") throw new Error("chatgpt auth requires Codex");
    if (raw.codexHome !== undefined) absolute(raw.codexHome, "backend.codexHome");
    if (raw.credentialsStore !== undefined && (typeof raw.credentialsStore !== "string" || !["auto", "file", "keyring"].includes(raw.credentialsStore))) throw new Error("credentialsStore must be auto, file or keyring");
    effort();
  } else if (raw.auth === "claude-subscription" || raw.auth === "claude-config") {
    keys(raw, ["auth", "model", "claudeConfigDir"], "Claude native backend");
    if (target.harness.adapter !== "claude-code") throw new Error(`${raw.auth} auth requires Claude Code`);
    if (raw.claudeConfigDir !== undefined) absolute(raw.claudeConfigDir, "backend.claudeConfigDir");
  } else if (raw.auth === "cursor-login" || raw.auth === "cursor-api-key") {
    keys(raw, raw.auth === "cursor-login" ? ["auth", "model"] : ["auth", "model", "apiKeyEnv"], "Cursor backend");
    if (target.harness.adapter !== "cursor-agent") throw new Error("Cursor authentication requires Cursor Agent");
    if (raw.apiKeyEnv !== undefined) envName(raw.apiKeyEnv, "backend.apiKeyEnv");
  } else if (raw.auth === "agy-login" || raw.auth === "gemini-api-key") {
    keys(raw, raw.auth === "agy-login" ? ["auth", "model", "reasoningEffort"] : ["auth", "model", "apiKeyEnv", "baseURL", "reasoningEffort"], "Antigravity backend");
    if (target.harness.adapter !== "antigravity") throw new Error("Antigravity authentication requires the antigravity adapter");
    if (target.harness.contextMode === "project") throw new Error("Antigravity does not support project context");
    if (raw.reasoningEffort !== undefined && (typeof raw.reasoningEffort !== "string" || !["low", "medium", "high", "xhigh", "max"].includes(raw.reasoningEffort))) throw new Error("Antigravity reasoningEffort must be low, medium, high, xhigh or max");
    if (raw.apiKeyEnv !== undefined) envName(raw.apiKeyEnv, "backend.apiKeyEnv");
    if (raw.baseURL !== undefined) {
      const endpoint = text(raw.baseURL, "backend.baseURL");
      const url = new URL(endpoint);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || endpoint.trim() !== endpoint) throw new Error("backend.baseURL must be an HTTP(S) endpoint without credentials, query or fragment");
    }
  } else if (raw.auth === "pi-config") {
    keys(raw, ["auth", "model", "provider", "piAgentDir", "reasoningEffort"], "Pi config backend");
    if (target.harness.adapter !== "pi") throw new Error("pi-config requires the pi adapter");
    if (raw.provider !== undefined) {
      if (model === "configured") throw new Error("backend.provider cannot be combined with model configured");
      name(raw.provider, "backend.provider");
    }
    if (raw.piAgentDir !== undefined) absolute(raw.piAgentDir, "backend.piAgentDir");
    if (raw.reasoningEffort !== undefined && (typeof raw.reasoningEffort !== "string" || !["none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(raw.reasoningEffort))) throw new Error("Pi reasoningEffort must be none, minimal, low, medium, high, xhigh or max");
  } else throw new Error("Unsupported built-in backend.auth");
  return { ...raw, model } as Backend;
}
export function validateRequest(value: unknown): RunRequest {
  const raw = record(value, "request"); keys(raw, ["runId", "workspace", "prompt", "target", "timeoutMs", "maxOutputBytes", "terminationGraceMs", "stateDir", "mcpServers", "strictTools"], "request");
  if (typeof raw.prompt !== "string" || !raw.prompt.trim() || raw.prompt.includes("\0")) throw new Error("prompt must be non-empty text without NUL");
  const result: RunRequest = { runId: name(raw.runId, "runId"), workspace: absolute(raw.workspace, "workspace"), prompt: raw.prompt, target: validateTarget(raw.target), timeoutMs: integer(raw.timeoutMs, "timeoutMs", 1, 2_147_483_647) };
  if (raw.maxOutputBytes !== undefined) result.maxOutputBytes = integer(raw.maxOutputBytes, "maxOutputBytes", 1024, 134_217_728);
  if (raw.terminationGraceMs !== undefined) result.terminationGraceMs = integer(raw.terminationGraceMs, "terminationGraceMs", 0, 30_000);
  if (raw.stateDir !== undefined) result.stateDir = absolute(raw.stateDir, "stateDir");
  if (raw.strictTools !== undefined) {
    if (raw.strictTools !== true) throw new Error("strictTools must be true when supplied");
    result.strictTools = true;
  }
  if (raw.mcpServers !== undefined) {
    if (!Array.isArray(raw.mcpServers) || raw.mcpServers.length > 16) throw new Error("mcpServers must be an array of at most 16 explicit HTTP servers");
    if (raw.mcpServers.length && !["codex", "claude-code", "deepseek-harness", "cursor-agent"].includes(result.target.harness.adapter)) throw new Error("Explicit MCP servers require Codex, Claude Code, DeepSeek Harness or Cursor Agent");
    if (raw.mcpServers.length && result.target.harness.adapter === "cursor-agent" && result.target.harness.permission === "bypass")
      throw new Error("Cursor MCP requires read-only or workspace-write permission to isolate credentials");
    const names = new Set<string>();
    result.mcpServers = raw.mcpServers.map(value => {
      const server = record(value, "MCP server"); keys(server, ["name", "url", "bearerTokenRef", "enabledTools"], "MCP server");
      if (typeof server.name !== "string" || !/^[A-Za-z0-9_-]{1,32}$/u.test(server.name) || names.has(server.name)) throw new Error("MCP server names must be unique identifiers of 1–32 letters, digits, underscores or hyphens");
      names.add(server.name);
      let url: URL;
      try {
        if (typeof server.url !== "string" || /[\s\\]/u.test(server.url)) throw new Error();
        url = new URL(server.url);
        if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) throw new Error();
      } catch { throw new Error("MCP url must be HTTP(S) without credentials, query or fragment"); }
      const bearerTokenRef = envName(server.bearerTokenRef, "MCP bearerTokenRef");
      if (server.enabledTools !== undefined && (!Array.isArray(server.enabledTools) || server.enabledTools.length > 256
        || server.enabledTools.some(tool => typeof tool !== "string" || !/^[A-Za-z0-9_-]{1,64}$/u.test(tool))
        || new Set(server.enabledTools).size !== server.enabledTools.length)) throw new Error("MCP enabledTools must be a unique array of literal tool names");
      return { name: server.name, url: url.href, bearerTokenRef, ...(server.enabledTools === undefined ? {} : { enabledTools: [...server.enabledTools as string[]] }) };
    });
  }
  return result;
}
