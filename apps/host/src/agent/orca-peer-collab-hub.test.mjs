import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { XdtHelperToolRegistry } from '../../../../packages/lizi-mcps/src/lizi_xdtHelperToolRegistry.ts';
import { registerListSessionQueueTool } from '../../../../packages/lizi-mcps/src/xdt-helper/list_session_queue.ts';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { createInputQueue } from './input-queue.mjs';
import { createHostOrca } from './orca.ts';
import { createHostSessionControl } from './session-control.ts';
import { createHostMessageStore } from '../message-store.ts';
import { createMaintenanceDrain } from '../maintenance-drain.ts';
import { idleMaintenanceSources } from '../test-support/maintenance-activity.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { configureHostOwner } from './claude-auth.mjs';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { getActiveAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { archiveSingleWorkerSession, bindOrcaTeamStoreOutput } from '../../../desktop/src/main/localDb/orcaTeamStore.ts';
import {
  awaitAgentInputQueueSnapshotPersistence,
  getPersistedInputClientIds,
  loadAgentInputQueueSnapshotState,
  readPersistedInputReceiptStates,
  saveAgentInputQueueSnapshot,
  saveCancelledInputDelivery,
} from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.ts';
import { createMessageClearRecovery } from '../../../desktop/src/main/localDb/messageClearRecovery.ts';
import { createOrcaPeerCollabStore } from '../../../desktop/src/main/localDb/orcaPeerCollabStore.ts';
import { createOrcaInterAgentDispatcher } from '../../../desktop/src/main/maker-ipc/orcaInterAgentDispatcher.ts';
import {
  createDbOrcaTeamResolvers,
  createOrcaPeerCollabHub,
} from '../../../desktop/src/main/maker-ipc/orcaPeerCollabHub.ts';
import { validatePeerQueueMerge } from '../../../desktop/src/main/maker-ipc/orcaTurnAttribution.ts';

async function settleUntil(check, label, timeoutMs = 5_000) {
  const deadline = performance.now() + timeoutMs;
  while (!check()) {
    if (performance.now() > deadline) throw new Error(`condition not reached: ${label}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const cleanupPaths = [];
const cleanupQueues = [];
const cleanupDbs = [];

after(async () => {
  for (const q of cleanupQueues.splice(0)) {
    await q.dispose?.().catch(() => {});
  }
  for (const db of cleanupDbs.splice(0)) {
    await db.dispose?.().catch(() => {});
  }
  for (const dir of cleanupPaths.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function openHostHubEnv(opts = {}) {
  const profileDir = opts.profileDir ?? mkdtempSync(path.join(os.tmpdir(), 'cindy-host-orca-pr3-'));
  if (!opts.profileDir) cleanupPaths.push(profileDir);
  const ownerId = opts.ownerId ?? `orca-pr3-${randomUUID().slice(0, 8)}`;
  configureAppDataDir(path.join(profileDir, 'app-data'));
  configureHostOwner({ userDataDir: profileDir, ownerId });

  const sharedProfile = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  let opened;
  try {
    const layout = hostRuntimeLayout();
    opened = await openOwnerDatabase({
      userDataDir: profileDir,
      ownerId,
      isPackaged: false,
      drizzleDir: layout.drizzleDir,
      sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH?.trim() || layout.sqliteVecPath,
    });
  } finally {
    if (sharedProfile !== undefined) process.env.XDT_OFFICIAL_SHARED_PROFILE = sharedProfile;
  }

  const dbClient = createDbClientForHandle({
    db: opened.db,
    drizzle: opened.drizzle,
    dispose: async () => opened.db.close(),
  });
  cleanupDbs.push(dbClient);
  setCurrentDbClient(dbClient, ownerId);

  let enabled = opts.enabled ?? true;
  const maker = createFakeMaker();
  const deliveredTurns = new Map();
  maker.onSent((sid) => {
    const sess = maker.getSession(sid);
    const last = sess?.sent.at(-1);
    if (last !== undefined) {
      const list = deliveredTurns.get(sid) ?? [];
      list.push({ clientId: sess.sendOptions.at(-1)?.clientId ?? 'unknown', text: String(last) });
      deliveredTurns.set(sid, list);
    }
  });
  const voidNotices = [];
  let hubRef = null;

  const inputQueue = createInputQueue({
    getMaker: () => maker,
    getOrca: () => (hubRef ? {
      peerCollabHub: hubRef,
      dispatcher,
      team: null,
      assertQueuedExecution: async () => undefined,
      assertLocalExecution: async () => undefined,
      isHydrated: () => true,
      synthesize: () => false,
      canRestoreReport: async () => false,
      noteUserMessageQueryable: () => {},
      discardQueued: () => {},
      handleRejectedInput: () => {},
    } : null),
    isOrcaPeerCollabEnabled: () => enabled,
    getOwner: () => getCurrentDbClientSnapshot(),
    readOwnerStamp: () => ({ dataOwnerId: ownerId }),
    statDirectory: async () => ({ isDirectory: () => true }),
    readSession: async (id) => {
      const row = opened.db.prepare(`SELECT status, working_dir, orca_role FROM sessions WHERE id = ?`).get(id);
      return {
        id,
        status: row?.status ?? 'active',
        agentKind: 'claude-code',
        model: 'claude-sonnet-4-6',
        workingDir: row?.working_dir ?? '/tmp/orca-pr3-host',
        providerId: null,
        permissionMode: 'default',
        planModeEnabled: false,
        orcaRole: row?.orca_role ?? null,
      };
    },
    readAuthorizationHistory: async () => [],
    persistMessage: createHostMessageStore({
      getOwner: getCurrentDbClientSnapshot,
      publish: () => {},
    }),
    sent: () => {},
    admitLocalRoute: async () => {},
    hub: { publish: () => {} },
    loadQueueSnapshot: (id) => loadAgentInputQueueSnapshotState(id),
    persistQueueSnapshot: async (id, items, stopped, paused) => {
      if (opts.onBeforeSaveSnapshot) await opts.onBeforeSaveSnapshot(id, items);
      await saveAgentInputQueueSnapshot(id, items, stopped, paused);
    },
    getPersistedClientIds: getPersistedInputClientIds,
    readPersistedInputReceipts: readPersistedInputReceiptStates,
    rewindPersistedUserMessageAfterClear: (() => {
      const realRewind = createMessageClearRecovery({
        captureOwnerBroadcastScope: () => ownerId,
        isOwnerBroadcastScopeCurrent: () => true,
        getDbClient: () => dbClient,
        removeMediaRefs: async () => undefined,
        collectCindyMediaHashes: () => [],
        removeSessionAttachmentRefIfUnreferencedByLiveMessage: async () => undefined,
        broadcastMessageDeleted: () => undefined,
        recomputePrRefsForSession: async () => undefined,
        log: { warn: () => undefined },
      });
      return async (sessionId, clientId, rewindOpts) => {
        if (opts.onRewindPersistedUserMessage) {
          const handled = await opts.onRewindPersistedUserMessage(sessionId, clientId, rewindOpts);
          if (handled === true) return;
        }
        await realRewind(sessionId, clientId, rewindOpts);
      };
    })(),
    supersedeRetriedUserTurn: async (sessionId, { supersededUserClientId }) => {
      opened.db
        .prepare(`UPDATE messages SET rewind_at = ? WHERE session_id = ? AND client_id = ? AND role = 'user' AND rewind_at IS NULL`)
        .run(Date.now(), sessionId, supersededUserClientId);
      return [supersededUserClientId];
    },
  });
  cleanupQueues.push(inputQueue);

  const coordinator = inputQueue.orcaCoordinator();
  const dispatcher = createOrcaInterAgentDispatcher({
    createId: () => `host-orca-${randomUUID()}`,
    isOrcaPeerCollabEnabled: () => enabled,
    planOrcaRosterNote: async () => null,
    getLiveSession: (id) => maker.getSession(id) ?? null,
    getSessionMeta: async (id) => ({
      id,
      agentKind: 'claude-code',
      workingDir: '/tmp/orca-pr3-host',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      permissionMode: 'default',
    }),
    getSessionRowSnapshot: async (id) => {
      const row = opened.db.prepare(`SELECT title, status, user_send_at FROM sessions WHERE id = ?`).get(id);
      return row ? { title: row.title, status: row.status, userSendAt: row.user_send_at } : null;
    },
    shouldQueueNewTurn: (id) => (maker.getSession(id)?.isTurnRunning?.() === true) || coordinator.shouldQueueNewTurn(id),
    hasSendToSessionLock: () => false,
    enqueueQueuedMessage: async (id, item, onQueueOwned) => {
      await coordinator.ensureQueueRestored(id);
      onQueueOwned?.();
      coordinator.enqueue(id, item);
    },
    reserveNextQueuedMessage: async (id, item, onReserved) => {
      await coordinator.ensureQueueRestored(id);
      onReserved?.();
      coordinator.enqueue(id, item);
      return true;
    },
    buildCreateOptsForQueuedSession: async () => ({
      agentKind: 'claude-code',
      workingDir: '/tmp/orca-pr3-host',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      permissionMode: 'default',
      orcaRole: 'worker',
    }),
    checkPeerDeliveryReceipt: (id, clientId) => coordinator.checkPeerDeliveryReceipt(id, clientId),
    steerControlInputWithOutcome: (id, item, expectedTurn) =>
      coordinator.steerControlInputWithOutcome(id, { item }, expectedTurn),
    sendToSessionInternal: async ({ targetSessionId, message, clientId }) => {
      const sid = targetSessionId;
      const cid = clientId ?? `host-direct-${randomUUID()}`;
      const list = deliveredTurns.get(sid) ?? [];
      list.push({ clientId: cid, text: message });
      deliveredTurns.set(sid, list);
      opened.db
        .prepare(`INSERT OR IGNORE INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, 'user', ?, ?)`)
        .run(randomUUID(), cid, sid, message, Date.now());
      return {
        ok: true,
        targetSessionId: sid,
        agentKind: 'claude-code',
        wakeKind: 'already-active',
        targetTitle: sid,
        targetLastUserSendAt: null,
      };
    },
    createDbMessage: async (sessionId, msg) => {
      opened.db
        .prepare(`INSERT OR IGNORE INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, 'user', ?, ?)`)
        .run(randomUUID(), msg.clientId, sessionId, msg.content, Date.now());
    },
    beginDirectTurnChangeSet: async () => undefined,
    abortDirectTurnChangeSet: () => undefined,
    resolveWorkerSenderLabel: async (_w, fallback) => fallback,
    isSessionRunningError: () => false,
  });

  const store = createOrcaPeerCollabStore(async (txArgs) => {
    if (opts.onWrapTx) await opts.onWrapTx(txArgs);
    const res = await dbClient.tx('orcaPeerCollab.tx', txArgs);
    if (opts.onAfterTx) await opts.onAfterTx(txArgs);
    return res;
  });

  const hub = createOrcaPeerCollabHub({
    store,
    isEnabled: () => enabled,
    ...createDbOrcaTeamResolvers(),
    getCoordinator: () => coordinator,
    dispatchPeerMessage: (params) =>
      dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: params.targetSessionId,
        rawContent: params.body,
        initialTaskClientId: params.messageId,
        source: 'worker',
        senderLabel: params.senderLabel,
        senderSessionId: params.senderSessionId,
        ...(params.senderWorkerId ? { workerId: params.senderWorkerId } : {}),
        delivery: params.delivery,
        peerDelivery: true,
        peerDeliveryMeta: {
          messageKind: params.messageKind,
          expectsReply: params.expectsReply,
          ...(params.replyToMessageIds?.length
            ? { replyToMessageId: params.replyToMessageIds[0], replyToMessageIds: params.replyToMessageIds }
            : {}),
          ...(params.correctsMessageId ? { correctsMessageId: params.correctsMessageId } : {}),
          ...(params.assignmentId ? { assignmentId: params.assignmentId } : {}),
          linkEpoch: params.linkEpoch,
          teamMessageId: params.messageId,
          teamMessageRevision: 1,
        },
        meta: { source: 'host-test/orca-peer-collab', context: `${params.senderSessionId}->${params.targetSessionId}` },
      }),
    ...(opts.enableHostNotices
      ? {
          dispatchHostNotice: (params) =>
            dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
              targetSessionId: params.targetSessionId,
              rawContent: params.rawContent,
              initialTaskClientId: params.clientId,
              source: params.targetRole === 'lead' ? 'worker' : 'lead',
              senderLabel: params.senderLabel,
              ...(params.senderSessionId ? { senderSessionId: params.senderSessionId } : {}),
              followUpEvent: { agentText: params.agentText, preserveTools: true },
              meta: { source: 'host-test/orca-peer-notice', context: params.context },
            }),
        }
      : {}),
    isSessionWorking: (sid) =>
      Boolean(maker.getSession(sid)?.isTurnRunning?.() || coordinator.getProjection(sid).turnInProgress),
    awaitQueuePersistence: awaitAgentInputQueueSnapshotPersistence,
    ...(opts.omitVoidNoticeCallback
      ? {}
      : {
          notifyVoidedMessages:
            opts.notifyVoidedMessages
            ?? ((notices) => {
              voidNotices.push(...notices);
            }),
        }),
  });
  hubRef = hub;

  const sessionControl = createHostSessionControl({
    input: inputQueue,
    runtime: {
      admitLocalRoute: async () => ({}),
      assertReviewSettingsUnlocked: async () => undefined,
      pendingSwitches: { get: () => undefined },
    },
    getMaker: () => maker,
    getLiveActivity: () => null,
    isSelfDeviceId: () => true,
    getKnownDeviceName: () => null,
    readProviderGroupBinding: () => null,
    readSessionContextWindow: async () => null,
    commitSessionContextWindowBudget: async () => undefined,
    detachSessionModelGroup: async () => false,
    authorizeSessionQueueRead: (id, caller) => hub.authorizeSessionQueueRead(id, caller),
  });

  async function setBusy(sessionId, busy) {
    await coordinator.ensureQueueRestored(sessionId);
    let live = maker.getSession(sessionId);
    if (!live) {
      live = await maker.createSession({
        id: sessionId,
        agentKind: 'claude-code',
        workingDir: '/tmp/orca-pr3-host',
        model: 'claude-sonnet-4-6',
        permissionMode: 'default',
      });
    }
    if (busy) {
      live.running = true;
      coordinator.setInteractionLock(sessionId, 'test-busy-turn', true);
    } else {
      live.running = false;
      coordinator.setInteractionLock(sessionId, 'test-busy-turn', false);
      live.emit({ type: 'done' });
      coordinator.onTurnEvent(sessionId, 'done');
    }
  }

  async function startBusyTurn(sessionId) {
    await coordinator.ensureQueueRestored(sessionId);
    coordinator.setInteractionLock(sessionId, 'test-busy-turn', false);
    const liveBefore = maker.getSession(sessionId);
    if (liveBefore) liveBefore.running = false;
    await inputQueue.send(
      sessionId,
      { type: 'user', content: 'keep host turn active' },
      {
        id: sessionId,
        agentKind: 'claude-code',
        workingDir: '/tmp/orca-pr3-host',
        model: 'claude-sonnet-4-6',
        permissionMode: 'default',
      },
    );
    await settleUntil(() => maker.getSession(sessionId)?.isTurnRunning?.() === true, 'host busy turn started');
    return maker.getSession(sessionId);
  }

  return {
    profileDir,
    ownerId,
    rawDb: opened.db,
    dbClient,
    maker,
    inputQueue,
    coordinator,
    dispatcher,
    store,
    hub,
    sessionControl,
    deliveredTurns,
    voidNotices,
    setBusy,
    startBusyTurn,
    setEnabled(next) {
      enabled = next;
    },
    async closeWithoutDelete() {
      await inputQueue.dispose?.().catch(() => {});
      await dbClient.dispose();
    },
  };
}

function seedSession(rawDb, id, orcaRole = null, status = 'active') {
  const now = Date.now();
  rawDb
    .prepare(
      `INSERT INTO sessions
        (id, title, working_dir, model, effort, permission_mode, status, agent_kind, source, workspace_kind, orca_role, created_at, updated_at)
       VALUES (?, ?, '/tmp/orca-pr3-host', 'claude-sonnet-4-6', 'medium', 'default', ?, 'cc', 'desktop', 'project', ?, ?, ?)`,
    )
    .run(id, id, status, orcaRole, now, now);
}

function seedTeam(rawDb, teamId, leadSessionId, workers) {
  const now = Date.now();
  seedSession(rawDb, leadSessionId, 'lead');
  rawDb
    .prepare(`INSERT INTO orca_teams (id, lead_session_id, status, created_at, updated_at) VALUES (?, ?, 'active', ?, ?)`)
    .run(teamId, leadSessionId, now, now);
  for (const w of workers) {
    seedSession(rawDb, w.sessionId, 'worker', w.status === 'archived' ? 'archived' : 'active');
    rawDb
      .prepare(
        `INSERT INTO orca_workers
          (id, team_id, session_id, status, label, role, execution_device_id, remote_session_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        w.workerId,
        teamId,
        w.sessionId,
        w.status ?? 'idle',
        w.label,
        w.role ?? w.label,
        w.executionDeviceId ?? null,
        w.remoteSessionId ?? null,
        now,
        now,
      );
  }
}

test('3.01-N & 3.02-N Host link governance, user-decision lock, scoped queue status, and list_session_queue leak closure', async () => {
  let failInspect = false;
  const h = await openHostHubEnv({
    onWrapTx: (txArgs) => {
      if (failInspect && txArgs.action === 'inspectPeerQueueItems') {
        throw new Error('SQLITE_BUSY host inspect');
      }
    },
  });
  seedTeam(h.rawDb, 'team-h1', 'lead-h1', [
    { workerId: 'wh-a', sessionId: 'sh-a', label: 'Alice' },
    { workerId: 'wh-b', sessionId: 'sh-b', label: 'Bob' },
    { workerId: 'wh-c', sessionId: 'sh-c', label: 'Carol' },
    { workerId: 'wh-rem', sessionId: 'sh-rem', label: 'RemoteW', executionDeviceId: 'dev-remote', remoteSessionId: 'rs-1' },
  ]);

  const crossDev = await h.hub.setTeamLinks({
    teamId: 'team-h1',
    actor: 'lead',
    changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-rem', action: 'connect' }],
  });
  assert.equal(crossDev.ok, false);
  assert.equal(crossDev.errorCode, 'CROSS_DEVICE_UNSUPPORTED');

  const conn = await h.hub.setTeamLinks({
    teamId: 'team-h1',
    actor: 'lead',
    changes: [
      { memberASessionId: 'sh-a', memberBSessionId: 'sh-c', action: 'connect' },
      { memberASessionId: 'sh-b', memberBSessionId: 'sh-c', action: 'connect' },
    ],
  });
  assert.equal(conn.ok, true);

  await h.setBusy('sh-c', true);
  const ha1 = await h.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-c', requestId: 'ha1', body: 'HOST_ALICE_SECRET_1' });
  await h.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-c', requestId: 'ha2', body: 'HOST_ALICE_SECRET_2' });
  await h.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-c', requestId: 'ha3', body: 'HOST_ALICE_SECRET_3' });
  await h.hub.sendPeerMessage({ senderSessionId: 'sh-b', recipientSessionId: 'sh-c', requestId: 'hb1', body: 'HOST_BOB_SECRET' });
  h.coordinator.enqueue('sh-c', {
    clientId: 'host-user-held',
    text: 'HOST_USER_HELD_SECRET',
    persistedContent: 'HOST_USER_HELD_SECRET',
    model: 'claude-sonnet-4-6',
    effort: 'medium',
    permissionMode: 'default',
    workingDir: '/tmp/orca-pr3-host',
    held: true,
    chatMessage: { clientId: 'host-user-held', role: 'user', content: 'HOST_USER_HELD_SECRET' },
    createOpts: { agentKind: 'claude-code', workingDir: '/tmp/orca-pr3-host', model: 'claude-sonnet-4-6', permissionMode: 'default' },
  });

  const statusA = await h.hub.getPeerQueueStatus({ callerSessionId: 'sh-a', targetSessionId: 'sh-c' });
  assert.equal(statusA.ok, true);
  assert.equal(statusA.totalQueuedCount, 5);
  assert.equal(statusA.ownQueuedCount, 3);
  assert.equal(statusA.otherQueuedCount, 2);
  assert.equal(JSON.stringify(statusA).includes('HOST_BOB_SECRET'), false);
  assert.equal(JSON.stringify(statusA).includes('HOST_USER_HELD_SECRET'), false);
  const leadEditPeer = await h.hub.editPeerQueuedMessage({
    callerSessionId: 'lead-h1',
    targetSessionId: 'sh-c',
    messageId: ha1.message.id,
    body: 'Lead cannot edit peer message',
  });
  assert.equal(leadEditPeer.ok, false);
  assert.equal(leadEditPeer.errorCode, 'NOT_AUTHORIZED');

  const registry = new XdtHelperToolRegistry();
  let currentCaller = 'sh-a';
  registerListSessionQueueTool(
    registry,
    {
      crossDeviceAvailable: false,
      listSessionQueue: (id, caller) => h.sessionControl.listSessionQueue(id, caller),
      listSessionQueuedCounts: async () => ({ ok: true, counts: {} }),
    },
    () => ({ sessionId: currentCaller }),
  );
  const blocked = JSON.stringify(await registry.call('list_session_queue', { session_id: 'sh-c' }));
  assert.equal(blocked.includes('NOT_AUTHORIZED'), true);
  assert.equal(blocked.includes('HOST_BOB_SECRET'), false);

  currentCaller = 'lead-h1';
  const leadAllowed = JSON.stringify(await registry.call('list_session_queue', { session_id: 'sh-c' }));
  assert.equal(leadAllowed.includes('HOST_BOB_SECRET'), true);

  failInspect = true;
  const errRead = await h.hub.getPeerQueueStatus({ callerSessionId: 'sh-a', targetSessionId: 'sh-c' });
  failInspect = false;
  assert.equal(errRead.ok, false);
  assert.equal(errRead.errorCode, 'STORAGE_UNAVAILABLE');
  assert.equal(h.coordinator.getQueueControlSnapshot('sh-c').pendingQueue.length, 5);

  const userDisc = await h.hub.setTeamLinks({
    teamId: 'team-h1',
    actor: 'user',
    changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-c', action: 'disconnect' }],
  });
  assert.equal(userDisc.ok, true);
  assert.equal(userDisc.voidedMessages.length, 3);
  assert.equal(h.voidNotices.length, 3);

  const leadLock = await h.hub.setTeamLinks({
    teamId: 'team-h1',
    actor: 'lead',
    changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-c', action: 'connect' }],
  });
  assert.equal(leadLock.ok, false);
  assert.equal(leadLock.errorCode, 'USER_DECISION_LOCKED');

  assert.equal((await h.hub.authorizeOrdinarySessionSend('sh-c', 'sh-a')).allowed, false);
  assert.equal((await h.hub.authorizeOrdinarySessionSend('sh-c', 'lead-h1')).allowed, true);
});

