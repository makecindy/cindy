import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkHostIpcValue, findHostIpcEntry, ORCA_PEER_BOARD_CHANGED } from '@cindy/maker-shared/host-ipc-registry';
import {
  applyBoardDelta,
  applyBoardLiveQueueOverlay,
  applyBoardSnapshot,
  beginBoardSnapshotLoad,
  clearBoardStateForFailure,
  createEmptyOrcaBoardState,
} from '@cindy/maker-shared/orca-peer-board-sync';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { createInputQueue } from './input-queue.mjs';
import { createHostOrca } from './orca.ts';
import { createHostMessageStore } from '../message-store.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { configureHostOwner } from './claude-auth.mjs';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { bindOrcaTeamStoreOutput } from '../../../desktop/src/main/localDb/orcaTeamStore.ts';
import {
  awaitAgentInputQueueSnapshotPersistence,
  getPersistedInputClientIds,
  loadAgentInputQueueSnapshotState,
  readPersistedInputReceiptStates,
  saveAgentInputQueueSnapshot,
} from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.ts';
import { getHostOrcaPeerCollabSettingsService, orcaPeerCollabAssembly } from '../assembly/orca-peer-collab.ts';

function assertIpcSchema(channel, value) {
  const entry = findHostIpcEntry(channel);
  assert.ok(entry, `missing registry entry for ${channel}`);
  assert.equal(checkHostIpcValue(entry.result, value, channel), null, `schema mismatch for ${channel}`);
}

function seedTeam(rawDb, teamId, leadSessionId, workers, createdAt = 1_700_000_000_000) {
  const insertSession = rawDb.prepare(
    `INSERT OR IGNORE INTO sessions (id, title, status, agent_kind, working_dir, orca_role, created_at, updated_at)
     VALUES (?, ?, 'active', 'claude-code', '/tmp/orca-pr5-host', ?, ?, ?)`,
  );
  insertSession.run(leadSessionId, leadSessionId, 'lead', createdAt, createdAt);
  rawDb
    .prepare(
      `INSERT INTO orca_teams (id, lead_session_id, status, created_at, updated_at)
       VALUES (?, ?, 'active', ?, ?)`,
    )
    .run(teamId, leadSessionId, createdAt, createdAt);
  const insertWorker = rawDb.prepare(
    `INSERT INTO orca_workers (id, team_id, session_id, status, label, role, created_at, updated_at)
     VALUES (?, ?, ?, 'working', ?, 'coder', ?, ?)`,
  );
  for (const w of workers) {
    insertSession.run(w.sessionId, w.label, 'worker', createdAt, createdAt);
    insertWorker.run(w.workerId, teamId, w.sessionId, w.label, createdAt, createdAt);
  }
}

async function openHostBoardEnv(opts = {}) {
  const profileDir = opts.profileDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'orca-pr5-host-board-'));
  const ownerId = opts.ownerId ?? 'host-owner-a';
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

  const ownerDir = path.join(profileDir, 'owners', ownerId);
  fs.mkdirSync(ownerDir, { recursive: true });
  const dbClient = createDbClientForHandle({
    db: opened.db,
    drizzle: opened.drizzle,
    dispose: async () => opened.db.close(),
  });
  setCurrentDbClient(dbClient, ownerId);
  bindOrcaTeamStoreOutput({
    broadcastSessionPatch: () => {},
    compactSessionToolResults: async () => {},
  });

  const maker = createFakeMaker();
  const publishedEvents = [];
  let orcaRef = null;
  let ownerStamp = { dataOwnerId: ownerId, ownerGeneration: 1 };
  let boundaryPending = false;
  let writable = true;

  const settingsService = getHostOrcaPeerCollabSettingsService(profileDir);
  const inputQueue = createInputQueue({
    getMaker: () => maker,
    getOrca: () => orcaRef,
    isOrcaPeerCollabEnabled: () => settingsService.isEffectiveEnabled(),
    getOwner: () => getCurrentDbClientSnapshot(),
    readOwnerStamp: () => ownerStamp,
    statDirectory: async () => ({ isDirectory: () => true }),
    readSession: async (id) => {
      const row = opened.db.prepare(`SELECT status, working_dir, orca_role, orca_remote_lead FROM sessions WHERE id = ?`).get(id);
      return {
        id,
        status: row?.status ?? 'active',
        agentKind: 'claude-code',
        model: 'claude-sonnet-4-6',
        workingDir: row?.working_dir ?? '/tmp/orca-pr5-host',
        providerId: null,
        permissionMode: 'default',
        planModeEnabled: false,
        orcaRole: row?.orca_role ?? null,
        ...(row?.orca_remote_lead ? { orcaRemoteLead: row.orca_remote_lead } : {}),
      };
    },
    readAuthorizationHistory: async () => [],
    persistMessage: createHostMessageStore({
      getOwner: getCurrentDbClientSnapshot,
      publish: () => {},
    }),
    sent: () => {},
    admitLocalRoute: async () => {},
    hub: { publish: (ev) => publishedEvents.push(ev) },
    loadQueueSnapshot: (id) => loadAgentInputQueueSnapshotState(id),
    persistQueueSnapshot: (id, items, stopped, paused) => saveAgentInputQueueSnapshot(id, items, stopped, paused),
    getPersistedClientIds: getPersistedInputClientIds,
    readPersistedInputReceipts: readPersistedInputReceiptStates,
    saveCancelledInputDelivery: async (id, clientId) => {
      opened.db
        .prepare(
          `INSERT OR IGNORE INTO messages (id, client_id, session_id, role, content, created_at, rewind_at)
           VALUES (?, ?, ?, 'message_tombstone', 'null', ?, ?)`,
        )
        .run(`tomb-${id}-${clientId}`, clientId, id, Date.now(), Date.now());
      return true;
    },
  });

  const orca = createHostOrca({
    profileDir,
    ownerDir,
    current: () => true,
    getMaker: () => maker,
    input: inputQueue,
    selection: {
      admitLocalRoute: async () => ({}),
      assertReviewSettingsUnlocked: async () => undefined,
      pendingSwitches: { get: () => undefined },
    },
    modelGroups: { resolveStart: async () => null },
    assertProviderExecutionSupported: () => undefined,
    readProviderViews: async () => [],
    readClaudeApiKey: () => null,
    admitPluginEngine: async () => undefined,
    selfDeviceId: () => 'host-dev-1',
    remoteInvoke: async () => ({ ok: false, errorCode: 'UNSUPPORTED', message: 'unsupported' }),
    listDevices: async () => [],
    hasConfirmationChannel: () => false,
    readOwnerStamp: () => ownerStamp,
    t: (key) => key,
    publish: (ev) => publishedEvents.push(ev),
  });
  orcaRef = orca;
  await orca.initialize();

  const ctx = testAssemblyContext({
    profileDir,
    runtime: { owner: ownerId },
    eventHub: { publish: (ev) => publishedEvents.push(ev) },
    assertWritable: () => {
      if (!writable) throw Object.assign(new Error('profile held'), { code: 'PROFILE_HELD' });
    },
    localDbAdmission: {
      readOwnerStamp: () => ownerStamp,
      isOwnerBoundaryPending: () => boundaryPending,
      profileHoldGeneration: () => 1,
      assertWritable: () => {
        if (!writable) throw Object.assign(new Error('profile held'), { code: 'PROFILE_HELD' });
      },
    },
    memberOrca: () => orcaRef,
  });
  const bindings = orcaPeerCollabAssembly.bind(ctx);

  async function invoke(channel, args = [], reqOverrides = {}) {
    const replyChecks = [];
    const controller = new AbortController();
    const request = {
      owner: { ...ownerStamp },
      signal: controller.signal,
      assertCallerAuthorized: () => undefined,
      registerReplyCheck: (fn) => replyChecks.push(fn),
      ...reqOverrides,
    };
    const result = await bindings[channel](args, request);
    assertIpcSchema(channel, result);
    for (const check of replyChecks) {
      assert.equal(check(), true, `reply check failed for ${channel}`);
    }
    return result;
  }

  async function setBusy(sessionId, busy) {
    const coordinator = inputQueue.orcaCoordinator();
    await coordinator.ensureQueueRestored(sessionId);
    let live = maker.getSession(sessionId);
    if (!live) {
      live = await maker.createSession({
        id: sessionId,
        agentKind: 'claude-code',
        workingDir: '/tmp/orca-pr5-host',
        model: 'claude-sonnet-4-6',
        permissionMode: 'default',
      });
    }
    if (busy) {
      live.running = true;
      coordinator.setInteractionLock(sessionId, 'host-test-busy', true);
    } else {
      live.running = false;
      coordinator.setInteractionLock(sessionId, 'host-test-busy', false);
      live.emit({ type: 'done' });
      coordinator.onTurnEvent(sessionId, 'done');
    }
  }

  return {
    profileDir,
    ownerId,
    rawDb: opened.db,
    maker,
    settingsService,
    orca,
    inputQueue,
    bindings,
    publishedEvents,
    invoke,
    setBusy,
    setOwnerStamp(next) {
      ownerStamp = next;
    },
    setBoundaryPending(next) {
      boundaryPending = next;
    },
    setWritable(next) {
      writable = next;
    },
    async close(keepFiles = false) {
      await orca.close?.().catch(() => {});
      await inputQueue.dispose?.().catch(() => {});
      setCurrentDbClient(null);
      await dbClient.dispose();
      if (!keepFiles && !opts.profileDir) {
        fs.rmSync(profileDir, { recursive: true, force: true });
      }
    },
  };
}

