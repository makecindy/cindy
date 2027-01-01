import assert from 'node:assert/strict';
import test from 'node:test';
import { providerShareHostPeer } from '@cindy/device-link';
import type { RemoteControlAccessScope } from '../../../desktop/src/main/device-link/remoteControlAccessCore.js';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import {
  createSharePeerOpenFlights,
  type SharePeerOpenConnectionIdentity,
  type SharePeerOpenFlightPorts,
} from './sharePeerOpenFlightCore.ts';

interface OpenAttempt {
  readonly wirePeer: string;
  readonly preSend: () => void;
  readonly deferred: PromiseWithResolvers<void>;
}

function createHarness() {
  let isCurrent = true;
  let canReg = true;
  let ownerScope = 'owner-1';
  let ownerLife = 1;
  let regionScope = 'cn\0wss://relay.cn';
  let holdGen: number | undefined = 0;
  let revocationStamp = 'rev-0';
  let revocationError: Error | null = null;
  const connectionA = { id: 'conn-a' };
  let connection: object = connectionA;
  let connectionEpoch = 1;
  const linkGenerations = new Map<string, number>();
  const closeEpochs = new Map<string, number>();
  const linkReady = new Map<string, boolean>();
  const linkRecovery = new Map<string, boolean>();
  const outboundClosed = new Map<string, boolean>();
  const accessListeners = new Set<(scope: RemoteControlAccessScope) => void>();
  const closeListeners = new Set<(wirePeer: string) => void>();
  const linkLostListeners = new Set<(wirePeer: string | null) => void>();
  const attempts: OpenAttempt[] = [];
  let autoCompleteOpen: ((wirePeer: string, preSend: () => void) => Promise<void>) | null = null;

  const identityOf = (wirePeer: string): SharePeerOpenConnectionIdentity => ({
    connection,
    connectionEpoch,
    peerLinkGeneration: linkGenerations.get(wirePeer) ?? 0,
    closeEpoch: closeEpochs.get(wirePeer) ?? 0,
  });

  const ports: SharePeerOpenFlightPorts = {
    current: () => isCurrent,
    canRegister: () => canReg,
    ownerScopeKey: () => ownerScope,
    ownerLifetime: () => ownerLife,
    readRegionScope: () => regionScope,
    profileHoldGeneration: () => holdGen,
    isLinkReady: wirePeer => linkReady.get(wirePeer) === true,
    needsLinkRecovery: wirePeer => linkRecovery.get(wirePeer) === true,
    isOutboundExplicitlyClosed: wirePeer => outboundClosed.get(wirePeer) === true,
    connectionIdentity: identityOf,
    readCloseEpoch: wirePeer => closeEpochs.get(wirePeer) ?? 0,
    captureShareRevocation: () => {
      if (revocationError) throw revocationError;
      const pinned = revocationStamp;
      return {
        stamp: pinned,
        assertCurrent() {
          if (revocationError) throw revocationError;
          if (revocationStamp !== pinned) throw createIpcError('PERMISSION_DENIED', 'revocation changed');
        },
      };
    },
    openLink: async (wirePeer, preSend) => {
      preSend();
      if (autoCompleteOpen) {
        await autoCompleteOpen(wirePeer, preSend);
        return;
      }
      const deferred = Promise.withResolvers<void>();
      attempts.push({ wirePeer, preSend, deferred });
      await deferred.promise;
      preSend();
    },
    onAccessChanged: listener => {
      accessListeners.add(listener);
      return () => { accessListeners.delete(listener); };
    },
    onSharePeerClosed: listener => {
      closeListeners.add(listener);
      return () => { closeListeners.delete(listener); };
    },
    onLinkLost: listener => {
      linkLostListeners.add(listener);
      return () => { linkLostListeners.delete(listener); };
    },
  };

  const flights = createSharePeerOpenFlights(ports);

  const acceptAttempt = (attempt: OpenAttempt) => {
    const nextGen = (linkGenerations.get(attempt.wirePeer) ?? 0) + 1;
    linkGenerations.set(attempt.wirePeer, nextGen);
    linkReady.set(attempt.wirePeer, true);
    linkRecovery.set(attempt.wirePeer, false);
    outboundClosed.set(attempt.wirePeer, false);
    attempt.deferred.resolve();
  };

  const waitForAttempts = async (count: number) => {
    for (let i = 0; i < 40 && attempts.length < count; i++) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.equal(attempts.length, count, `expected ${count} openLink attempts, got ${attempts.length}`);
  };

  return {
    flights,
    attempts,
    acceptAttempt,
    waitForAttempts,
    setCurrent(value: boolean) { isCurrent = value; },
    setCanRegister(value: boolean) { canReg = value; },
    setOwnerScope(value: string) { ownerScope = value; },
    setOwnerLifetime(value: number) { ownerLife = value; },
    setRegionScope(value: string) { regionScope = value; },
    setHoldGeneration(value: number | undefined) { holdGen = value; },
    setRevocationStamp(value: string) { revocationStamp = value; },
    setRevocationError(value: Error | null) { revocationError = value; },
    setConnection(next: object, epoch: number) { connection = next; connectionEpoch = epoch; },
    setLinkReady(wirePeer: string, value: boolean) { linkReady.set(wirePeer, value); },
    setNeedsRecovery(wirePeer: string, value: boolean) { linkRecovery.set(wirePeer, value); },
    setOutboundClosed(wirePeer: string, value: boolean) { outboundClosed.set(wirePeer, value); },
    setAutoCompleteOpen(fn: ((wirePeer: string, preSend: () => void) => Promise<void>) | null) { autoCompleteOpen = fn; },
    emitAccessChanged(scope: RemoteControlAccessScope) {
      for (const listener of [...accessListeners]) listener(scope);
    },
    emitSharePeerClosed(wirePeer: string) {
      closeEpochs.set(wirePeer, (closeEpochs.get(wirePeer) ?? 0) + 1);
      linkReady.set(wirePeer, false);
      for (const listener of [...closeListeners]) listener(wirePeer);
    },
    emitLinkLost(wirePeer: string | null) {
      if (wirePeer === null) {
        linkReady.clear();
      } else {
        linkReady.set(wirePeer, false);
      }
      for (const listener of [...linkLostListeners]) listener(wirePeer);
    },
  };
}

