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
import { createHostSessionControl } from './session-control.ts';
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
  configureHostOwner({ userDataDir: profileDir, ownerId });

  const sharedProfile = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  let opened;
  try {
    const layout = hostRuntimeLayout();
    configureAppDataDir(path.join(profileDir, 'app-data'));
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
    persistMessage: async (sessionId, input) => {
      if (input?.clientId) {
        opened.db
          .prepare(`INSERT OR IGNORE INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
          .run(randomUUID(), input.clientId, sessionId, input.role ?? 'user', typeof input.content === 'string' ? input.content : '', Date.now());
      }
    },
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
  });
  cleanupQueues.push(inputQueue);

  const coordinator = inputQueue.orcaCoordinator();
  const dispatcher = createOrcaInterAgentDispatcher({
    createId: () => `host-orca-${randomUUID()}`,
    isOrcaPeerCollabEnabled: () => enabled,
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
    if (opts.onWrapTx) opts.onWrapTx(txArgs);
    return dbClient.tx('orcaPeerCollab.tx', txArgs);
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
    awaitQueuePersistence: awaitAgentInputQueueSnapshotPersistence,
    notifyVoidedMessages: (notices) => {
      voidNotices.push(...notices);
    },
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