test('PR 5 Host assembly serves all 8 board/settings channels, pushes stamped board/queue events, enforces write/owner guards, and handles P5/triggers/backup reset', async () => {
  const prevEnv = process.env.CINDY_ORCA_PEER_COLLAB;
  delete process.env.CINDY_ORCA_PEER_COLLAB;
  let env = null;
  let env2 = null;
  try {
    env = await openHostBoardEnv();
    seedTeam(env.rawDb, 'team-h5', 'lead-h5', [
      { workerId: 'hw1', sessionId: 'hs-a', label: 'Alpha' },
      { workerId: 'hw2', sessionId: 'hs-b', label: 'Beta' },
      { workerId: 'hw3', sessionId: 'hs-c', label: 'Gamma' },
    ]);

    const offSettings = await env.invoke('maker:orca-peer-collab:get-settings');
    assert.equal(offSettings.effectiveEnabled, false);
    const offSnap = await env.invoke('maker:orca-peer-collab:get-board-snapshot', [{
      teamId: 'team-h5',
      callerSessionId: 'lead-h5',
      callerRole: 'lead',
    }]);
    assert.equal(offSnap.ok, false);
    assert.equal(offSnap.errorCode, 'FEATURE_DISABLED');

    process.env.CINDY_ORCA_PEER_COLLAB = '1';
    const onSettings = await env.invoke('maker:orca-peer-collab:set-settings', [{ enabled: true }]);
    assert.equal(onSettings.effectiveEnabled, true);

    const linked = await env.invoke('maker:orca-peer-collab:set-team-links', [{
      teamId: 'team-h5',
      actor: 'user',
      changes: [{ memberASessionId: 'hs-a', memberBSessionId: 'hs-b', action: 'connect' }],
    }]);
    assert.equal(linked.ok, true);
    assert.equal(linked.links.length, 1);

    await env.setBusy('hs-b', true);
    const sent1 = await env.orca.peerCollabHub.sendPeerMessage({
      senderSessionId: 'hs-a',
      recipientSessionId: 'hs-b',
      requestId: 'h5-m1',
      body: `HOST_LONG_${'Y'.repeat(350)}`,
    });
    assert.equal(sent1.ok, true);
    const sent2 = await env.orca.peerCollabHub.sendPeerMessage({
      senderSessionId: 'hs-a',
      recipientSessionId: 'hs-b',
      requestId: 'h5-m2',
      body: 'HOST_SECOND',
    });
    assert.equal(sent2.ok, true);

    const boardPushes = env.publishedEvents.filter((e) => e.type === 'plugin_push' && e.channel === ORCA_PEER_BOARD_CHANGED);
    assert.ok(boardPushes.length >= 2, 'expected stamped board-changed plugin_push events');
    assert.equal(boardPushes.at(-1).ownerStamp?.dataOwnerId, env.ownerId);

    const snap = await env.invoke('maker:orca-peer-collab:get-board-snapshot', [{
      teamId: 'team-h5',
      callerSessionId: 'lead-h5',
      callerRole: 'lead',
      limit: 10,
      summaryMaxChars: 64,
      includeLinks: true,
      includeLiveQueue: true,
    }]);
    assert.equal(snap.ok, true);
    assert.equal(snap.messages.length, 2);
    assert.equal(snap.liveQueue.recipientBusyBySession['hs-b'], true);
    assert.equal(snap.liveQueue.queuedByMessageId[sent1.message.id].position, 0);

    const detail = await env.invoke('maker:orca-peer-collab:get-message-detail', [{
      teamId: 'team-h5',
      messageId: sent1.message.id,
      callerSessionId: 'lead-h5',
      callerRole: 'lead',
    }]);
    assert.equal(detail.ok, true);
    assert.ok(detail.message.body.startsWith('HOST_LONG_'));

    const outsiderDetail = await env.invoke('maker:orca-peer-collab:get-message-detail', [{
      teamId: 'team-h5',
      messageId: sent1.message.id,
      callerSessionId: 'hs-c',
      callerRole: 'worker',
    }]);
    assert.equal(outsiderDetail.ok, false);
    assert.equal(outsiderDetail.errorCode, 'NOT_AUTHORIZED');

    const reviews = await env.invoke('maker:orca-peer-collab:list-pending-reviews', [{
      teamId: 'team-h5',
      callerSessionId: 'lead-h5',
      callerRole: 'lead',
    }]);
    assert.equal(reviews.ok, true);

    const senderLiveBefore = await env.invoke('maker:orca-peer-collab:get-board-live-queue', [{
      teamId: 'team-h5',
      callerSessionId: 'hs-a',
      callerRole: 'worker',
    }]);
    assert.equal(senderLiveBefore.ok, true);
    assert.equal(senderLiveBefore.liveQueue.queuedByMessageId[sent1.message.id].editable, true);

    const queueEventsBefore = env.publishedEvents.filter(
      (e) => e.type === 'plugin_push' && e.channel === ORCA_PEER_BOARD_CHANGED && e.payload?.kind === 'queue_changed',
    ).length;
    env.inputQueue.orcaCoordinator().hold('hs-b', sent1.message.id);
    await new Promise((r) => setImmediate(r));
    const queueEventsAfter = env.publishedEvents.filter(
      (e) => e.type === 'plugin_push' && e.channel === ORCA_PEER_BOARD_CHANGED && e.payload?.kind === 'queue_changed',
    ).length;
    assert.ok(queueEventsAfter > queueEventsBefore, 'Host input-queue projection should emit queue_changed board push');

    const liveQ = await env.invoke('maker:orca-peer-collab:get-board-live-queue', [{
      teamId: 'team-h5',
      callerSessionId: 'hs-a',
      callerRole: 'worker',
    }]);
    assert.equal(liveQ.ok, true);
    assert.equal(liveQ.liveQueue.queuedByMessageId[sent1.message.id].editable, false);
    env.inputQueue.orcaCoordinator().releaseHold('hs-b', sent1.message.id);

    const spoofLead = await env.invoke('maker:orca-peer-collab:get-board-snapshot', [{
      teamId: 'team-h5',
      callerSessionId: 'hs-c',
      callerRole: 'lead',
    }]);
    assert.equal(spoofLead.ok, false);
    assert.equal(spoofLead.errorCode, 'NOT_AUTHORIZED');

    const editRes = await env.orca.peerCollabHub.editPeerQueuedMessage({
      callerSessionId: 'hs-a',
      targetSessionId: 'hs-b',
      messageId: sent2.message.id,
      expectedRevision: 1,
      body: 'HOST_EDITED_DELTA',
    });
    assert.equal(editRes.ok, true);
    const delta1 = await env.invoke('maker:orca-peer-collab:sync-board-delta', [{
      teamId: 'team-h5',
      callerSessionId: 'lead-h5',
      callerRole: 'lead',
      afterSeq: snap.cursor.afterSeq,
      accountScopeId: snap.cursor.accountScopeId,
      hostInstanceId: snap.cursor.hostInstanceId,
      dbInstanceId: snap.cursor.dbInstanceId,
      syncEpoch: snap.cursor.syncEpoch,
      teamCreatedAt: snap.cursor.teamCreatedAt,
      boardEpoch: snap.cursor.boardEpoch,
    }]);
    assert.equal(delta1.ok, true);
    assert.equal(delta1.resetRequired, false);
    assert.ok(delta1.changes.some((c) => c.id === sent2.message.id && c.summary.includes('HOST_EDITED_DELTA')));

    await env.invoke('maker:orca-peer-collab:set-settings', [{ enabled: false }]);
    await env.invoke('maker:orca-peer-collab:set-settings', [{ enabled: true }]);
    const deltaHotReopen = await env.invoke('maker:orca-peer-collab:sync-board-delta', [{
      teamId: 'team-h5',
      callerSessionId: 'lead-h5',
      callerRole: 'lead',
      afterSeq: delta1.cursor.afterSeq,
      accountScopeId: delta1.cursor.accountScopeId,
      hostInstanceId: delta1.cursor.hostInstanceId,
      dbInstanceId: delta1.cursor.dbInstanceId,
      syncEpoch: delta1.cursor.syncEpoch,
      teamCreatedAt: delta1.cursor.teamCreatedAt,
      boardEpoch: delta1.cursor.boardEpoch,
    }]);
    assert.equal(deltaHotReopen.ok, true);
    assert.equal(deltaHotReopen.resetRequired, true);
    assert.equal(deltaHotReopen.resetReason, 'sync_epoch_changed');

    const freshSnap = await env.invoke('maker:orca-peer-collab:get-board-snapshot', [{
      teamId: 'team-h5',
      callerSessionId: 'lead-h5',
      callerRole: 'lead',
    }]);
    env.rawDb.prepare(`DELETE FROM orca_team_messages WHERE id = ?`).run(sent2.message.id);
    const deltaAfterDelete = await env.invoke('maker:orca-peer-collab:sync-board-delta', [{
      teamId: 'team-h5',
      callerSessionId: 'lead-h5',
      callerRole: 'lead',
      afterSeq: freshSnap.cursor.afterSeq,
      accountScopeId: freshSnap.cursor.accountScopeId,
      hostInstanceId: freshSnap.cursor.hostInstanceId,
      dbInstanceId: freshSnap.cursor.dbInstanceId,
      syncEpoch: freshSnap.cursor.syncEpoch,
      teamCreatedAt: freshSnap.cursor.teamCreatedAt,
      boardEpoch: freshSnap.cursor.boardEpoch,
    }]);
    assert.equal(deltaAfterDelete.ok, true);
    assert.equal(deltaAfterDelete.resetRequired, true);
    assert.equal(deltaAfterDelete.resetReason, 'board_epoch_changed');

    env.setWritable(false);
    await assert.rejects(
      () => env.invoke('maker:orca-peer-collab:set-settings', [{ enabled: false }]),
      /profile held/i,
    );
    env.setWritable(true);

    await assert.rejects(
      () => env.invoke(
        'maker:orca-peer-collab:get-board-snapshot',
        [{ teamId: 'team-h5', callerSessionId: 'lead-h5', callerRole: 'lead' }],
        { owner: { dataOwnerId: 'other-owner', ownerGeneration: 99 } },
      ),
      /owner changed/i,
    );

    const savedProfileDir = env.profileDir;
    const savedOwnerId = env.ownerId;
    await env.close(true);
    env = null;

    env2 = await openHostBoardEnv({ profileDir: savedProfileDir, ownerId: savedOwnerId });
    const deltaAfterRestart = await env2.invoke('maker:orca-peer-collab:sync-board-delta', [{
      teamId: 'team-h5',
      callerSessionId: 'lead-h5',
      callerRole: 'lead',
      afterSeq: freshSnap.cursor.afterSeq,
      accountScopeId: freshSnap.cursor.accountScopeId,
      hostInstanceId: freshSnap.cursor.hostInstanceId,
      dbInstanceId: freshSnap.cursor.dbInstanceId,
      syncEpoch: freshSnap.cursor.syncEpoch,
      teamCreatedAt: freshSnap.cursor.teamCreatedAt,
      boardEpoch: freshSnap.cursor.boardEpoch,
    }]);
    assert.equal(deltaAfterRestart.ok, true);
    assert.equal(deltaAfterRestart.resetRequired, true);
    assert.equal(deltaAfterRestart.resetReason, 'host_instance_changed');

    const hostSnap2 = await env2.invoke('maker:orca-peer-collab:get-board-snapshot', [{
      teamId: 'team-h5',
      callerSessionId: 'lead-h5',
      callerRole: 'lead',
      limit: 10,
      includeLiveQueue: true,
    }]);
    const wrongAccountDelta = await env2.invoke('maker:orca-peer-collab:sync-board-delta', [{
      teamId: 'team-h5',
      callerSessionId: 'lead-h5',
      callerRole: 'lead',
      afterSeq: hostSnap2.cursor.afterSeq,
      accountScopeId: 'other-account-scope',
      hostInstanceId: hostSnap2.cursor.hostInstanceId,
      dbInstanceId: hostSnap2.cursor.dbInstanceId,
      syncEpoch: hostSnap2.cursor.syncEpoch,
      teamCreatedAt: hostSnap2.cursor.teamCreatedAt,
      boardEpoch: hostSnap2.cursor.boardEpoch,
    }]);
    assert.equal(wrongAccountDelta.ok, true);
    assert.equal(wrongAccountDelta.resetRequired, true);
    assert.equal(wrongAccountDelta.resetReason, 'account_scope_changed');

    await env2.setBusy('hs-b', true);
    const raceOlder = await env2.orca.peerCollabHub.sendPeerMessage({
      senderSessionId: 'hs-a',
      recipientSessionId: 'hs-b',
      requestId: 'h5-race-1',
      body: 'HOST_RACE_OLDER',
    });
    await new Promise((r) => setImmediate(r));
    const raceNewer = await env2.orca.peerCollabHub.sendPeerMessage({
      senderSessionId: 'hs-a',
      recipientSessionId: 'hs-b',
      requestId: 'h5-race-2',
      body: 'HOST_RACE_NEWER_CANCEL',
    });
    assert.equal(raceOlder.ok, true);
    assert.equal(raceNewer.ok, true);
    const hp1 = await env2.invoke('maker:orca-peer-collab:get-board-snapshot', [{
      teamId: 'team-h5',
      callerSessionId: 'lead-h5',
      callerRole: 'lead',
      limit: 1,
      includeLiveQueue: true,
    }]);
    const hScope = { accountScopeId: hp1.cursor.accountScopeId, teamId: 'team-h5', callerSessionId: 'lead-h5', callerRole: 'lead' };
    const hParent = applyBoardSnapshot(createEmptyOrcaBoardState(hScope), hp1);
    const cancelTargetId = hp1.messages[0].id;
    const hCancel = await env2.orca.peerCollabHub.cancelPeerQueuedMessage({
      callerSessionId: 'hs-a',
      targetSessionId: 'hs-b',
      messageId: cancelTargetId,
    });
    assert.equal(hCancel.ok, true);
    const hp2 = await env2.invoke('maker:orca-peer-collab:get-board-snapshot', [{
      teamId: 'team-h5',
      callerSessionId: 'lead-h5',
      callerRole: 'lead',
      limit: 1,
      beforeCursor: hParent.nextBeforeCursor,
    }]);
    const hAfterP2 = applyBoardSnapshot(hParent, hp2, { appendPage: true });
    assert.equal(hAfterP2.cursor.afterSeq, hp1.cursor.afterSeq);
    const hCatchup = await env2.invoke('maker:orca-peer-collab:sync-board-delta', [{
      teamId: 'team-h5',
      callerSessionId: 'lead-h5',
      callerRole: 'lead',
      afterSeq: hAfterP2.cursor.afterSeq,
      accountScopeId: hAfterP2.cursor.accountScopeId,
      hostInstanceId: hAfterP2.cursor.hostInstanceId,
      dbInstanceId: hAfterP2.cursor.dbInstanceId,
      syncEpoch: hAfterP2.cursor.syncEpoch,
      teamCreatedAt: hAfterP2.cursor.teamCreatedAt,
      boardEpoch: hAfterP2.cursor.boardEpoch,
    }]);
    const hSynced = applyBoardDelta(hAfterP2, hCatchup);
    assert.equal(hSynced.messagesById[cancelTargetId]?.deliveryStatus, 'cancelled');
    assert.equal(hSynced.messagesById[cancelTargetId]?.summary, '');

    const hLoad = beginBoardSnapshotLoad(createEmptyOrcaBoardState(hScope));
    const hOff = clearBoardStateForFailure(hLoad.state, 'FEATURE_DISABLED');
    const hStale = applyBoardSnapshot(hOff, hp1, { loadToken: hLoad.loadToken });
    assert.equal(hStale.orderedMessageIds.length, 0);
    assert.equal(hStale.resetReason, 'feature_disabled');

    const hwScope = { accountScopeId: hp1.cursor.accountScopeId, teamId: 'team-h5', callerSessionId: 'hs-a', callerRole: 'worker' };
    const hwSnap = await env2.invoke('maker:orca-peer-collab:get-board-snapshot', [{
      teamId: 'team-h5',
      callerSessionId: 'hs-a',
      callerRole: 'worker',
      limit: 10,
      includeLiveQueue: true,
    }]);
    const hwState = applyBoardSnapshot(createEmptyOrcaBoardState(hwScope), hwSnap);
    const survivorId = cancelTargetId === raceNewer.message.id ? raceOlder.message.id : raceNewer.message.id;
    const hEarlierLq = (await env2.invoke('maker:orca-peer-collab:get-board-live-queue', [{
      teamId: 'team-h5',
      callerSessionId: 'hs-a',
      callerRole: 'worker',
    }])).liveQueue;
    env2.inputQueue.orcaCoordinator().hold('hs-b', survivorId);
    const hNewerLq = (await env2.invoke('maker:orca-peer-collab:get-board-live-queue', [{
      teamId: 'team-h5',
      callerSessionId: 'hs-a',
      callerRole: 'worker',
    }])).liveQueue;
    assert.ok(hNewerLq.liveQueueSeq > hEarlierLq.liveQueueSeq);
    const hOutOfOrder = applyBoardLiveQueueOverlay(applyBoardLiveQueueOverlay(hwState, hNewerLq), hEarlierLq);
    assert.equal(hOutOfOrder.liveQueue.queuedByMessageId[survivorId]?.editable, false);
    const hSnapRace = beginBoardSnapshotLoad(hwState);
    const hRaced = applyBoardSnapshot(
      applyBoardLiveQueueOverlay(hSnapRace.state, hNewerLq),
      hwSnap,
      { loadToken: hSnapRace.loadToken },
    );
    assert.equal(hRaced.liveQueue.queuedByMessageId[survivorId]?.editable, false);
    assert.equal(applyBoardLiveQueueOverlay(clearBoardStateForFailure(hwState, 'FEATURE_DISABLED'), hNewerLq).liveQueue, null);
  } finally {
    await env?.close().catch(() => {});
    await env2?.close().catch(() => {});
    if (prevEnv === undefined) delete process.env.CINDY_ORCA_PEER_COLLAB;
    else process.env.CINDY_ORCA_PEER_COLLAB = prevEnv;
  }
});

