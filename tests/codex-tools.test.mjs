import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as flush } from 'node:timers/promises';
import {
  createToolSession, openToolEndpoint, plan, probe, run, runProcess, runToolSession, sha256, strictToolCapabilities, toolArgumentsHash,
} from 'js-agent-runtime';
import { claimRecoverySession } from '../dist/tool-session.js';
import { createCodexApp } from '../dist/codex-app.js';
import { codexToolName, toolName, CODEX_STRICT_VERSION } from '../dist/codex-tools.js';
import { codexStart, targets } from '../examples/inventory/simulator.mjs';

const target = targets.find(t => t.harness.adapter === 'codex');
const input = { runId: 'offline', prompt: 'Read one value', workspace: process.cwd(), target, timeoutMs: 5000 };
const server = { name: 'counter', url: 'http://127.0.0.1:1/mcp', bearerTokenRef: 'LOCAL', enabledTools: ['read'] };
const tools = [{ name: 'read', description: 'Read counter', inputSchema: { type: 'object' } }];
const strict = { ...input, strictTools: true, mcpServers: [server] };
const model = target.backend.model, threadId = 'offline-thread', turnId = 'offline-turn';
const turn = { id: turnId, rootTurnId: turnId, clientTurnId: null, status: 'inProgress', error: null, itemsView: 'notLoaded', items: [] };
function start() {
  const result = codexStart(threadId, input.workspace, model).result;
  Object.assign(result.thread, { status: { type: 'idle' }, turns: [] });
  return result;
}
const args = { text: 'private-input', revision: 1 };
const output = { ok: true, value: 'private-output' };
const tool = 'js_counter__read';
const item = { type: 'dynamicToolCall', namespace: null, tool, arguments: args, id: 'c1',
  contentItems: null, status: 'inProgress', success: null };
const invocation = { tool, callId: item.id, namespace: null, arguments: { revision: 1, text: args.text } };
const completed = text => ({ ...item, status: 'completed', success: true, contentItems: [{ type: 'inputText', text }] });
const stop = { threadId, turn: { ...turn, status: 'completed', itemsView: 'summary' } };
const account = { account: { type: 'chatgpt', email: 'private-identity' }, requiresOpenaiAuth: true };

test('strict Codex is pinned, read-only and isolated from exec and ordinary API-key MCP', () => {
  const execution = plan(strict), { process: proc } = execution;
  assert.deepEqual(proc.args.slice(0, 4), ['--no-daemon', 'app-server', '--listen', 'stdio://']);
  assert.ok(proc.args.includes('mcp_servers={}'));
  assert.ok(!proc.args.some(a => /127\.0\.0\.1|LOCAL|JS_AGENT_RUNTIME_MCP|--json/.test(a)));
  assert.ok(!execution.credential);
  assert.equal(execution.mcpCredentials.length, 1);
  for (const change of [
    r => r.target.backend.model = 'gpt-latest',
    r => r.target.backend.model = 'auto',
    r => r.target.harness.permission = 'workspace-write',
    r => r.target.backend = { model, auth: 'api-key', baseURL: 'https://example.org',
      protocol: 'responses', provider: 'test', apiKeyEnv: 'EXAMPLE_KEY' },
  ]) {
    const r = structuredClone(strict);
    change(r);
    assert.equal(strictToolCapabilities(r.target).supported, false);
    assert.throws(() => plan(r), /Strict tools/);
    delete r.strictTools;
    const ordinary = plan(r);
    assert.ok(ordinary.process.args.includes('exec') && ordinary.process.args.includes('--json'));
    assert.ok(ordinary.process.args.includes('mcp_servers.counter.url="' + server.url + '"'));
  }
  for (const url of ['http://example.org/mcp', 'http://127.0.0.1.example.org/mcp'])
    assert.throws(() => plan({ ...strict, mcpServers: [{ ...server, url }] }), /Strict tools/);
});

test('long tool identifiers round trip through distinct bounded native names', () => {
  const name = 's'.repeat(32), enabledTools = ['a'.repeat(64), 'a'.repeat(63) + 'b'];
  const request = { ...strict, mcpServers: [{ ...server, name, enabledTools }] };
  const ids = enabledTools.map(n => codexToolName(name, n));
  assert.ok(ids.every(n => n.length === 64));
  assert.notEqual(...ids);
  assert.deepEqual(ids.map(id => toolName(request, id)), enabledTools);
});

