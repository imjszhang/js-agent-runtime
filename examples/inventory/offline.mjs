import assert from 'node:assert/strict';
import { runToolSession } from 'js-agent-runtime';
import { createInventory } from './inventory.mjs';
import { simulateCli, targets } from './simulator.mjs';

const execute = simulateCli(async ({ native, call }) => {
  async function use(id, name, args = {}) {
    const request = { id, name, args };
    native(request);
    const text = await call(request);
    native(request, text);
    return JSON.parse(text);
  }
  assert.deepEqual(await use('read', 'get_inventory'), { quantity: 10 });
  assert.deepEqual(await use('change', 'adjust_inventory', { delta: -2 }), { quantity: 8, changes: 1 });
  assert.deepEqual(await use('result', 'get_result'), { quantity: 8, changes: 1 });
});

for (const target of targets) {
  const { tools, handle, snapshot } = createInventory();
  const receipts = [];
  const result = await runToolSession({
    runId: target.name, target, workspace: process.cwd(), timeoutMs: 10_000,
    prompt: 'Read stock, remove two units once, and report the result.',
  }, { serverName: 'inventory', tools, handle, onReceipt: receipt => receipts.push(receipt) }, execute);

  assert.deepEqual(result.names, ['get_inventory', 'adjust_inventory', 'get_result']);
  assert.deepEqual(receipts.map(r => [r.name, r.phase]), result.names.flatMap(name =>
    ['admitted', 'returned', 'link'].map(phase => [name, phase])));
  assert.deepEqual(snapshot(), { quantity: 8, changes: 1 });
  console.log(target.name, result.names, snapshot());
}