test('PR 5 Host assembly short-circuits env gate, survives EACCES settings on ordinary queues, keeps reads zero-side-effect, exposes live queue truth, and handles channelKind + multi-row latestSeq', async () => {
  const prevEnv = process.env.CINDY_ORCA_PEER_COLLAB;
  let envOff = null;
  let envOn = null;
  let lockedSettingsPath = null;
  try {
    delete process.env.CINDY_ORCA_PEER_COLLAB;
    envOff = await openHostBoardEnv({ ownerId: 'host-gate-off' });
    seedTeam(envOff.rawDb, 'team-off', 'lead-off', [
      { workerId: 'wo1', sessionId: 'so-a', label: 'A' },
    ]);
    const offSettingsPath = path.join(envOff.profileDir, 'orca-peer-collab-settings.json');
    fs.writeFileSync(offSettingsPath, JSON.stringify({ enabled: true, updatedAt: 1, disableEpoch: 0 }));

    let settingsReadCount = 0;
    const origReadFileSync = fs.readFileSync;
    fs.readFileSync = function patchedRead(filePath, ...rest) {
      if (String(filePath).includes('orca-peer-collab-settings.json')) settingsReadCount += 1;
      return origReadFileSync.call(this, filePath, ...rest);
    };
    try {
      await envOff.setBusy('lead-off', true);
      for (let i = 0; i < 20; i++) {
        await envOff.inputQueue.enqueue('lead-off', {
          text: `ordinary-host-${i}`,
          clientId: `ordinary-host-${i}`,
        });
      }
      assert.equal(envOff.inputQueue.orcaCoordinator().getProjection('lead-off').pendingQueue.length, 20);
      assert.equal(settingsReadCount, 0);
    } finally {
      fs.readFileSync = origReadFileSync;
    }
    await envOff.close();
    envOff = null;

    process.env.CINDY_ORCA_PEER_COLLAB = '1';
    envOn = await openHostBoardEnv({ ownerId: 'host-gate-on' });
    seedTeam(envOn.rawDb, 'team-live', 'lead-live', [
      { workerId: 'wl1', sessionId: 'sl-a', label: 'A' },
      { workerId: 'wl2', sessionId: 'sl-b', label: 'B' },
    ]);
    lockedSettingsPath = path.join(envOn.profileDir, 'orca-peer-collab-settings.json');
    const lockedInitialPayload = JSON.stringify({ enabled: true, updatedAt: 1, disableEpoch: 0 });
    fs.writeFileSync(lockedSettingsPath, lockedInitialPayload);
    if (process.platform === 'win32') {
      fs.rmSync(lockedSettingsPath, { force: true });
      fs.mkdirSync(lockedSettingsPath);
    } else {
      fs.chmodSync(lockedSettingsPath, 0o000);
    }

    const safeView = await envOn.invoke('maker:orca-peer-collab:get-settings');
    assert.equal(safeView.effectiveEnabled, false);
    await envOn.setBusy('lead-live', true);
    await envOn.inputQueue.enqueue('lead-live', {
      text: 'ordinary-under-eacces',
      clientId: 'ordinary-under-eacces',
    });
    assert.ok(envOn.inputQueue.orcaCoordinator().getProjection('lead-live').pendingQueue.some((i) => i.clientId === 'ordinary-under-eacces'));
    await assert.rejects(() => envOn.invoke('maker:orca-peer-collab:set-settings', [{ enabled: true }]));

    if (process.platform === 'win32') {
      fs.rmSync(lockedSettingsPath, { recursive: true, force: true });
      fs.writeFileSync(lockedSettingsPath, lockedInitialPayload);
    } else {
      fs.chmodSync(lockedSettingsPath, 0o600);
    }
    lockedSettingsPath = null;
    await envOn.invoke('maker:orca-peer-collab:set-settings', [{ enabled: true }]);
    await envOn.invoke('maker:orca-peer-collab:set-team-links', [{
      teamId: 'team-live',
      actor: 'user',
      changes: [{ memberASessionId: 'sl-a', memberBSessionId: 'sl-b', action: 'connect' }],
    }]);

    const coldLq = await envOn.invoke('maker:orca-peer-collab:get-board-live-queue', [{
      teamId: 'team-live',
      callerSessionId: 'lead-live',
      callerRole: 'lead',
    }]);
    assert.equal(coldLq.liveQueue.queueRestoredBySession['sl-b'], false);
    await envOn.inputQueue.orcaCoordinator().ensureQueueRestored('sl-b');
    const restoredLq = await envOn.invoke('maker:orca-peer-collab:get-board-live-queue', [{
      teamId: 'team-live',
      callerSessionId: 'lead-live',
      callerRole: 'lead',
    }]);
    assert.equal(restoredLq.liveQueue.queueRestoredBySession['sl-b'], true);

    const queueEventsBeforeDirect = envOn.publishedEvents.filter(
      (ev) => ev.type === 'plugin_push' && ev.channel === ORCA_PEER_BOARD_CHANGED && ev.payload?.kind === 'queue_changed',
    ).length;
    const directRes = await envOn.orca.peerCollabHub.sendPeerMessage({
      senderSessionId: 'sl-a',
      recipientSessionId: 'sl-b',
      requestId: 'host-direct-1',
      body: 'HOST_DIRECT_1',
    });
    assert.equal(directRes.ok, true);
    const queueEventsAfterDirect = envOn.publishedEvents.filter(
      (ev) => ev.type === 'plugin_push' && ev.channel === ORCA_PEER_BOARD_CHANGED && ev.payload?.kind === 'queue_changed',
    ).length;
    assert.ok(queueEventsAfterDirect > queueEventsBeforeDirect);

    await envOn.setBusy('sl-b', true);
    const m1 = await envOn.orca.peerCollabHub.sendPeerMessage({
      senderSessionId: 'sl-a',
      recipientSessionId: 'sl-b',
      requestId: 'hm-1',
      body: 'HM1',
    });
    const m2 = await envOn.orca.peerCollabHub.sendPeerMessage({
      senderSessionId: 'sl-a',
      recipientSessionId: 'sl-b',
      requestId: 'hm-2',
      body: 'HM2',
    });
    const m3 = await envOn.orca.peerCollabHub.sendPeerMessage({
      senderSessionId: 'sl-a',
      recipientSessionId: 'sl-b',
      requestId: 'hm-3',
      body: 'HM3',
    });
    assert.equal(m1.ok && m2.ok && m3.ok, true);

    const mergeRes = await envOn.orca.peerCollabHub.mergePeerQueuedMessages({
      callerSessionId: 'sl-a',
      targetSessionId: 'sl-b',
      messageIds: [m1.message.id, m2.message.id],
      mergedBody: 'MERGED_HM12',
    });
    assert.equal(mergeRes.ok, true);
    const maxSeq = envOn.rawDb.prepare('SELECT MAX(change_seq) AS m FROM orca_team_messages WHERE team_id = ?').get('team-live').m;
    const lastPushSeq = [...envOn.publishedEvents]
      .reverse()
      .find((ev) => ev.type === 'plugin_push' && ev.channel === ORCA_PEER_BOARD_CHANGED && ev.payload?.kind === 'message_changed')?.payload?.latestSeq;
    assert.equal(lastPushSeq, maxSeq);

    envOn.inputQueue.orcaCoordinator().hold('sl-b', m1.message.id);
    await envOn.inputQueue.orcaCoordinator().stop('sl-b', { keepQueue: true, pauseQueue: true });
    await awaitAgentInputQueueSnapshotPersistence('sl-b');
    const pausedLq = (await envOn.invoke('maker:orca-peer-collab:get-board-live-queue', [{
      teamId: 'team-live',
      callerSessionId: 'lead-live',
      callerRole: 'lead',
    }])).liveQueue;
    assert.equal(pausedLq.queuePausedBySession['sl-b'], true);
    assert.equal(pausedLq.queuedByMessageId[m1.message.id]?.held, true);
    assert.equal(pausedLq.queuedByMessageId[m1.message.id]?.editable, false);

    await new Promise((r) => setImmediate(r));
    const changesBeforeReads = envOn.rawDb.prepare('SELECT total_changes() AS c').get().c;
    const eventsBeforeReads = envOn.publishedEvents.length;
    const peerSnap = await envOn.invoke('maker:orca-peer-collab:get-board-snapshot', [{
      teamId: 'team-live',
      callerSessionId: 'lead-live',
      callerRole: 'lead',
      channelKind: 'peer',
      includeLinks: true,
      includeLiveQueue: true,
    }]);
    assert.equal(peerSnap.cursor.channelKind, 'peer');
    const mismatchDelta = await envOn.invoke('maker:orca-peer-collab:sync-board-delta', [{
      teamId: 'team-live',
      callerSessionId: 'lead-live',
      callerRole: 'lead',
      afterSeq: peerSnap.cursor.afterSeq,
      accountScopeId: peerSnap.cursor.accountScopeId,
      hostInstanceId: peerSnap.cursor.hostInstanceId,
      dbInstanceId: peerSnap.cursor.dbInstanceId,
      syncEpoch: peerSnap.cursor.syncEpoch,
      teamCreatedAt: peerSnap.cursor.teamCreatedAt,
      boardEpoch: peerSnap.cursor.boardEpoch,
      channelKind: null,
      cursorChannelKind: peerSnap.cursor.channelKind,
    }]);
    assert.equal(mismatchDelta.resetRequired, true);
    assert.equal(mismatchDelta.resetReason, 'channel_scope_changed');
    await envOn.invoke('maker:orca-peer-collab:get-board-live-queue', [{
      teamId: 'team-live',
      callerSessionId: 'lead-live',
      callerRole: 'lead',
    }]);
    await envOn.invoke('maker:orca-peer-collab:get-message-detail', [{
      teamId: 'team-live',
      messageId: m1.message.id,
      callerSessionId: 'lead-live',
      callerRole: 'lead',
    }]);
    await envOn.invoke('maker:orca-peer-collab:list-pending-reviews', [{
      teamId: 'team-live',
      callerSessionId: 'lead-live',
      callerRole: 'lead',
    }]);
    assert.equal(envOn.rawDb.prepare('SELECT total_changes() AS c').get().c, changesBeforeReads);
    assert.equal(envOn.publishedEvents.length, eventsBeforeReads);
  } finally {
    if (lockedSettingsPath && fs.existsSync(lockedSettingsPath)) {
      if (fs.statSync(lockedSettingsPath).isDirectory()) fs.rmSync(lockedSettingsPath, { recursive: true, force: true });
      else fs.chmodSync(lockedSettingsPath, 0o600);
    }
    await envOff?.close().catch(() => {});
    await envOn?.close().catch(() => {});
    if (prevEnv === undefined) delete process.env.CINDY_ORCA_PEER_COLLAB;
    else process.env.CINDY_ORCA_PEER_COLLAB = prevEnv;
  }
});

