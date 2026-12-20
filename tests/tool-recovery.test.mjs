import assert from 'node:assert/strict';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createToolSession, plan, run, runToolSession, validToolTrace, sha256 } from 'js-agent-runtime';
import { simulateCli, targets } from '../examples/inventory/simulator.mjs';

const request = target => ({
  target, runId: 'recovery', workspace: process.cwd(), prompt: 'inventory', timeoutMs: 180000,
  toolRecovery: { readTool: 'retrieve' },
});
const tools = ['apply', 'retrieve'].map(name => ({
  name, inputSchema: { type: 'object', properties: {}, additionalProperties: false },
}));
const first = { name: 'apply', id: 'a', args: {} };
const read = { name: 'retrieve', id: 'b', args: {} };
const next = { name: 'apply', id: 'c', args: {} };
const original = { count: 42, nested: ['private-value'] };
const json = JSON.stringify(original);

function exercise(target, scenario, options = {}) {
  const facts = [], deliveries = [], trace = [], effects = [];
  const output = structuredClone(original);
  const result = runToolSession(request(target), {
    tools, serverName: 'counter',
    handle(name) { effects.push(name); return output; },
    onDelivery: e => deliveries.push(e), onReceipt: e => facts.push(e),
    onTrace: e => trace.push(e), ...options,
  }, simulateCli(api => scenario({ ...api, output, effects, deliveries, facts, trace })));
  return { result, facts, deliveries, effects, trace };
}

