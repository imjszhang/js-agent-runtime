import test from 'node:test';
import assert from 'node:assert/strict';
import { runToolSession, ToolSessionError } from 'js-agent-runtime';
import { createInventory } from '../examples/inventory/inventory.mjs';
import { simulateCli, targets } from '../examples/inventory/simulator.mjs';

const adjust = { id: 'adjust', name: 'adjust_inventory', args: { delta: -2 } };
const next = { id: 'next', name: 'adjust_inventory', args: { delta: -3 } };

function run(target, scenario, completionTimeoutMs) {
  const { tools, handle, snapshot } = createInventory();
  const receipts = [], trace = [], expired = [];
  let attempts = 0;
  const execute = simulateCli(scenario);
  const result = runToolSession({
    runId: target.name, workspace: process.cwd(), prompt: 'Manage stock.', target, timeoutMs: 10_000,
  }, {
    serverName: 'inventory', tools, handle, completionTimeoutMs,
    onReceipt: receipt => receipts.push(receipt),
    onTrace: event => trace.push(event.phase),
    onExpired: receipt => expired.push(receipt),
  }, (...args) => {
    attempts++;
    return execute(...args);
  });
  return { result, receipts, trace, expired, snapshot, attempts: () => attempts,
    get phases() { return receipts.map(receipt => receipt.phase); } };
}

for (const target of targets) {
  test(target.name + ' reads, changes and checks stock through the public API', async () => {
    const stock = run(target, async ({ native, call }) => {
      const read = { id: 'read', name: 'get_inventory', args: {} };
      const result = { id: 'result', name: 'get_result', args: {} };
      for (const request of [read, adjust, result]) {
        native(request);
        const text = await call(request);
        native(request, text);
        assert.deepEqual(JSON.parse(text), request === read ? { quantity: 10 } : { quantity: 8, changes: 1 });
      }
    });
    assert.deepEqual((await stock.result).names, ['get_inventory', 'adjust_inventory', 'get_result']);
    assert.deepEqual(stock.snapshot(), { quantity: 8, changes: 1 });
    assert.equal(stock.attempts(), 1);
  });

  test(target.name + ' a replayed announcement cannot authorize a second HTTP write', async () => {
    const stock = run(target, async ({ native, call }) => {
      native(adjust);
      native(adjust, await call(adjust));
      native(adjust);
      await call(adjust);
    });
    await assert.rejects(stock.result, e => e instanceof ToolSessionError && e.detail === 'early_rpc');
    assert.deepEqual(stock.phases, ['admitted', 'returned', 'link']);
    assert.deepEqual(stock.snapshot(), { quantity: 8, changes: 1 });
    assert.equal(stock.attempts(), 1);
  });

  test(target.name + ' replayed announcements and returns cause only one mutation', async () => {
    const stock = run(target, async ({ native, call }) => {
      native(adjust);
      native(adjust);
      const text = await call(adjust);
      native(adjust, text);
      native(adjust, text);
    });
    assert.deepEqual((await stock.result).names, ['adjust_inventory']);
    assert.deepEqual(stock.phases, ['admitted', 'returned', 'link']);
    assert.deepEqual(stock.snapshot(), { quantity: 8, changes: 1 });
    assert.equal(stock.attempts(), 1);
  });

  test(target.name + ' HTTP arguments must match the announcement before any write', async () => {
    const stock = run(target, async ({ native, call }) => {
      native(adjust);
      await call(next);
    });
    await assert.rejects(stock.result, e => e instanceof ToolSessionError && e.detail === 'argument_mismatch');
    assert.deepEqual(stock.phases, []);
    assert.deepEqual(stock.snapshot(), { quantity: 10, changes: 0 });
    assert.equal(stock.attempts(), 1);
  });

  test(target.name + ' a mismatched return cannot authorize another change', async () => {
    const stock = run(target, async ({ native, call }) => {
      native(adjust);
      await call(adjust);
      native(next);
      native(adjust, JSON.stringify({ quantity: 9, changes: 1 }));
      await call(next);
    });
    await assert.rejects(stock.result, e => e instanceof ToolSessionError && e.detail === 'return_mismatch');
    assert.deepEqual(stock.phases, ['admitted', 'returned']);
    assert.deepEqual(stock.snapshot(), { quantity: 8, changes: 1 });
    assert.equal(stock.attempts(), 1);
  });

  test(target.name + ' an unconfirmed write expires without retrying or admitting a queued write', async () => {
    const stock = run(target, async ({ native, call }) => {
      native(adjust);
      const text = await call(adjust);
      native(next);
      await assert.rejects(call(next));
      native(adjust, text); // Delayed evidence cannot reopen an expired session.
    }, 300);
    await assert.rejects(stock.result, e => e instanceof ToolSessionError && e.detail === 'completion_timeout');
    assert.ok(stock.trace.includes('queued'));
    assert.equal(stock.expired.length, 1);
    const [expiry] = stock.expired;
    assert.equal(expiry.phase, 'expired');
    assert.equal(expiry.nativeIdHash, stock.receipts[0].nativeIdHash);
    assert.ok(expiry.ms - expiry.returnedMs >= 300);
    assert.deepEqual(stock.phases, ['admitted', 'returned']);
    assert.deepEqual(stock.snapshot(), { quantity: 8, changes: 1 });
    assert.equal(stock.attempts(), 1);
  });
}

test('inventory enforces its own stock limits and argument schema', () => {
  const { handle, snapshot } = createInventory();
  for (const args of [{}, { delta: -11 }, { delta: 1, extra: true }, { delta: 0.5 }, { delta: Number.MAX_SAFE_INTEGER }])
    assert.throws(() => handle('adjust_inventory', args));
  assert.deepEqual(snapshot(), { quantity: 10, changes: 0 });
});