test('3.03-N Host 3-question 1-reply linkage & explicit Lead report adoption with null link_epoch survive restart', async () => {
  const h = await openHostHubEnv();
  seedTeam(h.rawDb, 'team-h3', 'lead-h3', [
    { workerId: 'wh-lin', sessionId: 'sh-lin', label: 'Linux' },
    { workerId: 'wh-win', sessionId: 'sh-win', label: 'Windows' },
    { workerId: 'wh-tst', sessionId: 'sh-tst', label: 'Tester' },
  ]);
  await h.hub.setTeamLinks({
    teamId: 'team-h3',
    actor: 'lead',
    changes: [
      { memberASessionId: 'sh-lin', memberBSessionId: 'sh-tst', action: 'connect' },
      { memberASessionId: 'sh-win', memberBSessionId: 'sh-tst', action: 'connect' },
    ],
  });
  const q1 = await h.hub.sendPeerMessage({ senderSessionId: 'sh-lin', recipientSessionId: 'sh-tst', requestId: 'hq1', body: 'Q1' });
  const q2 = await h.hub.sendPeerMessage({ senderSessionId: 'sh-lin', recipientSessionId: 'sh-tst', requestId: 'hq2', body: 'Q2' });
  const q3 = await h.hub.sendPeerMessage({ senderSessionId: 'sh-lin', recipientSessionId: 'sh-tst', requestId: 'hq3', body: 'Q3' });
  const w1 = await h.hub.sendPeerMessage({ senderSessionId: 'sh-win', recipientSessionId: 'sh-tst', requestId: 'hw1', body: 'Win 95%' });
  assert.equal(q1.ok && q2.ok && q3.ok && w1.ok, true);

  const rep = await h.hub.sendPeerMessage({
    senderSessionId: 'sh-tst',
    recipientSessionId: 'sh-lin',
    requestId: 'hrep-3',
    messageKind: 'reply',
    replyToMessageIds: [q1.message.id, q2.message.id, q3.message.id],
    body: 'Single reply covering all three',
  });
  assert.equal(rep.ok, true);
  await settleUntil(() => (h.deliveredTurns.get('sh-lin')?.length ?? 0) === 1, 'host reply delivered once');
  assert.equal((h.deliveredTurns.get('sh-lin') ?? []).length, 1);

  const adoption = await h.hub.recordLeadReportAdoption({
    teamId: 'team-h3',
    reporterSessionId: 'sh-tst',
    leadSessionId: 'lead-h3',
    reportId: 'host-rep-1',
    adoptedMessageIds: [q1.message.id, w1.message.id],
  });
  assert.equal(adoption.ok, true);
  assert.equal(adoption.message.linkEpoch, null);

  await h.hub.sendPeerMessage({
    senderSessionId: 'sh-lin',
    recipientSessionId: 'sh-tst',
    requestId: 'hq1-corr',
    messageKind: 'correction',
    correctsMessageId: q1.message.id,
    body: 'Linux revised 94%',
  });

  const { profileDir, ownerId } = h;
  await h.closeWithoutDelete();

  const h2 = await openHostHubEnv({ profileDir, ownerId });
  const reloadedReply = await h2.store.getMessageById({
    teamId: 'team-h3',
    messageId: rep.message.id,
    callerSessionId: 'sh-lin',
    callerRole: 'worker',
  });
  assert.deepEqual(reloadedReply.message.replyToMessageIds, [q1.message.id, q2.message.id, q3.message.id]);
  const reloadedAdopt = await h2.hub.getLeadReportAdoption({ teamId: 'team-h3', reportId: 'host-rep-1' });
  assert.equal(reloadedAdopt.report.linkEpoch, null);
  assert.deepEqual(reloadedAdopt.report.adoptedMessageIds, [q1.message.id, w1.message.id]);
  assert.equal(reloadedAdopt.correctionsByAdoptedId[q1.message.id]?.[0]?.body, 'Linux revised 94%');
});

test('3.04-N & 3.05-N Host stale epoch discard after reconnect, crash-safe merge before & after snapshot commit, and edit/cancel races', async () => {
  const mk = (id, linkEpoch) => ({
    clientId: id,
    text: id,
    persistedContent: id,
    model: 'claude-sonnet-4-6',
    effort: 'medium',
    permissionMode: 'default',
    workingDir: '/tmp/orca-pr3-host',
    chatMessage: { clientId: id, role: 'user', content: id },
    createOpts: { agentKind: 'claude-code', workingDir: '/tmp/orca-pr3-host', model: 'claude-sonnet-4-6', permissionMode: 'default' },
    origin: { kind: 'orca', senderLabel: 'A', senderSessionId: 'sh-a', displayText: id },
    orcaPeerDelivery: { peerRole: 'peer', messageKind: 'request', expectsReply: true, ...(linkEpoch !== undefined ? { linkEpoch } : {}) },
  });
  assert.equal(validatePeerQueueMerge([mk('x1', undefined), mk('x2', 1)], { callerSessionId: 'sh-a' }).reason, 'LINK_EPOCH_MISMATCH');
  assert.equal(validatePeerQueueMerge([mk('x1', 1), mk('x2', undefined)], { callerSessionId: 'sh-a' }).reason, 'LINK_EPOCH_MISMATCH');

  let failSnap = false;
  let failDbMerge = false;
  const h = await openHostHubEnv({
    onBeforeSaveSnapshot: () => {
      if (failSnap) throw new Error('Host pre-snapshot crash');
    },
    onWrapTx: (txArgs) => {
      if (failDbMerge && txArgs.action === 'mergeMessages') {
        throw new Error('Host post-snapshot pre-DB crash');
      }
    },
  });
  seedTeam(h.rawDb, 'team-h5', 'lead-h5', [
    { workerId: 'wh-a', sessionId: 'sh-a', label: 'Alice' },
    { workerId: 'wh-b', sessionId: 'sh-b', label: 'Bob' },
  ]);
  await h.hub.setTeamLinks({
    teamId: 'team-h5',
    actor: 'lead',
    changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' }],
  });
  await h.setBusy('sh-b', true);
  const m1 = await h.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-b', requestId: 'hm1', body: 'H-One' });
  const m2 = await h.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-b', requestId: 'hm2', body: 'H-Two' });
  const m3 = await h.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-b', requestId: 'hm3', body: 'H-Three' });
  await awaitAgentInputQueueSnapshotPersistence('sh-b');

  failSnap = true;
  const preFail = await h.hub.mergePeerQueuedMessages({
    callerSessionId: 'sh-a',
    targetSessionId: 'sh-b',
    messageIds: [m1.message.id, m2.message.id, m3.message.id],
    mergedBody: 'HOST_MERGED_123',
  });
  failSnap = false;
  assert.equal(preFail.ok, false);
  assert.equal(preFail.errorCode, 'SNAPSHOT_PERSIST_FAILED');
  assert.equal((await loadAgentInputQueueSnapshotState('sh-b')).items.length, 3);
  await h.inputQueue.resume('sh-b');

  const edited = await h.hub.editPeerQueuedMessage({
    callerSessionId: 'sh-a',
    targetSessionId: 'sh-b',
    messageId: m1.message.id,
    body: 'H-One-v2',
    expectedRevision: m1.message.revision,
  });
  assert.equal(edited.ok, true);
  assert.equal(edited.message.revision, m1.message.revision + 1);
  const staleRev = await h.hub.editPeerQueuedMessage({
    callerSessionId: 'sh-a',
    targetSessionId: 'sh-b',
    messageId: m1.message.id,
    body: 'H-One-stale',
    expectedRevision: m1.message.revision,
  });
  assert.equal(staleRev.ok, false);
  assert.equal(staleRev.errorCode, 'REVISION_CONFLICT');

  failDbMerge = true;
  const midFail = await h.hub.mergePeerQueuedMessages({
    callerSessionId: 'sh-a',
    targetSessionId: 'sh-b',
    messageIds: [m1.message.id, m2.message.id, m3.message.id],
    mergedBody: 'HOST_MERGED_123',
  });
  failDbMerge = false;
  assert.equal(midFail.ok, false);
  assert.equal(midFail.errorCode, 'MERGE_PERSIST_FAILED');

  const { profileDir, ownerId } = h;
  await h.closeWithoutDelete();

  const h2 = await openHostHubEnv({ profileDir, ownerId });
  await h2.coordinator.ensureQueueRestored('sh-b');
  h2.coordinator.resume('sh-b');
  await settleUntil(() => (h2.deliveredTurns.get('sh-b')?.length ?? 0) === 1, 'host merged delivered once');
  assert.equal(h2.deliveredTurns.get('sh-b').length, 1);
  assert.equal(h2.deliveredTurns.get('sh-b')[0].text.includes('HOST_MERGED_123'), true);
  const m2Row = await h2.store.getMessageById({ teamId: 'team-h5', messageId: m2.message.id, callerSessionId: 'sh-a', callerRole: 'worker' });
  assert.equal(m2Row.message.deliveryStatus, 'merged');
  assert.equal(m2Row.message.mergedIntoMessageId, m1.message.id);

  const lateCancel = await h2.hub.cancelPeerQueuedMessage({
    callerSessionId: 'sh-a',
    targetSessionId: 'sh-b',
    messageId: m1.message.id,
  });
  assert.equal(lateCancel.ok, false);
  assert.equal(lateCancel.errorCode, 'ALREADY_DELIVERED');

  await h2.setBusy('sh-b', true);
  const preDisc = await h2.hub.sendPeerMessage({
    senderSessionId: 'sh-a',
    recipientSessionId: 'sh-b',
    requestId: 'h-stale-steer',
    body: 'Host stale steer after disconnect',
  });
  assert.equal(preDisc.ok, true);
  await awaitAgentInputQueueSnapshotPersistence('sh-b');
  const staleSnapBeforeDisc = h2.rawDb
    .prepare(`SELECT payload FROM agent_input_queue_snapshots WHERE session_id = 'sh-b'`)
    .get();
  h2.rawDb
    .prepare(`UPDATE orca_team_links SET status = 'disconnected', link_epoch = link_epoch + 1 WHERE team_id = 'team-h5'`)
    .run();
  h2.coordinator.setInteractionLock('sh-b', 'test-busy-turn', false);
  const liveB = h2.maker.getSession('sh-b');
  const steerAfterDisc = await h2.coordinator.steerControlInputWithOutcome(
    'sh-b',
    { queuedClientId: preDisc.message.id },
    { session: liveB, turnGeneration: liveB.getTurnGeneration?.() ?? 0 },
  );
  assert.equal(steerAfterDisc.kind, 'rejected');
  assert.equal(
    h2.coordinator.getQueueControlSnapshot('sh-b').pendingQueue.some((i) => i.clientId === preDisc.message.id),
    false,
  );
  await h2.hub.setTeamLinks({
    teamId: 'team-h5',
    actor: 'lead',
    changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' }],
  });
  h2.rawDb
    .prepare(`INSERT OR REPLACE INTO agent_input_queue_snapshots (session_id, payload, updated_at) VALUES ('sh-b', ?, ?)`)
    .run(staleSnapBeforeDisc.payload, Date.now());
  h2.rawDb.prepare(`DELETE FROM messages WHERE session_id = 'sh-b' AND role = 'message_tombstone'`).run();
  await h2.closeWithoutDelete();

  const h3 = await openHostHubEnv({ profileDir, ownerId });
  await h3.coordinator.ensureQueueRestored('sh-b');
  assert.equal(h3.coordinator.getQueueControlSnapshot('sh-b').pendingQueue.length, 0);
  assert.equal((h3.deliveredTurns.get('sh-b') ?? []).length, 0);
  await h3.setBusy('sh-b', true);
  const epochFresh = await h3.hub.sendPeerMessage({
    senderSessionId: 'sh-a',
    recipientSessionId: 'sh-b',
    requestId: 'h-fresh-epoch',
    body: 'Host fresh epoch message',
  });
  assert.equal(epochFresh.ok, true);
  const archived = await h3.hub.handleWorkerArchivedOrRemoved({ teamId: 'team-h5', workerSessionId: 'sh-b' });
  assert.equal(archived.voidedMessages.some((m) => m.id === epochFresh.message.id), true);
  assert.equal(h3.coordinator.getQueueControlSnapshot('sh-b').pendingQueue.length, 0);
});

test('3.07-N & 3.09-N Host concurrent session isolation, identical request_id across two senders, conflict rejection, and post-clear merged retry idempotency', async () => {
  const h = await openHostHubEnv();
  seedTeam(h.rawDb, 'team-h7', 'lead-h7', [
    { workerId: 'wh-rev', sessionId: 'sh-rev', label: 'Reviewer' },
    { workerId: 'wh-tst', sessionId: 'sh-tst', label: 'Tester' },
    { workerId: 'wh-doc', sessionId: 'sh-doc', label: 'Docs' },
    { workerId: 'wh-dev', sessionId: 'sh-dev', label: 'Dev' },
  ]);
  await h.hub.setTeamLinks({
    teamId: 'team-h7',
    actor: 'lead',
    changes: [
      { memberASessionId: 'sh-tst', memberBSessionId: 'sh-doc', action: 'connect' },
      { memberASessionId: 'sh-dev', memberBSessionId: 'sh-doc', action: 'connect' },
      { memberASessionId: 'sh-tst', memberBSessionId: 'sh-dev', action: 'connect' },
      { memberASessionId: 'sh-dev', memberBSessionId: 'sh-rev', action: 'connect' },
    ],
  });

  await h.setBusy('sh-rev', true);
  await h.hub.sendPeerMessage({ senderSessionId: 'sh-dev', recipientSessionId: 'sh-rev', requestId: 'hdr-1', body: 'Host review part 1' });
  await h.hub.sendPeerMessage({ senderSessionId: 'sh-dev', recipientSessionId: 'sh-rev', requestId: 'hdr-2', body: 'Host review part 2' });
  const fromTester = await h.hub.sendPeerMessage({
    senderSessionId: 'sh-tst',
    recipientSessionId: 'sh-doc',
    requestId: 'same-id-1',
    body: 'Tester asks Docs',
  });
  const fromDev = await h.hub.sendPeerMessage({
    senderSessionId: 'sh-dev',
    recipientSessionId: 'sh-doc',
    requestId: 'same-id-1',
    body: 'Dev asks Docs',
  });
  assert.equal(fromTester.ok && fromDev.ok, true);
  assert.notEqual(fromTester.message.id, fromDev.message.id);
  assert.equal(fromTester.message.id.startsWith('otm_'), true);
  await settleUntil(() => (h.deliveredTurns.get('sh-doc')?.length ?? 0) === 1, 'first doc msg delivered');
  h.maker.getSession('sh-doc')?.emit({ type: 'done' });
  h.coordinator.onTurnEvent('sh-doc', 'done');
  await settleUntil(() => (h.deliveredTurns.get('sh-doc')?.length ?? 0) === 2, 'second doc msg delivered');
  assert.equal((h.deliveredTurns.get('sh-doc') ?? []).length, 2);

  const conflict = await h.hub.sendPeerMessage({
    senderSessionId: 'sh-tst',
    recipientSessionId: 'sh-dev',
    requestId: 'same-id-1',
    body: 'Tester asks Docs',
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.errorCode, 'REQUEST_ID_CONFLICT');

  const bodyConflict = await h.hub.sendPeerMessage({
    senderSessionId: 'sh-tst',
    recipientSessionId: 'sh-doc',
    requestId: 'same-id-1',
    body: 'Different body for same-id-1',
  });
  assert.equal(bodyConflict.ok, false);
  assert.equal(bodyConflict.errorCode, 'REQUEST_ID_CONFLICT');

  const uncRes = await h.store.reservePeerMessage({
    teamId: 'team-h7',
    senderSessionId: 'sh-tst',
    recipientSessionId: 'sh-doc',
    requestId: 'h-first-uncertain',
    messageKind: 'request',
    expectsReply: true,
    body: 'Host uncertain first',
    deliveryMode: 'steer',
    now: Date.now(),
  });
  await h.store.finalizeDelivery({
    id: uncRes.message.id,
    nextStatus: 'uncertain',
    errorCode: 'DELIVERY_UNKNOWN',
    errorMessage: 'Steer unknown',
    now: Date.now(),
  });
  const rejRes = await h.store.reservePeerMessage({
    teamId: 'team-h7',
    senderSessionId: 'sh-tst',
    recipientSessionId: 'sh-doc',
    requestId: 'h-first-rejected',
    messageKind: 'request',
    expectsReply: true,
    body: 'Host rejected first',
    deliveryMode: 'steer',
    now: Date.now(),
  });
  await h.store.finalizeDelivery({
    id: rejRes.message.id,
    nextStatus: 'rejected',
    errorCode: 'SEND_FAILED',
    errorMessage: 'Rejected by engine',
    now: Date.now(),
  });

  const docsReply = await h.hub.sendPeerMessage({
    senderSessionId: 'sh-doc',
    recipientSessionId: 'sh-tst',
    requestId: 'doc-reply-1',
    messageKind: 'reply',
    replyToMessageId: fromTester.message.id,
    body: 'Docs done',
  });
  assert.equal(docsReply.ok, true);
  assert.equal(h.maker.getSession('sh-rev')?.isTurnRunning(), true);
  assert.equal((h.deliveredTurns.get('sh-rev') ?? []).length, 0);
  await h.setBusy('sh-rev', false);
  await settleUntil(() => (h.deliveredTurns.get('sh-rev')?.length ?? 0) >= 1, 'host reviewer drained after release');
  const revTexts = (h.deliveredTurns.get('sh-rev') ?? []).map((t) => t.text).join('\n');
  assert.equal(revTexts.includes('Host review part 1'), true);
  assert.equal(revTexts.includes('Host review part 2'), true);

  await h.setBusy('sh-dev', true);
  const p1 = await h.hub.sendPeerMessage({ senderSessionId: 'sh-tst', recipientSessionId: 'sh-dev', requestId: 'p1', body: 'P1' });
  const p2 = await h.hub.sendPeerMessage({ senderSessionId: 'sh-tst', recipientSessionId: 'sh-dev', requestId: 'p2', body: 'P2' });
  await awaitAgentInputQueueSnapshotPersistence('sh-dev');
  const merged = await h.hub.mergePeerQueuedMessages({
    callerSessionId: 'sh-tst',
    targetSessionId: 'sh-dev',
    messageIds: [p1.message.id, p2.message.id],
    mergedBody: 'Merged P1+P2',
  });
  assert.equal(merged.ok, true);
  await h.setBusy('sh-dev', false);
  await settleUntil(() => (h.deliveredTurns.get('sh-dev')?.length ?? 0) === 1, 'host merged p1+p2 delivered');
  h.rawDb.prepare(`UPDATE sessions SET cleared_at = ? WHERE id = 'sh-dev'`).run(Date.now() + 10_000);

  const { profileDir, ownerId } = h;
  await h.closeWithoutDelete();

  const h2 = await openHostHubEnv({ profileDir, ownerId });
  const retryP2 = await h2.hub.sendPeerMessage({
    senderSessionId: 'sh-tst',
    recipientSessionId: 'sh-dev',
    requestId: 'p2',
    body: 'P2',
  });
  assert.equal(retryP2.ok, true);
  assert.equal(retryP2.deduplicated, true);
  assert.equal(retryP2.message.deliveryStatus, 'merged');
  assert.equal(retryP2.message.mergedIntoMessageId, p1.message.id);
  assert.equal(retryP2.effectiveMessage.id, p1.message.id);
  assert.equal(retryP2.effectiveMessage.deliveryStatus, 'accepted');
  assert.equal((h2.deliveredTurns.get('sh-dev') ?? []).length, 0);

  const retryUnc = await h2.hub.sendPeerMessage({
    senderSessionId: 'sh-tst',
    recipientSessionId: 'sh-doc',
    requestId: 'h-first-uncertain',
    body: 'Host uncertain first',
  });
  assert.equal(retryUnc.ok, false);
  assert.equal(retryUnc.deduplicated, true);
  assert.equal(retryUnc.errorCode, 'DELIVERY_UNKNOWN');
  assert.equal(retryUnc.record.deliveryStatus, 'uncertain');

  const retryRej = await h2.hub.sendPeerMessage({
    senderSessionId: 'sh-tst',
    recipientSessionId: 'sh-doc',
    requestId: 'h-first-rejected',
    body: 'Host rejected first',
  });
  assert.equal(retryRej.ok, false);
  assert.equal(retryRej.deduplicated, true);
  assert.equal(retryRej.errorCode, 'SEND_FAILED');
  assert.equal(retryRej.record.deliveryStatus, 'rejected');
  assert.equal((h2.deliveredTurns.get('sh-doc') ?? []).length, 0);
});

test('3.05-N & 3.09-N review #1: Host confirms accepted only after actual handoff across startup failure retry and batch partial read error', async () => {
  let failBatchB = false;
  let batchBId = '';
  const h = await openHostHubEnv({
    onWrapTx: (txArgs) => {
      if (failBatchB && txArgs.action === 'claimForDequeue' && txArgs.messageId === batchBId) {
        failBatchB = false;
        throw new Error('HOST_SQLITE_BUSY_B');
      }
    },
  });
  seedTeam(h.rawDb, 'team-hr1', 'lead-hr1', [
    { workerId: 'wh-a', sessionId: 'sh-a', label: 'Alice' },
    { workerId: 'wh-b', sessionId: 'sh-b', label: 'Bob' },
    { workerId: 'wh-c', sessionId: 'sh-c', label: 'Carol' },
  ]);
  await h.hub.setTeamLinks({
    teamId: 'team-hr1',
    actor: 'lead',
    changes: [
      { memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' },
      { memberASessionId: 'sh-a', memberBSessionId: 'sh-c', action: 'connect' },
    ],
  });

  await h.setBusy('sh-b', true);
  const single = await h.hub.sendPeerMessage({
    senderSessionId: 'sh-a',
    recipientSessionId: 'sh-b',
    requestId: 'hr1-single',
    body: 'HOST_SINGLE_RETRY',
  });
  assert.equal(single.ok, true);
  await awaitAgentInputQueueSnapshotPersistence('sh-b');
  const liveB = h.maker.getSession('sh-b');
  const origSendB = liveB.send.bind(liveB);
  let failOnce = true;
  liveB.send = async (payload, opts) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('HOST_ENGINE_LAUNCH_FAIL');
    }
    return origSendB(payload, opts);
  };
  await h.setBusy('sh-b', false);
  await settleUntil(() => h.coordinator.getProjection('sh-b').error !== null, 'host single launch fail');
  assert.equal((h.deliveredTurns.get('sh-b') ?? []).length, 0);
  const afterFail = await h.store.getMessageById({ teamId: 'team-hr1', messageId: single.message.id, callerSessionId: 'sh-a', callerRole: 'worker' });
  assert.equal(afterFail.message?.deliveryStatus, 'queued');

  await h.coordinator.retryLastError('sh-b');
  await settleUntil(() => (h.deliveredTurns.get('sh-b')?.length ?? 0) === 1, 'host single delivered on retry');
  assert.equal(h.deliveredTurns.get('sh-b')[0].text.includes('HOST_SINGLE_RETRY'), true);
  const afterRetry = await h.store.getMessageById({ teamId: 'team-hr1', messageId: single.message.id, callerSessionId: 'sh-a', callerRole: 'worker' });
  assert.equal(afterRetry.message?.deliveryStatus, 'accepted');

  await h.setBusy('sh-c', true);
  const mA = await h.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-c', requestId: 'hr1-ba', body: 'HOST_BATCH_A' });
  const mB = await h.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-c', requestId: 'hr1-bb', body: 'HOST_BATCH_B' });
  assert.equal(mA.ok && mB.ok, true);
  batchBId = mB.message.id;
  failBatchB = true;
  await awaitAgentInputQueueSnapshotPersistence('sh-c');

  await h.setBusy('sh-c', false);
  await settleUntil(() => h.coordinator.getProjection('sh-c').error !== null, 'host batch B read error');
  assert.equal((h.deliveredTurns.get('sh-c') ?? []).length, 0);
  const rowA = await h.store.getMessageById({ teamId: 'team-hr1', messageId: mA.message.id, callerSessionId: 'sh-a', callerRole: 'worker' });
  assert.equal(rowA.message?.deliveryStatus, 'queued');

  await h.coordinator.retryLastError('sh-c');
  await settleUntil(() => (h.deliveredTurns.get('sh-c')?.length ?? 0) === 1, 'host batch A+B delivered');
  const batchTxt = h.deliveredTurns.get('sh-c')[0].text;
  assert.equal(batchTxt.includes('HOST_BATCH_A'), true);
  assert.equal(batchTxt.includes('HOST_BATCH_B'), true);
  assert.equal(batchTxt.indexOf('HOST_BATCH_A') < batchTxt.indexOf('HOST_BATCH_B'), true);
  const rowAAfter = await h.store.getMessageById({ teamId: 'team-hr1', messageId: mA.message.id, callerSessionId: 'sh-a', callerRole: 'worker' });
  const rowBAfter = await h.store.getMessageById({ teamId: 'team-hr1', messageId: mB.message.id, callerSessionId: 'sh-a', callerRole: 'worker' });
  assert.equal(rowAAfter.message?.deliveryStatus, 'accepted');
  assert.equal(rowBAfter.message?.deliveryStatus, 'accepted');

  seedSession(h.rawDb, 'sh-d', 'worker');
  h.rawDb
    .prepare(
      `INSERT OR IGNORE INTO orca_workers
        (id, team_id, session_id, status, label, role, execution_device_id, remote_session_id, created_at, updated_at)
       VALUES (?, ?, ?, 'idle', ?, 'worker', NULL, NULL, ?, ?)`,
    )
    .run('wh-d', 'team-hr1', 'sh-d', 'Dave', Date.now(), Date.now());
  await h.hub.setTeamLinks({
    teamId: 'team-hr1',
    actor: 'lead',
    changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-d', action: 'connect' }],
  });
  await h.setBusy('sh-d', true);
  const mRestart = await h.hub.sendPeerMessage({
    senderSessionId: 'sh-a',
    recipientSessionId: 'sh-d',
    requestId: 'hr1-restart',
    body: 'HOST_RESTART_RETRY',
  });
  assert.equal(mRestart.ok, true);
  await awaitAgentInputQueueSnapshotPersistence('sh-d');
  const liveD = h.maker.getSession('sh-d');
  liveD.send = async () => {
    throw new Error('HOST_RESTART_LAUNCH_FAIL');
  };
  await h.setBusy('sh-d', false);
  await settleUntil(() => h.coordinator.getProjection('sh-d').error !== null, 'host restart target failed');
  const beforeRestartRow = await h.store.getMessageById({ teamId: 'team-hr1', messageId: mRestart.message.id, callerSessionId: 'sh-a', callerRole: 'worker' });
  assert.equal(beforeRestartRow.message?.deliveryStatus, 'queued');
  await awaitAgentInputQueueSnapshotPersistence('sh-d');

  const { profileDir, ownerId } = h;
  await h.closeWithoutDelete();
  let releaseStopGate = null;
  let enteredPreStop = false;
  let preStopMsgId = '';
  const hRestart = await openHostHubEnv({
    profileDir,
    ownerId,
    enabled: true,
    onAfterTx: async (txArgs) => {
      if (txArgs.action === 'claimForDequeue' && preStopMsgId && txArgs.messageId === preStopMsgId && !enteredPreStop) {
        enteredPreStop = true;
        await new Promise((resolve) => {
          releaseStopGate = resolve;
        });
      }
    },
  });
  await hRestart.inputQueue.ensureQueueRestored('sh-d');
  hRestart.coordinator.resume('sh-d');
  await settleUntil(() => (hRestart.deliveredTurns.get('sh-d')?.length ?? 0) === 1, 'host restarted single delivered');
  assert.equal(hRestart.deliveredTurns.get('sh-d')[0].text.includes('HOST_RESTART_RETRY'), true);
  const afterRestartRow = await hRestart.store.getMessageById({ teamId: 'team-hr1', messageId: mRestart.message.id, callerSessionId: 'sh-a', callerRole: 'worker' });
  assert.equal(afterRestartRow.message?.deliveryStatus, 'accepted');

  seedSession(hRestart.rawDb, 'sh-e', 'worker');
  hRestart.rawDb
    .prepare(
      `INSERT OR IGNORE INTO orca_workers
        (id, team_id, session_id, status, label, role, execution_device_id, remote_session_id, created_at, updated_at)
       VALUES (?, ?, ?, 'idle', ?, 'worker', NULL, NULL, ?, ?)`,
    )
    .run('wh-e', 'team-hr1', 'sh-e', 'Eve', Date.now(), Date.now());
  await hRestart.hub.setTeamLinks({
    teamId: 'team-hr1',
    actor: 'lead',
    changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-e', action: 'connect' }],
  });
  await hRestart.setBusy('sh-e', true);
  const mPreStop = await hRestart.hub.sendPeerMessage({
    senderSessionId: 'sh-a',
    recipientSessionId: 'sh-e',
    requestId: 'hr1-pre-stop',
    body: 'HOST_PRE_HANDOFF_STOP',
  });
  assert.equal(mPreStop.ok, true);
  preStopMsgId = mPreStop.message.id;
  await awaitAgentInputQueueSnapshotPersistence('sh-e');
  await hRestart.setBusy('sh-e', false);
  await settleUntil(() => enteredPreStop, 'host pre-handoff stop entered');
  const stopDone = hRestart.coordinator.stop('sh-e', { keepQueue: true, pauseQueue: true });
  releaseStopGate?.();
  await stopDone;
  assert.equal((hRestart.deliveredTurns.get('sh-e') ?? []).length, 0);
  const preStopRow = await hRestart.store.getMessageById({ teamId: 'team-hr1', messageId: mPreStop.message.id, callerSessionId: 'sh-a', callerRole: 'worker' });
  assert.equal(preStopRow.message?.deliveryStatus, 'queued');
  hRestart.coordinator.resume('sh-e');
  await settleUntil(() => (hRestart.deliveredTurns.get('sh-e')?.length ?? 0) === 1, 'host delivered after pre-stop resume');
  const afterStopResumeRow = await hRestart.store.getMessageById({ teamId: 'team-hr1', messageId: mPreStop.message.id, callerSessionId: 'sh-a', callerRole: 'worker' });
  assert.equal(afterStopResumeRow.message?.deliveryStatus, 'accepted');
});

