import '../boot-settings.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import test from 'node:test';
import {
  PROTOCOL_VERSION,
  PROVIDER_SHARE_RELAY_CAPABILITY,
  REMOTE_AGENT_CHANNEL,
  REMOTE_AGENT_PLUGIN_ENGINE_KIND,
  providerShareGuestPeer,
  providerShareHostPeer,
} from '@cindy/device-link';
import { PROVIDER_SHARE_IPC } from '../../../desktop/src/shared/providerShare.js';
import { reshareKeyFor } from '../../../desktop/src/main/remote-agent/host/groupRelay.js';
import { saveRemoteAgentLimits } from '../../../desktop/src/main/remote-agent/host/limitsStore.js';
import { createHostDeviceLink, HOST_DISPATCH_PORTS_WHILE_HELD } from '../device-link.js';
import { until } from '../test-support/provider-share-relay.js';
import { DEVICE, MEMBER, PROVIDER, SHARE } from '../test-support/provider-share-world.js';
import { DELEGATION_DISPATCH_PORT_NAMES } from './provider-share-device-link-inbound.js';
import {
  answerPluginMcpHandshake,
  createRealDeviceLinkHarness,
  DELEGATED_DEVICE,
  DELEGATED_MEMBER,
  DELEGATED_PEER,
  DELEGATED_SHARE,
  DELEGATION_GEN,
  GUEST_DEVICE,
  GUEST_PEER,
  MODEL_ALLOWED,
  MODEL_DENIED,
  pollUntil,
  readRecordedTurns,
} from '../test-support/provider-share-device-link-owner.js';

test('uninjected createHostDeviceLink preserves default-deny for share guests, original hold classes, and normal same-account hosting', async t => {
  for (const key of DELEGATION_DISPATCH_PORT_NAMES) {
    assert.equal(HOST_DISPATCH_PORTS_WHILE_HELD[key], 'unbound');
  }
  const h = await createRealDeviceLinkHarness(t, { injectGuestInbound: false });
  await h.activateAndBind({ ownerCompose: false });

  const guestClient = h.relay.spawnClient(GUEST_DEVICE, { shareId: SHARE, memberId: MEMBER });
  await until(() => guestClient.getStatus() === 'online', 'guest client online');
  const guestTarget = providerShareHostPeer(SHARE, DEVICE);
  await assert.rejects(
    () => guestClient.openLink(guestTarget, {
      controllerName: GUEST_DEVICE,
      protocolVersion: PROTOCOL_VERSION,
      appVersion: 'test',
      capabilities: [PROVIDER_SHARE_RELAY_CAPABILITY],
    }, 3_000),
    /control link closed by peer|ACCESS_REVOKED|PERMISSION_DENIED|LINK_REJECTED|refused|denied/i,
  );

  const normal = await h.connectNormal();
  const req = h.openPayload('normal-uninjected-1', { virtualWorkspace: false });
  const beforeUninjected = h.fakeMaker.runs.length;
  const openRes = await normal.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [req] });
  assert.equal(openRes.ok, true, JSON.stringify(openRes));
  await until(() => h.fakeMaker.runs.length > beforeUninjected, 'uninjected normal run started');
  const sendRes = await normal.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'call', runId: req.runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: 'hi' }] } }],
  });
  assert.equal(sendRes.ok, true);
  await pollUntil(normal.invoke, req.runId, [/reply:1/, /"type":"done"/]);
  const closeRes = await normal.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'close', runId: req.runId, mode: 'close', reason: 'navigation' }],
  });
  assert.equal(closeRes.ok, true);
});

