import { getMcpAdapter } from "./registry.js";
import { absolute, envName, integer, keys, name, record, validateTarget } from "./validation.js";
import type { RunRequest } from "./types.js";

export function toolNames(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 256 ||
      Array.from(value).some(tool => typeof tool !== "string" || !/^[A-Za-z0-9_-]{1,64}$/u.test(tool)) ||
      new Set(value).size !== value.length) throw new Error("MCP enabledTools must be a unique array of literal tool names");
  return [...value];
}

export function validateRequest(value: unknown): RunRequest {
  const raw = record(value, "request"); keys(raw, ["runId", "workspace", "prompt", "target", "timeoutMs", "maxOutputBytes", "terminationGraceMs", "stateDir", "mcpServers", "stdioMcpServers", "strictTools", "toolRecovery"], "request");
  if (typeof raw.prompt !== "string" || !raw.prompt.trim() || raw.prompt.includes("\0")) throw new Error("prompt must be non-empty text without NUL");
  const result: RunRequest = { runId: name(raw.runId, "runId"), workspace: absolute(raw.workspace, "workspace"), prompt: raw.prompt, target: validateTarget(raw.target), timeoutMs: integer(raw.timeoutMs, "timeoutMs", 1, 2_147_483_647) };
  if (raw.maxOutputBytes !== undefined) result.maxOutputBytes = integer(raw.maxOutputBytes, "maxOutputBytes", 1024, 134_217_728);
  if (raw.terminationGraceMs !== undefined) result.terminationGraceMs = integer(raw.terminationGraceMs, "terminationGraceMs", 0, 30_000);
  if (raw.stateDir !== undefined) result.stateDir = absolute(raw.stateDir, "stateDir");
  if (raw.strictTools !== undefined) {
    if (raw.strictTools !== true) throw new Error("strictTools must be true when supplied");
    result.strictTools = true;
  }
  if (raw.toolRecovery !== undefined) {
    if (!result.strictTools) throw new Error("Tool recovery requires strict tools");
    const policy = record(raw.toolRecovery, "toolRecovery");
    keys(policy, ["readTool", "onPending"], "toolRecovery");
    result.toolRecovery = { readTool: toolNames([policy.readTool])[0]! };
    if (policy.onPending !== undefined) {
      if (policy.onPending !== "request_read" && policy.onPending !== "recover_notice") throw new Error("Invalid toolRecovery.onPending");
      result.toolRecovery.onPending = policy.onPending;
    }
  }
  const names = new Set<string>();
  function serverName(value: unknown): string {
    if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,32}$/u.test(value) || names.has(value)) throw new Error("MCP server names must be unique identifiers of 1–32 letters, digits, underscores or hyphens");
    names.add(value);
    return value;
  }
  const http = raw.mcpServers === undefined ? [] : raw.mcpServers;
  const stdio = raw.stdioMcpServers === undefined ? [] : raw.stdioMcpServers;
  if (!Array.isArray(http) || !Array.isArray(stdio) || http.length + stdio.length > 16)
    throw new Error("mcpServers and stdioMcpServers must be arrays of at most 16 servers in total");
  if (http.length || stdio.length) {
    const adapter = result.target.harness.adapter, mcp = getMcpAdapter(adapter);
    if (!mcp) throw new Error("Explicit MCP requires a trusted adapter with MCP support");
    if (stdio.length && adapter !== "antigravity") throw new Error("Local stdio MCP requires Antigravity ACP");
    mcp.validate?.(structuredClone(result.target));
  }
  if (raw.stdioMcpServers !== undefined) {
    result.stdioMcpServers = Array.from(stdio, value => {
      const server = record(value, "stdio MCP server"); keys(server, ["name", "enabledTools"], "stdio MCP server");
      const enabledTools = toolNames(server.enabledTools);
      if (!enabledTools.length) throw new Error("Local stdio MCP requires a nonempty tool list");
      return { name: serverName(server.name), enabledTools };
    });
  }
  if (raw.mcpServers !== undefined) {
    result.mcpServers = Array.from(http, value => {
      const server = record(value, "MCP server"); keys(server, ["name", "url", "bearerTokenRef", "enabledTools"], "MCP server");
      let url: URL;
      try {
        if (typeof server.url !== "string" || /[\s\\]/u.test(server.url)) throw new Error();
        url = new URL(server.url);
        if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) throw new Error();
      } catch { throw new Error("MCP url must be HTTP(S) without credentials, query or fragment"); }
      const bearerTokenRef = envName(server.bearerTokenRef, "MCP bearerTokenRef");
      return { name: serverName(server.name), url: url.href, bearerTokenRef, ...(server.enabledTools === undefined ? {} : { enabledTools: toolNames(server.enabledTools) }) };
    });
  }
  return result;
}
