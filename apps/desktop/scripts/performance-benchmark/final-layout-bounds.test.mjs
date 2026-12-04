import assert from 'node:assert/strict';
import test from 'node:test';
import { finalLayoutBounds } from './final-layout-bounds.mjs';

function mark(name, ms, lag) {
  return {
    name: 'agent.ui.final_' + name,
    status: { code: 1 },
    startTimeUnixNano: String(ms * 1e6),
    attributes:
      lag === undefined ? [] : [{ key: 'agent.ui.renderer_lag_ms', value: { doubleValue: lag } }],
  };
}
const base = [
  mark('broadcast', 10),
  mark('ingress_receipt', 14),
  mark('product_terminal', 30),
  mark('settled_row', 31),
  mark('layout_receipt', 50, 30),
];
test('bounds cap the local lag at Main receipt and allow only an in-range epoch estimate', () => {
  assert.deepEqual(finalLayoutBounds([...base, mark('layout_epoch', 42)], 'success'), {
    lowerMs: 9,
    upperMs: 15,
    epochEstimateMs: 12,
  });
  assert.deepEqual(finalLayoutBounds([...base, mark('layout_epoch', 51)], 'success'), {
    lowerMs: 9,
    upperMs: 15,
    epochEstimateMs: null,
  });
});
test('missing, duplicated, ambiguous or noncausal receipts give no interval', () => {
  for (const rows of [
    base.slice(1),
    [...base, base[1]],
    [...base, mark('ambiguous', 100)],
    [...base.slice(0, -1), mark('layout_receipt', 31, 30)],
    [...base.slice(0, -1), mark('layout_receipt', 50, 5)],
  ]) {
    assert.equal(finalLayoutBounds(rows, 'success'), null);
  }
  for (const outcome of ['failed', 'cancelled', 'unknown'])
    assert.equal(finalLayoutBounds(base, outcome), null);
});
