import assert from 'node:assert/strict';
import { test } from 'node:test';
import { closeHostOwners, registerHostOwnerLifecycle, retireHostOwners } from './owner-lifecycle.ts';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test('retire drains every registered owner in order and reports failures after all ran', async () => {
  const host = {};
  const order: string[] = [];
  registerHostOwnerLifecycle(host, { retire: async () => { order.push('a'); throw new Error('a failed'); } });
  registerHostOwnerLifecycle(host, { retire: async () => { order.push('b'); } });
  await assert.rejects(retireHostOwners(host), /a failed/);
  assert.deepEqual(order, ['a', 'b']);
  await retireHostOwners({});
});

test('close runs each owner close once without retiring again and never rejects', async () => {
  const host = {};
  const order: string[] = [];
  const closed = deferred();
  const errors: unknown[] = [];
  registerHostOwnerLifecycle(host, {
    retire: async () => { order.push('retire'); },
    close: async () => { order.push('close'); await closed.promise; order.push('closed'); throw new Error('close failed'); },
  });
  const closing = closeHostOwners(host, error => errors.push(error));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order, ['close']);
  closed.resolve();
  await closing;
  assert.deepEqual(order, ['close', 'closed']);
  assert.equal(errors.length, 1);
  await closeHostOwners(host);
  await retireHostOwners(host);
  assert.deepEqual(order, ['close', 'closed']);
});

test('an unregistered owner is neither retired nor closed and hosts stay separate', async () => {
  const host = {};
  const other = {};
  const order: string[] = [];
  const off = registerHostOwnerLifecycle(host, { retire: async () => { order.push('host'); }, close: async () => { order.push('host-close'); } });
  registerHostOwnerLifecycle(other, { retire: async () => { order.push('other'); } });
  off();
  await retireHostOwners(host);
  await closeHostOwners(host);
  assert.deepEqual(order, []);
  await retireHostOwners(other);
  assert.deepEqual(order, ['other']);
});