test('real createHostDeviceLink guest starts, continues, and stops a builtin conversation on the single remoteAgentHost and single B6 usage writer alongside normal peer', async t => {
  const h = await createRealDeviceLinkHarness(t);
  const { deviceLink, started } = await h.activateAndBind();
  assert.ok(started);
  assert.deepEqual(h.bridge.state(), { closed: false, bound: true, runHostAttached: true, generation: 1 });

  const guest = await h.connectGuest();
  const req = h.openPayload('guest-builtin-lifecycle');
  const openRes = await guest.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [req] });
  assert.equal(openRes.ok, true, JSON.stringify(openRes));
  await until(() => h.fakeMaker.runs.length === 1, 'guest run started on deviceLink single runHost');
  const run = h.fakeMaker.runs[0]!;

  assert.ok(deviceLink.providerShareRuns.activeControllers().includes(GUEST_PEER));
  assert.equal(deviceLink.providerShareRuns.limitUsage()?.total, 1);

  const send1 = await guest.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'call', runId: req.runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: 'turn-1' }] } }],
  });
  assert.equal(send1.ok, true);
  await pollUntil(guest.invoke, req.runId, [/reply:1/, /"type":"done"/]);

  const send2 = await guest.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'call', runId: req.runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: 'turn-2' }] } }],
  });
  assert.equal(send2.ok, true);
  await pollUntil(guest.invoke, req.runId, [/reply:2/, /"type":"done"/]);

  h.fakeMaker.pauseNextSend();
  const send3 = await guest.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'call', runId: req.runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: 'turn-3' }] } }],
  });
  assert.equal(send3.ok, true);
  await until(() => run.pausedTurn !== null, 'turn-3 paused before abort');
  await run.pausedTurn!.promise;

  const stopRes = await guest.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'call', runId: req.runId, callId: randomUUID(), method: 'abort', payload: { json: [] } }],
  });
  assert.equal(stopRes.ok, true);
  await until(() => run.aborts >= 1, 'guest run aborted via deviceLink');

  const closeRes = await guest.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'close', runId: req.runId, mode: 'close', reason: 'navigation' }],
  });
  assert.equal(closeRes.ok, true);
  await until(() => run.closed, 'guest run closed');

  await started.service.guests!.settled();
  const usageFile = started.service.writer.usageFile;
  assert.deepEqual(readRecordedTurns(usageFile, SHARE, MEMBER), { turns: 2, tokens: 50 });

  const normal = await h.connectNormal();
  const normalReq = h.openPayload('normal-alongside-guest', { virtualWorkspace: false });
  const beforeNormal = h.fakeMaker.runs.length;
  const normalOpen = await normal.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [normalReq] });
  assert.equal(normalOpen.ok, true);
  await until(() => h.fakeMaker.runs.length > beforeNormal, 'normal run started alongside guest');
  const normalSend = await normal.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'call', runId: normalReq.runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: 'owner-hi' }] } }],
  });
  assert.equal(normalSend.ok, true);
  await pollUntil(normal.invoke, normalReq.runId, [/reply:1/, /"type":"done"/]);
  await normal.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'close', runId: normalReq.runId, mode: 'close', reason: 'navigation' }] });
  assert.deepEqual(readRecordedTurns(usageFile, SHARE, MEMBER), { turns: 2, tokens: 50 });
});

test('a guest asking to share further tells the owner once and refreshes the list when it is withdrawn', async t => {
  const h = await createRealDeviceLinkHarness(t);
  await h.activateAndBind();
  const guest = await h.connectGuest();
  const count = (channel: string) => h.fx.seen.pushes.filter(item => item === channel).length;
  const ask = async (entries: Array<{ key: string; name: string }>) => {
    const reply = await guest.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'reshare', entries }] });
    assert.equal(reply.ok, true, JSON.stringify(reply));
  };
  const listed = count(PROVIDER_SHARE_IPC.OWNED_CHANGED);
  await ask([{ key: reshareKeyFor('b-share', 'carol'), name: 'Carol' }]);
  assert.equal(count(PROVIDER_SHARE_IPC.RESHARE_REQUESTED), 1);
  assert.ok(count(PROVIDER_SHARE_IPC.OWNED_CHANGED) > listed);
  await ask([{ key: reshareKeyFor('b-share', 'carol'), name: 'Carol' }]);
  assert.equal(count(PROVIDER_SHARE_IPC.RESHARE_REQUESTED), 1);
  const before = count(PROVIDER_SHARE_IPC.OWNED_CHANGED);
  await ask([]);
  assert.equal(count(PROVIDER_SHARE_IPC.RESHARE_REQUESTED), 1);
  assert.ok(count(PROVIDER_SHARE_IPC.OWNED_CHANGED) > before);
});

