import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { TurnDispatchRejectedError } from '@cindy/maker-core';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { createInputQueue } from './input-queue.mjs';
import { createHostProductTurn } from './product-turn.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { configureHostOwner } from './claude-auth.mjs';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { getActiveAppSession } from '../../../desktop/src/main/appSessionState.ts';
import {
  awaitAgentInputQueueSnapshotPersistence,
  getPersistedInputClientIds,
  loadAgentInputQueueSnapshotState,
  readPersistedInputReceiptStates,
  saveAgentInputQueueSnapshot,
} from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.ts';
import {
  createOrcaInterAgentDispatcher,
  formatOrcaAgentText,
  formatOrcaPeerAgentText,
} from '../../../desktop/src/main/maker-ipc/orcaInterAgentDispatcher.ts';
import { createOrcaTeamService } from '../../../desktop/src/main/maker-ipc/orcaTeamService.ts';
import {
  evaluateOrcaTurnAttribution,
  resolvePrimaryLeadAssignmentClientId,
} from '../../../desktop/src/main/maker-ipc/orcaTurnAttribution.ts';
import { createModelImageInputUnsupportedError } from '../../../desktop/src/shared/inputError.ts';
import {
  markKnownOrcaWorkerSession,
  forgetKnownOrcaWorkerSession,
} from '../../../desktop/src/main/maker-ipc/orcaManualInterrupt.ts';
import { QUEUE_BATCH_MAX_CHARS, QUEUE_BATCH_SEPARATOR } from '../../../desktop/src/main/maker-ipc/queuedTurnBatch.ts';

const unitProfile = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-orca-pr2-'));
const signInUnitOwner = () => configureHostOwner({ userDataDir: unitProfile, ownerId: 'orca-pr2-host-unit' });
signInUnitOwner();
const unitDatabase = await (async () => {
  const sharedProfile = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  try {
    const layout = hostRuntimeLayout();
    configureAppDataDir(path.join(unitProfile, 'app-data'));
    const opened = await openOwnerDatabase({
      userDataDir: unitProfile,
      ownerId: 'orca-pr2-host-unit',
      isPackaged: false,
      drizzleDir: layout.drizzleDir,
      sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH?.trim() || layout.sqliteVecPath,
    });
    return createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => opened.db.close() });
  } finally {
    if (sharedProfile !== undefined) process.env.XDT_OFFICIAL_SHARED_PROFILE = sharedProfile;
  }
})();

const createdQueues = [];
const knownWorkers = [];

after(async () => {
  for (const sid of knownWorkers.splice(0)) forgetKnownOrcaWorkerSession(sid);
  for (const queue of createdQueues.splice(0)) {
    await queue.dispose?.().catch(() => {});
  }
  await unitDatabase.dispose();
  rmSync(unitProfile, { recursive: true, force: true });
});

function ensureUnitOwner() {
  if (!getActiveAppSession().dataOwnerId) signInUnitOwner();
  if (!getCurrentDbClientSnapshot()) setCurrentDbClient(unitDatabase, 'orca-pr2-host-unit');
}
ensureUnitOwner();

async function insertSessionRow(id) {
  const now = Date.now();
  await unitDatabase.exec(
    `INSERT OR IGNORE INTO sessions (id, title, agent_kind, model, working_dir, status, created_at, updated_at)
     VALUES (?, ?, 'claude-code', 'stored-model', '/tmp', 'active', ?, ?)`,
    [id, id, now, now],
  );
}

