import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { TurnDispatchRejectedError } from '@cindy/maker-core';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { createInputQueue } from './input-queue.mjs';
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
  listResumableQueuedSessionIds,
  loadAgentInputQueueSnapshotState,
  readInputDeliveryReceipts,
  readPersistedInputReceiptStates,
  saveAgentInputQueueSnapshot,
} from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.ts';
import { createQueueReorderAdapter, createSessionQueueControlService } from '../../../desktop/src/main/maker-ipc/sessionQueueControl.ts';
import { createOrcaInterAgentDispatcher } from '../../../desktop/src/main/maker-ipc/orcaInterAgentDispatcher.ts';
import { isOrcaPeerCollabEnabled } from '../../../desktop/src/main/maker-ipc/orcaPeerCollabMode.ts';
import { attemptHandoffSteer } from '../../../desktop/src/main/maker-ipc/sessionHandoffCore.ts';
import { createUserMessageDurableWrite } from '../../../desktop/src/main/maker-ipc/userMessageDurableWrite.ts';
import { createModelImageInputUnsupportedError } from '../../../desktop/src/shared/inputError.ts';

const unitProfile = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-orca-pr1-'));
const signInUnitOwner = () => configureHostOwner({ userDataDir: unitProfile, ownerId: 'orca-pr1-host-unit' });
signInUnitOwner();
const unitDatabase = await (async () => {
  const sharedProfile = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  try {
    const layout = hostRuntimeLayout();
    configureAppDataDir(path.join(unitProfile, 'app-data'));
    const opened = await openOwnerDatabase({
      userDataDir: unitProfile,
      ownerId: 'orca-pr1-host-unit',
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

after(async () => {
  for (const queue of createdQueues.splice(0)) {
    await queue.dispose?.().catch(() => {});
  }
  await unitDatabase.dispose();
  rmSync(unitProfile, { recursive: true, force: true });
});

function ensureUnitOwner() {
  if (!getActiveAppSession().dataOwnerId) signInUnitOwner();
  if (!getCurrentDbClientSnapshot()) setCurrentDbClient(unitDatabase, 'orca-pr1-host-unit');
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

async function flushAsync(ticks = 14) {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function settleUntil(check, what, timeoutMs = 10_000) {
  const deadline = performance.now() + timeoutMs;
  while (!check()) {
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
    createOpts: { agentKind: 'claude-code', model: 'stored-model', workingDir: '/tmp', permissionMode: 'ask' },
    ...overrides,
  };
}

function makePeerItem(clientId, text, senderSessionId = 'dev-1', senderLabel = 'Developer') {
  return makeItem(clientId, text, {
    origin: { kind: 'orca', senderLabel, senderSessionId, displayText: text },
    orcaPeerDelivery: { peerRole: 'peer' },
  });
}

function makeLeadItem(clientId, text) {
  return makeItem(clientId, text, {
    origin: { kind: 'orca', senderLabel: 'Lead', senderSessionId: 'lead-1', displayText: text },
  });
}

async function createHostHarness(sessionId, { useSqlite = true, durableReceipts = true } = {}) {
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
      if (useSqlite && durableReceipts && input?.clientId) {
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
    ...(useSqlite
      ? {
          persistQueueSnapshot: (id, items, orcaReportsStopped, queuePausedByUser) =>
            saveAgentInputQueueSnapshot(id, items, orcaReportsStopped, queuePausedByUser),
          loadQueueSnapshot: (id) => loadAgentInputQueueSnapshotState(id),
          ...(durableReceipts
            ? {
                getPersistedClientIds: getPersistedInputClientIds,
                readPersistedInputReceipts: readPersistedInputReceiptStates,
              }
            : {}),
        }
      : {}),
  });
  createdQueues.push(queue);
  return { maker, persisted, queue, coordinator: () => queue.orcaCoordinator() };
}

async function startActiveTurn(h, sessionId, initialText = 'initial work') {
  await h.queue.send(sessionId, { type: 'user', content: initialText }, {
    agentKind: 'claude-code',
    model: 'stored-model',
    workingDir: '/tmp',
    permissionMode: 'ask',
  });
  const live = h.maker.getSession(sessionId);
  assert.ok(live && live.isTurnRunning(), 'session should have an active turn');
  return live;
}

function createHostDispatcher(sid, live, coord, opts = {}) {
  return createOrcaInterAgentDispatcher({
    planOrcaRosterNote: async () => null,
    createId: () => 'host-gen-id',
    getSessionMeta: async () => ({ id: sid }),
    getSessionRowSnapshot: async () => ({ title: sid, status: 'active', userSendAt: null }),
    getLiveSession: () => live,
    shouldQueueNewTurn: () => true,
    hasSendToSessionLock: () => Boolean(opts.locked),
    steerControlInput: (id, item, expectedTurn) => coord.steerControlInput(id, { item }, expectedTurn),
    steerControlInputWithOutcome: (id, item, expectedTurn) =>
      coord.steerControlInputWithOutcome(id, { item }, expectedTurn),
    checkPeerDeliveryReceipt: (id, clientId) => coord.checkPeerDeliveryReceipt(id, clientId),
    buildCreateOptsForQueuedSession: async () => ({
      agentKind: 'claude-code',
      model: 'stored-model',
      workingDir: '/tmp',
      permissionMode: 'ask',
    }),
    enqueueQueuedMessage: async (id, item) => {
      opts.onEnqueue?.(item);
      coord.enqueue(id, item);
    },
    reserveNextQueuedMessage: async () => false,
    sendToSessionInternal: async () => ({ ok: false, errorCode: 'BUSY', message: 'busy' }),
    createDbMessage: async () => ({ id: 'db-1' }),
    beginDirectTurnChangeSet: async () => {},
    abortDirectTurnChangeSet: () => {},
    resolveWorkerSenderLabel: async () => 'Developer',
    resolveWorkerSessionLink: opts.resolveWorkerSessionLink
      ?? (async (workerId) => ({ leadSessionId: 'lead-1', workerSessionId: `dev-${workerId}` })),
  });
}

test('1.05-N: Host isolates uncertain peer steer across direct/queued, in-flight switch-off/stop, retry, and restart', async () => {
  await withPeerCollabFlag(true, async () => {
    const sid = 'host-pr1-105';
    const h = await createHostHarness(sid);
    const live = await startActiveTurn(h, sid);
    let steerAttempts = 0;
    live.steer = async () => {
      steerAttempts += 1;
      throw new Error('Codex turn/steer did not acknowledge within 15000ms');
    };

    const coord = h.coordinator();
    await coord.ensureQueueRestored(sid);

    assert.deepEqual(await coord.steerControlInputWithOutcome(
      sid,
      { item: makePeerItem('host-peer-1', 'check host logs') },
      { session: live, turnGeneration: live.getTurnGeneration() },
    ), { kind: 'uncertain', reason: 'STEER_UNCERTAIN', isolated: true });
    assert.equal(steerAttempts, 1);
    assert.equal(coord.isQueuePaused(sid), false);
    assert.equal(coord.hasUncertainPeerSteerItem(sid, 'host-peer-1'), true);

    coord.enqueue(sid, makePeerItem('host-peer-2', 'queued steer check', 'dev-2', 'Dev2'));
    const reorder = createQueueReorderAdapter({
      getLiveSession: () => live,
      hasSendToSessionLock: () => false,
      getCoordinator: () => coord,
    });
    assert.deepEqual(await reorder.steerStoredControlMessageDetailed(sid, 'host-peer-2'), {
      kind: 'queued',
      reason: 'STEER_UNCERTAIN',
    });
    assert.equal(steerAttempts, 2);
    assert.equal(coord.isQueuePaused(sid), false);

    coord.enqueue(sid, makeItem('host-user-1', 'user input'));
    coord.enqueue(sid, makeLeadItem('host-lead-1', 'lead input'));
    coord.enqueue(sid, makePeerItem('host-peer-3', 'other peer input', 'qa-1', 'QA'));

    assert.deepEqual(await coord.steerControlInputWithOutcome(
      sid,
      { item: makePeerItem('host-peer-1', 'check host logs') },
      { session: live, turnGeneration: live.getTurnGeneration() },
    ), { kind: 'uncertain', reason: 'STEER_UNCERTAIN', isolated: true });
    assert.equal(steerAttempts, 2);

    for (let expected = 2; expected <= 4; expected += 1) {
      live.emit({ type: 'done' });
      await settleUntil(() => live.sent.length === expected, `1.05-N:sent-${expected}`);
    }
    live.emit({ type: 'done' });
    await settleUntil(() => !coord.getProjection(sid).turnInProgress, '1.05-N:done');
    assert.deepEqual(live.sent.slice(1), ['user input', 'lead input', 'other peer input']);

    await awaitAgentInputQueueSnapshotPersistence(sid);
    assert.equal((await listResumableQueuedSessionIds()).includes(sid), false);
    assert.deepEqual(await readInputDeliveryReceipts(sid, ['host-peer-1', 'host-peer-2']), [
      { clientId: 'host-peer-1', state: 'unknown' },
      { clientId: 'host-peer-2', state: 'unknown' },
    ]);

    const h2 = await createHostHarness(sid);
    const coord2 = h2.coordinator();
    await coord2.ensureQueueRestored(sid);
    assert.deepEqual(coord2.getUncertainPeerSteerClientIds(sid), ['host-peer-1', 'host-peer-2']);
    assert.equal(coord2.isQueuePaused(sid), false);
    coord2.resume(sid);
    await flushAsync();
    assert.equal(h2.maker.getSession(sid), null);
  });

  for (const mode of ['disable-direct', 'disable-queued', 'disable-stop']) {
    await withPeerCollabFlag(true, async () => {
      const sid = `host-pr1-105-${mode}`;
      const h = await createHostHarness(sid);
      const live = await startActiveTurn(h, sid);
      const coord = h.coordinator();
      await coord.ensureQueueRestored(sid);
      const clientId = `h-inflight-${mode}`;
      let calls = 0;
      live.steer = async () => {
        calls += 1;
        delete process.env.CINDY_ORCA_PEER_COLLAB;
        if (mode === 'disable-stop') coord.stop(sid, { keepQueue: true, pauseQueue: true });
        throw new Error('delivery uncertain');
      };
      const item = makePeerItem(clientId, 'only once');
      const promoted = mode === 'disable-queued';
      if (promoted) coord.enqueue(sid, item);
      const res = await coord.steerControlInputWithOutcome(
        sid,
        promoted ? { queuedClientId: clientId } : { item },
        { session: live, turnGeneration: live.getTurnGeneration() },
      );
      assert.deepEqual(res, { kind: 'uncertain', reason: 'STEER_UNCERTAIN', isolated: true }, mode);
      assert.equal(calls, 1, mode);
      assert.deepEqual(coord.getUncertainPeerSteerClientIds(sid), [clientId], mode);
      live.emit({ type: 'done' });
      await flushAsync();
      coord.resume(sid);
      await flushAsync();
      assert.equal(live.sent.includes('only once'), false, mode);
    });
  }
});

test('1.06-N: Host preserves per-item hold, user queue pause, and restore protection across stop/restart/resume without resending uncertain peer item', async () => {
  await withPeerCollabFlag(true, async () => {
    const sid = 'host-pr1-106';
    const h = await createHostHarness(sid);
    const live = await startActiveTurn(h, sid);
    live.steer = async () => {
      throw Object.assign(new Error('pi rpc timeout after 15000ms: steer'), {
        code: 'PI_RPC_TIMEOUT',
        commandType: 'steer',
      });
    };

    const coord = h.coordinator();
    await coord.ensureQueueRestored(sid);
    coord.enqueue(sid, makeItem('h-held', 'held item'));
    coord.hold(sid, 'h-held');
    coord.enqueue(sid, makeItem('h-normal', 'normal item'));

    assert.deepEqual(await coord.steerControlInputWithOutcome(
      sid,
      { item: makePeerItem('h-peer-uncertain', 'uncertain with hold') },
      { session: live, turnGeneration: live.getTurnGeneration() },
    ), { kind: 'uncertain', reason: 'STEER_UNCERTAIN', isolated: true });

    coord.stop(sid, { keepQueue: true, pauseQueue: true });
    await flushAsync();
    await awaitAgentInputQueueSnapshotPersistence(sid);

    const h2 = await createHostHarness(sid);
    const coord2 = h2.coordinator();
    await coord2.ensureQueueRestored(sid);
    assert.equal(coord2.isQueuePaused(sid), true);
    assert.equal(coord2.hasUncertainPeerSteerItem(sid, 'h-peer-uncertain'), true);
    assert.equal(coord2.getQueueControlSnapshot(sid).pendingQueue.find((i) => i.clientId === 'h-held')?.held, true);

    coord2.resume(sid);
    await settleUntil(() => (h2.maker.getSession(sid)?.sent.length ?? 0) === 1, '1.06-N:normal-sent');
    const live2 = h2.maker.getSession(sid);
    assert.ok(live2);
    assert.deepEqual(live2.sent, ['normal item']);

    live2.emit({ type: 'done' });
    await settleUntil(() => !coord2.getProjection(sid).turnInProgress, '1.06-N:normal-done');
    await flushAsync();
    assert.deepEqual(live2.sent, ['normal item']);

    coord2.releaseHold(sid);
    await settleUntil(() => live2.sent.length === 2, '1.06-N:held-sent');
    assert.deepEqual(live2.sent, ['normal item', 'held item']);

    live2.emit({ type: 'done' });
    await settleUntil(() => !coord2.getProjection(sid).turnInProgress, '1.06-N:held-done');
    await flushAsync();
    assert.deepEqual(live2.sent, ['normal item', 'held item']);
    assert.equal(coord2.hasUncertainPeerSteerItem(sid, 'h-peer-uncertain'), true);

    const restoreSid = 'host-pr1-106-restore';
    await insertSessionRow(restoreSid);
    await saveAgentInputQueueSnapshot(restoreSid, [makeItem('h-restored-user', 'restored user')], false, false);
    const hRestore = await createHostHarness(restoreSid);
    const coordRestore = hRestore.coordinator();
    await coordRestore.ensureQueueRestored(restoreSid);
    assert.equal(coordRestore.getProjection(restoreSid).queuePaused, true);
    assert.equal(hRestore.maker.getSession(restoreSid), null);

    coordRestore.resume(restoreSid);
    await settleUntil(() => (hRestore.maker.getSession(restoreSid)?.sent.length ?? 0) === 1, '1.06-N:restore-sent');
    const liveRestore = hRestore.maker.getSession(restoreSid);
    assert.ok(liveRestore);
    assert.deepEqual(liveRestore.sent, ['restored user']);
  });
});

test('1.07-N: Host classifies all 5 steer causes and structured rejection conflicts across direct steer and queued->steer promotion', async () => {
  await withPeerCollabFlag(true, async () => {
    const scenarios = [
      {
        name: 'unsupported',
        supported: false,
        expectedKind: 'queued',
        expectedReason: 'STEER_UNSUPPORTED',
        expectedEnqueues: 1,
        expectedSteerCalls: 0,
        expectedQueued: { kind: 'queued', reason: 'STEER_UNSUPPORTED' },
      },
      {
        name: 'boundary-busy',
        locked: true,
        expectedKind: 'queued',
        expectedReason: 'INPUT_BOUNDARY_BUSY',
        expectedEnqueues: 1,
        expectedSteerCalls: 0,
        expectedQueued: { kind: 'queued', reason: 'INPUT_BOUNDARY_BUSY' },
      },
      {
        name: 'not-inserted-queue-allowed',
        error: new TurnDispatchRejectedError('explicit pre-dispatch refusal'),
        expectedKind: 'queued',
        expectedReason: 'INPUT_BOUNDARY_BUSY',
        expectedNotInserted: true,
        expectedEnqueues: 1,
        expectedSteerCalls: 1,
        expectedQueued: { kind: 'queued', reason: 'STEER_NOT_INSERTED' },
      },
      {
        name: 'permission-rejected',
        error: Object.assign(new Error('[PERMISSION_DENIED] blocked'), { code: 'PERMISSION_DENIED' }),
        expectedKind: 'rejected',
        expectedEnqueues: 0,
        expectedSteerCalls: 1,
        expectedQueued: { kind: 'rejected', reason: 'STEER_REJECTED', message: '[INTERNAL] [PERMISSION_DENIED] blocked' },
      },
      {
        name: 'denied-with-unsupported-text',
        error: Object.assign(new Error('This session does not support same-turn steer'), { code: 'PERMISSION_DENIED' }),
        expectedKind: 'rejected',
        expectedEnqueues: 0,
        expectedSteerCalls: 1,
        expectedQueued: { kind: 'rejected', reason: 'STEER_REJECTED', message: 'This session does not support same-turn steer' },
      },
      {
        name: 'denied-with-no-active-turn-text',
        error: Object.assign(new Error('Session worker-a has no active turn'), { code: 'PERMISSION_DENIED' }),
        expectedKind: 'rejected',
        expectedEnqueues: 0,
        expectedSteerCalls: 1,
        expectedQueued: { kind: 'rejected', reason: 'STEER_REJECTED', message: 'Session worker-a has no active turn' },
      },
      {
        name: 'denied-fallback-queue-allowed-false',
        error: Object.assign(new TurnDispatchRejectedError('refused before dispatch'), { queueAllowed: false }),
        expectedKind: 'rejected',
        expectedEnqueues: 0,
        expectedSteerCalls: 1,
        expectedQueued: { kind: 'rejected', reason: 'STEER_REJECTED', message: 'refused before dispatch' },
      },
      {
        name: 'untyped-unknown',
        error: new Error('unclassified host engine error'),
        expectedKind: 'uncertain',
        expectedReason: 'STEER_UNCERTAIN',
        expectedEnqueues: 0,
        expectedSteerCalls: 1,
        expectedQueued: { kind: 'queued', reason: 'STEER_UNCERTAIN' },
      },
    ];

    for (const sc of scenarios) {
      const sid = `host-pr1-107-direct-${sc.name}`;
      const h = await createHostHarness(sid, { useSqlite: false });
      const live = await startActiveTurn(h, sid);
      live.capabilities = { sameTurnSteer: { supported: sc.supported ?? true } };
      let steerCalls = 0;
      live.steer = async () => {
        steerCalls += 1;
        if (sc.error) throw sc.error;
      };
      const coord = h.coordinator();
      await coord.ensureQueueRestored(sid);
      if (sc.locked) coord.setInteractionLock(sid, 'host-lock', true);

      const enqueued = [];
      const dispatcher = createHostDispatcher(sid, live, coord, {
        locked: sc.locked,
        onEnqueue: (item) => enqueued.push(item.clientId),
      });

      const res = await dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: sid,
        rawContent: `host direct ${sc.name}`,
        source: 'worker',
        workerId: 'a',
        senderLabel: 'Developer',
        delivery: 'steer',
        peerDelivery: true,
        reportClientId: `h-direct-${sc.name}`,
        meta: { source: 'host-pr1-test', context: sc.name },
      });

      assert.equal(steerCalls, sc.expectedSteerCalls, sc.name);
      assert.equal(enqueued.length, sc.expectedEnqueues, sc.name);
      if (sc.expectedKind === 'rejected') {
        assert.equal(res.ok, false, sc.name);
      } else if (sc.expectedReason === 'STEER_UNCERTAIN') {
        assert.equal(res.ok, false, sc.name);
        assert.equal(res.clientId, `h-direct-${sc.name}`, sc.name);
        assert.equal(res.steerFallbackReason, 'STEER_UNCERTAIN', sc.name);
        assert.equal(res.dispatchOutcome.code, 'DELIVERY_UNKNOWN', sc.name);
      } else {
        assert.equal(res.ok, true, sc.name);
        if (res.ok) {
          assert.equal(res.mode, 'queued', sc.name);
          assert.equal(res.clientId, `h-direct-${sc.name}`, sc.name);
          assert.equal(res.steerFallbackReason, sc.expectedReason, sc.name);
          if (sc.expectedNotInserted) assert.equal(res.steerNotInserted, true, sc.name);
        }
      }

      const qsid = `host-pr1-107-queued-${sc.name}`;
      const qh = await createHostHarness(qsid, { useSqlite: false });
      const qlive = await startActiveTurn(qh, qsid);
      qlive.capabilities = { sameTurnSteer: { supported: sc.supported ?? true } };
      let qSteerCalls = 0;
      qlive.steer = async () => {
        qSteerCalls += 1;
        if (sc.error) throw sc.error;
      };
      const qcoord = qh.coordinator();
      await qcoord.ensureQueueRestored(qsid);
      qcoord.enqueue(qsid, makePeerItem(`h-queued-${sc.name}`, `host queued ${sc.name}`));
      if (sc.locked) qcoord.setInteractionLock(qsid, 'host-lock', true);

      const reorder = createQueueReorderAdapter({
        getLiveSession: () => qlive,
        hasSendToSessionLock: () => Boolean(sc.locked),
        getCoordinator: () => qcoord,
      });
      assert.deepEqual(await reorder.steerStoredControlMessageDetailed(qsid, `h-queued-${sc.name}`), sc.expectedQueued, sc.name);
      assert.equal(qSteerCalls, sc.expectedSteerCalls, sc.name);
    }
  });
});

test('1.08-N: Host enforces stored UUID matching, durable SQLite receipt across restart, and preserves turn B', async () => {
  await withPeerCollabFlag(true, async () => {
    const sid = 'host-pr1-108';
    const h = await createHostHarness(sid);
    const live = await startActiveTurn(h, sid);
    let capturedUuid;
    let steerAttempts = 0;
    const failSteer = async (_payload, opts) => {
      steerAttempts += 1;
      capturedUuid = opts?.messageUuid;
      throw new Error('Codex turn/steer did not acknowledge within 15000ms');
    };
    live.steer = failSteer;

    const coord = h.coordinator();
    await coord.ensureQueueRestored(sid);
    const initialGen = live.getTurnGeneration();
    await coord.steerControlInputWithOutcome(
      sid,
      { item: makePeerItem('h-peer-108', 'late confirm check') },
      { session: live, turnGeneration: initialGen },
    );
    assert.ok(capturedUuid);

    coord.enqueue(sid, makeItem('h-turn-b', 'turn B work'));
    live.emit({ type: 'done' });
    await settleUntil(() => live.sent.length === 2, '1.08-N:turn-b-sent');
    assert.deepEqual(live.sent.slice(1), ['turn B work']);
    const turnBGen = live.getTurnGeneration();
    assert.notEqual(turnBGen, initialGen);

    assert.deepEqual(await coord.reconcileUncertainPeerSteer(sid, {
      clientId: 'h-peer-108', turnGeneration: turnBGen, sessionInstanceId: live.instanceId, messageUuid: capturedUuid, outcome: 'confirmed',
    }), { applied: false, reason: 'turn-mismatch' });
    assert.deepEqual(await coord.reconcileUncertainPeerSteer(sid, {
      clientId: 'wrong-id', turnGeneration: initialGen, sessionInstanceId: live.instanceId, messageUuid: capturedUuid, outcome: 'confirmed',
    }), { applied: false, reason: 'not-found' });
    assert.deepEqual(await coord.reconcileUncertainPeerSteer(sid, {
      clientId: 'h-peer-108', turnGeneration: initialGen, sessionInstanceId: live.instanceId, messageUuid: undefined, outcome: 'confirmed',
    }), { applied: false, reason: 'uuid-mismatch' });
    assert.deepEqual(await coord.reconcileUncertainPeerSteer(sid, {
      clientId: 'h-peer-108', outcome: 'confirmed',
    }), { applied: false, reason: 'correlation-unavailable' });

    assert.deepEqual(await coord.steerControlInputWithOutcome(
      sid,
      { item: makePeerItem('h-peer-108', 'late confirm check') },
      { session: live, turnGeneration: turnBGen },
    ), { kind: 'uncertain', reason: 'STEER_UNCERTAIN', isolated: true });
    assert.equal(steerAttempts, 1);

    assert.deepEqual(await coord.reconcileUncertainPeerSteer(sid, {
      clientId: 'h-peer-108', turnGeneration: initialGen, sessionInstanceId: live.instanceId, messageUuid: capturedUuid, outcome: 'confirmed',
    }), { applied: true, clientId: 'h-peer-108', status: 'confirmed' });
    assert.deepEqual(await readInputDeliveryReceipts(sid, ['h-peer-108']), [{ clientId: 'h-peer-108', state: 'accepted' }]);
    assert.deepEqual(await coord.reconcileUncertainPeerSteer(sid, {
      clientId: 'h-peer-108', turnGeneration: initialGen, sessionInstanceId: live.instanceId, messageUuid: capturedUuid, outcome: 'confirmed',
    }), { applied: false, reason: 'already-settled' });

    live.emit({ type: 'done' });
    await flushAsync();
    await awaitAgentInputQueueSnapshotPersistence(sid);
    assert.equal((await loadAgentInputQueueSnapshotState(sid)).items.length, 0);

    const h2 = await createHostHarness(sid);
    const live2 = await startActiveTurn(h2, sid, 'second');
    const coord2 = h2.coordinator();
    await coord2.ensureQueueRestored(sid);
    live2.steer = failSteer;
    assert.deepEqual(await coord2.steerControlInputWithOutcome(
      sid,
      { item: makePeerItem('h-peer-108', 'late confirm check') },
      { session: live2, turnGeneration: live2.getTurnGeneration() },
    ), { kind: 'steered' });
    assert.equal(steerAttempts, 1);
    assert.deepEqual(await coord2.reconcileUncertainPeerSteer(sid, {
      clientId: 'h-peer-108', turnGeneration: initialGen, sessionInstanceId: live.instanceId, messageUuid: capturedUuid, outcome: 'confirmed',
    }), { applied: false, reason: 'already-settled' });

    const sidNoDurable = 'host-pr1-108-no-durable';
    const hNoDur = await createHostHarness(sidNoDurable, { useSqlite: true, durableReceipts: false });
    const liveNoDur = await startActiveTurn(hNoDur, sidNoDurable);
    let noDurUuid;
    liveNoDur.steer = async (_p, o) => {
      noDurUuid = o?.messageUuid;
      throw new Error('delivery uncertain');
    };
    const coordNoDur = hNoDur.coordinator();
    await coordNoDur.ensureQueueRestored(sidNoDurable);
    await coordNoDur.steerControlInputWithOutcome(
      sidNoDurable,
      { item: makePeerItem('h-no-dur', 'must remain unknown') },
      { session: liveNoDur, turnGeneration: liveNoDur.getTurnGeneration() },
    );
    assert.deepEqual(await coordNoDur.reconcileUncertainPeerSteer(sidNoDurable, {
      clientId: 'h-no-dur',
      turnGeneration: liveNoDur.getTurnGeneration(),
      sessionInstanceId: liveNoDur.instanceId,
      messageUuid: noDurUuid,
      outcome: 'confirmed',
    }), { applied: false, reason: 'durable-receipt-unavailable' });
    assert.equal(coordNoDur.hasUncertainPeerSteerItem(sidNoDurable, 'h-no-dur'), true);
  });
});

test('1.09-N: Host defaults OFF, restores complete legacy snapshot (user/lead/held/report), rejects new peer input when OFF, and keeps admitted uncertain items isolated', async () => {
  await withPeerCollabFlag(false, async () => {
    assert.equal(isOrcaPeerCollabEnabled(), false);
    const legacySid = 'host-pr1-109-legacy';
    await insertSessionRow(legacySid);
    await saveAgentInputQueueSnapshot(legacySid, [
      makeItem('h-leg-user', 'legacy user'),
      makeLeadItem('h-leg-lead', 'legacy lead'),
      makeItem('h-leg-held', 'legacy held', { held: true }),
      makeItem('h-leg-report', 'legacy report', {
        origin: { kind: 'orca', senderLabel: 'Worker', senderSessionId: 'w-1', displayText: 'legacy report' },
        orcaReportDelivery: { workerId: 'worker-1' },
        durableDelivery: true,
      }),
    ], false, false);

    const h = await createHostHarness(legacySid);
    const coord = h.coordinator();
    await coord.ensureQueueRestored(legacySid);
    assert.deepEqual(
      coord.getQueueControlSnapshot(legacySid).pendingQueue.map((i) => i.clientId),
      ['h-leg-user', 'h-leg-lead', 'h-leg-held', 'h-leg-report'],
    );
    coord.resume(legacySid);
    await settleUntil(() => (h.maker.getSession(legacySid)?.sent.length ?? 0) === 1, '1.09-N:legacy-user-sent');
    const live = h.maker.getSession(legacySid);
    assert.ok(live);
    for (let expected = 2; expected <= 3; expected += 1) {
      live.emit({ type: 'done' });
      await settleUntil(() => live.sent.length === expected, `1.09-N:legacy-${expected}`);
    }
    live.emit({ type: 'done' });
    await settleUntil(() => !coord.getProjection(legacySid).turnInProgress, '1.09-N:legacy-done');
    assert.deepEqual(live.sent, ['legacy user', 'legacy lead', 'legacy report']);
    assert.deepEqual(coord.getQueueControlSnapshot(legacySid).pendingQueue.map((i) => i.clientId), ['h-leg-held']);

    const disabledEnq = [];
    const dispOff = createHostDispatcher(legacySid, live, coord, { onEnqueue: (item) => disabledEnq.push(item) });
    const rejected = await dispOff.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: legacySid,
      rawContent: 'peer while disabled',
      source: 'worker',
      workerId: 'a',
      senderLabel: 'Developer',
      delivery: 'queue',
      peerDelivery: true,
      reportClientId: 'h-peer-off',
      meta: { source: 'host-pr1-test', context: 'disabled' },
    });
    assert.equal(rejected.ok, false);
    assert.equal(disabledEnq.length, 0);
    assert.equal(coord.hasPendingQueueItem(legacySid, 'h-peer-off'), false);

    const legacyRes = await dispOff.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: legacySid,
      rawContent: 'legacy worker report when off',
      source: 'worker',
      workerId: 'a',
      senderLabel: 'Developer',
      delivery: 'queue',
      reportClientId: 'h-legacy-rep-off',
      meta: { source: 'host-pr1-test', context: 'legacy-off' },
    });
    assert.equal(legacyRes.ok, true);
    assert.deepEqual(disabledEnq.at(-1)?.orcaReportDelivery, { workerId: 'a' });
  });

  const rollbackSid = 'host-pr1-109-rollback';
  await withPeerCollabFlag(true, async () => {
    const h = await createHostHarness(rollbackSid);
    const live = await startActiveTurn(h, rollbackSid);
    live.steer = async () => {
      throw new Error('Codex turn/steer did not acknowledge within 15000ms');
    };
    const coord = h.coordinator();
    await coord.ensureQueueRestored(rollbackSid);
    await coord.steerControlInputWithOutcome(
      rollbackSid,
      { item: makePeerItem('h-rollback-peer', 'stay isolated when off') },
      { session: live, turnGeneration: live.getTurnGeneration() },
    );
    coord.enqueue(rollbackSid, makeItem('h-rollback-user', 'user after rollback'));
    await awaitAgentInputQueueSnapshotPersistence(rollbackSid);
  });

  await withPeerCollabFlag(false, async () => {
    const hOff = await createHostHarness(rollbackSid);
    const coordOff = hOff.coordinator();
    await coordOff.ensureQueueRestored(rollbackSid);
    assert.equal(coordOff.hasUncertainPeerSteerItem(rollbackSid, 'h-rollback-peer'), true);
    coordOff.resume(rollbackSid);
    await settleUntil(() => (hOff.maker.getSession(rollbackSid)?.sent.length ?? 0) === 1, '1.09-N:rollback-user-sent');
    const liveOff = hOff.maker.getSession(rollbackSid);
    assert.ok(liveOff);
    assert.deepEqual(liveOff.sent, ['user after rollback']);
    liveOff.emit({ type: 'done' });
    await settleUntil(() => !coordOff.getProjection(rollbackSid).turnInProgress, '1.09-N:rollback-done');
    await flushAsync();
    assert.deepEqual(liveOff.sent, ['user after rollback']);
    assert.equal(coordOff.hasUncertainPeerSteerItem(rollbackSid, 'h-rollback-peer'), true);
  });
});

