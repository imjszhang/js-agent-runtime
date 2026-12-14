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
function string(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}
function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Pi assistant usage reports non-cached input separately from cacheRead/cacheWrite,
 * and output already includes reasoning when present. Zero output when visible
 * content or tool calls were produced stays unknown rather than being fabricated.
 */
export function readPiUsage(value: unknown, visibleOutput = false): Usage | null {
  const tokens = object(value); if (!tokens) return null;
  const input = count(tokens.input), output = count(tokens.output);
  const cacheRead = count(tokens.cacheRead), cacheWrite = count(tokens.cacheWrite);
  if (input === null || output === null || cacheRead === null || cacheWrite === null) return null;
  if (output === 0 && visibleOutput) return null;
  const prompt = input + cacheRead + cacheWrite;
  return {
    inputTokens: prompt,
    outputTokens: output,
    totalTokens: count(tokens.totalTokens) ?? prompt + output,
    cachedInputTokens: cacheRead,
    reasoningTokens: count(tokens.reasoning),
  };
}

function aggregateUsage(turns: Array<Usage | null>): Usage | null {
  if (!turns.length || turns.some(turn => turn === null)) return null;
  const sum: Usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedInputTokens: 0, reasoningTokens: 0 };
  for (const turn of turns) {
    if (!turn) return null;
    sum.inputTokens += turn.inputTokens;
    sum.outputTokens += turn.outputTokens;
    sum.totalTokens += turn.totalTokens;
    for (const key of ["cachedInputTokens", "reasoningTokens"] as const) {
      sum[key] = sum[key] === null || turn[key] === null ? null : sum[key] + turn[key];
    }
  }
  return sum;
}

function extractAssistantText(content: unknown): { text: string; hasTextBlock: boolean; visibleOutput: boolean } {
  if (!Array.isArray(content)) return { text: "", hasTextBlock: false, visibleOutput: false };
  const parts: string[] = [];
  let visibleOutput = false;
  for (const item of content) {
    const block = object(item);
    if (!block) continue;
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
      if (block.text.length > 0) visibleOutput = true;
    } else if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.length > 0) {
      visibleOutput = true;
    } else if (block.type === "toolCall") {
      visibleOutput = true;
    }
  }
  return { text: parts.join(""), hasTextBlock: parts.length > 0, visibleOutput };
}

/**
 * JSON event stream contract for `pi --mode json`:
 * one session header, agent/turn/message/tool events, agent_end, and agent_settled.
 * A failed or aborted assistant message can still exit 0 in JSON mode, so stopReason
 * and settlement state are authoritative.
 */