async function settleUntil(check, what, timeoutMs = 10_000) {
  const deadline = performance.now() + timeoutMs;
  while (!(await check())) {
    if (performance.now() > deadline) throw new Error(`condition not reached: ${what}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function withPeerCollabFlag(enabled, fn) {
  const prev = process.env.CINDY_ORCA_PEER_COLLAB;
  if (enabled) process.env.CINDY_ORCA_PEER_COLLAB = '1';
  else delete process.env.CINDY_ORCA_PEER_COLLAB;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.CINDY_ORCA_PEER_COLLAB;
    else process.env.CINDY_ORCA_PEER_COLLAB = prev;
  }
}

function makeItem(clientId, text, overrides = {}) {
  return {
    clientId,
    text,
    persistedContent: text,
    model: 'stored-model',
    effort: '',
    permissionMode: 'ask',
    workingDir: '/tmp',
    chatMessage: { clientId, role: 'user', content: text },
    createOpts: {
      agentKind: 'claude-code',
      model: 'stored-model',
      workingDir: '/tmp',
      permissionMode: 'ask',
    },
    ...overrides,
  };
}

function makePeerItem(clientId, rawText, { senderSessionId = 'peer-a', senderLabel = 'PeerA', peer = {}, overrides = {} } = {}) {
  const peerDelivery = { peerRole: 'peer', ...peer };
  const wrapped = formatOrcaPeerAgentText({
    clientId,
    senderLabel,
    rawContent: rawText,
    peer: peerDelivery,
  });
  return makeItem(clientId, wrapped, {
    persistedContent: JSON.stringify({ orcaSource: 'worker', content: rawText }),
    origin: { kind: 'orca', senderLabel, senderSessionId, displayText: rawText },
    orcaPeerDelivery: peerDelivery,
    ...overrides,
  });
}

function makeLeadItem(clientId, rawText, leadSessionId = 'lead-1', overrides = {}) {
  return makeItem(clientId, `[From Orca Lead]\n${rawText}`, {
    persistedContent: JSON.stringify({ orcaSource: 'lead', content: rawText }),
    origin: { kind: 'orca', senderLabel: 'Lead', senderSessionId: leadSessionId, displayText: rawText },
    ...overrides,
  });
}

function extractMessageText(message) {
  if (typeof message === 'string') return message;
  if (typeof message?.content === 'string') return message.content;
  if (Array.isArray(message?.content)) {
    return message.content.map((block) => (typeof block?.text === 'string' ? block.text : '')).join('\n');
  }
  return '';
}

async function createHostHarness(sessionId) {
  ensureUnitOwner();
  await insertSessionRow(sessionId);
  const maker = createFakeMaker();
  const persisted = [];
  const queue = createInputQueue({
    getMaker: () => maker,
    statDirectory: async () => ({ isDirectory: () => true }),
    readSession: async (id) => ({
      id,
      status: 'active',
      agentKind: 'claude-code',
      model: 'stored-model',
      workingDir: '/tmp',
      providerId: 'xd',
      permissionMode: 'ask',
      planModeEnabled: false,
    }),
    persistMessage: async (id, input) => {
      persisted.push({ sessionId: id, ...input });
      if (input?.clientId) {
        const now = Date.now();
        await unitDatabase.exec(
          `INSERT OR IGNORE INTO messages (id, session_id, client_id, role, content, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [randomUUID(), id, input.clientId, input.role ?? 'user', typeof input.content === 'string' ? input.content : '', now],
        );
      }
    },
    readAuthorizationHistory: async (id) => persisted.filter((row) => row.sessionId === id),
    sent: () => {},
    admitLocalRoute: async () => {},
    hub: { publish: () => {} },
    persistQueueSnapshot: (id, items, orcaReportsStopped, queuePausedByUser) =>
      saveAgentInputQueueSnapshot(id, items, orcaReportsStopped, queuePausedByUser),
    loadQueueSnapshot: (id) => loadAgentInputQueueSnapshotState(id),
    getPersistedClientIds: getPersistedInputClientIds,
    readPersistedInputReceipts: readPersistedInputReceiptStates,
  });
  createdQueues.push(queue);

  const coordinator = queue.orcaCoordinator();
  const dispatcher = createOrcaInterAgentDispatcher({
    planOrcaRosterNote: async () => null,
    createId: () => `host-auto-${randomUUID().slice(0, 8)}`,
    getSessionMeta: async () => ({ id: sessionId }),
    getSessionRowSnapshot: async () => ({ title: sessionId, status: 'active', userSendAt: null }),
    getLiveSession: (id) => maker.getSession(id),
    checkPeerDeliveryReceipt: (id, clientId) => coordinator.checkPeerDeliveryReceipt(id, clientId),
    steerControlInputWithOutcome: (id, item, expectedTurn) =>
      coordinator.steerControlInputWithOutcome(id, { item }, expectedTurn),
    shouldQueueNewTurn: (id) => queue.isTurnRunning(id) || coordinator.shouldQueueNewTurn(id),
    hasSendToSessionLock: () => false,
    directWorkerRecovery: {
      getInputAbortSignal: (id) => coordinator.getInputAbortSignal(id),
      rememberDirectWorkerInput: (runtime, generation, item, signal) =>
        coordinator.rememberDirectWorkerInput(runtime, generation, item, signal),
    },
    buildCreateOptsForQueuedSession: async () => ({
      agentKind: 'claude-code',
      model: 'stored-model',
      workingDir: '/tmp',
      permissionMode: 'ask',
    }),
    enqueueQueuedMessage: async (id, item, onQueueOwned) => {
      await coordinator.enqueueDurably(id, item, () => true, onQueueOwned);
    },
    reserveNextQueuedMessage: async () => false,
    useHostSendTransaction: true,
    sendToSessionInternal: async (params) => {
      const result = await queue.send(
        params.targetSessionId,
        params.userMessage ?? { type: 'user', content: params.message },
        {
          agentKind: 'claude-code',
          model: 'stored-model',
          workingDir: '/tmp',
          permissionMode: 'ask',
        },
        {
          persistUserMessage: {
            clientId: params.clientId,
            content: params.persistedContent,
            origin: params.origin,
            delivery: 'turn',
            onPersisted: async () => {
              await params.onAccepted?.();
            },
          },
        },
      );
      if (result?.kind !== 'session-dispatch' || !result.dispatched) {
        return {
          ok: false,
          errorCode: result?.code === 'SESSION_RUNNING' ? 'BUSY' : 'INTERNAL',
          message: result?.message ?? 'dispatch failed',
        };
      }
      return {
        ok: true,
        targetSessionId: params.targetSessionId,
        agentKind: 'claude-code',
        wakeKind: 'already-active',
        targetTitle: params.targetSessionId,
        targetLastUserSendAt: null,
      };
    },
    createDbMessage: async (id, msg) => {
      persisted.push({ sessionId: id, ...msg });
      const now = Date.now();
      await unitDatabase.exec(
        `INSERT OR IGNORE INTO messages (id, session_id, client_id, role, content, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [randomUUID(), id, msg.clientId, msg.role, msg.content, now],
      );
    },
    beginDirectTurnChangeSet: async () => {},
    abortDirectTurnChangeSet: () => {},
    resolveWorkerSenderLabel: async (_workerId, fallback) => fallback,
    resolveWorkerSessionLink: async (workerId) => ({
      leadSessionId: 'lead-1',
      workerSessionId: workerId,
    }),
    isSessionRunningError: () => false,
  });

  async function startBusyTurn(initialText = 'initial work') {
    await coordinator.ensureQueueRestored(sessionId);
    await queue.send(sessionId, { type: 'user', content: initialText }, {
      agentKind: 'claude-code',
      model: 'stored-model',
      workingDir: '/tmp',
      permissionMode: 'ask',
    });
    const live = maker.getSession(sessionId);
    assert.ok(live && live.isTurnRunning(), 'session should have an active turn');
    return live;
  }

  function finishTurn(live, status = 'done') {
    live.emit(
      status === 'error'
        ? { type: 'error', data: { message: 'turn failed', terminal: true }, sessionTurnGeneration: live.getTurnGeneration(), sessionInstanceId: live.instanceId }
        : { type: 'done', data: { result: 'ok' }, sessionTurnGeneration: live.getTurnGeneration(), sessionInstanceId: live.instanceId },
    );
  }

  return {
    sessionId,
    maker,
    queue,
    coordinator,
    dispatcher,
    persisted,
    startBusyTurn,
    finishTurn,
  };
}

test('2.01-N: Host batches 3 same-peer questions (including >1000-char inline body) into 1 turn, preserves all 3 IDs, and settles all 3 in 1 explicit reply', async () => {
  await withPeerCollabFlag(true, async () => {
    const sid = `host-201-${randomUUID().slice(0, 6)}`;
    const h = await createHostHarness(sid);
    const live = await h.startBusyTurn();

    const longBody = 'Host长正文校验：' + '乙'.repeat(1_050) + '【尾标-201N】';
    for (const [id, text] of [['q1', '问题一'], ['q2', longBody], ['q3', '问题三']]) {
      const res = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: sid,
        rawContent: text,
        source: 'worker',
        senderLabel: 'PeerA',
        workerId: 'peer-a',
        reportClientId: id,
        peerDelivery: true,
        peerDeliveryMeta: { messageKind: 'request', expectsReply: true },
        meta: { source: 'host-test', context: `2.01-${id}` },
      });
      assert.equal(res.ok, true);
    }

    const legacyNotice = formatOrcaAgentText({
      source: 'worker',
      rawContent: longBody,
      reportId: 'legacy-h-1',
      workerId: 'w-legacy',
      workerRole: 'LegacyWorker',
    });
    assert.match(legacyNotice, /read_report/);

    h.finishTurn(live, 'done');
    await settleUntil(() => live.sent.length === 2, '3 peer questions drained into 1 Host turn');

    const sentText = extractMessageText(live.sent[1]);
    assert.match(sentText, /message_id: q1/);
    assert.match(sentText, /message_id: q2/);
    assert.match(sentText, /message_id: q3/);
    assert.match(sentText, /【尾标-201N】/);
    assert.doesNotMatch(sentText, /read_report/);

    const snapshot = h.coordinator.getActiveTurnDeliveredInputs(sid);
    assert.equal(snapshot?.provenanceComplete, true);
    assert.deepEqual(snapshot?.inputs.map((i) => i.clientId), ['q1', 'q2', 'q3']);

    const plan = evaluateOrcaTurnAttribution({
      snapshot,
      explicitReplies: [{ targetSessionId: 'peer-a', replyToMessageIds: ['q1', 'q2', 'q3'], delivered: true }],
      hasExecutableFollowUp: false,
    });
    assert.deepEqual(plan.settledPeerClientIds, ['q1', 'q2', 'q3']);
    assert.deepEqual(plan.unsettledPeerClientIds, []);
    assert.deepEqual(plan.peerNotices, []);
  });
});

test('2.02-N: Host settles only #2 on partial reply, ignores progress-only message, suppresses nudge during follow-up, and emits 1 combined notice when idle', async () => {
  await withPeerCollabFlag(true, async () => {
    const sid = `host-202-${randomUUID().slice(0, 6)}`;
    const h = await createHostHarness(sid);
    const live = await h.startBusyTurn();
    h.coordinator.enqueue(sid, makePeerItem('q1', '第一题'));
    h.coordinator.enqueue(sid, makePeerItem('q2', '第二题'));
    h.coordinator.enqueue(sid, makePeerItem('q3', '第三题'));

    h.finishTurn(live, 'done');
    await settleUntil(() => live.sent.length === 2, '2.02-N drained');
    const snapshot = h.coordinator.getActiveTurnDeliveredInputs(sid);

    const busyPlan = evaluateOrcaTurnAttribution({
      snapshot,
      explicitReplies: [
        { targetSessionId: 'peer-a', replyToMessageIds: ['q1'], delivered: true, isProgressOnly: true },
        { targetSessionId: 'peer-a', replyToMessageIds: ['q2'], delivered: true },
      ],
      hasExecutableFollowUp: true,
    });
    assert.deepEqual(busyPlan.settledPeerClientIds, ['q2']);
    assert.deepEqual(busyPlan.unsettledPeerClientIds, ['q1', 'q3']);
    assert.deepEqual(busyPlan.peerNotices, []);

    const idlePlan = evaluateOrcaTurnAttribution({
      snapshot,
      explicitReplies: [
        { targetSessionId: 'peer-a', replyToMessageIds: ['q1'], delivered: true, isProgressOnly: true },
        { targetSessionId: 'peer-a', replyToMessageIds: ['q2'], delivered: true },
      ],
      hasExecutableFollowUp: false,
    });
    assert.deepEqual(idlePlan.peerNotices, [
      { targetSessionId: 'peer-a', missingClientIds: ['q1', 'q3'], includeFinalText: false },
    ]);
  });
});

test('2.03-N: Host merges 3 adjacent peer follow-ups atomically, steers once, and blocks m2 replay before handoff, across SQLite restart, and after completion', async () => {
  await withPeerCollabFlag(true, async () => {
    const sid = `host-203-${randomUUID().slice(0, 6)}`;
    const h = await createHostHarness(sid);
    const live = await h.startBusyTurn();

    for (const [id, text] of [['m1', '旧要求1'], ['m2', '旧要求2'], ['m3', '旧要求3']]) {
      const res = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: sid,
        rawContent: text,
        source: 'worker',
        senderLabel: 'PeerA',
        workerId: 'peer-a',
        reportClientId: id,
        peerDelivery: true,
        peerDeliveryMeta: { messageKind: 'request', expectsReply: true, linkEpoch: 4 },
        meta: { source: 'host-test', context: `2.03-${id}` },
      });
      assert.equal(res.ok, true);
    }

    const merged = h.coordinator.mergePeerQueuedMessages(sid, {
      callerSessionId: 'peer-a',
      clientIds: ['m1', 'm2', 'm3'],
      message: 'Host合并后正文',
      expectedLinkEpoch: 4,
    });
    assert.equal(merged.ok, true);
    assert.equal(merged.survivorClientId, 'm1');
    assert.deepEqual(merged.mergedClientIds, ['m2', 'm3']);

    assert.equal(await h.coordinator.checkPeerDeliveryReceipt(sid, 'm2'), 'merged');
    const retryBefore = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: sid,
      rawContent: '旧要求2',
      source: 'worker',
      senderLabel: 'PeerA',
      workerId: 'peer-a',
      reportClientId: 'm2',
      peerDelivery: true,
      meta: { source: 'host-test', context: '2.03-retry-before' },
    });
    assert.equal(retryBefore.ok, false);

    await awaitAgentInputQueueSnapshotPersistence(sid);
    const restartedBefore = await createHostHarness(sid);
    assert.equal(await restartedBefore.coordinator.checkPeerDeliveryReceipt(sid, 'm2'), 'merged');

    const steered = await h.coordinator.steerControlInputWithOutcome(
      sid,
      { queuedClientId: 'm1' },
      { session: live, turnGeneration: live.getTurnGeneration() },
    );
    assert.equal(steered.kind, 'steered');
    assert.equal(live.steerMessages.length, 1);
    const steerText = extractMessageText(live.steerMessages[0]);
    assert.match(steerText, /Host合并后正文/);
    assert.doesNotMatch(steerText, /旧要求2/);

    h.finishTurn(live, 'done');
    await awaitAgentInputQueueSnapshotPersistence(sid);
    await settleUntil(
      async () => (await h.coordinator.checkPeerDeliveryReceipt(sid, 'm2')) === 'removed',
      'm2 receipt becomes removed after completion',
    );

    const restartedAfter = await createHostHarness(sid);
    assert.equal(await restartedAfter.coordinator.checkPeerDeliveryReceipt(sid, 'm2'), 'removed');
    const retryAfterRestart = await restartedAfter.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: sid,
      rawContent: '旧要求2',
      source: 'worker',
      senderLabel: 'PeerA',
      workerId: 'peer-a',
      reportClientId: 'm2',
      peerDelivery: true,
      meta: { source: 'host-test', context: '2.03-retry-after-restart' },
    });
    assert.equal(retryAfterRestart.ok, false);
    assert.equal(restartedAfter.maker.getSession(sid), null);
  });
});

test('2.04-N: Host rejects all invalid peer merges (including same label different senderSessionId) and enforces source checks across orcaTeamService controls', async () => {
  await withPeerCollabFlag(true, async () => {
    const sid = `host-204-${randomUUID().slice(0, 6)}`;
    const h = await createHostHarness(sid);
    await h.startBusyTurn();

    const items = [
      makePeerItem('pa-1', 'A1', { senderSessionId: 'peer-a', senderLabel: 'Reviewer', peer: { expectsReply: true, linkEpoch: 2 } }),
      makePeerItem('pb-1', 'B1', { senderSessionId: 'peer-b', senderLabel: 'Reviewer', peer: { expectsReply: true, linkEpoch: 2 } }),
      makeItem('user-1', 'User msg'),
      makePeerItem('pa-2', 'A2', { senderSessionId: 'peer-a', senderLabel: 'Reviewer', peer: { expectsReply: true, linkEpoch: 2 } }),
      makePeerItem('pa-held', 'A-held', { senderSessionId: 'peer-a', senderLabel: 'Reviewer', peer: { expectsReply: true, linkEpoch: 2 }, overrides: { held: true } }),
      makePeerItem('pa-locked', 'A-locked', { senderSessionId: 'peer-a', senderLabel: 'Reviewer', peer: { expectsReply: true, linkEpoch: 2 } }),
      makePeerItem('pa-notice', 'A-notice', { senderSessionId: 'peer-a', senderLabel: 'Reviewer', peer: { messageKind: 'notice', expectsReply: false, linkEpoch: 2 } }),
      makePeerItem('pa-assign', 'A-assign', { senderSessionId: 'peer-a', senderLabel: 'Reviewer', peer: { assignmentId: 'assign-1', linkEpoch: 2 } }),
      makePeerItem('pa-reply', 'A-reply', { senderSessionId: 'peer-a', senderLabel: 'Reviewer', peer: { messageKind: 'reply', replyToMessageId: 'q0', linkEpoch: 2 } }),
      makePeerItem('pa-corr', 'A-corr', { senderSessionId: 'peer-a', senderLabel: 'Reviewer', peer: { messageKind: 'correction', correctsMessageId: 'q0', linkEpoch: 2 } }),
      makePeerItem('pa-epoch', 'A-epoch', { senderSessionId: 'peer-a', senderLabel: 'Reviewer', peer: { expectsReply: true, linkEpoch: 1 } }),
      makePeerItem('pa-impostor', 'Impostor', { senderSessionId: 'peer-a', senderLabel: 'Lead', peer: { expectsReply: true, linkEpoch: 2 } }),
      makeLeadItem('lead-msg-1', 'Lead task', 'lead-1'),
    ];
    for (const item of items) h.coordinator.enqueue(sid, item);
    h.coordinator.hold(sid, 'pa-held');
    h.coordinator.setEditLock(sid, 'pa-locked', true);

    const before = h.coordinator.getQueueControlSnapshot(sid).pendingQueue.map((i) => ({ id: i.clientId, text: i.text }));
    const invalidCases = [
      [['pa-1', 'pb-1'], 'SENDER_MISMATCH'],
      [['pa-1', 'pa-2'], 'NOT_ADJACENT'],
      [['pa-2', 'pa-held'], 'HELD_ITEM'],
      [['pa-held', 'pa-locked'], 'BUSY'],
      [['pa-notice', 'pa-assign'], 'INDEPENDENT_ASSIGNMENT'],
      [['pa-reply', 'pa-corr'], 'SPECIAL_MESSAGE_KIND'],
      [['pa-epoch', 'pa-impostor'], 'LINK_EPOCH_MISMATCH'],
      [['pa-impostor', 'lead-msg-1'], 'NON_PEER_ITEM'],
    ];
    for (const [ids, expected] of invalidCases) {
      const res = h.coordinator.mergePeerQueuedMessages(sid, {
        callerSessionId: 'peer-a',
        clientIds: ids,
        message: 'blocked',
        expectedLinkEpoch: 2,
      });
      assert.equal(res.ok, false);
      assert.equal(res.reason, expected);
      assert.deepEqual(
        h.coordinator.getQueueControlSnapshot(sid).pendingQueue.map((i) => ({ id: i.clientId, text: i.text })),
        before,
      );
    }

    const sidUnc = `host-204-unc-${randomUUID().slice(0, 6)}`;
    const hUnc = await createHostHarness(sidUnc);
    const liveUnc = await hUnc.startBusyTurn();
    liveUnc.steer = async () => { throw new Error('transport closed before ack'); };
    const uncRes = await hUnc.coordinator.steerControlInputWithOutcome(
      sidUnc,
      { item: makePeerItem('u-unc', '未知插话', { peer: { linkEpoch: 2 } }) },
      { session: liveUnc, turnGeneration: liveUnc.getTurnGeneration() },
    );
    assert.equal(uncRes.kind, 'uncertain');
    hUnc.coordinator.enqueue(sidUnc, makePeerItem('u-next', '后续', { peer: { linkEpoch: 2 } }));
    const uncMerge = hUnc.coordinator.mergePeerQueuedMessages(sidUnc, {
      callerSessionId: 'peer-a',
      clientIds: ['u-unc', 'u-next'],
      message: 'blocked',
      expectedLinkEpoch: 2,
    });
    assert.equal(uncMerge.ok, false);
    assert.equal(uncMerge.reason, 'UNCERTAIN_ITEM');

    const team = createOrcaTeamService({
      getWorkerLinkBySessionId: async () => null,
      getWorkerLinkByWorkerId: async () => null,
      listWorkersByLead: async () => [{
        id: 'w-host',
        teamId: 'team-h',
        leadSessionId: 'lead-1',
        sessionId: sid,
        status: 'running',
        label: 'HostWorker',
        role: 'dev',
        focused: false,
        createdAt: 1,
        updatedAt: 1,
      }],
      getLiveSession: () => null,
      hasPendingAgentSwitch: () => false,
      resumeWorkerSession: async () => {},
      cancelWorkerResume: () => {},
      updateWorkerStatus: async () => {},
      updateWorkerIdentity: async () => {},
      markWorkerIdle: async () => {},
      markWorkerIdleIfStatus: async () => true,
      restoreWorkerDoneIfIdle: async () => true,
      closeWorkerSession: async () => {},
      closeWorkerSessionIfIdle: async () => true,
      hasPendingWorkerInput: async () => false,
      hasSendToSessionLock: () => false,
      archiveWorkerSession: async () => {},
      getManualInterrupt: () => null,
      clearManualInterrupt: () => {},
      restoreManualInterrupt: () => {},
      forgetWorkerSession: () => {},
      broadcastOrcaWorkerChanged: () => {},
      dispatchWorkerMessage: async () => ({ ok: false, dispatchOutcome: { kind: 'host-send', accepted: false, code: 'SEND_FAILED', message: 'unused', source: 'test', context: 'test' } }),
      reserveWorkerMessage: async () => ({ ok: false, dispatchOutcome: { kind: 'host-send', accepted: false, code: 'SEND_FAILED', message: 'unused', source: 'test', context: 'test' } }),
      requestWorkerInterrupt: async () => ({ stopOutcome: 'no-active-turn', queuePaused: false }),
      getWorkerQueuePaused: (id) => h.coordinator.isQueuePaused(id),
      getActiveInputClientId: (id, gen) => h.coordinator.getActiveInputClientId(id, gen),
      getActiveTurnDeliveredInputs: (id, opts) => h.coordinator.getActiveTurnDeliveredInputs(id, opts),
      holdQueuedMessage: (id, clientId) => { h.coordinator.hold(id, clientId); },
      releaseQueueHold: (id, _gate, clientId) => { h.coordinator.releaseHold(id, clientId); },
      sendAutoBridgeToLead: async () => ({ accepted: true }),
      getSessionQueueSnapshot: async (id) => {
        const snap = h.coordinator.getQueueControlSnapshot(id);
        const inspection = h.coordinator.getQueueInspection(id);
        const orcaSources = h.coordinator.getOrcaQueueInspectionSources(id);
        return {
          pendingQueue: snap.pendingQueue,
          steeringClientIds: snap.steeringQueueClientIds,
          consumingClientIds: inspection.filter((e) => e.consuming).map((e) => e.queuedMessageId),
          inspectionMessages: inspection.map((item) => ({
            ...item,
            source:
              item.source === 'orca'
                ? orcaSources.get(item.queuedMessageId) === 'peer' || orcaSources.get(item.queuedMessageId) === 'worker' ? 'worker' : 'lead'
                : item.source === 'scheduler' ? 'scheduler' : 'user',
          })),
          isWorking: true,
          willQueue: true,
          queuePaused: false,
        };
      },
      ensureWorkerQueueRestored: async () => true,
      removeQueuedMessage: (id, clientId) => { h.coordinator.remove(id, clientId); return true; },
      replaceQueuedMessage: (id, clientId, next) => h.coordinator.replaceQueuedMessage(id, clientId, next),
      steerStoredQueuedMessage: async () => ({ delivery: 'queued', reason: 'not-running' }),
      moveQueuedMessage: (id, clientId, position) => { h.coordinator.move(id, clientId, position); return position; },
      mergeQueuedMessages: (id, ids, build) => h.coordinator.mergeQueuedMessagesAtomically(id, ids, build).merged,
      log: { info: () => {}, warn: () => {} },
    });

    const listed = await team.listWorkerQueuedMessages({ callerLeadSessionId: 'lead-1', workerRef: 'w-host' });
    assert.equal(listed.ok, true);
    const byId = new Map(listed.messages.map((m) => [m.queuedMessageId, m.source]));
    assert.equal(byId.get('pa-1'), 'worker');
    assert.equal(byId.get('pa-impostor'), 'worker');
    assert.equal(byId.get('lead-msg-1'), 'lead');

    assert.equal((await team.updateWorkerQueuedMessage({ callerLeadSessionId: 'lead-1', workerRef: 'w-host', queuedMessageId: 'pa-impostor', message: 'no' })).ok, false);
    assert.equal((await team.cancelWorkerQueuedMessage({ callerLeadSessionId: 'lead-1', workerRef: 'w-host', queuedMessageId: 'pa-1' })).ok, false);
    assert.equal((await team.mergeWorkerQueuedMessages({ callerLeadSessionId: 'lead-1', workerRef: 'w-host', queuedMessageIds: ['pa-impostor', 'lead-msg-1'], message: 'no' })).ok, false);
    assert.equal((await team.moveWorkerQueuedMessage({ callerLeadSessionId: 'lead-1', workerRef: 'w-host', queuedMessageId: 'pa-1', position: 0 })).ok, false);
    assert.equal((await team.holdWorkerQueuedMessage({ callerLeadSessionId: 'lead-1', workerRef: 'w-host', queuedMessageId: 'pa-1' })).ok, false);
    assert.equal((await team.steerWorkerQueuedMessage({ callerLeadSessionId: 'lead-1', workerRef: 'w-host', queuedMessageId: 'pa-1' })).ok, false);
  });
});

test('2.05-N: Host enforces 8 vs 9 item cap and exact 31,999 / 32,000 / 32,001 UTF-16 code unit boundaries (with Chinese + emoji surrogates)', async () => {
  await withPeerCollabFlag(true, async () => {
    const sid8 = `host-205-8-${randomUUID().slice(0, 6)}`;
    const h8 = await createHostHarness(sid8);
    const live8 = await h8.startBusyTurn();
    for (let i = 1; i <= 8; i += 1) h8.coordinator.enqueue(sid8, makePeerItem(`m${i}`, `msg-${i}`));
    h8.finishTurn(live8, 'done');
    await settleUntil(() => live8.sent.length === 2, '8 Host peer items in 1 turn');
    assert.equal(h8.coordinator.getQueueControlSnapshot(sid8).pendingQueue.length, 0);

    const sid9 = `host-205-9-${randomUUID().slice(0, 6)}`;
    const h9 = await createHostHarness(sid9);
    const live9 = await h9.startBusyTurn();
    for (let i = 1; i <= 9; i += 1) h9.coordinator.enqueue(sid9, makePeerItem(`n${i}`, `msg-${i}`));
    h9.finishTurn(live9, 'done');
    await settleUntil(() => live9.sent.length === 2, 'first 8 drained');
    assert.equal(h9.coordinator.getQueueControlSnapshot(sid9).pendingQueue.length, 1);
    h9.finishTurn(live9, 'done');
    await settleUntil(() => live9.sent.length === 3, '9th drained in turn 2');

    const runBoundary = async (targetLen) => {
      const sid = `host-205-len-${targetLen}-${randomUUID().slice(0, 4)}`;
      const h = await createHostHarness(sid);
      const live = await h.startBusyTurn();
      const item1 = makePeerItem('c1', 'Host中文🚀边界');
      const shell2 = makePeerItem('c2', '');
      const needed = targetLen - item1.text.length - QUEUE_BATCH_SEPARATOR.length - shell2.text.length;
      const raw2 = '🚀'.repeat(Math.floor(needed / 2)) + (needed % 2 === 1 ? '字' : '');
      const item2 = makePeerItem('c2', raw2);
      assert.equal(item1.text.length + QUEUE_BATCH_SEPARATOR.length + item2.text.length, targetLen);
      h.coordinator.enqueue(sid, item1);
      h.coordinator.enqueue(sid, item2);
      h.finishTurn(live, 'done');
      await settleUntil(() => live.sent.length === 2, `Host boundary ${targetLen} turn 1`);
      if (h.coordinator.getQueueControlSnapshot(sid).pendingQueue.length > 0) {
        h.finishTurn(live, 'done');
        await settleUntil(() => live.sent.length === 3, `Host boundary ${targetLen} turn 2`);
      }
      return live.sent.length - 1;
    };

    assert.equal(await runBoundary(QUEUE_BATCH_MAX_CHARS - 1), 1);
    assert.equal(await runBoundary(QUEUE_BATCH_MAX_CHARS), 1);
    assert.equal(await runBoundary(QUEUE_BATCH_MAX_CHARS + 1), 2);
  });
});

test('2.06-N: Host separates peer corrections from ordinary messages and separates replies to two independent assignments into distinct turns', async () => {
  await withPeerCollabFlag(true, async () => {
    const sidC = `host-206-corr-${randomUUID().slice(0, 6)}`;
    const hC = await createHostHarness(sidC);
    const liveC = await hC.startBusyTurn();
    hC.coordinator.enqueue(sidC, makePeerItem('ord-1', '普通提问'));
    hC.coordinator.enqueue(
      sidC,
      makePeerItem('corr-1', '更正为 94%', { peer: { messageKind: 'correction', correctsMessageId: 'orig-1', expectsReply: false } }),
    );
    hC.finishTurn(liveC, 'done');
    await settleUntil(() => liveC.sent.length === 2, 'ordinary drained alone');
    assert.match(extractMessageText(liveC.sent[1]), /ord-1/);
    assert.doesNotMatch(extractMessageText(liveC.sent[1]), /corr-1/);
    hC.finishTurn(liveC, 'done');
    await settleUntil(() => liveC.sent.length === 3, 'correction drained alone');
    assert.match(extractMessageText(liveC.sent[2]), /corr-1/);

    const sidR = `host-206-rep-${randomUUID().slice(0, 6)}`;
    const hR = await createHostHarness(sidR);
    const liveR = await hR.startBusyTurn();
    hR.coordinator.enqueue(
      sidR,
      makePeerItem('rep-1', '答复1', { peer: { messageKind: 'reply', replyToMessageId: 'q1', assignmentId: 'assign-1', expectsReply: false } }),
    );
    hR.coordinator.enqueue(
      sidR,
      makePeerItem('rep-2', '答复2', { peer: { messageKind: 'reply', replyToMessageId: 'q2', assignmentId: 'assign-2', expectsReply: false } }),
    );
    hR.finishTurn(liveR, 'done');
    await settleUntil(() => liveR.sent.length === 2, 'reply 1 drained alone');
    assert.match(extractMessageText(liveR.sent[1]), /rep-1/);
    assert.doesNotMatch(extractMessageText(liveR.sent[1]), /rep-2/);
    hR.finishTurn(liveR, 'done');
    await settleUntil(() => liveR.sent.length === 3, 'reply 2 drained alone');
    assert.match(extractMessageText(liveR.sent[2]), /rep-2/);
  });
});

test('2.08-N + Host product-turn timing & 2.07 contract: blocks mixed-turn auto-forward on queued, direct-send, and incomplete paths, excludes rejected steers, preserves primary Lead ID, and captures deliveredTurn before clear on done/error/stale', async () => {
  await withPeerCollabFlag(true, async () => {
    const sidQ = `host-208-q-${randomUUID().slice(0, 6)}`;
    const hQ = await createHostHarness(sidQ);
    const liveQ = await hQ.startBusyTurn();
    hQ.coordinator.enqueue(sidQ, makePeerItem('pq-1', '同伴问题'));
    hQ.finishTurn(liveQ, 'done');
    await settleUntil(() => liveQ.sent.length === 2, 'Host peer queued turn dispatched');
    assert.equal(
      evaluateOrcaTurnAttribution({ snapshot: hQ.coordinator.getActiveTurnDeliveredInputs(sidQ) }).canAutoForwardFinalTextToPeer,
      true,
    );

    const userSteer = await hQ.coordinator.steerControlInputWithOutcome(
      sidQ,
      { item: makeItem('u-steer', '用户插话') },
      { session: liveQ, turnGeneration: liveQ.getTurnGeneration() },
    );
    assert.equal(userSteer.kind, 'steered');
    const mixedPlan = evaluateOrcaTurnAttribution({
      snapshot: hQ.coordinator.getActiveTurnDeliveredInputs(sidQ),
    });
    assert.equal(mixedPlan.isPureSinglePeerTurn, false);
    assert.equal(mixedPlan.canAutoForwardFinalTextToPeer, false);
    assert.equal(mixedPlan.peerNotices[0].includeFinalText, false);

    const sidD = `host-208-d-${randomUUID().slice(0, 6)}`;
    const hD = await createHostHarness(sidD);
    const liveD = await hD.startBusyTurn();
    hD.finishTurn(liveD, 'done');
    await settleUntil(() => !liveD.isTurnRunning(), 'Host liveD idle before direct peer send');
    const directRes = await hD.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: sidD,
      rawContent: 'Host空闲直发同伴任务',
      source: 'worker',
      senderLabel: 'PeerA',
      workerId: 'peer-a',
      reportClientId: 'pd-1',
      peerDelivery: true,
      meta: { source: 'host-test', context: '2.08-direct' },
    });
    assert.equal(directRes.ok, true);
    assert.equal(directRes.mode, 'dispatched');
    const cSteer = await hD.coordinator.steerControlInputWithOutcome(
      sidD,
      { item: makePeerItem('pc-1', '第三人插话', { senderSessionId: 'peer-c', senderLabel: 'PeerC' }) },
      { session: liveD, turnGeneration: liveD.getTurnGeneration() },
    );
    assert.equal(cSteer.kind, 'steered');
    const directMixed = hD.coordinator.getActiveTurnDeliveredInputs(sidD);
    assert.equal(directMixed.provenanceComplete, true);
    assert.deepEqual(directMixed.inputs.map((i) => i.clientId), ['pd-1', 'pc-1']);
    assert.equal(evaluateOrcaTurnAttribution({ snapshot: directMixed }).canAutoForwardFinalTextToPeer, false);

    const sidInc = `host-208-inc-${randomUUID().slice(0, 6)}`;
    const hInc = await createHostHarness(sidInc);
    const liveInc = await hInc.startBusyTurn('untracked external direct turn');
    const incSteer = await hInc.coordinator.steerControlInputWithOutcome(
      sidInc,
      { item: makePeerItem('p-inc', '插进未知来源回合') },
      { session: liveInc, turnGeneration: liveInc.getTurnGeneration() },
    );
    assert.equal(incSteer.kind, 'steered');
    const incSnap = hInc.coordinator.getActiveTurnDeliveredInputs(sidInc);
    assert.equal(incSnap.provenanceComplete, false);
    assert.equal(evaluateOrcaTurnAttribution({ snapshot: incSnap }).canAutoForwardFinalTextToPeer, false);

    const sidRej = `host-208-rej-${randomUUID().slice(0, 6)}`;
    const hRej = await createHostHarness(sidRej);
    const liveRej = await hRej.startBusyTurn();
    hRej.coordinator.enqueue(sidRej, makePeerItem('p-pure-h', '纯同伴任务'));
    hRej.finishTurn(liveRej, 'done');
    await settleUntil(() => liveRej.sent.length === 2, 'Host pure peer dispatched');
    liveRej.steer = async () => {
      throw new TurnDispatchRejectedError('steer rejected', 'steer-rejected');
    };
    const fbSteer = await hRej.coordinator.steerControlInputWithOutcome(
      sidRej,
      { item: makePeerItem('p-fb', '回落插话', { senderSessionId: 'peer-b', senderLabel: 'PeerB' }) },
      { session: liveRej, turnGeneration: liveRej.getTurnGeneration() },
    );
    assert.equal(fbSteer.kind, 'fallback');
    assert.deepEqual(hRej.coordinator.getActiveTurnDeliveredInputs(sidRej).inputs.map((i) => i.clientId), ['p-pure-h']);

    liveRej.steer = async () => {
      throw createModelImageInputUnsupportedError();
    };
    const rejSteer = await hRej.coordinator.steerControlInputWithOutcome(
      sidRej,
      { item: makePeerItem('p-rej', '被拒插话', { senderSessionId: 'peer-b', senderLabel: 'PeerB' }) },
      { session: liveRej, turnGeneration: liveRej.getTurnGeneration() },
    );
    assert.equal(rejSteer.kind, 'rejected');
    assert.deepEqual(hRej.coordinator.getActiveTurnDeliveredInputs(sidRej).inputs.map((i) => i.clientId), ['p-pure-h']);

    const sidT = `host-208-timing-${randomUUID().slice(0, 6)}`;
    const hT = await createHostHarness(sidT);
    const liveT = await hT.startBusyTurn();
    markKnownOrcaWorkerSession(sidT);
    knownWorkers.push(sidT);
    const captured = [];
    const productTurn = createHostProductTurn({
      getBoundSession: (id) => (id === sidT ? liveT : undefined),
      getOrcaTeam: () => ({
        captureWorkerTerminalTurn: (sessionId, opts) => {
          const delivered = hT.coordinator.getActiveTurnDeliveredInputs(sessionId, opts);
          const primaryLead = resolvePrimaryLeadAssignmentClientId(delivered);
          const cap = {
            sessionId,
            manualInterrupt: null,
            autoBridgeIdentity: null,
            sourceMessageClientId: primaryLead,
            deliveredTurn: delivered,
          };
          captured.push(cap);
          return cap;
        },
        noteWorkerProductTerminal: () => {},
        handleWorkerTerminalTurn: async () => {},
      }),
      log: { warn: () => {} },
    });

    hT.coordinator.enqueue(
      sidT,
      makeLeadItem('lead-a', '主任务', 'lead-1', { retrySourceClientId: 'lead-a-retry' }),
    );
    hT.finishTurn(liveT, 'done');
    await settleUntil(() => liveT.sent.length === 2, 'Host lead task dispatched');
    await hT.coordinator.steerControlInputWithOutcome(
      sidT,
      { item: makeLeadItem('lead-b', '记得加测试', 'lead-1') },
      { session: liveT, turnGeneration: liveT.getTurnGeneration() },
    );

    const gen1 = liveT.getTurnGeneration();
    productTurn.capture(liveT, {
      type: 'done',
      data: { result: 'done' },
      sessionTurnGeneration: gen1,
      sessionInstanceId: liveT.instanceId,
    });
    hT.finishTurn(liveT, 'done');
    assert.equal(captured[0].sourceMessageClientId, 'lead-a');
    assert.deepEqual(captured[0].deliveredTurn.inputs.map((i) => i.clientId), ['lead-a', 'lead-b']);

    hT.coordinator.enqueue(sidT, makePeerItem('turn2-peer', '第二轮任务'));
    await settleUntil(() => liveT.sent.length === 4, 'Host turn 2 dispatched');
    productTurn.capture(liveT, {
      type: 'done',
      data: { result: 'stale-gen-1' },
      sessionTurnGeneration: gen1,
      sessionInstanceId: liveT.instanceId,
    });
    assert.equal(captured[1].deliveredTurn, null);

    const gen2 = liveT.getTurnGeneration();
    productTurn.capture(liveT, {
      type: 'error',
      data: { message: 'boom', terminal: true },
      sessionTurnGeneration: gen2,
      sessionInstanceId: liveT.instanceId,
    });
    hT.finishTurn(liveT, 'error');
    assert.deepEqual(captured[2].deliveredTurn.inputs.map((i) => i.clientId), ['turn2-peer']);
  });
});
