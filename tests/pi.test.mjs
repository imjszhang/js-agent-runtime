import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, readdir, realpath, symlink, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { plan, probe, run } from '../dist/index.js';
import { operationalEnvironment } from '../dist/run.js';
import { createPiParser } from '../dist/pi-parser.js';
const fakeCliSkip = process.platform === 'win32' && 'fake CLIs are shebang scripts; Windows cannot start them without a shell';

function apiRequest(permission = 'workspace-write', overrides = {}) {
  return {
    runId: 'pi-api-test',
    workspace: path.resolve('/tmp/pi-workspace'),
    prompt: 'Inspect the repository\nand create the file.',
    timeoutMs: 10_000,
    target: {
      name: 'pi-api',
      harness: { adapter: 'pi', executable: 'pi', permission, ...overrides.harness },
      backend: {
        auth: 'api-key',
        provider: 'custom-gateway',
        model: 'test-model',
        protocol: 'responses',
        baseURL: 'https://gateway.example/v1/',
        apiKeyEnv: 'SELECTED_PI_KEY',
        reasoningEffort: 'high',
        ...overrides.backend,
      },
    },
  };
}

function configRequest(permission = 'workspace-write', overrides = {}) {
  return {
    runId: 'pi-config-test',
    workspace: path.resolve('/tmp/pi-workspace'),
    prompt: 'Inspect the repository.',
    timeoutMs: 10_000,
    target: {
      name: 'pi-config',
      harness: { adapter: 'pi', executable: 'pi', permission, ...overrides.harness },
      backend: {
        auth: 'pi-config',
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        piAgentDir: path.resolve('/tmp/pi-native-agent-dir'),
        ...overrides.backend,
      },
    },
  };
}

function parse(events, req = apiRequest()) {
  const parser = createPiParser({ ...req, workspace: path.resolve(req.workspace) });
  const emitted = events.flatMap(item => parser.push(item));
  return { ...parser.finish(), events: emitted };
}

test('Pi api-key plan maps all three protocols, isolates state, and keeps credentials out of plans', () => {
  const cases = [
    ['responses', 'https://gateway.example/v1/', 'openai-responses', 'https://gateway.example/v1'],
    ['anthropic-messages', 'https://gateway.example/anthropic/v1/', 'anthropic-messages', 'https://gateway.example/anthropic'],
    ['anthropic-messages', 'https://gateway.example/anthropic/', 'anthropic-messages', 'https://gateway.example/anthropic'],
    ['chat-completions', 'https://gateway.example/openai/v1/', 'openai-completions', 'https://gateway.example/openai/v1'],
  ];
  for (const [protocol, baseURL, expectedApi, expectedBase] of cases) {
    const req = apiRequest('workspace-write', { backend: { protocol, baseURL } });
    const planned = plan(req);
    assert.deepEqual(plan(req), planned);
    assert.equal(planned.process.cwd, req.workspace);
    assert.equal(planned.process.stdin, req.prompt);
    assert.equal(planned.process.env.JS_AGENT_RUNTIME_API_KEY, undefined);
    assert.deepEqual(planned.credential, { ref: 'SELECTED_PI_KEY', envVar: 'JS_AGENT_RUNTIME_API_KEY' });
    assert.equal(planned.process.env.HOME, planned.stateDir);
    assert.equal(planned.process.env.PI_OFFLINE, '1');
    assert.equal(planned.process.env.PI_SKIP_VERSION_CHECK, '1');
    assert.equal(planned.process.env.PI_CODING_AGENT_DIR, path.join(planned.stateDir, 'pi-agent'));
    const modelsFile = planned.files.find(f => f.path.endsWith('models.json'));
    const settingsFile = planned.files.find(f => f.path.endsWith('settings.json'));
    const guardFile = planned.files.find(f => f.path.endsWith('guard.mjs'));
    assert.ok(modelsFile && settingsFile && guardFile);
    assert.equal(modelsFile.mode, 0o600);
    const models = JSON.parse(modelsFile.content);
    assert.equal(models.providers.js_agent_runtime.api, expectedApi);
    assert.equal(models.providers.js_agent_runtime.baseUrl, expectedBase);
    assert.equal(models.providers.js_agent_runtime.apiKey, '$JS_AGENT_RUNTIME_API_KEY');
    assert.equal(models.providers.js_agent_runtime.models[0].id, 'test-model');
    assert.equal(models.providers.js_agent_runtime.models[0].reasoning, true);
    const settings = JSON.parse(settingsFile.content);
    assert.equal(settings.defaultProjectTrust, 'never');
    assert.equal(settings.cacheWarming, 'off');
    assert.equal(settings.retry.enabled, false);
    assert.ok(planned.process.args.includes('--no-session'));
    assert.ok(planned.process.args.includes('--no-extensions'));
    assert.ok(planned.process.args.includes('--extension'));
    assert.ok(planned.process.args.includes('--no-mcp'));
    assert.ok(planned.process.args.includes('--no-skills'));
    assert.ok(planned.process.args.includes('--no-prompt-templates'));
    assert.ok(planned.process.args.includes('--no-themes'));
    assert.ok(planned.process.args.includes('--no-context-files'));
    assert.ok(planned.process.args.includes('--no-approve'));
    assert.ok(planned.process.args.includes('--offline'));
    assert.equal(planned.process.args[planned.process.args.indexOf('--provider') + 1], 'js_agent_runtime');
    assert.equal(planned.process.args[planned.process.args.indexOf('--model') + 1], 'test-model');
    assert.equal(planned.process.args[planned.process.args.indexOf('--thinking') + 1], 'high');
    assert.equal(planned.process.args.includes(req.prompt), false);
  }
});