export function createPiParser(request?: RunRequest): OutputParser {
  const result: ParsedOutput = { completed: false, failed: false, text: "", usage: null, cost: null, sessionId: null, responseModel: null, error: null };
  const turns: Array<Usage | null> = [];
  const textBlocks = new Map<number, string>();
  let sessionSeen = false, agentEndSeen = false, settled = false, willRetry = false, incompleteAccounting = false;
  let lastStopReason: string | null = null;
  const fail = (message: string): void => { result.completed = false; result.failed = true; result.error ??= message; };
  const currentStreamedText = (): string => [...textBlocks.entries()].sort(([a], [b]) => a - b).map(([, text]) => text).join("");

  return {
    push(value) {
      const events: Array<{ type: EventType; data: unknown }> = [{ type: "raw", data: value }];
      const event = object(value);
      if (!event || typeof event.type !== "string") { fail("Pi emitted an event without a type"); return events; }
      if (settled) { fail("Pi emitted events after agent_settled"); return events; }

      if (event.type === "session") {
        const id = string(event.id);
        if (sessionSeen || !id || !id.trim()) fail("Pi emitted an invalid or duplicate session header");
        else { sessionSeen = true; result.sessionId = id; }
        if (request) {
          if (typeof event.cwd !== "string" || !path.isAbsolute(event.cwd) || !sameDirectory(event.cwd, request.workspace)) {
            fail("Pi session workspace did not match the requested run");
          }
        }
      } else if (event.type === "message_start") {
        const message = object(event.message);
        if (message?.role === "assistant") textBlocks.clear();
      } else if (event.type === "message_update") {
        const deltaEvent = object(event.assistantMessageEvent);
        if (!deltaEvent || typeof deltaEvent.type !== "string") {
          fail("Pi emitted a malformed message_update event");
          return events;
        }
        const index = typeof deltaEvent.contentIndex === "number" && Number.isSafeInteger(deltaEvent.contentIndex) ? deltaEvent.contentIndex : null;
        if (deltaEvent.type === "text_start" && index !== null) {
          textBlocks.set(index, "");
        } else if (deltaEvent.type === "text_delta" && index !== null && typeof deltaEvent.delta === "string") {
          textBlocks.set(index, (textBlocks.get(index) ?? "") + deltaEvent.delta);
          const text = currentStreamedText();
          result.text = text;
          events.push({ type: "message", data: { text, delta: deltaEvent.delta } });
        } else if (deltaEvent.type === "text_end" && index !== null && typeof deltaEvent.content === "string") {
          textBlocks.set(index, deltaEvent.content);
          result.text = currentStreamedText();
        }
      } else if (event.type === "message_end") {
        const message = object(event.message);
        if (!message) { fail("Pi emitted a malformed message_end event"); return events; }
        if (message.role === "assistant") {
          textBlocks.clear();
          const stopReason = string(message.stopReason);
          if (!stopReason) { fail("Pi emitted an assistant message without a stopReason"); return events; }
          lastStopReason = stopReason;
          const responseModel = string(message.responseModel)?.trim() || string(message.model)?.trim() || null;
          if (responseModel) result.responseModel = responseModel;
          const extracted = extractAssistantText(message.content);
          if (extracted.hasTextBlock) {
            result.text = extracted.text;
            events.push({ type: "message", data: { text: result.text } });
          }
          const usage = readPiUsage(message.usage, extracted.visibleOutput);
          turns.push(usage);
          if (usage) events.push({ type: "usage", data: usage });
          const errorMessage = string(message.errorMessage)?.trim() || null;
          if (stopReason === "error") fail(errorMessage ?? "Pi reported an assistant error");
          else if (stopReason === "aborted") fail(errorMessage ?? "Pi assistant response was aborted");
          else if (stopReason === "length") fail("Pi response was truncated at the output token limit");
          else if (stopReason === "deferred") fail("Pi ended with an unresolved deferred response");
          else if (stopReason === "pending") fail("Pi ended with an unfinished pending assistant message");
        } else if (message.role === "toolResult" && message.usage !== undefined) {
          // Nested model usage inside a tool result is not summed into main turn accounting.
          incompleteAccounting = true;
        }
      } else if (event.type === "tool_execution_start" || event.type === "tool_execution_update" || event.type === "tool_execution_end") {
        events.push({ type: "tool", data: event });
      } else if (event.type === "compaction_end") {
        if (object(event.result)?.usage !== undefined) incompleteAccounting = true;
        if (event.aborted === true) fail("Pi compaction was aborted");
      } else if (event.type === "auto_retry_end") {
        if (event.success === false) fail(string(event.finalError)?.trim() || "Pi automatic retry failed");
      } else if (event.type === "agent_end") {
        if (!Array.isArray(event.messages)) { fail("Pi emitted a malformed agent_end event"); return events; }
        agentEndSeen = true;
        willRetry = event.willRetry === true;
      } else if (event.type === "agent_settled") {
        settled = true;
        if (event.aborted === true) fail("Pi session was aborted");
      } else if (event.type === "extension_error") {
        fail(string(event.error)?.trim() || "Pi reported an extension error");
      }
      return events;
    },
    finish() {
      const ok = sessionSeen && result.sessionId !== null && agentEndSeen && !willRetry && settled && lastStopReason === "stop" && !result.failed && result.error === null;
      result.completed = ok;
      if (!ok) {
        if (result.error === null) {
          if (!sessionSeen || result.sessionId === null) result.error = "Pi ended without a valid session header";
          else if (!settled || !agentEndSeen || willRetry) result.error = "Pi ended without a settled terminal completion event";
          else if (lastStopReason !== "stop") result.error = `Pi ended without a completed assistant response (stopReason: ${lastStopReason ?? "none"})`;
          else result.error = "Pi ended without a terminal completion event";
        }
        result.failed = true;
      }
      result.usage = ok && !incompleteAccounting ? aggregateUsage(turns) : null;
      // Pi custom models emit synthetic zero costs and catalog prices are estimates, not bills.
      result.cost = null;
      return structuredClone(result);
    },
  };
}
