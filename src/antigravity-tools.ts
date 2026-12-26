import { realpathSync } from "node:fs";
import { ensure, nonempty, row, toolArgumentsHash, type Row } from "./tool-events.js";
import { sha256 } from "./snapshot.js";
import type { StrictToolAdapter } from "./types.js";

export const helium = "gemini-helium-medium";
export function checkAgyModel(options: unknown) {
  ensure(Array.isArray(options), "none", "agent_model_mismatch");
  for (const [key, value] of [["model", "gemini-helium"], ["thought_level", "medium"], ["mode", "default"]]) {
    const matches = options.filter(x => row(x) && (x.id === key || x.category === key));
    ensure(matches.length === 1 && matches[0].id === key && matches[0].category === key &&
      matches[0].currentValue === value, "none", "agent_model_mismatch");
  }
}

// 1.6.4 exposes the MCP envelope twice. Do not infer arguments or the origin
// from the human-readable title, and never authorize a built-in file reader.
export function agyInput(frame: Row, server: string, tool: string): string {
  const input = frame.rawInput;
  ensure(frame.name === "call_mcp_tool" && frame.title === "MCP Tool " + tool &&
    row(input) && input.ServerName === server && input.ToolName === tool &&
    Object.keys(input).length === 3 && row(input.Arguments) &&
    row(frame.args) && toolArgumentsHash(frame.args) === toolArgumentsHash(input), "argument_mismatch");
  return toolArgumentsHash(input.Arguments);
}

export function agyOutput(frame: Row): string {
  const blocks = frame.content;
  ensure(typeof frame.rawOutput === "string" && Array.isArray(blocks) && blocks.length === 1 &&
    blocks[0]?.type === "content" && blocks[0].content?.type === "text" &&
    blocks[0].content.text === frame.rawOutput, "return_mismatch");
  return sha256(frame.rawOutput);
}

// Only the checked projection is emitted. The strict session independently
// matches these hashes against the actual loopback request and result.
export const antigravityStrict: StrictToolAdapter = {
  contract: 1, recovery: true, command: "agy", nativeAuth: "agy-login",
  isPinnedModel: model => model === helium,
  decode(request, event, session) {
    if (event.type !== "raw") {
      ensure(event.type !== "tool", "phase_unknown", "agent_tool_shape");
      return [];
    }
    const d=event.data;
    ensure(row(d) && nonempty(d.session), "session_mismatch", "invalid_agent_session");
    if (d.phase === "init") {
      ensure(!session && typeof d.cwd === "string" && d.cwd === realpathSync.native(request.workspace),
        "session_mismatch", "invalid_agent_session");
      ensure(d.model === helium && request.target.backend.model === d.model, "none", "agent_model_mismatch");
      return [{ phase: "init", session: d.session }];
    }
    ensure(d.session === session, "session_mismatch", "invalid_agent_session");
    if (d.phase === "terminal") return [{ phase: "terminal" }];
    ensure(d.server === request.mcpServers![0]!.name && nonempty(d.id) && nonempty(d.name) &&
      nonempty(d.argsHash), "argument_mismatch", "agent_tool_shape");
    const call = { id: d.id, name: d.name, argsHash: d.argsHash };
    if (d.phase === "started") return [{ phase: "started", ...call }];
    ensure(d.phase === "completed" && nonempty(d.outputHash), "return_mismatch");
    return [{ phase: "completed", ...call, outputHash: d.outputHash }];
  },
};