test('Pi permissions, reasoning effort mapping, pi-config and strict validation', async () => {
  const ro = plan(apiRequest('read-only', { backend: { reasoningEffort: 'none' } }));
  assert.equal(ro.process.args[ro.process.args.indexOf('--tools') + 1], 'read,grep,find,ls');
  assert.equal(ro.process.args.includes('--extension'), false);
  assert.equal(ro.files.some(f => f.path.endsWith('guard.mjs')), false);
  assert.equal(ro.process.args[ro.process.args.indexOf('--thinking') + 1], 'off');
  const roModels = JSON.parse(ro.files.find(f => f.path.endsWith('models.json')).content);
  assert.equal(roModels.providers.js_agent_runtime.models[0].reasoning, undefined);

  const ww = plan(apiRequest('workspace-write'));
  const wwGuard = ww.files.find(f => f.path.endsWith('guard.mjs'));
  assert.deepEqual(ww.adapter, { id: 'pi', version: '2' });
  assert.ok(wwGuard.content.includes('"confineFileWrites":true'));
  assert.ok(wwGuard.content.includes('createWriteToolDefinition'));
  assert.ok(wwGuard.content.includes('createEditToolDefinition'));
  assert.ok(wwGuard.content.includes('fs.lstatSync'));
  assert.equal(wwGuard.content.includes('pi.on("tool_call"'), false);

  const bp = plan(apiRequest('bypass'));
  const bpGuard = bp.files.find(f => f.path.endsWith('guard.mjs'));
  assert.ok(bpGuard.content.includes('"confineFileWrites":false'));

  const native = plan(configRequest('workspace-write'));
  assert.equal(native.credential, undefined);
  assert.equal(native.process.env.PI_CODING_AGENT_DIR, path.resolve('/tmp/pi-native-agent-dir'));
  assert.equal(native.process.args[native.process.args.indexOf('--agent-dir') + 1], path.resolve('/tmp/pi-native-agent-dir'));
  assert.equal(native.process.args[native.process.args.indexOf('--provider') + 1], 'anthropic');
  assert.equal(native.process.args[native.process.args.indexOf('--model') + 1], 'claude-sonnet-4-5');
  assert.equal(native.files.some(f => f.path.endsWith('models.json')), false);
  assert.equal(native.files.some(f => f.path.endsWith('settings.json')), false);
  assert.equal(native.files.length, 1);

  const nativeNoProvider = plan(configRequest('read-only', { backend: { provider: undefined, model: 'openai-codex/gpt-5.4' } }));
  assert.equal(nativeNoProvider.process.args.includes('--provider'), false);
  assert.equal(nativeNoProvider.process.args[nativeNoProvider.process.args.indexOf('--model') + 1], 'openai-codex/gpt-5.4');
  assert.equal(nativeNoProvider.files.length, 0);

  const configured = plan(configRequest('read-only', { backend: { provider: undefined, model: 'configured' } }));
  assert.equal(configured.process.args.includes('--provider'), false);
  assert.equal(configured.process.args.includes('--model'), false);
  assert.equal(configured.credential, undefined);

  // Rejections
  assert.throws(() => plan(apiRequest('workspace-write', { harness: { contextMode: 'project' } })), /project context/);
  assert.throws(() => plan(apiRequest('workspace-write', { backend: { reasoningEffort: 'ultra' } })), /xhigh or max/);
  assert.throws(() => plan(configRequest('workspace-write', { backend: { reasoningEffort: 'ultra' } })), /xhigh or max/);
  assert.throws(() => plan(apiRequest('workspace-write', { backend: { model: 'configured' } })), /configured/);
  assert.throws(() => plan(configRequest('workspace-write', { backend: { model: 'configured', provider: 'anthropic' } })), /provider cannot be combined/);
  assert.throws(() => plan(configRequest('workspace-write', { backend: { piAgentDir: 'relative/path' } })), /absolute/);
  assert.throws(() => plan(configRequest('workspace-write', { backend: { piAgentDir: path.resolve('/tmp/pi-workspace/sub') } })), /overlap/);
  assert.throws(() => plan(apiRequest('workspace-write', { backend: { protocol: 'unknown' } })), /protocol/);
  assert.throws(() => plan(apiRequest('workspace-write', { backend: { auth: 'chatgpt', model: 'm' } })), /api-key or pi-config/);
  assert.throws(() => operationalEnvironment({ PI_CODING_AGENT_DIR: '/tmp/other' }), /Protected/);
  assert.throws(() => operationalEnvironment({ PI_OFFLINE: '0' }), /Protected/);

  // Example configs stay valid and plannable.
  for (const example of ['examples/pi-api.json', 'examples/pi-config.json']) {
    const raw = JSON.parse(await readFile(path.resolve(example), 'utf8'));
    assert.ok(plan(raw).planHash);
  }
});

