import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { providerShareGuestPeer } from '@cindy/device-link';
import { createHostShareDelegation } from '../../assembly/provider-share-delegation.js';
import { createHostShareLease } from '../../assembly/provider-share-lease.js';
import { createHostShareOwnerDelegationFactory } from '../../assembly/provider-share-owner-delegation.js';
import type { OwnerInboundJointActiveSession } from './providerShareOwnerInboundJointCore.js';
import type {
  OwnerDelegationCheckInput,
  OwnerDelegationCleanup,
  OwnerDelegationFence,
  OwnerDelegationLeaseCoreScope,
  OwnerDelegationStandbyPort,
} from './providerShareOwnerDelegationCore.js';

const OWNER_SCOPE = 'account-owner-1';
const OWNER_DEVICE = 'host-exec-1';
const REMOTE_OWNER = 'remote-owner-1';
const SHARE_ID = 'share-1';
const MEMBER_ID = 'member-1';
const GUEST_DEVICE = 'guest-1';
const PEER = providerShareGuestPeer(SHARE_ID, MEMBER_ID, GUEST_DEVICE);
const PROVIDER_ID = 'provider-1';
const MODEL = 'model-1';

// real-wait: 共用请求队列的调度器使用 unref，保活至本文件完成并清除
const keepAliveTimer = setTimeout(() => {}, 60_000);
after(() => clearTimeout(keepAliveTimer));

