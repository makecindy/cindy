import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { reviewIngress } from './b3-final-ingress-review.mjs';
const hash = (s) => createHash('sha256').update(s).digest('hex');
function fixture(extra = [], partial = false) {
  const names = [
    'task.turn',
    'agent.sdk_turn.codex',
    'agent.ui.wait_renderer_ingress_receipt',
    'agent.ui.wait_dom_commit_receipt',
    'agent.ui.final_broadcast',
    'agent.ui.final_settled_row',
    'agent.ui.final_product_terminal',
  ];
  const spans = names.map((name, i) => ({
    name,
    traceId: 't',
    spanId: String(i),
    parentSpanId: i ? '0' : undefined,
    status: { code: 1 },
    startTimeUnixNano: '1',
    endTimeUnixNano: '2',
    attributes: i
      ? []
      : [
          { key: 'task.terminal_event_observed', value: { doubleValue: 1 } },
          { key: 'task.cancelled', value: { doubleValue: 0 } },
        ],
  }));
  const resourceSpans = [{ scopeSpans: [{ spans: [...spans, ...extra] }] }];
  const report = JSON.stringify({
    reportId: 'fixture',
    partial,
    droppedEvents: 0,
    coverage: { otel: { status: 'complete' } },
    otel: { resourceSpans, droppedSpans: 0, incompleteSpans: 0 },
  });
  const otel = JSON.stringify({ resourceSpans });
  return [
    JSON.stringify({
      reportId: 'fixture',
      engine: 'codex',
      terminal: 'success',
      reportSha: hash(report),
      otelSha: hash(otel),
    }),
    report,
    otel,
  ];
}
test('ordinary receipts cannot fill missing final ingress, even with a foreign final span', () => {
  const r = reviewIngress(
    ...fixture([
      {
        name: 'agent.ui.final_ingress_receipt',
        traceId: 'other',
        parentSpanId: '0',
        spanId: '9',
        status: { code: 1 },
      },
    ]),
  );
  assert.equal(r.streaming.ingress.ok, 1);
  assert.equal(r.final.ingress_receipt.total, 0);
  assert.equal(r.coverage, 'main-final-bound-no-final-ingress-receipt');
  assert.equal(r.streamAndFinalSamePersistId, null);
  assert.equal(r.terminalToFinalLayoutBounds, null);
});
test('ambiguous root and unsuccessful final receipt cannot be classified as absent', () => {
  for (const name of ['ambiguous', 'ingress_receipt']) {
    const r = reviewIngress(
      ...fixture([
        {
          name: 'agent.ui.final_' + name,
          traceId: 't',
          parentSpanId: '0',
          spanId: '9',
          status: { code: 2 },
        },
      ]),
    );
    assert.equal(r.coverage, 'see-stage-counts');
    assert.equal(r.final[name].ok, 0);
  }
});
test('partial reports and mismatched source bytes are rejected', () => {
  assert.throws(() => reviewIngress(...fixture([], true)));
  const [a, r, o] = fixture();
  assert.throws(() => reviewIngress(a, r, o + ' '));
});
