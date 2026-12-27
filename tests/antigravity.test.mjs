import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { plan, probe, run } from '../dist/index.js';
import { operationalEnvironment } from '../dist/run.js';
import { createAntigravityParser } from '../dist/antigravity-parser.js';
const fakeCliSkip = process.platform === 'win32' && 'fake CLIs are shebang scripts; Windows cannot start them without a shell';

function request(permission = 'workspace-write', auth = 'gemini-api-key', extra = {}) {
  return {
    runId: 'antigravity-test', workspace: path.resolve('/tmp/antigravity-workspace'), prompt: 'Fix it\nwithout interactive input', timeoutMs: 10_000,
    target: {
      name: 'antigravity', harness: { adapter: 'antigravity', executable: 'agy', permission, ...extra.harness },
      backend: auth === 'agy-login'
        ? { auth, model: 'gemini-3.1-pro-high', ...extra.backend }
        : { auth, model: 'gemini-3.1-pro-high', apiKeyEnv: 'SELECTED_KEY', baseURL: 'https://gemini.example/v1/', reasoningEffort: 'high', ...extra.backend },
    },
  };
}
const usage = { input_tokens: 10415, output_tokens: 657, thinking_tokens: 616, cache_read_tokens: 8113, total_tokens: 11072 };
function event(name, body, conversation = 'conv-1') {
  return { event: name, conversation_id: conversation, [name === 'step_update' ? 'step_update' : name]: body };
}
function parse(events, input = request()) {
  const parser = createAntigravityParser({ ...input, workspace: path.resolve(input.workspace) });
  const emitted = events.flatMap(item => parser.push(item));
  return { ...parser.finish(), events: emitted };
}

test('Antigravity plan keeps the prompt, session settings and credential reference', () => {
  const input = request(), planned = plan(input), config = JSON.parse(planned.files[0].content);
  assert.deepEqual(plan(input), planned);
  assert.equal(planned.process.stdin, input.prompt);
  assert.equal(planned.process.cwd, input.workspace);
  assert.equal(planned.process.env.HOME, os.homedir());
  assert.equal(planned.process.env.GOOGLE_GEMINI_BASE_URL, 'https://gemini.example/v1');
  assert.equal(planned.process.env.GEMINI_API_KEY, undefined);
  assert.equal(planned.process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, undefined);
  assert.deepEqual(planned.credential, { ref: 'SELECTED_KEY', envVar: 'GEMINI_API_KEY' });
  assert.equal(JSON.stringify(planned).includes('SELECTED_KEY_VALUE'), false);
  const printAt = planned.process.args.indexOf('--print');
  assert.equal(printAt, planned.process.args.length - 2);
  assert.equal(planned.process.args.at(-1), input.prompt);
  assert.ok(planned.process.args.indexOf('--sandbox') < printAt);
  assert.deepEqual(planned.process.args.slice(planned.process.args.indexOf('--mode'), planned.process.args.indexOf('--mode') + 2), ['--mode', 'accept-edits']);
  assert.equal(planned.process.args[planned.process.args.indexOf('--effort') + 1], 'high');
  assert.equal(planned.process.args[planned.process.args.indexOf('--print-timeout') + 1], '10s');
  assert.equal(config.modelProvider, 'gemini');
  assert.equal(config.agentMode, 'accept-edits');
  assert.ok(config.permissions.allow.includes(`write_file(${input.workspace})`));
  assert.ok(config.permissions.deny.includes(`write_file(${planned.stateDir})`));
  assert.ok(config.permissions.deny.includes('mcp(*)'));
  assert.equal(planned.files[0].mode, 0o600);
});

test('Antigravity permissions and authentication stay explicit', () => {
  const readOnly = JSON.parse(plan(request('read-only', 'agy-login')).files[0].content);
  assert.equal(readOnly.modelProvider, undefined);
  assert.equal(readOnly.agentMode, 'plan');
  assert.ok(readOnly.permissions.deny.includes('write_file(*)'));
  assert.ok(readOnly.permissions.deny.includes('command(*)'));
  assert.equal(plan(request('read-only', 'agy-login')).credential, undefined);
  const bypass = plan(request('bypass'));
  assert.ok(bypass.process.args.includes('--dangerously-skip-permissions'));
  assert.equal(bypass.process.args.includes('--sandbox'), false);
  assert.equal(JSON.parse(bypass.files[0].content).permissions, undefined);
  assert.equal(JSON.parse(bypass.files[0].content).toolPermission, 'always-proceed');
  for (const overrides of [{ harness: { contextMode: 'project' } }, { backend: { auth: 'api-key', model: 'gemini-3.1-pro-high', provider: 'google', protocol: 'chat-completions', baseURL: 'https://gemini.example', apiKeyEnv: 'SELECTED_KEY' } }]) {
    assert.throws(() => plan(request('workspace-write', 'gemini-api-key', overrides)));
  }
  assert.throws(() => plan(request('workspace-write', 'agy-login', { backend: { reasoningEffort: 'ultra' } })), /xhigh or max/);
  assert.throws(() => plan(request('workspace-write', 'agy-login', { backend: { model: 'configured' } })), /configured/);
  assert.throws(() => plan({ ...request(), prompt: 'x'.repeat(100_001) }), /100000 bytes/);
  assert.throws(() => plan({ ...request(), workspace: '/tmp/antigravity(workspace)' }), /permission rules/);
  assert.throws(() => operationalEnvironment({ GOOGLE_GEMINI_BASE_URL: 'https://evil.example' }), /Protected/);
  assert.throws(() => operationalEnvironment({ AGY_ADC_AUTH: 'true' }), /Protected/);
  assert.throws(() => operationalEnvironment({ AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'false' }), /Protected/);
});