function createFixture(options: { withStandby?: boolean } = {}) {
  const controller = new AbortController();
  let generation: string = randomUUID();
  const state = {
    current: true,
    scopeCurrent: true,
    held: false,
    holdGeneration: 0,
    ownerValid: true,
    writableGateError: false,
    policyRevision: 1,
    allowLegacy: true,
    legacyEndpoint: 'https://legacy.example',
    fence: 'none' as OwnerDelegationFence,
    fenceThrows: false,
    fenceRaw: undefined as unknown,
    remoteControlEnabled: true,
    controlEpoch: 1,
    revokedOwner: false,
    providerAllowed: true,
    providerEpoch: 'ep-1',
    proofActive: true,
    proofId: 'proof-1',
    originWrites: 0,
    receiveWrites: 0,
    suppressWrites: 0,
    standbyPrepares: 0,
    standbyAccepts: 0,
    standbyCompletes: 0,
    delegationClears: 0,
    delegationCaptureCalls: 0,
    legacyGrantCalls: 0,
    privateGrantCalls: 0,
    linkedGrantCalls: 0,
    grantTransport: 'legacy' as 'legacy' | 'private' | 'linked',
    grantPreSendAction: null as null | 'hold' | 'bounce',
    grantPostCommitAction: null as null | 'hold' | 'bounce',
    cleanupTasks: [] as Readonly<OwnerDelegationCleanup>[],
    receivePostCommitAction: null as null | 'hold' | 'bounce',
    routeCheckSignals: [] as AbortSignal[],
    standbyThrowsOnCreate: false,
    delegationThrowsOnCreate: false,
    flipCurrentDuringCreateDelegation: false,
    bounceHoldOnReceive: false,
    bounceHoldOnOrigin: false,
    bounceHoldOnSuppress: false,
    bounceHoldOnCheck: false,
    bounceHoldOnComplete: false,
    wall: Date.now(),
    mono: 10_000,
  };

  const bounceHold = () => {
    state.held = true;
    state.holdGeneration++;
    state.held = false;
  };

  const active: OwnerInboundJointActiveSession = {
    command: {
      lifecycle: {
        runtimeKey: () => (state.held || !state.current ? null : 'rt-1'),
        loaded: () => [],
      },
      owner: {
        capture() {
          if (!state.ownerValid || state.held) throw new Error('owner not writable');
          const pinnedHoldGen = state.holdGeneration;
          return () => {
            if (!state.ownerValid || state.held || state.holdGeneration !== pinnedHoldGen) {
              throw new Error('owner rotated or held');
            }
          };
        },
      },
    },
    writable: () => state.current && state.ownerValid && !state.held,
    reconciled: () => state.current && !state.held,
    check() {
      if (!state.current || !state.ownerValid || state.held) throw new Error('active check refused');
    },
  };

  const readProof = () => (state.proofActive
    ? {
      generation,
      ownerDeviceId: REMOTE_OWNER,
      expiresAt: state.wall + 3_600_000,
      delegation: { id: state.proofId },
    }
    : null);

  let createDelegationCalls = 0;
  let createLeaseCalls = 0;
  let capturedLeaseScope: OwnerDelegationLeaseCoreScope | null = null;
  let pendingRouteResolve: ((value: { active: false }) => void) | null = null;

  const factory = createHostShareOwnerDelegationFactory({
    factories: {
      createDelegation(live) {
        createDelegationCalls++;
        if (state.delegationThrowsOnCreate) throw new Error('delegation init failed');
        if (state.flipCurrentDuringCreateDelegation) {
          state.flipCurrentDuringCreateDelegation = false;
          state.current = false;
          live();
        }
        const core = createHostShareDelegation(live);
        return {
          ...core,
          clear() {
            state.delegationClears++;
            core.clear();
          },
        };
      },
      createLease(scope, live, clock) {
        createLeaseCalls++;
        capturedLeaseScope = scope;
        return createHostShareLease(scope, live, clock);
      },
    },
    sources: {
      policyRevision: () => state.policyRevision,
      fence: () => {
        if (state.fenceThrows) throw new Error('unreadable');
        if (state.fenceRaw !== undefined) return state.fenceRaw as OwnerDelegationFence;
        return state.fence;
      },
      authorization: {
        control: () => ({
          enabled: state.remoteControlEnabled,
          epoch: state.controlEpoch,
          revoked: owner => state.revokedOwner && owner === REMOTE_OWNER,
        }),
        provider: id => ({
          allowed: state.providerAllowed && id === PROVIDER_ID,
          epoch: state.providerEpoch,
        }),
      },
      delegation: () => ({
        allowLegacy: () => state.allowLegacy,
        legacyEndpoint: () => state.legacyEndpoint,
        origin: () => ({
          server: 'https://relay.example',
          networkId: 'net-1',
          rootPublicKey: 'pk-1',
          hostDeviceId: OWNER_DEVICE,
        }),
        capture: () => {
          state.delegationCaptureCalls++;
          return { current: () => true, admit: () => {} };
        },
        writer: binding => {
          const route = {
            server: 'https://relay.example',
            networkId: 'net-1',
            rootPublicKey: 'pk-1',
            hostDeviceId: OWNER_DEVICE,
          };
          const runWriterGrant = async (kind: 'private' | 'linked', checkInput: OwnerDelegationCheckInput) => {
            if (state.grantTransport !== kind) return null;
            if (state.grantPreSendAction === 'hold') {
              state.grantPreSendAction = null;
              state.held = true;
            } else if (state.grantPreSendAction === 'bounce') {
              state.grantPreSendAction = null;
              bounceHold();
            }
            const lease = { generation, expiresAt: state.wall + 60_000 };
            const ticket = binding.reserve({ route, input: checkInput, ...lease });
            binding.admit();
            if (kind === 'private') state.privateGrantCalls++;
            else state.linkedGrantCalls++;
            await Promise.resolve();
            if (state.grantPostCommitAction === 'hold') {
              state.grantPostCommitAction = null;
              state.held = true;
            } else if (state.grantPostCommitAction === 'bounce') {
              state.grantPostCommitAction = null;
              bounceHold();
            }
            ticket.settle('delivered');
            return lease;
          };
          return {
            private: {
              grant: checkInput => runWriterGrant('private', checkInput),
              revoke: async () => false,
            },
            linked: {
              grant: checkInput => runWriterGrant('linked', checkInput),
              revoke: async () => false,
            },
          };
        },
        routes: {
          proof: () => null,
          check: async (_input, sig) => {
            if (sig) state.routeCheckSignals.push(sig);
            return new Promise(resolve => {
              pendingRouteResolve = resolve;
              sig?.addEventListener('abort', () => resolve({ active: false }), { once: true });
            });
          },
        },
        private: {
          proof: () => readProof(),
          wait: async () => {
            if (state.bounceHoldOnCheck) {
              state.bounceHoldOnCheck = false;
              await Promise.resolve();
              bounceHold();
              return {
                generation,
                ownerDeviceId: REMOTE_OWNER,
                expiresAt: state.wall + 3_600_000,
                delegation: { id: state.proofId },
              };
            }
            return readProof();
          },
        },
        linked: {
          proof: () => null,
          connected: () => false,
          wait: async () => ({ active: false }),
        },
        legacy: {
          grant: async (_input, gate) => {
            if (state.grantPreSendAction === 'hold') {
              state.grantPreSendAction = null;
              state.held = true;
            } else if (state.grantPreSendAction === 'bounce') {
              state.grantPreSendAction = null;
              bounceHold();
            }
            gate.beforeSend();
            state.legacyGrantCalls++;
            await Promise.resolve();
            if (state.grantPostCommitAction === 'hold') {
              state.grantPostCommitAction = null;
              state.held = true;
            } else if (state.grantPostCommitAction === 'bounce') {
              state.grantPostCommitAction = null;
              bounceHold();
            }
            return { generation, expiresAt: state.wall + 60_000 };
          },
          revoke: async (_input, gate) => {
            gate.beforeSend();
          },
          check: async (_input, gate) => {
            gate.beforeSend();
            return { active: false };
          },
        },
        cleanup: async (task, beforeSend) => {
          beforeSend();
          state.cleanupTasks.push(task);
        },
      }),
      lease: () => ({
        running: async () => new Map(),
        origin(_peer, _session, _owner, beforeWrite) {
          if (state.bounceHoldOnOrigin) {
            state.bounceHoldOnOrigin = false;
            bounceHold();
          }
          beforeWrite();
          state.originWrites++;
        },
        receive: async (_peer, _session, _owner, _policy, beforeWrite) => {
          if (state.bounceHoldOnReceive) {
            state.bounceHoldOnReceive = false;
            await Promise.resolve();
            bounceHold();
          }
          beforeWrite();
          state.receiveWrites++;
          await Promise.resolve();
          if (state.receivePostCommitAction === 'hold') {
            state.receivePostCommitAction = null;
            state.held = true;
          } else if (state.receivePostCommitAction === 'bounce') {
            state.receivePostCommitAction = null;
            bounceHold();
          }
        },
        suppress(_peer, _session, _owner, _group, beforeWrite) {
          if (state.bounceHoldOnSuppress) {
            state.bounceHoldOnSuppress = false;
            bounceHold();
          }
          beforeWrite();
          state.suppressWrites++;
        },
      }),
      ...(options.withStandby === false
        ? {}
        : {
          standby(): OwnerDelegationStandbyPort | null {
            if (state.standbyThrowsOnCreate) throw new Error('standby init failed');
            return {
              async prepare(_peer, _session, guard) {
                guard.check();
                state.standbyPrepares++;
              },
              async accept(_task, guard) {
                guard.check();
                state.standbyAccepts++;
              },
              async complete() {
                if (state.bounceHoldOnComplete) {
                  state.bounceHoldOnComplete = false;
                  await Promise.resolve();
                  bounceHold();
                }
                state.standbyCompletes++;
              },
            };
          },
        }),
      isScopeCurrent: () => state.scopeCurrent,
      assertWritable: () => {
        if (state.writableGateError) throw new Error('extra writable gate refused');
      },
      clock: { wall: () => state.wall, mono: () => state.mono },
    },
  });

  const open = () => factory({
    active,
    signal: controller.signal,
    ownerScope: OWNER_SCOPE,
    ownerDeviceId: OWNER_DEVICE,
    isCurrent: () => state.current,
  });

  return {
    controller,
    state,
    active,
    factory,
    open,
    resolveRouteCheck: () => pendingRouteResolve?.({ active: false }),
    leaseScope: () => capturedLeaseScope,
    get generation() { return generation; },
    setGeneration(next: string) { generation = next; },
    counts: () => ({ createDelegationCalls, createLeaseCalls }),
  };
}