test('concurrent callers share a single handshake and skip openLink when link is already ready before send', { timeout: 10_000 }, async () => {
  const h = createHarness();
  const peer = providerShareHostPeer('share-1', 'owner-1');
  try {
    const resolveHost = (shareId: string) => (shareId === 'share-1' ? 'owner-1' : null);
    const p1 = h.flights.open({ peer, shareId: 'share-1', shareHostDeviceId: 'owner-1', check: () => {}, resolveShareHost: resolveHost });
    const p2 = h.flights.open({ peer, shareId: 'share-1', shareHostDeviceId: 'owner-1', check: () => {}, resolveShareHost: resolveHost });
    const p3 = h.flights.open({ peer, shareId: 'share-1', shareHostDeviceId: 'owner-1', check: () => {}, resolveShareHost: resolveHost });

    await h.waitForAttempts(1);
    h.acceptAttempt(h.attempts[0]!);
    await Promise.all([p1, p2, p3]);
    assert.equal(h.attempts.length, 1);
    assert.equal(h.flights.isLinkAccepted(peer), true);

    await h.flights.open({ peer, shareId: 'share-1', shareHostDeviceId: 'owner-1', check: () => {}, resolveShareHost: resolveHost });
    assert.equal(h.attempts.length, 1);
  } finally {
    for (const attempt of h.attempts) attempt.deferred.resolve();
    h.flights.dispose();
  }
});

test('initiator cancel or authorization loss does not affect other valid waiters; all invalid writes nothing', { timeout: 10_000 }, async () => {
  const h = createHarness();
  const peer = providerShareHostPeer('share-1', 'owner-1');
  try {
    const abortA = new AbortController();
    let allowB = true;
    let hostC: string | null = 'owner-1';

    const pA = h.flights.open({
      peer,
      shareId: 'share-1',
      shareHostDeviceId: 'owner-1',
      signal: abortA.signal,
      check: () => { abortA.signal.throwIfAborted(); },
      resolveShareHost: () => 'owner-1',
    });
    const pB = h.flights.open({
      peer,
      shareId: 'share-1',
      shareHostDeviceId: 'owner-1',
      check: () => { if (!allowB) throw createIpcError('PERMISSION_DENIED', 'waiter B revoked'); },
      resolveShareHost: () => 'owner-1',
    });
    const pC = h.flights.open({
      peer,
      shareId: 'share-1',
      shareHostDeviceId: 'owner-1',
      check: () => {},
      resolveShareHost: () => hostC,
    });

    abortA.abort(new Error('initiator cancelled'));
    await assert.rejects(pA, /initiator cancelled/);

    allowB = false;
    await h.waitForAttempts(1);
    h.acceptAttempt(h.attempts[0]!);

    await assert.rejects(pB, /waiter B revoked/);
    await pC;
    assert.equal(h.attempts.length, 1);

    h.emitSharePeerClosed(peer);
    const abortD = new AbortController();
    hostC = null;
    const pD = h.flights.open({
      peer,
      shareId: 'share-1',
      shareHostDeviceId: 'owner-1',
      signal: abortD.signal,
      check: () => { abortD.signal.throwIfAborted(); },
      resolveShareHost: () => 'owner-1',
    });
    abortD.abort(new Error('cancelled before send'));
    await assert.rejects(pD, /cancelled before send/);
    await Promise.allSettled(h.flights.works());
    assert.equal(h.attempts.length, 1);
  } finally {
    for (const attempt of h.attempts) attempt.deferred.resolve();
    h.flights.dispose();
  }
});

