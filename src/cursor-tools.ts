import { sha256 } from "./snapshot.js";
import { decodeStreamJson } from "./stream-json-tools.js";
import { ensure, field, nonempty, row, toolArgumentsHash, type Row } from "./tool-events.js";
import type { McpAdapter, ToolObservation } from "./types.js";

export const cursorMcp: McpAdapter = {
  validate(target) {
    if (target.harness.permission === "bypass") throw new Error("Cursor MCP requires read-only or workspace-write permission to isolate credentials");
  },
  strict: {
    contract: 1, recovery: true, command: "cursor-agent", nativeAuth: "cursor-login",
    decode: (request, event, session) => decodeStreamJson(request, event, session, {
      tool: cursorCall, matchesModel, acceptsLogin: init => init.apiKeySource === "login",
    }),
  },
};

function cursorCall(e: Row, server: string): ToolObservation {
  const tc = e.tool_call;
  const variants = row(tc) ? Object.keys(tc).filter(k => /(ToolCall|_tool_call)$/u.test(k)) : [];
  ensure(row(tc) && variants.length === 1, variants.length ? "variant_mixed" : "variant_missing", "agent_tool_shape");
  if (["getMcpToolsToolCall", "getMCPToolsToolCall", "get_mcp_tools_tool_call"].includes(variants[0]!))
    return { phase: "discovery" };
  ensure(variants[0] === "mcpToolCall", "none", "agent_native_tool");
  const m = tc.mcpToolCall;
  ensure(row(m) && row(m.args), row(m) && m.args !== undefined ? "envelope_type" : "envelope_missing", "agent_tool_shape");
  const a = m.args, name = field(a, "toolName", "name");
  ensure(field(a, "providerIdentifier", "provider") === server, "none", "agent_foreign_provider");
  ensure(row(a.args), a.args === undefined ? "arguments_missing" : "arguments_type", "agent_tool_shape");
  const phase = e.subtype;
  ensure(phase === "started" || phase === "completed", "phase_unknown", "agent_tool_shape");
  const ids = [e.call_id, e.tool_call_id, e.toolCallId, tc.toolCallId, m.toolCallId, a.toolCallId].filter(k => k !== undefined);
  ensure(ids.length && ids.every(nonempty), "id_missing", "missing_tool_identity");
  ensure(new Set(ids).size === 1, "id_conflict", "conflicting_agent_replay");
  const call = { id: ids[0] as string, name, argsHash: toolArgumentsHash(a.args) } as const;
  if (phase === "started") {
    ensure(m.result == null, "completion_order");
    return { phase, ...call };
  }
  const success = row(m.result) && !m.result.error ? m.result.success : null;
  ensure(row(success) && !success.isError && Array.isArray(success.content) && success.content.length === 1, "return_mismatch");
  const item = success.content[0];
  ensure(row(item) && (item.type === undefined || item.type === "text"), "return_mismatch");
  const text = row(item.text) ? item.text.text : item.text;
  ensure(nonempty(text), "return_mismatch");
  return { phase, ...call, outputHash: sha256(text) };
}

function matchesModel(actual: unknown, model: string): boolean {
  if (typeof actual !== "string") return false;
  const reported = actual.replace(/\u200b+$/u, "");
  return reported === model || (model === "grok-4.7-high-fast" &&
    ["Grok 4.7 256K High Fast", "Grok 4.7 High Fast"].includes(reported));
}
