import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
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
import { createMessageClearRecovery } from '../../localDb/messageClearRecovery.js';
import { createOrcaPeerCollabStore } from '../../localDb/orcaPeerCollabStore.js';
import { archiveSingleWorkerSession, bindOrcaTeamStoreOutput } from '../../localDb/orcaTeamStore.js';
import * as schema from '../../localDb/schema.js';
import {
  runOrcaPeerCollabTransaction,
  type OrcaPeerCollabTxArgs,
} from '../../localDb/worker/opHandlers/orcaPeerCollabTx.js';
import { AgentInputCoordinator } from '../agent-input-coordinator.desktop.js';
import { QUEUED_TURN_BATCH_ATTEMPT } from '../queuedTurnBatch.js';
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

let sharedTemplateDir: string | null = null;
let sharedTemplateDbPath: string | null = null;

function createMigratedSqlite(filePath: string) {
  const copiedFromTemplate =
    !fs.existsSync(filePath) && sharedTemplateDbPath !== null && fs.existsSync(sharedTemplateDbPath);
  if (copiedFromTemplate) {
    fs.copyFileSync(sharedTemplateDbPath!, filePath);
  }
  const rawDb = new Database(filePath);
  loadSqliteVec(rawDb);
  rawDb.pragma('foreign_keys = ON');
  if (!copiedFromTemplate) {
    runMigrationReplay(rawDb, { drizzleDir: drizzleDir() });
  }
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
  onWrapTx?: (args: OrcaPeerCollabTxArgs) => void | Promise<void>;
  onAfterTx?: (args: OrcaPeerCollabTxArgs) => void | Promise<void>;
  onAfterFakeReceive?: (channel: 'turn' | 'steer', sessionId: string, clientId: string) => void | Promise<void>;
  onGetSdkSessionId?: (sessionId: string) => void | Promise<void>;
  useDurableEnqueue?: boolean;
  onSendToAgent?: (sessionId: string, clientId: string, text: string) => void | Promise<void>;
  onSendToAgentOverride?: (
    sessionId: string,
    clientId: string,
    text: string,
    persistPrepRow: () => Promise<void>,
  ) => Promise<{ kind: 'host-send'; code: string; message: string; ok: false } | null>;
  onSteerToAgent?: (sessionId: string, text: string, sendOpts: Record<string, unknown>) => void | Promise<void>;
  isLiveTurnRunning?: (sessionId: string) => boolean | undefined;
  onRewindPersistedUserMessage?: (
    sessionId: string,
    clientId: string,
    options?: { discard?: boolean; keepSessionMediaRefs?: boolean; onlySteerUuid?: string },
  ) => Promise<boolean | void>;
  omitPeerDeliveryUncertainCallback?: boolean;
  omitVoidNoticeCallback?: boolean;
  notifyVoidedMessages?: (notices: OrcaPeerVoidNotice[]) => void | Promise<void>;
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
  const steeredUuids = new Map<string, string[]>();
  const liveSessions = new Map<string, {
    id: string;
    instanceId: string;
    agentKind: 'claude-code';
    turnGeneration: number;
    capabilities: { sameTurnSteer: { supported: boolean } };
    isTurnRunning: () => boolean;
    getTurnGeneration: () => number;
    send: (
      message: { type: 'user'; content: string | unknown[] },
      sendOpts?: { onAccepted?: () => void | Promise<void> },
    ) => Promise<{ accepted: true }>;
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
    ...(opts.isLiveTurnRunning ? { isLiveTurnRunning: opts.isLiveTurnRunning } : {}),
    hasPendingInteraction: () => false,
    getSdkSessionId: async (sessionId) => (await opts.onGetSdkSessionId?.(sessionId), `sdk-${sessionId}`),
    getAgentKind: () => 'claude-code',
    closeSessionForRebuild: async () => undefined,
    getTurnSessionIdentity: (sessionId) => liveSessions.get(sessionId) ?? null,
    getTurnGeneration: (sessionId) => liveSessions.get(sessionId)?.turnGeneration ?? null,
    supportsSameTurnSteer: () => true,
    emitProjection: () => undefined,
    sendToAgent: async (sessionId, message, _createOpts, sendOpts) => {
      const live = ensureLiveSession(sessionId);
      const clientId = sendOpts.persistUserMessage?.clientId ?? 'unknown';
      const text = typeof message === 'string' ? message : JSON.stringify(message);
      if (opts.onSendToAgent) {
        await opts.onSendToAgent(sessionId, clientId, text);
      }
      if (opts.onSendToAgentOverride) {
        const persistPrepRow = async () => {
          rawDb
            .prepare(
              `INSERT OR IGNORE INTO messages (id, client_id, session_id, role, content, created_at)
               VALUES (?, ?, ?, 'user', ?, ?)`,
            )
            .run(randomUUID(), clientId, sessionId, text, Date.now());
          await sendOpts.persistUserMessage?.onPersisted?.();
        };
        const overridden = await opts.onSendToAgentOverride(sessionId, clientId, text, persistPrepRow);
        if (overridden) return overridden as never;
      }
      live.turnGeneration += 1;
      sendOpts.onVendorTurnReserved?.(live.turnGeneration);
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
      await sendOpts.persistUserMessage?.onPersisted?.();
      if (opts.onAfterFakeReceive) {
        await opts.onAfterFakeReceive('turn', sessionId, clientId);
      }
      setImmediate(() => {
        coordinator.onTurnEvent(sessionId, 'done');
      });
      return { kind: 'session-dispatch', dispatched: true, source: 'test' };
    },
    steerToAgent: async (sessionId, message, sendOpts) => {
      const text = typeof message === 'string' ? message : JSON.stringify(message);
      if (opts.onSteerToAgent) {
        await opts.onSteerToAgent(sessionId, text, sendOpts as unknown as Record<string, unknown>);
      }
      const msgUuid = String((sendOpts as unknown as Record<string, unknown>).messageUuid ?? '');
      if (msgUuid) {
        const uuids = steeredUuids.get(sessionId) ?? [];
        uuids.push(msgUuid);
        steeredUuids.set(sessionId, uuids);
      }
      const steerCid = sendOpts.persistUserMessage?.clientId ?? (msgUuid || 'unknown');
      await sendOpts.persistUserMessage?.onPersisted?.();
      const list = steeredTurns.get(sessionId) ?? [];
      list.push({ clientId: steerCid, text });
      steeredTurns.set(sessionId, list);
      if (opts.onAfterFakeReceive) {
        await opts.onAfterFakeReceive(
          'steer',
          sessionId,
          sendOpts.persistUserMessage?.clientId ?? String((sendOpts as unknown as Record<string, unknown>).messageUuid ?? 'unknown'),
        );
      }
    },
    createUserMessage: async (sessionId, msg) => {
      const cid = typeof msg.clientId === 'string' ? msg.clientId : randomUUID();
      const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);
      const agentMeta = msg.agentMeta ? JSON.stringify(msg.agentMeta) : null;
      rawDb
        .prepare(
          `INSERT OR IGNORE INTO messages (id, client_id, session_id, role, content, agent_meta, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(randomUUID(), cid, sessionId, msg.role ?? 'user', content, agentMeta, Date.now());
      return { id: cid } as never;
    },
    touchUserSend: async () => undefined,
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
    onDispatchedUserTurn: async (sessionId, item) => {
      if (hubRef) await hubRef.confirmPeerMessageDelivered({ sessionId, item, mode: 'turn' });
    },
    onSteerAccepted: async (sessionId, item) => {
      if (hubRef) await hubRef.confirmPeerMessageDelivered({ sessionId, item, mode: 'steer' });
    },
    rewindPersistedUserMessageAfterClear: (() => {
      const realRewind = createMessageClearRecovery({
        captureOwnerBroadcastScope: () => 'orca-pr3-desktop',
        isOwnerBroadcastScopeCurrent: () => true,
        getDbClient: () => client,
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
    onPeerSteerUncertain: async (sessionId, item) => {
      if (hubRef) await hubRef.markPeerMessageUncertain({ sessionId, item });
    },
    ...(opts.omitPeerDeliveryUncertainCallback
      ? {}
      : {
          onPeerDeliveryUncertain: async (sessionId: string, item: AgentInputQueuedMessage) => {
            if (hubRef) {
              await hubRef.markPeerMessageUncertain({
                sessionId,
                item,
                errorCode: 'DELIVERY_UNKNOWN',
                errorMessage: 'Peer turn dispatch outcome unknown',
              });
            }
          },
        }),
    onPeerSteerReconciled: async (sessionId, item) => {
      if (hubRef) await hubRef.confirmPeerMessageDelivered({ sessionId, item, mode: 'reconcile' });
    },
    onPeerSteerReclaimed: async (sessionId, item) => {
      if (hubRef) await hubRef.reclaimUnconsumedPeerSteer({ sessionId, item });
    },
    onPeerDeliveryNotHandedOff: async (sessionId, item) => {
      if (hubRef) await hubRef.reconcileUndispatchedPeerMessage({ sessionId, item });
    },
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
      if (opts.useDurableEnqueue) {
        await coordinator.enqueueDurably(sessionId, item, () => true, onQueueOwned);
        return;
      }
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
    await opts.onWrapTx?.(txArgs);
    const res = await client.tx('orcaPeerCollab.tx', txArgs);
    await opts.onAfterTx?.(txArgs);
    return res;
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
    steeredUuids,
    liveSessions,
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

async function readMessageRecord(
  store: ReturnType<typeof createOrcaPeerCollabStore>,
  params: Parameters<ReturnType<typeof createOrcaPeerCollabStore>['getMessageById']>[0],
) {
  const res = await store.getMessageById(params);
  if (!res.ok) throw new Error(`getMessageById failed: ${res.errorCode} ${res.message}`);
  return { message: res.message };
}

beforeAll(() => {
  sharedTemplateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-pr3-desktop-template-'));
  sharedTemplateDbPath = path.join(sharedTemplateDir, 'template.sqlite');
  const templateDb = new Database(sharedTemplateDbPath);
  try {
    loadSqliteVec(templateDb);
    templateDb.pragma('foreign_keys = ON');
    runMigrationReplay(templateDb, { drizzleDir: drizzleDir() });
  } finally {
    templateDb.close();
  }
});

afterAll(() => {
  if (sharedTemplateDir) {
    fs.rmSync(sharedTemplateDir, { recursive: true, force: true });
    sharedTemplateDir = null;
    sharedTemplateDbPath = null;
  }
});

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

  it('3.05-C & 3.09-C review #1: confirms accepted only after actual handoff across startup failure retry, restart retry, batch partial read failure, and pre-handoff stop', async () => {
    let failFirstSend = true;
    const h = createDesktopHubHarness({
      onSendToAgent: async () => {
        if (failFirstSend) {
          failFirstSend = false;
          throw new Error('ENGINE_LAUNCH_FAILED');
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

    seedTeam(h.rawDb, 'team-r1', 'lead-r1', [
      { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
    ]);
    await h.hub.setTeamLinks({
      teamId: 'team-r1',
      actor: 'lead',
      changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
    });

    h.setBusy('sess-b', true);
    const single = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'r1-single',
      body: 'SINGLE_RETRY_BODY',
    });
    expect(single.ok).toBe(true);
    if (!single.ok) throw new Error('expected single ok');
    await awaitAgentInputQueueSnapshotPersistence('sess-b');

    h.setBusy('sess-b', false);
    await settleUntil(() => h.coordinator.getProjection('sess-b').error !== null, 'single startup failure visible');
    expect(h.deliveredTurns.get('sess-b') ?? []).toHaveLength(0);
    const afterFailRow = await readMessageRecord(h.store, {
      teamId: 'team-r1',
      messageId: single.message.id,
      callerSessionId: 'sess-a',
      callerRole: 'worker',
    });
    expect(afterFailRow.message?.deliveryStatus).toBe('queued');

    await h.coordinator.retryLastError('sess-b');
    await settleUntil(() => (h.deliveredTurns.get('sess-b')?.length ?? 0) === 1, 'single retry delivered');
    expect(h.deliveredTurns.get('sess-b')?.[0]?.clientId).toBe(single.message.id);
    expect(h.deliveredTurns.get('sess-b')?.[0]?.text).toContain('SINGLE_RETRY_BODY');
    const afterRetryRow = await readMessageRecord(h.store, {
      teamId: 'team-r1',
      messageId: single.message.id,
      callerSessionId: 'sess-a',
      callerRole: 'worker',
    });
    expect(afterRetryRow.message?.deliveryStatus).toBe('accepted');

    let failBatchBRead = false;
    let targetBatchBId = '';
    let failRestartSend = true;
    const hBatch = createDesktopHubHarness({
      onSendToAgent: async (_sid, cid) => {
        if (failRestartSend && cid.startsWith('otm_')) {
          failRestartSend = false;
          throw new Error('ENGINE_LAUNCH_FAILED_RESTART');
        }
      },
      onWrapTx: (txArgs) => {
        if (failBatchBRead && txArgs.action === 'claimForDequeue' && txArgs.messageId === targetBatchBId) {
          failBatchBRead = false;
          throw new Error('SQLITE_BUSY_ON_B');
        }
      },
    });
    const batchTempDir = hBatch.tempDir;
    const batchDbPath = hBatch.dbPath;
    let batchDisposed = false;
    activeDisposers.push(async () => {
      if (!batchDisposed) await hBatch.dispose(true);
      else fs.rmSync(batchTempDir, { recursive: true, force: true });
    });

    seedTeam(hBatch.rawDb, 'team-r1b', 'lead-r1b', [
      { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
      { workerId: 'w-c', sessionId: 'sess-c', label: 'Carol' },
    ]);
    await hBatch.hub.setTeamLinks({
      teamId: 'team-r1b',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' },
        { memberASessionId: 'sess-a', memberBSessionId: 'sess-c', action: 'connect' },
      ],
    });

    hBatch.setBusy('sess-b', true);
    const mA = await hBatch.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'r1-batch-a',
      body: 'BATCH_MSG_A',
    });
    const mB = await hBatch.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'r1-batch-b',
      body: 'BATCH_MSG_B',
    });
    expect(mA.ok && mB.ok).toBe(true);
    if (!mA.ok || !mB.ok) throw new Error('expected batch ok');
    targetBatchBId = mB.message.id;
    failBatchBRead = true;
    failRestartSend = false;
    await awaitAgentInputQueueSnapshotPersistence('sess-b');

    hBatch.setBusy('sess-b', false);
    await settleUntil(() => hBatch.coordinator.getProjection('sess-b').error !== null, 'batch B read error visible');
    expect(hBatch.deliveredTurns.get('sess-b') ?? []).toHaveLength(0);
    const rowAAfterBError = await readMessageRecord(hBatch.store, {
      teamId: 'team-r1b',
      messageId: mA.message.id,
      callerSessionId: 'sess-a',
      callerRole: 'worker',
    });
    expect(rowAAfterBError.message?.deliveryStatus).toBe('queued');

    await hBatch.coordinator.retryLastError('sess-b');
    await settleUntil(() => (hBatch.deliveredTurns.get('sess-b')?.length ?? 0) === 1, 'batch A+B delivered after retry');
    const deliveredBatchText = hBatch.deliveredTurns.get('sess-b')?.[0]?.text ?? '';
    expect(deliveredBatchText).toContain('BATCH_MSG_A');
    expect(deliveredBatchText).toContain('BATCH_MSG_B');
    expect(deliveredBatchText.indexOf('BATCH_MSG_A')).toBeLessThan(deliveredBatchText.indexOf('BATCH_MSG_B'));
    const rowAAfterBatch = await readMessageRecord(hBatch.store, {
      teamId: 'team-r1b',
      messageId: mA.message.id,
      callerSessionId: 'sess-a',
      callerRole: 'worker',
    });
    const rowBAfterBatch = await readMessageRecord(hBatch.store, {
      teamId: 'team-r1b',
      messageId: mB.message.id,
      callerSessionId: 'sess-a',
      callerRole: 'worker',
    });
    expect(rowAAfterBatch.message?.deliveryStatus).toBe('accepted');
    expect(rowBAfterBatch.message?.deliveryStatus).toBe('accepted');

    hBatch.setBusy('sess-c', true);
    const mRestart = await hBatch.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-c',
      requestId: 'r1-restart-retry',
      body: 'RESTART_RETRY_BODY',
    });
    expect(mRestart.ok).toBe(true);
    if (!mRestart.ok) throw new Error('expected mRestart ok');
    await awaitAgentInputQueueSnapshotPersistence('sess-c');
    failRestartSend = true;
    hBatch.setBusy('sess-c', false);
    await settleUntil(() => hBatch.coordinator.getProjection('sess-c').error !== null, 'restart target startup fail');
    await awaitAgentInputQueueSnapshotPersistence('sess-c');
    await hBatch.dispose(false);
    batchDisposed = true;

    const reopened = createDesktopHubHarness({ dbPath: batchDbPath });
    activeDisposers.push(() => reopened.dispose(false));
    await reopened.coordinator.ensureQueueRestored('sess-c');
    reopened.coordinator.resume('sess-c');
    await settleUntil(() => (reopened.deliveredTurns.get('sess-c')?.length ?? 0) === 1, 'reopened single delivered');
    expect(reopened.deliveredTurns.get('sess-c')?.[0]?.clientId).toBe(mRestart.message.id);
    expect(reopened.deliveredTurns.get('sess-c')?.[0]?.text).toContain('RESTART_RETRY_BODY');

    const preStopGate: { release: (() => void) | null } = { release: null };
    let enteredPreStopSend = false;
    let preStopMsgId = '';
    const hStop = createDesktopHubHarness({
      onAfterTx: async (txArgs) => {
        if (txArgs.action === 'claimForDequeue' && preStopMsgId && txArgs.messageId === preStopMsgId && !enteredPreStopSend) {
          enteredPreStopSend = true;
          await new Promise<void>((resolve) => {
            preStopGate.release = resolve;
          });
        }
      },
    });
    activeDisposers.push(() => hStop.dispose(true));
    seedTeam(hStop.rawDb, 'team-r1s', 'lead-r1s', [
      { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
      { workerId: 'w-d', sessionId: 'sess-d', label: 'Dave' },
    ]);
    await hStop.hub.setTeamLinks({
      teamId: 'team-r1s',
      actor: 'lead',
      changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-d', action: 'connect' }],
    });
    hStop.setBusy('sess-d', true);
    const mStop = await hStop.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-d',
      requestId: 'r1-pre-stop',
      body: 'PRE_HANDOFF_STOP_BODY',
    });
    expect(mStop.ok).toBe(true);
    if (!mStop.ok) throw new Error('expected mStop ok');
    preStopMsgId = mStop.message.id;
    await awaitAgentInputQueueSnapshotPersistence('sess-d');
    hStop.setBusy('sess-d', false);
    await settleUntil(() => enteredPreStopSend, 'entered pre-handoff claim');
    const stopPromise = hStop.coordinator.stop('sess-d', { keepQueue: true, pauseQueue: true });
    preStopGate.release?.();
    await stopPromise;
    expect(hStop.deliveredTurns.get('sess-d') ?? []).toHaveLength(0);
    const stopRow = await readMessageRecord(hStop.store, {
      teamId: 'team-r1s',
      messageId: mStop.message.id,
      callerSessionId: 'sess-a',
      callerRole: 'worker',
    });
    expect(stopRow.message?.deliveryStatus).toBe('queued');
    hStop.coordinator.resume('sess-d');
    await settleUntil(() => (hStop.deliveredTurns.get('sess-d')?.length ?? 0) === 1, 'delivered after stop resume');
    expect(hStop.deliveredTurns.get('sess-d')?.[0]?.clientId).toBe(mStop.message.id);
    const afterResumeStopRow = await readMessageRecord(hStop.store, {
      teamId: 'team-r1s',
      messageId: mStop.message.id,
      callerSessionId: 'sess-a',
      callerRole: 'worker',
    });
    expect(afterResumeStopRow.message?.deliveryStatus).toBe('accepted');
  });

  it('3.05-C review #2: delivers full merged draft once without restart when hub merge write failed on both dequeue and promote-to-steer', async () => {
    let failDbMerge = false;
    let failClaim = false;
    const h = createDesktopHubHarness({
      onWrapTx: (txArgs) => {
        if (failDbMerge && txArgs.action === 'mergeMessages') {
          throw new Error('HUB_MERGE_WRITE_FAILED');
        }
        if (failClaim && txArgs.action === 'claimForDequeue') {
          throw new Error('HUB_CLAIM_TEMP_UNAVAILABLE');
        }
      },
    });
    activeDisposers.push(() => h.dispose(true));

    seedTeam(h.rawDb, 'team-r2', 'lead-r2', [
      { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
      { workerId: 'w-c', sessionId: 'sess-c', label: 'Carol' },
    ]);
    await h.hub.setTeamLinks({
      teamId: 'team-r2',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' },
        { memberASessionId: 'sess-a', memberBSessionId: 'sess-c', action: 'connect' },
      ],
    });

    h.setBusy('sess-b', true);
    const m1 = await h.hub.sendPeerMessage({ senderSessionId: 'sess-a', recipientSessionId: 'sess-b', requestId: 'r2-1', body: 'OLD_FIRST_ONLY' });
    const m2 = await h.hub.sendPeerMessage({ senderSessionId: 'sess-a', recipientSessionId: 'sess-b', requestId: 'r2-2', body: 'OLD_SECOND' });
    const m3 = await h.hub.sendPeerMessage({ senderSessionId: 'sess-a', recipientSessionId: 'sess-b', requestId: 'r2-3', body: 'OLD_THIRD' });
    expect(m1.ok && m2.ok && m3.ok).toBe(true);
    if (!m1.ok || !m2.ok || !m3.ok) throw new Error('expected m1-m3 ok');
    await awaitAgentInputQueueSnapshotPersistence('sess-b');

    failDbMerge = true;
    const mergeRes = await h.hub.mergePeerQueuedMessages({
      callerSessionId: 'sess-a',
      targetSessionId: 'sess-b',
      messageIds: [m1.message.id, m2.message.id, m3.message.id],
      mergedBody: 'INDEPENDENT_FULL_MERGED_DRAFT_B',
    });
    failDbMerge = false;
    expect(mergeRes.ok).toBe(false);

    failClaim = true;
    h.setBusy('sess-b', false);
    await settleUntil(() => h.coordinator.getProjection('sess-b').error !== null, 'deferred when hub unavailable');
    expect(h.deliveredTurns.get('sess-b') ?? []).toHaveLength(0);
    failClaim = false;

    await h.coordinator.retryLastError('sess-b');
    await settleUntil(() => (h.deliveredTurns.get('sess-b')?.length ?? 0) === 1, 'full merged draft dequeued');
    expect(h.deliveredTurns.get('sess-b')).toHaveLength(1);
    expect(h.deliveredTurns.get('sess-b')?.[0]?.text).toContain('INDEPENDENT_FULL_MERGED_DRAFT_B');
    expect(h.deliveredTurns.get('sess-b')?.[0]?.text).not.toContain('OLD_FIRST_ONLY');
    const b1 = await readMessageRecord(h.store, { teamId: 'team-r2', messageId: m1.message.id, callerSessionId: 'sess-a', callerRole: 'worker' });
    const b2 = await readMessageRecord(h.store, { teamId: 'team-r2', messageId: m2.message.id, callerSessionId: 'sess-a', callerRole: 'worker' });
    const b3 = await readMessageRecord(h.store, { teamId: 'team-r2', messageId: m3.message.id, callerSessionId: 'sess-a', callerRole: 'worker' });
    expect(b1.message?.deliveryStatus).toBe('accepted');
    expect(b1.message?.body).toBe('INDEPENDENT_FULL_MERGED_DRAFT_B');
    expect(b2.message?.deliveryStatus).toBe('merged');
    expect(b2.message?.mergedIntoMessageId).toBe(m1.message.id);
    expect(b3.message?.deliveryStatus).toBe('merged');
    expect(b3.message?.mergedIntoMessageId).toBe(m1.message.id);

    h.setBusy('sess-c', true);
    const s1 = await h.hub.sendPeerMessage({ senderSessionId: 'sess-a', recipientSessionId: 'sess-c', requestId: 'r2-s1', body: 'STEER_OLD_1' });
    const s2 = await h.hub.sendPeerMessage({ senderSessionId: 'sess-a', recipientSessionId: 'sess-c', requestId: 'r2-s2', body: 'STEER_OLD_2' });
    const s3 = await h.hub.sendPeerMessage({ senderSessionId: 'sess-a', recipientSessionId: 'sess-c', requestId: 'r2-s3', body: 'STEER_OLD_3' });
    expect(s1.ok && s2.ok && s3.ok).toBe(true);
    if (!s1.ok || !s2.ok || !s3.ok) throw new Error('expected s1-s3 ok');
    await awaitAgentInputQueueSnapshotPersistence('sess-c');

    failDbMerge = true;
    const mergeSteerRes = await h.hub.mergePeerQueuedMessages({
      callerSessionId: 'sess-a',
      targetSessionId: 'sess-c',
      messageIds: [s1.message.id, s2.message.id, s3.message.id],
      mergedBody: 'INDEPENDENT_FULL_MERGED_STEER_C',
    });
    failDbMerge = false;
    expect(mergeSteerRes.ok).toBe(false);

    const liveC = h.liveSessions.get('sess-c')!;
    const steered = await h.coordinator.steerControlInputWithOutcome(
      'sess-c',
      { queuedClientId: s1.message.id },
      { session: liveC, turnGeneration: liveC.turnGeneration },
    );
    expect(steered).toEqual({ kind: 'steered' });
    expect(h.steeredTurns.get('sess-c')).toHaveLength(1);
    expect(h.steeredTurns.get('sess-c')?.[0]?.text).toContain('INDEPENDENT_FULL_MERGED_STEER_C');
    expect(h.steeredTurns.get('sess-c')?.[0]?.text).not.toContain('STEER_OLD_1');
    const c1 = await readMessageRecord(h.store, { teamId: 'team-r2', messageId: s1.message.id, callerSessionId: 'sess-a', callerRole: 'worker' });
    const c2 = await readMessageRecord(h.store, { teamId: 'team-r2', messageId: s2.message.id, callerSessionId: 'sess-a', callerRole: 'worker' });
    expect(c1.message?.deliveryStatus).toBe('accepted');
    expect(c1.message?.body).toBe('INDEPENDENT_FULL_MERGED_STEER_C');
    expect(c2.message?.deliveryStatus).toBe('merged');
    expect(c2.message?.mergedIntoMessageId).toBe(s1.message.id);
  });

  it('3.04-C & 3.09-C review #3: queued-to-steer acceptance marks accepted and prevents false disconnect voiding even under confirmation write failure', async () => {
    let failFinalizeAccepted = false;
    const h = createDesktopHubHarness({
      onWrapTx: (txArgs) => {
        if (failFinalizeAccepted && txArgs.action === 'finalizeDelivery' && txArgs.nextStatus === 'accepted') {
          failFinalizeAccepted = false;
          throw new Error('SQLITE_BUSY_ON_STEER_CONFIRM');
        }
      },
    });
    activeDisposers.push(() => h.dispose(true));

    seedTeam(h.rawDb, 'team-r3', 'lead-r3', [
      { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
    ]);
    await h.hub.setTeamLinks({
      teamId: 'team-r3',
      actor: 'lead',
      changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
    });

    h.setBusy('sess-b', true);
    const qSteer = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'r3-qsteer',
      body: 'PROMOTE_TO_STEER_BODY',
    });
    const qSteerWriteFail = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'r3-qsteer-fail',
      body: 'PROMOTE_TO_STEER_WRITE_FAIL',
    });
    const qLeftQueued = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'r3-still-queued',
      body: 'STILL_QUEUED_AT_DISCONNECT',
    });
    expect(qSteer.ok && qSteerWriteFail.ok && qLeftQueued.ok).toBe(true);
    if (!qSteer.ok || !qSteerWriteFail.ok || !qLeftQueued.ok) throw new Error('expected ok');
    await awaitAgentInputQueueSnapshotPersistence('sess-b');

    const liveB = h.liveSessions.get('sess-b')!;
    const steered1 = await h.coordinator.steerControlInputWithOutcome(
      'sess-b',
      { queuedClientId: qSteer.message.id },
      { session: liveB, turnGeneration: liveB.turnGeneration },
    );
    expect(steered1).toEqual({ kind: 'steered' });
    const row1BeforeDisc = await readMessageRecord(h.store, {
      teamId: 'team-r3',
      messageId: qSteer.message.id,
      callerSessionId: 'sess-a',
      callerRole: 'worker',
    });
    expect(row1BeforeDisc.message?.deliveryStatus).toBe('accepted');

    failFinalizeAccepted = true;
    const steered2 = await h.coordinator.steerControlInputWithOutcome(
      'sess-b',
      { queuedClientId: qSteerWriteFail.message.id },
      { session: liveB, turnGeneration: liveB.turnGeneration },
    );
    expect(steered2).toEqual({ kind: 'steered' });

    const disc = await h.hub.setTeamLinks({
      teamId: 'team-r3',
      actor: 'lead',
      changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'disconnect' }],
    });
    expect(disc.ok).toBe(true);
    expect(h.voidNotices.map((n) => n.messageId)).toEqual([qLeftQueued.message.id]);
    const row1AfterDisc = await readMessageRecord(h.store, { teamId: 'team-r3', messageId: qSteer.message.id, callerSessionId: 'sess-a', callerRole: 'worker' });
    const row2AfterDisc = await readMessageRecord(h.store, { teamId: 'team-r3', messageId: qSteerWriteFail.message.id, callerSessionId: 'sess-a', callerRole: 'worker' });
    const row3AfterDisc = await readMessageRecord(h.store, { teamId: 'team-r3', messageId: qLeftQueued.message.id, callerSessionId: 'sess-a', callerRole: 'worker' });
    expect(row1AfterDisc.message?.deliveryStatus).toBe('accepted');
    expect(row2AfterDisc.message?.deliveryStatus).toBe('accepted');
    expect(row3AfterDisc.message?.deliveryStatus).toBe('voided_disconnected');

    await h.hub.setTeamLinks({
      teamId: 'team-r3',
      actor: 'lead',
      changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
    });
    const qRace = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'r3-concurrent-race',
      body: 'CONCURRENT_CONFIRM_DISCONNECT',
    });
    expect(qRace.ok).toBe(true);
    if (!qRace.ok) throw new Error('expected qRace ok');
    const raceItem = h.coordinator.getQueueControlSnapshot('sess-b').pendingQueue.find((i) => i.clientId === qRace.message.id)!;
    expect(raceItem).toBeTruthy();
    const noticesBeforeRace = h.voidNotices.length;
    await Promise.all([
      h.hub.confirmPeerMessageDelivered({ sessionId: 'sess-b', item: raceItem, mode: 'steer' }),
      h.hub.setTeamLinks({
        teamId: 'team-r3',
        actor: 'lead',
        changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'disconnect' }],
      }),
    ]);
    const raceRow = await readMessageRecord(h.store, {
      teamId: 'team-r3',
      messageId: qRace.message.id,
      callerSessionId: 'sess-a',
      callerRole: 'worker',
    });
    expect(raceRow.message?.deliveryStatus).toBe('accepted');
    expect(h.voidNotices.slice(noticesBeforeRace).some((n) => n.messageId === qRace.message.id)).toBe(false);
  });

  it('1.05-C / 1.08-C / 1.09-C review #4: preserves uncertain peer steer metadata and isolation across restart with flag ON and OFF', async () => {
    let steerErr: Error | null = new Error('Codex turn/steer did not acknowledge within 15000ms');
    let lastSteerUuid: string | undefined;
    const h = createDesktopHubHarness({
      onSteerToAgent: async (_sid, _text, sendOpts) => {
        lastSteerUuid = typeof sendOpts.messageUuid === 'string' ? sendOpts.messageUuid : undefined;
        if (steerErr) throw steerErr;
      },
    });
    const tempDir = h.tempDir;
    const dbPath = h.dbPath;
    let disposed = false;
    activeDisposers.push(async () => {
      if (!disposed) await h.dispose(true);
      else fs.rmSync(tempDir, { recursive: true, force: true });
    });

    seedTeam(h.rawDb, 'team-r4', 'lead-r4', [
      { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
    ]);
    await h.hub.setTeamLinks({
      teamId: 'team-r4',
      actor: 'lead',
      changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
    });

    const origQ = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-b',
      recipientSessionId: 'sess-a',
      requestId: 'r4-orig-q',
      body: 'Question from Bob',
    });
    expect(origQ.ok).toBe(true);
    if (!origQ.ok) throw new Error('expected origQ ok');
    await settleUntil(() => (h.deliveredTurns.get('sess-a')?.length ?? 0) === 1, 'origQ delivered');

    h.setBusy('sess-b', true);
    const liveB = h.liveSessions.get('sess-b')!;
    const directUnc = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'r4-direct-unc',
      delivery: 'steer',
      messageKind: 'reply',
      replyToMessageId: origQ.message.id,
      body: 'Direct uncertain steer reply',
    });
    expect(directUnc.ok).toBe(false);
    const directUncId = !directUnc.ok ? directUnc.record!.id : '';
    const directUuid = lastSteerUuid;
    expect(typeof directUuid).toBe('string');

    const queuedThenSteer = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'r4-queued-unc',
      delivery: 'queue',
      messageKind: 'reply',
      replyToMessageId: origQ.message.id,
      body: 'Queued uncertain steer reply',
    });
    expect(queuedThenSteer.ok).toBe(true);
    if (!queuedThenSteer.ok) throw new Error('expected queuedThenSteer ok');
    await awaitAgentInputQueueSnapshotPersistence('sess-b');
    const qUncRes = await h.coordinator.steerControlInputWithOutcome(
      'sess-b',
      { queuedClientId: queuedThenSteer.message.id },
      { session: liveB, turnGeneration: liveB.turnGeneration },
    );
    expect(qUncRes).toEqual({ kind: 'uncertain', reason: 'STEER_UNCERTAIN', isolated: true });
    const queuedUuid = lastSteerUuid;
    await awaitAgentInputQueueSnapshotPersistence('sess-b');

    const snapBeforeRestart = await loadAgentInputQueueSnapshotState('sess-b');
    const directItem = snapBeforeRestart.items.find((i) => i.clientId === directUncId);
    const queuedItem = snapBeforeRestart.items.find((i) => i.clientId === queuedThenSteer.message.id);
    expect(directItem?.orcaPeerDelivery).toMatchObject({
      peerRole: 'peer',
      steerState: 'uncertain',
      steerMessageUuid: directUuid,
      teamMessageId: directUncId,
      linkEpoch: 1,
      replyToMessageId: origQ.message.id,
      replyToMessageIds: [origQ.message.id],
    });
    expect(queuedItem?.orcaPeerDelivery).toMatchObject({
      peerRole: 'peer',
      steerState: 'uncertain',
      steerMessageUuid: queuedUuid,
      teamMessageId: queuedThenSteer.message.id,
      linkEpoch: 1,
      replyToMessageId: origQ.message.id,
      replyToMessageIds: [origQ.message.id],
    });

    await h.dispose(false);
    disposed = true;

    let hubTxCalledWhenOff = 0;
    const reopenedOff = createDesktopHubHarness({
      dbPath,
      enabled: false,
      onWrapTx: () => {
        hubTxCalledWhenOff += 1;
      },
    });
    await reopenedOff.coordinator.ensureQueueRestored('sess-b');
    expect(hubTxCalledWhenOff).toBe(0);
    expect(reopenedOff.coordinator.hasUncertainPeerSteerItem('sess-b', directUncId)).toBe(true);
    expect(reopenedOff.coordinator.hasUncertainPeerSteerItem('sess-b', queuedThenSteer.message.id)).toBe(true);
    expect(reopenedOff.cancelledSeals).toHaveLength(0);
    expect(reopenedOff.coordinator.isQueuePaused('sess-b')).toBe(false);
    await reopenedOff.dispose(false);

    const reopenedOn = createDesktopHubHarness({ dbPath, enabled: true });
    activeDisposers.push(() => reopenedOn.dispose(false));
    await reopenedOn.coordinator.ensureQueueRestored('sess-b');
    expect(reopenedOn.coordinator.hasUncertainPeerSteerItem('sess-b', directUncId)).toBe(true);
    expect(reopenedOn.coordinator.hasUncertainPeerSteerItem('sess-b', queuedThenSteer.message.id)).toBe(true);
    expect(reopenedOn.cancelledSeals).toHaveLength(0);
    expect(
      await reopenedOn.coordinator.reconcileUncertainPeerSteer('sess-b', {
        clientId: directUncId,
        messageUuid: 'wrong-uuid',
        sessionInstanceId: 'inst-sess-b',
        turnGeneration: 1,
        outcome: 'confirmed',
      }),
    ).toEqual({ applied: false, reason: 'uuid-mismatch' });
    expect(
      await reopenedOn.coordinator.reconcileUncertainPeerSteer('sess-b', {
        clientId: directUncId,
        messageUuid: directUuid,
        sessionInstanceId: 'inst-sess-b',
        turnGeneration: 1,
        outcome: 'confirmed',
      }),
    ).toEqual({ applied: true, clientId: directUncId, status: 'confirmed' });
    const reconciledRow = await readMessageRecord(reopenedOn.store, {
      teamId: 'team-r4',
      messageId: directUncId,
      callerSessionId: 'sess-a',
      callerRole: 'worker',
    });
    expect(reconciledRow.message?.deliveryStatus).toBe('accepted');
    expect(reopenedOn.coordinator.hasUncertainPeerSteerItem('sess-b', queuedThenSteer.message.id)).toBe(true);
    const followUpNormal = await reopenedOn.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'r4-followup-normal',
      body: 'NORMAL_FOLLOWUP_WHILE_ISOLATED',
    });
    expect(followUpNormal.ok).toBe(true);
    await settleUntil(
      () => (reopenedOn.deliveredTurns.get('sess-b') ?? []).some((t) => t.text.includes('NORMAL_FOLLOWUP_WHILE_ISOLATED')),
      'normal follow-up executes while uncertain peer steer stays isolated',
    );
    expect(reopenedOn.coordinator.hasUncertainPeerSteerItem('sess-b', queuedThenSteer.message.id)).toBe(true);
    steerErr = null;

    const batchItemSnap = {
      clientId: 'otm_interrupted_batch_1',
      text: '[From Orca Peer Alice (message_id: otm_interrupted_batch_1)]\nInterrupted batch body',
      persistedContent: 'Interrupted batch body',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      permissionMode: 'default',
      workingDir: '/tmp/orca-pr3',
      chatMessage: { clientId: 'otm_interrupted_batch_1', role: 'user' as const, content: 'Interrupted batch body' },
      createOpts: { agentKind: 'claude-code' as const, model: 'claude-sonnet-4-6', workingDir: '/tmp/orca-pr3', permissionMode: 'default' },
      origin: { kind: 'orca' as const, senderLabel: 'Alice', senderSessionId: 'sess-a', displayText: 'Interrupted batch body' },
      orcaPeerDelivery: { peerRole: 'peer' as const, teamMessageId: 'otm_interrupted_batch_1', linkEpoch: 1 },
      orcaBatchDispatch: 'unconfirmed' as const,
    };
    await saveAgentInputQueueSnapshot('sess-a', [batchItemSnap]);
    await awaitAgentInputQueueSnapshotPersistence('sess-a');
    let offBatchTxCalls = 0;
    const reopenedBatchOff = createDesktopHubHarness({
      dbPath,
      enabled: false,
      onWrapTx: () => {
        offBatchTxCalls += 1;
      },
    });
    await reopenedBatchOff.coordinator.ensureQueueRestored('sess-a');
    expect(offBatchTxCalls).toBe(0);
    expect(reopenedBatchOff.coordinator.hasPendingQueueItem('sess-a', 'otm_interrupted_batch_1')).toBe(true);
    expect(reopenedBatchOff.cancelledSeals).toHaveLength(0);
    await reopenedBatchOff.dispose(false);
  });

  it('3.04-C review #6: does not stamp void_notified_at when notifyVoidedMessages is omitted or fails, and recovers once via flushPendingVoidNotices', async () => {
    const hNoCb = createDesktopHubHarness({ omitVoidNoticeCallback: true });
    const noCbDbPath = hNoCb.dbPath;
    const noCbTempDir = hNoCb.tempDir;
    let noCbDisposed = false;
    activeDisposers.push(async () => {
      if (!noCbDisposed) await hNoCb.dispose(true);
      else fs.rmSync(noCbTempDir, { recursive: true, force: true });
    });

    seedTeam(hNoCb.rawDb, 'team-r6a', 'lead-r6a', [
      { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
    ]);
    await hNoCb.hub.setTeamLinks({
      teamId: 'team-r6a',
      actor: 'lead',
      changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
    });
    hNoCb.setBusy('sess-b', true);
    const mNoCb = await hNoCb.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'r6-nocb',
      body: 'No callback installed',
    });
    expect(mNoCb.ok).toBe(true);
    if (!mNoCb.ok) throw new Error('expected mNoCb ok');
    await hNoCb.hub.setTeamLinks({
      teamId: 'team-r6a',
      actor: 'lead',
      changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'disconnect' }],
    });
    const noCbRow = await readMessageRecord(hNoCb.store, {
      teamId: 'team-r6a',
      messageId: mNoCb.message.id,
      callerSessionId: 'sess-a',
      callerRole: 'worker',
    });
    expect(noCbRow.message?.deliveryStatus).toBe('voided_disconnected');
    expect(noCbRow.message?.voidNotifiedAt).toBeNull();
    await hNoCb.dispose(false);
    noCbDisposed = true;

    let failMarkStampOnce = true;
    const recoveredDelivered: string[] = [];
    const hRecovered = createDesktopHubHarness({
      dbPath: noCbDbPath,
      onWrapTx: (txArgs) => {
        if (failMarkStampOnce && txArgs.action === 'markVoidNotified') {
          failMarkStampOnce = false;
          throw new Error('CRASH_BEFORE_STAMP');
        }
      },
      notifyVoidedMessages: async (notices) => {
        for (const n of notices) recoveredDelivered.push(n.messageId);
      },
    });
    activeDisposers.push(() => hRecovered.dispose(false));
    const crashFlush = await hRecovered.hub.flushPendingVoidNotices({ teamId: 'team-r6a' });
    expect(crashFlush.notifiedMessageIds).toEqual([]);
    const afterCrashRow = await readMessageRecord(hRecovered.store, {
      teamId: 'team-r6a',
      messageId: mNoCb.message.id,
      callerSessionId: 'sess-a',
      callerRole: 'worker',
    });
    expect(afterCrashRow.message?.voidNotifiedAt).toBeNull();

    const firstGoodFlush = await hRecovered.hub.flushPendingVoidNotices({ teamId: 'team-r6a' });
    expect(firstGoodFlush.notifiedMessageIds).toEqual([mNoCb.message.id]);
    const stampedRow = await readMessageRecord(hRecovered.store, {
      teamId: 'team-r6a',
      messageId: mNoCb.message.id,
      callerSessionId: 'sess-a',
      callerRole: 'worker',
    });
    expect(typeof stampedRow.message?.voidNotifiedAt).toBe('number');
    const secondGoodFlush = await hRecovered.hub.flushPendingVoidNotices({ teamId: 'team-r6a' });
    expect(secondGoodFlush.notifiedMessageIds).toEqual([]);
    expect(recoveredDelivered).toEqual([mNoCb.message.id, mNoCb.message.id]);

    const hFailCb = createDesktopHubHarness({
      notifyVoidedMessages: async () => {
        throw new Error('VOID_NOTICE_TAKEOVER_FAILED');
      },
    });
    activeDisposers.push(() => hFailCb.dispose(true));

    seedTeam(hFailCb.rawDb, 'team-r6b', 'lead-r6b', [
      { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
    ]);
    await hFailCb.hub.setTeamLinks({
      teamId: 'team-r6b',
      actor: 'lead',
      changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
    });
    hFailCb.setBusy('sess-b', true);
    const mFailCb = await hFailCb.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'r6-failcb',
      body: 'Callback throws',
    });
    expect(mFailCb.ok).toBe(true);
    if (!mFailCb.ok) throw new Error('expected mFailCb ok');
    await hFailCb.hub.setTeamLinks({
      teamId: 'team-r6b',
      actor: 'lead',
      changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'disconnect' }],
    });
    const failCbRow = await readMessageRecord(hFailCb.store, {
      teamId: 'team-r6b',
      messageId: mFailCb.message.id,
      callerSessionId: 'sess-a',
      callerRole: 'worker',
    });
    expect(failCbRow.message?.deliveryStatus).toBe('voided_disconnected');
    expect(failCbRow.message?.voidNotifiedAt).toBeNull();
  });

  it('3.04-C & 3.09-C review #3b: protects in-flight direct/turn/steer handoffs and reopen-after-confirm-failure across disconnect and archive, while voiding definite failures', async () => {
    const createDeferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };

    for (const omitVoidNoticeCallback of [true, false]) {
      const hDirect = createDesktopHubHarness({ omitVoidNoticeCallback });
      activeDisposers.push(() => hDirect.dispose(true));
      seedTeam(hDirect.rawDb, 'team-3b-dir', 'lead-3b-dir', [
        { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
        { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
      ]);
      await hDirect.hub.setTeamLinks({
        teamId: 'team-3b-dir',
        actor: 'lead',
        changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
      });
      const liveB = hDirect.ensureLiveSession('sess-b');
      const origSend = liveB.send;
      let directReceived = false;
      const directGate = createDeferred();
      liveB.send = async (msg, sendOpts) => {
        await sendOpts?.onAccepted?.();
        const receipt = await origSend(msg);
        directReceived = true;
        await directGate.promise;
        return receipt;
      };
      const pendingDirect = hDirect.hub.sendPeerMessage({
        senderSessionId: 'sess-a',
        recipientSessionId: 'sess-b',
        requestId: 'r3b-direct',
        body: 'DESKTOP_DIRECT_AFTER_RECEIVE',
      });
      let beforeStatus = '';
      let interimStatus = '';
      let directId = '';
      let pendingNotices = -1;
      try {
        await settleUntil(() => directReceived, 'desktop direct fake engine recorded receipt');
        expect(hDirect.deliveredTurns.get('sess-b')).toHaveLength(1);
        expect(hDirect.deliveredTurns.get('sess-b')?.[0]?.text).toContain('DESKTOP_DIRECT_AFTER_RECEIVE');
        const beforeRow = hDirect.rawDb
          .prepare(`SELECT id, delivery_status FROM orca_team_messages WHERE request_id = 'r3b-direct'`)
          .get() as { id: string; delivery_status: string };
        directId = beforeRow.id;
        beforeStatus = beforeRow.delivery_status;
        expect(
          (
            hDirect.rawDb
              .prepare(`SELECT COUNT(*) AS n FROM messages WHERE session_id = ? AND client_id = ?`)
              .get('sess-b', directId) as { n: number }
          ).n,
        ).toBe(1);
        const disc = await hDirect.hub.setTeamLinks({
          teamId: 'team-3b-dir',
          actor: 'user',
          changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'disconnect' }],
        });
        expect(disc.ok).toBe(true);
        interimStatus = (
          hDirect.rawDb
            .prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`)
            .get(directId) as { delivery_status: string }
        ).delivery_status;
        pendingNotices = (await hDirect.store.listPendingVoidNotices({ teamId: 'team-3b-dir' })).length;
      } finally {
        directGate.resolve();
      }
      const directRes = await pendingDirect;
      expect(directRes.ok).toBe(true);
      if (!directRes.ok) throw new Error('expected directRes ok');
      expect(directRes.dispatchMode).toBe('dispatched');
      expect(beforeStatus).toBe('pending');
      expect(interimStatus).toBe('pending');
      expect(pendingNotices).toBe(0);
      expect(hDirect.voidNotices.filter((n) => n.messageId === directId)).toHaveLength(0);
      const finalDirect = await readMessageRecord(hDirect.store, {
        teamId: 'team-3b-dir',
        messageId: directId,
        callerSessionId: 'sess-a',
        callerRole: 'worker',
      });
      expect(finalDirect.message?.deliveryStatus).toBe('accepted');
      expect(finalDirect.message?.voidNotifiedAt).toBeNull();
    }

    for (const channel of ['turn', 'steer'] as const) {
      for (const omitVoidNoticeCallback of [true, false]) {
        let received = false;
        const gate = createDeferred();
        const h = createDesktopHubHarness({
          omitVoidNoticeCallback,
          onAfterFakeReceive: async (ch) => {
            if (ch !== channel) return;
            received = true;
            await gate.promise;
          },
        });
        activeDisposers.push(() => h.dispose(true));
        seedTeam(h.rawDb, 'team-3b-inf', 'lead-3b-inf', [
          { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
          { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
        ]);
        await h.hub.setTeamLinks({
          teamId: 'team-3b-inf',
          actor: 'lead',
          changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
        });
        h.setBusy('sess-b', true);
        const queued = await h.hub.sendPeerMessage({
          senderSessionId: 'sess-a',
          recipientSessionId: 'sess-b',
          requestId: `r3b-${channel}`,
          body: `DESKTOP_${channel.toUpperCase()}_AFTER_RECEIVE`,
        });
        expect(queued.ok).toBe(true);
        if (!queued.ok) throw new Error('expected queued ok');
        expect(queued.dispatchMode).toBe('queued');
        await awaitAgentInputQueueSnapshotPersistence('sess-b');
        const id = queued.message.id;
        const liveB = h.liveSessions.get('sess-b')!;
        const actionPromise =
          channel === 'steer'
            ? h.coordinator.steerControlInputWithOutcome(
                'sess-b',
                { queuedClientId: id },
                { session: liveB, turnGeneration: liveB.turnGeneration },
              )
            : Promise.resolve().then(() => {
                h.setBusy('sess-b', false);
              });
        let interimStatus = '';
        let pendingDuringFlight = -1;
        try {
          await settleUntil(() => received, `desktop ${channel} fake engine recorded receipt`);
          if (channel === 'turn') {
            expect((h.deliveredTurns.get('sess-b') ?? []).some((t) => t.text.includes('DESKTOP_TURN_AFTER_RECEIVE'))).toBe(true);
          } else {
            expect((h.steeredTurns.get('sess-b') ?? []).some((t) => t.text.includes('DESKTOP_STEER_AFTER_RECEIVE'))).toBe(true);
          }
          const disc = await h.hub.setTeamLinks({
            teamId: 'team-3b-inf',
            actor: 'user',
            changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'disconnect' }],
          });
          expect(disc.ok).toBe(true);
          interimStatus = (
            h.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(id) as { delivery_status: string }
          ).delivery_status;
          pendingDuringFlight = (await h.store.listPendingVoidNotices({ teamId: 'team-3b-inf' })).filter((r) => r.id === id).length;
        } finally {
          gate.resolve();
        }
        await actionPromise;
        await settleUntil(
          () =>
            (
              h.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(id) as {
                delivery_status: string;
              }
            ).delivery_status === 'accepted',
          `desktop ${channel} confirmed accepted`,
        );
        expect(interimStatus).toBe('queued');
        expect(pendingDuringFlight).toBe(0);
        expect(h.voidNotices.filter((n) => n.messageId === id)).toHaveLength(0);
        expect((await h.store.listPendingVoidNotices({ teamId: 'team-3b-inf' })).filter((r) => r.id === id)).toHaveLength(0);
      }
    }

    for (const channel of ['turn', 'steer'] as const) {
      let entered = false;
      const gate = createDeferred();
      const hFail = createDesktopHubHarness({
        onSendToAgent:
          channel === 'turn'
            ? async () => {
                entered = true;
                await gate.promise;
                throw new Error('ENGINE_LAUNCH_FAILED');
              }
            : undefined,
        onSteerToAgent:
          channel === 'steer'
            ? async () => {
                entered = true;
                await gate.promise;
                throw Object.assign(new Error('[STEER_REJECTED] engine rejected steer'), { code: 'STEER_REJECTED' });
              }
            : undefined,
      });
      activeDisposers.push(() => hFail.dispose(true));
      seedTeam(hFail.rawDb, 'team-3b-fail', 'lead-3b-fail', [
        { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
        { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
      ]);
      await hFail.hub.setTeamLinks({
        teamId: 'team-3b-fail',
        actor: 'lead',
        changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
      });
      hFail.setBusy('sess-b', true);
      const qFail = await hFail.hub.sendPeerMessage({
        senderSessionId: 'sess-a',
        recipientSessionId: 'sess-b',
        requestId: `r3b-fail-${channel}`,
        body: `DESKTOP_DEFINITE_FAIL_${channel.toUpperCase()}`,
      });
      expect(qFail.ok).toBe(true);
      if (!qFail.ok) throw new Error('expected qFail ok');
      await awaitAgentInputQueueSnapshotPersistence('sess-b');
      const id = qFail.message.id;
      const liveB = hFail.liveSessions.get('sess-b')!;
      const pending =
        channel === 'steer'
          ? hFail.coordinator.steerControlInputWithOutcome(
              'sess-b',
              { queuedClientId: id },
              { session: liveB, turnGeneration: liveB.turnGeneration },
            )
          : Promise.resolve().then(() => {
              hFail.setBusy('sess-b', false);
            });
      let interimStatus = '';
      try {
        await settleUntil(() => entered, `desktop fail ${channel} entered`);
        await hFail.hub.setTeamLinks({
          teamId: 'team-3b-fail',
          actor: 'user',
          changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'disconnect' }],
        });
        interimStatus = (
          hFail.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(id) as { delivery_status: string }
        ).delivery_status;
      } finally {
        gate.resolve();
      }
      await pending;
      await settleUntil(
        () => {
          const row = hFail.rawDb
            .prepare(`SELECT delivery_status, void_notified_at FROM orca_team_messages WHERE id = ?`)
            .get(id) as { delivery_status: string; void_notified_at: number | null };
          return row.delivery_status === 'voided_disconnected' && row.void_notified_at !== null;
        },
        `desktop fail ${channel} settled voided_disconnected and notified`,
      );
      expect(interimStatus).toBe('queued');
      expect(hFail.voidNotices.filter((n) => n.messageId === id)).toHaveLength(1);
      expect(hFail.coordinator.hasPendingQueueItem('sess-b', id)).toBe(false);
    }

    let activeLinkFailOnce = true;
    const hRetry = createDesktopHubHarness({
      onSendToAgent: async () => {
        if (activeLinkFailOnce) {
          activeLinkFailOnce = false;
          throw new Error('TEMPORARY_LAUNCH_FAILURE');
        }
      },
    });
    activeDisposers.push(() => hRetry.dispose(true));
    seedTeam(hRetry.rawDb, 'team-3b-retry', 'lead-3b-retry', [
      { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
    ]);
    await hRetry.hub.setTeamLinks({
      teamId: 'team-3b-retry',
      actor: 'lead',
      changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
    });
    hRetry.setBusy('sess-b', true);
    const qRetry = await hRetry.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'r3b-active-retry',
      body: 'DESKTOP_ACTIVE_LINK_RETRYABLE',
    });
    expect(qRetry.ok).toBe(true);
    if (!qRetry.ok) throw new Error('expected qRetry ok');
    await awaitAgentInputQueueSnapshotPersistence('sess-b');
    hRetry.setBusy('sess-b', false);
    await settleUntil(() => !activeLinkFailOnce && hRetry.coordinator.getProjection('sess-b').error !== null, 'active link launch failure recorded');
    const retryRow = await readMessageRecord(hRetry.store, {
      teamId: 'team-3b-retry',
      messageId: qRetry.message.id,
      callerSessionId: 'sess-a',
      callerRole: 'worker',
    });
    expect(retryRow.message?.deliveryStatus).toBe('queued');
    expect(hRetry.coordinator.hasPendingQueueItem('sess-b', qRetry.message.id)).toBe(true);
    expect(hRetry.voidNotices).toHaveLength(0);

    for (const omitVoidNoticeCallback of [true, false]) {
      let confirmFailed = 0;
      const hReopen = createDesktopHubHarness({
        omitVoidNoticeCallback,
        onWrapTx: (txArgs) => {
          if (txArgs.action === 'finalizeDelivery' && txArgs.nextStatus === 'accepted') {
            confirmFailed += 1;
            throw new Error('CONFIRM_BUSY');
          }
        },
      });
      const reopenTempDir = hReopen.tempDir;
      const reopenDbPath = hReopen.dbPath;
      let reopenDisposed = false;
      activeDisposers.push(async () => {
        if (!reopenDisposed) await hReopen.dispose(true);
        else fs.rmSync(reopenTempDir, { recursive: true, force: true });
      });
      seedTeam(hReopen.rawDb, 'team-3b-reopen', 'lead-3b-reopen', [
        { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
        { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
        { workerId: 'w-c', sessionId: 'sess-c', label: 'Carol' },
      ]);
      await hReopen.hub.setTeamLinks({
        teamId: 'team-3b-reopen',
        actor: 'lead',
        changes: [
          { memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' },
          { memberASessionId: 'sess-a', memberBSessionId: 'sess-c', action: 'connect' },
        ],
      });
      hReopen.setBusy('sess-b', true);
      hReopen.setBusy('sess-c', true);
      const mDisc = await hReopen.hub.sendPeerMessage({
        senderSessionId: 'sess-a',
        recipientSessionId: 'sess-b',
        requestId: 'r3b-reopen-disc',
        body: 'DESKTOP_REOPEN_DISC',
      });
      const mArch = await hReopen.hub.sendPeerMessage({
        senderSessionId: 'sess-a',
        recipientSessionId: 'sess-c',
        requestId: 'r3b-reopen-arch',
        body: 'DESKTOP_REOPEN_ARCH',
      });
      expect(mDisc.ok && mArch.ok).toBe(true);
      if (!mDisc.ok || !mArch.ok) throw new Error('expected mDisc & mArch ok');
      await awaitAgentInputQueueSnapshotPersistence('sess-b');
      await awaitAgentInputQueueSnapshotPersistence('sess-c');
      hReopen.setBusy('sess-b', false);
      hReopen.setBusy('sess-c', false);
      await settleUntil(() => confirmFailed >= 2, 'desktop confirm failures observed');
      await awaitAgentInputQueueSnapshotPersistence('sess-b');
      await awaitAgentInputQueueSnapshotPersistence('sess-c');
      await hReopen.dispose(false);
      reopenDisposed = true;

      const hAfterReopen = createDesktopHubHarness({ dbPath: reopenDbPath, omitVoidNoticeCallback });
      activeDisposers.push(() => hAfterReopen.dispose(false));
      await hAfterReopen.hub.setTeamLinks({
        teamId: 'team-3b-reopen',
        actor: 'user',
        changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'disconnect' }],
      });
      await hAfterReopen.hub.handleWorkerArchivedOrRemoved({
        teamId: 'team-3b-reopen',
        workerSessionId: 'sess-c',
      });
      const rowDisc = await readMessageRecord(hAfterReopen.store, {
        teamId: 'team-3b-reopen',
        messageId: mDisc.message.id,
        callerSessionId: 'sess-a',
        callerRole: 'worker',
      });
      const rowArch = await readMessageRecord(hAfterReopen.store, {
        teamId: 'team-3b-reopen',
        messageId: mArch.message.id,
        callerSessionId: 'sess-a',
        callerRole: 'worker',
      });
      expect(rowDisc.message?.deliveryStatus).toBe('uncertain');
      expect(rowArch.message?.deliveryStatus).toBe('uncertain');
      expect(rowDisc.message?.voidNotifiedAt).toBeNull();
      expect(rowArch.message?.voidNotifiedAt).toBeNull();
      expect(hAfterReopen.voidNotices).toHaveLength(0);
      expect(await hAfterReopen.store.listPendingVoidNotices({ teamId: 'team-3b-reopen' })).toHaveLength(0);
    }

    let archReceived = false;
    const archGate = createDeferred();
    const hPrepArch = createDesktopHubHarness({
      omitVoidNoticeCallback: true,
      onAfterFakeReceive: async (ch, sid) => {
        if (ch === 'turn' && sid === 'sess-d') {
          archReceived = true;
          await archGate.promise;
        }
      },
    });
    activeDisposers.push(() => hPrepArch.dispose(true));
    seedTeam(hPrepArch.rawDb, 'team-3b-arch', 'lead-3b-arch', [
      { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
      { workerId: 'w-c', sessionId: 'sess-c', label: 'Carol' },
      { workerId: 'w-d', sessionId: 'sess-d', label: 'Dave' },
    ]);
    await hPrepArch.hub.setTeamLinks({
      teamId: 'team-3b-arch',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' },
        { memberASessionId: 'sess-a', memberBSessionId: 'sess-c', action: 'connect' },
        { memberASessionId: 'sess-a', memberBSessionId: 'sess-d', action: 'connect' },
      ],
    });
    hPrepArch.setBusy('sess-b', true);
    hPrepArch.setBusy('sess-c', true);
    hPrepArch.setBusy('sess-d', true);
    const mPrep = await hPrepArch.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'r3b-prep-row',
      body: 'DESKTOP_PREPARING_USER_ROW',
    });
    const mSenderArch = await hPrepArch.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-c',
      requestId: 'r3b-sender-arch',
      body: 'DESKTOP_SENDER_ARCHIVED_VOID',
    });
    const mInFlightArch = await hPrepArch.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-d',
      requestId: 'r3b-inflight-arch',
      body: 'DESKTOP_INFLIGHT_ARCHIVE_PROTECTED',
    });
    expect(mPrep.ok && mSenderArch.ok && mInFlightArch.ok).toBe(true);
    if (!mPrep.ok || !mSenderArch.ok || !mInFlightArch.ok) throw new Error('expected messages ok');
    await awaitAgentInputQueueSnapshotPersistence('sess-b');
    await awaitAgentInputQueueSnapshotPersistence('sess-c');
    await awaitAgentInputQueueSnapshotPersistence('sess-d');

    hPrepArch.rawDb
      .prepare(`INSERT OR IGNORE INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, 'user', ?, ?)`)
      .run(randomUUID(), mPrep.message.id, 'sess-b', 'DESKTOP_PREPARING_USER_ROW', Date.now());
    await hPrepArch.hub.setTeamLinks({
      teamId: 'team-3b-arch',
      actor: 'user',
      changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'disconnect' }],
    });
    const prepRow = await readMessageRecord(hPrepArch.store, {
      teamId: 'team-3b-arch',
      messageId: mPrep.message.id,
      callerSessionId: 'sess-a',
      callerRole: 'worker',
    });
    expect(prepRow.message?.deliveryStatus).toBe('uncertain');
    expect((await hPrepArch.store.listPendingVoidNotices({ teamId: 'team-3b-arch' })).filter((r) => r.id === mPrep.message.id)).toHaveLength(0);

    hPrepArch.setBusy('sess-d', false);
    let archInterim = '';
    try {
      await settleUntil(() => archReceived, 'desktop archive in-flight turn received');
      await hPrepArch.hub.handleWorkerArchivedOrRemoved({
        teamId: 'team-3b-arch',
        workerSessionId: 'sess-d',
      });
      archInterim = (
        hPrepArch.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(mInFlightArch.message.id) as {
          delivery_status: string;
        }
      ).delivery_status;
    } finally {
      archGate.resolve();
    }
    await settleUntil(
      () =>
        (
          hPrepArch.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(mInFlightArch.message.id) as {
            delivery_status: string;
          }
        ).delivery_status === 'accepted',
      'desktop archive in-flight turn confirmed accepted',
    );
    expect(archInterim).toBe('queued');
    expect((await hPrepArch.store.listPendingVoidNotices({ teamId: 'team-3b-arch' })).filter((r) => r.id === mInFlightArch.message.id)).toHaveLength(0);

    await hPrepArch.hub.handleWorkerArchivedOrRemoved({
      teamId: 'team-3b-arch',
      workerSessionId: 'sess-a',
    });
    const senderArchRow = await readMessageRecord(hPrepArch.store, {
      teamId: 'team-3b-arch',
      messageId: mSenderArch.message.id,
      callerSessionId: 'sess-a',
      callerRole: 'worker',
    });
    expect(senderArchRow.message?.deliveryStatus).toBe('voided_disconnected');
    expect((await hPrepArch.store.listPendingVoidNotices({ teamId: 'team-3b-arch' })).filter((r) => r.id === mSenderArch.message.id)).toHaveLength(1);
  });

  it('3.04-C & 3.09-C review #3c: blocks revoked preparing items before send and returns non-success on first-send uncertain and voided/cancelled retries', async () => {
    const createDeferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };

    for (const action of ['disconnect', 'archive', 'reconnect', 'control'] as const) {
      let activated = false;
      let validated = false;
      let lookupEntered = false;
      const lookupGate = createDeferred();
      const h = createDesktopHubHarness({
        useDurableEnqueue: true,
        onAfterTx: (txArgs) => {
          if (txArgs.action === 'claimForDequeue') validated = true;
        },
        onGetSdkSessionId: async () => {
          if (activated && validated && !lookupEntered) {
            lookupEntered = true;
            await lookupGate.promise;
          }
        },
      });
      activeDisposers.push(() => h.dispose(true));
      seedTeam(h.rawDb, 'team-3c-prep', 'lead-3c-prep', [
        { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
        { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
      ]);
      await h.hub.setTeamLinks({
        teamId: 'team-3c-prep',
        actor: 'lead',
        changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
      });
      h.setBusy('sess-b', true);
      const sent = await h.hub.sendPeerMessage({
        senderSessionId: 'sess-a',
        recipientSessionId: 'sess-b',
        requestId: `r3c-prep-${action}`,
        body: `DESKTOP_PREP_${action.toUpperCase()}`,
      });
      expect(sent.ok).toBe(true);
      if (!sent.ok) throw new Error('expected sent ok');
      expect(sent.dispatchMode).toBe('queued');
      await h.coordinator.awaitLatestSnapshotPersistence('sess-b');
      await awaitAgentInputQueueSnapshotPersistence('sess-b');
      try {
        activated = true;
        h.setBusy('sess-b', false);
        await settleUntil(() => lookupEntered, `desktop prep ${action} reached getSdkSessionId`);
        expect(h.deliveredTurns.get('sess-b') ?? []).toHaveLength(0);
        if (action === 'archive') {
          await h.hub.handleWorkerArchivedOrRemoved({ teamId: 'team-3c-prep', workerSessionId: 'sess-a' });
        } else if (action !== 'control') {
          const disc = await h.hub.setTeamLinks({
            teamId: 'team-3c-prep',
            actor: 'user',
            changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'disconnect' }],
          });
          expect(disc.ok).toBe(true);
        }
        if (action === 'reconnect') {
          const reconn = await h.hub.setTeamLinks({
            teamId: 'team-3c-prep',
            actor: 'user',
            changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
          });
          expect(reconn.ok).toBe(true);
        }
      } finally {
        lookupGate.resolve();
      }
      if (action === 'control') {
        await settleUntil(
          () =>
            (
              h.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(sent.message.id) as {
                delivery_status: string;
              }
            ).delivery_status === 'accepted',
          'desktop prep control accepted',
        );
      } else {
        await settleUntil(
          () =>
            !h.coordinator.getProjection('sess-b').turnInProgress
            && !h.coordinator.hasPendingQueueItem('sess-b', sent.message.id)
            && !h.coordinator.getInFlightPeerDeliveryClientIds('sess-b').includes(sent.message.id),
          `desktop prep ${action} settled discarded`,
        );
      }
      await h.coordinator.awaitLatestSnapshotPersistence('sess-b');
      await awaitAgentInputQueueSnapshotPersistence('sess-b');
      const finalRow = await readMessageRecord(h.store, {
        teamId: 'team-3c-prep',
        messageId: sent.message.id,
        callerSessionId: 'sess-a',
        callerRole: 'worker',
      });
      expect(h.deliveredTurns.get('sess-b') ?? []).toHaveLength(action === 'control' ? 1 : 0);
      expect(finalRow.message?.deliveryStatus).toBe(action === 'control' ? 'accepted' : 'voided_disconnected');
      expect(h.voidNotices.filter((n) => n.messageId === sent.message.id)).toHaveLength(action === 'control' ? 0 : 1);
    }

    let batchActivated = false;
    let batchValidated = false;
    let batchLookupEntered = false;
    const batchLookupGate = createDeferred();
    const hBatchPrep = createDesktopHubHarness({
      useDurableEnqueue: true,
      onAfterTx: (txArgs) => {
        if (txArgs.action === 'claimForDequeue') batchValidated = true;
      },
      onGetSdkSessionId: async () => {
        if (batchActivated && batchValidated && !batchLookupEntered) {
          batchLookupEntered = true;
          await batchLookupGate.promise;
        }
      },
    });
    activeDisposers.push(() => hBatchPrep.dispose(true));
    seedTeam(hBatchPrep.rawDb, 'team-3c-batch', 'lead-3c-batch', [
      { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
      { workerId: 'w-c', sessionId: 'sess-c', label: 'Carol' },
    ]);
    await hBatchPrep.hub.setTeamLinks({
      teamId: 'team-3c-batch',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' },
        { memberASessionId: 'sess-c', memberBSessionId: 'sess-b', action: 'connect' },
      ],
    });
    hBatchPrep.setBusy('sess-b', true);
    const b1 = await hBatchPrep.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'r3c-b1',
      body: 'BATCH_VOID_ONE',
    });
    const b2 = await hBatchPrep.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'r3c-b2',
      body: 'BATCH_VOID_TWO',
    });
    const unrelated = await hBatchPrep.hub.sendPeerMessage({
      senderSessionId: 'sess-c',
      recipientSessionId: 'sess-b',
      requestId: 'r3c-c-valid',
      body: 'UNRELATED_CAROL_VALID',
    });
    expect(b1.ok && b2.ok && unrelated.ok).toBe(true);
    if (!b1.ok || !b2.ok || !unrelated.ok) throw new Error('expected batch msgs ok');
    await hBatchPrep.coordinator.awaitLatestSnapshotPersistence('sess-b');
    await awaitAgentInputQueueSnapshotPersistence('sess-b');
    try {
      batchActivated = true;
      hBatchPrep.setBusy('sess-b', false);
      await settleUntil(() => batchLookupEntered, 'batch prep reached getSdkSessionId');
      await hBatchPrep.hub.setTeamLinks({
        teamId: 'team-3c-batch',
        actor: 'user',
        changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'disconnect' }],
      });
    } finally {
      batchLookupGate.resolve();
    }
    await settleUntil(
      () =>
        (
          hBatchPrep.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(unrelated.message.id) as {
            delivery_status: string;
          }
        ).delivery_status === 'accepted',
      'unrelated Carol message delivered after Alice batch discarded',
    );
    const batchDelivered = hBatchPrep.deliveredTurns.get('sess-b') ?? [];
    expect(batchDelivered).toHaveLength(1);
    expect(batchDelivered[0]?.text).toContain('UNRELATED_CAROL_VALID');
    expect(batchDelivered[0]?.text).not.toContain('BATCH_VOID_ONE');
    expect(batchDelivered[0]?.text).not.toContain('BATCH_VOID_TWO');
    const b1Row = await readMessageRecord(hBatchPrep.store, { teamId: 'team-3c-batch', messageId: b1.message.id, callerSessionId: 'sess-a', callerRole: 'worker' });
    const b2Row = await readMessageRecord(hBatchPrep.store, { teamId: 'team-3c-batch', messageId: b2.message.id, callerSessionId: 'sess-a', callerRole: 'worker' });
    expect(b1Row.message?.deliveryStatus).toBe('voided_disconnected');
    expect(b2Row.message?.deliveryStatus).toBe('voided_disconnected');
    expect(hBatchPrep.voidNotices.map((n) => n.messageId).sort()).toEqual([b1.message.id, b2.message.id].sort());

    const hRetry = createDesktopHubHarness({});
    activeDisposers.push(() => hRetry.dispose(true));
    seedTeam(hRetry.rawDb, 'team-3c-retry', 'lead-3c-retry', [
      { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
    ]);
    await hRetry.hub.setTeamLinks({
      teamId: 'team-3c-retry',
      actor: 'user',
      changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
    });
    hRetry.setBusy('sess-b', true);
    const rVoid = await hRetry.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'r3c-void-req',
      body: 'VOID_THEN_RETRY',
    });
    const rM1 = await hRetry.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'r3c-m1',
      body: 'MERGE_VOID_1',
    });
    const rM2 = await hRetry.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'r3c-m2',
      body: 'MERGE_VOID_2',
    });
    expect(rVoid.ok && rM1.ok && rM2.ok).toBe(true);
    if (!rVoid.ok || !rM1.ok || !rM2.ok) throw new Error('expected retry seeds ok');
    const mergedVoid = await hRetry.hub.mergePeerQueuedMessages({
      callerSessionId: 'sess-a',
      targetSessionId: 'sess-b',
      messageIds: [rM1.message.id, rM2.message.id],
      mergedBody: 'MERGE_VOID_COMBINED',
    });
    expect(mergedVoid.ok).toBe(true);
    await awaitAgentInputQueueSnapshotPersistence('sess-b');
    await hRetry.hub.setTeamLinks({
      teamId: 'team-3c-retry',
      actor: 'user',
      changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'disconnect' }],
    });
    await hRetry.hub.setTeamLinks({
      teamId: 'team-3c-retry',
      actor: 'user',
      changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
    });
    const retryVoidRes = await hRetry.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'r3c-void-req',
      body: 'VOID_THEN_RETRY',
    });
    expect(retryVoidRes.ok).toBe(false);
    if (!retryVoidRes.ok) {
      expect(retryVoidRes.deduplicated).toBe(true);
      expect(retryVoidRes.errorCode).toBe('LINK_DISCONNECTED');
      expect(retryVoidRes.effectiveMessage?.deliveryStatus).toBe('voided_disconnected');
    }
    const retryMergedVoidRes = await hRetry.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'r3c-m2',
      body: 'MERGE_VOID_2',
    });
    expect(retryMergedVoidRes.ok).toBe(false);
    if (!retryMergedVoidRes.ok) {
      expect(retryMergedVoidRes.deduplicated).toBe(true);
      expect(retryMergedVoidRes.errorCode).toBe('LINK_DISCONNECTED');
      expect(retryMergedVoidRes.effectiveMessage?.id).toBe(rM1.message.id);
      expect(retryMergedVoidRes.effectiveMessage?.deliveryStatus).toBe('voided_disconnected');
    }

    const rCan1 = await hRetry.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'r3c-can-1',
      body: 'CANCEL_1',
    });
    const rCan2 = await hRetry.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'r3c-can-2',
      body: 'CANCEL_2',
    });
    expect(rCan1.ok && rCan2.ok).toBe(true);
    if (!rCan1.ok || !rCan2.ok) throw new Error('expected rCan1 & rCan2 ok');
    await hRetry.hub.mergePeerQueuedMessages({
      callerSessionId: 'sess-a',
      targetSessionId: 'sess-b',
      messageIds: [rCan1.message.id, rCan2.message.id],
      mergedBody: 'CANCEL_COMBINED',
    });
    const cancelRes = await hRetry.hub.cancelPeerQueuedMessage({
      callerSessionId: 'sess-a',
      targetSessionId: 'sess-b',
      messageId: rCan1.message.id,
    });
    expect(cancelRes.ok).toBe(true);
    const retryCancelledSurvivor = await hRetry.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'r3c-can-1',
      body: 'CANCEL_1',
    });
    const retryCancelledAbsorbed = await hRetry.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'r3c-can-2',
      body: 'CANCEL_2',
    });
    expect(retryCancelledSurvivor.ok).toBe(false);
    expect(retryCancelledAbsorbed.ok).toBe(false);
    if (!retryCancelledSurvivor.ok && !retryCancelledAbsorbed.ok) {
      expect(retryCancelledSurvivor.errorCode).toBe('CANCELLED');
      expect(retryCancelledSurvivor.effectiveMessage?.deliveryStatus).toBe('cancelled');
      expect(retryCancelledAbsorbed.errorCode).toBe('CANCELLED');
      expect(retryCancelledAbsorbed.effectiveMessage?.id).toBe(rCan1.message.id);
      expect(retryCancelledAbsorbed.effectiveMessage?.deliveryStatus).toBe('cancelled');
    }
    expect(hRetry.deliveredTurns.get('sess-b') ?? []).toHaveLength(0);

    let firstSendUncertainDisconnected = false;
    let hFirstUncRef: ReturnType<typeof createDesktopHubHarness> | null = null;
    const hFirstUnc = createDesktopHubHarness({
      onWrapTx: async (txArgs) => {
        if (
          txArgs.action === 'finalizeDelivery'
          && txArgs.nextStatus === 'queued'
          && !firstSendUncertainDisconnected
          && hFirstUncRef
        ) {
          firstSendUncertainDisconnected = true;
          hFirstUncRef.rawDb
            .prepare(
              `UPDATE orca_team_messages
               SET delivery_status = 'uncertain', error_code = 'DELIVERY_UNKNOWN',
                   error_message = 'Delivery state unknown during concurrent disconnect', updated_at = ?
               WHERE id = ?`,
            )
            .run(Date.now(), txArgs.id);
        }
      },
    });
    hFirstUncRef = hFirstUnc;
    activeDisposers.push(() => hFirstUnc.dispose(true));
    seedTeam(hFirstUnc.rawDb, 'team-3c-unc', 'lead-3c-unc', [
      { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
    ]);
    await hFirstUnc.hub.setTeamLinks({
      teamId: 'team-3c-unc',
      actor: 'user',
      changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
    });
    hFirstUnc.setBusy('sess-b', true);
    const firstUncRes = await hFirstUnc.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'r3c-first-uncertain',
      body: 'FIRST_SEND_BECAME_UNCERTAIN',
    });
    expect(firstUncRes.ok).toBe(false);
    if (!firstUncRes.ok) {
      expect(firstUncRes.deduplicated).toBe(false);
      expect(firstUncRes.errorCode).toBe('DELIVERY_UNKNOWN');
      expect(firstUncRes.effectiveMessage?.deliveryStatus).toBe('uncertain');
      expect(firstUncRes.existingMessage?.id).toBe(firstUncRes.effectiveMessage?.id);
    }
    const retryUncRes = await hFirstUnc.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'r3c-first-uncertain',
      body: 'FIRST_SEND_BECAME_UNCERTAIN',
    });
    expect(retryUncRes.ok).toBe(false);
    if (!retryUncRes.ok) {
      expect(retryUncRes.deduplicated).toBe(true);
      expect(retryUncRes.errorCode).toBe('DELIVERY_UNKNOWN');
      expect(retryUncRes.effectiveMessage?.deliveryStatus).toBe('uncertain');
    }
  });

  it('stale archive authority leaves queued peer messages intact while valid archive forwards assertCurrent and voids pending messages', async () => {
    const h = createDesktopHubHarness();
    activeDisposers.push(() => h.dispose(true));
    const compactions: Array<{ sessionId: string; assertCurrent?: () => void }> = [];
    bindOrcaTeamStoreOutput({
      broadcastSessionPatch: () => {},
      compactSessionToolResults: async (input) => {
        compactions.push(input);
      },
    });
    activeDisposers.push(async () => {
      bindOrcaTeamStoreOutput({
        broadcastSessionPatch: () => {},
        compactSessionToolResults: async () => {},
      });
    });

    seedTeam(h.rawDb, 'team-arch-guard', 'lead-arch-guard', [
      { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
    ]);
    await h.hub.setTeamLinks({
      teamId: 'team-arch-guard',
      actor: 'user',
      changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
    });
    h.setBusy('sess-b', true);
    const queued = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'arch-guard-q1',
      body: 'QUEUED_BEFORE_STALE_ARCHIVE',
    });
    expect(queued.ok).toBe(true);
    if (!queued.ok) return;

    const runArchiveWrapper = async (
      sessionId: string,
      beforeMutation?: () => Promise<void>,
      assertCurrent?: () => void,
    ) => {
      assertCurrent?.();
      await archiveSingleWorkerSession(sessionId, beforeMutation, assertCurrent);
      await beforeMutation?.();
      assertCurrent?.();
      await h.hub.handleWorkerArchivedOrRemoved({ workerSessionId: sessionId });
    };

    const expiredAuthority = () => {
      throw new Error('expired archive authority');
    };
    await expect(
      runArchiveWrapper('sess-b', async () => {}, expiredAuthority),
    ).rejects.toThrow('expired archive authority');
    await expect(
      runArchiveWrapper(
        'sess-b',
        async () => {
          throw new Error('beforeMutation rejected');
        },
        () => {},
      ),
    ).rejects.toThrow('beforeMutation rejected');

    const afterStale = await h.store.getMessageById({
      teamId: 'team-arch-guard',
      messageId: queued.message.id,
      callerSessionId: 'sess-a',
      callerRole: 'worker',
    });
    expect(afterStale.ok).toBe(true);
    if (!afterStale.ok) throw new Error(afterStale.message);
    expect(afterStale.message?.deliveryStatus).toBe('queued');
    expect(h.coordinator.hasPendingQueueItem('sess-b', queued.message.id)).toBe(true);
    expect(compactions.length).toBe(0);

    const liveAuthority = () => {};
    await runArchiveWrapper('sess-b', async () => {
      liveAuthority();
    }, liveAuthority);
    expect(compactions.at(-1)?.sessionId).toBe('sess-b');
    expect(compactions.at(-1)?.assertCurrent).toBe(liveAuthority);
    const afterValid = await h.store.getMessageById({
      teamId: 'team-arch-guard',
      messageId: queued.message.id,
      callerSessionId: 'sess-a',
      callerRole: 'worker',
    });
    expect(afterValid.ok).toBe(true);
    if (!afterValid.ok) throw new Error(afterValid.message);
    expect(afterValid.message?.deliveryStatus).toBe('voided_disconnected');
    expect(h.coordinator.hasPendingQueueItem('sess-b', queued.message.id)).toBe(false);
  });

  it('preserves archived and deleted membership state in createDbOrcaTeamResolvers so archived workers cannot be reconnected or send', async () => {
    const h = createDesktopHubHarness();
    activeDisposers.push(() => h.dispose(true));

    seedTeam(h.rawDb, 'team-arch-res', 'lead-arch-res', [
      { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
      { workerId: 'w-c', sessionId: 'sess-c', label: 'Carol' },
    ]);

    const connected = await h.hub.setTeamLinks({
      teamId: 'team-arch-res',
      actor: 'lead',
      changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
    });
    expect(connected.ok).toBe(true);

    await archiveSingleWorkerSession('sess-b');
    await h.hub.handleWorkerArchivedOrRemoved({ workerSessionId: 'sess-b' });

    const resolvers = createDbOrcaTeamResolvers();
    const bobCtx = await resolvers.resolveTeamContext('sess-b');
    expect(bobCtx?.role).toBe('worker');
    expect(bobCtx?.workerStatus).toBe('archived');
    expect(bobCtx?.archived).toBe(true);

    const roster = await resolvers.resolveTeamById('team-arch-res');
    const bobRoster = roster?.workers.find((w) => w.sessionId === 'sess-b');
    expect(bobRoster?.status).toBe('archived');
    expect(bobRoster?.archived).toBe(true);

    const reconnectAttempt = await h.hub.setTeamLinks({
      teamId: 'team-arch-res',
      actor: 'lead',
      changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
    });
    expect(reconnectAttempt.ok).toBe(false);
    if (!reconnectAttempt.ok) {
      expect(reconnectAttempt.errorCode).toBe('INVALID_MEMBER');
    }

    const sendFromArchived = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-b',
      recipientSessionId: 'sess-a',
      requestId: 'arch-send-from-b',
      body: 'SHOULD_NOT_SEND_FROM_ARCHIVED',
    });
    expect(sendFromArchived.ok).toBe(false);
    if (!sendFromArchived.ok) {
      expect(sendFromArchived.errorCode).toBe('MEMBER_INACTIVE');
    }

    const sendToArchived = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'arch-send-to-b',
      body: 'SHOULD_NOT_SEND_TO_ARCHIVED',
    });
    expect(sendToArchived.ok).toBe(false);
    if (!sendToArchived.ok) {
      expect(sendToArchived.errorCode).toBe('MEMBER_INACTIVE');
    }

    h.rawDb.prepare(`UPDATE sessions SET status = 'deleted' WHERE id = ?`).run('sess-c');
    const carolCtx = await resolvers.resolveTeamContext('sess-c');
    expect(carolCtx?.workerStatus).toBe('deleted');
    expect(carolCtx?.archived).toBe(true);
    const connectDeleted = await h.hub.setTeamLinks({
      teamId: 'team-arch-res',
      actor: 'lead',
      changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-c', action: 'connect' }],
    });
    expect(connectDeleted.ok).toBe(false);
    if (!connectDeleted.ok) {
      expect(connectDeleted.errorCode).toBe('INVALID_MEMBER');
    }
    const sendFromDeleted = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-c',
      recipientSessionId: 'sess-a',
      requestId: 'del-send-from-c',
      body: 'SHOULD_NOT_SEND_FROM_DELETED',
    });
    expect(sendFromDeleted.ok).toBe(false);
    if (!sendFromDeleted.ok) {
      expect(sendFromDeleted.errorCode).toBe('MEMBER_INACTIVE');
    }
  });

  it('recovers pending reservations on duplicate sendPeerMessage across crash, queue, steer, plain user row, tombstone, epoch change, and concurrent retry', async () => {
    const h1 = createDesktopHubHarness();
    const sharedDir = h1.tempDir;
    const sharedDbPath = h1.dbPath;
    let h1Disposed = false;
    activeDisposers.push(async () => {
      if (!h1Disposed) await h1.dispose(true);
      else fs.rmSync(sharedDir, { recursive: true, force: true });
    });

    seedTeam(h1.rawDb, 'team-pend-rec', 'lead-pend-rec', [
      { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
    ]);
    const linked = await h1.hub.setTeamLinks({
      teamId: 'team-pend-rec',
      actor: 'lead',
      changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
    });
    expect(linked.ok).toBe(true);

    const reservedCrash = await h1.store.reservePeerMessage({
      teamId: 'team-pend-rec',
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'pend-crash-before-dispatch',
      messageKind: 'request',
      expectsReply: true,
      body: 'RECOVER_AFTER_RESERVE_CRASH',
      deliveryMode: 'queue',
    });
    expect(reservedCrash.ok).toBe(true);
    if (!reservedCrash.ok || !reservedCrash.message) throw new Error('expected reserve ok');
    const reservedCrashMsg = reservedCrash.message;

    h1.setBusy('sess-b', true);
    const queuedBeforeCrash = await h1.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'pend-queued-before-finalize',
      body: 'ALREADY_IN_QUEUE_SNAPSHOT',
    });
    expect(queuedBeforeCrash.ok).toBe(true);
    if (!queuedBeforeCrash.ok) throw new Error('expected queued ok');
    await awaitAgentInputQueueSnapshotPersistence('sess-b');
    h1.rawDb
      .prepare(`UPDATE orca_team_messages SET delivery_status = 'pending' WHERE id = ?`)
      .run(queuedBeforeCrash.message.id);

    const reservedPlain = await h1.store.reservePeerMessage({
      teamId: 'team-pend-rec',
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'pend-plain-user-row',
      messageKind: 'notice',
      expectsReply: false,
      body: 'PLAIN_USER_ROW_UNCERTAIN',
      deliveryMode: 'queue',
    });
    expect(reservedPlain.ok).toBe(true);
    if (!reservedPlain.ok || !reservedPlain.message) throw new Error('expected plain reserve ok');
    h1.rawDb
      .prepare(
        `INSERT INTO messages (id, session_id, client_id, role, content, created_at) VALUES (?, ?, ?, 'user', ?, ?)`,
      )
      .run('msg-plain-1', 'sess-b', reservedPlain.message.id, 'PLAIN_USER_ROW_UNCERTAIN', Date.now());

    const reservedSteer = await h1.store.reservePeerMessage({
      teamId: 'team-pend-rec',
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'pend-confirmed-steer',
      messageKind: 'notice',
      expectsReply: false,
      body: 'STEER_CONFIRMED_ROW',
      deliveryMode: 'steer',
    });
    expect(reservedSteer.ok).toBe(true);
    if (!reservedSteer.ok || !reservedSteer.message) throw new Error('expected steer reserve ok');
    h1.rawDb
      .prepare(
        `INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at) VALUES (?, ?, ?, 'user', ?, ?, ?)`,
      )
      .run('msg-steer-1', 'sess-b', reservedSteer.message.id, 'STEER_CONFIRMED_ROW', JSON.stringify({ delivery: 'steer' }), Date.now());

    const reservedTombstone = await h1.store.reservePeerMessage({
      teamId: 'team-pend-rec',
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'pend-tombstoned',
      messageKind: 'notice',
      expectsReply: false,
      body: 'TOMBSTONED_BEFORE_RETRY',
      deliveryMode: 'queue',
    });
    expect(reservedTombstone.ok).toBe(true);
    if (!reservedTombstone.ok || !reservedTombstone.message) throw new Error('expected tombstone reserve ok');
    h1.rawDb
      .prepare(
        `INSERT INTO messages (id, session_id, client_id, role, content, created_at, rewind_at) VALUES (?, ?, ?, 'message_tombstone', 'null', ?, ?)`,
      )
      .run('msg-tomb-1', 'sess-b', reservedTombstone.message.id, Date.now(), Date.now());

    await h1.dispose(false);
    h1Disposed = true;

    const h2 = createDesktopHubHarness({
      dbPath: sharedDbPath,
    });
    activeDisposers.push(() => h2.dispose(false));
    h2.setBusy('sess-b', true);

    const retryQueued = await h2.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'pend-queued-before-finalize',
      body: 'ALREADY_IN_QUEUE_SNAPSHOT',
    });
    expect(retryQueued.ok).toBe(true);
    if (retryQueued.ok) {
      expect(retryQueued.deduplicated).toBe(true);
      expect(retryQueued.effectiveMessage.deliveryStatus).toBe('queued');
    }
    expect(
      h2.coordinator
        .getQueueControlSnapshot('sess-b')
        .pendingQueue.filter((item) => item.clientId === queuedBeforeCrash.message.id),
    ).toHaveLength(1);

    const retryCrash = await h2.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'pend-crash-before-dispatch',
      body: 'RECOVER_AFTER_RESERVE_CRASH',
    });
    expect(retryCrash.ok).toBe(true);
    if (retryCrash.ok) {
      expect(retryCrash.deduplicated).toBe(true);
      expect(retryCrash.effectiveMessage.id).toBe(reservedCrashMsg.id);
      expect(retryCrash.effectiveMessage.deliveryStatus).toBe('queued');
    }
    expect(
      h2.coordinator
        .getQueueControlSnapshot('sess-b')
        .pendingQueue.filter((item) => item.clientId === reservedCrashMsg.id),
    ).toHaveLength(1);

    const retryCrashAgain = await h2.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'pend-crash-before-dispatch',
      body: 'RECOVER_AFTER_RESERVE_CRASH',
    });
    expect(retryCrashAgain.ok).toBe(true);
    expect(
      h2.coordinator
        .getQueueControlSnapshot('sess-b')
        .pendingQueue.filter((item) => item.clientId === reservedCrashMsg.id),
    ).toHaveLength(1);

    const retryPlain = await h2.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'pend-plain-user-row',
      body: 'PLAIN_USER_ROW_UNCERTAIN',
    });
    expect(retryPlain.ok).toBe(false);
    if (!retryPlain.ok) {
      expect(retryPlain.deduplicated).toBe(true);
      expect(retryPlain.errorCode).toBe('DELIVERY_UNKNOWN');
      expect(retryPlain.effectiveMessage?.deliveryStatus).toBe('uncertain');
    }

    const retrySteer = await h2.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'pend-confirmed-steer',
      body: 'STEER_CONFIRMED_ROW',
    });
    expect(retrySteer.ok).toBe(true);
    if (retrySteer.ok) {
      expect(retrySteer.deduplicated).toBe(true);
      expect(retrySteer.effectiveMessage.deliveryStatus).toBe('accepted');
    }

    const retryTomb = await h2.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'pend-tombstoned',
      body: 'TOMBSTONED_BEFORE_RETRY',
    });
    expect(retryTomb.ok).toBe(false);
    if (!retryTomb.ok) {
      expect(retryTomb.deduplicated).toBe(true);
      expect(retryTomb.errorCode).toBe('DELIVERY_REMOVED');
      expect(retryTomb.effectiveMessage?.deliveryStatus).toBe('rejected');
    }

    const reservedOldEpoch = await h2.store.reservePeerMessage({
      teamId: 'team-pend-rec',
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'pend-stale-epoch',
      messageKind: 'notice',
      expectsReply: false,
      body: 'STALE_EPOCH_PENDING',
      deliveryMode: 'queue',
    });
    expect(reservedOldEpoch.ok).toBe(true);
    if (!reservedOldEpoch.ok || !reservedOldEpoch.message) throw new Error('expected old epoch reserve ok');
    h2.rawDb
      .prepare(`UPDATE orca_team_links SET link_epoch = link_epoch + 1 WHERE team_id = ?`)
      .run('team-pend-rec');
    const retryStaleEpoch = await h2.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'pend-stale-epoch',
      body: 'STALE_EPOCH_PENDING',
    });
    expect(retryStaleEpoch.ok).toBe(false);
    if (!retryStaleEpoch.ok) {
      expect(retryStaleEpoch.deduplicated).toBe(true);
      expect(retryStaleEpoch.errorCode).toBe('LINK_EPOCH_MISMATCH');
      expect(retryStaleEpoch.effectiveMessage?.deliveryStatus).toBe('voided_disconnected');
    }
    expect(h2.voidNotices.some((n) => n.messageId === reservedOldEpoch.message!.id)).toBe(true);

    let dispatchCalls = 0;
    let releaseDispatch!: () => void;
    const dispatchGate = new Promise<void>((resolve) => {
      releaseDispatch = resolve;
    });
    const concurrentHub = createOrcaPeerCollabHub({
      store: h2.store,
      isEnabled: () => true,
      ...createDbOrcaTeamResolvers(),
      getCoordinator: () => h2.coordinator,
      dispatchPeerMessage: async () => {
        dispatchCalls += 1;
        await dispatchGate;
        return {
          ok: false,
          dispatchOutcome: {
            kind: 'host-send',
            accepted: false,
            code: 'SEND_FAILED',
            message: 'Simulated failure on concurrent in-flight send',
            source: 'test',
            context: 'test',
          },
        };
      },
    });
    const firstConcurrent = concurrentHub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'pend-concurrent-dup',
      body: 'CONCURRENT_IN_FLIGHT_FAIL',
    });
    await settleUntil(() => dispatchCalls === 1, 'first concurrent dispatch started');
    const secondConcurrent = concurrentHub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'pend-concurrent-dup',
      body: 'CONCURRENT_IN_FLIGHT_FAIL',
    });
    releaseDispatch();
    const [res1, res2] = await Promise.all([firstConcurrent, secondConcurrent]);
    expect(dispatchCalls).toBe(1);
    expect(res1.ok).toBe(false);
    expect(res2.ok).toBe(false);
    if (!res2.ok) {
      expect(res2.deduplicated).toBe(true);
      expect(res2.errorCode).toBe('SEND_FAILED');
    }
  });

  it('disambiguates live merged pending constituents from real remove/stop cancellations and enforces active team/member checks even with uncleaned links', async () => {
    let failNextFinalizeQueued = false;
    let failNextMergeMessages = false;
    const h = createDesktopHubHarness({
      onWrapTx: (txArgs) => {
        if (txArgs.action === 'finalizeDelivery' && txArgs.nextStatus === 'queued' && failNextFinalizeQueued) {
          failNextFinalizeQueued = false;
          throw new Error('simulated finalize queued failure');
        }
        if (txArgs.action === 'mergeMessages' && failNextMergeMessages) {
          failNextMergeMessages = false;
          throw new Error('simulated mergeMessages failure');
        }
      },
    });
    activeDisposers.push(() => h.dispose(true));

    seedTeam(h.rawDb, 'team-m-p2', 'lead-m-p2', [
      { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice', status: 'idle' },
      { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob', status: 'done' },
      { workerId: 'w-c', sessionId: 'sess-c', label: 'Carol', status: 'done' },
    ]);
    const linked = await h.hub.setTeamLinks({
      teamId: 'team-m-p2',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' },
        { memberASessionId: 'sess-a', memberBSessionId: 'sess-c', action: 'connect' },
      ],
    });
    expect(linked.ok).toBe(true);

    h.setBusy('sess-b', true);
    const msgA = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'mp2-a',
      body: 'PART_A',
    });
    expect(msgA.ok).toBe(true);
    if (!msgA.ok) throw new Error('expected msgA ok');

    failNextFinalizeQueued = true;
    await expect(
      h.hub.sendPeerMessage({
        senderSessionId: 'sess-a',
        recipientSessionId: 'sess-b',
        requestId: 'mp2-b',
        body: 'PART_B',
      }),
    ).rejects.toThrow('simulated finalize queued failure');
    await awaitAgentInputQueueSnapshotPersistence('sess-b');

    const bRowBeforeMerge = h.rawDb
      .prepare(`SELECT id, delivery_status FROM orca_team_messages WHERE request_id = ?`)
      .get('mp2-b') as { id: string; delivery_status: string };
    expect(bRowBeforeMerge.delivery_status).toBe('pending');

    failNextMergeMessages = true;
    const mergeFailed = await h.hub.mergePeerQueuedMessages({
      callerSessionId: 'sess-a',
      targetSessionId: 'sess-b',
      messageIds: [msgA.message.id, bRowBeforeMerge.id],
      mergedBody: 'MERGED_FULL_DRAFT_A_AND_B',
    });
    expect(mergeFailed.ok).toBe(false);
    await awaitAgentInputQueueSnapshotPersistence('sess-b');

    const tombForB = h.rawDb
      .prepare(`SELECT role FROM messages WHERE session_id = ? AND client_id = ?`)
      .get('sess-b', bRowBeforeMerge.id) as { role?: string } | undefined;
    expect(tombForB?.role).toBe('message_tombstone');

    const retryB = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'mp2-b',
      body: 'PART_B',
    });
    expect(retryB.ok).toBe(true);
    if (retryB.ok) {
      expect(retryB.deduplicated).toBe(true);
      expect(retryB.effectiveMessage.deliveryStatus).toBe('queued');
    }

    h.setBusy('sess-b', false);
    await settleUntil(() => (h.deliveredTurns.get('sess-b')?.length ?? 0) === 1, 'merged full draft delivered once');
    expect(h.deliveredTurns.get('sess-b')).toHaveLength(1);
    expect(h.deliveredTurns.get('sess-b')![0]!.text).toContain('MERGED_FULL_DRAFT_A_AND_B');

    const finalA = await readMessageRecord(h.store, {
      teamId: 'team-m-p2',
      messageId: msgA.message.id,
      callerSessionId: 'sess-a',
      callerRole: 'worker',
    });
    const finalB = await readMessageRecord(h.store, {
      teamId: 'team-m-p2',
      messageId: bRowBeforeMerge.id,
      callerSessionId: 'sess-a',
      callerRole: 'worker',
    });
    expect(finalA.message?.deliveryStatus).toBe('accepted');
    expect(finalB.message?.deliveryStatus).toBe('merged');
    expect(finalB.message?.mergedIntoMessageId).toBe(msgA.message.id);

    h.setBusy('sess-b', true);
    failNextFinalizeQueued = true;
    await expect(
      h.hub.sendPeerMessage({
        senderSessionId: 'sess-a',
        recipientSessionId: 'sess-b',
        requestId: 'mp2-cancel-inflight',
        body: 'SHOULD_STAY_CANCELLED',
      }),
    ).rejects.toThrow('simulated finalize queued failure');
    const cancelRow = h.rawDb
      .prepare(`SELECT id FROM orca_team_messages WHERE request_id = ?`)
      .get('mp2-cancel-inflight') as { id: string };

    h.rawDb.exec(`
      CREATE TRIGGER fail_tombstone_once BEFORE INSERT ON messages
      WHEN NEW.client_id = '${cancelRow.id}' AND NEW.role = 'message_tombstone'
      BEGIN SELECT RAISE(ABORT, 'simulated tombstone write failure'); END;
    `);
    h.coordinator.remove('sess-b', cancelRow.id);
    const retryAfterRemove = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'mp2-cancel-inflight',
      body: 'SHOULD_STAY_CANCELLED',
    });
    h.rawDb.exec(`DROP TRIGGER IF EXISTS fail_tombstone_once;`);
    expect(retryAfterRemove.ok).toBe(false);
    if (!retryAfterRemove.ok) {
      expect(retryAfterRemove.deduplicated).toBe(true);
      expect(retryAfterRemove.errorCode).toBe('DELIVERY_REMOVED');
    }
    expect(h.coordinator.hasPendingQueueItem('sess-b', cancelRow.id)).toBe(false);

    failNextFinalizeQueued = true;
    await expect(
      h.hub.sendPeerMessage({
        senderSessionId: 'sess-a',
        recipientSessionId: 'sess-b',
        requestId: 'mp2-stop-clear',
        body: 'STOP_CLEARED_PENDING',
      }),
    ).rejects.toThrow('simulated finalize queued failure');
    const stopRow = h.rawDb
      .prepare(`SELECT id FROM orca_team_messages WHERE request_id = ?`)
      .get('mp2-stop-clear') as { id: string };
    h.coordinator.stop('sess-b', { keepQueue: false });
    const retryAfterStop = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'mp2-stop-clear',
      body: 'STOP_CLEARED_PENDING',
    });
    expect(retryAfterStop.ok).toBe(false);
    if (!retryAfterStop.ok) {
      expect(retryAfterStop.deduplicated).toBe(true);
      expect(retryAfterStop.errorCode).toBe('DELIVERY_REMOVED');
    }
    expect(h.coordinator.hasPendingQueueItem('sess-b', stopRow.id)).toBe(false);

    h.setBusy('sess-c', true);
    const q1C = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-c',
      requestId: 'mp2-arch-c1',
      body: 'BEFORE_UNLINKED_ARCHIVE_1',
    });
    const q2C = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-c',
      requestId: 'mp2-arch-c2',
      body: 'BEFORE_UNLINKED_ARCHIVE_2',
    });
    expect(q1C.ok && q2C.ok).toBe(true);
    if (!q1C.ok || !q2C.ok) throw new Error('expected q1C & q2C ok');

    await archiveSingleWorkerSession('sess-c');
    expect(
      (await h.hub.getPeerQueueStatus({ callerSessionId: 'sess-a', targetSessionId: 'sess-c' })).ok,
    ).toBe(false);
    expect(
      (await h.hub.editPeerQueuedMessage({ callerSessionId: 'sess-a', targetSessionId: 'sess-c', messageId: q1C.message.id, body: 'EDITED' })).ok,
    ).toBe(false);
    expect(
      (await h.hub.cancelPeerQueuedMessage({ callerSessionId: 'sess-a', targetSessionId: 'sess-c', messageId: q1C.message.id })).ok,
    ).toBe(false);
    expect(
      (await h.hub.mergePeerQueuedMessages({ callerSessionId: 'sess-a', targetSessionId: 'sess-c', messageIds: [q1C.message.id, q2C.message.id], mergedBody: 'MERGED' })).ok,
    ).toBe(false);
    expect(
      (await h.hub.setTeamLinks({ teamId: 'team-m-p2', actor: 'lead', changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-c', action: 'connect' }] })).ok,
    ).toBe(false);

    const liveC = h.liveSessions.get('sess-c')!;
    const steerArchivedC = await h.coordinator.steerControlInputWithOutcome(
      'sess-c',
      { queuedClientId: q1C.message.id },
      { session: liveC, turnGeneration: liveC.turnGeneration },
    );
    expect(steerArchivedC.kind).toBe('rejected');

    const q2Item = h.coordinator.getQueueControlSnapshot('sess-c').pendingQueue.find((i) => i.clientId === q2C.message.id)!;
    const dequeueArchivedC = await h.hub.validatePeerDequeue('sess-c', q2Item, 'turn');
    expect(dequeueArchivedC.action).toBe('discard');
    if (dequeueArchivedC.action === 'discard') {
      expect(dequeueArchivedC.reason).toBe('MEMBER_ARCHIVED');
    }

    const qB = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'mp2-team-stop-b',
      body: 'BEFORE_TEAM_COMPLETED',
    });
    expect(qB.ok).toBe(true);
    if (!qB.ok) throw new Error('expected qB ok');
    h.rawDb.prepare(`UPDATE orca_teams SET status = 'completed' WHERE id = ?`).run('team-m-p2');

    const statusStopped = await h.hub.getPeerQueueStatus({ callerSessionId: 'sess-a', targetSessionId: 'sess-b' });
    expect(statusStopped.ok).toBe(false);
    if (!statusStopped.ok) expect(statusStopped.errorCode).toBe('TEAM_NOT_ACTIVE');
    const editStopped = await h.hub.editPeerQueuedMessage({ callerSessionId: 'sess-a', targetSessionId: 'sess-b', messageId: qB.message.id, body: 'NOPE' });
    expect(editStopped.ok).toBe(false);
    if (!editStopped.ok) expect(editStopped.errorCode).toBe('TEAM_NOT_ACTIVE');
    const sendStopped = await h.hub.sendPeerMessage({ senderSessionId: 'sess-a', recipientSessionId: 'sess-b', requestId: 'mp2-team-stop-new', body: 'NOPE' });
    expect(sendStopped.ok).toBe(false);
    if (!sendStopped.ok) expect(sendStopped.errorCode).toBe('TEAM_NOT_ACTIVE');
    const qBItem = h.coordinator.getQueueControlSnapshot('sess-b').pendingQueue.find((i) => i.clientId === qB.message.id)!;
    const dequeueStopped = await h.hub.validatePeerDequeue('sess-b', qBItem, 'turn');
    expect(dequeueStopped.action).toBe('discard');
    if (dequeueStopped.action === 'discard') {
      expect(dequeueStopped.reason).toBe('TEAM_NOT_ACTIVE');
    }
  });

  it('codex review: preserves newer DB edit on already-recorded merge across restore while still recovering incomplete merges', async () => {
    let failMergeOnce = false;
    const h1 = createDesktopHubHarness({
      onWrapTx: (txArgs) => {
        if (failMergeOnce && txArgs.action === 'mergeMessages') {
          failMergeOnce = false;
          throw new Error('simulated merge commit failure');
        }
      },
    });
    const tempDir = h1.tempDir;
    const dbPath = h1.dbPath;
    let disposedH1 = false;
    activeDisposers.push(async () => {
      if (!disposedH1) await h1.dispose(true);
      else fs.rmSync(tempDir, { recursive: true, force: true });
    });

    seedTeam(h1.rawDb, 'team-merge-edit', 'lead-merge-edit', [
      { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
      { workerId: 'w-c', sessionId: 'sess-c', label: 'Carol' },
    ]);
    await h1.hub.setTeamLinks({
      teamId: 'team-merge-edit',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' },
        { memberASessionId: 'sess-a', memberBSessionId: 'sess-c', action: 'connect' },
      ],
    });

    h1.setBusy('sess-b', true);
    const m1 = await h1.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'me-1',
      body: 'MERGE_PART_1',
    });
    const m2 = await h1.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'me-2',
      body: 'MERGE_PART_2',
    });
    expect(m1.ok && m2.ok).toBe(true);
    if (!m1.ok || !m2.ok) throw new Error('expected m1 and m2 ok');

    const merged = await h1.hub.mergePeerQueuedMessages({
      callerSessionId: 'sess-a',
      targetSessionId: 'sess-b',
      messageIds: [m1.message.id, m2.message.id],
      mergedBody: 'MERGED_V1_STALE_SNAPSHOT',
    });
    expect(merged.ok).toBe(true);
    if (!merged.ok) throw new Error('expected merged ok');
    expect(merged.survivor.revision).toBe(2);
    expect(merged.absorbed[0]?.revision).toBe(2);
    await awaitAgentInputQueueSnapshotPersistence('sess-b');

    const editedInDbOnly = await h1.store.editMessage({
      teamId: 'team-merge-edit',
      messageId: m1.message.id,
      callerSessionId: 'sess-a',
      body: 'MERGED_V2_NEWER_DB_EDIT',
      now: Date.now(),
    });
    expect(editedInDbOnly.ok).toBe(true);
    if (!editedInDbOnly.ok) throw new Error('expected db edit ok');
    expect(editedInDbOnly.message?.revision).toBe(3);

    h1.setBusy('sess-c', true);
    const inc1 = await h1.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-c',
      requestId: 'inc-1',
      body: 'INC_PART_1',
    });
    const inc2 = await h1.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-c',
      requestId: 'inc-2',
      body: 'INC_PART_2',
    });
    expect(inc1.ok && inc2.ok).toBe(true);
    if (!inc1.ok || !inc2.ok) throw new Error('expected inc1 and inc2 ok');
    failMergeOnce = true;
    const failedMerge = await h1.hub.mergePeerQueuedMessages({
      callerSessionId: 'sess-a',
      targetSessionId: 'sess-c',
      messageIds: [inc1.message.id, inc2.message.id],
      mergedBody: 'INC_MERGED_FROM_SNAPSHOT',
    });
    expect(failedMerge.ok).toBe(false);
    await awaitAgentInputQueueSnapshotPersistence('sess-c');

    disposedH1 = true;
    await h1.dispose(false);

    const h2 = createDesktopHubHarness({ dbPath });
    activeDisposers.push(() => h2.dispose(false));
    h2.setBusy('sess-b', true);
    h2.setBusy('sess-c', true);
    await h2.coordinator.ensureQueueRestored('sess-b');
    await h2.coordinator.ensureQueueRestored('sess-c');

    const survivorAfterRestore = await readMessageRecord(h2.store, {
      teamId: 'team-merge-edit',
      messageId: m1.message.id,
      callerSessionId: 'sess-a',
      callerRole: 'worker',
    });
    const absorbedAfterRestore = await readMessageRecord(h2.store, {
      teamId: 'team-merge-edit',
      messageId: m2.message.id,
      callerSessionId: 'sess-a',
      callerRole: 'worker',
    });
    expect(survivorAfterRestore.message?.body).toBe('MERGED_V2_NEWER_DB_EDIT');
    expect(survivorAfterRestore.message?.revision).toBe(3);
    expect(absorbedAfterRestore.message?.deliveryStatus).toBe('merged');
    expect(absorbedAfterRestore.message?.revision).toBe(2);

    const incSurvivorAfterRestore = await readMessageRecord(h2.store, {
      teamId: 'team-merge-edit',
      messageId: inc1.message.id,
      callerSessionId: 'sess-a',
      callerRole: 'worker',
    });
    const incAbsorbedAfterRestore = await readMessageRecord(h2.store, {
      teamId: 'team-merge-edit',
      messageId: inc2.message.id,
      callerSessionId: 'sess-a',
      callerRole: 'worker',
    });
    expect(incSurvivorAfterRestore.message?.body).toBe('INC_MERGED_FROM_SNAPSHOT');
    expect(incSurvivorAfterRestore.message?.revision).toBe(2);
    expect(incAbsorbedAfterRestore.message?.deliveryStatus).toBe('merged');
    expect(incAbsorbedAfterRestore.message?.mergedIntoMessageId).toBe(inc1.message.id);

    h2.setBusy('sess-b', false);
    h2.setBusy('sess-c', false);
    await settleUntil(() => (h2.deliveredTurns.get('sess-b')?.length ?? 0) === 1, 'sess-b newer edit delivered');
    await settleUntil(() => (h2.deliveredTurns.get('sess-c')?.length ?? 0) === 1, 'sess-c incomplete merge recovered');
    expect(h2.deliveredTurns.get('sess-b')?.[0]?.text).toContain('MERGED_V2_NEWER_DB_EDIT');
    expect(h2.deliveredTurns.get('sess-b')?.[0]?.text).not.toContain('MERGED_V1_STALE_SNAPSHOT');
    expect(h2.deliveredTurns.get('sess-c')?.[0]?.text).toContain('INC_MERGED_FROM_SNAPSHOT');
  });

  it('codex review r4: extends an already-merged queued message with adjacent C and enforces team-wide reportId uniqueness with reporter scoping', async () => {
    const h = createDesktopHubHarness();
    activeDisposers.push(() => h.dispose(true));

    seedTeam(h.rawDb, 'team-r4-ext', 'lead-r4-ext', [
      { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
      { workerId: 'w-c', sessionId: 'sess-c', label: 'Carol' },
    ]);
    await h.hub.setTeamLinks({
      teamId: 'team-r4-ext',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' },
        { memberASessionId: 'sess-c', memberBSessionId: 'sess-b', action: 'connect' },
      ],
    });

    h.setBusy('sess-b', true);
    const mA = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'ext-a',
      body: 'EXT_A',
    });
    const mB = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'ext-b',
      body: 'EXT_B',
    });
    const mC = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'ext-c',
      body: 'EXT_C',
    });
    expect(mA.ok && mB.ok && mC.ok).toBe(true);
    if (!mA.ok || !mB.ok || !mC.ok) throw new Error('expected mA, mB, mC ok');

    const firstMerge = await h.hub.mergePeerQueuedMessages({
      callerSessionId: 'sess-a',
      targetSessionId: 'sess-b',
      messageIds: [mA.message.id, mB.message.id],
      mergedBody: 'MERGED_AB',
    });
    expect(firstMerge.ok).toBe(true);
    if (!firstMerge.ok) throw new Error('expected first merge ok');
    expect(firstMerge.survivor.id).toBe(mA.message.id);
    expect(firstMerge.survivor.revision).toBe(2);

    const secondMerge = await h.hub.mergePeerQueuedMessages({
      callerSessionId: 'sess-a',
      targetSessionId: 'sess-b',
      messageIds: [mA.message.id, mC.message.id],
      mergedBody: 'MERGED_ABC',
    });
    expect(secondMerge.ok).toBe(true);
    if (!secondMerge.ok) throw new Error('expected second merge ok');
    expect(secondMerge.survivor.id).toBe(mA.message.id);
    expect(secondMerge.survivor.body).toBe('MERGED_ABC');
    expect(secondMerge.survivor.revision).toBe(3);

    const rowB = await readMessageRecord(h.store, {
      teamId: 'team-r4-ext',
      messageId: mB.message.id,
      callerSessionId: 'sess-a',
      callerRole: 'worker',
    });
    const rowC = await readMessageRecord(h.store, {
      teamId: 'team-r4-ext',
      messageId: mC.message.id,
      callerSessionId: 'sess-a',
      callerRole: 'worker',
    });
    expect(rowB.message?.deliveryStatus).toBe('merged');
    expect(rowB.message?.revision).toBe(2);
    expect(rowC.message?.deliveryStatus).toBe('merged');
    expect(rowC.message?.mergedIntoMessageId).toBe(mA.message.id);

    const noopMerge = await h.store.mergeMessages({
      teamId: 'team-r4-ext',
      survivorMessageId: mA.message.id,
      absorbedMessageIds: [mB.message.id],
      callerSessionId: 'sess-a',
      mergedBody: 'SHOULD_NOT_OVERWRITE',
    });
    expect(noopMerge.ok).toBe(false);
    if (!noopMerge.ok) expect(noopMerge.errorCode).toBe('NOT_QUEUED');

    h.setBusy('sess-b', false);
    await settleUntil(() => (h.deliveredTurns.get('sess-b')?.length ?? 0) === 1, 'extended merge delivered once');
    expect(h.deliveredTurns.get('sess-b')?.[0]?.text).toContain('MERGED_ABC');

    const mForC = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-c',
      recipientSessionId: 'sess-b',
      requestId: 'ext-rep-c',
      body: 'EVIDENCE_FOR_CAROL',
    });
    expect(mForC.ok).toBe(true);
    if (!mForC.ok) throw new Error('expected mForC ok');

    const repA = await h.hub.recordLeadReportAdoption({
      teamId: 'team-r4-ext',
      reporterSessionId: 'sess-a',
      leadSessionId: 'lead-r4-ext',
      reportId: 'shared-report-id',
      adoptedMessageIds: [mA.message.id],
      summary: 'Alice report',
    });
    expect(repA.ok).toBe(true);

    const repADedup = await h.hub.recordLeadReportAdoption({
      teamId: 'team-r4-ext',
      reporterSessionId: 'sess-a',
      leadSessionId: 'lead-r4-ext',
      reportId: 'shared-report-id',
      adoptedMessageIds: [mA.message.id],
      summary: 'Alice report',
    });
    expect(repADedup.ok && repADedup.deduplicated).toBe(true);

    const repCConflict = await h.hub.recordLeadReportAdoption({
      teamId: 'team-r4-ext',
      reporterSessionId: 'sess-c',
      leadSessionId: 'lead-r4-ext',
      reportId: 'shared-report-id',
      adoptedMessageIds: [mForC.message.id],
      summary: 'Carol colliding report',
    });
    expect(repCConflict.ok).toBe(false);
    if (!repCConflict.ok) expect(repCConflict.errorCode).toBe('REQUEST_ID_CONFLICT');

    const lookupMatch = await h.hub.getLeadReportAdoption({
      teamId: 'team-r4-ext',
      reportId: 'shared-report-id',
      reporterSessionId: 'sess-a',
    });
    expect(lookupMatch.report?.senderSessionId).toBe('sess-a');
    expect(lookupMatch.adoptedMessages.map((m) => m.id)).toEqual([mA.message.id]);

    const lookupWrongReporter = await h.hub.getLeadReportAdoption({
      teamId: 'team-r4-ext',
      reportId: 'shared-report-id',
      reporterSessionId: 'sess-c',
    });
    expect(lookupWrongReporter.report).toBeNull();
    expect(lookupWrongReporter.adoptedMessages).toEqual([]);
  });

  it('3.08-N audit vp6r46: chained merges B+C then A+(B+C), (A+B)+(C+D), replay, dequeue, rollback preserving old mapping, and negative guards', async () => {
    let failSnapshotPersist = false;
    let failDbMerge = false;
    const h1 = createDesktopHubHarness({
      onWrapTx: (txArgs) => {
        if (failDbMerge && txArgs.action === 'mergeMessages') {
          failDbMerge = false;
          throw new Error('SIMULATED_CHAINED_MERGE_DB_FAIL');
        }
      },
      onBeforeSaveSnapshot: () => {
        if (failSnapshotPersist) {
          failSnapshotPersist = false;
          throw new Error('SIMULATED_SNAPSHOT_PERSIST_FAIL');
        }
      },
    });
    const tempDir = h1.tempDir;
    const dbPath = h1.dbPath;
    let disposedH1 = false;
    activeDisposers.push(async () => {
      if (!disposedH1) await h1.dispose(true);
      else fs.rmSync(tempDir, { recursive: true, force: true });
    });

    seedTeam(h1.rawDb, 'team-chain', 'lead-chain', [
      { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
      { workerId: 'w-c', sessionId: 'sess-c', label: 'Carol' },
    ]);
    await h1.hub.setTeamLinks({
      teamId: 'team-chain',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' },
        { memberASessionId: 'sess-c', memberBSessionId: 'sess-b', action: 'connect' },
      ],
    });
    h1.setBusy('sess-b', true);

    const mA = await h1.hub.sendPeerMessage({ senderSessionId: 'sess-a', recipientSessionId: 'sess-b', requestId: 'ch-a', body: 'PART_A' });
    const mB = await h1.hub.sendPeerMessage({ senderSessionId: 'sess-a', recipientSessionId: 'sess-b', requestId: 'ch-b', body: 'PART_B' });
    const mC = await h1.hub.sendPeerMessage({ senderSessionId: 'sess-a', recipientSessionId: 'sess-b', requestId: 'ch-c', body: 'PART_C' });
    expect(mA.ok && mB.ok && mC.ok).toBe(true);
    if (!mA.ok || !mB.ok || !mC.ok) throw new Error('expected sends ok');

    const mergeBC = await h1.hub.mergePeerQueuedMessages({
      callerSessionId: 'sess-a',
      targetSessionId: 'sess-b',
      messageIds: [mB.message.id, mC.message.id],
      mergedBody: 'MERGED_BC',
    });
    expect(mergeBC.ok).toBe(true);
    expect(h1.coordinator.getMergedPeerSurvivorClientId('sess-b', mC.message.id)).toBe(mB.message.id);

    const crossBatchSteal = await h1.store.mergeMessages({
      teamId: 'team-chain',
      survivorMessageId: mA.message.id,
      absorbedMessageIds: [mC.message.id],
      callerSessionId: 'sess-a',
      mergedBody: 'STEAL_C_WITHOUT_B',
    });
    expect(crossBatchSteal.ok).toBe(false);
    if (!crossBatchSteal.ok) expect(crossBatchSteal.errorCode).toBe('NOT_QUEUED');

    const crossBatchDequeue = await h1.store.claimForDequeue({
      teamId: 'team-chain',
      messageId: mA.message.id,
      mergedMessageIds: [mC.message.id],
      markAccepted: false,
    });
    expect(crossBatchDequeue.ok).toBe(false);
    if (!crossBatchDequeue.ok) expect(crossBatchDequeue.errorCode).toBe('MERGE_STATE_CONFLICT');

    failSnapshotPersist = true;
    const rollbackSnap = await h1.hub.mergePeerQueuedMessages({
      callerSessionId: 'sess-a',
      targetSessionId: 'sess-b',
      messageIds: [mA.message.id, mB.message.id],
      mergedBody: 'SHOULD_ROLLBACK_SNAP',
    });
    expect(rollbackSnap.ok).toBe(false);
    if (!rollbackSnap.ok) expect(rollbackSnap.errorCode).toBe('SNAPSHOT_PERSIST_FAILED');
    expect(h1.coordinator.getMergedPeerSurvivorClientId('sess-b', mC.message.id)).toBe(mB.message.id);
    const cAfterSnapRollback = await readMessageRecord(h1.store, {
      teamId: 'team-chain',
      messageId: mC.message.id,
      callerSessionId: 'sess-a',
      callerRole: 'worker',
    });
    expect(cAfterSnapRollback.message?.mergedIntoMessageId).toBe(mB.message.id);

    const mergeABC = await h1.hub.mergePeerQueuedMessages({
      callerSessionId: 'sess-a',
      targetSessionId: 'sess-b',
      messageIds: [mA.message.id, mB.message.id],
      mergedBody: 'MERGED_A_PLUS_BC',
    });
    expect(mergeABC.ok).toBe(true);

    const rowBAfter = await readMessageRecord(h1.store, { teamId: 'team-chain', messageId: mB.message.id, callerSessionId: 'sess-a', callerRole: 'worker' });
    const rowCAfter = await readMessageRecord(h1.store, { teamId: 'team-chain', messageId: mC.message.id, callerSessionId: 'sess-a', callerRole: 'worker' });
    expect(rowBAfter.message?.deliveryStatus).toBe('merged');
    expect(rowBAfter.message?.mergedIntoMessageId).toBe(mA.message.id);
    expect(rowCAfter.message?.deliveryStatus).toBe('merged');
    expect(rowCAfter.message?.mergedIntoMessageId).toBe(mA.message.id);

    const edited = await h1.hub.editPeerQueuedMessage({
      callerSessionId: 'sess-a',
      targetSessionId: 'sess-b',
      messageId: mA.message.id,
      body: 'FINAL_EDITED_A_BC',
    });
    expect(edited.ok).toBe(true);

    const mP1 = await h1.hub.sendPeerMessage({ senderSessionId: 'sess-a', recipientSessionId: 'sess-b', requestId: 'ch-p1', body: 'P1' });
    const mP2 = await h1.hub.sendPeerMessage({ senderSessionId: 'sess-a', recipientSessionId: 'sess-b', requestId: 'ch-p2', body: 'P2' });
    const mP3 = await h1.hub.sendPeerMessage({ senderSessionId: 'sess-a', recipientSessionId: 'sess-b', requestId: 'ch-p3', body: 'P3' });
    const mP4 = await h1.hub.sendPeerMessage({ senderSessionId: 'sess-a', recipientSessionId: 'sess-b', requestId: 'ch-p4', body: 'P4' });
    expect(mP1.ok && mP2.ok && mP3.ok && mP4.ok).toBe(true);
    if (!mP1.ok || !mP2.ok || !mP3.ok || !mP4.ok) throw new Error('expected P1-P4 ok');

    expect((await h1.hub.mergePeerQueuedMessages({ callerSessionId: 'sess-a', targetSessionId: 'sess-b', messageIds: [mP1.message.id, mP2.message.id], mergedBody: 'P12' })).ok).toBe(true);
    expect((await h1.hub.mergePeerQueuedMessages({ callerSessionId: 'sess-a', targetSessionId: 'sess-b', messageIds: [mP3.message.id, mP4.message.id], mergedBody: 'P34' })).ok).toBe(true);
    expect((await h1.hub.mergePeerQueuedMessages({ callerSessionId: 'sess-a', targetSessionId: 'sess-b', messageIds: [mP1.message.id, mP3.message.id], mergedBody: 'P1234_MERGED' })).ok).toBe(true);

    const mR1 = await h1.hub.sendPeerMessage({ senderSessionId: 'sess-a', recipientSessionId: 'sess-b', requestId: 'ch-r1', body: 'R1' });
    const mR2 = await h1.hub.sendPeerMessage({ senderSessionId: 'sess-a', recipientSessionId: 'sess-b', requestId: 'ch-r2', body: 'R2' });
    const mR3 = await h1.hub.sendPeerMessage({ senderSessionId: 'sess-a', recipientSessionId: 'sess-b', requestId: 'ch-r3', body: 'R3' });
    expect(mR1.ok && mR2.ok && mR3.ok).toBe(true);
    if (!mR1.ok || !mR2.ok || !mR3.ok) throw new Error('expected R1-R3 ok');
    expect((await h1.hub.mergePeerQueuedMessages({ callerSessionId: 'sess-a', targetSessionId: 'sess-b', messageIds: [mR2.message.id, mR3.message.id], mergedBody: 'R23' })).ok).toBe(true);
    failDbMerge = true;
    const crashChained = await h1.hub.mergePeerQueuedMessages({
      callerSessionId: 'sess-a',
      targetSessionId: 'sess-b',
      messageIds: [mR1.message.id, mR2.message.id],
      mergedBody: 'R123_RECOVERED_AFTER_CRASH',
    });
    expect(crashChained.ok).toBe(false);
    if (!crashChained.ok) expect(crashChained.errorCode).toBe('MERGE_PERSIST_FAILED');

    const mDirect1 = await h1.hub.sendPeerMessage({ senderSessionId: 'sess-a', recipientSessionId: 'sess-b', requestId: 'ch-d1', body: 'D1' });
    const mDirect2 = await h1.hub.sendPeerMessage({ senderSessionId: 'sess-a', recipientSessionId: 'sess-b', requestId: 'ch-d2', body: 'D2' });
    const mDirect3 = await h1.hub.sendPeerMessage({ senderSessionId: 'sess-a', recipientSessionId: 'sess-b', requestId: 'ch-d3', body: 'D3' });
    expect(mDirect1.ok && mDirect2.ok && mDirect3.ok).toBe(true);
    if (!mDirect1.ok || !mDirect2.ok || !mDirect3.ok) throw new Error('expected D1-D3 ok');
    expect((await h1.hub.mergePeerQueuedMessages({ callerSessionId: 'sess-a', targetSessionId: 'sess-b', messageIds: [mDirect2.message.id, mDirect3.message.id], mergedBody: 'D23' })).ok).toBe(true);
    const directClaim = await h1.store.claimForDequeue({
      teamId: 'team-chain',
      messageId: mDirect1.message.id,
      mergedMessageIds: [mDirect3.message.id, mDirect2.message.id],
      mergedBody: 'DIRECT_CLAIM_D123',
      markAccepted: true,
    });
    expect(directClaim.ok).toBe(true);
    if (directClaim.ok) {
      expect(directClaim.message?.body).toBe('DIRECT_CLAIM_D123');
      expect(directClaim.message?.deliveryStatus).toBe('accepted');
    }
    const d3Row = await readMessageRecord(h1.store, { teamId: 'team-chain', messageId: mDirect3.message.id, callerSessionId: 'sess-a', callerRole: 'worker' });
    expect(d3Row.message?.mergedIntoMessageId).toBe(mDirect1.message.id);
    h1.coordinator.remove('sess-b', mDirect1.message.id);
    h1.coordinator.remove('sess-b', mDirect2.message.id);

    const acceptedBatchReject = await h1.store.mergeMessages({
      teamId: 'team-chain',
      survivorMessageId: mA.message.id,
      absorbedMessageIds: [mDirect1.message.id, mDirect3.message.id],
      callerSessionId: 'sess-a',
      mergedBody: 'BAD_ACCEPTED_BATCH',
    });
    expect(acceptedBatchReject.ok).toBe(false);
    if (!acceptedBatchReject.ok) expect(acceptedBatchReject.errorCode).toBe('NOT_QUEUED');

    const mCancel = await h1.hub.sendPeerMessage({ senderSessionId: 'sess-a', recipientSessionId: 'sess-b', requestId: 'ch-cancel', body: 'CANCEL_ME' });
    const mCarol = await h1.hub.sendPeerMessage({ senderSessionId: 'sess-c', recipientSessionId: 'sess-b', requestId: 'ch-carol', body: 'FROM_CAROL' });
    const mAssign = await h1.hub.sendPeerMessage({ senderSessionId: 'sess-a', recipientSessionId: 'sess-b', requestId: 'ch-assign', body: 'ASSIGNED', assignmentId: 'asg-1' });
    expect(mCancel.ok && mCarol.ok && mAssign.ok).toBe(true);
    if (!mCancel.ok || !mCarol.ok || !mAssign.ok) throw new Error('expected guard rows ok');
    expect((await h1.hub.cancelPeerQueuedMessage({ callerSessionId: 'sess-a', targetSessionId: 'sess-b', messageId: mCancel.message.id })).ok).toBe(true);

    expect((await h1.store.mergeMessages({ teamId: 'team-chain', survivorMessageId: mA.message.id, absorbedMessageIds: [mCancel.message.id], callerSessionId: 'sess-a', mergedBody: 'BAD_CANCEL' })).ok).toBe(false);
    expect((await h1.store.mergeMessages({ teamId: 'team-chain', survivorMessageId: mA.message.id, absorbedMessageIds: [mCarol.message.id], callerSessionId: 'sess-a', mergedBody: 'BAD_SENDER' })).ok).toBe(false);
    expect((await h1.store.mergeMessages({ teamId: 'team-chain', survivorMessageId: mA.message.id, absorbedMessageIds: [mAssign.message.id], callerSessionId: 'sess-a', mergedBody: 'BAD_ASSIGN' })).ok).toBe(false);

    await awaitAgentInputQueueSnapshotPersistence('sess-b');
    await h1.dispose(false);
    disposedH1 = true;

    const h2 = createDesktopHubHarness({ dbPath });
    activeDisposers.push(async () => {
      await h2.dispose(false);
    });
    await h2.coordinator.ensureQueueRestored('sess-b');

    for (const [reqId, expectedSurvivor] of [
      ['ch-a', mA.message.id],
      ['ch-b', mA.message.id],
      ['ch-c', mA.message.id],
      ['ch-p1', mP1.message.id],
      ['ch-p2', mP1.message.id],
      ['ch-p3', mP1.message.id],
      ['ch-p4', mP1.message.id],
      ['ch-r1', mR1.message.id],
      ['ch-r2', mR1.message.id],
      ['ch-r3', mR1.message.id],
    ] as const) {
      const retryRes = await h2.hub.sendPeerMessage({
        senderSessionId: 'sess-a',
        recipientSessionId: 'sess-b',
        requestId: reqId,
        body: 'PART_A',
      });
      if (retryRes.ok) {
        expect(retryRes.deduplicated).toBe(true);
        expect(retryRes.effectiveMessage.id).toBe(expectedSurvivor);
      } else {
        expect(retryRes.errorCode).toBe('REQUEST_ID_CONFLICT');
      }
    }

    const r3AfterReplay = await readMessageRecord(h2.store, { teamId: 'team-chain', messageId: mR3.message.id, callerSessionId: 'sess-a', callerRole: 'worker' });
    expect(r3AfterReplay.message?.deliveryStatus).toBe('merged');
    expect(r3AfterReplay.message?.mergedIntoMessageId).toBe(mR1.message.id);

    h2.coordinator.resume('sess-b');
    await settleUntil(() => (h2.deliveredTurns.get('sess-b')?.length ?? 0) >= 5, 'chained merges delivered after restart');
    const deliveredTexts = (h2.deliveredTurns.get('sess-b') ?? []).map((t) => t.text);
    expect(deliveredTexts.filter((t) => t.includes('FINAL_EDITED_A_BC'))).toHaveLength(1);
    expect(deliveredTexts.filter((t) => t.includes('P1234_MERGED'))).toHaveLength(1);
    expect(deliveredTexts.filter((t) => t.includes('R123_RECOVERED_AFTER_CRASH'))).toHaveLength(1);

    const retryCAfterDelivery = await h2.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'ch-c',
      body: 'PART_C',
    });
    expect(retryCAfterDelivery.ok).toBe(true);
    if (retryCAfterDelivery.ok) {
      expect(retryCAfterDelivery.deduplicated).toBe(true);
      expect(retryCAfterDelivery.effectiveMessage.id).toBe(mA.message.id);
      expect(retryCAfterDelivery.effectiveMessage.deliveryStatus).toBe('accepted');
    }
    expect((h2.deliveredTurns.get('sess-b') ?? []).filter((t) => t.text.includes('FINAL_EDITED_A_BC'))).toHaveLength(1);
  });

  it('3.08-N codex review r5082225862: reconciles withdrawn queued peer message before acknowledging duplicate retry', async () => {
    const h = createDesktopHubHarness();
    activeDisposers.push(() => h.dispose(true));

    seedTeam(h.rawDb, 'team-withdraw', 'lead-withdraw', [
      { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
    ]);
    await h.hub.setTeamLinks({
      teamId: 'team-withdraw',
      actor: 'lead',
      changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
    });
    h.setBusy('sess-b', true);

    const withdrawn = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'wd-1',
      body: 'WITHDRAW_VIA_UI',
    });
    const kept = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'wd-2',
      body: 'KEEP_QUEUED',
    });
    expect(withdrawn.ok && kept.ok).toBe(true);
    if (!withdrawn.ok || !kept.ok) throw new Error('expected queued ok');

    h.coordinator.remove('sess-b', withdrawn.message.id);
    h.rawDb
      .prepare(
        `INSERT INTO messages (id, session_id, client_id, role, content, created_at)
         VALUES (?, ?, ?, 'message_tombstone', '', ?)`,
      )
      .run('tomb-wd-1', 'sess-b', withdrawn.message.id, Date.now());

    const retryWithdrawn = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'wd-1',
      body: 'WITHDRAW_VIA_UI',
    });
    expect(retryWithdrawn.ok).toBe(false);
    if (!retryWithdrawn.ok) {
      expect(retryWithdrawn.deduplicated).toBe(true);
      expect(retryWithdrawn.errorCode).toBe('DELIVERY_REMOVED');
    }
    const rowWithdrawn = await readMessageRecord(h.store, {
      teamId: 'team-withdraw',
      messageId: withdrawn.message.id,
      callerSessionId: 'sess-a',
      callerRole: 'worker',
    });
    expect(rowWithdrawn.message?.deliveryStatus).toBe('rejected');
    expect(rowWithdrawn.message?.errorCode).toBe('DELIVERY_REMOVED');

    const retryKept = await h.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'wd-2',
      body: 'KEEP_QUEUED',
    });
    expect(retryKept.ok).toBe(true);
    if (retryKept.ok) {
      expect(retryKept.deduplicated).toBe(true);
      expect(retryKept.effectiveMessage.deliveryStatus).toBe('queued');
    }
  });

  it('3.05-C & 3.09-C dual-retry audit kkt2k9: preserves retryable active-turn recovery across sender retries, pending, merged originals, and rejects uncertain/removed/stale controls', async () => {
    for (const midSenderRetry of [false, true]) {
      for (const persisted of [true, false]) {
        let attempts = 0;
        const h = createDesktopHubHarness({
          onSendToAgentOverride: async (sid, _cid, _text, persistPrepRow) => {
            if (sid !== 'sess-b' || attempts++ > 0) return null;
            if (persisted) await persistPrepRow();
            return { kind: 'host-send', code: 'SEND_FAILED', message: 'network', ok: false };
          },
        });
        activeDisposers.push(() => h.dispose(true));
        seedTeam(h.rawDb, 'team-d', 'lead-d', [
          { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
          { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
        ]);
        await h.hub.setTeamLinks({
          teamId: 'team-d',
          actor: 'lead',
          changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
        });
        h.setBusy('sess-b', true);
        const sent = await h.hub.sendPeerMessage({
          senderSessionId: 'sess-a',
          recipientSessionId: 'sess-b',
          requestId: 'd-req-1',
          body: `DUAL_RETRY_BODY_${persisted ? 'P' : 'NP'}_${midSenderRetry ? 'MID' : 'DIRECT'}`,
        });
        expect(sent.ok).toBe(true);
        if (!sent.ok) throw new Error('expected sent ok');

        h.setBusy('sess-b', false);
        await settleUntil(
          () => attempts >= 1 && h.coordinator.getProjection('sess-b').error !== null,
          `cell persisted=${persisted} mid=${midSenderRetry} failed pre-handoff`,
        );
        expect(h.coordinator.hasRetryablePeerDelivery('sess-b', sent.message.id)).toBe(persisted);
        const statusBeforeRetry = await readMessageRecord(h.store, {
          teamId: 'team-d',
          messageId: sent.message.id,
          callerSessionId: 'sess-a',
          callerRole: 'worker',
        });
        expect(statusBeforeRetry.message?.deliveryStatus).toBe('queued');

        if (midSenderRetry) {
          const senderRetry = await h.hub.sendPeerMessage({
            senderSessionId: 'sess-a',
            recipientSessionId: 'sess-b',
            requestId: 'd-req-1',
            body: `DUAL_RETRY_BODY_${persisted ? 'P' : 'NP'}_MID`,
          });
          expect(senderRetry.ok).toBe(true);
          if (senderRetry.ok) {
            expect(senderRetry.deduplicated).toBe(true);
            expect(senderRetry.dispatchMode).toBe('queued');
            expect(senderRetry.effectiveMessage.deliveryStatus).toBe('queued');
          }
          expect(h.deliveredTurns.get('sess-b')?.length ?? 0).toBe(0);
        }

        await h.coordinator.retryLastError('sess-b');
        await settleUntil(
          () => (h.deliveredTurns.get('sess-b')?.length ?? 0) === 1,
          `cell persisted=${persisted} mid=${midSenderRetry} recipient retried`,
        );
        await settleUntil(
          () =>
            (
              h.rawDb
                .prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`)
                .get(sent.message.id) as { delivery_status: string } | undefined
            )?.delivery_status === 'accepted',
          `cell persisted=${persisted} mid=${midSenderRetry} accepted`,
        );
        const turns = h.deliveredTurns.get('sess-b') ?? [];
        expect(turns).toHaveLength(1);
        expect(turns[0]!.text).toContain(`DUAL_RETRY_BODY_${persisted ? 'P' : 'NP'}_${midSenderRetry ? 'MID' : 'DIRECT'}`);
        expect(h.coordinator.getQueueControlSnapshot('sess-b').pendingQueue).toHaveLength(0);
      }
    }

    let pendingFailOnce = true;
    let failQueuedFinalizeOnce = true;
    const hPending = createDesktopHubHarness({
      onWrapTx: (txArgs) => {
        if (failQueuedFinalizeOnce && txArgs.action === 'finalizeDelivery' && txArgs.nextStatus === 'queued') {
          failQueuedFinalizeOnce = false;
          throw new Error('QUEUED_FINALIZE_BUSY');
        }
      },
      onSendToAgentOverride: async (sid, _cid, _text, persistPrepRow) => {
        if (sid !== 'sess-b' || !pendingFailOnce) return null;
        pendingFailOnce = false;
        await persistPrepRow();
        return { kind: 'host-send', code: 'SEND_FAILED', message: 'network', ok: false };
      },
    });
    activeDisposers.push(() => hPending.dispose(true));
    seedTeam(hPending.rawDb, 'team-pend', 'lead-pend', [
      { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
    ]);
    await hPending.hub.setTeamLinks({
      teamId: 'team-pend',
      actor: 'lead',
      changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
    });
    hPending.setBusy('sess-b', true);
    await expect(
      hPending.hub.sendPeerMessage({
        senderSessionId: 'sess-a',
        recipientSessionId: 'sess-b',
        requestId: 'pend-1',
        body: 'PENDING_ACTIVE_TURN_BODY',
      }),
    ).rejects.toThrow('QUEUED_FINALIZE_BUSY');
    const pMsgId = (
      hPending.rawDb.prepare(`SELECT id FROM orca_team_messages WHERE team_id = 'team-pend' AND request_id = 'pend-1'`).get() as { id: string }
    ).id;
    const pRowBefore = await readMessageRecord(hPending.store, {
      teamId: 'team-pend',
      messageId: pMsgId,
      callerSessionId: 'sess-a',
      callerRole: 'worker',
    });
    expect(pRowBefore.message?.deliveryStatus).toBe('pending');
    hPending.setBusy('sess-b', false);
    await settleUntil(() => !pendingFailOnce && hPending.coordinator.getProjection('sess-b').error !== null, 'pending pre-handoff fail');
    const pRetry = await hPending.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'pend-1',
      body: 'PENDING_ACTIVE_TURN_BODY',
    });
    expect(pRetry.ok).toBe(true);
    if (pRetry.ok) {
      expect(pRetry.deduplicated).toBe(true);
      expect(pRetry.dispatchMode).toBe('queued');
      expect(pRetry.effectiveMessage.deliveryStatus).toBe('queued');
    }
    expect(hPending.deliveredTurns.get('sess-b')?.length ?? 0).toBe(0);
    await hPending.coordinator.retryLastError('sess-b');
    await settleUntil(() => (hPending.deliveredTurns.get('sess-b')?.length ?? 0) === 1, 'pending retry delivered');
    await settleUntil(
      () =>
        (
          hPending.rawDb
            .prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`)
            .get(pMsgId) as { delivery_status: string } | undefined
        )?.delivery_status === 'accepted',
      'pending retry accepted',
    );
    expect(hPending.deliveredTurns.get('sess-b')![0]!.text).toContain('PENDING_ACTIVE_TURN_BODY');

    for (const failDbMerge of [false, true]) {
      let mergeFailOnce = true;
      let blockDbMergeOnce = failDbMerge;
      const hMerge = createDesktopHubHarness({
        onWrapTx: (txArgs) => {
          if (blockDbMergeOnce && txArgs.action === 'mergeMessages') {
            blockDbMergeOnce = false;
            throw new Error('DB_MERGE_FAILED');
          }
        },
        onSendToAgentOverride: async (sid, _cid, _text, persistPrepRow) => {
          if (sid !== 'sess-b' || !mergeFailOnce) return null;
          mergeFailOnce = false;
          await persistPrepRow();
          return { kind: 'host-send', code: 'SEND_FAILED', message: 'network', ok: false };
        },
      });
      activeDisposers.push(() => hMerge.dispose(true));
      seedTeam(hMerge.rawDb, 'team-m', 'lead-m', [
        { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
        { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
      ]);
      await hMerge.hub.setTeamLinks({
        teamId: 'team-m',
        actor: 'lead',
        changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
      });
      hMerge.setBusy('sess-b', true);
      const m1 = await hMerge.hub.sendPeerMessage({
        senderSessionId: 'sess-a',
        recipientSessionId: 'sess-b',
        requestId: 'm-1',
        body: 'PART_ONE',
      });
      const m2 = await hMerge.hub.sendPeerMessage({
        senderSessionId: 'sess-a',
        recipientSessionId: 'sess-b',
        requestId: 'm-2',
        body: 'PART_TWO',
      });
      expect(m1.ok && m2.ok).toBe(true);
      if (!m1.ok || !m2.ok) throw new Error('expected m1 & m2 ok');
      if (failDbMerge) {
        const failedMerge = await hMerge.hub.mergePeerQueuedMessages({
          callerSessionId: 'sess-a',
          targetSessionId: 'sess-b',
          messageIds: [m1.message.id, m2.message.id],
          mergedBody: 'MERGED_BOTH_BODY',
        });
        expect(failedMerge.ok).toBe(false);
        hMerge.rawDb.prepare(`UPDATE orca_team_messages SET delivery_status = 'pending' WHERE id = ?`).run(m2.message.id);
      } else {
        const merged = await hMerge.hub.mergePeerQueuedMessages({
          callerSessionId: 'sess-a',
          targetSessionId: 'sess-b',
          messageIds: [m1.message.id, m2.message.id],
          mergedBody: 'MERGED_BOTH_BODY',
        });
        expect(merged.ok).toBe(true);
      }
      hMerge.setBusy('sess-b', false);
      await settleUntil(() => !mergeFailOnce && hMerge.coordinator.getProjection('sess-b').error !== null, `merged failDbMerge=${failDbMerge} failed`);
      expect(hMerge.coordinator.hasRetryablePeerDelivery('sess-b', m2.message.id)).toBe(true);
      const retryOrigB = await hMerge.hub.sendPeerMessage({
        senderSessionId: 'sess-a',
        recipientSessionId: 'sess-b',
        requestId: 'm-2',
        body: 'PART_TWO',
      });
      expect(retryOrigB.ok).toBe(true);
      if (retryOrigB.ok) {
        expect(retryOrigB.deduplicated).toBe(true);
        expect(retryOrigB.dispatchMode).toBe('queued');
      }
      await hMerge.coordinator.retryLastError('sess-b');
      await settleUntil(() => (hMerge.deliveredTurns.get('sess-b')?.length ?? 0) === 1, `merged failDbMerge=${failDbMerge} delivered`);
      await settleUntil(() => {
        const r1 = hMerge.rawDb
          .prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`)
          .get(m1.message.id) as { delivery_status: string } | undefined;
        const r2 = hMerge.rawDb
          .prepare(`SELECT delivery_status, merged_into_message_id FROM orca_team_messages WHERE id = ?`)
          .get(m2.message.id) as { delivery_status: string; merged_into_message_id: string | null } | undefined;
        return r1?.delivery_status === 'accepted' && r2?.delivery_status === 'merged' && r2.merged_into_message_id === m1.message.id;
      }, `merged failDbMerge=${failDbMerge} settled`);
      expect(hMerge.deliveredTurns.get('sess-b')![0]!.text).toContain('MERGED_BOTH_BODY');
    }

    for (const uncertainPersisted of [true, false]) {
      let uncertainOnce = true;
      const hUnc = createDesktopHubHarness({
        onSendToAgentOverride: async (sid, _cid, _text, persistPrepRow) => {
          if (sid !== 'sess-b' || !uncertainOnce) return null;
          uncertainOnce = false;
          if (uncertainPersisted) await persistPrepRow();
          const err = Object.assign(new Error('TURN_DISPATCH_UNCONFIRMED'), {
            name: 'TurnDispatchUnconfirmedError',
            code: 'TURN_DISPATCH_UNCONFIRMED',
          });
          throw err;
        },
      });
      activeDisposers.push(() => hUnc.dispose(true));
      seedTeam(hUnc.rawDb, 'team-unc', 'lead-unc', [
        { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
        { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
      ]);
      await hUnc.hub.setTeamLinks({
        teamId: 'team-unc',
        actor: 'lead',
        changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
      });
      hUnc.setBusy('sess-b', true);
      const uSent = await hUnc.hub.sendPeerMessage({
        senderSessionId: 'sess-a',
        recipientSessionId: 'sess-b',
        requestId: 'unc-1',
        body: 'UNCERTAIN_BODY',
      });
      expect(uSent.ok).toBe(true);
      if (!uSent.ok) throw new Error('expected uSent ok');
      hUnc.setBusy('sess-b', false);
      await settleUntil(() => !uncertainOnce && hUnc.coordinator.getProjection('sess-b').error !== null, `uncertain persisted=${uncertainPersisted}`);
      expect(hUnc.coordinator.hasRetryablePeerDelivery('sess-b', uSent.message.id)).toBe(false);
      expect(hUnc.coordinator.hasUncertainPeerDeliveryRecovery('sess-b', uSent.message.id)).toBe(true);
      const uRetry = await hUnc.hub.sendPeerMessage({
        senderSessionId: 'sess-a',
        recipientSessionId: 'sess-b',
        requestId: 'unc-1',
        body: 'UNCERTAIN_BODY',
      });
      expect(uRetry.ok).toBe(false);
      if (!uRetry.ok) expect(uRetry.errorCode).toBe('DELIVERY_UNKNOWN');
      await hUnc.coordinator.retryLastError('sess-b');
      await awaitAgentInputQueueSnapshotPersistence('sess-b');
      expect(hUnc.deliveredTurns.get('sess-b')?.length ?? 0).toBe(0);
    }

    let restartFailOnce = true;
    const hRestart1 = createDesktopHubHarness({
      onSendToAgentOverride: async (sid, _cid, _text, persistPrepRow) => {
        if (sid !== 'sess-b' || !restartFailOnce) return null;
        restartFailOnce = false;
        await persistPrepRow();
        return { kind: 'host-send', code: 'SEND_FAILED', message: 'network', ok: false };
      },
    });
    const restartTempDir = hRestart1.tempDir;
    const restartDbPath = hRestart1.dbPath;
    let restartDisposed = false;
    activeDisposers.push(async () => {
      if (!restartDisposed) await hRestart1.dispose(true);
      else fs.rmSync(restartTempDir, { recursive: true, force: true });
    });
    seedTeam(hRestart1.rawDb, 'team-rst', 'lead-rst', [
      { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
    ]);
    await hRestart1.hub.setTeamLinks({
      teamId: 'team-rst',
      actor: 'lead',
      changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
    });
    hRestart1.setBusy('sess-b', true);
    const rstSent = await hRestart1.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'rst-1',
      body: 'PREP_ONLY_AFTER_RESTART',
    });
    expect(rstSent.ok).toBe(true);
    if (!rstSent.ok) throw new Error('expected rstSent ok');
    hRestart1.setBusy('sess-b', false);
    await settleUntil(() => !restartFailOnce && hRestart1.coordinator.getProjection('sess-b').error !== null, 'restart prep written');
    await hRestart1.dispose(false);
    restartDisposed = true;

    const hRestart2 = createDesktopHubHarness({ dbPath: restartDbPath });
    activeDisposers.push(() => hRestart2.dispose(false));
    const retryAfterRestart = await hRestart2.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'rst-1',
      body: 'PREP_ONLY_AFTER_RESTART',
    });
    expect(retryAfterRestart.ok).toBe(false);
    if (!retryAfterRestart.ok) expect(retryAfterRestart.errorCode).toBe('DELIVERY_UNKNOWN');
    const rstFinal = await readMessageRecord(hRestart2.store, {
      teamId: 'team-rst',
      messageId: rstSent.message.id,
      callerSessionId: 'sess-a',
      callerRole: 'worker',
    });
    expect(rstFinal.message?.deliveryStatus).toBe('uncertain');

    let staleFailOnce = true;
    const hStale = createDesktopHubHarness({
      onSendToAgentOverride: async (sid, _cid, _text, persistPrepRow) => {
        if (sid !== 'sess-b' || !staleFailOnce) return null;
        staleFailOnce = false;
        await persistPrepRow();
        return { kind: 'host-send', code: 'SEND_FAILED', message: 'network', ok: false };
      },
    });
    activeDisposers.push(() => hStale.dispose(true));
    seedTeam(hStale.rawDb, 'team-stale', 'lead-stale', [
      { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
    ]);
    await hStale.hub.setTeamLinks({
      teamId: 'team-stale',
      actor: 'lead',
      changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
    });
    hStale.setBusy('sess-b', true);
    const staleSent = await hStale.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'stale-1',
      body: 'STALE_LINK_RECOVERY',
    });
    expect(staleSent.ok).toBe(true);
    if (!staleSent.ok) throw new Error('expected staleSent ok');
    hStale.setBusy('sess-b', false);
    await settleUntil(() => !staleFailOnce && hStale.coordinator.getProjection('sess-b').error !== null, 'stale link pre-handoff fail');
    hStale.rawDb.prepare(`UPDATE orca_team_links SET link_epoch = link_epoch + 1 WHERE team_id = 'team-stale'`).run();
    const staleRetry = await hStale.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'stale-1',
      body: 'STALE_LINK_RECOVERY',
    });
    expect(staleRetry.ok).toBe(false);
    if (!staleRetry.ok) expect(staleRetry.errorCode).toBe('LINK_EPOCH_MISMATCH');
    const staleRow = await readMessageRecord(hStale.store, {
      teamId: 'team-stale',
      messageId: staleSent.message.id,
      callerSessionId: 'sess-a',
      callerRole: 'worker',
    });
    expect(staleRow.message?.deliveryStatus).toBe('voided_disconnected');
    await hStale.coordinator.retryLastError('sess-b');
    await awaitAgentInputQueueSnapshotPersistence('sess-b');
    expect(hStale.deliveredTurns.get('sess-b')?.length ?? 0).toBe(0);

    const hConfirmed = createDesktopHubHarness();
    activeDisposers.push(() => hConfirmed.dispose(true));
    seedTeam(hConfirmed.rawDb, 'team-conf', 'lead-conf', [
      { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
    ]);
    await hConfirmed.hub.setTeamLinks({
      teamId: 'team-conf',
      actor: 'lead',
      changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
    });
    hConfirmed.setBusy('sess-b', true);
    const confSent = await hConfirmed.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'conf-1',
      body: 'CONFIRMED_STEER_CONTROL',
    });
    expect(confSent.ok).toBe(true);
    if (!confSent.ok) throw new Error('expected confSent ok');
    hConfirmed.rawDb
      .prepare(
        `INSERT INTO messages (id, session_id, client_id, role, content, agent_meta, created_at)
         VALUES (?, ?, ?, 'user', 'CONFIRMED_STEER_CONTROL', '{"delivery":"steer"}', ?)`,
      )
      .run(randomUUID(), 'sess-b', confSent.message.id, Date.now());
    const confRetry = await hConfirmed.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'conf-1',
      body: 'CONFIRMED_STEER_CONTROL',
    });
    expect(confRetry.ok).toBe(true);
    if (confRetry.ok) {
      expect(confRetry.effectiveMessage.deliveryStatus).toBe('accepted');
    }
    expect(hConfirmed.deliveredTurns.get('sess-b')?.length ?? 0).toBe(0);
  });

  it('audit c5e15e: blocks direct retry and restart re-dispatch on uncertain peer delivery without sender retry, preserves legacy non-peer retry, and recovers reclaimed unconsumed peer steer', async () => {
    for (const persisted of [false, true]) {
      for (const omitCallback of [false, true]) {
        for (const action of ['manual', 'sender-first', 'restart'] as const) {
          let engineCalls = 0;
          const h = createDesktopHubHarness({
            omitPeerDeliveryUncertainCallback: omitCallback,
            onSendToAgentOverride: async (sid, _cid, _text, persistPrepRow) => {
              if (sid !== 'sess-b') return null;
              engineCalls += 1;
              if (engineCalls > 1) return null;
              if (persisted) await persistPrepRow();
              throw Object.assign(new Error('TURN_DISPATCH_UNCONFIRMED'), {
                name: 'TurnDispatchUnconfirmedError',
                code: 'TURN_DISPATCH_UNCONFIRMED',
              });
            },
          });
          activeDisposers.push(() => h.dispose(true));
          seedTeam(h.rawDb, 'team-unc-direct', 'lead-unc-direct', [
            { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
            { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
          ]);
          await h.hub.setTeamLinks({
            teamId: 'team-unc-direct',
            actor: 'lead',
            changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
          });
          h.setBusy('sess-b', true);
          const sent = await h.hub.sendPeerMessage({
            senderSessionId: 'sess-a',
            recipientSessionId: 'sess-b',
            requestId: `unc-${persisted}-${omitCallback}-${action}`,
            body: 'UNCERTAIN_DIRECT_BODY',
          });
          expect(sent.ok).toBe(true);
          if (!sent.ok) throw new Error('expected sent ok');
          h.setBusy('sess-b', false);
          await settleUntil(
            () => engineCalls > 0 && h.coordinator.getProjection('sess-b').error !== null,
            `uncertain direct failed ${persisted}/${omitCallback}/${action}`,
          );
          await awaitAgentInputQueueSnapshotPersistence('sess-b');
          expect(h.coordinator.hasUncertainPeerDeliveryRecovery('sess-b', sent.message.id)).toBe(true);
          if (!omitCallback) {
            await settleUntil(
              () =>
                (
                  h.rawDb
                    .prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`)
                    .get(sent.message.id) as { delivery_status?: string } | undefined
                )?.delivery_status === 'uncertain',
              `db marked uncertain ${persisted}/${action}`,
            );
          }

          if (action === 'sender-first') {
            const senderRetry = await h.hub.sendPeerMessage({
              senderSessionId: 'sess-a',
              recipientSessionId: 'sess-b',
              requestId: `unc-${persisted}-${omitCallback}-${action}`,
              body: 'UNCERTAIN_DIRECT_BODY',
            });
            expect(senderRetry.ok).toBe(false);
            if (!senderRetry.ok) expect(senderRetry.errorCode).toBe('DELIVERY_UNKNOWN');
            const retryRes = await h.coordinator.retryLastErrorWithOutcome('sess-b');
            expect(retryRes.outcome).toBe('no-progress');
            expect(engineCalls).toBe(1);
            expect(h.deliveredTurns.get('sess-b')?.length ?? 0).toBe(0);
          } else if (action === 'manual') {
            const retryRes = await h.coordinator.retryLastErrorWithOutcome('sess-b');
            expect(retryRes.outcome).toBe('no-progress');
            expect(engineCalls).toBe(1);
            expect(h.deliveredTurns.get('sess-b')?.length ?? 0).toBe(0);
          } else {
            const dbPath = h.dbPath;
            await h.dispose(false);
            const h2 = createDesktopHubHarness({ dbPath });
            activeDisposers.push(() => h2.dispose(true));
            await h2.coordinator.ensureQueueRestored('sess-b');
            h2.coordinator.resume('sess-b');
            await awaitAgentInputQueueSnapshotPersistence('sess-b');
            expect(h2.deliveredTurns.get('sess-b')?.length ?? 0).toBe(0);
            const followUp = await h2.hub.sendPeerMessage({
              senderSessionId: 'sess-a',
              recipientSessionId: 'sess-b',
              requestId: `follow-${persisted}-${omitCallback}`,
              body: 'INDEPENDENT_FOLLOW_UP',
            });
            expect(followUp.ok).toBe(true);
            await settleUntil(
              () => (h2.deliveredTurns.get('sess-b') ?? []).some((t) => t.text.includes('INDEPENDENT_FOLLOW_UP')),
              `follow-up delivered ${persisted}/${omitCallback}`,
            );
            expect(
              (h2.deliveredTurns.get('sess-b') ?? []).some((t) => t.text.includes('UNCERTAIN_DIRECT_BODY')),
            ).toBe(false);
          }
        }
      }
    }

    let legacyCalls = 0;
    const hLegacy = createDesktopHubHarness({
      onSendToAgentOverride: async (sid, _cid, _text, persistPrepRow) => {
        if (sid !== 'sess-legacy') return null;
        legacyCalls += 1;
        if (legacyCalls > 1) return null;
        await persistPrepRow();
        throw Object.assign(new Error('TURN_DISPATCH_UNCONFIRMED'), {
          name: 'TurnDispatchUnconfirmedError',
          code: 'TURN_DISPATCH_UNCONFIRMED',
        });
      },
    });
    activeDisposers.push(() => hLegacy.dispose(true));
    seedSession(hLegacy.rawDb, 'sess-legacy');
    hLegacy.coordinator.enqueue('sess-legacy', {
      clientId: 'legacy-non-peer-1',
      text: 'LEGACY_USER_MSG',
      persistedContent: 'LEGACY_USER_MSG',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      permissionMode: 'default',
      workingDir: '/tmp/orca-pr3',
      chatMessage: {
        clientId: 'legacy-non-peer-1',
        role: 'user',
        content: 'LEGACY_USER_MSG',
        createdAt: new Date().toISOString(),
      },
      createOpts: {
        agentKind: 'claude-code',
        workingDir: '/tmp/orca-pr3',
        model: 'claude-sonnet-4-6',
        permissionMode: 'default',
      },
    });
    await settleUntil(
      () => legacyCalls === 1 && hLegacy.coordinator.getProjection('sess-legacy').error !== null,
      'legacy unconfirmed failed',
    );
    const legacyRetry = await hLegacy.coordinator.retryLastErrorWithOutcome('sess-legacy');
    expect(legacyRetry.outcome).toBe('resumed');
    await settleUntil(() => (hLegacy.deliveredTurns.get('sess-legacy')?.length ?? 0) === 1, 'legacy retried');

    for (const mode of ['resume', 'disconnect', 'restart'] as const) {
      const hRec = createDesktopHubHarness();
      activeDisposers.push(() => hRec.dispose(true));
      seedTeam(hRec.rawDb, 'team-reclaim', 'lead-reclaim', [
        { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
        { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
      ]);
      await hRec.hub.setTeamLinks({
        teamId: 'team-reclaim',
        actor: 'lead',
        changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
      });
      hRec.setBusy('sess-b', true);
      const steerSent = await hRec.hub.sendPeerMessage({
        senderSessionId: 'sess-a',
        recipientSessionId: 'sess-b',
        requestId: `reclaim-${mode}`,
        delivery: 'steer',
        body: `RECLAIM_STEER_${mode}`,
      });
      expect(steerSent.ok).toBe(true);
      if (!steerSent.ok) throw new Error('expected steerSent ok');
      expect(steerSent.dispatchMode).toBe('steered');
      const uuids = hRec.steeredUuids.get('sess-b') ?? [];
      expect(uuids).toHaveLength(1);
      expect(
        (
          hRec.rawDb
            .prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`)
            .get(steerSent.message.id) as { delivery_status?: string } | undefined
        )?.delivery_status,
      ).toBe('accepted');

      await hRec.coordinator.stop('sess-b', { keepQueue: true, pauseQueue: true });
      hRec.coordinator.reclaimDiscardedSteers('sess-b', uuids);
      await settleUntil(
        () =>
          (
            hRec.rawDb
              .prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`)
              .get(steerSent.message.id) as { delivery_status?: string } | undefined
          )?.delivery_status === 'queued',
        `reclaimed steer reverted to queued (${mode})`,
      );
      await awaitAgentInputQueueSnapshotPersistence('sess-b');

      if (mode === 'resume') {
        hRec.setBusy('sess-b', false);
        hRec.coordinator.resume('sess-b');
        await settleUntil(
          () => (hRec.deliveredTurns.get('sess-b') ?? []).some((t) => t.clientId === steerSent.message.id),
          'reclaimed steer delivered on resume',
        );
        expect(
          (
            hRec.rawDb
              .prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`)
              .get(steerSent.message.id) as { delivery_status?: string } | undefined
          )?.delivery_status,
        ).toBe('accepted');
      } else if (mode === 'disconnect') {
        await hRec.hub.setTeamLinks({
          teamId: 'team-reclaim',
          actor: 'lead',
          changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'disconnect' }],
        });
        hRec.setBusy('sess-b', false);
        hRec.coordinator.resume('sess-b');
        await awaitAgentInputQueueSnapshotPersistence('sess-b');
        expect(hRec.deliveredTurns.get('sess-b')?.length ?? 0).toBe(0);
        expect(
          (
            hRec.rawDb
              .prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`)
              .get(steerSent.message.id) as { delivery_status?: string } | undefined
          )?.delivery_status,
        ).toBe('voided_disconnected');
      } else {
        const dbPath = hRec.dbPath;
        await hRec.dispose(false);
        const hRec2 = createDesktopHubHarness({ dbPath });
        activeDisposers.push(() => hRec2.dispose(true));
        await hRec2.coordinator.ensureQueueRestored('sess-b');
        hRec2.coordinator.resume('sess-b');
        await settleUntil(
          () => (hRec2.deliveredTurns.get('sess-b') ?? []).some((t) => t.clientId === steerSent.message.id),
          'reclaimed steer delivered after restart',
        );
        expect(
          (
            hRec2.rawDb
              .prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`)
              .get(steerSent.message.id) as { delivery_status?: string } | undefined
          )?.delivery_status,
        ).toBe('accepted');
      }
    }
  });

  it('isolates uncertain peer turn failures so queued normal input drains once when idle without lifting pause, hold, live-busy, or definite-fail FIFO', async () => {
    const makeNormalInput = (clientId: string, text: string): AgentInputQueuedMessage => ({
      clientId,
      text,
      persistedContent: text,
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      permissionMode: 'default',
      workingDir: '/tmp/orca-pr3-desktop',
      chatMessage: {
        clientId,
        role: 'user',
        content: text,
        createdAt: new Date().toISOString(),
      },
      createOpts: {
        agentKind: 'claude-code',
        workingDir: '/tmp/orca-pr3-desktop',
        model: 'claude-sonnet-4-6',
        permissionMode: 'default',
      },
    });

    for (const persisted of [false, true]) {
      let aAttempts = 0;
      let liveStillRunning = false;
      const h = createDesktopHubHarness({
        isLiveTurnRunning: (sid) => (sid === 'sess-b' ? liveStillRunning : false),
        onSendToAgentOverride: async (sessionId, clientId, _text, persistPrepRow) => {
          if (sessionId === 'sess-b' && clientId.startsWith('otm_')) {
            aAttempts += 1;
            liveStillRunning = true;
            if (persisted) await persistPrepRow();
            throw Object.assign(new Error('TURN_DISPATCH_UNCONFIRMED'), {
              name: 'TurnDispatchUnconfirmedError',
              code: 'TURN_DISPATCH_UNCONFIRMED',
            });
          }
          return null;
        },
      });
      activeDisposers.push(() => h.dispose(true));
      seedTeam(h.rawDb, 'team-iso', 'lead-iso', [
        { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
        { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
      ]);
      await h.hub.setTeamLinks({
        teamId: 'team-iso',
        actor: 'lead',
        changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
      });
      h.setBusy('sess-b', true);
      const sentA = await h.hub.sendPeerMessage({
        senderSessionId: 'sess-a',
        recipientSessionId: 'sess-b',
        requestId: `iso-a-${persisted}`,
        body: 'ISO_A',
      });
      expect(sentA.ok).toBe(true);
      if (!sentA.ok) throw new Error('expected queued peer A');
      h.coordinator.enqueue('sess-b', makeNormalInput('user-b', 'USER_B'));
      h.setBusy('sess-b', false);
      await settleUntil(() => aAttempts === 1 && h.coordinator.getProjection('sess-b').error !== null, 'A uncertain fail');
      expect((h.deliveredTurns.get('sess-b') ?? []).filter((t) => t.clientId === 'user-b')).toHaveLength(0);
      h.coordinator.resume('sess-b');
      await awaitAgentInputQueueSnapshotPersistence('sess-b');
      expect((h.deliveredTurns.get('sess-b') ?? []).filter((t) => t.clientId === 'user-b')).toHaveLength(0);

      liveStillRunning = false;
      h.coordinator.onExternalTurnSettled('sess-b');
      await settleUntil(
        () => (h.deliveredTurns.get('sess-b') ?? []).some((t) => t.clientId === 'user-b'),
        `B drains once when live session settles (${persisted})`,
      );
      expect((h.deliveredTurns.get('sess-b') ?? []).filter((t) => t.clientId === 'user-b')).toHaveLength(1);
      expect(aAttempts).toBe(1);
      expect(await h.coordinator.checkPeerDeliveryReceipt('sess-b', sentA.message.id)).toBe('uncertain');
      const retrySender = await h.hub.sendPeerMessage({
        senderSessionId: 'sess-a',
        recipientSessionId: 'sess-b',
        requestId: `iso-a-${persisted}`,
        body: 'ISO_A',
      });
      expect(retrySender.ok).toBe(false);
      if (!retrySender.ok) expect(retrySender.errorCode).toBe('DELIVERY_UNKNOWN');

      h.coordinator.enqueue('sess-b', makeNormalInput('user-c', 'USER_C'));
      await settleUntil(
        () => (h.deliveredTurns.get('sess-b') ?? []).some((t) => t.clientId === 'user-c'),
        `C enqueued after A also drains (${persisted})`,
      );
      expect(await h.coordinator.checkPeerDeliveryReceipt('sess-b', sentA.message.id)).toBe('uncertain');
      expect(aAttempts).toBe(1);
    }

    let negAttempts = 0;
    const hNeg = createDesktopHubHarness({
      onSendToAgentOverride: async (sessionId, clientId) => {
        if (sessionId === 'sess-b' && clientId.startsWith('otm_') && negAttempts === 0) {
          negAttempts += 1;
          throw Object.assign(new Error('TURN_DISPATCH_UNCONFIRMED'), {
            name: 'TurnDispatchUnconfirmedError',
            code: 'TURN_DISPATCH_UNCONFIRMED',
          });
        }
        return null;
      },
    });
    activeDisposers.push(() => hNeg.dispose(true));
    seedTeam(hNeg.rawDb, 'team-neg', 'lead-neg', [
      { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
    ]);
    await hNeg.hub.setTeamLinks({
      teamId: 'team-neg',
      actor: 'lead',
      changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
    });
    hNeg.setBusy('sess-b', true);
    await hNeg.hub.sendPeerMessage({
      senderSessionId: 'sess-a',
      recipientSessionId: 'sess-b',
      requestId: 'neg-a',
      body: 'NEG_A',
    });
    hNeg.coordinator.enqueue('sess-b', makeNormalInput('held-b', 'HELD_B'));
    hNeg.coordinator.hold('sess-b', 'held-b');
    hNeg.setBusy('sess-b', false);
    await settleUntil(() => negAttempts === 1 && hNeg.coordinator.getProjection('sess-b').error !== null, 'neg A fail');
    await awaitAgentInputQueueSnapshotPersistence('sess-b');
    expect((hNeg.deliveredTurns.get('sess-b') ?? []).filter((t) => t.clientId === 'held-b')).toHaveLength(0);
    hNeg.coordinator.releaseHold('sess-b', 'held-b');
    await settleUntil(
      () => (hNeg.deliveredTurns.get('sess-b') ?? []).some((t) => t.clientId === 'held-b'),
      'held B drains after explicit release',
    );
    expect(negAttempts).toBe(1);
  });

  it('recovers unconsumed steer across goal-stop, slow/failed delete, and crash-before-delete without touching later turns, later steers, or read-only checks', async () => {
    for (const mode of ['goal-stop', 'failed-delete-reopen', 'resteer-stale-and-readonly'] as const) {
      let rewindCalls = 0;
      let failRewind = mode === 'failed-delete-reopen';
      let freezeSnapshot = false;
      const h = createDesktopHubHarness({
        onBeforeSaveSnapshot: async () => {
          if (freezeSnapshot) throw new Error('frozen snapshot for crash test');
        },
        onRewindPersistedUserMessage: async () => {
          rewindCalls += 1;
          if (failRewind) throw new Error('Message persistence is paused');
          return false;
        },
      });
      activeDisposers.push(() => h.dispose(true));
      seedTeam(h.rawDb, `team-ce-${mode}`, `lead-ce-${mode}`, [
        { workerId: 'w-a', sessionId: 'sess-a', label: 'Alice' },
        { workerId: 'w-b', sessionId: 'sess-b', label: 'Bob' },
      ]);
      await h.hub.setTeamLinks({
        teamId: `team-ce-${mode}`,
        actor: 'lead',
        changes: [{ memberASessionId: 'sess-a', memberBSessionId: 'sess-b', action: 'connect' }],
      });
      h.setBusy('sess-b', true);
      const sent = await h.hub.sendPeerMessage({
        senderSessionId: 'sess-a',
        recipientSessionId: 'sess-b',
        requestId: `ce-${mode}`,
        delivery: 'steer',
        body: `STEER_${mode}`,
      });
      expect(sent.ok).toBe(true);
      if (!sent.ok) throw new Error('expected steer');
      const u1 = h.steeredUuids.get('sess-b')!.at(-1)!;
      await h.coordinator.stop('sess-b', { keepQueue: true, pauseQueue: mode !== 'goal-stop' });
      h.coordinator.reclaimDiscardedSteers('sess-b', [u1]);

      if (mode === 'goal-stop') {
        h.setBusy('sess-b', false);
        await settleUntil(
          () => (h.deliveredTurns.get('sess-b') ?? []).some((t) => t.clientId === sent.message.id),
          'goal-stop waits for retraction and delivers once',
        );
        expect((h.deliveredTurns.get('sess-b') ?? []).filter((t) => t.clientId === sent.message.id)).toHaveLength(1);
        const tomb = h.rawDb
          .prepare(`SELECT role FROM messages WHERE session_id = 'sess-b' AND client_id = ? AND role = 'message_tombstone'`)
          .all(sent.message.id);
        expect(tomb).toHaveLength(0);
      } else if (mode === 'failed-delete-reopen') {
        await awaitAgentInputQueueSnapshotPersistence('sess-b');
        h.setBusy('sess-b', false);
        h.coordinator.resume('sess-b');
        await settleUntil(() => h.coordinator.getProjection('sess-b').error !== null, 'failed delete preserves item');
        expect(h.coordinator.getQueueControlSnapshot('sess-b').pendingQueue.some((q) => q.clientId === sent.message.id)).toBe(true);

        const rewindCallsBeforeRead = rewindCalls;
        expect(await h.coordinator.checkPeerDeliveryReceipt('sess-b', sent.message.id)).toBe('absent');
        const listed = await h.hub.listTeamMessages({ teamId: `team-ce-${mode}`, callerSessionId: 'sess-a' });
        expect(listed.ok).toBe(true);
        expect(rewindCalls).toBe(rewindCallsBeforeRead);

        const dbPath = h.dbPath;
        await h.dispose(false);
        const h2 = createDesktopHubHarness({ dbPath });
        activeDisposers.push(() => h2.dispose(true));
        await h2.coordinator.ensureQueueRestored('sess-b');
        expect(h2.coordinator.getQueueControlSnapshot('sess-b').pendingQueue.some((q) => q.clientId === sent.message.id)).toBe(true);
        h2.coordinator.resume('sess-b');
        await settleUntil(
          () => (h2.deliveredTurns.get('sess-b') ?? []).some((t) => t.clientId === sent.message.id),
          'reopen finishes retraction and delivers once',
        );
        expect((h2.deliveredTurns.get('sess-b') ?? []).filter((t) => t.clientId === sent.message.id)).toHaveLength(1);
      } else {
        await settleUntil(
          () =>
            (
              h.rawDb
                .prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`)
                .get(sent.message.id) as { delivery_status?: string } | undefined
            )?.delivery_status === 'queued',
          'reclaimed steer settled before resteer',
        );
        await awaitAgentInputQueueSnapshotPersistence('sess-b');
        freezeSnapshot = true;
        h.setBusy('sess-b', true);
        const queuedItem = h.coordinator.getQueueControlSnapshot('sess-b').pendingQueue[0]!;
        const resteered = await h.coordinator.steer('sess-b', queuedItem, { removeFromQueue: true });
        expect(resteered).toBe(true);
        const u2 = h.steeredUuids.get('sess-b')!.at(-1)!;
        expect(u2).not.toBe(u1);
        const dbPath = h.dbPath;
        await h.dispose(false);
        const h2 = createDesktopHubHarness({ dbPath });
        activeDisposers.push(() => h2.dispose(true));
        await h2.coordinator.ensureQueueRestored('sess-b');
        expect(h2.coordinator.getQueueControlSnapshot('sess-b').pendingQueue).toHaveLength(0);
        h2.coordinator.resume('sess-b');
        await awaitAgentInputQueueSnapshotPersistence('sess-b');
        expect(h2.deliveredTurns.get('sess-b') ?? []).toHaveLength(0);
        const steerRow = h2.rawDb
          .prepare(`SELECT json_extract(agent_meta, '$.uuid') AS uuid FROM messages WHERE session_id = 'sess-b' AND client_id = ? AND role = 'user'`)
          .get(sent.message.id) as { uuid?: string } | undefined;
        expect(steerRow?.uuid).toBe(u2);
      }
    }
  });

  it('preserves fail-closed handling for uncertain non-peer batches without exposing unsafe queue-head retry', async () => {
    for (const mode of ['thrown-unconfirmed', 'not-dispatched-unconfirmed'] as const) {
      let sendCalls = 0;
      let lastSentText = '';
      let busy = true;
      const rejectedClientIds: string[] = [];
      const coordinator = new AgentInputCoordinator({
        isTurnRunning: () => busy,
        hasPendingInteraction: () => false,
        getSdkSessionId: async () => 'sdk-nonpeer-batch',
        getAgentKind: () => 'claude-code',
        closeSessionForRebuild: async () => undefined,
        getTurnSessionIdentity: () => ({ id: 'sess-nonpeer-batch' }),
        getTurnGeneration: () => 1,
        supportsSameTurnSteer: () => false,
        emitProjection: () => undefined,
        sendToAgent: async (_sid, msg, _createOpts, sendOpts) => {
          sendCalls += 1;
          lastSentText = typeof msg === 'string' ? msg : JSON.stringify(msg);
          if (mode === 'thrown-unconfirmed') {
            throw Object.assign(new Error('transport dropped mid-batch'), {
              name: 'TurnDispatchUnconfirmedError',
              code: 'TURN_DISPATCH_UNCONFIRMED',
            });
          }
          const attempt = (sendOpts as Record<symbol, { handedToVendor: boolean; accepted: boolean }>)[QUEUED_TURN_BATCH_ATTEMPT];
          if (attempt) attempt.handedToVendor = true;
          return {
            kind: 'send-failed',
            dispatched: false,
            error: 'provider stream dropped after handoff',
            reason: 'TURN_DISPATCH_UNCONFIRMED',
          } as never;
        },
        steerToAgent: async () => undefined,
        createUserMessage: async () => ({ id: randomUUID() }) as never,
        touchUserSend: async () => undefined,
        abortSession: async () => undefined,
        onRejectedUserTurn: (_sid, item) => {
          rejectedClientIds.push(item.clientId);
        },
      });
      const baseOpts = {
        id: 'sess-nonpeer-batch',
        agentKind: 'claude-code' as const,
        workingDir: '/tmp/orca-pr3',
        model: 'claude-sonnet-4-6',
        permissionMode: 'default' as const,
      };
      await coordinator.ensureQueueRestored('sess-nonpeer-batch');
      const sessionOrigin = {
        kind: 'session' as const,
        senderSessionId: 'caller-sess',
        senderSessionTitle: 'Caller',
        displayText: 'Ordinary session batch item',
      };
      coordinator.enqueue('sess-nonpeer-batch', {
        clientId: 'np-batch-1',
        text: 'First ordinary session batch item',
        persistedContent: JSON.stringify({ text: 'First ordinary session batch item' }),
        chatMessage: {
          clientId: 'np-batch-1',
          role: 'user',
          content: 'First ordinary session batch item',
          createdAt: new Date(1_700_000_001_000).toISOString(),
        },
        model: 'claude-sonnet-4-6',
        effort: 'medium',
        permissionMode: 'default',
        workingDir: '/tmp/orca-pr3',
        createOpts: baseOpts,
        origin: sessionOrigin,
      });
      coordinator.enqueue('sess-nonpeer-batch', {
        clientId: 'np-batch-2',
        text: 'Second ordinary session batch item',
        persistedContent: JSON.stringify({ text: 'Second ordinary session batch item' }),
        chatMessage: {
          clientId: 'np-batch-2',
          role: 'user',
          content: 'Second ordinary session batch item',
          createdAt: new Date(1_700_000_001_001).toISOString(),
        },
        model: 'claude-sonnet-4-6',
        effort: 'medium',
        permissionMode: 'default',
        workingDir: '/tmp/orca-pr3',
        createOpts: baseOpts,
        origin: sessionOrigin,
      });

      busy = false;
      coordinator.onTurnEvent('sess-nonpeer-batch', 'done');
      await settleUntil(
        () => sendCalls === 1 && !coordinator.getProjection('sess-nonpeer-batch').turnInProgress,
        () => `batch ${mode} settled (sendCalls=${sendCalls}, proj=${JSON.stringify(coordinator.getProjection('sess-nonpeer-batch'))})`,
      );

      expect(lastSentText).toContain('First ordinary session batch item');
      expect(lastSentText).toContain('Second ordinary session batch item');
      const snap = coordinator.getQueueControlSnapshot('sess-nonpeer-batch');
      const proj = coordinator.getProjection('sess-nonpeer-batch');
      expect(snap.pendingQueue).toHaveLength(0);
      expect(proj.recovery).toBeNull();
      expect(proj.error).toBeTruthy();
      expect(rejectedClientIds).toEqual(['np-batch-1', 'np-batch-2']);

      const retryRes = await coordinator.retryLastErrorWithOutcome('sess-nonpeer-batch');
      expect(retryRes.outcome).toBe('superseded');
      expect(retryRes.projection.recovery).toBeNull();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(sendCalls).toBe(1);
      coordinator.clearSession('sess-nonpeer-batch');
    }
  });
});
