import '../boot-settings.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentEvent } from '@cindy/maker-core';
import { OPEN_EXECUTION_GATE } from '../test-support/providerGroupExecutionGate.js';
import { LEASE_MS, OWNER_DEVICE, SHARE } from '../test-support/share-executor-peers.js';
import { RENEW_MS } from '../test-support/provider-group-share-access.fixture.js';
import {
  createRealShareExecutionJoint,
  waitFor,
  EXECUTOR,
  MINI_MEMBER,
  MINI_MEMBER_KEY,
  MODEL,
  SHARE_AGENT_DEVICE_ID,
  SHARE_MEMBER,
  SHARE_MEMBER_KEY,
} from '../test-support/provider-group-share-execution-joint.fixture.js';
import {
  HOST_PROVIDER_GROUP_SHARE_DISPOSE_TIMEOUT_MS,
  type HostProviderGroupOwner,
  type HostProviderGroupShareExecutionPort,
} from './provider-group-owner.js';
import type { HostProviderGroupShareOutbound } from './provider-group-share-outbound.js';
import { createShareTaskLease } from '../agent/shareTaskLeaseCore.js';

test('real createHostProviderGroupShareOutbound end-to-end first + continue turn with allowFast:false, zero deviceStarter, renewal, and owner close disposal', async t => {
  const h = await createRealShareExecutionJoint(t, { members: [SHARE_MEMBER] });
  const id = 'joint-first-continue';
  h.seedSession(id);

  assert.equal(h.store.execution.groupDeviceMember(id, { providerId: 'anthropic', agentDeviceId: SHARE_AGENT_DEVICE_ID }), false);

  const first = await h.runLiveShareTurn(h.outbound, id, 'first', 'hello-first', { replyText: 'reply-first' });
  assert.ok(first.handle?.id, 'first turn must produce a concrete native session id');
  assert.equal(first.route?.agentDeviceId, SHARE_AGENT_DEVICE_ID);
  assert.equal(first.route?.memberKey, SHARE_MEMBER_KEY);
  assert.equal(h.peers.ledger.allocations.filter(row => row.sessionId === id).length, 1);
  assert.equal(h.executorState.starts, 1);
  assert.equal(h.executorState.sends.length, 1);
  assert.equal(first.events.some(e => e.type === 'text' && (e.data as { text?: string })?.text === 'reply-first'), true);
  assert.equal(h.state.captureRemoteAccessCalls.length, 0, 'shared member must never call captureRemoteAgentAccess');
  assert.equal(h.state.fastPolicyCalls.length, 0, 'shared member must never bind fast-policy');
  assert.equal(h.state.deviceStarterCalls.length, 0, 'shared member must never reach same-account deviceStarter');
  assert.equal(h.store.execution.groupDeviceMember(id, { providerId: 'anthropic', agentDeviceId: SHARE_AGENT_DEVICE_ID }), false);

  const continueTurn = await h.runLiveShareTurn(h.outbound, id, 'continue', 'hello-continue', { keepOpen: true });
  assert.equal(continueTurn.route?.agentDeviceId, SHARE_AGENT_DEVICE_ID);
  assert.equal(h.peers.ledger.allocations.filter(row => row.sessionId === id).length, 1, 'continue turn reuses active lease');
  assert.equal(h.executorState.starts, 2);
  assert.equal(h.executorState.sends.length, 2);
  const lastOpen = h.peers.wire.writes.findLast(write => write.op === 'open') as unknown as {
    payload?: { json?: { options?: { resumeSessionId?: string } } };
  };
  assert.equal(lastOpen?.payload?.json?.options?.resumeSessionId, first.handle!.id);

  await h.peers.advance(RENEW_MS);
  assert.equal(h.peers.ledger.allocations.filter(row => row.sessionId === id).length, 2, 'active continue turn renews lease at RENEW_MS');
  const doneBefore = continueTurn.events.filter(e => e.type === 'done').length;
  h.executorState.emit!({ type: 'text', source: 'claude-code', data: { text: 'reply-continue', isFinal: true } } as AgentEvent);
  h.executorState.emit!({ type: 'done', source: 'claude-code', data: {} } as AgentEvent);
  await waitFor(() => continueTurn.events.filter(e => e.type === 'done').length > doneBefore, 'continue turn done');
  assert.equal(continueTurn.events.some(e => e.type === 'text' && (e.data as { text?: string })?.text === 'reply-continue'), true);
  await continueTurn.handle!.close({ reason: 'navigation' });

  assert.equal(h.outbound.disposed(), false);
  await h.owner.close();
  assert.equal(h.outbound.disposed(), true, 'owner.close() must dispose shareExecution outbound');
});

