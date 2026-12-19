// Trusted test driver in place of a paid CLI. Only the event stream is
// simulated. Discovery and calls use the runtime's loopback HTTP endpoint.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { sha256, toolArgumentsHash } from 'js-agent-runtime';

export const targets = [];
if (process.platform !== 'win32') targets.push({
  name: 'offline-claude',
  harness: { adapter: 'claude-code', executable: 'claude', permission: 'read-only' },
  backend: {
    auth: 'claude-subscription', model: 'claude-sonnet-4-6',
    claudeConfigDir: join(tmpdir(), 'js-agent-runtime-offline-profile'),
  },
});
if (['darwin', 'win32'].includes(process.platform)) targets.push({
  name: 'offline-cursor',
  harness: {
    adapter: 'cursor-agent', executable: 'cursor-agent', permission: 'read-only',
    useCurrentUserHomeForLogin: true,
  },
  backend: { auth: 'cursor-login', model: 'grok-4.7-high-fast' },
});

targets.push({
  name: 'offline-codex',
  harness: { adapter: 'codex', executable: 'codex', permission: 'read-only' },
  backend: { auth: 'chatgpt', model: 'gpt-5.4' },
});

// Synthetic evidence matching the host's account-free App Server projection.
export function codexStart(id, cwd, model) {
  const modelProvider = 'js_agent_runtime_chatgpt';
  return { type: 'thread/start', accountType: 'chatgpt', result: {
    thread: { id, sessionId: id, cwd, model, modelProvider, ephemeral: true, parentThreadId: null,
      forkedFromId: null, attachedToThreadId: null, path: null, cliVersion: '0.179.0-alpha.5.1', environments: [] },
    model, modelProvider, cwd, isolatedDynamicTools: true, instructionSources: [], runtimeWorkspaceRoots: [],
    approvalPolicy: 'never', sandbox: { type: 'readOnly', networkAccess: false },
  } };
}

export function simulateCli(scenario) {
  return async (execution, { signal, onEvent, resolveCredential }) => {
    const { runId, target, workspace, mcpServers: [server] } = execution.request;
    const model = target.backend.model, sessionId = 'offline-session';
    const codex = target.harness.adapter === 'codex';
    const turn = { threadId: sessionId, turnId: 'offline-turn' };
    const headers = {
      'content-type': 'application/json',
      authorization: 'Bearer ' + await resolveCredential(server.bearerTokenRef),
    };
    let rpcId = 0, sequence = 0;
    async function send(method, params) {
      const id = method === 'notifications/initialized' ? undefined : ++rpcId;
      const response = await new Promise((resolve, reject) => {
        const req = request(server.url, { method: 'POST', headers, signal, agent: false }, resolve);
        req.on('error', reject);
        req.end(JSON.stringify({ jsonrpc: '2.0', method, id, params }));
      });
      const body = await text(response);
      assert.equal(response.statusCode, id === undefined ? 202 : 200);
      if (id === undefined) return;
      const reply = JSON.parse(body);
      assert.equal(reply.id, id);
      if (method === 'initialize') {
        headers['mcp-session-id'] = response.headers['mcp-session-id'];
        headers['mcp-protocol-version'] = reply.result.protocolVersion;
      }
      return reply.result;
    }
    await send('initialize', { protocolVersion: '2025-06-18' });
    await send('notifications/initialized');
    const { tools } = await send('tools/list');
    assert.deepEqual(tools.map(t => t.name), server.enabledTools);

    function emit(type, data) {
      onEvent({ schemaVersion: 1, runId, sequence: ++sequence, time: new Date().toISOString(),
        type, data: codex ? data : { ...data, session_id: sessionId } });
    }
    function native({ id, name, args }, text) {
      const content = [{ type: 'text', text }];
      if (codex) {
        const call = { ...turn, callId: id, tool: 'js_' + server.name + '__' + name, argsHash: toolArgumentsHash(args) };
        emit('raw', text === undefined ? { type: 'item/tool/call', ...call }
          : { type: 'item/completed', ...call, status: 'completed', outputHash: sha256(text) });
      } else if (target.harness.adapter === 'cursor-agent') {
        const mcpToolCall = { args: { toolName: name, providerIdentifier: server.name, args } };
        if (text !== undefined) mcpToolCall.result = { success: { content } };
        emit('tool', { type: 'tool_call', call_id: id, tool_call: { mcpToolCall },
          subtype: text === undefined ? 'started' : 'completed' });
      } else {
        const block = text === undefined
          ? { type: 'tool_use', id, name: 'mcp__' + server.name + '__' + name, input: args }
          : { type: 'tool_result', tool_use_id: id, content };
        emit('raw', { type: text === undefined ? 'assistant' : 'user', message: { model, content: [block] } });
      }
    }
    async function call({ name, args }) {
      const result = await send('tools/call', { name, arguments: args });
      assert.ok(!result.isError);
      return result.content[0].text;
    }
    emit('raw', codex ? codexStart(sessionId, workspace, model)
      : { type: 'system', subtype: 'init', cwd: workspace, apiKeySource: 'login', model });
    await scenario({ native, call, signal });
    emit('raw', codex ? { type: 'turn/completed', ...turn, status: 'completed' }
      : { type: 'result', subtype: 'success', is_error: false });
    return { runId, planHash: execution.planHash, status: 'completed', exitCode: 0, sessionId };
  };
}
