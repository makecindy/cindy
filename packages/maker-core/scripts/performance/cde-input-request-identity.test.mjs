import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { beginLocalTrace, currentLocalTrace } from '../../../../apps/desktop/src/main/performance-trace/otel.ts';
import { observeProviderBoundary } from '../../../../apps/desktop/src/main/performance-trace/upstream-request.ts';

afterEach(() => currentLocalTrace()?.finish());
const spans = recording => recording.finish().resourceSpans.flatMap(r => r.scopeSpans.flatMap(s => s.spans));
const attr = (span, key) => span.attributes.find(a => a.key === key)?.value.doubleValue;
const end = observer => observer({ phase: 'end', outcome: 'completed' });

test('multiple and auxiliary requests cannot borrow active task identity or imply SDK retry', () => {
  const recording = beginLocalTrace('task-chain');
  const turn = recording.start('task.turn', undefined, true);
  const requests = turn.run(() => [
    observeProviderBoundary('responses_request'),
    observeProviderBoundary('responses_request'),
    observeProviderBoundary('responses_request'),
  ]);
  // Finish in a different order: temporal adjacency must not supply ownership.
  end(requests[2]); end(requests[0]); end(requests[1]); turn.end(true);
  const rows = spans(recording).filter(s => s.name === 'gen_ai.upstream.responses_request');
  assert.equal(rows.length, 3);
  assert.equal(new Set(rows.map(s => s.spanId)).size, 3);
  for (const row of rows) {
    assert.equal(row.parentSpanId, undefined);
    assert.equal(attr(row, 'gen_ai.upstream.task_link_known'), 0);
    assert.equal(attr(row, 'gen_ai.retry.request_link_known'), 0);
    assert.equal(row.links, undefined);
  }
});

test('adapter to injected HTTP link proves only its explicit invocation, not native prompt ownership', () => {
  const recording = beginLocalTrace('task-chain');
  const adapter = observeProviderBoundary('native_adapter');
  const http = observeProviderBoundary('native_http_headers', adapter);
  end(http); end(adapter);
  const rows = spans(recording);
  const parent = rows.find(s => s.name === 'gen_ai.upstream.native_adapter');
  const child = rows.find(s => s.name === 'gen_ai.upstream.native_http_headers');
  assert.deepEqual(child.links, [{ traceId: parent.traceId, spanId: parent.spanId }]);
  assert.equal(child.parentSpanId, undefined);
  assert.equal(attr(child, 'gen_ai.upstream.task_link_known'), 0);
  assert.equal(attr(child, 'gen_ai.retry.request_link_known'), 0);
  assert.equal(attr(parent, 'gen_ai.request_start_observed'), 0);
});

test('local normalization retry has explicit local link but no SDK retry or turn identity', () => {
  const recording = beginLocalTrace('task-chain');
  const original = observeProviderBoundary('chat_request');
  const retry = observeProviderBoundary('chat_request', original);
  end(original); end(retry);
  const rows = spans(recording);
  const next = rows.find(s => attr(s, 'gen_ai.retry.local_normalization') === 1);
  assert.ok(next);
  assert.equal(next.links.length, 1);
  assert.equal(attr(next, 'gen_ai.retry.request_link_known'), 0);
  assert.equal(attr(next, 'gen_ai.upstream.task_link_known'), 0);
});

test('a previous recording callback cannot supply a link or terminal to the next recording', () => {
  const first = beginLocalTrace('task-chain');
  const stale = observeProviderBoundary('native_adapter');
  first.finish();
  const next = beginLocalTrace('task-chain');
  assert.equal(observeProviderBoundary('native_http_headers', stale), undefined);
  end(stale);
  assert.deepEqual(spans(next), []);
});
