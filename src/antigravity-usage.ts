import { row, type Row } from "./tool-events.js";
import type { Usage } from "./types.js";

const counter = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n < 1_000_000_000_000;

// The public input count includes read and write cache. agy can report
// uncached input separately on tool turns. Require an exact native total
// before normalizing. Missing optional counters must stay unknown.
function project(value: unknown): Usage | null {
  if (!row(value)) return null;
  const { inputTokens, outputTokens, totalTokens, cachedReadTokens: read,
    cachedWriteTokens: written, thoughtTokens: thought } = value;
  if (!counter(inputTokens) || !counter(outputTokens) || !counter(totalTokens) ||
      (read != null && !counter(read)) || (written != null && !counter(written)) ||
      (thought != null && (!counter(thought) || thought > outputTokens))) return null;
  let inclusive = inputTokens;
  if (inputTokens + outputTokens !== totalTokens) {
    if (read == null || written == null || inputTokens + read + written + outputTokens !== totalTokens)
      return null;
    inclusive += read + written;
  }
  if ((read ?? 0) + (written ?? 0) > inclusive) return null;
  return { inputTokens: inclusive, outputTokens, totalTokens, cachedInputTokens: read ?? null,
    cachedWriteTokens: written ?? null, reasoningTokens: thought ?? null };
}

/** Only accept checked session updates during this prompt. Never retain raw
 * metadata. Updates are snapshots, and can neither supply nor extend usage. */
export class AntigravityUsage {
  private last: Usage | null = null;

  observe(update: Row) {
    const meta = update._meta;
    if (update.sessionUpdate !== "usage_update" || !row(meta) || !row(meta.antigravity)) return;
    const snapshot = project(meta.antigravity.turnUsage);
    if (snapshot) this.last = snapshot;
  }

  finish(terminal: unknown): Usage | null {
    const result = project(terminal);
    if (!result || !this.last) return result;
    for (const key of Object.keys(result) as (keyof Usage)[]) {
      const n = this.last[key];
      if (n != null && result[key] != null && n !== result[key]) return null;
    }
    return result;
  }
}