async function groupAndOrdinaryStarter(t: Parameters<typeof createRealShareExecutionJoint>[0]) {
  const h = await createRealShareExecutionJoint(t, {
    members: [SHARE_MEMBER],
    wrapShareExecution: ({ handoff, shareAccess }) => ({ handoff, shareAccess }),
  });
  const lease = createShareTaskLease({ handoff: h.outbound.handoff, prepareAccess: async () => () => {} });
  const ledger = (id: string) => ({
    taken: h.peers.ledger.allocations.filter(row => row.sessionId === id).length,
    returned: h.peers.ledger.releases.filter(row => row.sessionId === id).length,
    open: h.peers.ledger.slots.size,
  });
  const ordinary = (open: HostProviderGroupShareOutbound['starter']['startDeviceAgentSession']) => ({
    ...h.outbound,
    starter: { ...h.outbound.starter, startDeviceAgentSession: input => lease.start({
      sessionId: input.options.sessionId!, agentDeviceId: input.deviceId, providerId: input.options.providerId,
      agentKind: input.agentKind, model: input.options.model,
    }, { check() {} }, () => open(input)) },
  } satisfies HostProviderGroupShareOutbound);
  return { h, lease, ledger, ordinary };
}

test('a group turn on a shared model goes through the ordinary task starter and takes one place, returned once however many sides leave', async t => {
  const { h, lease, ledger, ordinary } = await groupAndOrdinaryStarter(t);
  const id = 'joint-one-place';
  h.seedSession(id);
  const shared = ordinary(h.outbound.starter.startDeviceAgentSession);

  await h.runLiveShareTurn(shared, id, 'first', 'first');
  await h.runLiveShareTurn(shared, id, 'continue', 'second');
  assert.deepEqual([h.executorState.sends.length, ledger(id)], [2, { taken: 1, returned: 0, open: 1 }]);

  lease.release(id);
  h.outbound.handoff.leave(id);
  await waitFor(() => ledger(id).open === 0, 'the place is returned');
  await h.owner.close();
  assert.deepEqual(ledger(id), { taken: 1, returned: 1, open: 0 });
  assert.equal(h.outbound.disposed(), false, 'stopping the group leaves the places of ordinary tasks alone');
});

test('a group turn whose engine fails to start on a shared model returns its one place once', async t => {
  const { h, ledger, ordinary } = await groupAndOrdinaryStarter(t);
  const id = 'joint-failed-start';
  h.seedSession(id);

  await assert.rejects(h.runLiveShareTurn(ordinary(async () => { throw new Error('engine failed'); }), id, 'first', 'first'), /engine failed/);
  await waitFor(() => ledger(id).open === 0, 'the place is returned');
  await h.owner.close();
  assert.deepEqual([h.executorState.sends.length, ledger(id)], [0, { taken: 1, returned: 1, open: 0 }]);
});

test('mixed group [SHARE_MEMBER, MINI_MEMBER] with allowFast:false falls back cleanly to same-account device mini', async t => {
  const h = await createRealShareExecutionJoint(t, { members: [SHARE_MEMBER, MINI_MEMBER] });
  const id = 'joint-mixed-fallback';
  h.seedSession(id);

  await h.refreshShares([]);
  await waitFor(() => {
    try { return h.shareCommand.group.receivedShares()?.list().length === 0; } catch { return false; }
  }, 'share removed from received list');

  const fallback = await h.runLiveShareTurn(h.outbound, id, 'first', 'hello-mini');
  assert.equal(fallback.route?.agentDeviceId, 'mini');
  assert.equal(fallback.route?.memberKey, MINI_MEMBER_KEY);
  assert.equal(h.state.captureRemoteAccessCalls.includes('mini'), true, 'ordinary device member keeps captureRemoteAgentAccess');
  assert.equal(
    h.state.fastPolicyCalls.some(call => call.peer === 'mini'),
    true,
    'ordinary device member keeps allowFast:false fast-policy binding',
  );
  assert.equal(h.state.deviceStarterCalls.length, 1);
  assert.equal(h.state.deviceStarterCalls[0]?.deviceId, 'mini');
  assert.equal(h.peers.ledger.slots.size, 0, 'fallback must leave zero share slots');
  assert.equal(h.store.execution.groupDeviceMember(id, { providerId: 'anthropic', agentDeviceId: 'mini' }), true);
});

