import assert from 'node:assert/strict';
import test from 'node:test';
import { createHostShareAccess, type ScopedShareRuntime } from './providerShareAccessCore.ts';

function fakeRuntime(tag: string) {
  const state = {
    current: true, received: new Set<() => void>(), owned: new Set<() => void>(), captures: 0, reads: 0,
    slow: null as PromiseWithResolvers<void> | null,
  };
  const runtime = {
    current: () => state.current,
    receivedShares: {
      list: () => [{ shareId: tag }],
      accessEpoch: () => 7,
      state: () => 'confirmed' as const,
      removed: (shareId: string) => shareId === `${tag}-gone`,
      onChanged(listener: () => void) { state.received.add(listener); return () => { state.received.delete(listener); }; },
      requests: { tag },
      snapshot: (recovery?: unknown) => ({ tag, recovery: recovery ?? null }),
      reads: {
        changeSequence: () => tag.length,
        resolveWhenReady: async (agentDeviceId: string) => `${tag}:${agentDeviceId}`,
      },
    },
    shareDirectory: {
      captureShareGuestAccess(shareId: string) {
        state.captures++;
        return { shareId, memberId: 'm', hostDeviceId: 'h', accessEpoch: 1, refusal: 0, revocation: {} as never, assertCurrent() {} };
      },
      async readCatalog(_shareId: string, _args: unknown[], guard: { assertCurrent(): void }) {
        state.reads++;
        guard.assertCurrent();
        return { ok: true } as never;
      },
      async readModelSource(_shareId: string, _channel: string, _args: unknown[], guard: { assertCurrent(): void }) {
        state.reads++;
        await state.slow?.promise;
        guard.assertCurrent();
        return { ok: true } as never;
      },
    },
    owned: {
      loaded: () => [{ shareId: tag }] as never,
      onChanged(listener: () => void) { state.owned.add(listener); return () => { state.owned.delete(listener); }; },
    },
  } as unknown as ScopedShareRuntime;
  return { runtime, state };
}

function harness() {
  let live: ScopedShareRuntime | null = null;
  const listeners = new Set<() => void>();
  const access = createHostShareAccess({
    live: () => live,
    onRuntimeChanged(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  });
  const swap = (next: ScopedShareRuntime | null) => { live = next; for (const listener of [...listeners]) listener(); };
  return { access, swap, listeners };
}

const expired = /Provider share scope changed/;

test('accessors are null until a scope is live and while the live scope is stale', () => {
  const { access, swap } = harness();
  assert.equal(access.receivedShares(), null);
  assert.equal(access.shareDirectory(), null);
  assert.equal(access.ownedShares(), null);
  const a = fakeRuntime('a');
  swap(a.runtime);
  assert.deepEqual(access.receivedShares()!.list(), [{ shareId: 'a' }]);
  assert.deepEqual(access.ownedShares(), [{ shareId: 'a' }]);
  a.state.current = false;
  assert.equal(access.receivedShares(), null, 'a hold or account change makes the scope stale');
  assert.equal(access.shareDirectory(), null);
  assert.equal(access.ownedShares(), null);
});

test('a view or capture taken in one scope refuses after the scope changes', async () => {
  const { access, swap } = harness();
  const a = fakeRuntime('a');
  swap(a.runtime);
  const received = access.receivedShares()!;
  const directory = access.shareDirectory()!;
  const captured = directory.captureShareGuestAccess('s1');
  captured.assertCurrent();
  assert.deepEqual([received.removed('a-gone'), received.removed('s1')], [true, false]);
  swap(fakeRuntime('b').runtime);
  assert.throws(() => captured.assertCurrent(), expired, 'capture from the old scope');
  assert.throws(() => received.list(), expired);
  assert.throws(() => received.accessEpoch('s1'), expired);
  assert.equal(received.state(), 'unavailable', 'state degrades instead of reporting the old scope');
  assert.equal(received.removed('a-gone'), false, 'the old scope never marks a share removed');
  assert.throws(() => directory.captureShareGuestAccess('s1'), expired);
  await assert.rejects(async () => directory.readCatalog('s1', [], { signal: new AbortController().signal, assertCurrent() {} }), expired);
  assert.equal(a.state.captures, 1, 'no capture reaches the old scope after the change');
});

test('a scope that goes stale mid-read fails the read guard', async () => {
  const { access, swap } = harness();
  const a = fakeRuntime('a');
  swap(a.runtime);
  const directory = access.shareDirectory()!;
  const guard = { signal: new AbortController().signal, assertCurrent() {} };
  a.state.slow = Promise.withResolvers<void>();
  const inFlight = directory.readModelSource('s1', 'maker:get-capabilities', ['codex'], guard);
  a.state.current = false;
  a.state.slow.resolve();
  await assert.rejects(inFlight, expired);
  assert.equal(a.state.reads, 1);
  await assert.rejects(async () => directory.readCatalog('s1', [], guard), expired);
  await assert.rejects(async () => directory.readModelSource('s1', 'maker:get-capabilities', ['codex'], guard), expired);
  assert.equal(a.state.reads, 1);
});

test('change subscriptions follow the live scope and ignore the retired one', () => {
  const { access, swap, listeners } = harness();
  const a = fakeRuntime('a'), b = fakeRuntime('b');
  swap(a.runtime);
  const owned: number[] = [], received: number[] = [];
  const stopOwned = access.onOwnedChanged(() => owned.push(1));
  const stopReceived = access.onReceivedChanged(() => received.push(1));
  for (const fire of a.state.owned) fire();
  for (const fire of a.state.received) fire();
  assert.deepEqual([owned.length, received.length], [1, 1]);
  swap(b.runtime);
  assert.deepEqual([owned.length, received.length], [2, 2], 'a scope change is itself a change');
  assert.equal(a.state.owned.size + a.state.received.size, 0, 'detached from the retired scope');
  b.state.current = false;
  for (const fire of b.state.owned) fire();
  assert.equal(owned.length, 2, 'a stale scope does not notify');
  stopOwned();
  stopReceived();
  assert.equal(b.state.owned.size + b.state.received.size, 0);
  assert.equal(listeners.size, 0);
});

test('guest request access is pinned to the scope it was read from', () => {
  const { access, swap } = harness();
  const a = fakeRuntime('a');
  swap(a.runtime);
  const view = access.receivedShares()!;
  assert.deepEqual(view.requests(), { tag: 'a' });
  swap(fakeRuntime('b').runtime);
  assert.throws(() => view.requests(), expired);
  assert.deepEqual(access.receivedShares()!.requests(), { tag: 'b' });
});

test('guest snapshots and read helpers stay pinned to the scope they were read from', async () => {
  const { access, swap } = harness();
  swap(fakeRuntime('a').runtime);
  const view = access.receivedShares()!;
  const recovery = { ownerStamp: { dataOwnerId: 'u', ownerGeneration: 1 }, regions: [] };
  assert.deepEqual(view.snapshot(recovery), { tag: 'a', recovery });
  const reads = view.reads();
  assert.equal(reads.changeSequence(), 1);
  assert.equal(await reads.resolveWhenReady('provider-share:x', { retryDirectory: true }), 'a:provider-share:x');
  swap(fakeRuntime('bb').runtime);
  assert.throws(() => view.snapshot(), expired);
  assert.throws(() => view.reads(), expired);
  assert.throws(() => reads.changeSequence(), expired, 'a helper taken earlier does not follow the new scope');
  assert.throws(() => reads.resolveWhenReady('provider-share:x', { retryDirectory: true }), expired);
  assert.equal(access.receivedShares()!.reads().changeSequence(), 2);
});