test('hold change, account switch, revocation, and peer close supersede stale flight and serialize late accept before fresh open', { timeout: 10_000 }, async () => {
  const peer = providerShareHostPeer('share-1', 'owner-1');
  const resolveHost = (shareId: string) => (shareId === 'share-1' ? 'owner-1' : null);

  for (const scenario of ['hold', 'account', 'revocation', 'peer-close'] as const) {
    const h = createHarness();
    try {
      let staleAllowed = true;
      const staleWork = h.flights.open({
        peer,
        shareId: 'share-1',
        shareHostDeviceId: 'owner-1',
        check: () => {
          if (!staleAllowed) throw createIpcError('PERMISSION_DENIED', `stale ${scenario}`);
        },
        resolveShareHost: resolveHost,
      });

      await h.waitForAttempts(1);

      staleAllowed = false;
      if (scenario === 'hold') {
        h.setHoldGeneration(1);
      } else if (scenario === 'account') {
        h.setOwnerScope('owner-2');
        h.setOwnerLifetime(2);
      } else if (scenario === 'revocation') {
        h.setRevocationStamp('rev-1');
        h.emitAccessChanged({ deviceId: 'share:share-1' });
      } else {
        h.emitSharePeerClosed(peer);
      }

      const freshWork = h.flights.open({
        peer,
        shareId: 'share-1',
        shareHostDeviceId: 'owner-1',
        check: () => {},
        resolveShareHost: resolveHost,
      });

      for (let i = 0; i < 4; i++) await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(h.attempts.length, 1, `${scenario}: fresh open must wait for stale wire open to settle`);

      h.acceptAttempt(h.attempts[0]!);
      await assert.rejects(staleWork, new RegExp(`stale ${scenario}|scope changed`));
      assert.equal(h.flights.isLinkAccepted(peer), false, `${scenario}: stale accept must not mark link accepted`);

      await h.waitForAttempts(2);
      h.acceptAttempt(h.attempts[1]!);
      await freshWork;
      assert.equal(h.flights.isLinkAccepted(peer), true, `${scenario}: fresh accept marks link accepted`);
    } finally {
      for (const attempt of h.attempts) attempt.deferred.resolve();
      h.flights.dispose();
    }
  }
});

test('non-guard transport error propagates once without infinite retry and pre-aborted waiter leaves zero unhandled rejections', { timeout: 10_000 }, async () => {
  const h = createHarness();
  const peer = providerShareHostPeer('share-1', 'owner-1');
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    const preAborted = new AbortController();
    preAborted.abort(new Error('already aborted'));
    await assert.rejects(
      h.flights.open({
        peer,
        shareId: 'share-1',
        shareHostDeviceId: 'owner-1',
        signal: preAborted.signal,
        check: () => {},
        resolveShareHost: () => 'owner-1',
      }),
      /already aborted/,
    );
    assert.equal(h.attempts.length, 0);

    let openCalls = 0;
    h.setAutoCompleteOpen(async () => {
      openCalls += 1;
      throw createIpcError('CONNECTION_TIMEOUT', 'transport failed');
    });
    const r1 = h.flights.open({ peer, shareId: 'share-1', shareHostDeviceId: 'owner-1', check: () => {}, resolveShareHost: () => 'owner-1' });
    const r2 = h.flights.open({ peer, shareId: 'share-1', shareHostDeviceId: 'owner-1', check: () => {}, resolveShareHost: () => 'owner-1' });
    await assert.rejects(r1, /transport failed/);
    await assert.rejects(r2, /transport failed/);
    assert.equal(openCalls, 1);

    for (let i = 0; i < 4; i++) await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(unhandled.length, 0);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    h.flights.dispose();
  }
});

test('executor peer with distinct deviceId invalidates in-flight handshake when owner peer closes or share host is revoked', { timeout: 10_000 }, async () => {
  const h = createHarness();
  const ownerPeer = providerShareHostPeer('share-1', 'owner-1');
  const executorPeer = providerShareHostPeer('share-1', 'exec-1');
  try {
    let staleAllowed = true;
    const stale = h.flights.open({
      peer: executorPeer,
      shareId: 'share-1',
      shareHostDeviceId: 'owner-1',
      check: () => { if (!staleAllowed) throw createIpcError('PERMISSION_DENIED', 'owner closed'); },
      resolveShareHost: () => 'owner-1',
    });
    await h.waitForAttempts(1);
    staleAllowed = false;
    h.emitSharePeerClosed(ownerPeer);

    const fresh = h.flights.open({
      peer: executorPeer,
      shareId: 'share-1',
      shareHostDeviceId: 'owner-1',
      check: () => {},
      resolveShareHost: () => 'owner-1',
    });
    for (let i = 0; i < 4; i++) await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(h.attempts.length, 1);

    h.acceptAttempt(h.attempts[0]!);
    await assert.rejects(stale, /owner closed|scope changed/);
    assert.equal(h.flights.isLinkAccepted(executorPeer), false);

    await h.waitForAttempts(2);
    h.acceptAttempt(h.attempts[1]!);
    await fresh;
    assert.equal(h.flights.isLinkAccepted(executorPeer), true);
  } finally {
    for (const attempt of h.attempts) attempt.deferred.resolve();
    h.flights.dispose();
  }
});