for (const target of targets) {
  const adapter = target.harness.adapter;
  test(adapter + ' rejects bare, crossed, closed and reused recovery sessions before startup', async t => {
    const input = { ...request(target), strictTools: true, mcpServers: [
      { name: 'counter', url: 'http://127.0.0.1:12345/mcp', bearerTokenRef: 'LOCAL_TOOL_SESSION',
        enabledTools: tools.map(tool => tool.name) },
    ] };
    const execution = plan(input);
    const a = createToolSession(execution, { onDelivery() {} });
    const b = createToolSession(execution, { onDelivery() {} });
    t.after(() => { a.close(); b.close(); });
    let lookups = 0;
    // An invalid protected override is a stop before any I/O, even on a
    // regression. An unbound run must not even reach environment validation.
    const startup = { env: { HOME: 'forbidden' }, resolveCredential() { lookups++; } };
    const matched = { ...startup, signal: a.signal, onEvent: a.event };
    const denied = /unused matching session/;
    await assert.rejects(run(execution, startup), denied);
    await assert.rejects(run(execution, { ...startup, signal: a.signal }), denied);
    await assert.rejects(run(execution, { ...matched, onEvent: b.event }), denied);
    await assert.rejects(run(plan({ ...input, runId: 'different' }), matched), denied);
    b.close();
    await assert.rejects(run(execution, { ...startup, signal: b.signal, onEvent: b.event }), denied);
    await assert.rejects(run(execution, matched), /Protected environment/);
    await assert.rejects(run(execution, matched), denied);
    assert.equal(lookups, 0);
  });

  test(adapter + ' reads the last immutable result, verifies its own completion and releases one queued request', async () => {
    const r = exercise(target, async ({ native, call, output, effects, trace }) => {
      native(first);
      const text = await call(first);
      output.nested.length = 0;
      native(read);
      const copy = await call(read);
      assert.equal(copy, json);
      assert.equal(text, json);
      native(next);
      const held = call(next);
      for (let i = 0; i < 100 && trace.at(-1).phase !== 'queued'; i++) await delay(2);
      assert.equal(trace.at(-1).phase, 'queued');
      assert.deepEqual(effects, ['apply']);
      native(read, copy);
      native(read, copy);
      native(next, await held);
    });
    assert.deepEqual(await r.result, { sessionId: 'offline-session', names: ['apply', 'apply'], reads: 1, recovered: 1 });
    assert.deepEqual(r.effects, ['apply', 'apply']);
    assert.deepEqual(r.facts.map(e => e.phase), ['admitted', 'returned', 'admitted', 'returned', 'link']);
    assert.deepEqual(r.deliveries.map(e => e.phase), ['waiting', 'retrieved', 'waiting', 'retrieval_confirmed', 'waiting']);
    const [a, receipt, b, done] = r.deliveries;
    assert.equal(a.deadlineMs, b.deadlineMs);
    assert.equal(receipt.originalIdHash, a.nativeIdHash);
    assert.equal(receipt.nativeIdHash, b.nativeIdHash);
    assert.notEqual(a.nativeIdHash, b.nativeIdHash);
    assert.notEqual(receipt.rpcIdHash, r.facts[0].rpcIdHash);
    assert.equal(receipt.outputHash, sha256(json));
    assert.deepEqual(done, { ...receipt, phase: 'retrieval_confirmed', recovered: true });
    assert.ok(validToolTrace(r.trace, true));
    assert.doesNotMatch(JSON.stringify(r), /private-value/);
  });

  for (const order of ['before', 'during', 'after']) test(adapter + ' original arrives ' + order + ' reread', async () => {
    const r = exercise(target, async ({ native, call }) => {
      native(first);
      const text = await call(first);
      if (order === 'before') native(first, text);
      native(read);
      const copy = await call(read);
      if (order === 'during') native(first, text);
      native(read, copy);
      if (order === 'after') { native(first, text); native(first, text); }
    });
    const late = order === 'after';
    assert.equal((await r.result).recovered, Number(late));
    assert.equal(r.deliveries.filter(e => e.phase === 'late_completion').length, Number(late));
    assert.equal(r.facts.filter(e => e.phase === 'link').length, Number(!late));
    assert.deepEqual(r.effects, ['apply']);
  });

  test(adapter + ' 20/60/120 second delays stay in one run without a read or extra handler', async t => {
    const now = performance.now.bind(performance);
    let offset = 0;
    t.mock.method(performance, 'now', () => now() + offset);
    for (const ms of [20000, 60000, 120000]) {
      const r = exercise(target, async ({ native, call }) => {
        native(first);
        const text = await call(first);
        offset += ms;
        native(first, text);
      });
      assert.equal((await r.result).reads, 0);
      assert.deepEqual(r.effects, ['apply']);
      assert.equal(r.facts.at(-1).phase, 'link');
      assert.ok(r.trace.find(e => e.phase === 'completed').ms >= ms);
    }
  });

  for (const kind of ['wrong hash', 'conflicting late', 'second read', 'arguments', 'no original', 'read pending at exit']) {
    test(adapter + ' rejects ' + kind, async () => {
      const r = exercise(target, async ({ native, call }) => {
        if (kind === 'no original') return native(read);
        native(first);
        await call(first);
        if (kind === 'arguments') return native({ ...read, args: { id: 'a' } });
        native(read);
        const text = await call(read);
        if (kind === 'read pending at exit') return;
        native(read, kind === 'wrong hash' ? '{}' : text);
        if (kind === 'conflicting late') native(first, '{}');
        if (kind === 'second read') native({ ...read, id: 'd' });
      });
      await assert.rejects(r.result, e => ['return_mismatch', 'invalid_result_read', 'unpaired'].includes(e.detail));
      assert.ok(r.effects.length <= 1);
      assert.ok(r.facts.every(e => e.phase !== 'link'));
    });
  }
}

test('host cutoff emits independent evidence, with no reset by a read', async () => {
  const r = exercise(targets[0], async ({ native, call, signal }) => {
    native(first);
    await call(first);
    native(read);
    await call(read);
    native(next);
    const held = call(next).catch(() => {});
    if (!signal.aborted) await once(signal, 'abort');
    await held;
    native(read, json);
  }, { remainingMs: () => 300, onTrace: undefined });
  await assert.rejects(r.result, e => e.detail === 'completion_unconfirmed');
  const [a, , b, end] = r.deliveries;
  assert.equal(a.deadlineMs, b.deadlineMs);
  assert.equal(end.phase, 'unconfirmed');
  assert.equal(end.reason, 'deadline');
  assert.equal(end.boundary, 'host');
  assert.ok(end.ms >= end.deadlineMs);
  assert.deepEqual(r.effects, ['apply']);
});

test('an overdue native event cannot beat a blocked event loop', async t => {
  const now = performance.now.bind(performance);
  let offset = 0;
  t.mock.method(performance, 'now', () => now() + offset);
  const r = exercise(targets[0], async ({ native, call }) => {
    native(first);
    const text = await call(first);
    offset += 180001;
    native(first, text);
  });
  await assert.rejects(r.result, e => e.detail === 'completion_unconfirmed');
  assert.equal(r.deliveries.at(-1).boundary, 'run');
  assert.equal(r.facts.length, 2);
});

