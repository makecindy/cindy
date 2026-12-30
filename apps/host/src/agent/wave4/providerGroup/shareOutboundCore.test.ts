import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProviderGroupPickResult } from '../../../../../desktop/src/main/provider-group/router.js';
import type { ProviderGroupConfig } from '../../../../../desktop/src/shared/providerGroup.js';
import {
  createProviderGroupShareHandoff,
  type ProviderGroupShareAdmission,
  type ProviderGroupShareExecutor,
  type ProviderGroupShareGrant,
} from './shareHandoffCore.js';
import {
  createProviderGroupShareOutboundCore,
  PROVIDER_GROUP_SHARE_OUTBOUND_CORE_NOTES,
} from './shareOutboundCore.js';
import type { ShareSessionOutboundPort } from '../providerShareSessionStarterCore.js';

const SHARE_ID = 'share-1';
const PROVIDER_ID = 'anthropic';
const AGENT_DEVICE_ID = `share:${SHARE_ID}`;
const MEMBER_KEY = `share:${SHARE_ID}:${PROVIDER_ID}`;
const SHARE_MEMBER = Object.freeze({
  key: MEMBER_KEY,
  kind: 'share' as const,
  agentDeviceId: AGENT_DEVICE_ID,
  providerId: PROVIDER_ID,
  limit: 4,
  weight: 1,
  paused: false,
});
const LOCAL_MEMBER = Object.freeze({
  key: 'local',
  kind: 'local' as const,
  agentDeviceId: null,
  providerId: PROVIDER_ID,
  limit: 4,
  weight: 1,
  paused: false,
});
const CONFIG = { strategy: 'order', autoSwitch: true, members: [SHARE_MEMBER, LOCAL_MEMBER] } as unknown as ProviderGroupConfig;
const PICK_SHARE = { kind: 'member', member: SHARE_MEMBER, resolved: [] } as unknown as Extract<ProviderGroupPickResult, { kind: 'member' }>;
const PICK_LOCAL = { kind: 'member', member: LOCAL_MEMBER, resolved: [] } as unknown as Extract<ProviderGroupPickResult, { kind: 'member' }>;