test('owner.close() strictly withdraws current, aborts in-flight handoff, drains release before dispose, returns peer slots, and allows clean reopen', async t => {
  const orderEvents: string[] = [];
  let wrappedOutbound: HostProviderGroupShareOutbound | null = null;
  const h = await createRealShareExecutionJoint(t, {
    members: [SHARE_MEMBER],
    wrapShareExecution(outbound) {
      wrappedOutbound = outbound;
      return {
        handoff: outbound.handoff,
        shareAccess: shareId => outbound.shareAccess(shareId),
        dispose: async () => {
          orderEvents.push(`dispose:slots=${h.peers.ledger.slots.size}`);
          await outbound.dispose();
        },
      };
    },
  });

  const idMid = 'joint-close-mid-handoff';
  h.seedSession(idMid);
  let enteredAllocate!: () => void;
  const allocateEntered = new Promise<void>(resolve => { enteredAllocate = resolve; });
  let releaseAllocate!: () => void;
  const allocateBlocked = new Promise<void>(resolve => { releaseAllocate = resolve; });
  h.peers.ledger.allocateHook = async () => {
    h.peers.ledger.allocateHook = null;
    enteredAllocate();
    await allocateBlocked;
  };
  const midTurn = h.runLiveShareTurn(h.outbound, idMid, 'first', 'mid-handoff');
  midTurn.catch(() => undefined);
  await allocateEntered;

  const closingMid = h.owner.close();
  assert.equal(h.store.execution.send.claim(idMid, { providerId: 'anthropic' }), null, 'detach must withdraw current synchronously');
  assert.equal(wrappedOutbound!.disposed(), false, 'dispose must wait until in-flight handoff drains');
  orderEvents.push('current-withdrawn-before-dispose');
  releaseAllocate();
  await assert.rejects(midTurn);
  await closingMid;

  assert.equal(wrappedOutbound!.disposed(), true, 'owner.close() must dispose outbound after drain');
  assert.equal(h.peers.ledger.slots.size, 0, 'aborted mid-handoff allocation must return its peer slot before dispose');
  assert.equal(h.peers.ledger.releases.length, 1, 'owner peer must receive direct-release before dispose');
  assert.equal(h.executorState.starts, 0);
  assert.equal(orderEvents.indexOf('current-withdrawn-before-dispose') < orderEvents.findIndex(e => e.startsWith('dispose:')), true);
  assert.equal(orderEvents.includes('dispose:slots=0'), true);

  const outbound2 = h.createOutbound();
  const idDispatchRelease = 'joint-dispatch-release-before-dispose';
  const order2: string[] = [];
  const { owner: owner2 } = h.wireOwnerInstance(outbound2, out => ({
    handoff: {
      ...out.handoff,
      release: async (sessionId, admission) => {
        order2.push(`release-enter:disposed=${out.disposed()}`);
        await out.handoff.release(sessionId, admission);
        order2.push(`release-done:hasDispatchSlot=${h.peers.ledger.slots.has(idDispatchRelease)}`);
      },
    },
    shareAccess: shareId => out.shareAccess(shareId),
    dispose: async () => {
      order2.push(`dispose:hasDispatchSlot=${h.peers.ledger.slots.has(idDispatchRelease)}`);
      await out.dispose();
    },
  }));
  await waitFor(() => owner2.providerGroup()?.receivedShareState() === 'confirmed', 'reopened owner confirmed');

  const idReopen = 'joint-reopen-and-dispatch-release';
  h.seedSession(idReopen);
  const reopened = await h.runLiveShareTurn(outbound2, idReopen, 'first', 'after-reopen', { replyText: 'reopened-ok' });
  assert.equal(reopened.route?.agentDeviceId, SHARE_AGENT_DEVICE_ID);
  assert.equal(reopened.events.some(e => e.type === 'text' && (e.data as { text?: string })?.text === 'reopened-ok'), true);
  assert.equal(h.outbound.disposed(), true, 'old outbound stays disposed after reopen');

  h.seedSession(idDispatchRelease);
  let enteredDispatch!: () => void;
  const dispatchEntered = new Promise<void>(resolve => { enteredDispatch = resolve; });
  let releaseDispatch!: () => void;
  const dispatchBlocked = new Promise<void>(resolve => { releaseDispatch = resolve; });
  const dispatchTurn = h.runLiveShareTurn(outbound2, idDispatchRelease, 'first', 'fail-before-send', {
    beforeStart: async () => {
      enteredDispatch();
      await dispatchBlocked;
    },
    returnNotStarted: new Error('synthetic-start-failure'),
  });
  dispatchTurn.catch(() => undefined);
  await dispatchEntered;
  assert.equal(h.peers.ledger.slots.has(idDispatchRelease), true, 'slot allocated before dispatch');

  const closing2 = owner2.close();
  assert.equal(outbound2.disposed(), false, 'dispose must not run while dispatch is still unwinding');
  releaseDispatch();
  await assert.rejects(dispatchTurn, /synthetic-start-failure|Provider execution authority unavailable/);
  await closing2;

  assert.equal(outbound2.disposed(), true);
  assert.equal(h.peers.ledger.slots.has(idDispatchRelease), false, 'executionCore finally release must return peer slot before dispose');
  assert.equal(
    h.peers.ledger.releases.filter(row => row.sessionId === idDispatchRelease).length,
    1,
    'disposing after drained release must not send a duplicate direct-release',
  );
  assert.deepEqual(order2, [
    'release-enter:disposed=false',
    'release-done:hasDispatchSlot=false',
    'dispose:hasDispatchSlot=false',
  ]);
});