test('1.10-N: Host separates alternating peer senders via real dispatcher (8/9), batches same-sender peers (1/2), preserves legacy worker-report batching, and keeps 12-turn FIFO + move', async () => {
  for (const mode of ['same', 'alternate']) {
    await withPeerCollabFlag(true, async () => {
      const sid = `host-pr1-110-peer-${mode}`;
      const h = await createHostHarness(sid, { useSqlite: false });
      const live = await startActiveTurn(h, sid);
      const coord = h.coordinator();
      await coord.ensureQueueRestored(sid);
      const disp = createHostDispatcher(sid, live, coord);
      for (let i = 0; i < 8; i += 1) {
        const workerId = mode === 'alternate' && i % 2 === 1 ? 'b' : 'a';
        const res = await disp.dispatchOrEnqueueOrcaInterAgentMessage({
          targetSessionId: sid,
          rawContent: `note-${i}`,
          source: 'worker',
          workerId,
          senderLabel: 'Developer',
          delivery: 'queue',
          peerDelivery: true,
          reportClientId: `hp-${mode}-${i}`,
          meta: { source: 'host-pr1-test', context: mode },
        });
        assert.equal(res.ok, true);
      }
      coord.enqueue(sid, makeItem('hp-user', 'user'));
      coord.enqueue(sid, makeLeadItem('hp-lead', 'lead'));
      while (coord.hasPendingQueuedWork(sid)) {
        const prevSent = live.sent.length;
        live.emit({ type: 'done' });
        await settleUntil(() => live.sent.length > prevSent, `1.10-N:${mode}:next-turn`);
      }
      const sent = live.sent.slice(1);
      assert.equal(sent.indexOf('user'), mode === 'alternate' ? 8 : 1, mode);
      assert.equal(sent.indexOf('lead'), mode === 'alternate' ? 9 : 2, mode);
      assert.equal(sent[0]?.includes('worker reports'), false, mode);
    });
  }

  await withPeerCollabFlag(true, async () => {
    const sidNoSender = 'host-pr1-110-peer-no-sender';
    const h = await createHostHarness(sidNoSender, { useSqlite: false });
    const live = await startActiveTurn(h, sidNoSender);
    const coord = h.coordinator();
    await coord.ensureQueueRestored(sidNoSender);
    const disp = createHostDispatcher(sidNoSender, live, coord, {
      resolveWorkerSessionLink: async () => null,
    });
    for (let i = 0; i < 2; i += 1) {
      assert.equal((await disp.dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: sidNoSender,
        rawContent: `anon-${i}`,
        source: 'worker',
        workerId: 'a',
        senderLabel: 'Developer',
        delivery: 'queue',
        peerDelivery: true,
        reportClientId: `h-anon-${i}`,
        meta: { source: 'host-pr1-test', context: 'no-sender' },
      })).ok, true);
    }
    while (coord.hasPendingQueuedWork(sidNoSender)) {
      const prevSent = live.sent.length;
      live.emit({ type: 'done' });
      await settleUntil(() => live.sent.length > prevSent, '1.10-N:no-sender:next-turn');
    }
    assert.equal(live.sent.slice(1).length, 2);
  });

  await withPeerCollabFlag(false, async () => {
    const sidLegacyRep = 'host-pr1-110-legacy-reports';
    const h = await createHostHarness(sidLegacyRep, { useSqlite: false });
    const live = await startActiveTurn(h, sidLegacyRep);
    const coord = h.coordinator();
    await coord.ensureQueueRestored(sidLegacyRep);
    const disp = createHostDispatcher(sidLegacyRep, live, coord);
    for (let i = 0; i < 8; i += 1) {
      assert.equal((await disp.dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: sidLegacyRep,
        rawContent: `rep-${i}`,
        source: 'worker',
        workerId: i % 2 === 1 ? 'b' : 'a',
        senderLabel: 'Developer',
        delivery: 'queue',
        reportClientId: `h-leg-rep-${i}`,
        meta: { source: 'host-pr1-test', context: 'legacy-reports' },
      })).ok, true);
    }
    coord.enqueue(sidLegacyRep, makeItem('h-leg-u', 'user'));
    while (coord.hasPendingQueuedWork(sidLegacyRep)) {
      const prevSent = live.sent.length;
      live.emit({ type: 'done' });
      await settleUntil(() => live.sent.length > prevSent, '1.10-N:legacy-rep:next-turn');
    }
    const sent = live.sent.slice(1);
    assert.equal(sent.length, 2);
    assert.ok(sent[0].includes('[8 worker reports, in the order they were sent]'));
  });

  await withPeerCollabFlag(true, async () => {
    const sidStream = 'host-pr1-110-stream';
    const hStream = await createHostHarness(sidStream, { useSqlite: false });
    const liveStream = await startActiveTurn(hStream, sidStream);
    const coordStream = hStream.coordinator();
    await coordStream.ensureQueueRestored(sidStream);
    coordStream.enqueue(sidStream, makeItem('hm-1', 'msg 1'));
    coordStream.enqueue(sidStream, makeItem('hm-2', 'msg 2'));
    coordStream.enqueue(sidStream, makeItem('hm-3', 'msg 3'));
    coordStream.move(sidStream, 'hm-3', 0);
    for (let turn = 1; turn <= 12; turn += 1) {
      if (turn >= 4) coordStream.enqueue(sidStream, makeItem(`hm-${turn}`, `msg ${turn}`));
      const prevSent = liveStream.sent.length;
      liveStream.emit({ type: 'done' });
      await settleUntil(() => liveStream.sent.length > prevSent, `1.10-N:stream-${turn}`);
    }
    assert.deepEqual(
      liveStream.sent.slice(1),
      ['msg 3', 'msg 1', 'msg 2', 'msg 4', 'msg 5', 'msg 6', 'msg 7', 'msg 8', 'msg 9', 'msg 10', 'msg 11', 'msg 12'],
    );
  });
});

