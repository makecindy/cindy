import assert from 'node:assert/strict';
import test from 'node:test';
import { createProviderGroupHostOwner } from './hostOwnerCore.ts';

function harness() {
  const state = {
    identity: ['owner-a', 1] as readonly unknown[] | null,
    opened: [] as { lifetime: AbortSignal; identity: readonly unknown[]; closes: number; release: () => void }[],
    openError: null as Error | null,
    closeError: null as Error | null,
    holdClose: false,
    duringOpen: () => {},
    openFailures: [] as unknown[],
    closeFailures: [] as unknown[],
    listeners: new Set<() => void>(),
  };
  const owner = createProviderGroupHostOwner({
    identity: () => state.identity,
    open(lifetime, identity) {
      if (state.openError) throw state.openError;
      state.duringOpen();
      const gate = Promise.withResolvers<void>();
      if (!state.holdClose) gate.resolve();
      const entry = {
        lifetime, identity, closes: 0, release: () => gate.resolve(),
        async close() {
          entry.closes++;
          await gate.promise;
          if (state.closeError) throw state.closeError;
        },
      };
      state.opened.push(entry);
      return entry;
    },
    onInvalidated(listener) {
      state.listeners.add(listener);
      return () => { state.listeners.delete(listener); };
    },
    onOpenFailed: error => state.openFailures.push(error),
    onCloseFailed: error => state.closeFailures.push(error),
  });
  const invalidate = () => { for (const listener of state.listeners) listener(); };
  return { state, owner, invalidate };
}

test('an owner opens on demand, is kept while the account, DB and admission stay the same, and a new identity retires it', async () => {
  const { state, owner } = harness();
  assert.equal(state.opened.length, 0);
  const first = owner.current();
  assert.ok(first);
  assert.equal(owner.current(), first);
  state.identity = ['owner-a', 1];
  assert.equal(owner.current(), first);
  assert.equal(state.opened.length, 1);

  state.identity = ['owner-a', 2];
  const second = owner.current();
  assert.equal(state.opened[0]!.lifetime.aborted, true);
  assert.equal(second, null);
  await owner.drained();
  assert.equal(state.opened[0]!.closes, 1);
  const reopened = owner.current();
  assert.ok(reopened && reopened !== first);
  assert.deepEqual(state.opened[1]!.identity, ['owner-a', 2]);
});

test('while the retired owner is still closing no second owner opens, so only one writer exists at a time', async () => {
  const { state, owner } = harness();
  state.holdClose = true;
  const first = owner.current();
  assert.ok(first);
  state.identity = ['owner-b', 1];
  assert.equal(owner.current(), null);
  assert.equal(owner.current(), null);
  assert.equal(state.opened.length, 1);
  assert.equal(owner.live(), false);
  state.opened[0]!.release();
  await owner.drained();
  assert.ok(owner.current());
  assert.equal(state.opened.length, 2);
});

test('code reacting to the old owner being aborted cannot open a second owner before the old one has closed', async () => {
  const { state, owner } = harness();
  state.holdClose = true;
  owner.current();
  const reentered: unknown[] = [];
  state.opened[0]!.lifetime.addEventListener('abort', () => { reentered.push(owner.current()); });
  state.identity = ['owner-b', 1];
  assert.equal(owner.current(), null);
  assert.deepEqual(reentered, [null]);
  assert.equal(state.opened.length, 1);
  state.opened[0]!.release();
  await owner.drained();
  assert.ok(owner.current());
  assert.equal(state.opened.length, 2);
});

test('an invalidation event retires the owner at once, and a lost identity keeps it closed until it returns', async () => {
  const { state, owner, invalidate } = harness();
  owner.current();
  state.identity = null;
  invalidate();
  assert.equal(state.opened[0]!.lifetime.aborted, true);
  assert.equal(owner.live(), false);
  await owner.drained();
  assert.equal(owner.current(), null);
  state.identity = ['owner-a', 3];
  invalidate();
  assert.equal(state.opened.length, 1);
  assert.ok(owner.current());
  assert.equal(state.opened.length, 2);
});

test('an open failure or an identity that moves during open leaves no owner, and the next call opens normally', async () => {
  const { state, owner } = harness();
  state.openError = new Error('share runtime missing');
  assert.equal(owner.current(), null);
  assert.deepEqual(state.openFailures, [state.openError]);
  state.openError = null;
  state.duringOpen = () => { state.identity = ['owner-a', 9]; };
  assert.equal(owner.current(), null);
  assert.equal(state.opened[0]!.lifetime.aborted, true);
  state.duringOpen = () => {};
  await owner.drained();
  assert.ok(owner.current());
  assert.deepEqual(state.opened[1]!.identity, ['owner-a', 9]);
});

test('a failed close is reported without blocking the next owner, and dispose unsubscribes and never reopens', async () => {
  const { state, owner, invalidate } = harness();
  state.closeError = new Error('close failed');
  owner.current();
  state.identity = ['owner-a', 2];
  owner.sync();
  await owner.drained();
  assert.deepEqual(state.closeFailures, [state.closeError]);
  assert.ok(owner.current());
  state.closeError = null;
  await owner.dispose();
  assert.equal(state.opened[1]!.lifetime.aborted, true);
  assert.equal(state.listeners.size, 0);
  assert.equal(owner.current(), null);
  invalidate();
  assert.equal(state.opened.length, 2);
});
