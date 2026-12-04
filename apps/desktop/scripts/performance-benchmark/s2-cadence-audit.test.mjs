import assert from 'node:assert/strict';
import test from 'node:test';
import { auditCadenceRow } from './s2-cadence-audit.mjs';

function example() {
  const requestId = '0aaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const sequence = (start) =>
    Array.from({ length: 8 }, (_, i) => ({ ordinal: i + 1, atMs: start + i }));
  const row = {
    engine: 'pi',
    sessionId: 's',
    attemptId: 'a',
    ui: { streamCadence: {} },
    cadence: {
      persistId: 'p',
      ambiguous: false,
      requestKey: requestId.replaceAll('-', ''),
      received: sequence(20),
      visible: sequence(30),
    },
  };
  return {
    row,
    requests: [
      {
        engine: 'pi',
        windowAttemptId: 'a',
        requestId,
        status: 200,
        finishedAtMs: 2_000_000,
        closedBeforeFinish: false,
        cadenceWrites: sequence(1_000_000),
      },
    ],
  };
}

test('uses separate source and renderer clocks and retains merged DOM and missing presentation', () => {
  const { row, requests } = example();
  row.cadence.visible[0].atMs = row.cadence.visible[1].atMs;
  const result = auditCadenceRow(row, requests);
  assert.equal(result.distinctDomIntervalsMs.length, 6);
  assert.equal(result.ingressToVisibleMs[0], 11);
  assert.equal(result.presentationMs, null);
  assert.equal(result.finalLayout, null);
});
for (const [name, change] of [
  [
    'wrong attempt',
    (_r, h) => {
      h[0].windowAttemptId = 'b';
    },
  ],
  [
    'wrong engine',
    (_r, h) => {
      h[0].engine = 'claude-code';
    },
  ],
  ['full snapshot taken after live deadline', r => { r.cadenceWait = {status:'deadline-expired'}; }],
  ['new capture without wait receipt', r => { r.cadence.finalRow = {reason:'in-viewport'}; }],
  ['duplicate response', (_r, h) => h.push({ ...h[0] })],
  ['incomplete write', (_r, h) => h[0].cadenceWrites.pop()],
  [
    'duplicate ordinal',
    (r) => {
      r.cadence.received[2].ordinal = 2;
    },
  ],
  [
    'DOM preceding ingress',
    (r) => {
      r.cadence.visible[0].atMs = 1;
    },
  ],
  [
    'ambiguous row',
    (r) => {
      r.cadence.ambiguous = true;
    },
  ],
  [
    'missing row ID',
    (r) => {
      r.cadence.persistId = null;
    },
  ],
  [
    'nonfinite timestamp',
    (r) => {
      r.cadence.received[0].atMs = NaN;
    },
  ],
]) {
  test('rejects ' + name, () => {
    const { row, requests } = example();
    change(row, requests);
    assert.throws(() => auditCadenceRow(row, requests));
  });
}