test('1.08-N/1.09-N: Host enforces single-flight ack, receipt read-error/removed fail-closed, cross-delivery dedup, and async switch-off admission', async () => {
  const modes = [
    'concurrent-ack',
    'removed',
    'confirmed-read-error',
    'closed-before-enqueue',
    'queue-retry',
    'steer-retry-idle',
    'steer-retry-active',
    'concurrent-retry',
    'read-error',
  ];
  for (const mode of modes) {
    await withPeerCollabFlag(true, async () => {
      const sid = `host-r3-${mode}`;
      const clientId = `hp-r3-${mode}`;
      const h = await createHostHarness(sid);
      const live = await startActiveTurn(h, sid);
      const coord = h.coordinator();
      await coord.ensureQueueRestored(sid);
      let capturedUuid;
      let steerCalls = 0;
      const failSteer = async (_msg, opts) => {
        capturedUuid = opts?.messageUuid;
        steerCalls += 1;
        throw new Error('delivery uncertain');
      };
      live.steer = failSteer;

      const sendWithRealQueue = async (current, delivery = 'steer', withDispatcherReceipt = true) => {
        const cc = current.coordinator();
        const dispatcher = createOrcaInterAgentDispatcher({
          planOrcaRosterNote: async () => null,
          createId: () => clientId,
          getSessionMeta: async () => ({ id: sid }),
          getSessionRowSnapshot: async () => ({ title: sid, status: 'active', userSendAt: null }),
          getLiveSession: () => current.maker.getSession(sid),
          shouldQueueNewTurn: (sessionId, report) => cc.shouldQueueNewTurn(sessionId, report),
          hasSendToSessionLock: () => false,
          steerControlInput: (id, item, turn) => cc.steerControlInput(id, { item }, turn),
          steerControlInputWithOutcome: (id, item, turn) => cc.steerControlInputWithOutcome(id, { item }, turn),
          ...(withDispatcherReceipt ? { checkPeerDeliveryReceipt: (id, cid) => cc.checkPeerDeliveryReceipt(id, cid) } : {}),
          buildCreateOptsForQueuedSession: async () => ({
            agentKind: 'claude-code',
            model: 'stored-model',
            workingDir: '/tmp',
            permissionMode: 'ask',
          }),
          enqueueQueuedMessage: async (id, item, own) => current.queue.enqueueOrca(id, item, own, () => {}),
          reserveNextQueuedMessage: async () => false,
          sendToSessionInternal: async () => ({ ok: false, errorCode: 'BUSY', message: 'busy' }),
          createDbMessage: async () => ({ id: 'db-1' }),
          beginDirectTurnChangeSet: async () => {},
          abortDirectTurnChangeSet: () => {},
          resolveWorkerSenderLabel: async () => 'Developer',
          resolveWorkerSessionLink: async (workerId) => {
            if (mode === 'closed-before-enqueue') delete process.env.CINDY_ORCA_PEER_COLLAB;
            return { leadSessionId: 'lead-1', workerSessionId: `dev-${workerId}` };
          },
        });
        return dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
          targetSessionId: sid,
          rawContent: 'only-one-host',
          source: 'worker',
          workerId: 'a',
          senderLabel: 'Developer',
          delivery,
          peerDelivery: true,
          reportClientId: clientId,
          meta: { source: 'host-pr1-test', context: mode },
        });
      };

      if (mode === 'closed-before-enqueue') {
        const res = await sendWithRealQueue(h, 'queue');
        assert.equal(res.ok, false, mode);
        assert.equal(coord.hasPendingQueueItem(sid, clientId), false, mode);
        return;
      }

      const first = await sendWithRealQueue(h, 'steer');
      assert.equal(first.ok, false, mode);
      assert.equal(first.steerFallbackReason, 'STEER_UNCERTAIN', mode);
      assert.equal(first.dispatchOutcome.code, 'DELIVERY_UNKNOWN', mode);
      assert.equal(steerCalls, 1, mode);
      assert.ok(capturedUuid, mode);
      const ack = {
        clientId,
        turnGeneration: live.getTurnGeneration(),
        messageUuid: capturedUuid,
        sessionInstanceId: live.instanceId,
        outcome: 'confirmed',
      };

      if (mode === 'concurrent-ack') {
        const acks = await Promise.all([
          coord.reconcileUncertainPeerSteer(sid, ack),
          coord.reconcileUncertainPeerSteer(sid, ack),
          coord.reconcileUncertainPeerSteer(sid, ack),
        ]);
        const writes = h.persisted.filter((entry) => entry.clientId === clientId).length;
        assert.equal(acks.filter((entry) => entry.applied).length, 1, mode);
        assert.equal(acks.filter((entry) => !entry.applied && entry.reason === 'already-settled').length, 2, mode);
        assert.equal(writes, 1, mode);
        return;
      }

      if (mode === 'removed') {
        await unitDatabase.exec(
          "INSERT INTO messages(id,session_id,client_id,role,content,created_at) VALUES(?,?,?,'message_tombstone','{}',?)",
          [randomUUID(), sid, clientId, Date.now()],
        );
        const result = await coord.reconcileUncertainPeerSteer(sid, ack);
        assert.deepEqual(result, { applied: false, reason: 'already-removed' }, mode);
        assert.deepEqual(await readInputDeliveryReceipts(sid, [clientId]), [{ clientId, state: 'removed' }], mode);
        assert.equal(coord.hasUncertainPeerSteerItem(sid, clientId), true, mode);
        const retryRemoved = await sendWithRealQueue(h, 'queue', false);
        assert.equal(retryRemoved.ok, false, mode);
        assert.equal(steerCalls, 1, mode);
        return;
      }

      if (mode === 'confirmed-read-error') {
        const orig = coord.deps.readPersistedInputReceipts;
        coord.deps.readPersistedInputReceipts = async () => {
          throw new Error('injected temporary storage failure');
        };
        const result = await coord.reconcileUncertainPeerSteer(sid, ack);
        coord.deps.readPersistedInputReceipts = orig;
        const writes = h.persisted.filter((entry) => entry.clientId === clientId).length;
        assert.deepEqual(result, { applied: false, reason: 'durable-receipt-unavailable' }, mode);
        assert.equal(writes, 0, mode);
        assert.equal(coord.hasUncertainPeerSteerItem(sid, clientId), true, mode);
        assert.deepEqual(await readInputDeliveryReceipts(sid, [clientId]), [{ clientId, state: 'unknown' }], mode);
        return;
      }

      assert.deepEqual(await coord.reconcileUncertainPeerSteer(sid, ack), {
        applied: true,
        clientId,
        status: 'confirmed',
      }, mode);
      assert.deepEqual(await readInputDeliveryReceipts(sid, [clientId]), [{ clientId, state: 'accepted' }], mode);
      live.emit({ type: 'done' });
      await flushAsync();
      await awaitAgentInputQueueSnapshotPersistence(sid);

      const h2 = await createHostHarness(sid);
      const l2 = mode === 'steer-retry-idle' ? null : await startActiveTurn(h2, sid, 'second');
      if (l2) l2.steer = failSteer;
      const c2 = h2.coordinator();
      await c2.ensureQueueRestored(sid);

      if (mode === 'read-error') {
        c2.deps.readPersistedInputReceipts = async () => {
          throw new Error('injected temporary storage failure');
        };
        const retrySteer = await sendWithRealQueue(h2, 'steer', false);
        const retryQueue = await sendWithRealQueue(h2, 'queue', false);
        assert.equal(retrySteer.ok, false, mode);
        assert.equal(retryQueue.ok, false, mode);
      } else if (mode === 'concurrent-retry') {
        const retries = await Promise.all([
          sendWithRealQueue(h2, 'steer', true),
          sendWithRealQueue(h2, 'queue', false),
        ]);
        assert.equal(retries.every((entry) => entry.ok), true, mode);
      } else {
        const retry = await sendWithRealQueue(h2, mode === 'queue-retry' ? 'queue' : 'steer', false);
        assert.equal(retry.ok, true, mode);
      }

      if (l2) l2.emit({ type: 'done' });
      await flushAsync(40);
      const sent = h2.maker.getSession(sid)?.sent ?? [];
      assert.equal(steerCalls, 1, mode);
      assert.equal(sent.some((text) => String(text).includes('only-one-host')), false, mode);
    });
  }
});

