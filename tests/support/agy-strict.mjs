#!/usr/bin/env node
// A provider fixture only. Runtime owns the real ACP relay and HTTP endpoint.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFileSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const mark = phase => appendFileSync(new URL('./steps', import.meta.url), phase + '\n');
const argv = process.argv.slice(2);
assert.equal(process.env.JS_AGENT_RUNTIME_MCP_TOKEN_0, undefined);
assert.equal(process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, 'true');
if (argv[0] === '--version') {
  mark('version');
  console.log(process.env.ACP_FAULT === 'version' ? '1.6.3' : '1.6.4');
  process.exit(0);
}
const store = process.env.HOME + '/.gemini/antigravity-cli';
const login = store + '/antigravity-oauth-token';
assert.equal(lstatSync(store).mode & 0o777, 0o700);
assert.ok(lstatSync(login).isFile());
assert.equal(lstatSync(login).mode & 0o777, 0o600);
assert.equal(lstatSync(login).nlink, 1);
if (argv[0] === 'login') {
  assert.equal(readFileSync(login, 'utf8'), 'fixture-only');
  writeFileSync(login, 'fixture-from-login');
  assert.deepEqual(argv, ['login', '--status']);
  mark('login');
  console.log('private-login-identity');
  process.exit(process.env.ACP_FAULT === 'login' ? 1 : 0);
}

assert.equal(argv[0], 'acp');
assert.equal(readFileSync(login, 'utf8'), 'fixture-from-login');
writeFileSync(login, 'fixture-refreshed');
assert.ok(argv.includes('--sandbox') && argv.includes('--include-default-customizations=false'));
const config = JSON.parse(readFileSync(process.env.HOME + '/.gemini/antigravity-cli/settings.json', 'utf8'));
assert.equal(config.useG1Credits, false);
assert.equal(config.toolPermission, 'request-review');
assert.ok(config.permissions.deny.includes('command(*)'));