test('task limits saved by the owner apply at once to share guests and to the owner’s own computers', async t => {
  const h = await createRealDeviceLinkHarness(t);
  await h.activateAndBind();
  await saveRemoteAgentLimits({ perDevice: 1, ownerPerDevice: 1 });
  for (const [index, peer] of [await h.connectNormal(), await h.connectGuest()].entries()) {
    const open = (id: string) => peer.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [h.openPayload(`${id}-${index}`, index ? {} : { virtualWorkspace: false })] });
    const before = h.fakeMaker.runs.length;
    assert.equal((await open('first')).ok, true);
    await until(() => h.fakeMaker.runs.length === before + 1, 'first task started');
    const refused = await open('second');
    assert.equal(refused.ok, false);
    assert.match(JSON.stringify(refused), /DEVICE_LIMIT/);
    await saveRemoteAgentLimits({ perDevice: 2, ownerPerDevice: 2 });
    const allowed = await open('third');
    assert.equal(allowed.ok, true, JSON.stringify(allowed));
    await until(() => h.fakeMaker.runs.length === before + 2, 'third task started');
    await saveRemoteAgentLimits({ perDevice: 1, ownerPerDevice: 1 });
  }
});

test('with share guests connected, the owner’s other computers still get text written here, and guests do not', async t => {
  const h = await createRealDeviceLinkHarness(t);
  await h.activateAndBind();
  const [mine, guest] = [await h.connectNormal(), await h.connectGuest()];
  const ask = async (peer: typeof mine, request: Record<string, unknown>) => peer.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [request] });
  const answer = (reply: Awaited<ReturnType<typeof ask>>) => (reply as { result?: Record<string, unknown> }).result;
  assert.equal(answer(await ask(mine, { op: 'caps' }))?.text, true);
  assert.equal(answer(await ask(guest, { op: 'caps' }))?.text, undefined);
  const requestId = randomUUID();
  const start = { op: 'text', action: 'start', requestId, providerId: PROVIDER, model: MODEL_ALLOWED, agentKind: 'claude-code', prompt: 'hello', systemPrompt: 'brief', maxTokens: 256, disableReasoning: true };
  assert.equal((await ask(guest, { ...start, requestId: randomUUID() })).ok, false);
  const started = await ask(mine, start);
  assert.equal(started.ok, true, JSON.stringify(started));
  await until(() => h.fakeMaker.texts.length === 1, 'the text was asked for');
  assert.deepEqual([answer(await ask(mine, { op: 'text', action: 'read', requestId, offset: 0 })), h.fakeMaker.texts], [{ text: 'written here', done: true }, ['hello']]);
});

