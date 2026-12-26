import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProviderShareReceived } from '@cindy/device-link';
import type { HostShareExecutorLink } from './providerShareExecutorLinkContract.js';
import {
  createProviderShareGuestExecutionBindings,
  PROVIDER_SHARE_GUEST_EXECUTION_CORE_NOTES,
  type GuestExecutionCrossRegionLive,
  type GuestExecutionDeviceLink,
  type GuestExecutionSession,
} from './providerShareGuestExecutionCore.js';

function makeShare(shareId: string, region: 'cn' | 'global', status: ProviderShareReceived['status'] = 'active'): ProviderShareReceived {
  return {
    shareId,
    memberId: `member-${shareId}`,
    owner: { displayName: 'Owner', avatarUrl: null, region },
    providerId: 'anthropic',
    providerLabel: 'Anthropic',
    hostDeviceId: `owner-${shareId}`,
    deviceName: 'Owner Mac',
    hostOnline: true,
    hostCapable: true,
    status,
  };
}

function fakeLink(tag: string): HostShareExecutorLink {
  return {
    connectionStamp: () => tag,
    connect: async () => tag,
    send: async () => ({ ok: true, result: { tag } }),
    onPeerClosed: () => () => {},
  };
}

function makeSession(initialKey: string | null, initialShares: ProviderShareReceived[]) {
  let runtimeKey = initialKey;
  let shares = initialShares;
  let accessValid = true;
  const runtimeListeners = new Set<() => void>();
  const receivedListeners = new Set<() => void>();
  const session: GuestExecutionSession = {
    access: {
      shareDirectory: () => ({
        captureShareGuestAccess: shareId => ({
          shareId,
          memberId: `member-${shareId}`,
          hostDeviceId: `owner-${shareId}`,
          accessEpoch: 1,
          refusal: 0,
          revocation: { state: 'current' } as never,
          assertCurrent() {
            if (!accessValid) throw new Error('inner access expired');
          },
        }),
      }),
      receivedShares: () => ({ list: () => shares }),
      onReceivedChanged(listener) {
        receivedListeners.add(listener);
        return () => { receivedListeners.delete(listener); };
      },
    },
    lifecycle: {
      runtimeKey: () => runtimeKey,
      onRuntimeChanged(listener) {
        runtimeListeners.add(listener);
        return () => { runtimeListeners.delete(listener); };
      },
    },
  };
  return {
    session,
    setRuntimeKey(next: string | null) {
      runtimeKey = next;
      for (const listener of [...runtimeListeners]) listener();
    },
    setShares(next: ProviderShareReceived[]) {
      shares = next;
      for (const listener of [...receivedListeners]) listener();
    },
    invalidateAccess() { accessValid = false; },
    counts: () => ({ runtime: runtimeListeners.size, received: receivedListeners.size }),
  };
}

