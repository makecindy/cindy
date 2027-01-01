import '../boot-settings.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentEvent } from '@cindy/maker-core';
import {
  commitVolatileAppSession,
} from '../../../desktop/src/main/appSessionState.js';
import { setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import type { ProviderGroupShareAdmission } from '../agent/wave4/providerGroup/shareHandoffCore.js';
import { OPEN_EXECUTION_GATE } from '../test-support/providerGroupExecutionGate.js';
import { RENEW_MS } from '../test-support/provider-group-share-access.fixture.js';
import { LEASE_MS, SHARE } from '../test-support/share-executor-peers.js';
import {
  createRealShareExecutionJoint,
  waitFor,
  EXECUTOR,
  MODEL,
  SHARE_AGENT_DEVICE_ID,
  SHARE_MEMBER,
  SHARE_MEMBER_KEY,
} from '../test-support/provider-group-share-execution-joint.fixture.js';
import type { HostProviderGroupOwner, HostProviderGroupShareExecutionPort } from './provider-group-owner.js';

for (const transition of ['hold-roundtrip', 'account-roundtrip', 'db-switch', 'owner-replacement'] as const) {
  test(`two-layer fence across ${transition}: old auth cannot dispatch/send/renew, new gen hands off cleanly, late old release does not harm new gen`, async t => {
    let realGen1Admission: Extract<ProviderGroupShareAdmission, { kind: 'share' }> | null = null;
    const h = await createRealShareExecutionJoint(t, {
      members: [SHARE_MEMBER],
      wrapShareExecution(outbound) {
        return {
          handoff: {
            ...outbound.handoff,
            handoff: (sessionId, admission, check, signal) => {
              if (!realGen1Admission) realGen1Admission = admission;
              return outbound.handoff.handoff(sessionId, admission, check, signal);
            },
          },
          shareAccess: shareId => outbound.shareAccess(shareId),
          dispose: () => outbound.dispose(),
        };
      },
    });
    const id = `joint-fence-${transition}`;
    h.seedSession(id);

    const oldShareAccessFn = h.attachedSources()?.shareAccess;
    assert.ok(oldShareAccessFn);
    const oldOwnerAccess = oldShareAccessFn(SHARE);
    assert.ok(oldOwnerAccess);
    oldOwnerAccess();

    const first = await h.runLiveShareTurn(h.outbound, id, 'first', 'gen1-live', { keepOpen: true });
    assert.ok(first.handle);
    const oldHandle = first.handle!;
    const oldEvents = first.events;
    const oldGeneration = h.peers.ledger.slots.get(id)?.latest;
    assert.ok(oldGeneration, 'gen1 slot must exist on owner peer');
    assert.ok(realGen1Admission, 'must capture real gen1 admission passed to handoff()');
    const oldAdmission = realGen1Admission as Extract<ProviderGroupShareAdmission, { kind: 'share' }>;
    assert.equal(h.outbound.handoff.authorized(id, oldAdmission).executorDeviceId, EXECUTOR);

    let activeOutbound = h.outbound;
    let newOwner: HostProviderGroupOwner | null = null;

    if (transition === 'hold-roundtrip') {
      h.state.held = true;
      h.state.holdGen += 1;
      h.profileHolds.notify();
      h.owner.sync();
      h.notifyBoundary();
      await h.peers.settle();
      h.state.held = false;
      h.profileHolds.notify();
      h.owner.sync();
      h.notifyBoundary();
      await h.waitShareDirectoryReady();
      await waitFor(() => h.owner.providerGroup()?.receivedShareState() === 'confirmed', 'post-hold owner confirmed');
      await h.peers.settle();
    } else if (transition === 'account-roundtrip') {
      commitVolatileAppSession('cloud', `other-owner-${transition}`, true);
      h.notifyBoundary();
      await h.peers.settle();
      commitVolatileAppSession('cloud', h.ownerId, true);
      h.notifyBoundary();
      await h.waitShareDirectoryReady();
      await waitFor(() => h.owner.providerGroup()?.receivedShareState() === 'confirmed', 'post-account-switch owner confirmed');
    } else if (transition === 'db-switch') {
      const db2 = await h.openMigratedDb('secondary.sqlite');
      setCurrentDbClient(db2.client, h.ownerId);
      h.seedSession(id, { sdkSessionId: oldHandle.id, agentDeviceId: SHARE_AGENT_DEVICE_ID });
      h.owner.sync();
      await waitFor(() => h.owner.providerGroup()?.receivedShareState() === 'confirmed', 'post-db-switch owner confirmed');
    } else if (transition === 'owner-replacement') {
      h.rotateSessionLease();
      assert.throws(() => oldOwnerAccess(), /PERMISSION_DENIED/, 'in-place owner bundle lease replacement must immediately reject old owner shareAccess');
      const releasesBeforeOwnerClose = h.peers.ledger.releases.length;
      await h.owner.close();
      assert.equal(h.outbound.disposed(), true, 'closing replaced owner1 disposes outbound1');
      assert.equal(
        h.peers.ledger.slots.has(id),
        false,
        'closing replaced owner1 disposes outbound1 and returns gen1 peer slot',
      );
      assert.equal(
        h.peers.ledger.releases.filter(row => row.sessionId === id && row.generation === oldGeneration).length,
        1,
        'closing replaced owner1 must return gen1 peer slot exactly once',
      );
      assert.equal(h.peers.ledger.releases.length, releasesBeforeOwnerClose + 1);
      activeOutbound = h.createOutbound();
      const replaced = h.wireOwnerInstance(activeOutbound);
      newOwner = replaced.owner;
      await waitFor(() => newOwner!.providerGroup()?.receivedShareState() === 'confirmed', 'replacement owner confirmed');
    }

    assert.throws(() => oldOwnerAccess(), /PERMISSION_DENIED|SHARE_UNAVAILABLE/, `${transition}: old owner shareAccess must fail`);
    await waitFor(
      () => oldEvents.some(e => e.type === 'error' && (e.data as { isTerminal?: boolean })?.isTerminal),
      `${transition}: old live session must terminate`,
    );
    assert.throws(() => h.outbound.handoff.authorized(id, oldAdmission), /SHARE_UNAVAILABLE|PRECONDITION_FAILED/);
    const sendsBeforeStale = h.executorState.sends.length;
    await assert.rejects(() => oldHandle.send({ type: 'user', content: 'stale-send' }));
    assert.equal(h.executorState.sends.length, sendsBeforeStale, `${transition}: stale handle must not send`);
    const allocsBeforeRenew = h.peers.ledger.allocations.filter(row => row.sessionId === id).length;
    await h.peers.advance(RENEW_MS);
    assert.equal(
      h.peers.ledger.allocations.filter(row => row.sessionId === id).length,
      allocsBeforeRenew,
      `${transition}: old generation must not renew`,
    );

    const releasesBeforePreGen2 = h.peers.ledger.releases.length;
    await h.outbound.handoff.release(id, oldAdmission);
    assert.equal(
      h.peers.ledger.releases.length,
      releasesBeforePreGen2,
      `${transition}: stale real gen1 admission release before gen2 must be blocked by assertCurrent/disposed`,
    );

    const gen2 = await h.runLiveShareTurn(activeOutbound, id, 'continue', 'gen2-live', { keepOpen: true });
    assert.equal(gen2.route?.agentDeviceId, SHARE_AGENT_DEVICE_ID);
    assert.ok(gen2.handle);
    const newGeneration = h.peers.ledger.slots.get(id)?.latest;
    assert.ok(newGeneration);
    assert.notEqual(newGeneration, oldGeneration, `${transition}: new generation must allocate a fresh slot generation`);

    await h.outbound.handoff.release(id, oldAdmission);
    assert.equal(
      h.peers.ledger.slots.get(id)?.latest,
      newGeneration,
      `${transition}: late release from real gen1 admission after gen2 must not harm new generation slot`,
    );

    const allocsBeforeGen2Renew = h.peers.ledger.allocations.filter(row => row.sessionId === id).length;
    await h.peers.advance(RENEW_MS);
    assert.equal(
      h.peers.ledger.allocations.filter(row => row.sessionId === id).length,
      allocsBeforeGen2Renew + 1,
      `${transition}: new generation must renew cleanly after late old release`,
    );

    const sendsBeforeGen2Follow = h.executorState.sends.length;
    const followSend = gen2.handle!.send({ type: 'user', content: 'gen2-after-late-release' });
    await waitFor(() => h.executorState.sends.length > sendsBeforeGen2Follow, 'gen2 follow-up send reached executor');
    const doneBefore = gen2.events.filter(e => e.type === 'done').length;
    h.executorState.emit!({ type: 'text', source: 'claude-code', data: { text: 'gen2-ok', isFinal: true } } as AgentEvent);
    h.executorState.emit!({ type: 'done', source: 'claude-code', data: {} } as AgentEvent);
    await waitFor(() => gen2.events.filter(e => e.type === 'done').length > doneBefore, 'gen2 follow-up done');
    await followSend;
    await gen2.handle!.close({ reason: 'navigation' });

    if (transition === 'owner-replacement') {
      assert.equal(activeOutbound.disposed(), false, 'replacement owner2 outbound remains active');
      const postCloseTurn = await h.runLiveShareTurn(activeOutbound, id, 'continue', 'owner2-still-alive', { replyText: 'owner2-ok' });
      assert.equal(postCloseTurn.route?.agentDeviceId, SHARE_AGENT_DEVICE_ID);
      assert.equal(postCloseTurn.events.some(e => e.type === 'text' && (e.data as { text?: string })?.text === 'owner2-ok'), true);
      await newOwner!.close();
      assert.equal(activeOutbound.disposed(), true, 'closing replacement owner2 disposes outbound2');
    }

    assert.equal(LEASE_MS > RENEW_MS, true);
  });
}

test('two-layer fence mutation proof: D7 owner fence blocks owner-replacement/writer-loss even when raw D4 shareAccess is still open, and D4 scope fence blocks DB switch independently', async t => {
  const h = await createRealShareExecutionJoint(t, { members: [SHARE_MEMBER] });
  const ownerShareAccess = h.attachedSources()?.shareAccess;
  assert.ok(ownerShareAccess);
  const ownerCaptured = ownerShareAccess(SHARE);
  const rawD4Captured = h.outbound.shareAccess(SHARE);
  assert.ok(ownerCaptured);
  assert.ok(rawD4Captured);

  const policy = h.store.writer.policy();
  assert.ok(policy);
  h.store.writer.release(policy);
  assert.throws(() => ownerCaptured(), /PERMISSION_DENIED/, 'D7 owner fence blocks lost writer policy');
  assert.doesNotThrow(
    () => rawD4Captured(),
    'mutation proof: bypassing D7 owner fence leaves raw D4 shareAccess open when writer policy is released',
  );
  h.store.writer.bind(policy);

  const db2 = await h.openMigratedDb('mutation-db2.sqlite');
  setCurrentDbClient(db2.client, h.ownerId);
  assert.throws(
    () => rawD4Captured(),
    /SHARE_UNAVAILABLE/,
    'mutation proof: D4 scope fence independently rejects DB switch even without D7 owner fence',
  );

  const closedGate = await createRealShareExecutionJoint(t, {
    members: [SHARE_MEMBER],
    executionGate: { open: () => false },
  });
  assert.equal(closedGate.state.shareExecutionReads, 0, 'closed executionGate never reads shareExecution');
  await closedGate.owner.close();
  assert.equal(closedGate.state.shareExecutionReads, 0, 'closed executionGate owner.close() never reads shareExecution');
  assert.equal(closedGate.outbound.disposed(), false, 'dormant owner.close() does not touch unread shareExecution');
});
