import assert from 'node:assert/strict';
import test from 'node:test';
import { projectMissing } from './report-missing-cde.mjs';
const sha = 'a'.repeat(64);
const project = (x) => {
  const rows = [];
  projectMissing(x, sha, (...row) => rows.push(row));
  return rows;
};
test('complete Desktop recordings contribute once per recording/outcome and reject duplicate span identities', () => {
  const request = {
    name: 'gen_ai.upstream.responses_request',
    traceId: 'a'.repeat(32),
    spanId: '1'.repeat(16),
    status: { code: 1 },
    attributes: [
      { key: 'gen_ai.request_start_observed', value: { doubleValue: 1 } },
      { key: 'gen_ai.upstream.response_body_bytes', value: { doubleValue: 51 } },
      { key: 'gen_ai.upstream.dispatch_to_first_body_chunk_ms', value: { doubleValue: 7 } },
    ],
  };
  const spans = [request, { ...request, spanId: '2'.repeat(16) }];
  const report = {
    reportId: 'fixture',
    partial: false,
    droppedEvents: 0,
    otel: { droppedSpans: 0, incompleteSpans: 0, resourceSpans: [{ scopeSpans: [{ spans }] }] },
  };
  assert.deepEqual(
    project(report).map(([id, d]) => [id, d.count]),
    [
      ['H7.body', 2],
      ['H7.firstByte', 2],
    ],
  );
  spans.push(request);
  assert.deepEqual(project(report), []);
});
test('C2 uses the byte tier and the same accepted payload interval as C4, excluding warmup', () => {
  const id = 'cde-c4-1-10000';
  const sample = {
    id,
    countInputs: {},
    index: 1,
    inputBytes: 40000,
    target: 10000,
    fetchEntries: 1,
    terminal: 'accepted-by-fixture',
    serializedSha256: sha,
    serializedBytes: 41000,
    calls: [{ id, intact: true, wireSha256: sha, wireBytes: 41000, receivedUserBytes: 40000 }],
    totalSpans: [
      {
        requestId: id,
        name: 'context_restore_to_payload_ready',
        startMs: 3,
        endMs: 5,
        elapsedMs: 2,
      },
    ],
  };
  assert.deepEqual(project(sample)[0][1].points, [[40000, 2]]);
  for (const changed of [
    { index: 0 },
    { calls: [] },
    { serializedSha256: 'other' },
    { totalSpans: [...sample.totalSpans, ...sample.totalSpans] },
  ])
    assert.deepEqual(project({ ...sample, ...changed }), []);
});
test('D5 requires intact recovery and delivery of the same tool result', () => {
  const id = 'tool-recovery';
  const sample = {
    id,
    responseId: id,
    profileRole: 'functional',
    terminal: 'accepted-by-fixture',
    fetchEntries: 1,
    truncated: false,
    compacted: false,
    toolBytes: 65536,
    toolSha256: sha,
    calls: [{ id, intact: true, toolContentSha256: sha, toolContentBytes: 65536 }],
    appendToNextContext: { requestId: id, startMs: 1, endMs: 3, restoredToolSha256: sha },
  };
  assert.equal(project(sample)[0][1].median, 2);
  assert.deepEqual(project({ ...sample, truncated: true }), []);
  assert.deepEqual(project({ ...sample, responseId: 'foreign' }), []);
});
test('E2 requires a single completed fixed-summary request in its own operation', () => {
  const sample = {
    kind: 'pi-sdk-summary-http-cycle',
    version: 1,
    operation: 'a',
    source: 'undici-sendHeaders-to-trailers',
    terminal: 'fixed-summary-verified',
    receipts: [{ operation: 'a', valid: true, requestBodySha256: sha }],
    httpCycles: [{ startMs: 8, endMs: 10 }],
  };
  assert.equal(project(sample)[0][1].median, 2);
  for (const changed of [
    { operation: 'b' },
    { httpCycles: [] },
    { httpCycles: [{ startMs: 9, endMs: 8 }] },
  ])
    assert.deepEqual(project({ ...sample, ...changed }), []);
});
test('headers are insufficient for first byte, and a verified empty body is zero bytes', () => {
  const fields = {
    'gen_ai.request_start_observed': 1,
    'gen_ai.upstream.http_status': 400,
    'gen_ai.upstream.response_body_bytes': 0,
    'gen_ai.upstream.headers_ms': 15,
  };
  const span = {
    name: 'gen_ai.upstream.responses_request',
    status: { code: 2 },
    attributes: Object.entries(fields).map(([key, doubleValue]) => ({
      key,
      value: { doubleValue },
    })),
  };
  const sample = {
    kind: 'cindy-responses-body-fixture',
    version: 1,
    requestsReceived: 1,
    incompleteSpans: 0,
    droppedSpans: 0,
    scenario: 'error-empty',
    resourceSpans: [{ scopeSpans: [{ spans: [span] }] }],
  };
  assert.deepEqual(
    project(sample).map(([id]) => id),
    ['H7.body'],
  );
  assert.deepEqual(project({ ...sample, incompleteSpans: 1 }), []);
  span.attributes.push({ key: 'gen_ai.upstream.response_body_bytes', value: { doubleValue: 6 } });
  assert.deepEqual(project(sample), []);
});