// Deterministic replay on all platforms. The transport has the same receipt
// gate as a real call. The native smoke also exercises stdio and HTTP.
function harness(options = {}, recovery = false) {
  const catalog = recovery ? [...tools, { name: 'retrieve', inputSchema: { type: 'object' } }] : tools;
  const request = recovery ? { ...strict, toolRecovery: { readTool: 'retrieve', ...(recovery === 'notice' && { onPending: 'request_read' }),
    ...(recovery === 'joint' && { onPending: 'recover_notice' }) },
    mcpServers: [{ ...server, enabledTools: catalog.map(t => t.name) }] } : strict;
  const execution = plan(request);
  const reports = [], writes = [], effects = [], receipts = [];
  const session = createToolSession(execution, { requireRunIdentity: true,
    onReceipt: receipt => receipts.push(receipt), ...options });
  const app = createCodexApp(request);
  const event = (type, data) => session.event({ runId: input.runId, type, data });
  event('started', {});
  let ended = false, failed = false;
  app.connect({
    isNotice: recovery ? claimRecoverySession(execution.planHash, session.signal, session.event) : undefined,
    signal: session.signal, end() { ended = true; }, fail() { failed = true; },
    send(p) { writes.push(p); }, report(p) { reports.push(p); event('raw', p); },
    async catalog() { return catalog; },
    async call(id, name, params) {
      const reply = await session.invoke(session.capture(), name, params, id, () => {
        effects.push(name);
        return output;
      });
      return JSON.stringify(reply);
    },
  }, execution.runtimeVersion);
  const respond = (id, result) => app.push({ id, result });
  const notify = (method, params) => app.push({ method, params });
  const announce = (value = item, ids = {}) => notify('item/started', { threadId, turnId, item: value, ...ids });
  const call = (params = invocation, id = 2) => app.push({ method: 'item/tool/call', id, params: { threadId, turnId, ...params } });
  const done = (value = completed(JSON.stringify(output))) => notify('item/completed', { threadId, turnId, item: value });
  const terminal = () => notify('turn/completed', stop);
  const finish = () => {
    const result = app.finish();
    return session.finish({ runId: input.runId, planHash: execution.planHash, sessionId: result.sessionId,
      status: result.completed && !result.failed && ended && !failed ? 'completed' : 'failed', exitCode: 0 });
  };
  async function login(value = account) {
    respond('initialize', { userAgent: 'js_agent_runtime/' + CODEX_STRICT_VERSION + ' (test)' });
    respond('account/read', value);
    await flush();
  }
  async function ready() {
    await login();
    const result = start();
    respond('thread/start', result);
    notify('thread/started', { thread: result.thread });
    respond('turn/start', { turn });
    notify('turn/started', { threadId, turn });
  }
  return { app, session, reports, writes, effects, receipts, login, ready, respond, notify, announce, call, done, terminal, finish };
}

test('overtaking notifications cannot authorize a tool until native thread and turn identities match', async () => {
  const h = harness();
  await h.login();
  const { params } = h.writes.at(-1);
  assert.ok(params.ephemeral && params.isolatedDynamicTools && !params.allowProviderModelFallback);
  assert.deepEqual(params.environments, []);
  assert.deepEqual(params.dynamicTools.map(t => t.name), [tool]);
  const result = start();
  h.notify('thread/started', { thread: result.thread });
  assert.equal(h.reports.length, 0);
  h.respond('thread/start', result);
  h.notify('turn/started', { threadId, turn });
  h.announce();
  h.call();
  await flush();
  assert.deepEqual(h.effects, []);
  h.respond('turn/start', { turn });
  await flush();
  assert.equal(h.writes.at(-1).result.contentItems[0].text, JSON.stringify(output));
  h.done();
  h.done();
  h.notify('item/completed', { threadId, turnId, item: { type: 'agentMessage', text: 'done' } });
  h.terminal();
  assert.deepEqual(h.finish(), { names: ['read'], sessionId: threadId });
  assert.deepEqual(h.effects, ['read']);
  assert.deepEqual(h.receipts.map(r => r.phase), ['admitted', 'returned', 'link']);
  assert.equal(h.receipts[0].argsHash, toolArgumentsHash(args));
  assert.equal(h.receipts[2].outputHash, sha256(JSON.stringify(output)));
  assert.doesNotMatch(JSON.stringify([h.reports, h.receipts]), /private-/);
  assert.equal(h.app.finish().responseModel, model);
});

