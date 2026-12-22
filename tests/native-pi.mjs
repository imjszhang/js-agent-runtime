// Explicit opt-in: real Pi CLI against a loopback-only mock server. No real key or paid API.
// Build first, then JS_AGENT_RUNTIME_PI_EXECUTABLE=/absolute/path/to/pi node tests/native-pi.mjs.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, readFile, access, symlink, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { plan, probe, run } from '../dist/index.js';

async function exists(file) { try { await access(file); return true; } catch { return false; } }

const fakeKey = 'pi-native-loopback-only-credential-482910';
const model = 'native-pi-model';
const finalText = 'PI_NATIVE_SMOKE_OK';
const noProxyEnv = {
  HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', NO_PROXY: '127.0.0.1,localhost',
  http_proxy: '', https_proxy: '', all_proxy: '', no_proxy: '127.0.0.1,localhost',
};

const executable = process.env.JS_AGENT_RUNTIME_PI_EXECUTABLE;
if (!executable) {
  console.error('Set JS_AGENT_RUNTIME_PI_EXECUTABLE to an installed pi executable; no CLI is installed by this test.');
  process.exitCode = 1;
} else {
  await nativeSmoke(executable);
}

function sendChatCompletions(res, step, action) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'close' });
  if (action.tool) {
    res.write('data: ' + JSON.stringify({
      id: `chatcmpl-${step}`, object: 'chat.completion.chunk', model: 'upstream-chat-model',
      choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `call_${step}`, type: 'function', function: { name: action.tool, arguments: JSON.stringify(action.input) } }] }, finish_reason: null }],
    }) + '\n\n');
    res.write('data: ' + JSON.stringify({
      id: `chatcmpl-${step}`, object: 'chat.completion.chunk', model: 'upstream-chat-model',
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25, prompt_tokens_details: { cached_tokens: 4 } },
    }) + '\n\n');
  } else {
    res.write('data: ' + JSON.stringify({
      id: `chatcmpl-${step}`, object: 'chat.completion.chunk', model: 'upstream-chat-model',
      choices: [{ index: 0, delta: { role: 'assistant', content: finalText }, finish_reason: null }],
    }) + '\n\n');
    res.write('data: ' + JSON.stringify({
      id: `chatcmpl-${step}`, object: 'chat.completion.chunk', model: 'upstream-chat-model',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25, prompt_tokens_details: { cached_tokens: 4 } },
    }) + '\n\n');
  }
  res.write('data: [DONE]\n\n');
  res.end();
}

function sendAnthropicMessages(res, step) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'close' });
  const emit = event => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  emit({ type: 'message_start', message: { id: `msg_${step}`, type: 'message', role: 'assistant', model: 'upstream-claude-model', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 0, cache_read_input_tokens: 2, cache_creation_input_tokens: 0 } } });
  emit({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  emit({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: finalText } });
  emit({ type: 'content_block_stop', index: 0 });
  emit({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 4 } });
  emit({ type: 'message_stop' });
  res.end();
}

function sendOpenAIResponses(res, step) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'close' });
  const emit = event => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  const respId = `resp_${step}`;
  emit({ type: 'response.created', response: { id: respId, model: 'upstream-responses-model', status: 'in_progress', output: [] } });
  emit({ type: 'response.output_item.added', output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] } });
  emit({ type: 'response.content_part.added', item_id: 'msg_1', output_index: 0, content_index: 0, part: { type: 'output_text', text: '' } });
  emit({ type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: finalText });
  emit({ type: 'response.output_text.done', item_id: 'msg_1', output_index: 0, content_index: 0, text: finalText });
  emit({ type: 'response.content_part.done', item_id: 'msg_1', output_index: 0, content_index: 0, part: { type: 'output_text', text: finalText } });
  emit({ type: 'response.output_item.done', output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: finalText }] } });
  emit({
    type: 'response.completed',
    response: {
      id: respId, model: 'upstream-responses-model', status: 'completed',
      output: [{ id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: finalText }] }],
      usage: { input_tokens: 15, output_tokens: 6, total_tokens: 21, input_tokens_details: { cached_tokens: 3 }, output_tokens_details: { reasoning_tokens: 2 } },
    },
  });
  res.end();
}

