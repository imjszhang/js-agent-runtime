/** Opt-in only. A control response has no business admission of its own. */
export type RecoveredResult<T> = {
  status: "recovered_result";
  skipped: { tool: string; status: "not_executed"; reason: "previous_result_unconfirmed" };
  previous: T;
};

// The immutable JSON bytes inside the envelope must survive another serialization.
// Never include session IDs, transport tickets, or arguments of the declined call.
export function recoveryText(text: string, tool: string): string {
  const value: RecoveredResult<unknown> = { status: "recovered_result",
    skipped: { tool, status: "not_executed", reason: "previous_result_unconfirmed" },
    previous: JSON.parse(text) };
  return JSON.stringify(value);
}