test('missing native account, identity, isolation or model evidence blocks before turn/start', async () => {
  for (const value of [{}, { ...account, requiresOpenaiAuth: false }, { ...account, account: { type: 'apiKey' } }]) {
    const h = harness();
    await h.login(value);
    assert.equal(h.session.error.code, 'invalid_agent_session');
    assert.equal(h.writes.at(-1).method, 'account/read');
  }
  for (const change of [
    r => delete r.isolatedDynamicTools, r => r.isolatedDynamicTools = false,
    r => r.instructionSources.push('project'), r => r.runtimeWorkspaceRoots.push('/tmp'),
    r => r.approvalPolicy = 'on-request', r => r.sandbox.networkAccess = true,
    r => r.sandbox.type = 'workspaceWrite', r => delete r.thread.model,
    r => r.model = 'gpt-5.1', r => r.thread.modelProvider = 'other', r => r.modelProvider = 'other',
    r => delete r.cwd, r => r.cwd = r.thread.cwd = join(input.workspace, '..'),
    r => r.thread.turns.push({}), r => r.thread.status.type = 'active',
    r => r.thread.parentThreadId = 'parent', r => r.thread.sessionId = 'foreign',
    r => r.thread.cliVersion = '0.0.0', r => r.thread.ephemeral = false, r => r.thread.environments.push({}),
  ]) {
    const h = harness(), result = start();
    await h.login();
    change(result);
    h.respond('thread/start', result);
    assert.ok(['invalid_agent_session', 'agent_model_mismatch'].includes(h.session.error?.code), String(change));
    assert.equal(h.writes.at(-1).method, 'thread/start');
    assert.deepEqual(h.effects, []);
  }
});

test('unmatched and unbounded pre-identity frames never cross the admission barrier', async () => {
  for (const overflow of [false, true]) {
    const h = harness(), result = start();
    await h.login();
    h.respond('thread/start', result);
    h.notify('thread/started', { thread: result.thread });
    h.notify('turn/started', { threadId, turn });
    h.announce();
    h.call();
    if (overflow) for (let i = 0; i < 32; i++) h.notify('warning', {});
    else h.respond('turn/start', { turn: { ...turn, id: 'different' } });
    assert.ok(h.session.error);
    assert.deepEqual(h.effects, []);
  }
});

test('native tools, arbitrary RPCs, foreign IDs, mismatched calls and provider errors fail closed', async () => {
  for (const [code, bad] of [
    ['agent_native_tool', h => h.announce({ type: 'commandExecution' })],
    ['agent_native_tool', h => h.announce({ type: 'mcpToolCall' })],
    ['agent_native_tool', h => h.announce({ ...item, namespace: 'other' })],
    ['agent_native_tool', h => h.app.push({ id: 9, method: 'item/commandExecution/requestApproval', params: {} })],
    ['agent_foreign_provider', h => h.announce({ ...item, tool: 'js_unrelated__read' })],
    ['agent_unknown_tool', h => h.announce({ ...item, tool: 'js_counter__write' })],
    ['agent_model_mismatch', h => h.notify('model/rerouted', { threadId, turnId })],
    ['agent_model_mismatch', h => h.notify('thread/settings/updated', { threadId })],
    ['invalid_agent_session', h => h.announce(item, { threadId: 'other' })],
    ['invalid_agent_session', h => h.announce(item, { turnId: 'other' })],
    ['invalid_agent_session', h => h.notify('turn/completed', { ...stop, threadId: 'other' })],
    ['agent_stream_error', h => h.notify('thread/status/changed', { threadId, status: { type: 'systemError' } })],
    ['invalid_agent_session', h => h.notify('turn/completed', { threadId, turn: { ...stop.turn, rootTurnId: 'other' } })],
    ['agent_native_tool', h => h.notify('turn/completed', { threadId, turn: { ...stop.turn, items: [{ type: 'commandExecution' }] } })],
    ['agent_stream_error', h => h.notify('error', { message: 'private-error', willRetry: true })],
    ['agent_stream_error', h => h.app.push({ id: 'turn/start', error: { message: 'private-error' } })],
    ['unverified_agent_tools', h => h.call()],
    ['unverified_agent_tools', h => { h.announce(); h.call({ ...invocation, arguments: { revision: 2 } }); }],
    ['unverified_agent_tools', h => { h.announce(); h.call({ ...invocation, callId: 'other' }); }],
    ['unverified_agent_tools', h => { h.announce(); h.call({ ...invocation, tool: 'js_counter__write' }); }],
    ['conflicting_agent_replay', h => { h.announce(); h.announce({ ...item, arguments: {} }); }],
    ['unverified_agent_tools', h => h.done()],
  ]) {
    const h = harness();
    await h.ready();
    bad(h);
    assert.equal(h.session.error?.code, code, String(bad));
    assert.deepEqual(h.effects, []);
    assert.doesNotMatch(JSON.stringify([h.reports, h.session.error]), /private-/);
  }
});