test('1.05-N/1.06-N/1.08-N: Host preserves uncertain peer records across remove and stop(keepQueue:false), distinguishes executable work, avoids dangling onAccepted, verifies single-query tombstone/rewind/clear receipts, and blocks truly-idle direct resend', async () => {
  for (const action of ['remove', 'stop', 'idle']) {
    await withPeerCollabFlag(true, async () => {
      const sid = `host-keep-${action}`;
      const clientId = `hp-keep-${action}`;
      const h = await createHostHarness(sid);
      const live = await startActiveTurn(h, sid);
      const coord = h.coordinator();
      await coord.ensureQueueRestored(sid);
      let capturedUuid;
      live.steer = async (_msg, opts) => {
        capturedUuid = opts?.messageUuid;
        throw new Error('delivery uncertain');
      };
      let acceptedCalls = 0;
      const disp = createHostDispatcher(sid, live, coord);
      const first = await disp.dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: sid,
        rawContent: 'host-keep-only-one',
        source: 'worker',
        workerId: 'a',
        senderLabel: 'Developer',
        delivery: 'steer',
        peerDelivery: true,
        reportClientId: clientId,
        onAccepted: () => { acceptedCalls += 1; },
        meta: { source: 'host-pr1-test', context: `keep-${action}` },
      });
      assert.equal(first.ok, false, action);
      assert.equal(first.steerFallbackReason, 'STEER_UNCERTAIN', action);
      assert.equal(first.dispatchOutcome.code, 'DELIVERY_UNKNOWN', action);
      assert.equal(acceptedCalls, 0, action);
      assert.equal(disp.runQueuedOrcaInterAgentAcceptedCallback(sid, makePeerItem(clientId, 'probe')), undefined, action);

      coord.enqueue(sid, makeItem(`h-ord-${action}`, 'ordinary queued item'));
      assert.equal(coord.hasPendingQueuedWork(sid), true, action);
      if (action === 'remove') {
        coord.remove(sid, `h-ord-${action}`);
        assert.equal(coord.hasPendingQueueItem(sid, `h-ord-${action}`), false, action);
      }
      if (action === 'stop') {
        coord.stop(sid, { keepQueue: false });
        assert.equal(coord.hasPendingQueueItem(sid, `h-ord-${action}`), false, action);
      } else {
        if (action === 'idle') coord.remove(sid, `h-ord-${action}`);
        live.emit({ type: 'done' });
      }
      await flushAsync();
      await awaitAgentInputQueueSnapshotPersistence(sid);

      assert.equal(coord.hasPendingQueuedWork(sid), false, action);
      assert.equal(coord.getQueueInspection(sid).find((entry) => entry.queuedMessageId === clientId)?.consuming, true, action);
      assert.equal((await loadAgentInputQueueSnapshotState(sid)).items.some((item) => item.clientId === clientId), true, action);

      if (action === 'remove') coord.remove(sid, clientId);
      if (action === 'stop') coord.stop(sid, { keepQueue: false });
      await flushAsync();
      await awaitAgentInputQueueSnapshotPersistence(sid);

      assert.equal(coord.hasUncertainPeerSteerItem(sid, clientId), true, action);
      assert.equal((await loadAgentInputQueueSnapshotState(sid)).items.some((item) => item.clientId === clientId), true, action);

      const rawRetry = await createOrcaInterAgentDispatcher({
        planOrcaRosterNote: async () => null,
        createId: () => clientId,
        getSessionMeta: async () => ({ id: sid }),
        getSessionRowSnapshot: async () => ({ title: sid, status: 'active', userSendAt: null }),
        getLiveSession: () => h.maker.getSession(sid),
        shouldQueueNewTurn: (s, r) => coord.shouldQueueNewTurn(s, r),
        hasSendToSessionLock: () => false,
        steerControlInput: (id, item, turn) => coord.steerControlInput(id, { item }, turn),
        steerControlInputWithOutcome: (id, item, turn) => coord.steerControlInputWithOutcome(id, { item }, turn),
        buildCreateOptsForQueuedSession: async () => ({
          agentKind: 'claude-code',
          model: 'stored-model',
          workingDir: '/tmp',
          permissionMode: 'ask',
        }),
        enqueueQueuedMessage: async (id, item, own) => h.queue.enqueueOrca(id, item, own, () => {}),
        reserveNextQueuedMessage: async () => false,
        sendToSessionInternal: async () => ({ ok: false, errorCode: 'BUSY', message: 'busy' }),
        createDbMessage: async () => ({ id: 'db-1' }),
        beginDirectTurnChangeSet: async () => {},
        abortDirectTurnChangeSet: () => {},
        resolveWorkerSenderLabel: async () => 'Developer',
        resolveWorkerSessionLink: async (workerId) => ({ leadSessionId: 'lead-1', workerSessionId: `dev-${workerId}` }),
      }).dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: sid,
        rawContent: 'host-keep-only-one',
        source: 'worker',
        workerId: 'a',
        senderLabel: 'Developer',
        delivery: 'queue',
        peerDelivery: true,
        reportClientId: clientId,
        meta: { source: 'host-pr1-test', context: `raw-retry-${action}` },
      }).catch((err) => ({ ok: false, message: err.message }));
      await flushAsync(30);
      assert.equal(live.sent.some((text) => String(text).includes('host-keep-only-one')), false, `${action}: ${JSON.stringify(rawRetry)}`);

      assert.deepEqual(await coord.reconcileUncertainPeerSteer(sid, {
        clientId,
        turnGeneration: live.getTurnGeneration(),
        sessionInstanceId: live.instanceId,
        messageUuid: capturedUuid,
        outcome: 'confirmed',
      }), { applied: true, clientId, status: 'confirmed' }, action);
    });
  }

  for (const removalKind of ['tombstone', 'rewind', 'cleared']) {
    await withPeerCollabFlag(true, async () => {
      const sid = `host-single-query-${removalKind}`;
      const clientId = `hp-sq-${removalKind}`;
      const h = await createHostHarness(sid);
      const live = await startActiveTurn(h, sid);
      const coord = h.coordinator();
      await coord.ensureQueueRestored(sid);
      let capturedUuid;
      live.steer = async (_msg, opts) => {
        capturedUuid = opts?.messageUuid;
        throw new Error('delivery uncertain');
      };
      await createHostDispatcher(sid, live, coord).dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: sid,
        rawContent: 'single-query-host',
        source: 'worker',
        workerId: 'a',
        senderLabel: 'Developer',
        delivery: 'steer',
        peerDelivery: true,
        reportClientId: clientId,
        meta: { source: 'host-pr1-test', context: removalKind },
      });
      const now = Date.now();
      if (removalKind === 'tombstone') {
        await unitDatabase.exec(
          "INSERT INTO messages(id,session_id,client_id,role,content,created_at) VALUES(?,?,?,'message_tombstone','{}',?)",
          [randomUUID(), sid, clientId, now],
        );
      } else if (removalKind === 'rewind') {
        await unitDatabase.exec(
          "INSERT INTO messages(id,session_id,client_id,role,content,created_at,rewind_at) VALUES(?,?,?,'user','x',?,?)",
          [randomUUID(), sid, clientId, now - 100, now],
        );
      } else {
        await unitDatabase.exec('UPDATE sessions SET cleared_at = ? WHERE id = ?', [now, sid]);
        await unitDatabase.exec(
          "INSERT INTO messages(id,session_id,client_id,role,content,created_at) VALUES(?,?,?,'user','x',?)",
          [randomUUID(), sid, clientId, now - 10],
        );
      }
      let singleCalls = 0;
      const origSingle = coord.deps.readPersistedInputReceipts;
      coord.deps.readPersistedInputReceipts = async (...args) => {
        singleCalls += 1;
        return origSingle(...args);
      };
      const result = await coord.reconcileUncertainPeerSteer(sid, {
        clientId,
        turnGeneration: live.getTurnGeneration(),
        sessionInstanceId: live.instanceId,
        messageUuid: capturedUuid,
        outcome: 'confirmed',
      });
      assert.deepEqual(result, { applied: false, reason: 'already-removed' }, removalKind);
      assert.equal(singleCalls, 1, removalKind);
      assert.deepEqual(await readInputDeliveryReceipts(sid, [clientId]), [{ clientId, state: 'removed' }], removalKind);
      coord.deps.readPersistedInputReceipts = async () => {
        throw new Error('single-query temporary failure');
      };
      const errRes = await coord.reconcileUncertainPeerSteer(sid, {
        clientId,
        turnGeneration: live.getTurnGeneration(),
        sessionInstanceId: live.instanceId,
        messageUuid: capturedUuid,
        outcome: 'confirmed',
      });
      coord.deps.readPersistedInputReceipts = origSingle;
      assert.deepEqual(errRes, { applied: false, reason: 'durable-receipt-unavailable' }, removalKind);
      assert.equal(coord.hasUncertainPeerSteerItem(sid, clientId), true, removalKind);
    });
  }

  await withPeerCollabFlag(true, async () => {
    const sid = 'host-entry-and-direct-idle';
    const h = await createHostHarness(sid);
    const live = await startActiveTurn(h, sid);
    const coord = h.coordinator();
    await coord.ensureQueueRestored(sid);
    let enqueueInvocations = 0;
    const entryClosedRes = await createOrcaInterAgentDispatcher({
      planOrcaRosterNote: async () => null,
      createId: () => 'host-closed-entry',
      getSessionMeta: async () => ({ id: sid }),
      getSessionRowSnapshot: async () => ({ title: sid, status: 'active', userSendAt: null }),
      getLiveSession: () => live,
      shouldQueueNewTurn: () => true,
      hasSendToSessionLock: () => false,
      steerControlInput: (id, item, turn) => coord.steerControlInput(id, { item }, turn),
      steerControlInputWithOutcome: (id, item, turn) => coord.steerControlInputWithOutcome(id, { item }, turn),
      checkPeerDeliveryReceipt: (id, cid) => coord.checkPeerDeliveryReceipt(id, cid),
      buildCreateOptsForQueuedSession: async () => ({
        agentKind: 'claude-code',
        model: 'stored-model',
        workingDir: '/tmp',
        permissionMode: 'ask',
      }),
      enqueueQueuedMessage: async (id, item, own) => {
        enqueueInvocations += 1;
        return h.queue.enqueueOrca(id, item, own, () => {});
      },
      reserveNextQueuedMessage: async () => false,
      sendToSessionInternal: async () => ({ ok: false, errorCode: 'BUSY', message: 'busy' }),
      createDbMessage: async () => ({ id: 'db-1' }),
      beginDirectTurnChangeSet: async () => {},
      abortDirectTurnChangeSet: () => {},
      resolveWorkerSenderLabel: async () => 'Developer',
      resolveWorkerSessionLink: async () => {
        delete process.env.CINDY_ORCA_PEER_COLLAB;
        return { leadSessionId: 'lead-1', workerSessionId: 'dev-a' };
      },
    }).dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: sid,
      rawContent: 'closed-entry-host',
      source: 'worker',
      workerId: 'a',
      senderLabel: 'Developer',
      delivery: 'queue',
      peerDelivery: true,
      reportClientId: 'host-closed-entry',
      meta: { source: 'host-pr1-test', context: 'closed-entry' },
    });
    assert.equal(entryClosedRes.ok, false);
    assert.equal(enqueueInvocations, 0);
    assert.equal(coord.hasPendingQueueItem(sid, 'host-closed-entry'), false);
  });

  await withPeerCollabFlag(true, async () => {
    const sid = 'host-direct-idle-retry';
    const clientId = 'hp-direct-idle';
    const h = await createHostHarness(sid);
    const live = await startActiveTurn(h, sid);
    const coord = h.coordinator();
    await coord.ensureQueueRestored(sid);
    let capturedUuid;
    let steerCalls = 0;
    live.steer = async (_msg, opts) => {
      capturedUuid = opts?.messageUuid;
      steerCalls += 1;
      throw new Error('delivery uncertain');
    };
    await createHostDispatcher(sid, live, coord).dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: sid,
      rawContent: 'direct-idle-host-once',
      source: 'worker',
      workerId: 'a',
      senderLabel: 'Developer',
      delivery: 'steer',
      peerDelivery: true,
      reportClientId: clientId,
      meta: { source: 'host-pr1-test', context: 'direct-idle' },
    });
    assert.deepEqual(await coord.reconcileUncertainPeerSteer(sid, {
      clientId,
      turnGeneration: live.getTurnGeneration(),
      sessionInstanceId: live.instanceId,
      messageUuid: capturedUuid,
      outcome: 'confirmed',
    }), { applied: true, clientId, status: 'confirmed' });
    live.emit({ type: 'done' });
    await flushAsync();
    await awaitAgentInputQueueSnapshotPersistence(sid);

    const h2 = await createHostHarness(sid);
    const c2 = h2.coordinator();
    await c2.ensureQueueRestored(sid);
    let directSendCalls = 0;
    const idleLive = {
      id: sid,
      agentKind: 'claude-code',
      isTurnRunning: () => false,
      getTurnGeneration: () => 2,
      capabilities: { sameTurnSteer: { supported: true } },
      send: async () => {
        directSendCalls += 1;
        return { accepted: true };
      },
    };
    const directDisp = createOrcaInterAgentDispatcher({
      planOrcaRosterNote: async () => null,
      createId: () => clientId,
      getSessionMeta: async () => ({ id: sid }),
      getSessionRowSnapshot: async () => ({ title: sid, status: 'active', userSendAt: null }),
      getLiveSession: () => idleLive,
      shouldQueueNewTurn: () => false,
      hasSendToSessionLock: () => false,
      useHostSendTransaction: true,
      steerControlInput: (id, item, turn) => c2.steerControlInput(id, { item }, turn),
      steerControlInputWithOutcome: (id, item, turn) => c2.steerControlInputWithOutcome(id, { item }, turn),
      checkPeerDeliveryReceipt: (id, cid) => c2.checkPeerDeliveryReceipt(id, cid),
      buildCreateOptsForQueuedSession: async () => ({
        agentKind: 'claude-code',
        model: 'stored-model',
        workingDir: '/tmp',
        permissionMode: 'ask',
      }),
      enqueueQueuedMessage: async (id, item, own) => h2.queue.enqueueOrca(id, item, own, () => {}),
      reserveNextQueuedMessage: async () => false,
      sendToSessionInternal: async () => {
        directSendCalls += 1;
        return { ok: true, targetSessionId: sid, agentKind: 'claude-code', wakeKind: 'already-active', targetTitle: sid, targetLastUserSendAt: null };
      },
      createDbMessage: async () => ({ id: 'db-1' }),
      beginDirectTurnChangeSet: async () => {},
      abortDirectTurnChangeSet: () => {},
      resolveWorkerSenderLabel: async () => 'Developer',
      resolveWorkerSessionLink: async (workerId) => ({ leadSessionId: 'lead-1', workerSessionId: `dev-${workerId}` }),
    });
    const retrySteer = await directDisp.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: sid,
      rawContent: 'direct-idle-host-once',
      source: 'worker',
      workerId: 'a',
      senderLabel: 'Developer',
      delivery: 'steer',
      peerDelivery: true,
      reportClientId: clientId,
      meta: { source: 'host-pr1-test', context: 'direct-idle-steer' },
    });
    const retryQueue = await directDisp.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: sid,
      rawContent: 'direct-idle-host-once',
      source: 'worker',
      workerId: 'a',
      senderLabel: 'Developer',
      delivery: 'queue',
      peerDelivery: true,
      reportClientId: clientId,
      meta: { source: 'host-pr1-test', context: 'direct-idle-queue' },
    });
    assert.equal(retrySteer.ok, true);
    assert.equal(retryQueue.ok, true);
    if (retrySteer.ok) assert.equal(retrySteer.mode, 'dispatched');
    if (retryQueue.ok) assert.equal(retryQueue.mode, 'dispatched');
    assert.equal(directSendCalls, 0);
    assert.equal(steerCalls, 1);
  });
});