test('factory validates inputs and fails closed without constructing delegation or lease on invalid/aborted scope', () => {
  assert.throws(() => createHostShareOwnerDelegationFactory({} as never), /requires all factories and sources/);
  const f = createFixture();
  assert.equal(f.factory({
    active: f.active,
    signal: f.controller.signal,
    ownerScope: '',
    ownerDeviceId: OWNER_DEVICE,
    isCurrent: () => true,
  }), null);
  assert.equal(f.factory({
    active: f.active,
    signal: f.controller.signal,
    ownerScope: OWNER_SCOPE,
    ownerDeviceId: '',
    isCurrent: () => true,
  }), null);
  f.state.current = false;
  assert.equal(f.open(), null);
  f.state.current = true;
  f.state.policyRevision = Number.NaN;
  assert.equal(f.open(), null);
  f.state.policyRevision = 1;
  f.controller.abort();
  assert.equal(f.open(), null);
  assert.deepEqual(f.counts(), { createDelegationCalls: 0, createLeaseCalls: 0 });
});

test('binds same active/owner/device/signal, enforces hold write blocks while allowing hold read-only revocation', async () => {
  const f = createFixture();
  const handle = f.open();
  assert.ok(handle);
  assert.equal(handle.signal.aborted, false);
  assert.equal(handle.port.signal, handle.signal);

  const readGuard = { current() {}, check() {}, signal: handle.signal };
  await handle.lease.delegation.delegate(REMOTE_OWNER, {
    op: 'delegate',
    action: 'grant',
    shareId: SHARE_ID,
    memberId: MEMBER_ID,
    guestDeviceId: GUEST_DEVICE,
    sessionId: 'sess-1',
    providerId: PROVIDER_ID,
    model: MODEL,
    generation: f.generation,
    cleanupEpoch: 1,
    standby: { agentKind: 'codex', limit: 2, only: true },
  }, readGuard);

  assert.equal(f.state.originWrites, 1);
  assert.deepEqual(handle.port.guestAccess(PEER), {
    shareId: SHARE_ID,
    memberId: MEMBER_ID,
    providerId: PROVIDER_ID,
  });
  assert.equal(handle.port.locallyProven?.(PEER), true);
  assert.equal(handle.port.fence(PEER), 'none');
  assert.equal(handle.port.leases().length, 1);

  f.state.held = true;

  await assert.rejects(
    () => handle.lease.delegation.delegate(REMOTE_OWNER, {
      op: 'delegate',
      action: 'grant',
      shareId: SHARE_ID,
      memberId: MEMBER_ID,
      guestDeviceId: GUEST_DEVICE,
      sessionId: 'sess-2',
      providerId: PROVIDER_ID,
      model: MODEL,
      generation: f.generation,
      cleanupEpoch: 1,
    }, readGuard),
    /active check refused|owner/,
  );
  assert.equal(f.state.originWrites, 1);

  await assert.rejects(() => handle.port.prepareAvailability!(PEER), /active check refused|owner/);
  assert.equal(f.state.standbyPrepares, 0);

  await assert.rejects(
    () => handle.delegation.authorize({
      shareId: SHARE_ID,
      memberId: MEMBER_ID,
      guestDeviceId: GUEST_DEVICE,
      executorDeviceId: 'other-worker',
      ownerScope: OWNER_SCOPE,
      ownerDeviceId: OWNER_DEVICE,
    }, false, readGuard),
    /active check refused|owner/,
  );
  assert.equal(f.state.legacyGrantCalls, 0);

  const heldRows = handle.port.leases();
  assert.equal(heldRows.length, 1);
  handle.port.invalidate(heldRows[0]!.peer, heldRows[0]!.sessionId, heldRows[0]!.nonce, readGuard);
  assert.equal(handle.port.leases().length, 0);
  assert.equal(handle.port.guestAccess(PEER), null);
  assert.equal(f.state.originWrites, 1);

  f.state.fenceThrows = true;
  assert.equal(handle.port.fence(PEER), 'unreadable');
  f.state.fenceThrows = false;
  f.state.fenceRaw = 'bogus-state';
  assert.equal(handle.port.fence(PEER), 'unreadable');
  f.state.fenceRaw = undefined;
  f.state.fence = 'pending_cleanup';
  assert.equal(handle.port.fence(PEER), 'pending_cleanup');
});