test('PR 5 Host assembly serializes toggles, voids stale cross-account queued peer messages via disableEpoch without touching inactive DB, and converges review notices across discard and toggle interleaving', async () => {
  const prevEnv = process.env.CINDY_ORCA_PEER_COLLAB;
  process.env.CINDY_ORCA_PEER_COLLAB = '1';
  const sharedProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-pr5-host-acct-'));
  let envA1 = null;
  let envB = null;
  let envA2 = null;
  let envRev = null;
  try {
    envA1 = await openHostBoardEnv({ profileDir: sharedProfile, ownerId: 'host-acct-A' });
    seedTeam(envA1.rawDb, 'team-ha', 'lead-ha', [
      { workerId: 'wha1', sessionId: 'sha-1', label: 'A1' },
      { workerId: 'wha2', sessionId: 'sha-2', label: 'A2' },
    ]);
    await envA1.invoke('maker:orca-peer-collab:set-team-links', [{
      teamId: 'team-ha',
      actor: 'user',
      changes: [{ memberASessionId: 'sha-1', memberBSessionId: 'sha-2', action: 'connect' }],
    }]);

    await envA1.setBusy('sha-2', false);
    const acceptedA = await envA1.orca.peerCollabHub.sendPeerMessage({
      senderSessionId: 'sha-1',
      recipientSessionId: 'sha-2',
      requestId: 'ha-accepted',
      body: 'ACCEPTED_A',
    });
    assert.equal(acceptedA.ok, true);
    assert.equal(acceptedA.message.deliveryStatus, 'accepted');
    await envA1.setBusy('sha-2', true);
    const queuedA = await envA1.orca.peerCollabHub.sendPeerMessage({
      senderSessionId: 'sha-1',
      recipientSessionId: 'sha-2',
      requestId: 'ha-queued',
      body: 'QUEUED_STALE_A',
    });
    assert.equal(queuedA.ok, true);
    assert.equal(queuedA.message.deliveryStatus, 'queued');
    await awaitAgentInputQueueSnapshotPersistence('sha-2');
    await envA1.close(true);
    envA1 = null;

    const dbAPath = path.join(sharedProfile, 'owners', 'host-acct-A', 'cindy.db');
    const statBeforeB = fs.existsSync(dbAPath) ? fs.statSync(dbAPath) : null;

    envB = await openHostBoardEnv({ profileDir: sharedProfile, ownerId: 'host-acct-B' });
    seedTeam(envB.rawDb, 'team-hb', 'lead-hb', [
      { workerId: 'whb1', sessionId: 'shb-1', label: 'B1' },
    ]);
    const toggleStart = envB.publishedEvents.length;
    const [offB, onB] = await Promise.all([
      envB.invoke('maker:orca-peer-collab:set-settings', [{ enabled: false }]),
      envB.invoke('maker:orca-peer-collab:set-settings', [{ enabled: true }]),
    ]);
    assert.equal(offB.effectiveEnabled, false);
    assert.equal(onB.effectiveEnabled, true);
    const toggleSeq = envB.publishedEvents
      .slice(toggleStart)
      .filter((ev) => ev.type === 'plugin_push' && ev.channel === ORCA_PEER_BOARD_CHANGED && (ev.payload?.kind === 'disabled' || ev.payload?.kind === 'enabled'))
      .map((ev) => ev.payload.kind);
    assert.deepEqual(toggleSeq, ['disabled', 'enabled']);

    envB.setWritable(false);
    await assert.rejects(() => envB.invoke('maker:orca-peer-collab:set-settings', [{ enabled: false }]));
    envB.setWritable(true);
    const recoveredOn = await envB.invoke('maker:orca-peer-collab:set-settings', [{ enabled: true }]);
    assert.equal(recoveredOn.effectiveEnabled, true);

    await envB.close(true);
    envB = null;
    if (statBeforeB) {
      const statAfterB = fs.statSync(dbAPath);
      assert.equal(statAfterB.mtimeMs, statBeforeB.mtimeMs);
      assert.equal(statAfterB.size, statBeforeB.size);
    }

    envA2 = await openHostBoardEnv({ profileDir: sharedProfile, ownerId: 'host-acct-A' });
    await envA2.inputQueue.orcaCoordinator().ensureQueueRestored('sha-2');
    await envA2.inputQueue.orcaCoordinator().drain('sha-2');
    const rowAccepted = envA2.rawDb.prepare('SELECT delivery_status FROM orca_team_messages WHERE id = ?').get(acceptedA.message.id);
    const rowQueued = envA2.rawDb.prepare('SELECT delivery_status, error_code FROM orca_team_messages WHERE id = ?').get(queuedA.message.id);
    assert.equal(rowAccepted.delivery_status, 'accepted');
    assert.equal(rowQueued.delivery_status, 'voided_disconnected');
    assert.equal(rowQueued.error_code, 'PEER_COLLAB_DISABLED');
    await envA2.close(true);
    envA2 = null;

    envRev = await openHostBoardEnv({ ownerId: 'host-rev' });
    seedTeam(envRev.rawDb, 'team-hr', 'lead-hr', [
      { workerId: 'whr1', sessionId: 'shr-1', label: 'Sender' },
      { workerId: 'whr2', sessionId: 'shr-2', label: 'Reporter' },
    ]);
    await envRev.invoke('maker:orca-peer-collab:set-team-links', [{
      teamId: 'team-hr',
      actor: 'user',
      changes: [{ memberASessionId: 'shr-1', memberBSessionId: 'shr-2', action: 'connect' }],
    }]);
    const basis = await envRev.orca.peerCollabHub.sendPeerMessage({
      senderSessionId: 'shr-1',
      recipientSessionId: 'shr-2',
      requestId: 'hr-basis',
      body: 'HR_BASIS',
    });
    assert.equal(basis.ok, true);
    await envRev.setBusy('shr-2', false);

    const report = await envRev.orca.peerCollabHub.recordLeadReportAdoption({
      teamId: 'team-hr',
      reporterSessionId: 'shr-2',
      leadSessionId: 'lead-hr',
      reportId: 'hr-rep-1',
      adoptedMessageIds: [basis.message.id],
      summary: 'HR_REPORT',
    });
    assert.equal(report.ok, true);

    await envRev.setBusy('lead-hr', true);
    await envRev.setBusy('shr-2', true);
    const corr1 = await envRev.orca.peerCollabHub.sendPeerMessage({
      senderSessionId: 'shr-1',
      recipientSessionId: 'shr-2',
      requestId: 'hr-corr-1',
      messageKind: 'correction',
      correctsMessageId: basis.message.id,
      body: 'HR_CORR_1',
    });
    assert.equal(corr1.ok, true);
    const pendingInit1 = await envRev.invoke('maker:orca-peer-collab:list-pending-reviews', [{
      teamId: 'team-hr',
      callerSessionId: 'lead-hr',
      callerRole: 'lead',
    }]);
    const leadNotice1 = pendingInit1.reviews[0].receiptsByCorrectionId[corr1.message.id].lead.clientId;
    const reporterNotice1 = pendingInit1.reviews[0].receiptsByCorrectionId[corr1.message.id].reporter.clientId;

    const lq1 = (await envRev.invoke('maker:orca-peer-collab:get-board-live-queue', [{
      teamId: 'team-hr',
      callerSessionId: 'lead-hr',
      callerRole: 'lead',
    }])).liveQueue;
    assert.equal(lq1.queuedReviewNoticesByClientId[leadNotice1]?.recipientRole, 'lead');
    assert.equal(lq1.queuedReviewNoticesByClientId[reporterNotice1]?.recipientRole, 'reporter');

    envRev.inputQueue.orcaCoordinator().remove('lead-hr', leadNotice1);
    await awaitAgentInputQueueSnapshotPersistence('lead-hr');
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    const pending1 = await envRev.invoke('maker:orca-peer-collab:list-pending-reviews', [{
      teamId: 'team-hr',
      callerSessionId: 'lead-hr',
      callerRole: 'lead',
    }]);
    assert.equal(pending1.reviews[0]?.receiptsByCorrectionId[corr1.message.id]?.lead?.state, 'rejected');
    assert.equal(pending1.reviews[0]?.receiptsByCorrectionId[corr1.message.id]?.lead?.errorCode, 'DELIVERY_REMOVED');
    assert.equal(pending1.reviews[0]?.receiptsByCorrectionId[corr1.message.id]?.reporter?.state, 'queued');

    for (let i = 0; i < 40; i++) {
      const proj = envRev.inputQueue.orcaCoordinator().getProjection('shr-2');
      if (proj.pendingQueue.length === 0 && !proj.turnInProgress) {
        await envRev.setBusy('shr-2', false);
        break;
      }
      await envRev.setBusy('shr-2', false);
      await envRev.inputQueue.orcaCoordinator().drain('shr-2');
      await new Promise((r) => setImmediate(r));
    }
    const corr2 = await envRev.orca.peerCollabHub.sendPeerMessage({
      senderSessionId: 'shr-1',
      recipientSessionId: 'shr-2',
      requestId: 'hr-corr-2',
      messageKind: 'correction',
      correctsMessageId: basis.message.id,
      body: 'HR_CORR_2',
    });
    assert.equal(corr2.ok, true);
    assert.equal(corr2.message.deliveryStatus, 'accepted');
    const pendingInit2 = await envRev.invoke('maker:orca-peer-collab:list-pending-reviews', [{
      teamId: 'team-hr',
      callerSessionId: 'lead-hr',
      callerRole: 'lead',
    }]);
    const reporterNotice2 = pendingInit2.reviews[0].receiptsByCorrectionId[corr2.message.id].reporter.clientId;

    await envRev.invoke('maker:orca-peer-collab:set-settings', [{ enabled: false }]);
    for (let i = 0; i < 40; i++) {
      await envRev.setBusy('lead-hr', false);
      await envRev.inputQueue.orcaCoordinator().drain('lead-hr');
      await new Promise((r) => setImmediate(r));
      const proj = envRev.inputQueue.orcaCoordinator().getProjection('lead-hr');
      if (proj.pendingQueue.length === 0 && !proj.turnInProgress) break;
    }
    await awaitAgentInputQueueSnapshotPersistence('lead-hr');
    envRev.inputQueue.orcaCoordinator().remove('shr-2', reporterNotice2);
    await awaitAgentInputQueueSnapshotPersistence('shr-2');
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    await envRev.invoke('maker:orca-peer-collab:set-settings', [{ enabled: true }]);
    await envRev.orca.peerCollabHub.recoverPeerCollabOnStartup();

    const pending2 = await envRev.invoke('maker:orca-peer-collab:list-pending-reviews', [{
      teamId: 'team-hr',
      callerSessionId: 'lead-hr',
      callerRole: 'lead',
    }]);
    assert.equal(pending2.reviews[0]?.receiptsByCorrectionId[corr2.message.id]?.lead?.state, 'accepted');
    assert.equal(pending2.reviews[0]?.receiptsByCorrectionId[corr2.message.id]?.reporter?.state, 'rejected');
    assert.equal(pending2.reviews[0]?.receiptsByCorrectionId[corr2.message.id]?.reporter?.errorCode, 'DELIVERY_REMOVED');
  } finally {
    await envA1?.close(true).catch(() => {});
    await envB?.close(true).catch(() => {});
    await envA2?.close(true).catch(() => {});
    await envRev?.close().catch(() => {});
    fs.rmSync(sharedProfile, { recursive: true, force: true });
    if (prevEnv === undefined) delete process.env.CINDY_ORCA_PEER_COLLAB;
    else process.env.CINDY_ORCA_PEER_COLLAB = prevEnv;
  }
});