test('real createHostDeviceLink enforces plugin engine per-member model access, guest offer, B6 token budget, and onAccessChanged revalidation', async t => {
  const h = await createRealDeviceLinkHarness(t);
  await h.models.set(PROVIDER, [MODEL_ALLOWED], MEMBER, () => {});
  const { started } = await h.activateAndBind();
  assert.ok(started);

  const guest = await h.connectGuest();

  const deniedModelRes = await guest.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [h.openPayload('plugin-denied-model', { agentKind: REMOTE_AGENT_PLUGIN_ENGINE_KIND, model: MODEL_DENIED })],
  });
  assert.equal(deniedModelRes.ok, false, 'disallowed model for member must be rejected on plugin engine');

  h.state.guestPluginOffered = false;
  const deniedOfferRes = await guest.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [h.openPayload('plugin-denied-offer', { agentKind: REMOTE_AGENT_PLUGIN_ENGINE_KIND, model: MODEL_ALLOWED })],
  });
  assert.equal(deniedOfferRes.ok, false, 'unoffered plugin engine must be rejected for guest');
  h.state.guestPluginOffered = true;

  const allowedReq = h.openPayload('plugin-allowed-1', { agentKind: REMOTE_AGENT_PLUGIN_ENGINE_KIND, model: MODEL_ALLOWED });
  const beforePlugin = h.fakeMaker.runs.length;
  const allowedRes = await guest.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [allowedReq] });
  assert.equal(allowedRes.ok, true, JSON.stringify(allowedRes));
  await answerPluginMcpHandshake(guest.invoke, allowedReq.runId);
  await until(() => h.fakeMaker.runs.length > beforePlugin, 'plugin engine guest run started');
  const send1 = await guest.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'call', runId: allowedReq.runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: 'plugin-turn-1' }] } }],
  });
  assert.equal(send1.ok, true, JSON.stringify(send1));
  await pollUntil(guest.invoke, allowedReq.runId, [/reply:1/, /"type":"done"/]);
  await guest.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'close', runId: allowedReq.runId, mode: 'close', reason: 'navigation' }] });

  await started.service.guests!.settled();
  const usageFile = started.service.writer.usageFile;
  assert.ok(readRecordedTurns(usageFile, SHARE, MEMBER).tokens >= 25, 'B6 usage must record plugin tokens');

  await h.models.setTokenLimit(
    PROVIDER,
    MEMBER,
    { basis: 'member-input-output-30d', enabled: true, maxTokens: 10 },
    () => {},
  );
  await until(
    () => started.service.current()?.reconciled() === true && started.service.guests?.admission.state().phase === 'ready',
    'reconciled after setting token limit',
  );
  const budgetDeniedRes = await guest.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [h.openPayload('plugin-over-budget', { agentKind: REMOTE_AGENT_PLUGIN_ENGINE_KIND, model: MODEL_ALLOWED })],
  });
  assert.equal(budgetDeniedRes.ok, false, 'exceeded B6 token budget must block guest plugin engine open');

  await h.models.setTokenLimit(PROVIDER, MEMBER, null, () => {});
  await until(
    () => started.service.current()?.reconciled() === true && started.service.guests?.admission.state().phase === 'ready',
    'reconciled after clearing token limit',
  );
  const liveReq = h.openPayload('plugin-revalidate-live', { agentKind: REMOTE_AGENT_PLUGIN_ENGINE_KIND, model: MODEL_ALLOWED });
  const beforeLive = h.fakeMaker.runs.length;
  const liveOpen = await guest.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [liveReq] });
  assert.equal(liveOpen.ok, true, JSON.stringify(liveOpen));
  await answerPluginMcpHandshake(guest.invoke, liveReq.runId);
  await until(() => h.fakeMaker.runs.length > beforeLive, 'live plugin run started');
  const liveRun = h.fakeMaker.runs[h.fakeMaker.runs.length - 1]!;

  h.state.guestPluginOffered = false;
  h.firePluginAccessChanged();
  await until(() => liveRun.closed || liveRun.aborts > 0, 'onAccessChanged must revalidate and terminate active guest plugin run');
});

test('real createHostDeviceLink wires R4 delegation ports through dispatch and enforces remote-agent-only channel and invalidation', async t => {
  const h = await createRealDeviceLinkHarness(t, { enableDelegation: true });
  await h.activateAndBind();

  assert.ok(h.ownerActivation.currentDelegation(), 'delegation session must be active');
  const session = h.state.delegationSession;
  assert.ok(session);

  const sessionId = 'delegated-session-1';
  const guard = { current: () => {}, check: () => {}, signal: session.signal };
  const replaced = await session.lease.delegation.delegate('origin-owner-dev', {
    op: 'delegate',
    action: 'grant',
    shareId: DELEGATED_SHARE,
    memberId: DELEGATED_MEMBER,
    guestDeviceId: DELEGATED_DEVICE,
    providerId: PROVIDER,
    model: MODEL_ALLOWED,
    sessionId,
    generation: DELEGATION_GEN,
    cleanupEpoch: 1,
  }, guard);
  assert.equal(replaced, false);

  const ports = h.ownerActivation.deviceLink.dispatchDelegationPorts;
  assert.deepEqual(ports.delegatedProviderShareGuestAccess(DELEGATED_PEER), {
    shareId: DELEGATED_SHARE,
    memberId: DELEGATED_MEMBER,
    providerId: PROVIDER,
  });
  assert.equal(h.ownerActivation.deviceLink.providerShareAccess.catalogGuestAccess!(DELEGATED_PEER), null);
  assert.equal(h.ownerActivation.deviceLink.providerShareAccess.denial?.(GUEST_PEER), null);
  assert.equal(ports.locallyProvenProviderShareDelegation(DELEGATED_PEER), true);
  const leases = ports.delegatedProviderShareLeases();
  assert.equal(leases.length, 1);
  assert.equal(leases[0]!.peer, DELEGATED_PEER);

  const delegated = await h.connectGuest(DELEGATED_DEVICE, DELEGATED_SHARE, DELEGATED_MEMBER);
  const capsRes = await delegated.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'caps' }] });
  assert.equal(capsRes.ok, true, JSON.stringify(capsRes));

  const nonAgentRes = await delegated.invoke({
    channel: 'maker:provider:list',
    args: [],
  });
  assert.equal(nonAgentRes.ok, false, 'delegated peer must be restricted to REMOTE_AGENT_CHANNEL');

  ports.invalidateProviderShareDelegation(DELEGATED_PEER, sessionId, leases[0]!.lease.nonce);
  assert.equal(ports.delegatedProviderShareGuestAccess(DELEGATED_PEER), null);
});

