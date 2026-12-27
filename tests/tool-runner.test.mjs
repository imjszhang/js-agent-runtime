import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { ToolSessionError, toolSessionTermination, validToolTermination, runToolSession, validToolTrace, validToolDetail, createToolSession, plan } from 'js-agent-runtime';
import { simulateCli, targets } from '../examples/inventory/simulator.mjs';

const request = { runId: 'run-a', workspace: process.cwd(), prompt: 'test', target: targets[0], timeoutMs: 10000 };
const tool = { name: 'lookup', inputSchema: { type: 'object' } };
const query = { id: 'private-call-id', name: tool.name, args: { key: 'private-input' } };
const options = { serverName: 'demo', tools: [tool], handle: () => ({ text: 'private-output' }) };
const execute = simulateCli(async ({ native, call }) => {
  native(query);
  native(query, await call(query));
});
const incomplete = simulateCli(async ({ native, call, signal }) => {
  native(query);
  await call(query);
  if (!signal.aborted) await once(signal, 'abort');
});

test('foreign or absent run identity is rejected before the first admission', async () => {
  for (const runId of ['other', undefined]) {
    let attempts = 0;
    await assert.rejects(runToolSession(request, { ...options, handle() { attempts++; } },
      (p, opts) => execute(p, { ...opts, onEvent: e => opts.onEvent({ ...e, runId }) })),
      { code: 'invalid_agent_session', detail: 'session_mismatch' });
    assert.equal(attempts, 0);
  }
});

test('completion requires a matching run, plan, native session and native terminal', async () => {
  for (const patch of [{ runId: 'other' }, { planHash: 'other' }, { sessionId: 'other' }, { planHash: undefined }]) {
    await assert.rejects(runToolSession(request, options, async (...args) => ({ ...await execute(...args), ...patch })),
      { code: patch.sessionId ? 'unverified_agent_tools' : 'invalid_agent_session' });
  }
  await assert.rejects(runToolSession(request, options, (p, opts) =>
    execute(p, { ...opts, onEvent: e => e.data.type === 'result' ? undefined : opts.onEvent(e) })),
    { detail: 'unpaired' });
});

test('compact low-level events remain accepted but supplied identity must match', () => {
  const execution = plan({ ...request, strictTools: true, mcpServers: [{
    name: 'demo', bearerTokenRef: 'LOCAL', url: 'http://127.0.0.1:1/mcp', enabledTools: [tool.name],
  }] });
  const session = createToolSession(execution);
  session.event({ type: 'started' });
  assert.equal(session.error, undefined);
  session.event({ type: 'started', runId: 'other' });
  assert.equal(session.error.code, 'invalid_agent_session');
});

test('expiry is an independent receipt with no trace listener, and cannot disclose the payload', async () => {
  const facts = [];
  await assert.rejects(runToolSession(request, { ...options, completionTimeoutMs: 100,
    onReceipt: fact => facts.push(fact), onExpired: fact => facts.push(fact) }, incomplete),
  e => {
    assert.equal(e.detail, 'completion_timeout');
    assert.ok(validToolDetail(e.detail));
    assert.ok(validToolTrace(e.diagnostic.trace));
    assert.equal(facts.at(-1).traceN, e.diagnostic.trace.at(-1).n);
    assert.doesNotMatch(JSON.stringify([e.diagnostic, facts]), /private-|offline-session/);
    return true;
  });
  assert.deepEqual(facts.map(x => x.phase), ['admitted', 'returned', 'expired']);
  assert.equal(facts[0].nativeIdHash, facts[2].nativeIdHash);
  assert.ok(facts[2].ms - facts[2].returnedMs >= 100);
});

test('each persistence barrier rejects async or thenable storage and stops the run', async () => {
  for (const phase of ['admitted', 'returned', 'link', 'expired']) {
    const facts = [];
    let executions = 0;
    const record = receipt => {
      facts.push(receipt.phase);
      if (receipt.phase === phase) return phase === 'admitted' ? { then(resolve) { resolve(); } } : Promise.reject();
    };
    await assert.rejects(runToolSession(request, { ...options, completionTimeoutMs: 100, onReceipt: record,
      onExpired: record, handle() { executions++; return {}; } }, phase === 'expired' ? incomplete : execute),
    { code: 'agent_receipt_failed' });
    assert.equal(facts.at(-1), phase);
    assert.equal(executions, phase === 'admitted' ? 0 : 1);
  }
});