test('Host PR5 audit hardening: atomic OFF cleanup, settings EACCES/truncated resilience, N1b/N2/N6/N5 live pushes, and nullable channelKind snapshot schema', async () => {
  const prevEnv = process.env.CINDY_ORCA_PEER_COLLAB;
  process.env.CINDY_ORCA_PEER_COLLAB = '1';
  const waitUntil = async (predicate, label, timeoutMs = 5_000) => {
    const deadline = performance.now() + timeoutMs;
    while (!predicate()) {
      if (performance.now() > deadline) {
        throw new Error(`condition not reached: ${label}`);
      }
      await new Promise((r) => setImmediate(r));
    }
  };
  const drainMicroticks = async (count = 8) => {
    for (let i = 0; i < count; i += 1) {
      await new Promise((r) => setImmediate(r));
    }
  };
  const CH = 'maker:orca-peer-collab:';
  const tempRoots = [];
  const closers = [];
  let releaseFailSend = null;
  try {
    const envOff = await openHostBoardEnv();
    closers.push(() => envOff.close());
    seedTeam(envOff.rawDb, 'team-hof', 'lead-hof', [
      { workerId: 'whof-a', sessionId: 'shof-a', label: 'A' },
      { workerId: 'whof-b', sessionId: 'shof-b', label: 'B' },
    ]);
    await envOff.invoke(CH + 'set-team-links', [{
      teamId: 'team-hof',
      actor: 'user',
      changes: [{ memberASessionId: 'shof-a', memberBSessionId: 'shof-b', action: 'connect' }],
    }]);
    await envOff.setBusy('shof-b', true);
    const pre = await envOff.orca.peerCollabHub.sendPeerMessage({
      senderSessionId: 'shof-a',
      recipientSessionId: 'shof-b',
      requestId: 'hof-1',
      body: 'HOST_ORIGINAL_BEFORE_OFF',
    });
    assert.equal(pre.ok, true);
    await awaitAgentInputQueueSnapshotPersistence('shof-b');
    envOff.rawDb.exec(
      `CREATE TRIGGER test_host_off_fail BEFORE UPDATE ON orca_team_messages WHEN NEW.delivery_status='voided_disconnected' BEGIN SELECT RAISE(ABORT, 'cleanup failed'); END`,
    );
    await assert.rejects(() => envOff.invoke(CH + 'set-settings', [{ enabled: false }]));
    assert.equal(envOff.rawDb.prepare('SELECT peer_collab_disable_epoch AS v FROM orca_teams WHERE id = ?').get('team-hof').v, 0);
    envOff.rawDb.exec('DROP TRIGGER test_host_off_fail');
    const reOn = await envOff.invoke(CH + 'set-settings', [{ enabled: true }]);
    assert.equal(reOn.effectiveEnabled, true);
    assert.equal(envOff.rawDb.prepare('SELECT peer_collab_disable_epoch AS v FROM orca_teams WHERE id = ?').get('team-hof').v, 1);
    await envOff.setBusy('shof-b', false);
    await drainMicroticks();
    assert.equal(envOff.rawDb.prepare('SELECT delivery_status FROM orca_team_messages WHERE id = ?').get(pre.message.id).delivery_status, 'voided_disconnected');
    assert.equal((envOff.maker.getSession('shof-b')?.sent ?? []).filter((s) => String(s).includes('HOST_ORIGINAL_BEFORE_OFF')).length, 0);

    const nullSnapRes = await envOff.invoke(CH + 'get-board-snapshot', [{
      teamId: 'team-hof',
      callerSessionId: 'lead-hof',
      callerRole: 'lead',
      channelKind: null,
      limit: 20,
    }]);
    assert.equal(nullSnapRes.ok, true);
    assert.equal(nullSnapRes.cursor.channelKind, null);
    assert.equal(nullSnapRes.requestedBeforeCursor, null);
    assertIpcSchema(CH + 'get-board-snapshot', nullSnapRes);
    const snapEntry = findHostIpcEntry(CH + 'get-board-snapshot');
    assert.equal(
      checkHostIpcValue(snapEntry.params[0], { teamId: 'team-hof', callerSessionId: 'lead-hof', callerRole: 'lead', channelKind: null }, 'params'),
      null,
    );
    assert.notEqual(
      checkHostIpcValue(snapEntry.params[0], { teamId: 'team-hof', callerSessionId: 'lead-hof', callerRole: 'lead', channelKind: 'invalid' }, 'params'),
      null,
    );
    await envOff.close();

    for (const faultKind of ['denied', 'truncated']) {
      const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), `orca-host-settings-${faultKind}-`));
      tempRoots.push(profileDir);
      const settingsFile = path.join(profileDir, 'orca-peer-collab-settings.json');
      let e1 = await openHostBoardEnv({ profileDir, ownerId: 'host-u' });
      try {
        seedTeam(e1.rawDb, 'team-hu', 'lead-hu', [
          { workerId: 'whu-a', sessionId: 'shu-a', label: 'A' },
          { workerId: 'whu-b', sessionId: 'shu-b', label: 'B' },
        ]);
        await e1.invoke(CH + 'set-settings', [{ enabled: true }]);
        await e1.invoke(CH + 'set-team-links', [{
          teamId: 'team-hu',
          actor: 'user',
          changes: [{ memberASessionId: 'shu-a', memberBSessionId: 'shu-b', action: 'connect' }],
        }]);
        await e1.setBusy('shu-b', true);
        const queued = await e1.orca.peerCollabHub.sendPeerMessage({
          senderSessionId: 'shu-a',
          recipientSessionId: 'shu-b',
          requestId: `hu-${faultKind}`,
          body: 'HOST_SURVIVES_SETTINGS_FAULT',
        });
        assert.equal(queued.ok, true);
        await awaitAgentInputQueueSnapshotPersistence('shu-b');
        await e1.close(true);
        e1 = null;

        const original = fs.readFileSync(settingsFile);
        if (faultKind === 'denied') {
          if (process.platform === 'win32') {
            fs.rmSync(settingsFile, { force: true });
            fs.mkdirSync(settingsFile);
          } else {
            fs.chmodSync(settingsFile, 0o000);
          }
        } else {
          fs.writeFileSync(settingsFile, '{"enabled":', 'utf8');
        }

        const e2 = await openHostBoardEnv({ profileDir, ownerId: 'host-u' });
        closers.push(() => e2.close(true));
        assert.equal(e2.settingsService.isEffectiveEnabled(), false);
        await e2.orca.peerCollabHub.reconcileMissedDisableOnTakeover();
        await e2.orca.peerCollabHub.recoverPeerCollabOnStartup();
        assert.equal(e2.rawDb.prepare('SELECT delivery_status FROM orca_team_messages WHERE id = ?').get(queued.message.id).delivery_status, 'queued');
        assert.equal((e2.maker.getSession('shu-b')?.sent ?? []).filter((s) => String(s).includes('HOST_SURVIVES_SETTINGS_FAULT')).length, 0);

        if (faultKind === 'denied') {
          if (process.platform === 'win32') {
            fs.rmSync(settingsFile, { recursive: true, force: true });
            fs.writeFileSync(settingsFile, original);
          } else {
            fs.chmodSync(settingsFile, 0o600);
          }
        } else {
          fs.writeFileSync(settingsFile, original);
        }
        assert.equal(e2.settingsService.isEffectiveEnabled(), true);
        await e2.orca.peerCollabHub.recoverPeerCollabOnStartup();
        await waitUntil(
          () => (e2.maker.getSession('shu-b')?.sent ?? []).filter((s) => String(s).includes('HOST_SURVIVES_SETTINGS_FAULT')).length === 1,
          `recovered delivery for ${faultKind}`,
        );
        await e2.close(true);
      } finally {
        if (fs.existsSync(settingsFile)) {
          if (fs.statSync(settingsFile).isDirectory()) fs.rmSync(settingsFile, { recursive: true, force: true });
          else fs.chmodSync(settingsFile, 0o600);
        }
        if (e1) await e1.close(true).catch(() => {});
      }
    }

    const liveProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-host-live-n-'));
    tempRoots.push(liveProfile);
    let eCold = await openHostBoardEnv({ profileDir: liveProfile, ownerId: 'host-live' });
    seedTeam(eCold.rawDb, 'team-hl', 'lead-hl', [
      { workerId: 'whl-a', sessionId: 'shl-a', label: 'A' },
      { workerId: 'whl-b', sessionId: 'shl-b', label: 'B' },
    ]);
    await eCold.invoke(CH + 'set-team-links', [{
      teamId: 'team-hl',
      actor: 'user',
      changes: [{ memberASessionId: 'shl-a', memberBSessionId: 'shl-b', action: 'connect' }],
    }]);
    await eCold.close(true);
    eCold = null;

    const eLive = await openHostBoardEnv({ profileDir: liveProfile, ownerId: 'host-live' });
    closers.push(() => eLive.close(true));
    await eLive.inputQueue.inputStatus('bind-live', 'none').catch(() => {});
    const boardPushes = () => eLive.publishedEvents.filter((e) => e.type === 'plugin_push' && e.channel === ORCA_PEER_BOARD_CHANGED).map((e) => e.payload);

    const beforeN1b = boardPushes().length;
    await eLive.orca.peerCollabHub.recoverPeerCollabOnStartup();
    await waitUntil(
      () => boardPushes().slice(beforeN1b).filter((e) => e.kind === 'queue_changed' && e.teamId === 'team-hl').length >= 3,
      'N1b empty-queue restore queue_changed pushes',
    );
    const lqN1b = (await eLive.invoke(CH + 'get-board-live-queue', [{ teamId: 'team-hl', callerSessionId: 'lead-hl', callerRole: 'lead' }])).liveQueue;
    assert.deepEqual(lqN1b.queueRestoredBySession, { 'lead-hl': true, 'shl-a': true, 'shl-b': true });

    const d1 = await eLive.orca.peerCollabHub.sendPeerMessage({
      senderSessionId: 'shl-a',
      recipientSessionId: 'shl-b',
      requestId: 'hl-d1',
      body: 'HL_FIRST',
    });
    assert.equal(d1.ok, true);
    await waitUntil(() => Boolean(eLive.maker.getSession('shl-b')), 'shl-b live session');
    const sessB = eLive.maker.getSession('shl-b');
    const finishB = async () => {
      sessB.running = false;
      for (const type of ['done', 'status']) {
        sessB.emit({ type, data: type === 'status' ? { isRunning: false } : {}, source: 'claude-code', sessionInstanceId: sessB.instanceId, sessionTurnGeneration: sessB.generation });
      }
      await waitUntil(() => !eLive.inputQueue.isTurnRunning('shl-b'), 'shl-b idle');
      await drainMicroticks();
    };
    await finishB();

    const beforeN2 = boardPushes().length;
    sessB.running = true;
    sessB.emit({ type: 'status', data: { isRunning: true }, source: 'claude-code', sessionInstanceId: sessB.instanceId, sessionTurnGeneration: sessB.generation });
    await waitUntil(
      () => boardPushes().slice(beforeN2).some((e) => e.kind === 'queue_changed' && e.teamId === 'team-hl'),
      'N2 foreground running queue_changed',
    );
    const lqN2 = (await eLive.invoke(CH + 'get-board-live-queue', [{ teamId: 'team-hl', callerSessionId: 'lead-hl', callerRole: 'lead' }])).liveQueue;
    assert.equal(lqN2.recipientBusyBySession['shl-b'], true);
    await finishB();

    const origSendB = sessB.send.bind(sessB);
    const origCreateSession = eLive.maker.createSession.bind(eLive.maker);
    let enteredFailSend = false;
    let pausedOnce = false;
    const patchBadSend = (sessionObj) => {
      sessionObj.send = async () => {
        enteredFailSend = true;
        if (!pausedOnce) {
          pausedOnce = true;
          await new Promise((resolve) => {
            releaseFailSend = resolve;
          });
        }
        throw new Error('simulated direct send refused');
      };
      return sessionObj;
    };
    patchBadSend(sessB);
    eLive.maker.createSession = async (createArg) => patchBadSend(await origCreateSession(createArg));
    const failSendPromise = eLive.orca.peerCollabHub.sendPeerMessage({
      senderSessionId: 'shl-a',
      recipientSessionId: 'shl-b',
      requestId: 'hl-n6-fail',
      body: 'HL_FAIL_DIRECT',
    });
    await waitUntil(() => enteredFailSend, 'N6 entered direct send');
    const lqN6During = (await eLive.invoke(CH + 'get-board-live-queue', [{ teamId: 'team-hl', callerSessionId: 'lead-hl', callerRole: 'lead' }])).liveQueue;
    assert.equal(lqN6During.recipientBusyBySession['shl-b'], true);
    const beforeN6 = boardPushes().length;
    releaseFailSend();
    const dFail = await failSendPromise;
    assert.equal(dFail.ok, false);
    await waitUntil(
      () => boardPushes().slice(beforeN6).some((e) => e.kind === 'queue_changed' && e.teamId === 'team-hl'),
      'N6 direct-send failure queue_changed',
    );
    const lqN6 = (await eLive.invoke(CH + 'get-board-live-queue', [{ teamId: 'team-hl', callerSessionId: 'lead-hl', callerRole: 'lead' }])).liveQueue;
    assert.equal(lqN6.recipientBusyBySession['shl-b'], false);
    eLive.maker.createSession = origCreateSession;
    sessB.send = origSendB;

    const ad = await eLive.orca.peerCollabHub.recordLeadReportAdoption({
      teamId: 'team-hl',
      reporterSessionId: 'shl-b',
      leadSessionId: 'lead-hl',
      reportId: 'hl-rep-n5',
      adoptedMessageIds: [d1.message.id],
    });
    assert.equal(ad.ok, true);
    await eLive.setBusy('lead-hl', true);
    await eLive.setBusy('shl-b', true);
    const corr = await eLive.orca.peerCollabHub.sendPeerMessage({
      senderSessionId: 'shl-a',
      recipientSessionId: 'shl-b',
      requestId: 'hl-corr-n5',
      messageKind: 'correction',
      correctsMessageId: d1.message.id,
      body: 'HL_FIX_N5',
    });
    assert.equal(corr.ok, true);
    await waitUntil(
      () => Boolean(eLive.inputQueue.orcaCoordinator().getQueueControlSnapshot('lead-hl').pendingQueue.find((x) => x.clientId.startsWith('orca-peer-review:'))),
      'lead review notice queued',
    );
    const leadNoticeId = eLive.inputQueue.orcaCoordinator().getQueueControlSnapshot('lead-hl').pendingQueue.find((x) => x.clientId.startsWith('orca-peer-review:'))?.clientId;
    assert.ok(leadNoticeId);

    const beforeN5 = boardPushes().length;
    eLive.rawDb.exec(
      `CREATE TEMP TRIGGER hl_block_n5 BEFORE UPDATE OF references_json ON main.orca_team_messages WHEN NEW.channel_kind='lead_report' BEGIN SELECT RAISE(ABORT, 'disk busy'); END`,
    );
    eLive.inputQueue.orcaCoordinator().remove('lead-hl', leadNoticeId);
    await drainMicroticks();
    eLive.rawDb.exec('DROP TRIGGER hl_block_n5');
    await waitUntil(
      () => boardPushes().slice(beforeN5).some((e) => e.kind === 'message_changed' && e.teamId === 'team-hl'),
      'N5 automatic background convergence message_changed',
    );

    const snapN5 = await eLive.invoke(CH + 'get-board-snapshot', [{ teamId: 'team-hl', callerSessionId: 'lead-hl', callerRole: 'lead', includeLiveQueue: true }]);
    const leadReceipt = snapN5.messages.find((m) => m.id === ad.message.id)?.reviewNotices?.[corr.message.id]?.lead;
    assert.equal(leadReceipt?.state, 'rejected');
    assert.equal(leadReceipt?.errorCode, 'DELIVERY_REMOVED');
    assert.equal(eLive.inputQueue.orcaCoordinator().getQueueControlSnapshot('lead-hl').pendingQueue.some((x) => x.clientId === leadNoticeId), false);
    await eLive.close(true);
  } finally {
    releaseFailSend?.();
    for (const close of closers) await close().catch(() => {});
    for (const dir of tempRoots) fs.rmSync(dir, { recursive: true, force: true });
    if (prevEnv === undefined) delete process.env.CINDY_ORCA_PEER_COLLAB;
    else process.env.CINDY_ORCA_PEER_COLLAB = prevEnv;
  }
});

