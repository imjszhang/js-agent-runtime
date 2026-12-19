import { getMcpAdapter } from "./registry.js";
import { ensure, nonempty, row } from "./tool-events.js";
import type { RunRequest, RuntimeEvent, ToolObservation } from "./types.js";

export { digest, ensure, row, toolArgumentsHash, ToolSessionError, type ToolTrace } from "./tool-events.js";
export type { NativeToolCall as NativeCall } from "./types.js";

const hash = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);

/** Reject malformed adapter evidence before it can reach admission or diagnostics. */
export function decode(request: RunRequest, event: Pick<RuntimeEvent, "type" | "data">, session?: string): ToolObservation[] {
  const strict = getMcpAdapter(request.target.harness.adapter)?.strict;
  ensure(strict, "none", "agent_tool_shape");
  const observations = strict.decode(request, event, session);
  ensure(Array.isArray(observations), "envelope_type", "agent_tool_shape");
  for (const item of observations) {
    ensure(row(item), "envelope_type", "agent_tool_shape");
    switch (item.phase) {
      case "init":
        ensure(!session && nonempty(item.session), "session_mismatch", "invalid_agent_session");
        session = item.session;
        break;
      case "started":
      case "completed":
        ensure(nonempty(item.id), "id_missing", "missing_tool_identity");
        if (item.phase === "started" || item.name !== undefined || item.argsHash !== undefined) {
          ensure(nonempty(item.name), "name_type", "agent_tool_shape");
          ensure(hash(item.argsHash), "arguments_type", "agent_tool_shape");
        }
        if (item.phase === "completed") ensure(hash(item.outputHash), "return_mismatch");
        break;
      case "terminal":
        ensure(session, "session_mismatch", "invalid_agent_session");
        break;
      case "discovery":
      case "retry":
        break;
      default:
        ensure(false, "phase_unknown", "agent_tool_shape");
    }
  }
  return observations;
}