test('3.05-N review #2: Host delivers full merged draft once without restart when hub merge write failed on both dequeue and steer', async () => {
  let failDbMerge = false;
  let failClaim = false;
  const h = await openHostHubEnv({
    onWrapTx: (txArgs) => {
      if (failDbMerge && txArgs.action === 'mergeMessages') {
        throw new Error('HOST_HUB_MERGE_WRITE_FAILED');
      }
      if (failClaim && txArgs.action === 'claimForDequeue') {
        throw new Error('HOST_HUB_CLAIM_UNAVAILABLE');
      }
    },
  });
  seedTeam(h.rawDb, 'team-hr2', 'lead-hr2', [
    { workerId: 'wh-a', sessionId: 'sh-a', label: 'Alice' },
    { workerId: 'wh-b', sessionId: 'sh-b', label: 'Bob' },
    { workerId: 'wh-c', sessionId: 'sh-c', label: 'Carol' },
  ]);
  await h.hub.setTeamLinks({
    teamId: 'team-hr2',
    actor: 'lead',
    changes: [
      { memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' },
      { memberASessionId: 'sh-a', memberBSessionId: 'sh-c', action: 'connect' },
    ],
  });

  await h.setBusy('sh-b', true);
  const m1 = await h.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-b', requestId: 'hr2-1', body: 'HOST_OLD_1' });
  const m2 = await h.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-b', requestId: 'hr2-2', body: 'HOST_OLD_2' });
  const m3 = await h.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-b', requestId: 'hr2-3', body: 'HOST_OLD_3' });
  await awaitAgentInputQueueSnapshotPersistence('sh-b');

  failDbMerge = true;
  const resB = await h.hub.mergePeerQueuedMessages({
    callerSessionId: 'sh-a',
    targetSessionId: 'sh-b',
    messageIds: [m1.message.id, m2.message.id, m3.message.id],
    mergedBody: 'HOST_FULL_MERGED_LIVE_B',
  });
  failDbMerge = false;
  assert.equal(resB.ok, false);

  failClaim = true;
  await h.setBusy('sh-b', false);
  await settleUntil(() => h.coordinator.getProjection('sh-b').error !== null, 'host merged deferred while hub unavailable');
  assert.equal((h.deliveredTurns.get('sh-b') ?? []).length, 0);
  failClaim = false;

  await h.coordinator.retryLastError('sh-b');
  await settleUntil(() => (h.deliveredTurns.get('sh-b')?.length ?? 0) === 1, 'host live merged dequeue');
  assert.equal(h.deliveredTurns.get('sh-b')[0].text.includes('HOST_FULL_MERGED_LIVE_B'), true);
  assert.equal(h.deliveredTurns.get('sh-b')[0].text.includes('HOST_OLD_1'), false);
  const b1 = await h.store.getMessageById({ teamId: 'team-hr2', messageId: m1.message.id, callerSessionId: 'sh-a', callerRole: 'worker' });
  const b2 = await h.store.getMessageById({ teamId: 'team-hr2', messageId: m2.message.id, callerSessionId: 'sh-a', callerRole: 'worker' });
  const b3 = await h.store.getMessageById({ teamId: 'team-hr2', messageId: m3.message.id, callerSessionId: 'sh-a', callerRole: 'worker' });
  assert.equal(b1.message?.deliveryStatus, 'accepted');
  assert.equal(b1.message?.body, 'HOST_FULL_MERGED_LIVE_B');
  assert.equal(b2.message?.deliveryStatus, 'merged');
  assert.equal(b2.message?.mergedIntoMessageId, m1.message.id);
  assert.equal(b3.message?.deliveryStatus, 'merged');
  assert.equal(b3.message?.mergedIntoMessageId, m1.message.id);

  await h.setBusy('sh-c', true);
  const liveC = await h.startBusyTurn('sh-c');
  const s1 = await h.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-c', requestId: 'hr2-s1', body: 'HOST_STEER_OLD_1' });
  const s2 = await h.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-c', requestId: 'hr2-s2', body: 'HOST_STEER_OLD_2' });
  const s3 = await h.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-c', requestId: 'hr2-s3', body: 'HOST_STEER_OLD_3' });
  await awaitAgentInputQueueSnapshotPersistence('sh-c');

  failDbMerge = true;
  const resC = await h.hub.mergePeerQueuedMessages({
    callerSessionId: 'sh-a',
    targetSessionId: 'sh-c',
    messageIds: [s1.message.id, s2.message.id, s3.message.id],
    mergedBody: 'HOST_FULL_MERGED_STEER_C',
  });
  failDbMerge = false;
  assert.equal(resC.ok, false);

  const steeredPayloads = [];
  liveC.steer = async (payload) => {
    steeredPayloads.push(typeof payload === 'string' ? payload : JSON.stringify(payload));
  };
  const steered = await h.coordinator.steerControlInputWithOutcome(
    'sh-c',
    { queuedClientId: s1.message.id },
    { session: liveC, turnGeneration: liveC.getTurnGeneration?.() ?? 0 },
  );
  assert.deepEqual(steered, { kind: 'steered' });
  assert.equal(steeredPayloads.length, 1);
  assert.equal(steeredPayloads[0].includes('HOST_FULL_MERGED_STEER_C'), true);
  assert.equal(steeredPayloads[0].includes('HOST_STEER_OLD_1'), false);
  const c1 = await h.store.getMessageById({ teamId: 'team-hr2', messageId: s1.message.id, callerSessionId: 'sh-a', callerRole: 'worker' });
  const c2 = await h.store.getMessageById({ teamId: 'team-hr2', messageId: s2.message.id, callerSessionId: 'sh-a', callerRole: 'worker' });
  const c3 = await h.store.getMessageById({ teamId: 'team-hr2', messageId: s3.message.id, callerSessionId: 'sh-a', callerRole: 'worker' });
  assert.equal(c1.message?.deliveryStatus, 'accepted');
  assert.equal(c1.message?.body, 'HOST_FULL_MERGED_STEER_C');
  assert.equal(c2.message?.deliveryStatus, 'merged');
  assert.equal(c2.message?.mergedIntoMessageId, s1.message.id);
  assert.equal(c3.message?.deliveryStatus, 'merged');
  assert.equal(c3.message?.mergedIntoMessageId, s1.message.id);
});

test('3.04-N & 3.09-N review #3 & #6: Host queued-to-steer marks accepted before disconnect and omits void_notified_at when unhandled or failing', async () => {
  let failFinalize = false;
  const h = await openHostHubEnv({
    onWrapTx: (txArgs) => {
      if (failFinalize && txArgs.action === 'finalizeDelivery' && txArgs.nextStatus === 'accepted') {
        failFinalize = false;
        throw new Error('HOST_SQLITE_BUSY_CONFIRM');
      }
    },
  });
  seedTeam(h.rawDb, 'team-hr3', 'lead-hr3', [
    { workerId: 'wh-a', sessionId: 'sh-a', label: 'Alice' },
    { workerId: 'wh-b', sessionId: 'sh-b', label: 'Bob' },
  ]);
  await h.hub.setTeamLinks({
    teamId: 'team-hr3',
    actor: 'lead',
    changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' }],
  });
  const liveB = await h.startBusyTurn('sh-b');
  const m1 = await h.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-b', requestId: 'hr3-1', body: 'HOST_STEER_OK' });
  const m2 = await h.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-b', requestId: 'hr3-2', body: 'HOST_STEER_WRITE_FAIL' });
  const m3 = await h.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-b', requestId: 'hr3-3', body: 'HOST_STILL_QUEUED' });
  await awaitAgentInputQueueSnapshotPersistence('sh-b');
  liveB.steer = async () => undefined;

  assert.deepEqual(
    await h.coordinator.steerControlInputWithOutcome(
      'sh-b',
      { queuedClientId: m1.message.id },
      { session: liveB, turnGeneration: liveB.getTurnGeneration?.() ?? 0 },
    ),
    { kind: 'steered' },
  );
  failFinalize = true;
  assert.deepEqual(
    await h.coordinator.steerControlInputWithOutcome(
      'sh-b',
      { queuedClientId: m2.message.id },
      { session: liveB, turnGeneration: liveB.getTurnGeneration?.() ?? 0 },
    ),
    { kind: 'steered' },
  );

  await h.hub.setTeamLinks({
    teamId: 'team-hr3',
    actor: 'lead',
    changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'disconnect' }],
  });
  assert.deepEqual(h.voidNotices.map((n) => n.messageId), [m3.message.id]);
  const r1 = await h.store.getMessageById({ teamId: 'team-hr3', messageId: m1.message.id, callerSessionId: 'sh-a', callerRole: 'worker' });
  const r2 = await h.store.getMessageById({ teamId: 'team-hr3', messageId: m2.message.id, callerSessionId: 'sh-a', callerRole: 'worker' });
  const r3 = await h.store.getMessageById({ teamId: 'team-hr3', messageId: m3.message.id, callerSessionId: 'sh-a', callerRole: 'worker' });
  assert.equal(r1.message?.deliveryStatus, 'accepted');
  assert.equal(r2.message?.deliveryStatus, 'accepted');
  assert.equal(r3.message?.deliveryStatus, 'voided_disconnected');

  await h.hub.setTeamLinks({
    teamId: 'team-hr3',
    actor: 'lead',
    changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' }],
  });
  const mRace = await h.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-b', requestId: 'hr3-race', body: 'HOST_CONCURRENT_RACE' });
  const mRaceQueued = await h.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-b', requestId: 'hr3-race-q', body: 'HOST_CONCURRENT_QUEUED' });
  await awaitAgentInputQueueSnapshotPersistence('sh-b');
  const raceItem = h.coordinator.getQueueControlSnapshot('sh-b').pendingQueue.find((i) => i.clientId === mRace.message.id);
  assert.ok(raceItem);
  h.voidNotices.length = 0;
  await Promise.all([
    h.hub.confirmPeerMessageDelivered({ sessionId: 'sh-b', item: raceItem, mode: 'steer' }),
    h.hub.setTeamLinks({
      teamId: 'team-hr3',
      actor: 'lead',
      changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'disconnect' }],
    }),
  ]);
  const raceRow = await h.store.getMessageById({ teamId: 'team-hr3', messageId: mRace.message.id, callerSessionId: 'sh-a', callerRole: 'worker' });
  const raceQRow = await h.store.getMessageById({ teamId: 'team-hr3', messageId: mRaceQueued.message.id, callerSessionId: 'sh-a', callerRole: 'worker' });
  assert.equal(raceRow.message?.deliveryStatus, 'accepted');
  assert.equal(raceQRow.message?.deliveryStatus, 'voided_disconnected');
  assert.deepEqual(h.voidNotices.map((n) => n.messageId), [mRaceQueued.message.id]);

  const hNoCb = await openHostHubEnv({ omitVoidNoticeCallback: true });
  seedTeam(hNoCb.rawDb, 'team-hr6', 'lead-hr6', [
    { workerId: 'wh-a', sessionId: 'sh-a', label: 'Alice' },
    { workerId: 'wh-b', sessionId: 'sh-b', label: 'Bob' },
  ]);
  await hNoCb.hub.setTeamLinks({
    teamId: 'team-hr6',
    actor: 'lead',
    changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' }],
  });
  await hNoCb.setBusy('sh-b', true);
  const mNoCb = await hNoCb.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-b', requestId: 'hr6-nocb', body: 'No callback' });
  await hNoCb.hub.setTeamLinks({
    teamId: 'team-hr6',
    actor: 'lead',
    changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'disconnect' }],
  });
  const noCbRow = await hNoCb.store.getMessageById({ teamId: 'team-hr6', messageId: mNoCb.message.id, callerSessionId: 'sh-a', callerRole: 'worker' });
  assert.equal(noCbRow.message?.deliveryStatus, 'voided_disconnected');
  assert.equal(noCbRow.message?.voidNotifiedAt, null);
  const { profileDir: noCbDir, ownerId: noCbOwner } = hNoCb;
  await hNoCb.closeWithoutDelete();

  let failStampOnce = true;
  const recoveredIds = [];
  const hRec = await openHostHubEnv({
    profileDir: noCbDir,
    ownerId: noCbOwner,
    onWrapTx: (txArgs) => {
      if (failStampOnce && txArgs.action === 'markVoidNotified') {
        failStampOnce = false;
        throw new Error('HOST_CRASH_BEFORE_STAMP');
      }
    },
    notifyVoidedMessages: async (notices) => {
      for (const n of notices) recoveredIds.push(n.messageId);
    },
  });
  const crashFlush = await hRec.hub.flushPendingVoidNotices({ teamId: 'team-hr6' });
  assert.deepEqual(crashFlush.notifiedMessageIds, []);
  const afterCrash = await hRec.store.getMessageById({ teamId: 'team-hr6', messageId: mNoCb.message.id, callerSessionId: 'sh-a', callerRole: 'worker' });
  assert.equal(afterCrash.message?.voidNotifiedAt, null);

  const okFlush = await hRec.hub.flushPendingVoidNotices({ teamId: 'team-hr6' });
  assert.deepEqual(okFlush.notifiedMessageIds, [mNoCb.message.id]);
  const stamped = await hRec.store.getMessageById({ teamId: 'team-hr6', messageId: mNoCb.message.id, callerSessionId: 'sh-a', callerRole: 'worker' });
  assert.equal(typeof stamped.message?.voidNotifiedAt, 'number');
  const dupFlush = await hRec.hub.flushPendingVoidNotices({ teamId: 'team-hr6' });
  assert.deepEqual(dupFlush.notifiedMessageIds, []);
  assert.deepEqual(recoveredIds, [mNoCb.message.id, mNoCb.message.id]);

  const hFailCb = await openHostHubEnv({
    notifyVoidedMessages: async () => {
      throw new Error('HOST_VOID_CALLBACK_FAILED');
    },
  });
  seedTeam(hFailCb.rawDb, 'team-hr6b', 'lead-hr6b', [
    { workerId: 'wh-a', sessionId: 'sh-a', label: 'Alice' },
    { workerId: 'wh-b', sessionId: 'sh-b', label: 'Bob' },
  ]);
  await hFailCb.hub.setTeamLinks({
    teamId: 'team-hr6b',
    actor: 'lead',
    changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' }],
  });
  await hFailCb.setBusy('sh-b', true);
  const mFailCb = await hFailCb.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-b', requestId: 'hr6-failcb', body: 'Fail callback' });
  await hFailCb.hub.setTeamLinks({
    teamId: 'team-hr6b',
    actor: 'lead',
    changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'disconnect' }],
  });
  const failCbRow = await hFailCb.store.getMessageById({ teamId: 'team-hr6b', messageId: mFailCb.message.id, callerSessionId: 'sh-a', callerRole: 'worker' });
  assert.equal(failCbRow.message?.deliveryStatus, 'voided_disconnected');
  assert.equal(failCbRow.message?.voidNotifiedAt, null);
});

test('1.05-N / 1.08-N / 1.09-N review #4: Host preserves uncertain peer steer metadata and isolation across restart with flag ON and OFF', async () => {
  const h = await openHostHubEnv({ enabled: true });
  seedTeam(h.rawDb, 'team-hr4', 'lead-hr4', [
    { workerId: 'wh-a', sessionId: 'sh-a', label: 'Alice' },
    { workerId: 'wh-b', sessionId: 'sh-b', label: 'Bob' },
  ]);
  await h.hub.setTeamLinks({
    teamId: 'team-hr4',
    actor: 'lead',
    changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' }],
  });
  const qOrig = await h.hub.sendPeerMessage({ senderSessionId: 'sh-b', recipientSessionId: 'sh-a', requestId: 'hr4-q', body: 'Host Q' });
  const liveB = await h.startBusyTurn('sh-b');
  let capturedUuid;
  liveB.steer = async (_payload, opts) => {
    capturedUuid = opts?.messageUuid;
    throw new Error('Codex turn/steer did not acknowledge within 15000ms');
  };
  const unc = await h.hub.sendPeerMessage({
    senderSessionId: 'sh-a',
    recipientSessionId: 'sh-b',
    requestId: 'hr4-unc',
    delivery: 'steer',
    messageKind: 'reply',
    replyToMessageId: qOrig.message.id,
    body: 'Host uncertain reply',
  });
  assert.equal(unc.ok, false);
  const uncId = unc.record.id;
  const directUuid = capturedUuid;

  const qUnc = await h.hub.sendPeerMessage({
    senderSessionId: 'sh-a',
    recipientSessionId: 'sh-b',
    requestId: 'hr4-q-unc',
    delivery: 'queue',
    messageKind: 'reply',
    replyToMessageId: qOrig.message.id,
    body: 'Host queued uncertain reply',
  });
  assert.equal(qUnc.ok, true);
  await awaitAgentInputQueueSnapshotPersistence('sh-b');
  assert.deepEqual(
    await h.coordinator.steerControlInputWithOutcome(
      'sh-b',
      { queuedClientId: qUnc.message.id },
      { session: liveB, turnGeneration: liveB.getTurnGeneration?.() ?? 0 },
    ),
    { kind: 'uncertain', reason: 'STEER_UNCERTAIN', isolated: true },
  );
  const queuedUuid = capturedUuid;
  await awaitAgentInputQueueSnapshotPersistence('sh-b');
  const snap = await loadAgentInputQueueSnapshotState('sh-b');
  const uncItem = snap.items.find((i) => i.clientId === uncId);
  const qUncItem = snap.items.find((i) => i.clientId === qUnc.message.id);
  assert.equal(uncItem?.orcaPeerDelivery?.teamMessageId, uncId);
  assert.equal(uncItem?.orcaPeerDelivery?.linkEpoch, 1);
  assert.equal(uncItem?.orcaPeerDelivery?.replyToMessageId, qOrig.message.id);
  assert.equal(uncItem?.orcaPeerDelivery?.steerMessageUuid, directUuid);
  assert.equal(qUncItem?.orcaPeerDelivery?.teamMessageId, qUnc.message.id);
  assert.equal(qUncItem?.orcaPeerDelivery?.linkEpoch, 1);
  assert.equal(qUncItem?.orcaPeerDelivery?.replyToMessageId, qOrig.message.id);
  assert.equal(qUncItem?.orcaPeerDelivery?.steerMessageUuid, queuedUuid);

  const { profileDir, ownerId } = h;
  await h.closeWithoutDelete();

  let offTxCalls = 0;
  const hOff = await openHostHubEnv({
    profileDir,
    ownerId,
    enabled: false,
    onWrapTx: () => {
      offTxCalls += 1;
    },
  });
  await hOff.inputQueue.ensureQueueRestored('sh-b');
  assert.equal(offTxCalls, 0);
  assert.equal(hOff.coordinator.hasUncertainPeerSteerItem('sh-b', uncId), true);
  assert.equal(hOff.coordinator.hasUncertainPeerSteerItem('sh-b', qUnc.message.id), true);
  assert.equal(hOff.coordinator.isQueuePaused('sh-b'), false);
  await hOff.closeWithoutDelete();

  const hOn = await openHostHubEnv({ profileDir, ownerId, enabled: true });
  await hOn.inputQueue.ensureQueueRestored('sh-b');
  assert.equal(hOn.coordinator.hasUncertainPeerSteerItem('sh-b', uncId), true);
  assert.equal(hOn.coordinator.hasUncertainPeerSteerItem('sh-b', qUnc.message.id), true);
  assert.deepEqual(
    await hOn.coordinator.reconcileUncertainPeerSteer('sh-b', {
      clientId: uncId,
      messageUuid: 'wrong-host-uuid',
      sessionInstanceId: liveB.instanceId,
      turnGeneration: liveB.getTurnGeneration?.() ?? 0,
      outcome: 'confirmed',
    }),
    { applied: false, reason: 'uuid-mismatch' },
  );
  assert.deepEqual(
    await hOn.coordinator.reconcileUncertainPeerSteer('sh-b', {
      clientId: uncId,
      messageUuid: directUuid,
      sessionInstanceId: liveB.instanceId,
      turnGeneration: liveB.getTurnGeneration?.() ?? 0,
      outcome: 'confirmed',
    }),
    { applied: true, clientId: uncId, status: 'confirmed' },
  );
  const finalRow = await hOn.store.getMessageById({ teamId: 'team-hr4', messageId: uncId, callerSessionId: 'sh-a', callerRole: 'worker' });
  assert.equal(finalRow.message?.deliveryStatus, 'accepted');
  assert.equal(hOn.coordinator.hasUncertainPeerSteerItem('sh-b', qUnc.message.id), true);

  const followUp = await hOn.hub.sendPeerMessage({
    senderSessionId: 'sh-a',
    recipientSessionId: 'sh-b',
    requestId: 'hr4-followup',
    body: 'HOST_NORMAL_FOLLOWUP',
  });
  assert.equal(followUp.ok, true);
  await settleUntil(
    () => (hOn.deliveredTurns.get('sh-b') ?? []).some((t) => t.text.includes('HOST_NORMAL_FOLLOWUP')),
    'host follow-up runs while uncertain steer stays isolated',
  );
  assert.equal(hOn.coordinator.hasUncertainPeerSteerItem('sh-b', qUnc.message.id), true);

  await saveAgentInputQueueSnapshot('sh-a', [
    {
      clientId: 'otm_host_interrupted_batch',
      text: '[From Orca Peer Bob (message_id: otm_host_interrupted_batch)]\nInterrupted host batch',
      persistedContent: 'Interrupted host batch',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      permissionMode: 'default',
      workingDir: '/tmp/orca-pr3-host',
      chatMessage: { clientId: 'otm_host_interrupted_batch', role: 'user', content: 'Interrupted host batch' },
      createOpts: { agentKind: 'claude-code', model: 'claude-sonnet-4-6', workingDir: '/tmp/orca-pr3-host', permissionMode: 'default' },
      origin: { kind: 'orca', senderLabel: 'Bob', senderSessionId: 'sh-b', displayText: 'Interrupted host batch' },
      orcaPeerDelivery: { peerRole: 'peer', teamMessageId: 'otm_host_interrupted_batch', linkEpoch: 1 },
      orcaBatchDispatch: 'unconfirmed',
    },
  ]);
  await awaitAgentInputQueueSnapshotPersistence('sh-a');
  await hOn.closeWithoutDelete();

  let offBatchTxCalls = 0;
  const hBatchOff = await openHostHubEnv({
    profileDir,
    ownerId,
    enabled: false,
    onWrapTx: () => {
      offBatchTxCalls += 1;
    },
  });
  await hBatchOff.inputQueue.ensureQueueRestored('sh-a');
  assert.equal(offBatchTxCalls, 0);
  assert.equal(hBatchOff.coordinator.hasPendingQueueItem('sh-a', 'otm_host_interrupted_batch'), true);
});