test('Antigravity stream-json uses the terminal response and reported usage', () => {
  const init = event('init', { cwd: path.resolve('/tmp/antigravity-workspace'), tools: ['read_file'], permission_mode: 'always-proceed', model: 'gemini-3.1-pro-high' });
  const delta = event('step_update', { conversation_id: 'conv-1', step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Hel' });
  const done = event('step_update', { conversation_id: 'conv-1', step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: 'lo' });
  const tool = event('step_update', { conversation_id: 'conv-1', step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'echo hi' }, output: 'hi\n' } });
  const success = event('result', { conversation_id: 'conv-1', status: 'SUCCESS', response: 'Hello\n', duration_seconds: 1, num_turns: 1, usage });
  const parsed = parse([init, tool, delta, done, success]);
  assert.equal(parsed.completed, true);
  assert.equal(parsed.failed, false);
  assert.equal(parsed.text, 'Hello\n');
  assert.equal(parsed.sessionId, 'conv-1');
  assert.equal(parsed.responseModel, 'gemini-3.1-pro-high');
  assert.equal(parsed.cost, null);
  assert.deepEqual(parsed.usage, { inputTokens: 10415, outputTokens: 657, totalTokens: 11072, cachedInputTokens: 8113, reasoningTokens: 616 });
  assert.ok(parsed.events.some(item => item.type === 'tool'));
  assert.equal(parse([init, success, delta]).failed, true);
  assert.equal(parse([init, { ...success, result: { ...success.result, status: 'ERROR', response: '', error: 'authentication required' } }]).error, 'authentication required');
  assert.match(parse([init]).error, /successful result/);
  const other = path.resolve('/tmp/somewhere-else');
  assert.match(parse([event('init', { cwd: other, model: 'gemini-3.1-pro-high' }), success]).error, /workspace/);
});

test('Antigravity probe does not invent a login verdict', async () => {
  const login = await probe(plan(request('workspace-write', 'agy-login')), { checkLogin: true });
  assert.equal(login.ok, true);
  assert.equal(login.checks.find(check => check.name === 'login').status, 'skipped');
  const api = await probe(plan(request()), { checkLogin: true });
  assert.equal(api.checks.find(check => check.name === 'login').status, 'skipped');
  assert.match(api.checks.find(check => check.name === 'login').message, /API credentials/);
});

test('Antigravity fake CLI returns the print prompt and injected key', { skip: fakeCliSkip }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'js-agent-runtime-agy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  await mkdir(workspace);
  const executable = path.join(root, 'agy.mjs');
  await writeFile(executable, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('1.5.18'); process.exit(0); }
let stdin = '';
for await (const chunk of process.stdin) stdin += chunk;
const prompt = args[args.indexOf('--print') + 1];
const settings = JSON.parse(await import('node:fs/promises').then(fs => fs.readFile(args[args.indexOf('--settings') + 1], 'utf8')));
if (prompt !== stdin || settings.modelProvider !== 'gemini' || !process.env.GEMINI_API_KEY) process.exit(2);
const conversation = 'conv-live';
const send = value => console.log(JSON.stringify(value));
send({ event: 'init', conversation_id: conversation, init: { cwd: process.cwd(), tools: [], permission_mode: 'request-review', model: 'gemini-3.1-pro-high' } });
send({ event: 'result', conversation_id: conversation, result: { conversation_id: conversation, status: 'SUCCESS', response: prompt, duration_seconds: 0, num_turns: 1, usage: { input_tokens: 3, output_tokens: 2, thinking_tokens: 0, cache_read_tokens: 1, total_tokens: 5 } } });
`, { mode: 0o700 });
  const input = request();
  input.workspace = workspace;
  input.target.harness.executable = executable;
  input.prompt = 'reply with the prompt';
  const result = await run(plan(input), { resolveCredential: () => 'test-gemini-key' });
  assert.equal(result.status, 'completed', result.error ?? '');
  assert.equal(result.text, input.prompt);
  assert.equal(result.sessionId, 'conv-live');
  assert.equal(result.responseModel, 'gemini-3.1-pro-high');
  assert.deepEqual(result.usage, { inputTokens: 3, outputTokens: 2, totalTokens: 5, cachedInputTokens: 1, reasoningTokens: 0 });
  assert.equal(result.cost, null);
});
