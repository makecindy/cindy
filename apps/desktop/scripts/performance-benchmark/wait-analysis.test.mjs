import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { adapt } from './report-adapters.mjs';
import { catalog, definitions } from './report-catalog.mjs';
import { makeWaitAnalysis, readWaitBounds } from './wait-analysis.mjs';

test('catalog matches the full instrumentation index and heading count', async () => {
  const dir = new URL('../../../../docs/performance/', import.meta.url);
  const index = await readFile(new URL('metric-instrumentation-index.md', dir), 'utf8');
  const ids = [...index.matchAll(/^\| `([A-I]\d+\.\w+)`（/gm)].map((m) => m[1]);
  assert.equal(ids.length, 103);
  assert.deepEqual(ids.sort(), [...definitions.keys()].sort());
  assert.equal(catalog.length, 40);
  assert.match(index, /^# 103 个/);
  for (const f of ['README.md', 'unified-performance-suite.md']) {
    assert.match(await readFile(new URL(f, dir), 'utf8'), /103 个/);
  }
  const matrix = await readFile(new URL('engine-coverage-matrix.md', dir), 'utf8');
  for (const id of ['B3.awaitAcceptance', 'B3.queueResidence', 'D1.toolService'])
    assert.ok(matrix.includes(id));
});
const trace = 'a'.repeat(32),
  parent = '1'.repeat(16),
  sha = 'b'.repeat(64);
function span(name, id, parentSpanId, start, end) {
  return {
    name,
    spanId: id.repeat(16),
    traceId: trace,
    parentSpanId,
    startTimeUnixNano: String(start),
    endTimeUnixNano: String(end),
    status: { code: 1 },
  };
}
const wait = span('task.input.await_acceptance', '1', null, 0, 3000000);
const queue = span('task.input.queue_residence', '2', parent, 500000, 1500000);
const turn = span('task.turn', '3', parent, 3000000, 8000000);
function measure(spans, partial = false) {
  const raw = {
    version: 1,
    scope: 'local-desktop',
    partial,
    mode: 'task-chain',
    droppedEvents: 0,
    coverage: { otel: { status: 'complete' } },
    otel: { droppedSpans: 0, incompleteSpans: 0, resourceSpans: [{ scopeSpans: [{ spans }] }] },
  };
  return adapt(raw, sha).rows.filter((r) => r.adapter === 'wait-stages');
}
test('only a bound acceptance and its completed queue child yield independent, non-additive stages', () => {
  const valid = measure([wait, queue, turn]);
  assert.deepEqual(
    valid.map((r) => [r.id, r.data.median]),
    [
      ['B3.awaitAcceptance', 3],
      ['B3.queueResidence', 1],
      ['B3.beforeEnqueue', 0.5],
      ['B3.afterDequeue', 1.5],
    ],
  );
  assert.equal(valid[0].run, valid[1].run);
  assert.deepEqual(
    measure([wait, turn]).map((r) => r.id),
    ['B3.awaitAcceptance'],
  );
  for (const q of [
    { ...queue, parentSpanId: null },
    { ...queue, endTimeUnixNano: '4000000' },
    { ...queue, status: { code: 2 } },
  ])
    assert.equal(measure([wait, q, turn]).length, 1);
  assert.equal(measure([wait, queue, turn, turn]).length, 0);
  assert.equal(measure([wait, queue]).length, 0);
  assert.equal(measure([wait, queue, turn], true).length, 0);
  const a = makeWaitAnalysis({ evidence: valid, waitBounds: [] });
  assert.ok(a.rows.every((r) => r.exclusiveMs === null));
  assert.equal(a.cases.length, 0);
});
test('invalid or missing bound proof never supplies a total', async () => {
  assert.deepEqual(
    await readWaitBounds(
      {
        kind: 'cindy-b3-submit-terminal-evidence',
        version: 1,
        evidence: { reportSha256: sha },
        reportFile: '../report.json',
      },
      sha,
      'x',
    ),
    [],
  );
  assert.deepEqual(
    await readWaitBounds(
      {
        kind: 'cindy-unified-performance',
        schemaVersion: 1,
        protocolVersion: 1,
        observationDetails: [{ side: 'baseline', kind: 'b3-bound' }],
      },
      sha,
      'x',
    ),
    [],
  );
});
