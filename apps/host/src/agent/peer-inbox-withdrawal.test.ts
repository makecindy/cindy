import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { AgentInputCoordinator } from '../../../desktop/src/main/maker-ipc/agent-input-coordinator.js';
import { bindTaskActionInput } from '../../../desktop/src/main/maker-ipc/taskActionAuthorization.js';
import { bindPeerInboxTurnOutcome, matchesPeerInboxClaim } from '../../../desktop/src/main/peer-inbox/peerInboxTurn.js';
import { PEER_INBOX_PREFERENCE_KEY } from '../../../desktop/src/shared/peerInbox.js';
import { hostCoordinatorDeps, type HostCoordinatorContext } from './coordinator-deps.js';
import { createHostPeerInbox } from './peer-inbox.js';

const LIN = '00000000-0000-4000-8000-000000000002';
const MESSAGE = '10000000-0000-4000-8000-000000000001';
const TASK = 'task-lin';
const TEXT = 'Is the build green?';

async function host(t: TestContext) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-peer-withdrawal-'));
  const file = path.join(root, 'peer-inbox.json');
  const message = {
    id: MESSAGE, seq: '1', threadId: MESSAGE, fromId: LIN, toId: 'me', replyToId: null, text: TEXT,
    createdAt: '2026-12-17T00:00:00.000Z', recalled: false, state: 'new', handledAt: null, outcome: null,
    requestedAt: null as string | null, attempts: 0, claimed: false,
  };
  const settled: string[] = [];
  const settlements: Array<Promise<void> | undefined> = [];
  let epoch = 0;
  let running = true;
  let authorized = true;
  const { onDiscardedQueuedMessage } = hostCoordinatorDeps({
    deps: {}, executor: {}, coordinator: () => coordinator,
    sealDiscardedInput() {}, afterSnapshot() {}, acceptedCallbacks: { discard() {} },
    schedulePreparations: new Map(), scheduleDiscardWatchers: new Map(),
    autoResume: {
      settleUndispatchedInterruptedAutoResume() {},
      autoResumeBookkeeping: { flushSuppressedErrorForRetry() {} },
    },
  } as unknown as HostCoordinatorContext);
  const coordinator: AgentInputCoordinator = new AgentInputCoordinator({
    closeSessionForRebuild: async () => {},
    sendToAgent: async () => { throw new Error('The fixture never dispatches a turn'); },
    steerToAgent: async () => {}, abortSession: async () => {},
    isTurnRunning: () => running, hasPendingInteraction: () => false,
    getAgentKind: () => 'codex', getSdkSessionId: async () => 'sdk-fixture',
    createUserMessage: async () => ({} as never), touchUserSend: async () => {},
    emitProjection: () => {}, onDiscardedQueuedMessage,
  });
  const inbox = createHostPeerInbox({
    ready: () => true,
    profileHoldGeneration: () => 0,
    request: async (route, init) => {
      init.assertCurrent?.();
      if (route === '/inbox/settings') return { enabled: true, deviceId: 'host', thisDevice: 'host', revision: 1, seenAt: null, unseen: 0 };
      if (route.startsWith('/inbox/messages?box=in')) return { messages: [{ ...message }], people: { [LIN]: { id: LIN, name: 'Lin' } }, nextBefore: null };
      if (route.startsWith('/inbox/messages?box=out')) return { messages: [], people: {} };
      if (route === '/inbox/contacts') return [];
      if (route.startsWith('/preferences')) return [{ key: PEER_INBOX_PREFERENCE_KEY, value: { people: { [LIN]: { arrival: 'now' } } }, revision: 1 }];
      if (route.endsWith('/request')) {
        message.requestedAt = '2026-12-17T00:00:01.000Z';
        return {};
      }
      if (route.endsWith('/claim')) {
        if ((init.body as { epoch?: number }).epoch === undefined) { epoch += 1; message.attempts += 1; }
        message.claimed = true;
        return { epoch };
      }
      settled.push(route.split('/').at(-1)!);
      Object.assign(message, { claimed: false, requestedAt: null });
      return {};
    },
    subscribePreferenceChanges: () => () => {},
    bindTurnOutcome: sink => bindPeerInboxTurnOutcome((...outcome) => { settlements.push(sink(...outcome)); }),
    ownerKey: () => 'owner-a',
    localStateFile: () => file,
    deviceName: () => 'Build Host',
    defaultRoute: () => ({ agentKind: 'codex', model: 'gpt-fixture' }),
    taskTitle: name => `Message from ${name}`,
    createTask: async () => {},
    discardTask: async () => {},
    enqueue: async (sessionId, input, handoff) => {
      const item: Parameters<AgentInputCoordinator['enqueue']>[1] = {
        clientId: input.clientId, text: input.text, persistedContent: input.text,
        peerInbox: handoff.peerInbox, sourcePlugin: handoff.sourcePlugin,
        model: 'gpt-fixture', effort: 'medium', permissionMode: 'default', workingDir: root,
        chatMessage: { clientId: input.clientId, role: 'user', content: input.text, createdAt: message.createdAt },
        createOpts: { agentKind: 'codex', model: 'gpt-fixture', effort: 'medium', permissionMode: 'default', workingDir: root, userPrompt: '' },
      };
      bindTaskActionInput(sessionId, item, async () => { if (!authorized) throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED'); });
      coordinator.enqueue(sessionId, item);
      return { ok: true };
    },
    isSessionUsable: async () => true,
    hasPendingInput: async (sessionId, messageId, clientId) =>
      coordinator.hasQueuedItemWhere(sessionId, item => matchesPeerInboxClaim(item, messageId, clientId), { includeRecovery: true }),
    publishChanged: () => {},
    createId: () => TASK,
    warn: () => {},
  });
  t.after(() => {
    inbox.dispose();
    coordinator.clearSession(TASK);
    fs.rmSync(root, { recursive: true, force: true });
  });
  await inbox.inbox()!.sync();
  return {
    coordinator, settled, message,
    queue: () => coordinator.getProjection(TASK).pendingQueue.map(item => item.text),
    withdrawn: () => (JSON.parse(fs.readFileSync(file, 'utf8')) as { withdrawn?: string[] }).withdrawn ?? [],
    revokeAndDrain: () => {
      authorized = false;
      running = false;
      coordinator.wakeSession(TASK, 'authorization-fixture');
    },
    restoreBusyTask: () => { authorized = true; running = true; },
    finishSettlement: async () => {
      for (let turn = 0; settlements.length === 0 && turn < 100; turn += 1) await new Promise(resolve => setImmediate(resolve));
      assert.equal(settlements.length, 1);
      await Promise.all(settlements);
    },
    passDebounce: async () => {
      t.mock.timers.tick(250);
      await inbox.inbox()!.sync();
    },
    handle: () => inbox.inbox()!.act({ kind: 'handle', messageId: MESSAGE }),
  };
}

test('a Cindy message withdrawn from the Host queue waits until the user asks for it again', async t => {
  const h = await host(t);
  assert.deepEqual(h.queue(), [TEXT]);
  h.coordinator.remove(TASK, `peer-inbox:${MESSAGE}:1`);
  await h.finishSettlement();
  assert.deepEqual(h.settled, ['release']);
  assert.equal(h.message.claimed, false);

  await h.passDebounce();
  assert.deepEqual(h.queue(), []);
  assert.deepEqual(h.withdrawn(), [MESSAGE]);

  await h.handle();
  assert.deepEqual(h.queue(), [TEXT]);
  assert.deepEqual(h.withdrawn(), []);
});

for (const action of ['stop', 'clear', 'authorization expiry'] as const) {
  test(`a Cindy message dropped by ${action} on the Host is still retried`, async t => {
    const h = await host(t);
    if (action === 'stop') h.coordinator.stop(TASK);
    else if (action === 'clear') h.coordinator.clearSession(TASK);
    else h.revokeAndDrain();
    await h.finishSettlement();
    h.restoreBusyTask();
    assert.deepEqual(h.settled, ['release']);
    assert.deepEqual(h.queue(), []);
    assert.deepEqual(h.withdrawn(), []);

    await h.passDebounce();
    assert.deepEqual(h.queue(), [TEXT]);
  });
}
