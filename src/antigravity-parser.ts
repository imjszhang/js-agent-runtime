import { realpathSync } from "node:fs";
import path from "node:path";
import type { EventType, OutputParser, ParsedOutput, RunRequest, Usage } from "./types.js";

function sameDirectory(reported: string, requested: string): boolean {
  const left = path.resolve(reported), right = path.resolve(requested);
  if (left === right) return true;
  try { return realpathSync.native(left) === realpathSync.native(right); } catch { return false; }
}
function object(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Official result usage: total is input plus output; cache and thinking are reported separately. */
export function readAntigravityUsage(value: unknown): Usage | null {
  const tokens = object(value); if (!tokens) return null;
  const input = count(tokens.input_tokens), output = count(tokens.output_tokens);
  if (input === null || output === null) return null;
  return {
    inputTokens: input, outputTokens: output, totalTokens: count(tokens.total_tokens) ?? input + output,
    cachedInputTokens: count(tokens.cache_read_tokens), reasoningTokens: count(tokens.thinking_tokens),
  };
}

/** stream-json contract published for `agy -p`: one init, step updates, then one result. */
export function createAntigravityParser(request?: RunRequest): OutputParser {
  const result: ParsedOutput = { completed: false, failed: false, text: "", usage: null, cost: null, sessionId: null, responseModel: null, error: null };
  let initialized = false, terminal = false, streamed = "";
  const fail = (message: string): void => { result.completed = false; result.failed = true; result.error ??= message; };
  return {
    push(value) {
      const events: Array<{ type: EventType; data: unknown }> = [{ type: "raw", data: value }];
      const event = object(value);
      if (!event || typeof event.event !== "string") { fail("Antigravity CLI emitted an event without an event name"); return events; }
      if (terminal) fail("Antigravity CLI emitted events after its terminal result");
      const session = typeof event.conversation_id === "string" ? event.conversation_id : null;
      if (session) {
        if (result.sessionId !== null && session !== result.sessionId) fail("Antigravity CLI emitted an inconsistent conversation ID");
        result.sessionId ??= session;
      }
      if (event.event === "init") {
        const init = object(event.init);
        if (initialized || !init || !session) fail("Antigravity CLI emitted invalid or duplicate initialization");
        else initialized = true;
        if (typeof init?.model === "string" && init.model.trim()) result.responseModel = init.model;
        if (request) {
          if (typeof init?.cwd !== "string" || !path.isAbsolute(init.cwd) || !sameDirectory(init.cwd, request.workspace)) fail("Antigravity CLI workspace did not match the requested run");
        }
      } else if (event.event === "step_update") {
        const step = object(event.step_update);
        if (!step) fail("Antigravity CLI emitted a malformed step update");
        else {
          const stepSession = typeof step.conversation_id === "string" ? step.conversation_id : null;
          if (stepSession && result.sessionId !== null && stepSession !== result.sessionId) fail("Antigravity CLI emitted an inconsistent conversation ID");
          if (step.step_type === "agent_response" && typeof step.text_delta === "string") {
            streamed += step.text_delta; result.text = streamed;
            events.push({ type: "message", data: { text: streamed, delta: step.text_delta } });
          }
          if (step.step_type === "tool") events.push({ type: "tool", data: { toolName: step.tool_name ?? null, tool: step.tool_info ?? null } });
        }
      } else if (event.event === "result") {
        terminal = true;
        const done = object(event.result);
        const status = done?.status;
        if (!initialized || !done || done.conversation_id !== result.sessionId) fail("Antigravity CLI result has no matching initialization");
        if (status === "SUCCESS" && typeof done?.response === "string" && result.error === null) {
          result.completed = true; result.text = done.response;
        } else {
          const reason = typeof done?.error === "string" && done.error.trim() ? done.error : `Antigravity CLI result status: ${String(status)}`;
          fail(reason);
        }
        result.usage = readAntigravityUsage(done?.usage);
        if (result.usage) events.push({ type: "usage", data: result.usage });
      }
      return events;
    },
    finish() {
      if (!result.completed) result.error ??= "Antigravity CLI ended without a successful result";
      result.failed = result.error !== null;
      if (result.failed) result.completed = false;
      return structuredClone(result);
    },
  };
}