test('fixed catalog, single secret reference and cleanup on executor failure', async () => {
  const tools = [structuredClone(tool)];
  let url, closed;
  const pending = runToolSession(request, { ...options, tools }, async (execution, opts) => {
    const [server] = execution.request.mcpServers;
    url = server.url;
    closed = opts.signal;
    assert.equal(execution.request.strictTools, true);
    assert.deepEqual(server.enabledTools, ['lookup']);
    assert.equal(opts.resolveCredential('other'), undefined);
    const token = opts.resolveCredential(server.bearerTokenRef);
    assert.ok(token && !JSON.stringify(execution).includes(token));
    throw Error('executor stopped');
  });
  tools[0].name = 'other';
  await assert.rejects(pending, /executor stopped/);
  assert.ok(closed.aborted);
  await assert.rejects(fetch(url));
  for (const extra of [{ mcpServers: [] }, { strictTools: false }])
    await assert.rejects(runToolSession({ ...request, ...extra }, options, assert.fail), TypeError);
  await assert.rejects(runToolSession(request, { ...options, signal: AbortSignal.abort() }, assert.fail), { name: 'AbortError' });
});

test('v1 diagnostics reject unbounded labels, raw fields, holes and backward time', () => {
  const point = { n: 1, phase: 'admitted', key: 'a'.repeat(64), ms: 1 };
  assert.ok(validToolTrace([point], true));
  assert.ok(!validToolDetail('private-input'));
  for (const changes of [{ raw: 1 }, { n: 2 }, { key: 'private' }, { phase: 'unknown' }, { ms: -1 }])
    assert.ok(!validToolTrace([{ ...point, ...changes }]));
  assert.ok(!validToolTrace([point, { ...point, n: 2, ms: 0 }]));
  assert.ok(!validToolTrace(new Array(24)));
  const tail = Array.from({ length: 24 }, (_, i) => ({ ...point, n: i + 3 }));
  assert.ok(validToolTrace(tail));
  assert.ok(!validToolTrace(tail, true));
});

test('a failed native run closes admission even if the driver emits subsequent events', async () => {
  for (const [type, code] of [['failed', 'agent_failed'], ['timed_out', 'agent_timeout'], ['cancelled', 'agent_cancelled']]) {
    await assert.rejects(runToolSession(request, { ...options, handle: assert.fail }, async (p, opts) => {
      opts.onEvent({ runId: p.request.runId, type, data: {} });
      assert.ok(opts.signal.aborted);
      return execute(p, opts);
    }), { code });
  }
});

test('provider text, a forged status event and a lookalike failed result carry no process evidence', async () => {
  const record = {
    v: 1, source: 'process', cause: 'output_limit', exit: 'signal', exitCode: null, cleanup: 'complete',
    limitBytes: 1024, stdoutBytes: 1024, stderrBytes: 1, initialized: true, terminal: false, outstanding: 0,
  };
  assert.ok(validToolTermination(record));
  const fake = new ToolSessionError('agent_failed');
  Object.defineProperty(fake, 'termination', { value: record });
  assert.equal(toolSessionTermination(fake), undefined);
  const hidden = { ...record };
  Object.defineProperty(hidden, 'secret', { value: 'sensitive' });
  assert.equal(validToolTermination(hidden), false);
  assert.equal(validToolTermination({ ...record, get source() { throw Error('sensitive'); } }), false);
  await assert.rejects(runToolSession(request, options, async (p, { onEvent }) => {
    const result = { runId: request.runId, planHash: p.planHash, status: 'failed', exitCode: null, sessionId: null,
      termination: record, error: 'Process output exceeded 1024 bytes' };
    onEvent({ runId: request.runId, type: 'failed', data: result });
    return result;
  }), error => {
    assert.equal(error.code, 'agent_failed');
    assert.equal(error.termination, undefined);
    assert.equal(toolSessionTermination(error), undefined);
    return true;
  });
});
