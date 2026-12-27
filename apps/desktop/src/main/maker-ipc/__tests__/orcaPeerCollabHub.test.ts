import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { XdtHelperToolRegistry } from '../../../../../../packages/lizi-mcps/src/lizi_xdtHelperToolRegistry.js';
import { registerListSessionQueueTool } from '../../../../../../packages/lizi-mcps/src/xdt-helper/list_session_queue.js';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import type { DbClient } from '../../localDb/client/DbClient.js';
import { createDbClientForHandle } from '../../localDb/client/createDbClientForHandle.js';
import { runMigrationReplay } from '../../localDb/migrationRunner.js';
import { loadSqliteVec } from '../../localDb/__tests__/sqliteVecTestUtils.js';
import {
  awaitAgentInputQueueSnapshotPersistence,
  getPersistedInputClientIds,
  loadAgentInputQueueSnapshotState,
  readPersistedInputReceiptStates,
  saveAgentInputQueueSnapshot,
  saveCancelledInputDelivery,
} from '../../localDb/agentInputQueueSnapshots.js';
import { createOrcaPeerCollabStore } from '../../localDb/orcaPeerCollabStore.js';
import * as schema from '../../localDb/schema.js';
import {
  runOrcaPeerCollabTransaction,
  type OrcaPeerCollabTxArgs,
} from '../../localDb/worker/opHandlers/orcaPeerCollabTx.js';
import { AgentInputCoordinator } from '../agent-input-coordinator.desktop.js';
import { createOrcaInterAgentDispatcher } from '../orcaInterAgentDispatcher.js';
import {
  createDbOrcaTeamResolvers,
  createOrcaPeerCollabHub,
  type OrcaPeerCollabHub,
  type OrcaPeerVoidNotice,
} from '../orcaPeerCollabHub.js';
import { validatePeerQueueMerge } from '../orcaTurnAttribution.js';