function makeLive() {
  const listeners = new Set<() => void>();
  const live: GuestExecutionCrossRegionLive = {
    onStateChanged(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  return {
    live,
    emit() { for (const listener of [...listeners]) listener(); },
    count: () => listeners.size,
  };
}

test('guest execution bindings stay lazy on construction and preserve stable link identity per scope', () => {
  assert.match(PROVIDER_SHARE_GUEST_EXECUTION_CORE_NOTES.dormant, /休眠/);
  const eager = () => { throw new Error('eager'); };
  assert.doesNotThrow(() => createProviderShareGuestExecutionBindings({
    writable: eager,
    held: eager,
    holdGeneration: eager,
    ownerScope: eager,
    realm: eager,
    session: eager,
    deviceLink: eager,
    crossRegion: eager,
    createCrossRegionLink: eager,
    changes: [eager],
  }));

  let writable = true;
  let held = false;
  let holdGeneration = 1;
  let ownerScope: string | null = 'owner-1';
  let realm: 'cn' | 'global' | null = 'global';
  const s1 = makeSession('rt-1', [makeShare('same-1', 'global'), makeShare('cross-1', 'cn')]);
  const s2 = makeSession('rt-2', [makeShare('same-1', 'global'), makeShare('cross-1', 'cn')]);
  let activeSession: GuestExecutionSession | null = s1.session;
  let sameCreates = 0;
  let crossCreates = 0;
  const dl1: GuestExecutionDeviceLink = { createShareExecutorLink: () => fakeLink(`dl1-${++sameCreates}`) };
  const dl2: GuestExecutionDeviceLink = { createShareExecutorLink: () => fakeLink(`dl2-${++sameCreates}`) };
  let activeDl: GuestExecutionDeviceLink | null = dl1;
  const l1 = makeLive();
  const l2 = makeLive();
  let activeLive: { readonly live: GuestExecutionCrossRegionLive } | null = { live: l1.live };
  let crossOnline = true;
  let lastCrossInput: { current(): boolean; assertWritable(): void; isSameRegionShare(id: string): boolean } | null = null;

  const bindings = createProviderShareGuestExecutionBindings({
    writable: () => writable,
    held: () => held,
    holdGeneration: () => holdGeneration,
    ownerScope: () => ownerScope,
    realm: () => realm,
    session: () => activeSession,
    deviceLink: () => activeDl,
    crossRegion: () => activeLive,
    createCrossRegionLink(input) {
      lastCrossInput = input;
      const link = fakeLink(`cross-${++crossCreates}`);
      return { link, crossRegion: () => (input.current() && crossOnline ? link : null) };
    },
    changes: [],
  });

  assert.equal(bindings.sameRegion('same-1'), true);
  assert.equal(bindings.sameRegion('cross-1'), false);
  assert.equal(bindings.sameRegion('unknown'), false);

  const linkA = bindings.link();
  const linkB = bindings.link();
  assert.ok(linkA);
  assert.equal(linkA, linkB);
  assert.equal(sameCreates, 1);

  const crossA = bindings.crossRegion();
  const crossB = bindings.crossRegion();
  assert.ok(crossA);
  assert.equal(crossA, crossB);
  assert.equal(crossCreates, 1);
  assert.equal(lastCrossInput!.isSameRegionShare('same-1'), true);
  assert.equal(lastCrossInput!.isSameRegionShare('cross-1'), false);

  const access = bindings.shareDirectory()!.captureShareGuestAccess('same-1');
  access.assertCurrent();

  activeDl = dl2;
  const linkC = bindings.link();
  assert.ok(linkC);
  assert.notEqual(linkC, linkA);
  assert.equal(sameCreates, 2);

  s1.setRuntimeKey('rt-1b');
  assert.throws(() => access.assertCurrent());
  const linkD = bindings.link();
  assert.notEqual(linkD, linkC);
  const crossC = bindings.crossRegion();
  assert.notEqual(crossC, crossA);
  assert.equal(crossCreates, 2);

  holdGeneration = 2;
  held = true;
  assert.equal(bindings.writable(), false);
  assert.equal(bindings.link(), null);
  assert.equal(bindings.crossRegion(), null);
  assert.equal(bindings.sameRegion('same-1'), false);
  assert.equal(bindings.shareDirectory(), null);
  assert.equal(lastCrossInput!.current(), false);
  assert.throws(() => lastCrossInput!.assertWritable());

  held = false;
  const crossD = bindings.crossRegion();
  assert.ok(crossD);
  assert.notEqual(crossD, crossC);

  activeLive = { live: l2.live };
  const crossE = bindings.crossRegion();
  assert.ok(crossE);
  assert.notEqual(crossE, crossD);

  crossOnline = false;
  assert.equal(bindings.crossRegion(), null);
  crossOnline = true;

  ownerScope = 'owner-2';
  const crossF = bindings.crossRegion();
  assert.notEqual(crossF, crossE);

  realm = 'cn';
  assert.equal(bindings.sameRegion('same-1'), false);
  assert.equal(bindings.sameRegion('cross-1'), true);

  activeSession = s2.session;
  const access2 = bindings.shareDirectory()!.captureShareGuestAccess('cross-1');
  access2.assertCurrent();
  writable = false;
  assert.throws(() => access2.assertCurrent());

  bindings.close();
  writable = true;
  assert.equal(bindings.writable(), false);
  assert.equal(bindings.link(), null);
  assert.equal(bindings.crossRegion(), null);
  assert.equal(bindings.shareDirectory(), null);
});

test('dynamic invalidation bridges late-attached session and cross-region live, isolates errors, and unsubscribes cleanly', () => {
  const outerListeners = new Set<() => void>();
  const emitOuter = () => { for (const listener of [...outerListeners]) listener(); };
  const s1 = makeSession('rt-1', [makeShare('same-1', 'global')]);
  const s2 = makeSession('rt-2', [makeShare('same-1', 'global')]);
  const l1 = makeLive();
  const l2 = makeLive();

  let activeSession: GuestExecutionSession | null = null;
  let activeLive: { readonly live: GuestExecutionCrossRegionLive } | null = null;

  const bindings = createProviderShareGuestExecutionBindings({
    writable: () => true,
    held: () => false,
    holdGeneration: () => 1,
    ownerScope: () => 'owner-1',
    realm: () => 'global',
    session: () => activeSession,
    deviceLink: () => null,
    crossRegion: () => activeLive,
    changes: [
      listener => {
        outerListeners.add(listener);
        return () => { outerListeners.delete(listener); };
      },
    ],
  });

  assert.equal(outerListeners.size, 0);

  let received = 0;
  const offBad = bindings.changes[0]!(() => { throw new Error('boom'); });
  const offGood = bindings.changes[0]!(() => { received++; });
  assert.equal(outerListeners.size, 1);

  activeSession = s1.session;
  activeLive = { live: l1.live };
  bindings.sync();
  assert.equal(received, 0);
  assert.deepEqual(s1.counts(), { runtime: 1, received: 1 });
  assert.equal(l1.count(), 1);

  s1.setShares([]);
  assert.equal(received, 1);
  s1.setRuntimeKey('rt-1b');
  assert.equal(received, 2);
  l1.emit();
  assert.equal(received, 3);
  emitOuter();
  assert.equal(received, 4);

  activeSession = s2.session;
  activeLive = { live: l2.live };
  bindings.sync();
  assert.equal(received, 5);
  assert.deepEqual(s1.counts(), { runtime: 0, received: 0 });
  assert.equal(l1.count(), 0);
  assert.deepEqual(s2.counts(), { runtime: 1, received: 1 });
  assert.equal(l2.count(), 1);

  offBad();
  offGood();
  assert.equal(outerListeners.size, 0);
  assert.deepEqual(s2.counts(), { runtime: 0, received: 0 });
  assert.equal(l2.count(), 0);

  const offAfter = bindings.changes[0]!(() => { received++; });
  assert.equal(outerListeners.size, 1);
  bindings.close();
  assert.equal(outerListeners.size, 0);
  assert.deepEqual(s2.counts(), { runtime: 0, received: 0 });
  assert.equal(l2.count(), 0);
  offAfter();
});

test('crossRegion live swap notifies extraChanges, throwing getters still invalidate, and failed or reentrant subscribes leak nothing', () => {
  const outerListeners = new Set<() => void>();
  const emitOuter = () => { for (const listener of [...outerListeners]) listener(); };
  const s1 = makeSession('rt-1', [makeShare('cross-1', 'cn')]);
  const l1 = makeLive();
  const l2 = makeLive();
  let activeLive: { readonly live: GuestExecutionCrossRegionLive } | null = { live: l1.live };
  let throwInGetter = false;
  let extraHits = 0;
  let allHits = 0;
  let crossCreates = 0;

  const bindings = createProviderShareGuestExecutionBindings({
    writable: () => {
      if (throwInGetter) throw new Error('scope getter failed');
      return true;
    },
    held: () => false,
    holdGeneration: () => 1,
    ownerScope: () => 'owner-1',
    realm: () => 'global',
    session: () => s1.session,
    deviceLink: () => null,
    crossRegion: () => activeLive,
    createCrossRegionLink(input) {
      const link = fakeLink(`cross-${++crossCreates}`);
      for (const sub of input.extraChanges) sub(() => { extraHits++; });
      return { link, crossRegion: () => (input.current() ? link : null) };
    },
    changes: [
      listener => {
        outerListeners.add(listener);
        return () => { outerListeners.delete(listener); };
      },
    ],
  });

  const off = bindings.changes[0]!(() => { allHits++; });
  const firstCross = bindings.crossRegion();
  assert.ok(firstCross);
  assert.equal(extraHits, 0);

  activeLive = { live: l2.live };
  bindings.sync();
  assert.equal(extraHits, 1);
  assert.equal(allHits, 1);

  activeLive = null;
  bindings.sync();
  assert.equal(extraHits, 2);
  assert.equal(allHits, 2);

  activeLive = { live: l2.live };
  assert.ok(bindings.crossRegion());
  throwInGetter = true;
  assert.doesNotThrow(() => emitOuter());
  assert.equal(allHits, 3);
  assert.equal(bindings.writable(), false);
  assert.equal(bindings.crossRegion(), null);
  throwInGetter = false;
  off();
  bindings.close();

  let rolledBackOuter = 0;
  const failingOuter = createProviderShareGuestExecutionBindings({
    writable: () => true,
    held: () => false,
    holdGeneration: () => 1,
    ownerScope: () => 'owner-1',
    realm: () => 'global',
    session: () => null,
    deviceLink: () => null,
    changes: [
      () => () => { rolledBackOuter++; },
      () => { throw new Error('second subscribe failed'); },
    ],
  });
  assert.throws(() => failingOuter.changes[0]!(() => {}), /second subscribe failed/);
  assert.equal(rolledBackOuter, 1);

  let reentrantClosed = 0;
  const reentrant = createProviderShareGuestExecutionBindings({
    writable: () => true,
    held: () => false,
    holdGeneration: () => 1,
    ownerScope: () => 'owner-1',
    realm: () => 'global',
    session: () => null,
    deviceLink: () => null,
    changes: [
      listener => {
        reentrant.close();
        listener();
        return () => { reentrantClosed++; };
      },
    ],
  });
  let reentrantHits = 0;
  reentrant.changes[0]!(() => { reentrantHits++; });
  assert.equal(reentrantClosed, 1);
  assert.equal(reentrantHits, 0);
});