function harness() {
  const state = {
    writable: true,
    held: false,
    holdGeneration: 1,
    ownerScope: 'owner-1' as string | null,
    shared: true,
    canStart: true,
    routeReady: true,
    disposedCount: 0,
    releasedCalls: [] as Array<{ sessionId: string; memberKey: string }>,
    starterCalls: [] as string[],
    externalChanges: new Set<() => void>(),
    wiredChanges: [] as readonly ((listener: () => void) => () => void)[],
    receivedExecutors: { route: null as unknown, group: null as unknown },
    grants: new Map<string, ProviderGroupShareGrant>(),
    handoffHook: null as null | ((check: () => void, signal: AbortSignal) => Promise<void>),
  };

  let outboundDisposeCalls = 0;
  const fakeOutbound: ShareSessionOutboundPort = {
    acquireTransport: () => { throw new Error('unused in core test'); },
    disposed: () => outboundDisposeCalls > 0,
  };

  const fakeExecutor: ProviderGroupShareExecutor = {
    reachable: () => state.writable && !state.held && state.shared,
    authorization: (sessionId, memberKey) => state.grants.get(`${sessionId}:${memberKey}`) ?? null,
    async handoff(sessionId, target, check, signal) {
      check();
      await state.handoffHook?.(check, signal);
      check();
      state.grants.set(`${sessionId}:${target.memberKey}`, {
        shareId: target.shareId,
        sessionId,
        memberKey: target.memberKey,
        executorDeviceId: 'exec-1',
        phase: 'granted',
        expiresAt: Date.now() + 30 * 60_000,
        historyChecked: true,
        assertCurrent() {
          if (!state.grants.has(`${sessionId}:${target.memberKey}`)) throw new Error('revoked');
        },
      });
    },
    async release(sessionId, target) {
      state.releasedCalls.push({ sessionId, memberKey: target.memberKey });
      state.grants.delete(`${sessionId}:${target.memberKey}`);
    },
  };

  const combo = createProviderGroupShareOutboundCore({
    writable: () => state.writable,
    held: () => state.held,
    holdGeneration: () => state.holdGeneration,
    ownerScope: () => state.ownerScope,
    shareDirectory: () => (state.shared ? {
      captureShareGuestAccess(shareId) {
        if (!state.shared) throw new Error('not shared');
        return {
          shareId,
          memberId: 'm1',
          hostDeviceId: 'owner-host',
          accessEpoch: 1,
          assertCurrent() { if (!state.shared) throw new Error('share changed'); },
        } as never;
      },
    } : null),
    changes: [listener => {
      state.externalChanges.add(listener);
      return () => { state.externalChanges.delete(listener); };
    }],
    createExecutorOutbound(wiring) {
      state.wiredChanges = wiring.changes;
      return {
        executor: fakeExecutor,
        outbound: fakeOutbound,
        async dispose() {
          outboundDisposeCalls++;
          state.disposedCount++;
          state.grants.clear();
        },
      };
    },
    createSessionStarter(wiring) {
      return {
        startDeviceAgentSession: async input => {
          state.starterCalls.push(input.deviceId);
          if (!wiring.shareOutbound()) throw new Error('disposed');
          return {} as never;
        },
        canStartShare: () => wiring.writable() && !wiring.held() && state.canStart,
        lastDiagnostic: () => null,
        poolForPeer: () => null,
      };
    },
    createShareRoute(wiring) {
      return {
        routeReady(target, sessionId, executorDeviceId) {
          state.receivedExecutors.route = wiring.executor();
          if (wiring.held() || !wiring.canStartShare(target, sessionId) || !state.routeReady) return false;
          if (executorDeviceId !== null) {
            return wiring.executor()?.authorization(sessionId, target.memberKey)?.executorDeviceId === executorDeviceId;
          }
          return true;
        },
        readTask: () => ({ agentKind: 'cc', model: 'claude-opus', sdkSessionId: null }),
      };
    },
    createGroupShare(wiring) {
      const handoff = createProviderGroupShareHandoff({
        captureAccess: shareId => {
          const dir = wiring.shareDirectory();
          if (!dir) throw new Error('no dir');
          return dir.captureShareGuestAccess(shareId);
        },
        executor: () => {
          const ex = wiring.executor();
          state.receivedExecutors.group = ex;
          return ex;
        },
        readTask: wiring.readTask,
        routable: wiring.routeReady,
      });
      return {
        handoff,
        shareAccess: shareId => {
          try {
            const access = wiring.shareDirectory()?.captureShareGuestAccess(shareId);
            return access ? () => { if (!wiring.writable()) throw new Error('not writable'); access.assertCurrent(); } : null;
          } catch {
            return null;
          }
        },
      };
    },
  });

  const admitShare = (sessionId = 's1') => {
    const admission = combo.handoff.admit(PICK_SHARE, {
      sessionId,
      agentKind: 'cc',
      model: 'claude-opus',
      exclude: new Set(),
      controller: null,
    });
    assert.equal(admission.kind, 'share');
    return admission as Extract<ProviderGroupShareAdmission, { kind: 'share' }>;
  };

  return { state, combo, fakeExecutor, admitShare };
}

test('core constructs lazily without reading deps eagerly and shares one executor instance across route and group share', async () => {
  const eager = () => { throw new Error('eager'); };
  assert.doesNotThrow(() => createProviderGroupShareOutboundCore({
    writable: eager,
    held: eager,
    holdGeneration: eager,
    ownerScope: eager,
    shareDirectory: eager,
    createExecutorOutbound: () => ({ executor: {} as never, outbound: {} as never, dispose: async () => {} }),
    createSessionStarter: () => ({
      startDeviceAgentSession: async () => ({}) as never,
      canStartShare: () => false,
      lastDiagnostic: () => null,
      poolForPeer: () => null,
    }),
    createShareRoute: () => ({ routeReady: () => false, readTask: () => null }),
    createGroupShare: () => ({ handoff: {} as never, shareAccess: () => null }),
  }));
  assert.match(PROVIDER_GROUP_SHARE_OUTBOUND_CORE_NOTES.dormant, /休眠/);

  const h = harness();
  const admission = h.admitShare();
  await h.combo.handoff.handoff('s1', admission, () => {}, new AbortController().signal);
  assert.equal(h.state.receivedExecutors.route, h.fakeExecutor);
  assert.equal(h.state.receivedExecutors.group, h.fakeExecutor);
  assert.equal(h.combo.handoff.authorized('s1', admission).executorDeviceId, 'exec-1');
  await h.combo.dispose();
});

