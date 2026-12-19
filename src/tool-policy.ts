import type { RunRequest, Target } from "./types.js";
import { validateBackend, validateTarget } from "./validation.js";

/** Native login only. Ordinary explicit MCP support alone is insufficient. */
export function strictToolCapabilities(value: Target) {
  const target = validateTarget(value);
  const { harness, backend } = target;
  const { adapter, permission } = harness;
  const explicitMcp = ["codex", "claude-code", "deepseek-harness", "cursor-agent"].includes(adapter);
  const command = adapter === "cursor-agent" ? "cursor-agent" : adapter === "claude-code" ? "claude" : null;
  const nativeLogin = (adapter === "cursor-agent" && backend.auth === "cursor-login") ||
    (adapter === "claude-code" && backend.auth === "claude-subscription");
  if (command) validateBackend(target);
  const pinned = typeof backend.model === "string" && /^[a-zA-Z0-9][a-zA-Z0-9.-]{0,127}$/u.test(backend.model)
    && !/^(auto|default|configured|latest|sonnet|opus|haiku)$/iu.test(backend.model);
  const supported = command !== null && nativeLogin && pinned && permission === "read-only" && harness.contextMode !== "project";
  return { adapter, command, explicitMcp, nativeLogin, pinned, supported, contract: supported ? 1 : null };
}

export function assertToolPolicy(request: RunRequest): void {
  const server = request.mcpServers?.[0];
  if (!request.strictTools || !strictToolCapabilities(request.target).supported ||
      !server?.enabledTools?.length || request.mcpServers?.length !== 1 ||
      !["127.0.0.1", "[::1]"].includes(new URL(server.url).hostname) ||
      (request.target.harness.adapter === "claude-code" && server.name.includes("__"))) {
    throw new Error("Strict tools require a supported read-only target, pinned model and one explicit loopback tool list");
  }
}
