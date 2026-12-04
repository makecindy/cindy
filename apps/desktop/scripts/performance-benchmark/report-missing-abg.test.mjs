import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { projectMissing } from './report-missing-abg.mjs';
const fixture = JSON.parse(readFileSync(new URL('./report-missing-abg-fixtures.json', import.meta.url)));
const fixtures = Object.groupBy(fixture, (row) => row.metric);
const sources = new Map();
const get = (x, p) =>
  p
    .split('/')
    .slice(1)
    .reduce((r, k) => r[k], x);
for (const [id, evidence] of Object.entries(fixtures)) {
  for (const e of evidence) {
    const x = e.input;
    // The B3 adapter takes a digest already checked by its caller. Inject its pinned
    // value only for structural unit cases; synthetic bytes must fail the real digest gate.
    if (e.reviewedDigest) test('unreviewed synthetic B3 bytes are excluded', () => {
      const actual = createHash('sha256').update(JSON.stringify(x)).digest('hex');
      assert.equal(projectMissing(x, actual, () => assert.fail()), false);
    });
    const sha = e.reviewedDigest ?? createHash('sha256').update(JSON.stringify(x)).digest('hex');
    sources.set(id, { x, sha });
    test(id + ' fixture ' + e.ms, () => {

      const rows = [];
      assert.equal(
        projectMissing(x, sha, (...r) => rows.push(r)),
        true,
      );
      assert.equal(rows.length, 1);
      const [key, data, p, m, run, eligible] = rows[0];
      assert.equal(key, id);
      assert.equal(run, sha);
      assert.equal(data.unit, 'ms');
      assert.equal(data.count, 1);
      assert.equal(data.median, e.ms);
      assert.equal(data.p95, e.ms);
      assert.equal(data.max, e.ms);
      assert.equal(eligible, id === 'A3.list');
      assert(m.scope);
      const pointed = get(x, p);
      assert.equal(typeof pointed === 'number' ? pointed : pointed.doubleValue, e.ms);
    });
  }
}
test('A4 cold Settings/Undici transport has one condition and three independent sources', () => {
  const rows = [];
  for (const entry of fixtures['A4.connect']) {
    projectMissing(entry.input, createHash('sha256').update(JSON.stringify(entry.input)).digest('hex'), (...r) =>
      rows.push(r),
    );
  }
  assert.equal(rows.length, 3);
  assert.equal(new Set(rows.map((r) => r[4])).size, 3);
  assert.equal(new Set(rows.map((r) => JSON.stringify(r[3]))).size, 1);
  for (const [id, , , metadata, , eligible] of rows) {
    assert.equal(id, 'A4.connect');
    assert.equal(metadata.engine, 'shared');
    assert.equal(eligible, false);
  }
});
const controls = [
  ['A2.ready', (x) => (x.observed.fixtureCallable = false)],
  ['A2.ready', (x) => (x.source.after = 'different')],
  ['A2.ready', (x) => (x.observed.discoveryToCallableMs += 1)],
  ['A3.list', (x) => (x.role = 'warmup')],
  // Duplicate the fixture's actual list response; its ID is not always 1.
  ['A3.list', (x) => x.observedStdoutResponseIds.push(x.server.events.find(e=>e.method==='tools/list').id)],
  ['A3.list', (x) => (x.server.events.find((e) => e.method === 'tools/list').id = 90)],
  [
    'A4.connect',
    (x) =>
      (x.measurements.find(
        (r) => r.stage === 'provider_directory' && r.condition === 'cold',
      ).condition = 'warm'),
  ],
  [
    'A4.connect',
    (x) =>
      x.measurements
        .find((r) => r.stage === 'provider_directory' && r.condition === 'cold')
        .connectMs.push(5),
  ],
  ['A4.connect', (x) => (x.after = {})],
  ['B3.layout', (x) => (x.partial = true)],
  [
    'B3.layout',
    (x) =>
      (x.otel.resourceSpans[0].scopeSpans[0].spans.find(
        (s) => s.name === 'agent.ui.final_ingress_receipt',
      ).traceId = 'wrong'),
  ],
  [
    'B3.layout',
    (x) =>
      x.otel.resourceSpans[0].scopeSpans[0].spans.push({
        ...x.otel.resourceSpans[0].scopeSpans[0].spans[1],
        name: 'agent.ui.final_ambiguous',
      }),
  ],
];
for (const [i, [id, mutate]] of controls.entries())
  test('reject ' + id + ' ' + i, () => {
    const { x, sha } = sources.get(id);
    const changed = structuredClone(x);
    mutate(changed);
    assert.equal(
      projectMissing(changed, sha, () => assert.fail('should not emit')),
      false,
    );
  });
test('SDK interval or task.turn alone cannot supply a product submission timestamp', () => {
  const x = {
    schema: 'cindy-engine-resource-concurrency',
    sessions: [{ sendToTerminalMs: 5, terminal: 'completed' }],
  };
  assert.equal(
    projectMissing(x, 'a'.repeat(64), () => assert.fail()),
    false,
  );
});