test('hold bounce (hold -> unhold) during handoff voids old-generation admission, withdraws lease, and voids earlier shareAccess', async () => {
  const h = harness();
  const accessBefore = h.combo.shareAccess(SHARE_ID);
  assert.ok(accessBefore);
  accessBefore();

  const admission = h.admitShare();
  h.state.handoffHook = async () => {
    h.state.held = true;
    h.state.holdGeneration++;
    h.state.held = false;
  };
  await assert.rejects(
    () => h.combo.handoff.handoff('s1', admission, () => {}, new AbortController().signal),
    /SHARE_UNAVAILABLE/,
  );
  assert.equal(h.state.releasedCalls.length, 1);
  assert.equal(h.state.grants.size, 0);
  assert.throws(accessBefore, /SHARE_UNAVAILABLE/);

  const freshAccess = h.combo.shareAccess(SHARE_ID);
  assert.ok(freshAccess);
  freshAccess();
  const freshAdmission = h.admitShare();
  h.state.handoffHook = null;
  await h.combo.handoff.handoff('s1', freshAdmission, () => {}, new AbortController().signal);
  assert.equal(h.combo.handoff.authorized('s1', freshAdmission).executorDeviceId, 'exec-1');

  const releaseCountBefore = h.state.releasedCalls.length;
  await h.combo.handoff.release('s1', admission);
  assert.equal(h.state.releasedCalls.length, releaseCountBefore);
  assert.equal(h.combo.handoff.authorized('s1', freshAdmission).executorDeviceId, 'exec-1');
  await h.combo.dispose();
});

test('in-flight handoff aborts its signal immediately when hold changes and re-entrant dispose runs once', async () => {
  const h = harness();
  const admission = h.admitShare();
  let seenSignal!: AbortSignal;
  h.state.handoffHook = async (_check, signal) => {
    seenSignal = signal;
    await new Promise<void>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  };
  const callerAbort = new AbortController();
  const pending = h.combo.handoff.handoff('s1', admission, () => {}, callerAbort.signal);
  await Promise.resolve();
  h.state.held = true;
  h.state.holdGeneration++;
  for (const listener of [...h.state.externalChanges]) listener();
  await assert.rejects(() => pending, /SHARE_UNAVAILABLE/);
  assert.equal(seenSignal.aborted, true);
  assert.equal(callerAbort.signal.aborted, false);

  h.state.held = false;
  for (const sub of h.state.wiredChanges) sub(() => { void h.combo.dispose(); });
  await h.combo.dispose();
  assert.equal(h.state.disposedCount, 1);
});

test('old-generation handoff resolving after owner change or dispose does not deadlock dispose and leaks zero grants', async () => {
  const h = harness();
  const admission = h.admitShare();
  let enter!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  let releaseLate!: () => void;
  const lateGate = new Promise<void>(resolve => { releaseLate = resolve; });
  let disposedNotified = 0;
  for (const sub of h.state.wiredChanges) sub(() => { disposedNotified++; });

  h.state.handoffHook = async () => {
    enter();
    await lateGate;
  };
  const pending = h.combo.handoff.handoff('s1', admission, () => {}, new AbortController().signal);
  await entered;

  await h.combo.dispose();
  assert.equal(h.combo.disposed(), true);
  assert.equal(h.state.disposedCount, 1);
  assert.ok(disposedNotified >= 1);

  await h.combo.dispose();
  assert.equal(h.state.disposedCount, 1);

  releaseLate();
  await assert.rejects(() => pending, /SHARE_UNAVAILABLE/);
  assert.equal(h.state.grants.size, 0);
  assert.equal(h.combo.shareAccess(SHARE_ID), null);
  assert.deepEqual([...h.combo.handoff.unreachable(CONFIG, { sessionId: 's1', agentKind: 'cc', model: 'claude-opus' })], [MEMBER_KEY]);
  assert.deepEqual(
    h.combo.handoff.admit(PICK_SHARE, { sessionId: 's1', agentKind: 'cc', model: 'claude-opus', exclude: new Set(), controller: null }),
    { kind: 'refused', reason: 'unreachable' },
  );
  assert.deepEqual(
    h.combo.handoff.admit(PICK_LOCAL, { sessionId: 's1', agentKind: 'cc', model: 'claude-opus', exclude: new Set(), controller: null }),
    { kind: 'own' },
  );
  assert.equal(h.combo.starter.canStartShare({
    memberKey: MEMBER_KEY,
    providerId: PROVIDER_ID,
    agentDeviceId: AGENT_DEVICE_ID,
    shareId: SHARE_ID,
  }, 's1'), false);
  await assert.rejects(() => h.combo.starter.startDeviceAgentSession({
    deviceId: AGENT_DEVICE_ID,
    agentKind: 'claude-code',
    options: { sessionId: 's1', workingDir: '/tmp', model: 'claude-opus', providerId: PROVIDER_ID },
  }));
});

