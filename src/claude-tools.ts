import { sha256 } from "./snapshot.js";
import { decodeStreamJson } from "./stream-json-tools.js";
import { ensure, field, nonempty, row, toolArgumentsHash, ToolSessionError, type Row } from "./tool-events.js";
import type { NativeToolCall, StrictToolAdapter } from "./types.js";

export const claudeStrictTools: StrictToolAdapter = {
  contract: 1, recovery: true, command: "claude", nativeAuth: "claude-subscription",
  acceptsServer: name => !name.includes("__"),
  // Derived tool events omit the envelope and return. Parse only the raw messages.
  decode: (request, event, session) => decodeStreamJson(request, event, session, { message: claudeCalls }),
};

// Subscription stream-json emits a complete assistant tool_use, followed by a
// user tool_result referencing only that id. Never infer an ID from position.
function claudeCalls(e: Row, server: string, model: string): NativeToolCall[] {
  ensure(!e.parent_tool_use_id, "session_mismatch", "invalid_agent_session");
  if (e.type === "stream_event") throw new ToolSessionError("agent_tool_shape", "phase_unknown");
  if (e.type !== "assistant" && e.type !== "user") return [];
  const m = e.message;
  ensure(row(m), "envelope_missing", "agent_tool_shape");
  if (e.type === "assistant") ensure(m.model === model, "none", "agent_model_mismatch");
  if (typeof m.content === "string") return [];
  ensure(Array.isArray(m.content), "envelope_type", "agent_tool_shape");
  const calls: NativeToolCall[] = [];
  for (const b of m.content) {
    ensure(row(b), "envelope_type", "agent_tool_shape");
    if (b.type === "tool_use") {
      const prefix = "mcp__" + server + "__";
      const name = field(b, "name", "name");
      ensure(e.type === "assistant" && name.startsWith(prefix), "none", "agent_foreign_provider");
      ensure(nonempty(b.id), "id_missing", "missing_tool_identity");
      ensure(row(b.input), "arguments_type", "agent_tool_shape");
      calls.push({ phase: "started", id: b.id, name: name.slice(prefix.length), argsHash: toolArgumentsHash(b.input) });
    } else if (b.type === "tool_result") {
      ensure(nonempty(b.tool_use_id), "id_missing", "missing_tool_identity");
      const c = b.content;
      const text = Array.isArray(c) && c.length === 1 && row(c[0]) && c[0].type === "text" ? c[0].text : c;
      ensure(e.type === "user" && !b.is_error && nonempty(text), "return_mismatch");
      calls.push({ phase: "completed", id: b.tool_use_id, outputHash: sha256(text) });
    } else ensure(["text", "thinking", "redacted_thinking"].includes(String(b.type)), "none", "agent_native_tool");
  }
  return calls;
}