test('1.12-A: Host preserves legacy non-peer steer behavior across 15 errors x 6 entries when peer collab is OFF', async () => {
  const prev = process.env.CINDY_ORCA_PEER_COLLAB;
  delete process.env.CINDY_ORCA_PEER_COLLAB;
  try {
    const withCode = (message, extra) => Object.assign(new Error(message), extra);
    const errorMatrix = {
      generic: () => new Error('engine exploded'),
      uncertain: () => new Error('delivery uncertain'),
      piTimeout: () => withCode('pi rpc timeout after 15000ms: steer', { code: 'PI_RPC_TIMEOUT', commandType: 'steer' }),
      uncertainInCause: () => new Error('wrapped', { cause: new Error('delivery uncertain') }),
      denied: () => withCode('denied', { code: 'PERMISSION_DENIED' }),
      deniedNoTurnText: () => withCode('denied: no active turn', { code: 'PERMISSION_DENIED' }),
      unsupported: () => withCode('does not support same-turn steer', { code: 'UNSUPPORTED_CAPABILITY' }),
      dispatchRejected: () => new TurnDispatchRejectedError('busy'),
      imageTooLarge: () => new TurnDispatchRejectedError('image too large', { diagnostic: 'acp-image-prompt-too-large' }),
      imageUnsupported: () => createModelImageInputUnsupportedError(),
      noActiveTurn: () => new Error('Session has no active turn'),
      stale: () => new Error('[STALE_TURN] changed'),
      closed: () => new Error('Session is closed'),
      contentFilter: () => withCode('blocked', { sdkError: 'content_filter' }),
      contentFilterNoTurnText: () => withCode('blocked, no active turn', { sdkError: 'content_filter' }),
    };
    const entries = ['lead', 'report', 'session', 'promote-user', 'promote-lead', 'promote-report'];
    for (const [errorName, buildErr] of Object.entries(errorMatrix)) {
      for (const entry of entries) {
        const sid = `host-legacy-off-${errorName}-${entry}`;
        const h = await createHostHarness(sid, { useSqlite: false, durableReceipts: false });
        const live = await startActiveTurn(h, sid);
        const coord = h.coordinator();
        await coord.ensureQueueRestored(sid);
        let calls = 0;
        live.steer = async (_payload, opts) => {
          calls += 1;
          opts?.onProviderDispatch?.();
          throw buildErr();
        };
        let result;
        if (entry === 'lead' || entry === 'report') {
          const disp = createHostDispatcher(sid, live, coord);
          result = await disp.dispatchOrEnqueueOrcaInterAgentMessage({
            targetSessionId: sid,
            rawContent: 'legacy-target',
            source: entry === 'lead' ? 'lead' : 'worker',
            ...(entry === 'report' ? { workerId: 'a' } : {}),
            senderLabel: 'L',
            delivery: 'steer',
            reportClientId: 'target',
            meta: { source: 'host-legacy-test', context: `${errorName}/${entry}` },
          });
        } else if (entry === 'session') {
          result = await attemptHandoffSteer({
            delivery: 'steer',
            getLiveSession: () => live,
            buildItem: async () => makeItem('target', 'legacy-target', { origin: { kind: 'session', senderSessionId: 'o' } }),
            steerControlInput: (item, turn) => coord.steerControlInput(sid, { item }, turn),
            steerControlInputWithOutcome: (item, turn) => coord.steerControlInputWithOutcome(sid, { item }, turn),
          });
        } else {
          const extra = entry === 'promote-lead'
            ? { origin: { kind: 'orca', senderLabel: 'Lead', senderSessionId: 'lead-1', displayText: 'legacy-target' } }
            : entry === 'promote-report'
              ? { origin: { kind: 'orca', senderLabel: 'W', senderSessionId: 'w1', displayText: 'legacy-target' }, orcaReportDelivery: { workerId: 'w' }, durableDelivery: true }
              : {};
          coord.enqueue(sid, makeItem('target', 'legacy-target', extra));
          const reorder = createQueueReorderAdapter({
            getLiveSession: () => live,
            hasSendToSessionLock: () => false,
            getCoordinator: () => coord,
          });
          result = await reorder.steerStoredControlMessage(sid, 'target');
        }
        const proj = coord.getProjection(sid);
        assert.equal(calls, 1, `${errorName}/${entry} calls`);
        if (errorName === 'uncertainInCause') {
          assert.equal(proj.queuePaused, false, `${errorName}/${entry} must not pause queue`);
          if (entry === 'lead' || entry === 'report') {
            assert.equal(result.ok, true);
            assert.equal(result.mode, 'queued');
            assert.equal(result.steerFallbackReason, 'INPUT_BOUNDARY_BUSY');
          } else if (entry === 'session') {
            assert.deepEqual(result, { kind: 'fallback', steerFallbackReason: 'INPUT_BOUNDARY_BUSY' });
          } else {
            assert.deepEqual(result, { kind: 'queued', reason: 'INPUT_BOUNDARY_BUSY' });
          }
        } else if (errorName === 'uncertain' || errorName === 'piTimeout') {
          assert.equal(proj.queuePaused, true, `${errorName}/${entry} keeps legacy whole-queue pause`);
          if (entry === 'lead' || entry === 'report') {
            assert.equal(result.steerFallbackReason, 'STEER_UNCERTAIN');
          } else if (entry === 'session') {
            assert.deepEqual(result, { kind: 'queued', steerFallbackReason: 'STEER_UNCERTAIN' });
          } else {
            assert.deepEqual(result, { kind: 'queued', reason: 'STEER_UNCERTAIN' });
          }
        } else if (errorName === 'imageTooLarge' || errorName === 'imageUnsupported') {
          assert.equal(proj.queuePaused, false, `${errorName}/${entry} paused`);
          if (entry === 'lead' || entry === 'report') {
            assert.equal(result.ok, true);
            assert.equal(result.mode, 'queued');
            assert.equal(result.steerFallbackReason, 'STEER_UNCERTAIN');
          } else if (entry === 'session') {
            assert.deepEqual(result, { kind: 'queued', steerFallbackReason: 'STEER_UNCERTAIN' });
          }
        } else if (errorName === 'noActiveTurn' || errorName === 'deniedNoTurnText' || errorName === 'contentFilterNoTurnText') {
          assert.equal(proj.queuePaused, false, `${errorName}/${entry} paused`);
          if (entry === 'session') {
            assert.deepEqual(result, { kind: 'fallback', steerFallbackReason: 'INPUT_BOUNDARY_BUSY' });
          } else if (entry.startsWith('promote-')) {
            assert.deepEqual(result, { kind: 'queued', reason: 'INPUT_BOUNDARY_BUSY' });
          }
        } else {
          assert.equal(proj.queuePaused, false, `${errorName}/${entry} paused`);
        }
      }
    }
  } finally {
    if (prev !== undefined) process.env.CINDY_ORCA_PEER_COLLAB = prev;
  }
});

test('1.07-N: Host enforces actual engine handoff boundary for pre-engine failures vs engine failures without onProviderDispatch', () =>
  withPeerCollabFlag(true, async () => {
    const stages = [
      { stage: 'none', expectedMode: 'steered', expectedEngineCalls: 1, expectedIsolated: false, expectedTurnRan: false },
      { stage: 'prepare', expectedMode: 'queued', expectedEngineCalls: 0, expectedIsolated: false, expectedTurnRan: true },
      { stage: 'history', expectedMode: 'queued', expectedEngineCalls: 0, expectedIsolated: false, expectedTurnRan: true },
      { stage: 'prepare-denied', expectedMode: 'rejected', expectedEngineCalls: 0, expectedIsolated: false, expectedTurnRan: false },
      { stage: 'prepare-image-unsupported', expectedMode: 'rejected', expectedEngineCalls: 0, expectedIsolated: false, expectedTurnRan: false },
      { stage: 'precondition-blocked', expectedMode: 'rejected', expectedEngineCalls: 0, expectedIsolated: false, expectedTurnRan: false },
      { stage: 'engine-without-provider-dispatch', expectedMode: 'uncertain', expectedEngineCalls: 1, expectedIsolated: true, expectedTurnRan: false },
    ];
    for (const sc of stages) {
      const sid = `host-handoff-${sc.stage}`;
      ensureUnitOwner();
      await insertSessionRow(sid);
      const maker = createFakeMaker();
      let steerAttempt = false;
      const queue = createInputQueue({
        getMaker: () => maker,
        statDirectory: async () => ({ isDirectory: () => true }),
        createAttachments: () => ({
          prepareUserMessage: async (_id, msg, mode) => {
            if (mode === 'steer') {
              if (sc.stage === 'prepare') throw new Error('SQLITE_BUSY: database is locked');
              if (sc.stage === 'prepare-denied') throw Object.assign(new Error('blocked'), { code: 'PERMISSION_DENIED' });
              if (sc.stage === 'prepare-image-unsupported') throw createModelImageInputUnsupportedError();
            }
            return msg;
          },
          cleanup: () => {},
        }),
        readSession: async (id) => {
          if (steerAttempt && sc.stage === 'precondition-blocked') {
            throw Object.assign(new Error('[PRECONDITION_FAILED] session blocked'), { code: 'PRECONDITION_FAILED' });
          }
          return {
            id,
            status: 'active',
            agentKind: 'claude-code',
            model: 'stored-model',
            workingDir: '/tmp',
            providerId: 'xd',
            permissionMode: 'ask',
            planModeEnabled: false,
          };
        },
        persistMessage: async (id, input) => {
          if (input?.clientId) {
            await unitDatabase.exec(
              `INSERT OR IGNORE INTO messages (id, session_id, client_id, role, content, created_at)
               VALUES (?, ?, ?, ?, ?, ?)`,
              [randomUUID(), id, input.clientId, input.role ?? 'user', typeof input.content === 'string' ? input.content : '', Date.now()],
            );
          }
        },
        readAuthorizationHistory: async () => {
          if (steerAttempt && sc.stage === 'history') throw new Error('SQLITE_BUSY: database is locked');
          return [];
        },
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
      await queue.send(
        sid,
        { type: 'user', content: 'active-turn' },
        { agentKind: 'claude-code', model: 'stored-model', workingDir: '/tmp', permissionMode: 'ask' },
        { persistUserMessage: { clientId: `${sid}-active`, content: 'active-turn', delivery: 'turn' } },
      );
      const live = maker.getSession(sid);
      live.capabilities = { sameTurnSteer: { supported: true } };
      let engineCalled = 0;
      live.steer = async () => {
        engineCalled += 1;
        if (sc.stage === 'engine-without-provider-dispatch') {
          throw new Error('SQLITE_BUSY: database is locked');
        }
      };
      const coord = queue.orcaCoordinator();
      await coord.ensureQueueRestored(sid);
      const disp = createHostDispatcher(sid, live, coord, {
        enqueue: (id, item, own) => queue.enqueueOrca(id, item, own, () => {}),
      });
      const cid = `host-pre-${sc.stage}`;
      steerAttempt = true;
      const res = await disp.dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: sid,
        rawContent: `payload-${sc.stage}`,
        source: 'worker',
        workerId: 'a',
        senderLabel: 'Developer',
        delivery: 'steer',
        peerDelivery: true,
        reportClientId: cid,
        meta: { source: 'host-pr1-test', context: sc.stage },
      });
      steerAttempt = false;
      if (sc.expectedTurnRan) {
        live.emit({ type: 'done' });
        await settleUntil(
          () => live.sent.some((entry) => JSON.stringify(entry).includes(`payload-${sc.stage}`)),
          `${sc.stage}:fallback-ran`,
        );
        live.emit({ type: 'done' });
        await settleUntil(() => !coord.getProjection(sid).turnInProgress, `${sc.stage}:fallback-done`);
      } else {
        live.emit({ type: 'done' });
        await settleUntil(() => !coord.getProjection(sid).turnInProgress, `${sc.stage}:idle`);
        await flushAsync(20);
      }
      const ranFallback = live.sent.some((entry) => JSON.stringify(entry).includes(`payload-${sc.stage}`));
      assert.equal(engineCalled, sc.expectedEngineCalls, sc.stage);
      assert.equal(coord.hasUncertainPeerSteerItem(sid, cid), sc.expectedIsolated, sc.stage);
      assert.equal(ranFallback, sc.expectedTurnRan, sc.stage);
      if (sc.expectedMode === 'steered') {
        assert.equal(res.ok, true, sc.stage);
        if (res.ok) assert.equal(res.mode, 'steered', sc.stage);
      } else if (sc.expectedMode === 'queued') {
        assert.equal(res.ok, true, sc.stage);
        if (res.ok) {
          assert.equal(res.mode, 'queued', sc.stage);
          assert.equal(res.clientId, cid, sc.stage);
          assert.equal(res.steerFallbackReason, 'INPUT_BOUNDARY_BUSY', sc.stage);
        }
      } else if (sc.expectedMode === 'rejected') {
        assert.equal(res.ok, false, sc.stage);
        if (!res.ok) assert.equal(res.steerFallbackReason, undefined, sc.stage);
      } else {
        assert.equal(res.ok, false, sc.stage);
        if (!res.ok) {
          assert.equal(res.steerFallbackReason, 'STEER_UNCERTAIN', sc.stage);
          assert.equal(res.dispatchOutcome.code, 'DELIVERY_UNKNOWN', sc.stage);
        }
      }
    }
  }));