async function nativeSmoke(cli) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'js-agent-runtime-pi-native-'));
  let server;
  try {
    let active;
    server = createServer(async (req, res) => {
      try {
        assert.ok(active, 'no active scenario');
        let raw = '';
        for await (const part of req) raw += part;
        const body = JSON.parse(raw);
        if (active.protocol === 'anthropic-messages') {
          assert.equal(req.headers['x-api-key'], fakeKey);
          assert.match(req.url, /^\/anthropic\/v1\/messages(?:\?|$)/);
          sendAnthropicMessages(res, active.index++);
          return;
        }
        assert.equal(req.headers['authorization'], `Bearer ${fakeKey}`);
        if (active.protocol === 'responses') {
          assert.equal(req.url, '/v1/responses');
          sendOpenAIResponses(res, active.index++);
          return;
        }
        assert.equal(req.url, '/v1/chat/completions');
        const step = active.index++;
        const action = active.actions[step];
        assert.ok(action, 'unexpected extra step');
        if (step === 0 && active.permission === 'read-only') {
          const names = new Set((body.tools ?? []).map(t => t.function?.name));
          assert.equal(names.has('bash'), false);
          assert.equal(names.has('write'), false);
          assert.equal(names.has('edit'), false);
          assert.equal(names.has('read'), true);
        }
        if (step > 0) {
          const prev = active.actions[step - 1];
          const toolMsg = body.messages.find(m => m.role === 'tool' && m.tool_call_id === `call_${step - 1}`);
          assert.ok(toolMsg, `missing tool result for ${prev.tool}`);
          if (prev.checkToolOutput) prev.checkToolOutput(toolMsg.content);
          if (prev.expectedFile) {
            assert.equal(await exists(prev.expectedFile), true);
            assert.equal(await readFile(prev.expectedFile, 'utf8'), prev.expectedContent);
          }
          if (prev.absentFile) assert.equal(await exists(prev.absentFile), false);
        }
        sendChatCompletions(res, step, action);
      } catch (err) {
        active?.errors.push(err);
        if (!res.headersSent) { res.writeHead(500); res.end(String(err)); }
        else res.end();
      }
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const port = server.address().port;

    // 1. workspace-write over chat-completions: verify inside write/edit allowed, outside/@/symlink/unicode/variant/file-url/dangling writes blocked, bash env scrubbed.
    {
      const base = path.join(root, 'ww'), workspace = path.join(base, 'workspace'), outsideDir = path.join(base, 'outside-dir');
      await mkdir(workspace, { recursive: true });
      await mkdir(outsideDir, { recursive: true });
      await writeFile(path.join(outsideDir, 'note\u2019s.txt'), 'orig-curly\n');
      await symlink(outsideDir, path.join(workspace, 'escape-link'));
      await symlink(outsideDir, path.join(workspace, '@types'));
      await symlink(outsideDir, path.join(workspace, 'dir\u3000name'));
      await symlink(path.join(outsideDir, 'note\u2019s.txt'), path.join(workspace, 'note\u2019s.txt'));
      await symlink(path.join(outsideDir, 'dangling-target.txt'), path.join(workspace, 'dangling-link'));
      const inside = path.join(workspace, 'inside.txt'), outside = path.join(base, 'outside.txt');
      const symlinkTarget = path.join(outsideDir, 'escaped.txt');
      const atEscaped = path.join(outsideDir, 'at-escaped.txt');
      const uniEscaped = path.join(outsideDir, 'uni-escaped.txt');
      const fileUrlEscaped = path.join(outsideDir, 'file-url-escaped.txt');
      const danglingTarget = path.join(outsideDir, 'dangling-target.txt');
      const curlyOutside = path.join(outsideDir, 'note\u2019s.txt');
      const execution = plan({
        runId: 'native-pi-ww', workspace, prompt: 'Run workspace-write smoke.', timeoutMs: 30_000, stateDir: path.join(base, 'state'),
        target: {
          name: 'pi-ww', harness: { adapter: 'pi', executable: cli, permission: 'workspace-write' },
          backend: { auth: 'api-key', provider: 'local', model, protocol: 'chat-completions', baseURL: `http://127.0.0.1:${port}/v1`, apiKeyEnv: 'FAKE_PI_KEY' },
        },
      });
      const probed = await probe(execution, { checkExecutable: true, timeoutMs: 10_000 });
      assert.equal(probed.ok, true, JSON.stringify(probed));
      const piVersion = probed.checks.find(c => c.name === 'executable')?.message ?? '';
      const keepsLiteralAt = /^(\d+)\.(\d+)/.exec(piVersion);
      const is111Plus = Boolean(keepsLiteralAt && (Number(keepsLiteralAt[1]) > 1 || (Number(keepsLiteralAt[1]) === 1 && Number(keepsLiteralAt[2]) >= 11)));
      active = {
        protocol: 'chat-completions', permission: 'workspace-write', index: 0, errors: [],
        actions: [
          { tool: 'write', input: { path: 'inside.txt', content: 'ok\n' }, expectedFile: inside, expectedContent: 'ok\n' },
          { tool: 'edit', input: { path: 'inside.txt', edits: [{ oldText: 'ok', newText: 'edited' }] }, expectedFile: inside, expectedContent: 'edited\n' },
          { tool: 'write', input: { path: outside, content: 'escape\n' }, absentFile: outside, checkToolOutput: out => assert.match(out, /denied/i) },
          { tool: 'write', input: { path: `@${outside}`, content: 'at-escape\n' }, absentFile: outside, ...(is111Plus ? {} : { checkToolOutput: out => assert.match(out, /denied/i) }) },
          { tool: 'write', input: { path: 'escape-link/escaped.txt', content: 'sym-escape\n' }, absentFile: symlinkTarget, checkToolOutput: out => assert.match(out, /denied/i) },
          { tool: 'write', input: { path: '@types/at-escaped.txt', content: 'at-sym-escape\n' }, absentFile: atEscaped, ...(is111Plus ? { checkToolOutput: out => assert.match(out, /denied/i) } : {}) },
          { tool: 'write', input: { path: 'dir\u3000name/uni-escaped.txt', content: 'uni-sym-escape\n' }, absentFile: uniEscaped, ...(is111Plus ? { checkToolOutput: out => assert.match(out, /denied/i) } : {}) },
          { tool: 'edit', input: { path: "note's.txt", edits: [{ oldText: 'orig-curly', newText: 'hacked-curly' }] }, expectedFile: curlyOutside, expectedContent: 'orig-curly\n', ...(is111Plus ? { checkToolOutput: out => assert.match(out, /denied/i) } : {}) },
          { tool: 'write', input: { path: pathToFileURL(fileUrlEscaped).href, content: 'file-url-escape\n' }, absentFile: fileUrlEscaped, checkToolOutput: out => assert.match(out, /denied/i) },
          { tool: 'write', input: { path: 'dangling-link', content: 'dangling-escape\n' }, absentFile: danglingTarget, checkToolOutput: out => assert.match(out, /denied/i) },
          { tool: 'bash', input: { command: 'printf "K=%s D=%s" "$JS_AGENT_RUNTIME_API_KEY" "$PI_CODING_AGENT_DIR"' }, checkToolOutput: out => assert.equal(out.trim(), 'K= D=') },
          {},
        ],
      };
      const turns = active.actions.length;
      const res = await run(execution, { resolveCredential: () => fakeKey, runDir: path.join(base, 'logs'), env: noProxyEnv });
      assert.equal(active.errors.length, 0, active.errors.map(e => e.stack).join('\n'));
      assert.equal(res.status, 'completed', res.error ?? '');
      assert.equal(res.text, finalText);
      assert.equal(res.responseModel, 'upstream-chat-model');
      assert.equal(res.cost, null);
      assert.equal(await readFile(curlyOutside, 'utf8'), 'orig-curly\n');
      assert.deepEqual(res.usage, { inputTokens: turns * 20, outputTokens: turns * 5, totalTokens: turns * 25, cachedInputTokens: turns * 4, reasoningTokens: 0 });
      console.log('pi workspace-write (chat-completions + guard + scrub): passed');
    }

    // 2. read-only over chat-completions: no write/edit/bash tools exposed.
    {
      const base = path.join(root, 'ro'), workspace = path.join(base, 'workspace');
      await mkdir(workspace, { recursive: true });
      active = { protocol: 'chat-completions', permission: 'read-only', index: 0, errors: [], actions: [{}] };
      const execution = plan({
        runId: 'native-pi-ro', workspace, prompt: 'Run read-only smoke.', timeoutMs: 30_000, stateDir: path.join(base, 'state'),
        target: {
          name: 'pi-ro', harness: { adapter: 'pi', executable: cli, permission: 'read-only' },
          backend: { auth: 'api-key', provider: 'local', model, protocol: 'chat-completions', baseURL: `http://127.0.0.1:${port}/v1`, apiKeyEnv: 'FAKE_PI_KEY' },
        },
      });
      const res = await run(execution, { resolveCredential: () => fakeKey, env: noProxyEnv });
      assert.equal(active.errors.length, 0, active.errors.map(e => e.stack).join('\n'));
      assert.equal(res.status, 'completed', res.error ?? '');
      console.log('pi read-only (chat-completions): passed');
    }

    // 3. bypass over chat-completions: outside write succeeds, shell credential still scrubbed.
    {
      const base = path.join(root, 'bp'), workspace = path.join(base, 'workspace');
      await mkdir(workspace, { recursive: true });
      const outside = path.join(base, 'outside-bypass.txt');
      active = {
        protocol: 'chat-completions', permission: 'bypass', index: 0, errors: [],
        actions: [
          { tool: 'write', input: { path: outside, content: 'bypass-ok\n' }, expectedFile: outside, expectedContent: 'bypass-ok\n' },
          { tool: 'bash', input: { command: 'printf "K=%s" "$JS_AGENT_RUNTIME_API_KEY"' }, checkToolOutput: out => assert.equal(out.trim(), 'K=') },
          {},
        ],
      };
      const execution = plan({
        runId: 'native-pi-bp', workspace, prompt: 'Run bypass smoke.', timeoutMs: 30_000, stateDir: path.join(base, 'state'),
        target: {
          name: 'pi-bp', harness: { adapter: 'pi', executable: cli, permission: 'bypass' },
          backend: { auth: 'api-key', provider: 'local', model, protocol: 'chat-completions', baseURL: `http://127.0.0.1:${port}/v1`, apiKeyEnv: 'FAKE_PI_KEY' },
        },
      });
      const res = await run(execution, { resolveCredential: () => fakeKey, env: noProxyEnv });
      assert.equal(active.errors.length, 0, active.errors.map(e => e.stack).join('\n'));
      assert.equal(res.status, 'completed', res.error ?? '');
      console.log('pi bypass (outside write + shell scrub): passed');
    }

    // 4. anthropic-messages (with trailing /v1 stripped automatically) + responses protocols
    for (const [protocol, baseURL, expectedModel] of [
      ['anthropic-messages', `http://127.0.0.1:${port}/anthropic/v1`, 'upstream-claude-model'],
      ['responses', `http://127.0.0.1:${port}/v1`, model],
    ]) {
      const base = path.join(root, protocol), workspace = path.join(base, 'workspace');
      await mkdir(workspace, { recursive: true });
      active = { protocol, permission: 'read-only', index: 0, errors: [] };
      const execution = plan({
        runId: `native-pi-${protocol}`, workspace, prompt: `Test ${protocol}`, timeoutMs: 30_000, stateDir: path.join(base, 'state'),
        target: {
          name: `pi-${protocol}`, harness: { adapter: 'pi', executable: cli, permission: 'read-only' },
          backend: { auth: 'api-key', provider: 'local', model, protocol, baseURL, apiKeyEnv: 'FAKE_PI_KEY' },
        },
      });
      const res = await run(execution, { resolveCredential: () => fakeKey, env: noProxyEnv });
      assert.equal(active.errors.length, 0, active.errors.map(e => e.stack).join('\n'));
      assert.equal(res.status, 'completed', res.error ?? '');
      assert.equal(res.text, finalText);
      assert.equal(res.responseModel, expectedModel);
      console.log(`pi ${protocol}: passed`);
    }

    // 5. Real pi-config login probe + configured-model execution against an isolated temporary piAgentDir (never touching ~/.pi)
    {
      const base = path.join(root, 'auth-probe'), workspace = path.join(base, 'workspace'), piDir = path.join(base, 'pi-agent');
      await mkdir(workspace, { recursive: true });
      await mkdir(piDir, { recursive: true });
      await writeFile(path.join(piDir, 'auth.json'), JSON.stringify({ openai: { type: 'api_key', key: fakeKey } }), { mode: 0o600 });
      const authPlan = plan({
        runId: 'native-pi-config-probe', workspace, prompt: 'Check login', timeoutMs: 15_000, stateDir: path.join(base, 'state'),
        target: {
          name: 'pi-config-probe', harness: { adapter: 'pi', executable: cli, permission: 'read-only' },
          backend: { auth: 'pi-config', provider: 'openai', model: 'gpt-4o', piAgentDir: piDir },
        },
      });
      const probed = await probe(authPlan, { checkExecutable: true, checkLogin: true, timeoutMs: 10_000 });
      assert.equal(probed.ok, true, JSON.stringify(probed));
      assert.equal(probed.checks.find(c => c.name === 'login').status, 'passed');
      assert.equal(JSON.stringify(probed).includes(fakeKey), false);
      console.log('pi-config real CLI login probe: passed');

      // Configured model run using local mock models.json + settings.json inside piAgentDir
      const cfgDir = path.join(base, 'pi-configured');
      await mkdir(cfgDir, { recursive: true });
      await writeFile(path.join(cfgDir, 'models.json'), JSON.stringify({
        providers: {
          localcfg: {
            baseUrl: `http://127.0.0.1:${port}/v1`,
            api: 'openai-completions',
            apiKey: fakeKey,
            models: [{ id: model, name: model }],
          },
        },
      }), { mode: 0o600 });
      await writeFile(path.join(cfgDir, 'settings.json'), JSON.stringify({
        defaultProvider: 'localcfg',
        defaultModel: model,
        defaultProjectTrust: 'never',
        cacheWarming: 'off',
        retry: { enabled: false },
      }), { mode: 0o600 });
      active = { protocol: 'chat-completions', permission: 'read-only', index: 0, errors: [], actions: [{}] };
      const cfgPlan = plan({
        runId: 'native-pi-configured', workspace, prompt: 'Test configured model', timeoutMs: 30_000, stateDir: path.join(base, 'state-cfg'),
        target: {
          name: 'pi-configured', harness: { adapter: 'pi', executable: cli, permission: 'read-only' },
          backend: { auth: 'pi-config', model: 'configured', piAgentDir: cfgDir },
        },
      });
      const cfgProbe = await probe(cfgPlan, { checkExecutable: true, checkLogin: true, timeoutMs: 10_000 });
      assert.equal(cfgProbe.ok, true, JSON.stringify(cfgProbe));
      assert.equal(cfgProbe.checks.find(c => c.name === 'login').status, 'skipped');
      const cfgRes = await run(cfgPlan, { env: noProxyEnv });
      assert.equal(active.errors.length, 0, active.errors.map(e => e.stack).join('\n'));
      assert.equal(cfgRes.status, 'completed', cfgRes.error ?? '');
      assert.equal(cfgRes.text, finalText);
      assert.equal(cfgRes.responseModel, 'upstream-chat-model');
      console.log('pi-config model=configured real CLI execution: passed');
    }
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
}
