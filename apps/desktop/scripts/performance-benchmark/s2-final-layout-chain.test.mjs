import assert from 'node:assert/strict';
import test from 'node:test';
import { require as tsRequire } from 'tsx/cjs/api';
import { finalLayoutBounds } from './final-layout-bounds.mjs';
const { LocalTraceRecording } = tsRequire(
  '../../src/main/performance-trace/otel.ts',
  import.meta.url,
);
const {
  captureFinalBroadcast,
  bindFinalSettlement,
  captureProductTerminal,
  captureFinalLayoutReceipt,
} = tsRequire('../../src/main/performance-trace/final-reply-layout.ts', import.meta.url);

function fixture() {
  const rec = new LocalTraceRecording('task-chain');
  const root = rec.start('task.turn');
  const sessionId = 'test-session',
    persistId = 'test-row';
  return {
    broadcast(data, token) {
      captureFinalBroadcast(
        rec,
        root,
        { type: 'text', data, turnAttemptToken: token },
        sessionId,
        persistId,
      );
    },
    settle(token) {
      const done = { type: 'done', turnAttemptToken: token };
      bindFinalSettlement(rec, root, done, sessionId, persistId);
      captureProductTerminal(rec, root, done, true);
    },
    receipt(stage) {
      captureFinalLayoutReceipt(rec, {
        stage,
        sessionId,
        persistId,
        rendererLagMs: 0,
        commitEpochMs: 0,
      });
    },
    finish() {
      root.end(true);
      const result = rec.finish();
      assert.equal(result.droppedSpans, 0);
      return result.resourceSpans
        .flatMap((r) => r.scopeSpans.flatMap((s) => s.spans))
        .filter((s) => s.parentSpanId === root.context().spanId);
    },
  };
}
const full = { isFinal: true, isFullText: true };
const oldStages = (spans) =>
  spans
    .map((s) => s.name)
    .filter((n) =>
      [
        'broadcast',
        'ingress_receipt',
        'settled_row',
        'product_terminal',
        'layout_receipt',
        'ambiguous',
      ].some((k) => n === 'agent.ui.final_' + k),
    );

test('a final assistant block alone does not bind a full-row layout', () => {
  const f = fixture();
  f.broadcast({ isFinal: true }, 1);
  f.broadcast({ isFinal: true }, 1);
  f.settle(1);
  f.receipt('final-layout');
  const spans = f.finish();
  assert.equal(spans.filter((s) => s.name === 'agent.ui.final_diagnostic_block_only').length, 1);
  assert.deepEqual(oldStages(spans), []);
  assert.equal(finalLayoutBounds(spans, 'success'), null);
});
test('first full snapshot without an attempt token rejects later renderer receipts', () => {
  const f = fixture();
  f.broadcast(full, undefined);
  f.receipt('final-ingress');
  f.settle(undefined);
  f.receipt('final-layout');
  const spans = f.finish();
  assert.ok(spans.some((s) => s.name === 'agent.ui.final_diagnostic_invalid_attempt'));
  assert.deepEqual(oldStages(spans), ['agent.ui.final_ambiguous']);
  assert.equal(finalLayoutBounds(spans, 'success'), null);
});
test('a duplicate snapshot has a preceding broadcast in a complete recording', () => {
  const f = fixture();
  f.broadcast(full, 1);
  f.broadcast(full, 1);
  const spans = f.finish();
  assert.ok(spans.some((s) => s.name === 'agent.ui.final_diagnostic_duplicate_row'));
  assert.deepEqual(oldStages(spans), ['agent.ui.final_broadcast', 'agent.ui.final_ambiguous']);
});
test('a missing layout receipt is distinguishable from missing Main broadcast', () => {
  const f = fixture();
  f.broadcast(full, 1);
  f.receipt('final-ingress');
  f.settle(1);
  const spans = f.finish();
  assert.deepEqual(oldStages(spans), [
    'agent.ui.final_broadcast',
    'agent.ui.final_ingress_receipt',
    'agent.ui.final_settled_row',
    'agent.ui.final_product_terminal',
  ]);
  assert.equal(finalLayoutBounds(spans, 'success'), null);
});

test('different root reusing a row reports only anonymous evidence', () => {
  const rec = new LocalTraceRecording('task-chain');
  const first = rec.start('task.turn'),
    second = rec.start('task.turn');
  for (const root of [first, second]) {
    captureFinalBroadcast(
      rec,
      root,
      { type: 'text', data: full, turnAttemptToken: 1 },
      'private-session',
      'private-row',
    );
  }
  first.end(true);
  second.end(true);
  const raw = rec.finish();
  const spans = raw.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans));
  assert.ok(
    spans.some(
      (s) =>
        s.parentSpanId === second.context().spanId &&
        s.name === 'agent.ui.final_diagnostic_cross_turn_row',
    ),
  );
  assert.doesNotMatch(JSON.stringify(raw), /private-session|private-row/);
});
test('wrong settlement and terminal tokens preserve both old rejection marks', () => {
  const f = fixture();
  f.broadcast(full, 1);
  f.settle(2);
  const spans = f.finish();
  assert.deepEqual(oldStages(spans), [
    'agent.ui.final_broadcast',
    'agent.ui.final_ambiguous',
    'agent.ui.final_ambiguous',
  ]);
  assert.ok(spans.some((s) => s.name === 'agent.ui.final_diagnostic_settlement_mismatch'));
  assert.ok(spans.some((s) => s.name === 'agent.ui.final_diagnostic_terminal_mismatch'));
});

test('identical row IDs in concurrent sessions keep final receipts on their own roots', () => {
  const rec = new LocalTraceRecording('task-chain');
  const roots = [rec.start('task.turn'), rec.start('task.turn')];
  const sessions = ['first', 'second'];
  for (const [i, root] of roots.entries()) {
    captureFinalBroadcast(
      rec,
      root,
      { type: 'text', data: full, turnAttemptToken: 1 },
      sessions[i],
      'same-row',
    );
    const end = { type: 'done', turnAttemptToken: 1 };
    bindFinalSettlement(rec, root, end, sessions[i], 'same-row');
    captureProductTerminal(rec, root, end, true);
  }
  for (const sessionId of ['unbound', 'second']) {
    captureFinalLayoutReceipt(rec, { stage: 'final-ingress', sessionId, persistId: 'same-row' });
    captureFinalLayoutReceipt(rec, {
      stage: 'final-layout',
      sessionId,
      persistId: 'same-row',
      rendererLagMs: 0,
      commitEpochMs: 0,
    });
  }
  roots.forEach((root) => root.end(true));
  const spans = rec.finish().resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans));
  const receipts = spans.filter((s) =>
    ['agent.ui.final_ingress_receipt', 'agent.ui.final_layout_receipt'].includes(s.name),
  );
  assert.equal(receipts.length, 2);
  assert.ok(
    receipts.every(
      (s) =>
        s.parentSpanId === roots[1].context().spanId && s.traceId === roots[1].context().traceId,
    ),
  );
});