test('owner.close() surfaces dispose rejection, sync throw, and bounded timeout without hanging, and verifies normal dispose returns active peer slot once', async t => {
  const h = await createRealShareExecutionJoint(t, {
    members: [SHARE_MEMBER],
    wrapShareExecution(outbound) {
      return {
        handoff: outbound.handoff,
        shareAccess: shareId => outbound.shareAccess(shareId),
        dispose: async () => {
          await outbound.dispose();
          throw new Error('dispose-async-boom');
        },
      };
    },
  });
  await assert.rejects(() => h.owner.close(), /dispose-async-boom/);
  assert.equal(h.state.accountsClosed, 1, 'other owner resources must still close when share dispose rejects');

  const syncOutbound = h.createOutbound();
  const { owner: syncOwner } = h.wireOwnerInstance(syncOutbound, outbound => ({
    handoff: outbound.handoff,
    shareAccess: shareId => outbound.shareAccess(shareId),
    dispose() {
      void outbound.dispose();
      throw new Error('dispose-sync-boom');
    },
  }));
  await assert.rejects(() => syncOwner.close(), /dispose-sync-boom/);
  assert.equal(h.state.accountsClosed, 2, 'other owner resources must still close when share dispose throws synchronously');

  let rejectHungDispose!: (error: Error) => void;
  let disposeEntered = false;
  const hangOutbound = h.createOutbound();
  const { owner: hangOwner } = h.wireOwnerInstance(hangOutbound, outbound => ({
    handoff: outbound.handoff,
    shareAccess: shareId => outbound.shareAccess(shareId),
    dispose: () => new Promise<void>((_resolve, reject) => {
      disposeEntered = true;
      rejectHungDispose = reject;
      void outbound.dispose();
    }),
  }));
  let closeSettled = false;
  const closing = hangOwner.close().finally(() => { closeSettled = true; });
  closing.catch(() => undefined);
  await waitFor(() => disposeEntered && h.clock.pending() > 0, 'dispose timeout timer armed');
  assert.equal(closeSettled, false, 'close waits for dispose up to bound');
  h.clock.fire(HOST_PROVIDER_GROUP_SHARE_DISPOSE_TIMEOUT_MS);
  await assert.rejects(() => closing, /dispose timed out/i);
  await assert.rejects(() => hangOwner.close(), /dispose timed out/i, 'repeated close returns same failed promise');
  assert.equal(h.state.accountsClosed, 3, 'other owner resources must still close after dispose timeout');
  rejectHungDispose(new Error('late-rejection-after-timeout'));
  await new Promise(resolve => setImmediate(resolve));

  const getterOutbound = h.createOutbound();
  const { owner: getterOwner } = h.wireOwnerInstance(getterOutbound, outbound => ({
    handoff: outbound.handoff,
    shareAccess: shareId => outbound.shareAccess(shareId),
    get dispose(): () => Promise<void> {
      void outbound.dispose();
      throw new Error('dispose-getter-boom');
    },
  }));
  await assert.rejects(() => getterOwner.close(), /dispose-getter-boom/);
  assert.equal(h.state.accountsClosed, 4, 'throwing dispose getter must not skip downstream resource close');

  let projectionDisposeCalls = 0;
  const dedupOutbound = h.createOutbound();
  const { owner: dedupOwner } = h.wireOwnerInstance(
    dedupOutbound,
    undefined,
    OPEN_EXECUTION_GATE,
    () => ({
      handoff: dedupOutbound.handoff,
      shareAccess: shareId => dedupOutbound.shareAccess(shareId),
      dispose: async () => {
        projectionDisposeCalls += 1;
        await dedupOutbound.dispose();
      },
    }),
  );
  await waitFor(() => dedupOwner.providerGroup()?.receivedShareState() === 'confirmed', 'dedupOwner confirmed');
  const dedupShareAccess = h.attachedSources()?.shareAccess;
  assert.ok(dedupShareAccess);
  assert.ok(dedupShareAccess(SHARE));
  assert.ok(dedupShareAccess(SHARE));
  await dedupOwner.close();
  assert.equal(projectionDisposeCalls, 1, 'projection getter returning fresh wrappers must deduplicate dispose by handoff identity');

  const disposeCheck = await createRealShareExecutionJoint(t, { members: [SHARE_MEMBER] });
  const idDispose = 'joint-normal-dispose-returns-slot-once';
  disposeCheck.seedSession(idDispose);
  const admission = disposeCheck.outbound.handoff.admit(
    { kind: 'member', member: SHARE_MEMBER, resolved: [] } as never,
    { sessionId: idDispose, agentKind: 'cc', model: MODEL, exclude: new Set(), controller: null },
  );
  assert.equal(admission.kind, 'share');
  await disposeCheck.outbound.handoff.handoff(idDispose, admission, () => {}, new AbortController().signal);
  assert.equal(disposeCheck.peers.ledger.slots.has(idDispose), true);
  const releasesBeforeDispose = disposeCheck.peers.ledger.releases.length;
  await disposeCheck.outbound.dispose();
  assert.equal(
    disposeCheck.peers.ledger.slots.has(idDispose),
    false,
    'normal dispose must return active peer slot via fenced direct-release',
  );
  assert.equal(
    disposeCheck.peers.ledger.releases.filter(row => row.sessionId === idDispose).length,
    1,
    'normal dispose must send exactly one direct-release for the active slot',
  );
  assert.equal(disposeCheck.peers.ledger.releases.length, releasesBeforeDispose + 1);
  await disposeCheck.outbound.dispose();
  await disposeCheck.outbound.handoff.release(idDispose, admission);
  assert.equal(
    disposeCheck.peers.ledger.releases.length,
    releasesBeforeDispose + 1,
    'idempotent dispose and late post-dispose release must not send duplicate direct-release',
  );
  assert.deepEqual(
    disposeCheck.outbound.handoff.admit(
      { kind: 'member', member: SHARE_MEMBER, resolved: [] } as never,
      { sessionId: idDispose, agentKind: 'cc', model: MODEL, exclude: new Set(), controller: null },
    ),
    { kind: 'refused', reason: 'unreachable' },
  );
});

