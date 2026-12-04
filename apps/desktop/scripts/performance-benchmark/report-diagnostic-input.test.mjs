import test from 'node:test';
import assert from 'node:assert/strict';
import { adapt } from './report-adapters.mjs';

const raw = {
  role: 'diagnostic',
  index: 0,
  server: { pid: 31 },
  calls: [{ label: 'first', requestId: 2, replyId: 2, elapsedMs: 5, status: 'ok' }],
  observedStdoutResponseIds: [2],
  startup: { createToFirstDoneMs: 10 },
};
const sha = 'a'.repeat(64);
const proof = { scene: 'host-stdio' };
const fields = (input, source) => adapt(input, sha, {}, source).rows.map(row => row.id);

test('host stdio requires a pinned profile and one matching stdout result', () => {
  assert.deepEqual(fields(raw), []);
  assert.deepEqual(fields(raw, proof), ['D1.rpc', 'D2.coldCall']);
  assert.deepEqual(fields({ ...raw, observedStdoutResponseIds: [2, 2] }, proof), []);
  assert.deepEqual(fields({ ...raw, calls: [{ ...raw.calls[0], replyId: 3 }] }, proof), []);
});