test('Pi JSON parser aggregates usage, requires settled stop completion, and rejects errors/truncation', () => {
  const ws = path.resolve('/tmp/pi-workspace');
  const session = { type: 'session', version: 3, id: 'sess-pi-1', timestamp: '2026-12-14T00:00:00.000Z', cwd: ws };
  const turn1End = {
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'a.txt' } }],
      stopReason: 'toolUse',
      responseModel: 'real-model-2026',
      usage: { input: 80, output: 15, cacheRead: 20, cacheWrite: 5, reasoning: 4, totalTokens: 120, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    },
  };
  const toolStart = { type: 'tool_execution_start', toolCallId: 'c1', toolName: 'read', args: { path: 'a.txt' } };
  const toolEnd = { type: 'tool_execution_end', toolCallId: 'c1', toolName: 'read', result: { content: [{ type: 'text', text: 'ok' }] }, isError: false };
  const delta1 = { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Hel' } };
  const delta2 = { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'lo!' } };
  const turn2End = {
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'Hello!' }],
      stopReason: 'stop',
      responseModel: 'real-model-2026',
      usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 2, totalTokens: 110, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    },
  };
  const agentEnd = { type: 'agent_end', messages: [], willRetry: false };
  const settled = { type: 'agent_settled', aborted: false };

  const ok = parse([session, turn1End, toolStart, toolEnd, delta1, delta2, turn2End, agentEnd, settled]);
  assert.equal(ok.completed, true);
  assert.equal(ok.failed, false);
  assert.equal(ok.text, 'Hello!');
  assert.equal(ok.sessionId, 'sess-pi-1');
  assert.equal(ok.responseModel, 'real-model-2026');
  assert.equal(ok.cost, null);
  assert.deepEqual(ok.usage, {
    inputTokens: 205,
    outputTokens: 25,
    totalTokens: 230,
    cachedInputTokens: 20,
    reasoningTokens: 6,
  });
  assert.ok(ok.events.some(e => e.type === 'tool'));
  assert.ok(ok.events.some(e => e.type === 'message' && e.data.delta === 'Hel'));

  // Missing session header or wrong workspace
  assert.match(parse([turn2End, agentEnd, settled]).error, /session header/);
  assert.match(parse([{ ...session, cwd: path.resolve('/tmp/other') }, turn2End, agentEnd, settled]).error, /workspace/);
  // Missing settlement or trailing events after settlement
  assert.match(parse([session, turn2End, agentEnd]).error, /settled/);
  assert.match(parse([session, turn2End, { ...agentEnd, willRetry: true }, settled]).error, /settled/);
  assert.match(parse([session, turn2End, agentEnd, settled, delta1]).error, /after agent_settled/);
  assert.match(parse([session, turn2End, agentEnd, { type: 'agent_settled', aborted: true }]).error, /aborted/);
  // Non-stop assistant stopReason fails even when agent_settled arrives
  assert.equal(parse([session, { type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: '401 invalid key', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } } }, agentEnd, settled]).error, '401 invalid key');
  assert.match(parse([session, { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'partial' }], stopReason: 'length', usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 } } }, agentEnd, settled]).error, /truncated/);
  assert.match(parse([session, turn1End, agentEnd, settled]).error, /stopReason: toolUse/);
  // Zero output placeholder stays unknown when visible output occurred
  const zeroUsage = parse([session, { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Hello!' }], stopReason: 'stop', usage: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 10 } } }, agentEnd, settled]);
  assert.equal(zeroUsage.completed, true);
  assert.equal(zeroUsage.usage, null);
  // Nested tool usage leaves aggregate usage unknown rather than undercounting
  const nestedUsage = parse([session, turn1End, { type: 'message_end', message: { role: 'toolResult', usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 10 } } }, turn2End, agentEnd, settled]);
  assert.equal(nestedUsage.completed, true);
  assert.equal(nestedUsage.usage, null);
});