async function settleUntil(check: () => boolean, label: string | (() => string), timeoutMs = 1_500): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!check()) {
    if (performance.now() > deadline) {
      throw new Error(`condition not reached: ${typeof label === 'function' ? label() : label}`);
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function drizzleDir(): string {
  return path.resolve(process.cwd(), 'drizzle');
}

function createMigratedSqlite(filePath: string) {
  const rawDb = new Database(filePath);
  loadSqliteVec(rawDb);
  rawDb.pragma('foreign_keys = ON');
  runMigrationReplay(rawDb, { drizzleDir: drizzleDir() });
  const orm = drizzle(rawDb, { schema });
  const client: DbClient = createDbClientForHandle({
    db: rawDb,
    drizzle: orm,
    dispose: async () => {
      rawDb.close();
    },
  });
  return { rawDb, orm, client };
}

function seedSession(rawDb: Database.Database, id: string, opts?: { orcaRole?: 'lead' | 'worker' | null; status?: string }) {
  const now = Date.now();
  rawDb
    .prepare(
      `INSERT INTO sessions
        (id, title, working_dir, model, effort, permission_mode, status, agent_kind, source, workspace_kind, orca_role, created_at, updated_at)
       VALUES (?, ?, '/tmp/orca-pr3', 'claude-sonnet-4-6', 'medium', 'default', ?, 'cc', 'desktop', 'project', ?, ?, ?)`,
    )
    .run(id, id, opts?.status ?? 'active', opts?.orcaRole ?? null, now, now);
}

function seedTeam(
  rawDb: Database.Database,
  teamId: string,
  leadSessionId: string,
  workers: Array<{
    workerId: string;
    sessionId: string;
    label: string;
    role?: string;
    status?: string;
    executionDeviceId?: string | null;
    remoteSessionId?: string | null;
  }>,
) {
  const now = Date.now();
  seedSession(rawDb, leadSessionId, { orcaRole: 'lead' });
  rawDb
    .prepare(`INSERT INTO orca_teams (id, lead_session_id, status, created_at, updated_at) VALUES (?, ?, 'active', ?, ?)`)
    .run(teamId, leadSessionId, now, now);
  for (const w of workers) {
    seedSession(rawDb, w.sessionId, { orcaRole: 'worker', status: w.status === 'archived' ? 'archived' : 'active' });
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

interface HarnessOptions {
  enabled?: boolean;
  dbPath?: string;
  supportsPeerCollab?: (worker: { sessionId: string; isRemote: boolean }) => boolean;
  onBeforeSaveSnapshot?: (sessionId: string, items: unknown[]) => void | Promise<void>;
  onWrapTx?: (args: OrcaPeerCollabTxArgs) => void;
}

function createDesktopHubHarness(opts: HarnessOptions = {}) {
  const tempDir = opts.dbPath ? path.dirname(opts.dbPath) : fs.mkdtempSync(path.join(os.tmpdir(), 'orca-pr3-desktop-'));
  const dbPath = opts.dbPath ?? path.join(tempDir, 'cindy.db');
  const { rawDb, client } = createMigratedSqlite(dbPath);
  setCurrentDbClient(client, 'orca-pr3-desktop');

  let enabled = opts.enabled ?? true;
  const runningSessions = new Set<string>();
  const deliveredTurns = new Map<string, Array<{ clientId: string; text: string }>>();
  const steeredTurns = new Map<string, Array<{ clientId: string; text: string }>>();
  const liveSessions = new Map<string, {
    id: string;
    instanceId: string;
    agentKind: 'claude-code';
    turnGeneration: number;
    capabilities: { sameTurnSteer: { supported: boolean } };
    isTurnRunning: () => boolean;
    getTurnGeneration: () => number;
    send: (message: { type: 'user'; content: string | unknown[] }) => Promise<{ accepted: true }>;
  }>();
  const voidNotices: OrcaPeerVoidNotice[] = [];
  const cancelledSeals: Array<{ sessionId: string; clientId: string }> = [];

  function ensureLiveSession(sessionId: string) {
    let live = liveSessions.get(sessionId);
    if (!live) {
      live = {
        id: sessionId,
        instanceId: `inst-${sessionId}`,
        agentKind: 'claude-code',
        turnGeneration: 1,
        capabilities: { sameTurnSteer: { supported: true } },
        isTurnRunning: () => runningSessions.has(sessionId),
        getTurnGeneration: () => live!.turnGeneration,
        send: async (message) => {
          const text = typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
          const list = deliveredTurns.get(sessionId) ?? [];
          list.push({ clientId: `direct-${list.length + 1}`, text });
          deliveredTurns.set(sessionId, list);
          return { accepted: true as const };
        },
      };
      liveSessions.set(sessionId, live);
    }
    return live;
  }

  let hubRef: OrcaPeerCollabHub | null = null;
  const coordinator = new AgentInputCoordinator({
    isOrcaPeerCollabEnabled: () => enabled,
    isTurnRunning: (sessionId) => runningSessions.has(sessionId),
    hasPendingInteraction: () => false,
    getSdkSessionId: async (sessionId) => `sdk-${sessionId}`,
    getAgentKind: () => 'claude-code',
    closeSessionForRebuild: async () => undefined,
    getTurnSessionIdentity: (sessionId) => liveSessions.get(sessionId) ?? null,
    getTurnGeneration: (sessionId) => liveSessions.get(sessionId)?.turnGeneration ?? null,
    supportsSameTurnSteer: () => true,
    emitProjection: () => undefined,
    sendToAgent: async (sessionId, message, _createOpts, sendOpts) => {
      const live = ensureLiveSession(sessionId);
      live.turnGeneration += 1;
      sendOpts.onVendorTurnReserved?.(live.turnGeneration);
      const clientId = sendOpts.persistUserMessage?.clientId ?? 'unknown';
      const text = typeof message === 'string' ? message : JSON.stringify(message);
      const list = deliveredTurns.get(sessionId) ?? [];
      list.push({
        clientId,
        text,
      });
      deliveredTurns.set(sessionId, list);
      rawDb
        .prepare(
          `INSERT OR IGNORE INTO messages (id, client_id, session_id, role, content, created_at)
           VALUES (?, ?, ?, 'user', ?, ?)`,
        )
        .run(randomUUID(), clientId, sessionId, text, Date.now());
      setImmediate(() => {
        coordinator.onTurnEvent(sessionId, 'done');
      });
      return { kind: 'session-dispatch', dispatched: true, source: 'test' };
    },
    steerToAgent: async (sessionId, message, sendOpts) => {
      const text = typeof message === 'string' ? message : JSON.stringify(message);
      const list = steeredTurns.get(sessionId) ?? [];
      list.push({ clientId: sendOpts.persistUserMessage?.clientId ?? 'unknown', text });
      steeredTurns.set(sessionId, list);
    },
    abortSession: async () => undefined,
    persistQueueSnapshot: async (sessionId, items, orcaReportsStopped, queuePausedByUser) => {
      if (opts.onBeforeSaveSnapshot) {
        await opts.onBeforeSaveSnapshot(sessionId, items);
      }
      await saveAgentInputQueueSnapshot(sessionId, items, orcaReportsStopped, queuePausedByUser);
    },
    awaitQueuePersistence: awaitAgentInputQueueSnapshotPersistence,
    loadQueueSnapshot: (sessionId) => loadAgentInputQueueSnapshotState(sessionId),
    getPersistedClientIds: getPersistedInputClientIds,
    readPersistedInputReceipts: readPersistedInputReceiptStates,
    verifyRestoredPeerQueueItems: (sessionId, items) =>
      hubRef ? hubRef.verifyRestoredPeerQueueItems(sessionId, items) : Promise.resolve(new Map()),
    validatePeerDequeue: (sessionId, item, mode) =>
      hubRef ? hubRef.validatePeerDequeue(sessionId, item, mode) : Promise.resolve({ action: 'allow' as const }),
    onDiscardedQueuedMessage: (sessionId, item, discardOpts) => {
      const sealPeer = Boolean(item.orcaPeerDelivery) && !discardOpts?.mergedInto && !discardOpts?.admissionFailed;
      if (sealPeer || ((item.durableDelivery === true || discardOpts?.sealDelivery) && !discardOpts?.mergedInto && !discardOpts?.admissionFailed)) {
        const ids = new Set([item.clientId, ...(item.mergedDeliveryClientIds ?? [])]);
        for (const cid of ids) {
          cancelledSeals.push({ sessionId, clientId: cid });
          void saveCancelledInputDelivery(sessionId, cid).catch(() => undefined);
        }
      }
    },
  });

  const dispatcher = createOrcaInterAgentDispatcher({
    createId: () => `orca-${randomUUID()}`,
    isOrcaPeerCollabEnabled: () => enabled,
    planOrcaRosterNote: async () => null,
    getLiveSession: (sessionId) => liveSessions.get(sessionId) ?? null,
    getSessionMeta: async (sessionId) => ({
      id: sessionId,
      agentKind: 'claude-code' as const,
      workingDir: '/tmp/orca-pr3',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      permissionMode: 'default',
    }),
    getSessionRowSnapshot: async (sessionId) => {
      const row = rawDb.prepare(`SELECT title, status, user_send_at FROM sessions WHERE id = ?`).get(sessionId) as
        | { title: string | null; status: string | null; user_send_at: number | null }
        | undefined;
      return row ? { title: row.title, status: row.status, userSendAt: row.user_send_at } : null;
    },
    shouldQueueNewTurn: (sessionId) => runningSessions.has(sessionId) || coordinator.shouldQueueNewTurn(sessionId),
    hasSendToSessionLock: () => false,
    enqueueQueuedMessage: async (sessionId, item, onQueueOwned) => {
      await coordinator.ensureQueueRestored(sessionId);
      onQueueOwned?.();
      coordinator.enqueue(sessionId, item);
    },
    reserveNextQueuedMessage: async (sessionId, item, onReserved) => {
      await coordinator.ensureQueueRestored(sessionId);
      onReserved?.();
      coordinator.enqueue(sessionId, item);
      return true;
    },
    buildCreateOptsForQueuedSession: async () => ({
      agentKind: 'claude-code',
      workingDir: '/tmp/orca-pr3',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      permissionMode: 'default',
      orcaRole: 'worker',
    }),
    checkPeerDeliveryReceipt: (sessionId, clientId) => coordinator.checkPeerDeliveryReceipt(sessionId, clientId),
    steerControlInputWithOutcome: (sessionId, item, expectedTurn) =>
      coordinator.steerControlInputWithOutcome(sessionId, { item }, expectedTurn),
    sendToSessionInternal: async ({ targetSessionId, message, clientId }) => {
      const sid = targetSessionId!;
      const cid = clientId ?? `direct-${randomUUID()}`;
      const list = deliveredTurns.get(sid) ?? [];
      list.push({ clientId: cid, text: message });
      deliveredTurns.set(sid, list);
      rawDb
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
      rawDb
        .prepare(`INSERT OR IGNORE INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, 'user', ?, ?)`)
        .run(randomUUID(), msg.clientId, sessionId, msg.content, Date.now());
    },
    beginDirectTurnChangeSet: async () => undefined,
    abortDirectTurnChangeSet: () => undefined,
    resolveWorkerSenderLabel: async (_workerId, fallback) => fallback,
    isSessionRunningError: () => false,
  });

  const store = createOrcaPeerCollabStore(async (txArgs) => {
    opts.onWrapTx?.(txArgs);
    return client.tx('orcaPeerCollab.tx', txArgs);
  });

  const hub = createOrcaPeerCollabHub({
    store,
    isEnabled: () => enabled,
    ...createDbOrcaTeamResolvers({
      ...(opts.supportsPeerCollab ? { supportsPeerCollab: opts.supportsPeerCollab } : {}),
    }),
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
            ? {
                replyToMessageId: params.replyToMessageIds[0],
                replyToMessageIds: params.replyToMessageIds,
              }
            : {}),
          ...(params.correctsMessageId ? { correctsMessageId: params.correctsMessageId } : {}),
          ...(params.assignmentId ? { assignmentId: params.assignmentId } : {}),
          linkEpoch: params.linkEpoch,
          teamMessageId: params.messageId,
          teamMessageRevision: 1,
        },
        meta: {
          source: 'test/orca-peer-collab',
          context: `test/${params.senderSessionId}/${params.targetSessionId}`,
        },
      }),
    awaitQueuePersistence: awaitAgentInputQueueSnapshotPersistence,
    notifyVoidedMessages: (notices) => {
      voidNotices.push(...notices);
    },
  });
  hubRef = hub;

  return {
    tempDir,
    dbPath,
    rawDb,
    client,
    store,
    hub,
    coordinator,
    dispatcher,
    runningSessions,
    deliveredTurns,
    steeredTurns,
    voidNotices,
    cancelledSeals,
    ensureLiveSession,
    setEnabled(next: boolean) {
      enabled = next;
    },
    setBusy(sessionId: string, busy: boolean) {
      if (busy) {
        ensureLiveSession(sessionId);
        runningSessions.add(sessionId);
      } else {
        runningSessions.delete(sessionId);
        coordinator.onTurnEvent(sessionId, 'done');
        coordinator.onExternalTurnSettled(sessionId);
      }
    },
    async dispose(removeTemp = true) {
      clearCurrentDbClient();
      await client.dispose();
      if (removeTemp) {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    },
  };
}

const activeDisposers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (activeDisposers.length > 0) {
    const fn = activeDisposers.pop()!;
    await fn().catch(() => undefined);
  }
});