test('every link needs a successful, byte-identical native echo and exactly one terminal', async () => {
  for (const [fault, links] of [
    [h => h.terminal(), 0],
    [h => h.done(completed(JSON.stringify(output) + ' ')), 0],
    [h => h.done({ ...completed(JSON.stringify(output)), success: false }), 0],
    [h => h.done({ ...completed(JSON.stringify(output)), arguments: {} }), 0],
    [h => h.done({ ...completed(JSON.stringify(output)), status: 'failed' }), 0],
    [h => { h.done(); h.done(completed('different')); }, 1],
    [h => { h.done(); h.terminal(); h.terminal(); }, 1],
    [h => { h.done(); h.notify('turn/completed', { threadId, turn: { ...turn, status: 'failed' } }); }, 1],
    [h => { h.done(); h.terminal(); h.announce(); }, 1],
    [h => { h.done(); h.call(invocation, 3); }, 1],
    [h => { h.done(); h.announce({ ...item, id: 'c2' }); h.call({ ...invocation, callId: 'c2' }); }, 1],
  ]) {
    const h = harness();
    await h.ready();
    h.announce(); h.call(); await flush();
    fault(h);
    assert.throws(h.finish);
    assert.deepEqual(h.effects, ['read']);
    assert.equal(h.receipts.filter(r => r.phase === 'link').length, links);
  }
  const zero = harness();
  await zero.ready();
  zero.terminal();
  assert.throws(zero.finish, e => e.detail === 'unpaired');
  const missing = harness();
  await missing.ready();
  missing.announce(); missing.call(); await flush(); missing.done();
  assert.throws(missing.finish, e => e.code === 'agent_failed');
});

test('a second native request waits for the previous echo, including cancellation and failed persistence', async () => {
  for (const outcome of ['release', 'cancel', 'persistence', 'expire']) {
    const controller = new AbortController(), expired = [];
    const h = harness({ signal: controller.signal, completionTimeoutMs: outcome === 'expire' ? 40 : 5000,
      onExpired: e => expired.push(e),
      onReceipt(e) { if (e.phase === 'link' && outcome === 'persistence') throw Error('offline receipt failure'); } });
    await h.ready();
    h.announce(); h.call(); await flush();
    h.announce({ ...item, id: 'c2' }); h.call({ ...invocation, callId: 'c2' }, 3);
    await flush();
    assert.deepEqual(h.effects, ['read']);
    if (outcome === 'cancel') controller.abort();
    if (outcome === 'expire') await new Promise(resolve => h.session.signal.addEventListener('abort', resolve, { once: true }));
    h.done();
    await flush();
    if (outcome === 'release') {
      assert.deepEqual(h.effects, ['read', 'read']);
      h.done({ ...completed(JSON.stringify(output)), id: 'c2' });
      h.terminal();
      assert.deepEqual(h.finish().names, ['read', 'read']);
    } else {
      assert.throws(h.finish);
      assert.deepEqual(h.effects, ['read']);
      assert.equal(expired.length, outcome === 'expire' ? 1 : 0);
    }
  }
});