const lines = input => createInterface({ input })[Symbol.asyncIterator]();
const input = lines(process.stdin);
const next = async (it = input) => JSON.parse((await it.next()).value);
const send = data => console.log(JSON.stringify({ jsonrpc: '2.0', ...data }));
const sessionId = 'fixture-session', model = 'gemini-helium-medium';
const update = frame => send({ method: 'session/update', params: { sessionId, update: frame } });
const init = await next();
assert.equal(init.method, 'initialize');
send({ id: init.id, result: {
  protocolVersion: 1, agentInfo: { name: 'Antigravity ACP Server', version: '1.6.4' },
  agentCapabilities: { sessionCapabilities: { close: {}, list: {} } },
} });
const start = await next();
assert.equal(start.method, 'session/new');
assert.equal(start.params.cwd, process.cwd());
assert.equal(start.params.mcpServers.length, 1);
const [server] = start.params.mcpServers;
assert.equal(server.name, 'player');
assert.deepEqual(server.env, []);
// Exercise the child exit alone. A relay that disconnects first is a
// separate transport fault, and its process group may outlive the CLI.
const fault = process.env.ACP_FAULT;
if (['exit-code', 'exit-signal', 'early-zero'].includes(fault)) {
  console.error('Process output exceeded 8192 bytes');
  if (fault === 'exit-signal') process.kill(process.pid, 'SIGKILL');
  else process.exit(fault === 'exit-code' ? 7 : 0);
}
const relay = spawn(server.command, server.args, { stdio: ['pipe', 'pipe', 'inherit'] });
const reaped = new Promise(resolve => relay.once('close', resolve));
const out = lines(relay.stdout);
let seq = 0;
async function rpc(method, params) {
  const id = ++seq;
  relay.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, id, params }) + '\n');
  const reply = await next(out);
  assert.equal(reply.id, id);
  assert.ok(reply.result);
  return reply.result;
}
await rpc('initialize', { protocolVersion: '2025-11-25' });
relay.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n');
const { tools } = await rpc('tools/list', {});
assert.deepEqual(tools.map(tool => tool.name), ['adjust', 'recover_result']);
mark('session');
send({ id: start.id, result: {
  sessionId,
  models: { currentModelId: model, availableModels: [{ modelId: model }] },
  configOptions: [
    { id: 'model', category: 'model', currentValue: fault === 'model' ? 'gemini-other' : 'gemini-helium' },
    { id: 'thought_level', category: 'thought_level', currentValue: fault === 'effort' ? 'low' : 'medium' },
    { id: 'mode', category: 'mode', currentValue: 'default' },
  ],
} });
const prompt = await next();
assert.equal(prompt.method, 'session/prompt');
assert.equal(prompt.params.sessionId, sessionId);
const scenario = prompt.params.prompt[0].text;
async function overflow(stream = process.stderr) {
  const text = '私'.repeat(4096); // 12,288 bytes, never copied to diagnostics
  if (stream === process.stdout) update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  else stream.write(text);
  await new Promise(() => {});
}
// Keep process cleanup independent from the injected fault. Reap our relay
// before exiting so a zombie-only group cannot cause a second EPERM on macOS.
process.once('SIGTERM', async () => {
  await reaped;
  process.kill(process.pid, 'SIGTERM');
});
if (scenario === 'before-init') await overflow();
let count = 0;
async function call(name, args) {
  const read = name === 'recover_result';
  const rawInput = { ServerName: server.name, ToolName: name, Arguments: args };
  const frame = {
    toolCallId: 'fixture-' + ++count, name: scenario === 'builtin' ? 'run_command' : 'call_mcp_tool',
    status: 'pending', title: 'MCP Tool ' + name, rawInput, args: rawInput,
  };
  if (scenario === 'foreign') rawInput.ServerName = 'other';
  if (scenario === 'no-title') delete frame.title;
  if (scenario === 'duplicate' && count === 2) frame.toolCallId = 'fixture-1';
  if (scenario === 'uncatalogued') {
    rawInput.ToolName = 'private-fixture';
    frame.title = 'MCP Tool ' + rawInput.ToolName;
  }
  if (scenario === 'title-variant') frame.title = 'MCP Tool ' + server.name + '.' + name;
  if (scenario === 'outside') frame.title = 'MCP Tool private-fixture';
  if (scenario === 'bad-copy') frame.args = { ...rawInput, Arguments: { arg: 'private-fixture' } };
  if (scenario === 'file-tool' || (scenario === 'after-link' && count === 2)) {
    frame.name = 'view_file';
    frame.title = 'Read private-fixture';
    frame.rawInput = frame.args = { path: 'private-fixture' };
  }
  mark('announce-' + name);
  update({ sessionUpdate: 'tool_call', ...frame });
  const id = count + 50;
  const options = [
    { optionId: 'always', kind: 'allow_always' }, { optionId: 'no', kind: 'reject_once' },
    { optionId: 'once', kind: 'allow_once' },
  ];
  if (read && scenario === 'before-permission') await overflow(process.stdout);
  const toolCall = structuredClone(frame);
  if (scenario === 'permission') toolCall.rawInput.Arguments = { delta: 99 };
  send({ id, method: 'session/request_permission', params: { sessionId, toolCall, options } });
  if (count === 1) {
    const roots = await next();
    assert.equal(roots.method, 'session/list');
    send({id: roots.id, result:{sessions:[{sessionId, cwd: scenario==='wrong-cwd' ? '/' : process.cwd()}]}});
  }
  const permit = await next();
  assert.equal(permit.id, id);
  assert.deepEqual(permit.result.outcome, { outcome: 'selected', optionId: 'once' });
  mark('send-' + name);
  const result = await rpc('tools/call', { name, arguments: scenario === 'arguments' ? { delta: 99 } : args });
  const value = result.content[0].text;
  assert.equal(typeof value, 'string');
  if (scenario === 'before-echo') await overflow();
  if (scenario === 'joint-recovery' && !read) {
    // The MCP replies arrived. Only the two provider completion frames went missing.
    mark('lost-' + count);
    return value;
  }
  // Both renderings must agree with each other and with the exact endpoint bytes.
  const altered = scenario === 'result' || (scenario === 'read-result' && read);
  const rawOutput = altered ? value + ' ' : value;
  const text = scenario === 'content' ? 'different' : rawOutput;
  mark('echo-' + name);
  update({ sessionUpdate: 'tool_call_update', ...frame, status: 'completed', rawOutput,
    content: [{ type: 'content', content: { type: 'text', text } }] });
  return value;
}
const original = await call('adjust', { delta: -2 });
// After the last echo, keep serving until the runtime closes the process.
// The two pipes are independent. Wait for the host's link before racing
// stderr or closing either transport. No sleep is used as proof of delivery.
if (['after-echo', 'transport-fault'].includes(scenario)) {
  while (true) {
    try { lstatSync(new URL('./linked', import.meta.url)); break; }
    catch { await delay(5); }
  }
}
if (scenario === 'after-echo') await overflow();
if (scenario === 'stdout-cap') await overflow(process.stdout);
if (scenario === 'transport-fault') {
  relay.stdin.write('not-json\n');
  await new Promise(() => {});
}
if (scenario === 'protocol-fault') {
  console.log('not-json');
  await overflow(process.stdout);
}
if (scenario === 'provider-fault') {
  send({ id: prompt.id, error: { code: -1, message: 'Process output exceeded 8192 bytes' } });
  await new Promise(() => {});
}
if (scenario === 'joint-recovery') {
  const notice = JSON.parse(await call('adjust', { delta: 5 }));
  assert.equal(notice.status, 'not_executed');
  assert.equal(notice.reason, 'previous_result_unconfirmed');
  assert.equal(notice.readTool, 'recover_result');
  const copy = await call(notice.readTool, {});
  assert.equal(copy, JSON.stringify({
    status: 'recovered_result', skipped: { tool: 'adjust', status: notice.status, reason: notice.reason },
    previous: JSON.parse(original),
  }));
} else assert.equal(await call('recover_result', {}), original);
update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } });
send({ id: prompt.id, result: { stopReason: 'end_turn' } });
const close = await next();
assert.equal(close.method, 'session/close');
assert.equal(close.params.sessionId, sessionId);
mark('close');
if (scenario === 'after-terminal') await overflow();
send({ id: close.id, result: {} });
for await (const extra of input) assert.fail(extra);