test('3.07-N & 3.03-N review #5: real createHostOrca + createInputQueue delivers peer direct, queued dequeue, and queued-to-steer without Lead spoofing', async () => {
  const prevFlag = process.env.CINDY_ORCA_PEER_COLLAB;
  process.env.CINDY_ORCA_PEER_COLLAB = '1';
  const profileDir = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-orca-real-pr3-'));
  cleanupPaths.push(profileDir);
  const ownerId = `orca-real-pr3-${randomUUID().slice(0, 8)}`;
  configureAppDataDir(path.join(profileDir, 'app-data'));
  configureHostOwner({ userDataDir: profileDir, ownerId });

  const sharedProfile = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  let opened;
  try {
    const layout = hostRuntimeLayout();
    opened = await openOwnerDatabase({
      userDataDir: profileDir,
      ownerId,
      isPackaged: false,
      drizzleDir: layout.drizzleDir,
      sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH?.trim() || layout.sqliteVecPath,
    });
  } finally {
    if (sharedProfile !== undefined) process.env.XDT_OFFICIAL_SHARED_PROFILE = sharedProfile;
  }

  const dbClient = createDbClientForHandle({
    db: opened.db,
    drizzle: opened.drizzle,
    dispose: async () => opened.db.close(),
  });
  cleanupDbs.push(dbClient);
  setCurrentDbClient(dbClient, ownerId);

  try {
    const maker = createFakeMaker();
    const hub = { publish: () => {} };
    const persist = createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish: hub.publish });
    const maintenance = createMaintenanceDrain(idleMaintenanceSources(), () => {});
    const pendingSwitches = new Map();
    const provider = {
      id: 'prov-real',
      name: 'Fixture',
      engine: 'claude-code',
      configured: true,
      models: [{ id: 'claude-sonnet-4-6', name: 'Sonnet' }],
    };

    const readSession = async (id) => {
      const row = opened.db.prepare(`SELECT * FROM sessions WHERE id = ?`).get(id);
      if (!row) return null;
      return {
        id: row.id,
        title: row.title,
        status: row.status,
        agentKind: 'claude-code',
        model: row.model ?? 'claude-sonnet-4-6',
        effort: row.effort ?? 'medium',
        workingDir: row.working_dir ?? '/tmp/orca-pr3-host',
        providerId: row.provider_id ?? 'prov-real',
        permissionMode: row.permission_mode ?? 'default',
        planModeEnabled: false,
        orcaRole: row.orca_role ?? null,
        workspaceKind: row.workspace_kind ?? 'project',
      };
    };

    const deliveredBySession = new Map();
    const steeredBySession = new Map();
    const origCreate = maker.createSession.bind(maker);
    maker.createSession = async (opts) => {
      const session = await origCreate(opts);
      const origSteer = session.steer.bind(session);
      session.steer = async (payload, steerOpts) => {
        const list = steeredBySession.get(session.id) ?? [];
        list.push(typeof payload === 'string' ? payload : JSON.stringify(payload));
        steeredBySession.set(session.id, list);
        return origSteer(payload, steerOpts);
      };
      return session;
    };
    maker.onSent((sid) => {
      const s = maker.getSession(sid);
      const last = s?.sent.at(-1);
      if (last !== undefined) {
        const list = deliveredBySession.get(sid) ?? [];
        list.push(String(last));
        deliveredBySession.set(sid, list);
      }
    });

    let orcaRef = null;
    const input = createInputQueue({
      maintenance,
      getMaker: () => maker,
      getOwner: getCurrentDbClientSnapshot,
      getOrca: () => orcaRef,
      readSession,
      persistMessage: persist,
      readAuthorizationHistory: async () => [],
      statDirectory: async () => ({ isDirectory: () => true }),
      hub,
      persistQueueSnapshot: saveAgentInputQueueSnapshot,
      loadQueueSnapshot: loadAgentInputQueueSnapshotState,
      getPersistedClientIds: getPersistedInputClientIds,
      readPersistedInputReceipts: readPersistedInputReceiptStates,
      loadClearBoundary: async () => null,
      assertProviderExecutionSupported() {},
      admitLocalRoute: async () => {},
    });
    cleanupQueues.push(input);

    const orca = createHostOrca({
      captureNewWork: maintenance.captureAdmission,
      profileDir,
      ownerDir: profileDir,
      current: () => getActiveAppSession().dataOwnerId === ownerId,
      getMaker: () => maker,
      input,
      selection: { admitLocalRoute: async () => {}, assertReviewSettingsUnlocked: async () => {}, pendingSwitches },
      modelGroups: {},
      readProviderViews: async () => [provider],
      assertProviderExecutionSupported() {},
      readClaudeApiKey: () => null,
      admitPluginEngine: () => { throw new Error('no plugin engine'); },
      selfDeviceId: () => 'host-real',
      remoteInvoke: async () => { throw new Error('no remote'); },
      listDevices: () => [],
      hasConfirmationChannel: () => false,
      t: (k) => k,
      publish: hub.publish,
    });
    orcaRef = orca;
    await orca.initialize();
    const compactions = [];
    bindOrcaTeamStoreOutput({
      broadcastSessionPatch: () => {},
      compactSessionToolResults: async (input) => {
        compactions.push(input);
      },
    });

    seedTeam(opened.db, 'team-real', 'lead-real', [
      { workerId: 'wr-a', sessionId: 'sr-a', label: 'DevA' },
      { workerId: 'wr-b', sessionId: 'sr-b', label: 'DevB' },
      { workerId: 'wr-c', sessionId: 'sr-c', label: 'UnlinkedC' },
    ]);

    const unlinked = await orca.peerCollabHub.sendPeerMessage({
      senderSessionId: 'sr-c',
      recipientSessionId: 'sr-b',
      requestId: 'real-unlinked',
      body: 'UNLINKED_MUST_FAIL',
    });
    assert.equal(unlinked.ok, false);
    assert.equal((deliveredBySession.get('sr-b') ?? []).length, 0);

    const conn = await orca.peerCollabHub.setTeamLinks({
      teamId: 'team-real',
      actor: 'lead',
      changes: [{ memberASessionId: 'sr-a', memberBSessionId: 'sr-b', action: 'connect' }],
    });
    assert.equal(conn.ok, true);

    const directRes = await orca.peerCollabHub.sendPeerMessage({
      senderSessionId: 'sr-a',
      recipientSessionId: 'sr-b',
      requestId: 'real-direct-1',
      body: 'REAL_HOST_DIRECT_PEER',
    });
    assert.equal(directRes.ok, true, JSON.stringify(directRes));
    await settleUntil(() => (deliveredBySession.get('sr-b')?.length ?? 0) === 1, 'real host direct peer arrived');
    assert.equal(deliveredBySession.get('sr-b')[0].includes('REAL_HOST_DIRECT_PEER'), true);

    const queuedRes = await orca.peerCollabHub.sendPeerMessage({
      senderSessionId: 'sr-a',
      recipientSessionId: 'sr-b',
      requestId: 'real-queued-2',
      body: 'REAL_HOST_QUEUED_PEER',
    });
    assert.equal(queuedRes.ok, true, JSON.stringify(queuedRes));
    assert.equal(queuedRes.dispatchMode, 'queued');

    const steerRes = await orca.peerCollabHub.sendPeerMessage({
      senderSessionId: 'sr-a',
      recipientSessionId: 'sr-b',
      requestId: 'real-qsteer-3',
      body: 'REAL_HOST_PROMOTE_STEER',
    });
    assert.equal(steerRes.ok, true, JSON.stringify(steerRes));
    await awaitAgentInputQueueSnapshotPersistence('sr-b');

    const liveB = maker.getSession('sr-b');
    assert.ok(liveB && liveB.isTurnRunning());
    const promoted = await input.steer(
      'sr-b',
      {
        clientId: steerRes.message.id,
        text: steerRes.message.body,
        stored: true,
      },
      undefined,
      { removeFromQueue: true },
    );
    assert.equal(promoted, true);
    assert.equal((steeredBySession.get('sr-b') ?? []).some((txt) => txt.includes('REAL_HOST_PROMOTE_STEER')), true);
    const steeredRow = await orca.peerCollabHub.listTeamMessages({
      teamId: 'team-real',
      callerSessionId: 'lead-real',
    });
    assert.equal(steeredRow.ok, true);
    assert.equal(steeredRow.messages.find((m) => m.id === steerRes.message.id)?.deliveryStatus, 'accepted');

    liveB.emit({ type: 'done' });
    await settleUntil(
      () => (deliveredBySession.get('sr-b') ?? []).some((txt) => txt.includes('REAL_HOST_QUEUED_PEER')),
      'real host busy->dequeue peer arrived',
    );
    assert.equal(
      (deliveredBySession.get('sr-b') ?? []).some((txt) => txt.includes('REAL_HOST_QUEUED_PEER')),
      true,
    );
    const afterDequeueRows = await orca.peerCollabHub.listTeamMessages({
      teamId: 'team-real',
      callerSessionId: 'lead-real',
    });
    assert.equal(afterDequeueRows.messages.find((m) => m.id === queuedRes.message.id)?.deliveryStatus, 'accepted');

    const queuedBeforeDisconnect = await orca.peerCollabHub.sendPeerMessage({
      senderSessionId: 'sr-a',
      recipientSessionId: 'sr-b',
      requestId: 'real-disconnect-4',
      body: 'REAL_HOST_BEFORE_DISCONNECT',
    });
    assert.equal(queuedBeforeDisconnect.ok, true);
    assert.equal(queuedBeforeDisconnect.dispatchMode, 'queued');
    await orca.peerCollabHub.setTeamLinks({
      teamId: 'team-real',
      actor: 'lead',
      changes: [{ memberASessionId: 'sr-a', memberBSessionId: 'sr-b', action: 'disconnect' }],
    });
    const afterDisconnect = await orca.peerCollabHub.sendPeerMessage({
      senderSessionId: 'sr-a',
      recipientSessionId: 'sr-b',
      requestId: 'real-after-disconnect-5',
      body: 'REAL_HOST_MUST_BLOCK_DISCONNECTED',
    });
    assert.equal(afterDisconnect.ok, false);
    assert.equal(afterDisconnect.errorCode, 'LINK_NOT_ACTIVE');
    liveB.emit({ type: 'done' });
    assert.equal(
      (deliveredBySession.get('sr-b') ?? []).some((txt) => txt.includes('REAL_HOST_BEFORE_DISCONNECT')),
      false,
    );
    const liveABeforeLead = maker.getSession('sr-a');
    if (liveABeforeLead?.isTurnRunning?.()) {
      liveABeforeLead.emit({ type: 'done', source: 'claude-code' });
    }

    const leadDispatch = await orca.team.sendToWorker({
      callerLeadSessionId: 'lead-real',
      targetSessionId: 'sr-a',
      message: 'REAL_HOST_LEAD_TASK',
    });
    assert.equal(leadDispatch.ok, true, JSON.stringify(leadDispatch));
    await settleUntil(
      () => (deliveredBySession.get('sr-a') ?? []).some((txt) => txt.includes('REAL_HOST_LEAD_TASK')),
      'real host legacy Lead dispatch works',
    );
    const liveA = maker.getSession('sr-a');
    assert.ok(liveA);
    liveA.emit({ type: 'text', source: 'claude-code', data: { text: 'REAL_HOST_WORKER_REPORT_TO_LEAD' } });
    liveA.emit({ type: 'done', source: 'claude-code' });
    await settleUntil(
      () => (deliveredBySession.get('lead-real') ?? []).some((txt) => txt.includes('REAL_HOST_WORKER_REPORT_TO_LEAD')),
      'real host legacy Worker->Lead report arrives',
    );
    const adoptRes = await orca.peerCollabHub.recordLeadReportAdoption({
      teamId: 'team-real',
      reporterSessionId: 'sr-b',
      leadSessionId: 'lead-real',
      reportId: 'real-host-report-1',
      adoptedMessageIds: [directRes.message.id, queuedRes.message.id],
      summary: 'Adopted real host peer evidence',
    });
    assert.equal(adoptRes.ok, true);
    assert.equal(adoptRes.message.linkEpoch, null);
    const readAdopt = await orca.peerCollabHub.getLeadReportAdoption({
      teamId: 'team-real',
      reportId: 'real-host-report-1',
    });
    assert.equal(readAdopt.ok, true);
    assert.deepEqual(readAdopt.adoptedMessages.map((m) => m.id), [directRes.message.id, queuedRes.message.id]);

    const reconnectForArchive = await orca.peerCollabHub.setTeamLinks({
      teamId: 'team-real',
      actor: 'user',
      changes: [{ memberASessionId: 'sr-a', memberBSessionId: 'sr-b', action: 'connect' }],
    });
    assert.equal(reconnectForArchive.ok, true);
    const liveBAfterDisconnect = maker.getSession('sr-b');
    if (liveBAfterDisconnect?.isTurnRunning()) {
      liveBAfterDisconnect.emit({ type: 'done' });
    }
    await settleUntil(() => !input.isTurnRunning('sr-b'), 'sr-b idle before archive guard send');
    const activeForArchive = await orca.peerCollabHub.sendPeerMessage({
      senderSessionId: 'sr-a',
      recipientSessionId: 'sr-b',
      requestId: 'real-archive-active-1',
      body: 'REAL_HOST_ARCHIVE_ACTIVE',
    });
    assert.equal(activeForArchive.ok, true, JSON.stringify(activeForArchive));
    await settleUntil(
      () => (deliveredBySession.get('sr-b') ?? []).some((txt) => txt.includes('REAL_HOST_ARCHIVE_ACTIVE')),
      `real host active message before archive arrived (${activeForArchive.dispatchMode})`,
    );
    const queuedForArchive = await orca.peerCollabHub.sendPeerMessage({
      senderSessionId: 'sr-a',
      recipientSessionId: 'sr-b',
      requestId: 'real-archive-queued-2',
      body: 'REAL_HOST_ARCHIVE_QUEUED',
    });
    assert.equal(queuedForArchive.ok, true);
    assert.equal(queuedForArchive.dispatchMode, 'queued');

    let staleBeforeCalls = 0;
    const staleArchiveCheck = () => {
      throw new Error('stale archive authority');
    };
    await assert.rejects(
      () =>
        orca.team.archiveWorker({
          callerLeadSessionId: 'lead-real',
          workerId: 'wr-b',
          assertCurrent: staleArchiveCheck,
          beforeArchive: async () => {
            staleBeforeCalls += 1;
            if (staleBeforeCalls >= 5) throw new Error('stale archive beforeMutation');
          },
        }),
      /stale archive/,
    );
    const afterStaleArchive = await orca.peerCollabHub.listTeamMessages({
      teamId: 'team-real',
      callerSessionId: 'lead-real',
    });
    assert.equal(
      afterStaleArchive.messages.find((m) => m.id === queuedForArchive.message.id)?.deliveryStatus,
      'queued',
    );
    assert.equal(
      input.orcaCoordinator().getQueueControlSnapshot('sr-b').pendingQueue.some((item) => item.clientId === queuedForArchive.message.id),
      true,
    );

    const liveArchiveCheck = () => {};
    const validArchive = await orca.team.archiveWorker({
      callerLeadSessionId: 'lead-real',
      workerId: 'wr-b',
      assertCurrent: liveArchiveCheck,
      beforeArchive: async () => {
        liveArchiveCheck();
      },
    });
    assert.equal(validArchive.ok, true, JSON.stringify(validArchive));
    const archiveCompaction = compactions.at(-1);
    assert.equal(archiveCompaction?.sessionId, 'sr-b');
    assert.equal(archiveCompaction?.assertCurrent, liveArchiveCheck);
    assert.doesNotThrow(archiveCompaction.assertCurrent);
    const afterValidArchive = await orca.peerCollabHub.listTeamMessages({
      teamId: 'team-real',
      callerSessionId: 'lead-real',
    });
    assert.equal(
      afterValidArchive.messages.find((m) => m.id === queuedForArchive.message.id)?.deliveryStatus,
      'voided_disconnected',
    );
    assert.equal(
      input.orcaCoordinator().getQueueControlSnapshot('sr-b').pendingQueue.some((item) => item.clientId === queuedForArchive.message.id),
      false,
    );
  } finally {
    if (prevFlag === undefined) delete process.env.CINDY_ORCA_PEER_COLLAB;
    else process.env.CINDY_ORCA_PEER_COLLAB = prevFlag;
  }
});

