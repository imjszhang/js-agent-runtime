// Native DSH feasibility only. Both upstream services are local test fixtures.
// No strict policy is granted here. Test-only patches never enter a real plan.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { text } from 'node:stream/consumers';
import { probe, plan, openToolEndpoint, runProcess, sha256, strictToolCapabilities } from 'js-agent-runtime';
import { streamMessage } from './support/messages.mjs';

const cli = process.env.JS_AGENT_RUNTIME_DSH_EXECUTABLE;
assert.ok(cli, 'Select the installed DSH executable');
const model = 'offline-mode', key = 'fixture-dummy-credential';
const wire = 'mcp__inventory__get_inventory';
const lengths = [128, 8192, 8193, 32768, 65536, 98304];
const input = bytes => bytes === 98304 ? { bytes, parts: Array(5).fill('z'.repeat(7000)) } : { bytes };
const output = bytes => ({ text: 'x'.repeat(bytes - 11) });
const tools = [{ name: 'get_inventory', description: 'Read synthetic data.', inputSchema: {
  type: 'object', properties: { bytes: { type: 'integer' }, parts: { type: 'array', items: { type: 'string' } } }, required: ['bytes'], additionalProperties: false,
}, annotations: { readOnlyHint: true } }];

async function scenario(restricted) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-tool-evidence-')));
  const workspace = join(root, 'work'), stateDir = join(root, 'state');
  mkdirSync(workspace);
  const timeline = [], facts = [], events = [], replies = [], errors = [];
  let step = 0;
  const messages = createServer(async (request, response) => {
    try {
      assert.equal(request.method, 'POST');
      assert.equal(request.url, '/anthropic/v1/messages');
      assert.equal(request.headers['x-api-key'], key);
      const body = JSON.parse(await text(request));
      assert.equal(body.model, model);
      const names = body.tools.map(t => t.name);
      if (restricted) assert.deepEqual(names, [wire]);
      else assert.ok(names.includes(wire) && names.includes('read') && names.includes('skill'));
      if (step) {
        const results = body.messages.flatMap(message => Array.isArray(message.content) ? message.content : []);
        const block = results.find(b => b.type === 'tool_result' && b.tool_use_id === 'tool_' + (step - 1));
        const raw = typeof block?.content === 'string' ? block.content : block?.content?.[0]?.text ?? '';
        replies.push([Buffer.byteLength(raw), sha256(raw) === sha256(JSON.stringify(output(lengths[step - 1])))]);
      }
      const bytes = lengths[step];
      streamMessage(response, step++, bytes ? { tool: wire, input: input(bytes) } : {}, model, 'done');
    } catch (err) { errors.push(err); streamMessage(response, 999, {}, model, 'done'); }
  });
  const endpoint = await openToolEndpoint({
    tools, capture() { timeline.push('headers'); return null; },
    handle(name, args) {
      const { bytes } = args;
      assert.equal(name, 'get_inventory');
      assert.equal(bytes, lengths[timeline.filter(t => t === 'handle').length]);
      assert.deepEqual(args, input(bytes));
      timeline.push('handle');
      return output(bytes);
    },
  });
  try {
    messages.listen(0, '127.0.0.1');
    await once(messages, 'listening');
    const target = { name: 'offline', harness: { adapter: 'deepseek-harness', executable: cli, permission: 'read-only' },
      backend: { auth: 'api-key', provider: 'test', model, protocol: 'anthropic-messages',
        baseURL: 'http://127.0.0.1:' + messages.address().port + '/anthropic', apiKeyEnv: 'LOCAL_DUMMY' } };
    const request = { target, runId: 'evidence', workspace, stateDir, timeoutMs: 30000, prompt: 'Read the inventory.',
      mcpServers: [{ name: 'inventory', url: endpoint.url, enabledTools: ['get_inventory'], bearerTokenRef: 'TEST_LOCAL' }] };
    assert.equal(strictToolCapabilities(target).supported, false);
    assert.throws(() => plan({ ...request, strictTools: true }));
    const execution = plan(request);
    const observer = join(stateDir, 'observer.mjs');
    for (const file of execution.files) {
      mkdirSync(dirname(file.path), { recursive: true });
      let content = file.content;
      if (restricted && file.path.endsWith('/runtime.patch.yml')) {
        copyFileSync(new URL('./support/dsh-evidence.mjs', import.meta.url), observer);
        for (const id of ['tool-fs', 'tool-fs-search', 'tool-jobs', 'tool-skill', 'tool-todo', 'tool-result-pruner', 'llm-retry', 'spill-policy', 'spill-local'])
          content += '- ' + JSON.stringify({ id, disabled: true }) + '\n';
        content += '- ' + JSON.stringify({ insert: [{ id: 'local-evidence', name: observer }] }) + '\n';
      }
      writeFileSync(file.path, content, { mode: 0o600 });
    }
    const isolated = { ...execution.process.env, TMPDIR: root, TMP: root, TEMP: root,
      PATH: process.env.PATH, NO_PROXY: '127.0.0.1' };
    if (!restricted) {
      const check = async args => {
        const result = await runProcess({ ...execution.process, args, stdin: '', env: isolated }, { timeoutMs: 10000 });
        assert.equal(result.exitCode, 0);
        return result.stdout;
      };
      assert.equal((await check(['--version'])).trim(), '0.3.0-rc.2');
      const config = (await check(['--profile', 'headless', '--dump-config'])).split(/^- id: /m);
      for (const id of ['authorization', 'credentials', 'deepseek-account']) {
        assert.match(config.find(entry => entry.startsWith(id + '\n')) ?? '', /^  disabled: true$/m);
      }
      const { checks } = await probe(execution, { checkLogin: true });
      assert.deepEqual(checks.map(c => [c.name, c.status]), [['login', 'skipped']]);
    }
    const env = { ...isolated, JS_AGENT_RUNTIME_MCP_TOKEN_0: endpoint.token, JS_AGENT_RUNTIME_API_KEY: key };
    const result = await runProcess({ ...execution.process, env }, {
      timeoutMs: request.timeoutMs, onLine(stream, line) {
        if (stream === 'stderr') {
          if (line.startsWith('TEST_FACT ')) {
            const fact = JSON.parse(line.slice(10)); facts.push(fact); timeline.push(fact.type);
          }
        } else {
          const e = JSON.parse(line);
          events.push(e);
          if (e.type === 'tool_call' || e.type === 'tool_result') timeline.push(e.type);
        }
      },
    });
    assert.ifError(errors[0]);
    assert.equal(result.exitCode, 0);
    assert.equal(result.error, null);
    assert.equal(step, lengths.length + 1);
    const all = (stream, type) => stream.filter(item => item.type === type);
    const session = events[0];
    assert.equal(session.type, 'session');
    assert.ok(session.sessionId);
    assert.equal(session.cwd, workspace);
    assert.equal(session.model, undefined);
    assert.equal(all(events, 'session').length, 1);
    const ends = all(events, 'status').filter(e => e.phase === 'turn_end');
    assert.equal(ends.length, 1);
    assert.equal(ends[0].reason.kind, 'completed');
    assert.equal(all(events, 'final').length, 1);
    assert.deepEqual(events.at(-1), { type: 'final', sessionId: session.sessionId, reason: { kind: 'completed' }, text: 'done' });
    const calls = all(events, 'tool_call'), results = all(events, 'tool_result');
    assert.equal(timeline.filter(t => t === 'handle').length, lengths.length);
    assert.equal(calls.length, lengths.length);
    assert.equal(results.length, lengths.length);
    assert.equal(replies.length, lengths.length);
    if (restricted) {
      assert.ok(facts.every(f => f.session === sha256(session.sessionId)));
      assert.deepEqual(all(facts, 'request/header').map(f => f.tools), [[wire]]);
      assert.ok(timeline.indexOf('request/context') >= 0 && timeline.indexOf('request/context') < timeline.indexOf('tool/call'));
      assert.equal(all(facts, 'assistant/message').length, step);
      for (const fact of facts.filter(f => f.type === 'request/context' || f.type === 'assistant/message')) {
        assert.equal(fact.model, model);
        assert.equal(fact.provider, 'deepseek-official');
      }
      assert.equal(all(facts, 'tool/call').length, lengths.length);
      assert.equal(all(facts, 'tool/result').length, lengths.length);
    } else assert.equal(facts.length, 0);

    for (const [i, bytes] of lengths.entries()) {
      const call = calls[i], reply = results[i];
      const raw = JSON.stringify(output(bytes)), args = input(bytes);
      assert.equal(call.callId, 'tool_' + i);
      assert.equal(call.tool, wire);
      if (args.parts) {
        // Stock headless JSON drops the entire input above the event cap.
        assert.equal(call.truncated, true);
        assert.equal(call.input, undefined);
      } else assert.deepEqual(call.input, args);
      assert.equal(reply.status, 'completed');
      assert.equal(reply.callId, call.callId);
      assert.equal(Boolean(reply.truncated), bytes > 8192);
      assert.equal(reply.result.length, Math.min(bytes, 8192));
      if (bytes <= 8192) assert.equal(sha256(reply.result), sha256(raw));
      if (restricted || bytes < 65536) assert.deepEqual(replies[i], [bytes, true]);
      else assert.ok(replies[i][0] < bytes && !replies[i][1], 'default spill changed the model input');
      if (restricted) {
        const start = all(facts, 'tool/call')[i], done = all(facts, 'tool/result')[i];
        assert.equal(start.call, sha256(call.callId));
        assert.equal(start.input, sha256(JSON.stringify(args)));
        assert.equal(start.tool, wire);
        assert.equal(done.call, start.call);
        assert.equal(done.output, sha256(raw));
        assert.equal(done.bytes, bytes);
        // Observe the actual order, without treating two independent pipes as a production guarantee.
        const indexOf = type => timeline.flatMap((t, n) => t === type ? [n] : [])[i];
        const admission = indexOf('handle');
        assert.equal(timeline[admission - 1], 'headers');
        assert.ok(indexOf('assistant/message') < indexOf('tool/call') && indexOf('tool/call') < admission - 1);
        assert.ok(admission < indexOf('tool/result'));
      }
    }
  } finally {
    messages.close(); messages.closeAllConnections();
    await endpoint.close();
    rmSync(root, { force: true, recursive: true });
  }
}
await scenario(false);
await scenario(true);
console.log('DSH headless evidence verified offline. Native login unavailable, strict mode remains disabled.');