test('owner.close() snapshots shareExecution synchronously before async drain: never disposes replacement port2, never leaks held-startup port1 nulled during drain, and survives throwing executionGate', async t => {
  const h = await createRealShareExecutionJoint(t, { members: [SHARE_MEMBER] });
  await h.owner.close();
  assert.equal(h.outbound.disposed(), true);

  const portA = h.createOutbound();
  const portB = h.createOutbound();
  let slotForDynamic: HostProviderGroupShareExecutionPort | null = portA;
  const { owner: dynOwner } = h.wireOwnerInstance(portA, undefined, OPEN_EXECUTION_GATE, () => slotForDynamic);
  await waitFor(() => dynOwner.providerGroup()?.receivedShareState() === 'confirmed', 'dynOwner confirmed');

  const idSwap = 'joint-close-drain-swap-port2';
  h.seedSession(idSwap);
  let enteredDispatch!: () => void;
  const dispatchEntered = new Promise<void>(resolve => { enteredDispatch = resolve; });
  let releaseDispatch!: () => void;
  const dispatchBlocked = new Promise<void>(resolve => { releaseDispatch = resolve; });
  const turn = h.runLiveShareTurn(portA, idSwap, 'first', 'swap-during-drain', {
    beforeStart: async () => {
      enteredDispatch();
      await dispatchBlocked;
    },
    returnNotStarted: new Error('stop-for-swap'),
  });
  turn.catch(() => undefined);
  await dispatchEntered;

  const closingDyn = dynOwner.close();
  slotForDynamic = portB;
  releaseDispatch();
  await assert.rejects(turn);
  await closingDyn;

  assert.equal(portA.disposed(), true, 'owner.close() must dispose portA captured before drain');
  assert.equal(portB.disposed(), false, 'owner.close() must NEVER dispose replacement portB installed during drain');

  h.state.held = true;
  const heldPort = h.createOutbound();
  let heldSlot: HostProviderGroupShareExecutionPort | null = heldPort;
  const { owner: heldOwner } = h.wireOwnerInstance(heldPort, undefined, OPEN_EXECUTION_GATE, () => heldSlot);
  assert.equal(heldOwner.providerGroup(), null, 'held startup never opens bundle');
  const closingHeld = heldOwner.close();
  heldSlot = null;
  await closingHeld;
  assert.equal(heldPort.disposed(), true, 'owner.close() must capture held-startup shareExecution synchronously before slot is nulled');
  h.state.held = false;

  let gateThrows = false;
  const accountsClosedBefore = h.state.accountsClosed;
  const gatePort = h.createOutbound();
  const { owner: gateOwner } = h.wireOwnerInstance(gatePort, undefined, {
    open() {
      if (gateThrows) throw new Error('gate-exploded-on-close');
      return true;
    },
  });
  assert.ok(gateOwner.providerGroup(), 'gateOwner bundle opens and observes gatePort');
  gateThrows = true;
  await assert.rejects(() => gateOwner.close(), /gate-exploded-on-close/);
  assert.equal(gatePort.disposed(), true, 'observed gatePort must still be disposed when executionGate.open() throws on close');
  assert.equal(h.state.accountsClosed, accountsClosedBefore + 1, 'remaining owner resources must still close when executionGate.open() throws');
});