test('real createHostDeviceLink enforces profile hold with zero disk writes and terminates running guest on revocation while sparing normal peer', async t => {
  const h = await createRealDeviceLinkHarness(t);
  const { deviceLink, started } = await h.activateAndBind();
  assert.ok(started);

  const guest = await h.connectGuest();
  const normal = await h.connectNormal();

  const usageFile = started.service.writer.usageFile;
  const beforeReq = h.openPayload('guest-before-hold');
  const beforeHoldRuns = h.fakeMaker.runs.length;
  assert.equal((await guest.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [beforeReq] })).ok, true);
  await until(() => h.fakeMaker.runs.length > beforeHoldRuns, 'pre-hold guest run started');
  assert.equal((await guest.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'call', runId: beforeReq.runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: 'pre-hold' }] } }],
  })).ok, true);
  await pollUntil(guest.invoke, beforeReq.runId, [/reply:1/, /"type":"done"/]);
  await guest.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'close', runId: beforeReq.runId, mode: 'close', reason: 'navigation' }] });
  await started.service.guests!.settled();
  assert.equal(readRecordedTurns(usageFile, SHARE, MEMBER).turns, 1);
  const bytesBeforeHold = fs.readFileSync(usageFile, 'utf8');

  h.fx.hold();
  await h.ownerActivation.syncAccess();
  const heldOpenRes = await guest.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [h.openPayload('guest-during-hold')] })
    .then(res => res.ok)
    .catch(() => false);
  assert.equal(heldOpenRes, false, 'guest open must be rejected while held');
  assert.equal(fs.readFileSync(usageFile, 'utf8'), bytesBeforeHold, 'hold rejection must produce zero usage disk writes');

  const normalCapsWhileHeld = await normal.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'caps' }] });
  assert.equal(normalCapsWhileHeld.ok, true, 'normal same-account read caps must continue working while held');

  h.fx.release();
  await until(
    () => started.service.current()?.reconciled() === true && started.service.guests?.admission.state().phase === 'ready',
    'share reconciled after hold release',
  );
  const guestPostHold = await h.connectGuest('dl-inbound-guest-post-hold');
  const postHoldReq = h.openPayload('guest-after-hold');
  const beforePostHold = h.fakeMaker.runs.length;
  const postHoldOpen = await guestPostHold.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [postHoldReq] });
  assert.equal(postHoldOpen.ok, true, JSON.stringify(postHoldOpen));
  await until(() => h.fakeMaker.runs.length > beforePostHold, 'post-hold guest run started');
  const runningGuest = h.fakeMaker.runs[h.fakeMaker.runs.length - 1]!;
  assert.ok(deviceLink.providerShareRuns.activeControllers().includes(providerShareGuestPeer(SHARE, MEMBER, 'dl-inbound-guest-post-hold')));

  const normalLiveReq = h.openPayload('normal-during-guest-revoke', { virtualWorkspace: false });
  const beforeNormalLive = h.fakeMaker.runs.length;
  assert.equal((await normal.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [normalLiveReq] })).ok, true);
  await until(() => h.fakeMaker.runs.length > beforeNormalLive, 'normal live run started');
  const runningNormal = h.fakeMaker.runs[h.fakeMaker.runs.length - 1]!;

  h.fx.state.members = [];
  await started.service.current()!.command.lifecycle.refresh('revoke-member');
  await h.ownerActivation.syncAccess();
  await until(() => runningGuest.closed || runningGuest.aborts > 0, 'revocation must immediately terminate running guest');
  assert.equal(runningNormal.closed, false, 'normal same-account run must stay alive during guest revocation');

  const reopenAfterRevoke = await guestPostHold.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [h.openPayload('guest-after-revoke')] })
    .then(res => res.ok)
    .catch(() => false);
  assert.equal(reopenAfterRevoke, false, 'revoked guest must not re-open');

  assert.equal((await normal.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'call', runId: normalLiveReq.runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: 'still-ok' }] } }],
  })).ok, true);
  await pollUntil(normal.invoke, normalLiveReq.runId, [/reply:1/, /"type":"done"/]);
  await normal.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'close', runId: normalLiveReq.runId, mode: 'close', reason: 'navigation' }] });
});

