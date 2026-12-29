import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { createDbClientForHandle } from '../../localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import { runMigrationReplay } from '../../localDb/migrationRunner.js';
import * as schema from '../../localDb/schema.js';
import { loadSqliteVec } from '../../localDb/__tests__/sqliteVecTestUtils.js';
import { createOrcaPeerCollabStore } from '../../localDb/orcaPeerCollabStore.js';
import {
  awaitAgentInputQueueSnapshotPersistence,
  getPersistedInputClientIds,
  loadAgentInputQueueSnapshotState,
  readPersistedInputReceiptStates,
  saveAgentInputQueueSnapshot,
} from '../../localDb/agentInputQueueSnapshots.js';
import {
  createOrcaPeerCollabSettingsService,
  resolveOrcaPeerCollabEnvMode,
} from '../../maker-host/orcaPeerCollabSettingsCore.js';
import { AgentInputCoordinator } from '../agent-input-coordinator.desktop.js';
import { createOrcaInterAgentDispatcher } from '../orcaInterAgentDispatcher.js';
import { createDbOrcaTeamResolvers, createOrcaPeerCollabHub } from '../orcaPeerCollabHub.js';
import { createOrcaPeerCollabIpcCore } from '../orcaPeerCollabIpcCore.js';
import {
  buildDisconnectImpactsFromPreview,
  buildPreconditionedLinkChanges,
  collectDisconnectImpactsWithBoundedPaging,
  computeDisconnectImpact,
  indexLinksByPair,
} from '../../../renderer/features/cc-agent/orcaPeerLinkDraft.js';

let templateDir: string | null = null;
let templateDbPath: string | null = null;
const cleanupDirs: string[] = [];

function drizzleDir(): string {
  return path.resolve(process.cwd(), 'drizzle');
}

function createMigratedSqlite(filePath: string) {
  if (!fs.existsSync(filePath) && templateDbPath && fs.existsSync(templateDbPath)) {
    fs.copyFileSync(templateDbPath, filePath);
  }
  const rawDb = new Database(filePath);
  loadSqliteVec(rawDb);
  rawDb.pragma('foreign_keys = ON');
  const orm = drizzle(rawDb, { schema });
  const dbClient = createDbClientForHandle({
    db: rawDb,
    drizzle: orm,
    dispose: async () => {
      rawDb.close();
    },
  });
  return { rawDb, dbClient };
}

