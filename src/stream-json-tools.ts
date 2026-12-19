import { realpathSync } from "node:fs";
import { ensure, nonempty, row, ToolSessionError, type Row } from "./tool-events.js";
import type { RunRequest, RuntimeEvent, ToolObservation } from "./types.js";

/** Common envelope checks for adapters using the stream-json protocol. */
export function decodeStreamJson(
  request: RunRequest, event: Pick<RuntimeEvent, "type" | "data">, session: string | undefined,
  profile: {
    matchesModel?(actual: unknown, model: string): boolean;
    acceptsLogin?(init: Row): boolean;
    message?(e: Row, server: string, model: string): ToolObservation[];
    tool?(e: Row, server: string): ToolObservation;
  },
): ToolObservation[] {
  const { type, data: e } = event;
  const model = request.target.backend.model;
  const server = request.mcpServers![0]!.name;
  if (type === "diagnostic" && row(e) && typeof e.text === "string" && /\b(reconnect(ing)?|retry(ing)?)\b/iu.test(e.text))
    return [{ phase: "retry" }];
  if (type === "tool" && profile.tool) {
    ensure(session, "none", "agent_before_init");
    ensure(row(e) && (e.session_id === undefined || e.session_id === session), "session_mismatch", "invalid_agent_session");
    return [profile.tool(e, server)];
  }
  if (type !== "raw") return [];
  ensure(row(e) && nonempty(e.type), "parse_failure", "agent_stream_error");
  if (e.type === "system" && e.subtype === "init") {
    ensure(!session && nonempty(e.session_id), "none", "invalid_agent_session");
    ensure(profile.matchesModel ? profile.matchesModel(e.model, model) : e.model === model, "none", "agent_model_mismatch");
    let workspace = false;
    try { workspace = typeof e.cwd === "string" && realpathSync.native(e.cwd) === realpathSync.native(request.workspace); } catch { /* fail closed */ }
    ensure(workspace && (!profile.acceptsLogin || profile.acceptsLogin(e)), "session_mismatch", "invalid_agent_session");
    return [{ phase: "init", session: e.session_id }];
  }
  if (e.session_id !== undefined) ensure(e.session_id === session, "session_mismatch", "invalid_agent_session");
  if (e.type === "error") throw new ToolSessionError("agent_stream_error", "provider_error");
  if (e.type === "result") {
    ensure(session && e.session_id === session, "session_mismatch", "invalid_agent_session");
    return [{ phase: "terminal" }];
  }
  if (["reconnect", "retry", "retrying"].includes(String(e.subtype ?? e.type)) ||
      (e.type === "connection" && ["reconnecting", "reconnected"].includes(String(e.subtype))) ||
      (e.type === "retry" && ["starting", "resuming"].includes(String(e.subtype)))) return [{ phase: "retry" }];
  const calls = profile.message?.(e, server, model) ?? [];
  if (calls.length) ensure(session && e.session_id === session, "session_mismatch", "invalid_agent_session");
  return calls;
}
