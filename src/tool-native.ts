import { realpathSync } from "node:fs";
import { sha256 } from "./snapshot.js";
import type { RunRequest, RuntimeEvent } from "./types.js";

type Row = Record<string, unknown>;
export const row = (x: unknown): x is Row => x !== null && typeof x === "object" && !Array.isArray(x);
const nonempty = (x: unknown): x is string => typeof x === "string" && !!x.trim();
export const digest = (x: unknown): string => sha256(JSON.stringify(x));
/** Canonicalize only object keys. Returned text is compared byte for byte. */
export function toolArgumentsHash(x: unknown): string {
  return sha256(JSON.stringify(x, (_, v) => row(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v));
}

export type ToolTrace = { n: number; key: string; phase: string; ms: number };
export class ToolSessionError extends Error {
  diagnostic?: { variant: "mcp" | "other"; phase: string; trace: ToolTrace[] };
  constructor(readonly code: string, readonly detail = "none") { super(code); }
}
export function ensure(ok: unknown, detail: string, code = "unverified_agent_tools"): asserts ok {
  if (!ok) throw new ToolSessionError(code, detail);
}

export type NativeCall = {
  phase: "started" | "completed"; id: string; name?: string; argsHash?: string; outputHash?: string;
};
type Observation = NativeCall | { phase: "init"; session: string } |
  { phase: "discovery" | "retry" | "terminal" };

function field(r: Row, k: string, label: string): string {
  ensure(Object.hasOwn(r, k), label + "_missing", "agent_tool_shape");
  const value = r[k];
  ensure(nonempty(value), label + "_type", "agent_tool_shape");
  return value;
}

function cursorCall(e: Row, server: string): Observation {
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
  const call = { phase, id: ids[0] as string, name, argsHash: toolArgumentsHash(a.args) } as const;
  if (phase === "started") {
    ensure(m.result == null, "completion_order");
    return call;
  }
  const success = row(m.result) && !m.result.error ? m.result.success : null;
  ensure(row(success) && !success.isError && Array.isArray(success.content) && success.content.length === 1, "return_mismatch");
  const item = success.content[0];
  ensure(row(item) && (item.type === undefined || item.type === "text"), "return_mismatch");
  const text = row(item.text) ? item.text.text : item.text;
  ensure(nonempty(text), "return_mismatch");
  return { ...call, outputHash: sha256(text) };
}

// Subscription stream-json emits a complete assistant tool_use, followed by a
// user tool_result referencing only that id. Never infer an ID from position.
function claudeCalls(e: Row, server: string, model: string): NativeCall[] {
  ensure(!e.parent_tool_use_id, "session_mismatch", "invalid_agent_session");
  if (e.type === "stream_event") throw new ToolSessionError("agent_tool_shape", "phase_unknown");
  if (e.type !== "assistant" && e.type !== "user") return [];
  const m = e.message;
  ensure(row(m), "envelope_missing", "agent_tool_shape");
  if (e.type === "assistant") ensure(m.model === model, "none", "agent_model_mismatch");
  if (typeof m.content === "string") return [];
  ensure(Array.isArray(m.content), "envelope_type", "agent_tool_shape");
  const calls: NativeCall[] = [];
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

function matchesModel(adapter: string, actual: unknown, model: string): boolean {
  if (typeof actual !== "string") return false;
  if (adapter !== "cursor-agent") return actual === model;
  const reported = actual.replace(/\u200b+$/u, "");
  return reported === model || (model === "grok-4.7-high-fast" &&
    ["Grok 4.7 256K High Fast", "Grok 4.7 High Fast"].includes(reported));
}

export function decode(request: RunRequest, event: Pick<RuntimeEvent, "type" | "data">, session?: string): Observation[] {
  const { type, data: e } = event;
  const adapter = request.target.harness.adapter, model = request.target.backend.model;
  const server = request.mcpServers![0]!.name;
  if (type === "diagnostic" && row(e) && typeof e.text === "string" && /\b(reconnect(ing)?|retry(ing)?)\b/iu.test(e.text))
    return [{ phase: "retry" }];
  if (type === "tool" && adapter === "cursor-agent") {
    ensure(session, "none", "agent_before_init");
    ensure(row(e) && (e.session_id === undefined || e.session_id === session), "session_mismatch", "invalid_agent_session");
    return [cursorCall(e, server)];
  }
  // Claude's derived "tool" event omits the envelope and the return. Parse
  // its raw envelopes once, never treating a derived event as another call.
  if (type !== "raw") return [];
  ensure(row(e) && nonempty(e.type), "parse_failure", "agent_stream_error");
  if (e.type === "system" && e.subtype === "init") {
    ensure(!session && nonempty(e.session_id), "none", "invalid_agent_session");
    ensure(matchesModel(adapter, e.model, model), "none", "agent_model_mismatch");
    let workspace = false;
    try { workspace = typeof e.cwd === "string" && realpathSync.native(e.cwd) === realpathSync.native(request.workspace); } catch { /* fail closed */ }
    ensure(workspace && (adapter !== "cursor-agent" || e.apiKeySource === "login"), "session_mismatch", "invalid_agent_session");
    return [{ phase: "init", session: e.session_id }];
  }
  if (e.session_id !== undefined) ensure(e.session_id === session, "session_mismatch", "invalid_agent_session");
  if (e.type === "error") throw new ToolSessionError("agent_stream_error", "provider_error");
  if (e.type === "result") {
    ensure(session && e.session_id === session, "session_mismatch", "invalid_agent_session");
    return [{ phase: "terminal" }];
  }
  if (["reconnect", "retry", "retrying"].includes(String(e.subtype ?? e.type))) return [{ phase: "retry" }];
  if (adapter === "cursor-agent") return [];
  const calls = claudeCalls(e, server, model);
  if (calls.length) ensure(session && e.session_id === session, "session_mismatch", "invalid_agent_session");
  return calls;
}
