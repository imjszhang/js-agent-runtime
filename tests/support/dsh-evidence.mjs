// Read-only fixture plugin loaded only by the temporary DSH test profile.
// Hash native content before the headless JSON projector can truncate it.
import { createHash } from 'node:crypto';

export const name = 'local-evidence';
const hash = text => createHash('sha256').update(text).digest('hex');

export function apply(ctx) {
  ctx.on('session/event', (session, event) => {
    const { type, data } = event;
    let fact;
    if (type === 'request/header') fact = { tools: data.header.tools?.map(t => t.name) };
    if (type === 'request/context') fact = { provider: data.provider, model: data.model };
    if (type === 'assistant/message') fact = { model: data.message.source.model, provider: data.message.source.provider };
    if (type === 'tool/call') fact = { call: hash(data.callId), tool: data.name, input: hash(data.arguments) };
    if (type === 'tool/result' && event.surfaceOp === 'append') {
      const blocks = data.message.content;
      const text = blocks.length === 1 && blocks[0].type === 'text' ? blocks[0].text : '';
      fact = { call: hash(data.message.toolCallId), output: hash(text), bytes: Buffer.byteLength(text) };
    }
    if (fact) process.stderr.write('TEST_FACT ' + JSON.stringify({ type, session: hash(session.id), ...fact }) + '\n');
  });
}
