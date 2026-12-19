#!/usr/bin/env node
// A subprocess fixture with no model or account. Copied into a private directory.
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';

const scenario = process.env.OFFLINE_SCENARIO;
const args = process.argv.slice(2);
const version = '0.179.0-alpha.5.1';
assert.equal(process.env.JS_AGENT_RUNTIME_MCP_TOKEN_0, undefined);
assert.equal(process.env.OPENAI_API_KEY, undefined);
if (args.includes('--version')) {
  console.log('codex-cli ' + (scenario === 'version' ? '0.178.0' : version));
} else if (args.includes('login')) {
  assert.ok(args.includes('status'));
  console.error(scenario === 'login' ? 'Logged in using an API key' : 'Logged in using ChatGPT');
} else {
  assert.deepEqual(args.slice(0, 4), ['--no-daemon', 'app-server', '--listen', 'stdio://']);
  assert.ok(!args.some(s => /MCP_TOKEN|127\.0\.0\.1|LOCAL_TOOL_SESSION/.test(s)));
  const send = packet => console.log(JSON.stringify(packet));
  const threadId = 'fixture-thread', turnId = 'fixture-turn';
  const turn = { id: turnId, rootTurnId: turnId, clientTurnId: null, status: 'inProgress', error: null, itemsView: 'notLoaded', items: [] };
  const call = { namespace: null, tool: 'js_counter__read', arguments: { text: 'private-input' } };
  const item = { type: 'dynamicToolCall', id: 'fixture-call', ...call };
  const notify = (method, params) => send({ method, params });
  const input = createInterface({ input: process.stdin });
  console.error('private-stderr');
  for await (const line of input) {
    const { method, id, params, result } = JSON.parse(line);
    if (method === 'initialize') {
      assert.equal(params.capabilities.experimentalApi, true);
      send({ id, result: { userAgent: 'js_agent_runtime/' + version + ' (test)' } });
    } else if (method === 'initialized') continue;
    else if (method === 'account/read') {
      assert.equal(params.refreshToken, false);
      send({ id, result: { account: { type: 'chatgpt', email: 'private-account' }, requiresOpenaiAuth: true } });
    } else if (method === 'thread/start') {
      const { cwd, model, modelProvider } = params;
      assert.equal(cwd, process.cwd());
      assert.deepEqual(params.dynamicTools.map(t => t.name), [call.tool]);
      assert.ok(params.isolatedDynamicTools && params.ephemeral && model === 'gpt-5.4');
      const thread = { id: threadId, sessionId: threadId, cwd, model, modelProvider, ephemeral: true, cliVersion: version,
        environments: [], status: { type: 'idle' }, turns: [], parentThreadId: null, attachedToThreadId: null, forkedFromId: null, path: null, preview: 'private-preview' };
      send({ id, result: { thread, cwd, model, modelProvider, approvalPolicy: 'never',
        isolatedDynamicTools: true, instructionSources: [], runtimeWorkspaceRoots: [],
        sandbox: { type: 'readOnly', networkAccess: false } } });
      notify('thread/started', { thread });
    } else if (method === 'turn/start') {
      assert.equal(params.threadId, threadId);
      notify('turn/started', { threadId, turn });
      send({ id, result: { turn } });
      notify('item/started', { threadId, turnId, item: { ...item, contentItems: null, status: 'inProgress', success: null } });
      const request = JSON.stringify({ id: 3, method: 'item/tool/call', params: { threadId, turnId, callId: item.id, ...call } });
      if (scenario === 'bad-encoding') process.stdout.write(Buffer.concat([
        Buffer.from('{"method":"warning","params":{"message":"'), Buffer.from([0xff]), Buffer.from('"}}\n'),
      ]));
      if (scenario === 'duplicate') console.log(request.replace('"id":3', '"id":7,"id":3'));
      else if (scenario === 'bad-json') console.log('private-malformed');
      else console.log(request);
    } else {
      assert.equal(id, 3);
      assert.equal(result.success, true);
      assert.equal(JSON.parse(result.contentItems[0].text).value, 'private-output');
      if (scenario === 'lost') { input.close(); process.stdin.pause(); break; }
      if (scenario === 'no-echo') continue;
      notify('item/completed', { threadId, turnId, item: { ...item, ...result, status: 'completed' } });
      notify('turn/completed', { threadId, turn: { ...turn, status: 'completed', itemsView: 'summary' } });
      if (scenario === 'trailing') process.stdout.write('private-trailer');
    }
  }
}