test('3.04-N & 3.09-N review #3b: Host protects in-flight direct/turn/steer handoffs and reopen-after-confirm-failure across disconnect and archive, while voiding definite failures', async () => {
  for (const omitVoidNoticeCallback of [true, false]) {
    const hDirect = await openHostHubEnv({ omitVoidNoticeCallback });
    seedTeam(hDirect.rawDb, 'team-h3b-dir', 'lead-h3b-dir', [
      { workerId: 'wh-a', sessionId: 'sh-a', label: 'Alice' },
      { workerId: 'wh-b', sessionId: 'sh-b', label: 'Bob' },
    ]);
    await hDirect.hub.setTeamLinks({
      teamId: 'team-h3b-dir',
      actor: 'lead',
      changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' }],
    });
    const liveDir = await hDirect.maker.createSession({
      id: 'sh-b',
      agentKind: 'claude-code',
      workingDir: '/tmp/orca-pr3-host',
      model: 'claude-sonnet-4-6',
      permissionMode: 'default',
    });
    const origDirSend = liveDir.send.bind(liveDir);
    let dirReceived = false;
    let releaseDir = null;
    const dirGate = new Promise((resolve) => {
      releaseDir = resolve;
    });
    liveDir.send = async (payload, sendOpts) => {
      const receipt = await origDirSend(payload, sendOpts);
      dirReceived = true;
      await dirGate;
      return receipt;
    };
    const pendingDirect = hDirect.hub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-b',
      requestId: 'h3b-direct',
      body: 'HOST_DIRECT_AFTER_RECEIVE',
    });
    let dirInterim;
    let dirPendingBeforeRelease = -1;
    try {
      await settleUntil(() => dirReceived, 'host direct fake engine recorded receipt');
      assert.equal((hDirect.deliveredTurns.get('sh-b') ?? []).some((t) => t.text.includes('HOST_DIRECT_AFTER_RECEIVE')), true);
      const disc = await hDirect.hub.setTeamLinks({
        teamId: 'team-h3b-dir',
        actor: 'user',
        changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'disconnect' }],
      });
      assert.equal(disc.ok, true);
      dirInterim = hDirect.rawDb.prepare(`SELECT id, delivery_status FROM orca_team_messages WHERE request_id = 'h3b-direct'`).get();
      dirPendingBeforeRelease = (await hDirect.store.listPendingVoidNotices({ teamId: 'team-h3b-dir' })).length;
    } finally {
      releaseDir?.();
    }
    const dirOut = await pendingDirect;
    assert.equal(dirOut.ok, true);
    assert.equal(dirOut.dispatchMode, 'dispatched');
    assert.notEqual(dirInterim.delivery_status, 'voided_disconnected');
    assert.equal(dirPendingBeforeRelease, 0);
    assert.equal(hDirect.voidNotices.filter((n) => n.messageId === dirInterim.id).length, 0);
    const dirFinal = await hDirect.store.getMessageById({ teamId: 'team-h3b-dir', messageId: dirInterim.id, callerSessionId: 'sh-a', callerRole: 'worker' });
    assert.equal(dirFinal.message?.deliveryStatus, 'accepted');
    assert.equal(dirFinal.message?.voidNotifiedAt, null);
  }

  for (const channel of ['turn', 'steer']) {
    for (const omitVoidNoticeCallback of [true, false]) {
      const h = await openHostHubEnv({ omitVoidNoticeCallback });
      seedTeam(h.rawDb, 'team-h3b-inf', 'lead-h3b-inf', [
        { workerId: 'wh-a', sessionId: 'sh-a', label: 'Alice' },
        { workerId: 'wh-b', sessionId: 'sh-b', label: 'Bob' },
      ]);
      await h.hub.setTeamLinks({
        teamId: 'team-h3b-inf',
        actor: 'lead',
        changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' }],
      });
      const liveB = channel === 'steer' ? await h.startBusyTurn('sh-b') : (await h.setBusy('sh-b', true), h.maker.getSession('sh-b'));
      const queued = await h.hub.sendPeerMessage({
        senderSessionId: 'sh-a',
        recipientSessionId: 'sh-b',
        requestId: `h3b-${channel}`,
        body: `HOST_${channel.toUpperCase()}_AFTER_RECEIVE`,
      });
      assert.equal(queued.ok, true);
      assert.equal(queued.dispatchMode, 'queued');
      await awaitAgentInputQueueSnapshotPersistence('sh-b');
      const id = queued.message.id;
      let received = false;
      let release = null;
      const gate = new Promise((resolve) => {
        release = resolve;
      });
      const steeredTexts = [];
      if (channel === 'turn') {
        const origSend = liveB.send.bind(liveB);
        liveB.send = async (payload, sendOpts) => {
          const r = await origSend(payload, sendOpts);
          received = true;
          await gate;
          return r;
        };
      } else {
        liveB.steer = async (payload) => {
          steeredTexts.push(typeof payload === 'string' ? payload : JSON.stringify(payload));
          received = true;
          await gate;
        };
      }
      const actionPromise =
        channel === 'steer'
          ? h.coordinator.steerControlInputWithOutcome('sh-b', { queuedClientId: id }, { session: liveB, turnGeneration: liveB.getTurnGeneration?.() ?? 0 })
          : h.setBusy('sh-b', false);
      let interimStatus = '';
      let pendingDuringFlight = -1;
      try {
        await settleUntil(() => received, `host ${channel} recorded receipt`);
        if (channel === 'turn') {
          assert.equal((h.deliveredTurns.get('sh-b') ?? []).some((t) => t.text.includes('HOST_TURN_AFTER_RECEIVE')), true);
        } else {
          assert.equal(steeredTexts.some((t) => t.includes('HOST_STEER_AFTER_RECEIVE')), true);
        }
        const disc = await h.hub.setTeamLinks({
          teamId: 'team-h3b-inf',
          actor: 'user',
          changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'disconnect' }],
        });
        assert.equal(disc.ok, true);
        interimStatus = h.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(id).delivery_status;
        pendingDuringFlight = (await h.store.listPendingVoidNotices({ teamId: 'team-h3b-inf' })).filter((r) => r.id === id).length;
      } finally {
        release?.();
      }
      await actionPromise;
      await settleUntil(
        () => h.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(id).delivery_status === 'accepted',
        `host ${channel} confirmed accepted`,
      );
      assert.notEqual(interimStatus, 'voided_disconnected');
      assert.equal(pendingDuringFlight, 0);
      assert.equal(h.voidNotices.filter((n) => n.messageId === id).length, 0);
      assert.equal((await h.store.listPendingVoidNotices({ teamId: 'team-h3b-inf' })).filter((r) => r.id === id).length, 0);
    }
  }

  for (const channel of ['turn', 'steer']) {
    const hFail = await openHostHubEnv({});
    seedTeam(hFail.rawDb, 'team-h3b-fail', 'lead-h3b-fail', [
      { workerId: 'wh-a', sessionId: 'sh-a', label: 'Alice' },
      { workerId: 'wh-b', sessionId: 'sh-b', label: 'Bob' },
    ]);
    await hFail.hub.setTeamLinks({
      teamId: 'team-h3b-fail',
      actor: 'lead',
      changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' }],
    });
    const liveB = channel === 'steer' ? await hFail.startBusyTurn('sh-b') : (await hFail.setBusy('sh-b', true), hFail.maker.getSession('sh-b'));
    const qFail = await hFail.hub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-b',
      requestId: `h3b-fail-${channel}`,
      body: `HOST_EXPLICIT_REJECT_${channel.toUpperCase()}`,
    });
    await awaitAgentInputQueueSnapshotPersistence('sh-b');
    const id = qFail.message.id;
    let entered = false;
    let release = null;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    if (channel === 'turn') {
      liveB.send = async () => {
        entered = true;
        await gate;
        throw new Error('HOST_EXPLICIT_LAUNCH_REJECTED');
      };
    } else {
      liveB.steer = async () => {
        entered = true;
        await gate;
        throw Object.assign(new Error('[STEER_REJECTED] engine rejected steer'), { code: 'STEER_REJECTED' });
      };
    }
    const pending =
      channel === 'steer'
        ? hFail.coordinator.steerControlInputWithOutcome('sh-b', { queuedClientId: id }, { session: liveB, turnGeneration: liveB.getTurnGeneration?.() ?? 0 })
        : hFail.setBusy('sh-b', false);
    let interimStatus = '';
    try {
      await settleUntil(() => entered, `host reject ${channel} entered`);
      await hFail.hub.setTeamLinks({
        teamId: 'team-h3b-fail',
        actor: 'user',
        changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'disconnect' }],
      });
      interimStatus = hFail.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(id).delivery_status;
    } finally {
      release?.();
    }
    await pending;
    await settleUntil(
      () => {
        const row = hFail.rawDb.prepare(`SELECT delivery_status, void_notified_at FROM orca_team_messages WHERE id = ?`).get(id);
        return row.delivery_status === 'voided_disconnected' && row.void_notified_at !== null;
      },
      `host definite fail ${channel} settled voided_disconnected and notified`,
    );
    assert.notEqual(interimStatus, 'voided_disconnected');
    assert.equal(hFail.voidNotices.filter((n) => n.messageId === id).length, 1);
    assert.equal(hFail.coordinator.hasPendingQueueItem('sh-b', id), false);
  }

  for (const omitVoidNoticeCallback of [true, false]) {
    let confirmFailed = 0;
    const hReopen = await openHostHubEnv({
      omitVoidNoticeCallback,
      onWrapTx: (txArgs) => {
        if (txArgs.action === 'finalizeDelivery' && txArgs.nextStatus === 'accepted') {
          confirmFailed += 1;
          throw new Error('HOST_CONFIRM_BUSY');
        }
      },
    });
    seedTeam(hReopen.rawDb, 'team-h3b-reopen', 'lead-h3b-reopen', [
      { workerId: 'wh-a', sessionId: 'sh-a', label: 'Alice' },
      { workerId: 'wh-b', sessionId: 'sh-b', label: 'Bob' },
      { workerId: 'wh-c', sessionId: 'sh-c', label: 'Carol' },
    ]);
    await hReopen.hub.setTeamLinks({
      teamId: 'team-h3b-reopen',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' },
        { memberASessionId: 'sh-a', memberBSessionId: 'sh-c', action: 'connect' },
      ],
    });
    await hReopen.setBusy('sh-b', true);
    await hReopen.setBusy('sh-c', true);
    const mDisc = await hReopen.hub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-b',
      requestId: 'h3b-reopen-disc',
      body: 'HOST_REOPEN_CONFIRM_FAIL_DISC',
    });
    const mArch = await hReopen.hub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-c',
      requestId: 'h3b-reopen-arch',
      body: 'HOST_REOPEN_CONFIRM_FAIL_ARCH',
    });
    await awaitAgentInputQueueSnapshotPersistence('sh-b');
    await awaitAgentInputQueueSnapshotPersistence('sh-c');
    await hReopen.setBusy('sh-b', false);
    await hReopen.setBusy('sh-c', false);
    await settleUntil(() => confirmFailed >= 2, 'host confirm failures recorded');
    await awaitAgentInputQueueSnapshotPersistence('sh-b');
    await awaitAgentInputQueueSnapshotPersistence('sh-c');
    const { profileDir, ownerId } = hReopen;
    await hReopen.closeWithoutDelete();

    const hReopened = await openHostHubEnv({ profileDir, ownerId, omitVoidNoticeCallback });
    await hReopened.inputQueue.ensureQueueRestored('sh-b');
    await hReopened.inputQueue.ensureQueueRestored('sh-c');
    await hReopened.hub.setTeamLinks({
      teamId: 'team-h3b-reopen',
      actor: 'user',
      changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'disconnect' }],
    });
    await hReopened.hub.handleWorkerArchivedOrRemoved({
      teamId: 'team-h3b-reopen',
      workerSessionId: 'sh-c',
    });
    const rowDisc = await hReopened.store.getMessageById({ teamId: 'team-h3b-reopen', messageId: mDisc.message.id, callerSessionId: 'sh-a', callerRole: 'worker' });
    const rowArch = await hReopened.store.getMessageById({ teamId: 'team-h3b-reopen', messageId: mArch.message.id, callerSessionId: 'sh-a', callerRole: 'worker' });
    assert.equal(rowDisc.message?.deliveryStatus, 'accepted');
    assert.equal(rowArch.message?.deliveryStatus, 'accepted');
    assert.equal(hReopened.voidNotices.length, 0);
    assert.equal((await hReopened.store.listPendingVoidNotices({ teamId: 'team-h3b-reopen' })).length, 0);
  }

  const hPrep = await openHostHubEnv({ omitVoidNoticeCallback: true });
  seedTeam(hPrep.rawDb, 'team-h3b-prep', 'lead-h3b-prep', [
    { workerId: 'wh-a', sessionId: 'sh-a', label: 'Alice' },
    { workerId: 'wh-b', sessionId: 'sh-b', label: 'Bob' },
    { workerId: 'wh-c', sessionId: 'sh-c', label: 'Carol' },
  ]);
  await hPrep.hub.setTeamLinks({
    teamId: 'team-h3b-prep',
    actor: 'lead',
    changes: [
      { memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' },
      { memberASessionId: 'sh-a', memberBSessionId: 'sh-c', action: 'connect' },
    ],
  });
  await hPrep.setBusy('sh-b', true);
  await hPrep.setBusy('sh-c', true);
  const mPrep = await hPrep.hub.sendPeerMessage({
    senderSessionId: 'sh-a',
    recipientSessionId: 'sh-b',
    requestId: 'h3b-prep-user-row',
    body: 'HOST_PREPARING_ROW_ONLY',
  });
  const mQueuedForSenderArch = await hPrep.hub.sendPeerMessage({
    senderSessionId: 'sh-a',
    recipientSessionId: 'sh-c',
    requestId: 'h3b-sender-arch',
    body: 'HOST_SENDER_ARCHIVE_VOID',
  });
  await awaitAgentInputQueueSnapshotPersistence('sh-b');
  await awaitAgentInputQueueSnapshotPersistence('sh-c');
  hPrep.rawDb
    .prepare(`INSERT OR IGNORE INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, 'user', ?, ?)`)
    .run(randomUUID(), mPrep.message.id, 'sh-b', 'HOST_PREPARING_ROW_ONLY', Date.now());
  await hPrep.hub.setTeamLinks({
    teamId: 'team-h3b-prep',
    actor: 'user',
    changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'disconnect' }],
  });
  const prepRow = await hPrep.store.getMessageById({ teamId: 'team-h3b-prep', messageId: mPrep.message.id, callerSessionId: 'sh-a', callerRole: 'worker' });
  assert.equal(prepRow.message?.deliveryStatus, 'uncertain');
  assert.equal((await hPrep.store.listPendingVoidNotices({ teamId: 'team-h3b-prep' })).filter((r) => r.id === mPrep.message.id).length, 0);

  await hPrep.hub.handleWorkerArchivedOrRemoved({ teamId: 'team-h3b-prep', workerSessionId: 'sh-a' });
  const senderArchRow = await hPrep.store.getMessageById({ teamId: 'team-h3b-prep', messageId: mQueuedForSenderArch.message.id, callerSessionId: 'sh-a', callerRole: 'worker' });
  assert.equal(senderArchRow.message?.deliveryStatus, 'voided_disconnected');
  assert.equal((await hPrep.store.listPendingVoidNotices({ teamId: 'team-h3b-prep' })).filter((r) => r.id === mQueuedForSenderArch.message.id).length, 1);
});

test('3.04-N & 3.09-N review #3c: real Host assertQueuedExecution rejection, first-send uncertain receipt, and voided/cancelled retry non-success', async () => {
  const prevFlag = process.env.CINDY_ORCA_PEER_COLLAB;
  process.env.CINDY_ORCA_PEER_COLLAB = '1';
  const openRealHostEnv = async (envOpts = {}) => {
    const profileDir = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-orca-pr3-3c-'));
    cleanupPaths.push(profileDir);
    const ownerId = `orca-pr3-3c-${randomUUID().slice(0, 8)}`;
    configureAppDataDir(path.join(profileDir, 'app-data'));
    configureHostOwner({ userDataDir: profileDir, ownerId });
    const sharedProfile = process.env.XDT_OFFICIAL_SHARED_PROFILE;
    delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
    let opened;
    try {
      const layout = hostRuntimeLayout();
      opened = await openOwnerDatabase({
        userDataDir: profileDir,
        ownerId,
        isPackaged: false,
        drizzleDir: layout.drizzleDir,
        sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH?.trim() || layout.sqliteVecPath,
      });
    } finally {
      if (sharedProfile !== undefined) process.env.XDT_OFFICIAL_SHARED_PROFILE = sharedProfile;
    }
    const dbClient = createDbClientForHandle({
      db: opened.db,
      drizzle: opened.drizzle,
      dispose: async () => opened.db.close(),
    });
    cleanupDbs.push(dbClient);
    setCurrentDbClient(dbClient, ownerId);

    const maker = createFakeMaker();
    const hub = { publish: () => {} };
    const persist = createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish: hub.publish });
    const maintenance = createMaintenanceDrain(idleMaintenanceSources(), () => {});
    const pendingSwitches = new Map();
    const provider = {
      id: 'prov-3c',
      name: 'Fixture',
      engine: 'claude-code',
      configured: true,
      models: [{ id: 'claude-sonnet-4-6', name: 'Sonnet' }],
    };
    const readSession = async (id) => {
      const row = opened.db.prepare(`SELECT * FROM sessions WHERE id = ?`).get(id);
      if (!row) return null;
      return {
        id: row.id,
        title: row.title,
        status: row.status,
        agentKind: 'claude-code',
        model: row.model ?? 'claude-sonnet-4-6',
        effort: row.effort ?? 'medium',
        workingDir: row.working_dir ?? '/tmp/orca-pr3-host',
        providerId: row.provider_id ?? 'prov-3c',
        permissionMode: row.permission_mode ?? 'default',
        planModeEnabled: false,
        orcaRole: row.orca_role ?? null,
        workspaceKind: row.workspace_kind ?? 'project',
      };
    };
    const deliveredBySession = new Map();
    maker.onSent((sid) => {
      const s = maker.getSession(sid);
      const last = s?.sent.at(-1);
      if (last !== undefined) {
        const list = deliveredBySession.get(sid) ?? [];
        list.push(String(last));
        deliveredBySession.set(sid, list);
      }
    });
    let orcaRef = null;
    const input = createInputQueue({
      maintenance,
      getMaker: () => maker,
      getOwner: getCurrentDbClientSnapshot,
      getOrca: () => orcaRef,
      readSession,
      persistMessage: persist,
      readAuthorizationHistory: async () => [],
      statDirectory: async () => ({ isDirectory: () => true }),
      hub,
      persistQueueSnapshot: async (sid, items, stopped, paused) => {
        if (envOpts.onBeforeSaveSnapshot) await envOpts.onBeforeSaveSnapshot(sid, items);
        await saveAgentInputQueueSnapshot(sid, items, stopped, paused);
      },
      loadQueueSnapshot: loadAgentInputQueueSnapshotState,
      getPersistedClientIds: getPersistedInputClientIds,
      readPersistedInputReceipts: readPersistedInputReceiptStates,
      loadClearBoundary: async () => null,
      assertProviderExecutionSupported() {},
      admitLocalRoute: async () => {},
    });
    cleanupQueues.push(input);

    const orca = createHostOrca({
      captureNewWork: maintenance.captureAdmission,
      profileDir,
      ownerDir: profileDir,
      current: () => getActiveAppSession().dataOwnerId === ownerId,
      getMaker: () => maker,
      input,
      selection: { admitLocalRoute: async () => {}, assertReviewSettingsUnlocked: async () => {}, pendingSwitches },
      modelGroups: {},
      readProviderViews: async () => [provider],
      assertProviderExecutionSupported() {},
      readClaudeApiKey: () => null,
      admitPluginEngine: () => { throw new Error('no plugin engine'); },
      selfDeviceId: () => 'host-3c',
      remoteInvoke: async () => { throw new Error('no remote'); },
      listDevices: () => [],
      hasConfirmationChannel: () => false,
      t: (k) => k,
      publish: hub.publish,
    });
    orcaRef = envOpts.wrapOrca ? envOpts.wrapOrca(orca) : orca;
    await orca.initialize();
    bindOrcaTeamStoreOutput({ broadcastSessionPatch: () => {}, compactSessionToolResults: async () => {} });
    return { opened, maker, input, orca, deliveredBySession };
  };

  try {
    for (const mode of ['control', 'disconnect', 'reconnect']) {
      let gateId = null;
      let reach = false;
      let checked = false;
      let rejectedCode = null;
      let unlock = null;
      const blocked = new Promise((r) => {
        unlock = r;
      });
      const env = await openRealHostEnv({
        wrapOrca: (orca) => ({
          ...orca,
          async assertQueuedExecution(...args) {
            if (!gateId || args[2]?.clientId !== gateId) return orca.assertQueuedExecution(...args);
            reach = true;
            await blocked;
            try {
              return await orca.assertQueuedExecution(...args);
            } catch (err) {
              rejectedCode = err?.code ?? null;
              throw err;
            } finally {
              checked = true;
            }
          },
        }),
      });
      seedTeam(env.opened.db, 'team-3c-guard', 'lead-3c-guard', [
        { workerId: 'w3-a', sessionId: 's3-a', label: 'Alice' },
        { workerId: 'w3-b', sessionId: 's3-b', label: 'Bob' },
      ]);
      await env.orca.peerCollabHub.setTeamLinks({
        teamId: 'team-3c-guard',
        actor: 'lead',
        changes: [{ memberASessionId: 's3-a', memberBSessionId: 's3-b', action: 'connect' }],
      });
      const firstDirect = await env.orca.peerCollabHub.sendPeerMessage({
        senderSessionId: 's3-a',
        recipientSessionId: 's3-b',
        requestId: `3c-first-${mode}`,
        body: 'WARMUP_BUSY_DIRECT',
      });
      assert.equal(firstDirect.ok, true);
      await settleUntil(() => (env.deliveredBySession.get('s3-b')?.length ?? 0) === 1, 'warmup direct delivered');
      const queuedRes = await env.orca.peerCollabHub.sendPeerMessage({
        senderSessionId: 's3-a',
        recipientSessionId: 's3-b',
        requestId: `3c-target-${mode}`,
        body: `REAL_GUARD_TARGET_${mode.toUpperCase()}`,
      });
      assert.equal(queuedRes.ok, true);
      assert.equal(queuedRes.dispatchMode, 'queued');
      await awaitAgentInputQueueSnapshotPersistence('s3-b');

      const id = queuedRes.message.id;
      gateId = id;
      const c = env.input.orcaCoordinator();
      const liveB = env.maker.getSession('s3-b');
      const readRow = () =>
        env.opened.db
          .prepare(`SELECT delivery_status AS status, error_code AS code, void_notified_at FROM orca_team_messages WHERE id = ?`)
          .get(id);
      try {
        liveB.emit({ type: 'done' });
        await settleUntil(() => reach, `host real guard ${mode} reached`);
        assert.equal(c.getInFlightPeerDeliveryClientIds('s3-b').includes(id), true);
        if (mode !== 'control') {
          const disc = await env.orca.peerCollabHub.setTeamLinks({
            teamId: 'team-3c-guard',
            actor: 'user',
            changes: [{ memberASessionId: 's3-a', memberBSessionId: 's3-b', action: 'disconnect' }],
          });
          assert.equal(disc.ok, true);
        }
        if (mode === 'reconnect') {
          const reconn = await env.orca.peerCollabHub.setTeamLinks({
            teamId: 'team-3c-guard',
            actor: 'user',
            changes: [{ memberASessionId: 's3-a', memberBSessionId: 's3-b', action: 'connect' }],
          });
          assert.equal(reconn.ok, true);
        }
      } finally {
        unlock?.();
      }
      await settleUntil(
        () =>
          checked
          && (mode === 'control'
            ? readRow().status === 'accepted'
            : readRow().status === 'voided_disconnected' && !c.getInFlightPeerDeliveryClientIds('s3-b').includes(id)),
        `host real guard ${mode} settled`,
      );
      await c.awaitLatestSnapshotPersistence('s3-b');
      await awaitAgentInputQueueSnapshotPersistence('s3-b');
      const receivedTarget = (env.deliveredBySession.get('s3-b') ?? []).filter((t) =>
        t.includes(`REAL_GUARD_TARGET_${mode.toUpperCase()}`),
      ).length;
      const row = readRow();
      if (mode !== 'control') {
        await settleUntil(
          () =>
            (env.deliveredBySession.get('s3-a') ?? []).some((t) => t.includes(id))
            && env.opened.db
              .prepare(`SELECT COUNT(*) AS n FROM orca_team_messages WHERE id = ? AND delivery_status = 'voided_disconnected' AND void_notified_at IS NOT NULL`)
              .get(id).n === 1,
          `requester s3-a received void notice and void_notified_at stamped for ${id}`,
        );
      }
      const pendingVoidCount = env.opened.db
        .prepare(`SELECT COUNT(*) AS n FROM orca_team_messages WHERE id = ? AND delivery_status = 'voided_disconnected' AND void_notified_at IS NULL`)
        .get(id).n;
      const notifiedVoidCount = env.opened.db
        .prepare(`SELECT COUNT(*) AS n FROM orca_team_messages WHERE id = ? AND delivery_status = 'voided_disconnected' AND void_notified_at IS NOT NULL`)
        .get(id).n;
      const requesterVoidNotices = (env.deliveredBySession.get('s3-a') ?? []).filter((t) => t.includes(id));
      const retried = await env.orca.peerCollabHub.sendPeerMessage({
        senderSessionId: 's3-a',
        recipientSessionId: 's3-b',
        requestId: `3c-target-${mode}`,
        body: `REAL_GUARD_TARGET_${mode.toUpperCase()}`,
      });
      if (mode === 'control') {
        assert.equal(receivedTarget, 1);
        assert.equal(row.status, 'accepted');
        assert.equal(pendingVoidCount, 0);
        assert.equal(notifiedVoidCount, 0);
        assert.equal(requesterVoidNotices.length, 0);
        assert.equal(retried.ok, true);
      } else {
        assert.equal(rejectedCode, 'PERMISSION_DENIED');
        assert.equal(receivedTarget, 0);
        assert.equal(c.hasPendingQueueItem('s3-b', id), false);
        assert.equal(c.getInFlightPeerDeliveryClientIds('s3-b').includes(id), false);
        assert.equal(row.status, 'voided_disconnected');
        assert.equal(row.code, 'LINK_DISCONNECTED');
        assert.equal(pendingVoidCount, 0);
        assert.equal(notifiedVoidCount, 1);
        assert.equal(requesterVoidNotices.length, 1);
        assert.equal(retried.ok, false);
        assert.equal(retried.deduplicated, true);
        assert.equal(retried.errorCode, 'LINK_DISCONNECTED');
        assert.equal(retried.effectiveMessage?.deliveryStatus, 'voided_disconnected');
      }
    }

    let batchGateId = null;
    let batchReach = false;
    let batchUnlock = null;
    const batchBlocked = new Promise((r) => {
      batchUnlock = r;
    });
    const batchEnv = await openRealHostEnv({
      wrapOrca: (orca) => ({
        ...orca,
        async assertQueuedExecution(...args) {
          if (!batchGateId || args[2]?.clientId !== batchGateId) return orca.assertQueuedExecution(...args);
          batchReach = true;
          await batchBlocked;
          return orca.assertQueuedExecution(...args);
        },
      }),
    });
    seedTeam(batchEnv.opened.db, 'team-3c-hbatch', 'lead-3c-hbatch', [
      { workerId: 'wb-a', sessionId: 'sb-a', label: 'Alice' },
      { workerId: 'wb-b', sessionId: 'sb-b', label: 'Bob' },
    ]);
    await batchEnv.orca.peerCollabHub.setTeamLinks({
      teamId: 'team-3c-hbatch',
      actor: 'lead',
      changes: [{ memberASessionId: 'sb-a', memberBSessionId: 'sb-b', action: 'connect' }],
    });
    await batchEnv.orca.peerCollabHub.sendPeerMessage({
      senderSessionId: 'sb-a',
      recipientSessionId: 'sb-b',
      requestId: '3c-hb-warm',
      body: 'HBATCH_WARMUP',
    });
    await settleUntil(() => (batchEnv.deliveredBySession.get('sb-b')?.length ?? 0) === 1, 'hbatch warmup delivered');
    const hb1 = await batchEnv.orca.peerCollabHub.sendPeerMessage({
      senderSessionId: 'sb-a',
      recipientSessionId: 'sb-b',
      requestId: '3c-hb-1',
      body: 'HBATCH_ONE',
    });
    const hb2 = await batchEnv.orca.peerCollabHub.sendPeerMessage({
      senderSessionId: 'sb-a',
      recipientSessionId: 'sb-b',
      requestId: '3c-hb-2',
      body: 'HBATCH_TWO',
    });
    await awaitAgentInputQueueSnapshotPersistence('sb-b');
    batchGateId = hb1.message.id;
    try {
      batchEnv.maker.getSession('sb-b').emit({ type: 'done' });
      await settleUntil(() => batchReach, 'hbatch reached real assertQueuedExecution');
      await batchEnv.orca.peerCollabHub.setTeamLinks({
        teamId: 'team-3c-hbatch',
        actor: 'user',
        changes: [{ memberASessionId: 'sb-a', memberBSessionId: 'sb-b', action: 'disconnect' }],
      });
    } finally {
      batchUnlock?.();
    }
    await settleUntil(
      () => {
        const rows = batchEnv.opened.db
          .prepare(`SELECT delivery_status FROM orca_team_messages WHERE id IN (?, ?)`)
          .all(hb1.message.id, hb2.message.id);
        return rows.length === 2 && rows.every((r) => r.delivery_status === 'voided_disconnected');
      },
      'hbatch both members settled voided_disconnected',
    );
    assert.equal(
      (batchEnv.deliveredBySession.get('sb-b') ?? []).filter((t) => t.includes('HBATCH_ONE') || t.includes('HBATCH_TWO')).length,
      0,
    );
  } finally {
    if (prevFlag === undefined) delete process.env.CINDY_ORCA_PEER_COLLAB;
    else process.env.CINDY_ORCA_PEER_COLLAB = prevFlag;
  }

  let hostFirstUncertainFlipped = false;
  let hUncRef = null;
  const hUnc = await openHostHubEnv({
    onWrapTx: async (txArgs) => {
      if (txArgs.action === 'finalizeDelivery' && txArgs.nextStatus === 'queued' && !hostFirstUncertainFlipped && hUncRef) {
        hostFirstUncertainFlipped = true;
        hUncRef.rawDb
          .prepare(
            `UPDATE orca_team_messages
             SET delivery_status = 'uncertain', error_code = 'DELIVERY_UNKNOWN',
                 error_message = 'Host delivery state unknown during concurrent disconnect', updated_at = ?
             WHERE id = ?`,
          )
          .run(Date.now(), txArgs.id);
      }
    },
  });
  hUncRef = hUnc;
  seedTeam(hUnc.rawDb, 'team-h3c-unc', 'lead-h3c-unc', [
    { workerId: 'wh-a', sessionId: 'sh-a', label: 'Alice' },
    { workerId: 'wh-b', sessionId: 'sh-b', label: 'Bob' },
  ]);
  await hUnc.hub.setTeamLinks({
    teamId: 'team-h3c-unc',
    actor: 'user',
    changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' }],
  });
  await hUnc.setBusy('sh-b', true);
  const firstUncHost = await hUnc.hub.sendPeerMessage({
    senderSessionId: 'sh-a',
    recipientSessionId: 'sh-b',
    requestId: 'h3c-first-uncertain',
    body: 'HOST_FIRST_UNCERTAIN',
  });
  assert.equal(firstUncHost.ok, false);
  assert.equal(firstUncHost.deduplicated, false);
  assert.equal(firstUncHost.errorCode, 'DELIVERY_UNKNOWN');
  assert.equal(firstUncHost.effectiveMessage?.deliveryStatus, 'uncertain');
  const retryUncHost = await hUnc.hub.sendPeerMessage({
    senderSessionId: 'sh-a',
    recipientSessionId: 'sh-b',
    requestId: 'h3c-first-uncertain',
    body: 'HOST_FIRST_UNCERTAIN',
  });
  assert.equal(retryUncHost.ok, false);
  assert.equal(retryUncHost.deduplicated, true);
  assert.equal(retryUncHost.errorCode, 'DELIVERY_UNKNOWN');
  assert.equal(retryUncHost.effectiveMessage?.id, firstUncHost.effectiveMessage?.id);

  const hc1 = await hUnc.hub.sendPeerMessage({
    senderSessionId: 'sh-a',
    recipientSessionId: 'sh-b',
    requestId: 'h3c-can-1',
    body: 'HOST_CANCEL_1',
  });
  const hc2 = await hUnc.hub.sendPeerMessage({
    senderSessionId: 'sh-a',
    recipientSessionId: 'sh-b',
    requestId: 'h3c-can-2',
    body: 'HOST_CANCEL_2',
  });
  await hUnc.hub.mergePeerQueuedMessages({
    callerSessionId: 'sh-a',
    targetSessionId: 'sh-b',
    messageIds: [hc1.message.id, hc2.message.id],
    mergedBody: 'HOST_CANCEL_COMBINED',
  });
  await hUnc.hub.cancelPeerQueuedMessage({
    callerSessionId: 'sh-a',
    targetSessionId: 'sh-b',
    messageId: hc1.message.id,
  });
  const retryCancelledHost = await hUnc.hub.sendPeerMessage({
    senderSessionId: 'sh-a',
    recipientSessionId: 'sh-b',
    requestId: 'h3c-can-2',
    body: 'HOST_CANCEL_2',
  });
  assert.equal(retryCancelledHost.ok, false);
  assert.equal(retryCancelledHost.deduplicated, true);
  assert.equal(retryCancelledHost.errorCode, 'CANCELLED');
  assert.equal(retryCancelledHost.effectiveMessage?.id, hc1.message.id);
  assert.equal(retryCancelledHost.effectiveMessage?.deliveryStatus, 'cancelled');
});