test('1.05-N/1.06-N/1.08-N/1.09-N: Host enforces truthful duplicate receipts, rejects queue-control cancel on uncertain items, and avoids turn-B side effects on late confirmation', () =>
  withPeerCollabFlag(true, async () => {
    const sid = 'host-pr1-r4-receipts';
    const h = await createHostHarness(sid);
    const live = await startActiveTurn(h, sid);
    const coord = h.coordinator();
    await coord.ensureQueueRestored(sid);
    let steerCalls = 0;
    let capturedUuid;
    live.steer = async (_msg, opts) => {
      steerCalls += 1;
      capturedUuid = opts?.messageUuid;
      throw new Error('delivery uncertain');
    };
    const disp = createHostDispatcher(sid, live, coord, {
      enqueue: (id, item, own) => h.queue.enqueueOrca(id, item, own, () => {}),
    });

    const first = await disp.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: sid,
      rawContent: 'uncertain-cancel-check',
      source: 'worker',
      workerId: 'a',
      senderLabel: 'Developer',
      delivery: 'steer',
      peerDelivery: true,
      reportClientId: 'host-unk-cancel',
      meta: { source: 'host-pr1-test', context: 'cancel' },
    });
    assert.equal(first.ok, false);
    if (!first.ok) assert.equal(first.steerFallbackReason, 'STEER_UNCERTAIN');

    const control = createSessionQueueControlService({
      getSnapshot: async (id) => ({
        pendingQueue: [...coord.getQueueControlSnapshot(id).pendingQueue],
        consumingClientIds: [],
      }),
      replaceQueuedMessage: (id, cid, next) => coord.replaceQueuedMessage(id, cid, next),
      removeQueuedMessage: (id, cid) => {
        coord.remove(id, cid);
        return !coord.hasPendingQueueItem(id, cid);
      },
      steerQueuedMessage: async () => ({ kind: 'gone' }),
      moveQueuedMessage: () => null,
      holdQueuedMessage: () => {},
      releaseQueueHold: () => {},
    });
    const cancelled = await control.cancel({
      sessionId: sid,
      queuedMessageId: 'host-unk-cancel',
      authorize: () => ({ ok: true }),
    });
    assert.equal(cancelled.ok, false);
    if (!cancelled.ok) assert.equal(cancelled.errorCode, 'MESSAGE_CONSUMING');

    const resent = await disp.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: sid,
      rawContent: 'uncertain-cancel-check',
      source: 'worker',
      workerId: 'a',
      senderLabel: 'Developer',
      delivery: 'queue',
      peerDelivery: true,
      reportClientId: 'host-unk-cancel',
      meta: { source: 'host-pr1-test', context: 'cancel-resend' },
    });
    assert.equal(resent.ok, false);
    if (!resent.ok) {
      assert.equal(resent.steerFallbackReason, 'STEER_UNCERTAIN');
      assert.equal(resent.dispatchOutcome.code, 'DELIVERY_UNKNOWN');
    }

    const turnGen = live.getTurnGeneration();
    coord.enqueue(sid, makeItem('host-turn-b', 'turn-b-body'));
    live.emit({ type: 'done' });
    await settleUntil(() => coord.getActiveInputClientId(sid) === 'host-turn-b', 'r4:turn-b-active');
    assert.equal(coord.getActiveInputClientId(sid), 'host-turn-b');

    const effectsOnTurnB = [];
    coord.deps.createUserMessage = createUserMessageDurableWrite({
      autoResumeBookkeeping: { registerPendingOutcome: () => {}, releasePendingOutcome: () => {} },
      silentStopAutoResumeGuard: { noteUserSend: () => effectsOnTurnB.push('silentStop.noteUserSend') },
      interruptedTurnAutoResumeGuard: {
        noteUserSend: () => effectsOnTurnB.push('interrupted.noteUserSend'),
        noteAutomaticTurn: () => effectsOnTurnB.push('interrupted.noteAutomaticTurn'),
      },
      usageLimitAutoResume: { noteUserAction: () => effectsOnTurnB.push('usageLimit.noteUserAction') },
      startFallbackTurn: () => effectsOnTurnB.push('startFallbackTurn'),
      getProviderGroupService: () => null,
      enqueueDurableWrite: async (_k, fn) => fn(null),
      getLastAssistantTranscriptUuid: () => 'turn-b-assistant-uuid',
      getSessionDbAgentKind: () => null,
      createDbMessage: async (id, row) => {
        await unitDatabase.exec(
          `INSERT OR IGNORE INTO messages (id, session_id, client_id, role, content, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [randomUUID(), id, row.clientId, row.role ?? 'user', typeof row.content === 'string' ? row.content : '', Date.now()],
        );
        return { id: 'reconciled-host' };
      },
    });
    const ack = await coord.reconcileUncertainPeerSteer(sid, {
      clientId: 'host-unk-cancel',
      sessionInstanceId: live.instanceId,
      turnGeneration: turnGen,
      messageUuid: capturedUuid,
      outcome: 'confirmed',
    });
    assert.deepEqual(ack, { applied: true, clientId: 'host-unk-cancel', status: 'confirmed' });
    assert.deepEqual(effectsOnTurnB, []);
    assert.equal(coord.getActiveInputClientId(sid), 'host-turn-b');
    assert.deepEqual(await readInputDeliveryReceipts(sid, ['host-unk-cancel']), [{ clientId: 'host-unk-cancel', state: 'accepted' }]);
    assert.equal(steerCalls, 1);

    const dupAfterConfirm = await disp.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: sid,
      rawContent: 'uncertain-cancel-check',
      source: 'worker',
      workerId: 'a',
      senderLabel: 'Developer',
      delivery: 'queue',
      peerDelivery: true,
      reportClientId: 'host-unk-cancel',
      meta: { source: 'host-pr1-test', context: 'dup-after-confirm' },
    });
    assert.equal(dupAfterConfirm.ok, true);
    if (dupAfterConfirm.ok) {
      assert.equal(dupAfterConfirm.mode, 'dispatched');
      assert.equal(dupAfterConfirm.dispatchOutcome.kind, 'session-dispatch');
    }
    assert.equal(coord.hasPendingQueueItem(sid, 'host-unk-cancel'), false);
  }));

test('1.10-N: Host preserves full batch order and visible queue-head recovery on temporary receipt read failure during dequeue', () =>
  withPeerCollabFlag(true, async () => {
    const scenarios = [
      { name: 'single', ids: ['m1'], failId: 'm1', preAccepted: [] },
      { name: 'two-first', ids: ['m1', 'm2'], failId: 'm1', preAccepted: [] },
      { name: 'three-middle', ids: ['m1', 'm2', 'm3'], failId: 'm2', preAccepted: [] },
      { name: 'three-accepted-then-read-error', ids: ['m1', 'm2', 'm3'], failId: 'm2', preAccepted: ['m1'] },
    ];
    for (const sc of scenarios) {
      const sid = `host-pr1-drain-readerr-${sc.name}`;
      const h = await createHostHarness(sid);
      const live = await startActiveTurn(h, sid);
      const coord = h.coordinator();
      await coord.ensureQueueRestored(sid);

      for (const id of sc.ids) {
        await h.queue.enqueueOrca(sid, makePeerItem(id, `body-${id}`), () => {}, () => {});
      }
      coord.enqueue(sid, makeItem('user-after', 'body-user-after'));
      await awaitAgentInputQueueSnapshotPersistence(sid);

      for (const preId of sc.preAccepted) {
        await unitDatabase.exec(
          `INSERT INTO messages (id, session_id, client_id, role, content, created_at)
           VALUES (?, ?, ?, 'user', ?, ?)`,
          [randomUUID(), sid, preId, `body-${preId}`, Date.now()],
        );
      }

      const expectedQueueOrder = [...sc.ids, 'user-after'];
      const origRead = coord.deps.readPersistedInputReceipts;
      let failedCalls = 0;
      let totalReadCalls = 0;
      coord.deps.readPersistedInputReceipts = async (session, keys) => {
        totalReadCalls += 1;
        if (keys.includes(sc.failId) && failedCalls === 0) {
          failedCalls += 1;
          throw new Error('SQLITE_BUSY: transient read error on dequeue');
        }
        return origRead(session, keys);
      };

      live.emit({ type: 'done' });
      await settleUntil(
        () => coord.getProjection(sid).recovery?.kind === 'queue-head',
        `${sc.name}:read-error-recovery`,
      );
      await awaitAgentInputQueueSnapshotPersistence(sid);

      const midProj = coord.getProjection(sid);
      const midSnap = (await loadAgentInputQueueSnapshotState(sid)).items.map((item) => item.clientId);
      assert.equal(failedCalls, 1, sc.name);
      assert.deepEqual(live.sent.slice(1), [], sc.name);
      assert.deepEqual(midProj.pendingQueue.map((item) => item.clientId), expectedQueueOrder, sc.name);
      assert.deepEqual(midSnap, expectedQueueOrder, sc.name);
      assert.equal(midProj.error, 'Peer delivery receipt check unavailable', sc.name);
      assert.deepEqual(midProj.recovery, { kind: 'queue-head', clientId: sc.ids[0] }, sc.name);

      const callsBeforeExtraDone = totalReadCalls;
      live.emit({ type: 'done' });
      await flushAsync(24);
      assert.equal(totalReadCalls, callsBeforeExtraDone, sc.name);
      assert.deepEqual(live.sent.slice(1), [], sc.name);

      coord.deps.readPersistedInputReceipts = origRead;
      await h.queue.retryLastError(sid);
      await settleUntil(() => live.sent.length === 2, `${sc.name}:peer-batch-sent`);
      live.emit({ type: 'done' });
      await settleUntil(() => live.sent.length === 3, `${sc.name}:user-after-sent`);
      live.emit({ type: 'done' });
      await settleUntil(
        () => !coord.getProjection(sid).turnInProgress && coord.getProjection(sid).pendingQueue.length === 0,
        `${sc.name}:drained`,
      );
      await awaitAgentInputQueueSnapshotPersistence(sid);

      const deliveredTurns = live.sent.slice(1).map(String);
      const expectedPeerIds = sc.ids.filter((id) => !sc.preAccepted.includes(id));
      assert.equal(deliveredTurns.length, 2, sc.name);
      const peerTurn = deliveredTurns[0];
      let prevIdx = -1;
      for (const id of expectedPeerIds) {
        const occurrences = peerTurn.split(`body-${id}`).length - 1;
        assert.equal(occurrences, 1, `${sc.name}:${id}`);
        const idx = peerTurn.indexOf(`body-${id}`);
        assert.ok(idx > prevIdx, `${sc.name}:order:${id}`);
        prevIdx = idx;
      }
      for (const preId of sc.preAccepted) {
        assert.equal(peerTurn.includes(`body-${preId}`), false, `${sc.name}:dedup:${preId}`);
      }
      assert.equal(deliveredTurns[1], 'body-user-after', sc.name);

      const finalProj = coord.getProjection(sid);
      assert.equal(finalProj.error, null, sc.name);
      assert.equal(finalProj.recovery, null, sc.name);
      assert.deepEqual(finalProj.pendingQueue, [], sc.name);
      assert.deepEqual((await loadAgentInputQueueSnapshotState(sid)).items, [], sc.name);
      const receipts = await readInputDeliveryReceipts(sid, sc.ids);
      assert.deepEqual(receipts.map((entry) => entry.state), sc.ids.map(() => 'accepted'), sc.name);
    }
  }));

test('1.08-N: Host unifies batch recovery (preparing/unconfirmed), cold-start retry and read-failure, removed/cleared/rewound/read-error checks, and legacy getPersistedInputClientIds isolation', () =>
  withPeerCollabFlag(true, async () => {
    const batchScenarios = [
      { name: 'no-write', phase: 'preparing', persistedCount: 0, expectDuplicateNotice: false, expectUncertainPause: false },
      { name: 'partial-write', phase: 'preparing', persistedCount: 1, expectDuplicateNotice: false, expectUncertainPause: false },
      { name: 'all-rows-unconfirmed', phase: 'unconfirmed', persistedCount: 2, expectDuplicateNotice: true, expectUncertainPause: true },
    ];
    for (const sc of batchScenarios) {
      const sid = `host-pr1-batch-${sc.name}`;
      await insertSessionRow(sid);
      const ids = [`b1-${sc.name}`, `b2-${sc.name}`];
      const now = Date.now();
      await saveAgentInputQueueSnapshot(
        sid,
        ids.map((id, index) => ({
          ...makePeerItem(id, `batch-body-${index}-${sc.name}`),
          orcaBatchDispatch: sc.phase,
          hostAcceptedAtMs: now,
        })),
        false,
        false,
      );
      for (let i = 0; i < sc.persistedCount; i += 1) {
        await unitDatabase.exec(
          `INSERT INTO messages (id, session_id, client_id, role, content, created_at)
           VALUES (?, ?, ?, 'user', ?, ?)`,
          [randomUUID(), sid, ids[i], `batch-body-${i}-${sc.name}`, now],
        );
      }

      if (sc.persistedCount > 0) {
        const hFail = await createHostHarness(sid);
        const cFail = hFail.coordinator();
        const origLoad = cFail.deps.loadQueueSnapshot;
        let loadFailed = 0;
        cFail.deps.loadQueueSnapshot = async () => {
          loadFailed += 1;
          throw new Error('SQLITE_BUSY: snapshot load failed on cold start');
        };
        const dispFail = createHostDispatcher(sid, null, cFail);
        assert.equal(await cFail.checkPeerDeliveryReceipt(sid, ids[0]), 'read-error', `${sc.name}:cold-fail-check`);
        const failRetry = await dispFail.dispatchOrEnqueueOrcaInterAgentMessage({
          targetSessionId: sid,
          rawContent: `batch-body-0-${sc.name}`,
          source: 'worker',
          workerId: 'a',
          senderLabel: 'Developer',
          delivery: 'queue',
          peerDelivery: true,
          reportClientId: ids[0],
          meta: { source: 'host-pr1-test', context: 'cold-load-fail' },
        });
        assert.equal(failRetry.ok, false, `${sc.name}:cold-fail-retry`);
        assert.ok(loadFailed >= 1, `${sc.name}:cold-load-called`);
        assert.equal(cFail.isQueueRestored(sid), false, `${sc.name}:not-marked-restored`);

        cFail.deps.loadQueueSnapshot = origLoad;
        const recoveredRetry = await dispFail.dispatchOrEnqueueOrcaInterAgentMessage({
          targetSessionId: sid,
          rawContent: `batch-body-0-${sc.name}`,
          source: 'worker',
          workerId: 'a',
          senderLabel: 'Developer',
          delivery: 'queue',
          peerDelivery: true,
          reportClientId: ids[0],
          meta: { source: 'host-pr1-test', context: 'cold-load-recovered' },
        });
        assert.equal(recoveredRetry.ok, true, `${sc.name}:cold-recovered-ok`);
        if (recoveredRetry.ok) assert.equal(recoveredRetry.mode, 'queued', `${sc.name}:cold-recovered-mode`);
        assert.equal(cFail.isQueueRestored(sid), true, `${sc.name}:cold-recovered-restored`);
        assert.equal(hFail.maker.getSession(sid), null, `${sc.name}:cold-recovered-no-auto-send`);
      }

      const h = await createHostHarness(sid);
      const coord = h.coordinator();
      const disp = createHostDispatcher(sid, null, coord);
      assert.equal(coord.isQueueRestored(sid), false, `${sc.name}:starts-cold`);

      const coldRetry = await disp.dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: sid,
        rawContent: `batch-body-0-${sc.name}`,
        source: 'worker',
        workerId: 'a',
        senderLabel: 'Developer',
        delivery: 'queue',
        peerDelivery: true,
        reportClientId: ids[0],
        meta: { source: 'host-pr1-test', context: 'cold-retry' },
      });
      assert.equal(coldRetry.ok, true, `${sc.name}:cold-retry-ok`);
      if (coldRetry.ok) assert.equal(coldRetry.mode, 'queued', `${sc.name}:cold-retry-queued`);
      assert.equal(coord.isQueueRestored(sid), true, `${sc.name}:cold-retry-restored`);
      assert.equal(await coord.checkPeerDeliveryReceipt(sid, ids[0]), 'absent', `${sc.name}:provisional-not-accepted`);
      assert.deepEqual(
        (await readInputDeliveryReceipts(sid, ids)).map((entry) => entry.state),
        ['pending', 'pending'],
        `${sc.name}:receipts-pending`,
      );
      assert.deepEqual(
        coord.getQueueControlSnapshot(sid).pendingQueue.map((item) => item.clientId),
        ids,
        `${sc.name}:no-dup-in-queue`,
      );
      assert.equal(coord.isQueuePaused(sid), true, `${sc.name}:paused-before-resume`);
      assert.equal(coord.isPausedForUncertainDelivery(sid), sc.expectUncertainPause, `${sc.name}:uncertain-pause`);
      assert.equal(h.maker.getSession(sid), null, `${sc.name}:no-engine-handoff-before-resume`);

      coord.onTurnEvent(sid, 'done');
      await flushAsync(24);
      assert.equal(h.maker.getSession(sid), null, `${sc.name}:no-auto-resend-on-done`);

      coord.resume(sid);
      await settleUntil(() => (h.maker.getSession(sid)?.sent.length ?? 0) === 1, `${sc.name}:engine-created-on-resume`);
      await awaitAgentInputQueueSnapshotPersistence(sid);

      const live = h.maker.getSession(sid);
      assert.ok(live, `${sc.name}:engine-created-on-resume`);
      const sent = live.sent.map(String);
      assert.equal(sent.length, 1, `${sc.name}:single-batch-handoff`);
      assert.equal(sent[0].includes(`batch-body-0-${sc.name}`), true, `${sc.name}:member0-sent`);
      assert.equal(sent[0].includes(`batch-body-1-${sc.name}`), true, `${sc.name}:member1-sent`);
      assert.equal(
        /possible duplicate|already have been delivered|may have/i.test(sent[0]),
        sc.expectDuplicateNotice,
        `${sc.name}:duplicate-notice`,
      );
      assert.deepEqual(coord.getQueueControlSnapshot(sid).pendingQueue, [], `${sc.name}:queue-empty-after-resume`);
      assert.deepEqual(
        (await readInputDeliveryReceipts(sid, ids)).map((entry) => entry.state),
        ['accepted', 'accepted'],
        `${sc.name}:receipts-accepted-after-resume`,
      );
      assert.equal(await coord.checkPeerDeliveryReceipt(sid, ids[0]), 'accepted', `${sc.name}:check-accepted-after-resume`);

      const retryAfterConfirm = await disp.dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: sid,
        rawContent: `batch-body-0-${sc.name}`,
        source: 'worker',
        workerId: 'a',
        senderLabel: 'Developer',
        delivery: 'queue',
        peerDelivery: true,
        reportClientId: ids[0],
        meta: { source: 'host-pr1-test', context: 'after-confirm' },
      });
      assert.equal(retryAfterConfirm.ok, true, `${sc.name}:after-confirm-ok`);
      if (retryAfterConfirm.ok) assert.equal(retryAfterConfirm.mode, 'dispatched', `${sc.name}:after-confirm-dispatched`);
      assert.equal(live.sent.length, 1, `${sc.name}:no-extra-handoff-after-confirm`);
    }

    for (const reason of ['tombstone', 'rewind', 'cleared']) {
      const sid = `host-pr1-batch-removed-${reason}`;
      await insertSessionRow(sid);
      const ids = [`rm-a-${reason}`, `rm-b-${reason}`];
      const now = Date.now();
      await saveAgentInputQueueSnapshot(
        sid,
        ids.map((id, index) => ({
          ...makePeerItem(id, `rm-body-${index}-${reason}`),
          orcaBatchDispatch: 'preparing',
          hostAcceptedAtMs: now + 5000,
        })),
        false,
        false,
      );
      if (reason === 'tombstone') {
        await unitDatabase.exec(
          `INSERT INTO messages (id, session_id, client_id, role, content, created_at)
           VALUES (?, ?, ?, 'message_tombstone', '{}', ?)`,
          [randomUUID(), sid, ids[0], now],
        );
      } else if (reason === 'rewind') {
        await unitDatabase.exec(
          `INSERT INTO messages (id, session_id, client_id, role, content, created_at, rewind_at)
           VALUES (?, ?, ?, 'user', 'rm-body-0', ?, ?)`,
          [randomUUID(), sid, ids[0], now, now + 10],
        );
      } else {
        await unitDatabase.exec(
          `INSERT INTO messages (id, session_id, client_id, role, content, created_at)
           VALUES (?, ?, ?, 'user', 'rm-body-0', ?)`,
          [randomUUID(), sid, ids[0], now],
        );
        await unitDatabase.exec(`UPDATE sessions SET cleared_at = ? WHERE id = ?`, [now + 100, sid]);
      }

      const h = await createHostHarness(sid);
      const coord = h.coordinator();
      const disp = createHostDispatcher(sid, null, coord);
      assert.equal(await coord.checkPeerDeliveryReceipt(sid, ids[0]), 'removed', `removed:${reason}:check`);
      const retryRemoved = await disp.dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: sid,
        rawContent: `rm-body-0-${reason}`,
        source: 'worker',
        workerId: 'a',
        senderLabel: 'Developer',
        delivery: 'queue',
        peerDelivery: true,
        reportClientId: ids[0],
        meta: { source: 'host-pr1-test', context: `removed-${reason}` },
      });
      assert.equal(retryRemoved.ok, false, `removed:${reason}:retry-blocked`);

      coord.resume(sid);
      await settleUntil(() => (h.maker.getSession(sid)?.sent.length ?? 0) === 1, `removed:${reason}:sent`);
      await awaitAgentInputQueueSnapshotPersistence(sid);
      const sent = (h.maker.getSession(sid)?.sent ?? []).map(String);
      assert.equal(sent.length, 1, `removed:${reason}:only-second-sent`);
      assert.equal(sent[0].includes(`rm-body-0-${reason}`), false, `removed:${reason}:first-discarded`);
      assert.equal(sent[0].includes(`rm-body-1-${reason}`), true, `removed:${reason}:second-delivered`);
    }

    const errSid = 'host-pr1-batch-unconfirmed-readerr';
    await insertSessionRow(errSid);
    const errIds = ['err-u1', 'err-u2'];
    const errNow = Date.now();
    await saveAgentInputQueueSnapshot(
      errSid,
      errIds.map((id, index) => ({
        ...makePeerItem(id, `err-unconfirmed-${index}`),
        orcaBatchDispatch: 'unconfirmed',
        hostAcceptedAtMs: errNow,
      })),
      false,
      false,
    );
    for (const id of errIds) {
      await unitDatabase.exec(
        `INSERT INTO messages (id, session_id, client_id, role, content, created_at)
         VALUES (?, ?, ?, 'user', ?, ?)`,
        [randomUUID(), errSid, id, id, errNow],
      );
    }
    const hErr = await createHostHarness(errSid);
    const cErr = hErr.coordinator();
    await cErr.ensureQueueRestored(errSid);
    const origErrRead = cErr.deps.readPersistedInputReceipts;
    let errThrown = 0;
    cErr.deps.readPersistedInputReceipts = async () => {
      errThrown += 1;
      throw new Error('SQLITE_BUSY: provisional receipt read error');
    };
    assert.equal(await cErr.checkPeerDeliveryReceipt(errSid, errIds[0]), 'read-error');
    cErr.resume(errSid);
    await settleUntil(() => cErr.getProjection(errSid).recovery?.kind === 'queue-head', 'read-error:recovery');
    await awaitAgentInputQueueSnapshotPersistence(errSid);
    assert.ok(errThrown >= 2);
    assert.equal(hErr.maker.getSession(errSid), null);
    assert.equal(cErr.getProjection(errSid).error, 'Peer delivery receipt check unavailable');
    assert.deepEqual(cErr.getProjection(errSid).recovery, { kind: 'queue-head', clientId: errIds[0] });
    assert.deepEqual(
      (await loadAgentInputQueueSnapshotState(errSid)).items.map((item) => `${item.clientId}:${item.orcaBatchDispatch}`),
      ['err-u1:unconfirmed', 'err-u2:unconfirmed'],
    );
    cErr.deps.readPersistedInputReceipts = origErrRead;
    await hErr.queue.retryLastError(errSid);
    await settleUntil(() => (hErr.maker.getSession(errSid)?.sent.length ?? 0) === 1, 'read-error:retried-sent');
    const errSent = (hErr.maker.getSession(errSid)?.sent ?? []).map(String);
    assert.equal(errSent.length, 1);
    assert.equal(errSent[0].includes('err-unconfirmed-0'), true);
    assert.equal(errSent[0].includes('err-unconfirmed-1'), true);
    assert.equal(/possible duplicate|already have been delivered|may have/i.test(errSent[0]), true);

    const legacySid = 'host-pr1-legacy-batch-cleared-off';
    await insertSessionRow(legacySid);
    const legacyNow = Date.now();
    await unitDatabase.exec(
      `INSERT INTO messages (id, session_id, client_id, role, content, created_at)
       VALUES (?, ?, 'legacy-batch-1', 'user', 'legacy', ?)`,
      [randomUUID(), legacySid, legacyNow],
    );
    await unitDatabase.exec(`UPDATE sessions SET cleared_at = ? WHERE id = ?`, [legacyNow + 100, legacySid]);
    const legacyPersisted = await getPersistedInputClientIds(legacySid, ['legacy-batch-1'], new Set(['legacy-batch-1']));
    assert.equal(legacyPersisted.has('legacy-batch-1'), false);
    const peerReceiptCleared = await readPersistedInputReceiptStates(legacySid, ['legacy-batch-1']);
    assert.equal(peerReceiptCleared.get('legacy-batch-1'), 'removed');

    const liveCrashSid = 'host-pr1-real-enqueueorca-unconfirmed';
    const hLive1 = await createHostHarness(liveCrashSid);
    const live1 = await startActiveTurn(hLive1, liveCrashSid);
    const cLive1 = hLive1.coordinator();
    await cLive1.ensureQueueRestored(liveCrashSid);
    await hLive1.queue.enqueueOrca(liveCrashSid, makePeerItem('real-u1', 'real-batch-one'), () => {}, () => {});
    await hLive1.queue.enqueueOrca(liveCrashSid, makePeerItem('real-u2', 'real-batch-two'), () => {}, () => {});
    let live1Entered = 0;
    let live1Accepted = 0;
    let releaseCrashedSend;
    const crashedSendGate = new Promise((resolve) => { releaseCrashedSend = resolve; });
    live1.send = async (_m, opts) => {
      live1Entered += 1;
      await opts?.onAccepted?.();
      live1Accepted += 1;
      await crashedSendGate;
      throw new Error('simulated process crash');
    };
    live1.emit({ type: 'done' });
    await settleUntil(() => live1Accepted === 1, 'live-crash:accepted');
    await awaitAgentInputQueueSnapshotPersistence(liveCrashSid);
    assert.equal(live1Entered, 1);
    assert.deepEqual(
      (await loadAgentInputQueueSnapshotState(liveCrashSid)).items.map((item) => `${item.clientId}:${item.orcaBatchDispatch ?? '-'}`),
      ['real-u1:unconfirmed', 'real-u2:unconfirmed'],
    );
    cLive1.deps.persistQueueSnapshot = async () => {};
    cLive1.deps.awaitQueuePersistence = async () => {};
    releaseCrashedSend();
    await flushAsync(20);
    assert.deepEqual(
      (await loadAgentInputQueueSnapshotState(liveCrashSid)).items.map((item) => `${item.clientId}:${item.orcaBatchDispatch ?? '-'}`),
      ['real-u1:unconfirmed', 'real-u2:unconfirmed'],
    );

    const hLive2 = await createHostHarness(liveCrashSid);
    const cLive2 = hLive2.coordinator();
    const dLive2 = createHostDispatcher(liveCrashSid, null, cLive2);
    assert.equal(cLive2.isQueueRestored(liveCrashSid), false);
    const coldLiveRetry = await dLive2.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: liveCrashSid,
      rawContent: 'real-batch-one',
      source: 'worker',
      workerId: 'a',
      senderLabel: 'Developer',
      delivery: 'queue',
      peerDelivery: true,
      reportClientId: 'real-u1',
      meta: { source: 'host-pr1-test', context: 'real-enqueueorca-cold-retry' },
    });
    assert.equal(coldLiveRetry.ok, true);
    if (coldLiveRetry.ok) assert.equal(coldLiveRetry.mode, 'queued');
    assert.equal(cLive2.isQueueRestored(liveCrashSid), true);
    assert.equal(cLive2.isQueuePaused(liveCrashSid), true);
    assert.equal(cLive2.isPausedForUncertainDelivery(liveCrashSid), true);
    assert.equal(await cLive2.checkPeerDeliveryReceipt(liveCrashSid, 'real-u1'), 'absent');
    assert.equal(hLive2.maker.getSession(liveCrashSid), null);

    cLive2.resume(liveCrashSid);
    await settleUntil(() => (hLive2.maker.getSession(liveCrashSid)?.sent.length ?? 0) === 1, 'live-crash:resumed-sent');
    await awaitAgentInputQueueSnapshotPersistence(liveCrashSid);
    const live2Sent = (hLive2.maker.getSession(liveCrashSid)?.sent ?? []).map(String);
    assert.equal(live2Sent.length, 1);
    assert.equal(live2Sent[0].includes('real-batch-one'), true);
    assert.equal(live2Sent[0].includes('real-batch-two'), true);
    assert.equal(/possible duplicate|already have been delivered|may have/i.test(live2Sent[0]), true);
    assert.equal(await cLive2.checkPeerDeliveryReceipt(liveCrashSid, 'real-u1'), 'accepted');
  }));

test('1.08-N-crash: Host persists in-flight peer steer correlation before engine handoff and reconciles after restart', async () => {
  await withPeerCollabFlag(true, async () => {
    const sid = 'host-pr1-108-inflight-crash';
    const h1 = await createHostHarness(sid);
    const live1 = await startActiveTurn(h1, sid);
    const coord1 = h1.coordinator();
    await coord1.ensureQueueRestored(sid);
    const initialGen = live1.getTurnGeneration();

    let releaseSteer;
    const steerGate = new Promise((resolve) => { releaseSteer = resolve; });
    let steerEntered;
    const steerEnteredPromise = new Promise((resolve) => { steerEntered = resolve; });
    let capturedUuid;
    let snapshotAtEntry;
    let steerCalls = 0;

    live1.steer = async (_payload, opts) => {
      steerCalls += 1;
      capturedUuid = opts?.messageUuid;
      snapshotAtEntry = await loadAgentInputQueueSnapshotState(sid);
      steerEntered();
      await steerGate;
    };

    const steerPromise = coord1.steerControlInputWithOutcome(
      sid,
      { item: makePeerItem('h-peer-inflight-crash', 'host peer steer before crash') },
      { session: live1, turnGeneration: initialGen },
    );
    await steerEnteredPromise;
    assert.ok(capturedUuid);
    assert.equal(snapshotAtEntry.items.length, 1);
    assert.equal(snapshotAtEntry.items[0].clientId, 'h-peer-inflight-crash');
    assert.deepEqual(snapshotAtEntry.items[0].orcaPeerDelivery, {
      peerRole: 'peer',
      steerState: 'uncertain',
      steerMessageUuid: capturedUuid,
      steerSessionInstanceId: live1.instanceId,
      steerTurnGeneration: initialGen,
    });

    coord1.deps.persistQueueSnapshot = async () => {};
    coord1.deps.awaitQueuePersistence = async () => {};

    const h2 = await createHostHarness(sid);
    const coord2 = h2.coordinator();
    await coord2.ensureQueueRestored(sid);
    assert.equal(coord2.hasUncertainPeerSteerItem(sid, 'h-peer-inflight-crash'), true);
    assert.equal(coord2.isQueuePaused(sid), false);

    coord2.enqueue(sid, makeItem('h-after-crash', 'normal work after host crash'));
    await settleUntil(() => (h2.maker.getSession(sid)?.sent.length ?? 0) === 1, 'host-inflight-crash:normal-turn');
    assert.deepEqual(h2.maker.getSession(sid).sent, ['normal work after host crash']);
    assert.equal(steerCalls, 1);

    assert.deepEqual(await coord2.reconcileUncertainPeerSteer(sid, {
      clientId: 'h-peer-inflight-crash',
      messageUuid: 'wrong-uuid',
      sessionInstanceId: live1.instanceId,
      turnGeneration: initialGen,
      outcome: 'confirmed',
    }), { applied: false, reason: 'uuid-mismatch' });
    assert.deepEqual(await coord2.reconcileUncertainPeerSteer(sid, {
      clientId: 'h-peer-inflight-crash',
      messageUuid: capturedUuid,
      sessionInstanceId: 'other-instance',
      turnGeneration: initialGen,
      outcome: 'confirmed',
    }), { applied: false, reason: 'instance-mismatch' });
    assert.deepEqual(await coord2.reconcileUncertainPeerSteer(sid, {
      clientId: 'h-peer-inflight-crash',
      messageUuid: capturedUuid,
      sessionInstanceId: live1.instanceId,
      turnGeneration: initialGen + 1,
      outcome: 'confirmed',
    }), { applied: false, reason: 'turn-mismatch' });
    assert.deepEqual(await coord2.reconcileUncertainPeerSteer(sid, {
      clientId: 'h-peer-inflight-crash',
      messageUuid: capturedUuid,
      sessionInstanceId: live1.instanceId,
      turnGeneration: initialGen,
      outcome: 'confirmed',
    }), { applied: true, clientId: 'h-peer-inflight-crash', status: 'confirmed' });
    assert.equal(coord2.hasUncertainPeerSteerItem(sid, 'h-peer-inflight-crash'), false);
    assert.deepEqual(await readInputDeliveryReceipts(sid, ['h-peer-inflight-crash']), [
      { clientId: 'h-peer-inflight-crash', state: 'accepted' },
    ]);

    releaseSteer();
    await steerPromise;
  });
});

test('1.08-N-stop-crash: Host preserves in-flight direct and queued peer steers across stop and exit before ack without regressing legacy stop', async () => {
  await withPeerCollabFlag(true, async () => {
    const sid = 'host-pr1-108-stop-direct';
    const h1 = await createHostHarness(sid);
    const live1 = await startActiveTurn(h1, sid);
    const coord1 = h1.coordinator();
    await coord1.ensureQueueRestored(sid);
    const initialGen = live1.getTurnGeneration();

    coord1.enqueue(sid, makeItem('h-normal-drop', 'normal queued item dropped by stop'));
    await awaitAgentInputQueueSnapshotPersistence(sid);

    let releaseSteer;
    const steerGate = new Promise((resolve) => { releaseSteer = resolve; });
    let steerEntered;
    const steerEnteredPromise = new Promise((resolve) => { steerEntered = resolve; });
    let capturedUuid;
    let steerCalls = 0;

    live1.steer = async (_payload, opts) => {
      steerCalls += 1;
      capturedUuid = opts?.messageUuid;
      steerEntered();
      await steerGate;
    };

    const peerItem = makePeerItem('h-peer-stop-direct', 'host direct peer steer stopped before ack');
    const steerPromise = coord1.steerControlInputWithOutcome(
      sid,
      { item: peerItem },
      { session: live1, turnGeneration: initialGen },
    );
    await steerEnteredPromise;
    assert.ok(capturedUuid);

    coord1.stop(sid, { keepQueue: false });
    await awaitAgentInputQueueSnapshotPersistence(sid);

    const snapshotAfterStop = await loadAgentInputQueueSnapshotState(sid);
    assert.deepEqual(snapshotAfterStop.items.map((item) => item.clientId), ['h-peer-stop-direct']);
    assert.deepEqual(snapshotAfterStop.items[0].origin, peerItem.origin);
    assert.deepEqual(snapshotAfterStop.items[0].orcaPeerDelivery, {
      peerRole: 'peer',
      steerState: 'uncertain',
      steerMessageUuid: capturedUuid,
      steerSessionInstanceId: live1.instanceId,
      steerTurnGeneration: initialGen,
    });

    coord1.deps.persistQueueSnapshot = async () => {};
    coord1.deps.awaitQueuePersistence = async () => {};

    const h2 = await createHostHarness(sid);
    const coord2 = h2.coordinator();
    await coord2.ensureQueueRestored(sid);
    assert.equal(coord2.hasUncertainPeerSteerItem(sid, 'h-peer-stop-direct'), true);
    assert.equal(coord2.isQueuePaused(sid), false);
    assert.equal(steerCalls, 1);

    coord2.enqueue(sid, makeItem('h-after-stop-normal', 'normal work after host stop crash'));
    await settleUntil(() => (h2.maker.getSession(sid)?.sent.length ?? 0) === 1, 'host-stop-direct:normal-turn');
    assert.deepEqual(h2.maker.getSession(sid).sent, ['normal work after host stop crash']);
    assert.equal(steerCalls, 1);

    assert.deepEqual(await coord2.reconcileUncertainPeerSteer(sid, {
      clientId: 'h-peer-stop-direct',
      messageUuid: capturedUuid,
      sessionInstanceId: live1.instanceId,
      turnGeneration: initialGen,
      outcome: 'confirmed',
    }), { applied: true, clientId: 'h-peer-stop-direct', status: 'confirmed' });
    assert.equal(coord2.hasUncertainPeerSteerItem(sid, 'h-peer-stop-direct'), false);
    assert.deepEqual(await readInputDeliveryReceipts(sid, ['h-peer-stop-direct']), [
      { clientId: 'h-peer-stop-direct', state: 'accepted' },
    ]);

    releaseSteer();
    await steerPromise;
  });

  await withPeerCollabFlag(true, async () => {
    const sid = 'host-pr1-108-stop-queued-keep';
    const h1 = await createHostHarness(sid);
    const live1 = await startActiveTurn(h1, sid);
    const coord1 = h1.coordinator();
    await coord1.ensureQueueRestored(sid);
    const initialGen = live1.getTurnGeneration();

    const queuedPeer = makePeerItem('h-peer-stop-queued', 'host queued peer steer stopped before ack');
    coord1.enqueue(sid, queuedPeer);
    coord1.enqueue(sid, makeItem('h-sibling-keep', 'host sibling kept paused'));
    await awaitAgentInputQueueSnapshotPersistence(sid);

    let releaseSteer;
    const steerGate = new Promise((resolve) => { releaseSteer = resolve; });
    let steerEntered;
    const steerEnteredPromise = new Promise((resolve) => { steerEntered = resolve; });
    let capturedUuid;
    let steerCalls = 0;

    live1.steer = async (_payload, opts) => {
      steerCalls += 1;
      capturedUuid = opts?.messageUuid;
      steerEntered();
      await steerGate;
    };

    const steerPromise = coord1.steerControlInputWithOutcome(
      sid,
      { queuedClientId: 'h-peer-stop-queued' },
      { session: live1, turnGeneration: initialGen },
    );
    await steerEnteredPromise;
    assert.ok(capturedUuid);

    coord1.stop(sid, { keepQueue: true, pauseQueue: true });
    await awaitAgentInputQueueSnapshotPersistence(sid);

    const snapshotAfterStop = await loadAgentInputQueueSnapshotState(sid);
    assert.deepEqual(snapshotAfterStop.items.map((item) => item.clientId), ['h-peer-stop-queued', 'h-sibling-keep']);
    assert.deepEqual(snapshotAfterStop.items[0].origin, queuedPeer.origin);
    assert.deepEqual(snapshotAfterStop.items[0].orcaPeerDelivery, {
      peerRole: 'peer',
      steerState: 'uncertain',
      steerMessageUuid: capturedUuid,
      steerSessionInstanceId: live1.instanceId,
      steerTurnGeneration: initialGen,
    });

    coord1.deps.persistQueueSnapshot = async () => {};
    coord1.deps.awaitQueuePersistence = async () => {};

    const h2 = await createHostHarness(sid);
    const coord2 = h2.coordinator();
    await coord2.ensureQueueRestored(sid);
    assert.equal(coord2.hasUncertainPeerSteerItem(sid, 'h-peer-stop-queued'), true);
    assert.equal(coord2.isQueuePaused(sid), true);
    coord2.resume(sid);
    await settleUntil(() => (h2.maker.getSession(sid)?.sent.length ?? 0) === 1, 'host-stop-queued:sibling-resumed');
    assert.deepEqual(h2.maker.getSession(sid).sent, ['host sibling kept paused']);
    assert.equal(steerCalls, 1);
    assert.equal(coord2.hasUncertainPeerSteerItem(sid, 'h-peer-stop-queued'), true);

    assert.deepEqual(await coord2.reconcileUncertainPeerSteer(sid, {
      clientId: 'h-peer-stop-queued',
      messageUuid: capturedUuid,
      sessionInstanceId: live1.instanceId,
      turnGeneration: initialGen,
      outcome: 'confirmed',
    }), { applied: true, clientId: 'h-peer-stop-queued', status: 'confirmed' });

    releaseSteer();
    await steerPromise;
  });

  await withPeerCollabFlag(false, async () => {
    const sid = 'host-pr1-108-stop-legacy-off';
    const h1 = await createHostHarness(sid);
    const live1 = await startActiveTurn(h1, sid);
    const coord1 = h1.coordinator();
    await coord1.ensureQueueRestored(sid);

    coord1.enqueue(sid, makeItem('h-legacy-drop', 'legacy queued dropped on stop'));
    await awaitAgentInputQueueSnapshotPersistence(sid);

    let releaseSteer;
    const steerGate = new Promise((resolve) => { releaseSteer = resolve; });
    let steerEntered;
    const steerEnteredPromise = new Promise((resolve) => { steerEntered = resolve; });
    live1.steer = async () => {
      steerEntered();
      await steerGate;
    };

    const userSteerPromise = coord1.steer(sid, makeItem('h-legacy-user-steer', 'legacy user steer'), {
      fallbackToTurn: false,
    });
    await steerEnteredPromise;

    coord1.stop(sid, { keepQueue: false });
    await awaitAgentInputQueueSnapshotPersistence(sid);
    const legacySnapshot = await loadAgentInputQueueSnapshotState(sid);
    assert.deepEqual(legacySnapshot.items, []);
    assert.equal(coord1.hasUncertainPeerSteerItem(sid), false);

    releaseSteer();
    await userSteerPromise;
  });
});

test('1.08-N: Host isolates normal marker-owned peer steer receipt-write failures and mid-persist stops across restart', async () => {
  for (const mode of ['direct', 'queued']) {
    await withPeerCollabFlag(true, async () => {
      const sid = `host-pr1-108-normal-persist-fail-${mode}`;
      const h1 = await createHostHarness(sid);
      const live1 = await startActiveTurn(h1, sid);
      const coord1 = h1.coordinator();
      await coord1.ensureQueueRestored(sid);

      let capturedUuid;
      live1.steer = async (_msg, opts) => {
        capturedUuid = opts?.messageUuid;
      };
      const origCreate = coord1.deps.createUserMessage;
      let failOnce = true;
      coord1.deps.createUserMessage = async (...args) => {
        if (failOnce) {
          failOnce = false;
          throw new Error('SQLITE_BUSY: host receipt write failed');
        }
        return origCreate(...args);
      };

      const cid = `h-normal-persist-fail-${mode}`;
      const expectedGen = live1.getTurnGeneration();
      if (mode === 'queued') {
        coord1.enqueue(sid, makePeerItem(cid, `host queued persist fail ${mode}`));
        await awaitAgentInputQueueSnapshotPersistence(sid);
      }

      const outcome = await coord1.steerControlInputWithOutcome(
        sid,
        mode === 'queued'
          ? { queuedClientId: cid }
          : { item: makePeerItem(cid, `host direct persist fail ${mode}`) },
        { session: live1, turnGeneration: expectedGen },
      );
      assert.deepEqual(outcome, { kind: 'steered' }, mode);
      await awaitAgentInputQueueSnapshotPersistence(sid);

      assert.equal(typeof capturedUuid, 'string', mode);
      assert.equal(coord1.hasUncertainPeerSteerItem(sid, cid), true, mode);
      assert.equal(coord1.hasPendingQueuedWork(sid), false, mode);
      const snap = await loadAgentInputQueueSnapshotState(sid);
      assert.equal(snap.items.length, 1, mode);
      assert.equal(snap.items[0]?.clientId, cid, mode);
      assert.deepEqual(snap.items[0]?.orcaPeerDelivery, {
        peerRole: 'peer',
        steerState: 'uncertain',
        steerMessageUuid: capturedUuid,
        steerSessionInstanceId: live1.instanceId,
        steerTurnGeneration: expectedGen,
      }, mode);

      const h2 = await createHostHarness(sid);
      const coord2 = h2.coordinator();
      await coord2.ensureQueueRestored(sid);
      assert.equal(coord2.hasUncertainPeerSteerItem(sid, cid), true, mode);
      coord2.enqueue(sid, makeItem(`h-after-fail-${mode}`, `host follow-up ${mode}`));
      coord2.resume(sid);
      await settleUntil(
        () => (h2.maker.getSession(sid)?.sent.length ?? 0) === 1,
        `1.08-N-normal-persist-fail:${mode}:follow-up-sent`,
      );
      await awaitAgentInputQueueSnapshotPersistence(sid);

      const live2 = h2.maker.getSession(sid);
      assert.ok(live2, mode);
      assert.equal(live2.sent.some((text) => String(text).includes(`host follow-up ${mode}`)), true, mode);
      assert.equal(live2.sent.some((text) => String(text).includes(`persist fail ${mode}`)), false, mode);

      await assert.rejects(
        () => coord2.enqueueDurably(sid, makePeerItem(cid, `host duplicate resend ${mode}`), () => true),
        /unknown|reconciliation/i,
        mode,
      );

      const reconciled = await coord2.reconcileUncertainPeerSteer(sid, {
        clientId: cid,
        messageUuid: capturedUuid,
        sessionInstanceId: live1.instanceId,
        turnGeneration: expectedGen,
        outcome: 'confirmed',
      });
      assert.deepEqual(reconciled, { applied: true, clientId: cid, status: 'confirmed' }, mode);
      assert.equal(coord2.hasUncertainPeerSteerItem(sid, cid), false, mode);
      assert.deepEqual((await loadAgentInputQueueSnapshotState(sid)).items, [], mode);
    });
  }

  await withPeerCollabFlag(true, async () => {
    const sid = 'host-pr1-108-mid-persist-stop';
    const h = await createHostHarness(sid);
    const live = await startActiveTurn(h, sid);
    const coord = h.coordinator();
    await coord.ensureQueueRestored(sid);

    let capturedUuid;
    live.steer = async (_msg, opts) => {
      capturedUuid = opts?.messageUuid;
    };
    let enteredPersist;
    const enteredPersistPromise = new Promise((resolve) => { enteredPersist = resolve; });
    let releasePersist;
    const persistGate = new Promise((resolve) => { releasePersist = resolve; });
    const origCreate = coord.deps.createUserMessage;
    coord.deps.createUserMessage = async (...args) => {
      enteredPersist();
      await persistGate;
      return origCreate(...args);
    };

    const cid = 'h-mid-persist-stop';
    const expectedGen = live.getTurnGeneration();
    const steerPromise = coord.steerControlInputWithOutcome(
      sid,
      { item: makePeerItem(cid, 'host mid persist stop') },
      { session: live, turnGeneration: expectedGen },
    );
    await enteredPersistPromise;
    coord.stop(sid, { keepQueue: false });
    await awaitAgentInputQueueSnapshotPersistence(sid);

    const snap = await loadAgentInputQueueSnapshotState(sid);
    assert.equal(snap.items.length, 1);
    assert.equal(snap.items[0]?.clientId, cid);
    assert.deepEqual(snap.items[0]?.orcaPeerDelivery, {
      peerRole: 'peer',
      steerState: 'uncertain',
      steerMessageUuid: capturedUuid,
      steerSessionInstanceId: live.instanceId,
      steerTurnGeneration: expectedGen,
    });

    releasePersist();
    await steerPromise;
    await awaitAgentInputQueueSnapshotPersistence(sid);
    assert.equal(coord.hasUncertainPeerSteerItem(sid, cid), false);
    assert.deepEqual((await loadAgentInputQueueSnapshotState(sid)).items, []);
  });
});