test('overlapping handoff rejection does not corrupt in-flight epoch or leak grants, and post-grant failure always releases its own grant', async () => {
  const h = harness();
  const first = h.admitShare('s1');
  const second = h.admitShare('s1');
  let entered!: () => void;
  const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
  let finishFirst!: () => void;
  const firstGate = new Promise<void>(resolve => { finishFirst = resolve; });

  h.state.handoffHook = async () => {
    entered();
    await firstGate;
  };
  const pendingFirst = h.combo.handoff.handoff('s1', first, () => {}, new AbortController().signal);
  await enteredPromise;

  await assert.rejects(
    () => h.combo.handoff.handoff('s1', second, () => {}, new AbortController().signal),
    /already in progress/,
  );

  finishFirst();
  assert.equal(await pendingFirst, true);
  assert.equal(h.combo.handoff.authorized('s1', first).executorDeviceId, 'exec-1');
  assert.equal(h.state.grants.size, 1);

  await h.combo.handoff.release('s1', first);
  assert.equal(h.state.grants.size, 0);

  const third = h.admitShare('s1');
  let enteredThird!: () => void;
  const enteredThirdPromise = new Promise<void>(resolve => { enteredThird = resolve; });
  let finishThird!: () => void;
  const thirdGate = new Promise<void>(resolve => { finishThird = resolve; });
  h.state.handoffHook = async () => {
    enteredThird();
    await thirdGate;
  };
  const pendingThird = h.combo.handoff.handoff('s1', third, () => {}, new AbortController().signal);
  await enteredThirdPromise;
  h.combo.handoff.leave('s1');
  finishThird();
  await assert.rejects(() => pendingThird, /SHARE_UNAVAILABLE/);
  assert.equal(h.state.grants.size, 0);
  await h.combo.dispose();
});

test('late release of prior admission while successor handoff is in flight never tears down the successor lease', async () => {
  const h = harness();
  const prior = h.admitShare('s1');
  assert.equal(await h.combo.handoff.handoff('s1', prior, () => {}, new AbortController().signal), true);
  const existing = h.state.grants.get(`s1:${MEMBER_KEY}`)!;
  h.state.grants.set(`s1:${MEMBER_KEY}`, { ...existing, expiresAt: Date.now() + 1_000 });

  const successor = h.admitShare('s1');
  let entered!: () => void;
  const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
  let finishSuccessor!: () => void;
  const successorGate = new Promise<void>(resolve => { finishSuccessor = resolve; });
  h.state.handoffHook = async () => {
    entered();
    await successorGate;
  };

  const pendingSuccessor = h.combo.handoff.handoff('s1', successor, () => {}, new AbortController().signal);
  await enteredPromise;

  const releasesBefore = h.state.releasedCalls.length;
  await h.combo.handoff.release('s1', prior);
  assert.equal(h.state.releasedCalls.length, releasesBefore);

  finishSuccessor();
  assert.equal(await pendingSuccessor, true);
  assert.equal(h.state.releasedCalls.length, releasesBefore);
  assert.equal(h.combo.handoff.authorized('s1', successor).executorDeviceId, 'exec-1');

  await h.combo.handoff.release('s1', prior);
  assert.equal(h.state.releasedCalls.length, releasesBefore);
  assert.equal(h.combo.handoff.authorized('s1', successor).executorDeviceId, 'exec-1');

  await h.combo.handoff.release('s1', successor);
  assert.equal(h.state.grants.size, 0);
  await h.combo.dispose();
});