test('PR 5 Host assembly enforces per-pair preconditions, exact disconnect preview, fail-closed evidence, and legacy compatibility over strict IPC schemas', async () => {
  const prevEnv = process.env.CINDY_ORCA_PEER_COLLAB;
  process.env.CINDY_ORCA_PEER_COLLAB = '1';
  const tempRoots = [];
  const closers = [];
  const CH = 'maker:orca-peer-collab:';
  const pairKey = (a, b) => (a < b ? `${a}::${b}` : `${b}::${a}`);
  let releaseHostSteer = null;
  try {
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-pr5-host-pc-'));
    tempRoots.push(profileDir);
    const e = await openHostBoardEnv({ profileDir, ownerId: 'owner-hpc' });
    closers.push(() => e.close(true));

    seedTeam(e.rawDb, 'team-hpc', 'lead-hpc', [
      { workerId: 'wh-a', sessionId: 'sh-a', label: 'A' },
      { workerId: 'wh-b', sessionId: 'sh-b', label: 'B' },
      { workerId: 'wh-c', sessionId: 'sh-c', label: 'C' },
      { workerId: 'wh-d', sessionId: 'sh-d', label: 'D' },
    ]);
    await e.setBusy('sh-b', true);
    await e.setBusy('sh-d', true);

    const legacyConnect = await e.invoke(CH + 'set-team-links', [{
      teamId: 'team-hpc',
      actor: 'user',
      changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' }],
    }]);
    assertIpcSchema(CH + 'set-team-links', legacyConnect);
    assert.equal(legacyConnect.ok, true);
    assert.equal(legacyConnect.preconditionsEnforced, undefined);

    const legacySnap = await e.invoke(CH + 'get-board-snapshot', [{
      teamId: 'team-hpc',
      callerSessionId: 'lead-hpc',
      callerRole: 'lead',
      includeLinks: true,
    }]);
    assertIpcSchema(CH + 'get-board-snapshot', legacySnap);
    assert.equal(legacySnap.ok, true);
    assert.equal(legacySnap.disconnectPreviewByPair, undefined);

    const preview0 = await e.invoke(CH + 'get-board-snapshot', [{
      teamId: 'team-hpc',
      callerSessionId: 'lead-hpc',
      callerRole: 'lead',
      channelKind: 'peer',
      includeLinks: true,
      includeDisconnectPreview: true,
    }]);
    assertIpcSchema(CH + 'get-board-snapshot', preview0);
    assert.equal(preview0.ok, true);
    const abKey = pairKey('sh-a', 'sh-b');
    assert.deepEqual(preview0.disconnectPreviewByPair?.[abKey]?.voidableMessageIds, []);
    assert.deepEqual(preview0.disconnectPreviewByPair?.[abKey]?.uncertainMessageIds, []);

    const mArrived = await e.orca.peerCollabHub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-b',
      requestId: 'hpc-m1',
      body: 'HOST_PC_M1',
    });
    assert.equal(mArrived.ok, true);

    const pushesBeforeConflict = e.publishedEvents.filter((p) => p.type === 'plugin_push' && p.channel === ORCA_PEER_BOARD_CHANGED).length;
    const staleReject = await e.invoke(CH + 'set-team-links', [{
      teamId: 'team-hpc',
      actor: 'user',
      changes: [
        {
          memberASessionId: 'sh-c',
          memberBSessionId: 'sh-d',
          action: 'connect',
          expectedLink: { status: 'none', linkEpoch: 0, decisionSource: null },
        },
        {
          memberASessionId: 'sh-a',
          memberBSessionId: 'sh-b',
          action: 'disconnect',
          expectedLink: { status: 'active', linkEpoch: 1, decisionSource: 'user' },
          expectedVoidableMessageIds: [],
          expectedUncertainMessageIds: [],
        },
      ],
    }]);
    assertIpcSchema(CH + 'set-team-links', staleReject);
    assert.equal(staleReject.ok, false);
    assert.equal(staleReject.errorCode, 'PRECONDITION_CONFLICT');
    assert.equal(staleReject.conflicts?.length, 1);
    assert.equal(staleReject.conflicts[0].pairKey, abKey);
    assert.equal(staleReject.conflicts[0].reason, 'disconnect_impact_changed');
    assert.deepEqual(staleReject.conflicts[0].actualVoidableMessageIds, [mArrived.message.id]);
    assert.equal(
      e.publishedEvents.filter((p) => p.type === 'plugin_push' && p.channel === ORCA_PEER_BOARD_CHANGED).length,
      pushesBeforeConflict,
    );

    const cdConnect = await e.invoke(CH + 'set-team-links', [{
      teamId: 'team-hpc',
      actor: 'user',
      changes: [{
        memberASessionId: 'sh-c',
        memberBSessionId: 'sh-d',
        action: 'connect',
        expectedLink: { status: 'none', linkEpoch: 0, decisionSource: null },
      }],
    }]);
    assertIpcSchema(CH + 'set-team-links', cdConnect);
    assert.equal(cdConnect.ok, true);
    assert.equal(cdConnect.preconditionsEnforced, true);

    const mCd = await e.orca.peerCollabHub.sendPeerMessage({
      senderSessionId: 'sh-c',
      recipientSessionId: 'sh-d',
      requestId: 'hpc-cd-unrelated',
      body: 'HOST_CD_UNRELATED',
    });
    assert.equal(mCd.ok, true);

    const freshDisconnect = await e.invoke(CH + 'set-team-links', [{
      teamId: 'team-hpc',
      actor: 'user',
      changes: [{
        memberASessionId: 'sh-a',
        memberBSessionId: 'sh-b',
        action: 'disconnect',
        expectedLink: { status: 'active', linkEpoch: 1, decisionSource: 'user' },
        expectedVoidableMessageIds: [mArrived.message.id],
        expectedUncertainMessageIds: [],
      }],
    }]);
    assertIpcSchema(CH + 'set-team-links', freshDisconnect);
    assert.equal(freshDisconnect.ok, true);
    assert.equal(freshDisconnect.preconditionsEnforced, true);
    assert.deepEqual(freshDisconnect.voidedMessageIds, [mArrived.message.id]);

    const workerPreview = await e.invoke(CH + 'get-board-snapshot', [{
      teamId: 'team-hpc',
      callerSessionId: 'sh-c',
      callerRole: 'worker',
      includeLinks: true,
      includeDisconnectPreview: true,
    }]);
    assertIpcSchema(CH + 'get-board-snapshot', workerPreview);
    assert.equal(workerPreview.ok, true);
    assert.deepEqual(Object.keys(workerPreview.disconnectPreviewByPair ?? {}), [pairKey('sh-c', 'sh-d')]);
    assert.deepEqual(
      workerPreview.disconnectPreviewByPair?.[pairKey('sh-c', 'sh-d')]?.voidableMessageIds,
      [mCd.message.id],
    );

    const emptyScoped = await e.invoke(CH + 'get-board-snapshot', [{
      teamId: 'team-hpc',
      callerSessionId: 'lead-hpc',
      callerRole: 'lead',
      includeLinks: true,
      includeDisconnectPreview: true,
      disconnectPreviewPairs: [],
    }]);
    assertIpcSchema(CH + 'get-board-snapshot', emptyScoped);
    assert.equal(emptyScoped.ok, true);
    assert.deepEqual(emptyScoped.disconnectPreviewByPair, {});

    const reconnectAb = await e.invoke(CH + 'set-team-links', [{
      teamId: 'team-hpc',
      actor: 'user',
      changes: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b', action: 'connect' }],
    }]);
    assert.equal(reconnectAb.ok, true);
    const mAb2 = await e.orca.peerCollabHub.sendPeerMessage({
      senderSessionId: 'sh-a',
      recipientSessionId: 'sh-b',
      requestId: 'hpc-m-ab2',
      body: 'HOST_AB_SECRET_2',
    });
    assert.equal(mAb2.ok, true);

    const hostCoord = e.inputQueue.orcaCoordinator();
    const origPlain = hostCoord.getPlainQueuedPeerDeliveryClientIds.bind(hostCoord);
    hostCoord.getPlainQueuedPeerDeliveryClientIds = (sid) => (sid === 'sh-d' ? null : origPlain(sid));
    e.rawDb
      .prepare(`INSERT OR REPLACE INTO agent_input_queue_snapshots (session_id, payload, updated_at) VALUES ('sh-d', '{corrupt-host', ?)`)
      .run(Date.now());

    const isolatedSnap = await e.invoke(CH + 'get-board-snapshot', [{
      teamId: 'team-hpc',
      callerSessionId: 'lead-hpc',
      callerRole: 'lead',
      includeLinks: true,
      includeDisconnectPreview: true,
    }]);
    assertIpcSchema(CH + 'get-board-snapshot', isolatedSnap);
    assert.equal(isolatedSnap.ok, true);
    assert.deepEqual(isolatedSnap.disconnectPreviewByPair?.[abKey]?.voidableMessageIds, [mAb2.message.id]);
    assert.equal(isolatedSnap.disconnectPreviewByPair?.[abKey]?.unavailableReason, undefined);
    assert.equal(isolatedSnap.disconnectPreviewByPair?.[pairKey('sh-c', 'sh-d')]?.unavailableReason, 'QUEUE_EVIDENCE_UNAVAILABLE');
    assert.deepEqual(isolatedSnap.disconnectPreviewByPair?.[pairKey('sh-c', 'sh-d')]?.voidableMessageIds, []);
    assert.equal(JSON.stringify(isolatedSnap.disconnectPreviewByPair).includes('HOST_AB_SECRET_2'), false);

    const scopedAb = await e.invoke(CH + 'get-board-snapshot', [{
      teamId: 'team-hpc',
      callerSessionId: 'lead-hpc',
      callerRole: 'lead',
      includeLinks: true,
      includeDisconnectPreview: true,
      disconnectPreviewPairs: [{ memberASessionId: 'sh-a', memberBSessionId: 'sh-b' }],
    }]);
    assertIpcSchema(CH + 'get-board-snapshot', scopedAb);
    assert.equal(scopedAb.ok, true);
    assert.deepEqual(Object.keys(scopedAb.disconnectPreviewByPair ?? {}), [abKey]);
    assert.deepEqual(scopedAb.disconnectPreviewByPair?.[abKey]?.voidableMessageIds, [mAb2.message.id]);

    const workerCrossScope = await e.invoke(CH + 'get-board-snapshot', [{
      teamId: 'team-hpc',
      callerSessionId: 'sh-a',
      callerRole: 'worker',
      includeLinks: true,
      includeDisconnectPreview: true,
      disconnectPreviewPairs: [{ memberASessionId: 'sh-c', memberBSessionId: 'sh-d' }],
    }]);
    assertIpcSchema(CH + 'get-board-snapshot', workerCrossScope);
    assert.equal(workerCrossScope.ok, true);
    assert.deepEqual(workerCrossScope.disconnectPreviewByPair, {});

    const mixedBrokenHost = await e.invoke(CH + 'set-team-links', [{
      teamId: 'team-hpc',
      actor: 'user',
      changes: [
        {
          memberASessionId: 'sh-a',
          memberBSessionId: 'sh-b',
          action: 'disconnect',
          expectedLink: { status: 'active', linkEpoch: 3, decisionSource: 'user' },
          expectedVoidableMessageIds: [mAb2.message.id],
          expectedUncertainMessageIds: [],
        },
        {
          memberASessionId: 'sh-c',
          memberBSessionId: 'sh-d',
          action: 'disconnect',
          expectedLink: { status: 'active', linkEpoch: 1, decisionSource: 'user' },
          expectedVoidableMessageIds: [],
          expectedUncertainMessageIds: [],
        },
      ],
    }]);
    assertIpcSchema(CH + 'set-team-links', mixedBrokenHost);
    assert.equal(mixedBrokenHost.ok, false);
    assert.equal(mixedBrokenHost.errorCode, 'QUEUE_EVIDENCE_UNAVAILABLE');

    const abDisconnectDespiteBadCd = await e.invoke(CH + 'set-team-links', [{
      teamId: 'team-hpc',
      actor: 'user',
      changes: [{
        memberASessionId: 'sh-a',
        memberBSessionId: 'sh-b',
        action: 'disconnect',
        expectedLink: { status: 'active', linkEpoch: 3, decisionSource: 'user' },
        expectedVoidableMessageIds: [mAb2.message.id],
        expectedUncertainMessageIds: [],
      }],
    }]);
    assertIpcSchema(CH + 'set-team-links', abDisconnectDespiteBadCd);
    assert.equal(abDisconnectDespiteBadCd.ok, true);
    assert.deepEqual(abDisconnectDespiteBadCd.voidedMessageIds, [mAb2.message.id]);
    hostCoord.getPlainQueuedPeerDeliveryClientIds = origPlain;

    const longA = 'h'.repeat(256);
    const longB = 'i'.repeat(256);
    seedTeam(e.rawDb, 'team-hlong', 'lead-hlong', [
      { workerId: 'whl-a', sessionId: longA, label: 'LongA' },
      { workerId: 'whl-b', sessionId: longB, label: 'LongB' },
    ]);
    const longConn = await e.invoke(CH + 'set-team-links', [{
      teamId: 'team-hlong',
      actor: 'user',
      changes: [{ memberASessionId: longA, memberBSessionId: longB, action: 'connect' }],
    }]);
    assertIpcSchema(CH + 'set-team-links', longConn);
    assert.equal(longConn.ok, true);
    const longSnap = await e.invoke(CH + 'get-board-snapshot', [{
      teamId: 'team-hlong',
      callerSessionId: 'lead-hlong',
      callerRole: 'lead',
      includeLinks: true,
      includeDisconnectPreview: true,
    }]);
    assertIpcSchema(CH + 'get-board-snapshot', longSnap);
    assert.equal(longSnap.ok, true);
    assert.equal(longSnap.disconnectPreviewByPair?.[`${longA}::${longB}`]?.pairKey.length, 514);
    const longConflict = await e.invoke(CH + 'set-team-links', [{
      teamId: 'team-hlong',
      actor: 'user',
      changes: [{
        memberASessionId: longA,
        memberBSessionId: longB,
        action: 'disconnect',
        expectedLink: { status: 'active', linkEpoch: 99, decisionSource: 'user' },
        expectedVoidableMessageIds: [],
        expectedUncertainMessageIds: [],
      }],
    }]);
    assertIpcSchema(CH + 'set-team-links', longConflict);
    assert.equal(longConflict.ok, false);
    assert.equal(longConflict.errorCode, 'PRECONDITION_CONFLICT');
    assert.equal(longConflict.conflicts?.[0]?.pairKey.length, 514);

    const hRaceTeam = 'team-hsteer';
    seedTeam(e.rawDb, hRaceTeam, 'lead-hsteer', [
      { workerId: 'whs-a', sessionId: 'shs-a', label: 'SA' },
      { workerId: 'whs-b', sessionId: 'shs-b', label: 'SB' },
    ]);
    await e.setBusy('shs-b', true);
    const connRace = await e.invoke(CH + 'set-team-links', [{
      teamId: hRaceTeam,
      actor: 'user',
      changes: [{ memberASessionId: 'shs-a', memberBSessionId: 'shs-b', action: 'connect' }],
    }]);
    assert.equal(connRace.ok, true);
    const mSteer = await e.orca.peerCollabHub.sendPeerMessage({
      senderSessionId: 'shs-a',
      recipientSessionId: 'shs-b',
      requestId: 'host-steer-race-1',
      body: 'HOST_STEER_RACE_PAYLOAD',
    });
    assert.equal(mSteer.ok, true);
    const raceMsgId = mSteer.message.id;
    hostCoord.setInteractionLock('shs-b', 'host-test-busy', false);
    const liveB = e.maker.getSession('shs-b');
    liveB.running = true;
    liveB.emit({
      type: 'status',
      data: { isRunning: true },
      source: 'claude-code',
      sessionInstanceId: liveB.instanceId,
      sessionTurnGeneration: liveB.generation,
    });
    const hostSteerGate = new Promise((resolve) => { releaseHostSteer = resolve; });
    const origSteerToAgent = hostCoord.deps.steerToAgent;
    const origGetTurnId = hostCoord.deps.getTurnSessionIdentity;
    const origGetTurnGen = hostCoord.deps.getTurnGeneration;
    const origSupportsSteer = hostCoord.deps.supportsSameTurnSteer;
    const origIsTurnRunning = hostCoord.deps.isTurnRunning;
    let hostSteerCalls = 0;
    hostCoord.deps.isTurnRunning = (sid) => (sid === 'shs-b' ? true : origIsTurnRunning(sid));
    hostCoord.deps.getTurnSessionIdentity = () => liveB;
    hostCoord.deps.getTurnGeneration = () => 1;
    hostCoord.deps.supportsSameTurnSteer = () => true;
    hostCoord.deps.steerToAgent = async (_sid, _msg, opts) => {
      if (opts?.beforeProviderStart) await opts.beforeProviderStart();
      hostSteerCalls += 1;
      await hostSteerGate;
    };
    const origAwaitPersist = hostCoord.awaitLatestSnapshotPersistence.bind(hostCoord);
    let hostSteerPromise = null;
    let triggeredOnce = false;
    hostCoord.awaitLatestSnapshotPersistence = async (sid) => {
      await origAwaitPersist(sid);
      if (sid === 'shs-b' && !triggeredOnce) {
        triggeredOnce = true;
        hostSteerPromise = hostCoord.steerControlInputWithOutcome(
          'shs-b',
          { queuedClientId: raceMsgId },
          {
            session: liveB,
            turnGeneration: 1,
            beforeMutation: async () => {
              await Promise.resolve();
            },
          },
        );
      }
    };
    const hostRaceDisconnect = await e.invoke(CH + 'set-team-links', [{
      teamId: hRaceTeam,
      actor: 'user',
      changes: [{
        memberASessionId: 'shs-a',
        memberBSessionId: 'shs-b',
        action: 'disconnect',
        expectedLink: { status: 'active', linkEpoch: 1, decisionSource: 'user' },
        expectedVoidableMessageIds: [raceMsgId],
        expectedUncertainMessageIds: [],
      }],
    }]);
    assertIpcSchema(CH + 'set-team-links', hostRaceDisconnect);
    assert.equal(hostRaceDisconnect.ok, false);
    assert.equal(hostRaceDisconnect.errorCode, 'PRECONDITION_CONFLICT');
    assert.equal(hostRaceDisconnect.conflicts?.[0]?.actualInFlightMessageIds?.includes(raceMsgId), true);
    releaseHostSteer();
    await hostSteerPromise;
    assert.equal(hostSteerCalls, 1);
    hostCoord.deps.isTurnRunning = origIsTurnRunning;
    await e.setBusy('shs-b', false);
    assert.equal(hostCoord.getInFlightPeerDeliveryClientIds('shs-b').includes(raceMsgId), false);
    hostCoord.awaitLatestSnapshotPersistence = origAwaitPersist;
    hostCoord.deps.steerToAgent = origSteerToAgent;
    hostCoord.deps.getTurnSessionIdentity = origGetTurnId;
    hostCoord.deps.getTurnGeneration = origGetTurnGen;
    hostCoord.deps.supportsSameTurnSteer = origSupportsSteer;
  } finally {
    releaseHostSteer?.();
    for (const close of closers) await close().catch(() => {});
    for (const dir of tempRoots) fs.rmSync(dir, { recursive: true, force: true });
    if (prevEnv === undefined) delete process.env.CINDY_ORCA_PEER_COLLAB;
    else process.env.CINDY_ORCA_PEER_COLLAB = prevEnv;
  }
});