test('real createHostDeviceLink handles account switch, stop/destroy, clean rebind on new device link, and bridge close fail-closed', async t => {
  const h = await createRealDeviceLinkHarness(t);
  const ownerA = h.fx.owner;
  const ownerB = `${ownerA}-next`;
  const { deviceLink: deviceLinkA, started: startedA } = await h.activateAndBind();
  assert.ok(startedA);

  const guestA = await h.connectGuest();
  const usageFileA = startedA.service.writer.usageFile;
  const reqA = h.openPayload('owner-a-run');
  const beforeOwnerA = h.fakeMaker.runs.length;
  assert.equal((await guestA.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [reqA] })).ok, true);
  await until(() => h.fakeMaker.runs.length > beforeOwnerA, 'owner A guest run started');
  assert.equal((await guestA.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'call', runId: reqA.runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: 'owner-a-turn' }] } }],
  })).ok, true);
  await pollUntil(guestA.invoke, reqA.runId, [/reply:1/, /"type":"done"/]);
  await startedA.service.guests!.settled();
  assert.equal(readRecordedTurns(usageFileA, SHARE, MEMBER).turns, 1);
  const bytesOwnerA = fs.readFileSync(usageFileA, 'utf8');

  await h.fx.enter(ownerB);
  const staleRes = await guestA.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [h.openPayload('stale-owner-a')] })
    .then(res => res.ok)
    .catch(() => false);
  assert.equal(staleRes, false, 'account switch must immediately reject stale owner A guest');
  assert.equal(fs.readFileSync(usageFileA, 'utf8'), bytesOwnerA, 'account switch must not write to Owner A usage file');

  await h.fx.activation.retire();
  await deviceLinkA.stop();
  assert.deepEqual(h.bridge.state(), { closed: false, bound: false, runHostAttached: false, generation: 1 });

  const memberB = 'member-owner-b-dl';
  h.fx.state.members = [{
    displayName: 'Guest B',
    avatarUrl: null,
    region: 'global',
    memberId: memberB,
    status: 'active',
    joinedAt: '2026-12-26T00:00:00.000Z',
  }];
  const { deviceLink: deviceLinkB, started: startedB } = await h.activateAndBind();
  assert.ok(startedB);
  assert.deepEqual(h.bridge.state(), { closed: false, bound: true, runHostAttached: true, generation: 2 });

  const guestB = await h.connectGuest('dl-inbound-guest-b', SHARE, memberB);
  const reqB = h.openPayload('owner-b-run');
  const beforeOwnerB = h.fakeMaker.runs.length;
  assert.equal((await guestB.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [reqB] })).ok, true);
  await until(() => h.fakeMaker.runs.length > beforeOwnerB, 'owner B guest run started');
  assert.equal((await guestB.invoke({
    channel: REMOTE_AGENT_CHANNEL,
    args: [{ op: 'call', runId: reqB.runId, callId: randomUUID(), method: 'send', payload: { json: [{ type: 'user', content: 'owner-b-turn' }] } }],
  })).ok, true);
  await pollUntil(guestB.invoke, reqB.runId, [/reply:1/, /"type":"done"/]);
  await guestB.invoke({ channel: REMOTE_AGENT_CHANNEL, args: [{ op: 'close', runId: reqB.runId, mode: 'close', reason: 'navigation' }] });

  await startedB.service.guests!.settled();
  const usageFileB = startedB.service.writer.usageFile;
  assert.deepEqual(readRecordedTurns(usageFileB, SHARE, memberB), { turns: 1, tokens: 25 });
  assert.deepEqual(readRecordedTurns(usageFileA, SHARE, MEMBER), { turns: 1, tokens: 25 }, 'Owner B turn must never mutate Owner A member usage');

  await h.fx.activation.close();
  await deviceLinkB.stop();
  await h.ownerActivation.close();
  h.bridge.close();
  assert.deepEqual(h.bridge.state(), { closed: true, bound: false, runHostAttached: false, generation: 2 });
  assert.equal(h.bridge.inboundDeps.current(), false);
  assert.equal(h.bridge.inboundDeps.businessWriteHold(), true);
});