test('failed successor handoff never orphans the prior admission whether release arrives during or after the failure', async () => {
  const h = harness();
  const priorAfter = h.admitShare('s1');
  assert.equal(await h.combo.handoff.handoff('s1', priorAfter, () => {}, new AbortController().signal), true);
  assert.equal(h.state.grants.size, 1);

  const failingBeforeGrant = h.admitShare('s1');
  await assert.rejects(
    () => h.combo.handoff.handoff('s1', failingBeforeGrant, () => { throw new Error('caller-check-failed'); }, new AbortController().signal),
    /caller-check-failed/,
  );
  assert.equal(h.state.grants.size, 1);
  await h.combo.handoff.release('s1', priorAfter);
  assert.equal(h.state.grants.size, 0);

  const priorDuring = h.admitShare('s1');
  assert.equal(await h.combo.handoff.handoff('s1', priorDuring, () => {}, new AbortController().signal), true);
  const existing = h.state.grants.get(`s1:${MEMBER_KEY}`)!;
  h.state.grants.set(`s1:${MEMBER_KEY}`, { ...existing, expiresAt: Date.now() + 1_000 });

  const failingDuring = h.admitShare('s1');
  let entered!: () => void;
  const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
  let rejectSuccessor!: (error: Error) => void;
  const successorGate = new Promise<void>((_resolve, reject) => { rejectSuccessor = reject; });
  h.state.handoffHook = async () => {
    entered();
    await successorGate;
  };
  const pendingFail = h.combo.handoff.handoff('s1', failingDuring, () => {}, new AbortController().signal);
  await enteredPromise;

  const releasesBefore = h.state.releasedCalls.length;
  await h.combo.handoff.release('s1', priorDuring);
  assert.equal(h.state.releasedCalls.length, releasesBefore);

  rejectSuccessor(new Error('executor-rejected'));
  await assert.rejects(() => pendingFail, /executor-rejected/);
  assert.equal(h.state.grants.size, 0);
  assert.ok(h.state.releasedCalls.length > releasesBefore);
  await h.combo.dispose();
});

