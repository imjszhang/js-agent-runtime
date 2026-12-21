import { realpathSync } from "node:fs";
import { sha256 } from "./snapshot.js";
import { ensure, nonempty, row, ToolSessionError } from "./tool-events.js";
import { validToolDetail } from "./tool-diagnostics.js";
import type { RunRequest, StrictToolAdapter } from "./types.js";

// Isolated dynamic tools are experimental and not interchangeable with exec JSONL.
export const CODEX_STRICT_VERSION = "0.179.0-alpha.5.1";
export const CODEX_PROVIDER = "js_agent_runtime_chatgpt";

export const codexCallId = (turn: unknown, call: string) => JSON.stringify([turn, call]);

/** App Server accepts only standalone function names in an isolated thread. */
export function codexToolName(server: string, name: string): string {
  const full = "js_" + server + "__" + name;
  return full.length <= 64 ? full : full.slice(0, 39) + "_" + sha256(full).slice(0, 24);
}

export function toolName(request: RunRequest, wire: unknown): string {
  const server = request.mcpServers![0]!;
  ensure(typeof wire === "string" && wire.startsWith("js_" + server.name + "__"), "none", "agent_foreign_provider");
  const matches = server.enabledTools!.filter(name => codexToolName(server.name, name) === wire);
  ensure(matches.length === 1, "none", "agent_unknown_tool");
  return matches[0]!;
}

export function checkThread(request: RunRequest, thread: unknown) {
  ensure(row(thread) && nonempty(thread.id) && thread.sessionId === thread.id &&
    thread.ephemeral === true && thread.parentThreadId === null && thread.forkedFromId === null &&
    thread.attachedToThreadId === null && thread.path === null && thread.cliVersion === CODEX_STRICT_VERSION &&
    Array.isArray(thread.environments) && !thread.environments.length, "session_mismatch", "invalid_agent_session");
  ensure(thread.model === request.target.backend.model && thread.modelProvider === CODEX_PROVIDER, "none", "agent_model_mismatch");
  let same = false;
  try { same = typeof thread.cwd === "string" && realpathSync.native(thread.cwd) === realpathSync.native(request.workspace); }
  catch { /* A missing workspace cannot establish identity. */ }
  ensure(same, "session_mismatch", "invalid_agent_session");
  return thread.id;
}

export function checkIsolation(request: RunRequest, result: unknown) {
  ensure(row(result) && result.isolatedDynamicTools === true &&
    Array.isArray(result.instructionSources) && !result.instructionSources.length &&
    Array.isArray(result.runtimeWorkspaceRoots) && !result.runtimeWorkspaceRoots.length &&
    result.approvalPolicy === "never" && row(result.sandbox) &&
    result.sandbox.type === "readOnly" && result.sandbox.networkAccess === false,
    "session_mismatch", "invalid_agent_session");
  const id = checkThread(request, result.thread);
  ensure(row(result.thread) && result.cwd === result.thread.cwd, "session_mismatch", "invalid_agent_session");
  ensure(result.model === request.target.backend.model && result.modelProvider === CODEX_PROVIDER, "none", "agent_model_mismatch");
  return id;
}

const failures = new Set(["agent_model_mismatch", "invalid_agent_session", "agent_tool_shape", "agent_stream_error",
  "agent_native_tool", "agent_foreign_provider", "agent_unknown_tool", "unverified_agent_tools", "conflicting_agent_replay", "missing_tool_identity"]);

/** Only the host's projection of checked App Server events reaches observers.
 * Never accept exec item events, account data or free-form CLI error messages. */
export const codexStrictTools: StrictToolAdapter = {
  contract: 1, recovery: true, command: "codex", nativeAuth: "chatgpt",
  isPinnedModel: model => !/(?:^|[-.])(?:latest|auto|default|configured)$/iu.test(model),
  decode(request, event, session) {
    if (event.type !== "raw") {
      ensure(event.type !== "tool", "phase_unknown", "agent_tool_shape");
      return [];
    }
    const data = event.data;
    ensure(row(data), "parse_failure", "agent_stream_error");
    if (data.type === "protocol_error") {
      const code = typeof data.code === "string" && failures.has(data.code) ? data.code : "agent_stream_error";
      throw new ToolSessionError(code, validToolDetail(data.detail) ? data.detail : "parse_failure");
    }
    if (data.type === "thread/start") {
      ensure(!session && data.accountType === "chatgpt", "session_mismatch", "invalid_agent_session");
      return [{ phase: "init", session: checkIsolation(request, data.result) }];
    }
    ensure(session && data.threadId === session && nonempty(data.turnId), "session_mismatch", "invalid_agent_session");
    if (data.type === "turn/completed") {
      ensure(data.status === "completed", "provider_error", "agent_stream_error");
      return [{ phase: "terminal" }];
    }
    ensure(nonempty(data.callId), "id_missing", "missing_tool_identity");
    const name = toolName(request, data.tool);
    const id = codexCallId(data.turnId, data.callId);
    ensure(typeof data.argsHash === "string", "arguments_type", "agent_tool_shape");
    const call = { name, id, argsHash: data.argsHash };
    if (data.type === "item/tool/call") return [{ ...call, phase: "started" }];
    ensure(data.type === "item/completed", "phase_unknown", "agent_tool_shape");
    ensure(data.status === "completed" && typeof data.outputHash === "string", "return_mismatch");
    return [{ ...call, phase: "completed", outputHash: data.outputHash }];
  },
};