test('Pi fake CLI verifies api-key preflight isolation, redaction, and error handling', { skip: fakeCliSkip }, async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'js-agent-runtime-pi-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  await mkdir(workspace);
  const tracePath = path.join(root, 'trace.jsonl');
  const secret = 'pi-secret-api-key-987654';
  const executable = path.join(root, 'fake-pi.mjs');
  await writeFile(executable, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
const phase = args.includes('--version') ? 'version' : args.includes('auth') ? 'login' : 'execute';
appendFileSync(process.env.FAKE_TRACE, JSON.stringify({
  phase, args, cwd: process.cwd(), home: process.env.HOME,
  agentDir: process.env.PI_CODING_AGENT_DIR, offline: process.env.PI_OFFLINE,
  hasKey: Boolean(process.env.JS_AGENT_RUNTIME_API_KEY),
}) + '\\n');
if (phase === 'version') { console.log('1.10.0'); process.exit(0); }
if (phase === 'login') {
  const status = process.env.FAKE_LOGIN_STATUS || 'ready';
  const provider = process.env.FAKE_LOGIN_PROVIDER || 'anthropic';
  console.log(JSON.stringify({ status, provider, authType: 'oauth', secretNote: 'private-token-do-not-expose' }));
  process.exit(status === 'ready' ? 0 : 1);
}
let stdin = '';
for await (const chunk of process.stdin) stdin += chunk;
const emit = x => console.log(JSON.stringify(x));
emit({ type: 'session', version: 3, id: 'fake-pi-sess', timestamp: new Date().toISOString(), cwd: process.cwd() });
if (process.env.FAKE_FAIL_JSON === '1') {
  emit({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'upstream failed with ' + (process.env.JS_AGENT_RUNTIME_API_KEY || ''), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } } });
  emit({ type: 'agent_end', messages: [], willRetry: false });
  emit({ type: 'agent_settled', aborted: false });
  process.exit(0);
}
emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'echo:' + stdin + ':' + (process.env.JS_AGENT_RUNTIME_API_KEY || 'no-key') }], stopReason: 'stop', responseModel: 'upstream-pi-model', usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 0, totalTokens: 17 } } });
emit({ type: 'agent_end', messages: [], willRetry: false });
emit({ type: 'agent_settled', aborted: false });
`, { mode: 0o700 });

  const req = apiRequest('workspace-write');
  req.workspace = workspace;
  req.target.harness.executable = executable;
  req.prompt = 'hello pi';
  const runDir = path.join(root, 'logs');
  const events = [];
  const res = await run(plan(req), {
    resolveCredential: () => secret,
    runDir,
    env: { FAKE_TRACE: tracePath },
    onEvent: e => events.push(e),
  });
  assert.equal(res.status, 'completed', res.error ?? '');
  assert.equal(res.sessionId, 'fake-pi-sess');
  assert.equal(res.responseModel, 'upstream-pi-model');
  assert.equal(res.cost, null);
  assert.deepEqual(res.usage, { inputTokens: 12, outputTokens: 5, totalTokens: 17, cachedInputTokens: 2, reasoningTokens: null });
  assert.match(res.text, /\[REDACTED\]/);
  const records = (await Promise.all((await readdir(runDir)).map(f => readFile(path.join(runDir, f), 'utf8')))).join('\n');
  assert.equal((JSON.stringify({ res, events }) + records).includes(secret), false);
  const trace = (await readFile(tracePath, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(trace.map(x => x.phase), ['version', 'execute']);
  assert.equal(trace[0].hasKey, false);
  assert.equal(trace[0].offline, '1');
  assert.equal(trace[1].hasKey, true);

  // Exit 0 with stopReason: "error" still fails and redacts secrets.
  const failed = await run(plan(req), { resolveCredential: () => secret, env: { FAKE_TRACE: tracePath, FAKE_FAIL_JSON: '1' } });
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /\[REDACTED\]/);
  assert.equal(failed.error.includes(secret), false);

  // pi-config probe and preflight checks
  const nativeDir = path.join(root, 'native-pi');
  await mkdir(nativeDir);
  const authReq = configRequest('read-only', { backend: { piAgentDir: nativeDir } });
  authReq.workspace = workspace;
  authReq.target.harness.executable = executable;
  const authPlan = plan(authReq);

  const probeOk = await probe(authPlan, { checkExecutable: true, checkLogin: true, env: { FAKE_TRACE: tracePath } });
  assert.equal(probeOk.ok, true, JSON.stringify(probeOk));
  assert.equal(probeOk.checks.find(c => c.name === 'login').status, 'passed');
  assert.equal(JSON.stringify(probeOk).includes('private-token-do-not-expose'), false);

  const probeBad = await probe(authPlan, { checkLogin: true, env: { FAKE_TRACE: tracePath, FAKE_LOGIN_STATUS: 'not_ready' } });
  assert.equal(probeBad.ok, false);
  assert.equal(probeBad.checks.find(c => c.name === 'login').status, 'failed');

  const probeWrongProvider = await probe(authPlan, { checkLogin: true, env: { FAKE_TRACE: tracePath, FAKE_LOGIN_PROVIDER: 'openai' } });
  assert.equal(probeWrongProvider.ok, false);

  const runAuthDenied = await run(authPlan, { env: { FAKE_TRACE: tracePath, FAKE_LOGIN_STATUS: 'not_ready' }, resolveCredential: () => { throw new Error('must not resolve api key'); } });
  assert.equal(runAuthDenied.status, 'failed');
  assert.match(runAuthDenied.error, /did not confirm provider authentication/);

  const runAuthOk = await run(authPlan, { env: { FAKE_TRACE: tracePath }, resolveCredential: () => { throw new Error('must not resolve api key'); } });
  assert.equal(runAuthOk.status, 'completed', runAuthOk.error ?? '');

  // pi-config with model: "configured" skips login probe and executes without --model/--provider
  const configuredReq = configRequest('read-only', { backend: { provider: undefined, model: 'configured', piAgentDir: nativeDir } });
  configuredReq.workspace = workspace;
  configuredReq.target.harness.executable = executable;
  const configuredPlan = plan(configuredReq);
  const configuredProbe = await probe(configuredPlan, { checkExecutable: true, checkLogin: true, env: { FAKE_TRACE: tracePath } });
  assert.equal(configuredProbe.ok, true, JSON.stringify(configuredProbe));
  assert.equal(configuredProbe.checks.find(c => c.name === 'login').status, 'skipped');
  const configuredRun = await run(configuredPlan, { env: { FAKE_TRACE: tracePath }, resolveCredential: () => { throw new Error('must not resolve api key'); } });
  assert.equal(configuredRun.status, 'completed', configuredRun.error ?? '');
  assert.equal(configuredRun.responseModel, 'upstream-pi-model');

  // Symlinked piAgentDir overlapping workspace must fail closed during run()
  const linkedAuth = path.join(root, 'auth-link');
  await symlink(workspace, linkedAuth);
  const overlapReq = configRequest('read-only', { backend: { piAgentDir: linkedAuth } });
  overlapReq.workspace = workspace;
  overlapReq.target.harness.executable = executable;
  const overlapRes = await run(plan(overlapReq), { env: { FAKE_TRACE: tracePath } });
  assert.equal(overlapRes.status, 'failed');
  assert.match(overlapRes.error, /overlaps/);
});
