import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { createWorkloadProvider } from './fault-workload-provider.mjs';
// Integration: real loopback boundary. Regression: begin(newId) then restore cleared old
// timer without closing old response. Existing native smoke restored before begin.
// Smallest input is an unfinished old delay, a new operation, then owner restore.
test('restore closes all owned old delayed and new hanging requests without relabelling', async () => {
  const rows = [],
    waiters = [];
  const provider = await createWorkloadProvider({
    ownerId: 'test-owner',
    runId: 'test-run',
    processInstanceId: 'test-runtime',
    clockDomain: 'test-driver-clock',
    onReceipt: (r) => {
      rows.push(r);
      for (const w of waiters.splice(0)) w();
    },
  });
  const wait = async (predicate) => {
    while (!predicate()) await new Promise((resolve) => waiters.push(resolve));
  };
  const send = () =>
    new Promise((resolve) => {
      const req = request(provider.url + '/chat/completions', { method: 'POST' }, (res) => {
        res.resume();
        res.once('end', () => resolve('ended'));
        res.once('close', () => resolve('closed'));
      });
      req.on('error', () => resolve('closed'));
      req.end('{}');
    });
  try {
    provider.begin({ id: 'old', fault: { kind: 'delay', delayMs: 30000 } });
    const old = send();
    await wait(() => rows.some((r) => r.operationId === 'old' && r.boundary === 'fault-applied'));
    provider.begin({ id: 'new', fault: { kind: 'hang' } });
    const next = send();
    await wait(() => rows.some((r) => r.operationId === 'new' && r.boundary === 'fault-applied'));
    const restoreStarted = performance.now();
    const restored = await provider.restore();
    assert.equal(restored.restored, true);
    assert.equal(restored.confirmed, true);
    assert.equal(restored.requestOnly, false);
    assert.equal(restored.ownerId, 'test-owner');
    assert.equal(restored.processInstanceId, 'test-runtime');
    assert.equal(restored.clockDomain, 'test-driver-clock');
    assert(restored.monotonicMs >= restoreStarted && restored.monotonicMs <= performance.now());
    assert.equal(await old, 'closed');
    assert.equal(await next, 'closed');
    assert.equal(rows.filter((r) => r.boundary === 'request-closed').length, 2);
    assert.deepEqual(
      rows
        .filter((r) => r.boundary === 'request-closed')
        .map((r) => r.operationId)
        .sort(),
      ['new', 'old'],
    );
    assert.equal(rows.at(-1).pendingRequests, 0);
    provider.begin({ id: 'recovery', stream: { chunks: 3, chunkBytes: 12, intervalMs: 1 } });
    assert.equal(await send(), 'ended');
    const stream = rows.find((r) => r.boundary === 'stream-window');
    assert.equal(stream.chunks, 3);
    assert(stream.lastMonotonicMs > stream.firstMonotonicMs);
  } finally {
    await provider.close();
  }
});