test('Host PR3 review: archived workers stay rejected across resolvers and pending reservations recover safely on duplicate send', async () => {
  const prevFlag = process.env.CINDY_ORCA_PEER_COLLAB;
  process.env.CINDY_ORCA_PEER_COLLAB = '1';
  try {
    const h = await openHostHubEnv();
    seedTeam(h.rawDb, 'team-h-rev', 'lead-h-rev', [
      { workerId: 'wh-a', sessionId: 'sh-a', label: 'Alice' },
      { workerId: 'wh-b', sessionId: 'sh-b', label: 'Bob' },
      { workerId: 'wh-c', sessionId: 'sh-c', label: 'Carol' },
    ]);
    const connected = await h.hub.setTeamLinks({
      teamId: 'team-h-rev',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' },
        { memberASessionId: 'sh-a', memberBSessionId: 'sh-c', action: 'connect' },
      ],
    });
    assert.equal(connected.ok, true);

    await archiveSingleWorkerSession('sh-b');
    await h.hub.handleWorkerArchivedOrRemoved({ workerSessionId: 'sh-b' });

    const resolvers = createDbOrcaTeamResolvers();
    const bobCtx = await resolvers.resolveTeamContext('sh-b');
    assert.equal(bobCtx?.workerStatus, 'archived');
    assert.equal(bobCtx?.archived, true);
    const roster = await resolvers.resolveTeamById('team-h-rev');
    const bobEntry = roster?.workers.find((w) => w.sessionId === 'sh-b');
    assert.equal(bobEntry?.status, 'archived');
    assert.equal(bobEntry?.archived, true);

    const reconnectArchived = await h.hub.setTeamLinks({
      teamId: 'team-h-rev',
      actor: 'lead',
      changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' }],
    });
    assert.equal(reconnectArchived.ok, false);
    assert.equal(reconnectArchived.errorCode, 'INVALID_MEMBER');

    const sendFromArchived = await h.hub.sendPeerMessage({
      senderSessionId: 'sh-b',
      recipientSessionId: 'sh-a',
      requestId: 'h-rev-arch-send',
      body: 'SHOULD_NOT_SEND',
    });
    assert.equal(sendFromArchived.ok, false);
    assert.equal(sendFromArchived.errorCode, 'MEMBER_INACTIVE');

    const reservedCrash = await h.store.reservePeerMessage({
      teamId: 'team-h-rev',
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-c',
      requestId: 'h-rev-pend-crash',
      messageKind: 'request',
      expectsReply: true,
      body: 'HOST_RECOVER_AFTER_RESERVE_CRASH',
      deliveryMode: 'queue',
    });
    assert.equal(reservedCrash.ok, true);

    const reservedPlain = await h.store.reservePeerMessage({
      teamId: 'team-h-rev',
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-c',
      requestId: 'h-rev-pend-plain',
      messageKind: 'notice',
      expectsReply: false,
      body: 'HOST_PLAIN_USER_ROW',
      deliveryMode: 'queue',
    });
    assert.equal(reservedPlain.ok, true);
    h.rawDb
      .prepare(`INSERT INTO messages (id, session_id, client_id, role, content, created_at) VALUES (?, ?, ?, 'user', ?, ?)`)
      .run('h-msg-plain-1', 'sh-c', reservedPlain.message.id, 'HOST_PLAIN_USER_ROW', Date.now());

    await h.setBusy('sh-c', true);
    const retryCrash = await h.hub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-c',
      requestId: 'h-rev-pend-crash',
      body: 'HOST_RECOVER_AFTER_RESERVE_CRASH',
    });
    assert.equal(retryCrash.ok, true);
    assert.equal(retryCrash.deduplicated, true);
    assert.equal(retryCrash.effectiveMessage?.deliveryStatus, 'queued');
    assert.equal(
      h.coordinator.getQueueControlSnapshot('sh-c').pendingQueue.filter((item) => item.clientId === reservedCrash.message.id).length,
      1,
    );

    const retryPlain = await h.hub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-c',
      requestId: 'h-rev-pend-plain',
      body: 'HOST_PLAIN_USER_ROW',
    });
    assert.equal(retryPlain.ok, false);
    assert.equal(retryPlain.deduplicated, true);
    assert.equal(retryPlain.errorCode, 'DELIVERY_UNKNOWN');
    assert.equal(retryPlain.effectiveMessage?.deliveryStatus, 'uncertain');
  } finally {
    if (prevFlag === undefined) delete process.env.CINDY_ORCA_PEER_COLLAB;
    else process.env.CINDY_ORCA_PEER_COLLAB = prevFlag;
  }
});

test('Host PR3 review: disambiguates live merged pending constituents from remove/stop cancellations and enforces active team/member checks with uncleaned links', async () => {
  const prevFlag = process.env.CINDY_ORCA_PEER_COLLAB;
  process.env.CINDY_ORCA_PEER_COLLAB = '1';
  try {
    let failNextFinalizeQueued = false;
    let failNextMergeMessages = false;
    const h = await openHostHubEnv({
      onWrapTx: (txArgs) => {
        if (txArgs.action === 'finalizeDelivery' && txArgs.nextStatus === 'queued' && failNextFinalizeQueued) {
          failNextFinalizeQueued = false;
          throw new Error('host simulated finalize queued failure');
        }
        if (txArgs.action === 'mergeMessages' && failNextMergeMessages) {
          failNextMergeMessages = false;
          throw new Error('host simulated mergeMessages failure');
        }
      },
    });
    seedTeam(h.rawDb, 'team-hm-p2', 'lead-hm-p2', [
      { workerId: 'wh-a', sessionId: 'sh-a', label: 'Alice', status: 'idle' },
      { workerId: 'wh-b', sessionId: 'sh-b', label: 'Bob', status: 'done' },
      { workerId: 'wh-c', sessionId: 'sh-c', label: 'Carol', status: 'done' },
    ]);
    await h.hub.setTeamLinks({
      teamId: 'team-hm-p2',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' },
        { memberASessionId: 'sh-a', memberBSessionId: 'sh-c', action: 'connect' },
      ],
    });

    await h.setBusy('sh-b', true);
    const msgA = await h.hub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-b',
      requestId: 'hmp2-a',
      body: 'HOST_PART_A',
    });
    assert.equal(msgA.ok, true);

    failNextFinalizeQueued = true;
    await assert.rejects(
      h.hub.sendPeerMessage({
        senderSessionId: 'sh-a',
        recipientSessionId: 'sh-b',
        requestId: 'hmp2-b',
        body: 'HOST_PART_B',
      }),
      /host simulated finalize queued failure/,
    );
    await awaitAgentInputQueueSnapshotPersistence('sh-b');
    const bRow = h.rawDb
      .prepare(`SELECT id, delivery_status FROM orca_team_messages WHERE request_id = ?`)
      .get('hmp2-b');
    assert.equal(bRow.delivery_status, 'pending');

    failNextMergeMessages = true;
    const mergeFailed = await h.hub.mergePeerQueuedMessages({
      callerSessionId: 'sh-a',
      targetSessionId: 'sh-b',
      messageIds: [msgA.message.id, bRow.id],
      mergedBody: 'HOST_MERGED_FULL_DRAFT',
    });
    assert.equal(mergeFailed.ok, false);
    await awaitAgentInputQueueSnapshotPersistence('sh-b');

    const retryB = await h.hub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-b',
      requestId: 'hmp2-b',
      body: 'HOST_PART_B',
    });
    assert.equal(retryB.ok, true);
    assert.equal(retryB.deduplicated, true);
    assert.equal(retryB.effectiveMessage?.deliveryStatus, 'queued');

    await h.setBusy('sh-b', false);
    await settleUntil(() => (h.deliveredTurns.get('sh-b')?.length ?? 0) === 1, 'host merged draft delivered once');
    assert.equal(h.deliveredTurns.get('sh-b').length, 1);
    assert.ok(h.deliveredTurns.get('sh-b')[0].text.includes('HOST_MERGED_FULL_DRAFT'));
    const finalA = h.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(msgA.message.id);
    const finalB = h.rawDb.prepare(`SELECT delivery_status, merged_into_message_id FROM orca_team_messages WHERE id = ?`).get(bRow.id);
    assert.equal(finalA.delivery_status, 'accepted');
    assert.equal(finalB.delivery_status, 'merged');
    assert.equal(finalB.merged_into_message_id, msgA.message.id);

    await h.setBusy('sh-b', true);
    failNextFinalizeQueued = true;
    await assert.rejects(
      h.hub.sendPeerMessage({
        senderSessionId: 'sh-a',
        recipientSessionId: 'sh-b',
        requestId: 'hmp2-cancel-fail',
        body: 'HOST_CANCEL_FAIL_PENDING',
      }),
      /host simulated finalize queued failure/,
    );
    const cancelRow = h.rawDb
      .prepare(`SELECT id FROM orca_team_messages WHERE request_id = ?`)
      .get('hmp2-cancel-fail');
    h.rawDb.exec(`
      CREATE TRIGGER host_fail_tomb_once BEFORE INSERT ON messages
      WHEN NEW.client_id = '${cancelRow.id}' AND NEW.role = 'message_tombstone'
      BEGIN SELECT RAISE(ABORT, 'simulated host tombstone write failure'); END;
    `);
    void saveCancelledInputDelivery('sh-b', cancelRow.id).catch(() => undefined);
    h.coordinator.remove('sh-b', cancelRow.id);
    const retryRemoved = await h.hub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-b',
      requestId: 'hmp2-cancel-fail',
      body: 'HOST_CANCEL_FAIL_PENDING',
    });
    h.rawDb.exec(`DROP TRIGGER IF EXISTS host_fail_tomb_once;`);
    assert.equal(retryRemoved.ok, false);
    assert.equal(retryRemoved.deduplicated, true);
    assert.equal(retryRemoved.errorCode, 'DELIVERY_REMOVED');

    await h.setBusy('sh-c', true);
    const qC = await h.hub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-c',
      requestId: 'hmp2-arch-c',
      body: 'HOST_UNLINKED_ARCHIVE',
    });
    assert.equal(qC.ok, true);
    await archiveSingleWorkerSession('sh-c');
    assert.equal((await h.hub.getPeerQueueStatus({ callerSessionId: 'sh-a', targetSessionId: 'sh-c' })).ok, false);
    assert.equal((await h.hub.editPeerQueuedMessage({ callerSessionId: 'sh-a', targetSessionId: 'sh-c', messageId: qC.message.id, body: 'NOPE' })).ok, false);
    assert.equal((await h.hub.cancelPeerQueuedMessage({ callerSessionId: 'sh-a', targetSessionId: 'sh-c', messageId: qC.message.id })).ok, false);
    const qCItem = h.coordinator.getQueueControlSnapshot('sh-c').pendingQueue.find((i) => i.clientId === qC.message.id);
    const dequeueArchC = await h.hub.validatePeerDequeue('sh-c', qCItem, 'turn');
    assert.equal(dequeueArchC.action, 'discard');
    assert.equal(dequeueArchC.reason, 'MEMBER_ARCHIVED');

    h.rawDb.prepare(`UPDATE orca_teams SET status = 'completed' WHERE id = ?`).run('team-hm-p2');
    const sendStopped = await h.hub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-b',
      requestId: 'hmp2-team-stopped',
      body: 'NOPE',
    });
    assert.equal(sendStopped.ok, false);
    assert.equal(sendStopped.errorCode, 'TEAM_NOT_ACTIVE');
  } finally {
    if (prevFlag === undefined) delete process.env.CINDY_ORCA_PEER_COLLAB;
    else process.env.CINDY_ORCA_PEER_COLLAB = prevFlag;
  }
});

test('host codex review: preserves newer DB edit on already-recorded merge across restore while still recovering incomplete merges', async () => {
  const prevFlag = process.env.CINDY_ORCA_PEER_COLLAB;
  process.env.CINDY_ORCA_PEER_COLLAB = '1';
  try {
    const h1 = await openHostHubEnv();
    seedTeam(h1.rawDb, 'team-hmerge-edit', 'lead-hmerge-edit', [
      { workerId: 'wh-a', sessionId: 'sh-a', label: 'Alice' },
      { workerId: 'wh-b', sessionId: 'sh-b', label: 'Bob' },
      { workerId: 'wh-c', sessionId: 'sh-c', label: 'Carol' },
    ]);
    await h1.hub.setTeamLinks({
      teamId: 'team-hmerge-edit',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' },
        { memberASessionId: 'sh-a', memberBSessionId: 'sh-c', action: 'connect' },
      ],
    });

    await h1.setBusy('sh-b', true);
    const m1 = await h1.hub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-b',
      requestId: 'hme-1',
      body: 'HOST_MERGE_PART_1',
    });
    const m2 = await h1.hub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-b',
      requestId: 'hme-2',
      body: 'HOST_MERGE_PART_2',
    });
    assert.equal(m1.ok && m2.ok, true);
    const merged = await h1.hub.mergePeerQueuedMessages({
      callerSessionId: 'sh-a',
      targetSessionId: 'sh-b',
      messageIds: [m1.message.id, m2.message.id],
      mergedBody: 'HOST_MERGED_V1_STALE_SNAPSHOT',
    });
    assert.equal(merged.ok, true);
    assert.equal(merged.survivor.revision, 2);
    assert.equal(merged.absorbed[0]?.revision, 2);
    await awaitAgentInputQueueSnapshotPersistence('sh-b');

    const edited = await h1.store.editMessage({
      teamId: 'team-hmerge-edit',
      messageId: m1.message.id,
      callerSessionId: 'sh-a',
      body: 'HOST_MERGED_V2_NEWER_DB_EDIT',
      now: Date.now(),
    });
    assert.equal(edited.ok, true);
    assert.equal(edited.message?.revision, 3);

    await h1.setBusy('sh-c', true);
    const inc1 = await h1.hub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-c',
      requestId: 'hinc-1',
      body: 'HOST_INC_PART_1',
    });
    const inc2 = await h1.hub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-c',
      requestId: 'hinc-2',
      body: 'HOST_INC_PART_2',
    });
    assert.equal(inc1.ok && inc2.ok, true);
    h1.rawDb.exec(`
      CREATE TRIGGER host_fail_merge_once BEFORE UPDATE ON orca_team_messages
      WHEN NEW.id = '${inc2.message.id}' AND NEW.delivery_status = 'merged'
      BEGIN SELECT RAISE(ABORT, 'simulated host merge failure'); END;
    `);
    const failedMerge = await h1.hub.mergePeerQueuedMessages({
      callerSessionId: 'sh-a',
      targetSessionId: 'sh-c',
      messageIds: [inc1.message.id, inc2.message.id],
      mergedBody: 'HOST_INC_MERGED_FROM_SNAPSHOT',
    });
    h1.rawDb.exec(`DROP TRIGGER IF EXISTS host_fail_merge_once;`);
    assert.equal(failedMerge.ok, false);
    await awaitAgentInputQueueSnapshotPersistence('sh-c');

    const { profileDir, ownerId } = h1;
    await h1.closeWithoutDelete();

    const h2 = await openHostHubEnv({ profileDir, ownerId });
    await h2.inputQueue.ensureQueueRestored('sh-b');
    await h2.inputQueue.ensureQueueRestored('sh-c');

    const survAfter = await h2.store.getMessageById({
      teamId: 'team-hmerge-edit',
      messageId: m1.message.id,
      callerSessionId: 'sh-a',
      callerRole: 'worker',
    });
    const absAfter = await h2.store.getMessageById({
      teamId: 'team-hmerge-edit',
      messageId: m2.message.id,
      callerSessionId: 'sh-a',
      callerRole: 'worker',
    });
    assert.equal(survAfter.message?.body, 'HOST_MERGED_V2_NEWER_DB_EDIT');
    assert.equal(survAfter.message?.revision, 3);
    assert.equal(absAfter.message?.deliveryStatus, 'merged');
    assert.equal(absAfter.message?.revision, 2);

    const incSurvAfter = await h2.store.getMessageById({
      teamId: 'team-hmerge-edit',
      messageId: inc1.message.id,
      callerSessionId: 'sh-a',
      callerRole: 'worker',
    });
    const incAbsAfter = await h2.store.getMessageById({
      teamId: 'team-hmerge-edit',
      messageId: inc2.message.id,
      callerSessionId: 'sh-a',
      callerRole: 'worker',
    });
    assert.equal(incSurvAfter.message?.body, 'HOST_INC_MERGED_FROM_SNAPSHOT');
    assert.equal(incSurvAfter.message?.revision, 2);
    assert.equal(incAbsAfter.message?.deliveryStatus, 'merged');
    assert.equal(incAbsAfter.message?.mergedIntoMessageId, inc1.message.id);

    h2.coordinator.resume('sh-b');
    h2.coordinator.resume('sh-c');
    await settleUntil(() => (h2.deliveredTurns.get('sh-b')?.length ?? 0) === 1, 'host sh-b newer edit delivered');
    await settleUntil(() => (h2.deliveredTurns.get('sh-c')?.length ?? 0) === 1, 'host sh-c incomplete merge recovered');
    assert.ok(h2.deliveredTurns.get('sh-b')[0].text.includes('HOST_MERGED_V2_NEWER_DB_EDIT'));
    assert.equal(h2.deliveredTurns.get('sh-b')[0].text.includes('HOST_MERGED_V1_STALE_SNAPSHOT'), false);
    assert.ok(h2.deliveredTurns.get('sh-c')[0].text.includes('HOST_INC_MERGED_FROM_SNAPSHOT'));
  } finally {
    if (prevFlag === undefined) delete process.env.CINDY_ORCA_PEER_COLLAB;
    else process.env.CINDY_ORCA_PEER_COLLAB = prevFlag;
  }
});

test('host codex review r4: extends already-merged queued message with adjacent C and enforces team-wide reportId uniqueness with reporter scoping', async () => {
  const prevFlag = process.env.CINDY_ORCA_PEER_COLLAB;
  process.env.CINDY_ORCA_PEER_COLLAB = '1';
  try {
    const h = await openHostHubEnv();
    seedTeam(h.rawDb, 'team-hr4-ext', 'lead-hr4-ext', [
      { workerId: 'wh-a', sessionId: 'sh-a', label: 'Alice' },
      { workerId: 'wh-b', sessionId: 'sh-b', label: 'Bob' },
      { workerId: 'wh-c', sessionId: 'sh-c', label: 'Carol' },
    ]);
    await h.hub.setTeamLinks({
      teamId: 'team-hr4-ext',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' },
        { memberASessionId: 'sh-c', memberBSessionId: 'sh-b', action: 'connect' },
      ],
    });

    await h.setBusy('sh-b', true);
    const mA = await h.hub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-b',
      requestId: 'hext-a',
      body: 'HOST_EXT_A',
    });
    const mB = await h.hub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-b',
      requestId: 'hext-b',
      body: 'HOST_EXT_B',
    });
    const mC = await h.hub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-b',
      requestId: 'hext-c',
      body: 'HOST_EXT_C',
    });
    assert.equal(mA.ok && mB.ok && mC.ok, true);

    const firstMerge = await h.hub.mergePeerQueuedMessages({
      callerSessionId: 'sh-a',
      targetSessionId: 'sh-b',
      messageIds: [mA.message.id, mB.message.id],
      mergedBody: 'HOST_MERGED_AB',
    });
    assert.equal(firstMerge.ok, true);
    assert.equal(firstMerge.survivor.revision, 2);

    const secondMerge = await h.hub.mergePeerQueuedMessages({
      callerSessionId: 'sh-a',
      targetSessionId: 'sh-b',
      messageIds: [mA.message.id, mC.message.id],
      mergedBody: 'HOST_MERGED_ABC',
    });
    assert.equal(secondMerge.ok, true);
    assert.equal(secondMerge.survivor.body, 'HOST_MERGED_ABC');
    assert.equal(secondMerge.survivor.revision, 3);

    const rowB = await h.store.getMessageById({
      teamId: 'team-hr4-ext',
      messageId: mB.message.id,
      callerSessionId: 'sh-a',
      callerRole: 'worker',
    });
    const rowC = await h.store.getMessageById({
      teamId: 'team-hr4-ext',
      messageId: mC.message.id,
      callerSessionId: 'sh-a',
      callerRole: 'worker',
    });
    assert.equal(rowB.message?.deliveryStatus, 'merged');
    assert.equal(rowB.message?.revision, 2);
    assert.equal(rowC.message?.deliveryStatus, 'merged');
    assert.equal(rowC.message?.mergedIntoMessageId, mA.message.id);

    const noopMerge = await h.store.mergeMessages({
      teamId: 'team-hr4-ext',
      survivorMessageId: mA.message.id,
      absorbedMessageIds: [mB.message.id],
      callerSessionId: 'sh-a',
      mergedBody: 'SHOULD_NOT_OVERWRITE',
    });
    assert.equal(noopMerge.ok, false);
    assert.equal(noopMerge.errorCode, 'NOT_QUEUED');

    await h.setBusy('sh-b', false);
    await settleUntil(() => (h.deliveredTurns.get('sh-b')?.length ?? 0) === 1, 'host extended merge delivered once');
    assert.ok(h.deliveredTurns.get('sh-b')[0].text.includes('HOST_MERGED_ABC'));

    const mForC = await h.hub.sendPeerMessage({
      senderSessionId: 'sh-c',
      recipientSessionId: 'sh-b',
      requestId: 'hext-rep-c',
      body: 'HOST_EVIDENCE_FOR_CAROL',
    });
    assert.equal(mForC.ok, true);

    const repA = await h.hub.recordLeadReportAdoption({
      teamId: 'team-hr4-ext',
      reporterSessionId: 'sh-a',
      leadSessionId: 'lead-hr4-ext',
      reportId: 'host-shared-report-id',
      adoptedMessageIds: [mA.message.id],
      summary: 'Alice host report',
    });
    assert.equal(repA.ok, true);

    const repCConflict = await h.hub.recordLeadReportAdoption({
      teamId: 'team-hr4-ext',
      reporterSessionId: 'sh-c',
      leadSessionId: 'lead-hr4-ext',
      reportId: 'host-shared-report-id',
      adoptedMessageIds: [mForC.message.id],
      summary: 'Carol colliding host report',
    });
    assert.equal(repCConflict.ok, false);
    assert.equal(repCConflict.errorCode, 'REQUEST_ID_CONFLICT');

    const lookupMatch = await h.hub.getLeadReportAdoption({
      teamId: 'team-hr4-ext',
      reportId: 'host-shared-report-id',
      reporterSessionId: 'sh-a',
    });
    assert.equal(lookupMatch.report?.senderSessionId, 'sh-a');
    assert.deepEqual(lookupMatch.adoptedMessages.map((m) => m.id), [mA.message.id]);

    const lookupWrong = await h.hub.getLeadReportAdoption({
      teamId: 'team-hr4-ext',
      reportId: 'host-shared-report-id',
      reporterSessionId: 'sh-c',
    });
    assert.equal(lookupWrong.report, null);
    assert.deepEqual(lookupWrong.adoptedMessages, []);
  } finally {
    if (prevFlag === undefined) delete process.env.CINDY_ORCA_PEER_COLLAB;
    else process.env.CINDY_ORCA_PEER_COLLAB = prevFlag;
  }
});