test('normal dispose preserves a fenced release-only path for active shares while rejecting new admissions and pre-dispose access, and blocks release on hold or owner change', async () => {
  const runCase = async (mutate: null | ((s: { held: boolean; holdGeneration: number; ownerScope: string | null }) => void)) => {
    const state = {
      writable: true,
      held: false,
      holdGeneration: 1,
      ownerScope: 'owner-1' as string | null,
      shared: true,
      releaseCaptureOk: false,
      releaseAssertBeforeMutate: false,
      releaseAssertAfterMutate: false,
      admitDuringDisposeRefused: false,
      preAccessThrewDuringDispose: false,
      postDisposeCaptureNull: false,
      postDisposeAccessThrew: false,
    };
    let executorWiring!: {
      writable(): boolean;
      shareDirectory(): { captureShareGuestAccess(shareId: string): { assertCurrent(): void } } | null;
    };
    let preAccess!: { assertCurrent(): void };
    let releaseAccess: { assertCurrent(): void } | null = null;
    const grants = new Map<string, ProviderGroupShareGrant>();
    let releaseGate!: () => void;
    const waitingRelease = new Promise<void>(resolve => { releaseGate = resolve; });
    let enteredDispose!: () => void;
    const disposeEntered = new Promise<void>(resolve => { enteredDispose = resolve; });

    const combo = createProviderGroupShareOutboundCore({
      writable: () => state.writable,
      held: () => state.held,
      holdGeneration: () => state.holdGeneration,
      ownerScope: () => state.ownerScope,
      shareDirectory: () => (state.shared ? {
        captureShareGuestAccess(shareId) {
          return {
            shareId,
            memberId: 'm1',
            hostDeviceId: 'owner-host',
            accessEpoch: 1,
            assertCurrent() { if (!state.shared) throw new Error('revoked'); },
          } as never;
        },
      } : null),
      createExecutorOutbound(wiring) {
        executorWiring = wiring;
        return {
          executor: {
            reachable: () => wiring.writable(),
            authorization: (sessionId, memberKey) => grants.get(`${sessionId}:${memberKey}`) ?? null,
            async handoff(sessionId, target) {
              preAccess = wiring.shareDirectory()!.captureShareGuestAccess(target.shareId);
              grants.set(`${sessionId}:${target.memberKey}`, {
                shareId: target.shareId,
                sessionId,
                memberKey: target.memberKey,
                executorDeviceId: 'exec-1',
                phase: 'granted',
                expiresAt: Date.now() + 30 * 60_000,
                historyChecked: true,
                assertCurrent() { preAccess.assertCurrent(); },
              });
            },
            async release(sessionId, target) {
              grants.delete(`${sessionId}:${target.memberKey}`);
            },
          },
          outbound: { acquireTransport: () => { throw new Error('unused'); }, disposed: () => false },
          async dispose() {
            enteredDispose();
            state.admitDuringDisposeRefused = combo.handoff.admit(PICK_SHARE, {
              sessionId: 's2',
              agentKind: 'cc',
              model: 'claude-opus',
              exclude: new Set(),
              controller: null,
            }).kind === 'refused';
            try { preAccess.assertCurrent(); } catch { state.preAccessThrewDuringDispose = true; }
            if (wiring.writable()) {
              const dir = wiring.shareDirectory();
              if (dir) {
                try {
                  releaseAccess = dir.captureShareGuestAccess(SHARE_ID);
                  releaseAccess.assertCurrent();
                  state.releaseCaptureOk = true;
                  state.releaseAssertBeforeMutate = true;
                } catch {}
              }
            }
            await waitingRelease;
            if (releaseAccess) {
              try {
                releaseAccess.assertCurrent();
                state.releaseAssertAfterMutate = true;
              } catch {
                state.releaseAssertAfterMutate = false;
              }
            }
          },
        };
      },
      createSessionStarter: () => ({
        startDeviceAgentSession: async () => { throw new Error('unused'); },
        canStartShare: () => true,
        lastDiagnostic: () => null,
        poolForPeer: () => null,
      }),
      createShareRoute: wiring => ({
        routeReady: () => !wiring.held(),
        readTask: () => ({ agentKind: 'cc', model: 'claude-opus', sdkSessionId: null }),
      }),
      createGroupShare: wiring => ({
        handoff: createProviderGroupShareHandoff({
          captureAccess: shareId => wiring.shareDirectory()!.captureShareGuestAccess(shareId),
          executor: wiring.executor,
          readTask: wiring.readTask,
          routable: wiring.routeReady,
        }),
        shareAccess: () => null,
      }),
    });

    const admission = combo.handoff.admit(PICK_SHARE, {
      sessionId: 's1',
      agentKind: 'cc',
      model: 'claude-opus',
      exclude: new Set(),
      controller: null,
    });
    assert.equal(admission.kind, 'share');
    await combo.handoff.handoff('s1', admission as Extract<ProviderGroupShareAdmission, { kind: 'share' }>, () => {}, new AbortController().signal);

    const disposing = combo.dispose();
    await disposeEntered;
    mutate?.(state);
    releaseGate();
    await disposing;
    state.postDisposeCaptureNull = executorWiring.shareDirectory() === null && executorWiring.writable() === false;
    if (releaseAccess) {
      try { (releaseAccess as { assertCurrent(): void }).assertCurrent(); } catch { state.postDisposeAccessThrew = true; }
    }
    return state;
  };

  const normal = await runCase(null);
  assert.equal(normal.releaseCaptureOk, true);
  assert.equal(normal.releaseAssertBeforeMutate, true);
  assert.equal(normal.releaseAssertAfterMutate, true);
  assert.equal(normal.admitDuringDisposeRefused, true);
  assert.equal(normal.preAccessThrewDuringDispose, true);
  assert.equal(normal.postDisposeCaptureNull, true);
  assert.equal(normal.postDisposeAccessThrew, true);

  const midHold = await runCase(s => { s.held = true; s.holdGeneration++; });
  assert.equal(midHold.releaseCaptureOk, true);
  assert.equal(midHold.releaseAssertAfterMutate, false);

  const midOwnerChange = await runCase(s => { s.ownerScope = 'owner-2'; });
  assert.equal(midOwnerChange.releaseCaptureOk, true);
  assert.equal(midOwnerChange.releaseAssertAfterMutate, false);
});