async function subprocess(t) {
  const root = await mkdtemp(join(tmpdir(), 'codex-offline-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executable = join(root, 'codex.mjs');
  await writeFile(executable, await readFile(new URL('./support/codex-cli.mjs', import.meta.url)), { mode: 0o700 });
  const request = { ...input, target: { ...target, harness: { ...target.harness, executable },
    backend: { ...target.backend, codexHome: join(root, 'fake-profile') } }, stateDir: join(root, 'state') };
  return { root, request };
}
const posix = { skip: process.platform === 'win32' };

test('version and native login are required before credential resolution even for login-only probes', posix, async t => {
  const { request } = await subprocess(t);
  const p = plan({ ...strict, ...request });
  for (const scenario of ['version', 'login']) {
    const env = { OFFLINE_SCENARIO: scenario };
    const check = await probe(p, { checkLogin: true, env });
    assert.equal(check.ok, false);
    assert.ok(check.checks.some(c => c.name === (scenario === 'version' ? 'executable' : 'login') && c.status === 'failed'));
    let resolutions = 0;
    const result = await run(p, { env, resolveCredential() { resolutions++; } });
    assert.equal(result.status, 'failed');
    assert.equal(resolutions, 0);
  }
  const check = await probe(p, { checkLogin: true });
  assert.deepEqual(check.checks.map(c => [c.name, c.status]), [['executable', 'passed'], ['login', 'passed']]);
});

test('interactive subprocess never receives a bearer, leaks raw account data or replays a lost result', posix, async t => {
  const { root, request } = await subprocess(t);
  for (const scenario of ['ok', 'duplicate', 'bad-json', 'bad-encoding', 'observer', 'lost', 'no-echo', 'trailing']) {
    const runDir = join(root, 'records-' + scenario);
    const seen = [], receipts = [], expired = [];
    let calls = 0, bearer;
    const result = runToolSession(request, {
      serverName: 'counter', tools, completionTimeoutMs: scenario === 'no-echo' ? 100 : 5000,
      onReceipt: receipt => receipts.push(receipt.phase), onExpired: event => expired.push(event),
      handle(name, body) {
        assert.equal(name, 'read');
        assert.deepEqual(body, { text: 'private-input' });
        assert.equal(seen.at(-1).data.type, 'item/tool/call');
        calls++;
        return output;
      },
    }, (execution, options) => {
      bearer = options.resolveCredential('LOCAL_TOOL_SESSION');
      return run(execution, { ...options, runDir, env: { OFFLINE_SCENARIO: scenario }, async onEvent(event) {
        if (event.data?.type === 'item/tool/call') {
          await flush();
          if (scenario === 'observer') throw Error('private-observer');
        }
        seen.push(event);
        options.onEvent(event);
      } });
    });
    if (scenario === 'ok') assert.deepEqual((await result).names, ['read']);
    else if (scenario === 'no-echo') await assert.rejects(result, e => e.detail === 'completion_timeout');
    else await assert.rejects(result);
    assert.equal(calls, ['duplicate', 'bad-json', 'bad-encoding', 'observer'].includes(scenario) ? 0 : 1, scenario);
    assert.equal(expired.length, scenario === 'no-echo' ? 1 : 0);
    if (scenario === 'ok') assert.deepEqual(receipts, ['admitted', 'returned', 'link']);
    if (['no-echo', 'lost'].includes(scenario)) assert.deepEqual(receipts, ['admitted', 'returned']);
    const logs = (await Promise.all((await readdir(runDir)).map(file => readFile(join(runDir, file), 'utf8')))).join('');
    assert.doesNotMatch(logs + JSON.stringify(seen), /private-/);
    assert.ok(bearer && !logs.includes(bearer));
    assert.ok(!(await readdir(root)).includes('state'));
  }
});

test('the local tool port bypasses environment proxies and refuses redirects', async t => {
  const seen = [];
  const proxy = createServer((req, res) => { seen.push('proxy'); res.writeHead(403); res.end(); });
  proxy.on('connect', (_req, socket) => { seen.push('tunnel'); socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); });
  const listen = async service => {
    service.listen(0, '127.0.0.1');
    await once(service, 'listening');
    t.after(() => { service.close(); service.closeAllConnections(); });
    return 'http://127.0.0.1:' + service.address().port;
  };
  const proxyURL = await listen(proxy);
  const redirect = await listen(createServer((_req, res) => {
    seen.push('redirect');
    res.writeHead(307, { location: proxyURL });
    res.end();
  }));
  const endpoint = await openToolEndpoint({ tools, handle() { seen.push('local'); return output; } });
  t.after(endpoint.close);
  const result = await runProcess({ executable: process.execPath, cwd: process.cwd(),
    env: { NODE_USE_ENV_PROXY: '1', HTTP_PROXY: proxyURL, http_proxy: proxyURL, NO_PROXY: '', no_proxy: '',
      LOCAL_TEST: endpoint.token, ...(process.env.SystemRoot && { SystemRoot: process.env.SystemRoot }) },
    args: ['--input-type=module'], stdin: [
      "import assert from 'node:assert/strict';",
      "import { toolPort } from './dist/tool-stdio.js';",
      'const controller = new AbortController();',
      'const port = url => toolPort({ signal: controller.signal }, { url, enabledTools: ["read"] }, process.env.LOCAL_TEST, () => {}, async () => {});',
      'const client = port(' + JSON.stringify(endpoint.url) + ');',
      'assert.equal((await client.catalog())[0].name, "read");',
      'assert.equal(JSON.parse(await client.call("one", "read", {})).ok, true);',
      'await assert.rejects(port(' + JSON.stringify(redirect) + ').catalog());',
      'controller.abort();',
    ].join('\n') }, { timeoutMs: 5000 });
  assert.equal(result.exitCode, 0, result.error ?? result.stderr);
  assert.deepEqual(seen, ['local', 'redirect']);
});

test('App Server requires real content equality before a second call can settle the original', async () => {
  const log = [];
  const h = harness({ onDelivery: r => log.push(r) }, true);
  await h.ready();
  h.announce();
  h.call();
  await flush();
  const read = { ...item, id: 'read-back', tool: 'js_counter__retrieve', arguments: {} };
  h.announce(read);
  h.call({ ...invocation, callId: read.id, tool: read.tool, arguments: {} }, 3);
  await flush();
  const text = JSON.stringify(output);
  assert.equal(h.writes.at(-1).result.contentItems[0].text, text);
  h.done({ ...completed(text), id: read.id, tool: read.tool, arguments: {} });
  h.terminal();
  assert.equal(h.finish().recovered, 1);
  assert.deepEqual(h.effects, ['read']);
  assert.equal(log.at(-1).phase, 'retrieval_confirmed');
  assert.deepEqual(h.receipts.map(r => r.phase), ['admitted', 'returned']);
});

test('a login notice cannot substitute for account/read, authorize API use or change a live session', async () => {
  const notice = { authMode: 'chatgpt', planType: 'private-plan', reason: 'private-reason' };
  const beforeAccount = () => {
    const h = harness();
    h.respond('initialize', { userAgent: 'js_agent_runtime/' + CODEX_STRICT_VERSION + ' (test)' });
    return h;
  };
  const h = beforeAccount();
  h.notify('account/updated', notice);
  await flush();
  assert.equal(h.writes.at(-1).method, 'account/read');
  assert.equal(h.reports.length, 0);
  h.respond('account/read', account);
  await flush();
  assert.equal(h.writes.at(-1).method, 'thread/start');
  assert.doesNotMatch(JSON.stringify(h.reports), /private-/);
  h.notify('account/updated', notice);
  assert.equal(h.session.error.detail, 'admission_order');
  for (const payload of [{}, {authMode: 'apiKey'}, {...notice, threadId}, {...notice, other: true}]) {
    const bad = beforeAccount();
    bad.notify('account/updated', payload);
    assert.equal(bad.session.error.code, 'invalid_agent_session');
  }
  const mismatch = beforeAccount();
  mismatch.notify('account/updated', notice);
  mismatch.respond('account/read', { account: { type: 'apiKey' }, requiresOpenaiAuth: false });
  assert.equal(mismatch.session.error.code, 'invalid_agent_session');
  const repeated = beforeAccount();
  repeated.notify('account/updated', notice);
  repeated.notify('account/updated', notice);
  assert.equal(repeated.session.error.code, 'invalid_agent_session');
  const live = harness();
  await live.ready();
  live.notify('account/updated', notice);
  assert.equal(live.session.error.code, 'invalid_agent_session');
  assert.deepEqual(live.effects, []);
});

test('App Server preserves the original snapshot across a declined successor and late completion', async () => {
  for (const late of [true, false]) {
    const log = [];
    const h = harness({ onDelivery: r => log.push(r) }, 'notice');
    await h.ready();
    h.announce(); h.call();
    await flush();
    const original = JSON.stringify(output);
    const skipped = { ...item, id: 'skipped' };
    h.announce(skipped);
    h.call({ ...invocation, callId: skipped.id }, 3);
    await flush();
    const notice = h.writes.at(-1).result.contentItems[0].text;
    assert.equal(JSON.parse(notice).status, 'not_executed');
    if (late) h.done(completed(original));
    h.done({ ...completed(notice), id: skipped.id });
    const read = { ...item, id: 'read-back', tool: 'js_counter__retrieve', arguments: {} };
    h.announce(read);
    h.call({ ...invocation, callId: read.id, tool: read.tool, arguments: {} }, 4);
    await flush();
    assert.equal(h.writes.at(-1).result.contentItems[0].text, original);
    h.done({ ...completed(original), id: read.id, tool: read.tool, arguments: {} });
    h.terminal();
    const summary = h.finish();
    assert.equal(summary.recovered, Number(!late));
    assert.equal(summary.notices, 1);
    assert.deepEqual(h.effects, ['read']);
    assert.equal(log.at(-1).phase, 'retrieval_confirmed');
  }
});

test('App Server allows exactly one joint read, including late confirmations after a fresh call', async () => {
  for (const mode of ['missing', 'late', 'original_first', 'notice_during_announcement', 'ordinary', 'mismatch']) {
    const log = [];
    const h = harness({ onDelivery: r => log.push(r) }, 'joint');
    await h.ready();
    h.announce(); h.call();
    await flush();
    const original = JSON.stringify(output);
    const skipped = { ...item, id: 'skipped' };
    h.announce(skipped);
    h.call({ ...invocation, callId: skipped.id }, 3);
    await flush();
    const notice = h.writes.at(-1).result.contentItems[0].text;
    const noticeDone = () => h.done({ ...completed(notice), id: skipped.id });
    assert.equal(JSON.parse(notice).status, 'not_executed');
    if (mode === 'ordinary') {
      h.announce({ ...item, id: 'blocked' });
      assert.equal(h.session.error.detail, 'overlap_limit');
      assert.deepEqual(h.effects, ['read']);
      continue;
    }
    if (mode === 'original_first') h.done(completed(original));
    const read = { ...item, id: 'read-back', tool: 'js_counter__retrieve', arguments: {} };
    h.announce(read);
    if (mode === 'notice_during_announcement') noticeDone();
    h.call({ ...invocation, callId: read.id, tool: read.tool, arguments: {} }, 4);
    await flush();
    const text = h.writes.at(-1).result.contentItems[0].text;
    if (mode === 'notice_during_announcement') assert.equal(text, original);
    else assert.deepEqual(JSON.parse(text), { status: 'recovered_result', previous: output,
      skipped: { tool: 'read', status: 'not_executed', reason: 'previous_result_unconfirmed' } });
    h.done({ ...completed(mode === 'mismatch' ? original : text), id: read.id, tool: read.tool, arguments: {} });
    if (mode === 'mismatch') {
      assert.equal(h.session.error.detail, 'return_mismatch');
      assert.deepEqual(h.effects, ['read']);
      continue;
    }
    const fresh = { ...item, id: 'fresh' };
    h.announce(fresh);
    h.call({ ...invocation, callId: fresh.id }, 5);
    await flush();
    if (mode === 'late') { noticeDone(); h.done(completed(original)); }
    h.done({ ...completed(original), id: fresh.id });
    h.terminal();
    const summary = h.finish();
    assert.equal(summary.recovered, Number(mode !== 'original_first'));
    assert.equal(summary.recoveredNotices, Number(mode !== 'notice_during_announcement'));
    assert.equal(summary.lateNotices, Number(mode === 'late'));
    assert.deepEqual(h.effects, ['read','read']);
    assert.deepEqual(summary.names, h.effects);
  }
});