test('cancellation and failed persistence while confirming a read cannot admit a successor', async () => {
  for (const failure of ['cancel', 'throw', 'async']) {
    const controller = new AbortController();
    const r = exercise(targets[0], async ({ native, call }) => {
      native(first);
      await call(first);
      native(read);
      const text = await call(read);
      native(next);
      const held = call(next).catch(() => {});
      await delay(20);
      native(read, text);
      await held;
    }, { signal: controller.signal, onDelivery(e) {
      if (e.phase !== 'retrieval_confirmed') return;
      if (failure === 'cancel') controller.abort();
      if (failure === 'throw') throw new Error('failed storage');
      if (failure === 'async') return Promise.resolve();
    } });
    await assert.rejects(r.result);
    assert.deepEqual(r.effects, ['apply']);
  }
});

test('recovery requires a strict plan, exact catalog, sync sink and no other deadline mode', async () => {
  const input = request(targets[0]);
  assert.throws(() => plan(input), /requires strict/);
  const options = { tools, serverName: 'counter', handle() {} };
  const never = () => assert.fail('execution forbidden');
  await assert.rejects(runToolSession(input, options, never), /delivery sink/);
  await assert.rejects(runToolSession(input, { ...options, onDelivery() {}, completionTimeoutMs: 1 }, never), /delivery sink/);
  await assert.rejects(runToolSession(input, { ...options, tools: tools.slice(0, 1), onDelivery() {} }, never), /dedicated/);
});

test('a cancelled read cannot arm a new wait after its admission receipt', async () => {
  const controller = new AbortController();
  const phases = [];
  const r = exercise(targets[0], async ({ native, call }) => {
    native(first);
    await call(first);
    native(read);
    await call(read);
  }, { signal: controller.signal, onDelivery(e) {
    phases.push(e.phase);
    if (e.phase === 'retrieved') controller.abort();
  } });
  await assert.rejects(r.result);
  assert.deepEqual(phases, ['waiting', 'retrieved', 'unconfirmed']);
  assert.deepEqual(r.effects, ['apply']);
});

test('revocation during the host clock sample cannot publish a fresh wait', async () => {
  const controller = new AbortController();
  const r = exercise(targets[0], async ({ native, call }) => {
    native(first);
    await call(first);
  }, { signal: controller.signal, remainingMs() { controller.abort(); return 1000; } });
  await assert.rejects(r.result);
  assert.deepEqual(r.deliveries, []);
  assert.deepEqual(r.effects, ['apply']);
});

test('a recovery tool cannot shadow a catalog operation with parameters', async () => {
  let entered = false;
  const bad = { name: 'retrieve', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } };
  await assert.rejects(runToolSession(request(targets[0]), {
    serverName: 'counter', tools: [tools[0], bad], handle() {}, onDelivery() {},
  }, async () => { entered = true; throw new Error('executor started'); }), /empty|zero-argument/);
  assert.equal(entered, false);
});


for (const stop of ['link', 'retrieval_confirmed']) test('revoke inside ' + stop + ' does not contradict a confirmed receipt', async () => {
  const controller = new AbortController();
  const phases = [];
  function save(e) {
    phases.push(e.phase);
    if (e.phase === stop) controller.abort();
  }
  const r = exercise(targets[0], async ({ native, call }) => {
    native(first);
    const value = await call(first);
    if (stop === 'link') native(first, value);
    else { native(read); native(read, await call(read)); }
  }, { signal: controller.signal, onDelivery: save, onReceipt: save });
  await assert.rejects(r.result);
  assert.equal(phases.at(-1), stop);
  assert.deepEqual(r.effects, ['apply']);
});

test('a rejected clock promise cannot authorize a wait or leak an unhandled rejection', async () => {
  const r = exercise(targets[0], async ({ native, call }) => {
    native(first);
    await call(first);
  }, { remainingMs: async () => { throw new Error('invalid async clock'); } });
  await assert.rejects(r.result, { code: 'agent_receipt_failed' });
  assert.deepEqual(r.deliveries, []);
  await delay(5);
});