test('remote control link keeps stable port identity on same deviceLink, refuses mid-flight rebuild, blocks remote share link creation, and recovers cleanly on rebuilt deviceLink', async t => {
  const h = await createRealShareExecutionJoint(t, { members: [SHARE_MEMBER] });
  const cmd = h.owner.providerGroupCommand();
  assert.ok(cmd, 'owner exposes providerGroupCommand');
  const nextLocalCtx = h.registerLocalDocument('doc-remote-rebuild');

  const remoteCandidatesCmd = {
    action: 'remote-manage' as const,
    deviceId: 'mini',
    request: { action: 'manage-group' as const, command: { action: 'candidates' as const, providerId: 'anthropic' } },
  };
  const remoteCreateLinkCmd = {
    action: 'remote-manage' as const,
    deviceId: 'mini',
    request: { action: 'manage-share' as const, command: { action: 'create-link' as const, providerId: 'anthropic' } },
  };

  const firstRemote = await cmd.command(nextLocalCtx(), remoteCandidatesCmd);
  const secondRemote = await cmd.command(nextLocalCtx(), remoteCandidatesCmd);
  assert.deepEqual(firstRemote, []);
  assert.deepEqual(secondRemote, []);
  const link1Calls = h.remoteWorkerCalls.filter(call => call.tag === 'link-1' && call.channel === 'provider-group:remote');
  assert.equal(link1Calls.length, 2, 'repeated remote management on same deviceLink must succeed without false connection-changed refusal');

  const callsBeforeShareLink = h.remoteWorkerCalls.length;
  await assert.rejects(
    cmd.command(nextLocalCtx(), remoteCreateLinkCmd),
    { code: 'UNSUPPORTED_CAPABILITY' },
    'remote share link creation via Host must be refused before sending',
  );
  assert.equal(h.remoteWorkerCalls.length, callsBeforeShareLink, 'refused remote share link creation must send zero remote worker calls');

  const enteredMidFlight = Promise.withResolvers<void>();
  const releaseMidFlight = Promise.withResolvers<void>();
  t.after(() => {
    h.setRemoteWorkerHook(null);
    releaseMidFlight.resolve();
  });
  h.setRemoteWorkerHook(async call => {
    if (call.tag === 'link-1' && call.channel === 'provider-group:remote') {
      enteredMidFlight.resolve();
      await releaseMidFlight.promise;
    }
  });
  const midFlightRemote = cmd.command(nextLocalCtx(), remoteCandidatesCmd);
  midFlightRemote.catch(() => undefined);
  await enteredMidFlight.promise;

  h.rebuildDeviceLink('link-2');
  h.setRemoteWorkerHook(null);
  releaseMidFlight.resolve();
  await assert.rejects(
    midFlightRemote,
    /changed|closed|unavailable|PRECONDITION_FAILED|REMOTE_AGENT_UNAVAILABLE/i,
    'rebuilding deviceLink mid-flight must reject in-flight remote management because link identity changed',
  );

  await assert.rejects(
    cmd.command(nextLocalCtx(), remoteCandidatesCmd),
    /unavailable|PRECONDITION_FAILED/i,
    'command owner bound to old deviceLink must stay retired after rebuild',
  );
  h.owner.sync();
  await waitFor(() => h.owner.providerGroup()?.receivedShareState() === 'confirmed', 'post-rebuild owner confirmed');
  const cmdAfterRebuild = h.owner.providerGroupCommand();
  assert.ok(cmdAfterRebuild && cmdAfterRebuild !== cmd, 'owner exposes fresh providerGroupCommand on rebuilt deviceLink');

  const afterRebuild = await cmdAfterRebuild.command(nextLocalCtx(), remoteCandidatesCmd);
  assert.deepEqual(afterRebuild, []);
  const link2Calls = h.remoteWorkerCalls.filter(call => call.tag === 'link-2' && call.channel === 'provider-group:remote');
  assert.equal(link2Calls.length, 1, 'rebuilt deviceLink must route subsequent remote management to new link');

  const callsBeforeShareLink2 = h.remoteWorkerCalls.length;
  await assert.rejects(
    cmdAfterRebuild.command(nextLocalCtx(), remoteCreateLinkCmd),
    { code: 'UNSUPPORTED_CAPABILITY' },
    'rebuilt deviceLink must still refuse remote share link creation before sending',
  );
  assert.equal(h.remoteWorkerCalls.length, callsBeforeShareLink2);

  const idAfterRebuild = 'joint-after-link-rebuild';
  h.seedSession(idAfterRebuild);
  const turnAfterRebuild = await h.runLiveShareTurn(h.outbound, idAfterRebuild, 'first', 'hello-after-rebuild', { replyText: 'rebuilt-ok' });
  assert.equal(turnAfterRebuild.route?.agentDeviceId, SHARE_AGENT_DEVICE_ID);
  assert.equal(
    turnAfterRebuild.events.some(e => e.type === 'text' && (e.data as { text?: string })?.text === 'rebuilt-ok'),
    true,
    'shared member turn succeeds cleanly after remote deviceLink rebuild',
  );
  await h.owner.close();
  assert.equal(h.outbound.disposed(), true);
});

