import { getAdapter, getMcpAdapter } from "./registry.js";
import type { RunRequest, Target } from "./types.js";
import { validateTarget } from "./validation.js";

/** Static contract support. Platform and account checks still belong to plan and probe. */
export function strictToolCapabilities(value: Target) {
  const target = validateTarget(value);
  const { harness, backend } = target;
  const { adapter, permission } = harness;
  const mcp = getMcpAdapter(adapter), strict = mcp?.strict;
  if (strict) getAdapter(adapter).validate(structuredClone(target));
  const command = strict?.command ?? null;
  const nativeLogin = !!strict && backend.auth === strict.nativeAuth;
  const pinned = typeof backend.model === "string" && /^[a-zA-Z0-9][a-zA-Z0-9.-]{0,127}$/u.test(backend.model)
    && !/^(auto|default|configured|latest|sonnet|opus|haiku)$/iu.test(backend.model)
    && (!strict?.isPinnedModel || strict.isPinnedModel(backend.model) === true);
  const supported = !!strict && nativeLogin && pinned && permission === "read-only" && harness.contextMode !== "project";
  return { adapter, command, explicitMcp: !!mcp, nativeLogin, pinned, supported, recovery: supported && strict?.recovery === true, contract: supported ? strict.contract : null };
}

export function assertToolPolicy(request: RunRequest): void {
  const server = request.mcpServers?.[0];
  const strict = getMcpAdapter(request.target.harness.adapter)?.strict;
  if (request.toolRecovery && (!strict?.recovery || !server?.enabledTools?.includes(request.toolRecovery.readTool) ||
      server.enabledTools.length < 2)) throw new Error("Recovery requires a reviewed adapter and a dedicated read tool");
  if (!request.strictTools || !strictToolCapabilities(request.target).supported ||
      !server?.enabledTools?.length || request.mcpServers?.length !== 1 ||
      !["127.0.0.1", "[::1]"].includes(new URL(server.url).hostname) ||
      (strict?.acceptsServer && strict.acceptsServer(server.name) !== true)) {
    throw new Error("Strict tools require a supported read-only target, pinned model and one explicit loopback tool list");
  }
}
