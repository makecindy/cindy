import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkHostIpcValue, findHostIpcEntry, ORCA_PEER_BOARD_CHANGED } from '@cindy/maker-shared/host-ipc-registry';
import {
  applyBoardDelta,
  applyBoardLiveQueueOverlay,
  applyBoardSnapshot,
  beginBoardSnapshotLoad,
  clearBoardStateForFailure,
  createEmptyOrcaBoardState,
  decideBoardEventAction,
  type OrcaBoardChangeEvent,
  type OrcaBoardDeltaResponse,
  type OrcaBoardLiveQueueResponse,
  type OrcaBoardMessageDetailResponse,
  type OrcaBoardPendingReviewsResponse,
  type OrcaBoardSetTeamLinksResponse,
  type OrcaBoardSnapshotResponse,
  type OrcaPeerCollabSettingsView,
} from '@cindy/maker-shared/orca-peer-board-sync';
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
  saveCancelledInputDelivery,
} from '../../localDb/agentInputQueueSnapshots.js';
import {
  createOrcaPeerCollabSettingsService,
  resolveOrcaPeerCollabEnvMode,
} from '../../maker-host/orcaPeerCollabSettingsCore.js';
import { deliverHostPluginPush } from '../../hostPluginPushDelivery.js';
import {
  Session as CoreSession,
  type AgentEvent,
  type AgentKind,
  type AgentSessionHandle,
  type Capabilities,
  type UserMessage,
} from '@cindy/maker-core';
import {
  hasSendToSessionLock as desktopHasSendToSessionLock,
  withSendToSessionLock as desktopWithSendToSessionLock,
} from '../sendToSessionLock.js';
import { SessionTurnActivityTracker as DesktopTurnActivityTracker } from '../sessionTurnActivityTracker.js';
import { AgentInputCoordinator } from '../agent-input-coordinator.desktop.js';
import { createOrcaInterAgentDispatcher } from '../orcaInterAgentDispatcher.js';
import { createDbOrcaTeamResolvers, createOrcaPeerCollabHub } from '../orcaPeerCollabHub.js';
import { createOrcaPeerCollabIpcCore } from '../orcaPeerCollabIpcCore.js';
import { registerOrcaPeerCollabIpc } from '../orcaPeerCollabIpc.desktop.js';

let sharedTemplateDir: string | null = null;
let sharedTemplateDbPath: string | null = null;

function drizzleDir(): string {
  return path.resolve(process.cwd(), 'drizzle');
}