describe('Orca peer collab hub & storage (PR 3)', () => {
  it('3.01-C enforces user-decision lock, batch rollback, incremental disconnect/reconnect epoch, capability gates, same-display-name separation, and ordinary send block', async () => {
    const h = createDesktopHubHarness();
    activeDisposers.push(() => h.dispose());
    seedTeam(h.rawDb, 'team-1', 'lead-1', [
      { workerId: 'w-a', sessionId: 'sess-a', label: 'Developer' },
      { workerId: 'w-b', sessionId: 'sess-b', label: 'Developer-2' },
      { workerId: 'w-c', sessionId: 'sess-c', label: 'Reviewer' },
      { workerId: 'w-remote', sessionId: 'sess-remote', label: 'RemoteWorker', executionDeviceId: 'dev-2', remoteSessionId: 'rem-1' },
    ]);
    seedTeam(h.rawDb, 'team-2', 'lead-2', [
      { workerId: 'w-other', sessionId: 'sess-other', label: 'Developer' },
    ]);
    seedSession(h.rawDb, 'standalone-1');
    seedSession(h.rawDb, 'standalone-2');

    const crossDev = await h.hub.setTeamLinks({
      teamId: 'team-1',
      actor: 'lead',
      changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-remote', action: 'connect' }],
    });
    expect(crossDev.ok).toBe(false);
    if (!crossDev.ok) expect(crossDev.errorCode).toBe('CROSS_DEVICE_UNSUPPORTED');

    const connected = await h.hub.setTeamLinks({
      teamId: 'team-1',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sess-b', memberBSessionId: 'sess-a', action: 'connect' },
        { memberASessionId: 'sess-a', memberBSessionId: 'sess-c', action: 'connect' },
      ],
    });
    expect(connected.ok).toBe(true);
    if (connected.ok) {
      expect(connected.links[0]?.memberASessionId).toBe('sess-a');
      expect(connected.links[0]?.memberBSessionId).toBe('sess-b');
      expect(connected.links[0]?.linkEpoch).toBe(1);
    }

    h.setBusy('sess-b', true);
    const queued = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'req-before-disconnect',
      body: 'Check patch 1',
    });
    expect(queued.ok).toBe(true);
    if (queued.ok) expect(queued.message.deliveryStatus).toBe('queued');

    const userDisc = await h.hub.setTeamLinks({
      teamId: 'team-1',
      actor: 'user',
      changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'disconnect' }],
    });
    expect(userDisc.ok).toBe(true);
    if (userDisc.ok) {
      expect(userDisc.links[0]?.status).toBe('disconnected');
      expect(userDisc.links[0]?.decisionSource).toBe('user');
      expect(userDisc.links[0]?.linkEpoch).toBe(2);
      expect(userDisc.voidedMessages).toHaveLength(1);
      expect(userDisc.voidedMessages[0]?.deliveryStatus).toBe('voided_disconnected');
    }
    expect(h.voidNotices).toHaveLength(1);

    const linksAfterDisc = await h.hub.listTeamLinks({ teamId: 'team-1', activeOnly: true });
    expect(linksAfterDisc.ok && linksAfterDisc.links.length).toBe(1);
    expect(linksAfterDisc.ok && linksAfterDisc.links[0]?.memberBSessionId).toBe('sess-c');

    const leadOverride = await h.hub.setTeamLinks({
      teamId: 'team-1',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sess-b', memberBSessionId: 'sess-c', action: 'connect' },
        { memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' },
      ],
    });
    expect(leadOverride.ok).toBe(false);
    if (!leadOverride.ok) expect(leadOverride.errorCode).toBe('USER_DECISION_LOCKED');

    const afterRollback = await h.hub.listTeamLinks({ teamId: 'team-1' });
    expect(afterRollback.ok && afterRollback.links.some((l) => l.memberASessionId === 'sess-b' && l.memberBSessionId === 'sess-c')).toBe(false);

    const userReconnect = await h.hub.setTeamLinks({
      teamId: 'team-1',
      actor: 'user',
      changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
    });
    expect(userReconnect.ok).toBe(true);
    if (userReconnect.ok) expect(userReconnect.links[0]?.linkEpoch).toBe(3);

    h.setBusy('sess-b', false);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(h.deliveredTurns.get('sess-b') ?? []).toHaveLength(0);
    expect(h.voidNotices).toHaveLength(1);

    const bypassWorkerToWorker = await h.hub.authorizeOrdinarySessionSend('sess-b', 'sess-a');
    expect(bypassWorkerToWorker.allowed).toBe(false);
    const bypassWorkerToLead = await h.hub.authorizeOrdinarySessionSend('lead-1', 'sess-a');
    expect(bypassWorkerToLead.allowed).toBe(false);
    const crossTeamLead = await h.hub.authorizeOrdinarySessionSend('sess-a', 'lead-2');
    expect(crossTeamLead.allowed).toBe(false);
    const sameTeamLead = await h.hub.authorizeOrdinarySessionSend('sess-a', 'lead-1');
    expect(sameTeamLead.allowed).toBe(true);
    const standalone = await h.hub.authorizeOrdinarySessionSend('standalone-2', 'standalone-1');
    expect(standalone.allowed).toBe(true);
  });

  it('3.02-C returns caller-scoped queue status without wakeup, blocks worker list_session_queue leakage, and preserves items on transient DB read failure', async () => {
    let failInspect = false;
    const h = createDesktopHubHarness({
      onWrapTx: (txArgs) => {
        if (failInspect && txArgs.action === 'inspectPeerQueueItems') {
          throw new Error('SQLITE_BUSY transient read failure');
        }
      },
    });
    activeDisposers.push(() => h.dispose());
    seedTeam(h.rawDb, 'team-1', 'lead-1', [
      { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
      { workerId: 'w-c', sessionId: 'sess-c', label: 'Carol' },
    ]);
    await h.hub.setTeamLinks({
      teamId: 'team-1',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sess-a', memberBSessionId: 'sess-c', action: 'connect' },
        { memberASessionId: 'sess-b', memberBSessionId: 'sess-c', action: 'connect' },
      ],
    });
    h.setBusy('sess-c', true);
    const a1 = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-c',
      requestId: 'req-a1',
      body: 'SECRET_ALICE_TEXT_1',
    });
    await h.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-c',
      requestId: 'req-a2',
      body: 'SECRET_ALICE_TEXT_2',
    });
    await h.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-c',
      requestId: 'req-a3',
      body: 'SECRET_ALICE_TEXT_3',
    });
    await h.hub.sendPeerMessage({
      senderSessionId: 'sess-b',
      recipientSessionId: 'sess-c',
      requestId: 'req-b1',
      body: 'SECRET_BOB_TEXT',
    });
    h.coordinator.enqueue('sess-c', {
      clientId: 'user-held-item',
      text: 'SECRET_USER_HELD_TEXT',
      persistedContent: 'SECRET_USER_HELD_TEXT',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      permissionMode: 'default',
      workingDir: '/tmp/orca-pr3',
      held: true,
      chatMessage: { clientId: 'user-held-item', role: 'user', content: 'SECRET_USER_HELD_TEXT' },
      createOpts: { agentKind: 'claude-code', workingDir: '/tmp/orca-pr3', model: 'claude-sonnet-4-6', permissionMode: 'default' },
    });

    const deliveredBeforeQuery = (h.deliveredTurns.get('sess-c') ?? []).length;
    const statusForA = await h.hub.getPeerQueueStatus({ callerSessionId: 'sess-a', targetSessionId: 'sess-c' });
    expect(statusForA.ok).toBe(true);
    if (statusForA.ok) {
      expect(statusForA.totalQueuedCount).toBe(5);
      expect(statusForA.ownQueuedCount).toBe(3);
      expect(statusForA.otherQueuedCount).toBe(2);
      expect(statusForA.ownMessages).toHaveLength(3);
      expect(statusForA.ownMessages[0]?.body).toBe('SECRET_ALICE_TEXT_1');
      expect(JSON.stringify(statusForA)).not.toContain('SECRET_BOB_TEXT');
      expect(JSON.stringify(statusForA)).not.toContain('SECRET_USER_HELD_TEXT');
      expect(JSON.stringify(statusForA)).not.toContain('user-held-item');
    }
    const statusForB = await h.hub.getPeerQueueStatus({ callerSessionId: 'sess-b', targetSessionId: 'sess-c' });
    expect(statusForB.ok).toBe(true);
    if (statusForB.ok) {
      expect(statusForB.totalQueuedCount).toBe(5);
      expect(statusForB.ownQueuedCount).toBe(1);
      expect(statusForB.otherQueuedCount).toBe(4);
      expect(JSON.stringify(statusForB)).not.toContain('SECRET_ALICE_TEXT');
    }
    expect((h.deliveredTurns.get('sess-c') ?? []).length).toBe(deliveredBeforeQuery);

    if (a1.ok) {
      const leadEditPeer = await h.hub.editPeerQueuedMessage({
        callerSessionId: 'lead-1',
        targetSessionId: 'sess-c',
        messageId: a1.message.id,
        body: 'Lead tampered peer message',
      });
      expect(leadEditPeer.ok).toBe(false);
      if (!leadEditPeer.ok) expect(leadEditPeer.errorCode).toBe('NOT_AUTHORIZED');
    }

    const registry = new XdtHelperToolRegistry();
    let currentCaller = 'sess-a';
    registerListSessionQueueTool(
      registry,
      {
        listSessionQueue: async (sessionId, callerSessionId) => {
          const auth = await h.hub.authorizeSessionQueueRead(sessionId, callerSessionId);
          if (!auth.allowed) {
            return { ok: false, errorCode: auth.errorCode, message: auth.message };
          }
          return { ok: true, messages: h.coordinator.getQueueInspection(sessionId) };
        },
        listSessionQueuedCounts: async () => ({ ok: true, counts: {} }),
      },
      () => ({ sessionId: currentCaller, agentKind: 'claude-code' as const, workingDir: '/tmp/orca-pr3' }),
    );
    const workerAttempt = await registry.call('list_session_queue', { session_id: 'sess-c' });
    const workerText = JSON.stringify(workerAttempt);
    expect(workerText).toContain('NOT_AUTHORIZED');
    expect(workerText).not.toContain('SECRET_BOB_TEXT');

    currentCaller = 'lead-1';
    const leadAttempt = await registry.call('list_session_queue', { session_id: 'sess-c' });
    expect(JSON.stringify(leadAttempt)).toContain('SECRET_BOB_TEXT');

    failInspect = true;
    const failedRead = await h.hub.getPeerQueueStatus({ callerSessionId: 'sess-a', targetSessionId: 'sess-c' });
    expect(failedRead.ok).toBe(false);
    if (!failedRead.ok) expect(failedRead.errorCode).toBe('STORAGE_UNAVAILABLE');
    expect(h.coordinator.getQueueControlSnapshot('sess-c').pendingQueue).toHaveLength(5);
    expect(h.voidNotices).toHaveLength(0);
  });

  it('3.03-C scopes message reads, preserves 3-question 1-reply linkage across restart with single delivery, and supports explicit Lead report adoption with null link_epoch', async () => {
    const h = createDesktopHubHarness();
    const tempDir = h.tempDir;
    const dbPath = h.dbPath;
    let disposed = false;
    activeDisposers.push(async () => {
      if (!disposed) await h.dispose(true);
      else fs.rmSync(tempDir, { recursive: true, force: true });
    });

    seedTeam(h.rawDb, 'team-1', 'lead-1', [
      { workerId: 'w-linux', sessionId: 'sess-linux', label: 'Linux' },
      { workerId: 'w-win', sessionId: 'sess-win', label: 'Windows' },
      { workerId: 'w-tester', sessionId: 'sess-tester', label: 'Tester' },
    ]);
    await h.hub.setTeamLinks({
      teamId: 'team-1',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sess-linux', memberBSessionId: 'sess-tester', action: 'connect' },
        { memberASessionId: 'sess-win', memberBSessionId: 'sess-tester', action: 'connect' },
      ],
    });

    const q1 = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-linux',
      recipientSessionId: 'sess-tester',
      requestId: 'q1',
      body: 'Question 1: Linux build passed?',
    });
    const q2 = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-linux',
      recipientSessionId: 'sess-tester',
      requestId: 'q2',
      body: 'Question 2: Linux tests passed?',
    });
    const q3 = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-linux',
      recipientSessionId: 'sess-tester',
      requestId: 'q3',
      body: 'Question 3: Linux artifacts signed?',
    });
    const wMsg = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-win',
      recipientSessionId: 'sess-tester',
      requestId: 'w1',
      body: 'Windows 95% pass',
    });
    expect(q1.ok && q2.ok && q3.ok && wMsg.ok).toBe(true);
    if (!q1.ok || !q2.ok || !q3.ok || !wMsg.ok) throw new Error('expected ok');

    const badMixedReply = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-tester',
      recipientSessionId: 'sess-linux',
      requestId: 'bad-mixed-reply',
      messageKind: 'reply',
      replyToMessageIds: [q1.message.id, wMsg.message.id],
      body: 'Cannot mix requesters',
    });
    expect(badMixedReply.ok).toBe(false);
    if (!badMixedReply.ok) expect(badMixedReply.errorCode).toBe('INVALID_REFERENCE');

    const replyAll3 = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-tester',
      recipientSessionId: 'sess-linux',
      requestId: 'reply-all-3',
      messageKind: 'reply',
      replyToMessageIds: [q1.message.id, q2.message.id, q3.message.id],
      body: 'All three confirmed: 98% pass',
    });
    expect(replyAll3.ok).toBe(true);
    if (!replyAll3.ok) throw new Error('expected ok');
    expect(replyAll3.message.replyToMessageIds).toEqual([q1.message.id, q2.message.id, q3.message.id]);
    await settleUntil(() => (h.deliveredTurns.get('sess-linux')?.length ?? 0) === 1, 'replyAll3 delivered once');
    expect(h.deliveredTurns.get('sess-linux')).toHaveLength(1);

    const winMessages = await h.hub.listTeamMessages({ teamId: 'team-1', callerSessionId: 'sess-win' });
    expect(winMessages.ok).toBe(true);
    if (winMessages.ok) {
      expect(winMessages.messages.map((m) => m.id)).toEqual([wMsg.message.id]);
    }

    const adoption = await h.hub.recordLeadReportAdoption({
      teamId: 'team-1',
      reporterSessionId: 'sess-tester',
      leadSessionId: 'lead-1',
      reportId: 'rep-release-1',
      adoptedMessageIds: [q1.message.id, wMsg.message.id],
      summary: 'Release candidate approved using Linux + Windows results',
    });
    expect(adoption.ok).toBe(true);
    if (adoption.ok) {
      expect(adoption.message.channelKind).toBe('lead_report');
      expect(adoption.message.linkEpoch).toBeNull();
      expect(adoption.message.adoptedMessageIds).toEqual([q1.message.id, wMsg.message.id]);
    }

    expect(() =>
      h.rawDb
        .prepare(
          `INSERT INTO orca_team_messages
            (id, team_id, sender_session_id, recipient_session_id, request_id, channel_kind, link_epoch, message_kind, expects_reply, body, delivery_mode, delivery_status, revision, created_at, updated_at)
           VALUES ('bad-lead-epoch', 'team-1', 'sess-tester', 'lead-1', 'rep-bad', 'lead_report', 1, 'report', 0, '', 'queue', 'recorded', 1, 1, 1)`,
        )
        .run(),
    ).toThrow();
    expect(() =>
      h.rawDb
        .prepare(
          `INSERT INTO orca_team_messages
            (id, team_id, sender_session_id, recipient_session_id, request_id, channel_kind, link_epoch, message_kind, expects_reply, body, delivery_mode, delivery_status, revision, created_at, updated_at)
           VALUES ('bad-peer-null', 'team-1', 'sess-linux', 'sess-tester', 'req-bad', 'peer', NULL, 'request', 1, 'x', 'queue', 'pending', 1, 1, 1)`,
        )
        .run(),
    ).toThrow();

    const correction = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-linux',
      recipientSessionId: 'sess-tester',
      requestId: 'q1-correction',
      messageKind: 'correction',
      correctsMessageId: q1.message.id,
      body: 'Correction: Linux pass rate dropped to 94%',
    });
    expect(correction.ok).toBe(true);

    await h.dispose(false);
    disposed = true;

    const reopened = createDesktopHubHarness({ dbPath });
    activeDisposers.push(() => reopened.dispose(false));
    const afterRestartReply = await reopened.store.getMessageById({
      teamId: 'team-1',
      messageId: replyAll3.message.id,
      callerSessionId: 'sess-linux',
      callerRole: 'worker',
    });
    expect(afterRestartReply.ok && afterRestartReply.message?.replyToMessageIds).toEqual([
      q1.message.id,
      q2.message.id,
      q3.message.id,
    ]);

    const afterRestartReport = await reopened.hub.getLeadReportAdoption({
      teamId: 'team-1',
      reportId: 'rep-release-1',
    });
    expect(afterRestartReport.ok).toBe(true);
    expect(afterRestartReport.report?.linkEpoch).toBeNull();
    expect(afterRestartReport.report?.adoptedMessageIds).toEqual([q1.message.id, wMsg.message.id]);
    expect(afterRestartReport.correctionsByAdoptedId[q1.message.id]?.map((c) => c.body)).toEqual([
      'Correction: Linux pass rate dropped to 94%',
    ]);
  });

  it('3.04-C rejects stale pre-disconnect snapshots after reconnect, re-verifies steer promotion, preserves on transient DB failure, and voids on worker archive', async () => {
    const h = createDesktopHubHarness();
    const tempDir = h.tempDir;
    const dbPath = h.dbPath;
    let disposed = false;
    activeDisposers.push(async () => {
      if (!disposed) await h.dispose(true);
      else fs.rmSync(tempDir, { recursive: true, force: true });
    });

    seedTeam(h.rawDb, 'team-1', 'lead-1', [
      { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
    ]);
    await h.hub.setTeamLinks({
      teamId: 'team-1',
      actor: 'lead',
      changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
    });
    h.setBusy('sess-b', true);
    const sent = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'stale-epoch-1',
      body: 'Epoch 1 message',
    });
    expect(sent.ok).toBe(true);
    await awaitAgentInputQueueSnapshotPersistence('sess-b');
    const savedSnapshotBeforeDisconnect = h.rawDb
      .prepare(`SELECT payload FROM agent_input_queue_snapshots WHERE session_id = 'sess-b'`)
      .get() as { payload: string };

    await h.hub.setTeamLinks({
      teamId: 'team-1',
      actor: 'lead',
      changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'disconnect' }],
    });
    await h.hub.setTeamLinks({
      teamId: 'team-1',
      actor: 'lead',
      changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
    });

    h.rawDb
      .prepare(`INSERT OR REPLACE INTO agent_input_queue_snapshots (session_id, payload, updated_at) VALUES ('sess-b', ?, ?)`)
      .run(savedSnapshotBeforeDisconnect.payload, Date.now());
    h.rawDb.prepare(`DELETE FROM messages WHERE session_id = 'sess-b' AND role = 'message_tombstone'`).run();

    await h.dispose(false);
    disposed = true;

    let failDequeue = false;
    const reopened = createDesktopHubHarness({
      dbPath,
      onWrapTx: (txArgs) => {
        if (failDequeue && txArgs.action === 'claimForDequeue') {
          throw new Error('SQLITE_BUSY dequeue check');
        }
      },
    });
    activeDisposers.push(() => reopened.dispose(false));
    await reopened.coordinator.ensureQueueRestored('sess-b');
    expect(reopened.coordinator.getQueueControlSnapshot('sess-b').pendingQueue).toHaveLength(0);
    expect(reopened.deliveredTurns.get('sess-b') ?? []).toHaveLength(0);

    reopened.setBusy('sess-b', true);
    const epoch3Msg = await reopened.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'epoch-3-msg',
      body: 'Epoch 3 fresh message',
    });
    expect(epoch3Msg.ok).toBe(true);
    if (!epoch3Msg.ok) throw new Error('expected ok');
    expect(epoch3Msg.message.linkEpoch).toBe(3);

    failDequeue = true;
    const transientDequeue = await reopened.hub.validatePeerDequeue(
      'sess-b',
      reopened.coordinator.getQueueControlSnapshot('sess-b').pendingQueue[0]!,
      'turn',
    );
    expect(transientDequeue.action).toBe('defer');
    failDequeue = false;

    const staleBeforeSteer = await reopened.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'epoch-3-steer-check',
      body: 'Will be invalidated before steer promotion',
    });
    expect(staleBeforeSteer.ok).toBe(true);
    if (!staleBeforeSteer.ok) throw new Error('expected ok');
    reopened.rawDb
      .prepare(`UPDATE orca_team_links SET status = 'disconnected', link_epoch = link_epoch + 1 WHERE team_id = 'team-1'`)
      .run();
    const liveB = reopened.ensureLiveSession('sess-b');
    const steerPromotion = await reopened.coordinator.steerControlInputWithOutcome(
      'sess-b',
      { queuedClientId: staleBeforeSteer.message.id },
      { session: liveB, turnGeneration: liveB.turnGeneration },
    );
    expect(steerPromotion.kind).toBe('rejected');
    expect(
      reopened.coordinator.getQueueControlSnapshot('sess-b').pendingQueue.some((i) => i.clientId === staleBeforeSteer.message.id),
    ).toBe(false);
    reopened.rawDb
      .prepare(`UPDATE orca_team_links SET status = 'active', link_epoch = 3 WHERE team_id = 'team-1'`)
      .run();

    const archived = await reopened.hub.handleWorkerArchivedOrRemoved({
      teamId: 'team-1',
      workerSessionId: 'sess-b',
    });
    expect(archived.voidedMessages.map((m) => m.id)).toContain(epoch3Msg.message.id);
    expect(reopened.coordinator.getQueueControlSnapshot('sess-b').pendingQueue).toHaveLength(0);
  });

  it('3.05-C enforces validatePeerQueueMerge epoch symmetry, CAS edit/cancel/merge, and crash-safe merge recovery before and after snapshot commit', async () => {
    const makeFakeItem = (id: string, linkEpoch?: number): AgentInputQueuedMessage => ({
      clientId: id,
      text: id,
      persistedContent: id,
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      permissionMode: 'default',
      workingDir: '/tmp/orca-pr3',
      chatMessage: { clientId: id, role: 'user', content: id },
      createOpts: { agentKind: 'claude-code', workingDir: '/tmp/orca-pr3', model: 'claude-sonnet-4-6', permissionMode: 'default' },
      origin: { kind: 'orca', senderLabel: 'Alice', senderSessionId: 'sess-a', displayText: id },
      orcaPeerDelivery: { peerRole: 'peer', messageKind: 'request', expectsReply: true, ...(linkEpoch !== undefined ? { linkEpoch } : {}) },
    });
    expect(validatePeerQueueMerge([makeFakeItem('m1', undefined), makeFakeItem('m2', 2)], { callerSessionId: 'sess-a' })).toEqual({
      ok: false,
      reason: 'LINK_EPOCH_MISMATCH',
    });
    expect(validatePeerQueueMerge([makeFakeItem('m1', 2), makeFakeItem('m2', undefined)], { callerSessionId: 'sess-a' })).toEqual({
      ok: false,
      reason: 'LINK_EPOCH_MISMATCH',
    });

    let failSnapshot = false;
    let failDbMerge = false;
    const h = createDesktopHubHarness({
      onBeforeSaveSnapshot: () => {
        if (failSnapshot) throw new Error('Injected crash before snapshot commit');
      },
      onWrapTx: (txArgs) => {
        if (failDbMerge && txArgs.action === 'mergeMessages') {
          throw new Error('Injected crash between snapshot commit and DB merge');
        }
      },
    });
    const tempDir = h.tempDir;
    const dbPath = h.dbPath;
    let disposed = false;
    activeDisposers.push(async () => {
      if (!disposed) await h.dispose(true);
      else fs.rmSync(tempDir, { recursive: true, force: true });
    });

    seedTeam(h.rawDb, 'team-1', 'lead-1', [
      { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
    ]);
    await h.hub.setTeamLinks({
      teamId: 'team-1',
      actor: 'lead',
      changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
    });
    h.setBusy('sess-b', true);

    const m1 = await h.hub.sendPeerMessage({ senderSessionId: 'sess-a', recipientSessionId: 'sess-b', requestId: 'm1', body: 'Part-ONE' });
    const m2 = await h.hub.sendPeerMessage({ senderSessionId: 'sess-a', recipientSessionId: 'sess-b', requestId: 'm2', body: 'Part-TWO' });
    const m3 = await h.hub.sendPeerMessage({ senderSessionId: 'sess-a', recipientSessionId: 'sess-b', requestId: 'm3', body: 'Part-THREE' });
    expect(m1.ok && m2.ok && m3.ok).toBe(true);
    if (!m1.ok || !m2.ok || !m3.ok) throw new Error('expected ok');
    await awaitAgentInputQueueSnapshotPersistence('sess-b');

    failSnapshot = true;
    const preSnapFail = await h.hub.mergePeerQueuedMessages({
      callerSessionId: 'sess-a',
      targetSessionId: 'sess-b',
      messageIds: [m1.message.id, m2.message.id, m3.message.id],
      mergedBody: 'MERGED_ALL_THREE_CONTENT',
    });
    failSnapshot = false;
    expect(preSnapFail.ok).toBe(false);
    if (!preSnapFail.ok) expect(preSnapFail.errorCode).toBe('SNAPSHOT_PERSIST_FAILED');
    expect(h.cancelledSeals).toHaveLength(0);
    const snapAfterFailedMerge = await loadAgentInputQueueSnapshotState('sess-b');
    expect(snapAfterFailedMerge.items.map((i) => i.clientId)).toEqual([m1.message.id, m2.message.id, m3.message.id]);

    failDbMerge = true;
    const midCrash = await h.hub.mergePeerQueuedMessages({
      callerSessionId: 'sess-a',
      targetSessionId: 'sess-b',
      messageIds: [m1.message.id, m2.message.id, m3.message.id],
      mergedBody: 'MERGED_ALL_THREE_CONTENT',
    });
    failDbMerge = false;
    expect(midCrash.ok).toBe(false);
    if (!midCrash.ok) expect(midCrash.errorCode).toBe('MERGE_PERSIST_FAILED');

    await h.dispose(false);
    disposed = true;

    const reopened = createDesktopHubHarness({ dbPath });
    activeDisposers.push(() => reopened.dispose(false));
    await reopened.coordinator.ensureQueueRestored('sess-b');
    reopened.coordinator.resume('sess-b');
    await settleUntil(() => (reopened.deliveredTurns.get('sess-b')?.length ?? 0) === 1, 'merged message delivered once after restart');
    expect(reopened.deliveredTurns.get('sess-b')).toHaveLength(1);
    expect(reopened.deliveredTurns.get('sess-b')?.[0]?.text).toContain('MERGED_ALL_THREE_CONTENT');

    const m2After = await reopened.store.getMessageById({
      teamId: 'team-1',
      messageId: m2.message.id,
      callerSessionId: 'sess-a',
      callerRole: 'worker',
    });
    expect(m2After.ok && m2After.message?.deliveryStatus).toBe('merged');
    expect(m2After.ok && m2After.message?.mergedIntoMessageId).toBe(m1.message.id);

    const lateEdit = await reopened.hub.editPeerQueuedMessage({
      callerSessionId: 'sess-a',
      targetSessionId: 'sess-b',
      messageId: m1.message.id,
      body: 'Too late',
    });
    expect(lateEdit.ok).toBe(false);
    if (!lateEdit.ok) expect(lateEdit.errorCode).toBe('ALREADY_DELIVERED');
  });

  it('3.06-A verifies zero reads/writes on new tables when switch is OFF and standalone inline worker serialization of runOrcaPeerCollabTransaction', async () => {
    const h = createDesktopHubHarness({ enabled: false });
    activeDisposers.push(() => h.dispose());
    seedTeam(h.rawDb, 'team-1', 'lead-1', [
      { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
    ]);

    const touchedNewTables: string[] = [];
    const origPrepare = h.rawDb.prepare.bind(h.rawDb);
    h.rawDb.prepare = ((sql: string) => {
      if (sql.includes('orca_team_links') || sql.includes('orca_team_messages')) {
        touchedNewTables.push(sql);
      }
      return origPrepare(sql);
    }) as typeof h.rawDb.prepare;

    expect((await h.hub.setTeamLinks({ teamId: 'team-1', actor: 'lead', changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }] })).ok).toBe(false);
    expect((await h.hub.listTeamLinks({ teamId: 'team-1' })).ok).toBe(false);
    expect((await h.hub.sendPeerMessage({ senderSessionId: 'sess-a', recipientSessionId: 'sess-b', requestId: 'r-off', body: 'hi' })).ok).toBe(false);
    expect((await h.hub.authorizeSessionQueueRead('sess-b', 'sess-a')).allowed).toBe(true);
    expect((await h.hub.authorizeOrdinarySessionSend('sess-b', 'sess-a')).allowed).toBe(true);
    expect((await h.hub.handleWorkerArchivedOrRemoved({ teamId: 'team-1', workerSessionId: 'sess-a' })).voidedMessages).toEqual([]);
    expect(touchedNewTables).toEqual([]);

    h.rawDb.prepare = origPrepare;
    const serializedFn = new Function(`return (${runOrcaPeerCollabTransaction.toString()});`)() as typeof runOrcaPeerCollabTransaction;
    const inlineRes = serializedFn(h.rawDb, { action: 'listLinks', teamId: 'team-1' });
    expect(inlineRes.ok && inlineRes.links).toEqual([]);
  });

  it('3.07-C completes Tester<->Docs round-trip and Lead->WorkerD while Reviewer stays busy', async () => {
    const h = createDesktopHubHarness();
    activeDisposers.push(() => h.dispose());
    seedTeam(h.rawDb, 'team-1', 'lead-1', [
      { workerId: 'w-rev', sessionId: 'sess-rev', label: 'Reviewer' },
      { workerId: 'w-test', sessionId: 'sess-test', label: 'Tester' },
      { workerId: 'w-docs', sessionId: 'sess-docs', label: 'Docs' },
      { workerId: 'w-dev', sessionId: 'sess-dev', label: 'Dev' },
    ]);
    await h.hub.setTeamLinks({
      teamId: 'team-1',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sess-test', memberBSessionId: 'sess-docs', action: 'connect' },
        { memberASessionId: 'sess-dev', memberBSessionId: 'sess-rev', action: 'connect' },
      ],
    });

    h.setBusy('sess-rev', true);
    const devToRev1 = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-dev',
      recipientSessionId: 'sess-rev',
      requestId: 'dr-1',
      body: 'Review PR part 1',
    });
    const devToRev2 = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-dev',
      recipientSessionId: 'sess-rev',
      requestId: 'dr-2',
      body: 'Review PR part 2',
    });
    expect(devToRev1.ok && devToRev2.ok).toBe(true);
    const req = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-test',
      recipientSessionId: 'sess-docs',
      requestId: 'td-1',
      body: 'Please update changelog',
    });
    expect(req.ok).toBe(true);
    if (!req.ok) throw new Error('expected ok');
    const rep = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-docs',
      recipientSessionId: 'sess-test',
      requestId: 'dt-1',
      messageKind: 'reply',
      replyToMessageId: req.message.id,
      body: 'Changelog updated',
    });
    expect(rep.ok).toBe(true);

    const leadDispatch = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'sess-dev',
      rawContent: 'Run smoke tests',
      source: 'lead',
      senderLabel: 'Lead',
      senderSessionId: 'lead-1',
      meta: { source: 'test', context: 'lead-dev' },
    });
    expect(leadDispatch.ok).toBe(true);
    await settleUntil(
      () => (h.deliveredTurns.get('sess-docs')?.length ?? 0) === 1 && (h.deliveredTurns.get('sess-test')?.length ?? 0) === 1,
      'Tester<->Docs round-trip drained',
    );
    expect(h.runningSessions.has('sess-rev')).toBe(true);
    expect(h.deliveredTurns.get('sess-rev') ?? []).toHaveLength(0);
    expect(h.deliveredTurns.get('sess-docs')).toHaveLength(1);
    expect(h.deliveredTurns.get('sess-test')).toHaveLength(1);
    expect(h.deliveredTurns.get('sess-dev')).toHaveLength(1);

    h.setBusy('sess-rev', false);
    await settleUntil(
      () => (h.deliveredTurns.get('sess-rev')?.length ?? 0) >= 1,
      'Reviewer receives queued Dev messages after release',
    );
    const revCombined = (h.deliveredTurns.get('sess-rev') ?? []).map((t) => t.text).join('\n');
    expect(revCombined).toContain('Review PR part 1');
    expect(revCombined).toContain('Review PR part 2');
  });

  it('3.09-C isolates identical request_id across distinct senders, rejects same-sender conflict, and keeps merged retry idempotent across clear-screen and restart', async () => {
    const h = createDesktopHubHarness();
    const tempDir = h.tempDir;
    const dbPath = h.dbPath;
    let disposed = false;
    activeDisposers.push(async () => {
      if (!disposed) await h.dispose(true);
      else fs.rmSync(tempDir, { recursive: true, force: true });
    });

    seedTeam(h.rawDb, 'team-1', 'lead-1', [
      { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
      { workerId: 'w-c', sessionId: 'sess-c', label: 'Carol' },
      { workerId: 'w-d', sessionId: 'sess-d', label: 'Dave' },
    ]);
    await h.hub.setTeamLinks({
      teamId: 'team-1',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sess-a', memberBSessionId: 'sess-c', action: 'connect' },
        { memberASessionId: 'sess-b', memberBSessionId: 'sess-c', action: 'connect' },
        { memberASessionId: 'sess-a', memberBSessionId: 'sess-d', action: 'connect' },
      ],
    });

    const fromA = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-c',
      requestId: 'shared-req-1',
      body: 'From Alice',
    });
    expect(fromA.ok).toBe(true);
    if (!fromA.ok) throw new Error('expected fromA ok');
    await settleUntil(() => (h.deliveredTurns.get('sess-c')?.length ?? 0) === 1, 'fromA delivered to sess-c');
    const fromB = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-b',
      recipientSessionId: 'sess-c',
      requestId: 'shared-req-1',
      body: 'From Bob',
    });
    expect(fromB.ok).toBe(true);
    if (!fromB.ok) throw new Error('expected fromB ok');
    expect(fromA.message.id).not.toBe(fromB.message.id);
    expect(fromA.message.id.startsWith('otm_')).toBe(true);
    await settleUntil(
      () => (h.deliveredTurns.get('sess-c')?.length ?? 0) === 2,
      () =>
        `fromA and fromB delivered to sess-c (fromA=${JSON.stringify(fromA)}, fromB=${JSON.stringify(fromB)}, delivered=${JSON.stringify(h.deliveredTurns.get('sess-c'))}, proj=${JSON.stringify({ err: h.coordinator.getProjection('sess-c').error, pending: h.coordinator.getProjection('sess-c').pendingQueue.length, turnInProgress: h.coordinator.getProjection('sess-c').turnInProgress })})`,
    );
    expect(h.deliveredTurns.get('sess-c')).toHaveLength(2);

    const conflictRecipient = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-d',
      requestId: 'shared-req-1',
      body: 'From Alice',
    });
    expect(conflictRecipient.ok).toBe(false);
    if (!conflictRecipient.ok) expect(conflictRecipient.errorCode).toBe('REQUEST_ID_CONFLICT');
    const conflictBody = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-c',
      requestId: 'shared-req-1',
      body: 'Tampered Alice body',
    });
    expect(conflictBody.ok).toBe(false);
    if (!conflictBody.ok) expect(conflictBody.errorCode).toBe('REQUEST_ID_CONFLICT');
    expect(h.deliveredTurns.get('sess-d') ?? []).toHaveLength(0);

    const uncReserve = await h.store.reservePeerMessage({
      teamId: 'team-1',
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-c',
      requestId: 'first-uncertain',
      messageKind: 'request',
      expectsReply: true,
      body: 'Uncertain first attempt',
      deliveryMode: 'steer',
      now: Date.now(),
    });
    expect(uncReserve.ok && uncReserve.message).toBeTruthy();
    if (uncReserve.ok && uncReserve.message) {
      await h.store.finalizeDelivery({
        id: uncReserve.message.id,
        nextStatus: 'uncertain',
        errorCode: 'DELIVERY_UNKNOWN',
        errorMessage: 'Steer outcome unknown',
        now: Date.now(),
      });
    }
    const rejReserve = await h.store.reservePeerMessage({
      teamId: 'team-1',
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-c',
      requestId: 'first-rejected',
      messageKind: 'request',
      expectsReply: true,
      body: 'Rejected first attempt',
      deliveryMode: 'steer',
      now: Date.now(),
    });
    expect(rejReserve.ok && rejReserve.message).toBeTruthy();
    if (rejReserve.ok && rejReserve.message) {
      await h.store.finalizeDelivery({
        id: rejReserve.message.id,
        nextStatus: 'rejected',
        errorCode: 'SEND_FAILED',
        errorMessage: 'Rejected by runtime',
        now: Date.now(),
      });
    }

    h.setBusy('sess-d', true);
    const d1 = await h.hub.sendPeerMessage({ senderSessionId: 'sess-a', recipientSessionId: 'sess-d', requestId: 'd-req-1', body: 'First D' });
    const d2 = await h.hub.sendPeerMessage({ senderSessionId: 'sess-a', recipientSessionId: 'sess-d', requestId: 'd-req-2', body: 'Second D' });
    expect(d1.ok && d2.ok).toBe(true);
    if (!d1.ok || !d2.ok) throw new Error('expected ok');
    await awaitAgentInputQueueSnapshotPersistence('sess-d');
    const merged = await h.hub.mergePeerQueuedMessages({
      callerSessionId: 'sess-a',
      targetSessionId: 'sess-d',
      messageIds: [d1.message.id, d2.message.id],
      mergedBody: 'Combined First+Second D',
    });
    expect(merged.ok).toBe(true);
    h.setBusy('sess-d', false);
    await settleUntil(() => (h.deliveredTurns.get('sess-d')?.length ?? 0) === 1, 'merged D delivered');

    h.rawDb.prepare(`UPDATE sessions SET cleared_at = ? WHERE id = 'sess-d'`).run(Date.now() + 10_000);
    await h.dispose(false);
    disposed = true;

    const reopened = createDesktopHubHarness({ dbPath });
    activeDisposers.push(() => reopened.dispose(false));

    const retryA = await reopened.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-c',
      requestId: 'shared-req-1',
      body: 'From Alice',
    });
    const retryB = await reopened.hub.sendPeerMessage({
      senderSessionId: 'sess-b',
      recipientSessionId: 'sess-c',
      requestId: 'shared-req-1',
      body: 'From Bob',
    });
    expect(retryA.ok && retryA.deduplicated && retryA.message.id === fromA.message.id).toBe(true);
    expect(retryB.ok && retryB.deduplicated && retryB.message.id === fromB.message.id).toBe(true);

    const retryUncertain = await reopened.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-c',
      requestId: 'first-uncertain',
      body: 'Uncertain first attempt',
    });
    expect(retryUncertain.ok).toBe(false);
    if (!retryUncertain.ok) {
      expect(retryUncertain.deduplicated).toBe(true);
      expect(retryUncertain.errorCode).toBe('DELIVERY_UNKNOWN');
      expect(retryUncertain.record?.deliveryStatus).toBe('uncertain');
    }
    const retryRejected = await reopened.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-c',
      requestId: 'first-rejected',
      body: 'Rejected first attempt',
    });
    expect(retryRejected.ok).toBe(false);
    if (!retryRejected.ok) {
      expect(retryRejected.deduplicated).toBe(true);
      expect(retryRejected.errorCode).toBe('SEND_FAILED');
      expect(retryRejected.record?.deliveryStatus).toBe('rejected');
    }
    expect(reopened.deliveredTurns.get('sess-c') ?? []).toHaveLength(0);

    const retryMergedD2 = await reopened.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-d',
      requestId: 'd-req-2',
      body: 'Second D',
    });
    expect(retryMergedD2.ok).toBe(true);
    if (retryMergedD2.ok) {
      expect(retryMergedD2.deduplicated).toBe(true);
      expect(retryMergedD2.message.deliveryStatus).toBe('merged');
      expect(retryMergedD2.message.mergedIntoMessageId).toBe(d1.message.id);
      expect(retryMergedD2.effectiveMessage.id).toBe(d1.message.id);
      expect(retryMergedD2.effectiveMessage.deliveryStatus).toBe('accepted');
    }
    expect(reopened.deliveredTurns.get('sess-d') ?? []).toHaveLength(0);
    const clearedVisibleCount = reopened.rawDb
      .prepare(
        `SELECT COUNT(*) AS n FROM messages m
         JOIN sessions s ON s.id = m.session_id
         WHERE m.session_id = 'sess-d' AND (s.cleared_at IS NULL OR m.created_at > s.cleared_at)`,
      )
      .get() as { n: number };
    expect(clearedVisibleCount.n).toBe(0);
  });
});