test('4.03/4.08 Host audit vp6r46: chained same-assignment merge, unified peerHandoffConfirmed receipts across restart/clear/rewind/disconnect/read-error, and aligned mergeable', async () => {
  const prevFlag = process.env.CINDY_ORCA_PEER_COLLAB;
  process.env.CINDY_ORCA_PEER_COLLAB = '1';
  try {
    const h1 = await openHostHubEnv();
    seedTeam(h1.rawDb, 'team-hvp6', 'lead-hvp6', [
      { workerId: 'wh-a', sessionId: 'sh-a', label: 'Alice' },
      { workerId: 'wh-b', sessionId: 'sh-b', label: 'Bob' },
      { workerId: 'wh-c', sessionId: 'sh-c', label: 'Carol' },
    ]);
    await h1.hub.setTeamLinks({
      teamId: 'team-hvp6',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' },
        { memberASessionId: 'sh-c', memberBSessionId: 'sh-b', action: 'connect' },
      ],
    });
    await h1.setBusy('sh-b', true);

    const mA = await h1.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-b', requestId: 'hvp6-a', body: 'HASG1_A', assignmentId: 'asg-1' });
    const mB = await h1.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-b', requestId: 'hvp6-b', body: 'HASG1_B', assignmentId: 'asg-1' });
    const mC = await h1.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-b', requestId: 'hvp6-c', body: 'HASG1_C', assignmentId: 'asg-1' });
    const mAsg2 = await h1.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-b', requestId: 'hvp6-asg2', body: 'HASG2_X', assignmentId: 'asg-2' });
    const mCorr = await h1.hub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-b',
      requestId: 'hvp6-corr',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: mA.message.id,
      body: 'HCORR_A',
      assignmentId: 'asg-1',
    });
    assert.equal(mA.ok && mB.ok && mC.ok && mAsg2.ok && mCorr.ok, true);

    const statusBefore = await h1.hub.getPeerQueueStatus({ callerSessionId: 'sh-a', targetSessionId: 'sh-b' });
    assert.equal(statusBefore.ok, true);
    const byId = new Map(statusBefore.ownMessages.map((m) => [m.messageId, m]));
    assert.equal(byId.get(mA.message.id)?.mergeable, true);
    assert.equal(byId.get(mB.message.id)?.mergeable, true);
    assert.equal(byId.get(mC.message.id)?.mergeable, true);
    assert.equal(byId.get(mCorr.message.id)?.mergeable, false);

    const crossAsg = await h1.hub.mergePeerQueuedMessages({
      callerSessionId: 'sh-a',
      targetSessionId: 'sh-b',
      messageIds: [mC.message.id, mAsg2.message.id],
      mergedBody: 'HOST_CROSS_ASG_BAD',
    });
    assert.equal(crossAsg.ok, false);
    assert.equal(crossAsg.errorCode, 'INDEPENDENT_ASSIGNMENT');

    assert.equal((await h1.hub.mergePeerQueuedMessages({ callerSessionId: 'sh-a', targetSessionId: 'sh-b', messageIds: [mB.message.id, mC.message.id], mergedBody: 'HVP6_BC' })).ok, true);
    assert.equal((await h1.hub.mergePeerQueuedMessages({ callerSessionId: 'sh-a', targetSessionId: 'sh-b', messageIds: [mA.message.id, mB.message.id], mergedBody: 'HVP6_A_PLUS_BC' })).ok, true);
    assert.equal((await h1.hub.editPeerQueuedMessage({ callerSessionId: 'sh-a', targetSessionId: 'sh-b', messageId: mA.message.id, body: 'HVP6_FINAL_EDITED' })).ok, true);

    const mLate = await h1.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-b', requestId: 'hvp6-late', body: 'HOST_LATE_CONFIRMED' });
    await h1.hub.setTeamLinks({
      teamId: 'team-hvp6',
      actor: 'lead',
      changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-c', action: 'connect' }],
    });
    await h1.setBusy('sh-c', true);
    const mClr = await h1.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-c', requestId: 'hvp6-clr', body: 'HOST_CLEARED_CONFIRMED' });
    const mRew = await h1.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-c', requestId: 'hvp6-rew', body: 'HOST_REWOUND_CONFIRMED' });
    const mPrep = await h1.hub.sendPeerMessage({ senderSessionId: 'sh-c', recipientSessionId: 'sh-b', requestId: 'hvp6-prep', body: 'HOST_PREP_UNCONFIRMED' });
    const mConfDisc = await h1.hub.sendPeerMessage({ senderSessionId: 'sh-c', recipientSessionId: 'sh-b', requestId: 'hvp6-conf-disc', body: 'HOST_DISC_CONFIRMED' });
    const nowTs = Date.now();
    h1.rawDb.prepare(`INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at) VALUES (?, ?, ?, 'user', ?, ?, ?)`).run('hmsg-late', 'sh-b', mLate.message.id, 'HOST_LATE_CONFIRMED', JSON.stringify({ peerHandoffConfirmed: true }), nowTs);
    h1.rawDb.prepare(`INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at) VALUES (?, ?, ?, 'user', ?, ?, ?)`).run('hmsg-clr', 'sh-c', mClr.message.id, 'HOST_CLEARED_CONFIRMED', JSON.stringify({ peerHandoffConfirmed: true }), nowTs - 1000);
    h1.rawDb.prepare(`UPDATE sessions SET cleared_at = ? WHERE id = ?`).run(nowTs - 500, 'sh-c');
    h1.rawDb.prepare(`INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at, rewind_at) VALUES (?, ?, ?, 'user', ?, ?, ?, ?)`).run('hmsg-rew', 'sh-c', mRew.message.id, 'HOST_REWOUND_CONFIRMED', JSON.stringify({ peerHandoffConfirmed: true }), nowTs, nowTs + 10);
    h1.rawDb.prepare(`INSERT INTO messages (id, session_id, client_id, role, content, created_at) VALUES (?, ?, ?, 'user', ?, ?)`).run('hmsg-prep', 'sh-b', mPrep.message.id, 'HOST_PREP_UNCONFIRMED', nowTs);
    h1.rawDb.prepare(`INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at) VALUES (?, ?, ?, 'user', ?, ?, ?)`).run('hmsg-disc', 'sh-b', mConfDisc.message.id, 'HOST_DISC_CONFIRMED', JSON.stringify({ peerHandoffConfirmed: true }), nowTs);

    const ro = await h1.store.inspectPeerQueueItems({ messageIds: [mLate.message.id, mClr.message.id, mRew.message.id], voidStale: false });
    assert.deepEqual(ro.map((e) => e.state), ['settled', 'settled', 'settled']);
    assert.equal(h1.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(mLate.message.id).delivery_status, 'queued');

    h1.rawDb.exec(`DROP TABLE IF EXISTS messages_bak; ALTER TABLE messages RENAME TO messages_bak;`);
    try {
      await assert.rejects(() => h1.store.claimForDequeue({ teamId: 'team-hvp6', messageId: mLate.message.id }));
      const errStatus = await h1.hub.getPeerQueueStatus({ callerSessionId: 'sh-a', targetSessionId: 'sh-b' });
      assert.equal(errStatus.ok, false);
      assert.equal(errStatus.errorCode, 'STORAGE_UNAVAILABLE');
    } finally {
      h1.rawDb.exec(`ALTER TABLE messages_bak RENAME TO messages;`);
    }

    const claimClr = await h1.store.claimForDequeue({ teamId: 'team-hvp6', messageId: mClr.message.id });
    assert.equal(claimClr.ok, false);
    assert.equal(claimClr.errorCode, 'ALREADY_DELIVERED');
    assert.equal(claimClr.action, 'discard');

    const noticesBefore = h1.voidNotices.length;
    await h1.hub.setTeamLinks({
      teamId: 'team-hvp6',
      actor: 'lead',
      changes: [{ memberASessionId: 'sh-c', memberBSessionId: 'sh-b', action: 'disconnect' }],
    });
    const discRow = await h1.store.getMessageById({ teamId: 'team-hvp6', messageId: mConfDisc.message.id, callerSessionId: 'sh-c', callerRole: 'worker' });
    const prepRow = await h1.store.getMessageById({ teamId: 'team-hvp6', messageId: mPrep.message.id, callerSessionId: 'sh-c', callerRole: 'worker' });
    assert.equal(discRow.message?.deliveryStatus, 'accepted');
    assert.equal(prepRow.message?.deliveryStatus, 'uncertain');
    assert.equal(h1.voidNotices.slice(noticesBefore).some((n) => n.messageId === mConfDisc.message.id), false);

    h1.coordinator.remove('sh-b', mAsg2.message.id);
    h1.coordinator.remove('sh-b', mCorr.message.id);
    h1.coordinator.remove('sh-b', mPrep.message.id);
    h1.coordinator.remove('sh-b', mConfDisc.message.id);
    await awaitAgentInputQueueSnapshotPersistence('sh-b');
    await awaitAgentInputQueueSnapshotPersistence('sh-c');
    const { profileDir, ownerId } = h1;
    await h1.closeWithoutDelete();

    const h2 = await openHostHubEnv({ profileDir, ownerId });
    await h2.inputQueue.ensureQueueRestored('sh-b');
    await h2.inputQueue.ensureQueueRestored('sh-c');
    await h2.hub.recoverPeerCollabOnStartup();
    h2.coordinator.resume('sh-b');
    await settleUntil(() => (h2.deliveredTurns.get('sh-b')?.length ?? 0) >= 1, 'host pr4 merged item delivered');
    await h2.setBusy('sh-b', false);
    await settleUntil(() => h2.coordinator.getQueueControlSnapshot('sh-b').pendingQueue.length === 0, 'host pr4 queue drained');
    const joined = (h2.deliveredTurns.get('sh-b') ?? []).map((t) => t.text).join('\n');
    assert.equal(joined.split('HVP6_FINAL_EDITED').length - 1, 1);
    assert.equal(joined.includes('HOST_LATE_CONFIRMED'), false);
    assert.equal((h2.deliveredTurns.get('sh-c') ?? []).length, 0);
    const lateFinal = await h2.store.getMessageById({ teamId: 'team-hvp6', messageId: mLate.message.id, callerSessionId: 'sh-a', callerRole: 'worker' });
    const rewFinal = await h2.store.getMessageById({ teamId: 'team-hvp6', messageId: mRew.message.id, callerSessionId: 'sh-a', callerRole: 'worker' });
    assert.equal(lateFinal.message?.deliveryStatus, 'accepted');
    assert.equal(rewFinal.message?.deliveryStatus, 'accepted');
  } finally {
    if (prevFlag === undefined) delete process.env.CINDY_ORCA_PEER_COLLAB;
    else process.env.CINDY_ORCA_PEER_COLLAB = prevFlag;
  }
});