function createMigratedSqlite(filePath: string) {
  const freshCopy = !fs.existsSync(filePath) && sharedTemplateDbPath && fs.existsSync(sharedTemplateDbPath);
  if (freshCopy) {
    fs.copyFileSync(sharedTemplateDbPath!, filePath);
  }
  const rawDb = new Database(filePath);
  loadSqliteVec(rawDb);
  rawDb.pragma('foreign_keys = ON');
  if (!freshCopy && !fs.existsSync(`${filePath}-migrated`)) {
    runMigrationReplay(rawDb, { drizzleDir: drizzleDir() });
  }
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
     VALUES (?, ?, 'active', 'claude-code', '/tmp/orca-pr5', ?, ?, ?)`,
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

function assertIpcSchema(channel: string, value: unknown) {
  const entry = findHostIpcEntry(channel);
  expect(entry).toBeTruthy();
  const mismatch = checkHostIpcValue(entry!.result, value, channel);
  expect(mismatch).toBeNull();
}

function createDesktopBoardApiHarness(opts: {
  dbPath?: string;
  settingsDir?: string;
  accountScopeId?: string;
  envValue?: () => string | undefined;
  now?: () => number;
  pendingConfirmationRetryMs?: number;
  shouldFailDirectSend?: (sessionId: string) => boolean;
  awaitQueuePersistence?: (sessionId: string) => Promise<void>;
  onVoidNotices?: (notices: unknown[]) => void;
} = {}) {
  const tempDir = opts.dbPath ? path.dirname(opts.dbPath) : fs.mkdtempSync(path.join(os.tmpdir(), 'orca-pr5-board-'));
  const dbPath = opts.dbPath ?? path.join(tempDir, 'board.sqlite');
  const settingsDir = opts.settingsDir ?? tempDir;
  const { rawDb, dbClient } = createMigratedSqlite(dbPath);
  setCurrentDbClient(dbClient, opts.accountScopeId ?? 'owner-a');

  const envValueFn = opts.envValue ?? (() => '1');
  const settingsService = createOrcaPeerCollabSettingsService({
    getFilePath: () => path.join(settingsDir, 'orca-peer-collab-settings.json'),
    getEnvValue: envValueFn,
  });
  const busySessions = new Set<string>();
  const boardEvents: OrcaBoardChangeEvent[] = [];
  const sentTurns: Array<{ sessionId: string; clientId: string; content: string }> = [];
  const pendingHooks = new Set<Promise<unknown>>();
  const trackHook = <T>(p: Promise<T>): Promise<T> => {
    pendingHooks.add(p);
    void p.finally(() => {
      pendingHooks.delete(p);
    });
    return p;
  };
  let hubRef: ReturnType<typeof createOrcaPeerCollabHub> | null = null;
  let clock = 1_700_000_010_000;
  const nowFn = opts.now ?? (() => clock);

  const persistUserMessage = async (sessionId: string, clientId: string, content: string, confirmed = true) => {
    const t = nowFn();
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
        t,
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
    supportsSameTurnSteer: () => true,
    emitProjection: (projection) => {
      if (hubRef?.isEnabled()) {
        void hubRef.notifyQueueSessionChanged(projection.sessionId).catch(() => undefined);
      }
    },
    sendToAgent: async (sid, message, _createOpts, sendOpts) => trackHook((async () => {
      const clientId = sendOpts.persistUserMessage?.clientId ?? `turn-${randomUUID().slice(0, 8)}`;
      const content = typeof message === 'string' ? message : JSON.stringify(message);
      sentTurns.push({ sessionId: sid, clientId, content });
      busySessions.add(sid);
      await persistUserMessage(sid, clientId, content, true);
      await sendOpts.persistUserMessage?.onPersisted?.();
      return { kind: 'session-dispatch' as const, dispatched: true, source: 'test' };
    })()),
    steerToAgent: async (sid, message, sendOpts) => {
      const clientId = sendOpts.persistUserMessage?.clientId ?? `steer-${randomUUID().slice(0, 8)}`;
      const content = typeof message === 'string' ? message : JSON.stringify(message);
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
    verifyRestoredPeerQueueItems: (sid, items) => hubRef ? hubRef.verifyRestoredPeerQueueItems(sid, items) : Promise.resolve(new Map()),
    validatePeerDequeue: (sid, item, mode) =>
      hubRef ? trackHook(hubRef.validatePeerDequeue(sid, item, mode)) : Promise.resolve({ action: 'allow' as const }),
    onDispatchedUserTurn: async (sid, item) => {
      if (hubRef) await trackHook(hubRef.confirmPeerMessageDelivered({ sessionId: sid, item, mode: 'turn' }).catch(() => undefined));
    },
    onSteerAccepted: async (sid, item) => {
      if (hubRef) await trackHook(hubRef.confirmPeerMessageDelivered({ sessionId: sid, item, mode: 'steer' }).catch(() => undefined));
    },
    onDiscardedQueuedMessage: (sid, item, discardOpts) => {
      if (!discardOpts?.mergedInto && !discardOpts?.admissionFailed && hubRef) {
        void trackHook(hubRef.reconcileDiscardedReviewNotice({ sessionId: sid, item }).catch(() => undefined));
      }
    },
    onQueueRestored: (sid) => {
      if (hubRef?.isEnabled()) {
        void trackHook(hubRef.notifyQueueSessionChanged(sid).catch(() => undefined));
      }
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
      workingDir: '/tmp/orca-pr5',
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
      if (opts.shouldFailDirectSend?.(params.targetSessionId)) {
        busySessions.delete(params.targetSessionId);
        throw new Error('DIRECT_SEND_FAILED');
      }
      await params.onAccepted?.();
      sentTurns.push({ sessionId: params.targetSessionId, clientId: params.clientId, content: params.persistedContent });
      await persistUserMessage(params.targetSessionId, params.clientId, params.persistedContent, true);
      return {
        ok: true,
        targetSessionId: params.targetSessionId,
        agentKind: 'claude-code',
        wakeKind: 'already-active',
        targetTitle: params.targetSessionId,
        targetLastUserSendAt: null,
      };
    },
    createDbMessage: async (sid, msg) => {
      await persistUserMessage(sid, msg.clientId, msg.content, true);
    },
    beginDirectTurnChangeSet: async () => undefined,
    abortDirectTurnChangeSet: () => undefined,
    resolveWorkerSenderLabel: async (_w, fallback) => fallback,
    isSessionRunningError: () => false,
  });

  const store = createOrcaPeerCollabStore();
  const hub = createOrcaPeerCollabHub({
    store,
    isEnabled: () => settingsService.isEffectiveEnabled(),
    getEnvMode: () => resolveOrcaPeerCollabEnvMode(envValueFn()),
    getDisableEpoch: () => settingsService.getDisableEpoch(),
    getDisableEpochState: () => settingsService.getDisableEpochState(),
    getAccountScopeId: () => opts.accountScopeId ?? 'owner-a',
    onBoardChanged: (event) => {
      boardEvents.push(event);
    },
    ...createDbOrcaTeamResolvers(),
    getCoordinator: () => coordinator,
    ...(opts.onVoidNotices
      ? {
          notifyVoidedMessages: (notices) => {
            opts.onVoidNotices!(notices);
          },
        }
      : {}),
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
        meta: { source: 'test/pr5-board', context: `${params.senderSessionId}->${params.targetSessionId}` },
      }),
    dispatchHostNotice: (params) =>
      dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: params.targetSessionId,
        rawContent: params.rawContent,
        initialTaskClientId: params.clientId,
        source: params.targetRole === 'lead' ? 'worker' : 'lead',
        senderLabel: params.senderLabel,
        ...(params.senderSessionId ? { senderSessionId: params.senderSessionId } : {}),
        followUpEvent: { agentText: params.agentText, preserveTools: true },
        meta: { source: 'test/pr5-notice', context: params.context },
      }),
    isSessionWorking: (sid) => busySessions.has(sid) || Boolean(coordinator.getProjection(sid).turnInProgress),
    resumeWorkerQueueForRecovery: (sid) => coordinator.resumeRestoredQueueForStartup(sid),
    awaitQueuePersistence: async (sid) => {
      await awaitAgentInputQueueSnapshotPersistence(sid);
      await opts.awaitQueuePersistence?.(sid);
    },
    ...(opts.pendingConfirmationRetryMs !== undefined ? { pendingConfirmationRetryMs: opts.pendingConfirmationRetryMs } : {}),
    now: nowFn,
  });
  hubRef = hub;

  const ipc = createOrcaPeerCollabIpcCore({
    getHub: () => hub,
    getSettingsService: () => settingsService,
  });

  return {
    tempDir,
    dbPath,
    settingsDir,
    rawDb,
    store,
    coordinator,
    hub,
    ipc,
    settingsService,
    busySessions,
    boardEvents,
    sentTurns,
    async flushHooks() {
      await new Promise<void>((r) => setImmediate(r));
      while (pendingHooks.size > 0) {
        await Promise.all([...pendingHooks]);
        await new Promise<void>((r) => setImmediate(r));
      }
    },
    async finishTurn(sessionId: string) {
      await new Promise<void>((r) => setImmediate(r));
      while (pendingHooks.size > 0) {
        await Promise.all([...pendingHooks]);
        await new Promise<void>((r) => setImmediate(r));
      }
      busySessions.delete(sessionId);
      coordinator.onTurnEvent(sessionId, 'done');
      await new Promise<void>((r) => setImmediate(r));
      while (pendingHooks.size > 0) {
        await Promise.all([...pendingHooks]);
        await new Promise<void>((r) => setImmediate(r));
      }
      await awaitAgentInputQueueSnapshotPersistence(sessionId);
      if (hub.isEnabled()) {
        await hub.notifyQueueSessionChanged(sessionId);
      }
    },
    setClock(next: number) {
      clock = next;
    },
    async dispose(keepFiles = false) {
      hub.dispose();
      clearCurrentDbClient();
      await dbClient.dispose();
      if (!keepFiles && !opts.dbPath) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    },
  };
}

describe('PR 5 Desktop shared board IPC, monotonic change_seq sync, triggers, and settings', () => {
  const disposers: Array<() => Promise<void>> = [];

  beforeAll(() => {
    sharedTemplateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-pr5-tpl-'));
    sharedTemplateDbPath = path.join(sharedTemplateDir, 'template.sqlite');
    const rawDb = new Database(sharedTemplateDbPath);
    loadSqliteVec(rawDb);
    rawDb.pragma('foreign_keys = ON');
    runMigrationReplay(rawDb, { drizzleDir: drizzleDir() });
    rawDb.close();
  });

  afterAll(() => {
    if (sharedTemplateDir) {
      fs.rmSync(sharedTemplateDir, { recursive: true, force: true });
    }
  });

  beforeEach(() => {
    disposers.length = 0;
  });

  afterEach(async () => {
    while (disposers.length > 0) {
      const fn = disposers.pop()!;
      await fn().catch(() => undefined);
    }
  });

  it('keeps peer collab default-OFF with zero table access when env is unset, and rejects board IPCs cleanly', async () => {
    const h = createDesktopBoardApiHarness({ envValue: () => undefined });
    disposers.push(() => h.dispose());
    seedTeam(h.rawDb, 'team-off', 'lead-off', [
      { workerId: 'w1', sessionId: 's-w1', label: 'A' },
      { workerId: 'w2', sessionId: 's-w2', label: 'B' },
    ]);

    const view = h.ipc.getSettings();
    assertIpcSchema('maker:orca-peer-collab:get-settings', view);
    expect(view.enabled).toBe(false);
    expect(view.effectiveEnabled).toBe(false);
    expect(view.envMode).toBe('unset');

    const afterEnable = await h.ipc.setSettings({ enabled: true });
    assertIpcSchema('maker:orca-peer-collab:set-settings', afterEnable);
    expect(afterEnable.enabled).toBe(true);
    expect(afterEnable.effectiveEnabled).toBe(false);

    const snap = await h.ipc.getBoardSnapshot({ teamId: 'team-off', callerSessionId: 'lead-off', callerRole: 'lead' });
    assertIpcSchema('maker:orca-peer-collab:get-board-snapshot', snap);
    expect(snap.ok).toBe(false);
    if (!snap.ok) expect(snap.errorCode).toBe('FEATURE_DISABLED');

    const linksRes = await h.ipc.setTeamLinks({
      teamId: 'team-off',
      changes: [{ memberASessionId: 's-w1', memberBSessionId: 's-w2', action: 'connect' }],
    });
    assertIpcSchema('maker:orca-peer-collab:set-team-links', linksRes);
    expect(linksRes.ok).toBe(false);
    expect((h.rawDb.prepare(`SELECT COUNT(*) AS c FROM orca_team_links`).get() as { c: number }).c).toBe(0);
    expect((h.rawDb.prepare(`SELECT COUNT(*) AS c FROM orca_team_messages`).get() as { c: number }).c).toBe(0);
  });

  it('covers snapshot pagination, same-ms writes, late confirmations, invalidated detail protection, queue_changed overlay, P5 hot-reopen, hard-delete board_epoch, backup db_instance_id reset, and owner push gating', async () => {
    const h = createDesktopBoardApiHarness({ accountScopeId: 'owner-a' });
    disposers.push(() => h.dispose());
    seedTeam(h.rawDb, 'team-5', 'lead-5', [
      { workerId: 'w1', sessionId: 's-a', label: 'Alpha' },
      { workerId: 'w2', sessionId: 's-b', label: 'Beta' },
      { workerId: 'w3', sessionId: 's-c', label: 'Gamma' },
    ]);

    const connected = await h.ipc.setTeamLinks({
      teamId: 'team-5',
      actor: 'user',
      changes: [{ memberASessionId: 's-a', memberBSessionId: 's-b', action: 'connect' }],
    }) as OrcaBoardSetTeamLinksResponse;
    assertIpcSchema('maker:orca-peer-collab:set-team-links', connected);
    expect(connected.ok).toBe(true);
    expect(connected.links).toHaveLength(1);

    const leadOverrideBlocked = await h.ipc.setTeamLinks({
      teamId: 'team-5',
      actor: 'lead',
      changes: [{ memberASessionId: 's-a', memberBSessionId: 's-b', action: 'disconnect' }],
    });
    assertIpcSchema('maker:orca-peer-collab:set-team-links', leadOverrideBlocked);
    expect(leadOverrideBlocked.ok).toBe(false);

    h.setClock(1_700_000_500_000);
    h.busySessions.add('s-b');
    const longBody = `LONG_BODY_${'X'.repeat(420)}`;
    const m1 = await h.hub.sendPeerMessage({
      senderSessionId: 's-a',
      recipientSessionId: 's-b',
      requestId: 'r-m1',
      body: longBody,
    });
    expect(m1.ok).toBe(true);
    if (!m1.ok) throw new Error('m1 failed');

    h.setClock(1_700_000_500_001);
    const m2 = await h.hub.sendPeerMessage({
      senderSessionId: 's-a',
      recipientSessionId: 's-b',
      requestId: 'r-m2',
      body: 'SECOND_SAME_MS_WRITE',
    });
    expect(m2.ok).toBe(true);
    if (!m2.ok) throw new Error('m2 failed');

    const snapPage1 = await h.ipc.getBoardSnapshot({
      teamId: 'team-5',
      callerSessionId: 'lead-5',
      callerRole: 'lead',
      limit: 1,
      summaryMaxChars: 80,
      includeLinks: true,
      includeLiveQueue: true,
    }) as OrcaBoardSnapshotResponse;
    assertIpcSchema('maker:orca-peer-collab:get-board-snapshot', snapPage1);
    expect(snapPage1.ok).toBe(true);
    expect(snapPage1.messages).toHaveLength(1);
    expect(snapPage1.hasMore).toBe(true);
    expect(snapPage1.nextBeforeCursor).not.toBeNull();
    expect(snapPage1.liveQueue?.recipientBusyBySession['s-b']).toBe(true);
    expect(snapPage1.liveQueue?.queuedByMessageId[m1.message.id]?.position).toBe(0);
    expect(snapPage1.liveQueue?.queuedByMessageId[m2.message.id]?.position).toBe(1);

    const snapPage2 = await h.ipc.getBoardSnapshot({
      teamId: 'team-5',
      callerSessionId: 'lead-5',
      callerRole: 'lead',
      limit: 10,
      beforeCursor: snapPage1.nextBeforeCursor!,
      summaryMaxChars: 80,
    }) as OrcaBoardSnapshotResponse;
    assertIpcSchema('maker:orca-peer-collab:get-board-snapshot', snapPage2);
    expect(snapPage2.ok).toBe(true);
    expect(snapPage2.messages).toHaveLength(1);
    expect(snapPage2.messages[0]!.id).toBe(m1.message.id);
    expect(snapPage2.messages[0]!.bodyTruncated).toBe(true);
    expect(snapPage2.messages[0]!.summary.length).toBeLessThanOrEqual(80);

    const outsiderSnap = await h.ipc.getBoardSnapshot({
      teamId: 'team-5',
      callerSessionId: 's-c',
      callerRole: 'worker',
    }) as OrcaBoardSnapshotResponse;
    expect(outsiderSnap.ok).toBe(true);
    expect(outsiderSnap.messages).toHaveLength(0);

    const spoofedLead = await h.ipc.getBoardSnapshot({
      teamId: 'team-5',
      callerSessionId: 's-c',
      callerRole: 'lead',
    });
    assertIpcSchema('maker:orca-peer-collab:get-board-snapshot', spoofedLead);
    expect(spoofedLead.ok).toBe(false);
    if (!spoofedLead.ok) expect(spoofedLead.errorCode).toBe('NOT_AUTHORIZED');

    const senderLiveBeforeHold = await h.ipc.getBoardLiveQueue({
      teamId: 'team-5',
      callerSessionId: 's-a',
      callerRole: 'worker',
    }) as OrcaBoardLiveQueueResponse;
    assertIpcSchema('maker:orca-peer-collab:get-board-live-queue', senderLiveBeforeHold);
    expect(senderLiveBeforeHold.ok).toBe(true);
    expect(senderLiveBeforeHold.liveQueue.queuedByMessageId[m1.message.id]?.editable).toBe(true);
    expect(senderLiveBeforeHold.liveQueue.queuedByMessageId[m1.message.id]?.cancellable).toBe(true);
    expect(senderLiveBeforeHold.liveQueue.queuedByMessageId[m1.message.id]?.mergeable).toBe(true);
    expect(snapPage1.liveQueue?.queuedByMessageId[m1.message.id]?.editable).toBe(false);

    const detailLead = await h.ipc.getMessageDetail({
      teamId: 'team-5',
      messageId: m1.message.id,
      callerSessionId: 'lead-5',
      callerRole: 'lead',
    }) as OrcaBoardMessageDetailResponse;
    assertIpcSchema('maker:orca-peer-collab:get-message-detail', detailLead);
    expect(detailLead.ok).toBe(true);
    expect(detailLead.message.body).toBe(longBody);

    const detailOutsider = await h.ipc.getMessageDetail({
      teamId: 'team-5',
      messageId: m1.message.id,
      callerSessionId: 's-c',
      callerRole: 'worker',
    });
    assertIpcSchema('maker:orca-peer-collab:get-message-detail', detailOutsider);
    expect(detailOutsider.ok).toBe(false);

    let clientState = applyBoardSnapshot(
      createEmptyOrcaBoardState({ accountScopeId: 'owner-a', teamId: 'team-5', callerSessionId: 'lead-5', callerRole: 'lead' }),
      snapPage1,
    );
    clientState = applyBoardSnapshot(clientState, snapPage2, { appendPage: true });
    const seqBeforeSameMsEdit = clientState.cursor!.afterSeq;

    const editedSameMs = await h.hub.editPeerQueuedMessage({
      callerSessionId: 's-a',
      targetSessionId: 's-b',
      messageId: m2.message.id,
      expectedRevision: 1,
      body: 'EDITED_AT_EXACT_SAME_MILLISECOND',
    });
    expect(editedSameMs.ok).toBe(true);

    const deltaSameMs = await h.ipc.syncBoardDelta({
      teamId: 'team-5',
      callerSessionId: 'lead-5',
      callerRole: 'lead',
      afterSeq: seqBeforeSameMsEdit,
      accountScopeId: clientState.cursor!.accountScopeId,
      hostInstanceId: clientState.cursor!.hostInstanceId,
      dbInstanceId: clientState.cursor!.dbInstanceId,
      syncEpoch: clientState.cursor!.syncEpoch,
      teamCreatedAt: clientState.cursor!.teamCreatedAt,
      boardEpoch: clientState.cursor!.boardEpoch,
    }) as OrcaBoardDeltaResponse;
    assertIpcSchema('maker:orca-peer-collab:sync-board-delta', deltaSameMs);
    expect(deltaSameMs.ok).toBe(true);
    expect(deltaSameMs.resetRequired).toBe(false);
    expect(deltaSameMs.changes.some((c) => c.id === m2.message.id && c.summary.includes('EDITED_AT_EXACT_SAME_MILLISECOND'))).toBe(true);
    clientState = applyBoardDelta(clientState, deltaSameMs);

    const seqBeforeQueueOnlyMove = clientState.cursor!.afterSeq;
    const queueEventsBefore = h.boardEvents.filter((e) => e.kind === 'queue_changed').length;
    h.coordinator.hold('s-b', m1.message.id);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const queueEventsAfter = h.boardEvents.filter((e) => e.kind === 'queue_changed');
    expect(queueEventsAfter.length).toBeGreaterThan(queueEventsBefore);
    expect(decideBoardEventAction(clientState, queueEventsAfter.at(-1)!)).toBe('refresh_live_queue');
    const liveQueueRes = await h.ipc.getBoardLiveQueue({
      teamId: 'team-5',
      callerSessionId: 's-a',
      callerRole: 'worker',
    }) as OrcaBoardLiveQueueResponse;
    assertIpcSchema('maker:orca-peer-collab:get-board-live-queue', liveQueueRes);
    expect(liveQueueRes.ok).toBe(true);
    expect(liveQueueRes.liveQueue.queuedByMessageId[m1.message.id]?.editable).toBe(false);
    expect(liveQueueRes.liveQueue.queuedByMessageId[m1.message.id]?.cancellable).toBe(false);
    expect(liveQueueRes.liveQueue.queuedByMessageId[m1.message.id]?.mergeable).toBe(false);
    const leadLiveQueueRes = await h.ipc.getBoardLiveQueue({
      teamId: 'team-5',
      callerSessionId: 'lead-5',
      callerRole: 'lead',
    }) as OrcaBoardLiveQueueResponse;
    expect(leadLiveQueueRes.ok).toBe(true);
    clientState = applyBoardLiveQueueOverlay(clientState, leadLiveQueueRes.liveQueue);

    const outsiderDelta = await h.ipc.syncBoardDelta({
      teamId: 'team-5',
      callerSessionId: 's-c',
      callerRole: 'worker',
      afterSeq: 0,
      accountScopeId: outsiderSnap.cursor.accountScopeId,
      hostInstanceId: outsiderSnap.cursor.hostInstanceId,
      dbInstanceId: outsiderSnap.cursor.dbInstanceId,
      syncEpoch: outsiderSnap.cursor.syncEpoch,
      teamCreatedAt: outsiderSnap.cursor.teamCreatedAt,
      boardEpoch: outsiderSnap.cursor.boardEpoch,
    }) as OrcaBoardDeltaResponse;
    assertIpcSchema('maker:orca-peer-collab:sync-board-delta', outsiderDelta);
    expect(outsiderDelta.ok).toBe(true);
    expect(outsiderDelta.resetRequired).toBe(false);
    expect(outsiderDelta.changes).toHaveLength(0);
    expect(outsiderDelta.hasMore).toBe(false);
    expect(outsiderDelta.cursor.afterSeq).toBe(clientState.cursor!.afterSeq);

    const multiPageDelta1 = await h.ipc.syncBoardDelta({
      teamId: 'team-5',
      callerSessionId: 'lead-5',
      callerRole: 'lead',
      afterSeq: 0,
      limit: 1,
      accountScopeId: clientState.cursor!.accountScopeId,
      hostInstanceId: clientState.cursor!.hostInstanceId,
      dbInstanceId: clientState.cursor!.dbInstanceId,
      syncEpoch: clientState.cursor!.syncEpoch,
      teamCreatedAt: clientState.cursor!.teamCreatedAt,
      boardEpoch: clientState.cursor!.boardEpoch,
    }) as OrcaBoardDeltaResponse;
    expect(multiPageDelta1.ok).toBe(true);
    expect(multiPageDelta1.hasMore).toBe(true);
    expect(multiPageDelta1.changes).toHaveLength(1);
    expect(multiPageDelta1.cursor.afterSeq).toBe(multiPageDelta1.changes[0]!.changeSeq);
    const multiPageDelta2 = await h.ipc.syncBoardDelta({
      teamId: 'team-5',
      callerSessionId: 'lead-5',
      callerRole: 'lead',
      afterSeq: multiPageDelta1.cursor.afterSeq,
      limit: 10,
      accountScopeId: clientState.cursor!.accountScopeId,
      hostInstanceId: clientState.cursor!.hostInstanceId,
      dbInstanceId: clientState.cursor!.dbInstanceId,
      syncEpoch: clientState.cursor!.syncEpoch,
      teamCreatedAt: clientState.cursor!.teamCreatedAt,
      boardEpoch: clientState.cursor!.boardEpoch,
    }) as OrcaBoardDeltaResponse;
    expect(multiPageDelta2.ok).toBe(true);
    expect(multiPageDelta2.hasMore).toBe(false);
    expect(multiPageDelta2.changes.map((c) => c.id)).toContain(m2.message.id);

    const outOfRangeDelta = await h.ipc.syncBoardDelta({
      teamId: 'team-5',
      callerSessionId: 'lead-5',
      callerRole: 'lead',
      afterSeq: clientState.cursor!.afterSeq + 99,
      accountScopeId: clientState.cursor!.accountScopeId,
      hostInstanceId: clientState.cursor!.hostInstanceId,
      dbInstanceId: clientState.cursor!.dbInstanceId,
      syncEpoch: clientState.cursor!.syncEpoch,
      teamCreatedAt: clientState.cursor!.teamCreatedAt,
      boardEpoch: clientState.cursor!.boardEpoch,
    }) as OrcaBoardDeltaResponse;
    expect(outOfRangeDelta.ok).toBe(true);
    expect(outOfRangeDelta.resetRequired).toBe(true);
    expect(outOfRangeDelta.resetReason).toBe('cursor_out_of_range');

    const recreatedTeamDelta = await h.ipc.syncBoardDelta({
      teamId: 'team-5',
      callerSessionId: 'lead-5',
      callerRole: 'lead',
      afterSeq: clientState.cursor!.afterSeq,
      accountScopeId: clientState.cursor!.accountScopeId,
      hostInstanceId: clientState.cursor!.hostInstanceId,
      dbInstanceId: clientState.cursor!.dbInstanceId,
      syncEpoch: clientState.cursor!.syncEpoch,
      teamCreatedAt: clientState.cursor!.teamCreatedAt - 1,
      boardEpoch: clientState.cursor!.boardEpoch,
    }) as OrcaBoardDeltaResponse;
    expect(recreatedTeamDelta.ok).toBe(true);
    expect(recreatedTeamDelta.resetRequired).toBe(true);
    expect(recreatedTeamDelta.resetReason).toBe('team_recreated');
    const deltaAfterQueueOnly = await h.ipc.syncBoardDelta({
      teamId: 'team-5',
      callerSessionId: 'lead-5',
      callerRole: 'lead',
      afterSeq: seqBeforeQueueOnlyMove,
      accountScopeId: clientState.cursor!.accountScopeId,
      hostInstanceId: clientState.cursor!.hostInstanceId,
      dbInstanceId: clientState.cursor!.dbInstanceId,
      syncEpoch: clientState.cursor!.syncEpoch,
      teamCreatedAt: clientState.cursor!.teamCreatedAt,
      boardEpoch: clientState.cursor!.boardEpoch,
    }) as OrcaBoardDeltaResponse;
    expect(deltaAfterQueueOnly.ok).toBe(true);
    expect(deltaAfterQueueOnly.changes).toHaveLength(0);
    h.coordinator.releaseHold('s-b', m1.message.id);

    h.setClock(1_700_000_400_000);
    const cancelRes = await h.hub.cancelPeerQueuedMessage({
      callerSessionId: 's-a',
      targetSessionId: 's-b',
      messageId: m2.message.id,
    });
    expect(cancelRes.ok).toBe(true);

    const deltaBackdated = await h.ipc.syncBoardDelta({
      teamId: 'team-5',
      callerSessionId: 'lead-5',
      callerRole: 'lead',
      afterSeq: clientState.cursor!.afterSeq,
      accountScopeId: clientState.cursor!.accountScopeId,
      hostInstanceId: clientState.cursor!.hostInstanceId,
      dbInstanceId: clientState.cursor!.dbInstanceId,
      syncEpoch: clientState.cursor!.syncEpoch,
      teamCreatedAt: clientState.cursor!.teamCreatedAt,
      boardEpoch: clientState.cursor!.boardEpoch,
    }) as OrcaBoardDeltaResponse;
    expect(deltaBackdated.ok).toBe(true);
    expect(deltaBackdated.changes.find((c) => c.id === m2.message.id)?.deliveryStatus).toBe('cancelled');
    expect(deltaBackdated.changes.find((c) => c.id === m2.message.id)?.summary).toBe('');
    clientState = applyBoardDelta(clientState, deltaBackdated);

    const cancelledDetail = await h.ipc.getMessageDetail({
      teamId: 'team-5',
      messageId: m2.message.id,
      callerSessionId: 'lead-5',
      callerRole: 'lead',
    }) as OrcaBoardMessageDetailResponse;
    expect(cancelledDetail.ok).toBe(true);
    expect(cancelledDetail.message.body).toBe('');

    const reviewsRes = await h.ipc.listPendingReviews({
      teamId: 'team-5',
      callerSessionId: 'lead-5',
      callerRole: 'lead',
    }) as OrcaBoardPendingReviewsResponse;
    assertIpcSchema('maker:orca-peer-collab:list-pending-reviews', reviewsRes);
    expect(reviewsRes.ok).toBe(true);

    const cursorBeforeHotToggle = clientState.cursor!;
    const offView = await h.ipc.setSettings({ enabled: false }) as OrcaPeerCollabSettingsView;
    expect(offView.effectiveEnabled).toBe(false);
    const onView = await h.ipc.setSettings({ enabled: true }) as OrcaPeerCollabSettingsView;
    expect(onView.effectiveEnabled).toBe(true);

    const deltaAfterHotReopen = await h.ipc.syncBoardDelta({
      teamId: 'team-5',
      callerSessionId: 'lead-5',
      callerRole: 'lead',
      afterSeq: cursorBeforeHotToggle.afterSeq,
      accountScopeId: cursorBeforeHotToggle.accountScopeId,
      hostInstanceId: cursorBeforeHotToggle.hostInstanceId,
      dbInstanceId: cursorBeforeHotToggle.dbInstanceId,
      syncEpoch: cursorBeforeHotToggle.syncEpoch,
      teamCreatedAt: cursorBeforeHotToggle.teamCreatedAt,
      boardEpoch: cursorBeforeHotToggle.boardEpoch,
    }) as OrcaBoardDeltaResponse;
    expect(deltaAfterHotReopen.ok).toBe(true);
    expect(deltaAfterHotReopen.resetRequired).toBe(true);
    expect(deltaAfterHotReopen.resetReason).toBe('sync_epoch_changed');

    const freshSnap = await h.ipc.getBoardSnapshot({
      teamId: 'team-5',
      callerSessionId: 'lead-5',
      callerRole: 'lead',
    }) as OrcaBoardSnapshotResponse;
    expect(freshSnap.ok).toBe(true);
    const cursorBeforeDelete = freshSnap.cursor;

    const backupDbPath = path.join(h.tempDir, 'backup.sqlite');
    h.rawDb.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    fs.copyFileSync(h.dbPath, backupDbPath);

    const liveBranchMsg = await h.hub.sendPeerMessage({
      senderSessionId: 's-a',
      recipientSessionId: 's-b',
      requestId: 'r-live-branch',
      body: 'LIVE_BRANCH_SAME_SEQ_BODY',
    });
    expect(liveBranchMsg.ok).toBe(true);
    const snapBeforeRewriteCheck = await h.ipc.getBoardSnapshot({
      teamId: 'team-5',
      callerSessionId: 'lead-5',
      callerRole: 'lead',
    }) as OrcaBoardSnapshotResponse;
    expect(snapBeforeRewriteCheck.ok).toBe(true);
    const cursorBeforeBackupRewrite = snapBeforeRewriteCheck.cursor;

    const wrongScopeDelta = await h.ipc.syncBoardDelta({
      teamId: 'team-5',
      callerSessionId: 'lead-5',
      callerRole: 'lead',
      afterSeq: cursorBeforeBackupRewrite.afterSeq,
      accountScopeId: 'owner-other',
      hostInstanceId: cursorBeforeBackupRewrite.hostInstanceId,
      dbInstanceId: cursorBeforeBackupRewrite.dbInstanceId,
      syncEpoch: cursorBeforeBackupRewrite.syncEpoch,
      teamCreatedAt: cursorBeforeBackupRewrite.teamCreatedAt,
      boardEpoch: cursorBeforeBackupRewrite.boardEpoch,
    }) as OrcaBoardDeltaResponse;
    expect(wrongScopeDelta.ok).toBe(true);
    expect(wrongScopeDelta.resetRequired).toBe(true);
    expect(wrongScopeDelta.resetReason).toBe('account_scope_changed');

    h.rawDb.prepare(`DELETE FROM orca_team_messages WHERE id = ?`).run(m2.message.id);
    const deltaAfterHardDelete = await h.ipc.syncBoardDelta({
      teamId: 'team-5',
      callerSessionId: 'lead-5',
      callerRole: 'lead',
      afterSeq: cursorBeforeDelete.afterSeq,
      accountScopeId: cursorBeforeDelete.accountScopeId,
      hostInstanceId: cursorBeforeDelete.hostInstanceId,
      dbInstanceId: cursorBeforeDelete.dbInstanceId,
      syncEpoch: cursorBeforeDelete.syncEpoch,
      teamCreatedAt: cursorBeforeDelete.teamCreatedAt,
      boardEpoch: cursorBeforeDelete.boardEpoch,
    }) as OrcaBoardDeltaResponse;
    expect(deltaAfterHardDelete.ok).toBe(true);
    expect(deltaAfterHardDelete.resetRequired).toBe(true);
    expect(deltaAfterHardDelete.resetReason).toBe('board_epoch_changed');

    const sentPush: unknown[][] = [];
    const mockWin = { webContents: { send: (...args: unknown[]) => sentPush.push(args) } };
    const deliveredSameOwner = deliverHostPluginPush({
      channel: ORCA_PEER_BOARD_CHANGED,
      payload: h.boardEvents.at(-1),
      ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
      windows: [mockWin],
      isTrusted: () => true,
      activeOwner: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
      boundaryPending: false,
    });
    expect(deliveredSameOwner).toBe(1);
    const deliveredStaleOwner = deliverHostPluginPush({
      channel: ORCA_PEER_BOARD_CHANGED,
      payload: h.boardEvents.at(-1),
      ownerStamp: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
      windows: [mockWin],
      isTrusted: () => true,
      activeOwner: { dataOwnerId: 'owner-b', ownerGeneration: 2 },
      boundaryPending: false,
    });
    expect(deliveredStaleOwner).toBe(0);

    await h.dispose(true);

    const hRestored = createDesktopBoardApiHarness({
      dbPath: backupDbPath,
      settingsDir: h.settingsDir,
      accountScopeId: 'owner-a',
    });
    disposers.push(() => hRestored.dispose(true));
    hRestored.busySessions.add('s-b');
    const divergedMsg = await hRestored.hub.sendPeerMessage({
      senderSessionId: 's-a',
      recipientSessionId: 's-b',
      requestId: 'r-diverged-branch',
      body: 'RESTORED_DIVERGED_SAME_SEQ_BODY',
    });
    expect(divergedMsg.ok).toBe(true);
    const restoredTeamMeta = hRestored.rawDb
      .prepare(`SELECT board_change_seq, board_epoch FROM orca_teams WHERE id = 'team-5'`)
      .get() as { board_change_seq: number; board_epoch: number };
    expect(restoredTeamMeta.board_change_seq).toBe(cursorBeforeBackupRewrite.afterSeq);
    expect(restoredTeamMeta.board_epoch).toBe(cursorBeforeBackupRewrite.boardEpoch);

    const deltaAfterBackupRestore = await hRestored.ipc.syncBoardDelta({
      teamId: 'team-5',
      callerSessionId: 'lead-5',
      callerRole: 'lead',
      afterSeq: cursorBeforeBackupRewrite.afterSeq,
      accountScopeId: cursorBeforeBackupRewrite.accountScopeId,
      hostInstanceId: hRestored.hub.getBoardIdentity().hostInstanceId,
      dbInstanceId: cursorBeforeBackupRewrite.dbInstanceId,
      syncEpoch: hRestored.hub.getBoardIdentity().syncEpoch,
      teamCreatedAt: cursorBeforeBackupRewrite.teamCreatedAt,
      boardEpoch: cursorBeforeBackupRewrite.boardEpoch,
    }) as OrcaBoardDeltaResponse;
    expect(deltaAfterBackupRestore.ok).toBe(true);
    expect(deltaAfterBackupRestore.resetRequired).toBe(true);
    expect(deltaAfterBackupRestore.resetReason).toBe('db_instance_changed');
    const reloadedSnap = await hRestored.ipc.getBoardSnapshot({
      teamId: 'team-5',
      callerSessionId: 'lead-5',
      callerRole: 'lead',
    }) as OrcaBoardSnapshotResponse;
    expect(reloadedSnap.ok).toBe(true);
    expect(reloadedSnap.messages.some((m) => m.summary.includes('RESTORED_DIVERGED_SAME_SEQ_BODY'))).toBe(true);
    expect(reloadedSnap.messages.some((m) => m.summary.includes('LIVE_BRANCH_SAME_SEQ_BODY'))).toBe(false);

    const settledPeerMsg = await hRestored.hub.sendPeerMessage({
      senderSessionId: 's-a',
      recipientSessionId: 's-b',
      requestId: 'r-settlement-epoch-check',
      assignmentId: 'asgn-board-epoch-check',
      body: 'SETTLEMENT_EPOCH_CHECK_BODY',
    });
    expect(settledPeerMsg.ok).toBe(true);
    const snapBeforeSettlement = await hRestored.ipc.getBoardSnapshot({
      teamId: 'team-5',
      callerSessionId: 'lead-5',
      callerRole: 'lead',
    }) as OrcaBoardSnapshotResponse;
    expect(snapBeforeSettlement.ok).toBe(true);
    const persistedSettlement = await hRestored.hub.recordLeadAssignmentSettlement?.({
      sessionId: 's-a',
      assignmentId: 'asgn-board-epoch-check',
      settlement: 'settled',
    });
    expect(persistedSettlement).toBe('settled');
    const storedSettlements = await hRestored.store.getLeadAssignmentSettlements?.({
      teamId: 'team-5',
      senderSessionId: 's-a',
      assignmentIds: ['asgn-board-epoch-check'],
    });
    expect(storedSettlements).toEqual({ 'asgn-board-epoch-check': 'settled' });
    const teamMetaAfterSettlement = hRestored.rawDb
      .prepare(`SELECT board_change_seq, board_epoch FROM orca_teams WHERE id = 'team-5'`)
      .get() as { board_change_seq: number; board_epoch: number };
    expect(teamMetaAfterSettlement.board_epoch).toBe(snapBeforeSettlement.cursor.boardEpoch);
    expect(teamMetaAfterSettlement.board_change_seq).toBeGreaterThan(snapBeforeSettlement.cursor.afterSeq);
    const deltaAfterSettlement = await hRestored.ipc.syncBoardDelta({
      teamId: 'team-5',
      callerSessionId: 'lead-5',
      callerRole: 'lead',
      afterSeq: snapBeforeSettlement.cursor.afterSeq,
      accountScopeId: snapBeforeSettlement.cursor.accountScopeId,
      hostInstanceId: snapBeforeSettlement.cursor.hostInstanceId,
      dbInstanceId: snapBeforeSettlement.cursor.dbInstanceId,
      syncEpoch: snapBeforeSettlement.cursor.syncEpoch,
      teamCreatedAt: snapBeforeSettlement.cursor.teamCreatedAt,
      boardEpoch: snapBeforeSettlement.cursor.boardEpoch,
    }) as OrcaBoardDeltaResponse;
    expect(deltaAfterSettlement.ok).toBe(true);
    expect(deltaAfterSettlement.resetRequired).toBe(false);

    const registeredChannels: string[] = [];
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    registerOrcaPeerCollabIpc(
      {
        handle: (channel: string, listener: (...args: unknown[]) => unknown) => {
          registeredChannels.push(channel);
          handlers.set(channel, listener);
        },
      } as never,
      {
        getHub: () => hRestored.hub,
        getSettingsService: () => hRestored.settingsService,
      },
    );
    expect(registeredChannels.sort()).toEqual([
      'maker:orca-peer-collab:get-board-live-queue',
      'maker:orca-peer-collab:get-board-snapshot',
      'maker:orca-peer-collab:get-message-detail',
      'maker:orca-peer-collab:get-settings',
      'maker:orca-peer-collab:list-pending-reviews',
      'maker:orca-peer-collab:set-settings',
      'maker:orca-peer-collab:set-team-links',
      'maker:orca-peer-collab:sync-board-delta',
    ]);
    expect(() =>
      handlers.get('maker:orca-peer-collab:get-settings')!({ sender: null, senderFrame: null }),
    ).toThrow();
  });

  it('prevents history pagination watermark skip, disabled/reset stale refill, and same-ms out-of-order liveQueue regression through Desktop IPC', async () => {
    const h = createDesktopBoardApiHarness({ accountScopeId: 'owner-race' });
    disposers.push(() => h.dispose());
    seedTeam(h.rawDb, 'team-race', 'lead-race', [
      { workerId: 'w1', sessionId: 'sr-a', label: 'A' },
      { workerId: 'w2', sessionId: 'sr-b', label: 'B' },
    ]);
    await h.ipc.setTeamLinks({
      teamId: 'team-race',
      actor: 'user',
      changes: [{ memberASessionId: 'sr-a', memberBSessionId: 'sr-b', action: 'connect' }],
    });
    h.busySessions.add('sr-b');
    h.setClock(1_700_000_600_000);
    const older = await h.hub.sendPeerMessage({
      senderSessionId: 'sr-a',
      recipientSessionId: 'sr-b',
      requestId: 'race-m1',
      body: 'OLDER_PAGE_MSG',
    });
    expect(older.ok).toBe(true);
    h.setClock(1_700_000_600_001);
    const newer = await h.hub.sendPeerMessage({
      senderSessionId: 'sr-a',
      recipientSessionId: 'sr-b',
      requestId: 'race-m2',
      body: 'NEWER_PAGE_MSG_TO_CANCEL',
    });
    expect(newer.ok).toBe(true);
    if (!older.ok || !newer.ok) throw new Error('seed failed');

    const p1 = await h.ipc.getBoardSnapshot({
      teamId: 'team-race',
      callerSessionId: 'lead-race',
      callerRole: 'lead',
      limit: 1,
      includeLinks: true,
      includeLiveQueue: true,
    }) as OrcaBoardSnapshotResponse;
    expect(p1.ok).toBe(true);
    const scope = { accountScopeId: 'owner-race', teamId: 'team-race', callerSessionId: 'lead-race', callerRole: 'lead' as const };
    const parentState = applyBoardSnapshot(createEmptyOrcaBoardState(scope), p1);

    const cancelNewer = await h.hub.cancelPeerQueuedMessage({
      callerSessionId: 'sr-a',
      targetSessionId: 'sr-b',
      messageId: newer.message.id,
    });
    expect(cancelNewer.ok).toBe(true);

    const p2 = await h.ipc.getBoardSnapshot({
      teamId: 'team-race',
      callerSessionId: 'lead-race',
      callerRole: 'lead',
      limit: 1,
      beforeCursor: parentState.nextBeforeCursor!,
    }) as OrcaBoardSnapshotResponse;
    expect(p2.ok).toBe(true);
    expect(p2.cursor.afterSeq).toBeGreaterThan(p1.cursor.afterSeq);
    const afterPage2 = applyBoardSnapshot(parentState, p2, { appendPage: true });
    expect(afterPage2.cursor?.afterSeq).toBe(p1.cursor.afterSeq);
    expect(afterPage2.hasMoreDelta).toBe(true);
    const catchupDelta = await h.ipc.syncBoardDelta({
      teamId: 'team-race',
      callerSessionId: 'lead-race',
      callerRole: 'lead',
      afterSeq: afterPage2.cursor!.afterSeq,
      accountScopeId: afterPage2.cursor!.accountScopeId,
      hostInstanceId: afterPage2.cursor!.hostInstanceId,
      dbInstanceId: afterPage2.cursor!.dbInstanceId,
      syncEpoch: afterPage2.cursor!.syncEpoch,
      teamCreatedAt: afterPage2.cursor!.teamCreatedAt,
      boardEpoch: afterPage2.cursor!.boardEpoch,
    }) as OrcaBoardDeltaResponse;
    const synced = applyBoardDelta(afterPage2, catchupDelta);
    expect(synced.messagesById[newer.message.id]?.deliveryStatus).toBe('cancelled');
    expect(synced.messagesById[newer.message.id]?.summary).toBe('');

    const inflight = beginBoardSnapshotLoad(createEmptyOrcaBoardState(scope));
    const disabled = clearBoardStateForFailure(inflight.state, 'FEATURE_DISABLED');
    const staleLoad = applyBoardSnapshot(disabled, p1, { loadToken: inflight.loadToken });
    expect(staleLoad.orderedMessageIds).toEqual([]);
    expect(staleLoad.needsFullReset).toBe(true);
    expect(staleLoad.resetReason).toBe('feature_disabled');

    const wScope = { accountScopeId: 'owner-race', teamId: 'team-race', callerSessionId: 'sr-a', callerRole: 'worker' as const };
    const wSnap = await h.ipc.getBoardSnapshot({
      teamId: 'team-race',
      callerSessionId: 'sr-a',
      callerRole: 'worker',
      limit: 10,
      includeLiveQueue: true,
    }) as OrcaBoardSnapshotResponse;
    const wState = applyBoardSnapshot(createEmptyOrcaBoardState(wScope), wSnap);
    h.setClock(1_700_000_600_500);
    const earlierLq = await h.ipc.getBoardLiveQueue({
      teamId: 'team-race',
      callerSessionId: 'sr-a',
      callerRole: 'worker',
    }) as OrcaBoardLiveQueueResponse;
    h.coordinator.hold('sr-b', older.message.id);
    const newerLq = await h.ipc.getBoardLiveQueue({
      teamId: 'team-race',
      callerSessionId: 'sr-a',
      callerRole: 'worker',
    }) as OrcaBoardLiveQueueResponse;
    expect(earlierLq.liveQueue.updatedAt).toBe(newerLq.liveQueue.updatedAt);
    expect(newerLq.liveQueue.liveQueueSeq).toBeGreaterThan(earlierLq.liveQueue.liveQueueSeq);
    expect(earlierLq.liveQueue.queuedByMessageId[older.message.id]?.editable).toBe(true);
    expect(newerLq.liveQueue.queuedByMessageId[older.message.id]?.editable).toBe(false);

    const outOfOrder = applyBoardLiveQueueOverlay(applyBoardLiveQueueOverlay(wState, newerLq.liveQueue), earlierLq.liveQueue);
    expect(outOfOrder.liveQueue?.queuedByMessageId[older.message.id]?.editable).toBe(false);
    const snapRace = beginBoardSnapshotLoad(wState);
    const raced = applyBoardSnapshot(
      applyBoardLiveQueueOverlay(snapRace.state, newerLq.liveQueue),
      wSnap,
      { loadToken: snapRace.loadToken },
    );
    expect(raced.liveQueue?.queuedByMessageId[older.message.id]?.editable).toBe(false);
    expect(applyBoardLiveQueueOverlay(clearBoardStateForFailure(wState, 'FEATURE_DISABLED'), newerLq.liveQueue).liveQueue).toBeNull();

    const positiveReload = beginBoardSnapshotLoad(disabled);
    const freshAfterReload = await h.ipc.getBoardSnapshot({
      teamId: 'team-race',
      callerSessionId: 'lead-race',
      callerRole: 'lead',
      limit: 10,
    }) as OrcaBoardSnapshotResponse;
    const restored = applyBoardSnapshot(positiveReload.state, freshAfterReload, { loadToken: positiveReload.loadToken });
    expect(restored.needsFullReset).toBe(false);
    expect(restored.orderedMessageIds).toHaveLength(2);
  });

  it('pushes true highest change_seq on multi-row transactions and resets on channelKind scope mismatch', async () => {
    const h = createDesktopBoardApiHarness({ accountScopeId: 'owner-seq' });
    disposers.push(() => h.dispose());
    seedTeam(h.rawDb, 'team-seq', 'lead-seq', [
      { workerId: 'ws1', sessionId: 'ss-a', label: 'A' },
      { workerId: 'ws2', sessionId: 'ss-b', label: 'B' },
    ]);
    await h.ipc.setTeamLinks({
      teamId: 'team-seq',
      actor: 'user',
      changes: [{ memberASessionId: 'ss-a', memberBSessionId: 'ss-b', action: 'connect' }],
    });
    h.busySessions.add('ss-b');

    const m1 = await h.hub.sendPeerMessage({
      senderSessionId: 'ss-a',
      recipientSessionId: 'ss-b',
      requestId: 'seq-m1',
      body: 'FIRST_M1',
    });
    const m2 = await h.hub.sendPeerMessage({
      senderSessionId: 'ss-a',
      recipientSessionId: 'ss-b',
      requestId: 'seq-m2',
      body: 'SECOND_M2',
    });
    const m3 = await h.hub.sendPeerMessage({
      senderSessionId: 'ss-a',
      recipientSessionId: 'ss-b',
      requestId: 'seq-m3',
      body: 'THIRD_M3',
    });
    expect(m1.ok && m2.ok && m3.ok).toBe(true);
    if (!m1.ok || !m2.ok || !m3.ok) throw new Error('send failed');

    const maxDbSeq = () =>
      (h.rawDb.prepare('SELECT MAX(change_seq) AS m FROM orca_team_messages WHERE team_id = ?').get('team-seq') as { m: number }).m;
    const lastPushSeq = () =>
      [...h.boardEvents].reverse().find((ev) => ev.kind === 'message_changed' && ev.teamId === 'team-seq')?.latestSeq ?? 0;

    const merged23 = await h.hub.mergePeerQueuedMessages({
      callerSessionId: 'ss-a',
      targetSessionId: 'ss-b',
      messageIds: [m2.message.id, m3.message.id],
      mergedBody: 'MERGED_23',
    });
    expect(merged23.ok).toBe(true);
    expect(lastPushSeq()).toBe(maxDbSeq());

    const merged123 = await h.hub.mergePeerQueuedMessages({
      callerSessionId: 'ss-a',
      targetSessionId: 'ss-b',
      messageIds: [m1.message.id, m2.message.id],
      mergedBody: 'MERGED_123',
    });
    expect(merged123.ok).toBe(true);
    expect(lastPushSeq()).toBe(maxDbSeq());

    await h.finishTurn('ss-b');
    await awaitAgentInputQueueSnapshotPersistence('ss-b');
    expect(lastPushSeq()).toBe(maxDbSeq());

    h.busySessions.add('ss-b');
    const m4 = await h.hub.sendPeerMessage({
      senderSessionId: 'ss-a',
      recipientSessionId: 'ss-b',
      requestId: 'seq-m4',
      body: 'FOURTH_TO_VOID',
    });
    expect(m4.ok).toBe(true);
    if (!m4.ok) throw new Error('m4 failed');

    await h.ipc.setTeamLinks({
      teamId: 'team-seq',
      actor: 'user',
      changes: [{ memberASessionId: 'ss-a', memberBSessionId: 'ss-b', action: 'disconnect' }],
    });
    expect(lastPushSeq()).toBe(maxDbSeq());

    const peerSnap = await h.ipc.getBoardSnapshot({
      teamId: 'team-seq',
      callerSessionId: 'lead-seq',
      callerRole: 'lead',
      channelKind: 'peer',
      limit: 10,
    }) as OrcaBoardSnapshotResponse;
    assertIpcSchema('maker:orca-peer-collab:get-board-snapshot', peerSnap);
    expect(peerSnap.cursor.channelKind).toBe('peer');

    const matchingDelta = await h.ipc.syncBoardDelta({
      teamId: 'team-seq',
      callerSessionId: 'lead-seq',
      callerRole: 'lead',
      afterSeq: peerSnap.cursor.afterSeq,
      accountScopeId: peerSnap.cursor.accountScopeId,
      hostInstanceId: peerSnap.cursor.hostInstanceId,
      dbInstanceId: peerSnap.cursor.dbInstanceId,
      syncEpoch: peerSnap.cursor.syncEpoch,
      teamCreatedAt: peerSnap.cursor.teamCreatedAt,
      boardEpoch: peerSnap.cursor.boardEpoch,
      channelKind: 'peer',
      cursorChannelKind: peerSnap.cursor.channelKind,
    }) as OrcaBoardDeltaResponse;
    assertIpcSchema('maker:orca-peer-collab:sync-board-delta', matchingDelta);
    expect(matchingDelta.resetRequired).toBe(false);
    expect(matchingDelta.cursor.channelKind).toBe('peer');

    const mismatchAllDelta = await h.ipc.syncBoardDelta({
      teamId: 'team-seq',
      callerSessionId: 'lead-seq',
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
    }) as OrcaBoardDeltaResponse;
    assertIpcSchema('maker:orca-peer-collab:sync-board-delta', mismatchAllDelta);
    expect(mismatchAllDelta.resetRequired).toBe(true);
    expect(mismatchAllDelta.resetReason).toBe('channel_scope_changed');

    const mismatchReportDelta = await h.ipc.syncBoardDelta({
      teamId: 'team-seq',
      callerSessionId: 'lead-seq',
      callerRole: 'lead',
      afterSeq: peerSnap.cursor.afterSeq,
      accountScopeId: peerSnap.cursor.accountScopeId,
      hostInstanceId: peerSnap.cursor.hostInstanceId,
      dbInstanceId: peerSnap.cursor.dbInstanceId,
      syncEpoch: peerSnap.cursor.syncEpoch,
      teamCreatedAt: peerSnap.cursor.teamCreatedAt,
      boardEpoch: peerSnap.cursor.boardEpoch,
      channelKind: 'lead_report',
      cursorChannelKind: peerSnap.cursor.channelKind,
    }) as OrcaBoardDeltaResponse;
    expect(mismatchReportDelta.resetRequired).toBe(true);
    expect(mismatchReportDelta.resetReason).toBe('channel_scope_changed');
  });

  it('short-circuits env gate before reading settings, keeps ordinary queues working on EACCES, and throws strictly on write failure', async () => {
    for (const envModeVal of [undefined, '0'] as const) {
      const h = createDesktopBoardApiHarness({ accountScopeId: 'owner-gate', envValue: () => envModeVal });
      disposers.push(() => h.dispose());
      seedTeam(h.rawDb, 'team-gate', 'lead-gate', [
        { workerId: 'wg1', sessionId: 'sg-a', label: 'A' },
      ]);
      const settingsFile = path.join(h.settingsDir, 'orca-peer-collab-settings.json');
      fs.writeFileSync(settingsFile, JSON.stringify({ enabled: true, updatedAt: 1, disableEpoch: 0 }));

      const readSpy = vi.spyOn(fs, 'readFileSync');
      try {
        h.busySessions.add('lead-gate');
        for (let i = 0; i < 20; i++) {
          h.coordinator.enqueue('lead-gate', {
            clientId: `ordinary-off-${i}`,
            text: `ordinary-${i}`,
            persistedContent: `ordinary-${i}`,
            model: 'claude-sonnet-4-6',
            effort: 'medium',
            permissionMode: 'default',
            workingDir: '/tmp/orca-pr5',
            chatMessage: { clientId: `ordinary-off-${i}`, role: 'user', content: `ordinary-${i}` },
            createOpts: { agentKind: 'claude-code', workingDir: '/tmp/orca-pr5', model: 'claude-sonnet-4-6', permissionMode: 'default' },
          });
        }
        const settingsReads = readSpy.mock.calls.filter(([filePath]) => String(filePath).includes('orca-peer-collab-settings.json'));
        expect(settingsReads).toHaveLength(0);
        expect(h.coordinator.getProjection('lead-gate').pendingQueue).toHaveLength(20);
      } finally {
        readSpy.mockRestore();
      }
    }

    const hErr = createDesktopBoardApiHarness({ accountScopeId: 'owner-eacces', envValue: () => '1' });
    disposers.push(() => hErr.dispose());
    seedTeam(hErr.rawDb, 'team-eacces', 'lead-eacces', [
      { workerId: 'we1', sessionId: 'se-a', label: 'A' },
    ]);
    const makeSettingsUnreadable = (filePath: string): (() => void) => {
      if (process.platform === 'win32') {
        const saved = fs.readFileSync(filePath);
        fs.rmSync(filePath, { force: true });
        fs.mkdirSync(filePath);
        let restored = false;
        return () => {
          if (restored) return;
          restored = true;
          fs.rmSync(filePath, { recursive: true, force: true });
          fs.writeFileSync(filePath, saved);
        };
      }
      fs.chmodSync(filePath, 0o000);
      let restored = false;
      return () => {
        if (restored) return;
        restored = true;
        if (fs.existsSync(filePath)) fs.chmodSync(filePath, 0o600);
      };
    };

    const lockedSettingsFile = path.join(hErr.settingsDir, 'orca-peer-collab-settings.json');
    fs.writeFileSync(lockedSettingsFile, JSON.stringify({ enabled: true, updatedAt: 1, disableEpoch: 0 }));
    const restoreLockedSettings = makeSettingsUnreadable(lockedSettingsFile);
    try {
      expect(hErr.settingsService.isEffectiveEnabled()).toBe(false);
      const safeView = await hErr.ipc.getSettings();
      assertIpcSchema('maker:orca-peer-collab:get-settings', safeView);
      expect(safeView.effectiveEnabled).toBe(false);

      hErr.busySessions.add('lead-eacces');
      await hErr.coordinator.ensureQueueRestored('lead-eacces');
      await hErr.coordinator.enqueueDurably(
        'lead-eacces',
        {
          clientId: 'ordinary-eacces-1',
          text: 'ORDINARY_USER_MSG',
          persistedContent: 'ORDINARY_USER_MSG',
          model: 'claude-sonnet-4-6',
          effort: 'medium',
          permissionMode: 'default',
          workingDir: '/tmp/orca-pr5',
          chatMessage: { clientId: 'ordinary-eacces-1', role: 'user', content: 'ORDINARY_USER_MSG' },
          createOpts: { agentKind: 'claude-code', workingDir: '/tmp/orca-pr5', model: 'claude-sonnet-4-6', permissionMode: 'default' },
        },
        () => true,
      );
      expect(hErr.coordinator.getProjection('lead-eacces').pendingQueue.map((i) => i.clientId)).toContain('ordinary-eacces-1');

      if (process.platform !== 'win32') {
        const healedFromEacces = await hErr.ipc.setSettings({ enabled: true });
        assertIpcSchema('maker:orca-peer-collab:set-settings', healedFromEacces);
        expect(healedFromEacces.enabled).toBe(true);
        expect(healedFromEacces.effectiveEnabled).toBe(true);
        expect(hErr.settingsService.getView().effectiveEnabled).toBe(true);
        expect(JSON.parse(fs.readFileSync(lockedSettingsFile, 'utf8'))).toEqual({ enabled: true });
      } else {
        await expect(hErr.ipc.setSettings({ enabled: true })).rejects.toThrow();
      }
    } finally {
      restoreLockedSettings();
    }

    for (const targetEnabled of [true, false] as const) {
      for (const corruptPayload of ['{"enabled":', '[]', '{"enabled":"yes"}', '{"enabled":true,"disableEpoch":-1}'] as const) {
        const hCorrupt = createDesktopBoardApiHarness({ accountScopeId: `owner-corrupt-${String(targetEnabled)}`, envValue: () => '1' });
        disposers.push(() => hCorrupt.dispose());
        seedTeam(hCorrupt.rawDb, 'team-corrupt', 'lead-corrupt', [
          { workerId: 'wc1', sessionId: 'sc-a', label: 'A' },
          { workerId: 'wc2', sessionId: 'sc-b', label: 'B' },
        ]);
        const corruptFile = path.join(hCorrupt.settingsDir, 'orca-peer-collab-settings.json');
        fs.writeFileSync(corruptFile, corruptPayload, 'utf8');

        expect(hCorrupt.settingsService.isEffectiveEnabled()).toBe(false);
        expect(hCorrupt.settingsService.getDisableEpochState().readStatus).toBe('corrupt');
        const beforeView = await hCorrupt.ipc.getSettings();
        assertIpcSchema('maker:orca-peer-collab:get-settings', beforeView);
        expect(beforeView.effectiveEnabled).toBe(false);

        const repairedView = await hCorrupt.ipc.setSettings({ enabled: targetEnabled });
        assertIpcSchema('maker:orca-peer-collab:set-settings', repairedView);
        expect(repairedView.enabled).toBe(targetEnabled);
        expect(repairedView.effectiveEnabled).toBe(targetEnabled);
        expect(repairedView.isCustomized).toBe(true);

        const afterView = await hCorrupt.ipc.getSettings();
        expect(afterView.enabled).toBe(targetEnabled);
        expect(afterView.effectiveEnabled).toBe(targetEnabled);
        expect(hCorrupt.settingsService.isEffectiveEnabled()).toBe(targetEnabled);
        expect(hCorrupt.settingsService.readState().readStatus).toBe('ok');

        const parsedOnDisk = JSON.parse(fs.readFileSync(corruptFile, 'utf8')) as { enabled: boolean; disableEpoch?: number };
        expect(parsedOnDisk.enabled).toBe(targetEnabled);
        if (!targetEnabled) {
          expect(parsedOnDisk.disableEpoch).toBe(1);
        }
      }
    }

    const hCorruptOffGate = createDesktopBoardApiHarness({ accountScopeId: 'owner-corrupt-gate-off', envValue: () => undefined });
    disposers.push(() => hCorruptOffGate.dispose());
    const offGateFile = path.join(hCorruptOffGate.settingsDir, 'orca-peer-collab-settings.json');
    fs.writeFileSync(offGateFile, '{"enabled":', 'utf8');
    const repairedUnderOff = await hCorruptOffGate.ipc.setSettings({ enabled: true });
    expect(repairedUnderOff.enabled).toBe(true);
    expect(repairedUnderOff.effectiveEnabled).toBe(false);
    expect(JSON.parse(fs.readFileSync(offGateFile, 'utf8'))).toEqual({ enabled: true });

    for (const recoverMode of ['disable', 'enable'] as const) {
      const hRecover = createDesktopBoardApiHarness({ accountScopeId: `owner-corrupt-queue-${recoverMode}`, envValue: () => '1' });
      disposers.push(() => hRecover.dispose());
      seedTeam(hRecover.rawDb, `team-cq-${recoverMode}`, `lead-cq-${recoverMode}`, [
        { workerId: `wcq-a-${recoverMode}`, sessionId: `scq-a-${recoverMode}`, label: 'A' },
        { workerId: `wcq-b-${recoverMode}`, sessionId: `scq-b-${recoverMode}`, label: 'B' },
      ]);
      await hRecover.ipc.setSettings({ enabled: true });
      await hRecover.ipc.setTeamLinks({
        teamId: `team-cq-${recoverMode}`,
        actor: 'user',
        changes: [{ memberASessionId: `scq-a-${recoverMode}`, memberBSessionId: `scq-b-${recoverMode}`, action: 'connect' }],
      });
      hRecover.busySessions.add(`scq-b-${recoverMode}`);
      const queuedMsg = await hRecover.hub.sendPeerMessage({
        senderSessionId: `scq-a-${recoverMode}`,
        recipientSessionId: `scq-b-${recoverMode}`,
        requestId: `req-cq-${recoverMode}`,
        body: `CORRUPT_RECOVER_${recoverMode.toUpperCase()}`,
      });
      expect(queuedMsg.ok).toBe(true);
      if (!queuedMsg.ok) throw new Error('queuedMsg failed');
      const recoverSettingsFile = path.join(hRecover.settingsDir, 'orca-peer-collab-settings.json');
      fs.writeFileSync(recoverSettingsFile, '{"enabled":', 'utf8');
      expect(hRecover.settingsService.isEffectiveEnabled()).toBe(false);

      const toggled = await hRecover.ipc.setSettings({ enabled: recoverMode === 'enable' });
      expect(toggled.enabled).toBe(recoverMode === 'enable');
      expect(toggled.effectiveEnabled).toBe(recoverMode === 'enable');
      expect(hRecover.settingsService.readState().readStatus).toBe('ok');

      if (recoverMode === 'disable') {
        const statusAfterDisable = (
          hRecover.rawDb.prepare('SELECT delivery_status FROM orca_team_messages WHERE id = ?').get(queuedMsg.message.id) as { delivery_status: string }
        ).delivery_status;
        expect(statusAfterDisable).toBe('voided_disconnected');
      } else {
        await hRecover.finishTurn(`scq-b-${recoverMode}`);
        expect(hRecover.sentTurns.filter((t) => t.content.includes('CORRUPT_RECOVER_ENABLE'))).toHaveLength(1);
      }
    }

    const hUnwritable = createDesktopBoardApiHarness({ accountScopeId: 'owner-eisdir', envValue: () => '1' });
    disposers.push(() => hUnwritable.dispose());
    const dirCollisionPath = path.join(hUnwritable.settingsDir, 'orca-peer-collab-settings.json');
    fs.mkdirSync(dirCollisionPath, { recursive: true });
    try {
      expect(hUnwritable.settingsService.isEffectiveEnabled()).toBe(false);
      await expect(hUnwritable.ipc.setSettings({ enabled: true })).rejects.toThrow();
      await expect(hUnwritable.ipc.setSettings({ enabled: false })).rejects.toThrow();
      const leftoverTmp = fs.readdirSync(hUnwritable.settingsDir).filter((name) => name.endsWith('.tmp'));
      expect(leftoverTmp).toHaveLength(0);
    } finally {
      fs.rmSync(dirCollisionPath, { recursive: true, force: true });
    }
  });

  it('voids stale cross-account queued peer messages on takeover after another account toggles OFF/ON without modifying the inactive account DB, while preserving accepted and uncertain records', async () => {
    const runAccountSwitchCase = async (mode: 'untouched' | 'b_off_only' | 'b_off_then_on') => {
      const sharedRoot = fs.mkdtempSync(path.join(os.tmpdir(), `orca-pr5-acct-${mode}-`));
      const settingsDir = path.join(sharedRoot, 'settings');
      fs.mkdirSync(settingsDir, { recursive: true });
      const dbA = path.join(sharedRoot, 'acct-a.sqlite');
      const dbB = path.join(sharedRoot, 'acct-b.sqlite');

      let hA1: ReturnType<typeof createDesktopBoardApiHarness> | null = null;
      let hB: ReturnType<typeof createDesktopBoardApiHarness> | null = null;
      let hA2: ReturnType<typeof createDesktopBoardApiHarness> | null = null;
      try {
        hA1 = createDesktopBoardApiHarness({ dbPath: dbA, settingsDir, accountScopeId: 'acct-A' });
        seedTeam(hA1.rawDb, 'team-a', 'lead-a', [
          { workerId: 'wa1', sessionId: 'sa-1', label: 'A1' },
          { workerId: 'wa2', sessionId: 'sa-2', label: 'A2' },
        ]);
        await hA1.ipc.setTeamLinks({
          teamId: 'team-a',
          actor: 'user',
          changes: [{ memberASessionId: 'sa-1', memberBSessionId: 'sa-2', action: 'connect' }],
        });

        const acceptedRes = await hA1.hub.sendPeerMessage({
          senderSessionId: 'sa-1',
          recipientSessionId: 'sa-2',
          requestId: `acc-${mode}`,
          body: 'ALREADY_ACCEPTED',
        });
        expect(acceptedRes.ok).toBe(true);
        if (!acceptedRes.ok) throw new Error('acceptedRes failed');
        const acceptedId = acceptedRes.message.id;

        const queuedRes = await hA1.hub.sendPeerMessage({
          senderSessionId: 'sa-1',
          recipientSessionId: 'sa-2',
          requestId: `q-${mode}`,
          body: 'STALE_QUEUED_ACROSS_ACCOUNT',
        });
        expect(queuedRes.ok).toBe(true);
        if (!queuedRes.ok) throw new Error('queuedRes failed');
        const queuedId = queuedRes.message.id;

        const uncertainRes = await hA1.hub.sendPeerMessage({
          senderSessionId: 'sa-1',
          recipientSessionId: 'sa-2',
          requestId: `unc-${mode}`,
          body: 'UNCERTAIN_MSG',
        });
        expect(uncertainRes.ok).toBe(true);
        if (!uncertainRes.ok) throw new Error('uncertainRes failed');
        const uncertainId = uncertainRes.message.id;
        hA1.coordinator.remove('sa-2', uncertainId);
        await awaitAgentInputQueueSnapshotPersistence('sa-2');
        await hA1.store.finalizeDelivery({
          id: uncertainId,
          nextStatus: 'uncertain',
          errorCode: 'TURN_DISPATCH_UNCONFIRMED',
          errorMessage: 'simulated crash uncertainty',
          now: Date.now(),
        });

        await awaitAgentInputQueueSnapshotPersistence('sa-2');
        await hA1.dispose(true);
        hA1 = null;

        const dbAStatBeforeB = fs.statSync(dbA);

        if (mode !== 'untouched') {
          hB = createDesktopBoardApiHarness({ dbPath: dbB, settingsDir, accountScopeId: 'acct-B' });
          seedTeam(hB.rawDb, 'team-b', 'lead-b', [
            { workerId: 'wb1', sessionId: 'sb-1', label: 'B1' },
          ]);
          const offView = await hB.ipc.setSettings({ enabled: false });
          expect(offView.effectiveEnabled).toBe(false);
          if (mode === 'b_off_then_on') {
            const onView = await hB.ipc.setSettings({ enabled: true });
            expect(onView.effectiveEnabled).toBe(true);
          }
          await hB.dispose(true);
          hB = null;
          const dbAStatAfterB = fs.statSync(dbA);
          expect(dbAStatAfterB.mtimeMs).toBe(dbAStatBeforeB.mtimeMs);
          expect(dbAStatAfterB.size).toBe(dbAStatBeforeB.size);
        }

        hA2 = createDesktopBoardApiHarness({ dbPath: dbA, settingsDir, accountScopeId: 'acct-A' });
        await hA2.hub.reconcileMissedDisableOnTakeover();
        await hA2.coordinator.ensureQueueRestored('sa-2');
        if (hA2.hub.isEnabled()) {
          await hA2.hub.recoverPeerCollabOnStartup();
        }
        hA2.coordinator.resumeRestoredQueueForStartup('sa-2');
        await hA2.finishTurn('sa-2');

        const readRow = (id: string) =>
          hA2!.rawDb.prepare('SELECT delivery_status, error_code FROM orca_team_messages WHERE id = ?').get(id) as {
            delivery_status: string;
            error_code: string | null;
          };

        expect(readRow(acceptedId).delivery_status).toBe('accepted');
        expect(readRow(uncertainId).delivery_status).toBe('uncertain');
        expect(hA2.sentTurns.filter((t) => t.clientId === uncertainId)).toHaveLength(0);

        if (mode === 'untouched') {
          expect(readRow(queuedId).delivery_status).toBe('accepted');
          expect(hA2.sentTurns.filter((t) => t.clientId === queuedId)).toHaveLength(1);
        } else {
          expect(readRow(queuedId).delivery_status).toBe('voided_disconnected');
          expect(readRow(queuedId).error_code).toBe('PEER_COLLAB_DISABLED');
          expect(hA2.sentTurns.filter((t) => t.clientId === queuedId)).toHaveLength(0);
          if (mode === 'b_off_then_on') {
            await hA2.finishTurn('sa-2');
            const fresh = await hA2.hub.sendPeerMessage({
              senderSessionId: 'sa-1',
              recipientSessionId: 'sa-2',
              requestId: 'fresh-after-takeover',
              body: 'FRESH_MSG_OK',
            });
            expect(fresh.ok).toBe(true);
          }
        }
      } finally {
        await hA1?.dispose(true).catch(() => undefined);
        await hB?.dispose(true).catch(() => undefined);
        await hA2?.dispose(true).catch(() => undefined);
        fs.rmSync(sharedRoot, { recursive: true, force: true });
      }
    };

    await runAccountSwitchCase('untouched');
    await runAccountSwitchCase('b_off_only');
    await runAccountSwitchCase('b_off_then_on');
  });

  it('serializes concurrent settings toggles, keeps read channels zero-side-effect, exposes live queue truth, and emits queue_changed on direct dispatch and turn end', async () => {
    const h = createDesktopBoardApiHarness({ accountScopeId: 'owner-live' });
    disposers.push(() => h.dispose());
    for (let t = 0; t < 6; t++) {
      seedTeam(h.rawDb, `team-l${t}`, `lead-l${t}`, [
        { workerId: `wl${t}-1`, sessionId: `sl${t}-a`, label: 'A' },
        { workerId: `wl${t}-2`, sessionId: `sl${t}-b`, label: 'B' },
      ]);
      await h.ipc.setTeamLinks({
        teamId: `team-l${t}`,
        actor: 'user',
        changes: [{ memberASessionId: `sl${t}-a`, memberBSessionId: `sl${t}-b`, action: 'connect' }],
      });
    }

    const coldLq = await h.ipc.getBoardLiveQueue({
      teamId: 'team-l0',
      callerSessionId: 'lead-l0',
      callerRole: 'lead',
    }) as OrcaBoardLiveQueueResponse;
    assertIpcSchema('maker:orca-peer-collab:get-board-live-queue', coldLq);
    expect(coldLq.liveQueue.queueRestoredBySession['sl0-b']).toBe(false);
    await h.coordinator.ensureQueueRestored('sl0-b');
    const restoredLq = await h.ipc.getBoardLiveQueue({
      teamId: 'team-l0',
      callerSessionId: 'lead-l0',
      callerRole: 'lead',
    }) as OrcaBoardLiveQueueResponse;
    expect(restoredLq.liveQueue.queueRestoredBySession['sl0-b']).toBe(true);

    const queueEventsBeforeDirect = h.boardEvents.filter((e) => e.kind === 'queue_changed' && e.teamId === 'team-l0').length;
    const directSend = await h.hub.sendPeerMessage({
      senderSessionId: 'sl0-a',
      recipientSessionId: 'sl0-b',
      requestId: 'direct-q-1',
      body: 'DIRECT_IDLE_DISPATCH',
    });
    expect(directSend.ok).toBe(true);
    expect(h.boardEvents.filter((e) => e.kind === 'queue_changed' && e.teamId === 'team-l0').length).toBeGreaterThan(queueEventsBeforeDirect);
    const busyLq = await h.ipc.getBoardLiveQueue({
      teamId: 'team-l0',
      callerSessionId: 'lead-l0',
      callerRole: 'lead',
    }) as OrcaBoardLiveQueueResponse;
    expect(busyLq.liveQueue.recipientBusyBySession['sl0-b']).toBe(true);

    const q1 = await h.hub.sendPeerMessage({
      senderSessionId: 'sl0-a',
      recipientSessionId: 'sl0-b',
      requestId: 'live-q-1',
      body: 'QUEUED_ONE',
    });
    const q2 = await h.hub.sendPeerMessage({
      senderSessionId: 'sl0-a',
      recipientSessionId: 'sl0-b',
      requestId: 'live-q-2',
      body: 'QUEUED_TWO',
    });
    expect(q1.ok && q2.ok).toBe(true);
    if (!q1.ok || !q2.ok) throw new Error('queued send failed');

    const baseLeadLq = (await h.ipc.getBoardLiveQueue({
      teamId: 'team-l0',
      callerSessionId: 'lead-l0',
      callerRole: 'lead',
    }) as OrcaBoardLiveQueueResponse).liveQueue;
    expect(baseLeadLq.queuePausedBySession['sl0-b']).toBe(false);
    expect(baseLeadLq.queuedByMessageId[q1.message.id]?.held).toBe(false);
    expect(baseLeadLq.queuedByMessageId[q1.message.id]?.position).toBe(0);

    h.coordinator.hold('sl0-b', q1.message.id);
    const heldLeadLq = (await h.ipc.getBoardLiveQueue({
      teamId: 'team-l0',
      callerSessionId: 'lead-l0',
      callerRole: 'lead',
    }) as OrcaBoardLiveQueueResponse).liveQueue;
    expect(heldLeadLq.queuedByMessageId[q1.message.id]?.held).toBe(true);
    expect(heldLeadLq.queuedByMessageId[q1.message.id]?.editable).toBe(false);

    await h.coordinator.stop('sl0-b', { keepQueue: true, pauseQueue: true });
    const pausedLeadLq = (await h.ipc.getBoardLiveQueue({
      teamId: 'team-l0',
      callerSessionId: 'lead-l0',
      callerRole: 'lead',
    }) as OrcaBoardLiveQueueResponse).liveQueue;
    expect(pausedLeadLq.queuePausedBySession['sl0-b']).toBe(true);

    h.coordinator.releaseHold('sl0-b', q1.message.id);
    h.coordinator.resume('sl0-b');
    const eventsBeforeFinish = h.boardEvents.filter((e) => e.kind === 'queue_changed' && e.teamId === 'team-l0').length;
    await h.finishTurn('sl0-b');
    await h.finishTurn('sl0-b');
    await h.finishTurn('sl0-b');
    expect(h.boardEvents.filter((e) => e.kind === 'queue_changed' && e.teamId === 'team-l0').length).toBeGreaterThan(eventsBeforeFinish);
    const idleLq = (await h.ipc.getBoardLiveQueue({
      teamId: 'team-l0',
      callerSessionId: 'lead-l0',
      callerRole: 'lead',
    }) as OrcaBoardLiveQueueResponse).liveQueue;
    expect(idleLq.recipientBusyBySession['sl0-b']).toBe(false);

    const changesBeforeReads = (h.rawDb.prepare('SELECT total_changes() AS c').get() as { c: number }).c;
    const eventsBeforeReads = h.boardEvents.length;
    const snapRead = await h.ipc.getBoardSnapshot({
      teamId: 'team-l0',
      callerSessionId: 'lead-l0',
      callerRole: 'lead',
      includeLinks: true,
      includeLiveQueue: true,
    }) as OrcaBoardSnapshotResponse;
    await h.ipc.syncBoardDelta({
      teamId: 'team-l0',
      callerSessionId: 'lead-l0',
      callerRole: 'lead',
      afterSeq: snapRead.cursor.afterSeq,
      accountScopeId: snapRead.cursor.accountScopeId,
      hostInstanceId: snapRead.cursor.hostInstanceId,
      dbInstanceId: snapRead.cursor.dbInstanceId,
      syncEpoch: snapRead.cursor.syncEpoch,
      teamCreatedAt: snapRead.cursor.teamCreatedAt,
      boardEpoch: snapRead.cursor.boardEpoch,
    });
    await h.ipc.getBoardLiveQueue({ teamId: 'team-l0', callerSessionId: 'lead-l0', callerRole: 'lead' });
    await h.ipc.getMessageDetail({
      teamId: 'team-l0',
      messageId: q1.message.id,
      callerSessionId: 'lead-l0',
      callerRole: 'lead',
    });
    await h.ipc.listPendingReviews({ teamId: 'team-l0', callerSessionId: 'lead-l0', callerRole: 'lead' });
    const changesAfterReads = (h.rawDb.prepare('SELECT total_changes() AS c').get() as { c: number }).c;
    expect(changesAfterReads).toBe(changesBeforeReads);
    expect(h.boardEvents.length).toBe(eventsBeforeReads);

    const toggleEventsStart = h.boardEvents.length;
    const [offRes, onRes] = await Promise.all([
      h.ipc.setSettings({ enabled: false }),
      h.ipc.setSettings({ enabled: true }),
    ]);
    expect(offRes.effectiveEnabled).toBe(false);
    expect(onRes.effectiveEnabled).toBe(true);
    const toggleKinds = h.boardEvents
      .slice(toggleEventsStart)
      .filter((ev) => ev.kind === 'disabled' || ev.kind === 'enabled')
      .map((ev) => `${ev.kind}@${ev.syncEpoch}`);
    expect(toggleKinds).toHaveLength(2);
    expect(toggleKinds[0]!.startsWith('disabled@')).toBe(true);
    expect(toggleKinds[1]!.startsWith('enabled@')).toBe(true);

    h.busySessions.add('sl0-b');
    const afterReenable = await h.hub.sendPeerMessage({
      senderSessionId: 'sl0-a',
      recipientSessionId: 'sl0-b',
      requestId: 'after-toggle-1',
      body: 'SURVIVES_SERIALIZED_TOGGLE',
    });
    expect(afterReenable.ok).toBe(true);
    if (!afterReenable.ok) throw new Error('afterReenable failed');
    expect(h.coordinator.getProjection('sl0-b').pendingQueue.some((i) => i.clientId === afterReenable.message.id)).toBe(true);

    await expect(
      h.ipc.setSettings({ enabled: false }, () => {
        throw Object.assign(new Error('OWNER_CHANGED'), { code: 'OWNER_CHANGED' });
      }),
    ).rejects.toThrow('OWNER_CHANGED');
    const stillEnabled = await h.ipc.setSettings({ enabled: true });
    expect(stillEnabled.effectiveEnabled).toBe(true);
  });

  it('converges discarded review notices on write path independently per recipient and preserves receipts across clear and disable/re-enable interleaving', async () => {
    const h = createDesktopBoardApiHarness({ accountScopeId: 'owner-rev' });
    disposers.push(() => h.dispose());
    seedTeam(h.rawDb, 'team-rev', 'lead-rev', [
      { workerId: 'wr1', sessionId: 'sr-1', label: 'Sender' },
      { workerId: 'wr2', sessionId: 'sr-2', label: 'Reporter' },
    ]);
    await h.ipc.setTeamLinks({
      teamId: 'team-rev',
      actor: 'user',
      changes: [{ memberASessionId: 'sr-1', memberBSessionId: 'sr-2', action: 'connect' }],
    });

    const basis = await h.hub.sendPeerMessage({
      senderSessionId: 'sr-1',
      recipientSessionId: 'sr-2',
      requestId: 'rev-basis',
      body: 'BASIS_DATA_V1',
    });
    expect(basis.ok).toBe(true);
    if (!basis.ok) throw new Error('basis failed');
    await h.finishTurn('sr-2');

    const report = await h.hub.recordLeadReportAdoption({
      teamId: 'team-rev',
      reporterSessionId: 'sr-2',
      leadSessionId: 'lead-rev',
      reportId: 'rep-rev-1',
      adoptedMessageIds: [basis.message.id],
      summary: 'REPORT_ADOPTING_BASIS',
    });
    expect(report.ok).toBe(true);
    if (!report.ok) throw new Error('report failed');

    h.busySessions.add('lead-rev');
    h.busySessions.add('sr-2');
    await h.coordinator.ensureQueueRestored('lead-rev');
    await h.coordinator.ensureQueueRestored('sr-2');

    const corr1 = await h.hub.sendPeerMessage({
      senderSessionId: 'sr-1',
      recipientSessionId: 'sr-2',
      requestId: 'rev-corr-1',
      messageKind: 'correction',
      correctsMessageId: basis.message.id,
      body: 'CORRECTION_1',
    });
    expect(corr1.ok).toBe(true);
    if (!corr1.ok) throw new Error('corr1 failed');
    const pendingInitial1 = await h.ipc.listPendingReviews({
      teamId: 'team-rev',
      callerSessionId: 'lead-rev',
      callerRole: 'lead',
    }) as OrcaBoardPendingReviewsResponse;
    const leadNoticeId1 = pendingInitial1.reviews[0]!.receiptsByCorrectionId[corr1.message.id]!.lead!.clientId;
    const reporterNoticeId1 = pendingInitial1.reviews[0]!.receiptsByCorrectionId[corr1.message.id]!.reporter!.clientId;

    const lqWithNotices = (await h.ipc.getBoardLiveQueue({
      teamId: 'team-rev',
      callerSessionId: 'lead-rev',
      callerRole: 'lead',
    }) as OrcaBoardLiveQueueResponse).liveQueue;
    expect(lqWithNotices.queuedReviewNoticesByClientId[leadNoticeId1]?.recipientRole).toBe('lead');
    expect(lqWithNotices.queuedReviewNoticesByClientId[reporterNoticeId1]?.recipientRole).toBe('reporter');

    h.coordinator.hold('lead-rev', leadNoticeId1);
    const lqHeldNotice = (await h.ipc.getBoardLiveQueue({
      teamId: 'team-rev',
      callerSessionId: 'lead-rev',
      callerRole: 'lead',
    }) as OrcaBoardLiveQueueResponse).liveQueue;
    expect(lqHeldNotice.queuedReviewNoticesByClientId[leadNoticeId1]?.held).toBe(true);
    expect(lqHeldNotice.queuedReviewNoticesByClientId[reporterNoticeId1]?.held).toBe(false);

    const snapBeforeRemove = await h.ipc.getBoardSnapshot({
      teamId: 'team-rev',
      callerSessionId: 'lead-rev',
      callerRole: 'lead',
      limit: 20,
    }) as OrcaBoardSnapshotResponse;

    h.coordinator.remove('lead-rev', leadNoticeId1);
    await awaitAgentInputQueueSnapshotPersistence('lead-rev');
    await new Promise<void>((r) => setImmediate(r));
    await new Promise<void>((r) => setImmediate(r));

    const deltaAfterRemove = await h.ipc.syncBoardDelta({
      teamId: 'team-rev',
      callerSessionId: 'lead-rev',
      callerRole: 'lead',
      afterSeq: snapBeforeRemove.cursor.afterSeq,
      accountScopeId: snapBeforeRemove.cursor.accountScopeId,
      hostInstanceId: snapBeforeRemove.cursor.hostInstanceId,
      dbInstanceId: snapBeforeRemove.cursor.dbInstanceId,
      syncEpoch: snapBeforeRemove.cursor.syncEpoch,
      teamCreatedAt: snapBeforeRemove.cursor.teamCreatedAt,
      boardEpoch: snapBeforeRemove.cursor.boardEpoch,
    }) as OrcaBoardDeltaResponse;
    const deltaReport = deltaAfterRemove.changes.find((c) => c.id === report.message.id);
    expect(deltaReport?.reviewNotices?.[corr1.message.id]?.lead?.state).toBe('rejected');
    expect(deltaReport?.reviewNotices?.[corr1.message.id]?.lead?.errorCode).toBe('DELIVERY_REMOVED');
    expect(deltaReport?.reviewNotices?.[corr1.message.id]?.reporter?.state).toBe('queued');

    const pendingAfterRemove = await h.ipc.listPendingReviews({
      teamId: 'team-rev',
      callerSessionId: 'lead-rev',
      callerRole: 'lead',
    }) as OrcaBoardPendingReviewsResponse;
    expect(pendingAfterRemove.reviews[0]?.receiptsByCorrectionId[corr1.message.id]?.lead?.state).toBe('rejected');
    expect(pendingAfterRemove.reviews[0]?.receiptsByCorrectionId[corr1.message.id]?.lead?.errorCode).toBe('DELIVERY_REMOVED');
    expect(pendingAfterRemove.reviews[0]?.receiptsByCorrectionId[corr1.message.id]?.reporter?.state).toBe('queued');

    await h.finishTurn('sr-2');
    await h.finishTurn('sr-2');
    const pendingWhileReporterActive = await h.ipc.listPendingReviews({
      teamId: 'team-rev',
      callerSessionId: 'lead-rev',
      callerRole: 'lead',
    }) as OrcaBoardPendingReviewsResponse;
    expect(pendingWhileReporterActive.reviews[0]?.receiptsByCorrectionId[corr1.message.id]?.reporter?.state).toBe('active');
    await h.finishTurn('sr-2');
    const pendingAfterReporterAccepted = await h.ipc.listPendingReviews({
      teamId: 'team-rev',
      callerSessionId: 'lead-rev',
      callerRole: 'lead',
    }) as OrcaBoardPendingReviewsResponse;
    expect(pendingAfterReporterAccepted.reviews[0]?.receiptsByCorrectionId[corr1.message.id]?.reporter?.state).toBe('accepted');

    h.rawDb.prepare('DELETE FROM messages WHERE session_id = ?').run('sr-2');
    await h.ipc.setSettings({ enabled: false });
    await h.ipc.setSettings({ enabled: true });
    await h.hub.recoverPeerCollabOnStartup();
    const pendingAfterClearAndToggle = await h.ipc.listPendingReviews({
      teamId: 'team-rev',
      callerSessionId: 'lead-rev',
      callerRole: 'lead',
    }) as OrcaBoardPendingReviewsResponse;
    expect(pendingAfterClearAndToggle.reviews[0]?.receiptsByCorrectionId[corr1.message.id]?.reporter?.state).toBe('accepted');
    expect(pendingAfterClearAndToggle.reviews[0]?.receiptsByCorrectionId[corr1.message.id]?.lead?.state).toBe('rejected');

    h.busySessions.add('lead-rev');
    h.busySessions.add('sr-2');
    const corr2 = await h.hub.sendPeerMessage({
      senderSessionId: 'sr-1',
      recipientSessionId: 'sr-2',
      requestId: 'rev-corr-2',
      messageKind: 'correction',
      correctsMessageId: basis.message.id,
      body: 'CORRECTION_2_INTERLEAVE',
    });
    expect(corr2.ok).toBe(true);
    if (!corr2.ok) throw new Error('corr2 failed');
    await h.finishTurn('sr-2');
    const pendingInitial2 = await h.ipc.listPendingReviews({
      teamId: 'team-rev',
      callerSessionId: 'lead-rev',
      callerRole: 'lead',
    }) as OrcaBoardPendingReviewsResponse;
    const leadNoticeId2 = pendingInitial2.reviews[0]!.receiptsByCorrectionId[corr2.message.id]!.lead!.clientId;
    const reporterNoticeId2 = pendingInitial2.reviews[0]!.receiptsByCorrectionId[corr2.message.id]!.reporter!.clientId;
    expect(h.coordinator.getProjection('lead-rev').pendingQueue.some((i) => i.clientId === leadNoticeId2)).toBe(true);
    expect(h.coordinator.getProjection('sr-2').pendingQueue.some((i) => i.clientId === reporterNoticeId2)).toBe(true);

    await h.ipc.setSettings({ enabled: false });
    const sentBeforeOffDrain = h.sentTurns.length;
    await h.finishTurn('lead-rev');
    await h.finishTurn('lead-rev');
    expect(h.sentTurns.slice(sentBeforeOffDrain).some((t) => t.clientId === leadNoticeId2)).toBe(true);

    h.coordinator.remove('sr-2', reporterNoticeId2);
    await awaitAgentInputQueueSnapshotPersistence('sr-2');

    const sentBeforeReenable = h.sentTurns.length;
    await h.ipc.setSettings({ enabled: true });
    await h.hub.recoverPeerCollabOnStartup();
    await awaitAgentInputQueueSnapshotPersistence('lead-rev');
    await awaitAgentInputQueueSnapshotPersistence('sr-2');

    expect(
      h.sentTurns.slice(sentBeforeReenable).filter((t) => t.clientId === leadNoticeId2 || t.clientId === reporterNoticeId2),
    ).toHaveLength(0);

    const pendingAfterInterleave = await h.ipc.listPendingReviews({
      teamId: 'team-rev',
      callerSessionId: 'lead-rev',
      callerRole: 'lead',
    }) as OrcaBoardPendingReviewsResponse;
    expect(pendingAfterInterleave.reviews[0]?.receiptsByCorrectionId[corr2.message.id]?.lead?.state).toBe('accepted');
    expect(pendingAfterInterleave.reviews[0]?.receiptsByCorrectionId[corr2.message.id]?.reporter?.state).toBe('rejected');
    expect(pendingAfterInterleave.reviews[0]?.receiptsByCorrectionId[corr2.message.id]?.reporter?.errorCode).toBe('DELIVERY_REMOVED');
  });

  it('enforces atomic OFF disable cleanup, refuses unconfirmed admission under epoch write fault, and keeps queued items alive across EACCES/truncated settings until recovery', async () => {
    const hOffFault = createDesktopBoardApiHarness({ accountScopeId: 'owner-off-fault' });
    disposers.push(() => hOffFault.dispose());
    seedTeam(hOffFault.rawDb, 'team-off-f', 'lead-off-f', [
      { workerId: 'wof-a', sessionId: 'sof-a', label: 'A' },
      { workerId: 'wof-b', sessionId: 'sof-b', label: 'B' },
    ]);
    await hOffFault.ipc.setTeamLinks({
      teamId: 'team-off-f',
      actor: 'user',
      changes: [{ memberASessionId: 'sof-a', memberBSessionId: 'sof-b', action: 'connect' }],
    });
    hOffFault.busySessions.add('sof-b');
    const preOff = await hOffFault.hub.sendPeerMessage({
      senderSessionId: 'sof-a',
      recipientSessionId: 'sof-b',
      requestId: 'pre-off-1',
      body: 'ORIGINAL_BEFORE_DISABLE',
    });
    expect(preOff.ok).toBe(true);
    if (!preOff.ok) throw new Error('preOff failed');
    await awaitAgentInputQueueSnapshotPersistence('sof-b');

    hOffFault.rawDb.exec(
      `CREATE TRIGGER test_off_void_fail BEFORE UPDATE ON orca_team_messages WHEN NEW.delivery_status='voided_disconnected' BEGIN SELECT RAISE(ABORT, 'cleanup unavailable'); END`,
    );
    await expect(hOffFault.ipc.setSettings({ enabled: false })).rejects.toThrow();
    const rowEpochDuringFault = (
      hOffFault.rawDb.prepare('SELECT peer_collab_disable_epoch AS v FROM orca_teams WHERE id = ?').get('team-off-f') as { v: number }
    ).v;
    expect(rowEpochDuringFault).toBe(0);
    expect(hOffFault.settingsService.getDisableEpoch()).toBe(1);

    hOffFault.rawDb.exec('DROP TRIGGER test_off_void_fail');
    const reEnabled = await hOffFault.ipc.setSettings({ enabled: true });
    expect(reEnabled.effectiveEnabled).toBe(true);
    const rowEpochAfterRecover = (
      hOffFault.rawDb.prepare('SELECT peer_collab_disable_epoch AS v FROM orca_teams WHERE id = ?').get('team-off-f') as { v: number }
    ).v;
    expect(rowEpochAfterRecover).toBe(1);
    await hOffFault.finishTurn('sof-b');
    const finalOffStatus = (
      hOffFault.rawDb.prepare('SELECT delivery_status FROM orca_team_messages WHERE id = ?').get(preOff.message.id) as { delivery_status: string }
    ).delivery_status;
    expect(finalOffStatus).toBe('voided_disconnected');
    expect(hOffFault.sentTurns.filter((t) => t.content.includes('ORIGINAL_BEFORE_DISABLE'))).toHaveLength(0);

    const hEpochFault = createDesktopBoardApiHarness({ accountScopeId: 'owner-epoch-fault' });
    disposers.push(() => hEpochFault.dispose());
    seedTeam(hEpochFault.rawDb, 'team-ep-f', 'lead-ep-f', [
      { workerId: 'wep-a', sessionId: 'sep-a', label: 'A' },
      { workerId: 'wep-b', sessionId: 'sep-b', label: 'B' },
    ]);
    await hEpochFault.ipc.setTeamLinks({
      teamId: 'team-ep-f',
      actor: 'user',
      changes: [{ memberASessionId: 'sep-a', memberBSessionId: 'sep-b', action: 'connect' }],
    });
    hEpochFault.busySessions.add('sep-b');
    hEpochFault.rawDb.exec(
      `CREATE TRIGGER test_epoch_write_fail BEFORE UPDATE OF peer_collab_disable_epoch ON orca_teams BEGIN SELECT RAISE(ABORT, 'epoch write unavailable'); END`,
    );
    await expect(hEpochFault.ipc.setSettings({ enabled: false })).rejects.toThrow();
    await expect(hEpochFault.ipc.setSettings({ enabled: true })).rejects.toThrow();
    const refusedWhenOff = await hEpochFault.hub.sendPeerMessage({
      senderSessionId: 'sep-a',
      recipientSessionId: 'sep-b',
      requestId: 'ep-new-1',
      body: 'NEW_WHILE_UNCONFIRMED',
    });
    expect(refusedWhenOff.ok).toBe(false);

    fs.writeFileSync(
      path.join(hEpochFault.settingsDir, 'orca-peer-collab-settings.json'),
      JSON.stringify({ enabled: true, disableEpoch: 1 }),
      'utf8',
    );
    const refusedCrossAccount = await hEpochFault.hub.sendPeerMessage({
      senderSessionId: 'sep-a',
      recipientSessionId: 'sep-b',
      requestId: 'ep-new-2',
      body: 'NEW_CROSS_ACCOUNT_UNCONFIRMED',
    });
    expect(refusedCrossAccount.ok).toBe(false);
    if (!refusedCrossAccount.ok) {
      expect(refusedCrossAccount.errorCode).toBe('DISABLE_CLEANUP_PENDING');
      expect(refusedCrossAccount.retryable).toBe(true);
    }

    hEpochFault.rawDb.exec('DROP TRIGGER test_epoch_write_fail');
    const admittedAfterClear1 = await hEpochFault.hub.sendPeerMessage({
      senderSessionId: 'sep-a',
      recipientSessionId: 'sep-b',
      requestId: 'ep-new-2',
      body: 'NEW_CROSS_ACCOUNT_UNCONFIRMED',
    });
    const admittedAfterClear2 = await hEpochFault.hub.sendPeerMessage({
      senderSessionId: 'sep-a',
      recipientSessionId: 'sep-b',
      requestId: 'ep-new-3',
      body: 'NEW_SECOND_OK',
    });
    expect(admittedAfterClear1.ok).toBe(true);
    expect(admittedAfterClear2.ok).toBe(true);
    await hEpochFault.finishTurn('sep-b');
    await hEpochFault.finishTurn('sep-b');
    expect(hEpochFault.sentTurns.filter((t) => t.content.includes('NEW_CROSS_ACCOUNT_UNCONFIRMED'))).toHaveLength(1);
    expect(hEpochFault.sentTurns.filter((t) => t.content.includes('NEW_SECOND_OK'))).toHaveLength(1);

    for (const faultKind of ['denied', 'truncated'] as const) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), `orca-pr5-uncertain-${faultKind}-`));
      const dbPath = path.join(root, 'acct.sqlite');
      const settingsFile = path.join(root, 'orca-peer-collab-settings.json');
      let h1: ReturnType<typeof createDesktopBoardApiHarness> | null = null;
      let h2: ReturnType<typeof createDesktopBoardApiHarness> | null = null;
      try {
        h1 = createDesktopBoardApiHarness({ dbPath, settingsDir: root, accountScopeId: 'acct-u' });
        seedTeam(h1.rawDb, 'team-u', 'lead-u', [
          { workerId: 'wu-a', sessionId: 'su-a', label: 'A' },
          { workerId: 'wu-b', sessionId: 'su-b', label: 'B' },
        ]);
        await h1.ipc.setSettings({ enabled: true });
        await h1.ipc.setTeamLinks({
          teamId: 'team-u',
          actor: 'user',
          changes: [{ memberASessionId: 'su-a', memberBSessionId: 'su-b', action: 'connect' }],
        });
        h1.busySessions.add('su-b');
        const q = await h1.hub.sendPeerMessage({
          senderSessionId: 'su-a',
          recipientSessionId: 'su-b',
          requestId: `u-req-${faultKind}`,
          body: 'ORIGINAL_PENDING_SURVIVES',
        });
        expect(q.ok).toBe(true);
        if (!q.ok) throw new Error('q failed');
        const msgId = q.message.id;
        await awaitAgentInputQueueSnapshotPersistence('su-b');
        await h1.dispose(true);
        h1 = null;

        const originalRaw = fs.readFileSync(settingsFile);
        let restoreDenied: (() => void) | null = null;
        if (faultKind === 'denied') {
          if (process.platform === 'win32') {
            fs.rmSync(settingsFile, { force: true });
            fs.mkdirSync(settingsFile);
            restoreDenied = () => {
              fs.rmSync(settingsFile, { recursive: true, force: true });
              fs.writeFileSync(settingsFile, originalRaw);
            };
          } else {
            fs.chmodSync(settingsFile, 0o000);
            restoreDenied = () => {
              if (fs.existsSync(settingsFile)) fs.chmodSync(settingsFile, 0o600);
            };
          }
        } else {
          fs.writeFileSync(settingsFile, '{"enabled":', 'utf8');
        }

        h2 = createDesktopBoardApiHarness({ dbPath, settingsDir: root, accountScopeId: 'acct-u' });
        expect(h2.settingsService.isEffectiveEnabled()).toBe(false);
        expect(h2.settingsService.getDisableEpochState().ok).toBe(false);
        await h2.hub.reconcileMissedDisableOnTakeover();
        await h2.hub.recoverPeerCollabOnStartup();
        await h2.coordinator.ensureQueueRestored('su-b');
        const statusDuringFault = (
          h2.rawDb.prepare('SELECT delivery_status FROM orca_team_messages WHERE id = ?').get(msgId) as { delivery_status: string }
        ).delivery_status;
        expect(statusDuringFault).toBe('queued');
        expect(h2.sentTurns.filter((t) => t.content.includes('ORIGINAL_PENDING_SURVIVES'))).toHaveLength(0);

        h2.busySessions.add('lead-u');
        await h2.coordinator.ensureQueueRestored('lead-u');
        await h2.coordinator.enqueueDurably(
          'lead-u',
          {
            clientId: `ordinary-${faultKind}`,
            text: 'ORDINARY_CONTINUES',
            persistedContent: 'ORDINARY_CONTINUES',
            model: 'claude-sonnet-4-6',
            effort: 'medium',
            permissionMode: 'default',
            workingDir: '/tmp/orca-pr5',
            chatMessage: { clientId: `ordinary-${faultKind}`, role: 'user', content: 'ORDINARY_CONTINUES' },
            createOpts: { agentKind: 'claude-code', workingDir: '/tmp/orca-pr5', model: 'claude-sonnet-4-6', permissionMode: 'default' },
          },
          () => true,
        );
        expect(h2.coordinator.getProjection('lead-u').pendingQueue.some((i) => i.clientId === `ordinary-${faultKind}`)).toBe(true);

        if (restoreDenied) {
          restoreDenied();
          restoreDenied = null;
        } else {
          fs.writeFileSync(settingsFile, originalRaw);
        }

        expect(h2.settingsService.isEffectiveEnabled()).toBe(true);
        await h2.hub.recoverPeerCollabOnStartup();
        await h2.finishTurn('su-b');
        expect(h2.sentTurns.filter((t) => t.content.includes('ORIGINAL_PENDING_SURVIVES'))).toHaveLength(1);
        const statusAfterRecover = (
          h2.rawDb.prepare('SELECT delivery_status FROM orca_team_messages WHERE id = ?').get(msgId) as { delivery_status: string }
        ).delivery_status;
        expect(statusAfterRecover).toBe('accepted');
      } finally {
        if (fs.existsSync(settingsFile)) {
          if (fs.statSync(settingsFile).isDirectory()) fs.rmSync(settingsFile, { recursive: true, force: true });
          else fs.chmodSync(settingsFile, 0o600);
        }
        await h1?.dispose(true).catch(() => undefined);
        await h2?.dispose(true).catch(() => undefined);
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  });

  it('pushes queue_changed on Desktop empty-queue restore (N1b) and direct-send failure (N6), auto-converges failed review-notice discards without restart/reads (N5), and protects confirmed handoffs', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-pr5-desktop-live-'));
    const dbPath = path.join(root, 'live.sqlite');
    let h1: ReturnType<typeof createDesktopBoardApiHarness> | null = null;
    let h2: ReturnType<typeof createDesktopBoardApiHarness> | null = null;
    let failDirectSend = false;
    try {
      h1 = createDesktopBoardApiHarness({ dbPath, settingsDir: root, accountScopeId: 'acct-live' });
      seedTeam(h1.rawDb, 'team-dl', 'lead-dl', [
        { workerId: 'wdl-a', sessionId: 'sdl-a', label: 'A' },
        { workerId: 'wdl-b', sessionId: 'sdl-b', label: 'B' },
      ]);
      await h1.ipc.setTeamLinks({
        teamId: 'team-dl',
        actor: 'user',
        changes: [{ memberASessionId: 'sdl-a', memberBSessionId: 'sdl-b', action: 'connect' }],
      });
      await h1.dispose(true);
      h1 = null;

      h2 = createDesktopBoardApiHarness({
        dbPath,
        settingsDir: root,
        accountScopeId: 'acct-live',
        pendingConfirmationRetryMs: 25,
        shouldFailDirectSend: (sid) => failDirectSend && sid === 'sdl-b',
      });
      const scope = { accountScopeId: 'acct-live', teamId: 'team-dl', callerSessionId: 'lead-dl', callerRole: 'lead' as const, channelKind: null as null };
      const initSnap = await h2.ipc.getBoardSnapshot({
        teamId: 'team-dl',
        callerSessionId: 'lead-dl',
        callerRole: 'lead',
        channelKind: null,
        includeLiveQueue: true,
      }) as OrcaBoardSnapshotResponse;
      assertIpcSchema('maker:orca-peer-collab:get-board-snapshot', initSnap);
      expect(initSnap.requestedBeforeCursor).toBeNull();
      let readerState = applyBoardSnapshot(createEmptyOrcaBoardState(scope), initSnap);
      expect(readerState.liveQueue?.queueRestoredBySession).toEqual({ 'lead-dl': false, 'sdl-a': false, 'sdl-b': false });

      const evStartN1b = h2.boardEvents.length;
      await h2.hub.recoverPeerCollabOnStartup();
      await h2.flushHooks();
      const n1bQueueEvents = h2.boardEvents.slice(evStartN1b).filter((e) => e.kind === 'queue_changed' && e.teamId === 'team-dl');
      expect(n1bQueueEvents.length).toBeGreaterThanOrEqual(3);
      for (const ev of n1bQueueEvents) {
        expect(decideBoardEventAction(readerState, ev)).toBe('refresh_live_queue');
      }
      const lqAfterN1b = await h2.ipc.getBoardLiveQueue({ teamId: 'team-dl', callerSessionId: 'lead-dl', callerRole: 'lead' }) as OrcaBoardLiveQueueResponse;
      readerState = applyBoardLiveQueueOverlay(readerState, lqAfterN1b.liveQueue);
      expect(readerState.liveQueue?.queueRestoredBySession).toEqual({ 'lead-dl': true, 'sdl-a': true, 'sdl-b': true });

      const evStartN6 = h2.boardEvents.length;
      failDirectSend = true;
      const failedDirect = await h2.hub.sendPeerMessage({
        senderSessionId: 'sdl-a',
        recipientSessionId: 'sdl-b',
        requestId: 'desktop-n6-fail',
        body: 'N6_FAIL_DIRECT',
      });
      expect(failedDirect.ok).toBe(false);
      await h2.flushHooks();
      failDirectSend = false;
      const n6QueueEvents = h2.boardEvents.slice(evStartN6).filter((e) => e.kind === 'queue_changed' && e.teamId === 'team-dl');
      expect(n6QueueEvents.length).toBeGreaterThan(0);
      const lqAfterN6 = await h2.ipc.getBoardLiveQueue({ teamId: 'team-dl', callerSessionId: 'lead-dl', callerRole: 'lead' }) as OrcaBoardLiveQueueResponse;
      expect(lqAfterN6.liveQueue.recipientBusyBySession['sdl-b']).toBe(false);

      const basis = await h2.hub.sendPeerMessage({
        senderSessionId: 'sdl-a',
        recipientSessionId: 'sdl-b',
        requestId: 'n5-basis',
        body: 'BASIS_FOR_N5',
      });
      expect(basis.ok).toBe(true);
      if (!basis.ok) throw new Error('basis failed');
      await h2.finishTurn('sdl-b');
      const report = await h2.hub.recordLeadReportAdoption({
        teamId: 'team-dl',
        reporterSessionId: 'sdl-b',
        leadSessionId: 'lead-dl',
        reportId: 'rep-n5',
        adoptedMessageIds: [basis.message.id],
      });
      expect(report.ok).toBe(true);
      if (!report.ok) throw new Error('report failed');

      h2.busySessions.add('lead-dl');
      h2.busySessions.add('sdl-b');
      const corr = await h2.hub.sendPeerMessage({
        senderSessionId: 'sdl-a',
        recipientSessionId: 'sdl-b',
        requestId: 'n5-corr',
        messageKind: 'correction',
        correctsMessageId: basis.message.id,
        body: 'FIX_FOR_N5',
      });
      expect(corr.ok).toBe(true);
      if (!corr.ok) throw new Error('corr failed');
      await h2.finishTurn('sdl-b');
      await h2.flushHooks();

      const snapBeforeN5 = await h2.ipc.getBoardSnapshot({
        teamId: 'team-dl',
        callerSessionId: 'lead-dl',
        callerRole: 'lead',
        includeLiveQueue: true,
      }) as OrcaBoardSnapshotResponse;
      readerState = applyBoardSnapshot(createEmptyOrcaBoardState(scope), snapBeforeN5);
      const leadNoticeId = h2.coordinator.getQueueControlSnapshot('lead-dl').pendingQueue.find((x) => x.clientId.startsWith('orca-peer-review:'))?.clientId;
      expect(leadNoticeId).toBeTruthy();

      const evStartN5 = h2.boardEvents.length;
      h2.rawDb.exec(
        `CREATE TEMP TRIGGER n5_block_review BEFORE UPDATE OF references_json ON main.orca_team_messages WHEN NEW.channel_kind='lead_report' BEGIN SELECT RAISE(ABORT, 'disk busy'); END`,
      );
      h2.coordinator.remove('lead-dl', leadNoticeId!);
      await h2.flushHooks();
      h2.rawDb.exec('DROP TRIGGER n5_block_review');

      const n5Deadline = performance.now() + 2_000;
      while (
        !h2.boardEvents.slice(evStartN5).some((e) => e.kind === 'message_changed' && e.teamId === 'team-dl')
      ) {
        if (performance.now() > n5Deadline) {
          throw new Error('timed out waiting for automatic N5 review-notice discard convergence');
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      const n5MsgEvents = h2.boardEvents.slice(evStartN5).filter((e) => e.kind === 'message_changed' && e.teamId === 'team-dl');
      expect(n5MsgEvents.length).toBeGreaterThan(0);

      const deltaN5 = await h2.ipc.syncBoardDelta({
        teamId: 'team-dl',
        callerSessionId: 'lead-dl',
        callerRole: 'lead',
        afterSeq: readerState.cursor!.afterSeq,
        accountScopeId: readerState.cursor!.accountScopeId,
        hostInstanceId: readerState.cursor!.hostInstanceId,
        dbInstanceId: readerState.cursor!.dbInstanceId,
        syncEpoch: readerState.cursor!.syncEpoch,
        teamCreatedAt: readerState.cursor!.teamCreatedAt,
        boardEpoch: readerState.cursor!.boardEpoch,
      }) as OrcaBoardDeltaResponse;
      readerState = applyBoardDelta(readerState, deltaN5);
      const fullReloadN5 = await h2.ipc.getBoardSnapshot({
        teamId: 'team-dl',
        callerSessionId: 'lead-dl',
        callerRole: 'lead',
        includeLiveQueue: true,
      }) as OrcaBoardSnapshotResponse;
      const pendingN5 = await h2.ipc.listPendingReviews({
        teamId: 'team-dl',
        callerSessionId: 'lead-dl',
        callerRole: 'lead',
      }) as OrcaBoardPendingReviewsResponse;

      expect(readerState.messagesById[report.message.id]?.reviewNotices?.[corr.message.id]?.lead?.state).toBe('rejected');
      expect(readerState.messagesById[report.message.id]?.reviewNotices?.[corr.message.id]?.lead?.errorCode).toBe('DELIVERY_REMOVED');
      expect(fullReloadN5.messages.find((m) => m.id === report.message.id)?.reviewNotices?.[corr.message.id]?.lead?.state).toBe('rejected');
      expect(pendingN5.reviews[0]?.receiptsByCorrectionId[corr.message.id]?.lead?.state).toBe('rejected');
      expect(h2.coordinator.getQueueControlSnapshot('lead-dl').pendingQueue.some((x) => x.clientId === leadNoticeId)).toBe(false);
    } finally {
      await h1?.dispose(true).catch(() => undefined);
      await h2?.dispose(true).catch(() => undefined);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('converges Desktop dispatchLive recipient busy state on real Session.send failures, successes, notices, direct sends, and feature-OFF controls', async () => {
    const createLiveLogger = () => {
      const logger = {
        trace() {},
        debug() {},
        info() {},
        warn() {},
        error() {},
        fatal() {},
        child() {
          return logger;
        },
      };
      return logger;
    };

    const createLiveCapabilities = (): Capabilities =>
      ({
        sameTurnSteer: { supported: true },
        switchModel: { supported: true },
        effort: { supported: false, reason: 'not-supported' },
        image: { supported: true },
        availableModels: [],
      }) as unknown as Capabilities;

    const createLiveStubHandle = (agentKind: AgentKind, model: string, onHandleSent?: () => void) => {
      let turnRunning = false;
      let currentModel = model;
      const sent: UserMessage[] = [];
      const handle: AgentSessionHandle = {
        id: `handle-${randomUUID().slice(0, 8)}`,
        agentKind,
        get model() {
          return currentModel;
        },
        async send(message: UserMessage) {
          turnRunning = true;
          sent.push(message);
          onHandleSent?.();
        },
        async steer() {},
        async setModel(nextModel: string) {
          currentModel = nextModel;
        },
        async abort() {
          turnRunning = false;
        },
        async close() {
          turnRunning = false;
        },
        isTurnRunning() {
          return turnRunning;
        },
        getUsageSnapshot() {
          return { tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 };
        },
        async *events(): AsyncIterable<AgentEvent> {
          await new Promise(() => {});
        },
        setInteractionResolver() {},
      };
      return {
        handle,
        sent,
        setTurnRunning(running: boolean) {
          turnRunning = running;
        },
      };
    };

    const createRealDesktopLiveHarness = (liveOpts: {
      wireOnDirectSendSettled: boolean;
      envValue?: string | undefined;
      settingsFilePath?: string;
      beforeTurnForSession: (sid: string) => Promise<void>;
      onHandleSent?: (sid: string) => void;
    }) => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-pr5-desktop-live-n6-'));
      const dbPath = path.join(tempDir, 'cindy.db');
      const settingsDir = path.join(tempDir, 'settings');
      fs.mkdirSync(settingsDir, { recursive: true });
      const { rawDb, dbClient } = createMigratedSqlite(dbPath);
      setCurrentDbClient(dbClient, 'acct-desktop-live-n6');

      let envValue: string | undefined = liveOpts.envValue === undefined ? '1' : liveOpts.envValue;
      const settingsService = createOrcaPeerCollabSettingsService({
        getFilePath: () => path.join(settingsDir, 'orca-peer-collab-settings.json'),
        getEnvValue: () => envValue,
      });
      if (envValue === '1') {
        settingsService.setEnabled(true);
      }

      const calls = { live: 0, internal: 0, bySession: {} as Record<string, number> };
      const boardEvents: OrcaBoardChangeEvent[] = [];
      const pendingHooks = new Set<Promise<unknown>>();
      const trackHook = <T>(p: Promise<T>): Promise<T> => {
        pendingHooks.add(p);
        void p.finally(() => pendingHooks.delete(p));
        return p;
      };

      const tracker = new DesktopTurnActivityTracker();
      const sessions = new Map<string, CoreSession>();
      const handles = new Map<string, ReturnType<typeof createLiveStubHandle>>();
      let hubRef: ReturnType<typeof createOrcaPeerCollabHub> | null = null;

      tracker.addSessionTurnObserver((sid) => {
        if (hubRef?.isEnabled()) {
          void trackHook(hubRef.notifyQueueSessionChanged(sid).catch(() => undefined));
        }
      });

      const sessionOf = (sid: string): CoreSession => {
        const existing = sessions.get(sid);
        if (existing) return existing;
        const stub = createLiveStubHandle('claude-code', 'claude-sonnet-4-6', () => {
          liveOpts.onHandleSent?.(sid);
        });
        const sess = new CoreSession({
          id: sid,
          agentKind: 'claude-code',
          workDir: tempDir,
          handle: stub.handle,
          capabilities: createLiveCapabilities(),
          logger: createLiveLogger(),
          beforeTurn: async () => {
            calls.live += 1;
            calls.bySession[sid] = (calls.bySession[sid] ?? 0) + 1;
            await liveOpts.beforeTurnForSession(sid);
          },
        });
        handles.set(sid, stub);
        sessions.set(sid, sess);
        return sess;
      };

      const persistUserMessage = async (sid: string, clientId: string, content: string) => {
        rawDb
          .prepare(
            `INSERT OR IGNORE INTO messages (id, session_id, client_id, role, content, agent_meta, created_at)
             VALUES (?, ?, ?, 'user', ?, ?, ?)`,
          )
          .run(randomUUID(), sid, clientId, content, JSON.stringify({ delivery: 'turn', peerHandoffConfirmed: true }), Date.now());
      };

      const coordinator = new AgentInputCoordinator({
        isOrcaPeerCollabEnabled: () => settingsService.isEffectiveEnabled(),
        isTurnRunning: (sid) => tracker.isSessionTurnDispatchBoundaryBusy(sid) || sessionOf(sid).isTurnRunning(),
        isLiveTurnRunning: (sid) => sessionOf(sid).isTurnRunning(),
        hasPendingInteraction: () => false,
        getSdkSessionId: async (sid) => `sdk-${sid}`,
        getAgentKind: () => 'claude-code',
        closeSessionForRebuild: async () => undefined,
        getTurnSessionIdentity: (sid) => ({ id: sid }),
        getTurnGeneration: () => 1,
        supportsSameTurnSteer: () => true,
        emitProjection: (projection) => {
          if (hubRef?.isEnabled()) {
            void trackHook(hubRef.notifyQueueSessionChanged(projection.sessionId).catch(() => undefined));
          }
        },
        sendToAgent: async () => {
          throw new Error('UNEXPECTED_COORDINATOR_SEND_TO_AGENT');
        },
        steerToAgent: async () => {
          throw new Error('UNEXPECTED_STEER');
        },
        createUserMessage: async (sid, msg) => {
          const cid = typeof msg.clientId === 'string' ? msg.clientId : randomUUID();
          await persistUserMessage(sid, cid, typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content));
          return { id: cid } as never;
        },
        touchUserSend: async () => undefined,
        abortSession: async () => undefined,
        persistQueueSnapshot: (sid, items, stopped, paused) => saveAgentInputQueueSnapshot(sid, items, stopped, paused),
        awaitQueuePersistence: awaitAgentInputQueueSnapshotPersistence,
        loadQueueSnapshot: (sid) => loadAgentInputQueueSnapshotState(sid),
        getPersistedClientIds: getPersistedInputClientIds,
        readPersistedInputReceipts: readPersistedInputReceiptStates,
        verifyRestoredPeerQueueItems: (sid, items) => hubRef ? hubRef.verifyRestoredPeerQueueItems(sid, items) : Promise.resolve(new Map()),
        validatePeerDequeue: (sid, item, mode) =>
          hubRef ? trackHook(hubRef.validatePeerDequeue(sid, item, mode)) : Promise.resolve({ action: 'allow' as const }),
        onDispatchedUserTurn: async (sid, item) => {
          if (hubRef) await trackHook(hubRef.confirmPeerMessageDelivered({ sessionId: sid, item, mode: 'turn' }).catch(() => undefined));
        },
        onQueueRestored: (sid) => {
          if (hubRef?.isEnabled()) {
            void trackHook(hubRef.notifyQueueSessionChanged(sid).catch(() => undefined));
          }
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
        getLiveSession: (sid) => sessionOf(sid) as never,
        withSendToSessionLock: desktopWithSendToSessionLock,
        hasSendToSessionLock: desktopHasSendToSessionLock,
        ...(liveOpts.wireOnDirectSendSettled
          ? {
              onDirectSendSettled: (sid: string) => {
                if (hubRef?.isEnabled()) {
                  void trackHook(hubRef.notifyQueueSessionChanged(sid).catch(() => undefined));
                }
              },
            }
          : {}),
        steerControlInputWithOutcome: (sid, item, expectedTurn) => coordinator.steerControlInputWithOutcome(sid, { item }, expectedTurn),
        checkPeerDeliveryReceipt: (sid, clientId) => coordinator.checkPeerDeliveryReceipt(sid, clientId),
        shouldQueueNewTurn: (sid) => coordinator.shouldQueueNewTurn(sid) || sessionOf(sid).isTurnRunning(),
        buildCreateOptsForQueuedSession: async (sid) => ({
          id: sid,
          agentKind: 'claude-code',
          workingDir: tempDir,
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
        sendToSessionInternal: async () => {
          calls.internal += 1;
          throw new Error('WRONG_ROUTE_HOST_SEND_TRANSACTION');
        },
        createDbMessage: async (sid, msg) => {
          await persistUserMessage(sid, msg.clientId, msg.content);
        },
        beginDirectTurnChangeSet: async () => undefined,
        abortDirectTurnChangeSet: () => undefined,
        resolveWorkerSenderLabel: async (_w, fallback) => fallback,
        isSessionRunningError: () => false,
      });

      const store = createOrcaPeerCollabStore();
      const hub = createOrcaPeerCollabHub({
        store,
        isEnabled: () => settingsService.isEffectiveEnabled(),
        getEnvMode: () => resolveOrcaPeerCollabEnvMode(envValue),
        getDisableEpoch: () => settingsService.getDisableEpoch(),
        getDisableEpochState: () => settingsService.getDisableEpochState(),
        getAccountScopeId: () => 'acct-desktop-live-n6',
        onBoardChanged: (event) => {
          boardEvents.push(event);
        },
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
            meta: { source: 'test/desktop-live-n6', context: `${params.senderSessionId}->${params.targetSessionId}` },
          }),
        dispatchHostNotice: (params) =>
          dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
            targetSessionId: params.targetSessionId,
            rawContent: params.rawContent,
            initialTaskClientId: params.clientId,
            source: params.targetRole === 'lead' ? 'worker' : 'lead',
            senderLabel: params.senderLabel,
            ...(params.senderSessionId ? { senderSessionId: params.senderSessionId } : {}),
            followUpEvent: { agentText: params.agentText, preserveTools: true },
            meta: { source: 'test/desktop-live-n6-notice', context: params.context },
          }),
        isSessionWorking: (sid) => tracker.isSessionInTurn(sid) || Boolean(coordinator.getProjection(sid).turnInProgress),
        resumeWorkerQueueForRecovery: (sid) => coordinator.resumeRestoredQueueForStartup(sid),
        awaitQueuePersistence: awaitAgentInputQueueSnapshotPersistence,
      });
      hubRef = hub;

      const ipc = createOrcaPeerCollabIpcCore({
        getHub: () => hub,
        getSettingsService: () => settingsService,
      });

      return {
        rawDb,
        tempDir,
        settingsDir,
        coordinator,
        dispatcher,
        hub,
        ipc,
        tracker,
        handles,
        calls,
        boardEvents,
        setEnvValue(next: string | undefined) {
          envValue = next;
        },
        async flushHooks() {
          await new Promise<void>((resolve) => setImmediate(resolve));
          while (pendingHooks.size > 0) {
            await Promise.allSettled([...pendingHooks]);
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
        },
        async dispose() {
          await this.flushHooks();
          hub.dispose();
          for (const sess of sessions.values()) {
            await sess.close().catch(() => undefined);
          }
          clearCurrentDbClient(dbClient);
          await dbClient.dispose();
          fs.rmSync(tempDir, { recursive: true, force: true });
        },
      };
    };

    const makeBoardSubscriber = async (
      h: ReturnType<typeof createRealDesktopLiveHarness>,
      teamId: string,
      leadSessionId: string,
    ) => {
      const scope = {
        accountScopeId: 'acct-desktop-live-n6',
        teamId,
        callerSessionId: leadSessionId,
        callerRole: 'lead' as const,
        channelKind: null as null,
      };
      const snap = await h.ipc.getBoardSnapshot({
        teamId,
        callerSessionId: leadSessionId,
        callerRole: 'lead',
        includeLiveQueue: true,
      }) as OrcaBoardSnapshotResponse;
      let state = applyBoardSnapshot(createEmptyOrcaBoardState(scope), snap);
      let cursorIndex = h.boardEvents.length;
      const readAuthoritativeBusy = async (sid: string) => {
        const res = await h.ipc.getBoardLiveQueue({
          teamId,
          callerSessionId: leadSessionId,
          callerRole: 'lead',
        }) as OrcaBoardLiveQueueResponse;
        return res.liveQueue.recipientBusyBySession[sid];
      };
      const consumeEvents = async (targetSid: string) => {
        await h.flushHooks();
        const events: string[] = [];
        while (cursorIndex < h.boardEvents.length) {
          const ev = h.boardEvents[cursorIndex++]!;
          events.push(ev.kind);
          const action = decideBoardEventAction(state, ev);
          if (action === 'refresh_live_queue') {
            const lq = await h.ipc.getBoardLiveQueue({
              teamId,
              callerSessionId: leadSessionId,
              callerRole: 'lead',
            }) as OrcaBoardLiveQueueResponse;
            state = applyBoardLiveQueueOverlay(state, lq.liveQueue);
          } else if (action === 'sync_delta' && state.cursor) {
            const delta = await h.ipc.syncBoardDelta({
              teamId,
              callerSessionId: leadSessionId,
              callerRole: 'lead',
              afterSeq: state.cursor.afterSeq,
              accountScopeId: state.cursor.accountScopeId,
              hostInstanceId: state.cursor.hostInstanceId,
              dbInstanceId: state.cursor.dbInstanceId,
              syncEpoch: state.cursor.syncEpoch,
              teamCreatedAt: state.cursor.teamCreatedAt,
              boardEpoch: state.cursor.boardEpoch,
            }) as OrcaBoardDeltaResponse;
            state = applyBoardDelta(state, delta);
          }
        }
        return {
          events,
          shown: state.liveQueue?.recipientBusyBySession[targetSid],
          now: await readAuthoritativeBusy(targetSid),
        };
      };
      return { consumeEvents, readAuthoritativeBusy };
    };

    for (const announceChanges of [true, false]) {
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let unblock!: () => void;
      const release = new Promise<void>((resolve) => {
        unblock = resolve;
      });
      const h = createRealDesktopLiveHarness({
        wireOnDirectSendSettled: false,
        beforeTurnForSession: async (sid) => {
          if (announceChanges) h.tracker.setSessionInTurn(sid, true);
          entered();
          await release;
          if (announceChanges) h.tracker.setSessionInTurn(sid, false);
          throw new Error('controlled beforeTurn rejection');
        },
      });
      try {
        seedTeam(h.rawDb, 'tm-n6', 'ld-n6', [
          { workerId: 'wa', sessionId: 's1-n6', label: 'A' },
          { workerId: 'wb', sessionId: 's2-n6', label: 'B' },
        ]);
        await h.ipc.setTeamLinks({
          teamId: 'tm-n6',
          actor: 'user',
          changes: [{ memberASessionId: 's1-n6', memberBSessionId: 's2-n6', action: 'connect' }],
        });
        for (const sid of ['ld-n6', 's1-n6', 's2-n6']) {
          await h.coordinator.ensureQueueRestored(sid);
        }
        await h.flushHooks();
        const subscriber = await makeBoardSubscriber(h, 'tm-n6', 'ld-n6');

        const sendPromise = h.hub.sendPeerMessage({
          senderSessionId: 's1-n6',
          recipientSessionId: 's2-n6',
          requestId: `req-n6-${String(announceChanges)}`,
          body: 'DESKTOP_LIVE_N6_FAIL',
        });
        await started;
        h.coordinator.setInteractionLock('s1-n6', 'probe', true);
        const during = await subscriber.consumeEvents('s2-n6');
        expect(during.shown).toBe(true);
        expect(during.now).toBe(true);

        unblock();
        const outcome = await sendPromise;
        expect(outcome.ok).toBe(false);
        const after = await subscriber.consumeEvents('s2-n6');
        expect(h.calls).toEqual({ live: 1, internal: 0, bySession: { 's2-n6': 1 } });
        expect(after.events).toContain('queue_changed');
        expect(after.shown).toBe(false);
        expect(after.now).toBe(false);
      } finally {
        unblock();
        await h.dispose();
      }
    }

    {
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let unblock!: () => void;
      const release = new Promise<void>((resolve) => {
        unblock = resolve;
      });
      const h = createRealDesktopLiveHarness({
        wireOnDirectSendSettled: true,
        beforeTurnForSession: async () => {
          entered();
          await release;
        },
        onHandleSent: (sid) => {
          h.tracker.setSessionInTurn(sid, true);
        },
      });
      try {
        seedTeam(h.rawDb, 'tm-ok', 'ld-ok', [
          { workerId: 'wa', sessionId: 's1-ok', label: 'A' },
          { workerId: 'wb', sessionId: 's2-ok', label: 'B' },
        ]);
        await h.ipc.setTeamLinks({
          teamId: 'tm-ok',
          actor: 'user',
          changes: [{ memberASessionId: 's1-ok', memberBSessionId: 's2-ok', action: 'connect' }],
        });
        for (const sid of ['ld-ok', 's1-ok', 's2-ok']) {
          await h.coordinator.ensureQueueRestored(sid);
        }
        await h.flushHooks();
        const subscriber = await makeBoardSubscriber(h, 'tm-ok', 'ld-ok');

        const sendPromise = h.hub.sendPeerMessage({
          senderSessionId: 's1-ok',
          recipientSessionId: 's2-ok',
          requestId: 'req-live-ok',
          body: 'DESKTOP_LIVE_OK',
        });
        await started;
        unblock();
        const outcome = await sendPromise;
        expect(outcome.ok).toBe(true);
        if (outcome.ok) expect(outcome.dispatchMode).toBe('dispatched');
        const whileRunning = await subscriber.consumeEvents('s2-ok');
        expect(h.calls).toEqual({ live: 1, internal: 0, bySession: { 's2-ok': 1 } });
        expect(whileRunning.shown).toBe(true);
        expect(whileRunning.now).toBe(true);

        h.handles.get('s2-ok')!.setTurnRunning(false);
        h.tracker.setSessionInTurn('s2-ok', false);
        const afterEnd = await subscriber.consumeEvents('s2-ok');
        expect(afterEnd.events).toContain('queue_changed');
        expect(afterEnd.shown).toBe(false);
        expect(afterEnd.now).toBe(false);
      } finally {
        unblock();
        await h.dispose();
      }
    }

    {
      let leadEntered!: () => void;
      const leadStarted = new Promise<void>((resolve) => {
        leadEntered = resolve;
      });
      let unblockLead!: () => void;
      const releaseLead = new Promise<void>((resolve) => {
        unblockLead = resolve;
      });
      let failLeadNotice = false;
      const h = createRealDesktopLiveHarness({
        wireOnDirectSendSettled: false,
        beforeTurnForSession: async (sid) => {
          if (sid === 'ld-nt' && failLeadNotice) {
            leadEntered();
            await releaseLead;
            throw new Error('lead notice beforeTurn failed');
          }
        },
        onHandleSent: (sid) => {
          h.tracker.setSessionInTurn(sid, true);
        },
      });
      try {
        seedTeam(h.rawDb, 'tm-nt', 'ld-nt', [
          { workerId: 'wa', sessionId: 's1-nt', label: 'A' },
          { workerId: 'wb', sessionId: 's2-nt', label: 'B' },
        ]);
        await h.ipc.setTeamLinks({
          teamId: 'tm-nt',
          actor: 'user',
          changes: [{ memberASessionId: 's1-nt', memberBSessionId: 's2-nt', action: 'connect' }],
        });
        for (const sid of ['ld-nt', 's1-nt', 's2-nt']) {
          await h.coordinator.ensureQueueRestored(sid);
        }
        const basis = await h.hub.sendPeerMessage({
          senderSessionId: 's1-nt',
          recipientSessionId: 's2-nt',
          requestId: 'nt-basis',
          body: 'BASIS_FOR_NOTICE',
        });
        expect(basis.ok).toBe(true);
        if (!basis.ok) throw new Error('basis failed');
        h.handles.get('s2-nt')!.setTurnRunning(false);
        h.tracker.setSessionInTurn('s2-nt', false);
        const report = await h.hub.recordLeadReportAdoption({
          teamId: 'tm-nt',
          reporterSessionId: 's2-nt',
          leadSessionId: 'ld-nt',
          reportId: 'rep-nt',
          adoptedMessageIds: [basis.message.id],
        });
        expect(report.ok).toBe(true);
        await h.flushHooks();
        const subscriber = await makeBoardSubscriber(h, 'tm-nt', 'ld-nt');

        failLeadNotice = true;
        const corrPromise = h.hub.sendPeerMessage({
          senderSessionId: 's1-nt',
          recipientSessionId: 's2-nt',
          requestId: 'nt-corr',
          messageKind: 'correction',
          correctsMessageId: basis.message.id,
          body: 'CORRECTION_FOR_NOTICE',
        });
        await leadStarted;
        h.coordinator.setInteractionLock('s1-nt', 'probe-notice', true);
        const during = await subscriber.consumeEvents('ld-nt');
        expect(during.shown).toBe(true);
        expect(during.now).toBe(true);

        unblockLead();
        const corr = await corrPromise;
        expect(corr.ok).toBe(true);
        const after = await subscriber.consumeEvents('ld-nt');
        expect(h.calls.internal).toBe(0);
        expect(h.calls.bySession['ld-nt']).toBeGreaterThanOrEqual(1);
        expect(after.events).toContain('queue_changed');
        expect(after.shown).toBe(false);
        expect(after.now).toBe(false);
      } finally {
        unblockLead();
        await h.dispose();
      }
    }

    {
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let unblock!: () => void;
      const release = new Promise<void>((resolve) => {
        unblock = resolve;
      });
      const h = createRealDesktopLiveHarness({
        wireOnDirectSendSettled: true,
        beforeTurnForSession: async () => {
          entered();
          await release;
          throw new Error('non-peer direct beforeTurn failed');
        },
      });
      try {
        seedTeam(h.rawDb, 'tm-np', 'ld-np', [
          { workerId: 'wa', sessionId: 's1-np', label: 'A' },
          { workerId: 'wb', sessionId: 's2-np', label: 'B' },
        ]);
        for (const sid of ['ld-np', 's1-np', 's2-np']) {
          await h.coordinator.ensureQueueRestored(sid);
        }
        await h.flushHooks();
        const subscriber = await makeBoardSubscriber(h, 'tm-np', 'ld-np');

        const sendPromise = h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
          targetSessionId: 's2-np',
          rawContent: 'LEAD_TO_WORKER_TASK',
          source: 'lead',
          senderLabel: 'Lead',
          senderSessionId: 'ld-np',
          meta: { source: 'test/non-peer-direct', context: 'ld-np->s2-np' },
        });
        await started;
        h.coordinator.setInteractionLock('s1-np', 'probe-non-peer', true);
        const during = await subscriber.consumeEvents('s2-np');
        expect(during.shown).toBe(true);
        expect(during.now).toBe(true);

        unblock();
        const outcome = await sendPromise;
        expect(outcome.ok).toBe(false);
        const after = await subscriber.consumeEvents('s2-np');
        expect(h.calls).toEqual({ live: 1, internal: 0, bySession: { 's2-np': 1 } });
        expect(after.events).toContain('queue_changed');
        expect(after.shown).toBe(false);
        expect(after.now).toBe(false);
      } finally {
        unblock();
        await h.dispose();
      }
    }

    {
      let shouldFail = false;
      const h = createRealDesktopLiveHarness({
        wireOnDirectSendSettled: true,
        envValue: '0',
        beforeTurnForSession: async () => {
          if (shouldFail) throw new Error('off-control beforeTurn failed');
        },
        onHandleSent: (sid) => {
          h.tracker.setSessionInTurn(sid, true);
        },
      });
      const readFileSpy = vi.spyOn(fs, 'readFileSync');
      try {
        seedTeam(h.rawDb, 'tm-off', 'ld-off', [
          { workerId: 'wa', sessionId: 's1-off', label: 'A' },
          { workerId: 'wb', sessionId: 's2-off', label: 'B' },
        ]);
        for (const sid of ['ld-off', 's1-off', 's2-off']) {
          await h.coordinator.ensureQueueRestored(sid);
        }
        readFileSpy.mockClear();

        const okRes = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
          targetSessionId: 's2-off',
          rawContent: 'OFF_CONTROL_OK',
          source: 'lead',
          senderLabel: 'Lead',
          senderSessionId: 'ld-off',
          meta: { source: 'test/off-control', context: 'ok' },
        });
        expect(okRes.ok).toBe(true);
        if (okRes.ok) expect(okRes.mode).toBe('dispatched');
        h.handles.get('s2-off')!.setTurnRunning(false);
        h.tracker.setSessionInTurn('s2-off', false);

        shouldFail = true;
        const failRes = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
          targetSessionId: 's2-off',
          rawContent: 'OFF_CONTROL_FAIL',
          source: 'lead',
          senderLabel: 'Lead',
          senderSessionId: 'ld-off',
          meta: { source: 'test/off-control', context: 'fail' },
        });
        expect(failRes.ok).toBe(false);
        await h.flushHooks();

        expect(h.calls).toEqual({ live: 2, internal: 0, bySession: { 's2-off': 2 } });
        expect(h.boardEvents).toHaveLength(0);
        const settingsReads = readFileSpy.mock.calls.filter(([filePath]) =>
          String(filePath).includes('orca-peer-collab'),
        );
        expect(settingsReads).toHaveLength(0);
      } finally {
        readFileSpy.mockRestore();
        await h.dispose();
      }
    }
  });

  it('enforces per-pair preconditions and exact same-snapshot disconnect preview across TOCTOU races, handoffs, unrestored queues, failure fail-closed, and legacy compatibility', async () => {
    const pairKey = (a: string, b: string) => (a < b ? `${a}::${b}` : `${b}::${a}`);
    const chSnap = 'maker:orca-peer-collab:get-board-snapshot';
    const chLinks = 'maker:orca-peer-collab:set-team-links';

    for (const scenario of [
      'clean',
      'other-pair',
      'arrival',
      'same-count-swap',
      'reconnect',
      'arrival-and-second-change',
      'decision-source-changed',
      'entered-handoff-after-preview',
      'orphaned-pending-uncertain',
    ] as const) {
      const voidNotices: unknown[] = [];
      let failPersistenceFor: string | null = null;
      const h = createDesktopBoardApiHarness({
        awaitQueuePersistence: async (sid) => {
          if (failPersistenceFor === sid) throw new Error('disk write failed');
        },
        onVoidNotices: (notices) => {
          voidNotices.push(...notices);
        },
      });
      try {
        seedTeam(h.rawDb, 'tm-pc', 'ld-pc', [
          { workerId: 'wa', sessionId: 's-a', label: 'A' },
          { workerId: 'wb', sessionId: 's-b', label: 'B' },
          { workerId: 'wc', sessionId: 's-c', label: 'C' },
          { workerId: 'wd', sessionId: 's-d', label: 'D' },
        ]);
        for (const sid of ['ld-pc', 's-a', 's-b', 's-c', 's-d']) {
          await h.coordinator.ensureQueueRestored(sid);
        }
        h.busySessions.add('s-b');
        h.busySessions.add('s-d');

        const initActor = scenario === 'decision-source-changed' ? 'lead' : 'user';
        const initConn = await h.ipc.setTeamLinks({
          teamId: 'tm-pc',
          actor: initActor,
          changes: [{ memberASessionId: 's-a', memberBSessionId: 's-b', action: 'connect' }],
        });
        expect(initConn.ok).toBe(true);
        assertIpcSchema(chLinks, initConn);
        if (initConn.ok) expect(initConn.preconditionsEnforced).toBeUndefined();

        const queuePeerMsg = async (sender: string, recipient: string, reqId: string) => {
          const sent = await h.hub.sendPeerMessage({
            senderSessionId: sender,
            recipientSessionId: recipient,
            requestId: reqId,
            body: `msg ${reqId}`,
          });
          expect(sent.ok).toBe(true);
          return sent.ok ? sent.message.id : '';
        };

        let m1Id = '';
        if (['clean', 'other-pair', 'same-count-swap', 'entered-handoff-after-preview'].includes(scenario)) {
          m1Id = await queuePeerMsg('s-a', 's-b', 'req-m1');
        }

        const snapBefore = await h.ipc.getBoardSnapshot({
          teamId: 'tm-pc',
          callerSessionId: 'ld-pc',
          callerRole: 'lead',
          channelKind: 'peer',
          limit: 10,
          includeLinks: true,
          includeDisconnectPreview: true,
        });
        assertIpcSchema(chSnap, snapBefore);
        expect(snapBefore.ok).toBe(true);
        if (!snapBefore.ok) throw new Error('expected snapshot');

        const abKey = pairKey('s-a', 's-b');
        const abLink = snapBefore.links.find(
          (l) => pairKey(l.memberASessionId, l.memberBSessionId) === abKey,
        )!;
        const abPreview = snapBefore.disconnectPreviewByPair?.[abKey];
        expect(abPreview).toBeDefined();
        expect(abPreview!.voidableMessageIds).toEqual(m1Id ? [m1Id] : []);
        expect(abPreview!.uncertainMessageIds).toEqual([]);

        let m2Id = '';
        if (scenario === 'other-pair') {
          const cdConn = await h.ipc.setTeamLinks({
            teamId: 'tm-pc',
            actor: 'user',
            changes: [{ memberASessionId: 's-c', memberBSessionId: 's-d', action: 'connect' }],
          });
          expect(cdConn.ok).toBe(true);
          await queuePeerMsg('s-c', 's-d', 'req-cd-unrelated');
        } else if (scenario === 'arrival' || scenario === 'arrival-and-second-change') {
          m2Id = await queuePeerMsg('s-a', 's-b', 'req-m2');
        } else if (scenario === 'same-count-swap') {
          const cancelled = await h.hub.cancelPeerQueuedMessage({
            callerSessionId: 's-a',
            targetSessionId: 's-b',
            messageId: m1Id,
          });
          expect(cancelled.ok).toBe(true);
          m2Id = await queuePeerMsg('s-a', 's-b', 'req-m2-swap');
        } else if (scenario === 'reconnect') {
          expect(
            (await h.ipc.setTeamLinks({
              teamId: 'tm-pc',
              actor: 'user',
              changes: [{ memberASessionId: 's-a', memberBSessionId: 's-b', action: 'disconnect' }],
            })).ok,
          ).toBe(true);
          expect(
            (await h.ipc.setTeamLinks({
              teamId: 'tm-pc',
              actor: 'user',
              changes: [{ memberASessionId: 's-a', memberBSessionId: 's-b', action: 'connect' }],
            })).ok,
          ).toBe(true);
        } else if (scenario === 'decision-source-changed') {
          expect(
            (await h.ipc.setTeamLinks({
              teamId: 'tm-pc',
              actor: 'user',
              changes: [{ memberASessionId: 's-a', memberBSessionId: 's-b', action: 'connect' }],
            })).ok,
          ).toBe(true);
        } else if (scenario === 'entered-handoff-after-preview') {
          h.rawDb
            .prepare(
              `INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at)
               VALUES (?, 's-b', ?, 'user', 'handed off', ?, ?)`,
            )
            .run(randomUUID(), m1Id, JSON.stringify({ peerHandoffConfirmed: true }), Date.now());
        } else if (scenario === 'orphaned-pending-uncertain') {
          const orphanRes = await h.store.reservePeerMessage({
            id: 'm-orphan-pending',
            teamId: 'tm-pc',
            senderSessionId: 's-a',
            recipientSessionId: 's-b',
            requestId: 'req-orphan',
            messageKind: 'request',
            expectsReply: true,
            body: 'orphan pending',
            deliveryMode: 'queue',
          });
          expect(orphanRes.ok).toBe(true);
        }

        const eventsBefore = h.boardEvents.length;
        const noticesBefore = voidNotices.length;
        const changes =
          scenario === 'arrival-and-second-change'
            ? [
                {
                  memberASessionId: 's-c',
                  memberBSessionId: 's-d',
                  action: 'connect' as const,
                  expectedLink: { status: 'none' as const, linkEpoch: 0, decisionSource: null },
                },
                {
                  memberASessionId: 's-a',
                  memberBSessionId: 's-b',
                  action: 'disconnect' as const,
                  expectedLink: {
                    status: abLink.status,
                    linkEpoch: abLink.linkEpoch,
                    decisionSource: abLink.decisionSource,
                  },
                  expectedVoidableMessageIds: abPreview!.voidableMessageIds,
                  expectedUncertainMessageIds: abPreview!.uncertainMessageIds,
                },
              ]
            : [
                {
                  memberASessionId: 's-a',
                  memberBSessionId: 's-b',
                  action: 'disconnect' as const,
                  expectedLink: {
                    status: abLink.status,
                    linkEpoch: abLink.linkEpoch,
                    decisionSource: abLink.decisionSource,
                  },
                  expectedVoidableMessageIds: abPreview!.voidableMessageIds,
                  expectedUncertainMessageIds: abPreview!.uncertainMessageIds,
                },
              ];

        const writeRes = await h.ipc.setTeamLinks({
          teamId: 'tm-pc',
          actor: 'user',
          changes,
        });
        assertIpcSchema(chLinks, writeRes);

        if (scenario === 'clean' || scenario === 'other-pair') {
          expect(writeRes.ok).toBe(true);
          if (writeRes.ok) {
            expect(writeRes.preconditionsEnforced).toBe(true);
            expect(writeRes.voidedMessageIds).toEqual([m1Id]);
          }
          if (scenario === 'other-pair') {
            const linksAfter = await h.store.listLinks({ teamId: 'tm-pc' });
            expect(
              linksAfter.find((l) => pairKey(l.memberASessionId, l.memberBSessionId) === pairKey('s-c', 's-d'))
                ?.status,
            ).toBe('active');
          }
        } else {
          expect(writeRes.ok).toBe(false);
          if (!writeRes.ok) {
            expect(writeRes.errorCode).toBe('PRECONDITION_CONFLICT');
            expect(writeRes.conflicts?.length).toBeGreaterThanOrEqual(1);
            const conflict = writeRes.conflicts!.find((c) => c.pairKey === abKey);
            expect(conflict).toBeDefined();
            if (scenario === 'reconnect') {
              expect(conflict!.reason).toBe('link_changed');
              expect(conflict!.actualLink.linkEpoch).toBe(3);
            } else if (scenario === 'decision-source-changed') {
              expect(conflict!.reason).toBe('link_changed');
              expect(conflict!.actualLink.decisionSource).toBe('user');
            } else if (scenario === 'arrival' || scenario === 'arrival-and-second-change' || scenario === 'same-count-swap') {
              expect(conflict!.reason).toBe('disconnect_impact_changed');
              expect(conflict!.actualVoidableMessageIds).toEqual([m2Id]);
              expect(
                h.coordinator.getQueueControlSnapshot('s-b').pendingQueue.some((q) => q.clientId === m2Id),
              ).toBe(true);
            } else if (scenario === 'entered-handoff-after-preview') {
              expect(conflict!.reason).toBe('disconnect_impact_changed');
              expect(conflict!.actualVoidableMessageIds).toEqual([]);
              const row = h.rawDb
                .prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`)
                .get(m1Id) as { delivery_status: string };
              expect(row.delivery_status).toBe('queued');
            } else if (scenario === 'orphaned-pending-uncertain') {
              expect(conflict!.reason).toBe('disconnect_impact_changed');
              expect(conflict!.actualUncertainMessageIds).toEqual(['m-orphan-pending']);
              const row = h.rawDb
                .prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = 'm-orphan-pending'`)
                .get() as { delivery_status: string };
              expect(row.delivery_status).toBe('pending');
            }
          }
          expect(h.boardEvents.slice(eventsBefore)).toHaveLength(0);
          expect(voidNotices.slice(noticesBefore)).toHaveLength(0);
          const linksAfter = await h.store.listLinks({ teamId: 'tm-pc' });
          expect(
            linksAfter.find((l) => pairKey(l.memberASessionId, l.memberBSessionId) === abKey)?.status,
          ).toBe('active');
          if (scenario === 'arrival-and-second-change') {
            expect(
              linksAfter.find((l) => pairKey(l.memberASessionId, l.memberBSessionId) === pairKey('s-c', 's-d')),
            ).toBeUndefined();
          }
        }
      } finally {
        await h.dispose();
      }
    }

    {
      let failPersist = false;
      const h = createDesktopBoardApiHarness({
        awaitQueuePersistence: async () => {
          if (failPersist) throw new Error('pending queue write failed');
        },
      });
      try {
        seedTeam(h.rawDb, 'tm-pc2', 'ld-pc2', [
          { workerId: 'wa', sessionId: 's-a', label: 'A' },
          { workerId: 'wb', sessionId: 's-b', label: 'B' },
          { workerId: 'wc', sessionId: 's-c', label: 'C' },
          { workerId: 'wd', sessionId: 's-d', label: 'D' },
        ]);
        expect(
          (await h.ipc.setTeamLinks({
            teamId: 'tm-pc2',
            actor: 'user',
            changes: [
              { memberASessionId: 's-a', memberBSessionId: 's-b', action: 'connect' },
              { memberASessionId: 's-c', memberBSessionId: 's-d', action: 'connect' },
            ],
          })).ok,
        ).toBe(true);

        const swappedDup = await h.ipc.setTeamLinks({
          teamId: 'tm-pc2',
          actor: 'user',
          changes: [
            { memberASessionId: 's-a', memberBSessionId: 's-b', action: 'disconnect' },
            { memberASessionId: 's-b', memberBSessionId: 's-a', action: 'disconnect' },
          ],
        });
        expect(swappedDup.ok).toBe(false);
        if (!swappedDup.ok) expect(swappedDup.errorCode).toBe('DUPLICATE_PAIR');

        expect(
          (await h.store.reservePeerMessage({
            id: 'm-cold-old',
            teamId: 'tm-pc2',
            senderSessionId: 's-a',
            recipientSessionId: 's-b',
            requestId: 'req-cold-old',
            messageKind: 'request',
            expectsReply: true,
            body: 'old unrestored queued',
            deliveryMode: 'queue',
            now: 1_700_000_001_000,
          })).ok,
        ).toBe(true);
        expect(
          (await h.store.finalizeDelivery({ id: 'm-cold-old', nextStatus: 'queued', now: 1_700_000_001_000 })).ok,
        ).toBe(true);
        expect(
          (await h.store.reservePeerMessage({
            id: 'm-cold-unconfirmed',
            teamId: 'tm-pc2',
            senderSessionId: 's-a',
            recipientSessionId: 's-b',
            requestId: 'req-cold-unconfirmed',
            messageKind: 'request',
            expectsReply: true,
            body: 'unconfirmed batch item',
            deliveryMode: 'queue',
            now: 1_700_000_001_100,
          })).ok,
        ).toBe(true);
        expect(
          (await h.store.finalizeDelivery({
            id: 'm-cold-unconfirmed',
            nextStatus: 'queued',
            now: 1_700_000_001_100,
          })).ok,
        ).toBe(true);
        expect(
          (await h.store.reservePeerMessage({
            id: 'm-cold-handed',
            teamId: 'tm-pc2',
            senderSessionId: 's-a',
            recipientSessionId: 's-b',
            requestId: 'req-cold-handed',
            messageKind: 'request',
            expectsReply: true,
            body: 'already handed off',
            deliveryMode: 'queue',
            now: 1_700_000_001_200,
          })).ok,
        ).toBe(true);
        expect(
          (await h.store.finalizeDelivery({
            id: 'm-cold-handed',
            nextStatus: 'queued',
            now: 1_700_000_001_200,
          })).ok,
        ).toBe(true);
        h.rawDb
          .prepare(
            `INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at)
             VALUES (?, 's-b', 'm-cold-handed', 'user', 'handed', ?, ?)`,
          )
          .run(randomUUID(), JSON.stringify({ peerHandoffConfirmed: true }), 1_700_000_001_250);
        h.rawDb
          .prepare(`INSERT INTO agent_input_queue_snapshots (session_id, payload, updated_at) VALUES (?, ?, ?)`)
          .run(
            's-b',
            JSON.stringify([
              { clientId: 'm-cold-old', orcaPeerDelivery: { teamMessageId: 'm-cold-old' } },
              {
                clientId: 'm-cold-unconfirmed',
                orcaBatchDispatch: 'unconfirmed',
                orcaPeerDelivery: { teamMessageId: 'm-cold-unconfirmed' },
              },
            ]),
            1_700_000_001_300,
          );
        for (let idx = 0; idx < 15; idx += 1) {
          const mid = `m-pad-${idx}`;
          await h.store.reservePeerMessage({
            id: mid,
            teamId: 'tm-pc2',
            senderSessionId: 's-c',
            recipientSessionId: 's-d',
            requestId: `req-pad-${idx}`,
            messageKind: 'notice',
            expectsReply: false,
            body: `pad ${idx}`,
            deliveryMode: 'queue',
            now: 1_700_000_002_000 + idx,
          });
          await h.store.finalizeDelivery({ id: mid, nextStatus: 'accepted', now: 1_700_000_002_000 + idx });
        }

        const seqBeforeRead = (h.rawDb
          .prepare(`SELECT board_change_seq FROM orca_teams WHERE id = 'tm-pc2'`)
          .get() as { board_change_seq: number }).board_change_seq;
        const snapLead = await h.ipc.getBoardSnapshot({
          teamId: 'tm-pc2',
          callerSessionId: 'ld-pc2',
          callerRole: 'lead',
          channelKind: 'peer',
          limit: 5,
          includeLinks: true,
          includeDisconnectPreview: true,
        });
        assertIpcSchema(chSnap, snapLead);
        expect(snapLead.ok).toBe(true);
        if (snapLead.ok) {
          expect(snapLead.messages.some((m) => m.id === 'm-cold-old')).toBe(false);
          const abPrev = snapLead.disconnectPreviewByPair?.[pairKey('s-a', 's-b')];
          expect(abPrev?.voidableMessageIds).toEqual(['m-cold-old']);
          expect(abPrev?.uncertainMessageIds).toEqual(['m-cold-unconfirmed']);
          expect(abPrev?.inFlightMessageIds).toEqual([]);
          expect(snapLead.disconnectPreviewByPair?.[pairKey('s-c', 's-d')]?.voidableMessageIds).toEqual([]);
        }
        const seqAfterRead = (h.rawDb
          .prepare(`SELECT board_change_seq FROM orca_teams WHERE id = 'tm-pc2'`)
          .get() as { board_change_seq: number }).board_change_seq;
        expect(seqAfterRead).toBe(seqBeforeRead);
        const handedRowAfterRead = h.rawDb
          .prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = 'm-cold-handed'`)
          .get() as { delivery_status: string };
        expect(handedRowAfterRead.delivery_status).toBe('queued');

        const snapWorker = await h.ipc.getBoardSnapshot({
          teamId: 'tm-pc2',
          callerSessionId: 's-a',
          callerRole: 'worker',
          channelKind: 'peer',
          limit: 5,
          includeLinks: true,
          includeDisconnectPreview: true,
        });
        expect(snapWorker.ok).toBe(true);
        if (snapWorker.ok) {
          expect(Object.keys(snapWorker.disconnectPreviewByPair ?? {})).toEqual([pairKey('s-a', 's-b')]);
        }

        failPersist = true;
        const failedPreview = await h.ipc.getBoardSnapshot({
          teamId: 'tm-pc2',
          callerSessionId: 'ld-pc2',
          callerRole: 'lead',
          includeLinks: true,
          includeDisconnectPreview: true,
        });
        expect(failedPreview.ok).toBe(true);
        if (failedPreview.ok) {
          expect(failedPreview.disconnectPreviewByPair?.[pairKey('s-a', 's-b')]).toEqual({
            pairKey: pairKey('s-a', 's-b'),
            memberASessionId: 's-a',
            memberBSessionId: 's-b',
            voidableMessageIds: [],
            uncertainMessageIds: [],
            inFlightMessageIds: [],
            unavailableReason: 'QUEUE_EVIDENCE_UNAVAILABLE',
          });
        }
        const failedWrite = await h.ipc.setTeamLinks({
          teamId: 'tm-pc2',
          actor: 'user',
          changes: [
            {
              memberASessionId: 's-a',
              memberBSessionId: 's-b',
              action: 'disconnect',
              expectedLink: { status: 'active', linkEpoch: 1, decisionSource: 'user' },
              expectedVoidableMessageIds: ['m-cold-old'],
              expectedUncertainMessageIds: ['m-cold-unconfirmed'],
            },
          ],
        });
        expect(failedWrite.ok).toBe(false);
        if (!failedWrite.ok) expect(failedWrite.errorCode).toBe('QUEUE_EVIDENCE_UNAVAILABLE');
        failPersist = false;

        h.rawDb
          .prepare(`UPDATE agent_input_queue_snapshots SET payload = '{bad json' WHERE session_id = 's-b'`)
          .run();
        const corruptPreview = await h.ipc.getBoardSnapshot({
          teamId: 'tm-pc2',
          callerSessionId: 'ld-pc2',
          callerRole: 'lead',
          includeLinks: true,
          includeDisconnectPreview: true,
        });
        expect(corruptPreview.ok).toBe(true);
        if (corruptPreview.ok) {
          expect(corruptPreview.disconnectPreviewByPair?.[pairKey('s-a', 's-b')]).toEqual({
            pairKey: pairKey('s-a', 's-b'),
            memberASessionId: 's-a',
            memberBSessionId: 's-b',
            voidableMessageIds: [],
            uncertainMessageIds: [],
            inFlightMessageIds: [],
            unavailableReason: 'QUEUE_EVIDENCE_UNAVAILABLE',
          });
        }

        h.rawDb
          .prepare(`UPDATE agent_input_queue_snapshots SET payload = ? WHERE session_id = 's-b'`)
          .run(
            JSON.stringify([
              { clientId: 'm-cold-old', orcaPeerDelivery: { teamMessageId: 'm-cold-old' } },
              {
                clientId: 'm-cold-unconfirmed',
                orcaBatchDispatch: 'unconfirmed',
                orcaPeerDelivery: { teamMessageId: 'm-cold-unconfirmed' },
              },
            ]),
          );
        const twinParams = {
          teamId: 'tm-pc2',
          actor: 'user' as const,
          changes: [
            {
              memberASessionId: 's-a',
              memberBSessionId: 's-b',
              action: 'disconnect' as const,
              expectedLink: { status: 'active' as const, linkEpoch: 1, decisionSource: 'user' as const },
              expectedVoidableMessageIds: ['m-cold-old'],
              expectedUncertainMessageIds: ['m-cold-unconfirmed'],
            },
          ],
        };
        const [r1, r2] = await Promise.all([
          h.ipc.setTeamLinks(twinParams),
          h.ipc.setTeamLinks(twinParams),
        ]);
        const successes = [r1, r2].filter((r) => r.ok);
        const failures = [r1, r2].filter((r) => !r.ok);
        expect(successes).toHaveLength(1);
        expect(failures).toHaveLength(1);
        if (!failures[0]!.ok) expect(failures[0]!.errorCode).toBe('PRECONDITION_CONFLICT');
      } finally {
        await h.dispose();
      }
    }
  });

  it('isolates disconnect preview faults per pair, narrows preview waits, rejects mixed broken batches atomically, enforces 514-char pairKey bounds, and recovers after fault clears', async () => {
    const pairKey = (a: string, b: string) => (a < b ? `${a}::${b}` : `${b}::${a}`);
    const persistCalls: string[] = [];
    const failingSessions = new Set<string>();
    const unrestoredSessions = new Set<string>();
    const h = createDesktopBoardApiHarness({
      awaitQueuePersistence: async (sid: string) => {
        persistCalls.push(sid);
        if (failingSessions.has(sid)) {
          throw new Error(`persist failed for ${sid}`);
        }
      },
    });
    const origPlain = h.coordinator.getPlainQueuedPeerDeliveryClientIds.bind(h.coordinator);
    h.coordinator.getPlainQueuedPeerDeliveryClientIds = (sid: string) =>
      unrestoredSessions.has(sid) ? null : origPlain(sid);
    try {
      seedTeam(h.rawDb, 'tm-iso', 'ld-iso', [
        { workerId: 'w-a', sessionId: 's-a', label: 'A' },
        { workerId: 'w-b', sessionId: 's-b', label: 'B' },
        { workerId: 'w-c', sessionId: 's-c', label: 'C' },
        { workerId: 'w-d', sessionId: 's-d', label: 'D' },
        { workerId: 'w-e', sessionId: 's-e', label: 'E' },
      ]);
      const abKey = pairKey('s-a', 's-b');
      const cdKey = pairKey('s-c', 's-d');
      const connectAb = await h.ipc.setTeamLinks({
        teamId: 'tm-iso',
        actor: 'user',
        changes: [{ memberASessionId: 's-a', memberBSessionId: 's-b', action: 'connect' }],
      });
      expect(connectAb.ok).toBe(true);

      const nowMs = Date.now();
      const seedQueued = async (id: string, sender: string, recipient: string, body: string, offset: number) => {
        const reserved = await h.store.reservePeerMessage({
          id,
          teamId: 'tm-iso',
          senderSessionId: sender,
          recipientSessionId: recipient,
          requestId: `req-${id}`,
          messageKind: 'request',
          expectsReply: false,
          body,
          deliveryMode: 'queue',
          now: nowMs + offset,
        });
        expect(reserved.ok).toBe(true);
        const finalized = await h.store.finalizeDelivery({
          id,
          nextStatus: 'queued',
          now: nowMs + offset + 1,
        });
        expect(finalized.ok).toBe(true);
        h.rawDb
          .prepare(
            `INSERT OR REPLACE INTO agent_input_queue_snapshots (session_id, payload, updated_at) VALUES (?, ?, ?)`,
          )
          .run(
            recipient,
            JSON.stringify([{ clientId: id, orcaPeerDelivery: { teamMessageId: id } }]),
            nowMs + offset + 2,
          );
        unrestoredSessions.add(recipient);
      };

      await seedQueued('m-ab-1', 's-a', 's-b', 'SECRET_BODY_AB_DO_NOT_LEAK', 10);

      failingSessions.add('s-d');
      persistCalls.length = 0;
      const eventsBefore = h.boardEvents.length;
      const noLinkSnap = await h.ipc.getBoardSnapshot({
        teamId: 'tm-iso',
        callerSessionId: 'ld-iso',
        callerRole: 'lead',
        includeLinks: true,
        includeDisconnectPreview: true,
      });
      assertIpcSchema('maker:orca-peer-collab:get-board-snapshot', noLinkSnap);
      expect(noLinkSnap.ok).toBe(true);
      expect(persistCalls).not.toContain('s-d');
      expect(persistCalls).toContain('s-a');
      expect(persistCalls).toContain('s-b');
      expect(h.boardEvents.length).toBe(eventsBefore);
      if (noLinkSnap.ok) {
        expect(noLinkSnap.disconnectPreviewByPair?.[abKey]).toEqual({
          pairKey: abKey,
          memberASessionId: 's-a',
          memberBSessionId: 's-b',
          voidableMessageIds: ['m-ab-1'],
          uncertainMessageIds: [],
          inFlightMessageIds: [],
        });
        expect(JSON.stringify(noLinkSnap.disconnectPreviewByPair)).not.toContain('SECRET_BODY_AB_DO_NOT_LEAK');
      }

      const connectCd = await h.ipc.setTeamLinks({
        teamId: 'tm-iso',
        actor: 'user',
        changes: [{ memberASessionId: 's-c', memberBSessionId: 's-d', action: 'connect' }],
      });
      expect(connectCd.ok).toBe(true);
      await seedQueued('m-cd-2', 's-c', 's-d', 'SECRET_BODY_CD', 20);

      persistCalls.length = 0;
      const emptyScopedSnap = await h.ipc.getBoardSnapshot({
        teamId: 'tm-iso',
        callerSessionId: 'ld-iso',
        callerRole: 'lead',
        includeLinks: true,
        includeDisconnectPreview: true,
        disconnectPreviewPairs: [],
      });
      assertIpcSchema('maker:orca-peer-collab:get-board-snapshot', emptyScopedSnap);
      expect(emptyScopedSnap.ok).toBe(true);
      expect(persistCalls).toEqual([]);
      if (emptyScopedSnap.ok) {
        expect(emptyScopedSnap.disconnectPreviewByPair).toEqual({});
      }

      persistCalls.length = 0;
      const abScopedSnap = await h.ipc.getBoardSnapshot({
        teamId: 'tm-iso',
        callerSessionId: 'ld-iso',
        callerRole: 'lead',
        includeLinks: true,
        includeDisconnectPreview: true,
        disconnectPreviewPairs: [{ memberASessionId: 's-b', memberBSessionId: 's-a' }],
      });
      assertIpcSchema('maker:orca-peer-collab:get-board-snapshot', abScopedSnap);
      expect(abScopedSnap.ok).toBe(true);
      expect([...persistCalls].sort()).toEqual(['s-a', 's-b']);
      if (abScopedSnap.ok) {
        expect(Object.keys(abScopedSnap.disconnectPreviewByPair ?? {})).toEqual([abKey]);
        expect(abScopedSnap.disconnectPreviewByPair?.[abKey]?.voidableMessageIds).toEqual(['m-ab-1']);
        expect(abScopedSnap.disconnectPreviewByPair?.[abKey]?.unavailableReason).toBeUndefined();
      }

      persistCalls.length = 0;
      const workerUnauthorizedPairSnap = await h.ipc.getBoardSnapshot({
        teamId: 'tm-iso',
        callerSessionId: 's-a',
        callerRole: 'worker',
        includeLinks: true,
        includeDisconnectPreview: true,
        disconnectPreviewPairs: [{ memberASessionId: 's-c', memberBSessionId: 's-d' }],
      });
      assertIpcSchema('maker:orca-peer-collab:get-board-snapshot', workerUnauthorizedPairSnap);
      expect(workerUnauthorizedPairSnap.ok).toBe(true);
      expect(persistCalls).toEqual([]);
      if (workerUnauthorizedPairSnap.ok) {
        expect(workerUnauthorizedPairSnap.disconnectPreviewByPair).toEqual({});
      }

      persistCalls.length = 0;
      const workerFullSnap = await h.ipc.getBoardSnapshot({
        teamId: 'tm-iso',
        callerSessionId: 's-a',
        callerRole: 'worker',
        includeLinks: true,
        includeDisconnectPreview: true,
      });
      assertIpcSchema('maker:orca-peer-collab:get-board-snapshot', workerFullSnap);
      expect(workerFullSnap.ok).toBe(true);
      expect([...persistCalls].sort()).toEqual(['s-a', 's-b']);
      if (workerFullSnap.ok) {
        expect(Object.keys(workerFullSnap.disconnectPreviewByPair ?? {})).toEqual([abKey]);
        expect(workerFullSnap.disconnectPreviewByPair?.[abKey]?.voidableMessageIds).toEqual(['m-ab-1']);
      }

      const invalidPairSnap = await h.ipc.getBoardSnapshot({
        teamId: 'tm-iso',
        callerSessionId: 'ld-iso',
        callerRole: 'lead',
        includeLinks: true,
        includeDisconnectPreview: true,
        disconnectPreviewPairs: [{ memberASessionId: 's-a', memberBSessionId: 's-a' }],
      });
      expect(invalidPairSnap.ok).toBe(false);
      if (!invalidPairSnap.ok) expect(invalidPairSnap.errorCode).toBe('INVALID_PARAMS');

      const persistFullSnap = await h.ipc.getBoardSnapshot({
        teamId: 'tm-iso',
        callerSessionId: 'ld-iso',
        callerRole: 'lead',
        includeLinks: true,
        includeDisconnectPreview: true,
      });
      assertIpcSchema('maker:orca-peer-collab:get-board-snapshot', persistFullSnap);
      expect(persistFullSnap.ok).toBe(true);
      if (persistFullSnap.ok) {
        expect(persistFullSnap.disconnectPreviewByPair?.[abKey]?.voidableMessageIds).toEqual(['m-ab-1']);
        expect(persistFullSnap.disconnectPreviewByPair?.[abKey]?.unavailableReason).toBeUndefined();
        expect(persistFullSnap.disconnectPreviewByPair?.[cdKey]?.unavailableReason).toBe('QUEUE_EVIDENCE_UNAVAILABLE');
        expect(persistFullSnap.disconnectPreviewByPair?.[cdKey]?.voidableMessageIds).toEqual([]);
      }

      failingSessions.clear();
      h.rawDb
        .prepare(`UPDATE agent_input_queue_snapshots SET payload = '{corrupt' WHERE session_id = 's-d'`)
        .run();
      const corruptCdSnap = await h.ipc.getBoardSnapshot({
        teamId: 'tm-iso',
        callerSessionId: 'ld-iso',
        callerRole: 'lead',
        includeLinks: true,
        includeDisconnectPreview: true,
      });
      assertIpcSchema('maker:orca-peer-collab:get-board-snapshot', corruptCdSnap);
      expect(corruptCdSnap.ok).toBe(true);
      if (corruptCdSnap.ok) {
        expect(corruptCdSnap.disconnectPreviewByPair?.[abKey]?.voidableMessageIds).toEqual(['m-ab-1']);
        expect(corruptCdSnap.disconnectPreviewByPair?.[abKey]?.unavailableReason).toBeUndefined();
        expect(corruptCdSnap.disconnectPreviewByPair?.[cdKey]?.unavailableReason).toBe('QUEUE_EVIDENCE_UNAVAILABLE');
        expect(corruptCdSnap.disconnectPreviewByPair?.[cdKey]?.voidableMessageIds).toEqual([]);
      }

      const eventsBeforeMixed = h.boardEvents.length;
      const mixedBrokenBatch = await h.ipc.setTeamLinks({
        teamId: 'tm-iso',
        actor: 'user',
        changes: [
          {
            memberASessionId: 's-a',
            memberBSessionId: 's-e',
            action: 'connect',
            expectedLink: { status: 'none', linkEpoch: 0, decisionSource: null },
          },
          {
            memberASessionId: 's-a',
            memberBSessionId: 's-b',
            action: 'disconnect',
            expectedLink: { status: 'active', linkEpoch: 1, decisionSource: 'user' },
            expectedVoidableMessageIds: ['m-ab-1'],
            expectedUncertainMessageIds: [],
          },
          {
            memberASessionId: 's-c',
            memberBSessionId: 's-d',
            action: 'disconnect',
            expectedLink: { status: 'active', linkEpoch: 1, decisionSource: 'user' },
            expectedVoidableMessageIds: [],
            expectedUncertainMessageIds: [],
          },
        ],
      });
      assertIpcSchema('maker:orca-peer-collab:set-team-links', mixedBrokenBatch);
      expect(mixedBrokenBatch.ok).toBe(false);
      if (!mixedBrokenBatch.ok) expect(mixedBrokenBatch.errorCode).toBe('QUEUE_EVIDENCE_UNAVAILABLE');
      expect(h.boardEvents.length).toBe(eventsBeforeMixed);
      const linksAfterMixed = h.rawDb
        .prepare(`SELECT member_a_session_id, member_b_session_id, status FROM orca_team_links WHERE team_id = 'tm-iso' ORDER BY member_a_session_id, member_b_session_id`)
        .all() as Array<{ member_a_session_id: string; member_b_session_id: string; status: string }>;
      expect(linksAfterMixed).toEqual([
        { member_a_session_id: 's-a', member_b_session_id: 's-b', status: 'active' },
        { member_a_session_id: 's-c', member_b_session_id: 's-d', status: 'active' },
      ]);
      const statusesAfterMixed = h.rawDb
        .prepare(`SELECT id, delivery_status FROM orca_team_messages WHERE team_id = 'tm-iso' ORDER BY id`)
        .all() as Array<{ id: string; delivery_status: string }>;
      expect(statusesAfterMixed).toEqual([
        { id: 'm-ab-1', delivery_status: 'queued' },
        { id: 'm-cd-2', delivery_status: 'queued' },
      ]);

      const healthyAbDisconnect = await h.ipc.setTeamLinks({
        teamId: 'tm-iso',
        actor: 'user',
        changes: [
          {
            memberASessionId: 's-a',
            memberBSessionId: 's-b',
            action: 'disconnect',
            expectedLink: { status: 'active', linkEpoch: 1, decisionSource: 'user' },
            expectedVoidableMessageIds: ['m-ab-1'],
            expectedUncertainMessageIds: [],
          },
        ],
      });
      assertIpcSchema('maker:orca-peer-collab:set-team-links', healthyAbDisconnect);
      expect(healthyAbDisconnect.ok).toBe(true);
      if (healthyAbDisconnect.ok) {
        expect(healthyAbDisconnect.voidedMessageIds).toEqual(['m-ab-1']);
      }

      h.rawDb
        .prepare(`UPDATE agent_input_queue_snapshots SET payload = ? WHERE session_id = 's-d'`)
        .run(JSON.stringify([{ clientId: 'm-cd-2', orcaPeerDelivery: { teamMessageId: 'm-cd-2' } }]));
      const recoveredSnap = await h.ipc.getBoardSnapshot({
        teamId: 'tm-iso',
        callerSessionId: 'ld-iso',
        callerRole: 'lead',
        includeLinks: true,
        includeDisconnectPreview: true,
        disconnectPreviewPairs: [{ memberASessionId: 's-c', memberBSessionId: 's-d' }],
      });
      assertIpcSchema('maker:orca-peer-collab:get-board-snapshot', recoveredSnap);
      expect(recoveredSnap.ok).toBe(true);
      if (recoveredSnap.ok) {
        expect(recoveredSnap.disconnectPreviewByPair?.[cdKey]).toEqual({
          pairKey: cdKey,
          memberASessionId: 's-c',
          memberBSessionId: 's-d',
          voidableMessageIds: ['m-cd-2'],
          uncertainMessageIds: [],
          inFlightMessageIds: [],
        });
      }
      const recoveredDisconnect = await h.ipc.setTeamLinks({
        teamId: 'tm-iso',
        actor: 'user',
        changes: [
          {
            memberASessionId: 's-c',
            memberBSessionId: 's-d',
            action: 'disconnect',
            expectedLink: { status: 'active', linkEpoch: 1, decisionSource: 'user' },
            expectedVoidableMessageIds: ['m-cd-2'],
            expectedUncertainMessageIds: [],
          },
        ],
      });
      assertIpcSchema('maker:orca-peer-collab:set-team-links', recoveredDisconnect);
      expect(recoveredDisconnect.ok).toBe(true);
      if (recoveredDisconnect.ok) {
        expect(recoveredDisconnect.voidedMessageIds).toEqual(['m-cd-2']);
      }

      const longA = 'a'.repeat(256);
      const longB = 'b'.repeat(256);
      seedTeam(h.rawDb, 'tm-long', 'ld-long', [
        { workerId: 'wl-a', sessionId: longA, label: 'LongA' },
        { workerId: 'wl-b', sessionId: longB, label: 'LongB' },
      ]);
      const longConnect = await h.ipc.setTeamLinks({
        teamId: 'tm-long',
        actor: 'user',
        changes: [{ memberASessionId: longA, memberBSessionId: longB, action: 'connect' }],
      });
      assertIpcSchema('maker:orca-peer-collab:set-team-links', longConnect);
      expect(longConnect.ok).toBe(true);
      const longPreview = await h.ipc.getBoardSnapshot({
        teamId: 'tm-long',
        callerSessionId: 'ld-long',
        callerRole: 'lead',
        includeLinks: true,
        includeDisconnectPreview: true,
      });
      assertIpcSchema('maker:orca-peer-collab:get-board-snapshot', longPreview);
      expect(longPreview.ok).toBe(true);
      if (longPreview.ok) {
        expect(longPreview.disconnectPreviewByPair?.[`${longA}::${longB}`]?.pairKey.length).toBe(514);
      }
      const longConflict = await h.ipc.setTeamLinks({
        teamId: 'tm-long',
        actor: 'user',
        changes: [
          {
            memberASessionId: longA,
            memberBSessionId: longB,
            action: 'disconnect',
            expectedLink: { status: 'active', linkEpoch: 99, decisionSource: 'user' },
            expectedVoidableMessageIds: [],
            expectedUncertainMessageIds: [],
          },
        ],
      });
      assertIpcSchema('maker:orca-peer-collab:set-team-links', longConflict);
      expect(longConflict.ok).toBe(false);
      if (!longConflict.ok) {
        expect(longConflict.errorCode).toBe('PRECONDITION_CONFLICT');
        expect(longConflict.conflicts?.[0]?.pairKey.length).toBe(514);
      }
      const tooLongId = await h.ipc.setTeamLinks({
        teamId: 'tm-long',
        actor: 'user',
        changes: [{ memberASessionId: 'x'.repeat(257), memberBSessionId: longB, action: 'connect' }],
      });
      expect(tooLongId.ok).toBe(false);
      if (!tooLongId.ok) expect(tooLongId.errorCode).toBe('INVALID_PARAMS');
    } finally {
      await h.dispose();
    }
  });

  it('prevents disconnect from voiding a queued peer message across queued-to-steer validation and controlInput beforeMutation, and clears in-flight protection cleanly on reject or throw', async () => {
    const runRaceMode = async (mode: 'removeFromQueue' | 'controlInput' | 'controlInputBeforeMutationThrow') => {
      const voidNotices: unknown[] = [];
      let steerCalls = 0;
      let releaseSteerToAgent!: () => void;
      const steerToAgentGate = new Promise<void>((resolve) => {
        releaseSteerToAgent = resolve;
      });
      let notifySteerEntered!: () => void;
      const steerEntered = new Promise<void>((resolve) => {
        notifySteerEntered = resolve;
      });
      let triggerSteerOnPersist: (() => void) | null = null;
      const h = createDesktopBoardApiHarness({
        awaitQueuePersistence: async (sid) => {
          if (sid === 's-b' && triggerSteerOnPersist) {
            const fn = triggerSteerOnPersist;
            triggerSteerOnPersist = null;
            fn();
          }
        },
        onVoidNotices: (notices) => {
          voidNotices.push(...notices);
        },
      });
      const turnSession = { id: 's-b', sessionInstanceId: 'inst-b' };
      const origDeps = (h.coordinator as unknown as {
        deps: {
          steerToAgent?: (sid: string, msg: unknown, opts?: { beforeProviderStart?: () => Promise<void> }) => Promise<void>;
          onSteerAccepted?: (sid: string, item: unknown) => Promise<void>;
          getTurnSessionIdentity?: (sid: string) => unknown;
          getTurnGeneration?: (sid: string) => number;
          supportsSameTurnSteer?: (sid: string) => boolean;
        };
      }).deps;
      origDeps.getTurnSessionIdentity = () => turnSession;
      origDeps.getTurnGeneration = () => 1;
      origDeps.supportsSameTurnSteer = () => true;
      origDeps.steerToAgent = async (_sid, _msg, opts) => {
        if (opts?.beforeProviderStart) {
          await opts.beforeProviderStart();
        }
        steerCalls += 1;
        notifySteerEntered();
        await steerToAgentGate;
      };
      origDeps.onSteerAccepted = async (sid, item) => {
        await h.hub.confirmPeerMessageDelivered({ sessionId: sid, item: item as never, mode: 'steer' });
      };

      try {
        seedTeam(h.rawDb, 'tm-sr', 'ld-sr', [
          { workerId: 'w-a', sessionId: 's-a', label: 'A' },
          { workerId: 'w-b', sessionId: 's-b', label: 'B' },
        ]);
        const conn = await h.ipc.setTeamLinks({
          teamId: 'tm-sr',
          actor: 'user',
          changes: [{ memberASessionId: 's-a', memberBSessionId: 's-b', action: 'connect' }],
        });
        expect(conn.ok).toBe(true);
        h.busySessions.add('s-b');
        await h.coordinator.ensureQueueRestored('s-b');
        h.coordinator.setInteractionLock('s-b', 'active-turn', true);
        const sent = await h.hub.sendPeerMessage({
          senderSessionId: 's-a',
          recipientSessionId: 's-b',
          requestId: `req-sr-${mode}`,
          body: `STEER_RACE_${mode}`,
        });
        expect(sent.ok).toBe(true);
        if (!sent.ok) return;
        const msgId = sent.message.id;
        h.coordinator.setInteractionLock('s-b', 'active-turn', false);

        const snap = await h.ipc.getBoardSnapshot({
          teamId: 'tm-sr',
          callerSessionId: 'ld-sr',
          callerRole: 'lead',
          includeLinks: true,
          includeDisconnectPreview: true,
        });
        expect(snap.ok).toBe(true);
        if (!snap.ok) return;
        expect(snap.disconnectPreviewByPair?.['s-a::s-b']?.voidableMessageIds).toEqual([msgId]);

        const queuedItem = (h.coordinator as unknown as {
          states: Map<string, { pendingQueue: Array<Record<string, unknown>> }>;
        }).states.get('s-b')?.pendingQueue.find((q) => q.clientId === msgId);
        expect(queuedItem).toBeTruthy();

        let releaseBeforeMutation!: () => void;
        const beforeMutationGate = new Promise<void>((resolve) => {
          releaseBeforeMutation = resolve;
        });
        let steerPromise: Promise<unknown> | null = null;
        triggerSteerOnPersist = () => {
          if (mode === 'removeFromQueue') {
            steerPromise = h.coordinator.steer('s-b', queuedItem as never, {
              removeFromQueue: true,
              fallbackToTurn: false,
            });
          } else {
            steerPromise = h.coordinator.steerControlInputWithOutcome(
              's-b',
              { queuedClientId: msgId },
              {
                session: turnSession,
                turnGeneration: 1,
                ...(mode === 'controlInputBeforeMutationThrow'
                  ? {
                      beforeMutation: async () => {
                        await beforeMutationGate;
                        throw new Error('simulated beforeMutation failure');
                      },
                    }
                  : {
                      beforeMutation: async () => {
                        await Promise.resolve();
                      },
                    }),
              },
            );
          }
        };

        const disconnectRes = await h.ipc.setTeamLinks({
          teamId: 'tm-sr',
          actor: 'user',
          changes: [
            {
              memberASessionId: 's-a',
              memberBSessionId: 's-b',
              action: 'disconnect',
              expectedLink: { status: 'active', linkEpoch: 1, decisionSource: 'user' },
              expectedVoidableMessageIds: [msgId],
              expectedUncertainMessageIds: [],
            },
          ],
        });
        expect(disconnectRes.ok).toBe(false);
        if (!disconnectRes.ok) {
          expect(disconnectRes.errorCode).toBe('PRECONDITION_CONFLICT');
          expect(disconnectRes.conflicts?.[0]?.actualInFlightMessageIds).toContain(msgId);
        }
        expect(voidNotices).toHaveLength(0);

        if (mode === 'controlInputBeforeMutationThrow') {
          releaseBeforeMutation();
          await expect(steerPromise).rejects.toThrow('simulated beforeMutation failure');
          expect(steerCalls).toBe(0);
          expect(h.coordinator.getInFlightPeerDeliveryClientIds('s-b')).not.toContain(msgId);
          expect(h.coordinator.getPlainQueuedPeerDeliveryClientIds('s-b')).toContain(msgId);
          const cleanDisconnectAfterFailure = await h.ipc.setTeamLinks({
            teamId: 'tm-sr',
            actor: 'user',
            changes: [
              {
                memberASessionId: 's-a',
                memberBSessionId: 's-b',
                action: 'disconnect',
                expectedLink: { status: 'active', linkEpoch: 1, decisionSource: 'user' },
                expectedVoidableMessageIds: [msgId],
                expectedUncertainMessageIds: [],
              },
            ],
          });
          expect(cleanDisconnectAfterFailure.ok).toBe(true);
          if (cleanDisconnectAfterFailure.ok) {
            expect(cleanDisconnectAfterFailure.voidedMessageIds).toEqual([msgId]);
          }
        } else {
          await steerEntered;
          releaseSteerToAgent();
          await steerPromise;
          expect(steerCalls).toBe(1);
          expect(voidNotices).toHaveLength(0);
          await h.finishTurn('s-b');
          expect(h.coordinator.getInFlightPeerDeliveryClientIds('s-b')).not.toContain(msgId);
          const row = h.rawDb
            .prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`)
            .get(msgId) as { delivery_status: string };
          expect(row.delivery_status).toBe('accepted');
        }
      } finally {
        releaseSteerToAgent();
        await h.dispose();
      }
    };

    await runRaceMode('removeFromQueue');
    await runRaceMode('controlInput');
    await runRaceMode('controlInputBeforeMutationThrow');
  });

  it('enforces per-message mutual exclusion between queued peer steer (steer & controlInput, fallbackToTurn false & UI default) and cancel/edit/merge/remove/stop/editLock/updateText/move/drain with reverse-order, unrelated-message, restart, and failure-unlock controls', async () => {
    type EntryMode = 'steerFallbackFalse' | 'steerUiDefault' | 'controlInput';
    type SteerRaceOp =
      | 'cancel'
      | 'edit'
      | 'merge'
      | 'remove'
      | 'uiMutations'
      | 'hold'
      | 'stopKeepTrueFast'
      | 'stopKeepTrueDelayed'
      | 'stopKeepFalseFast'
      | 'stopKeepFalseDelayed'
      | 'double'
      | 'drainTurnEnd'
      | 'validateThrow'
      | 'validateDefer';

    const runSteerFirst = async (mode: EntryMode, op: SteerRaceOp) => {
      const sharedRoot =
        op === 'stopKeepFalseFast' || op === 'stopKeepFalseDelayed'
          ? fs.mkdtempSync(path.join(os.tmpdir(), `orca-stop-${mode}-${op}-`))
          : null;
      const dbPath = sharedRoot ? path.join(sharedRoot, 'stop.db') : undefined;
      const settingsDir = sharedRoot ? path.join(sharedRoot, 'settings') : undefined;
      const h = createDesktopBoardApiHarness(
        sharedRoot ? { dbPath, settingsDir, accountScopeId: 'stop-acct' } : undefined,
      );
      let hReopen: ReturnType<typeof createDesktopBoardApiHarness> | null = null;
      const tombstones: string[] = [];
      const observedSteers: Array<{ text: string }> = [];
      let releaseValidate!: () => void;
      const validateGate = new Promise<void>((resolve) => {
        releaseValidate = resolve;
      });
      let notifyValidateEntered!: () => void;
      const validateEntered = new Promise<void>((resolve) => {
        notifyValidateEntered = resolve;
      });
      let validateCount = 0;
      const turnSession = { id: 's-b', sessionInstanceId: 'inst-b-adj' };
      const origDeps = (h.coordinator as unknown as {
        deps: {
          validatePeerDequeue?: (
            sid: string,
            item: unknown,
            m: 'turn' | 'steer',
          ) => Promise<{ action: 'allow'; updatedText?: string } | { action: 'discard'; reason: string } | { action: 'defer'; reason: string }>;
          steerToAgent?: (
            sid: string,
            msg: unknown,
            opts?: { beforeProviderStart?: () => Promise<void> },
          ) => Promise<void>;
          onSteerAccepted?: (sid: string, item: unknown) => Promise<void>;
          onDiscardedQueuedMessage?: (sid: string, item: { clientId: string; orcaPeerDelivery?: unknown }, opts?: { mergedInto?: string; admissionFailed?: boolean }) => void;
          getTurnSessionIdentity?: (sid: string) => unknown;
          getTurnGeneration?: (sid: string) => number;
          supportsSameTurnSteer?: (sid: string) => boolean;
          abortSession?: (sid: string) => Promise<void>;
        };
      }).deps;
      const origValidate = origDeps.validatePeerDequeue!;
      origDeps.getTurnSessionIdentity = () => turnSession;
      origDeps.getTurnGeneration = () => 1;
      origDeps.supportsSameTurnSteer = () => true;
      origDeps.onSteerAccepted = async (sid, item) => {
        const acceptedItem = item as { clientId: string };
        h.rawDb
          .prepare(
            `INSERT OR IGNORE INTO messages (id, client_id, session_id, role, content, created_at)
             VALUES (?, ?, ?, 'user', ?, ?)`,
          )
          .run(`usr-${acceptedItem.clientId}-${observedSteers.length}`, acceptedItem.clientId, sid, 'steered', Date.now());
        await h.hub.confirmPeerMessageDelivered({ sessionId: sid, item: item as never, mode: 'steer' });
      };
      origDeps.onDiscardedQueuedMessage = (sid, item, opts) => {
        if (item.orcaPeerDelivery && !opts?.mergedInto && !opts?.admissionFailed) {
          tombstones.push(item.clientId);
          h.rawDb
            .prepare(
              `INSERT OR IGNORE INTO messages (id, client_id, session_id, role, content, created_at, rewind_at)
               VALUES (?, ?, ?, 'message_tombstone', 'null', ?, ?)`,
            )
            .run(`tomb-${item.clientId}-${tombstones.length}`, item.clientId, sid, Date.now(), Date.now());
        }
      };
      origDeps.steerToAgent = async (_sid, msg, opts) => {
        if (opts?.beforeProviderStart) await opts.beforeProviderStart();
        const text = typeof msg === 'string' ? msg : JSON.stringify(msg);
        observedSteers.push({ text });
      };
      origDeps.abortSession = async (sid) => {
        if (op === 'stopKeepTrueFast' || op === 'stopKeepFalseFast') {
          h.busySessions.delete(sid);
        }
      };

      try {
        seedTeam(h.rawDb, 'tm-adj', 'ld-adj', [
          { workerId: 'wa', sessionId: 's-a', label: 'A' },
          { workerId: 'wb', sessionId: 's-b', label: 'B' },
        ]);
        const conn = await h.ipc.setTeamLinks({
          teamId: 'tm-adj',
          actor: 'user',
          changes: [{ memberASessionId: 's-a', memberBSessionId: 's-b', action: 'connect' }],
        });
        expect(conn.ok).toBe(true);
        h.busySessions.add('s-b');
        await h.coordinator.ensureQueueRestored('s-b');
        const sent1 = await h.hub.sendPeerMessage({
          senderSessionId: 's-a',
          recipientSessionId: 's-b',
          requestId: `adj-m1-${mode}-${op}`,
          body: 'DO_REAL_WORK',
        });
        const sent2 = await h.hub.sendPeerMessage({
          senderSessionId: 's-a',
          recipientSessionId: 's-b',
          requestId: `adj-m2-${mode}-${op}`,
          body: 'UNRELATED_WORK',
        });
        expect(sent1.ok && sent2.ok).toBe(true);
        if (!sent1.ok || !sent2.ok) return;
        const m1 = sent1.message.id;
        const m2 = sent2.message.id;
        const queued1 = h.coordinator.getQueueControlSnapshot('s-b').pendingQueue.find((q) => q.clientId === m1)!;
        expect(queued1).toBeTruthy();

        origDeps.validatePeerDequeue = async (sid, item, m) => {
          validateCount += 1;
          if (validateCount === 1) {
            notifyValidateEntered();
            await validateGate;
            if (op === 'validateThrow') throw new Error('simulated validate failure');
            if (op === 'validateDefer') return { action: 'defer', reason: 'STORAGE_UNAVAILABLE' };
          }
          return origValidate(sid, item, m);
        };

        const fireSteer = () => {
          if (mode === 'controlInput') {
            return h.coordinator.steerControlInputWithOutcome(
              's-b',
              { queuedClientId: m1 },
              { session: turnSession, turnGeneration: 1 },
            );
          }
          return h.coordinator.steer(
            's-b',
            queued1,
            mode === 'steerFallbackFalse'
              ? { removeFromQueue: true, fallbackToTurn: false }
              : { removeFromQueue: true },
          );
        };

        const firstPromise = fireSteer();
        await validateEntered;

        expect(h.coordinator.isInFlightPeerSteer('s-b', m1)).toBe(true);
        expect(h.coordinator.isInFlightPeerSteer('s-b', m2)).toBe(false);

        const unrelatedEdit = await h.hub.editPeerQueuedMessage({
          callerSessionId: 's-a',
          targetSessionId: 's-b',
          messageId: m2,
          body: 'UNRELATED_UPDATED',
        });
        expect(unrelatedEdit.ok).toBe(true);

        let opResult: unknown;
        if (op === 'cancel') {
          opResult = await h.hub.cancelPeerQueuedMessage({
            callerSessionId: 's-a',
            targetSessionId: 's-b',
            messageId: m1,
          });
        } else if (op === 'edit') {
          opResult = await h.hub.editPeerQueuedMessage({
            callerSessionId: 's-a',
            targetSessionId: 's-b',
            messageId: m1,
            body: 'UPDATE',
          });
        } else if (op === 'merge') {
          opResult = await h.hub.mergePeerQueuedMessages({
            callerSessionId: 's-a',
            targetSessionId: 's-b',
            messageIds: [m1, m2],
            mergedBody: 'MERGED_BODY',
          });
        } else if (op === 'remove') {
          h.coordinator.remove('s-b', m1);
        } else if (op === 'uiMutations') {
          h.coordinator.updateText('s-b', m1, 'UI_STALE_EDIT');
          h.coordinator.move('s-b', m1, 1);
          h.coordinator.setEditLock('s-b', m1, true);
          expect(h.coordinator.getProjection('s-b').queueEditLocks).not.toContain(m1);
          await expect(h.coordinator.acquirePendingEdit('s-b', m1, {
            document: 'doc-1',
            desktopInstance: 'desk-1',
            desktopGeneration: 1,
            ownerGeneration: 1,
            pid: 1,
            startedAt: 1,
            acquisition: 'acq-1',
            revision: 1,
          })).rejects.toThrow();
        } else if (op === 'hold') {
          h.coordinator.hold('s-b', m1);
        } else if (op === 'stopKeepTrueFast' || op === 'stopKeepTrueDelayed') {
          if (op === 'stopKeepTrueFast') h.busySessions.delete('s-b');
          h.coordinator.stop('s-b', { keepQueue: true, pauseQueue: true });
        } else if (op === 'stopKeepFalseFast' || op === 'stopKeepFalseDelayed') {
          if (op === 'stopKeepFalseFast') h.busySessions.delete('s-b');
          h.coordinator.stop('s-b', { keepQueue: false });
        } else if (op === 'double') {
          opResult = await fireSteer();
        } else if (op === 'drainTurnEnd') {
          h.busySessions.delete('s-b');
          h.coordinator.onExternalTurnSettled('s-b');
          expect(h.sentTurns.filter((t) => t.clientId === m1)).toHaveLength(0);
        }

        releaseValidate();
        const firstRes = await firstPromise;
        await new Promise((r) => setImmediate(r));

        const row1 = h.rawDb
          .prepare('SELECT delivery_status, revision, body FROM orca_team_messages WHERE id = ?')
          .get(m1) as { delivery_status: string; revision: number; body: string };

        if (op === 'cancel' || op === 'edit' || op === 'merge') {
          expect((opResult as { ok: boolean }).ok).toBe(false);
          expect(observedSteers).toHaveLength(1);
          expect(observedSteers[0]!.text).toContain('DO_REAL_WORK');
          expect(observedSteers[0]!.text).not.toContain('UPDATE');
          expect(row1.delivery_status).toBe('accepted');
          expect(row1.revision).toBe(1);
          expect(row1.body).toBe('DO_REAL_WORK');
          expect(tombstones).not.toContain(m1);
          expect(h.coordinator.getProjection('s-b').pendingQueue.map((q) => q.clientId)).toEqual([m2]);
        } else if (op === 'remove' || op === 'uiMutations') {
          expect(observedSteers).toHaveLength(1);
          expect(observedSteers[0]!.text).toContain('DO_REAL_WORK');
          expect(observedSteers[0]!.text).not.toContain('UI_STALE_EDIT');
          expect(row1.delivery_status).toBe('accepted');
          expect(tombstones).not.toContain(m1);
          expect(h.coordinator.getProjection('s-b').pendingQueue.map((q) => q.clientId)).toEqual([m2]);
        } else if (op === 'hold') {
          expect(observedSteers).toHaveLength(0);
          expect(row1.delivery_status).toBe('queued');
          expect(tombstones).not.toContain(m1);
          const heldRow = h.coordinator.getProjection('s-b').pendingQueue.find((q) => q.clientId === m1);
          expect(heldRow?.held).toBe(true);
          expect(h.coordinator.isInFlightPeerSteer('s-b', m1)).toBe(false);
        } else if (op === 'stopKeepTrueFast' || op === 'stopKeepTrueDelayed') {
          expect(observedSteers).toHaveLength(0);
          expect(h.sentTurns.filter((t) => t.clientId === m1)).toHaveLength(0);
          expect(tombstones).not.toContain(m1);
          expect(row1.delivery_status).toBe('queued');
          const proj = h.coordinator.getProjection('s-b');
          expect(proj.queuePaused).toBe(true);
          expect(proj.pendingQueue.map((q) => q.clientId)).toContain(m1);
          if (mode === 'controlInput') {
            expect((firstRes as { kind: string }).kind).toBe('fallback');
          } else {
            expect(firstRes).toBe(false);
          }
          expect(h.coordinator.isInFlightPeerSteer('s-b', m1)).toBe(false);
          h.busySessions.delete('s-b');
          h.coordinator.onExternalTurnSettled('s-b');
          h.coordinator.resume('s-b');
          await vi.waitFor(() => {
            expect(h.sentTurns.filter((t) => t.clientId === m1)).toHaveLength(1);
          });
          expect(observedSteers).toHaveLength(0);
        } else if (op === 'stopKeepFalseFast' || op === 'stopKeepFalseDelayed') {
          expect(observedSteers).toHaveLength(0);
          expect(h.sentTurns.filter((t) => t.clientId === m1)).toHaveLength(0);
          expect(tombstones).toContain(m1);
          expect(row1.delivery_status).not.toBe('accepted');
          expect(h.coordinator.getProjection('s-b').pendingQueue).toHaveLength(0);
          if (mode === 'controlInput') {
            expect((firstRes as { kind: string }).kind).toBe('fallback');
          } else {
            expect(firstRes).toBe(false);
          }
          expect(h.coordinator.isInFlightPeerSteer('s-b', m1)).toBe(false);
          await h.coordinator.awaitLatestSnapshotPersistence('s-b');
          await h.dispose(true);

          hReopen = createDesktopBoardApiHarness({ dbPath, settingsDir, accountScopeId: 'stop-acct' });
          await hReopen.coordinator.ensureQueueRestored('s-b');
          await hReopen.hub.recoverPeerCollabOnStartup();
          hReopen.coordinator.resumeRestoredQueueForStartup('s-b');
          await hReopen.finishTurn('s-b');
          expect(hReopen.sentTurns.filter((t) => t.clientId === m1)).toHaveLength(0);
          const reopenedRow = hReopen.rawDb
            .prepare('SELECT delivery_status FROM orca_team_messages WHERE id = ?')
            .get(m1) as { delivery_status: string };
          expect(reopenedRow.delivery_status).not.toBe('accepted');
        } else if (op === 'double') {
          expect(observedSteers).toHaveLength(1);
          expect(row1.delivery_status).toBe('accepted');
          if (mode === 'controlInput') {
            expect((firstRes as { kind: string }).kind).toBe('steered');
            expect((opResult as { kind: string }).kind).toBe('fallback');
          } else {
            expect(firstRes).toBe(true);
            expect(opResult).toBe(false);
          }
        } else if (op === 'drainTurnEnd') {
          expect(h.coordinator.isInFlightPeerSteer('s-b', m1)).toBe(false);
          await vi.waitFor(() => {
            expect(h.sentTurns.filter((t) => t.clientId === m1).length + observedSteers.length).toBe(1);
          });
        } else if (op === 'validateThrow' || op === 'validateDefer') {
          expect(observedSteers).toHaveLength(0);
          expect(h.coordinator.isInFlightPeerSteer('s-b', m1)).toBe(false);
          const editAfterFailure = await h.hub.editPeerQueuedMessage({
            callerSessionId: 's-a',
            targetSessionId: 's-b',
            messageId: m1,
            body: 'UNLOCKED_AFTER_FAIL',
          });
          expect(editAfterFailure.ok).toBe(true);
        }
      } finally {
        releaseValidate();
        await hReopen?.dispose(true).catch(() => undefined);
        await h.dispose(sharedRoot !== null).catch(() => undefined);
        if (sharedRoot) fs.rmSync(sharedRoot, { recursive: true, force: true });
      }
    };

    for (const mode of ['steerFallbackFalse', 'steerUiDefault', 'controlInput'] as const) {
      for (const op of [
        'cancel',
        'edit',
        'merge',
        'remove',
        'uiMutations',
        'hold',
        'stopKeepTrueFast',
        'stopKeepTrueDelayed',
        'stopKeepFalseFast',
        'stopKeepFalseDelayed',
        'double',
        'drainTurnEnd',
        'validateThrow',
        'validateDefer',
      ] as const) {
        await runSteerFirst(mode, op);
      }
    }

    const runReverseOrder = async (kind: 'cancelFirst' | 'editFirst' | 'removeFirst' | 'stopFirst') => {
      const sharedRoot = fs.mkdtempSync(path.join(os.tmpdir(), `orca-rev-${kind}-`));
      const dbPath = path.join(sharedRoot, 'rev.db');
      const settingsDir = path.join(sharedRoot, 'settings');
      const h = createDesktopBoardApiHarness({ dbPath, settingsDir, accountScopeId: 'rev-acct' });
      let hReopen: ReturnType<typeof createDesktopBoardApiHarness> | null = null;
      const observedSteers: Array<{ text: string }> = [];
      const turnSession = { id: 's-b', sessionInstanceId: 'inst-rev' };
      const origDeps = (h.coordinator as unknown as {
        deps: {
          steerToAgent?: (
            sid: string,
            msg: unknown,
            opts?: { beforeProviderStart?: () => Promise<void> },
          ) => Promise<void>;
          onSteerAccepted?: (sid: string, item: unknown) => Promise<void>;
          getTurnSessionIdentity?: (sid: string) => unknown;
          getTurnGeneration?: (sid: string) => number;
          supportsSameTurnSteer?: (sid: string) => boolean;
        };
      }).deps;
      origDeps.getTurnSessionIdentity = () => turnSession;
      origDeps.getTurnGeneration = () => 1;
      origDeps.supportsSameTurnSteer = () => true;
      origDeps.onSteerAccepted = async (sid, item) => {
        const acceptedItem = item as { clientId: string };
        h.rawDb
          .prepare(
            `INSERT OR IGNORE INTO messages (id, client_id, session_id, role, content, created_at)
             VALUES (?, ?, ?, 'user', ?, ?)`,
          )
          .run(`rev-usr-${acceptedItem.clientId}-${observedSteers.length}`, acceptedItem.clientId, sid, 'steered', Date.now());
        await h.hub.confirmPeerMessageDelivered({ sessionId: sid, item: item as never, mode: 'steer' });
      };
      origDeps.steerToAgent = async (_sid, msg, opts) => {
        if (opts?.beforeProviderStart) await opts.beforeProviderStart();
        const text = typeof msg === 'string' ? msg : JSON.stringify(msg);
        observedSteers.push({ text });
      };

      try {
        seedTeam(h.rawDb, 'tm-rev', 'ld-rev', [
          { workerId: 'wa', sessionId: 's-a', label: 'A' },
          { workerId: 'wb', sessionId: 's-b', label: 'B' },
        ]);
        await h.ipc.setTeamLinks({
          teamId: 'tm-rev',
          actor: 'user',
          changes: [{ memberASessionId: 's-a', memberBSessionId: 's-b', action: 'connect' }],
        });
        h.busySessions.add('s-b');
        await h.coordinator.ensureQueueRestored('s-b');
        const sent = await h.hub.sendPeerMessage({
          senderSessionId: 's-a',
          recipientSessionId: 's-b',
          requestId: `rev-req-${kind}`,
          body: 'DO_REAL_WORK',
        });
        expect(sent.ok).toBe(true);
        if (!sent.ok) return;
        const mId = sent.message.id;
        const queued = h.coordinator.getQueueControlSnapshot('s-b').pendingQueue.find((q) => q.clientId === mId)!;

        if (kind === 'cancelFirst' || kind === 'editFirst') {
          let releaseStore!: () => void;
          const storeGate = new Promise<void>((resolve) => {
            releaseStore = resolve;
          });
          let notifyStoreEntered!: () => void;
          const storeEntered = new Promise<void>((resolve) => {
            notifyStoreEntered = resolve;
          });
          const storeObj = h.store as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
          const methodName = kind === 'cancelFirst' ? 'cancelMessage' : 'editMessage';
          const origMethod = storeObj[methodName]!.bind(h.store);
          storeObj[methodName] = async (...args: unknown[]) => {
            notifyStoreEntered();
            await storeGate;
            return origMethod(...args);
          };

          const opPromise =
            kind === 'cancelFirst'
              ? h.hub.cancelPeerQueuedMessage({ callerSessionId: 's-a', targetSessionId: 's-b', messageId: mId })
              : h.hub.editPeerQueuedMessage({
                  callerSessionId: 's-a',
                  targetSessionId: 's-b',
                  messageId: mId,
                  body: 'UPDATE',
                });
          await storeEntered;

          const steerDirect = await h.coordinator.steer('s-b', queued, { removeFromQueue: true });
          const steerCtrl = await h.coordinator.steerControlInputWithOutcome(
            's-b',
            { queuedClientId: mId },
            { session: turnSession, turnGeneration: 1 },
          );
          expect(steerDirect).toBe(false);
          expect(steerCtrl.kind).toBe('fallback');
          expect(h.coordinator.isInFlightPeerSteer('s-b', mId)).toBe(false);

          releaseStore();
          const opRes = await opPromise;
          expect(opRes.ok).toBe(true);

          if (kind === 'cancelFirst') {
            expect(h.coordinator.getProjection('s-b').pendingQueue).toHaveLength(0);
            expect(observedSteers).toHaveLength(0);
            await h.coordinator.awaitLatestSnapshotPersistence('s-b');
            await h.dispose(true);

            hReopen = createDesktopBoardApiHarness({ dbPath, settingsDir, accountScopeId: 'rev-acct' });
            await hReopen.coordinator.ensureQueueRestored('s-b');
            await hReopen.hub.recoverPeerCollabOnStartup();
            hReopen.coordinator.resumeRestoredQueueForStartup('s-b');
            await hReopen.finishTurn('s-b');
            expect(hReopen.sentTurns.filter((t) => t.clientId === mId)).toHaveLength(0);
            const row = hReopen.rawDb
              .prepare('SELECT delivery_status FROM orca_team_messages WHERE id = ?')
              .get(mId) as { delivery_status: string };
            expect(row.delivery_status).toBe('cancelled');
            return;
          }

          const steerAfterEdit = await h.coordinator.steer('s-b', queued, { removeFromQueue: true });
          expect(steerAfterEdit).toBe(true);
          expect(observedSteers).toHaveLength(1);
          expect(observedSteers[0]!.text).toContain('UPDATE');
          expect(observedSteers[0]!.text).not.toContain('DO_REAL_WORK');
          const row = h.rawDb
            .prepare('SELECT delivery_status, revision, body FROM orca_team_messages WHERE id = ?')
            .get(mId) as { delivery_status: string; revision: number; body: string };
          expect(row).toEqual({ delivery_status: 'accepted', revision: 2, body: 'UPDATE' });
        } else {
          if (kind === 'removeFirst') {
            h.coordinator.remove('s-b', mId);
          } else {
            h.busySessions.delete('s-b');
            h.coordinator.stop('s-b', { keepQueue: false });
          }
          const resSteer = await h.coordinator.steer('s-b', queued, { removeFromQueue: true });
          expect(resSteer).toBe(false);
          expect(observedSteers).toHaveLength(0);
          expect(h.sentTurns.filter((t) => t.clientId === mId)).toHaveLength(0);
        }
      } finally {
        await hReopen?.dispose(true).catch(() => undefined);
        await h.dispose(true).catch(() => undefined);
        fs.rmSync(sharedRoot, { recursive: true, force: true });
      }
    };

    await runReverseOrder('cancelFirst');
    await runReverseOrder('editFirst');
    await runReverseOrder('removeFirst');
    await runReverseOrder('stopFirst');
  }, 45_000);

  it('blocks queued steer at Desktop IPC entry before coordinator handoff across stop, remove, cancel, edit, duplicate receipt, resume, reopen, and disabled non-peer controls', async () => {
    const { createInputSteerHarness, createInputStopHarness } = await import('./inputEnqueueHarness.js');
    const { saveCancelledInputDelivery } = await import('../../localDb/agentInputQueueSnapshots.js');
    const { getSessionRowSnapshot } = await import('../../localDb/sessionDispatchSnapshot.js');

    type Stage =
      | 'first-await-review'
      | 'read-real'
      | 'read-pending'
      | 'hydrate-pending'
      | 'final-dm-pending'
      | 'no-stop';
    type Action =
      | 'stop-keep-fast'
      | 'stop-keep-delayed'
      | 'stop-drop-fast'
      | 'stop-drop-delayed'
      | 'remove'
      | 'cancel'
      | 'edit'
      | 'none';

    const runDesktopIpcCase = async (params: {
      stage: Stage;
      action: Action;
      peerCollabEnabled: boolean;
    }) => {
      const prevEnv = process.env.CINDY_ORCA_PEER_COLLAB;
      if (params.peerCollabEnabled) process.env.CINDY_ORCA_PEER_COLLAB = '1';
      else delete process.env.CINDY_ORCA_PEER_COLLAB;

      const sharedRoot = fs.mkdtempSync(path.join(os.tmpdir(), `orca-ipc-early-${params.stage}-${params.action}-`));
      const dbPath = path.join(sharedRoot, 'early.db');
      const settingsDir = path.join(sharedRoot, 'settings');
      const h = createDesktopBoardApiHarness({ dbPath, settingsDir, accountScopeId: 'ipc-early-acct' });
      let hReopen: ReturnType<typeof createDesktopBoardApiHarness> | null = null;
      let releaseGate = () => {};
      try {
        const sid = 's-b';
        const c = h.coordinator;
        const deps = (c as unknown as {
          deps: {
            getTurnSessionIdentity?: (id: string) => unknown;
            getTurnGeneration?: (id: string) => number;
            supportsSameTurnSteer?: (id: string) => boolean;
            abortSession?: (id: string) => Promise<void>;
            onDiscardedQueuedMessage?: (id: string, item: { clientId: string; orcaPeerDelivery?: unknown }, opts?: { mergedInto?: string; admissionFailed?: boolean }) => void;
            sendToAgent: (...args: unknown[]) => Promise<unknown>;
            steerToAgent?: (...args: unknown[]) => Promise<unknown>;
          };
        }).deps;
        const session = { id: sid, sessionInstanceId: 'inst-early' };
        const fast = params.action === 'stop-keep-fast' || params.action === 'stop-drop-fast';
        const keep = params.action === 'stop-keep-fast' || params.action === 'stop-keep-delayed';
        deps.getTurnSessionIdentity = () => session;
        deps.getTurnGeneration = () => 1;
        deps.supportsSameTurnSteer = () => true;
        const abortSession = async (id: string) => {
          if (fast) h.busySessions.delete(id);
        };
        deps.abortSession = abortSession;

        let sealPromise = Promise.resolve();
        const origDiscard = deps.onDiscardedQueuedMessage;
        deps.onDiscardedQueuedMessage = (targetSid, discardedItem, opts) => {
          origDiscard?.(targetSid, discardedItem, opts);
          if (discardedItem.orcaPeerDelivery && !opts?.mergedInto && !opts?.admissionFailed) {
            sealPromise = saveCancelledInputDelivery(targetSid, discardedItem.clientId).then(() => undefined);
          }
        };

        let markEntered = () => {};
        const entered = new Promise<void>((resolve) => {
          markEntered = resolve;
        });
        const gate = new Promise<void>((resolve) => {
          releaseGate = resolve;
        });

        let botDmCalls = 0;
        const steerApi = createInputSteerHarness(c, {
          remote: false,
          assertReviewExternalInputAllowed: async () => {
            if (params.stage === 'first-await-review') {
              markEntered();
              await gate;
            }
          },
          observeLocalInputClearBoundary: async (id: string) => {
            const lookup = getSessionRowSnapshot(id);
            if (params.stage === 'read-real') {
              markEntered();
            } else if (params.stage === 'read-pending') {
              markEntered();
              await gate;
            }
            const snapshot = await lookup;
            c.observeClearBoundary(id, snapshot?.clearedAt);
          },
          hydrateQueuedAgentReferences: async (queuedItem) => {
            if (params.stage === 'hydrate-pending') {
              markEntered();
              await gate;
            }
            return queuedItem;
          },
          assertBotDmThreadInputAllowed: async () => {
            botDmCalls += 1;
            if (params.stage === 'final-dm-pending' && botDmCalls === 2) {
              markEntered();
              await gate;
            }
          },
        });
        const stopApi = createInputStopHarness(
          { coordinator: c, abortSession },
          { remote: false, awaitQueuePersistence: (id) => c.awaitLatestSnapshotPersistence(id) },
        );

        let messageId: string;
        if (params.peerCollabEnabled) {
          seedTeam(h.rawDb, 'tm-early', 'ld-early', [
            { workerId: 'wa', sessionId: 's-a', label: 'A' },
            { workerId: 'wb', sessionId: sid, label: 'B' },
          ]);
          const linked = await h.ipc.setTeamLinks({
            teamId: 'tm-early',
            actor: 'user',
            changes: [{ memberASessionId: 's-a', memberBSessionId: sid, action: 'connect' }],
          });
          expect(linked.ok).toBe(true);
          h.busySessions.add(sid);
          await c.ensureQueueRestored(sid);
          const sent = await h.hub.sendPeerMessage({
            senderSessionId: 's-a',
            recipientSessionId: sid,
            requestId: `req-${params.stage}-${params.action}`,
            body: 'DO_REAL_WORK',
          });
          expect(sent.ok).toBe(true);
          if (!sent.ok) throw new Error('send failed');
          messageId = sent.message.id;
        } else {
          h.rawDb
            .prepare(
              `INSERT OR IGNORE INTO sessions (id, title, status, agent_kind, working_dir, created_at, updated_at)
               VALUES (?, ?, 'active', 'claude-code', '/tmp/orca-disabled', ?, ?)`,
            )
            .run(sid, 'Ordinary Session', Date.now(), Date.now());
          h.busySessions.add(sid);
          await c.ensureQueueRestored(sid);
          messageId = `plain-${params.stage}-${params.action}`;
          c.enqueue(sid, {
            clientId: messageId,
            text: 'PLAIN_QUEUED_WORK',
            persistedContent: 'PLAIN_QUEUED_WORK',
            model: 'claude-sonnet-4-6',
            effort: '',
            permissionMode: 'default',
            workingDir: '/tmp/orca-disabled',
            chatMessage: {
              clientId: messageId,
              role: 'user',
              content: 'PLAIN_QUEUED_WORK',
            },
            createOpts: {
              agentKind: 'claude-code',
              workingDir: '/tmp/orca-disabled',
              model: 'claude-sonnet-4-6',
            },
          });
        }

        const queuedItem = c.getProjection(sid).pendingQueue.find((q) => q.clientId === messageId);
        expect(queuedItem).toBeTruthy();

        const observedSteers: string[] = [];
        const observedSends: string[] = [];
        const origSend = deps.sendToAgent;
        const origSteer = deps.steerToAgent;
        deps.sendToAgent = async (...args: unknown[]) => {
          observedSends.push(String(args[1]));
          return origSend(...args);
        };
        deps.steerToAgent = async (...args: unknown[]) => {
          observedSteers.push(String(args[1]));
          return origSteer ? origSteer(...args) : undefined;
        };

        const steerPromise = steerApi.steer({}, sid, structuredClone(queuedItem!), { removeFromQueue: true });
        if (params.stage !== 'no-stop') {
          await Promise.race([
            entered,
            steerPromise.then(() => {
              throw new Error(`missed early gate for ${params.stage}/${params.action}`);
            }),
          ]);
        }

        if (params.action === 'remove') {
          c.remove(sid, messageId);
        } else if (params.action === 'cancel') {
          const cancelled = await h.hub.cancelPeerQueuedMessage({
            callerSessionId: 's-a',
            targetSessionId: sid,
            messageId,
          });
          expect(cancelled.ok).toBe(true);
        } else if (params.action === 'edit') {
          const edited = await h.hub.editPeerQueuedMessage({
            callerSessionId: 's-a',
            targetSessionId: sid,
            messageId,
            body: 'UPDATED_BODY_V2',
          });
          expect(edited.ok).toBe(true);
        } else if (params.action.startsWith('stop-')) {
          const stopProj = await stopApi(
            sid,
            keep ? { keepQueue: true, pauseQueue: true } : { keepQueue: false },
          );
          expect(stopProj.queuePaused).toBe(keep);
        }

        await sealPromise;
        releaseGate();
        const steerResult = await steerPromise;
        await c.awaitLatestSnapshotPersistence(sid);
        await new Promise((r) => setImmediate(r));
        await c.awaitLatestSnapshotPersistence(sid);

        if (params.stage === 'no-stop') {
          expect(steerResult).toBe(true);
          expect(observedSteers).toHaveLength(1);
          expect(observedSends).toHaveLength(0);
          const duplicateResult = await steerApi.steer({}, sid, structuredClone(queuedItem!), { removeFromQueue: true });
          expect(duplicateResult).toBe(true);
          expect(observedSteers).toHaveLength(1);
          expect(observedSends).toHaveLength(0);
          return;
        }

        expect(steerResult).toBe(false);
        expect(observedSteers).toHaveLength(0);
        expect(observedSends).toHaveLength(0);

        const projAfter = c.getProjection(sid);
        if (params.action === 'stop-keep-fast' || params.action === 'stop-keep-delayed') {
          expect(projAfter.queuePaused).toBe(true);
          expect(projAfter.pendingQueue.map((q) => q.clientId)).toEqual([messageId]);
          if (params.peerCollabEnabled) {
            const center = h.rawDb
              .prepare('SELECT delivery_status FROM orca_team_messages WHERE id = ?')
              .get(messageId) as { delivery_status: string };
            expect(center.delivery_status).toBe('queued');
          }
          h.busySessions.delete(sid);
          c.resume(sid);
          await vi.waitFor(() => {
            expect(observedSends.length + observedSteers.length).toBe(1);
          });
          expect(observedSends).toHaveLength(1);
          expect(observedSteers).toHaveLength(0);
        } else if (params.action === 'stop-drop-fast' || params.action === 'stop-drop-delayed') {
          expect(projAfter.queuePaused).toBe(false);
          expect(projAfter.pendingQueue).toHaveLength(0);
          if (params.peerCollabEnabled) {
            const receipts = h.rawDb
              .prepare('SELECT role FROM messages WHERE client_id = ?')
              .all(messageId) as Array<{ role: string }>;
            expect(receipts.map((r) => r.role)).toEqual(['message_tombstone']);
            const center = h.rawDb
              .prepare('SELECT delivery_status FROM orca_team_messages WHERE id = ?')
              .get(messageId) as { delivery_status: string };
            expect(center.delivery_status).not.toBe('accepted');
          }
          await h.dispose(true);
          hReopen = createDesktopBoardApiHarness({ dbPath, settingsDir, accountScopeId: 'ipc-early-acct' });
          await hReopen.coordinator.ensureQueueRestored(sid);
          if (params.peerCollabEnabled) await hReopen.hub.recoverPeerCollabOnStartup();
          hReopen.coordinator.resumeRestoredQueueForStartup(sid);
          await hReopen.finishTurn(sid);
          expect(hReopen.sentTurns.filter((t) => t.clientId === messageId)).toHaveLength(0);
        } else if (params.action === 'remove' || params.action === 'cancel') {
          expect(projAfter.pendingQueue).toHaveLength(0);
          if (params.peerCollabEnabled && params.action === 'cancel') {
            const center = h.rawDb
              .prepare('SELECT delivery_status FROM orca_team_messages WHERE id = ?')
              .get(messageId) as { delivery_status: string };
            expect(center.delivery_status).toBe('cancelled');
          }
        } else if (params.action === 'edit') {
          expect(projAfter.pendingQueue).toHaveLength(1);
          expect(projAfter.pendingQueue[0]?.text).toContain('UPDATED_BODY_V2');
          const center = h.rawDb
            .prepare('SELECT delivery_status, revision, body FROM orca_team_messages WHERE id = ?')
            .get(messageId) as { delivery_status: string; revision: number; body: string };
          expect(center.delivery_status).toBe('queued');
          expect(center.revision).toBe(2);
          expect(center.body).toBe('UPDATED_BODY_V2');
        }
      } finally {
        releaseGate();
        await hReopen?.dispose(true).catch(() => undefined);
        await h.dispose(true).catch(() => undefined);
        fs.rmSync(sharedRoot, { recursive: true, force: true });
        if (prevEnv === undefined) delete process.env.CINDY_ORCA_PEER_COLLAB;
        else process.env.CINDY_ORCA_PEER_COLLAB = prevEnv;
      }
    };

    for (const stage of ['first-await-review', 'read-real', 'read-pending', 'hydrate-pending', 'final-dm-pending'] as const) {
      for (const action of ['stop-keep-fast', 'stop-keep-delayed', 'stop-drop-fast', 'stop-drop-delayed'] as const) {
        await runDesktopIpcCase({ stage, action, peerCollabEnabled: true });
      }
    }
    await runDesktopIpcCase({ stage: 'read-pending', action: 'remove', peerCollabEnabled: true });
    await runDesktopIpcCase({ stage: 'hydrate-pending', action: 'remove', peerCollabEnabled: true });
    await runDesktopIpcCase({ stage: 'read-pending', action: 'cancel', peerCollabEnabled: true });
    await runDesktopIpcCase({ stage: 'read-pending', action: 'edit', peerCollabEnabled: true });
    await runDesktopIpcCase({ stage: 'no-stop', action: 'none', peerCollabEnabled: true });

    await runDesktopIpcCase({ stage: 'read-pending', action: 'stop-keep-fast', peerCollabEnabled: false });
    await runDesktopIpcCase({ stage: 'read-pending', action: 'stop-drop-delayed', peerCollabEnabled: false });
    await runDesktopIpcCase({ stage: 'read-pending', action: 'remove', peerCollabEnabled: false });
    await runDesktopIpcCase({ stage: 'no-stop', action: 'none', peerCollabEnabled: false });
  }, 45_000);

  it('converges confirmed tombstoned peer messages on write, retry, restart, and disconnect while keeping preview read-only and protecting handoff, uncertain, paused, merged, admission-failed, and empty-queue rows', async () => {
    const prevEnv = process.env.CINDY_ORCA_PEER_COLLAB;
    process.env.CINDY_ORCA_PEER_COLLAB = '1';
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-pr5-tombstone-conv-'));
    const dbPath = path.join(root, 'db.sqlite');
    const settingsDir = path.join(root, 'settings');
    fs.mkdirSync(settingsDir, { recursive: true });
    let h1: ReturnType<typeof createDesktopBoardApiHarness> | null = null;
    let h2: ReturnType<typeof createDesktopBoardApiHarness> | null = null;
    let h3: ReturnType<typeof createDesktopBoardApiHarness> | null = null;
    try {
      h1 = createDesktopBoardApiHarness({ dbPath, settingsDir, accountScopeId: 'tomb-acct' });
      const teamId = 'tm-tomb';
      const leadId = 'ld-tomb';
      seedTeam(h1.rawDb, teamId, leadId, [
        { workerId: 'wt-a', sessionId: 'st-a', label: 'A' },
        { workerId: 'wt-b', sessionId: 'st-b', label: 'B' },
      ]);
      await h1.hub.setTeamLinks({
        teamId,
        actor: 'user',
        changes: [{ memberASessionId: 'st-a', memberBSessionId: 'st-b', action: 'connect' }],
      });

      const wireDesktopDiscard = (harness: ReturnType<typeof createDesktopBoardApiHarness>, opts?: {
        skipSeal?: boolean;
        skipReconcile?: boolean;
        onSealPromise?: (p: Promise<void>) => void;
      }) => {
        const deps = (harness.coordinator as unknown as {
          deps: {
            onDiscardedQueuedMessage?: (
              sid: string,
              item: { clientId: string; mergedDeliveryClientIds?: string[]; orcaPeerDelivery?: { teamMessageId?: string } },
              discardOpts?: { mergedInto?: string; admissionFailed?: boolean },
            ) => void;
          };
        }).deps;
        const origDiscard = deps.onDiscardedQueuedMessage;
        deps.onDiscardedQueuedMessage = (sid, item, discardOpts) => {
          origDiscard?.(sid, item, discardOpts);
          if (!item.orcaPeerDelivery || discardOpts?.mergedInto || discardOpts?.admissionFailed) return;
          if (opts?.skipSeal) return;
          const ids = [
            ...new Set([
              item.clientId,
              ...(item.orcaPeerDelivery.teamMessageId ? [item.orcaPeerDelivery.teamMessageId] : []),
              ...(item.mergedDeliveryClientIds ?? []),
            ]),
          ];
          const p = Promise.all(
            ids.map((cid) =>
              saveCancelledInputDelivery(sid, cid).then(
                (sealed) => (sealed === true ? cid : null),
                () => null,
              ),
            ),
          ).then(async (sealedList) => {
            const sealedIds = sealedList.filter((x): x is string => typeof x === 'string' && x.length > 0);
            if (!opts?.skipReconcile && sealedIds.length > 0) {
              await harness.hub.reconcileDiscardedPeerMessage({
                sessionId: sid,
                item: item as never,
                messageIds: sealedIds,
              });
            }
          });
          opts?.onSealPromise?.(p);
        };
      };

      const pendingSeals: Promise<void>[] = [];
      wireDesktopDiscard(h1, { onSealPromise: (p) => pendingSeals.push(p) });

      await h1.coordinator.ensureQueueRestored('st-a');
      await h1.coordinator.ensureQueueRestored('st-b');
      h1.busySessions.add('st-b');

      const snapInitA = await h1.hub.getBoardSnapshot({
        teamId,
        callerSessionId: 'st-a',
        callerRole: 'worker',
        includeLinks: true,
      });
      expect(snapInitA.ok).toBe(true);
      if (!snapInitA.ok) throw new Error('expected init snap A');

      const qStop = await h1.hub.sendPeerMessage({
        senderSessionId: 'st-a',
        recipientSessionId: 'st-b',
        requestId: 'tomb-stop-1',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: 'assign-real-1',
        body: 'QUESTION_DROPPED_BY_STOP',
      });
      expect(qStop.ok && qStop.dispatchMode === 'queued').toBe(true);
      if (!qStop.ok) throw new Error('expected qStop');
      const mStopId = qStop.message.id;

      const snapBeforeStopA = await h1.hub.getBoardSnapshot({
        teamId,
        callerSessionId: 'st-a',
        callerRole: 'worker',
        includeLinks: true,
      });
      const snapBeforeStopB = await h1.hub.getBoardSnapshot({
        teamId,
        callerSessionId: 'st-b',
        callerRole: 'worker',
        includeLinks: true,
      });
      if (!snapBeforeStopA.ok || !snapBeforeStopB.ok) throw new Error('expected snaps');
      const seqBeforeStop = snapBeforeStopA.cursor.afterSeq;

      const waitWhileQueued = await h1.hub.evaluateWorkerTurnPeerState({
        sessionId: 'st-a',
        finalText: 'waiting on B',
        status: 'done',
      });
      expect(waitWhileQueued.waitingLeadAssignmentIds).toEqual(['assign-real-1']);

      h1.coordinator.stop('st-b', { keepQueue: false });
      await Promise.all(pendingSeals.splice(0));
      await awaitAgentInputQueueSnapshotPersistence('st-b');

      const dbRowAfterStop = h1.rawDb
        .prepare('SELECT delivery_status, error_code, change_seq FROM orca_team_messages WHERE id = ?')
        .get(mStopId) as { delivery_status: string; error_code: string | null; change_seq: number };
      expect(dbRowAfterStop.delivery_status).toBe('rejected');
      expect(dbRowAfterStop.error_code).toBe('DELIVERY_REMOVED');
      expect(dbRowAfterStop.change_seq).toBeGreaterThan(seqBeforeStop);

      const deltaA = await h1.hub.syncBoardDelta({
        teamId,
        callerSessionId: 'st-a',
        callerRole: 'worker',
        afterSeq: seqBeforeStop,
        accountScopeId: snapBeforeStopA.cursor.accountScopeId,
        hostInstanceId: snapBeforeStopA.cursor.hostInstanceId,
        dbInstanceId: snapBeforeStopA.cursor.dbInstanceId,
        syncEpoch: snapBeforeStopA.cursor.syncEpoch,
        teamCreatedAt: snapBeforeStopA.cursor.teamCreatedAt,
        boardEpoch: snapBeforeStopA.cursor.boardEpoch,
      });
      const deltaB = await h1.hub.syncBoardDelta({
        teamId,
        callerSessionId: 'st-b',
        callerRole: 'worker',
        afterSeq: snapBeforeStopB.cursor.afterSeq,
        accountScopeId: snapBeforeStopB.cursor.accountScopeId,
        hostInstanceId: snapBeforeStopB.cursor.hostInstanceId,
        dbInstanceId: snapBeforeStopB.cursor.dbInstanceId,
        syncEpoch: snapBeforeStopB.cursor.syncEpoch,
        teamCreatedAt: snapBeforeStopB.cursor.teamCreatedAt,
        boardEpoch: snapBeforeStopB.cursor.boardEpoch,
      });
      expect(deltaA.ok && !deltaA.resetRequired).toBe(true);
      expect(deltaB.ok && !deltaB.resetRequired).toBe(true);
      if (deltaA.ok && !deltaA.resetRequired) {
        const hit = deltaA.changes.find((m) => m.id === mStopId);
        expect(hit?.deliveryStatus).toBe('rejected');
        expect(hit?.errorCode).toBe('DELIVERY_REMOVED');
      }
      if (deltaB.ok && !deltaB.resetRequired) {
        const hit = deltaB.changes.find((m) => m.id === mStopId);
        expect(hit?.deliveryStatus).toBe('rejected');
        expect(hit?.errorCode).toBe('DELIVERY_REMOVED');
      }

      const waitAfterStop = await h1.hub.evaluateWorkerTurnPeerState({
        sessionId: 'st-a',
        finalText: 're-evaluate after B stop',
        status: 'done',
      });
      expect(waitAfterStop.waitingLeadAssignmentIds).toEqual([]);
      expect(waitAfterStop.uncertainLeadAssignmentIds).toEqual([]);

      const qCancelControl = await h1.hub.sendPeerMessage({
        senderSessionId: 'st-a',
        recipientSessionId: 'st-b',
        requestId: 'tomb-cancel-ctrl',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: 'assign-real-ctrl',
        body: 'QUESTION_CANCEL_CTRL',
      });
      expect(qCancelControl.ok && qCancelControl.dispatchMode === 'queued').toBe(true);
      if (!qCancelControl.ok) throw new Error('expected qCancelControl');
      const waitCtrlBefore = await h1.hub.evaluateWorkerTurnPeerState({
        sessionId: 'st-a',
        finalText: 'waiting ctrl',
        status: 'done',
      });
      expect(waitCtrlBefore.waitingLeadAssignmentIds).toEqual(['assign-real-ctrl']);
      const cancelRes = await h1.hub.cancelPeerQueuedMessage({
        callerSessionId: 'st-a',
        targetSessionId: 'st-b',
        messageId: qCancelControl.message.id,
      });
      expect(cancelRes.ok).toBe(true);
      const waitCtrlAfter = await h1.hub.evaluateWorkerTurnPeerState({
        sessionId: 'st-a',
        finalText: 'follow-up after cancel',
        status: 'done',
      });
      expect(waitCtrlAfter.waitingLeadAssignmentIds).toEqual([]);

      const qRemove = await h1.hub.sendPeerMessage({
        senderSessionId: 'st-a',
        recipientSessionId: 'st-b',
        requestId: 'tomb-remove-1',
        messageKind: 'request',
        expectsReply: false,
        body: 'DROPPED_BY_REMOVE',
      });
      expect(qRemove.ok && qRemove.dispatchMode === 'queued').toBe(true);
      if (!qRemove.ok) throw new Error('expected qRemove');
      h1.coordinator.remove('st-b', qRemove.message.id);
      await Promise.all(pendingSeals.splice(0));
      await awaitAgentInputQueueSnapshotPersistence('st-b');
      const rowAfterRemove = h1.rawDb
        .prepare('SELECT delivery_status, error_code FROM orca_team_messages WHERE id = ?')
        .get(qRemove.message.id) as { delivery_status: string; error_code: string | null };
      expect(rowAfterRemove.delivery_status).toBe('rejected');
      expect(rowAfterRemove.error_code).toBe('DELIVERY_REMOVED');

      const qPaused = await h1.hub.sendPeerMessage({
        senderSessionId: 'st-a',
        recipientSessionId: 'st-b',
        requestId: 'tomb-paused-1',
        body: 'STAYS_PAUSED_NOT_REMOVED',
      });
      expect(qPaused.ok && qPaused.dispatchMode === 'queued').toBe(true);
      if (!qPaused.ok) throw new Error('expected qPaused');
      h1.coordinator.stop('st-b', { keepQueue: true, pauseQueue: true });
      await Promise.all(pendingSeals.splice(0));
      await awaitAgentInputQueueSnapshotPersistence('st-b');
      const rowPaused = h1.rawDb
        .prepare('SELECT delivery_status FROM orca_team_messages WHERE id = ?')
        .get(qPaused.message.id) as { delivery_status: string };
      expect(rowPaused.delivery_status).toBe('queued');
      h1.coordinator.remove('st-b', qPaused.message.id);
      await Promise.all(pendingSeals.splice(0));

      const qCenterFail = await h1.hub.sendPeerMessage({
        senderSessionId: 'st-a',
        recipientSessionId: 'st-b',
        requestId: 'tomb-center-fail-1',
        body: 'CENTER_WRITE_FAIL_THEN_RETRY',
      });
      expect(qCenterFail.ok && qCenterFail.dispatchMode === 'queued').toBe(true);
      if (!qCenterFail.ok) throw new Error('expected qCenterFail');
      const origReconcile = h1.store.reconcileTombstonedPeerMessages.bind(h1.store);
      let failOnce = true;
      h1.store.reconcileTombstonedPeerMessages = async (p) => {
        if (failOnce) {
          failOnce = false;
          throw new Error('simulated transient center failure');
        }
        return origReconcile(p);
      };
      h1.coordinator.remove('st-b', qCenterFail.message.id);
      await Promise.all(pendingSeals.splice(0));
      await awaitAgentInputQueueSnapshotPersistence('st-b');
      const rowWhileCenterFailed = h1.rawDb
        .prepare('SELECT delivery_status FROM orca_team_messages WHERE id = ?')
        .get(qCenterFail.message.id) as { delivery_status: string };
      expect(rowWhileCenterFailed.delivery_status).toBe('queued');

      const previewBeforeRetry = await h1.hub.getBoardSnapshot({
        teamId,
        callerSessionId: leadId,
        callerRole: 'lead',
        includeDisconnectPreview: true,
        disconnectPreviewPairs: [{ memberASessionId: 'st-a', memberBSessionId: 'st-b' }],
      });
      expect(previewBeforeRetry.ok).toBe(true);
      if (previewBeforeRetry.ok) {
        const pairPreview = previewBeforeRetry.disconnectPreviewByPair?.['st-a::st-b'];
        expect(pairPreview?.voidableMessageIds).toEqual([]);
        expect(pairPreview?.uncertainMessageIds).toEqual([]);
      }
      const rowStillUntouchedByPreview = h1.rawDb
        .prepare('SELECT delivery_status FROM orca_team_messages WHERE id = ?')
        .get(qCenterFail.message.id) as { delivery_status: string };
      expect(rowStillUntouchedByPreview.delivery_status).toBe('queued');

      await h1.hub.evaluateWorkerTurnPeerState({
        sessionId: 'st-a',
        finalText: 'flush pending discard retry',
        status: 'done',
      });
      const rowAfterRetry = h1.rawDb
        .prepare('SELECT delivery_status, error_code FROM orca_team_messages WHERE id = ?')
        .get(qCenterFail.message.id) as { delivery_status: string; error_code: string | null };
      expect(rowAfterRetry.delivery_status).toBe('rejected');
      expect(rowAfterRetry.error_code).toBe('DELIVERY_REMOVED');

      const nowMs = Date.now();
      const insertRow = (id: string, status: string, req: string) => {
        h1!.rawDb
          .prepare(
            `INSERT INTO orca_team_messages (id, team_id, sender_session_id, recipient_session_id, request_id, channel_kind, link_epoch, message_kind, expects_reply, body, delivery_mode, delivery_status, revision, change_seq, created_at, updated_at)
             VALUES (?, ?, 'st-a', 'st-b', ?, 'peer', 1, 'request', 0, ?, 'queue', ?, 1, 99, ?, ?)`,
          )
          .run(id, teamId, req, id, status, nowMs, nowMs);
      };

      insertRow('m-prot-handoff-clear', 'queued', 'req-prot-hc');
      h1.rawDb
        .prepare(
          `INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at)
           VALUES ('msg-hc', 'm-prot-handoff-clear', 'st-b', 'user', 'ok', '{"peerHandoffConfirmed":1}', ?)`,
        )
        .run(nowMs - 5000);
      h1.rawDb.prepare(`UPDATE sessions SET cleared_at = ? WHERE id = 'st-b'`).run(nowMs - 1000);

      insertRow('m-prot-preparing-clear', 'queued', 'req-prot-pc');
      h1.rawDb
        .prepare(
          `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
           VALUES ('msg-pc', 'm-prot-preparing-clear', 'st-b', 'user', 'preparing', ?)`,
        )
        .run(nowMs - 5000);

      insertRow('m-prot-empty-no-tomb', 'queued', 'req-prot-empty');

      insertRow('m-prot-merged-child', 'queued', 'req-prot-mc');
      insertRow('m-prot-merged-parent', 'queued', 'req-prot-mp');
      h1.rawDb
        .prepare(
          `INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at)
           VALUES ('tomb-mc', 'm-prot-merged-child', 'st-b', 'message_tombstone', 'null', ?, ?)`,
        )
        .run(nowMs, nowMs);
      const tsIso = new Date(nowMs).toISOString();
      h1.coordinator.enqueue('st-b', {
        clientId: 'm-prot-merged-parent',
        text: 'MERGED_SURVIVOR',
        persistedContent: 'MERGED_SURVIVOR',
        model: 'claude-sonnet-4-6',
        effort: '',
        permissionMode: 'default',
        workingDir: '/tmp',
        chatMessage: { clientId: 'm-prot-merged-parent', role: 'user', content: 'MERGED_SURVIVOR' },
        mergedDeliveryClientIds: ['m-prot-merged-child'],
        origin: { kind: 'orca', senderSessionId: 'st-a', senderLabel: 'A', displayText: 'MERGED_SURVIVOR' },
        orcaPeerDelivery: { peerRole: 'peer', teamMessageId: 'm-prot-merged-parent', linkEpoch: 1 },
        createOpts: { agentKind: 'claude-code', workingDir: '/tmp', model: 'claude-sonnet-4-6' },
      });

      insertRow('m-crash-gap-restart', 'queued', 'req-gap-rst');
      h1.rawDb
        .prepare(
          `INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at)
           VALUES ('tomb-gap-rst', 'm-crash-gap-restart', 'st-b', 'message_tombstone', 'null', ?, ?)`,
        )
        .run(nowMs, nowMs);

      await awaitAgentInputQueueSnapshotPersistence('st-b');
      await h1.dispose(true);
      h1 = null;

      h2 = createDesktopBoardApiHarness({ dbPath, settingsDir, accountScopeId: 'tomb-acct' });
      const recRes = await h2.hub.recoverPeerCollabOnStartup({ teamId });
      expect(recRes.enabled).toBe(true);

      const statusOf = (id: string) =>
        (h2!.rawDb.prepare('SELECT delivery_status, error_code FROM orca_team_messages WHERE id = ?').get(id) as {
          delivery_status: string;
          error_code: string | null;
        });

      expect(statusOf('m-crash-gap-restart')).toEqual({ delivery_status: 'rejected', error_code: 'DELIVERY_REMOVED' });
      expect(statusOf('m-prot-handoff-clear').delivery_status).toBe('accepted');
      expect(statusOf('m-prot-preparing-clear').delivery_status).toBe('queued');
      expect(statusOf('m-prot-empty-no-tomb').delivery_status).toBe('queued');
      const mergedChildRow = h2.rawDb
        .prepare('SELECT delivery_status, merged_into_message_id FROM orca_team_messages WHERE id = ?')
        .get('m-prot-merged-child') as { delivery_status: string; merged_into_message_id: string | null };
      expect(mergedChildRow).toEqual({
        delivery_status: 'merged',
        merged_into_message_id: 'm-prot-merged-parent',
      });
      expect(statusOf('m-prot-merged-parent').delivery_status).toBe('queued');

      const snapPreviewAfter = await h2.hub.getBoardSnapshot({
        teamId,
        callerSessionId: leadId,
        callerRole: 'lead',
        includeDisconnectPreview: true,
        disconnectPreviewPairs: [{ memberASessionId: 'st-a', memberBSessionId: 'st-b' }],
      });
      expect(snapPreviewAfter.ok).toBe(true);
      if (snapPreviewAfter.ok) {
        const pv = snapPreviewAfter.disconnectPreviewByPair?.['st-a::st-b'];
        expect(pv?.uncertainMessageIds).toContain('m-prot-empty-no-tomb');
        expect(pv?.uncertainMessageIds).toContain('m-prot-preparing-clear');
        expect(pv?.uncertainMessageIds).not.toContain('m-crash-gap-restart');
        expect(pv?.uncertainMessageIds).not.toContain('m-prot-merged-child');
        expect(pv?.voidableMessageIds).toContain('m-prot-merged-parent');
      }

      insertRowDirect(h2.rawDb, teamId, 'm-gap-direct-disconnect', nowMs);
      h2.rawDb
        .prepare(
          `INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at)
           VALUES ('tomb-gap-disc', 'm-gap-direct-disconnect', 'st-b', 'message_tombstone', 'null', ?, ?)`,
        )
        .run(nowMs, nowMs);
      const turnsBeforeDisc = h2.sentTurns.length;
      const discRes = await h2.hub.setTeamLinks({
        teamId,
        actor: 'user',
        changes: [{ memberASessionId: 'st-a', memberBSessionId: 'st-b', action: 'disconnect' }],
      });
      expect(discRes.ok).toBe(true);
      expect(statusOf('m-gap-direct-disconnect')).toEqual({
        delivery_status: 'rejected',
        error_code: 'DELIVERY_REMOVED',
      });
      const voidNoticesAfterDisc = [
        ...h2.sentTurns.slice(turnsBeforeDisc).map((t) => t.clientId),
        ...h2.coordinator.getProjection('st-a').pendingQueue.map((q) => q.clientId),
      ].filter((cid) => cid.includes('m-gap-direct-disconnect') || cid.includes(mStopId));
      expect(voidNoticesAfterDisc).toHaveLength(0);
      await h2.dispose(true);
      h2 = null;

      h3 = createDesktopBoardApiHarness({ dbPath, settingsDir, accountScopeId: 'tomb-acct' });
      const reopenRow = h3.rawDb
        .prepare('SELECT delivery_status, error_code FROM orca_team_messages WHERE id = ?')
        .get('m-gap-direct-disconnect') as { delivery_status: string; error_code: string | null };
      expect(reopenRow).toEqual({ delivery_status: 'rejected', error_code: 'DELIVERY_REMOVED' });
    } finally {
      await h1?.dispose(true).catch(() => undefined);
      await h2?.dispose(true).catch(() => undefined);
      await h3?.dispose(true).catch(() => undefined);
      fs.rmSync(root, { recursive: true, force: true });
      if (prevEnv === undefined) delete process.env.CINDY_ORCA_PEER_COLLAB;
      else process.env.CINDY_ORCA_PEER_COLLAB = prevEnv;
    }
  });

  it('versions link-only setTeamLinks and archive mutations in board_change_seq so out-of-order deltas never roll back links', async () => {
    const prevEnv = process.env.CINDY_ORCA_PEER_COLLAB;
    process.env.CINDY_ORCA_PEER_COLLAB = '1';
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-pr5-link-version-'));
    const dbPath = path.join(root, 'local.db');
    const settingsDir = path.join(root, 'settings');
    let h: ReturnType<typeof createDesktopBoardApiHarness> | null = null;
    try {
      h = createDesktopBoardApiHarness({ dbPath, settingsDir, accountScopeId: 'link-ver-acct' });
      const teamId = 'team-link-ver';
      const leadId = 'lead-lv';
      seedTeam(h.rawDb, teamId, leadId, [
        { workerId: 'wlv-a', sessionId: 'lv-a', label: 'A' },
        { workerId: 'wlv-b', sessionId: 'lv-b', label: 'B' },
        { workerId: 'wlv-c', sessionId: 'lv-c', label: 'C' },
      ]);

      const initSnap = await h.ipc.getBoardSnapshot({ teamId, callerSessionId: leadId, callerRole: 'lead' });
      expect(initSnap.ok).toBe(true);
      if (!initSnap.ok) throw new Error('expected ok snapshot');
      const load = beginBoardSnapshotLoad(
        createEmptyOrcaBoardState({
          accountScopeId: 'link-ver-acct',
          teamId,
          callerSessionId: leadId,
          callerRole: 'lead',
          channelKind: null,
        }),
      );
      let client = applyBoardSnapshot(load.state, initSnap, { loadToken: load.loadToken });
      const seq0 = client.cursor!.afterSeq;

      const deltaBeforeConnect = await h.ipc.syncBoardDelta({
        teamId,
        callerSessionId: leadId,
        callerRole: 'lead',
        afterSeq: seq0,
        boardEpoch: client.cursor!.boardEpoch,
        dbInstanceId: client.cursor!.dbInstanceId,
        teamCreatedAt: client.cursor!.teamCreatedAt,
      });
      expect(deltaBeforeConnect.ok).toBe(true);
      if (!deltaBeforeConnect.ok) throw new Error('expected ok delta');

      const eventsBeforeConnect = h.boardEvents.length;
      const connectRes = await h.ipc.setTeamLinks({
        teamId,
        actor: 'lead',
        changes: [{ memberASessionId: 'lv-a', memberBSessionId: 'lv-b', action: 'connect' }],
      });
      expect(connectRes.ok).toBe(true);
      const connectEvents = h.boardEvents.slice(eventsBeforeConnect);
      expect(connectEvents.some((ev) => ev.kind === 'links_changed' && (ev.latestSeq ?? 0) > seq0)).toBe(true);
      expect(connectEvents.some((ev) => ev.kind === 'message_changed')).toBe(false);

      const deltaAfterConnect = await h.ipc.syncBoardDelta({
        teamId,
        callerSessionId: leadId,
        callerRole: 'lead',
        afterSeq: seq0,
        boardEpoch: client.cursor!.boardEpoch,
        dbInstanceId: client.cursor!.dbInstanceId,
        teamCreatedAt: client.cursor!.teamCreatedAt,
      });
      expect(deltaAfterConnect.ok).toBe(true);
      if (!deltaAfterConnect.ok) throw new Error('expected ok delta');
      expect(deltaAfterConnect.cursor.afterSeq).toBeGreaterThan(deltaBeforeConnect.cursor.afterSeq);

      client = applyBoardDelta(client, deltaAfterConnect);
      expect(client.links).toHaveLength(1);
      expect(client.links[0]).toMatchObject({ status: 'active', decisionSource: 'lead', linkEpoch: 1 });
      client = applyBoardDelta(client, deltaBeforeConnect);
      expect(client.links).toHaveLength(1);
      expect(client.links[0]).toMatchObject({ status: 'active', decisionSource: 'lead', linkEpoch: 1 });

      const seqAfterConnect = client.cursor!.afterSeq;
      const noopRes = await h.ipc.setTeamLinks({
        teamId,
        actor: 'lead',
        changes: [{ memberASessionId: 'lv-a', memberBSessionId: 'lv-b', action: 'connect' }],
      });
      expect(noopRes.ok).toBe(true);
      const deltaAfterNoop = await h.ipc.syncBoardDelta({
        teamId,
        callerSessionId: leadId,
        callerRole: 'lead',
        afterSeq: seqAfterConnect,
        boardEpoch: client.cursor!.boardEpoch,
        dbInstanceId: client.cursor!.dbInstanceId,
        teamCreatedAt: client.cursor!.teamCreatedAt,
      });
      expect(deltaAfterNoop.ok).toBe(true);
      if (!deltaAfterNoop.ok) throw new Error('expected ok delta');
      expect(deltaAfterNoop.cursor.afterSeq).toBe(seqAfterConnect);

      const upgradeRes = await h.ipc.setTeamLinks({
        teamId,
        actor: 'user',
        changes: [{ memberASessionId: 'lv-a', memberBSessionId: 'lv-b', action: 'connect' }],
      });
      expect(upgradeRes.ok).toBe(true);
      const deltaAfterUpgrade = await h.ipc.syncBoardDelta({
        teamId,
        callerSessionId: leadId,
        callerRole: 'lead',
        afterSeq: seqAfterConnect,
        boardEpoch: client.cursor!.boardEpoch,
        dbInstanceId: client.cursor!.dbInstanceId,
        teamCreatedAt: client.cursor!.teamCreatedAt,
      });
      expect(deltaAfterUpgrade.ok).toBe(true);
      if (!deltaAfterUpgrade.ok) throw new Error('expected ok delta');
      expect(deltaAfterUpgrade.cursor.afterSeq).toBeGreaterThan(seqAfterConnect);
      client = applyBoardDelta(client, deltaAfterUpgrade);
      client = applyBoardDelta(client, deltaAfterNoop);
      expect(client.links[0]).toMatchObject({ status: 'active', decisionSource: 'user', linkEpoch: 1 });

      const seqBeforeDisconnect = client.cursor!.afterSeq;
      const deltaBeforeDisconnect = await h.ipc.syncBoardDelta({
        teamId,
        callerSessionId: leadId,
        callerRole: 'lead',
        afterSeq: seqBeforeDisconnect,
        boardEpoch: client.cursor!.boardEpoch,
        dbInstanceId: client.cursor!.dbInstanceId,
        teamCreatedAt: client.cursor!.teamCreatedAt,
      });
      expect(deltaBeforeDisconnect.ok).toBe(true);
      if (!deltaBeforeDisconnect.ok) throw new Error('expected ok delta');

      const disconnectRes = await h.ipc.setTeamLinks({
        teamId,
        actor: 'user',
        changes: [{ memberASessionId: 'lv-a', memberBSessionId: 'lv-b', action: 'disconnect' }],
      });
      expect(disconnectRes.ok).toBe(true);
      const deltaAfterDisconnect = await h.ipc.syncBoardDelta({
        teamId,
        callerSessionId: leadId,
        callerRole: 'lead',
        afterSeq: seqBeforeDisconnect,
        boardEpoch: client.cursor!.boardEpoch,
        dbInstanceId: client.cursor!.dbInstanceId,
        teamCreatedAt: client.cursor!.teamCreatedAt,
      });
      expect(deltaAfterDisconnect.ok).toBe(true);
      if (!deltaAfterDisconnect.ok) throw new Error('expected ok delta');
      expect(deltaAfterDisconnect.cursor.afterSeq).toBeGreaterThan(seqBeforeDisconnect);
      client = applyBoardDelta(client, deltaAfterDisconnect);
      client = applyBoardDelta(client, deltaBeforeDisconnect);
      expect(client.links[0]).toMatchObject({ status: 'disconnected', decisionSource: 'user', linkEpoch: 2 });

      const connectAc = await h.ipc.setTeamLinks({
        teamId,
        actor: 'lead',
        changes: [{ memberASessionId: 'lv-a', memberBSessionId: 'lv-c', action: 'connect' }],
      });
      expect(connectAc.ok).toBe(true);
      const deltaBeforeArchive = await h.ipc.syncBoardDelta({
        teamId,
        callerSessionId: leadId,
        callerRole: 'lead',
        afterSeq: client.cursor!.afterSeq,
        boardEpoch: client.cursor!.boardEpoch,
        dbInstanceId: client.cursor!.dbInstanceId,
        teamCreatedAt: client.cursor!.teamCreatedAt,
      });
      expect(deltaBeforeArchive.ok).toBe(true);
      if (!deltaBeforeArchive.ok) throw new Error('expected ok delta');
      client = applyBoardDelta(client, deltaBeforeArchive);

      await h.hub.handleWorkerArchivedOrRemoved({ teamId, workerSessionId: 'lv-c' });
      const deltaAfterArchive = await h.ipc.syncBoardDelta({
        teamId,
        callerSessionId: leadId,
        callerRole: 'lead',
        afterSeq: deltaBeforeArchive.cursor.afterSeq,
        boardEpoch: client.cursor!.boardEpoch,
        dbInstanceId: client.cursor!.dbInstanceId,
        teamCreatedAt: client.cursor!.teamCreatedAt,
      });
      expect(deltaAfterArchive.ok).toBe(true);
      if (!deltaAfterArchive.ok) throw new Error('expected ok delta');
      expect(deltaAfterArchive.cursor.afterSeq).toBeGreaterThan(deltaBeforeArchive.cursor.afterSeq);
      client = applyBoardDelta(client, deltaAfterArchive);
      client = applyBoardDelta(client, deltaBeforeArchive);
      const acLink = client.links.find(
        (l) => l.memberASessionId === 'lv-a' && l.memberBSessionId === 'lv-c',
      );
      expect(acLink).toMatchObject({ status: 'disconnected', linkEpoch: 2 });

      const epochBeforeSessionDelete = client.cursor!.boardEpoch;
      const seqBeforeSessionDelete = client.cursor!.afterSeq;
      expect(
        (h.rawDb.prepare('SELECT COUNT(*) AS c FROM orca_team_messages WHERE team_id = ?').get(teamId) as { c: number }).c,
      ).toBe(0);
      h.rawDb.prepare('DELETE FROM sessions WHERE id = ?').run('lv-b');

      const deltaWithOldEpoch = await h.ipc.syncBoardDelta({
        teamId,
        callerSessionId: leadId,
        callerRole: 'lead',
        afterSeq: seqBeforeSessionDelete,
        boardEpoch: epochBeforeSessionDelete,
        dbInstanceId: client.cursor!.dbInstanceId,
        teamCreatedAt: client.cursor!.teamCreatedAt,
      });
      expect(deltaWithOldEpoch.ok).toBe(true);
      if (!deltaWithOldEpoch.ok) throw new Error('expected ok reset delta');
      expect(deltaWithOldEpoch.resetRequired).toBe(true);
      expect(deltaWithOldEpoch.resetReason).toBe('board_epoch_changed');
      expect(deltaWithOldEpoch.cursor.boardEpoch).toBeGreaterThan(epochBeforeSessionDelete);

      const reconnectAc = await h.ipc.setTeamLinks({
        teamId,
        actor: 'user',
        changes: [{ memberASessionId: 'lv-a', memberBSessionId: 'lv-c', action: 'connect' }],
      });
      expect(reconnectAc.ok).toBe(true);

      const deltaWithoutExpectedEpoch = await h.ipc.syncBoardDelta({
        teamId,
        callerSessionId: leadId,
        callerRole: 'lead',
        afterSeq: seqBeforeSessionDelete,
        dbInstanceId: client.cursor!.dbInstanceId,
        teamCreatedAt: client.cursor!.teamCreatedAt,
      });
      expect(deltaWithoutExpectedEpoch.ok).toBe(true);
      if (!deltaWithoutExpectedEpoch.ok) throw new Error('expected ok delta');
      expect(deltaWithoutExpectedEpoch.cursor.boardEpoch).toBeGreaterThan(epochBeforeSessionDelete);
      const resetClient = applyBoardDelta(client, deltaWithoutExpectedEpoch);
      expect(resetClient.needsFullReset).toBe(true);
      expect(resetClient.resetReason).toBe('board_epoch_changed');

      const reloadAfterDelete = beginBoardSnapshotLoad(resetClient);
      const freshSnapAfterDelete = await h.ipc.getBoardSnapshot({ teamId, callerSessionId: leadId, callerRole: 'lead' });
      expect(freshSnapAfterDelete.ok).toBe(true);
      if (!freshSnapAfterDelete.ok) throw new Error('expected ok snapshot');
      client = applyBoardSnapshot(reloadAfterDelete.state, freshSnapAfterDelete, { loadToken: reloadAfterDelete.loadToken });
      expect(client.cursor!.boardEpoch).toBeGreaterThan(epochBeforeSessionDelete);
      expect(client.links).toHaveLength(1);
      expect(client.links[0]).toMatchObject({
        memberASessionId: 'lv-a',
        memberBSessionId: 'lv-c',
        status: 'active',
        decisionSource: 'user',
        linkEpoch: 3,
      });
    } finally {
      await h?.dispose(true).catch(() => undefined);
      fs.rmSync(root, { recursive: true, force: true });
      if (prevEnv === undefined) delete process.env.CINDY_ORCA_PEER_COLLAB;
      else process.env.CINDY_ORCA_PEER_COLLAB = prevEnv;
    }
  });

  it('rechecks write admission across async boundaries in setTeamLinks and setSettings before committing link, void, or settings mutations', async () => {
    let onQueuePersistence: ((sid: string) => void) | null = null;
    const h = createDesktopBoardApiHarness({
      accountScopeId: 'owner-adm-recheck',
      envValue: () => '1',
      awaitQueuePersistence: async (sid) => {
        onQueuePersistence?.(sid);
      },
    });
    disposers.push(() => h.dispose());

    const teamId = 'team-adm-recheck';
    seedTeam(h.rawDb, teamId, 'lead-adm', [
      { workerId: 'wadm-1', sessionId: 'sadm-a', label: 'A' },
      { workerId: 'wadm-2', sessionId: 'sadm-b', label: 'B' },
      { workerId: 'wadm-3', sessionId: 'sadm-c', label: 'C' },
    ]);

    const connected = await h.ipc.setTeamLinks({
      teamId,
      actor: 'user',
      changes: [{ memberASessionId: 'sadm-a', memberBSessionId: 'sadm-b', action: 'connect' }],
    });
    expect(connected.ok).toBe(true);

    h.busySessions.add('sadm-b');
    const queued = await h.hub.sendPeerMessage({
      senderSessionId: 'sadm-a',
      recipientSessionId: 'sadm-b',
      requestId: 'adm-msg-1',
      body: 'MUST_SURVIVE_REVOKED_WRITE',
    });
    expect(queued.ok).toBe(true);
    if (!queued.ok) throw new Error('expected queued peer message');

    let revoked = false;
    const assertWrite = () => {
      if (revoked) {
        throw Object.assign(new Error('OWNER_CHANGED'), { code: 'OWNER_CHANGED' });
      }
    };
    const eventsBeforeRevokedDisconnect = h.boardEvents.length;
    onQueuePersistence = () => {
      revoked = true;
    };
    try {
      await expect(
        h.ipc.setTeamLinks(
          {
            teamId,
            actor: 'user',
            changes: [{ memberASessionId: 'sadm-a', memberBSessionId: 'sadm-b', action: 'disconnect' }],
          },
          assertWrite,
        ),
      ).rejects.toThrow('OWNER_CHANGED');
    } finally {
      onQueuePersistence = null;
    }

    const linkAfterRevokedDisconnect = h.rawDb
      .prepare(`SELECT status, link_epoch FROM orca_team_links WHERE team_id = ?`)
      .get(teamId) as { status: string; link_epoch: number };
    expect(linkAfterRevokedDisconnect).toEqual({ status: 'active', link_epoch: 1 });
    const msgAfterRevokedDisconnect = h.rawDb
      .prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`)
      .get(queued.message.id) as { delivery_status: string };
    expect(msgAfterRevokedDisconnect.delivery_status).toBe('queued');
    expect(h.coordinator.getProjection('sadm-b').pendingQueue.some((i) => i.clientId === queued.message.id)).toBe(true);
    expect(
      h.boardEvents
        .slice(eventsBeforeRevokedDisconnect)
        .filter((ev) => ev.kind === 'links_changed' || ev.kind === 'message_changed'),
    ).toHaveLength(0);

    const settingsFile = path.join(h.settingsDir, 'orca-peer-collab-settings.json');
    fs.writeFileSync(settingsFile, `${JSON.stringify({ enabled: true, disableEpoch: 1 })}\n`, 'utf8');
    revoked = false;
    onQueuePersistence = () => {
      revoked = true;
    };
    try {
      await expect(
        h.ipc.setTeamLinks(
          {
            teamId,
            actor: 'user',
            changes: [{ memberASessionId: 'sadm-a', memberBSessionId: 'sadm-c', action: 'connect' }],
          },
          assertWrite,
        ),
      ).rejects.toThrow('OWNER_CHANGED');
    } finally {
      onQueuePersistence = null;
    }
    expect(
      h.rawDb.prepare(`SELECT COUNT(*) AS c FROM orca_team_links WHERE team_id = ?`).get(teamId),
    ).toEqual({ c: 1 });
    expect(
      (h.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(queued.message.id) as { delivery_status: string }).delivery_status,
    ).toBe('queued');
    expect(
      (h.rawDb.prepare(`SELECT peer_collab_disable_epoch FROM orca_teams WHERE id = ?`).get(teamId) as { peer_collab_disable_epoch: number }).peer_collab_disable_epoch,
    ).toBe(0);

    fs.writeFileSync(settingsFile, `${JSON.stringify({ enabled: false, disableEpoch: 1 })}\n`, 'utf8');
    revoked = false;
    onQueuePersistence = () => {
      revoked = true;
    };
    try {
      await expect(h.ipc.setSettings({ enabled: true }, assertWrite)).rejects.toThrow('OWNER_CHANGED');
    } finally {
      onQueuePersistence = null;
    }
    expect(JSON.parse(fs.readFileSync(settingsFile, 'utf8'))).toEqual({ enabled: false, disableEpoch: 1 });
    expect(
      (h.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(queued.message.id) as { delivery_status: string }).delivery_status,
    ).toBe('queued');
    expect(
      (h.rawDb.prepare(`SELECT peer_collab_disable_epoch FROM orca_teams WHERE id = ?`).get(teamId) as { peer_collab_disable_epoch: number }).peer_collab_disable_epoch,
    ).toBe(0);

    fs.writeFileSync(settingsFile, `${JSON.stringify({ enabled: true })}\n`, 'utf8');
    revoked = false;
    const eventsBeforeRevokedDisable = h.boardEvents.length;
    onQueuePersistence = () => {
      revoked = true;
    };
    try {
      await expect(h.ipc.setSettings({ enabled: false }, assertWrite)).rejects.toThrow('OWNER_CHANGED');
    } finally {
      onQueuePersistence = null;
    }
    expect(
      (h.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(queued.message.id) as { delivery_status: string }).delivery_status,
    ).toBe('queued');
    expect(
      h.boardEvents.slice(eventsBeforeRevokedDisable).filter((ev) => ev.kind === 'disabled'),
    ).toHaveLength(0);

    fs.writeFileSync(settingsFile, `${JSON.stringify({ enabled: true })}\n`, 'utf8');
    revoked = false;
    const disconnectedAllowed = await h.ipc.setTeamLinks(
      {
        teamId,
        actor: 'user',
        changes: [{ memberASessionId: 'sadm-a', memberBSessionId: 'sadm-b', action: 'disconnect' }],
      },
      assertWrite,
    );
    expect(disconnectedAllowed.ok).toBe(true);
    if (!disconnectedAllowed.ok) throw new Error('expected disconnect ok');
    expect(disconnectedAllowed.voidedMessageIds).toContain(queued.message.id);
    expect(
      (h.rawDb.prepare(`SELECT status, link_epoch FROM orca_team_links WHERE team_id = ?`).get(teamId) as { status: string; link_epoch: number }),
    ).toEqual({ status: 'disconnected', link_epoch: 2 });
  });

  it('7.04: reverse-queries direct peer corrections on demand with SQL visibility pushdown, team/channel isolation, invalidated body/error masking, and zero writes', async () => {
    const h = createDesktopBoardApiHarness({ accountScopeId: 'owner-704' });
    disposers.push(() => h.dispose());
    seedTeam(h.rawDb, 'team-704', 'lead-704', [
      { workerId: 'w704-a', sessionId: 's704-a', label: 'A' },
      { workerId: 'w704-b', sessionId: 's704-b', label: 'B' },
      { workerId: 'w704-c', sessionId: 's704-c', label: 'C' },
    ]);
    seedTeam(h.rawDb, 'team-704-other', 'lead-704-other', [
      { workerId: 'w704-x', sessionId: 's704-x', label: 'X' },
      { workerId: 'w704-y', sessionId: 's704-y', label: 'Y' },
    ]);
    await h.ipc.setTeamLinks({
      teamId: 'team-704',
      actor: 'user',
      changes: [
        { memberASessionId: 's704-a', memberBSessionId: 's704-b', action: 'connect' },
        { memberASessionId: 's704-b', memberBSessionId: 's704-c', action: 'connect' },
      ],
    });
    await h.ipc.setTeamLinks({
      teamId: 'team-704-other',
      actor: 'user',
      changes: [{ memberASessionId: 's704-x', memberBSessionId: 's704-y', action: 'connect' }],
    });

    const orig = await h.hub.sendPeerMessage({
      senderSessionId: 's704-a',
      recipientSessionId: 's704-b',
      requestId: 'req-704-orig',
      body: 'ORIG_FACT_V1',
    });
    expect(orig.ok).toBe(true);
    if (!orig.ok) throw new Error('orig failed');
    await h.finishTurn('s704-b');

    const longBody = `LONG_CORR_PREFIX_${'Z'.repeat(600)}`;
    const corrAB = await h.hub.sendPeerMessage({
      senderSessionId: 's704-a',
      recipientSessionId: 's704-b',
      requestId: 'req-704-corr-ab',
      messageKind: 'correction',
      correctsMessageId: orig.message.id,
      body: longBody,
    });
    expect(corrAB.ok).toBe(true);
    if (!corrAB.ok) throw new Error('corrAB failed');
    await h.finishTurn('s704-b');

    const corrCBId = 'corr-704-c-to-b';
    h.rawDb
      .prepare(
        `INSERT INTO orca_team_messages (id, team_id, sender_session_id, recipient_session_id, request_id, channel_kind, link_epoch, message_kind, expects_reply, references_json, body, delivery_mode, delivery_status, revision, change_seq, created_at, updated_at)
         VALUES (?, 'team-704', 's704-c', 's704-b', 'req-704-corr-cb', 'peer', 1, 'correction', 0, ?, 'THIRD_PARTY_C_TO_B_SECRET', 'queue', 'accepted', 1, 49, ?, ?)`,
      )
      .run(
        corrCBId,
        JSON.stringify({ correctsMessageId: orig.message.id }),
        corrAB.message.createdAt + 1000,
        corrAB.message.createdAt + 1000,
      );

    h.busySessions.add('s704-b');
    const corrCancelled = await h.hub.sendPeerMessage({
      senderSessionId: 's704-a',
      recipientSessionId: 's704-b',
      requestId: 'req-704-corr-cancel',
      messageKind: 'correction',
      correctsMessageId: orig.message.id,
      body: 'CANCELLED_CORR_BODY_SECRET',
    });
    expect(corrCancelled.ok).toBe(true);
    if (!corrCancelled.ok) throw new Error('corrCancelled failed');
    const cancelRes = await h.hub.cancelPeerQueuedMessage({
      callerSessionId: 's704-a',
      targetSessionId: 's704-b',
      messageId: corrCancelled.message.id,
    });
    expect(cancelRes.ok).toBe(true);
    h.rawDb
      .prepare(`UPDATE orca_team_messages SET error_message = ? WHERE id = ?`)
      .run('CANCELLED_ERR_SECRET_LEAK', corrCancelled.message.id);

    h.rawDb
      .prepare(
        `INSERT INTO orca_team_messages (id, team_id, sender_session_id, recipient_session_id, request_id, channel_kind, link_epoch, message_kind, expects_reply, references_json, body, delivery_mode, delivery_status, revision, change_seq, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'peer', 1, 'correction', 0, ?, ?, 'queue', 'accepted', 1, 50, ?, ?)`,
      )
      .run(
        'corr-other-team',
        'team-704-other',
        's704-x',
        's704-y',
        'req-other-team',
        JSON.stringify({ correctsMessageId: orig.message.id }),
        'CROSS_TEAM_SECRET',
        Date.now() + 10,
        Date.now() + 10,
      );
    h.rawDb
      .prepare(
        `INSERT INTO orca_team_messages (id, team_id, sender_session_id, recipient_session_id, request_id, channel_kind, link_epoch, message_kind, expects_reply, references_json, body, delivery_mode, delivery_status, revision, change_seq, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'lead_report', NULL, 'report', 0, ?, ?, 'queue', 'recorded', 1, 51, ?, ?)`,
      )
      .run(
        'report-craft-ref',
        'team-704',
        's704-a',
        'lead-704',
        'req-report-craft',
        JSON.stringify({ correctsMessageId: orig.message.id }),
        'REPORT_SHOULD_NOT_MIX',
        Date.now() + 11,
        Date.now() + 11,
      );

    const origInvalidated = await h.hub.sendPeerMessage({
      senderSessionId: 's704-a',
      recipientSessionId: 's704-b',
      requestId: 'req-704-orig-inv',
      body: 'INVALID_ORIG_BODY_SECRET',
    });
    expect(origInvalidated.ok).toBe(true);
    if (!origInvalidated.ok) throw new Error('origInvalidated failed');
    const corrOnInvalid = await h.hub.sendPeerMessage({
      senderSessionId: 's704-a',
      recipientSessionId: 's704-b',
      requestId: 'req-704-corr-on-inv',
      messageKind: 'correction',
      correctsMessageId: origInvalidated.message.id,
      body: 'VALID_CORR_ON_INVALID_ORIG',
    });
    expect(corrOnInvalid.ok).toBe(true);
    if (!corrOnInvalid.ok) throw new Error('corrOnInvalid failed');
    await h.hub.cancelPeerQueuedMessage({
      callerSessionId: 's704-a',
      targetSessionId: 's704-b',
      messageId: origInvalidated.message.id,
    });
    h.rawDb
      .prepare(`UPDATE orca_team_messages SET error_message = ? WHERE id = ?`)
      .run('INVALID_ORIG_ERR_SECRET', origInvalidated.message.id);

    const changesBefore = (h.rawDb.prepare('SELECT total_changes() AS c').get() as { c: number }).c;

    const leadDetail = await h.ipc.getMessageDetail({
      teamId: 'team-704',
      messageId: orig.message.id,
      callerSessionId: 'lead-704',
      callerRole: 'lead',
    });
    expect(leadDetail.ok).toBe(true);
    if (!leadDetail.ok) throw new Error('leadDetail failed');
    expect([...leadDetail.corrections.map((c) => c.id)].sort()).toEqual(
      [corrAB.message.id, corrCancelled.message.id, corrCBId].sort(),
    );
    expect(leadDetail.corrections[leadDetail.corrections.length - 1]!.id).toBe(corrCBId);
    const abEntry = leadDetail.corrections.find((c) => c.id === corrAB.message.id)!;
    expect(abEntry.bodyTruncated).toBe(true);
    expect(abEntry.summary.length).toBeLessThanOrEqual(280);
    const cancelledEntry = leadDetail.corrections.find((c) => c.id === corrCancelled.message.id)!;
    expect(cancelledEntry.deliveryStatus).toBe('cancelled');
    expect(cancelledEntry.summary).toBe('');
    expect(cancelledEntry.bodyTruncated).toBe(false);
    expect(cancelledEntry.errorMessage).toBeNull();

    const workerADetail = await h.ipc.getMessageDetail({
      teamId: 'team-704',
      messageId: orig.message.id,
      callerSessionId: 's704-a',
      callerRole: 'worker',
    });
    expect(workerADetail.ok).toBe(true);
    if (!workerADetail.ok) throw new Error('workerADetail failed');
    expect([...workerADetail.corrections.map((c) => c.id)].sort()).toEqual(
      [corrAB.message.id, corrCancelled.message.id].sort(),
    );
    expect(JSON.stringify(workerADetail)).not.toContain('THIRD_PARTY_C_TO_B_SECRET');
    expect(JSON.stringify(workerADetail)).not.toContain('CANCELLED_CORR_BODY_SECRET');
    expect(JSON.stringify(workerADetail)).not.toContain('CANCELLED_ERR_SECRET_LEAK');

    const workerBDetail = await h.ipc.getMessageDetail({
      teamId: 'team-704',
      messageId: orig.message.id,
      callerSessionId: 's704-b',
      callerRole: 'worker',
    });
    expect(workerBDetail.ok).toBe(true);
    if (!workerBDetail.ok) throw new Error('workerBDetail failed');
    expect([...workerBDetail.corrections.map((c) => c.id)].sort()).toEqual(
      [corrAB.message.id, corrCancelled.message.id, corrCBId].sort(),
    );

    const workerCDetail = await h.ipc.getMessageDetail({
      teamId: 'team-704',
      messageId: orig.message.id,
      callerSessionId: 's704-c',
      callerRole: 'worker',
    });
    expect(workerCDetail.ok).toBe(false);
    if (workerCDetail.ok) throw new Error('expected workerCDetail denied');
    expect(workerCDetail.errorCode).toBe('NOT_AUTHORIZED');

    const invDetail = await h.ipc.getMessageDetail({
      teamId: 'team-704',
      messageId: origInvalidated.message.id,
      callerSessionId: 's704-a',
      callerRole: 'worker',
    });
    expect(invDetail.ok).toBe(true);
    if (!invDetail.ok) throw new Error('invDetail failed');
    expect(invDetail.message.deliveryStatus).toBe('cancelled');
    expect(invDetail.message.body).toBe('');
    expect(invDetail.message.summary).toBe('');
    expect(invDetail.message.errorMessage).toBeNull();
    expect(invDetail.corrections.map((c) => c.id)).toEqual([corrOnInvalid.message.id]);
    expect(invDetail.corrections[0]!.summary).toBe('VALID_CORR_ON_INVALID_ORIG');
    expect(JSON.stringify(invDetail)).not.toContain('INVALID_ORIG_BODY_SECRET');
    expect(JSON.stringify(invDetail)).not.toContain('INVALID_ORIG_ERR_SECRET');

    const changesAfter = (h.rawDb.prepare('SELECT total_changes() AS c').get() as { c: number }).c;
    expect(changesAfter).toBe(changesBefore);
  });
});

function insertRowDirect(
  db: import('better-sqlite3').Database,
  teamId: string,
  id: string,
  nowMs: number,
): void {
  db.prepare(
    `INSERT INTO orca_team_messages (id, team_id, sender_session_id, recipient_session_id, request_id, channel_kind, link_epoch, message_kind, expects_reply, body, delivery_mode, delivery_status, revision, change_seq, created_at, updated_at)
     VALUES (?, ?, 'st-a', 'st-b', ?, 'peer', 1, 'request', 0, ?, 'queue', 'queued', 1, 100, ?, ?)`,
  ).run(id, teamId, `req-${id}`, id, nowMs, nowMs);
}