test('invalidates old leases immediately on scope rotation before abort and clears delegation queue on abort', async () => {
  const f = createFixture();
  const handle = f.open();
  assert.ok(handle);
  const guard = { current() {}, check() {}, signal: handle.signal };
  await handle.lease.delegation.delegate(REMOTE_OWNER, {
    op: 'delegate',
    action: 'grant',
    shareId: SHARE_ID,
    memberId: MEMBER_ID,
    guestDeviceId: GUEST_DEVICE,
    sessionId: 'sess-rot',
    providerId: PROVIDER_ID,
    model: MODEL,
    generation: f.generation,
    cleanupEpoch: 1,
  }, guard);
  const receipt = handle.lease.captureReceipt(PEER, 'sess-rot');
  assert.ok(receipt);
  const row = handle.port.leases()[0]!;
  assert.ok(row);

  f.state.scopeCurrent = false;
  assert.equal(handle.port.guestAccess(PEER), null);
  assert.equal(handle.port.taskAccess(PEER, 'sess-rot'), null);
  assert.equal(handle.port.denial?.(PEER), null);
  assert.equal(handle.port.locallyProven?.(PEER), false);
  assert.equal(handle.port.fence(PEER), 'unreadable');
  assert.deepEqual(handle.port.leases(), []);
  assert.equal(handle.port.proof({
    shareId: SHARE_ID,
    memberId: MEMBER_ID,
    guestDeviceId: GUEST_DEVICE,
    executorDeviceId: OWNER_DEVICE,
  }), null);
  assert.equal(receipt(), null);
  assert.throws(() => handle.port.invalidate(row.peer, row.sessionId, row.nonce, guard));
  await assert.rejects(() => handle.port.prepareAvailability!(PEER));
  assert.equal(f.state.delegationClears, 1);

  f.controller.abort();
  assert.equal(f.state.delegationClears, 1);
});