test('3.05-C & 3.09-C & 4.11 Host dual-retry audit kkt2k9: real turn-executor pre-handoff failure preserves retryable active-turn recovery across sender retries, pending, merged originals, and rejects uncertain/removed/stale controls', async () => {
  const prevFlag = process.env.CINDY_ORCA_PEER_COLLAB;
  process.env.CINDY_ORCA_PEER_COLLAB = '1';
  try {
    const installSendFailure = (env, sid, handler) => {
      const origCreate = env.maker.createSession.bind(env.maker);
      const wrapSession = (sess) => {
        if (!sess || sess.__kktWrapped) return sess;
        sess.__kktWrapped = true;
        const origSend = sess.send.bind(sess);
        sess.send = async (text, sendOpts = {}) => {
          const override = await handler(sess, text, sendOpts);
          if (override === 'handled') return { accepted: false };
          return origSend(text, sendOpts);
        };
        return sess;
      };
      const existing = env.maker.getSession(sid);
      if (existing) wrapSession(existing);
      env.maker.createSession = async (createOpts) => {
        const sess = await origCreate(createOpts);
        if (createOpts.id === sid) wrapSession(sess);
        return sess;
      };
    };

    for (const midSenderRetry of [false, true]) {
      for (const persisted of [true, false]) {
        const h = await openHostHubEnv();
        seedTeam(h.rawDb, 'team-hd', 'lead-hd', [
          { workerId: 'w-a', sessionId: 'sh-a', label: 'Alice' },
          { workerId: 'w-b', sessionId: 'sh-b', label: 'Bob' },
        ]);
        await h.hub.setTeamLinks({
          teamId: 'team-hd',
          actor: 'lead',
          changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' }],
        });
        await h.setBusy('sh-b', true);
        let attempts = 0;
        installSendFailure(h, 'sh-b', async (sess, _text, sendOpts) => {
          if (attempts++ > 0) return null;
          sendOpts.onTurnReserved?.(++sess.generation);
          await sendOpts.beforeProviderStart?.();
          if (persisted) await sendOpts.onAccepted?.(sendOpts.signal);
          throw new Error('HOST_PRE_HANDOFF_NETWORK_FAILURE');
        });
        const body = `PR4_HOST_DUAL_${persisted ? 'P' : 'NP'}_${midSenderRetry ? 'MID' : 'DIRECT'}`;
        const sent = await h.hub.sendPeerMessage({
          senderSessionId: 'sh-a',
          recipientSessionId: 'sh-b',
          requestId: 'hd-1',
          body,
        });
        assert.equal(sent.ok, true);
        await h.setBusy('sh-b', false);
        await settleUntil(
          () => attempts >= 1 && h.coordinator.getProjection('sh-b').error !== null,
          `pr4 host cell persisted=${persisted} mid=${midSenderRetry} failed`,
        );
        assert.equal(h.coordinator.hasRetryablePeerDelivery('sh-b', sent.message.id), persisted);
        if (midSenderRetry) {
          const sRetry = await h.hub.sendPeerMessage({
            senderSessionId: 'sh-a',
            recipientSessionId: 'sh-b',
            requestId: 'hd-1',
            body,
          });
          assert.equal(sRetry.ok, true);
          assert.equal(sRetry.deduplicated, true);
          assert.equal(sRetry.dispatchMode, 'queued');
          assert.equal(sRetry.effectiveMessage.deliveryStatus, 'queued');
          assert.equal(h.deliveredTurns.get('sh-b')?.length ?? 0, 0);
        }
        await h.coordinator.retryLastError('sh-b');
        await settleUntil(() => (h.deliveredTurns.get('sh-b')?.length ?? 0) === 1, 'pr4 host cell delivered');
        await settleUntil(
          () => h.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(sent.message.id).delivery_status === 'accepted',
          'pr4 host cell accepted',
        );
        assert.equal(h.deliveredTurns.get('sh-b').length, 1);
        assert.ok(h.deliveredTurns.get('sh-b')[0].text.includes(body));
      }
    }

    let failPendingOnce = true;
    const hPend = await openHostHubEnv({
      onWrapTx: (txArgs) => {
        if (failPendingOnce && txArgs.action === 'finalizeDelivery' && txArgs.nextStatus === 'queued') {
          failPendingOnce = false;
          throw new Error('HOST_QUEUED_BUSY');
        }
      },
    });
    seedTeam(hPend.rawDb, 'team-hp', 'lead-hp', [
      { workerId: 'w-a', sessionId: 'sh-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sh-b', label: 'Bob' },
    ]);
    await hPend.hub.setTeamLinks({
      teamId: 'team-hp',
      actor: 'lead',
      changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' }],
    });
    await hPend.setBusy('sh-b', true);
    let pFail = true;
    installSendFailure(hPend, 'sh-b', async (sess, _text, sendOpts) => {
      if (!pFail) return null;
      pFail = false;
      sendOpts.onTurnReserved?.(++sess.generation);
      await sendOpts.beforeProviderStart?.();
      await sendOpts.onAccepted?.(sendOpts.signal);
      throw new Error('HOST_PENDING_NET_FAIL');
    });
    await assert.rejects(
      () =>
        hPend.hub.sendPeerMessage({
          senderSessionId: 'sh-a',
          recipientSessionId: 'sh-b',
          requestId: 'hp-1',
          body: 'PR4_HOST_PENDING_BODY',
        }),
      /HOST_QUEUED_BUSY/,
    );
    const hpMsgId = hPend.rawDb.prepare(`SELECT id FROM orca_team_messages WHERE team_id = 'team-hp' AND request_id = 'hp-1'`).get().id;
    await hPend.setBusy('sh-b', false);
    await settleUntil(() => !pFail && hPend.coordinator.getProjection('sh-b').error !== null, 'pr4 host pending failed');
    const hpRetry = await hPend.hub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-b',
      requestId: 'hp-1',
      body: 'PR4_HOST_PENDING_BODY',
    });
    assert.equal(hpRetry.ok, true);
    assert.equal(hpRetry.dispatchMode, 'queued');
    await hPend.coordinator.retryLastError('sh-b');
    await settleUntil(() => (hPend.deliveredTurns.get('sh-b')?.length ?? 0) === 1, 'pr4 host pending delivered');
    await settleUntil(
      () => hPend.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(hpMsgId).delivery_status === 'accepted',
      'pr4 host pending accepted',
    );
    assert.ok(hPend.deliveredTurns.get('sh-b')[0].text.includes('PR4_HOST_PENDING_BODY'));

    for (const failDbMerge of [false, true]) {
      let blockDbMergeOnce = failDbMerge;
      const hM = await openHostHubEnv({
        onWrapTx: (txArgs) => {
          if (blockDbMergeOnce && txArgs.action === 'mergeMessages') {
            blockDbMergeOnce = false;
            throw new Error('HOST_DB_MERGE_FAILED');
          }
        },
      });
      seedTeam(hM.rawDb, 'team-hm', 'lead-hm', [
        { workerId: 'w-a', sessionId: 'sh-a', label: 'Alice' },
        { workerId: 'w-b', sessionId: 'sh-b', label: 'Bob' },
      ]);
      await hM.hub.setTeamLinks({
        teamId: 'team-hm',
        actor: 'lead',
        changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' }],
      });
      await hM.setBusy('sh-b', true);
      let mFail = true;
      installSendFailure(hM, 'sh-b', async (sess, _text, sendOpts) => {
        if (!mFail) return null;
        mFail = false;
        sendOpts.onTurnReserved?.(++sess.generation);
        await sendOpts.beforeProviderStart?.();
        await sendOpts.onAccepted?.(sendOpts.signal);
        throw new Error('HOST_MERGE_NET_FAIL');
      });
      const m1 = await hM.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-b', requestId: 'hm-1', body: 'HM_1' });
      const m2 = await hM.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-b', requestId: 'hm-2', body: 'HM_2' });
      const mergeRes = await hM.hub.mergePeerQueuedMessages({
        callerSessionId: 'sh-a',
        targetSessionId: 'sh-b',
        messageIds: [m1.message.id, m2.message.id],
        mergedBody: 'PR4_HOST_MERGED_BOTH',
      });
      assert.equal(mergeRes.ok, !failDbMerge);
      if (failDbMerge) {
        hM.rawDb.prepare(`UPDATE orca_team_messages SET delivery_status = 'pending' WHERE id = ?`).run(m2.message.id);
      }
      await hM.setBusy('sh-b', false);
      await settleUntil(() => !mFail && hM.coordinator.getProjection('sh-b').error !== null, 'pr4 host merged failed');
      assert.equal(hM.coordinator.hasRetryablePeerDelivery('sh-b', m2.message.id), true);
      const retryB = await hM.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-b', requestId: 'hm-2', body: 'HM_2' });
      assert.equal(retryB.ok, true);
      assert.equal(retryB.dispatchMode, 'queued');
      await hM.coordinator.retryLastError('sh-b');
      await settleUntil(() => (hM.deliveredTurns.get('sh-b')?.length ?? 0) === 1, 'pr4 host merged delivered');
      await settleUntil(
        () => hM.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(m1.message.id).delivery_status === 'accepted',
        'pr4 host merged accepted',
      );
      assert.ok(hM.deliveredTurns.get('sh-b')[0].text.includes('PR4_HOST_MERGED_BOTH'));
    }

    for (const uncPersisted of [true, false]) {
      const hUnc = await openHostHubEnv();
      seedTeam(hUnc.rawDb, 'team-hunc', 'lead-hunc', [
        { workerId: 'w-a', sessionId: 'sh-a', label: 'Alice' },
        { workerId: 'w-b', sessionId: 'sh-b', label: 'Bob' },
      ]);
      await hUnc.hub.setTeamLinks({
        teamId: 'team-hunc',
        actor: 'lead',
        changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' }],
      });
      await hUnc.setBusy('sh-b', true);
      let uFail = true;
      installSendFailure(hUnc, 'sh-b', async (sess, _text, sendOpts) => {
        if (!uFail) return null;
        uFail = false;
        sendOpts.onTurnReserved?.(++sess.generation);
        await sendOpts.beforeProviderStart?.();
        if (uncPersisted) await sendOpts.onAccepted?.(sendOpts.signal);
        throw Object.assign(new Error('TURN_DISPATCH_UNCONFIRMED'), {
          name: 'TurnDispatchUnconfirmedError',
          code: 'TURN_DISPATCH_UNCONFIRMED',
        });
      });
      const uSent = await hUnc.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-b', requestId: 'hunc-1', body: 'PR4_HOST_UNC' });
      await hUnc.setBusy('sh-b', false);
      await settleUntil(() => !uFail && hUnc.coordinator.getProjection('sh-b').error !== null, 'pr4 host uncertain failed');
      assert.equal(hUnc.coordinator.hasRetryablePeerDelivery('sh-b', uSent.message.id), false);
      assert.equal(hUnc.coordinator.hasUncertainPeerDeliveryRecovery('sh-b', uSent.message.id), true);
      const uRetry = await hUnc.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-b', requestId: 'hunc-1', body: 'PR4_HOST_UNC' });
      assert.equal(uRetry.ok, false);
      assert.equal(uRetry.errorCode, 'DELIVERY_UNKNOWN');
      await hUnc.coordinator.retryLastError('sh-b');
      await awaitAgentInputQueueSnapshotPersistence('sh-b');
      assert.equal(hUnc.deliveredTurns.get('sh-b')?.length ?? 0, 0);
    }

    const hRst1 = await openHostHubEnv();
    seedTeam(hRst1.rawDb, 'team-hrst', 'lead-hrst', [
      { workerId: 'w-a', sessionId: 'sh-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sh-b', label: 'Bob' },
    ]);
    await hRst1.hub.setTeamLinks({
      teamId: 'team-hrst',
      actor: 'lead',
      changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' }],
    });
    await hRst1.setBusy('sh-b', true);
    let rFail = true;
    installSendFailure(hRst1, 'sh-b', async (sess, _text, sendOpts) => {
      if (!rFail) return null;
      rFail = false;
      sendOpts.onTurnReserved?.(++sess.generation);
      await sendOpts.beforeProviderStart?.();
      await sendOpts.onAccepted?.(sendOpts.signal);
      throw new Error('HOST_CRASH_AFTER_PREP');
    });
    await hRst1.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-b', requestId: 'hrst-1', body: 'PR4_HOST_RST_PREP' });
    await hRst1.setBusy('sh-b', false);
    await settleUntil(() => !rFail && hRst1.coordinator.getProjection('sh-b').error !== null, 'pr4 host restart prep');
    const { profileDir, ownerId } = hRst1;
    await hRst1.closeWithoutDelete();

    const hRst2 = await openHostHubEnv({ profileDir, ownerId });
    const rRetry = await hRst2.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-b', requestId: 'hrst-1', body: 'PR4_HOST_RST_PREP' });
    assert.equal(rRetry.ok, false);
    assert.equal(rRetry.errorCode, 'DELIVERY_UNKNOWN');

    const hStale = await openHostHubEnv();
    seedTeam(hStale.rawDb, 'team-hstale', 'lead-hstale', [
      { workerId: 'w-a', sessionId: 'sh-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sh-b', label: 'Bob' },
    ]);
    await hStale.hub.setTeamLinks({
      teamId: 'team-hstale',
      actor: 'lead',
      changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' }],
    });
    await hStale.setBusy('sh-b', true);
    let sFail = true;
    installSendFailure(hStale, 'sh-b', async (sess, _text, sendOpts) => {
      if (!sFail) return null;
      sFail = false;
      sendOpts.onTurnReserved?.(++sess.generation);
      await sendOpts.beforeProviderStart?.();
      await sendOpts.onAccepted?.(sendOpts.signal);
      throw new Error('HOST_STALE_PRE_HANDOFF');
    });
    await hStale.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-b', requestId: 'hstale-1', body: 'PR4_HOST_STALE' });
    await hStale.setBusy('sh-b', false);
    await settleUntil(() => !sFail && hStale.coordinator.getProjection('sh-b').error !== null, 'pr4 host stale failed');
    hStale.rawDb.prepare(`UPDATE orca_team_links SET link_epoch = link_epoch + 1 WHERE team_id = 'team-hstale'`).run();
    const sRetry = await hStale.hub.sendPeerMessage({ senderSessionId: 'sh-a', recipientSessionId: 'sh-b', requestId: 'hstale-1', body: 'PR4_HOST_STALE' });
    assert.equal(sRetry.ok, false);
    assert.equal(sRetry.errorCode, 'LINK_EPOCH_MISMATCH');
    await hStale.coordinator.retryLastError('sh-b');
    await awaitAgentInputQueueSnapshotPersistence('sh-b');
    assert.equal(hStale.deliveredTurns.get('sh-b')?.length ?? 0, 0);

    for (const uncPersisted of [false, true]) {
      for (const action of ['manual', 'restart']) {
        const hU = await openHostHubEnv();
        seedTeam(hU.rawDb, 'team-hunc-direct', 'lead-hunc-direct', [
          { workerId: 'w-a', sessionId: 'sh-a', label: 'Alice' },
          { workerId: 'w-b', sessionId: 'sh-b', label: 'Bob' },
        ]);
        await hU.hub.setTeamLinks({
          teamId: 'team-hunc-direct',
          actor: 'lead',
          changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' }],
        });
        await hU.setBusy('sh-b', true);
        let sendCalls = 0;
        installSendFailure(hU, 'sh-b', async (sess, _text, sendOpts) => {
          sendCalls += 1;
          if (sendCalls > 1) return null;
          sendOpts.onTurnReserved?.(++sess.generation);
          await sendOpts.beforeProviderStart?.();
          if (uncPersisted) await sendOpts.onAccepted?.(sendOpts.signal);
          throw Object.assign(new Error('TURN_DISPATCH_UNCONFIRMED'), {
            name: 'TurnDispatchUnconfirmedError',
            code: 'TURN_DISPATCH_UNCONFIRMED',
          });
        });
        const sent = await hU.hub.sendPeerMessage({
          senderSessionId: 'sh-a',
          recipientSessionId: 'sh-b',
          requestId: `hunc-direct-${uncPersisted}-${action}`,
          body: 'PR4_HOST_UNC_NO_SENDER_RETRY',
        });
        await hU.setBusy('sh-b', false);
        await settleUntil(
          () => sendCalls > 0 && hU.coordinator.getProjection('sh-b').error !== null,
          `pr4 host uncertain direct failed ${uncPersisted}/${action}`,
        );
        await settleUntil(
          () =>
            hU.rawDb
              .prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`)
              .get(sent.message.id)?.delivery_status === 'uncertain',
          `pr4 host uncertain persisted in db ${uncPersisted}/${action}`,
        );
        await awaitAgentInputQueueSnapshotPersistence('sh-b');

        if (action === 'manual') {
          const retryOutcome = await hU.coordinator.retryLastErrorWithOutcome('sh-b');
          assert.equal(retryOutcome.outcome, 'no-progress');
          await awaitAgentInputQueueSnapshotPersistence('sh-b');
          assert.equal(sendCalls, 1);
          assert.equal(hU.deliveredTurns.get('sh-b')?.length ?? 0, 0);
        } else {
          const { profileDir: uProfileDir, ownerId: uOwnerId } = hU;
          await hU.closeWithoutDelete();
          const hU2 = await openHostHubEnv({ profileDir: uProfileDir, ownerId: uOwnerId });
          const startup = await hU2.hub.recoverPeerCollabOnStartup();
          assert.equal(startup.resumedSessions.includes('sh-b'), false);
          assert.equal(hU2.deliveredTurns.get('sh-b')?.length ?? 0, 0);
          hU2.coordinator.resume('sh-b');
          await awaitAgentInputQueueSnapshotPersistence('sh-b');
          assert.equal(hU2.deliveredTurns.get('sh-b')?.length ?? 0, 0);
          await hU2.closeWithoutDelete();
        }
      }
    }

    const hReclaim = await openHostHubEnv();
    seedTeam(hReclaim.rawDb, 'team-hreclaim', 'lead-hreclaim', [
      { workerId: 'w-a', sessionId: 'sh-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sh-b', label: 'Bob' },
    ]);
    await hReclaim.hub.setTeamLinks({
      teamId: 'team-hreclaim',
      actor: 'lead',
      changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' }],
    });
    const busySess = await hReclaim.startBusyTurn('sh-b');
    const steeredUuids = [];
    const origSteer = busySess.steer.bind(busySess);
    busySess.steer = async (msg, opts) => {
      if (opts?.messageUuid) steeredUuids.push(opts.messageUuid);
      return origSteer(msg, opts);
    };
    const steerSent = await hReclaim.hub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-b',
      requestId: 'pr4-hreclaim-1',
      delivery: 'steer',
      body: 'PR4_HOST_RECLAIM_STEER',
    });
    assert.equal(steerSent.ok, true);
    assert.equal(steerSent.dispatchMode, 'steered');
    assert.equal(steeredUuids.length, 1);
    assert.equal(
      hReclaim.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(steerSent.message.id)?.delivery_status,
      'accepted',
    );
    await hReclaim.coordinator.stop('sh-b', { keepQueue: true, pauseQueue: true });
    hReclaim.coordinator.reclaimDiscardedSteers('sh-b', steeredUuids);
    await settleUntil(
      () =>
        hReclaim.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(steerSent.message.id)?.delivery_status
        === 'queued',
      'pr4 host reclaimed steer reverted to queued',
    );
    await hReclaim.setBusy('sh-b', false);
    hReclaim.coordinator.resume('sh-b');
    await settleUntil(
      () => (hReclaim.deliveredTurns.get('sh-b') ?? []).some((t) => t.text.includes('PR4_HOST_RECLAIM_STEER')),
      'pr4 host reclaimed steer delivered as turn',
    );
    assert.equal(
      hReclaim.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(steerSent.message.id)?.delivery_status,
      'accepted',
    );

    const hRev = await openHostHubEnv({ enableHostNotices: true });
    seedTeam(hRev.rawDb, 'team-hrev', 'lead-hrev', [
      { workerId: 'w-rep', sessionId: 'sh-rep', label: 'Reporter' },
      { workerId: 'w-src', sessionId: 'sh-src', label: 'Source' },
    ]);
    await hRev.hub.setTeamLinks({
      teamId: 'team-hrev',
      actor: 'lead',
      changes: [{ memberASessionId: 'sh-src', memberBSessionId: 'sh-rep', action: 'connect' }],
    });
    await hRev.setBusy('lead-hrev', true);
    let revAttempts = 0;
    installSendFailure(hRev, 'lead-hrev', async (sess, _text, sendOpts) => {
      revAttempts += 1;
      if (revAttempts === 1) {
        sendOpts.onTurnReserved?.(++sess.generation);
        await sendOpts.beforeProviderStart?.();
        await sendOpts.onAccepted?.(sendOpts.signal);
        throw new Error('HOST_REVIEW_PRE_HANDOFF_FAIL');
      }
      return null;
    });
    const revBase = await hRev.hub.sendPeerMessage({
      senderSessionId: 'sh-src',
      recipientSessionId: 'sh-rep',
      requestId: 'hrev-base',
      body: 'HOST_REV_BASE',
    });
    const revRep = await hRev.hub.recordLeadReportAdoption({
      teamId: 'team-hrev',
      reporterSessionId: 'sh-rep',
      leadSessionId: 'lead-hrev',
      reportId: 'hrev-report',
      adoptedMessageIds: [revBase.message.id],
      summary: 'host review summary',
    });
    const revCorr = await hRev.hub.sendPeerMessage({
      senderSessionId: 'sh-src',
      recipientSessionId: 'sh-rep',
      requestId: 'hrev-corr',
      messageKind: 'correction',
      correctsMessageId: revBase.message.id,
      body: 'HOST_REV_FIX',
    });
    const origLeadCid = `orca-peer-review:${revRep.message.id}:${revCorr.message.id}:lead`;
    await settleUntil(
      () => hRev.coordinator.getQueueControlSnapshot('lead-hrev').pendingQueue.some((i) => i.clientId === origLeadCid),
      'host review notice queued',
    );
    await hRev.setBusy('lead-hrev', false);
    await settleUntil(
      () => revAttempts === 1 && hRev.coordinator.getProjection('lead-hrev').error !== null,
      'host review notice failed pre-handoff',
    );
    const revRetry = await hRev.coordinator.retryLastErrorWithOutcome('lead-hrev');
    assert.equal(revRetry.outcome, 'resumed');
    await settleUntil(
      () => (hRev.deliveredTurns.get('lead-hrev') ?? []).some((t) => t.text.includes(revCorr.message.id)),
      'host retried review notice delivered',
    );
    await hRev.setBusy('lead-hrev', false);
    await settleUntil(
      () =>
        JSON.parse(
          hRev.rawDb.prepare(`SELECT references_json FROM orca_team_messages WHERE id = ?`).get(revRep.message.id).references_json,
        ).reviewNotices?.[revCorr.message.id]?.lead?.state === 'accepted',
      'host retried review notice stored accepted',
    );
    const revStamp = hRev.rawDb
      .prepare(`SELECT json_extract(agent_meta, '$.peerHandoffConfirmed') AS ok FROM messages WHERE session_id = 'lead-hrev' AND client_id = ?`)
      .get(origLeadCid)?.ok;
    assert.equal(revStamp, 1);
    hRev.rawDb.prepare(`UPDATE sessions SET cleared_at = ? WHERE id = 'lead-hrev'`).run(Date.now() + 10);
    const revAfterClear = await hRev.hub.listPendingReportReviews({ teamId: 'team-hrev', reportId: 'hrev-report' });
    assert.equal(revAfterClear.reviews[0]?.receiptsByCorrectionId?.[revCorr.message.id]?.lead?.state, 'accepted');
    await awaitAgentInputQueueSnapshotPersistence('lead-hrev');
    const { profileDir: revProfileDir, ownerId: revOwnerId } = hRev;
    await hRev.closeWithoutDelete();

    const hRev2 = await openHostHubEnv({ profileDir: revProfileDir, ownerId: revOwnerId, enableHostNotices: true });
    await hRev2.hub.recoverPeerCollabOnStartup();
    const revAfterRestart = await hRev2.hub.listPendingReportReviews({ teamId: 'team-hrev', reportId: 'hrev-report' });
    assert.equal(revAfterRestart.reviews[0]?.receiptsByCorrectionId?.[revCorr.message.id]?.lead?.state, 'accepted');
    assert.equal(hRev2.deliveredTurns.get('lead-hrev')?.length ?? 0, 0);
    await hRev2.closeWithoutDelete();

    const hIso = await openHostHubEnv();
    seedTeam(hIso.rawDb, 'team-hiso', 'lead-hiso', [
      { workerId: 'w-a', sessionId: 'sh-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sh-b', label: 'Bob' },
    ]);
    await hIso.hub.setTeamLinks({
      teamId: 'team-hiso',
      actor: 'lead',
      changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' }],
    });
    const busyIsoSess = await hIso.startBusyTurn('sh-b');
    const sentIso = await hIso.hub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-b',
      requestId: 'hiso-a',
      body: 'HOST_ISO_A',
    });
    assert.equal(sentIso.ok, true);
    hIso.coordinator.enqueue('sh-b', {
      clientId: 'host-normal-b',
      text: 'HOST_NORMAL_B',
      persistedContent: 'HOST_NORMAL_B',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      permissionMode: 'default',
      workingDir: '/tmp/orca-pr3-host',
      chatMessage: {
        id: 'm-host-normal-b',
        clientId: 'host-normal-b',
        role: 'user',
        content: 'HOST_NORMAL_B',
        createdAt: new Date().toISOString(),
      },
      createOpts: {
        id: 'sh-b',
        agentKind: 'claude-code',
        workingDir: '/tmp/orca-pr3-host',
        model: 'claude-sonnet-4-6',
        permissionMode: 'default',
      },
    });
    let aAttempted = 0;
    let keepLiveRunning = false;
    const origSend = busyIsoSess.send.bind(busyIsoSess);
    busyIsoSess.send = async (msg, sendOpts) => {
      const text = typeof msg === 'string' ? msg : JSON.stringify(msg);
      if (text.includes('HOST_ISO_A')) {
        aAttempted += 1;
        keepLiveRunning = true;
        await sendOpts?.onAccepted?.();
        throw Object.assign(new Error('TURN_DISPATCH_UNCONFIRMED'), {
          name: 'TurnDispatchUnconfirmedError',
          code: 'TURN_DISPATCH_UNCONFIRMED',
        });
      }
      return origSend(msg, sendOpts);
    };
    const origIsRunning = busyIsoSess.isTurnRunning.bind(busyIsoSess);
    busyIsoSess.isTurnRunning = () => keepLiveRunning || origIsRunning();
    await hIso.setBusy('sh-b', false);
    await settleUntil(() => aAttempted === 1 && hIso.coordinator.getProjection('sh-b').error !== null, 'host A uncertain');
    assert.equal((hIso.deliveredTurns.get('sh-b') ?? []).filter((t) => t.text.includes('HOST_NORMAL_B')).length, 0);
    keepLiveRunning = false;
    busyIsoSess.close?.();
    hIso.coordinator.onExternalTurnSettled('sh-b');
    await settleUntil(
      () => (hIso.deliveredTurns.get('sh-b') ?? []).some((t) => t.text.includes('HOST_NORMAL_B')),
      'host B drains once live session settles',
    );
    assert.equal((hIso.deliveredTurns.get('sh-b') ?? []).filter((t) => t.text.includes('HOST_NORMAL_B')).length, 1);
    assert.equal(aAttempted, 1);
    assert.equal(await hIso.coordinator.checkPeerDeliveryReceipt('sh-b', sentIso.message.id), 'uncertain');

    let hostRewindCalls = 0;
    let hostFailRewind = true;
    const hFail = await openHostHubEnv({
      onRewindPersistedUserMessage: async () => {
        hostRewindCalls += 1;
        if (hostFailRewind) throw new Error('Message persistence is paused');
        return false;
      },
    });
    seedTeam(hFail.rawDb, 'team-hfail', 'lead-hfail', [
      { workerId: 'w-a', sessionId: 'sh-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sh-b', label: 'Bob' },
    ]);
    await hFail.hub.setTeamLinks({
      teamId: 'team-hfail',
      actor: 'lead',
      changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' }],
    });
    const busyFailSess = await hFail.startBusyTurn('sh-b');
    const failUuids = [];
    const origFailSteer = busyFailSess.steer.bind(busyFailSess);
    busyFailSess.steer = async (msg, opts) => {
      if (opts?.messageUuid) failUuids.push(opts.messageUuid);
      return origFailSteer(msg, opts);
    };
    const failSteer = await hFail.hub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-b',
      requestId: 'hfail-1',
      delivery: 'steer',
      body: 'HOST_FAIL_RETRACT',
    });
    assert.equal(failSteer.ok, true);
    await hFail.coordinator.stop('sh-b', { keepQueue: true, pauseQueue: true });
    hFail.coordinator.reclaimDiscardedSteers('sh-b', failUuids);
    await awaitAgentInputQueueSnapshotPersistence('sh-b');
    await hFail.setBusy('sh-b', false);
    hFail.coordinator.resume('sh-b');
    await settleUntil(() => hFail.coordinator.getProjection('sh-b').error !== null, 'host failed delete keeps item');
    assert.equal(
      hFail.coordinator.getQueueControlSnapshot('sh-b').pendingQueue.some((q) => q.clientId === failSteer.message.id),
      true,
    );
    const callsBeforeRead = hostRewindCalls;
    assert.equal(await hFail.coordinator.checkPeerDeliveryReceipt('sh-b', failSteer.message.id), 'absent');
    assert.equal(hostRewindCalls, callsBeforeRead);
    const reopenProfile = hFail.profileDir;
    const reopenOwner = hFail.ownerId;
    await hFail.closeWithoutDelete();
    const hFail2 = await openHostHubEnv({ profileDir: reopenProfile, ownerId: reopenOwner });
    await hFail2.coordinator.ensureQueueRestored('sh-b');
    assert.equal(
      hFail2.coordinator.getQueueControlSnapshot('sh-b').pendingQueue.some((q) => q.clientId === failSteer.message.id),
      true,
    );
    hFail2.coordinator.resume('sh-b');
    await settleUntil(
      () => (hFail2.deliveredTurns.get('sh-b') ?? []).some((t) => t.text.includes('HOST_FAIL_RETRACT')),
      'host reopen delivers reclaimed steer once',
    );
    assert.equal(
      (hFail2.deliveredTurns.get('sh-b') ?? []).filter((t) => t.text.includes('HOST_FAIL_RETRACT')).length,
      1,
    );
    await hFail2.closeWithoutDelete();

    const hRevUnc = await openHostHubEnv({ enableHostNotices: true });
    seedTeam(hRevUnc.rawDb, 'team-hrev-unc', 'lead-hrev-unc', [
      { workerId: 'w-rep', sessionId: 'sh-rep', label: 'Reporter' },
      { workerId: 'w-src', sessionId: 'sh-src', label: 'Source' },
    ]);
    await hRevUnc.hub.setTeamLinks({
      teamId: 'team-hrev-unc',
      actor: 'lead',
      changes: [{ memberASessionId: 'sh-src', memberBSessionId: 'sh-rep', action: 'connect' }],
    });
    const uncOrig = await hRevUnc.hub.sendPeerMessage({
      senderSessionId: 'sh-src',
      recipientSessionId: 'sh-rep',
      requestId: 'hrev-unc-orig',
      body: 'HOST_REV_UNC_ORIG',
    });
    assert.equal(uncOrig.ok, true);
    const uncRep = await hRevUnc.hub.recordLeadReportAdoption({
      teamId: 'team-hrev-unc',
      reporterSessionId: 'sh-rep',
      leadSessionId: 'lead-hrev-unc',
      reportId: 'hrev-unc-report',
      adoptedMessageIds: [uncOrig.message.id],
      summary: 'Host review uncertain adoption',
    });
    assert.equal(uncRep.ok, true);
    await hRevUnc.setBusy('lead-hrev-unc', true);
    let revUncAttempts = 0;
    installSendFailure(hRevUnc, 'lead-hrev-unc', async (sess, payload, sendOpts) => {
      const body = typeof payload === 'string' ? payload : String(payload?.content ?? '');
      if (body.includes('report_review_needed') && body.includes('HOST_REV_UNC_CORR')) {
        revUncAttempts += 1;
        sendOpts.onTurnReserved?.(++sess.generation);
        await sendOpts.beforeProviderStart?.();
        await sendOpts.onAccepted?.(sendOpts.signal);
        throw Object.assign(new Error('TURN_DISPATCH_UNCONFIRMED'), {
          name: 'TurnDispatchUnconfirmedError',
          code: 'TURN_DISPATCH_UNCONFIRMED',
        });
      }
      return null;
    });
    const uncCorr = await hRevUnc.hub.sendPeerMessage({
      senderSessionId: 'sh-src',
      recipientSessionId: 'sh-rep',
      requestId: 'hrev-unc-corr',
      messageKind: 'correction',
      correctsMessageId: uncOrig.message.id,
      body: 'HOST_REV_UNC_CORR',
    });
    assert.equal(uncCorr.ok, true);
    const uncLeadCid = `orca-peer-review:${uncRep.message.id}:${uncCorr.message.id}:lead`;
    await settleUntil(
      () => hRevUnc.coordinator.getQueueControlSnapshot('lead-hrev-unc').pendingQueue.some((i) => i.clientId === uncLeadCid),
      'host review notice queued ahead of user tail',
    );
    hRevUnc.coordinator.enqueue('lead-hrev-unc', {
      clientId: 'lead-tail-b',
      text: 'LEAD_TAIL_B',
      persistedContent: 'LEAD_TAIL_B',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      permissionMode: 'default',
      workingDir: '/tmp/orca-pr3-host',
      chatMessage: {
        id: 'm-lead-tail-b',
        clientId: 'lead-tail-b',
        role: 'user',
        content: 'LEAD_TAIL_B',
        createdAt: new Date().toISOString(),
      },
      createOpts: {
        id: 'lead-hrev-unc',
        agentKind: 'claude-code',
        workingDir: '/tmp/orca-pr3-host',
        model: 'claude-sonnet-4-6',
        permissionMode: 'default',
      },
    });
    await hRevUnc.setBusy('lead-hrev-unc', false);
    const readHostReviewState = (db) => {
      const refs = JSON.parse(
        db.prepare(`SELECT references_json FROM orca_team_messages WHERE id = ?`).get(uncRep.message.id)?.references_json ?? '{}',
      );
      return refs?.reviewNotices?.[uncCorr.message.id]?.lead?.state;
    };
    await settleUntil(
      () =>
        revUncAttempts === 1
        && readHostReviewState(hRevUnc.rawDb) === 'unknown'
        && (hRevUnc.deliveredTurns.get('lead-hrev-unc') ?? []).some((t) => t.text.includes('LEAD_TAIL_B')),
      'host review uncertain isolates while tail drains',
    );
    assert.equal(revUncAttempts, 1);
    const { profileDir: uncProf, ownerId: uncOwner } = hRevUnc;
    await awaitAgentInputQueueSnapshotPersistence('lead-hrev-unc');
    await hRevUnc.closeWithoutDelete();

    const hRevUnc2 = await openHostHubEnv({ profileDir: uncProf, ownerId: uncOwner, enableHostNotices: true });
    await hRevUnc2.hub.recoverPeerCollabOnStartup();
    assert.equal(readHostReviewState(hRevUnc2.rawDb), 'unknown');
    const hostListUnc = await hRevUnc2.hub.listPendingReportReviews({
      teamId: 'team-hrev-unc',
      reportId: 'hrev-unc-report',
    });
    assert.equal(hostListUnc.reviews[0]?.receiptsByCorrectionId?.[uncCorr.message.id]?.lead?.state, 'unknown');
    assert.equal(hRevUnc2.deliveredTurns.get('lead-hrev-unc')?.length ?? 0, 0);

    hRevUnc2.rawDb
      .prepare(
        `UPDATE messages SET agent_meta = json_set(coalesce(agent_meta, '{}'), '$.peerHandoffConfirmed', 1)
         WHERE session_id = 'lead-hrev-unc' AND client_id = ? AND role = 'user'`,
      )
      .run(uncLeadCid);
    await hRevUnc2.hub.recoverPeerCollabOnStartup();
    assert.equal(readHostReviewState(hRevUnc2.rawDb), 'accepted');
    assert.equal(hRevUnc2.deliveredTurns.get('lead-hrev-unc')?.length ?? 0, 0);
    await hRevUnc2.closeWithoutDelete();
  } finally {
    if (prevFlag === undefined) delete process.env.CINDY_ORCA_PEER_COLLAB;
    else process.env.CINDY_ORCA_PEER_COLLAB = prevFlag;
  }
});