test('subscription failure during handoff unsubscribes earlier listeners, clears in-flight state, and allows subsequent handoff', async () => {
  let firstSubscribed = 0;
  let firstUnsubscribed = 0;
  let shouldThrow = true;
  const grants = new Map<string, ProviderGroupShareGrant>();
  const combo = createProviderGroupShareOutboundCore({
    writable: () => true,
    held: () => false,
    holdGeneration: () => 1,
    ownerScope: () => 'owner-1',
    shareDirectory: () => ({
      captureShareGuestAccess(shareId) {
        return { shareId, memberId: 'm1', hostDeviceId: 'owner-host', accessEpoch: 1, assertCurrent() {} } as never;
      },
    }),
    changes: [
      () => {
        firstSubscribed++;
        return () => { firstUnsubscribed++; };
      },
      () => {
        if (shouldThrow) throw new Error('subscribe-boom');
        return () => {};
      },
    ],
    createExecutorOutbound: () => ({
      executor: {
        reachable: () => true,
        authorization: (sessionId, memberKey) => grants.get(`${sessionId}:${memberKey}`) ?? null,
        async handoff(sessionId, target) {
          grants.set(`${sessionId}:${target.memberKey}`, {
            shareId: target.shareId,
            sessionId,
            memberKey: target.memberKey,
            executorDeviceId: 'exec-1',
            phase: 'granted',
            expiresAt: Date.now() + 30 * 60_000,
            historyChecked: true,
            assertCurrent() {},
          });
        },
        async release(sessionId, target) { grants.delete(`${sessionId}:${target.memberKey}`); },
      },
      outbound: { acquireTransport: () => { throw new Error('unused'); }, disposed: () => false },
      async dispose() { grants.clear(); },
    }),
    createSessionStarter: () => ({
      startDeviceAgentSession: async () => { throw new Error('unused'); },
      canStartShare: () => true,
      lastDiagnostic: () => null,
      poolForPeer: () => null,
    }),
    createShareRoute: () => ({
      routeReady: () => true,
      readTask: () => ({ agentKind: 'cc', model: 'claude-opus', sdkSessionId: null }),
    }),
    createGroupShare: wiring => ({
      handoff: createProviderGroupShareHandoff({
        captureAccess: shareId => wiring.shareDirectory()!.captureShareGuestAccess(shareId),
        executor: wiring.executor,
        readTask: wiring.readTask,
        routable: wiring.routeReady,
      }),
      shareAccess: () => null,
    }),
  });

  const first = combo.handoff.admit(PICK_SHARE, {
    sessionId: 's1',
    agentKind: 'cc',
    model: 'claude-opus',
    exclude: new Set(),
    controller: null,
  }) as Extract<ProviderGroupShareAdmission, { kind: 'share' }>;

  const beforeSub = firstSubscribed;
  const beforeUnsub = firstUnsubscribed;
  await assert.rejects(
    () => combo.handoff.handoff('s1', first, () => {}, new AbortController().signal),
    /subscribe-boom/,
  );
  assert.equal(firstSubscribed, beforeSub + 1);
  assert.equal(firstUnsubscribed, beforeUnsub + 1);

  shouldThrow = false;
  const second = combo.handoff.admit(PICK_SHARE, {
    sessionId: 's1',
    agentKind: 'cc',
    model: 'claude-opus',
    exclude: new Set(),
    controller: null,
  }) as Extract<ProviderGroupShareAdmission, { kind: 'share' }>;
  assert.equal(await combo.handoff.handoff('s1', second, () => {}, new AbortController().signal), true);
  assert.equal(combo.handoff.authorized('s1', second).executorDeviceId, 'exec-1');
  await combo.dispose();
});