test('overlapping handoff rejects before mutating in-flight state, and late prior release is discarded on successor success yet executed on successor failure', async t => {
  type ShareAdmission = Parameters<HostProviderGroupShareExecutionPort['handoff']['handoff']>[1];
  const capturedAdmissions = new Map<string, ShareAdmission[]>();
  const h = await createRealShareExecutionJoint(t, {
    members: [SHARE_MEMBER],
    wrapShareExecution: raw => ({
      handoff: {
        ...raw.handoff,
        async handoff(sessionId, admission, check, signal) {
          const list = capturedAdmissions.get(sessionId) ?? [];
          list.push(admission);
          capturedAdmissions.set(sessionId, list);
          return raw.handoff.handoff(sessionId, admission, check, signal);
        },
      },
      shareAccess: shareId => raw.shareAccess(shareId),
      dispose: () => raw.dispose(),
    }),
  });

  const idSuccess = 'joint-overlap-late-release-ok';
  h.seedSession(idSuccess);
  await h.runLiveShareTurn(h.outbound, idSuccess, 'first', 'gen1-overlap-ok', { replyText: 'gen1-ok' });
  const gen1Admission = capturedAdmissions.get(idSuccess)?.[0];
  assert.ok(gen1Admission, 'captured real gen1 admission for idSuccess');
  const gen1Slot = h.peers.ledger.slots.get(idSuccess)?.latest;
  assert.ok(gen1Slot, 'gen1 slot active');

  h.peers.ledger.allocateHook = async () => {
    throw new Error('[REMOTE_AGENT_UNAVAILABLE] skip-background-renew-for-reacquire');
  };
  await h.peers.advance(LEASE_MS - 30_000);
  const enteredAllocA = Promise.withResolvers<void>();
  const releaseAllocA = Promise.withResolvers<void>();
  t.after(() => {
    h.peers.ledger.allocateHook = null;
    releaseAllocA.resolve();
  });
  h.peers.ledger.allocateHook = async () => {
    enteredAllocA.resolve();
    await releaseAllocA.promise;
  };
  const gen2TurnA = h.runLiveShareTurn(h.outbound, idSuccess, 'continue', 'gen2-overlap-ok', { keepOpen: true });
  gen2TurnA.catch(() => undefined);
  await enteredAllocA.promise;

  const overlapAdmission = h.outbound.handoff.admit(
    { kind: 'member', member: SHARE_MEMBER, resolved: [] } as never,
    {
      sessionId: idSuccess,
      agentKind: 'cc',
      model: MODEL,
      exclude: new Set<string>(),
      controller: null,
    },
  );
  assert.equal(overlapAdmission.kind, 'share', 'overlap admission must resolve to share');
  await assert.rejects(
    h.outbound.handoff.handoff(idSuccess, overlapAdmission, () => {}, new AbortController().signal),
    /PRECONDITION_FAILED.*already in progress/i,
    'overlapping handoff for same session must reject without disturbing in-flight successor',
  );

  const releasesBeforeDeferred = h.peers.ledger.releases.length;
  await h.outbound.handoff.release(idSuccess, gen1Admission);
  assert.equal(
    h.peers.ledger.releases.length,
    releasesBeforeDeferred,
    'late prior release while successor handoff is in flight must be deferred rather than releasing immediately',
  );

  h.peers.ledger.allocateHook = null;
  releaseAllocA.resolve();
  const gen2A = await gen2TurnA;
  assert.equal(gen2A.route?.agentDeviceId, SHARE_AGENT_DEVICE_ID);
  assert.ok(gen2A.handle, 'successor turn produced active share handle');
  const gen2Slot = h.peers.ledger.slots.get(idSuccess)?.latest;
  assert.ok(gen2Slot && gen2Slot !== gen1Slot, 'successor allocated a fresh slot generation');
  assert.equal(
    h.peers.ledger.releases.length,
    releasesBeforeDeferred,
    'deferred prior release must be discarded once successor succeeds',
  );

  const allocsBeforeRenew = h.peers.ledger.allocations.filter(row => row.sessionId === idSuccess).length;
  await h.peers.advance(RENEW_MS);
  assert.equal(
    h.peers.ledger.allocations.filter(row => row.sessionId === idSuccess).length,
    allocsBeforeRenew + 1,
    'successor lease renews cleanly after rejected overlap and discarded deferred release',
  );
  const sendsBefore = h.executorState.sends.length;
  const follow = gen2A.handle.send({ type: 'user', content: 'gen2-after-overlap' });
  await waitFor(() => h.executorState.sends.length > sendsBefore, 'successor follow-up send reached executor');
  const doneBefore = gen2A.events.filter(e => e.type === 'done').length;
  h.executorState.emit!({ type: 'text', source: 'claude-code', data: { text: 'overlap-ok', isFinal: true } } as AgentEvent);
  h.executorState.emit!({ type: 'done', source: 'claude-code', data: {} } as AgentEvent);
  await waitFor(() => gen2A.events.filter(e => e.type === 'done').length > doneBefore, 'successor follow-up done');
  await follow;
  await gen2A.handle.close({ reason: 'navigation' });

  const idFail = 'joint-overlap-late-release-fail';
  h.seedSession(idFail);
  await h.runLiveShareTurn(h.outbound, idFail, 'first', 'gen1-overlap-fail', { replyText: 'gen1-fail-ok' });
  const gen1AdmissionFail = capturedAdmissions.get(idFail)?.[0];
  assert.ok(gen1AdmissionFail, 'captured real gen1 admission for idFail');
  assert.equal(h.peers.ledger.slots.has(idFail), true, 'gen1 slot active for idFail');

  h.peers.ledger.allocateHook = async () => {
    throw new Error('[REMOTE_AGENT_UNAVAILABLE] skip-background-renew-for-fail');
  };
  await h.peers.advance(LEASE_MS - 30_000);
  h.peers.ledger.allocateHook = null;
  const enteredConnectB = Promise.withResolvers<void>();
  const failConnectB = Promise.withResolvers<void>();
  t.after(() => {
    h.peers.wire.connectHook = null;
    failConnectB.resolve();
  });
  h.peers.wire.connectHook = async target => {
    if (target.role !== 'owner') return;
    enteredConnectB.resolve();
    await failConnectB.promise;
    throw new Error('[REMOTE_AGENT_UNAVAILABLE] successor-connect-failed');
  };
  const gen2TurnB = h.runLiveShareTurn(h.outbound, idFail, 'continue', 'gen2-overlap-fail');
  gen2TurnB.catch(() => undefined);
  await enteredConnectB.promise;

  const releasesBeforeFail = h.peers.ledger.releases.length;
  await h.outbound.handoff.release(idFail, gen1AdmissionFail);
  assert.equal(
    h.peers.ledger.releases.length,
    releasesBeforeFail,
    'prior release while failing successor is in flight must still defer until successor settles',
  );
  assert.equal(h.peers.ledger.slots.has(idFail), true, 'prior slot stays held until in-flight successor settles');

  h.peers.wire.connectHook = null;
  failConnectB.resolve();
  await assert.rejects(gen2TurnB, /successor-connect-failed|unavailable|PRECONDITION_FAILED/i);
  await waitFor(() => !h.peers.ledger.slots.has(idFail), 'deferred prior release executes on successor failure');
  assert.equal(h.peers.ledger.slots.has(idFail), false, 'failed successor must execute deferred prior release so prior slot is never orphaned');
  assert.ok(h.peers.ledger.releases.length > releasesBeforeFail, 'failed successor must flush peer release for deferred prior lease');
});

