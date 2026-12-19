// Local Anthropic Messages SSE fixture. No provider calls.
export function streamMessage(response, step, action, model, finalText) {
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'close' });
  const emit = event => response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  emit({ type: 'message_start', message: { id: `msg_${step}`, type: 'message', role: 'assistant', model,
    content: [], stop_reason: null, stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 2, cache_creation_input_tokens: 1 } } });
  if (action.tool) {
    emit({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `tool_${step}`, name: action.tool, input: {} } });
    emit({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(action.input) } });
  } else {
    emit({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    emit({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: finalText } });
  }
  emit({ type: 'content_block_stop', index: 0 });
  emit({ type: 'message_delta', delta: { stop_reason: action.tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } });
  emit({ type: 'message_stop' });
  response.end();
}