function seedTeam(
  rawDb: Database.Database,
  teamId: string,
  leadSessionId: string,
  workers: Array<{ workerId: string; sessionId: string; label: string }>,
  createdAt = 1_700_000_000_000,
) {
  const insertSession = rawDb.prepare(
    `INSERT OR IGNORE INTO sessions (id, title, status, agent_kind, working_dir, orca_role, created_at, updated_at)
     VALUES (?, ?, 'active', 'claude-code', '/tmp/orca-pr6-parity', ?, ?, ?)`,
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

async function createRealParityEnv(opts?: {
  steerOutcome?: (sid: string) => 'rejected' | 'accepted' | 'hang';
  sendMode?: (sid: string) => 'ok' | 'hang';
}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-pr6-real-parity-'));
  cleanupDirs.push(dir);
  const dbPath = path.join(dir, 'owner.db');
  const { rawDb, dbClient } = createMigratedSqlite(dbPath);
  const ownerId = `owner-${randomUUID().slice(0, 8)}`;
  setCurrentDbClient(dbClient, ownerId);

  const teamId = 'team-parity';
  const leadId = 'lead-parity';
  seedTeam(rawDb, teamId, leadId, [
    { workerId: 'w-a', sessionId: 'sess-a', label: 'Alpha' },
    { workerId: 'w-b', sessionId: 'sess-b', label: 'Beta' },
    { workerId: 'w-c', sessionId: 'sess-c', label: 'Gamma' },
    { workerId: 'w-d', sessionId: 'sess-d', label: 'Delta' },
  ]);

  const settingsService = createOrcaPeerCollabSettingsService({
    getFilePath: () => path.join(dir, 'settings.json'),
    getEnvValue: () => '1',
  });
  await settingsService.setEnabled(true);

  const busySessions = new Set<string>();
  const dispatchedTurns: Array<{ sid: string; clientId: string }> = [];
  const hangResolvers: Array<() => void> = [];
  const sendStartedWaiters = new Map<string, Array<() => void>>();
  const steerStartedWaiters = new Map<string, Array<() => void>>();
  const notifyWaiters = (map: Map<string, Array<() => void>>, key: string) => {
    const list = map.get(key);
    if (!list) return;
    map.delete(key);
    for (const resolve of list) resolve();
  };
  const waitForEvent = (map: Map<string, Array<() => void>>, key: string) =>
    new Promise<void>((resolve) => {
      const list = map.get(key) ?? [];
      list.push(resolve);
      map.set(key, list);
    });
  let nowTs = 1_798_600_000_000;
  const nextNow = () => {
    nowTs += 100;
    return nowTs;
  };

  let hubRef: ReturnType<typeof createOrcaPeerCollabHub> | null = null;

  const persistUserMessage = async (sessionId: string, clientId: string, content: string, confirmed = true) => {
    rawDb
      .prepare(
        `INSERT OR IGNORE INTO messages (id, session_id, client_id, role, content, agent_meta, created_at)
         VALUES (?, ?, ?, 'user', ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        sessionId,
        clientId,
        content,
        confirmed ? JSON.stringify({ peerHandoffConfirmed: true }) : null,
        nextNow(),
      );
  };

  const coordinator = new AgentInputCoordinator({
    isOrcaPeerCollabEnabled: () => settingsService.isEffectiveEnabled(),
    isTurnRunning: (sid) => busySessions.has(sid),
    hasPendingInteraction: () => false,
    getSdkSessionId: async (sid) => `sdk-${sid}`,
    getAgentKind: () => 'claude-code',
    closeSessionForRebuild: async () => undefined,
    getTurnSessionIdentity: (sid) => ({ id: sid }),
    getTurnGeneration: () => 1,
    supportsSameTurnSteer: (sid) => (opts?.steerOutcome?.(sid) ?? 'rejected') !== 'rejected',
    emitProjection: (projection) => {
      if (hubRef?.isEnabled()) {
        void hubRef.notifyQueueSessionChanged(projection.sessionId).catch(() => undefined);
      }
    },
    sendToAgent: async (sid, message, _createOpts, sendOpts) => {
      const clientId = sendOpts.persistUserMessage?.clientId ?? `turn-${randomUUID().slice(0, 8)}`;
      const content = typeof message === 'string' ? message : JSON.stringify(message);
      dispatchedTurns.push({ sid, clientId });
      busySessions.add(sid);
      notifyWaiters(sendStartedWaiters, clientId);
      if (opts?.sendMode?.(sid) === 'hang') {
        await new Promise<void>((resolve) => {
          hangResolvers.push(resolve);
        });
      }
      await persistUserMessage(sid, clientId, content, true);
      await sendOpts.persistUserMessage?.onPersisted?.();
      return { kind: 'session-dispatch' as const, dispatched: true, source: 'test' };
    },
    steerToAgent: async (sid, message, sendOpts) => {
      const mode = opts?.steerOutcome?.(sid) ?? 'rejected';
      const clientId = sendOpts.persistUserMessage?.clientId ?? `steer-${randomUUID().slice(0, 8)}`;
      notifyWaiters(steerStartedWaiters, sid);
      if (mode === 'hang') {
        await new Promise<void>((resolve) => {
          hangResolvers.push(resolve);
        });
        throw new Error('STEER_CANCELLED');
      }
      const content = typeof message === 'string' ? message : JSON.stringify(message);
      dispatchedTurns.push({ sid, clientId });
      await persistUserMessage(sid, clientId, content, true);
      await sendOpts.persistUserMessage?.onPersisted?.();
    },
    createUserMessage: async (sid, msg) => {
      const cid = typeof msg.clientId === 'string' ? msg.clientId : randomUUID();
      await persistUserMessage(sid, cid, typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content), true);
      return { id: cid } as never;
    },
    touchUserSend: async () => undefined,
    abortSession: async () => undefined,
    persistQueueSnapshot: (sid, items, stopped, paused) => saveAgentInputQueueSnapshot(sid, items, stopped, paused),
    awaitQueuePersistence: awaitAgentInputQueueSnapshotPersistence,
    loadQueueSnapshot: (sid) => loadAgentInputQueueSnapshotState(sid),
    getPersistedClientIds: getPersistedInputClientIds,
    readPersistedInputReceipts: readPersistedInputReceiptStates,
    verifyRestoredPeerQueueItems: (sid, items) => (
      hubRef ? hubRef.verifyRestoredPeerQueueItems(sid, items) : Promise.resolve(new Map())
    ),
    validatePeerDequeue: (sid, item, mode) => (
      hubRef ? hubRef.validatePeerDequeue(sid, item, mode) : Promise.resolve({ action: 'allow' as const })
    ),
    onDispatchedUserTurn: async (sid, item) => {
      if (hubRef) await hubRef.confirmPeerMessageDelivered({ sessionId: sid, item, mode: 'turn' }).catch(() => undefined);
    },
    onSteerAccepted: async (sid, item) => {
      if (hubRef) await hubRef.confirmPeerMessageDelivered({ sessionId: sid, item, mode: 'steer' }).catch(() => undefined);
    },
  });

  const dispatcher = createOrcaInterAgentDispatcher({
    isOrcaPeerCollabEnabled: () => settingsService.isEffectiveEnabled(),
    planOrcaRosterNote: async () => null,
    createId: () => `orc_${randomUUID().slice(0, 12)}`,
    getSessionMeta: async (sid) => ({ id: sid }),
    getSessionRowSnapshot: async (sid) => {
      const row = rawDb.prepare(`SELECT title, status, working_dir, orca_role FROM sessions WHERE id = ?`).get(sid) as
        | { title: string; status: string; working_dir: string; orca_role: string | null }
        | undefined;
      if (!row) return null;
      return { title: row.title, status: row.status, agentKind: 'claude-code', workingDir: row.working_dir, userSendAt: null, orcaRole: row.orca_role };
    },
    getLiveSession: (sid) => ({ id: sid, isTurnRunning: () => busySessions.has(sid) }) as never,
    useHostSendTransaction: true,
    steerControlInputWithOutcome: (sid, item, expectedTurn) => coordinator.steerControlInputWithOutcome(sid, { item }, expectedTurn),
    checkPeerDeliveryReceipt: (sid, clientId) => coordinator.checkPeerDeliveryReceipt(sid, clientId),
    shouldQueueNewTurn: (sid) => coordinator.shouldQueueNewTurn(sid) || busySessions.has(sid),
    hasSendToSessionLock: () => false,
    buildCreateOptsForQueuedSession: async (sid) => ({
      id: sid,
      agentKind: 'claude-code',
      workingDir: '/tmp/orca-pr6-parity',
      model: 'claude-sonnet-4-6',
      permissionMode: 'default',
    }),
    enqueueQueuedMessage: async (sid, item, onQueueOwned) => {
      await coordinator.ensureQueueRestored(sid);
      await coordinator.enqueueDurably(sid, item, () => true, onQueueOwned);
    },
    reserveNextQueuedMessage: async (sid, item, onReserved) => {
      await coordinator.ensureQueueRestored(sid);
      onReserved?.();
      coordinator.enqueue(sid, item);
      return true;
    },
    sendToSessionInternal: async (params) => {
      busySessions.add(params.targetSessionId);
      await params.onAccepted?.();
      dispatchedTurns.push({ sid: params.targetSessionId, clientId: params.clientId });
      return {
        ok: true,
        targetSessionId: params.targetSessionId,
        agentKind: 'claude-code',
        wakeKind: 'already-active',
        targetTitle: params.targetSessionId,
        targetLastUserSendAt: null,
      };
    },
    createDbMessage: async () => undefined,
    beginDirectTurnChangeSet: async () => undefined,
    abortDirectTurnChangeSet: () => undefined,
    resolveWorkerSenderLabel: async (_w, fallback) => fallback,
    isSessionRunningError: () => false,
  });

  const store = createOrcaPeerCollabStore();
  const hub = createOrcaPeerCollabHub({
    store,
    isEnabled: () => settingsService.isEffectiveEnabled(),
    getEnvMode: () => resolveOrcaPeerCollabEnvMode('1'),
    getDisableEpoch: () => settingsService.getDisableEpoch(),
    getDisableEpochState: () => settingsService.getDisableEpochState(),
    getAccountScopeId: () => ownerId,
    onBoardChanged: () => undefined,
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
          linkEpoch: params.linkEpoch,
          teamMessageId: params.messageId,
          teamMessageRevision: 1,
        },
        meta: { source: 'test/pr6-parity', context: `${params.senderSessionId}->${params.targetSessionId}` },
      }),
    dispatchHostNotice: async () => ({
      ok: true,
      mode: 'queued',
      clientId: randomUUID(),
      dispatchOutcome: { kind: 'session-dispatch', source: 'test', dispatched: true },
    }),
    now: nextNow,
  });
  hubRef = hub;

  const ipc = createOrcaPeerCollabIpcCore({
    getHub: () => hub,
    getSettingsService: () => settingsService,
  });

  await ipc.setTeamLinks({
    teamId,
    actor: 'user',
    changes: [
      { memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' },
      { memberASessionId: 'sess-c', memberBSessionId: 'sess-d', action: 'connect' },
    ],
  });

  const makePeerItem = (id: string, senderSessionId: string, opts2?: { held?: boolean; uncertain?: boolean }): AgentInputQueuedMessage => ({
    clientId: id,
    text: `msg-${id}`,
    persistedContent: `msg-${id}`,
    model: 'claude-sonnet-4-6',
    effort: 'medium',
    permissionMode: 'default',
    workingDir: '/tmp/orca-pr6-parity',
    chatMessage: {
      role: 'user',
      content: `msg-${id}`,
      createdAt: new Date(nextNow()).toISOString(),
      clientId: id,
    },
    createOpts: {
      agentKind: 'claude-code',
      workingDir: '/tmp/orca-pr6-parity',
      model: 'claude-sonnet-4-6',
      permissionMode: 'default',
    },
    ...(opts2?.held ? { held: true } : {}),
    origin: { kind: 'orca', senderSessionId, senderLabel: senderSessionId },
    orcaPeerDelivery: {
      peerRole: 'peer',
      teamMessageId: id,
      teamMessageRevision: 1,
      linkEpoch: 1,
      messageKind: 'request',
      expectsReply: true,
      ...(opts2?.uncertain ? { deliveryState: 'uncertain' as const } : {}),
    },
  });

  return {
    rawDb,
    dbClient,
    store,
    coordinator,
    hub,
    ipc,
    teamId,
    leadId,
    busySessions,
    dispatchedTurns,
    nextNow,
    makePeerItem,
    waitForSendStarted: (clientId: string) => waitForEvent(sendStartedWaiters, clientId),
    waitForSteerStarted: (clientId: string) => waitForEvent(steerStartedWaiters, clientId),
    close: async () => {
      for (const r of hangResolvers) r();
      hub.dispose();
      clearCurrentDbClient(dbClient);
      await dbClient.dispose();
    },
  };
}

describe('PR6 B4 disconnect preview parity with real AgentInputCoordinator + SQLite + OrcaPeerCollabHub', () => {
  beforeAll(() => {
    templateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-pr6-parity-tpl-'));
    templateDbPath = path.join(templateDir, 'template.db');
    const rawDb = new Database(templateDbPath);
    loadSqliteVec(rawDb);
    rawDb.pragma('foreign_keys = ON');
    runMigrationReplay(rawDb, { drizzleDir: drizzleDir() });
    rawDb.close();
  });

  afterEach(() => {
    while (cleanupDirs.length > 0) {
      const d = cleanupDirs.pop()!;
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  afterAll(() => {
    if (templateDir) fs.rmSync(templateDir, { recursive: true, force: true });
  });

  it('matches real voidedMessageIds for bidirectional queued, plain held, steer fallback, and excludes uncertain-held without mutating state during preview', async () => {
    const env = await createRealParityEnv({ steerOutcome: () => 'rejected' });
    try {
      env.busySessions.add('sess-a');
      env.busySessions.add('sess-b');
      await env.coordinator.ensureQueueRestored('sess-a');
      await env.coordinator.ensureQueueRestored('sess-b');

      const mPlainAB = await env.hub.sendPeerMessage({
        senderSessionId: 'sess-a',
        recipientSessionId: 'sess-b',
        requestId: 'req-plain-ab',
        messageKind: 'request',
        expectsReply: true,
        delivery: 'queue',
        body: 'Plain A->B',
      });
      const mHeldBA = await env.hub.sendPeerMessage({
        senderSessionId: 'sess-b',
        recipientSessionId: 'sess-a',
        requestId: 'req-held-ba',
        messageKind: 'request',
        expectsReply: true,
        delivery: 'queue',
        body: 'Held B->A',
      });
      const mSteerFallbackAB = await env.hub.sendPeerMessage({
        senderSessionId: 'sess-a',
        recipientSessionId: 'sess-b',
        requestId: 'req-steer-fallback-ab',
        messageKind: 'request',
        expectsReply: true,
        delivery: 'steer',
        body: 'Steer fallback A->B',
      });
      expect(mPlainAB.ok && mPlainAB.dispatchMode === 'queued').toBe(true);
      expect(mHeldBA.ok && mHeldBA.dispatchMode === 'queued').toBe(true);
      expect(mSteerFallbackAB.ok && mSteerFallbackAB.dispatchMode === 'queued').toBe(true);

      env.coordinator.hold('sess-a', mHeldBA.ok ? mHeldBA.message.id : '');

      const mUncertainHeld = 'm-uncertain-held';
      await env.store.reservePeerMessage({
        id: mUncertainHeld,
        teamId: env.teamId,
        senderSessionId: 'sess-a',
        recipientSessionId: 'sess-b',
        requestId: 'req-unc-held',
        messageKind: 'request',
        expectsReply: true,
        body: 'Uncertain held A->B',
        deliveryMode: 'steer',
        now: env.nextNow(),
      });
      await env.store.finalizeDelivery({
        id: mUncertainHeld,
        nextStatus: 'uncertain',
        errorCode: 'DELIVERY_UNKNOWN',
        now: env.nextNow(),
      });
      env.coordinator.enqueue('sess-b', env.makePeerItem(mUncertainHeld, 'sess-a', { held: true, uncertain: true }));

      const mPendingOrphan = 'm-pending-orphan';
      await env.store.reservePeerMessage({
        id: mPendingOrphan,
        teamId: env.teamId,
        senderSessionId: 'sess-b',
        recipientSessionId: 'sess-a',
        requestId: 'req-pend-orphan',
        messageKind: 'request',
        expectsReply: true,
        body: 'Orphan pending',
        deliveryMode: 'queue',
        now: env.nextNow(),
      });

      const turnsBeforePreview = env.dispatchedTurns.length;
      const snap = await env.ipc.getBoardSnapshot({
        teamId: env.teamId,
        callerSessionId: env.leadId,
        callerRole: 'lead',
        channelKind: 'peer',
        limit: 100,
        includeLinks: true,
        includeLiveQueue: true,
      });
      expect(snap.ok).toBe(true);
      if (!snap.ok) return;

      const impacts = computeDisconnectImpact({
        changes: [{
          pairKey: 'sess-a::sess-b',
          memberASessionId: 'sess-a',
          memberBSessionId: 'sess-b',
          action: 'disconnect',
        }],
        liveQueue: snap.liveQueue ?? null,
        messages: snap.messages,
        hasMore: snap.hasMore,
      });
      expect(env.dispatchedTurns.length).toBe(turnsBeforePreview);
      expect(impacts).toHaveLength(1);
      expect(impacts[0]!.incomplete).toBe(false);

      const expectedIds = [
        mPlainAB.ok ? mPlainAB.message.id : '',
        mHeldBA.ok ? mHeldBA.message.id : '',
        mSteerFallbackAB.ok ? mSteerFallbackAB.message.id : '',
      ].sort();
      expect(impacts[0]!.messageIds).toEqual(expectedIds);

      const disconnectRes = await env.ipc.setTeamLinks({
        teamId: env.teamId,
        actor: 'user',
        changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'disconnect' }],
      });
      expect(disconnectRes.ok).toBe(true);
      if (!disconnectRes.ok) return;
      expect([...disconnectRes.voidedMessageIds].sort()).toEqual(expectedIds);
    } finally {
      await env.close();
    }
  });

  it('excludes active consuming turn and active steeringQueue item in real AgentInputCoordinator', async () => {
    const env = await createRealParityEnv({ sendMode: () => 'hang', steerOutcome: () => 'hang' });
    try {
      await env.coordinator.ensureQueueRestored('sess-b');
      await env.coordinator.ensureQueueRestored('sess-a');

      const mConsuming = 'm-real-consuming';
      await env.store.reservePeerMessage({
        id: mConsuming,
        teamId: env.teamId,
        senderSessionId: 'sess-a',
        recipientSessionId: 'sess-b',
        requestId: 'req-real-cons',
        messageKind: 'request',
        expectsReply: true,
        body: 'In-flight consuming',
        deliveryMode: 'queue',
        now: env.nextNow(),
      });
      await env.store.finalizeDelivery({ id: mConsuming, nextStatus: 'queued', now: env.nextNow() });
      const sendStarted = env.waitForSendStarted(mConsuming);
      env.coordinator.enqueue('sess-b', env.makePeerItem(mConsuming, 'sess-a'));
      await sendStarted;
      expect(env.dispatchedTurns.map((t) => t.clientId)).toContain(mConsuming);

      env.busySessions.add('sess-a');
      const mSteerActive = 'm-real-steer-active';
      await env.store.reservePeerMessage({
        id: mSteerActive,
        teamId: env.teamId,
        senderSessionId: 'sess-b',
        recipientSessionId: 'sess-a',
        requestId: 'req-real-steer-active',
        messageKind: 'request',
        expectsReply: true,
        body: 'In-flight active steer',
        deliveryMode: 'steer',
        now: env.nextNow(),
      });
      await env.store.finalizeDelivery({ id: mSteerActive, nextStatus: 'queued', now: env.nextNow() });
      const steerItem = env.makePeerItem(mSteerActive, 'sess-b');
      env.coordinator.enqueue('sess-a', steerItem);
      const steerStarted = env.waitForSteerStarted('sess-a');
      const steerPromise = env.coordinator.steer('sess-a', steerItem, { removeFromQueue: true });
      await steerStarted;

      const snap = await env.ipc.getBoardSnapshot({
        teamId: env.teamId,
        callerSessionId: env.leadId,
        callerRole: 'lead',
        channelKind: 'peer',
        limit: 100,
        includeLinks: true,
        includeLiveQueue: true,
      });
      expect(snap.ok).toBe(true);
      if (!snap.ok) return;

      const impacts = computeDisconnectImpact({
        changes: [{
          pairKey: 'sess-a::sess-b',
          memberASessionId: 'sess-a',
          memberBSessionId: 'sess-b',
          action: 'disconnect',
        }],
        liveQueue: snap.liveQueue ?? null,
        messages: snap.messages,
        hasMore: snap.hasMore,
      });

      const disconnectRes = await env.ipc.setTeamLinks({
        teamId: env.teamId,
        actor: 'user',
        changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'disconnect' }],
      });
      expect(disconnectRes.ok).toBe(true);
      if (!disconnectRes.ok) return;
      expect(disconnectRes.voidedMessageIds).toEqual([]);
      expect(impacts[0]?.pendingCount ?? 0).toBe(0);
      expect(impacts[0]?.messageIds ?? []).toEqual([]);
      void steerPromise.catch(() => undefined);
    } finally {
      await env.close();
    }
  });

  it('finds outside-100 unrestored snapshot items via bounded paging and marks incomplete when truncated beyond cap', async () => {
    const env = await createRealParityEnv();
    try {
      const oldId = 'm-old-unrestored-real';
      await env.store.reservePeerMessage({
        id: oldId,
        teamId: env.teamId,
        senderSessionId: 'sess-a',
        recipientSessionId: 'sess-b',
        requestId: 'req-old-unrestored',
        messageKind: 'request',
        expectsReply: true,
        body: 'Older unrestored queued message',
        deliveryMode: 'queue',
        now: env.nextNow(),
      });
      await env.store.finalizeDelivery({ id: oldId, nextStatus: 'queued', now: env.nextNow() });
      env.rawDb
        .prepare(`INSERT OR REPLACE INTO agent_input_queue_snapshots (session_id, payload, updated_at) VALUES (?, ?, ?)`)
        .run('sess-b', JSON.stringify([env.makePeerItem(oldId, 'sess-a')]), env.nextNow());

      for (let i = 1; i <= 105; i += 1) {
        const fid = `m-fill-${String(i).padStart(3, '0')}`;
        await env.store.reservePeerMessage({
          id: fid,
          teamId: env.teamId,
          senderSessionId: 'sess-c',
          recipientSessionId: 'sess-d',
          requestId: `req-${fid}`,
          messageKind: 'notice',
          expectsReply: false,
          body: `Fill ${i}`,
          deliveryMode: 'queue',
          now: env.nextNow(),
        });
        await env.store.finalizeDelivery({ id: fid, nextStatus: 'accepted', now: env.nextNow() });
      }

      const page1 = await env.ipc.getBoardSnapshot({
        teamId: env.teamId,
        callerSessionId: env.leadId,
        callerRole: 'lead',
        channelKind: 'peer',
        limit: 100,
        includeLinks: true,
        includeLiveQueue: true,
      });
      expect(page1.ok).toBe(true);
      if (!page1.ok) return;
      expect(page1.hasMore).toBe(true);

      const page1Impact = computeDisconnectImpact({
        changes: [{
          pairKey: 'sess-a::sess-b',
          memberASessionId: 'sess-a',
          memberBSessionId: 'sess-b',
          action: 'disconnect',
        }],
        liveQueue: page1.liveQueue ?? null,
        messages: page1.messages,
        hasMore: page1.hasMore,
      });
      expect(page1Impact[0]?.incomplete).toBe(true);
      expect(page1Impact[0]?.incompleteReason).toBe('unrestored_window_truncated');

      const paged = await collectDisconnectImpactsWithBoundedPaging({
        changes: [{
          pairKey: 'sess-a::sess-b',
          memberASessionId: 'sess-a',
          memberBSessionId: 'sess-b',
          action: 'disconnect',
        }],
        liveQueue: page1.liveQueue ?? null,
        messages: page1.messages,
        hasMore: page1.hasMore,
        nextBeforeCursor: page1.nextBeforeCursor,
        fetchOlderPage: async (beforeCursor) => {
          const next = await env.ipc.getBoardSnapshot({
            teamId: env.teamId,
            callerSessionId: env.leadId,
            callerRole: 'lead',
            channelKind: 'peer',
            limit: 100,
            beforeCursor,
            includeLinks: false,
            includeLiveQueue: false,
          });
          return next.ok ? next : { ok: false };
        },
        maxExtraPages: 5,
      });
      expect(paged.impacts[0]?.incomplete).toBe(false);
      expect(paged.impacts[0]?.messageIds).toEqual([oldId]);

      const capped = await collectDisconnectImpactsWithBoundedPaging({
        changes: [{
          pairKey: 'sess-a::sess-b',
          memberASessionId: 'sess-a',
          memberBSessionId: 'sess-b',
          action: 'disconnect',
        }],
        liveQueue: page1.liveQueue ?? null,
        messages: page1.messages,
        hasMore: page1.hasMore,
        nextBeforeCursor: page1.nextBeforeCursor,
        fetchOlderPage: async () => ({ ok: false }),
        maxExtraPages: 1,
      });
      expect(capped.impacts[0]?.incomplete).toBe(true);

      const disconnectRes = await env.ipc.setTeamLinks({
        teamId: env.teamId,
        actor: 'user',
        changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'disconnect' }],
      });
      expect(disconnectRes.ok).toBe(true);
      if (!disconnectRes.ok) return;
      expect(disconnectRes.voidedMessageIds).toEqual([oldId]);
    } finally {
      await env.close();
    }
  });

  it('PR6 v3 server disconnectPreviewByPair covers >650-history unrestored queue, separates held-paused vs held-uncertain, and enforces atomic preconditions end-to-end', async () => {
    const env = await createRealParityEnv();
    try {
      const oldVoidableId = 'm-deep-voidable';
      const oldUncertainId = 'm-deep-uncertain';
      await env.store.reservePeerMessage({
        id: oldVoidableId,
        teamId: env.teamId,
        senderSessionId: 'sess-a',
        recipientSessionId: 'sess-b',
        requestId: 'req-deep-voidable',
        messageKind: 'request',
        expectsReply: true,
        body: 'Deep paused held item beyond 650 history rows',
        deliveryMode: 'queue',
        now: env.nextNow(),
      });
      await env.store.finalizeDelivery({ id: oldVoidableId, nextStatus: 'queued', now: env.nextNow() });

      await env.store.reservePeerMessage({
        id: oldUncertainId,
        teamId: env.teamId,
        senderSessionId: 'sess-a',
        recipientSessionId: 'sess-b',
        requestId: 'req-deep-uncertain',
        messageKind: 'request',
        expectsReply: true,
        body: 'Deep unconfirmed held item',
        deliveryMode: 'queue',
        now: env.nextNow(),
      });
      await env.store.finalizeDelivery({ id: oldUncertainId, nextStatus: 'queued', now: env.nextNow() });

      await saveAgentInputQueueSnapshot(
        'sess-b',
        [
          env.makePeerItem(oldVoidableId, 'sess-a', { held: true }),
          env.makePeerItem(oldUncertainId, 'sess-a', { held: true, uncertain: true }),
        ],
        false,
        true,
      );

      const insertStmt = env.rawDb.prepare(
        `INSERT INTO orca_team_messages (
          id, team_id, sender_session_id, recipient_session_id, request_id,
          channel_kind, link_epoch, message_kind, expects_reply, body,
          delivery_mode, delivery_status, revision, change_seq, created_at, updated_at
        ) VALUES (?, ?, 'sess-c', 'sess-d', ?, 'peer', 1, 'notice', 0, 'fill', 'queue', 'accepted', 1, ?, ?, ?)`,
      );
      const bulkInsert = env.rawDb.transaction(() => {
        for (let i = 1; i <= 650; i += 1) {
          const ts = env.nextNow();
          insertStmt.run(`m-hist-${i}`, env.teamId, `req-hist-${i}`, 100 + i, ts, ts);
        }
      });
      bulkInsert();

      const snap = await env.ipc.getBoardSnapshot({
        teamId: env.teamId,
        callerSessionId: env.leadId,
        callerRole: 'lead',
        channelKind: 'peer',
        limit: 100,
        includeLinks: true,
        includeLiveQueue: true,
        includeDisconnectPreview: true,
      });
      expect(snap.ok).toBe(true);
      if (!snap.ok) return;
      expect(snap.hasMore).toBe(true);
      expect(snap.disconnectPreviewByPair).toBeDefined();

      const change = {
        pairKey: 'sess-a::sess-b',
        memberASessionId: 'sess-a',
        memberBSessionId: 'sess-b',
        action: 'disconnect' as const,
      };
      const impacts = buildDisconnectImpactsFromPreview({
        changes: [change],
        disconnectPreviewByPair: snap.disconnectPreviewByPair,
        latestLinksByPair: indexLinksByPair(snap.links),
      });
      expect(impacts).toEqual([
        {
          pairKey: 'sess-a::sess-b',
          memberASessionId: 'sess-a',
          memberBSessionId: 'sess-b',
          pendingCount: 1,
          consumingCount: 0,
          uncertainCount: 1,
          messageIds: [oldVoidableId],
          consumingMessageIds: [],
          uncertainMessageIds: [oldUncertainId],
          incomplete: false,
        },
      ]);

      const lateMsgId = 'm-late-before-write';
      await env.store.reservePeerMessage({
        id: lateMsgId,
        teamId: env.teamId,
        senderSessionId: 'sess-a',
        recipientSessionId: 'sess-b',
        requestId: 'req-late-before-write',
        messageKind: 'request',
        expectsReply: true,
        body: 'Arrived between confirm and write',
        deliveryMode: 'queue',
        now: env.nextNow(),
      });
      await env.store.finalizeDelivery({ id: lateMsgId, nextStatus: 'queued', now: env.nextNow() });
      await saveAgentInputQueueSnapshot(
        'sess-b',
        [
          env.makePeerItem(oldVoidableId, 'sess-a', { held: true }),
          env.makePeerItem(oldUncertainId, 'sess-a', { held: true, uncertain: true }),
          env.makePeerItem(lateMsgId, 'sess-a', { held: true }),
        ],
        false,
        true,
      );

      const staleChanges = buildPreconditionedLinkChanges({
        changes: [change],
        baselineByPair: indexLinksByPair(snap.links),
        disconnectPreviewByPair: snap.disconnectPreviewByPair!,
      });
      const rejected = await env.ipc.setTeamLinks({
        teamId: env.teamId,
        actor: 'user',
        changes: staleChanges,
      });
      expect(rejected.ok).toBe(false);
      if (rejected.ok) return;
      expect(rejected.errorCode).toBe('PRECONDITION_CONFLICT');

      const refreshedSnap = await env.ipc.getBoardSnapshot({
        teamId: env.teamId,
        callerSessionId: env.leadId,
        callerRole: 'lead',
        channelKind: 'peer',
        limit: 100,
        includeLinks: true,
        includeLiveQueue: true,
        includeDisconnectPreview: true,
      });
      expect(refreshedSnap.ok).toBe(true);
      if (!refreshedSnap.ok) return;
      expect(refreshedSnap.disconnectPreviewByPair?.['sess-a::sess-b']?.voidableMessageIds).toEqual(
        [oldVoidableId, lateMsgId].sort(),
      );

      const freshChanges = buildPreconditionedLinkChanges({
        changes: [change],
        baselineByPair: indexLinksByPair(refreshedSnap.links),
        disconnectPreviewByPair: refreshedSnap.disconnectPreviewByPair!,
      });
      const committed = await env.ipc.setTeamLinks({
        teamId: env.teamId,
        actor: 'user',
        changes: freshChanges,
      });
      expect(committed.ok).toBe(true);
      if (!committed.ok) return;
      expect(committed.preconditionsEnforced).toBe(true);
      expect([...committed.voidedMessageIds].sort()).toEqual([oldVoidableId, lateMsgId].sort());
      const uncRow = env.rawDb
        .prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`)
        .get(oldUncertainId) as { delivery_status: string };
      expect(uncRow.delivery_status).toBe('uncertain');
    } finally {
      await env.close();
    }
  });
});