test('predecessor owner1/outbound1 delayed close teardown and release never detach, dispose, or revoke successor owner2/outbound2 on the same store', async t => {
  const h = await createRealShareExecutionJoint(t, { members: [SHARE_MEMBER] });
  await h.owner.close();
  assert.equal(h.outbound.disposed(), true);

  const outbound1 = h.createOutbound();
  const enteredRelease1 = Promise.withResolvers<void>();
  const unblockRelease1 = Promise.withResolvers<void>();
  const enteredDispose1 = Promise.withResolvers<void>();
  const unblockDispose1 = Promise.withResolvers<void>();
  t.after(() => {
    unblockRelease1.resolve();
    unblockDispose1.resolve();
  });
  const wrappedPort1: HostProviderGroupShareExecutionPort = {
    handoff: {
      ...outbound1.handoff,
      async release(sessionId, admission) {
        enteredRelease1.resolve();
        await unblockRelease1.promise;
        return outbound1.handoff.release(sessionId, admission);
      },
    },
    shareAccess: shareId => outbound1.shareAccess(shareId),
    async dispose() {
      enteredDispose1.resolve();
      await unblockDispose1.promise;
      return outbound1.dispose();
    },
  };
  const { owner: owner1 } = h.wireOwnerInstance(outbound1, () => wrappedPort1);
  await waitFor(() => owner1.providerGroup()?.receivedShareState() === 'confirmed', 'owner1 confirmed');

  const idOld = 'joint-close-predecessor-session';
  const idNew = 'joint-close-successor-session';
  h.seedSession(idOld);
  h.seedSession(idNew);

  const failingOldTurn = h.runLiveShareTurn(outbound1, idOld, 'first', 'fail-old-before-close', {
    returnNotStarted: new Error('synthetic-old-fail'),
  });
  failingOldTurn.catch(() => undefined);
  await enteredRelease1.promise;

  const closing1 = owner1.close();
  assert.equal(outbound1.disposed(), false, 'owner1 dispose waits for delayed release drain');

  const outbound2 = h.createOutbound();
  const { owner: owner2 } = h.wireOwnerInstance(outbound2);
  await waitFor(() => owner2.providerGroup()?.receivedShareState() === 'confirmed', 'owner2 confirmed while owner1 still closing');

  const gen2 = await h.runLiveShareTurn(outbound2, idNew, 'first', 'successor-during-predecessor-close', { keepOpen: true });
  assert.equal(gen2.route?.agentDeviceId, SHARE_AGENT_DEVICE_ID);
  assert.ok(gen2.handle, 'successor owner2 opened live share handle while owner1 close is still pending');
  const successorSlotGen = h.peers.ledger.slots.get(idNew)?.latest;
  assert.ok(successorSlotGen, 'successor slot active on peer');

  unblockRelease1.resolve();
  await enteredDispose1.promise;
  unblockDispose1.resolve();
  await closing1;
  await assert.rejects(failingOldTurn);

  assert.equal(outbound1.disposed(), true, 'predecessor outbound1 finished disposing');
  assert.equal(outbound2.disposed(), false, 'predecessor close teardown must NEVER dispose successor outbound2');
  assert.equal(h.peers.ledger.slots.has(idOld), false, 'predecessor old slot was cleanly released');
  assert.equal(
    h.peers.ledger.slots.get(idNew)?.latest,
    successorSlotGen,
    'predecessor delayed release/dispose must NEVER revoke successor live slot',
  );
  const successorAccess = h.attachedSources()?.shareAccess?.(SHARE);
  assert.ok(successorAccess, 'successor owner2 remains attached to store.execution after owner1 close finishes');
  assert.doesNotThrow(() => successorAccess(), 'successor shareAccess fence stays valid after owner1 close finishes');

  const allocsBeforeRenew = h.peers.ledger.allocations.filter(row => row.sessionId === idNew).length;
  await h.peers.advance(RENEW_MS);
  assert.equal(
    h.peers.ledger.allocations.filter(row => row.sessionId === idNew).length,
    allocsBeforeRenew + 1,
    'successor lease renews cleanly after predecessor close finishes',
  );

  const sendsBefore = h.executorState.sends.length;
  const followSend = gen2.handle.send({ type: 'user', content: 'successor-after-predecessor-closed' });
  await waitFor(() => h.executorState.sends.length > sendsBefore, 'successor follow-up send reached executor');
  const doneBefore = gen2.events.filter(e => e.type === 'done').length;
  h.executorState.emit!({ type: 'text', source: 'claude-code', data: { text: 'successor-intact', isFinal: true } } as AgentEvent);
  h.executorState.emit!({ type: 'done', source: 'claude-code', data: {} } as AgentEvent);
  await waitFor(() => gen2.events.filter(e => e.type === 'done').length > doneBefore, 'successor follow-up done');
  await followSend;
  await gen2.handle.close({ reason: 'navigation' });

  await owner2.close();
  assert.equal(outbound2.disposed(), true, 'closing successor owner2 disposes outbound2 cleanly');
});