test('PR 5 Host real createInputQueue + OrcaPeerCollabHub enforces per-message steer/cancel/edit/merge/stop/durable-remove exclusion, reverse-order cleanup, restart safety, and unrelated-message isolation', async () => {
  const CH = 'maker:orca-peer-collab:';
  const prevEnv = process.env.CINDY_ORCA_PEER_COLLAB;
  process.env.CINDY_ORCA_PEER_COLLAB = '1';
  const tempRoots = [];
  const closers = [];
  let activeRelease = null;

  const openHostSteerEnv = async (opts = {}) => {
    const profileDir = opts.profileDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'orca-pr5-host-adj-'));
    if (!opts.profileDir) tempRoots.push(profileDir);
    const e = await openHostBoardEnv({ profileDir, ownerId: opts.ownerId ?? 'host-adj-owner' });
    closers.push(() => e.close(true));
    return { e, profileDir };
  };

  try {
    const runHostSteerFirst = async (mode, op) => {
      const { e, profileDir } = await openHostSteerEnv({ ownerId: `host-adj-${mode}-${op}` });
      const teamId = `tm-hadj-${mode}-${op}`;
      seedTeam(e.rawDb, teamId, `ld-${mode}-${op}`, [
        { workerId: 'wa', sessionId: 'ha', label: 'A' },
        { workerId: 'wb', sessionId: 'hb', label: 'B' },
      ]);
      const conn = await e.invoke(CH + 'set-team-links', [{
        teamId,
        actor: 'user',
        changes: [{ memberASessionId: 'ha', memberBSessionId: 'hb', action: 'connect' }],
      }]);
      assert.equal(conn.ok, true);
      await e.setBusy('hb', true);
      const s1 = await e.orca.peerCollabHub.sendPeerMessage({
        senderSessionId: 'ha',
        recipientSessionId: 'hb',
        requestId: `h-m1-${mode}-${op}`,
        body: 'DO_REAL_WORK',
      });
      const s2 = await e.orca.peerCollabHub.sendPeerMessage({
        senderSessionId: 'ha',
        recipientSessionId: 'hb',
        requestId: `h-m2-${mode}-${op}`,
        body: 'UNRELATED_HOST_WORK',
      });
      assert.equal(s1.ok && s2.ok, true);
      const m1 = s1.message.id;
      const m2 = s2.message.id;
      await awaitAgentInputQueueSnapshotPersistence('hb');

      const hostCoord = e.inputQueue.orcaCoordinator();
      hostCoord.setInteractionLock('hb', 'host-test-busy', false);
      const liveB = e.maker.getSession('hb');
      liveB.running = true;
      liveB.emit({
        type: 'status',
        data: { isRunning: true },
        source: 'claude-code',
        sessionInstanceId: liveB.instanceId,
        sessionTurnGeneration: liveB.generation,
      });
      const queued1 = hostCoord.getQueueControlSnapshot('hb').pendingQueue.find((q) => q.clientId === m1);
      assert.ok(queued1);

      let releaseGate = null;
      const gate = new Promise((resolve) => { releaseGate = resolve; });
      activeRelease = releaseGate;
      let notifyEntered = null;
      const entered = new Promise((resolve) => { notifyEntered = resolve; });
      const origValidate = hostCoord.deps.validatePeerDequeue;
      const origSteerToAgent = hostCoord.deps.steerToAgent;
      const origSendToAgent = hostCoord.deps.sendToAgent;
      const origIsTurnRunning = hostCoord.deps.isTurnRunning;
      const origGetTurnId = hostCoord.deps.getTurnSessionIdentity;
      const origGetTurnGen = hostCoord.deps.getTurnGeneration;
      const origSupportsSteer = hostCoord.deps.supportsSameTurnSteer;
      const origAbortSession = hostCoord.deps.abortSession;
      const observedSteers = [];
      const observedSends = [];
      let validateCount = 0;

      hostCoord.deps.isTurnRunning = (sid) => (sid === 'hb' ? liveB.running : origIsTurnRunning(sid));
      hostCoord.deps.getTurnSessionIdentity = () => liveB;
      hostCoord.deps.getTurnGeneration = () => 1;
      hostCoord.deps.supportsSameTurnSteer = () => true;
      hostCoord.deps.abortSession = async (sid) => {
        if ((op === 'stopKeepTrueFast' || op === 'stopKeepFalseFast') && sid === 'hb') liveB.running = false;
        return origAbortSession ? origAbortSession(sid) : undefined;
      };
      hostCoord.deps.steerToAgent = async (_sid, msg, opts) => {
        if (opts?.beforeProviderStart) await opts.beforeProviderStart();
        const text = typeof msg === 'string' ? msg : JSON.stringify(msg);
        observedSteers.push({ text });
      };
      hostCoord.deps.sendToAgent = async (sid, msg, opts) => {
        const text = typeof msg === 'string' ? msg : JSON.stringify(msg);
        observedSends.push({ sid, text });
        return origSendToAgent(sid, msg, opts);
      };
      hostCoord.deps.validatePeerDequeue = async (sid, item, m) => {
        validateCount += 1;
        if (validateCount === 1) {
          notifyEntered();
          await gate;
        }
        return origValidate(sid, item, m);
      };

      const firePromise =
        mode === 'inputQueueSteer'
          ? e.inputQueue.steer('hb', queued1, undefined, { removeFromQueue: true })
          : hostCoord.steerControlInputWithOutcome(
              'hb',
              { queuedClientId: m1 },
              { session: liveB, turnGeneration: 1 },
            );

      await Promise.race([
        entered,
        firePromise.then((res) => {
          throw new Error(`steer settled before validatePeerDequeue (${mode}/${op}): ${JSON.stringify(res)}`);
        }),
      ]);
      assert.equal(hostCoord.isInFlightPeerSteer('hb', m1), true);
      assert.equal(hostCoord.isInFlightPeerSteer('hb', m2), false);

      const unrelatedEdit = await e.orca.peerCollabHub.editPeerQueuedMessage({
        callerSessionId: 'ha',
        targetSessionId: 'hb',
        messageId: m2,
        body: 'UNRELATED_HOST_EDITED',
      });
      assert.equal(unrelatedEdit.ok, true);

      let opRes = null;
      let trailingPromise = null;
      if (op === 'cancel') {
        opRes = await e.orca.peerCollabHub.cancelPeerQueuedMessage({
          callerSessionId: 'ha',
          targetSessionId: 'hb',
          messageId: m1,
        });
      } else if (op === 'edit') {
        opRes = await e.orca.peerCollabHub.editPeerQueuedMessage({
          callerSessionId: 'ha',
          targetSessionId: 'hb',
          messageId: m1,
          body: 'UPDATE',
        });
      } else if (op === 'merge') {
        opRes = await e.orca.peerCollabHub.mergePeerQueuedMessages({
          callerSessionId: 'ha',
          targetSessionId: 'hb',
          messageIds: [m1, m2],
          mergedBody: 'HOST_MERGED',
        });
      } else if (op === 'serializedRemove') {
        trailingPromise = e.inputQueue.remove('hb', m1);
      } else if (op === 'durableRemove') {
        e.rawDb
          .prepare(`UPDATE sessions SET orca_remote_lead = ? WHERE id = 'hb'`)
          .run(JSON.stringify({ leadDeviceId: 'lead-dev-1', leadSessionId: `ld-${mode}-${op}`, workerLabel: 'B' }));
        opRes = await e.inputQueue.remove('hb', m1, { durableDelivery: true });
      } else if (op === 'hold') {
        hostCoord.hold('hb', m1);
      } else if (op === 'stopKeepTrueFast' || op === 'stopKeepTrueDelayed') {
        if (op === 'stopKeepTrueFast') liveB.running = false;
        trailingPromise = e.inputQueue.stop('hb', { keepQueue: true, pauseQueue: true });
      } else if (op === 'stopKeepFalseFast' || op === 'stopKeepFalseDelayed') {
        if (op === 'stopKeepFalseFast') liveB.running = false;
        trailingPromise = e.inputQueue.stop('hb', { keepQueue: false });
      }

      releaseGate();
      activeRelease = null;
      const [firstRes, trailingRes] = await Promise.all([firePromise, trailingPromise]);
      await new Promise((r) => setImmediate(r));
      await awaitAgentInputQueueSnapshotPersistence('hb');

      const row = e.rawDb
        .prepare('SELECT delivery_status, revision, body FROM orca_team_messages WHERE id = ?')
        .get(m1);

      if (op === 'cancel' || op === 'edit' || op === 'merge') {
        assert.equal(opRes.ok, false);
        assert.equal(observedSteers.length, 1);
        assert.equal(observedSends.length, 0);
        assert.equal(observedSteers[0].text.includes('DO_REAL_WORK'), true);
        assert.equal(observedSteers[0].text.includes('UPDATE'), false);
        assert.equal(row.delivery_status, 'accepted');
        assert.equal(row.revision, 1);
        assert.equal(row.body, 'DO_REAL_WORK');
      } else if (op === 'serializedRemove') {
        assert.equal(firstRes, true);
        assert.equal(observedSteers.length, 1);
        assert.equal(observedSends.length, 0);
        assert.equal(row.delivery_status, 'accepted');
        assert.equal(trailingRes.pendingQueue.some((q) => q.clientId === m1), false);
      } else if (op === 'durableRemove') {
        assert.equal(opRes.inputDeliveryCancelled, false);
        assert.equal(observedSteers.length, 1);
        assert.equal(observedSends.length, 0);
        assert.equal(row.delivery_status, 'accepted');
      } else if (op === 'hold') {
        assert.equal(observedSteers.length, 0);
        assert.equal(observedSends.length, 0);
        assert.equal(row.delivery_status, 'queued');
        const held = hostCoord.getProjection('hb').pendingQueue.find((q) => q.clientId === m1);
        assert.equal(held?.held, true);
      } else if (op === 'stopKeepTrueFast' || op === 'stopKeepTrueDelayed') {
        assert.equal(observedSteers.length, 0);
        assert.equal(observedSends.length, 0);
        assert.equal(row.delivery_status, 'queued');
        const proj = hostCoord.getProjection('hb');
        assert.equal(proj.queuePaused, true);
        assert.equal(proj.pendingQueue.some((q) => q.clientId === m1), true);
        if (mode === 'inputQueueSteer') assert.equal(firstRes, false);
        else assert.equal(firstRes.kind, 'fallback');
        liveB.running = false;
        hostCoord.onExternalTurnSettled('hb');
        await e.inputQueue.resume('hb');
        for (let i = 0; i < 40 && observedSends.filter((s) => s.text.includes('DO_REAL_WORK')).length === 0; i += 1) {
          await new Promise((r) => setImmediate(r));
        }
        assert.equal(observedSends.filter((s) => s.text.includes('DO_REAL_WORK')).length, 1);
        assert.equal(observedSteers.length, 0);
      } else if (op === 'stopKeepFalseFast' || op === 'stopKeepFalseDelayed') {
        assert.equal(observedSteers.length, 0);
        assert.equal(observedSends.length, 0);
        assert.notEqual(row.delivery_status, 'accepted');
        assert.equal(hostCoord.getProjection('hb').pendingQueue.length, 0);
        if (mode === 'inputQueueSteer') assert.equal(firstRes, false);
        else assert.equal(firstRes.kind, 'fallback');
        hostCoord.deps.validatePeerDequeue = origValidate;
        hostCoord.deps.steerToAgent = origSteerToAgent;
        hostCoord.deps.sendToAgent = origSendToAgent;
        hostCoord.deps.isTurnRunning = origIsTurnRunning;
        hostCoord.deps.getTurnSessionIdentity = origGetTurnId;
        hostCoord.deps.getTurnGeneration = origGetTurnGen;
        hostCoord.deps.supportsSameTurnSteer = origSupportsSteer;
        hostCoord.deps.abortSession = origAbortSession;
        await e.close(true);

        const { e: reopened } = await openHostSteerEnv({ profileDir, ownerId: `host-adj-${mode}-${op}` });
        const reopenSends = [];
        const reopenCoord = reopened.inputQueue.orcaCoordinator();
        const origReopenSend = reopenCoord.deps.sendToAgent;
        reopenCoord.deps.sendToAgent = async (sid, msg, opts) => {
          reopenSends.push({ sid, text: typeof msg === 'string' ? msg : JSON.stringify(msg) });
          return origReopenSend(sid, msg, opts);
        };
        await reopenCoord.ensureQueueRestored('hb');
        await reopened.orca.peerCollabHub.recoverPeerCollabOnStartup();
        reopenCoord.resumeRestoredQueueForStartup('hb');
        await reopened.setBusy('hb', false);
        await new Promise((r) => setImmediate(r));
        assert.equal(reopenSends.filter((s) => s.text.includes('DO_REAL_WORK')).length, 0);
        const reopenedRow = reopened.rawDb
          .prepare('SELECT delivery_status FROM orca_team_messages WHERE id = ?')
          .get(m1);
        assert.notEqual(reopenedRow.delivery_status, 'accepted');
        await reopened.close(true);
        return;
      }

      hostCoord.deps.validatePeerDequeue = origValidate;
      hostCoord.deps.steerToAgent = origSteerToAgent;
      hostCoord.deps.sendToAgent = origSendToAgent;
      hostCoord.deps.isTurnRunning = origIsTurnRunning;
      hostCoord.deps.getTurnSessionIdentity = origGetTurnId;
      hostCoord.deps.getTurnGeneration = origGetTurnGen;
      hostCoord.deps.supportsSameTurnSteer = origSupportsSteer;
      hostCoord.deps.abortSession = origAbortSession;
      await e.close(true);
    };

    for (const op of ['cancel', 'edit', 'merge', 'hold', 'stopKeepTrueFast', 'stopKeepTrueDelayed', 'stopKeepFalseFast', 'stopKeepFalseDelayed']) {
      await runHostSteerFirst('inputQueueSteer', op);
      await runHostSteerFirst('controlInput', op);
    }
    await runHostSteerFirst('inputQueueSteer', 'serializedRemove');
    await runHostSteerFirst('controlInput', 'durableRemove');

    const { e: revEnv, profileDir: revProfile } = await openHostSteerEnv({ ownerId: 'host-rev-owner' });
    seedTeam(revEnv.rawDb, 'tm-hrev', 'ld-hrev', [
      { workerId: 'wa', sessionId: 'hra', label: 'A' },
      { workerId: 'wb', sessionId: 'hrb', label: 'B' },
    ]);
    await revEnv.invoke(CH + 'set-team-links', [{
      teamId: 'tm-hrev',
      actor: 'user',
      changes: [{ memberASessionId: 'hra', memberBSessionId: 'hrb', action: 'connect' }],
    }]);
    await revEnv.setBusy('hrb', true);
    const revCancelMsg = await revEnv.orca.peerCollabHub.sendPeerMessage({
      senderSessionId: 'hra',
      recipientSessionId: 'hrb',
      requestId: 'hrev-cancel',
      body: 'CANCEL_ME',
    });
    const revEditMsg = await revEnv.orca.peerCollabHub.sendPeerMessage({
      senderSessionId: 'hra',
      recipientSessionId: 'hrb',
      requestId: 'hrev-edit',
      body: 'OLD_V1',
    });
    assert.equal(revCancelMsg.ok && revEditMsg.ok, true);
    await awaitAgentInputQueueSnapshotPersistence('hrb');

    const revCoord = revEnv.inputQueue.orcaCoordinator();
    revCoord.setInteractionLock('hrb', 'host-test-busy', false);
    const revLiveB = revEnv.maker.getSession('hrb');
    revLiveB.running = true;
    revLiveB.emit({
      type: 'status',
      data: { isRunning: true },
      source: 'claude-code',
      sessionInstanceId: revLiveB.instanceId,
      sessionTurnGeneration: revLiveB.generation,
    });
    const revObserved = [];
    revCoord.deps.isTurnRunning = (sid) => (sid === 'hrb' ? revLiveB.running : false);
    revCoord.deps.getTurnSessionIdentity = () => revLiveB;
    revCoord.deps.getTurnGeneration = () => 1;
    revCoord.deps.supportsSameTurnSteer = () => true;
    revCoord.deps.steerToAgent = async (_sid, msg, opts) => {
      if (opts?.beforeProviderStart) await opts.beforeProviderStart();
      revObserved.push({ text: typeof msg === 'string' ? msg : JSON.stringify(msg) });
    };

    const revEditLock = 'test-rev-cancel-lock';
    revCoord.setEditLock('hrb', revCancelMsg.message.id, true, { editLockId: revEditLock });
    const blockedCtrl = await revCoord.steerControlInputWithOutcome(
      'hrb',
      { queuedClientId: revCancelMsg.message.id },
      { session: revLiveB, turnGeneration: 1 },
    );
    assert.equal(blockedCtrl.kind, 'fallback');
    revCoord.setEditLock('hrb', revCancelMsg.message.id, false, { editLockId: revEditLock });

    const cancelOk = await revEnv.orca.peerCollabHub.cancelPeerQueuedMessage({
      callerSessionId: 'hra',
      targetSessionId: 'hrb',
      messageId: revCancelMsg.message.id,
    });
    assert.equal(cancelOk.ok, true);
    assert.equal(
      revCoord.getProjection('hrb').pendingQueue.some((q) => q.clientId === revCancelMsg.message.id),
      false,
    );

    const editOk = await revEnv.orca.peerCollabHub.editPeerQueuedMessage({
      callerSessionId: 'hra',
      targetSessionId: 'hrb',
      messageId: revEditMsg.message.id,
      body: 'NEW_V2',
    });
    assert.equal(editOk.ok, true);
    const updatedRow = revCoord.getQueueControlSnapshot('hrb').pendingQueue.find((q) => q.clientId === revEditMsg.message.id);
    const steeredV2 = await revEnv.inputQueue.steer('hrb', updatedRow, undefined, { removeFromQueue: true });
    assert.equal(steeredV2, true);
    assert.equal(revObserved.length, 1);
    assert.equal(revObserved[0].text.includes('NEW_V2'), true);
    assert.equal(revObserved[0].text.includes('OLD_V1'), false);
    await awaitAgentInputQueueSnapshotPersistence('hrb');
    await revEnv.close(true);

    const { e: reopenEnv } = await openHostSteerEnv({ profileDir: revProfile, ownerId: 'host-rev-owner' });
    await reopenEnv.inputQueue.orcaCoordinator().ensureQueueRestored('hrb');
    await reopenEnv.orca.peerCollabHub.recoverPeerCollabOnStartup();
    reopenEnv.inputQueue.orcaCoordinator().resumeRestoredQueueForStartup('hrb');
    await reopenEnv.setBusy('hrb', false);
    await new Promise((r) => setImmediate(r));
    const reopenedCancelRow = reopenEnv.rawDb
      .prepare('SELECT delivery_status FROM orca_team_messages WHERE id = ?')
      .get(revCancelMsg.message.id);
    assert.equal(reopenedCancelRow.delivery_status, 'cancelled');
    assert.equal(
      reopenEnv.inputQueue.orcaCoordinator().getProjection('hrb').pendingQueue.some((q) => q.clientId === revCancelMsg.message.id),
      false,
    );
  } finally {
    activeRelease?.();
    for (const close of closers) await close().catch(() => {});
    for (const dir of tempRoots) fs.rmSync(dir, { recursive: true, force: true });
    if (prevEnv === undefined) delete process.env.CINDY_ORCA_PEER_COLLAB;
    else process.env.CINDY_ORCA_PEER_COLLAB = prevEnv;
  }
});
