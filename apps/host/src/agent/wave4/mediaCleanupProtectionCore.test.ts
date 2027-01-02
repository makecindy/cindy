import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCleanupProtection } from './mediaCleanupProtectionCore.js';

const hash = (n: number) => String(n).repeat(64).slice(0, 64);
const url = (n: number) => 'cindy-media://blob/' + hash(n) + '.png';

function fixture() {
  const state = {
    revision: 3, pending: 0, failed: false, memory: [JSON.stringify([{ attachments: [url(6)] }])],
    drafts: [url(2)], deliveries: [JSON.stringify([url(3)])], queued: [url(4)], current: 0,
  };
  const protect = createCleanupProtection({
    current: () => { state.current++; },
    queued: async () => state.queued,
    drafts: () => state.drafts,
    deliveries: () => state.deliveries,
    queue: () => ({ revision: state.revision, pending: state.pending, failed: state.failed, texts: state.memory }),
    hashes: texts => texts.flatMap(text => [...text.matchAll(/[0-9]{64}/g)].map(match => match[0])),
  });
  return { state, protect };
}

test('settled queue, drafts and in-flight plugin deliveries make a complete live set', async () => {
  const f = fixture();
  const result = await f.protect([url(1)]);
  assert.equal(result.complete, true);
  assert.deepEqual([...result.live].sort(), [1, 2, 3, 4, 6].map(hash));
  result.assertCurrent();
  assert.ok(f.state.current >= 3);
});

test('an unsaved queue change makes protection incomplete', async () => {
  const f = fixture();
  f.state.pending = 1;
  assert.equal((await f.protect([])).complete, false);
});

test('a failed queue save keeps protection incomplete even with nothing pending', async () => {
  const f = fixture();
  f.state.failed = true;
  assert.equal((await f.protect([])).complete, false);
  f.state.failed = false;
  const result = await f.protect([]);
  assert.equal(result.complete, true);
  f.state.failed = true;
  assert.throws(() => result.assertCurrent(), /PRECONDITION_FAILED/);
});

test('media held only by the live queue is protected and a new reference invalidates the cleanup', async () => {
  const f = fixture();
  const result = await f.protect([]);
  assert.ok(result.live.has(hash(6)));
  f.state.memory = [JSON.stringify([{ steering: url(6) }]), JSON.stringify({ recovery: url(4) })];
  result.assertCurrent();
  f.state.memory = [...f.state.memory, JSON.stringify({ scheduled: url(7) })];
  assert.throws(() => result.assertCurrent(), /PRECONDITION_FAILED/);
});

for (const change of ['queue', 'draft', 'delivery'] as const) {
  test('a ' + change + ' change after capture invalidates every later deletion', async () => {
    const f = fixture();
    const result = await f.protect([]);
    assert.equal(result.complete, true);
    if (change === 'queue') f.state.revision++;
    if (change === 'draft') f.state.drafts = [...f.state.drafts, url(5)];
    if (change === 'delivery') f.state.deliveries = [];
    assert.throws(() => result.assertCurrent(), /PRECONDITION_FAILED/);
  });
}