test('dynamic policyRevision change invalidates in-flight delegation check and session abort cancels route check', async () => {
  const f = createFixture();
  f.state.proofActive = false;
  const handle = f.open();
  assert.ok(handle);

  const waitForSignals = async (count: number) => {
    const deadline = Date.now() + 2_000;
    while (f.state.routeCheckSignals.length < count && Date.now() < deadline) {
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    assert.equal(f.state.routeCheckSignals.length, count);
  };

  const callerAbort = new AbortController();
  const checkPromise = handle.delegation.check({
    shareId: SHARE_ID,
    memberId: MEMBER_ID,
    guestDeviceId: GUEST_DEVICE,
    executorDeviceId: OWNER_DEVICE,
  }, f.generation, { signal: callerAbort.signal });

  await waitForSignals(1);
  assert.equal(f.state.routeCheckSignals[0]!.aborted, false);

  f.state.policyRevision = 2;
  f.resolveRouteCheck();
  await assert.rejects(() => checkPromise, /delegation changed/i);

  const checkPromise2 = handle.delegation.check({
    shareId: SHARE_ID,
    memberId: MEMBER_ID,
    guestDeviceId: GUEST_DEVICE,
    executorDeviceId: OWNER_DEVICE,
  }, f.generation, { signal: callerAbort.signal });
  await waitForSignals(2);
  f.controller.abort();
  assert.equal(f.state.routeCheckSignals[1]!.aborted, true);
  await assert.rejects(() => checkPromise2);
});

test('standby omitted keeps prepareAvailability absent and standby init failure disposes cleanly', () => {
  const noStandby = createFixture({ withStandby: false });
  const handle = noStandby.open();
  assert.ok(handle);
  assert.equal(handle.standby, null);
  assert.equal(handle.port.prepareAvailability, undefined);

  const f = createFixture();
  f.state.standbyThrowsOnCreate = true;
  assert.throws(() => f.open(), /standby init failed/);
  assert.equal(f.state.delegationClears, 1);

  const fThrow = createFixture();
  fThrow.state.delegationThrowsOnCreate = true;
  assert.throws(() => fThrow.open(), /delegation init failed/);
  assert.equal(fThrow.counts().createLeaseCalls, 0);

  const fFlip = createFixture();
  fFlip.state.flipCurrentDuringCreateDelegation = true;
  assert.equal(fFlip.open(), null);
  assert.equal(fFlip.state.delegationClears, 1);
  assert.equal(fFlip.counts().createLeaseCalls, 0);
});

test('P2-1: full hold-unhold bounce during leaseScope check/origin/receive/suppress/complete rejects stale write with zero persistence while normal path succeeds', async () => {
  const f = createFixture();
  const handle = f.open();
  assert.ok(handle);
  const leaseScope = f.leaseScope();
  assert.ok(leaseScope);
  const readGuard = { current() {}, check() {}, signal: handle.signal };
  const captureWriteGuard = () => {
    const ownerCheck = f.active.command.owner.capture();
    return {
      current() { ownerCheck(); },
      check() { ownerCheck(); },
      signal: handle.signal,
    };
  };

  f.state.proofActive = false;
  f.state.bounceHoldOnCheck = true;
  await assert.rejects(
    () => handle.lease.delegation.delegate(REMOTE_OWNER, {
      op: 'delegate',
      action: 'grant',
      shareId: SHARE_ID,
      memberId: MEMBER_ID,
      guestDeviceId: GUEST_DEVICE,
      sessionId: 'bounce-check',
      providerId: PROVIDER_ID,
      model: MODEL,
      generation: f.generation,
      cleanupEpoch: 1,
    }, readGuard),
    /owner rotated or held/,
  );
  assert.equal(f.state.originWrites, 0);
  assert.equal(handle.port.leases().length, 0);

  f.state.bounceHoldOnOrigin = true;
  assert.throws(
    () => leaseScope.origin(PEER, 'bounce-origin', REMOTE_OWNER, () => {}),
    /owner rotated or held/,
  );
  assert.equal(f.state.originWrites, 0);

  f.state.bounceHoldOnSuppress = true;
  assert.throws(
    () => leaseScope.suppress(PEER, 'bounce-suppress', REMOTE_OWNER, PROVIDER_ID, () => {}),
    /owner rotated or held/,
  );
  assert.equal(f.state.suppressWrites, 0);

  f.state.bounceHoldOnReceive = true;
  await assert.rejects(
    () => leaseScope.receive(PEER, 'bounce-receive-direct', REMOTE_OWNER, {
      group: PROVIDER_ID,
      revision: 1,
      allowFast: false,
    }, () => {}),
    /owner rotated or held/,
  );
  assert.equal(f.state.receiveWrites, 0);

  f.state.proofActive = true;
  f.state.bounceHoldOnReceive = true;
  await assert.rejects(
    () => handle.lease.delegation.delegate(REMOTE_OWNER, {
      op: 'delegate',
      action: 'grant',
      shareId: SHARE_ID,
      memberId: MEMBER_ID,
      guestDeviceId: GUEST_DEVICE,
      sessionId: 'bounce-receive',
      providerId: PROVIDER_ID,
      model: MODEL,
      generation: f.generation,
      cleanupEpoch: 1,
      fastPolicy: { group: PROVIDER_ID, revision: 1, allowFast: false },
    }, captureWriteGuard()),
    /owner rotated or held/,
  );
  assert.equal(f.state.receiveWrites, 0);
  assert.equal(f.state.suppressWrites, 0);
  assert.equal(f.state.originWrites, 0);
  assert.equal(handle.port.leases().length, 0);

  await handle.lease.delegation.delegate(REMOTE_OWNER, {
    op: 'delegate',
    action: 'grant',
    shareId: SHARE_ID,
    memberId: MEMBER_ID,
    guestDeviceId: GUEST_DEVICE,
    sessionId: 'normal-ok',
    providerId: PROVIDER_ID,
    model: MODEL,
    generation: f.generation,
    cleanupEpoch: 1,
    fastPolicy: { group: PROVIDER_ID, revision: 1, allowFast: false },
  }, captureWriteGuard());
  assert.equal(f.state.receiveWrites, 1);
  assert.equal(f.state.originWrites, 1);
  assert.equal(handle.port.leases().length, 1);

  await handle.lease.applyAvailability(REMOTE_OWNER, {
    op: 'delegate',
    action: 'grant',
    shareId: SHARE_ID,
    memberId: MEMBER_ID,
    guestDeviceId: GUEST_DEVICE,
    sessionId: 'avail-bounce',
    providerId: PROVIDER_ID,
    model: MODEL,
    generation: f.generation,
    cleanupEpoch: 1,
  }, {
    active: true,
    generation: f.generation,
    ownerDeviceId: REMOTE_OWNER,
    expiresAt: f.state.wall + 3_600_000,
  }, readGuard);

  let finishTurn: (() => Promise<void>) | null = null;
  await handle.lease.delegation.beginDelegatedTurn(
    PEER,
    'avail-bounce',
    'exec-1',
    finish => { finishTurn = finish; },
    readGuard,
  );
  assert.ok(finishTurn);
  f.state.bounceHoldOnComplete = true;
  await assert.rejects(() => finishTurn!(), /owner rotated or held/);
});

test('P2-2: delegationSource.capture is gated behind alive/assertWritable and write-path current() enforces sources.assertWritable', async () => {
  const f = createFixture();
  const handle = f.open();
  assert.ok(handle);
  const guard = { current() {}, check() {}, signal: handle.signal };

  f.state.held = true;
  await assert.rejects(
    () => handle.delegation.authorize({
      shareId: SHARE_ID,
      memberId: MEMBER_ID,
      guestDeviceId: GUEST_DEVICE,
      executorDeviceId: 'other-worker',
      ownerScope: OWNER_SCOPE,
      ownerDeviceId: OWNER_DEVICE,
    }, false, guard),
    /active check refused|owner/,
  );
  assert.equal(f.state.delegationCaptureCalls, 0);

  f.state.held = false;
  f.state.writableGateError = true;
  await assert.rejects(
    () => handle.delegation.authorize({
      shareId: SHARE_ID,
      memberId: MEMBER_ID,
      guestDeviceId: GUEST_DEVICE,
      executorDeviceId: 'other-worker',
      ownerScope: OWNER_SCOPE,
      ownerDeviceId: OWNER_DEVICE,
    }, false, guard),
    /extra writable gate refused/,
  );
  assert.equal(f.state.delegationCaptureCalls, 0);

  f.state.writableGateError = false;
  f.state.scopeCurrent = false;
  assert.equal(handle.port.proof({
    shareId: SHARE_ID,
    memberId: MEMBER_ID,
    guestDeviceId: GUEST_DEVICE,
    executorDeviceId: OWNER_DEVICE,
  }), null);
  assert.equal(f.state.delegationCaptureCalls, 0);
});

test('derived session signal aborts immediately on dispose even before parent signal aborts, and propagates parent abort', async () => {
  const f1 = createFixture();
  const h1 = f1.open();
  assert.ok(h1);
  assert.equal(h1.signal.aborted, false);
  assert.equal(h1.port.signal, h1.signal);
  assert.notEqual(h1.signal, f1.controller.signal);

  f1.state.scopeCurrent = false;
  assert.equal(h1.port.guestAccess(PEER), null);
  assert.equal(f1.controller.signal.aborted, false);
  assert.equal(h1.signal.aborted, true);
  assert.equal(h1.port.signal.aborted, true);

  f1.state.scopeCurrent = true;
  assert.equal(h1.signal.aborted, true);
  assert.equal(h1.port.guestAccess(PEER), null);

  const f2 = createFixture();
  const h2 = f2.open();
  assert.ok(h2);
  assert.equal(h2.signal.aborted, false);
  f2.controller.abort();
  assert.equal(h2.signal.aborted, true);
  assert.equal(h2.port.signal.aborted, true);
});

test('P1-1: committed legacy, private, and linked grants rejected after hold or brief hold bounce remain queued for cleanup without allowing stale writes', async () => {
  const target = {
    shareId: SHARE_ID,
    memberId: MEMBER_ID,
    guestDeviceId: GUEST_DEVICE,
    executorDeviceId: 'other-worker',
    ownerScope: OWNER_SCOPE,
    ownerDeviceId: OWNER_DEVICE,
  };
  for (const kind of ['legacy', 'private', 'linked'] as const) {
    for (const action of ['hold', 'bounce'] as const) {
      const f = createFixture();
      const handle = f.open();
      assert.ok(handle);
      const guard = { current() {}, check() {}, signal: handle.signal };
      const committedGeneration = f.generation;
      f.state.grantTransport = kind;
      f.state.grantPostCommitAction = action;

      await assert.rejects(
        () => handle.delegation.authorize(target, kind === 'linked', guard),
        /delegation changed/i,
      );

      if (kind === 'legacy') assert.equal(f.state.legacyGrantCalls, 1);
      else if (kind === 'private') assert.equal(f.state.privateGrantCalls, 1);
      else assert.equal(f.state.linkedGrantCalls, 1);

      if (action === 'hold') {
        await assert.rejects(() => handle.delegation.retry(), /Delegation cleanup pending/);
        assert.equal(f.state.cleanupTasks.length, 0);
        f.state.holdGeneration++;
        f.state.held = false;
      }

      await handle.delegation.retry();
      assert.equal(f.state.cleanupTasks.length, 1);
      assert.equal(f.state.cleanupTasks[0]!.kind, kind);
      assert.equal(f.state.cleanupTasks[0]!.generation, committedGeneration);
      assert.deepEqual(f.state.cleanupTasks[0]!.input, {
        shareId: SHARE_ID,
        memberId: MEMBER_ID,
        guestDeviceId: GUEST_DEVICE,
        executorDeviceId: 'other-worker',
      });

      await handle.delegation.retry();
      assert.equal(f.state.cleanupTasks.length, 1);
    }

    for (const preAction of ['hold', 'bounce'] as const) {
      const f = createFixture();
      const handle = f.open();
      assert.ok(handle);
      const guard = { current() {}, check() {}, signal: handle.signal };
      f.state.grantTransport = kind;
      f.state.grantPreSendAction = preAction;

      await assert.rejects(
        () => handle.delegation.authorize(target, kind === 'linked', guard),
        /active check refused|owner rotated or held|delegation changed/i,
      );
      assert.equal(f.state.legacyGrantCalls, 0);
      assert.equal(f.state.privateGrantCalls, 0);
      assert.equal(f.state.linkedGrantCalls, 0);
      f.state.held = false;
      await handle.delegation.retry();
      assert.equal(f.state.cleanupTasks.length, 0);
    }
  }
});

test('P1-2: post-commit hold or brief hold bounce on leaseScope.receive rejects stale delegate without mutating suppression or installing a lease, while fresh retry succeeds', async () => {
  const f = createFixture();
  const handle = f.open();
  assert.ok(handle);
  const captureWriteGuard = () => {
    const ownerCheck = f.active.command.owner.capture();
    return {
      current() { ownerCheck(); },
      check() { ownerCheck(); },
      signal: handle.signal,
    };
  };

  f.state.receivePostCommitAction = 'hold';
  await assert.rejects(
    () => handle.lease.delegation.delegate(REMOTE_OWNER, {
      op: 'delegate',
      action: 'grant',
      shareId: SHARE_ID,
      memberId: MEMBER_ID,
      guestDeviceId: GUEST_DEVICE,
      sessionId: 'post-commit-hold',
      providerId: PROVIDER_ID,
      model: MODEL,
      generation: f.generation,
      cleanupEpoch: 1,
      fastPolicy: { group: PROVIDER_ID, revision: 1, allowFast: false },
    }, captureWriteGuard()),
    /owner rotated or held|active check refused/,
  );
  assert.equal(f.state.receiveWrites, 1);
  assert.equal(f.state.suppressWrites, 0);
  assert.equal(f.state.originWrites, 0);
  assert.equal(handle.port.leases().length, 0);

  f.state.holdGeneration++;
  f.state.held = false;

  f.state.receivePostCommitAction = 'bounce';
  await assert.rejects(
    () => handle.lease.delegation.delegate(REMOTE_OWNER, {
      op: 'delegate',
      action: 'grant',
      shareId: SHARE_ID,
      memberId: MEMBER_ID,
      guestDeviceId: GUEST_DEVICE,
      sessionId: 'post-commit-bounce',
      providerId: PROVIDER_ID,
      model: MODEL,
      generation: f.generation,
      cleanupEpoch: 1,
      fastPolicy: { group: PROVIDER_ID, revision: 1, allowFast: false },
    }, captureWriteGuard()),
    /owner rotated or held/,
  );
  assert.equal(f.state.receiveWrites, 2);
  assert.equal(f.state.suppressWrites, 0);
  assert.equal(f.state.originWrites, 0);
  assert.equal(handle.port.leases().length, 0);

  await handle.lease.delegation.delegate(REMOTE_OWNER, {
    op: 'delegate',
    action: 'grant',
    shareId: SHARE_ID,
    memberId: MEMBER_ID,
    guestDeviceId: GUEST_DEVICE,
    sessionId: 'post-commit-retry-ok',
    providerId: PROVIDER_ID,
    model: MODEL,
    generation: f.generation,
    cleanupEpoch: 1,
    fastPolicy: { group: PROVIDER_ID, revision: 1, allowFast: false },
  }, captureWriteGuard());
  assert.equal(f.state.receiveWrites, 3);
  assert.equal(f.state.suppressWrites, 0);
  assert.equal(f.state.originWrites, 1);
  assert.equal(handle.port.leases().length, 1);
});
