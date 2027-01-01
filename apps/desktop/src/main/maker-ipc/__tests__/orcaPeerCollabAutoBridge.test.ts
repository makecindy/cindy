import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterAll, afterEach, beforeAll, describe, expect, it as vitestIt } from 'vitest';
import {
  isOrcaPeerDeliveryItem,
  resolveOrcaPeerClosureNoticeClientId,
  resolveOrcaPeerHostNoticeClientId,
  resolveOrcaReviewNoticeClientId,
  type AgentInputQueuedMessage,
} from '../../../shared/agentInputQueue.js';
import { CONTINUE_AFTER_ERROR_PROMPT } from '../../../shared/interruptedTurn.js';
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
  type OrcaPeerCollabTxResult,
} from '../../localDb/worker/opHandlers/orcaPeerCollabTx.js';
import { AgentInputCoordinator } from '../agent-input-coordinator.desktop.js';
import { AutoResumeBookkeeping } from '../autoResumeBookkeeping.js';
import {
  createOrcaInterAgentDispatcher,
  type DispatchOrcaInterAgentMessageResult,
} from '../orcaInterAgentDispatcher.js';
import { createOrcaWorkerReportQueue } from '../orcaWorkerReportQueue.js';
import {
  createDbOrcaTeamResolvers,
  createOrcaPeerCollabHub,
  type OrcaPeerCollabHub,
} from '../orcaPeerCollabHub.js';
import {
  createOrcaTeamService,
  type OrcaTeamService,
  type OrcaWorkerRecordSnapshot,
  type OrcaWorkerStatus,
} from '../orcaTeamService.js';
import type { ActiveTurnDeliveredSnapshot } from '../orcaTurnAttribution.js';

type Disposer = () => Promise<void>;

const testDisposers = new AsyncLocalStorage<Disposer[]>();
const disposers = {
  push: (dispose: Disposer): void => {
    testDisposers.getStore()!.push(dispose);
  },
};
let currentTest: { body: Promise<void>; disposers: Disposer[] } | null = null;

function it(name: string, body: () => Promise<void>): void {
  vitestIt(name, () => {
    const ownDisposers: Disposer[] = [];
    const running = testDisposers.run(ownDisposers, body);
    currentTest = { body: running, disposers: ownDisposers };
    return running;
  });
}

async function disposeTest(test: { body: Promise<void>; disposers: Disposer[] }): Promise<void> {
  await Promise.allSettled([test.body]);
  const failures: unknown[] = [];
  while (test.disposers.length > 0) {
    await test.disposers.pop()!().catch((error: unknown) => failures.push(error));
  }
  if (failures.length > 0) throw new AggregateError(failures, 'test teardown failed');
}

async function settleUntil(
  check: () => boolean | Promise<boolean>,
  label: string | (() => string),
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!(await check())) {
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

function openScenarioSqlite(filePath: string): Database.Database {
  const rawDb = new Database(filePath);
  rawDb.pragma('journal_mode = WAL');
  rawDb.pragma('synchronous = OFF');
  loadSqliteVec(rawDb);
  rawDb.pragma('foreign_keys = ON');
  return rawDb;
}

function createMigratedSqlite(filePath: string) {
  const freshCopy = !fs.existsSync(filePath) && sharedTemplateDbPath && fs.existsSync(sharedTemplateDbPath);
  if (freshCopy) {
    fs.copyFileSync(sharedTemplateDbPath!, filePath);
  }
  const rawDb = openScenarioSqlite(filePath);
  if (!freshCopy) {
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

function seedSession(
  rawDb: Database.Database,
  id: string,
  opts?: { orcaRole?: 'lead' | 'worker' | null; status?: string },
) {
  const now = Date.now();
  rawDb
    .prepare(
      `INSERT INTO sessions
        (id, title, working_dir, model, effort, permission_mode, status, agent_kind, source, workspace_kind, orca_role, created_at, updated_at)
       VALUES (?, ?, '/tmp/orca-pr4', 'claude-sonnet-4-6', 'medium', 'default', ?, 'cc', 'desktop', 'project', ?, ?, ?)`,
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
         VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
      )
      .run(w.workerId, teamId, w.sessionId, w.status ?? 'idle', w.label, w.role ?? w.label, now, now);
  }
}

interface DesktopPr4HarnessOptions {
  enabled?: boolean;
  dbPath?: string;
  pendingConfirmationRetryMs?: number;
  isActiveContext?: () => boolean;
  hasAssistantProgressAfter?: (sessionId: string, userClientId: string) => Promise<boolean>;
  onResumableTurnError?: NonNullable<ConstructorParameters<typeof AgentInputCoordinator>[0]['onResumableTurnError']>;
  onWrapTx?: (args: OrcaPeerCollabTxArgs) => void | OrcaPeerCollabTxResult | Promise<void | OrcaPeerCollabTxResult>;
  onResolveTeamContext?: (sessionId: string) => void | Promise<void>;
  onSteerToAgent?: (sessionId: string, text: string, sendOpts: Record<string, unknown>) => void | Promise<void>;
  onDispatchHostNotice?: (params: {
    clientId: string;
    targetSessionId: string;
    rawContent: string;
    agentText: string;
  }) => void | DispatchOrcaInterAgentMessageResult | Promise<void | DispatchOrcaInterAgentMessageResult>;
  sendAutoBridgeOverride?: (params: {
    leadSessionId: string;
    message: string;
    workerId: string;
    reportClientId?: string;
    sourceMessageClientId?: string;
  }) => Promise<{ accepted: boolean; reportRejected?: true; deliveryUnknown?: true }>;
  onSendToAgentOverride?: (
    sessionId: string,
    clientId: string,
    text: string,
    persistPrepRow: () => Promise<void>,
  ) => Promise<Awaited<ReturnType<ConstructorParameters<typeof AgentInputCoordinator>[0]['sendToAgent']>> | null>;
  hasSendToSessionLock?: (sessionId: string) => boolean;
  wireReviewDiscardReconcile?: boolean;
  skipPeerDiscardReconcile?: boolean;
  onCloseWorkerSessionIfIdle?: (sessionId: string) => Promise<boolean>;
}

function createDesktopPr4Harness(opts: DesktopPr4HarnessOptions = {}) {
  const tempDir = opts.dbPath ? path.dirname(opts.dbPath) : fs.mkdtempSync(path.join(os.tmpdir(), 'orca-pr4-desktop-'));
  const dbPath = opts.dbPath ?? path.join(tempDir, 'pr4.sqlite');
  const { rawDb, client } = createMigratedSqlite(dbPath);
  setCurrentDbClient(client, 'desktop-pr4-test');

  let enabled = opts.enabled ?? true;
  const txLog: string[] = [];
  const graphReadStats: Array<{ mode: string; rows: number; bodyBytes: number }> = [];
  const sendOptionsLog: Array<{ sid: string; clientId: string; toolsDisabled: boolean | undefined; path: 'direct' | 'queued' }> = [];
  const store = createOrcaPeerCollabStore(async (txArgs) => {
    txLog.push(txArgs.action);
    if (opts.onWrapTx) {
      const override = await opts.onWrapTx(txArgs);
      if (override !== undefined) return override;
    }
    const res = runOrcaPeerCollabTransaction(rawDb, txArgs);
    if (txArgs.action === 'listTeamPeerGraph' && res.ok) {
      const msgs = res.messages ?? [];
      graphReadStats.push({
        mode: txArgs.mode ?? 'full',
        rows: msgs.length,
        bodyBytes: msgs.reduce((sum, m) => sum + m.body.length, 0),
      });
    }
    return res;
  });

  const busySessions = new Set<string>();
  const turnGenerations = new Map<string, number>();
  const sessionInstanceIds = new Map<string, string>();
  const manualInterrupts = new Map<string, { markedAt: number; reason: string }>();
  const deliveredTurns = new Map<string, Array<{ clientId: string; text: string; turnGeneration: number; mode: 'turn' | 'steer' }>>();
  const leadReportsSettled: string[] = [];
  const autoBridgeCalls: Array<{
    leadSessionId: string;
    message: string;
    workerId: string;
    reportClientId?: string;
    sourceMessageClientId?: string;
  }> = [];
  const lastDeliveredSnapshots = new Map<string, ActiveTurnDeliveredSnapshot>();

  const instanceIdOf = (sid: string): string => {
    let inst = sessionInstanceIds.get(sid);
    if (!inst) {
      inst = `inst-${sid}`;
      sessionInstanceIds.set(sid, inst);
    }
    return inst;
  };
  const generationOf = (sid: string): number => turnGenerations.get(sid) ?? 1;
  const bumpGeneration = (sid: string): number => {
    const next = generationOf(sid) + 1;
    turnGenerations.set(sid, next);
    return next;
  };

  const persistUserMessage = async (
    sessionId: string,
    message: { clientId: string; content: string; agentMeta?: unknown },
  ) => {
    const now = Date.now();
    rawDb
      .prepare(
        `INSERT OR IGNORE INTO messages (id, session_id, client_id, role, content, agent_meta, created_at)
         VALUES (?, ?, ?, 'user', ?, ?, ?)`,
      )
      .run(
        `msg_${randomUUID().slice(0, 12)}`,
        sessionId,
        message.clientId,
        message.content,
        message.agentMeta ? JSON.stringify(message.agentMeta) : null,
        now,
      );
  };

  const backgroundWork = new Set<Promise<void>>();
  const backgroundFailures: unknown[] = [];
  const trackBackgroundWork = (work: Promise<unknown>): void => {
    const settled = work.then(
      () => undefined,
      (error: unknown) => {
        backgroundFailures.push(error);
      },
    );
    backgroundWork.add(settled);
    void settled.then(() => backgroundWork.delete(settled));
  };

  let hub!: OrcaPeerCollabHub;
  let team!: OrcaTeamService;
  let dispatcher!: ReturnType<typeof createOrcaInterAgentDispatcher>;

  const liveSessions = new Map<string, {
    id: string;
    instanceId: string;
    agentKind: 'claude-code';
    isTurnRunning: () => boolean;
    getTurnGeneration: () => number;
    capabilities: { sameTurnSteer: { supported: boolean } };
    send: (
      msg: { type: 'user'; content: string },
      sendOpts?: { clientId?: string; persistUserMessage?: { clientId?: string; onPersisted?: () => void }; onPersisted?: () => void; onAccepted?: () => void },
    ) => Promise<{ accepted: true }>;
    steer: (
      msg: { type: 'user'; content: string },
      sendOpts?: Record<string, unknown>,
    ) => Promise<{ ok: true; messageUuid?: string }>;
  }>();

  const ensureLiveSession = (sid: string) => {
    let sess = liveSessions.get(sid);
    if (sess) return sess;
    const inst = instanceIdOf(sid);
    sess = {
      id: sid,
      instanceId: inst,
      agentKind: 'claude-code',
      isTurnRunning: () => busySessions.has(sid),
      getTurnGeneration: () => generationOf(sid),
      capabilities: { sameTurnSteer: { supported: true } },
      send: async (msg, sendOpts) => {
        const clientId = sendOpts?.persistUserMessage?.clientId ?? sendOpts?.clientId ?? `direct_${randomUUID().slice(0, 8)}`;
        const gen = bumpGeneration(sid);
        busySessions.add(sid);
        await persistUserMessage(sid, { clientId, content: msg.content });
        sendOpts?.onAccepted?.();
        sendOpts?.onPersisted?.();
        sendOpts?.persistUserMessage?.onPersisted?.();
        const list = deliveredTurns.get(sid) ?? [];
        list.push({ clientId, text: msg.content, turnGeneration: gen, mode: 'turn' });
        deliveredTurns.set(sid, list);
        return { accepted: true as const };
      },
      steer: async (msg, sendOpts) => {
        const text = typeof msg === 'string' ? msg : String(msg.content);
        if (opts.onSteerToAgent) {
          await opts.onSteerToAgent(sid, text, sendOpts ?? {});
        }
        const messageUuid = typeof sendOpts?.messageUuid === 'string' ? sendOpts.messageUuid : `steer_${randomUUID().slice(0, 8)}`;
        const clientId = typeof sendOpts?.clientId === 'string' ? sendOpts.clientId : messageUuid;
        await persistUserMessage(sid, { clientId, content: text, agentMeta: { uuid: messageUuid, delivery: 'steer' } });
        const list = deliveredTurns.get(sid) ?? [];
        list.push({ clientId, text, turnGeneration: generationOf(sid), mode: 'steer' });
        deliveredTurns.set(sid, list);
        return { ok: true as const, messageUuid };
      },
    };
    liveSessions.set(sid, sess);
    return sess;
  };

  const coordinator = new AgentInputCoordinator({
    isOrcaPeerCollabEnabled: () => enabled,
    isTurnRunning: (sid) => busySessions.has(sid),
    hasPendingInteraction: () => false,
    getSdkSessionId: async (sid) => `sdk-${sid}`,
    getAgentKind: () => 'claude-code',
    closeSessionForRebuild: async () => undefined,
    ...(opts.hasAssistantProgressAfter ? { hasAssistantProgressAfter: opts.hasAssistantProgressAfter } : {}),
    ...(opts.onResumableTurnError ? { onResumableTurnError: opts.onResumableTurnError } : {}),
    getTurnSessionIdentity: (sid) => ensureLiveSession(sid),
    getTurnGeneration: (sid) => generationOf(sid),
    supportsSameTurnSteer: () => true,
    emitProjection: () => undefined,
    sendToAgent: async (sid, message, _createOpts, sendOpts) => {
      ensureLiveSession(sid);
      const clientId = sendOpts.persistUserMessage?.clientId ?? `turn_${randomUUID().slice(0, 8)}`;
      const text = typeof message === 'string' ? message : JSON.stringify(message);
      if (opts.onSendToAgentOverride) {
        const override = await opts.onSendToAgentOverride(sid, clientId, text, async () => {
          await persistUserMessage(sid, { clientId, content: text });
          await sendOpts.persistUserMessage?.onPersisted?.();
        });
        if (override) return override;
      }
      const gen = bumpGeneration(sid);
      sendOpts.onVendorTurnReserved?.(gen);
      busySessions.add(sid);
      sendOptionsLog.push({ sid, clientId, toolsDisabled: sendOpts.toolsDisabled, path: 'queued' });
      await persistUserMessage(sid, { clientId, content: text });
      await sendOpts.persistUserMessage?.onPersisted?.();
      const list = deliveredTurns.get(sid) ?? [];
      list.push({ clientId, text, turnGeneration: gen, mode: 'turn' });
      deliveredTurns.set(sid, list);
      return { kind: 'session-dispatch', dispatched: true, source: 'test' };
    },
    steerToAgent: async (sid, message, sendOpts) => {
      const text = typeof message === 'string' ? message : JSON.stringify(message);
      if (opts.onSteerToAgent) {
        await opts.onSteerToAgent(sid, text, (sendOpts ?? {}) as unknown as Record<string, unknown>);
      }
      const messageUuid =
        typeof (sendOpts as unknown as { messageUuid?: unknown } | undefined)?.messageUuid === 'string'
          ? ((sendOpts as unknown as { messageUuid: string }).messageUuid)
          : `steer_${randomUUID().slice(0, 8)}`;
      const clientId = sendOpts.persistUserMessage?.clientId ?? messageUuid;
      await persistUserMessage(sid, { clientId, content: text, agentMeta: { uuid: messageUuid, delivery: 'steer' } });
      await sendOpts.persistUserMessage?.onPersisted?.();
      const list = deliveredTurns.get(sid) ?? [];
      list.push({ clientId, text, turnGeneration: generationOf(sid), mode: 'steer' });
      deliveredTurns.set(sid, list);
    },
    createUserMessage: async (sid, message) => {
      const cid = typeof message.clientId === 'string' ? message.clientId : randomUUID();
      await persistUserMessage(sid, {
        clientId: cid,
        content: typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
        agentMeta: message.agentMeta,
      });
      return { id: cid } as never;
    },
    touchUserSend: async () => undefined,
    abortSession: async () => undefined,
    persistQueueSnapshot: async (sid, items, orcaReportsStopped, queuePausedByUser) => {
      await saveAgentInputQueueSnapshot(sid, items, orcaReportsStopped, queuePausedByUser);
    },
    awaitQueuePersistence: awaitAgentInputQueueSnapshotPersistence,
    loadQueueSnapshot: (sid) => loadAgentInputQueueSnapshotState(sid),
    getPersistedClientIds: getPersistedInputClientIds,
    readPersistedInputReceipts: readPersistedInputReceiptStates,
    verifyRestoredPeerQueueItems: (sid, items) => hub.verifyRestoredPeerQueueItems(sid, items),
    validatePeerDequeue: (sid, item, mode) => hub.validatePeerDequeue(sid, item, mode),
    supersedeRetriedUserTurn: async (sid, { supersededUserClientId }) => {
      rawDb
        .prepare(`UPDATE messages SET rewind_at = ? WHERE session_id = ? AND client_id = ? AND role = 'user' AND rewind_at IS NULL`)
        .run(Date.now(), sid, supersededUserClientId);
      return [supersededUserClientId];
    },
    onDispatchedUserTurn: async (sid, item) => {
      await dispatcher.runQueuedOrcaInterAgentAcceptedCallback(sid, item);
      await dispatcher.settleQueuedOrcaInterAgentAcceptedCallback(
        sid,
        { persistUserMessage: { clientId: item.clientId } } as never,
        { kind: 'session-dispatch', dispatched: true, source: 'test' },
      );
      if (isOrcaPeerDeliveryItem(item) || resolveOrcaPeerHostNoticeClientId(item) !== null) {
        await hub.confirmPeerMessageDelivered({ sessionId: sid, item, mode: 'turn' });
      }
    },
    onSteerAccepted: async (sid, item) => {
      if (isOrcaPeerDeliveryItem(item) || resolveOrcaPeerHostNoticeClientId(item) !== null) {
        await hub.confirmPeerMessageDelivered({ sessionId: sid, item, mode: 'steer' });
      }
    },
    onPeerSteerUncertain: async (sid, item) => {
      await hub.markPeerMessageUncertain({ sessionId: sid, item });
    },
    onPeerDeliveryUncertain: async (sid, item) => {
      if (isOrcaPeerDeliveryItem(item) || resolveOrcaPeerHostNoticeClientId(item) !== null) {
        await hub.markPeerMessageUncertain({
          sessionId: sid,
          item,
          errorCode: 'DELIVERY_UNKNOWN',
          errorMessage: 'Peer turn dispatch outcome unknown',
        });
      }
    },
    onPeerSteerReconciled: async (sid, item) => {
      await hub.confirmPeerMessageDelivered({ sessionId: sid, item, mode: 'reconcile' });
    },
    onPeerSteerReclaimed: async (sid, item) => {
      await hub.reclaimUnconsumedPeerSteer({ sessionId: sid, item });
    },
    onPeerDeliveryNotHandedOff: async (sid, item) => {
      await hub.reconcileUndispatchedPeerMessage({ sessionId: sid, item });
    },
    onDiscardedQueuedMessage: (sid, item, discardOpts) => {
      const sealPeer = Boolean(item.orcaPeerDelivery) && !discardOpts?.mergedInto && !discardOpts?.admissionFailed;
      if (sealPeer || ((item.durableDelivery === true || discardOpts?.sealDelivery) && !discardOpts?.mergedInto && !discardOpts?.admissionFailed)) {
        const ids = new Set([
          item.clientId,
          ...(item.orcaPeerDelivery?.teamMessageId ? [item.orcaPeerDelivery.teamMessageId] : []),
          ...(item.mergedDeliveryClientIds ?? []),
        ]);
        const sealPromises = [...ids].map(async (cid) =>
          (await saveCancelledInputDelivery(sid, cid)) === true ? cid : null,
        );
        sealPromises.forEach(trackBackgroundWork);
        if (sealPeer && !opts?.skipPeerDiscardReconcile) {
          trackBackgroundWork(
            Promise.allSettled(sealPromises).then(async (results) => {
              const sealedIds = results.flatMap((result) =>
                result.status === 'fulfilled' && result.value ? [result.value] : [],
              );
              if (sealedIds.length > 0) {
                await hub.reconcileDiscardedPeerMessage({ sessionId: sid, item, messageIds: sealedIds });
              }
            }),
          );
        }
      }
      if (opts?.wireReviewDiscardReconcile && !discardOpts?.mergedInto && !discardOpts?.admissionFailed) {
        trackBackgroundWork(hub.reconcileDiscardedReviewNotice({ sessionId: sid, item }));
      }
    },
  });

  dispatcher = createOrcaInterAgentDispatcher({
    planOrcaRosterNote: async () => null,
    createId: () => `orc_${randomUUID().slice(0, 12)}`,
    getSessionMeta: async (sid) => ({ id: sid }),
    getSessionRowSnapshot: async (sid) => {
      const row = rawDb.prepare(`SELECT title, status, agent_kind, working_dir, orca_role FROM sessions WHERE id = ?`).get(sid) as
        | { title: string; status: string; agent_kind: string; working_dir: string; orca_role: string | null }
        | undefined;
      if (!row) return null;
      return {
        title: row.title,
        status: row.status,
        agentKind: 'claude-code',
        workingDir: row.working_dir,
        userSendAt: null,
        orcaRole: row.orca_role,
      };
    },
    getLiveSession: (sid) => ensureLiveSession(sid) as never,
    directWorkerRecovery: {
      getInputAbortSignal: () => new AbortController().signal,
      rememberDirectWorkerInput: (runtime, generation, item, signal) =>
        coordinator.rememberDirectWorkerInput(runtime, generation, item, signal),
    },
    useHostSendTransaction: true,
    steerControlInput: (sid, item, expectedTurn) =>
      coordinator.steerControlInput(sid, { item }, expectedTurn),
    steerControlInputWithOutcome: (sid, item, expectedTurn) =>
      coordinator.steerControlInputWithOutcome(sid, { item }, expectedTurn),
    checkPeerDeliveryReceipt: (sid, clientId) => coordinator.checkPeerDeliveryReceipt(sid, clientId),
    isOrcaPeerCollabEnabled: () => enabled,
    shouldQueueNewTurn: (sid) => coordinator.shouldQueueNewTurn(sid) || busySessions.has(sid),
    hasSendToSessionLock: () => false,
    buildCreateOptsForQueuedSession: async (sid) => {
      const row = rawDb.prepare(`SELECT orca_role FROM sessions WHERE id = ?`).get(sid) as
        | { orca_role: 'lead' | 'worker' | null }
        | undefined;
      return {
        id: sid,
        agentKind: 'claude-code',
        workingDir: '/tmp/orca-pr4',
        model: 'claude-sonnet-4-6',
        permissionMode: 'default',
        ...(row?.orca_role ? { orcaRole: row.orca_role } : {}),
      };
    },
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
      const sess = ensureLiveSession(params.targetSessionId);
      const gen = bumpGeneration(params.targetSessionId);
      await params.onAccepted?.();
      busySessions.add(params.targetSessionId);
      sendOptionsLog.push({ sid: params.targetSessionId, clientId: params.clientId, toolsDisabled: undefined, path: 'direct' });
      await persistUserMessage(params.targetSessionId, { clientId: params.clientId, content: params.persistedContent });
      const list = deliveredTurns.get(params.targetSessionId) ?? [];
      list.push({ clientId: params.clientId, text: params.message, turnGeneration: gen, mode: 'turn' });
      deliveredTurns.set(params.targetSessionId, list);
      if (params.origin?.kind === 'orca' && params.origin.followUpEvent === true) {
        coordinator.rememberDirectWorkerInput(
          sess,
          gen,
          {
            clientId: params.clientId,
            text: params.message,
            persistedContent: params.persistedContent,
            model: 'claude-sonnet-4-6',
            effort: 'medium',
            permissionMode: 'default',
            workingDir: '/tmp/orca-pr4',
            chatMessage: {
              clientId: params.clientId,
              role: 'user',
              content: params.persistedContent,
              createdAt: new Date().toISOString(),
            },
            createOpts: {
              agentKind: 'claude-code',
              workingDir: '/tmp/orca-pr4',
              model: 'claude-sonnet-4-6',
              permissionMode: 'default',
            },
            origin: params.origin,
          },
          new AbortController().signal,
        );
      }
      await params.onAcceptedCommit?.();
      return {
        ok: true as const,
        targetSessionId: params.targetSessionId,
        wakeKind: 'already-active' as const,
        agentKind: 'claude-code' as const,
        targetTitle: params.targetSessionId,
        targetLastUserSendAt: null,
      };
    },
    createDbMessage: async (sid, msg) => {
      await persistUserMessage(sid, { clientId: msg.clientId, content: msg.content, agentMeta: msg.agentMeta });
    },
    beginDirectTurnChangeSet: async () => undefined,
    abortDirectTurnChangeSet: () => undefined,
    resolveWorkerSenderLabel: async (_workerId, fallback) => fallback,
    isSessionRunningError: () => false,
  });

  const dbResolvers = createDbOrcaTeamResolvers();
  hub = createOrcaPeerCollabHub({
    store,
    isEnabled: () => enabled,
    resolveTeamById: dbResolvers.resolveTeamById,
    resolveTeamContext: async (sid) => {
      if (opts.onResolveTeamContext) await opts.onResolveTeamContext(sid);
      return dbResolvers.resolveTeamContext(sid);
    },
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
          source: 'test/pr4-peer',
          context: `peer/${params.senderSessionId}/${params.targetSessionId}`,
        },
      }),
    dispatchHostNotice: async (params) => {
      if (opts.onDispatchHostNotice) {
        const override = await opts.onDispatchHostNotice({
          clientId: params.clientId,
          targetSessionId: params.targetSessionId,
          rawContent: params.rawContent,
          agentText: params.agentText,
        });
        if (override) return override;
      }
      return dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: params.targetSessionId,
        rawContent: params.rawContent,
        initialTaskClientId: params.clientId,
        source: params.targetRole === 'lead' ? 'worker' : 'lead',
        senderLabel: params.senderLabel,
        ...(params.senderSessionId ? { senderSessionId: params.senderSessionId } : {}),
        followUpEvent: { agentText: params.agentText, preserveTools: true },
        meta: {
          source: 'test/pr4-notice',
          context: params.context,
        },
      });
    },
    isSessionWorking: (sid) => busySessions.has(sid) || Boolean(coordinator.getProjection(sid).turnInProgress),
    resumeWorkerQueueForRecovery: (sid) => coordinator.resumeRestoredQueueForStartup(sid),
    awaitQueuePersistence: awaitAgentInputQueueSnapshotPersistence,
    ...(opts.pendingConfirmationRetryMs !== undefined
      ? { pendingConfirmationRetryMs: opts.pendingConfirmationRetryMs }
      : {}),
    ...(opts.isActiveContext ? { isActiveContext: opts.isActiveContext } : {}),
  });

  const listWorkersByLeadFromDb = (leadSessionId: string): OrcaWorkerRecordSnapshot[] => {
    const rows = rawDb
      .prepare(
        `SELECT w.id, w.team_id, t.lead_session_id, w.session_id, w.status, w.label, w.role, w.idle_since
         FROM orca_workers w
         JOIN orca_teams t ON t.id = w.team_id
         WHERE t.lead_session_id = ?`,
      )
      .all(leadSessionId) as Array<{
      id: string;
      team_id: string;
      lead_session_id: string;
      session_id: string;
      status: OrcaWorkerStatus;
      label: string | null;
      role: string;
      idle_since: number | null;
    }>;
    return rows.map((r) => ({
      id: r.id,
      teamId: r.team_id,
      leadSessionId: r.lead_session_id,
      sessionId: r.session_id,
      status: r.status,
      label: r.label,
      role: r.role,
      focused: false,
      idleSince: r.idle_since ? new Date(r.idle_since).toISOString() : null,
      session: {
        title: r.session_id,
        agentKind: 'claude-code',
        model: 'claude-sonnet-4-6',
        effort: 'medium',
        permissionMode: 'default',
        fastMode: false,
      },
    }));
  };

  team = createOrcaTeamService({
    getWorkerLinkBySessionId: async (workerSessionId) => {
      const row = rawDb
        .prepare(
          `SELECT w.id, w.team_id, w.session_id, t.lead_session_id
           FROM orca_workers w JOIN orca_teams t ON t.id = w.team_id
           WHERE w.session_id = ? LIMIT 1`,
        )
        .get(workerSessionId) as { id: string; team_id: string; session_id: string; lead_session_id: string } | undefined;
      return row
        ? { workerId: row.id, teamId: row.team_id, workerSessionId: row.session_id, leadSessionId: row.lead_session_id }
        : null;
    },
    getWorkerLinkByWorkerId: async (workerId) => {
      const row = rawDb
        .prepare(
          `SELECT w.id, w.team_id, w.session_id, t.lead_session_id
           FROM orca_workers w JOIN orca_teams t ON t.id = w.team_id
           WHERE w.id = ? LIMIT 1`,
        )
        .get(workerId) as { id: string; team_id: string; session_id: string; lead_session_id: string } | undefined;
      return row
        ? { workerId: row.id, teamId: row.team_id, workerSessionId: row.session_id, leadSessionId: row.lead_session_id }
        : null;
    },
    listWorkersByLead: async (leadSessionId) => listWorkersByLeadFromDb(leadSessionId),
    getLiveSession: (sid) => ensureLiveSession(sid),
    resumeWorkerSession: async () => {},
    updateWorkerIdentity: async () => ({ ok: true }),
    updateWorkerStatus: async (workerId, status) => {
      rawDb.prepare(`UPDATE orca_workers SET status = ?, updated_at = ? WHERE id = ?`).run(status, Date.now(), workerId);
    },
    markWorkerIdle: async (workerId) => {
      rawDb.prepare(`UPDATE orca_workers SET status = 'idle', idle_since = ?, updated_at = ? WHERE id = ?`).run(Date.now(), Date.now(), workerId);
    },
    markWorkerIdleIfStatus: async (workerId, expectedStatus) => {
      const info = rawDb
        .prepare(`UPDATE orca_workers SET status = 'idle', idle_since = ?, updated_at = ? WHERE id = ? AND status = ?`)
        .run(Date.now(), Date.now(), workerId, expectedStatus);
      return info.changes > 0;
    },
    restoreWorkerDoneIfIdle: async (workerId) => {
      const info = rawDb
        .prepare(`UPDATE orca_workers SET status = 'done', idle_since = NULL, updated_at = ? WHERE id = ? AND status = 'idle'`)
        .run(Date.now(), workerId);
      return info.changes > 0;
    },
    closeWorkerSession: async () => {},
    closeWorkerSessionIfIdle: async (sid) => (opts.onCloseWorkerSessionIfIdle ? opts.onCloseWorkerSessionIfIdle(sid) : true),
    hasPendingWorkerInput: async (sid) => coordinator.hasPendingQueuedWork(sid),
    hasSendToSessionLock: (sid) => opts.hasSendToSessionLock?.(sid) ?? false,
    withSessionSendLock: async (_sid, fn) => fn(),
    archiveWorkerSession: async (sid) => {
      await hub.handleWorkerArchivedOrRemoved({ workerSessionId: sid });
      rawDb.prepare(`UPDATE orca_workers SET status = 'archived', updated_at = ? WHERE session_id = ?`).run(Date.now(), sid);
      rawDb.prepare(`UPDATE sessions SET status = 'archived', updated_at = ? WHERE id = ?`).run(Date.now(), sid);
    },
    getManualInterrupt: (sid) => manualInterrupts.get(sid) ?? null,
    clearManualInterrupt: (sid) => { manualInterrupts.delete(sid); },
    restoreManualInterrupt: (sid, snap) => { manualInterrupts.set(sid, snap); },
    broadcastOrcaWorkerChanged: () => {},
    onLeadWorkerReportsSettled: (leadSessionId) => {
      leadReportsSettled.push(leadSessionId);
    },
    dispatchWorkerMessage: async ({ targetSessionId, message, workerId, initialTaskClientId, delivery, dispatchMeta, onAccepted, onAcceptedRollback, onAcceptedCommit }) => {
      const res = await dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId,
        rawContent: message,
        ...(initialTaskClientId ? { initialTaskClientId } : {}),
        source: 'lead',
        senderLabel: 'Lead',
        workerId,
        ...(delivery ? { delivery } : {}),
        meta: dispatchMeta,
        onAccepted,
        onAcceptedRollback,
        onAcceptedCommit,
      });
      if (!res.ok) return { ok: false, dispatchOutcome: res.dispatchOutcome };
      return {
        ok: true,
        mode: res.mode,
        clientId: res.clientId,
        dispatchOutcome: res.dispatchOutcome,
        targetTitle: res.targetTitle ?? null,
        targetLastUserSendAt: res.targetLastUserSendAt ?? null,
        ...(res.steerFallbackReason ? { steerFallbackReason: res.steerFallbackReason } : {}),
      };
    },
    reserveWorkerMessage: async () => ({
      ok: false,
      dispatchOutcome: { kind: 'host-send', code: 'SEND_FAILED', accepted: false, message: 'unused', source: 't', context: 't' },
    }),
    requestWorkerInterrupt: async (sid) => {
      manualInterrupts.set(sid, { markedAt: Date.now(), reason: 'user_stop' });
      return { stopOutcome: 'requested', queuePaused: coordinator.isQueuePaused(sid) };
    },
    getWorkerQueuePaused: (sid) => coordinator.isQueuePaused(sid),
    getActiveInputClientId: (sid, gen) => coordinator.getActiveInputClientId(sid, gen),
    getActiveTurnDeliveredInputs: (sid, qOpts) => coordinator.getActiveTurnDeliveredInputs(sid, qOpts),
    getPeerCollabHub: () => hub,
    holdQueuedMessage: () => {},
    releaseQueueHold: () => {},
    sendAutoBridgeToLead: async (leadSessionId, message, workerId, _report, reportClientId, sourceMessageClientId) => {
      autoBridgeCalls.push({ leadSessionId, message, workerId, reportClientId, sourceMessageClientId });
      if (opts.sendAutoBridgeOverride) {
        return opts.sendAutoBridgeOverride({ leadSessionId, message, workerId, reportClientId, sourceMessageClientId });
      }
      const res = await dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: leadSessionId,
        rawContent: message,
        source: 'worker',
        senderLabel: 'Worker',
        workerId,
        ...(reportClientId ? { reportClientId } : {}),
        ...(sourceMessageClientId ? { senderMessageClientId: sourceMessageClientId } : {}),
        autoBridge: true,
        meta: { source: 'test/auto-bridge', context: `ab/${leadSessionId}/${workerId}` },
      });
      if (!res.ok && res.dispatchOutcome.kind === 'host-send' && res.dispatchOutcome.code === 'DELIVERY_UNKNOWN') {
        return { accepted: false, deliveryUnknown: true as const };
      }
      return { accepted: res.ok, ...(!res.ok && res.reportRejected ? { reportRejected: true as const } : {}) };
    },
    getSessionQueueSnapshot: async (sid) => {
      await coordinator.ensureQueueRestored(sid);
      const snap = coordinator.getQueueControlSnapshot(sid);
      return {
        pendingQueue: snap.pendingQueue,
        steeringClientIds: snap.steeringQueueClientIds,
        consumingClientIds: [],
        isWorking: busySessions.has(sid),
        willQueue: coordinator.shouldQueueNewTurn(sid) || busySessions.has(sid),
        queuePaused: coordinator.isQueuePaused(sid),
      };
    },
    ensureWorkerQueueRestored: async (sid) => {
      await coordinator.ensureQueueRestored(sid);
      return true;
    },
    removeQueuedMessage: (sid, clientId) => {
      coordinator.remove(sid, clientId);
      return !coordinator.hasPendingQueueItem(sid, clientId);
    },
    replaceQueuedMessage: (sid, clientId, next) => coordinator.replaceQueuedMessage(sid, clientId, next),
    steerStoredQueuedMessage: async () => ({ kind: 'gone' }),
    moveQueuedMessage: () => null,
    mergeQueuedMessages: (sid, ids, build) => coordinator.mergeQueuedMessagesAtomically(sid, ids, build).merged,
    log: { info: () => {}, warn: () => {} },
  });

  const completeTurn = async (
    sid: string,
    finalText: string,
    turnOpts?: { status?: 'done' | 'error'; deliveredTurnOverride?: ActiveTurnDeliveredSnapshot | null; skipAutoDrain?: boolean },
  ) => {
    const gen = generationOf(sid);
    const inst = instanceIdOf(sid);
    const deliveredTurn =
      turnOpts?.deliveredTurnOverride !== undefined
        ? turnOpts.deliveredTurnOverride
        : coordinator.getActiveTurnDeliveredInputs(sid, { vendorTurnGeneration: gen, sessionInstanceId: inst });
    if (deliveredTurn) lastDeliveredSnapshots.set(sid, deliveredTurn);
    const capture = team.captureWorkerTerminalTurn(sid, {
      deliveredTurn,
      vendorTurnGeneration: gen,
      sessionInstanceId: inst,
    });
    busySessions.delete(sid);
    coordinator.onTurnEvent(sid, turnOpts?.status === 'error' ? 'error' : 'done');
    if (!turnOpts?.skipAutoDrain) {
      coordinator.onExternalTurnSettled(sid);
    }
    await team.handleWorkerTerminalTurn({
      sessionId: sid,
      status: turnOpts?.status ?? 'done',
      finalText,
      capture,
    });
    return capture;
  };

  const finishLeadTurn = (leadSid: string) => {
    busySessions.delete(leadSid);
    coordinator.onTurnEvent(leadSid, 'done');
    coordinator.onExternalTurnSettled(leadSid);
  };

  const explicitReportToLead = async (params: {
    workerSessionId: string;
    workerId: string;
    leadSessionId: string;
    message: string;
    assignmentId?: string;
    assignmentIds?: string[];
    reportId?: string;
    adoptedMessageIds?: string[];
    correctsMessageId?: string;
    teamId?: string;
  }) => {
    const finish = team.captureLocalWorkerReport(params.workerSessionId, {
      ...(params.assignmentId ? { assignmentId: params.assignmentId } : {}),
      ...(params.assignmentIds ? { assignmentIds: params.assignmentIds } : {}),
    });
    const res = await dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: params.leadSessionId,
      rawContent: params.message,
      source: 'worker',
      senderLabel: params.workerId,
      workerId: params.workerId,
      ...(params.reportId ? { reportClientId: params.reportId } : {}),
      ...(params.assignmentId ? { senderMessageClientId: params.assignmentId } : {}),
      meta: { source: 'test/explicit-report', context: `explicit/${params.workerId}` },
    });
    if (res.ok) {
      await finish(true, res.mode === 'queued' ? { delivered: false, queuedMessageId: res.clientId } : { delivered: true });
      if (params.teamId && params.reportId && (params.adoptedMessageIds?.length || params.correctsMessageId)) {
        await hub.recordLeadReportAdoption({
          teamId: params.teamId,
          reporterSessionId: params.workerSessionId,
          leadSessionId: params.leadSessionId,
          reportId: params.reportId,
          adoptedMessageIds: params.adoptedMessageIds ?? [],
          ...(params.correctsMessageId ? { correctsMessageId: params.correctsMessageId } : {}),
          summary: params.message,
        });
      }
    } else {
      const unknown = res.dispatchOutcome.kind === 'host-send' && res.dispatchOutcome.code === 'DELIVERY_UNKNOWN';
      await finish(unknown, { delivered: false, ...(unknown ? { deliveryUnknown: true } : {}) });
    }
    return res;
  };

  const dispose = async (keepFiles = false) => {
    while (backgroundWork.size > 0) {
      await Promise.all(backgroundWork);
    }
    hub.dispose();
    clearCurrentDbClient(client);
    const failures = backgroundFailures.splice(0);
    await client.dispose().catch((error: unknown) => failures.push(error));
    if (!keepFiles && !opts.dbPath) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'harness teardown failed');
  };

  const rebuildSessionInstance = (sid: string) => {
    const nextInst = `inst-${sid}-${randomUUID().slice(0, 8)}`;
    sessionInstanceIds.set(sid, nextInst);
    turnGenerations.set(sid, 0);
    liveSessions.delete(sid);
    return ensureLiveSession(sid);
  };

  return {
    tempDir,
    dbPath,
    rawDb,
    store,
    txLog,
    graphReadStats,
    sendOptionsLog,
    coordinator,
    dispatcher,
    hub,
    team,
    busySessions,
    manualInterrupts,
    deliveredTurns,
    autoBridgeCalls,
    leadReportsSettled,
    lastDeliveredSnapshots,
    ensureLiveSession,
    rebuildSessionInstance,
    generationOf,
    instanceIdOf,
    setEnabled: (v: boolean) => { enabled = v; },
    completeTurn,
    finishLeadTurn,
    explicitReportToLead,
    dispose,
  };
}

describe('Orca peer collab AutoBridge, restart recovery, and 4-worker integration (PR 4 Desktop)', () => {
  beforeAll(() => {
    sharedTemplateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-pr4-template-'));
    sharedTemplateDbPath = path.join(sharedTemplateDir, 'template.sqlite');
    const templateDb = openScenarioSqlite(sharedTemplateDbPath);
    runMigrationReplay(templateDb, { drizzleDir: drizzleDir() });
    templateDb.close();
  });

  afterAll(() => {
    if (sharedTemplateDir) {
      fs.rmSync(sharedTemplateDir, { recursive: true, force: true });
      sharedTemplateDir = null;
      sharedTemplateDbPath = null;
    }
  });

  afterEach(async () => {
    const finished = currentTest;
    currentTest = null;
    if (finished) await disposeTest(finished);
  });

  it('4.01-C: 4 workers run in parallel with 2 Lead reports, 0 Lead relays, 0 raw peer text CC, and 0 unanswered questions', async () => {
    const h = createDesktopPr4Harness();
    disposers.push(() => h.dispose());

    seedTeam(h.rawDb, 'team-401', 'lead-401', [
      { workerId: 'w-dev', sessionId: 's-dev', label: 'Dev' },
      { workerId: 'w-rev', sessionId: 's-rev', label: 'Reviewer' },
      { workerId: 'w-qa', sessionId: 's-qa', label: 'Tester' },
      { workerId: 'w-doc', sessionId: 's-doc', label: 'Docs' },
    ]);
    await h.hub.setTeamLinks({
      teamId: 'team-401',
      actor: 'lead',
      changes: [
        { memberASessionId: 's-dev', memberBSessionId: 's-rev', action: 'connect' },
        { memberASessionId: 's-qa', memberBSessionId: 's-doc', action: 'connect' },
      ],
    });

    const devAssign = await h.team.sendToWorker({
      callerLeadSessionId: 'lead-401',
      targetSessionId: 's-dev',
      message: 'Implement API change after Reviewer confirms schema',
    });
    const revAssign = await h.team.sendToWorker({
      callerLeadSessionId: 'lead-401',
      targetSessionId: 's-rev',
      message: 'Complete security audit for release',
    });
    expect(devAssign.ok).toBe(true);
    expect(revAssign.ok).toBe(true);

    const devAssignmentId = (h.deliveredTurns.get('s-dev') ?? [])[0]!.clientId;
    const revAssignmentId = (h.deliveredTurns.get('s-rev') ?? [])[0]!.clientId;
    expect(h.busySessions.has('s-rev')).toBe(true);

    const q1 = await h.hub.sendPeerMessage({
      senderSessionId: 's-dev',
      recipientSessionId: 's-rev',
      requestId: '401-q1',
      assignmentId: devAssignmentId,
      body: 'PEER_Q1_SCHEMA_FIELD_TYPE',
    });
    const q2 = await h.hub.sendPeerMessage({
      senderSessionId: 's-dev',
      recipientSessionId: 's-rev',
      requestId: '401-q2',
      assignmentId: devAssignmentId,
      body: 'PEER_Q2_BACKWARD_COMPAT',
    });
    expect(q1.ok && q1.dispatchMode === 'queued').toBe(true);
    expect(q2.ok && q2.dispatchMode === 'queued').toBe(true);

    await h.completeTurn('s-dev', 'Waiting for Reviewer answers on Q1 and Q2');
    expect(h.deliveredTurns.get('lead-401') ?? []).toHaveLength(0);
    expect(h.team.getWorkerPendingLeadAssignments('s-dev').find((a) => a.assignmentId === devAssignmentId)?.status).toBe('waiting_peer');

    const qaToDoc = await h.hub.sendPeerMessage({
      senderSessionId: 's-qa',
      recipientSessionId: 's-doc',
      requestId: '401-qa-doc',
      body: 'PEER_VERSION_CHECK_2_4',
    });
    expect(qaToDoc.ok && qaToDoc.dispatchMode === 'dispatched').toBe(true);
    if (!qaToDoc.ok) throw new Error('expected qaToDoc');
    const docToQa = await h.hub.sendPeerMessage({
      senderSessionId: 's-doc',
      recipientSessionId: 's-qa',
      requestId: '401-doc-qa',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [qaToDoc.message.id],
      body: 'PEER_VERSION_CONFIRMED_2_4',
    });
    expect(docToQa.ok).toBe(true);
    await h.completeTurn('s-doc', 'Confirmed version 2.4 with Tester');
    await h.completeTurn('s-qa', 'Docs confirmed 2.4');
    expect(h.deliveredTurns.get('lead-401') ?? []).toHaveLength(0);

    await h.explicitReportToLead({
      workerSessionId: 's-rev',
      workerId: 'w-rev',
      leadSessionId: 'lead-401',
      assignmentId: revAssignmentId,
      message: 'FINAL_REVIEWER_AUDIT_OK',
    });
    h.finishLeadTurn('lead-401');
    await h.completeTurn('s-rev', 'Audit finished');

    await settleUntil(
      () => (h.deliveredTurns.get('s-rev') ?? []).length === 2,
      'Reviewer dequeues Dev Q1 and Q2 in one batched turn',
    );
    const revBatchTurn = (h.deliveredTurns.get('s-rev') ?? [])[1]!;
    expect(revBatchTurn.text).toContain('PEER_Q1_SCHEMA_FIELD_TYPE');
    expect(revBatchTurn.text).toContain('PEER_Q2_BACKWARD_COMPAT');

    if (!q1.ok || !q2.ok) throw new Error('expected q1/q2');
    const revReply = await h.hub.sendPeerMessage({
      senderSessionId: 's-rev',
      recipientSessionId: 's-dev',
      requestId: '401-rev-reply',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [q1.message.id, q2.message.id],
      body: 'PEER_REPLY_BOTH_SCHEMA_AND_COMPAT',
    });
    expect(revReply.ok && revReply.dispatchMode === 'dispatched').toBe(true);
    await h.completeTurn('s-rev', 'Answered Dev questions');

    await h.explicitReportToLead({
      workerSessionId: 's-dev',
      workerId: 'w-dev',
      leadSessionId: 'lead-401',
      assignmentId: devAssignmentId,
      message: 'FINAL_DEV_API_IMPLEMENTED',
    });
    h.finishLeadTurn('lead-401');
    await h.completeTurn('s-dev', 'Dev completed');

    const leadTurns = h.deliveredTurns.get('lead-401') ?? [];
    expect(leadTurns).toHaveLength(2);
    expect(leadTurns.map((t) => t.text).join('\n')).toContain('FINAL_REVIEWER_AUDIT_OK');
    expect(leadTurns.map((t) => t.text).join('\n')).toContain('FINAL_DEV_API_IMPLEMENTED');
    expect(leadTurns.some((t) => t.text.includes('PEER_Q1_SCHEMA_FIELD_TYPE') || t.text.includes('PEER_VERSION_CHECK_2_4'))).toBe(false);
    expect(h.autoBridgeCalls).toHaveLength(0);
    const graph = await h.store.listTeamPeerGraph({ teamId: 'team-401' });
    const unanswered = graph.messages.filter((m) => m.expectsReply && !graph.messages.some((r) => r.replyToMessageIds.includes(m.id) && r.deliveryStatus === 'accepted'));
    expect(unanswered).toHaveLength(0);
  });

  const linuxReplyTimings = ['before-B', 'early-B', 'mid-B', 'late-B', 'after-B'] as const;

  for (const timing of linuxReplyTimings) {
    it(`4.02-C: A waits for Linux while B runs independently without premature waiting completion or mixing numbers (${timing})`, async () => {
      const h = createDesktopPr4Harness();
      disposers.push(() => h.dispose());
      const teamId = `team-402-${timing}`;
      const leadSid = `lead-402-${timing}`;
      const wSid = `s-main-${timing}`;
      const linuxSid = `s-linux-${timing}`;

      seedTeam(h.rawDb, teamId, leadSid, [
        { workerId: `w-main-${timing}`, sessionId: wSid, label: 'Main' },
        { workerId: `w-linux-${timing}`, sessionId: linuxSid, label: 'Linux' },
      ]);
      await h.hub.setTeamLinks({
        teamId,
        actor: 'lead',
        changes: [{ memberASessionId: wSid, memberBSessionId: linuxSid, action: 'connect' }],
      });

      const aRes = await h.team.sendToWorker({
        callerLeadSessionId: leadSid,
        targetSessionId: wSid,
        message: 'Task A: wait for Linux pass rate',
      });
      expect(aRes.ok).toBe(true);
      const idA = (h.deliveredTurns.get(wSid) ?? [])[0]!.clientId;

      const qLinux = await h.hub.sendPeerMessage({
        senderSessionId: wSid,
        recipientSessionId: linuxSid,
        requestId: `q-linux-${timing}`,
        assignmentId: idA,
        body: 'Report Linux pass rate',
      });
      expect(qLinux.ok).toBe(true);
      if (!qLinux.ok) throw new Error('expected qLinux');

      await h.completeTurn(wSid, '正在等 Linux 结果');
      expect(h.deliveredTurns.get(leadSid) ?? []).toHaveLength(0);
      expect(h.autoBridgeCalls).toHaveLength(0);
      expect(h.team.getWorkerPendingLeadAssignments(wSid).find((x) => x.assignmentId === idA)?.status).toBe('waiting_peer');

      const sendLinuxReply = async () => {
        const rep = await h.hub.sendPeerMessage({
          senderSessionId: linuxSid,
          recipientSessionId: wSid,
          requestId: `r-linux-${timing}`,
          messageKind: 'reply',
          expectsReply: false,
          replyToMessageIds: [qLinux.message.id],
          assignmentId: idA,
          body: 'LINUX_PASS_98_PERCENT',
        });
        expect(rep.ok).toBe(true);
        await h.completeTurn(linuxSid, 'Sent Linux 98%');
        return rep;
      };

      if (timing === 'before-B') {
        await sendLinuxReply();
        await h.completeTurn(wSid, 'TASK_A_RESULT_LINUX_98');
        await settleUntil(
          () => (h.deliveredTurns.get(leadSid) ?? []).some((t) => t.text.includes('TASK_A_RESULT_LINUX_98')),
          `${timing}: Lead receives Task A AutoBridge`,
        );
        h.finishLeadTurn(leadSid);

        await h.team.sendToWorker({
          callerLeadSessionId: leadSid,
          targetSessionId: wSid,
          message: 'Task B: count team members',
        });
        await h.completeTurn(wSid, 'TASK_B_COUNT_4_MEMBERS');
        await settleUntil(
          () => (h.deliveredTurns.get(leadSid) ?? []).some((t) => t.text.includes('TASK_B_COUNT_4_MEMBERS')),
          `${timing}: Lead receives Task B AutoBridge`,
        );
        h.finishLeadTurn(leadSid);
      } else if (timing === 'after-B') {
        await h.team.sendToWorker({
          callerLeadSessionId: leadSid,
          targetSessionId: wSid,
          message: 'Task B: count team members',
        });
        await h.completeTurn(wSid, 'TASK_B_COUNT_4_MEMBERS');
        await settleUntil(
          () => (h.deliveredTurns.get(leadSid) ?? []).some((t) => t.text.includes('TASK_B_COUNT_4_MEMBERS')),
          `${timing}: Lead receives Task B AutoBridge`,
        );
        h.finishLeadTurn(leadSid);
        expect(h.team.getWorkerPendingLeadAssignments(wSid).find((x) => x.assignmentId === idA)?.status).toBe('waiting_peer');

        await sendLinuxReply();
        await h.completeTurn(wSid, 'TASK_A_RESULT_LINUX_98');
        await settleUntil(
          () => (h.deliveredTurns.get(leadSid) ?? []).some((t) => t.text.includes('TASK_A_RESULT_LINUX_98')),
          `${timing}: Lead receives Task A AutoBridge`,
        );
        h.finishLeadTurn(leadSid);
      } else {
        await h.team.sendToWorker({
          callerLeadSessionId: leadSid,
          targetSessionId: wSid,
          message: 'Task B: count team members',
        });
        const rep = await sendLinuxReply();
        expect(rep.ok && rep.dispatchMode === 'queued').toBe(true);

        const midEval = await h.hub.evaluateWorkerTurnPeerState({
          sessionId: wSid,
          deliveredTurn: h.coordinator.getActiveTurnDeliveredInputs(wSid, {
            vendorTurnGeneration: h.generationOf(wSid),
            sessionInstanceId: h.instanceIdOf(wSid),
          }),
          finalText: 'TASK_B_COUNT_4_MEMBERS',
          status: 'done',
        });
        expect(midEval.suppressedReaskQuestionIds).toContain(qLinux.message.id);
        expect(midEval.waitingLeadAssignmentIds).toContain(idA);

        await h.completeTurn(wSid, 'TASK_B_COUNT_4_MEMBERS');
        await settleUntil(
          () => (h.deliveredTurns.get(leadSid) ?? []).some((t) => t.text.includes('TASK_B_COUNT_4_MEMBERS')),
          `${timing}: Lead receives Task B AutoBridge`,
        );
        h.finishLeadTurn(leadSid);
        expect(h.team.getWorkerPendingLeadAssignments(wSid).find((x) => x.assignmentId === idA)?.status).toBe('waiting_peer');

        await settleUntil(
          () => (h.deliveredTurns.get(wSid) ?? []).some((t) => t.text.includes('LINUX_PASS_98_PERCENT')),
          `${timing}: Linux reply dequeued into next turn`,
        );
        await h.completeTurn(wSid, 'TASK_A_RESULT_LINUX_98');
        await settleUntil(
          () => (h.deliveredTurns.get(leadSid) ?? []).some((t) => t.text.includes('TASK_A_RESULT_LINUX_98')),
          `${timing}: Lead receives Task A AutoBridge`,
        );
        h.finishLeadTurn(leadSid);
      }

      const leadMsgs = (h.deliveredTurns.get(leadSid) ?? []).map((t) => t.text);
      expect(leadMsgs).toHaveLength(2);
      expect(leadMsgs.some((m) => m.includes('正在等'))).toBe(false);
      expect(leadMsgs.filter((m) => m.includes('TASK_A_RESULT_LINUX_98'))).toHaveLength(1);
      expect(leadMsgs.filter((m) => m.includes('TASK_B_COUNT_4_MEMBERS'))).toHaveLength(1);
      const aCall = h.autoBridgeCalls.find((c) => c.message.includes('TASK_A_RESULT_LINUX_98'));
      const bCall = h.autoBridgeCalls.find((c) => c.message.includes('TASK_B_COUNT_4_MEMBERS'));
      expect(aCall?.sourceMessageClientId).toBe(idA);
      expect(bCall?.sourceMessageClientId).not.toBe(idA);
    });
  }

  it('4.03-C: shared multi-assignment turns never duplicate finalText, emit 1 unattributed reminder without marking complete, respect partial/full explicit reports, duplicate terminals, and preserved downstream waits', async () => {
    const h = createDesktopPr4Harness();
    disposers.push(() => h.dispose());

    seedTeam(h.rawDb, 'team-403', 'lead-403', [
      { workerId: 'w-main', sessionId: 's-main', label: 'Main' },
      { workerId: 'w-peer', sessionId: 's-peer', label: 'Peer' },
      { workerId: 'w-peer2', sessionId: 's-peer2', label: 'Peer2' },
    ]);
    await h.hub.setTeamLinks({
      teamId: 'team-403',
      actor: 'lead',
      changes: [
        { memberASessionId: 's-main', memberBSessionId: 's-peer', action: 'connect' },
        { memberASessionId: 's-main', memberBSessionId: 's-peer2', action: 'connect' },
      ],
    });

    await h.team.sendToWorker({ callerLeadSessionId: 'lead-403', targetSessionId: 's-main', message: 'Assign A' });
    const idA = (h.deliveredTurns.get('s-main') ?? [])[0]!.clientId;
    const qA = await h.hub.sendPeerMessage({
      senderSessionId: 's-main',
      recipientSessionId: 's-peer',
      requestId: '403-qa',
      assignmentId: idA,
      body: 'Question A',
    });
    await h.completeTurn('s-main', 'Waiting A');

    await h.team.sendToWorker({ callerLeadSessionId: 'lead-403', targetSessionId: 's-main', message: 'Assign B' });
    const idB = (h.deliveredTurns.get('s-main') ?? [])[1]!.clientId;
    const qB = await h.hub.sendPeerMessage({
      senderSessionId: 's-main',
      recipientSessionId: 's-peer',
      requestId: '403-qb',
      assignmentId: idB,
      body: 'Question B',
    });
    await h.completeTurn('s-main', 'Waiting B');
    if (!qA.ok || !qB.ok) throw new Error('expected qA and qB');

    await h.hub.sendPeerMessage({
      senderSessionId: 's-peer',
      recipientSessionId: 's-main',
      requestId: '403-single-reply-both',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [qA.message.id, qB.message.id],
      body: 'ANSWER_COVERING_BOTH_A_AND_B',
    });
    await h.completeTurn('s-peer', 'Replied both');

    const sharedCapture = await h.completeTurn('s-main', 'SHARED_MIXED_TEXT_NEVER_DUPLICATE');
    h.finishLeadTurn('lead-403');
    expect(h.autoBridgeCalls).toHaveLength(1);
    expect(h.autoBridgeCalls[0]!.message).not.toContain('SHARED_MIXED_TEXT_NEVER_DUPLICATE');
    expect(h.autoBridgeCalls[0]!.message).toContain(idA);
    expect(h.autoBridgeCalls[0]!.message).toContain(idB);
    expect(h.team.getWorkerPendingLeadAssignments('s-main').find((x) => x.assignmentId === idA)?.status).toBe('reminded');
    expect(h.team.getWorkerPendingLeadAssignments('s-main').find((x) => x.assignmentId === idB)?.status).toBe('reminded');
    expect(h.team.hasPendingWorkerReport('s-main')).toBe(false);

    await h.team.handleWorkerTerminalTurn({
      sessionId: 's-main',
      status: 'done',
      finalText: 'SHARED_MIXED_TEXT_NEVER_DUPLICATE',
      capture: sharedCapture,
    });
    expect(h.autoBridgeCalls).toHaveLength(1);

    await h.team.sendToWorker({ callerLeadSessionId: 'lead-403', targetSessionId: 's-main', message: 'Assign C' });
    const idC = (h.deliveredTurns.get('s-main') ?? []).at(-1)!.clientId;
    const qC = await h.hub.sendPeerMessage({
      senderSessionId: 's-main',
      recipientSessionId: 's-peer',
      requestId: '403-qc',
      assignmentId: idC,
      body: 'Question C',
    });
    await h.completeTurn('s-main', 'Waiting C');

    await h.team.sendToWorker({ callerLeadSessionId: 'lead-403', targetSessionId: 's-main', message: 'Assign D' });
    const idD = (h.deliveredTurns.get('s-main') ?? []).at(-1)!.clientId;
    const qD2 = await h.hub.sendPeerMessage({
      senderSessionId: 's-main',
      recipientSessionId: 's-peer2',
      requestId: '403-qd2',
      assignmentId: idD,
      body: 'Downstream wait D',
    });
    expect(qD2.ok).toBe(true);
    if (!qC.ok) throw new Error('expected qC');

    const steerReplyC = await h.hub.sendPeerMessage({
      senderSessionId: 's-peer',
      recipientSessionId: 's-main',
      requestId: '403-rc-steer',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [qC.message.id],
      delivery: 'steer',
      body: 'STEERED_REPLY_FOR_C_DURING_D',
    });
    expect(steerReplyC.ok && steerReplyC.dispatchMode === 'steered').toBe(true);

    const beforeExplicitC = h.autoBridgeCalls.length;
    await h.explicitReportToLead({
      workerSessionId: 's-main',
      workerId: 'w-main',
      leadSessionId: 'lead-403',
      assignmentId: idC,
      message: 'EXPLICIT_REPORT_C_ONLY',
    });
    h.finishLeadTurn('lead-403');
    await h.completeTurn('s-main', 'Submitted C, still waiting on Peer2 for D');
    expect(h.autoBridgeCalls).toHaveLength(beforeExplicitC);
    expect(h.team.getWorkerPendingLeadAssignments('s-main').find((x) => x.assignmentId === idC)?.status).toBe('settled');
    expect(h.team.getWorkerPendingLeadAssignments('s-main').find((x) => x.assignmentId === idD)?.status).toBe('waiting_peer');
    expect(h.team.hasPendingWorkerReport('s-main')).toBe(true);
  });

  it('4.04-C: withdrawn peer reply replaced in same turn delivers only replacement; withdrawn with no follow-up emits 1 notice; mixed-turn never leaks finalText', async () => {
    const h = createDesktopPr4Harness();
    disposers.push(() => h.dispose());

    seedTeam(h.rawDb, 'team-404', 'lead-404', [
      { workerId: 'w-a', sessionId: 's-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 's-b', label: 'Bob' },
      { workerId: 'w-c', sessionId: 's-c', label: 'Carol' },
    ]);
    await h.hub.setTeamLinks({
      teamId: 'team-404',
      actor: 'lead',
      changes: [
        { memberASessionId: 's-a', memberBSessionId: 's-b', action: 'connect' },
        { memberASessionId: 's-c', memberBSessionId: 's-b', action: 'connect' },
      ],
    });

    const q1 = await h.hub.sendPeerMessage({
      senderSessionId: 's-a',
      recipientSessionId: 's-b',
      requestId: '404-q1',
      body: 'What is the build hash?',
    });
    expect(q1.ok).toBe(true);
    if (!q1.ok) throw new Error('expected q1');

    h.busySessions.add('s-a');
    const wrongReply = await h.hub.sendPeerMessage({
      senderSessionId: 's-b',
      recipientSessionId: 's-a',
      requestId: '404-r1-wrong',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [q1.message.id],
      body: 'WRONG_HASH_000',
    });
    expect(wrongReply.ok && wrongReply.dispatchMode === 'queued').toBe(true);
    if (!wrongReply.ok) throw new Error('expected wrongReply');

    const cancelled = await h.hub.cancelPeerQueuedMessage({
      callerSessionId: 's-b',
      targetSessionId: 's-a',
      messageId: wrongReply.message.id,
    });
    expect(cancelled.ok).toBe(true);
    const rightReply = await h.hub.sendPeerMessage({
      senderSessionId: 's-b',
      recipientSessionId: 's-a',
      requestId: '404-r1-right',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [q1.message.id],
      body: 'RIGHT_HASH_ABC',
    });
    expect(rightReply.ok && rightReply.dispatchMode === 'queued').toBe(true);
    await h.completeTurn('s-b', 'Corrected build hash');

    h.busySessions.delete('s-a');
    h.coordinator.onExternalTurnSettled('s-a');
    await settleUntil(
      () => (h.deliveredTurns.get('s-a') ?? []).some((t) => t.text.includes('RIGHT_HASH_ABC')),
      'Alice receives RIGHT_HASH_ABC',
    );
    const aTurns1 = h.deliveredTurns.get('s-a') ?? [];
    expect(aTurns1.some((t) => t.text.includes('WRONG_HASH_000'))).toBe(false);
    expect(aTurns1.some((t) => t.text.includes('peer_missing_reply'))).toBe(false);
    expect(aTurns1.filter((t) => t.text.includes('RIGHT_HASH_ABC'))).toHaveLength(1);
    await h.completeTurn('s-a', 'Received right hash');

    const q2 = await h.hub.sendPeerMessage({
      senderSessionId: 's-a',
      recipientSessionId: 's-b',
      requestId: '404-q2',
      body: 'Need release notes',
    });
    expect(q2.ok).toBe(true);
    if (!q2.ok) throw new Error('expected q2');

    h.busySessions.add('s-a');
    const wrong2 = await h.hub.sendPeerMessage({
      senderSessionId: 's-b',
      recipientSessionId: 's-a',
      requestId: '404-r2-wrong',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [q2.message.id],
      body: 'WRONG_NOTES',
    });
    if (!wrong2.ok) throw new Error('expected wrong2');
    await h.hub.cancelPeerQueuedMessage({
      callerSessionId: 's-b',
      targetSessionId: 's-a',
      messageId: wrong2.message.id,
    });
    h.busySessions.delete('s-a');
    await h.completeTurn('s-b', 'PURE_PEER_FALLBACK_TEXT');
    const noticesQ2 = (h.deliveredTurns.get('s-a') ?? []).filter((t) => t.clientId === `orca-peer-noreply:${q2.message.id}`);
    expect(noticesQ2).toHaveLength(1);
    expect(noticesQ2[0]!.text).toContain('PURE_PEER_FALLBACK_TEXT');
    await h.completeTurn('s-a', 'Handled q2');

    const q3 = await h.hub.sendPeerMessage({
      senderSessionId: 's-a',
      recipientSessionId: 's-b',
      requestId: '404-q3',
      body: 'Need private status',
    });
    expect(q3.ok).toBe(true);
    if (!q3.ok) throw new Error('expected q3');
    await h.hub.sendPeerMessage({
      senderSessionId: 's-c',
      recipientSessionId: 's-b',
      requestId: '404-c-steer',
      messageKind: 'notice',
      expectsReply: false,
      delivery: 'steer',
      body: 'THIRD_PARTY_SECRET_STEER',
    });
    await h.completeTurn('s-b', 'MIXED_PRIVATE_CONTENT_MUST_NOT_LEAK');
    const noticesQ3 = (h.deliveredTurns.get('s-a') ?? []).filter((t) => t.clientId === `orca-peer-noreply:${q3.message.id}`);
    expect(noticesQ3).toHaveLength(1);
    expect(noticesQ3[0]!.text).not.toContain('MIXED_PRIVATE_CONTENT_MUST_NOT_LEAK');
  });

  it('4.05-C: explicit report racing with turn-end handles direct, durably queued, rejected, DELIVERY_UNKNOWN, late report, and manual stop', async () => {
    const h = createDesktopPr4Harness();
    disposers.push(() => h.dispose());

    seedTeam(h.rawDb, 'team-405', 'lead-405', [
      { workerId: 'w-1', sessionId: 's-w1', label: 'Worker1' },
    ]);

    await h.team.sendToWorker({ callerLeadSessionId: 'lead-405', targetSessionId: 's-w1', message: 'Task 1 direct' });
    const id1 = (h.deliveredTurns.get('s-w1') ?? []).at(-1)!.clientId;
    const finishDirect = h.team.captureLocalWorkerReport('s-w1', { assignmentId: id1 });
    const termDirectPromise = h.completeTurn('s-w1', 'Direct output');
    await finishDirect(true, { delivered: true });
    await termDirectPromise;
    expect(h.autoBridgeCalls).toHaveLength(0);
    expect(h.team.getWorkerPendingLeadAssignments('s-w1').find((a) => a.assignmentId === id1)?.status).toBe('settled');

    await h.team.sendToWorker({ callerLeadSessionId: 'lead-405', targetSessionId: 's-w1', message: 'Task 2 queued' });
    const id2 = (h.deliveredTurns.get('s-w1') ?? []).at(-1)!.clientId;
    const finishQueued = h.team.captureLocalWorkerReport('s-w1', { assignmentId: id2 });
    const termQueuedPromise = h.completeTurn('s-w1', 'Queued output');
    await finishQueued(true, { delivered: false, queuedMessageId: 'lead-queued-rep-2' });
    await termQueuedPromise;
    expect(h.autoBridgeCalls).toHaveLength(0);
    expect(h.team.getWorkerPendingLeadAssignments('s-w1').find((a) => a.assignmentId === id2)?.status).toBe('settled');

    await h.team.sendToWorker({ callerLeadSessionId: 'lead-405', targetSessionId: 's-w1', message: 'Task 3 rejected' });
    const id3 = (h.deliveredTurns.get('s-w1') ?? []).at(-1)!.clientId;
    const finishRejected = h.team.captureLocalWorkerReport('s-w1', { assignmentId: id3 });
    const termRejectedPromise = h.completeTurn('s-w1', 'Fallback after rejection');
    await finishRejected(false, { delivered: false });
    await termRejectedPromise;
    h.finishLeadTurn('lead-405');
    expect(h.autoBridgeCalls).toHaveLength(1);
    expect(h.autoBridgeCalls[0]!.message).toContain('Fallback after rejection');

    await h.team.sendToWorker({ callerLeadSessionId: 'lead-405', targetSessionId: 's-w1', message: 'Task 4 unknown' });
    const id4 = (h.deliveredTurns.get('s-w1') ?? []).at(-1)!.clientId;
    const finishUnknown = h.team.captureLocalWorkerReport('s-w1', { assignmentId: id4 });
    const termUnknownPromise = h.completeTurn('s-w1', 'Must not blind resend');
    await finishUnknown(true, { delivered: false });
    await termUnknownPromise;
    expect(h.autoBridgeCalls).toHaveLength(1);
    expect(h.team.getWorkerPendingLeadAssignments('s-w1').find((a) => a.assignmentId === id4)?.status).toBe('delivery_unknown');

    await h.team.sendToWorker({ callerLeadSessionId: 'lead-405', targetSessionId: 's-w1', message: 'Task 5 old' });
    const id5 = (h.deliveredTurns.get('s-w1') ?? []).at(-1)!.clientId;
    const lateFinishFromTask5 = h.team.captureLocalWorkerReport('s-w1', { assignmentId: id5 });
    h.busySessions.delete('s-w1');
    await h.team.sendToWorker({ callerLeadSessionId: 'lead-405', targetSessionId: 's-w1', message: 'Task 6 next' });
    const id6 = (h.deliveredTurns.get('s-w1') ?? []).at(-1)!.clientId;
    await lateFinishFromTask5(true, { delivered: true });
    expect(h.team.getWorkerPendingLeadAssignments('s-w1').find((a) => a.assignmentId === id5)?.status).toBe('settled');
    expect(h.team.getWorkerPendingLeadAssignments('s-w1').find((a) => a.assignmentId === id6)?.status).toBe('active');
    await h.completeTurn('s-w1', 'Task 6 completed via AutoBridge');
    h.finishLeadTurn('lead-405');
    expect(h.autoBridgeCalls.at(-1)?.sourceMessageClientId).toBe(id6);

    await h.team.sendToWorker({ callerLeadSessionId: 'lead-405', targetSessionId: 's-w1', message: 'Task 7 manual stop' });
    const beforeStopCount = h.autoBridgeCalls.length;
    h.manualInterrupts.set('s-w1', { markedAt: Date.now(), reason: 'user_stop' });
    await h.completeTurn('s-w1', 'Stopped partial output');
    expect(h.autoBridgeCalls).toHaveLength(beforeStopCount);
  });

  it('4.06-C & 4.07-C: tracks independent corrections across unrelated reports and restart, clears only on explicit report revision, and never guesses from unadopted/plain messages', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-pr4-406-'));
    const dbPath = path.join(tempDir, 'pr4-406.sqlite');
    disposers.push(async () => { fs.rmSync(tempDir, { recursive: true, force: true }); });

    const h1 = createDesktopPr4Harness({ dbPath });
    seedTeam(h1.rawDb, 'team-406', 'lead-406', [
      { workerId: 'w-qa', sessionId: 's-qa', label: 'TotalTester' },
      { workerId: 'w-lin', sessionId: 's-lin', label: 'Linux' },
      { workerId: 'w-win', sessionId: 's-win', label: 'Windows' },
      { workerId: 'w-o1', sessionId: 's-o1', label: 'Other1' },
      { workerId: 'w-o2', sessionId: 's-o2', label: 'Other2' },
      { workerId: 'w-o3', sessionId: 's-o3', label: 'Other3' },
    ]);
    await h1.hub.setTeamLinks({
      teamId: 'team-406',
      actor: 'lead',
      changes: [
        { memberASessionId: 's-qa', memberBSessionId: 's-lin', action: 'connect' },
        { memberASessionId: 's-qa', memberBSessionId: 's-win', action: 'connect' },
      ],
    });

    const mLinux = await h1.hub.sendPeerMessage({
      senderSessionId: 's-lin',
      recipientSessionId: 's-qa',
      requestId: '406-lin-1',
      messageKind: 'notice',
      expectsReply: false,
      body: 'Linux 49/50 (98%)',
    });
    await h1.completeTurn('s-qa', 'Noted Linux');
    const mWin = await h1.hub.sendPeerMessage({
      senderSessionId: 's-win',
      recipientSessionId: 's-qa',
      requestId: '406-win-1',
      messageKind: 'notice',
      expectsReply: false,
      body: 'Windows 19/20 (95%)',
    });
    await h1.completeTurn('s-qa', 'Noted Windows');
    const mUnadopted = await h1.hub.sendPeerMessage({
      senderSessionId: 's-lin',
      recipientSessionId: 's-qa',
      requestId: '406-lin-unadopted',
      messageKind: 'notice',
      expectsReply: false,
      body: 'Linux nightly bench 100/100',
    });
    await h1.completeTurn('s-qa', 'Noted nightly');
    if (!mLinux.ok || !mWin.ok || !mUnadopted.ok) throw new Error('expected baseline messages');

    const r1 = await h1.hub.recordLeadReportAdoption({
      teamId: 'team-406',
      reporterSessionId: 's-qa',
      leadSessionId: 'lead-406',
      reportId: 'rep-release-1',
      adoptedMessageIds: [mLinux.message.id, mWin.message.id],
      summary: 'Recommend release: Linux 49/50 (98%), Windows 19/20 (95%), threshold >= 95%',
    });
    expect(r1.ok).toBe(true);
    if (!r1.ok) throw new Error('expected r1');

    const cUnadopted = await h1.hub.sendPeerMessage({
      senderSessionId: 's-lin',
      recipientSessionId: 's-qa',
      requestId: '407-corr-unadopted',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: mUnadopted.message.id,
      body: 'Linux nightly bench actually 90/100',
    });
    expect(cUnadopted.ok).toBe(true);
    await h1.completeTurn('s-qa', 'Noted unadopted correction');

    const plainFollowUp = await h1.hub.sendPeerMessage({
      senderSessionId: 's-lin',
      recipientSessionId: 's-qa',
      requestId: '407-plain-q',
      messageKind: 'request',
      expectsReply: true,
      body: 'Which release branch are we testing?',
    });
    expect(plainFollowUp.ok).toBe(true);

    const plainRetraction = await h1.hub.sendPeerMessage({
      senderSessionId: 's-lin',
      recipientSessionId: 's-qa',
      requestId: '407-plain-notice',
      messageKind: 'notice',
      expectsReply: false,
      body: 'Actually maybe Linux is 90% now (untagged plain text)',
    });
    expect(plainRetraction.ok).toBe(true);
    await h1.completeTurn('s-qa', 'Noted plain follow-up');
    await settleUntil(
      () => (h1.deliveredTurns.get('s-qa') ?? []).some((t) => t.text.includes('untagged plain text')),
      'TotalTester dequeues plainRetraction before Linux formal correction',
    );
    await h1.completeTurn('s-qa', 'Noted plain retraction');

    expect(h1.deliveredTurns.get('lead-406') ?? []).toHaveLength(0);
    const reviewsBefore = await h1.hub.listPendingReportReviews({ teamId: 'team-406', reportId: 'rep-release-1' });
    expect(reviewsBefore.reviews[0]?.pendingCorrections).toHaveLength(0);

    const cLinux = await h1.hub.sendPeerMessage({
      senderSessionId: 's-lin',
      recipientSessionId: 's-qa',
      requestId: '406-corr-linux-47',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: mLinux.message.id,
      body: 'Linux corrected to 47/50 (94%)',
    });
    expect(cLinux.ok).toBe(true);
    if (!cLinux.ok) throw new Error('expected cLinux');
    h1.finishLeadTurn('lead-406');
    await h1.completeTurn('s-qa', 'Received Linux correction');
    await settleUntil(
      () => (h1.deliveredTurns.get('s-qa') ?? []).filter((t) => t.clientId.startsWith('orca-peer-review:')).length === 1,
      'TotalTester receives Linux review notice',
    );
    await h1.completeTurn('s-qa', 'Acknowledged Linux review notice');

    const cLinuxDup = await h1.hub.sendPeerMessage({
      senderSessionId: 's-lin',
      recipientSessionId: 's-qa',
      requestId: '406-corr-linux-47',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: mLinux.message.id,
      body: 'Linux corrected to 47/50 (94%)',
    });
    expect(cLinuxDup.ok && cLinuxDup.deduplicated).toBe(true);

    const cWin = await h1.hub.sendPeerMessage({
      senderSessionId: 's-win',
      recipientSessionId: 's-qa',
      requestId: '406-corr-win-18',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: mWin.message.id,
      body: 'Windows corrected to 18/20 (90%)',
    });
    expect(cWin.ok).toBe(true);
    if (!cWin.ok) throw new Error('expected cWin');
    h1.finishLeadTurn('lead-406');
    await h1.completeTurn('s-qa', 'Received Windows correction');
    await settleUntil(
      () => (h1.deliveredTurns.get('s-qa') ?? []).filter((t) => t.clientId.startsWith('orca-peer-review:')).length === 2,
      'TotalTester receives Windows review notice',
    );
    await h1.completeTurn('s-qa', 'Acknowledged Windows review notice');

    for (const [idx, sid] of (['s-o1', 's-o2', 's-o3'] as const).entries()) {
      await h1.explicitReportToLead({
        workerSessionId: sid,
        workerId: `w-o${idx + 1}`,
        leadSessionId: 'lead-406',
        message: `UNRELATED_REPORT_${idx + 1}`,
      });
      h1.finishLeadTurn('lead-406');
    }

    const leadReviewNoticesBeforeRestart = (h1.deliveredTurns.get('lead-406') ?? []).filter((t) =>
      t.clientId.startsWith('orca-peer-review:'),
    );
    const qaReviewNoticesBeforeRestart = (h1.deliveredTurns.get('s-qa') ?? []).filter((t) =>
      t.clientId.startsWith('orca-peer-review:'),
    );
    expect(leadReviewNoticesBeforeRestart).toHaveLength(2);
    expect(qaReviewNoticesBeforeRestart).toHaveLength(2);

    const reviewsMid = await h1.hub.listPendingReportReviews({ teamId: 'team-406', reportId: 'rep-release-1' });
    expect(reviewsMid.reviews[0]?.pendingCorrections.map((c) => c.id)).toEqual([cLinux.message.id, cWin.message.id]);

    await h1.dispose(true);

    const h2 = createDesktopPr4Harness({ dbPath });
    disposers.push(() => h2.dispose(true));
    const reviewsAfterRestart = await h2.hub.listPendingReportReviews({ teamId: 'team-406', reportId: 'rep-release-1' });
    expect(reviewsAfterRestart.reviews[0]?.pendingCorrections.map((c) => c.id)).toEqual([cLinux.message.id, cWin.message.id]);
    await h2.hub.flushPendingReviewNotices({ teamId: 'team-406' });
    expect((h2.deliveredTurns.get('lead-406') ?? []).filter((t) => t.clientId.startsWith('orca-peer-review:'))).toHaveLength(0);
    expect((h2.deliveredTurns.get('s-qa') ?? []).filter((t) => t.clientId.startsWith('orca-peer-review:'))).toHaveLength(0);

    const rPartial = await h2.hub.recordLeadReportAdoption({
      teamId: 'team-406',
      reporterSessionId: 's-qa',
      leadSessionId: 'lead-406',
      reportId: 'rep-release-partial',
      adoptedMessageIds: [cLinux.message.id, mWin.message.id],
      correctsMessageId: r1.message.id,
      summary: 'Partial revision: Linux 47/50 (94%), stale Windows 19/20 (95%)',
    });
    expect(rPartial.ok).toBe(true);
    const reviewsAfterPartial = await h2.hub.listPendingReportReviews({ teamId: 'team-406', reportId: 'rep-release-1' });
    expect(reviewsAfterPartial.reviews[0]?.pendingCorrections.map((c) => c.id)).toEqual([cWin.message.id]);

    const r2 = await h2.hub.recordLeadReportAdoption({
      teamId: 'team-406',
      reporterSessionId: 's-qa',
      leadSessionId: 'lead-406',
      reportId: 'rep-release-2',
      adoptedMessageIds: [cLinux.message.id, cWin.message.id],
      correctsMessageId: r1.message.id,
      summary: 'Block release: Linux 47/50 (94%), Windows 18/20 (90%)',
    });
    expect(r2.ok).toBe(true);
    if (!r2.ok) throw new Error('expected r2');

    const reviewsResolved = await h2.hub.listPendingReportReviews({ teamId: 'team-406', reportId: 'rep-release-1' });
    expect(reviewsResolved.reviews[0]?.pendingCorrections).toHaveLength(0);
    expect(reviewsResolved.reviews[0]?.resolvedByReportId).toBe(r2.message.id);
  });

  it('4.09-C: disconnect void-notice crash before void_notified_at delivers strictly once across restart; archive, mutual wait vs clarification, headless recovery, hot-off, and legacy OFF zero-table access', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-pr4-409-'));
    const dbPath = path.join(tempDir, 'pr4-409.sqlite');
    disposers.push(async () => { fs.rmSync(tempDir, { recursive: true, force: true }); });

    let failMarkVoidOnce = true;
    const h1 = createDesktopPr4Harness({
      dbPath,
      onWrapTx: (txArgs) => {
        if (txArgs.action === 'markVoidNotified' && failMarkVoidOnce) {
          failMarkVoidOnce = false;
          throw new Error('CRASH_BEFORE_VOID_NOTIFIED_AT');
        }
      },
    });
    seedTeam(h1.rawDb, 'team-409', 'lead-409', [
      { workerId: 'w-a', sessionId: 's-a', label: 'Alice' },
      { workerId: 'w-b', sessionId: 's-b', label: 'Bob' },
      { workerId: 'w-c', sessionId: 's-c', label: 'Carol' },
    ]);
    await h1.hub.setTeamLinks({
      teamId: 'team-409',
      actor: 'lead',
      changes: [
        { memberASessionId: 's-a', memberBSessionId: 's-b', action: 'connect' },
        { memberASessionId: 's-a', memberBSessionId: 's-c', action: 'connect' },
      ],
    });

    h1.busySessions.add('s-b');
    const voidTarget = await h1.hub.sendPeerMessage({
      senderSessionId: 's-a',
      recipientSessionId: 's-b',
      requestId: '409-void-crash',
      body: 'VOID_BEFORE_STAMP_BODY',
    });
    expect(voidTarget.ok && voidTarget.dispatchMode === 'queued').toBe(true);
    if (!voidTarget.ok) throw new Error('expected voidTarget');
    await awaitAgentInputQueueSnapshotPersistence('s-b');

    const disc = await h1.hub.setTeamLinks({
      teamId: 'team-409',
      actor: 'user',
      changes: [{ memberASessionId: 's-a', memberBSessionId: 's-b', action: 'disconnect' }],
    });
    expect(disc.ok).toBe(true);
    const firstNoticesOnA = (h1.deliveredTurns.get('s-a') ?? []).filter(
      (t) => t.clientId === `orca-peer-void:${voidTarget.message.id}`,
    );
    expect(firstNoticesOnA).toHaveLength(1);
    const preRestartRow = h1.rawDb
      .prepare(`SELECT delivery_status, void_notified_at FROM orca_team_messages WHERE id = ?`)
      .get(voidTarget.message.id) as { delivery_status: string; void_notified_at: number | null };
    expect(preRestartRow.delivery_status).toBe('voided_disconnected');
    expect(preRestartRow.void_notified_at).toBeNull();
    await h1.dispose(true);

    const h2 = createDesktopPr4Harness({ dbPath });
    const flushed = await h2.hub.flushPendingVoidNotices({ teamId: 'team-409' });
    expect(flushed.notifiedMessageIds).toContain(voidTarget.message.id);
    const replayNoticesOnA = (h2.deliveredTurns.get('s-a') ?? []).filter(
      (t) => t.clientId === `orca-peer-void:${voidTarget.message.id}`,
    );
    expect(replayNoticesOnA).toHaveLength(0);
    const persistedVoidRows = h2.rawDb
      .prepare(`SELECT COUNT(*) AS n FROM messages WHERE session_id = 's-a' AND client_id = ?`)
      .get(`orca-peer-void:${voidTarget.message.id}`) as { n: number };
    expect(persistedVoidRows.n).toBe(1);
    const postRestartRow = h2.rawDb
      .prepare(`SELECT void_notified_at FROM orca_team_messages WHERE id = ?`)
      .get(voidTarget.message.id) as { void_notified_at: number | null };
    expect(postRestartRow.void_notified_at).not.toBeNull();

    const qClarify1 = await h2.hub.sendPeerMessage({
      senderSessionId: 's-a',
      recipientSessionId: 's-c',
      requestId: '409-clarify-1',
      body: 'Need release checksum',
    });
    expect(qClarify1.ok).toBe(true);
    h2.busySessions.add('s-a');
    const qClarify2 = await h2.hub.sendPeerMessage({
      senderSessionId: 's-c',
      recipientSessionId: 's-a',
      requestId: '409-clarify-2',
      body: 'Clarification: SHA-256 or SHA-512?',
    });
    expect(qClarify2.ok && qClarify2.dispatchMode === 'queued').toBe(true);
    const clarifyEval = await h2.hub.evaluateWorkerTurnPeerState({
      sessionId: 's-c',
      finalText: 'Asked Alice a clarifying question',
      status: 'done',
    });
    expect(clarifyEval.notifiedMutualWaitKeys).toHaveLength(0);

    h2.busySessions.delete('s-a');
    h2.coordinator.onExternalTurnSettled('s-a');
    await settleUntil(
      () => (h2.deliveredTurns.get('s-a') ?? []).some((t) => t.text.includes('SHA-256 or SHA-512')),
      'Alice received clarification question',
    );
    h2.busySessions.delete('s-a');
    h2.coordinator.onTurnEvent('s-a', 'done');
    h2.busySessions.delete('s-c');
    h2.coordinator.onTurnEvent('s-c', 'done');
    const mutualEval = await h2.hub.evaluateWorkerTurnPeerState({
      sessionId: 's-a',
      finalText: 'Ended without answering Carol',
      status: 'done',
    });
    expect(mutualEval.notifiedMutualWaitKeys).toHaveLength(1);
    expect((h2.deliveredTurns.get('lead-409') ?? []).some((t) => t.clientId.startsWith('orca-peer-mutual:'))).toBe(true);
    h2.busySessions.delete('s-a');
    h2.coordinator.onTurnEvent('s-a', 'done');
    h2.busySessions.delete('s-c');
    h2.coordinator.onTurnEvent('s-c', 'done');

    h2.busySessions.add('s-c');
    const qBeforeArchive = await h2.hub.sendPeerMessage({
      senderSessionId: 's-a',
      recipientSessionId: 's-c',
      requestId: '409-before-archive',
      body: 'Queued before Carol archived',
    });
    expect(qBeforeArchive.ok && qBeforeArchive.dispatchMode === 'queued').toBe(true);
    if (!qBeforeArchive.ok) throw new Error('expected qBeforeArchive');
    await h2.hub.handleWorkerArchivedOrRemoved({ teamId: 'team-409', workerSessionId: 's-c' });
    expect(
      (h2.deliveredTurns.get('s-a') ?? []).some((t) => t.clientId === `orca-peer-void:${qBeforeArchive.message.id}`),
    ).toBe(true);

    await h2.hub.setTeamLinks({
      teamId: 'team-409',
      actor: 'user',
      changes: [{ memberASessionId: 's-a', memberBSessionId: 's-b', action: 'connect' }],
    });
    h2.busySessions.add('s-b');
    const qRecover = await h2.hub.sendPeerMessage({
      senderSessionId: 's-a',
      recipientSessionId: 's-b',
      requestId: '409-recover-item',
      body: 'RECOVER_HEADLESS_ITEM',
    });
    expect(qRecover.ok && qRecover.dispatchMode === 'queued').toBe(true);
    await awaitAgentInputQueueSnapshotPersistence('s-b');
    await h2.dispose(true);

    const h3 = createDesktopPr4Harness({ dbPath });
    const recovered = await h3.hub.recoverPeerCollabOnStartup({ teamId: 'team-409' });
    expect(recovered.enabled).toBe(true);
    expect(recovered.restoredSessions).toContain('s-b');
    expect(recovered.resumedSessions).toContain('s-b');
    await settleUntil(
      () => (h3.deliveredTurns.get('s-b') ?? []).some((t) => t.text.includes('RECOVER_HEADLESS_ITEM')),
      'Bob received recovered queued peer message without UI window',
    );

    h3.busySessions.add('s-b');
    const qHotOff = await h3.hub.sendPeerMessage({
      senderSessionId: 's-a',
      recipientSessionId: 's-b',
      requestId: '409-hotoff',
      body: 'HOT_OFF_VOID_TARGET',
    });
    expect(qHotOff.ok && qHotOff.dispatchMode === 'queued').toBe(true);
    const hotOffRes = await h3.hub.handlePeerCollabHotDisabled({ teamId: 'team-409' });
    expect(hotOffRes.voidedMessages.some((m) => qHotOff.ok && m.id === qHotOff.message.id)).toBe(true);

    h3.setEnabled(false);
    const txBeforeOff = h3.txLog.length;
    const offRecover = await h3.hub.recoverPeerCollabOnStartup({ teamId: 'team-409' });
    expect(offRecover.enabled).toBe(false);
    const offEval = await h3.hub.evaluateWorkerTurnPeerState({
      sessionId: 's-b',
      finalText: 'Legacy turn while OFF',
      status: 'done',
    });
    expect(offEval.enabled).toBe(false);
    expect(h3.txLog.length).toBe(txBeforeOff);
    await h3.dispose(true);

    const tempQueuedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-pr4-409q-'));
    const queuedDbPath = path.join(tempQueuedDir, 'pr4-409q.sqlite');
    disposers.push(async () => { fs.rmSync(tempQueuedDir, { recursive: true, force: true }); });
    let failQueuedMarkVoidOnce = true;
    const hq1 = createDesktopPr4Harness({
      dbPath: queuedDbPath,
      onWrapTx: (txArgs) => {
        if (txArgs.action === 'markVoidNotified' && failQueuedMarkVoidOnce) {
          failQueuedMarkVoidOnce = false;
          throw new Error('CRASH_BEFORE_QUEUED_VOID_NOTIFIED_AT');
        }
      },
    });
    seedTeam(hq1.rawDb, 'team-409q', 'lead-409q', [
      { workerId: 'wq-a', sessionId: 'sq-a', label: 'AliceQ' },
      { workerId: 'wq-b', sessionId: 'sq-b', label: 'BobQ' },
    ]);
    await hq1.hub.setTeamLinks({
      teamId: 'team-409q',
      actor: 'lead',
      changes: [{ memberASessionId: 'sq-a', memberBSessionId: 'sq-b', action: 'connect' }],
    });
    hq1.busySessions.add('sq-b');
    const queuedVoidTarget = await hq1.hub.sendPeerMessage({
      senderSessionId: 'sq-a',
      recipientSessionId: 'sq-b',
      requestId: '409q-void-crash',
      body: 'VOID_QUEUED_TAKEOVER_BEFORE_STAMP',
    });
    expect(queuedVoidTarget.ok && queuedVoidTarget.dispatchMode === 'queued').toBe(true);
    if (!queuedVoidTarget.ok) throw new Error('expected queuedVoidTarget');
    await awaitAgentInputQueueSnapshotPersistence('sq-b');
    hq1.busySessions.add('sq-a');
    await hq1.hub.setTeamLinks({
      teamId: 'team-409q',
      actor: 'user',
      changes: [{ memberASessionId: 'sq-a', memberBSessionId: 'sq-b', action: 'disconnect' }],
    });
    expect(hq1.coordinator.hasPendingQueueItem('sq-a', `orca-peer-void:${queuedVoidTarget.message.id}`)).toBe(true);
    await awaitAgentInputQueueSnapshotPersistence('sq-a');
    const preQueuedVoidRow = hq1.rawDb
      .prepare(`SELECT delivery_status, void_notified_at FROM orca_team_messages WHERE id = ?`)
      .get(queuedVoidTarget.message.id) as { delivery_status: string; void_notified_at: number | null };
    expect(preQueuedVoidRow.delivery_status).toBe('voided_disconnected');
    expect(preQueuedVoidRow.void_notified_at).toBeNull();
    await hq1.dispose(true);

    const hq2 = createDesktopPr4Harness({ dbPath: queuedDbPath });
    const flushedQ = await hq2.hub.flushPendingVoidNotices({ teamId: 'team-409q' });
    expect(flushedQ.notifiedMessageIds).toContain(queuedVoidTarget.message.id);
    const snapBeforeDrain = hq2.coordinator.getQueueControlSnapshot('sq-a');
    expect(
      snapBeforeDrain.pendingQueue.filter((it) => it.clientId === `orca-peer-void:${queuedVoidTarget.message.id}`),
    ).toHaveLength(1);
    const recoveredQ = await hq2.hub.recoverPeerCollabOnStartup({ teamId: 'team-409q' });
    expect(recoveredQ.resumedSessions).toContain('sq-a');
    await settleUntil(
      () => (hq2.deliveredTurns.get('sq-a') ?? []).some((t) => t.clientId === `orca-peer-void:${queuedVoidTarget.message.id}`),
      'AliceQ receives single queued void notice after restart',
    );
    expect(
      (hq2.deliveredTurns.get('sq-a') ?? []).filter((t) => t.clientId === `orca-peer-void:${queuedVoidTarget.message.id}`),
    ).toHaveLength(1);
    await hq2.dispose(true);
  });

  it('4.11-C: uncertain peer steer isolates without blind resend or premature AutoBridge across turn-end, pause/resume, restart replay, mismatched and simulated matched late confirmation', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-pr4-411-'));
    const dbPath = path.join(tempDir, 'pr4-411.sqlite');
    disposers.push(async () => { fs.rmSync(tempDir, { recursive: true, force: true }); });

    let steerAttempts = 0;
    const h1 = createDesktopPr4Harness({
      dbPath,
      onSteerToAgent: async () => {
        steerAttempts += 1;
        throw new Error('simulated transport drop after steer handoff');
      },
    });
    seedTeam(h1.rawDb, 'team-411', 'lead-411', [
      { workerId: 'w-a', sessionId: 's-a', label: 'Alpha' },
      { workerId: 'w-b', sessionId: 's-b', label: 'Beta' },
    ]);
    await h1.hub.setTeamLinks({
      teamId: 'team-411',
      actor: 'lead',
      changes: [{ memberASessionId: 's-a', memberBSessionId: 's-b', action: 'connect' }],
    });

    await h1.team.sendToWorker({ callerLeadSessionId: 'lead-411', targetSessionId: 's-a', message: 'Task A needing Beta steer' });
    const idA = (h1.deliveredTurns.get('s-a') ?? [])[0]!.clientId;
    await h1.team.sendToWorker({ callerLeadSessionId: 'lead-411', targetSessionId: 's-b', message: 'Beta busy baseline' });
    expect(h1.busySessions.has('s-b')).toBe(true);

    const uncSteer = await h1.hub.sendPeerMessage({
      senderSessionId: 's-a',
      recipientSessionId: 's-b',
      requestId: '411-uncertain-req',
      assignmentId: idA,
      delivery: 'steer',
      body: 'UNCERTAIN_PEER_STEER_PAYLOAD',
    });
    expect(uncSteer.ok).toBe(false);
    if (uncSteer.ok) throw new Error('expected uncertain error');
    expect(uncSteer.errorCode).toBe('DELIVERY_UNKNOWN');
    expect(steerAttempts).toBe(1);
    const uncMsgId = uncSteer.record!.id;
    await awaitAgentInputQueueSnapshotPersistence('s-b');

    await h1.completeTurn('s-a', 'Turn ended while steer uncertain');
    expect(h1.autoBridgeCalls).toHaveLength(0);
    expect(h1.team.getWorkerPendingLeadAssignments('s-a').find((x) => x.assignmentId === idA)?.status).toBe('delivery_unknown');

    await h1.team.sendToWorker({ callerLeadSessionId: 'lead-411', targetSessionId: 's-a', message: 'Independent Task B' });
    const idB = (h1.deliveredTurns.get('s-a') ?? []).at(-1)!.clientId;
    await h1.completeTurn('s-a', 'TASK_B_SUCCEEDED_NORMALLY');
    h1.finishLeadTurn('lead-411');
    expect(h1.autoBridgeCalls.some((c) => c.sourceMessageClientId === idB && c.message.includes('TASK_B_SUCCEEDED_NORMALLY'))).toBe(true);
    expect(h1.team.getWorkerPendingLeadAssignments('s-a').find((x) => x.assignmentId === idA)?.status).toBe('delivery_unknown');

    h1.coordinator.setExecutionPaused('s-b', true);
    h1.coordinator.setExecutionPaused('s-b', false);
    await h1.completeTurn('s-b', 'Beta finished baseline');
    h1.finishLeadTurn('lead-411');
    expect(steerAttempts).toBe(1);
    const bSnapBeforeRestart = h1.coordinator.getQueueControlSnapshot('s-b');
    const uncItem = bSnapBeforeRestart.pendingQueue.find((item: AgentInputQueuedMessage) => item.clientId === uncMsgId);
    expect(uncItem?.orcaPeerDelivery?.steerState).toBe('uncertain');
    const storedCorrelation = {
      messageUuid: uncItem?.orcaPeerDelivery?.steerMessageUuid,
      sessionInstanceId: uncItem?.orcaPeerDelivery?.steerSessionInstanceId,
      turnGeneration: uncItem?.orcaPeerDelivery?.steerTurnGeneration,
    };
    await h1.dispose(true);

    const h2 = createDesktopPr4Harness({ dbPath });
    disposers.push(() => h2.dispose(true));
    await h2.coordinator.ensureQueueRestored('s-b');
    const replay = await h2.hub.sendPeerMessage({
      senderSessionId: 's-a',
      recipientSessionId: 's-b',
      requestId: '411-uncertain-req',
      assignmentId: idA,
      delivery: 'steer',
      body: 'UNCERTAIN_PEER_STEER_PAYLOAD',
    });
    expect(replay.ok).toBe(false);
    if (!replay.ok) {
      expect(replay.deduplicated).toBe(true);
      expect(replay.errorCode).toBe('DELIVERY_UNKNOWN');
    }

    const mismatch = await h2.coordinator.reconcileUncertainPeerSteer('s-b', {
      clientId: uncMsgId,
      outcome: 'confirmed',
      messageUuid: 'wrong-uuid',
      sessionInstanceId: storedCorrelation.sessionInstanceId,
      turnGeneration: storedCorrelation.turnGeneration,
    });
    expect(mismatch.applied).toBe(false);

    const matched = await h2.coordinator.reconcileUncertainPeerSteer('s-b', {
      clientId: uncMsgId,
      outcome: 'confirmed',
      messageUuid: storedCorrelation.messageUuid,
      sessionInstanceId: storedCorrelation.sessionInstanceId,
      turnGeneration: storedCorrelation.turnGeneration,
    });
    expect(matched.applied).toBe(true);
    const reconciledRow = h2.rawDb
      .prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`)
      .get(uncMsgId) as { delivery_status: string };
    expect(reconciledRow.delivery_status).toBe('accepted');
  });

  it('4.02-C review: Desktop auto-attributes omitted assignmentId across live and restart, avoids pure-peer/multi-assignment guessing, and allows same-assignment merge', async () => {
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-pr4-402-rev-'));
    const dbPath = path.join(dbDir, 'pr4.sqlite');
    disposers.push(async () => fs.rmSync(dbDir, { recursive: true, force: true }));

    const h1 = createDesktopPr4Harness({ dbPath });
    disposers.push(() => h1.dispose(true));
    seedTeam(h1.rawDb, 'team-dr402', 'lead-dr402', [
      { workerId: 'wd4-a', sessionId: 'sd4-a', label: 'Alpha' },
      { workerId: 'wd4-b', sessionId: 'sd4-b', label: 'Beta' },
      { workerId: 'wd4-c', sessionId: 'sd4-c', label: 'Gamma' },
    ]);
    await h1.hub.setTeamLinks({
      teamId: 'team-dr402',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sd4-a', memberBSessionId: 'sd4-b', action: 'connect' },
        { memberASessionId: 'sd4-b', memberBSessionId: 'sd4-c', action: 'connect' },
      ],
    });

    const assign1 = await h1.team.sendToWorker({
      callerLeadSessionId: 'lead-dr402',
      targetSessionId: 'sd4-a',
      message: 'Assignment A needing Beta',
    });
    expect(assign1.ok).toBe(true);
    const idA = (h1.deliveredTurns.get('sd4-a') ?? []).at(-1)!.clientId;

    const qLive = await h1.hub.sendPeerMessage({
      senderSessionId: 'sd4-a',
      recipientSessionId: 'sd4-b',
      requestId: 'dr402-q-live',
      body: 'Question omitting assignmentId',
    });
    expect(qLive.ok).toBe(true);
    if (!qLive.ok) throw new Error('expected qLive');
    expect(qLive.message.assignmentId).toBe(idA);

    const purePeerQ = await h1.hub.sendPeerMessage({
      senderSessionId: 'sd4-b',
      recipientSessionId: 'sd4-c',
      requestId: 'dr402-pure-peer',
      body: 'Pure peer without Lead assignment',
    });
    expect(purePeerQ.ok).toBe(true);
    if (!purePeerQ.ok) throw new Error('expected purePeerQ');
    expect(purePeerQ.message.assignmentId).toBeNull();
    expect(h1.team.getWorkerPendingLeadAssignments('sd4-b')).toHaveLength(0);

    await h1.completeTurn('sd4-a', 'Waiting on Beta');
    expect(h1.team.getWorkerPendingLeadAssignments('sd4-a').find((a) => a.assignmentId === idA)?.status).toBe('waiting_peer');
    expect(h1.autoBridgeCalls).toHaveLength(0);
    await h1.dispose(true);

    const h2 = createDesktopPr4Harness({ dbPath });
    disposers.push(() => h2.dispose(true));
    const reply = await h2.hub.sendPeerMessage({
      senderSessionId: 'sd4-b',
      recipientSessionId: 'sd4-a',
      requestId: 'dr402-r-live',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [qLive.message.id],
      body: 'Beta answer after restart',
    });
    expect(reply.ok).toBe(true);
    await h2.completeTurn('sd4-a', 'FINAL_DR402_RESTART');
    expect(h2.autoBridgeCalls.filter((c) => c.message.includes('FINAL_DR402_RESTART'))).toHaveLength(1);
    expect(h2.team.getWorkerPendingLeadAssignments('sd4-a').find((a) => a.assignmentId === idA)?.status).toBe('settled');

    h2.busySessions.add('sd4-b');
    const assign2 = await h2.team.sendToWorker({
      callerLeadSessionId: 'lead-dr402',
      targetSessionId: 'sd4-a',
      message: 'Assignment A2 for same-assignment merge',
    });
    expect(assign2.ok).toBe(true);
    const idA2 = (h2.deliveredTurns.get('sd4-a') ?? []).at(-1)!.clientId;
    const m1 = await h2.hub.sendPeerMessage({
      senderSessionId: 'sd4-a',
      recipientSessionId: 'sd4-b',
      requestId: 'dr402-m1',
      body: 'Part 1',
    });
    const m2 = await h2.hub.sendPeerMessage({
      senderSessionId: 'sd4-a',
      recipientSessionId: 'sd4-b',
      requestId: 'dr402-m2',
      body: 'Part 2',
    });
    const mOther = await h2.hub.sendPeerMessage({
      senderSessionId: 'sd4-a',
      recipientSessionId: 'sd4-b',
      requestId: 'dr402-m-other',
      assignmentId: 'explicit-other-assign',
      body: 'Different assignment',
    });
    expect(m1.ok && m2.ok && mOther.ok).toBe(true);
    if (!m1.ok || !m2.ok || !mOther.ok) throw new Error('expected m1/m2/mOther');
    expect(m1.message.assignmentId).toBe(idA2);
    expect(m2.message.assignmentId).toBe(idA2);

    const diffMerge = await h2.hub.mergePeerQueuedMessages({
      callerSessionId: 'sd4-a',
      targetSessionId: 'sd4-b',
      messageIds: [m2.message.id, mOther.message.id],
      mergedBody: 'Reject diff assignment',
    });
    expect(diffMerge.ok).toBe(false);
    if (!diffMerge.ok) expect(diffMerge.errorCode).toBe('INDEPENDENT_ASSIGNMENT');

    const sameMerge = await h2.hub.mergePeerQueuedMessages({
      callerSessionId: 'sd4-a',
      targetSessionId: 'sd4-b',
      messageIds: [m1.message.id, m2.message.id],
      mergedBody: 'Merged Part 1 + Part 2',
    });
    expect(sameMerge.ok).toBe(true);
  });

  it('4.03-C & 4.05-C review: Desktop Lead steer supplement (ON & OFF), cancel/merge queued Lead assignments, and retryLastError ID replacement', async () => {
    const h = createDesktopPr4Harness();
    disposers.push(() => h.dispose());
    seedTeam(h.rawDb, 'team-dr403', 'lead-dr403', [
      { workerId: 'wd3-m', sessionId: 'sd3-m', label: 'Main' },
      { workerId: 'wd3-p', sessionId: 'sd3-p', label: 'Peer' },
    ]);

    const a1 = await h.team.sendToWorker({
      callerLeadSessionId: 'lead-dr403',
      targetSessionId: 'sd3-m',
      message: 'Task A',
    });
    expect(a1.ok).toBe(true);
    const s1 = await h.team.sendToWorker({
      callerLeadSessionId: 'lead-dr403',
      targetSessionId: 'sd3-m',
      message: 'Supplement: Linux only',
      delivery: 'steer',
    });
    expect(s1).toMatchObject({ ok: true, wakeKind: 'steered' });
    await h.completeTurn('sd3-m', 'FINAL_STEER_ON');
    expect(h.autoBridgeCalls.filter((c) => c.message.includes('FINAL_STEER_ON'))).toHaveLength(1);
    expect(h.autoBridgeCalls.some((c) => c.message.includes('shared turn covering multiple assignments'))).toBe(false);
    expect(h.team.getWorkerPendingLeadAssignments('sd3-m').map((a) => a.status)).toEqual(['settled']);
    expect(h.team.hasPendingWorkerReport('sd3-m')).toBe(false);

    await h.team.sendToWorker({ callerLeadSessionId: 'lead-dr403', targetSessionId: 'sd3-m', message: 'Task W1' });
    await h.team.sendToWorker({ callerLeadSessionId: 'lead-dr403', targetSessionId: 'sd3-m', message: 'Task W2 cancel' });
    const cancelId = h.coordinator.getQueueControlSnapshot('sd3-m').pendingQueue[0]!.clientId;
    const cancelled = await h.team.cancelWorkerQueuedMessage({
      callerLeadSessionId: 'lead-dr403',
      workerRef: 'wd3-m',
      queuedMessageId: cancelId,
    });
    expect(cancelled.ok).toBe(true);
    await h.completeTurn('sd3-m', 'FINAL_W1');
    expect(h.team.hasPendingWorkerReport('sd3-m')).toBe(false);
    expect(h.team.getWorkerPendingLeadAssignments('sd3-m').some((a) => a.assignmentId === cancelId)).toBe(false);

    await h.team.sendToWorker({ callerLeadSessionId: 'lead-dr403', targetSessionId: 'sd3-m', message: 'Task M1' });
    await h.team.sendToWorker({ callerLeadSessionId: 'lead-dr403', targetSessionId: 'sd3-m', message: 'Task M2' });
    await h.team.sendToWorker({ callerLeadSessionId: 'lead-dr403', targetSessionId: 'sd3-m', message: 'Task M3' });
    const mergeIds = h.coordinator.getQueueControlSnapshot('sd3-m').pendingQueue.map((i) => i.clientId);
    const merged = await h.team.mergeWorkerQueuedMessages({
      callerLeadSessionId: 'lead-dr403',
      workerRef: 'wd3-m',
      queuedMessageIds: mergeIds,
      message: 'M2+M3',
    });
    expect(merged.ok).toBe(true);
    await h.completeTurn('sd3-m', 'FINAL_M1');
    await settleUntil(() => h.busySessions.has('sd3-m'), 'sd3-m dequeued M2+M3');
    await h.completeTurn('sd3-m', 'FINAL_M23');
    expect(h.autoBridgeCalls.filter((c) => c.message.includes('FINAL_M23'))).toHaveLength(1);
    expect(h.team.hasPendingWorkerReport('sd3-m')).toBe(false);
    expect(h.team.getWorkerPendingLeadAssignments('sd3-m').some((a) => a.assignmentId === mergeIds[1])).toBe(false);

    await h.team.sendToWorker({ callerLeadSessionId: 'lead-dr403', targetSessionId: 'sd3-m', message: 'Task R1' });
    await h.team.sendToWorker({ callerLeadSessionId: 'lead-dr403', targetSessionId: 'sd3-m', message: 'Task R2 retry' });
    const r2OrigId = h.coordinator.getQueueControlSnapshot('sd3-m').pendingQueue[0]!.clientId;
    await h.completeTurn('sd3-m', 'FINAL_R1');
    await settleUntil(() => h.busySessions.has('sd3-m'), 'sd3-m dequeued R2');
    h.busySessions.delete('sd3-m');
    h.coordinator.onTurnEvent('sd3-m', 'error', 'transient');
    await h.coordinator.retryLastError('sd3-m');
    await settleUntil(() => h.busySessions.has('sd3-m'), 'sd3-m retried R2');
    const retriedId = (h.deliveredTurns.get('sd3-m') ?? []).at(-1)!.clientId;
    expect(retriedId).not.toBe(r2OrigId);
    await h.completeTurn('sd3-m', 'FINAL_R2_RETRIED');
    expect(h.autoBridgeCalls.filter((c) => c.message.includes('FINAL_R2_RETRIED'))).toHaveLength(1);
    const afterRetry = h.team.getWorkerPendingLeadAssignments('sd3-m');
    expect(afterRetry.find((a) => a.assignmentId === r2OrigId)?.status).toBe('settled');
    expect(afterRetry.some((a) => a.assignmentId === retriedId)).toBe(false);
    expect(h.team.hasPendingWorkerReport('sd3-m')).toBe(false);

    const hOff = createDesktopPr4Harness({ enabled: false });
    disposers.push(() => hOff.dispose());
    seedTeam(hOff.rawDb, 'team-dr403-off', 'lead-dr403-off', [
      { workerId: 'wd3-off', sessionId: 'sd3-off', label: 'OffMain' },
    ]);
    await hOff.team.sendToWorker({ callerLeadSessionId: 'lead-dr403-off', targetSessionId: 'sd3-off', message: 'Legacy Task A' });
    hOff.rawDb.prepare(`UPDATE orca_workers SET status = 'running' WHERE id = 'wd3-off'`).run();
    const sOff = await hOff.team.sendToWorker({
      callerLeadSessionId: 'lead-dr403-off',
      targetSessionId: 'sd3-off',
      message: 'Legacy supplement',
      delivery: 'steer',
    });
    expect(sOff).toMatchObject({ ok: true, wakeKind: 'steered' });
    hOff.rawDb.prepare(`UPDATE orca_workers SET status = 'running' WHERE id = 'wd3-off'`).run();
    await hOff.completeTurn('sd3-off', 'FINAL_LEGACY_OFF');
    expect(hOff.autoBridgeCalls.filter((c) => c.message.includes('FINAL_LEGACY_OFF'))).toHaveLength(1);
  });

  it('4.06-C & 4.07-C review: Desktop clears revision chain R3->R2->R1, preserves parallel branch, notifies branch tip only, handles C2->A, Rboth, and Rlate', async () => {
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-pr4-406-rev-'));
    const dbPath = path.join(dbDir, 'pr4.sqlite');
    disposers.push(async () => fs.rmSync(dbDir, { recursive: true, force: true }));

    const h1 = createDesktopPr4Harness({ dbPath });
    disposers.push(() => h1.dispose(true));
    seedTeam(h1.rawDb, 'team-dr406', 'lead-dr406', [
      { workerId: 'wd6-qa', sessionId: 'sd6-qa', label: 'QA' },
      { workerId: 'wd6-lin', sessionId: 'sd6-lin', label: 'Linux' },
      { workerId: 'wd6-win', sessionId: 'sd6-win', label: 'Windows' },
    ]);
    await h1.hub.setTeamLinks({
      teamId: 'team-dr406',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sd6-qa', memberBSessionId: 'sd6-lin', action: 'connect' },
        { memberASessionId: 'sd6-qa', memberBSessionId: 'sd6-win', action: 'connect' },
      ],
    });

    const mA = await h1.hub.sendPeerMessage({
      senderSessionId: 'sd6-lin',
      recipientSessionId: 'sd6-qa',
      requestId: 'dr406-A',
      messageKind: 'notice',
      expectsReply: false,
      body: 'A v1',
    });
    if (!mA.ok) throw new Error('expected mA');
    await h1.completeTurn('sd6-qa', 'Noted A');
    const r1 = await h1.hub.recordLeadReportAdoption({
      teamId: 'team-dr406',
      reporterSessionId: 'sd6-qa',
      leadSessionId: 'lead-dr406',
      reportId: 'R1',
      adoptedMessageIds: [mA.message.id],
      summary: 'R1',
    });
    if (!r1.ok) throw new Error('expected r1');
    const mC1 = await h1.hub.sendPeerMessage({
      senderSessionId: 'sd6-lin',
      recipientSessionId: 'sd6-qa',
      requestId: 'dr406-C1',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: mA.message.id,
      body: 'C1 v2',
    });
    if (!mC1.ok) throw new Error('expected mC1');
    h1.finishLeadTurn('lead-dr406');
    while (h1.busySessions.has('sd6-qa')) await h1.completeTurn('sd6-qa', 'Noted');

    const r2 = await h1.hub.recordLeadReportAdoption({
      teamId: 'team-dr406',
      reporterSessionId: 'sd6-qa',
      leadSessionId: 'lead-dr406',
      reportId: 'R2',
      adoptedMessageIds: [mC1.message.id],
      correctsMessageId: r1.message.id,
      summary: 'R2',
    });
    if (!r2.ok) throw new Error('expected r2');
    const leadBeforeC2 = (h1.deliveredTurns.get('lead-dr406') ?? []).length;
    const mC2 = await h1.hub.sendPeerMessage({
      senderSessionId: 'sd6-lin',
      recipientSessionId: 'sd6-qa',
      requestId: 'dr406-C2',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: mC1.message.id,
      body: 'C2 v3',
    });
    if (!mC2.ok) throw new Error('expected mC2');
    const leadAfterC2 = (h1.deliveredTurns.get('lead-dr406') ?? []).slice(leadBeforeC2);
    expect(leadAfterC2).toHaveLength(1);
    expect(leadAfterC2[0]!.text).toContain('report_id: R2');
    expect(leadAfterC2[0]!.text).not.toContain('report_id: R1');
    h1.finishLeadTurn('lead-dr406');
    while (h1.busySessions.has('sd6-qa')) await h1.completeTurn('sd6-qa', 'Noted');

    const r3 = await h1.hub.recordLeadReportAdoption({
      teamId: 'team-dr406',
      reporterSessionId: 'sd6-qa',
      leadSessionId: 'lead-dr406',
      reportId: 'R3',
      adoptedMessageIds: [mC2.message.id],
      correctsMessageId: r2.message.id,
      summary: 'R3',
    });
    expect(r3.ok).toBe(true);
    const allChain = await h1.hub.listPendingReportReviews({ teamId: 'team-dr406' });
    expect(allChain.reviews.map((r) => [r.report.requestId, r.pendingCorrections.length])).toEqual([
      ['R1', 0],
      ['R2', 0],
      ['R3', 0],
    ]);

    const mDirectBase = await h1.hub.sendPeerMessage({
      senderSessionId: 'sd6-lin',
      recipientSessionId: 'sd6-qa',
      requestId: 'dr406-direct-base',
      messageKind: 'notice',
      expectsReply: false,
      body: 'Direct base v1',
    });
    if (!mDirectBase.ok) throw new Error('expected mDirectBase');
    while (h1.busySessions.has('sd6-qa')) await h1.completeTurn('sd6-qa', 'Noted DirectBase');
    const rDirect1 = await h1.hub.recordLeadReportAdoption({
      teamId: 'team-dr406',
      reporterSessionId: 'sd6-qa',
      leadSessionId: 'lead-dr406',
      reportId: 'Rdirect1',
      adoptedMessageIds: [mDirectBase.message.id],
      summary: 'Rdirect1',
    });
    expect(rDirect1.ok).toBe(true);
    const mC2Direct = await h1.hub.sendPeerMessage({
      senderSessionId: 'sd6-lin',
      recipientSessionId: 'sd6-qa',
      requestId: 'dr406-C2-directA',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: mDirectBase.message.id,
      body: 'Direct correction on base',
    });
    expect(mC2Direct.ok).toBe(true);
    h1.finishLeadTurn('lead-dr406');
    while (h1.busySessions.has('sd6-qa')) await h1.completeTurn('sd6-qa', 'Noted C2Direct');
    expect((await h1.hub.listPendingReportReviews({ teamId: 'team-dr406', reportId: 'Rdirect1' })).reviews[0]?.pendingCorrections).toHaveLength(1);

    const rBoth = await h1.hub.recordLeadReportAdoption({
      teamId: 'team-dr406',
      reporterSessionId: 'sd6-qa',
      leadSessionId: 'lead-dr406',
      reportId: 'Rboth',
      adoptedMessageIds: [mA.message.id, mC2.message.id],
      summary: 'Rboth',
    });
    expect(rBoth.ok).toBe(true);
    expect((await h1.hub.listPendingReportReviews({ teamId: 'team-dr406', reportId: 'Rboth' })).reviews[0]?.pendingCorrections).toHaveLength(0);

    const mWin = await h1.hub.sendPeerMessage({
      senderSessionId: 'sd6-win',
      recipientSessionId: 'sd6-qa',
      requestId: 'dr406-W',
      messageKind: 'notice',
      expectsReply: false,
      body: 'Win v1',
    });
    if (!mWin.ok) throw new Error('expected mWin');
    while (h1.busySessions.has('sd6-qa')) await h1.completeTurn('sd6-qa', 'Noted');
    const rPar1 = await h1.hub.recordLeadReportAdoption({
      teamId: 'team-dr406',
      reporterSessionId: 'sd6-qa',
      leadSessionId: 'lead-dr406',
      reportId: 'Rpar1',
      adoptedMessageIds: [mWin.message.id],
      summary: 'Rpar1',
    });
    if (!rPar1.ok) throw new Error('expected rPar1');
    const rPar2 = await h1.hub.recordLeadReportAdoption({
      teamId: 'team-dr406',
      reporterSessionId: 'sd6-qa',
      leadSessionId: 'lead-dr406',
      reportId: 'Rpar2',
      adoptedMessageIds: [mWin.message.id],
      correctsMessageId: rPar1.message.id,
      summary: 'Rpar2 sibling still stale',
    });
    expect(rPar2.ok).toBe(true);
    const mWinC1 = await h1.hub.sendPeerMessage({
      senderSessionId: 'sd6-win',
      recipientSessionId: 'sd6-qa',
      requestId: 'dr406-WC1',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: mWin.message.id,
      body: 'Win v2',
    });
    if (!mWinC1.ok) throw new Error('expected mWinC1');
    h1.finishLeadTurn('lead-dr406');
    while (h1.busySessions.has('sd6-qa')) await h1.completeTurn('sd6-qa', 'Noted WinC1');
    const rPar3 = await h1.hub.recordLeadReportAdoption({
      teamId: 'team-dr406',
      reporterSessionId: 'sd6-qa',
      leadSessionId: 'lead-dr406',
      reportId: 'Rpar3',
      adoptedMessageIds: [mWinC1.message.id],
      correctsMessageId: rPar1.message.id,
      summary: 'Rpar3 clears Rpar1 only, not parallel sibling Rpar2',
    });
    expect(rPar3.ok).toBe(true);
    const parState = await h1.hub.listPendingReportReviews({ teamId: 'team-dr406' });
    expect(parState.reviews.find((r) => r.report.requestId === 'Rpar1')?.pendingCorrections).toHaveLength(0);
    expect(parState.reviews.find((r) => r.report.requestId === 'Rpar2')?.pendingCorrections).toHaveLength(1);
    expect(parState.reviews.find((r) => r.report.requestId === 'Rpar3')?.pendingCorrections).toHaveLength(0);

    const leadBeforeLate = (h1.deliveredTurns.get('lead-dr406') ?? []).length;
    await h1.hub.recordLeadReportAdoption({
      teamId: 'team-dr406',
      reporterSessionId: 'sd6-qa',
      leadSessionId: 'lead-dr406',
      reportId: 'Rlate',
      adoptedMessageIds: [mWin.message.id],
      summary: 'Rlate',
    });
    expect((h1.deliveredTurns.get('lead-dr406') ?? []).slice(leadBeforeLate).some((t) => t.text.includes('report_id: Rlate'))).toBe(true);
    await h1.dispose(true);

    const h2 = createDesktopPr4Harness({ dbPath });
    disposers.push(() => h2.dispose(true));
    const afterRestart = await h2.hub.listPendingReportReviews({ teamId: 'team-dr406' });
    expect(afterRestart.reviews.find((r) => r.report.requestId === 'R1')?.pendingCorrections).toHaveLength(0);
    expect(afterRestart.reviews.find((r) => r.report.requestId === 'R2')?.pendingCorrections).toHaveLength(0);
    expect(afterRestart.reviews.find((r) => r.report.requestId === 'Rboth')?.pendingCorrections).toHaveLength(0);
    expect(afterRestart.reviews.find((r) => r.report.requestId === 'Rlate')?.pendingCorrections).toHaveLength(1);
    const rec = await h2.hub.recoverPeerCollabOnStartup({ teamId: 'team-dr406' });
    expect(rec.notifiedReviewKeys.some((k) => k.startsWith(`${r1.message.id}:`) || k.startsWith(`${r2.message.id}:`))).toBe(false);
    expect(h2.deliveredTurns.get('lead-dr406') ?? []).toHaveLength(0);
  });

  it('4.04-C & 4.09-C review: Desktop dual-question fallback closure across restart, partial explicit reply, reverse question, active downstream C, and explicit user pause across restart', async () => {
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-pr4-409-rev-'));
    const dbPath = path.join(dbDir, 'pr4.sqlite');
    disposers.push(async () => fs.rmSync(dbDir, { recursive: true, force: true }));

    const h1 = createDesktopPr4Harness({ dbPath });
    disposers.push(() => h1.dispose(true));
    seedTeam(h1.rawDb, 'team-dr409', 'lead-dr409', [
      { workerId: 'wd9-a', sessionId: 'sd9-a', label: 'Alice' },
      { workerId: 'wd9-b', sessionId: 'sd9-b', label: 'Bob' },
      { workerId: 'wd9-c', sessionId: 'sd9-c', label: 'Carol' },
    ]);
    await h1.hub.setTeamLinks({
      teamId: 'team-dr409',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sd9-a', memberBSessionId: 'sd9-b', action: 'connect' },
        { memberASessionId: 'sd9-a', memberBSessionId: 'sd9-c', action: 'connect' },
      ],
    });

    await h1.team.sendToWorker({ callerLeadSessionId: 'lead-dr409', targetSessionId: 'sd9-a', message: 'Dual task' });
    const idDual = (h1.deliveredTurns.get('sd9-a') ?? []).at(-1)!.clientId;
    h1.busySessions.add('sd9-b');
    const q1 = await h1.hub.sendPeerMessage({ senderSessionId: 'sd9-a', recipientSessionId: 'sd9-b', requestId: 'dr409-q1', assignmentId: idDual, body: 'Q1' });
    const q2 = await h1.hub.sendPeerMessage({ senderSessionId: 'sd9-a', recipientSessionId: 'sd9-b', requestId: 'dr409-q2', assignmentId: idDual, body: 'Q2' });
    if (!q1.ok || !q2.ok) throw new Error('expected q1/q2');
    await h1.completeTurn('sd9-b', 'Free');
    await settleUntil(() => {
      const r1 = h1.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(q1.message.id) as { delivery_status: string } | undefined;
      const r2 = h1.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(q2.message.id) as { delivery_status: string } | undefined;
      return h1.busySessions.has('sd9-b') && r1?.delivery_status === 'accepted' && r2?.delivery_status === 'accepted';
    }, 'Bob dequeued and accepted Q1+Q2');
    await h1.completeTurn('sd9-b', 'BOTH_ANSWERS_ONCE');
    expect(h1.coordinator.getQueueControlSnapshot('sd9-a').pendingQueue.some((i) => i.clientId.startsWith('orca-peer-noreply:'))).toBe(true);

    await h1.completeTurn('sd9-a', 'Waiting for queued fallback');
    expect(h1.team.getWorkerPendingLeadAssignments('sd9-a').find((a) => a.assignmentId === idDual)?.status).toBe('waiting_peer');
    await settleUntil(() => (h1.deliveredTurns.get('sd9-a') ?? []).length >= 2, 'Fallback entered Alice turn');
    const fbTurn = (h1.deliveredTurns.get('sd9-a') ?? []).at(-1)!;
    expect(fbTurn.text).toContain('BOTH_ANSWERS_ONCE');
    expect(fbTurn.clientId).toContain(q1.message.id);
    expect(fbTurn.clientId).toContain(q2.message.id);
    await h1.completeTurn('sd9-a', 'ALICE_DONE_DUAL');
    expect(h1.autoBridgeCalls.filter((c) => c.message.includes('ALICE_DONE_DUAL'))).toHaveLength(1);
    await h1.dispose(true);

    const h2 = createDesktopPr4Harness({ dbPath });
    disposers.push(() => h2.dispose(true));
    const rec = await h2.hub.recoverPeerCollabOnStartup({ teamId: 'team-dr409' });
    expect(rec.notifiedWaitKeys).toHaveLength(0);
    expect(h2.deliveredTurns.get('sd9-a') ?? []).toHaveLength(0);
    expect(h2.coordinator.getQueueControlSnapshot('sd9-a').pendingQueue).toHaveLength(0);

    const revQ = await h2.hub.sendPeerMessage({
      senderSessionId: 'sd9-b',
      recipientSessionId: 'sd9-a',
      requestId: 'dr409-rev',
      body: 'Reverse question',
    });
    expect(revQ.ok).toBe(true);
    await h2.completeTurn('sd9-a', 'Reverse reply');
    expect(h2.deliveredTurns.get('lead-dr409') ?? []).toHaveLength(0);
    await h2.completeTurn('sd9-b', 'Noted reverse');

    h2.busySessions.add('sd9-c');
    const mq1 = await h2.hub.sendPeerMessage({ senderSessionId: 'sd9-a', recipientSessionId: 'sd9-b', requestId: 'dr409-m1', body: 'A->B' });
    const mq2 = await h2.hub.sendPeerMessage({ senderSessionId: 'sd9-b', recipientSessionId: 'sd9-a', requestId: 'dr409-m2', body: 'B->A' });
    const mq3 = await h2.hub.sendPeerMessage({ senderSessionId: 'sd9-a', recipientSessionId: 'sd9-c', requestId: 'dr409-m3', body: 'A->C active' });
    if (!mq1.ok || !mq2.ok || !mq3.ok) throw new Error('expected mq1/mq2/mq3');
    await h2.completeTurn('sd9-a', 'Waiting on B and active C');
    await h2.completeTurn('sd9-b', 'Waiting on A');
    expect(h2.deliveredTurns.get('lead-dr409') ?? []).toHaveLength(0);
    await h2.completeTurn('sd9-c', 'Carol free');
    await settleUntil(() => h2.busySessions.has('sd9-c'), 'Carol dequeued mq3');
    await h2.hub.sendPeerMessage({
      senderSessionId: 'sd9-c',
      recipientSessionId: 'sd9-a',
      requestId: 'dr409-c-reply',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [mq3.message.id],
      body: 'Carol reply',
    });
    await h2.completeTurn('sd9-c', 'Done');
    await h2.completeTurn('sd9-a', 'Still waiting on Bob');
    expect((h2.deliveredTurns.get('lead-dr409') ?? []).filter((t) => t.clientId.startsWith('orca-peer-mutual:'))).toHaveLength(1);
    await h2.hub.sendPeerMessage({
      senderSessionId: 'sd9-b',
      recipientSessionId: 'sd9-a',
      requestId: 'dr409-m1-close',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [mq1.message.id],
      body: 'Close mq1',
    });
    await h2.hub.sendPeerMessage({
      senderSessionId: 'sd9-a',
      recipientSessionId: 'sd9-b',
      requestId: 'dr409-m2-close',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [mq2.message.id],
      body: 'Close mq2',
    });
    while (h2.busySessions.has('sd9-a')) await h2.completeTurn('sd9-a', 'Closed mutual');
    while (h2.busySessions.has('sd9-b')) await h2.completeTurn('sd9-b', 'Closed mutual');

    h2.busySessions.add('sd9-b');
    const pWait = await h2.hub.sendPeerMessage({
      senderSessionId: 'sd9-a',
      recipientSessionId: 'sd9-b',
      requestId: 'dr409-paused-q',
      body: 'Wait before user pause',
    });
    const pHeld = await h2.hub.sendPeerMessage({
      senderSessionId: 'sd9-a',
      recipientSessionId: 'sd9-b',
      requestId: 'dr409-paused-held',
      body: 'Held follow-up',
    });
    if (!pWait.ok || !pHeld.ok) throw new Error('expected pWait/pHeld');
    h2.coordinator.hold('sd9-b', pHeld.message.id);
    h2.coordinator.stop('sd9-b', { keepQueue: true, pauseQueue: true });
    await h2.completeTurn('sd9-b', 'Paused turn end', { skipAutoDrain: true });
    await awaitAgentInputQueueSnapshotPersistence('sd9-b');
    await h2.dispose(true);

    const h3 = createDesktopPr4Harness({ dbPath });
    disposers.push(() => h3.dispose(true));
    const recPaused = await h3.hub.recoverPeerCollabOnStartup({ teamId: 'team-dr409' });
    expect(recPaused.notifiedWaitKeys).not.toContain(pWait.message.id);
    const snapPaused = h3.coordinator.getQueueControlSnapshot('sd9-b');
    expect(h3.coordinator.isQueuePaused('sd9-b')).toBe(true);
    expect(snapPaused.pendingQueue.some((i) => i.clientId === pHeld.message.id && i.held === true)).toBe(true);
    expect(h3.deliveredTurns.get('sd9-a') ?? []).toHaveLength(0);
    h3.coordinator.releaseHold('sd9-b', pHeld.message.id);
    h3.coordinator.resume('sd9-b');
    await settleUntil(() => (h3.deliveredTurns.get('sd9-b') ?? []).length >= 1, 'Resumed Bob drained in order');
    expect((h3.deliveredTurns.get('sd9-b') ?? [])[0]!.text).toContain('Wait before user pause');
    await h3.completeTurn('sd9-b', 'Answered paused work');
    while (h3.busySessions.has('sd9-b')) await h3.completeTurn('sd9-b', 'Drained rest');
    while (h3.busySessions.has('sd9-a')) await h3.completeTurn('sd9-a', 'Noted paused fallback');

    h3.busySessions.add('sd9-b');
    const qp1 = await h3.hub.sendPeerMessage({ senderSessionId: 'sd9-a', recipientSessionId: 'sd9-b', requestId: 'dr409-part1', body: 'Part Q1' });
    const qp2 = await h3.hub.sendPeerMessage({ senderSessionId: 'sd9-a', recipientSessionId: 'sd9-b', requestId: 'dr409-part2', body: 'Part Q2' });
    if (!qp1.ok || !qp2.ok) throw new Error('expected qp1/qp2');
    await h3.completeTurn('sd9-b', 'Busy before part');
    await settleUntil(() => {
      const r1 = h3.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(qp1.message.id) as { delivery_status: string } | undefined;
      const r2 = h3.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(qp2.message.id) as { delivery_status: string } | undefined;
      return h3.busySessions.has('sd9-b') && r1?.delivery_status === 'accepted' && r2?.delivery_status === 'accepted';
    }, 'Bob accepted qp1+qp2');
    const explicitPart1 = await h3.hub.sendPeerMessage({
      senderSessionId: 'sd9-b',
      recipientSessionId: 'sd9-a',
      requestId: 'dr409-part1-ans',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [qp1.message.id],
      body: 'Explicit answer to Part Q1',
    });
    expect(explicitPart1.ok).toBe(true);
    await h3.completeTurn('sd9-b', 'PARTIAL_FALLBACK_FOR_Q2_ONLY');
    if (h3.busySessions.has('sd9-a')) {
      await h3.completeTurn('sd9-a', 'Noted explicitPart1');
    }
    await settleUntil(
      () => (h3.deliveredTurns.get('sd9-a') ?? []).some((t) => t.clientId.startsWith('orca-peer-noreply:') && t.clientId.includes(qp2.message.id)),
      'Alice drained fallback for unanswered qp2 only',
    );
    const aliceAfterPart = h3.deliveredTurns.get('sd9-a') ?? [];
    const partNotice = aliceAfterPart.find((t) => t.clientId.startsWith('orca-peer-noreply:') && t.clientId.includes(qp2.message.id));
    expect(partNotice?.clientId).toContain(qp2.message.id);
    expect(partNotice?.clientId).not.toContain(qp1.message.id);
    expect(partNotice?.text).toContain('includes_final_text: false');
    expect(partNotice?.text).not.toContain('PARTIAL_FALLBACK_FOR_Q2_ONLY');
    while (h3.busySessions.has('sd9-a')) await h3.completeTurn('sd9-a', 'Noted partial');
    const lateFollowUp = await h3.hub.sendPeerMessage({
      senderSessionId: 'sd9-b',
      recipientSessionId: 'sd9-a',
      requestId: 'dr409-part2-late',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [qp2.message.id],
      body: 'Late follow-up answer for Part Q2',
    });
    expect(lateFollowUp.ok).toBe(true);
    expect((h3.deliveredTurns.get('sd9-a') ?? []).some((t) => t.text.includes('Late follow-up answer for Part Q2'))).toBe(true);
  });

  const openDr411Team = async (opts: DesktopPr4HarnessOptions = {}) => {
    const h = createDesktopPr4Harness(opts);
    disposers.push(() => h.dispose());
    seedTeam(h.rawDb, 'team-dr411', 'lead-dr411', [
      { workerId: 'wd11-a', sessionId: 'sd11-a', label: 'Alice' },
      { workerId: 'wd11-b', sessionId: 'sd11-b', label: 'Bob' },
    ]);
    await h.hub.setTeamLinks({
      teamId: 'team-dr411',
      actor: 'lead',
      changes: [{ memberASessionId: 'sd11-a', memberBSessionId: 'sd11-b', action: 'connect' }],
    });
    return h;
  };

  it('4.11 Desktop: same-process uncertain steer unlocks on matched confirmation while an unknown Lead report stays locked', async () => {
    let throwUnc = true;
    const h = await openDr411Team({
      onSteerToAgent: async () => {
        if (throwUnc) throw new Error('SIMULATED_UNKNOWN_STEER');
      },
    });

    await h.team.sendToWorker({ callerLeadSessionId: 'lead-dr411', targetSessionId: 'sd11-a', message: 'Task 411' });
    const idA = (h.deliveredTurns.get('sd11-a') ?? []).at(-1)!.clientId;
    h.busySessions.add('sd11-b');
    const unc = await h.hub.sendPeerMessage({
      senderSessionId: 'sd11-a',
      recipientSessionId: 'sd11-b',
      requestId: 'dr411-unc',
      assignmentId: idA,
      delivery: 'steer',
      body: 'Uncertain steer',
    });
    expect(unc.ok).toBe(false);
    if (unc.ok || !unc.record) throw new Error('expected uncertain record');
    const uncId = unc.record.id;
    await h.completeTurn('sd11-a', 'Waiting on uncertain');
    expect(h.team.getWorkerPendingLeadAssignments('sd11-a').find((a) => a.assignmentId === idA)?.status).toBe('delivery_unknown');

    throwUnc = false;
    const uncItem = h.coordinator.getQueueControlSnapshot('sd11-b').pendingQueue.find((i) => i.clientId === uncId)!;
    const meta = uncItem.orcaPeerDelivery!;
    const mismatched = await h.coordinator.reconcileUncertainPeerSteer('sd11-b', {
      clientId: uncId,
      outcome: 'confirmed',
      messageUuid: 'wrong-uuid',
      sessionInstanceId: meta.steerSessionInstanceId,
      turnGeneration: meta.steerTurnGeneration,
    });
    expect(mismatched.applied).toBe(false);
    expect(h.team.getWorkerPendingLeadAssignments('sd11-a').find((a) => a.assignmentId === idA)?.status).toBe('delivery_unknown');

    const matched = await h.coordinator.reconcileUncertainPeerSteer('sd11-b', {
      clientId: uncId,
      outcome: 'confirmed',
      ...(meta.steerMessageUuid ? { messageUuid: meta.steerMessageUuid } : {}),
      ...(meta.steerSessionInstanceId ? { sessionInstanceId: meta.steerSessionInstanceId } : {}),
      ...(meta.steerTurnGeneration !== undefined ? { turnGeneration: meta.steerTurnGeneration } : {}),
    });
    expect(matched.applied).toBe(true);
    await h.hub.sendPeerMessage({
      senderSessionId: 'sd11-b',
      recipientSessionId: 'sd11-a',
      requestId: 'dr411-reply',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [uncId],
      body: 'Bob data 42',
    });
    await h.completeTurn('sd11-a', 'FINAL_411_DESKTOP_42');
    expect(h.autoBridgeCalls.filter((c) => c.message.includes('FINAL_411_DESKTOP_42'))).toHaveLength(1);
    expect(h.team.getWorkerPendingLeadAssignments('sd11-a').find((a) => a.assignmentId === idA)?.status).toBe('settled');

    const hLeadUnc = createDesktopPr4Harness({
      sendAutoBridgeOverride: async () => ({ accepted: false, deliveryUnknown: true }),
    });
    disposers.push(() => hLeadUnc.dispose());
    seedTeam(hLeadUnc.rawDb, 'team-dr411-lu', 'lead-dr411-lu', [
      { workerId: 'wd11-lu', sessionId: 'sd11-lu', label: 'LeadUnc' },
    ]);
    await hLeadUnc.team.sendToWorker({ callerLeadSessionId: 'lead-dr411-lu', targetSessionId: 'sd11-lu', message: 'Task LU' });
    const idLU = (hLeadUnc.deliveredTurns.get('sd11-lu') ?? []).at(-1)!.clientId;
    await hLeadUnc.completeTurn('sd11-lu', 'FIRST_UNKNOWN');
    expect(hLeadUnc.team.getWorkerPendingLeadAssignments('sd11-lu').find((a) => a.assignmentId === idLU)?.status).toBe('delivery_unknown');
    await hLeadUnc.completeTurn('sd11-lu', 'SECOND_MUST_NOT_RESEND');
    expect(hLeadUnc.team.getWorkerPendingLeadAssignments('sd11-lu').find((a) => a.assignmentId === idLU)?.status).toBe('delivery_unknown');
  });

  it('Desktop queued notice toolsDisabled: host notices keep tools while external follow-up events disable them', async () => {
    const h = await openDr411Team();
    h.busySessions.add('sd11-b');
    h.busySessions.add('sd11-a');
    const qVoid = await h.hub.sendPeerMessage({
      senderSessionId: 'sd11-a',
      recipientSessionId: 'sd11-b',
      requestId: 'dr411-q-void',
      body: 'Void while Alice busy',
    });
    if (!qVoid.ok) throw new Error('expected qVoid');
    await h.hub.setTeamLinks({
      teamId: 'team-dr411',
      actor: 'lead',
      changes: [{ memberASessionId: 'sd11-a', memberBSessionId: 'sd11-b', action: 'disconnect' }],
    });
    const queuedVoid = h.coordinator.getQueueControlSnapshot('sd11-a').pendingQueue.find(
      (i) => i.clientId === `orca-peer-void:${qVoid.message.id}`,
    );
    expect(queuedVoid).toBeDefined();
    expect(queuedVoid?.toolsDisabled).toBeUndefined();
    expect(queuedVoid?.origin?.kind === 'orca' && queuedVoid.origin.followUpEvent).toBe(true);
    await h.completeTurn('sd11-a', 'Drain void notice');
    await settleUntil(
      () => h.sendOptionsLog.some((e) => e.clientId === `orca-peer-void:${qVoid.message.id}`),
      'Alice dequeued void notice',
    );
    const voidSendOpt = h.sendOptionsLog.find((e) => e.clientId === `orca-peer-void:${qVoid.message.id}`);
    expect(voidSendOpt?.toolsDisabled).toBeUndefined();
    await h.completeTurn('sd11-a', 'Done void notice');

    h.busySessions.add('sd11-a');
    const extRes = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'sd11-a',
      rawContent: 'External event payload',
      initialTaskClientId: 'hook-ext-event-1',
      source: 'worker',
      senderLabel: 'ExternalHook',
      followUpEvent: { agentText: 'External event agent text' },
      meta: { source: 'test/ext-followup', context: 'ext-followup' },
    });
    expect(extRes.ok).toBe(true);
    const queuedExt = h.coordinator.getQueueControlSnapshot('sd11-a').pendingQueue.find(
      (i) => i.clientId === 'hook-ext-event-1',
    );
    expect(queuedExt?.toolsDisabled).toBe(true);
    await h.completeTurn('sd11-a', 'Done ext');

    h.busySessions.add('lead-dr411');
    const leadNoticeRes = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'lead-dr411',
      rawContent: 'Busy lead review notice',
      initialTaskClientId: 'orca-peer-review:busy-lead-test',
      source: 'worker',
      senderLabel: 'Orca Host',
      followUpEvent: { agentText: '[Orca Host Notice] Busy lead review notice', preserveTools: true },
      meta: { source: 'test/lead-queued-notice', context: 'lead-queued-notice' },
    });
    expect(leadNoticeRes.ok).toBe(true);
    const queuedLeadNotice = h.coordinator.getQueueControlSnapshot('lead-dr411').pendingQueue.find(
      (i) => i.clientId === 'orca-peer-review:busy-lead-test',
    );
    expect(queuedLeadNotice?.toolsDisabled).toBeUndefined();
    expect(queuedLeadNotice?.origin?.kind === 'orca' && queuedLeadNotice.origin.followUpEvent).toBe(true);
    h.finishLeadTurn('lead-dr411');
    await settleUntil(
      () => h.sendOptionsLog.some((e) => e.clientId === 'orca-peer-review:busy-lead-test'),
      'Lead dequeued review notice',
    );
    expect(h.sendOptionsLog.find((e) => e.clientId === 'orca-peer-review:busy-lead-test')?.toolsDisabled).toBeUndefined();
    h.finishLeadTurn('lead-dr411');
  });

  it('Desktop evaluates peer wait and review state without reading 1000 settled history exchanges', async () => {
    const h = await openDr411Team();
    const now = Date.now();
    const bigBody = 'D'.repeat(2048);
    const insertStmt = h.rawDb.prepare(
      `INSERT INTO orca_team_messages
        (id, team_id, sender_session_id, recipient_session_id, request_id, channel_kind, link_epoch,
         message_kind, expects_reply, references_json, assignment_id, body, delivery_mode,
         delivery_status, merged_into_message_id, error_code, error_message, void_notified_at,
         revision, created_at, updated_at)
       VALUES (?, 'team-dr411', ?, ?, ?, 'peer', 1, ?, ?, ?, NULL, ?, 'queue', 'accepted', NULL, NULL, NULL, NULL, 1, ?, ?)`,
    );
    const seedHistory = h.rawDb.transaction(() => {
      for (let i = 0; i < 1000; i += 1) {
        const qId = `dhist_q_${i}`;
        const rId = `dhist_r_${i}`;
        insertStmt.run(qId, 'sd11-a', 'sd11-b', `dr-hq-${i}`, 'request', 1, null, bigBody, now - 10_000 + i, now - 10_000 + i);
        insertStmt.run(rId, 'sd11-b', 'sd11-a', `dr-hr-${i}`, 'reply', 0, JSON.stringify({ replyToMessageIds: [qId] }), bigBody, now - 5_000 + i, now - 5_000 + i);
      }
    });
    seedHistory();
    h.graphReadStats.length = 0;
    await h.hub.evaluateWorkerTurnPeerState({
      sessionId: 'sd11-a',
      deliveredTurn: null,
      finalText: 'Done',
      status: 'done',
    });
    const waitStat = h.graphReadStats.find((s) => s.mode === 'wait');
    expect(waitStat).toBeDefined();
    expect(waitStat!.rows).toBeLessThanOrEqual(5);
    expect(waitStat!.bodyBytes).toBe(0);

    h.graphReadStats.length = 0;
    await h.hub.listPendingReportReviews({ teamId: 'team-dr411' });
    const reviewStat = h.graphReadStats.find((s) => s.mode === 'review');
    expect(reviewStat).toBeDefined();
    expect(reviewStat!.rows).toBe(0);
  });

  it('Desktop paginates 201 void notices and leaves only the failed notice pending', async () => {
    let failVoidTarget: string | null = null;
    const h = await openDr411Team({
      onDispatchHostNotice: async ({ clientId }) => {
        if (failVoidTarget && clientId === failVoidTarget) {
          throw new Error('SIMULATED_SINGLE_VOID_NOTICE_FAILURE');
        }
      },
    });
    await h.hub.setTeamLinks({
      teamId: 'team-dr411',
      actor: 'lead',
      changes: [{ memberASessionId: 'sd11-a', memberBSessionId: 'sd11-b', action: 'disconnect' }],
    });
    const now = Date.now();
    const insertVoidStmt = h.rawDb.prepare(
      `INSERT INTO orca_team_messages
        (id, team_id, sender_session_id, recipient_session_id, request_id, channel_kind, link_epoch,
         message_kind, expects_reply, references_json, assignment_id, body, delivery_mode,
         delivery_status, merged_into_message_id, error_code, error_message, void_notified_at,
         revision, created_at, updated_at)
       VALUES (?, 'team-dr411', 'sd11-a', 'sd11-b', ?, 'peer', 1, 'request', 1, NULL, NULL, 'void item', 'queue', 'voided_disconnected', NULL, 'LINK_DISCONNECTED', 'Disconnected', NULL, 1, ?, ?)`,
    );
    const seedVoids = h.rawDb.transaction(() => {
      for (let i = 0; i < 201; i += 1) {
        insertVoidStmt.run(`dvoid_pg_${String(i).padStart(3, '0')}`, `dvreq_${i}`, now + i, now + i);
      }
    });
    seedVoids();
    failVoidTarget = 'orca-peer-void:dvoid_pg_005';
    const flushed = await h.hub.flushPendingVoidNotices({ teamId: 'team-dr411' });
    expect(flushed.notifiedMessageIds).toHaveLength(200);
    expect(flushed.notifiedMessageIds).not.toContain('dvoid_pg_005');
    const unnotifiedRows = h.rawDb
      .prepare(`SELECT id FROM orca_team_messages WHERE team_id = 'team-dr411' AND delivery_status = 'voided_disconnected' AND void_notified_at IS NULL`)
      .all() as Array<{ id: string }>;
    expect(unnotifiedRows.map((r) => r.id)).toEqual(['dvoid_pg_005']);
  });

  const d402r2Scenarios = ['control', 'notice', 'correction', 'request', 'user'] as const;
  const d402r2Orders = ['before', 'after'] as const;
  for (const kind of d402r2Scenarios) {
    for (const order of d402r2Orders) {
      if (kind === 'control' && order === 'after') continue;
      it(`4.02-C r2: Desktop unified Lead attribution survives peer ${kind} ${order} the ask`, async () => {
        const h = createDesktopPr4Harness();
        disposers.push(() => h.dispose());
        seedTeam(h.rawDb, 'team-d402r2', 'lead-d402r2', [
          { workerId: 'wd-m', sessionId: 'sd-m', label: 'Main' },
          { workerId: 'wd-p', sessionId: 'sd-p', label: 'Peer' },
          { workerId: 'wd-x', sessionId: 'sd-x', label: 'Other' },
        ]);
        await h.hub.setTeamLinks({
          teamId: 'team-d402r2',
          actor: 'lead',
          changes: [
            { memberASessionId: 'sd-m', memberBSessionId: 'sd-p', action: 'connect' },
            { memberASessionId: 'sd-m', memberBSessionId: 'sd-x', action: 'connect' },
          ],
        });
        const assigned = await h.team.sendToWorker({
          callerLeadSessionId: 'lead-d402r2',
          targetSessionId: 'sd-m',
          message: `TASK_${kind}_${order}`,
        });
        expect(assigned.ok).toBe(true);
        const idA = (h.deliveredTurns.get('sd-m') ?? []).at(-1)!.clientId;

        const injectSteer = async () => {
          if (kind === 'notice') {
            const n = await h.hub.sendPeerMessage({
              senderSessionId: 'sd-x',
              recipientSessionId: 'sd-m',
              requestId: `d402r2-n-${order}`,
              messageKind: 'notice',
              expectsReply: false,
              delivery: 'steer',
              body: 'FYI_NOTICE',
            });
            expect(n.ok).toBe(true);
          } else if (kind === 'correction') {
            const base = await h.hub.sendPeerMessage({
              senderSessionId: 'sd-x',
              recipientSessionId: 'sd-m',
              requestId: `d402r2-c0-${order}`,
              messageKind: 'notice',
              expectsReply: false,
              delivery: 'steer',
              body: 'OLD_FACT',
            });
            if (!base.ok) throw new Error('expected base notice');
            const corr = await h.hub.sendPeerMessage({
              senderSessionId: 'sd-x',
              recipientSessionId: 'sd-m',
              requestId: `d402r2-c1-${order}`,
              messageKind: 'correction',
              correctsMessageId: base.message.id,
              expectsReply: false,
              delivery: 'steer',
              body: 'NEW_FACT',
            });
            expect(corr.ok).toBe(true);
          } else if (kind === 'request') {
            const req = await h.hub.sendPeerMessage({
              senderSessionId: 'sd-x',
              recipientSessionId: 'sd-m',
              requestId: `d402r2-q-${order}`,
              messageKind: 'request',
              expectsReply: true,
              delivery: 'steer',
              body: 'OTHER_PEER_QUESTION',
            });
            expect(req.ok).toBe(true);
          } else if (kind === 'user') {
            const userClientId = `d402r2-user-${order}`;
            await h.coordinator.steer('sd-m', {
              clientId: userClientId,
              text: 'User clarification steer',
              persistedContent: 'User clarification steer',
              model: 'claude-sonnet-4-6',
              effort: 'medium',
              permissionMode: 'default',
              workingDir: '/tmp/orca-pr4',
              chatMessage: {
                clientId: userClientId,
                role: 'user',
                content: 'User clarification steer',
                createdAt: new Date().toISOString(),
              },
              createOpts: {
                agentKind: 'claude-code',
                workingDir: '/tmp/orca-pr4',
                model: 'claude-sonnet-4-6',
                permissionMode: 'default',
              },
            });
          }
        };

        let qId = '';
        if (order === 'before') {
          await injectSteer();
          const q = await h.hub.sendPeerMessage({
            senderSessionId: 'sd-m',
            recipientSessionId: 'sd-p',
            requestId: `d402r2-ask-${kind}-${order}`,
            body: 'NEED_PEER_FACT',
          });
          if (!q.ok) throw new Error('expected peer question');
          qId = q.message.id;
        } else {
          const q = await h.hub.sendPeerMessage({
            senderSessionId: 'sd-m',
            recipientSessionId: 'sd-p',
            requestId: `d402r2-ask-${kind}-${order}`,
            body: 'NEED_PEER_FACT',
          });
          if (!q.ok) throw new Error('expected peer question');
          qId = q.message.id;
          await injectSteer();
        }

        const persistedAttr = (h.rawDb.prepare(`SELECT assignment_id FROM orca_team_messages WHERE id = ?`).get(qId) as { assignment_id: string | null } | undefined)?.assignment_id;
        expect(persistedAttr).toBe(idA);

        await h.completeTurn('sd-m', 'WAITING_ON_PEER_TEXT');
        expect(h.team.getWorkerPendingLeadAssignments('sd-m').find((a) => a.assignmentId === idA)?.status).toBe('waiting_peer');
        expect(h.deliveredTurns.get('lead-d402r2') ?? []).toHaveLength(0);

        if (kind === 'request') {
          expect(h.deliveredTurns.get('sd-x') ?? []).toHaveLength(0);
        }

        const ans = await h.hub.sendPeerMessage({
          senderSessionId: 'sd-p',
          recipientSessionId: 'sd-m',
          requestId: `d402r2-ans-${kind}-${order}`,
          messageKind: 'reply',
          expectsReply: false,
          replyToMessageIds: [qId],
          body: 'PEER_FACT_42',
        });
        expect(ans.ok).toBe(true);
        await h.completeTurn('sd-p', 'replied');
        await settleUntil(() => h.busySessions.has('sd-m'), `Main resumed for ${kind}/${order}`);
        await h.completeTurn('sd-m', `FINAL_${kind}_${order}`);
        await settleUntil(
          () => (h.deliveredTurns.get('lead-d402r2') ?? []).some((t) => t.text.includes(`FINAL_${kind}_${order}`)),
          `Lead got final for ${kind}/${order}`,
        );
        if (kind === 'request') {
          const xTurns = h.deliveredTurns.get('sd-x') ?? [];
          expect(xTurns.some((t) => t.text.includes('WAITING_ON_PEER_TEXT') || t.text.includes(`FINAL_${kind}_${order}`))).toBe(false);
          expect(xTurns.filter((t) => t.clientId.startsWith('orca-peer-noreply:'))).toHaveLength(1);
          expect(xTurns[0]!.text).toContain('includes_final_text: false');
        }
        expect(h.team.getWorkerPendingLeadAssignments('sd-m').find((a) => a.assignmentId === idA)?.status).toBe('settled');
        expect(h.team.hasPendingWorkerReport('sd-m')).toBe(false);
        expect((h.deliveredTurns.get('lead-d402r2') ?? []).filter((t) => t.text.includes(`FINAL_${kind}_${order}`))).toHaveLength(1);
      });
    }
  }

  it('4.02-C r2: Desktop resumes an attributed peer wait after restart', async () => {
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-pr4-402r2-rst-'));
    const dbPath = path.join(dbDir, 'pr4.sqlite');
    disposers.push(async () => fs.rmSync(dbDir, { recursive: true, force: true }));
    const hR1 = createDesktopPr4Harness({ dbPath });
    disposers.push(() => hR1.dispose(true));
    seedTeam(hR1.rawDb, 'team-d402r2-rst', 'lead-d402r2-rst', [
      { workerId: 'wdr-m', sessionId: 'sdr-m', label: 'Main' },
      { workerId: 'wdr-p', sessionId: 'sdr-p', label: 'Peer' },
      { workerId: 'wdr-x', sessionId: 'sdr-x', label: 'Other' },
    ]);
    await hR1.hub.setTeamLinks({
      teamId: 'team-d402r2-rst',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sdr-m', memberBSessionId: 'sdr-p', action: 'connect' },
        { memberASessionId: 'sdr-m', memberBSessionId: 'sdr-x', action: 'connect' },
      ],
    });
    await hR1.team.sendToWorker({ callerLeadSessionId: 'lead-d402r2-rst', targetSessionId: 'sdr-m', message: 'TASK_RESTART_NOTICE' });
    const idRst = (hR1.deliveredTurns.get('sdr-m') ?? []).at(-1)!.clientId;
    await hR1.hub.sendPeerMessage({
      senderSessionId: 'sdr-x',
      recipientSessionId: 'sdr-m',
      requestId: 'd402r2-rst-n',
      messageKind: 'notice',
      expectsReply: false,
      delivery: 'steer',
      body: 'FYI_BEFORE_RESTART',
    });
    const qRst = await hR1.hub.sendPeerMessage({
      senderSessionId: 'sdr-m',
      recipientSessionId: 'sdr-p',
      requestId: 'd402r2-rst-q',
      body: 'Q_BEFORE_RESTART',
    });
    if (!qRst.ok) throw new Error('expected qRst');
    expect(qRst.message.assignmentId).toBe(idRst);
    await hR1.completeTurn('sdr-m', 'WAITING_BEFORE_RESTART');
    await hR1.dispose(true);

    const hR2 = createDesktopPr4Harness({ dbPath });
    disposers.push(() => hR2.dispose(true));
    const ansRst = await hR2.hub.sendPeerMessage({
      senderSessionId: 'sdr-p',
      recipientSessionId: 'sdr-m',
      requestId: 'd402r2-rst-a',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [qRst.message.id],
      body: 'ANS_AFTER_RESTART',
    });
    expect(ansRst.ok).toBe(true);
    await hR2.completeTurn('sdr-m', 'FINAL_AFTER_NOTICE_RESTART');
    expect(hR2.autoBridgeCalls).toHaveLength(1);
    expect(hR2.autoBridgeCalls[0]!.message).toContain('FINAL_AFTER_NOTICE_RESTART');
  });

  it('4.02-C r2: Desktop never blocks an unrelated Lead assignment on a pure-peer question', async () => {
    const hUnr = createDesktopPr4Harness();
    disposers.push(() => hUnr.dispose());
    seedTeam(hUnr.rawDb, 'team-d402r2-unr', 'lead-d402r2-unr', [
      { workerId: 'wdu-m', sessionId: 'sdu-m', label: 'Main' },
      { workerId: 'wdu-p', sessionId: 'sdu-p', label: 'Peer' },
      { workerId: 'wdu-x', sessionId: 'sdu-x', label: 'Other' },
    ]);
    await hUnr.hub.setTeamLinks({
      teamId: 'team-d402r2-unr',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sdu-m', memberBSessionId: 'sdu-p', action: 'connect' },
        { memberASessionId: 'sdu-m', memberBSessionId: 'sdu-x', action: 'connect' },
      ],
    });
    await hUnr.hub.sendPeerMessage({
      senderSessionId: 'sdu-x',
      recipientSessionId: 'sdu-m',
      requestId: 'd402r2-unr-x',
      messageKind: 'request',
      expectsReply: true,
      body: 'PURE_PEER_ASK',
    });
    const qPure = await hUnr.hub.sendPeerMessage({
      senderSessionId: 'sdu-m',
      recipientSessionId: 'sdu-p',
      requestId: 'd402r2-unr-p',
      body: 'PURE_PEER_SUBASK',
    });
    if (!qPure.ok) throw new Error('expected qPure');
    expect(qPure.message.assignmentId).toBeNull();
    await hUnr.completeTurn('sdu-m', 'WAITING_PURE_PEER');

    await hUnr.team.sendToWorker({ callerLeadSessionId: 'lead-d402r2-unr', targetSessionId: 'sdu-m', message: 'UNRELATED_TASK_B' });
    const idB = (hUnr.deliveredTurns.get('sdu-m') ?? []).at(-1)!.clientId;
    await hUnr.completeTurn('sdu-m', 'FINAL_UNRELATED_B');
    await settleUntil(
      () => (hUnr.deliveredTurns.get('lead-d402r2-unr') ?? []).some((t) => t.text.includes('FINAL_UNRELATED_B')),
      'Lead got unrelated B',
    );
    expect(hUnr.team.getWorkerPendingLeadAssignments('sdu-m').find((a) => a.assignmentId === idB)?.status).toBe('settled');
    expect(hUnr.team.hasPendingWorkerReport('sdu-m')).toBe(false);
    expect((hUnr.deliveredTurns.get('lead-d402r2-unr') ?? []).filter((t) => t.text.includes('FINAL_UNRELATED_B'))).toHaveLength(1);
  });

  it('4.02-C r2: Desktop reminds instead of guessing for a true multi-assignment turn', async () => {
    const hMulti = createDesktopPr4Harness();
    disposers.push(() => hMulti.dispose());
    seedTeam(hMulti.rawDb, 'team-d402r2-m', 'lead-d402r2-m', [
      { workerId: 'wdm-m', sessionId: 'sdm-m', label: 'Main' },
      { workerId: 'wdm-p', sessionId: 'sdm-p', label: 'Peer' },
      { workerId: 'wdm-x', sessionId: 'sdm-x', label: 'Other' },
    ]);
    await hMulti.hub.setTeamLinks({
      teamId: 'team-d402r2-m',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sdm-m', memberBSessionId: 'sdm-p', action: 'connect' },
        { memberASessionId: 'sdm-m', memberBSessionId: 'sdm-x', action: 'connect' },
      ],
    });
    await hMulti.team.sendToWorker({ callerLeadSessionId: 'lead-d402r2-m', targetSessionId: 'sdm-m', message: 'MULTI_A' });
    const qa = await hMulti.hub.sendPeerMessage({ senderSessionId: 'sdm-m', recipientSessionId: 'sdm-p', requestId: 'd402r2-ma', body: 'QA' });
    if (!qa.ok) throw new Error('expected qa');
    await hMulti.completeTurn('sdm-m', 'WAIT_A');
    await hMulti.team.sendToWorker({ callerLeadSessionId: 'lead-d402r2-m', targetSessionId: 'sdm-m', message: 'MULTI_B' });
    await hMulti.hub.sendPeerMessage({
      senderSessionId: 'sdm-p',
      recipientSessionId: 'sdm-m',
      requestId: 'd402r2-ansa',
      messageKind: 'reply',
      expectsReply: false,
      delivery: 'steer',
      replyToMessageIds: [qa.message.id],
      body: 'ANS_A',
    });
    await hMulti.hub.sendPeerMessage({
      senderSessionId: 'sdm-x',
      recipientSessionId: 'sdm-m',
      requestId: 'd402r2-mn',
      messageKind: 'notice',
      expectsReply: false,
      delivery: 'steer',
      body: 'MULTI_FYI',
    });
    const qAmbig = await hMulti.hub.sendPeerMessage({ senderSessionId: 'sdm-m', recipientSessionId: 'sdm-p', requestId: 'd402r2-ambig', body: 'Q_AMBIG' });
    if (!qAmbig.ok) throw new Error('expected qAmbig');
    expect(qAmbig.message.assignmentId).toBeNull();
    await hMulti.completeTurn('sdm-m', 'SHARED_WAITING_TEXT');
    expect(hMulti.autoBridgeCalls).toHaveLength(1);
    expect(hMulti.autoBridgeCalls[0]!.message).toContain('reminder');
    expect(hMulti.autoBridgeCalls[0]!.message).not.toContain('SHARED_WAITING_TEXT');
    expect(hMulti.team.getWorkerPendingLeadAssignments('sdm-m').every((a) => a.status === 'reminded')).toBe(true);
  });

  it('4.02-C r2: Desktop reminds instead of guessing when turn provenance is incomplete', async () => {
    const hInc = createDesktopPr4Harness();
    disposers.push(() => hInc.dispose());
    seedTeam(hInc.rawDb, 'team-d402r2-inc', 'lead-d402r2-inc', [
      { workerId: 'wdi-m', sessionId: 'sdi-m', label: 'Main' },
      { workerId: 'wdi-p', sessionId: 'sdi-p', label: 'Peer' },
    ]);
    await hInc.hub.setTeamLinks({
      teamId: 'team-d402r2-inc',
      actor: 'lead',
      changes: [{ memberASessionId: 'sdi-m', memberBSessionId: 'sdi-p', action: 'connect' }],
    });
    await hInc.team.sendToWorker({ callerLeadSessionId: 'lead-d402r2-inc', targetSessionId: 'sdi-m', message: 'INC_A' });
    const idInc = (hInc.deliveredTurns.get('sdi-m') ?? []).at(-1)!.clientId;
    const origGetInputs = hInc.coordinator.getActiveTurnDeliveredInputs.bind(hInc.coordinator);
    hInc.coordinator.getActiveTurnDeliveredInputs = (sid: string, opts?: any) => {
      const snap = origGetInputs(sid, opts);
      if (sid === 'sdi-m' && snap) {
        return { ...snap, provenanceComplete: false };
      }
      return snap;
    };
    const qInc = await hInc.hub.sendPeerMessage({ senderSessionId: 'sdi-m', recipientSessionId: 'sdi-p', requestId: 'd402r2-inc-q', body: 'Q_INC' });
    if (!qInc.ok) throw new Error('expected qInc');
    expect(qInc.message.assignmentId).toBeNull();
    await hInc.completeTurn('sdi-m', 'STILL_WAITING_INCOMPLETE');
    expect(hInc.autoBridgeCalls).toHaveLength(1);
    expect(hInc.autoBridgeCalls[0]!.message).toContain('reminder');
    expect(hInc.autoBridgeCalls[0]!.message).not.toContain('STILL_WAITING_INCOMPLETE');
    expect(hInc.team.getWorkerPendingLeadAssignments('sdi-m').find((a) => a.assignmentId === idInc)?.status).toBe('reminded');
  });

  it('4.05-C r2: Desktop explicit report after peer wait settles resumed A without settling queued/held B across direct, queued, unknown, rejected, restart, late, and multi-assignment', async () => {
    for (const waited of [true, false]) {
      const h = createDesktopPr4Harness();
      disposers.push(() => h.dispose());
      seedTeam(h.rawDb, 'team-d405r2', 'lead-d405r2', [
        { workerId: 'wd5-m', sessionId: 'sd5-m', label: 'Main' },
        { workerId: 'wd5-p', sessionId: 'sd5-p', label: 'Peer' },
      ]);
      await h.hub.setTeamLinks({
        teamId: 'team-d405r2',
        actor: 'lead',
        changes: [{ memberASessionId: 'sd5-m', memberBSessionId: 'sd5-p', action: 'connect' }],
      });
      await h.team.sendToWorker({ callerLeadSessionId: 'lead-d405r2', targetSessionId: 'sd5-m', message: 'TASK_A' });
      const idA = (h.deliveredTurns.get('sd5-m') ?? []).at(-1)!.clientId;
      if (waited) {
        const q = await h.hub.sendPeerMessage({ senderSessionId: 'sd5-m', recipientSessionId: 'sd5-p', requestId: 'd405r2-q', body: 'Q' });
        if (!q.ok) throw new Error('expected q');
        await h.completeTurn('sd5-m', 'WAITING_A');
        await h.hub.sendPeerMessage({
          senderSessionId: 'sd5-p',
          recipientSessionId: 'sd5-m',
          requestId: 'd405r2-a',
          messageKind: 'reply',
          expectsReply: false,
          replyToMessageIds: [q.message.id],
          body: 'ANS',
        });
        await h.completeTurn('sd5-p', 'replied');
      }
      const sendB = await h.team.sendToWorker({ callerLeadSessionId: 'lead-d405r2', targetSessionId: 'sd5-m', message: 'TASK_B' });
      expect(sendB.ok).toBe(true);
      const idB = h.coordinator.getQueueControlSnapshot('sd5-m').pendingQueue[0]!.clientId;
      h.coordinator.hold('sd5-m', idB);

      const expRes = await h.explicitReportToLead({
        workerSessionId: 'sd5-m',
        workerId: 'wd5-m',
        leadSessionId: 'lead-d405r2',
        message: 'EXPLICIT_FINAL_A',
      });
      expect(expRes.ok).toBe(true);
      expect(h.team.getWorkerPendingLeadAssignments('sd5-m').find((a) => a.assignmentId === idA)?.status).toBe('settled');
      expect(h.team.getWorkerPendingLeadAssignments('sd5-m').find((a) => a.assignmentId === idB)?.status).toBe('active');

      await h.completeTurn('sd5-m', 'AUTO_SHOULD_NOT_SEND_A');
      expect(h.autoBridgeCalls).toHaveLength(0);
      expect(h.coordinator.getQueueControlSnapshot('sd5-m').pendingQueue.some((i) => i.clientId === idB && i.held === true)).toBe(true);
      expect(h.team.getWorkerPendingLeadAssignments('sd5-m').find((a) => a.assignmentId === idB)?.status).toBe('active');
      expect((h.deliveredTurns.get('lead-d405r2') ?? []).filter((t) => t.text.includes('EXPLICIT_FINAL_A'))).toHaveLength(1);
      h.finishLeadTurn('lead-d405r2');

      h.coordinator.releaseHold('sd5-m', idB);
      await settleUntil(() => (h.deliveredTurns.get('sd5-m') ?? []).some((t) => t.clientId === idB), 'Held B dequeued');
      await h.completeTurn('sd5-m', 'FINAL_B_AFTER_RELEASE');
      expect(h.team.getWorkerPendingLeadAssignments('sd5-m').find((a) => a.assignmentId === idB)?.status).toBe('settled');
      expect(h.autoBridgeCalls).toHaveLength(1);
      expect(h.autoBridgeCalls[0]!.message).toContain('FINAL_B_AFTER_RELEASE');
    }

    const hQueued = createDesktopPr4Harness();
    disposers.push(() => hQueued.dispose());
    seedTeam(hQueued.rawDb, 'team-d405r2-q', 'lead-d405r2-q', [
      { workerId: 'wd5q-m', sessionId: 'sd5q-m', label: 'Main' },
      { workerId: 'wd5q-p', sessionId: 'sd5q-p', label: 'Peer' },
    ]);
    await hQueued.hub.setTeamLinks({
      teamId: 'team-d405r2-q',
      actor: 'lead',
      changes: [{ memberASessionId: 'sd5q-m', memberBSessionId: 'sd5q-p', action: 'connect' }],
    });
    await hQueued.team.sendToWorker({ callerLeadSessionId: 'lead-d405r2-q', targetSessionId: 'sd5q-m', message: 'TASK_AQ' });
    const idAQ = (hQueued.deliveredTurns.get('sd5q-m') ?? []).at(-1)!.clientId;
    const qAQ = await hQueued.hub.sendPeerMessage({ senderSessionId: 'sd5q-m', recipientSessionId: 'sd5q-p', requestId: 'd405r2-qq', body: 'QQ' });
    if (!qAQ.ok) throw new Error('expected qAQ');
    await hQueued.completeTurn('sd5q-m', 'WAITING_AQ');
    await hQueued.hub.sendPeerMessage({
      senderSessionId: 'sd5q-p',
      recipientSessionId: 'sd5q-m',
      requestId: 'd405r2-qa',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [qAQ.message.id],
      body: 'ANS_Q',
    });
    await hQueued.completeTurn('sd5q-p', 'replied');
    hQueued.busySessions.add('lead-d405r2-q');
    const queuedExp = await hQueued.explicitReportToLead({
      workerSessionId: 'sd5q-m',
      workerId: 'wd5q-m',
      leadSessionId: 'lead-d405r2-q',
      message: 'QUEUED_EXPLICIT_A',
    });
    expect(queuedExp.ok && queuedExp.mode === 'queued').toBe(true);
    await hQueued.completeTurn('sd5q-m', 'NO_DUP_AUTO_AFTER_QUEUED');
    expect(hQueued.autoBridgeCalls).toHaveLength(0);
    expect(hQueued.team.getWorkerPendingLeadAssignments('sd5q-m').find((a) => a.assignmentId === idAQ)?.status).toBe('settled');
    hQueued.finishLeadTurn('lead-d405r2-q');
    await settleUntil(() => (hQueued.deliveredTurns.get('lead-d405r2-q') ?? []).some((t) => t.text.includes('QUEUED_EXPLICIT_A')), 'Lead drained queued explicit');
    expect((hQueued.deliveredTurns.get('lead-d405r2-q') ?? []).filter((t) => t.text.includes('QUEUED_EXPLICIT_A'))).toHaveLength(1);

    for (const mode of ['unknown', 'rejected'] as const) {
      const hR = createDesktopPr4Harness();
      disposers.push(() => hR.dispose());
      seedTeam(hR.rawDb, `team-d405r2-${mode}`, `lead-d405r2-${mode}`, [
        { workerId: `wd5-${mode}-m`, sessionId: `sd5-${mode}-m`, label: 'Main' },
        { workerId: `wd5-${mode}-p`, sessionId: `sd5-${mode}-p`, label: 'Peer' },
      ]);
      await hR.hub.setTeamLinks({
        teamId: `team-d405r2-${mode}`,
        actor: 'lead',
        changes: [{ memberASessionId: `sd5-${mode}-m`, memberBSessionId: `sd5-${mode}-p`, action: 'connect' }],
      });
      await hR.team.sendToWorker({ callerLeadSessionId: `lead-d405r2-${mode}`, targetSessionId: `sd5-${mode}-m`, message: 'TASK_A' });
      const idA = (hR.deliveredTurns.get(`sd5-${mode}-m`) ?? []).at(-1)!.clientId;
      const q = await hR.hub.sendPeerMessage({ senderSessionId: `sd5-${mode}-m`, recipientSessionId: `sd5-${mode}-p`, requestId: `d405r2-${mode}-q`, body: 'Q' });
      if (!q.ok) throw new Error('expected q');
      await hR.completeTurn(`sd5-${mode}-m`, 'WAIT');
      await hR.hub.sendPeerMessage({
        senderSessionId: `sd5-${mode}-p`,
        recipientSessionId: `sd5-${mode}-m`,
        requestId: `d405r2-${mode}-a`,
        messageKind: 'reply',
        expectsReply: false,
        replyToMessageIds: [q.message.id],
        body: 'ANS',
      });
      await hR.completeTurn(`sd5-${mode}-p`, 'replied');
      await hR.team.sendToWorker({ callerLeadSessionId: `lead-d405r2-${mode}`, targetSessionId: `sd5-${mode}-m`, message: 'TASK_B' });
      const idB = hR.coordinator.getQueueControlSnapshot(`sd5-${mode}-m`).pendingQueue[0]!.clientId;
      hR.coordinator.hold(`sd5-${mode}-m`, idB);

      const finish = hR.team.captureLocalWorkerReport(`sd5-${mode}-m`);
      await finish(mode === 'unknown', { delivered: false });
      expect(hR.team.getWorkerPendingLeadAssignments(`sd5-${mode}-m`).find((a) => a.assignmentId === idB)?.status).toBe('active');
      await hR.completeTurn(`sd5-${mode}-m`, 'FINAL_A_FALLBACK');
      if (mode === 'unknown') {
        expect(hR.team.getWorkerPendingLeadAssignments(`sd5-${mode}-m`).find((a) => a.assignmentId === idA)?.status).toBe('delivery_unknown');
        expect(hR.autoBridgeCalls).toHaveLength(0);
      } else {
        expect(hR.team.getWorkerPendingLeadAssignments(`sd5-${mode}-m`).find((a) => a.assignmentId === idA)?.status).toBe('settled');
        expect(hR.autoBridgeCalls).toHaveLength(1);
        expect(hR.autoBridgeCalls[0]!.message).toContain('FINAL_A_FALLBACK');
      }
      expect(hR.team.getWorkerPendingLeadAssignments(`sd5-${mode}-m`).find((a) => a.assignmentId === idB)?.status).toBe('active');
    }

    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-pr4-405r2-rst-'));
    const dbPath = path.join(dbDir, 'pr4.sqlite');
    disposers.push(async () => fs.rmSync(dbDir, { recursive: true, force: true }));
    const hE1 = createDesktopPr4Harness({ dbPath });
    disposers.push(() => hE1.dispose(true));
    seedTeam(hE1.rawDb, 'team-d405r2-rst', 'lead-d405r2-rst', [
      { workerId: 'wd5r-m', sessionId: 'sd5r-m', label: 'Main' },
      { workerId: 'wd5r-p', sessionId: 'sd5r-p', label: 'Peer' },
    ]);
    await hE1.hub.setTeamLinks({
      teamId: 'team-d405r2-rst',
      actor: 'lead',
      changes: [{ memberASessionId: 'sd5r-m', memberBSessionId: 'sd5r-p', action: 'connect' }],
    });
    await hE1.team.sendToWorker({ callerLeadSessionId: 'lead-d405r2-rst', targetSessionId: 'sd5r-m', message: 'TASK_A_RST' });
    const qR = await hE1.hub.sendPeerMessage({ senderSessionId: 'sd5r-m', recipientSessionId: 'sd5r-p', requestId: 'd405r2-rq', body: 'QR' });
    if (!qR.ok) throw new Error('expected qR');
    await hE1.completeTurn('sd5r-m', 'WAIT_RST');
    await hE1.dispose(true);

    const hE2 = createDesktopPr4Harness({ dbPath });
    disposers.push(() => hE2.dispose(true));
    await hE2.hub.sendPeerMessage({
      senderSessionId: 'sd5r-p',
      recipientSessionId: 'sd5r-m',
      requestId: 'd405r2-ra',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [qR.message.id],
      body: 'ANS_RST',
    });
    await hE2.explicitReportToLead({
      workerSessionId: 'sd5r-m',
      workerId: 'wd5r-m',
      leadSessionId: 'lead-d405r2-rst',
      message: 'EXPLICIT_AFTER_RESTART',
    });
    await hE2.completeTurn('sd5r-m', 'NO_DUP_AFTER_RESTART');
    expect(hE2.autoBridgeCalls).toHaveLength(0);
    expect((hE2.deliveredTurns.get('lead-d405r2-rst') ?? []).filter((t) => t.text.includes('EXPLICIT_AFTER_RESTART'))).toHaveLength(1);

    const hLate = createDesktopPr4Harness();
    disposers.push(() => hLate.dispose());
    seedTeam(hLate.rawDb, 'team-d405r2-late', 'lead-d405r2-late', [
      { workerId: 'wd5l-m', sessionId: 'sd5l-m', label: 'Main' },
      { workerId: 'wd5l-p', sessionId: 'sd5l-p', label: 'Peer' },
    ]);
    await hLate.hub.setTeamLinks({
      teamId: 'team-d405r2-late',
      actor: 'lead',
      changes: [{ memberASessionId: 'sd5l-m', memberBSessionId: 'sd5l-p', action: 'connect' }],
    });
    await hLate.team.sendToWorker({ callerLeadSessionId: 'lead-d405r2-late', targetSessionId: 'sd5l-m', message: 'LATE_A' });
    const idLA = (hLate.deliveredTurns.get('sd5l-m') ?? []).at(-1)!.clientId;
    const qLA = await hLate.hub.sendPeerMessage({ senderSessionId: 'sd5l-m', recipientSessionId: 'sd5l-p', requestId: 'd405r2-lq', body: 'QL' });
    if (!qLA.ok) throw new Error('expected qLA');
    await hLate.completeTurn('sd5l-m', 'WAIT_L');
    await hLate.hub.sendPeerMessage({
      senderSessionId: 'sd5l-p',
      recipientSessionId: 'sd5l-m',
      requestId: 'd405r2-la',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [qLA.message.id],
      body: 'ANS_L',
    });
    await hLate.completeTurn('sd5l-p', 'replied');
    const lateFinishA = hLate.team.captureLocalWorkerReport('sd5l-m');
    const endA = hLate.completeTurn('sd5l-m', 'LATE_AUTO_A');
    await hLate.team.sendToWorker({ callerLeadSessionId: 'lead-d405r2-late', targetSessionId: 'sd5l-m', message: 'LATE_B' });
    await lateFinishA(true, { delivered: true });
    await endA;
    await settleUntil(() => (hLate.deliveredTurns.get('sd5l-m') ?? []).length >= 3, 'B started after A');
    const idLB = (hLate.deliveredTurns.get('sd5l-m') ?? []).at(-1)!.clientId;
    expect(hLate.team.getWorkerPendingLeadAssignments('sd5l-m').find((a) => a.assignmentId === idLA)?.status).toBe('settled');
    expect(hLate.team.getWorkerPendingLeadAssignments('sd5l-m').find((a) => a.assignmentId === idLB)?.status).toBe('active');
    await hLate.completeTurn('sd5l-m', 'FINAL_LATE_B');
    expect(hLate.team.getWorkerPendingLeadAssignments('sd5l-m').find((a) => a.assignmentId === idLB)?.status).toBe('settled');
    expect(hLate.autoBridgeCalls.filter((c) => c.message.includes('FINAL_LATE_B'))).toHaveLength(1);

    const hMultiExp = createDesktopPr4Harness();
    disposers.push(() => hMultiExp.dispose());
    seedTeam(hMultiExp.rawDb, 'team-d405r2-me', 'lead-d405r2-me', [
      { workerId: 'wd5me-m', sessionId: 'sd5me-m', label: 'Main' },
      { workerId: 'wd5me-p', sessionId: 'sd5me-p', label: 'Peer' },
    ]);
    await hMultiExp.hub.setTeamLinks({
      teamId: 'team-d405r2-me',
      actor: 'lead',
      changes: [{ memberASessionId: 'sd5me-m', memberBSessionId: 'sd5me-p', action: 'connect' }],
    });
    await hMultiExp.team.sendToWorker({ callerLeadSessionId: 'lead-d405r2-me', targetSessionId: 'sd5me-m', message: 'ME_A' });
    const qMe1 = await hMultiExp.hub.sendPeerMessage({ senderSessionId: 'sd5me-m', recipientSessionId: 'sd5me-p', requestId: 'd405r2-me1', body: 'Q1' });
    if (!qMe1.ok) throw new Error('expected qMe1');
    await hMultiExp.completeTurn('sd5me-m', 'WAIT1');
    await hMultiExp.team.sendToWorker({ callerLeadSessionId: 'lead-d405r2-me', targetSessionId: 'sd5me-m', message: 'ME_B' });
    const qMe2 = await hMultiExp.hub.sendPeerMessage({ senderSessionId: 'sd5me-m', recipientSessionId: 'sd5me-p', requestId: 'd405r2-me2', body: 'Q2' });
    if (!qMe2.ok) throw new Error('expected qMe2');
    await hMultiExp.completeTurn('sd5me-m', 'WAIT2');
    await hMultiExp.hub.sendPeerMessage({
      senderSessionId: 'sd5me-p',
      recipientSessionId: 'sd5me-m',
      requestId: 'd405r2-meboth',
      messageKind: 'reply',
      expectsReply: false,
      replyToMessageIds: [qMe1.message.id, qMe2.message.id],
      body: 'BOTH_ANS',
    });
    await hMultiExp.completeTurn('sd5me-p', 'replied');
    await hMultiExp.explicitReportToLead({
      workerSessionId: 'sd5me-m',
      workerId: 'wd5me-m',
      leadSessionId: 'lead-d405r2-me',
      message: 'UNATTRIBUTED_EXPLICIT_MULTI',
    });
    expect(hMultiExp.team.getWorkerPendingLeadAssignments('sd5me-m').every((a) => a.status === 'waiting_peer')).toBe(true);
    await hMultiExp.completeTurn('sd5me-m', 'MULTI_FINAL_TEXT');
    expect(hMultiExp.autoBridgeCalls).toHaveLength(1);
    expect(hMultiExp.autoBridgeCalls[0]!.message).toContain('reminder');
    expect(hMultiExp.autoBridgeCalls[0]!.message).not.toContain('MULTI_FINAL_TEXT');
    expect(hMultiExp.team.getWorkerPendingLeadAssignments('sd5me-m').every((a) => a.status === 'reminded')).toBe(true);
  });

  for (const failMode of ['throw', 'store-error'] as const) {
    it(`4.02-C r3: Desktop separates lookup failure from empty attribution (${failMode})`, async () => {
      let remainingFails = 0;
      const h = createDesktopPr4Harness({
        onWrapTx: (args) => {
          if (args.action === 'getMessagesByIds' && remainingFails > 0) {
            remainingFails -= 1;
            if (failMode === 'throw') throw new Error('Transient Desktop lookup failure');
            return { ok: false, errorCode: 'STORE_READ_ERROR', message: 'Transient Desktop store failure' };
          }
          return undefined;
        },
      });
      disposers.push(() => h.dispose());
      seedTeam(h.rawDb, `team-d402r3-${failMode}`, `lead-d402r3-${failMode}`, [
        { workerId: `wd3-m-${failMode}`, sessionId: `sd3-m-${failMode}`, label: 'Main' },
        { workerId: `wd3-p-${failMode}`, sessionId: `sd3-p-${failMode}`, label: 'Peer1' },
        { workerId: `wd3-x-${failMode}`, sessionId: `sd3-x-${failMode}`, label: 'Peer2' },
      ]);
      const sidM = `sd3-m-${failMode}`;
      const sidP = `sd3-p-${failMode}`;
      const sidX = `sd3-x-${failMode}`;
      const leadId = `lead-d402r3-${failMode}`;
      await h.hub.setTeamLinks({
        teamId: `team-d402r3-${failMode}`,
        actor: 'lead',
        changes: [
          { memberASessionId: sidM, memberBSessionId: sidP, action: 'connect' },
          { memberASessionId: sidM, memberBSessionId: sidX, action: 'connect' },
        ],
      });

      await h.team.sendToWorker({ callerLeadSessionId: leadId, targetSessionId: sidM, message: 'TASK_A_R3' });
      const idA = (h.deliveredTurns.get(sidM) ?? []).at(-1)!.clientId;
      const q1 = await h.hub.sendPeerMessage({
        senderSessionId: sidM,
        recipientSessionId: sidP,
        requestId: `d402r3-q1-${failMode}`,
        body: 'ASK_P1',
      });
      if (!q1.ok) throw new Error('expected q1');
      expect(q1.message.assignmentId).toBe(idA);
      await h.completeTurn(sidM, 'WAITING_1');

      await h.hub.sendPeerMessage({
        senderSessionId: sidP,
        recipientSessionId: sidM,
        requestId: `d402r3-a1-${failMode}`,
        messageKind: 'reply',
        expectsReply: false,
        replyToMessageIds: [q1.message.id],
        body: 'ANS_P1',
      });
      await h.completeTurn(sidP, 'replied');

      remainingFails = 1;
      const q2 = await h.hub.sendPeerMessage({
        senderSessionId: sidM,
        recipientSessionId: sidX,
        requestId: `d402r3-q2-${failMode}`,
        body: 'FOLLOWUP_P2',
      });
      expect(remainingFails).toBe(0);
      if (!q2.ok) throw new Error(`expected q2 to recover on single failure: ${JSON.stringify(q2)}`);
      expect(q2.message.assignmentId).toBe(idA);
      const q2DbRow = h.rawDb
        .prepare(`SELECT assignment_id FROM orca_team_messages WHERE id = ?`)
        .get(q2.message.id) as { assignment_id: string | null } | undefined;
      expect(q2DbRow?.assignment_id).toBe(idA);
      await h.completeTurn(sidM, 'WAITING_2_NOT_FINAL');
      expect(h.autoBridgeCalls).toHaveLength(0);
      expect(h.team.getWorkerPendingLeadAssignments(sidM).find((a) => a.assignmentId === idA)?.status).toBe('waiting_peer');

      await h.hub.sendPeerMessage({
        senderSessionId: sidX,
        recipientSessionId: sidM,
        requestId: `d402r3-a2-${failMode}`,
        messageKind: 'reply',
        expectsReply: false,
        replyToMessageIds: [q2.message.id],
        body: 'ANS_P2',
      });
      await h.completeTurn(sidX, 'replied2');

      remainingFails = 99;
      const q3Fail = await h.hub.sendPeerMessage({
        senderSessionId: sidM,
        recipientSessionId: sidX,
        requestId: `d402r3-q3-cont-${failMode}`,
        body: 'CONTINUOUS_FAIL_FOLLOWUP',
      });
      expect(q3Fail.ok).toBe(false);
      if (!q3Fail.ok) {
        expect(q3Fail.errorCode).toBe('ASSIGNMENT_LOOKUP_FAILED');
        expect(q3Fail.retryable).toBe(true);
      }
      const unreservedRow = h.rawDb
        .prepare(`SELECT id FROM orca_team_messages WHERE request_id = ?`)
        .get(`d402r3-q3-cont-${failMode}`);
      expect(unreservedRow).toBeUndefined();
      expect((h.deliveredTurns.get(sidX) ?? []).filter((t) => t.text.includes('CONTINUOUS_FAIL_FOLLOWUP'))).toHaveLength(0);

      const q3Explicit = await h.hub.sendPeerMessage({
        senderSessionId: sidM,
        recipientSessionId: sidX,
        requestId: `d402r3-q3-exp-${failMode}`,
        assignmentId: idA,
        body: 'EXPLICIT_ASSIGNMENT_STILL_WORKS',
      });
      expect(q3Explicit.ok).toBe(true);
      if (!q3Explicit.ok) throw new Error('expected q3Explicit');
      expect(q3Explicit.message.assignmentId).toBe(idA);
      await h.completeTurn(sidM, 'WAITING_EXPLICIT');
      expect(h.autoBridgeCalls).toHaveLength(0);
      await h.hub.sendPeerMessage({
        senderSessionId: sidX,
        recipientSessionId: sidM,
        requestId: `d402r3-a3-exp-${failMode}`,
        messageKind: 'reply',
        expectsReply: false,
        replyToMessageIds: [q3Explicit.message.id],
        body: 'ANS_P3',
      });
      await h.completeTurn(sidX, 'replied3');

      remainingFails = 0;
      const q3Retry = await h.hub.sendPeerMessage({
        senderSessionId: sidM,
        recipientSessionId: sidX,
        requestId: `d402r3-q3-cont-${failMode}`,
        body: 'CONTINUOUS_FAIL_FOLLOWUP',
      });
      if (!q3Retry.ok) throw new Error(`expected retry to succeed: ${JSON.stringify(q3Retry)}`);
      expect(q3Retry.message.assignmentId).toBe(idA);
      await h.completeTurn(sidM, 'WAITING_3_NOT_FINAL');
      expect(h.autoBridgeCalls).toHaveLength(0);
      await h.hub.sendPeerMessage({
        senderSessionId: sidX,
        recipientSessionId: sidM,
        requestId: `d402r3-a3-retry-${failMode}`,
        messageKind: 'reply',
        expectsReply: false,
        replyToMessageIds: [q3Retry.message.id],
        body: 'ANS_RETRY',
      });
      await h.completeTurn(sidX, 'repliedRetry');
      await h.completeTurn(sidM, 'FINAL_A_R3');
      expect(h.autoBridgeCalls).toHaveLength(1);
      expect(h.autoBridgeCalls[0]!.message).toContain('FINAL_A_R3');
      expect(h.autoBridgeCalls[0]!.message).not.toContain('WAITING_2_NOT_FINAL');
      expect(h.team.getWorkerPendingLeadAssignments(sidM).find((a) => a.assignmentId === idA)?.status).toBe('settled');
    });
  }

  for (const scenario of ['single-throw', 'single-store', 'delayed-direct', 'delayed-queued', 'delayed-unknown', 'delayed-rejected', 'cont-direct', 'cont-unknown', 'cont-team-err'] as const) {
    it(`4.05-C r3: Desktop keeps explicit reports attributed across lookup failures (${scenario})`, async () => {
      let remainingMsgFails = 0;
      let failTeamCtx = false;
      const h = createDesktopPr4Harness({
        onWrapTx: (args) => {
          if (args.action === 'getMessagesByIds' && remainingMsgFails > 0) {
            remainingMsgFails -= 1;
            if (scenario === 'single-store') {
              return { ok: false, errorCode: 'STORE_READ_ERROR', message: 'Store failure' };
            }
            throw new Error(`Lookup failure (${scenario})`);
          }
          return undefined;
        },
        onResolveTeamContext: (sid) => {
          if (failTeamCtx && sid === `sd5r3-m-${scenario}`) {
            throw new Error('Team context lookup failed');
          }
        },
      });
      disposers.push(() => h.dispose());
      const teamId = `team-d405r3-${scenario}`;
      const leadId = `lead-d405r3-${scenario}`;
      const sidM = `sd5r3-m-${scenario}`;
      const sidP = `sd5r3-p-${scenario}`;
      const widM = `wd5r3-m-${scenario}`;
      seedTeam(h.rawDb, teamId, leadId, [
        { workerId: widM, sessionId: sidM, label: 'Main' },
        { workerId: `wd5r3-p-${scenario}`, sessionId: sidP, label: 'Peer' },
      ]);
      await h.hub.setTeamLinks({
        teamId,
        actor: 'lead',
        changes: [{ memberASessionId: sidM, memberBSessionId: sidP, action: 'connect' }],
      });

      await h.team.sendToWorker({ callerLeadSessionId: leadId, targetSessionId: sidM, message: 'TASK_A' });
      const idA = (h.deliveredTurns.get(sidM) ?? []).at(-1)!.clientId;
      const q = await h.hub.sendPeerMessage({
        senderSessionId: sidM,
        recipientSessionId: sidP,
        requestId: `d405r3-q-${scenario}`,
        body: 'ASK_P',
      });
      if (!q.ok) throw new Error('expected q');
      await h.completeTurn(sidM, 'WAIT_A');
      await h.hub.sendPeerMessage({
        senderSessionId: sidP,
        recipientSessionId: sidM,
        requestId: `d405r3-a-${scenario}`,
        messageKind: 'reply',
        expectsReply: false,
        replyToMessageIds: [q.message.id],
        body: 'ANS_P',
      });
      await h.completeTurn(sidP, 'replied');

      await h.team.sendToWorker({ callerLeadSessionId: leadId, targetSessionId: sidM, message: 'HELD_TASK_B' });
      const idB = h.coordinator.getQueueControlSnapshot(sidM).pendingQueue.find((it) => it.text.includes('HELD_TASK_B'))?.clientId;
      expect(idB).toBeTruthy();
      h.coordinator.hold(sidM, idB!);

      if (scenario === 'single-throw' || scenario === 'single-store') remainingMsgFails = 1;
      else if (scenario.startsWith('delayed-')) remainingMsgFails = 2;
      else if (scenario === 'cont-team-err') failTeamCtx = true;
      else remainingMsgFails = 99;

      if (scenario === 'delayed-queued') {
        h.busySessions.add(leadId);
      }
      if (scenario === 'delayed-unknown' || scenario === 'cont-unknown') {
        const fin = h.team.captureLocalWorkerReport(sidM);
        await fin(false, { delivered: false, deliveryUnknown: true });
      } else if (scenario === 'delayed-rejected') {
        const fin = h.team.captureLocalWorkerReport(sidM);
        await fin(false, { delivered: false });
      } else {
        await h.explicitReportToLead({
          workerSessionId: sidM,
          workerId: widM,
          leadSessionId: leadId,
          message: `EXPLICIT_A_${scenario}`,
        });
      }

      if (scenario.startsWith('delayed-')) {
        remainingMsgFails = 0;
      }
      await h.completeTurn(sidM, `FINAL_A_${scenario}`);
      if (scenario === 'delayed-queued') {
        await h.completeTurn(leadId, 'drained');
        await settleUntil(
          () => (h.deliveredTurns.get(leadId) ?? []).some((t) => t.text.includes(`EXPLICIT_A_${scenario}`)),
          'Lead drained queued explicit report',
        );
      }

      const bRec = h.team.getWorkerPendingLeadAssignments(sidM).find((a) => a.assignmentId === idB);
      expect(bRec?.status).toBe('active');
      expect(h.coordinator.getQueueControlSnapshot(sidM).pendingQueue.some((it) => it.clientId === idB && it.held === true)).toBe(true);
      const aRec = h.team.getWorkerPendingLeadAssignments(sidM).find((a) => a.assignmentId === idA);
      const leadTexts = [
        ...(h.deliveredTurns.get(leadId) ?? []).map((t) => t.text),
        ...h.coordinator.getQueueControlSnapshot(leadId).pendingQueue.map((t) => t.text),
      ];

      if (scenario === 'single-throw' || scenario === 'single-store' || scenario === 'delayed-direct' || scenario === 'delayed-queued') {
        expect(aRec?.status).toBe('settled');
        expect(h.autoBridgeCalls).toHaveLength(0);
        expect(leadTexts.filter((t) => t.includes(`EXPLICIT_A_${scenario}`))).toHaveLength(1);
        expect(leadTexts.some((t) => t.includes(`FINAL_A_${scenario}`))).toBe(false);
      } else if (scenario === 'delayed-unknown') {
        expect(aRec?.status).toBe('delivery_unknown');
        expect(h.autoBridgeCalls).toHaveLength(0);
        expect(leadTexts.some((t) => t.includes(`FINAL_A_${scenario}`))).toBe(false);
      } else if (scenario === 'delayed-rejected') {
        expect(aRec?.status).toBe('settled');
        expect(h.autoBridgeCalls).toHaveLength(1);
        expect(h.autoBridgeCalls[0]!.message).toContain(`FINAL_A_${scenario}`);
      } else if (scenario === 'cont-direct') {
        expect(aRec?.status).toBe('reminded');
        expect(h.autoBridgeCalls).toHaveLength(1);
        expect(h.autoBridgeCalls[0]!.message).toContain('reminder');
        expect(h.autoBridgeCalls[0]!.message).not.toContain(`FINAL_A_${scenario}`);
        expect(leadTexts.filter((t) => t.includes(`EXPLICIT_A_${scenario}`))).toHaveLength(1);
      } else if (scenario === 'cont-unknown') {
        expect(aRec?.status).not.toBe('settled');
        expect(h.autoBridgeCalls.length).toBeLessThanOrEqual(1);
        expect(h.autoBridgeCalls.every((c) => c.message.includes('reminder') && !c.message.includes(`FINAL_A_${scenario}`))).toBe(true);
      } else if (scenario === 'cont-team-err') {
        expect(aRec?.status).not.toBe('settled');
        expect(h.autoBridgeCalls).toHaveLength(0);
        expect(leadTexts.some((t) => t.includes(`FINAL_A_${scenario}`))).toBe(false);
      }
    });
  }

  for (const mode of ['single', 'continuous'] as const) {
    it(`4.02-C & 4.05-C r3: Desktop reminds for both assignments when lookups fail in a mixed A+B turn (${mode})`, async () => {
      let remainingFails = 0;
      const h = createDesktopPr4Harness({
        onWrapTx: (args) => {
          if (args.action === 'getMessagesByIds' && remainingFails > 0) {
            remainingFails -= 1;
            throw new Error(`Multi-turn A+B lookup failure (${mode})`);
          }
          return undefined;
        },
      });
      disposers.push(() => h.dispose());
      const teamId = `team-d405r3-ab-${mode}`;
      const leadId = `lead-d405r3-ab-${mode}`;
      const sidM = `sd5ab-m-${mode}`;
      const sidP = `sd5ab-p-${mode}`;
      const sidX = `sd5ab-x-${mode}`;
      seedTeam(h.rawDb, teamId, leadId, [
        { workerId: `wd5ab-m-${mode}`, sessionId: sidM, label: 'Main' },
        { workerId: `wd5ab-p-${mode}`, sessionId: sidP, label: 'Peer1' },
        { workerId: `wd5ab-x-${mode}`, sessionId: sidX, label: 'Peer2' },
      ]);
      await h.hub.setTeamLinks({
        teamId,
        actor: 'lead',
        changes: [
          { memberASessionId: sidM, memberBSessionId: sidP, action: 'connect' },
          { memberASessionId: sidM, memberBSessionId: sidX, action: 'connect' },
        ],
      });

      await h.team.sendToWorker({ callerLeadSessionId: leadId, targetSessionId: sidM, message: 'AB_TASK_A' });
      const idA = (h.deliveredTurns.get(sidM) ?? []).at(-1)!.clientId;
      const qA = await h.hub.sendPeerMessage({
        senderSessionId: sidM,
        recipientSessionId: sidP,
        requestId: `d405ab-qa-${mode}`,
        body: 'ASK_A',
      });
      if (!qA.ok) throw new Error('expected qA');
      await h.completeTurn(sidM, 'WAIT_A');

      await h.team.sendToWorker({ callerLeadSessionId: leadId, targetSessionId: sidM, message: 'AB_TASK_B' });
      const idB = (h.deliveredTurns.get(sidM) ?? []).at(-1)!.clientId;
      await h.hub.sendPeerMessage({
        senderSessionId: sidP,
        recipientSessionId: sidM,
        requestId: `d405ab-ans-${mode}`,
        messageKind: 'reply',
        expectsReply: false,
        replyToMessageIds: [qA.message.id],
        delivery: 'steer',
        body: 'ANS_A_INTO_B_TURN',
      });
      await h.completeTurn(sidP, 'replied');

      remainingFails = mode === 'single' ? 1 : 99;
      const qFollow = await h.hub.sendPeerMessage({
        senderSessionId: sidM,
        recipientSessionId: sidX,
        requestId: `d405ab-follow-${mode}`,
        body: 'FOLLOWUP_IN_AB',
      });
      if (mode === 'single') {
        expect(qFollow.ok).toBe(true);
        if (qFollow.ok) expect(qFollow.message.assignmentId).toBeNull();
      } else {
        expect(qFollow.ok).toBe(false);
        if (!qFollow.ok) {
          expect(qFollow.errorCode).toBe('ASSIGNMENT_LOOKUP_FAILED');
          expect(qFollow.retryable).toBe(true);
        }
        expect(h.rawDb.prepare(`SELECT id FROM orca_team_messages WHERE request_id = ?`).get(`d405ab-follow-${mode}`)).toBeUndefined();
      }

      remainingFails = mode === 'single' ? 1 : 99;
      await h.explicitReportToLead({
        workerSessionId: sidM,
        workerId: `wd5ab-m-${mode}`,
        leadSessionId: leadId,
        message: `EXPLICIT_IN_AB_${mode}`,
      });
      expect(h.team.getWorkerPendingLeadAssignments(sidM).find((a) => a.assignmentId === idB)?.status).toBe('active');
      expect(h.team.getWorkerPendingLeadAssignments(sidM).find((a) => a.assignmentId === idA)?.status).toBe('waiting_peer');

      await h.completeTurn(sidM, `FINAL_AB_${mode}`);
      expect(h.team.getWorkerPendingLeadAssignments(sidM).find((a) => a.assignmentId === idB)?.status).toBe('reminded');
      expect(h.team.getWorkerPendingLeadAssignments(sidM).find((a) => a.assignmentId === idA)?.status).toBe('reminded');
      expect(h.autoBridgeCalls).toHaveLength(1);
      expect(h.autoBridgeCalls[0]!.message).toContain('reminder');
      expect(h.autoBridgeCalls[0]!.message).not.toContain(`FINAL_AB_${mode}`);
    });
  }

  it('4.05-C r4: Desktop auto-resume inherits unresolved explicit report only on matching retrySourceClientId across same-instance, rebuilt-instance, unknown, still-failing, independent B, and manual retry controls', async () => {
    for (const scenario of ['confirmed-same-inst', 'unknown-same-inst', 'still-failing-same-inst', 'confirmed-rebuilt-inst'] as const) {
      let failing = false;
      let lookupHits = 0;
      const bookkeeping = new AutoResumeBookkeeping({
        persistSuppressedError: () => undefined,
        markOutcome: () => undefined,
        rollbackGuardPendingResume: () => undefined,
        abandonTakeover: () => undefined,
      });
      const h = createDesktopPr4Harness({
        hasAssistantProgressAfter: async () => true,
        onResumableTurnError: () => ({
          reason: 'upstream-overload',
          attempt: 1,
          maxAttempts: 5,
          sessionTotal: 1,
        }),
        onWrapTx: (args) => {
          if (failing && args.action === 'getMessagesByIds') {
            lookupHits += 1;
            throw new Error(`desktop-r4-${scenario}-lookup-fail`);
          }
        },
      });
      disposers.push(() => h.dispose());

      const leadId = `lead-d405r4-${scenario}`;
      const sidM = `sd5r4-${scenario}-m`;
      const sidP = `sd5r4-${scenario}-p`;
      const widM = `wd5r4-${scenario}-m`;
      const widP = `wd5r4-${scenario}-p`;
      seedTeam(h.rawDb, `team-d405r4-${scenario}`, leadId, [
        { workerId: widM, sessionId: sidM, label: 'Main' },
        { workerId: widP, sessionId: sidP, label: 'Peer' },
      ]);
      await h.hub.setTeamLinks({
        teamId: `team-d405r4-${scenario}`,
        actor: 'lead',
        changes: [{ memberASessionId: sidM, memberBSessionId: sidP, action: 'connect' }],
      });

      const warm = await h.team.sendToWorker({ callerLeadSessionId: leadId, targetSessionId: sidM, message: 'WARMUP_D4' });
      expect(warm.ok).toBe(true);
      await h.completeTurn(sidM, 'WARM_DONE');
      await settleUntil(() => (h.deliveredTurns.get(leadId)?.length ?? 0) >= 1, 'warmup delivered to lead');
      h.finishLeadTurn(leadId);
      const baseLead = (h.deliveredTurns.get(leadId) ?? []).length;
      const baseBridge = h.autoBridgeCalls.length;

      const pWake = await h.hub.sendPeerMessage({
        senderSessionId: sidP,
        recipientSessionId: sidM,
        requestId: `d405r4-wake-${scenario}`,
        messageKind: 'notice',
        expectsReply: false,
        body: 'PEER_INFO',
      });
      expect(pWake.ok).toBe(true);
      await settleUntil(() => h.busySessions.has(sidM), 'peer woke main');
      h.rawDb.prepare(`UPDATE orca_workers SET status = 'running' WHERE id = ?`).run(widM);
      const steerA = await h.team.sendToWorker({
        callerLeadSessionId: leadId,
        targetSessionId: sidM,
        message: `TASK_A_${scenario}`,
        delivery: 'steer',
      });
      expect(steerA.ok && steerA.wakeKind === 'steered').toBe(true);
      const snapBeforeErr = h.coordinator.getActiveTurnDeliveredInputs(sidM);
      const idA = snapBeforeErr?.inputs.find((entry) => entry.sourceKind === 'orca-lead')?.clientId;
      expect(idA).toBeTruthy();
      const inst0 = h.instanceIdOf(sidM);
      const gen0 = h.generationOf(sidM);

      failing = true;
      if (scenario === 'unknown-same-inst') {
        const finish = h.team.captureLocalWorkerReport(sidM);
        await finish(true, { delivered: false, deliveryUnknown: true });
      } else {
        await h.explicitReportToLead({
          workerSessionId: sidM,
          workerId: widM,
          leadSessionId: leadId,
          message: `EXPLICIT_A_${scenario}`,
        });
        h.finishLeadTurn(leadId);
      }
      expect(lookupHits).toBe(2);
      if (scenario !== 'still-failing-same-inst') failing = false;

      const dtErr = h.coordinator.getActiveTurnDeliveredInputs(sidM, {
        vendorTurnGeneration: gen0,
        sessionInstanceId: inst0,
      });
      const suppressedCapture = h.team.captureWorkerTerminalTurn(sidM, {
        deliveredTurn: dtErr,
        vendorTurnGeneration: gen0,
        sessionInstanceId: inst0,
      });
      h.busySessions.delete(sidM);
      h.coordinator.onTurnEvent(sidM, 'error', 'Upstream overloaded', {
        reason: 'upstream-overload',
      });
      const attemptToken = h.coordinator.getAutoResumeAttemptToken(sidM);
      expect(attemptToken).not.toBeNull();
      bookkeeping.stashSuppressedError(sidM, { message: 'Upstream overloaded', reason: 'upstream-overload' }, attemptToken);
      expect(
        bookkeeping.stashOrcaSuppressedTerminal(sidM, {
          status: 'error',
          finalText: 'ERR',
          capture: suppressedCapture,
        }),
      ).toBe(true);

      if (scenario === 'confirmed-rebuilt-inst') {
        h.rebuildSessionInstance(sidM);
        expect(h.instanceIdOf(sidM)).not.toBe(inst0);
      }
      const outcome = await h.coordinator.autoRetryLastError(sidM, attemptToken!);
      expect(outcome).toBe('resumed');
      await settleUntil(() => h.busySessions.has(sidM), 'auto-resume dispatched');
      const resumedSnap = h.coordinator.getActiveTurnDeliveredInputs(sidM);
      expect(resumedSnap?.inputs.some((entry) => entry.retrySourceClientId === idA)).toBe(true);
      if (scenario === 'confirmed-rebuilt-inst') {
        expect(h.instanceIdOf(sidM)).not.toBe(inst0);
        expect(h.generationOf(sidM)).toBe(1);
      } else {
        expect(h.instanceIdOf(sidM)).toBe(inst0);
        expect(h.generationOf(sidM)).toBe(gen0 + 1);
      }

      await h.completeTurn(sidM, `FINAL_A_${scenario}`);
      const newLeadTexts = (h.deliveredTurns.get(leadId) ?? []).slice(baseLead).map((x) => x.text);
      const newBridgeTexts = h.autoBridgeCalls.slice(baseBridge).map((x) => x.message);
      const stateA = h.team.getWorkerPendingLeadAssignments(sidM).find((x) => x.assignmentId === idA)?.status;
      if (scenario === 'confirmed-same-inst' || scenario === 'confirmed-rebuilt-inst') {
        expect(stateA).toBe('settled');
        expect(newLeadTexts.filter((x) => x.includes(`EXPLICIT_A_${scenario}`))).toHaveLength(1);
        expect(newBridgeTexts).toHaveLength(0);
      } else if (scenario === 'unknown-same-inst') {
        expect(stateA).toBe('delivery_unknown');
        expect(newLeadTexts).toHaveLength(0);
        expect(newBridgeTexts).toHaveLength(0);
      } else {
        expect(stateA).not.toBe('settled');
        expect(newLeadTexts.filter((x) => x.includes(`EXPLICIT_A_${scenario}`))).toHaveLength(1);
        expect(newBridgeTexts).toHaveLength(1);
        expect(newBridgeTexts[0]).toContain('reminder');
        expect(newBridgeTexts[0]).not.toContain(`FINAL_A_${scenario}`);
      }
    }

    for (const rebuildBeforeB of [false, true]) {
      let failingInd = false;
      const hInd = createDesktopPr4Harness({
        onWrapTx: (args) => {
          if (failingInd && args.action === 'getMessagesByIds') {
            throw new Error('desktop-r4-ind-fail');
          }
        },
      });
      disposers.push(() => hInd.dispose());
      const tag = rebuildBeforeB ? 'rebuilt' : 'same';
      const leadId = `lead-d405r4-ind-${tag}`;
      const sidM = `sd5r4-ind-${tag}-m`;
      const sidP = `sd5r4-ind-${tag}-p`;
      const widM = `wd5r4-ind-${tag}-m`;
      const widP = `wd5r4-ind-${tag}-p`;
      seedTeam(hInd.rawDb, `team-d405r4-ind-${tag}`, leadId, [
        { workerId: widM, sessionId: sidM, label: 'Main' },
        { workerId: widP, sessionId: sidP, label: 'Peer' },
      ]);
      await hInd.hub.setTeamLinks({
        teamId: `team-d405r4-ind-${tag}`,
        actor: 'lead',
        changes: [{ memberASessionId: sidM, memberBSessionId: sidP, action: 'connect' }],
      });
      await hInd.hub.sendPeerMessage({
        senderSessionId: sidP,
        recipientSessionId: sidM,
        requestId: `d405r4-ind-wake-${tag}`,
        messageKind: 'notice',
        expectsReply: false,
        body: 'PEER_INFO_IND',
      });
      await settleUntil(() => hInd.busySessions.has(sidM), 'ind peer wake');
      hInd.rawDb.prepare(`UPDATE orca_workers SET status = 'running' WHERE id = ?`).run(widM);
      await hInd.team.sendToWorker({
        callerLeadSessionId: leadId,
        targetSessionId: sidM,
        message: 'OLD_TASK_A',
        delivery: 'steer',
      });
      const idOldA = hInd.coordinator.getActiveTurnDeliveredInputs(sidM)?.inputs.find((x) => x.sourceKind === 'orca-lead')?.clientId;
      expect(idOldA).toBeTruthy();

      failingInd = true;
      await hInd.explicitReportToLead({
        workerSessionId: sidM,
        workerId: widM,
        leadSessionId: leadId,
        message: 'EXPLICIT_OLD_A',
      });
      hInd.finishLeadTurn(leadId);
      hInd.busySessions.delete(sidM);
      hInd.coordinator.onTurnEvent(sidM, 'error', 'suppressed-before-b');
      if (rebuildBeforeB) hInd.rebuildSessionInstance(sidM);

      const bridgeBeforeB = hInd.autoBridgeCalls.length;
      const sendB = await hInd.team.sendToWorker({
        callerLeadSessionId: leadId,
        targetSessionId: sidM,
        message: 'INDEPENDENT_B',
      });
      expect(sendB.ok).toBe(true);
      await settleUntil(() => hInd.busySessions.has(sidM), 'independent B started');
      const idB = hInd.coordinator.getActiveTurnDeliveredInputs(sidM)?.inputs.find((x) => x.sourceKind === 'orca-lead')?.clientId;
      expect(idB).toBeTruthy();
      expect(idB).not.toBe(idOldA);
      await hInd.completeTurn(sidM, 'FINAL_INDEPENDENT_B');
      const bBridges = hInd.autoBridgeCalls.slice(bridgeBeforeB);
      expect(bBridges).toHaveLength(1);
      expect(bBridges[0]!.message).toContain('FINAL_INDEPENDENT_B');
      expect(bBridges[0]!.message).not.toContain('reminder');
      expect(hInd.team.getWorkerPendingLeadAssignments(sidM).find((x) => x.assignmentId === idB)?.status).toBe('settled');
    }

    let failingManual = false;
    const hMan = createDesktopPr4Harness({
      onWrapTx: (args) => {
        if (failingManual && args.action === 'getMessagesByIds') {
          throw new Error('desktop-r4-manual-fail');
        }
      },
    });
    disposers.push(() => hMan.dispose());
    seedTeam(hMan.rawDb, 'team-d405r4-man', 'lead-d405r4-man', [
      { workerId: 'wd5r4-man-m', sessionId: 'sd5r4-man-m', label: 'Main' },
      { workerId: 'wd5r4-man-p', sessionId: 'sd5r4-man-p', label: 'Peer' },
    ]);
    await hMan.hub.setTeamLinks({
      teamId: 'team-d405r4-man',
      actor: 'lead',
      changes: [{ memberASessionId: 'sd5r4-man-m', memberBSessionId: 'sd5r4-man-p', action: 'connect' }],
    });
    await hMan.hub.sendPeerMessage({
      senderSessionId: 'sd5r4-man-p',
      recipientSessionId: 'sd5r4-man-m',
      requestId: 'd405r4-man-wake',
      messageKind: 'notice',
      expectsReply: false,
      body: 'PEER_WAKE_MANUAL',
    });
    await settleUntil(() => hMan.busySessions.has('sd5r4-man-m'), 'manual wake');
    hMan.rawDb.prepare(`UPDATE orca_workers SET status = 'running' WHERE id = 'wd5r4-man-m'`).run();
    await hMan.team.sendToWorker({
      callerLeadSessionId: 'lead-d405r4-man',
      targetSessionId: 'sd5r4-man-m',
      message: 'MANUAL_A',
      delivery: 'steer',
    });
    const idManA = hMan.coordinator.getActiveTurnDeliveredInputs('sd5r4-man-m')?.inputs.find((x) => x.sourceKind === 'orca-lead')?.clientId;
    expect(idManA).toBeTruthy();
    failingManual = true;
    await hMan.explicitReportToLead({
      workerSessionId: 'sd5r4-man-m',
      workerId: 'wd5r4-man-m',
      leadSessionId: 'lead-d405r4-man',
      message: 'EXPLICIT_MANUAL_A',
    });
    failingManual = false;
    hMan.finishLeadTurn('lead-d405r4-man');
    await hMan.completeTurn('sd5r4-man-m', 'MANUAL_ERR', { status: 'error' });
    expect(hMan.team.getWorkerPendingLeadAssignments('sd5r4-man-m').find((x) => x.assignmentId === idManA)?.status).toBe('settled');
    expect(hMan.autoBridgeCalls).toHaveLength(0);
    await hMan.coordinator.retryLastError('sd5r4-man-m');
    await settleUntil(() => hMan.busySessions.has('sd5r4-man-m'), 'manual retry started');
    const sendC = await hMan.team.sendToWorker({
      callerLeadSessionId: 'lead-d405r4-man',
      targetSessionId: 'sd5r4-man-m',
      message: 'MANUAL_NORMAL_C',
    });
    expect(sendC.ok).toBe(true);
    await hMan.completeTurn('sd5r4-man-m', 'MANUAL_RETRY_FINAL_A');
    expect(hMan.autoBridgeCalls).toHaveLength(0);
    await settleUntil(() => hMan.busySessions.has('sd5r4-man-m'), 'normal C dequeued');
    await hMan.completeTurn('sd5r4-man-m', 'NORMAL_C_ERR', { status: 'error' });
    expect(hMan.autoBridgeCalls).toHaveLength(1);
    await hMan.coordinator.retryLastError('sd5r4-man-m');
    await settleUntil(() => hMan.busySessions.has('sd5r4-man-m'), 'normal C manual retry');
    await hMan.completeTurn('sd5r4-man-m', 'NORMAL_C_RECOVERED');
    expect(hMan.autoBridgeCalls).toHaveLength(2);
    expect(hMan.autoBridgeCalls[1]!.message).toContain('NORMAL_C_RECOVERED');
  });

  it('SB-4.06/4.09/4.10 Desktop: parallel independent review notices, queue-vs-active-vs-held receipts, concurrent worker C, and single-side unknown/rejected/archived recovery', async () => {
    const createDeferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };

    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-sb-d1-'));
    const dbPath = path.join(dbDir, 'sb1.sqlite');
    disposers.push(async () => fs.rmSync(dbDir, { recursive: true, force: true }));

    let leadGate = createDeferred();
    let gateLead = true;
    let reporterGate = createDeferred();
    let gateReporter = false;
    let failLeadMode: 'none' | 'unknown' | 'rejected' = 'none';
    let failReporterMode: 'none' | 'rejected' = 'none';
    const noticeStarts: Array<{ target: string; clientId: string }> = [];

    const h1 = createDesktopPr4Harness({
      dbPath,
      onDispatchHostNotice: async (p) => {
        noticeStarts.push({ target: p.targetSessionId, clientId: p.clientId });
        if (p.targetSessionId === 'lead-sb1' && gateLead) {
          await leadGate.promise;
        }
        if (p.targetSessionId === 'sb1-rep' && gateReporter) {
          await reporterGate.promise;
        }
        if (p.targetSessionId === 'lead-sb1' && failLeadMode !== 'none') {
          return {
            ok: false,
            clientId: p.clientId,
            dispatchOutcome: {
              kind: 'host-send',
              accepted: false,
              code: failLeadMode === 'unknown' ? 'DELIVERY_UNKNOWN' : 'SEND_FAILED',
              message: `lead-${failLeadMode}`,
              source: 'test/sb1',
              context: 'sb1-lead',
            },
          };
        }
        if (p.targetSessionId === 'sb1-rep' && failReporterMode !== 'none') {
          return {
            ok: false,
            clientId: p.clientId,
            dispatchOutcome: {
              kind: 'host-send',
              accepted: false,
              code: 'SEND_FAILED',
              message: 'reporter-rejected',
              source: 'test/sb1',
              context: 'sb1-rep',
            },
          };
        }
      },
    });
    disposers.push(() => h1.dispose(true));

    seedTeam(h1.rawDb, 'team-sb1', 'lead-sb1', [
      { workerId: 'wsb1-rep', sessionId: 'sb1-rep', label: 'Reporter' },
      { workerId: 'wsb1-lin', sessionId: 'sb1-lin', label: 'Linux' },
      { workerId: 'wsb1-c', sessionId: 'sb1-c', label: 'WorkerC' },
      { workerId: 'wsb1-d', sessionId: 'sb1-d', label: 'WorkerD' },
    ]);
    await h1.hub.setTeamLinks({
      teamId: 'team-sb1',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sb1-rep', memberBSessionId: 'sb1-lin', action: 'connect' },
        { memberASessionId: 'sb1-c', memberBSessionId: 'sb1-d', action: 'connect' },
      ],
    });

    const m1 = await h1.hub.sendPeerMessage({
      senderSessionId: 'sb1-lin',
      recipientSessionId: 'sb1-rep',
      requestId: 'sb1-m1',
      messageKind: 'notice',
      expectsReply: false,
      body: 'Linux 49/50',
    });
    if (!m1.ok) throw new Error('expected m1');
    while (h1.busySessions.has('sb1-rep')) await h1.completeTurn('sb1-rep', 'Noted m1');
    const r1 = await h1.hub.recordLeadReportAdoption({
      teamId: 'team-sb1',
      reporterSessionId: 'sb1-rep',
      leadSessionId: 'lead-sb1',
      reportId: 'R-SB1-1',
      adoptedMessageIds: [m1.message.id],
      summary: 'Report 1',
    });
    if (!r1.ok) throw new Error('expected r1');

    h1.busySessions.add('sb1-d');
    const heldPeerItem = await h1.hub.sendPeerMessage({
      senderSessionId: 'sb1-c',
      recipientSessionId: 'sb1-d',
      requestId: 'sb1-cd-held',
      messageKind: 'notice',
      expectsReply: false,
      body: 'CD_HELD_FIRST',
    });
    if (!heldPeerItem.ok) throw new Error('expected heldPeerItem');
    h1.coordinator.hold('sb1-d', heldPeerItem.message.id);

    const c1Promise = h1.hub.sendPeerMessage({
      senderSessionId: 'sb1-lin',
      recipientSessionId: 'sb1-rep',
      requestId: 'sb1-c1',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: m1.message.id,
      body: 'Linux revised 47/50',
    });
    await settleUntil(
      () => h1.coordinator.hasQueuedItemWhere('sb1-rep', (item) => item.clientId.includes(':reporter')),
      'reporter review notice queued before Lead unblocked',
    );
    await h1.completeTurn('sb1-rep', 'Noted c1 while Lead still blocked');
    await settleUntil(
      () => (h1.deliveredTurns.get('sb1-rep') ?? []).some((t) => t.clientId.includes(':reporter')),
      'reporter received review notice before Lead unblocked',
    );
    expect((h1.deliveredTurns.get('lead-sb1') ?? []).some((t) => t.clientId.includes(':lead'))).toBe(false);

    const cdConcurrent = await h1.hub.sendPeerMessage({
      senderSessionId: 'sb1-c',
      recipientSessionId: 'sb1-d',
      requestId: 'sb1-cd-second',
      messageKind: 'notice',
      expectsReply: false,
      body: 'CD_SECOND_CONCURRENT',
    });
    expect(cdConcurrent.ok).toBe(true);
    const dQueueDuringDelay = h1.coordinator.getQueueControlSnapshot('sb1-d').pendingQueue;
    expect(dQueueDuringDelay.map((q) => q.clientId)).toEqual([heldPeerItem.message.id, cdConcurrent.ok ? cdConcurrent.message.id : '']);
    expect(dQueueDuringDelay[0]?.held).toBe(true);

    leadGate.resolve();
    const c1 = await c1Promise;
    if (!c1.ok) throw new Error('expected c1');
    while (h1.busySessions.has('sb1-rep')) await h1.completeTurn('sb1-rep', 'Ack c1');
    h1.finishLeadTurn('lead-sb1');

    const revAfterC1 = await h1.hub.listPendingReportReviews({ teamId: 'team-sb1', reportId: 'R-SB1-1' });
    expect(revAfterC1.reviews[0]?.receiptsByCorrectionId?.[c1.message.id]?.lead.state).toBe('accepted');
    expect(revAfterC1.reviews[0]?.receiptsByCorrectionId?.[c1.message.id]?.reporter.state).toBe('accepted');

    gateLead = false;
    gateReporter = true;
    reporterGate = createDeferred();
    const c2Promise = h1.hub.sendPeerMessage({
      senderSessionId: 'sb1-lin',
      recipientSessionId: 'sb1-rep',
      requestId: 'sb1-c2',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: m1.message.id,
      body: 'Linux revised 46/50',
    });
    await settleUntil(
      () => (h1.deliveredTurns.get('lead-sb1') ?? []).some((t) => t.clientId.includes(':lead') && t.text.includes('46/50')),
      'Lead received review notice before Reporter unblocked',
    );
    expect((h1.deliveredTurns.get('sb1-rep') ?? []).some((t) => t.text.includes('46/50') && t.clientId.includes(':reporter'))).toBe(false);
    reporterGate.resolve();
    const c2 = await c2Promise;
    if (!c2.ok) throw new Error('expected c2');
    while (h1.busySessions.has('sb1-rep')) await h1.completeTurn('sb1-rep', 'Ack c2');
    h1.finishLeadTurn('lead-sb1');

    gateReporter = false;
    h1.busySessions.add('lead-sb1');
    const leadHeldId = 'lead-user-held-1';
    await h1.coordinator.enqueueDurably(
      'lead-sb1',
      {
        clientId: leadHeldId,
        text: 'User paused item',
        persistedContent: 'User paused item',
        model: 'claude-sonnet-4-6',
        effort: 'medium',
        permissionMode: 'default',
        workingDir: '/tmp/orca-pr4',
        chatMessage: { clientId: leadHeldId, role: 'user', content: 'User paused item', createdAt: new Date().toISOString() },
        createOpts: { agentKind: 'claude-code', workingDir: '/tmp/orca-pr4', model: 'claude-sonnet-4-6', permissionMode: 'default' },
      },
      () => true,
    );
    h1.coordinator.hold('lead-sb1', leadHeldId);

    const c3 = await h1.hub.sendPeerMessage({
      senderSessionId: 'sb1-lin',
      recipientSessionId: 'sb1-rep',
      requestId: 'sb1-c3',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: m1.message.id,
      body: 'Linux revised 45/50 while Lead busy with held item',
    });
    if (!c3.ok) throw new Error('expected c3');
    while (h1.busySessions.has('sb1-rep')) await h1.completeTurn('sb1-rep', 'Ack c3');

    const queuedView = await h1.hub.listPendingReportReviews({ teamId: 'team-sb1', reportId: 'R-SB1-1' });
    const c3LeadQueued = queuedView.reviews[0]?.receiptsByCorrectionId?.[c3.message.id]?.lead;
    expect(c3LeadQueued?.state).toBe('queued');
    expect(c3LeadQueued?.queuePosition).toBe(2);
    expect(h1.coordinator.getQueueControlSnapshot('lead-sb1').pendingQueue[0]?.held).toBe(true);

    h1.coordinator.remove('lead-sb1', leadHeldId);
    h1.finishLeadTurn('lead-sb1');
    await settleUntil(
      () => h1.coordinator.getActiveInputClientIds('lead-sb1').some((id) => id.includes(`:${c3.message.id}:lead`)),
      'Lead review notice became active turn',
    );
    const activeView = await h1.hub.listPendingReportReviews({ teamId: 'team-sb1', reportId: 'R-SB1-1' });
    expect(activeView.reviews[0]?.receiptsByCorrectionId?.[c3.message.id]?.lead.state).toBe('active');
    h1.finishLeadTurn('lead-sb1');
    const acceptedView = await h1.hub.listPendingReportReviews({ teamId: 'team-sb1', reportId: 'R-SB1-1' });
    expect(acceptedView.reviews[0]?.receiptsByCorrectionId?.[c3.message.id]?.lead.state).toBe('accepted');

    failLeadMode = 'unknown';
    const c4 = await h1.hub.sendPeerMessage({
      senderSessionId: 'sb1-lin',
      recipientSessionId: 'sb1-rep',
      requestId: 'sb1-c4-unk',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: m1.message.id,
      body: 'Linux revised 44/50 Lead unknown',
    });
    if (!c4.ok) throw new Error('expected c4');
    while (h1.busySessions.has('sb1-rep')) await h1.completeTurn('sb1-rep', 'Ack c4');
    const leadAttemptsC4Before = noticeStarts.filter((e) => e.clientId.includes(`:${c4.message.id}:lead`)).length;
    expect(leadAttemptsC4Before).toBe(1);
    const flushUnknown = await h1.hub.flushPendingReviewNotices({ teamId: 'team-sb1' });
    const c4FlushReceipt = flushUnknown.receipts.find((r) => r.correctionId === c4.message.id);
    expect(c4FlushReceipt?.lead.state).toBe('unknown');
    expect(c4FlushReceipt?.reporter.state).toBe('accepted');
    expect(flushUnknown.notifiedReviewKeys).not.toContain(`${r1.message.id}:${c4.message.id}`);
    expect(noticeStarts.filter((e) => e.clientId.includes(`:${c4.message.id}:lead`)).length).toBe(1);

    failLeadMode = 'none';
    failReporterMode = 'rejected';
    const c5 = await h1.hub.sendPeerMessage({
      senderSessionId: 'sb1-lin',
      recipientSessionId: 'sb1-rep',
      requestId: 'sb1-c5-rep-rej',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: m1.message.id,
      body: 'Linux revised 43/50 Reporter rejected',
    });
    if (!c5.ok) throw new Error('expected c5');
    h1.finishLeadTurn('lead-sb1');
    const flushRepRej = await h1.hub.flushPendingReviewNotices({ teamId: 'team-sb1' });
    const c5RejReceipt = flushRepRej.receipts.find((r) => r.correctionId === c5.message.id);
    expect(c5RejReceipt?.lead.state).toBe('accepted');
    expect(c5RejReceipt?.reporter.state).toBe('rejected');
    expect(flushRepRej.notifiedReviewKeys).not.toContain(`${r1.message.id}:${c5.message.id}`);

    const leadC5CountBeforeRetry = (h1.deliveredTurns.get('lead-sb1') ?? []).filter((t) => t.clientId.includes(`:${c5.message.id}:lead`)).length;
    failReporterMode = 'none';
    const flushRepRecovered = await h1.hub.flushPendingReviewNotices({ teamId: 'team-sb1' });
    expect(flushRepRecovered.notifiedReviewKeys).toContain(`${r1.message.id}:${c5.message.id}`);
    expect((h1.deliveredTurns.get('lead-sb1') ?? []).filter((t) => t.clientId.includes(`:${c5.message.id}:lead`)).length).toBe(leadC5CountBeforeRetry);
    while (h1.busySessions.has('sb1-rep')) await h1.completeTurn('sb1-rep', 'Ack c5');

    failLeadMode = 'rejected';
    failReporterMode = 'rejected';
    const c6 = await h1.hub.sendPeerMessage({
      senderSessionId: 'sb1-lin',
      recipientSessionId: 'sb1-rep',
      requestId: 'sb1-c6-archived',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: m1.message.id,
      body: 'Linux revised 42/50 before reporter archived',
    });
    if (!c6.ok) throw new Error('expected c6');
    h1.rawDb.prepare(`UPDATE orca_workers SET status = 'archived' WHERE session_id = 'sb1-rep'`).run();
    failReporterMode = 'none';
    const flushArchivedBlocked = await h1.hub.flushPendingReviewNotices({ teamId: 'team-sb1' });
    const c6ArchivedReceipt = flushArchivedBlocked.receipts.find((r) => r.correctionId === c6.message.id);
    expect(c6ArchivedReceipt?.lead.state).toBe('rejected');
    expect(c6ArchivedReceipt?.reporter.state).toBe('skipped_inactive');
    expect(flushArchivedBlocked.notifiedReviewKeys).not.toContain(`${r1.message.id}:${c6.message.id}`);

    failLeadMode = 'none';
    const flushArchivedRecovered = await h1.hub.flushPendingReviewNotices({ teamId: 'team-sb1' });
    expect(flushArchivedRecovered.notifiedReviewKeys).toContain(`${r1.message.id}:${c6.message.id}`);
    h1.finishLeadTurn('lead-sb1');
    await h1.dispose(true);

    const restartNotices: Array<{ target: string; clientId: string }> = [];
    const h2 = createDesktopPr4Harness({
      dbPath,
      onDispatchHostNotice: async (p) => {
        restartNotices.push({ target: p.targetSessionId, clientId: p.clientId });
      },
    });
    disposers.push(() => h2.dispose(true));
    const rec = await h2.hub.recoverPeerCollabOnStartup({ teamId: 'team-sb1' });
    expect(restartNotices.some((e) => e.clientId.includes(`:${c4.message.id}:lead`))).toBe(false);
    expect(restartNotices.some((e) => e.clientId.includes(`:${c4.message.id}:reporter`))).toBe(false);
    expect(rec.reviewNoticeReceipts.find((r) => r.correctionId === c4.message.id)?.lead.state).toBe('unknown');

    const c4LeadClientId = `orca-peer-review:${r1.message.id}:${c4.message.id}:lead`;
    h2.rawDb
      .prepare(`INSERT INTO messages (id, session_id, client_id, role, content, created_at) VALUES (?, ?, ?, 'user', ?, ?)`)
      .run('msg_late_lead_c4', 'lead-sb1', c4LeadClientId, 'late-accepted', Date.now());
    const unconfirmedPrepView = await h2.hub.listPendingReportReviews({ teamId: 'team-sb1', reportId: 'R-SB1-1' });
    expect(unconfirmedPrepView.reviews[0]?.receiptsByCorrectionId?.[c4.message.id]?.lead.state).toBe('unknown');
    h2.rawDb
      .prepare(`UPDATE messages SET agent_meta = json_set(coalesce(agent_meta, '{}'), '$.peerHandoffConfirmed', json('true')) WHERE id = ?`)
      .run('msg_late_lead_c4');
    const afterLateView = await h2.hub.listPendingReportReviews({ teamId: 'team-sb1', reportId: 'R-SB1-1' });
    expect(afterLateView.reviews[0]?.receiptsByCorrectionId?.[c4.message.id]?.lead.state).toBe('accepted');
    const afterLateFlush = await h2.hub.flushPendingReviewNotices({ teamId: 'team-sb1' });
    expect(afterLateFlush.notifiedReviewKeys).toContain(`${r1.message.id}:${c4.message.id}`);
    expect(restartNotices.some((e) => e.clientId === c4LeadClientId)).toBe(false);
  });

  it('SB-3.05/4.06/4.07/4.11/5.01 Desktop: negative controls, uncertain-to-confirmed correction, correction-before-adoption, bounded summary, authorized detail, and invalidated body protection', async () => {
    let throwSteerUncertain = false;
    const h = createDesktopPr4Harness({
      onSteerToAgent: async (sid, text) => {
        if (throwSteerUncertain && sid === 'sb2-rep' && text.includes('UNCERTAIN_CORR_411')) {
          throw new Error('simulated steer transport drop');
        }
      },
    });
    disposers.push(() => h.dispose());

    seedTeam(h.rawDb, 'team-sb2', 'lead-sb2', [
      { workerId: 'wsb2-rep', sessionId: 'sb2-rep', label: 'Reporter' },
      { workerId: 'wsb2-lin', sessionId: 'sb2-lin', label: 'Linux' },
      { workerId: 'wsb2-out', sessionId: 'sb2-out', label: 'Outsider' },
    ]);
    await h.hub.setTeamLinks({
      teamId: 'team-sb2',
      actor: 'lead',
      changes: [
        { memberASessionId: 'sb2-rep', memberBSessionId: 'sb2-lin', action: 'connect' },
      ],
    });

    const mAdopted1 = await h.hub.sendPeerMessage({
      senderSessionId: 'sb2-lin',
      recipientSessionId: 'sb2-rep',
      requestId: 'sb2-m1',
      messageKind: 'notice',
      expectsReply: false,
      body: 'Adopted evidence M1',
    });
    const mAdopted2 = await h.hub.sendPeerMessage({
      senderSessionId: 'sb2-lin',
      recipientSessionId: 'sb2-rep',
      requestId: 'sb2-m2',
      messageKind: 'notice',
      expectsReply: false,
      body: 'Adopted evidence M2',
    });
    const mUnadopted = await h.hub.sendPeerMessage({
      senderSessionId: 'sb2-lin',
      recipientSessionId: 'sb2-rep',
      requestId: 'sb2-unadopted',
      messageKind: 'notice',
      expectsReply: false,
      body: 'Unadopted evidence',
    });
    if (!mAdopted1.ok || !mAdopted2.ok || !mUnadopted.ok) throw new Error('expected base messages');
    while (h.busySessions.has('sb2-rep')) await h.completeTurn('sb2-rep', 'Noted base');

    const cEarly = await h.hub.sendPeerMessage({
      senderSessionId: 'sb2-lin',
      recipientSessionId: 'sb2-rep',
      requestId: 'sb2-c-early',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: mAdopted2.message.id,
      body: 'Correction arrived before adoption',
    });
    if (!cEarly.ok) throw new Error('expected cEarly');
    while (h.busySessions.has('sb2-rep')) await h.completeTurn('sb2-rep', 'Noted early');
    while (h.busySessions.has('lead-sb2')) h.finishLeadTurn('lead-sb2');
    expect((h.deliveredTurns.get('lead-sb2') ?? []).filter((t) => t.clientId.startsWith('orca-peer-review:'))).toHaveLength(0);

    const r1 = await h.hub.recordLeadReportAdoption({
      teamId: 'team-sb2',
      reporterSessionId: 'sb2-rep',
      leadSessionId: 'lead-sb2',
      reportId: 'R-SB2-1',
      adoptedMessageIds: [mAdopted1.message.id, mAdopted2.message.id],
      summary: 'Adopts M1 and M2',
    });
    if (!r1.ok) throw new Error('expected r1');
    expect((h.deliveredTurns.get('lead-sb2') ?? []).some((t) => t.clientId === `orca-peer-review:${r1.message.id}:${cEarly.message.id}:lead`)).toBe(true);
    h.finishLeadTurn('lead-sb2');
    while (h.busySessions.has('sb2-rep')) await h.completeTurn('sb2-rep', 'Ack early review');
    while (h.busySessions.has('lead-sb2')) h.finishLeadTurn('lead-sb2');

    const leadReviewCountBeforeNeg = (h.deliveredTurns.get('lead-sb2') ?? []).filter((t) =>
      t.clientId.startsWith('orca-peer-review:'),
    ).length;
    await h.hub.sendPeerMessage({
      senderSessionId: 'sb2-lin',
      recipientSessionId: 'sb2-rep',
      requestId: 'sb2-plain-followup',
      messageKind: 'notice',
      expectsReply: false,
      body: 'Plain follow-up without correction reference',
    });
    await h.hub.sendPeerMessage({
      senderSessionId: 'sb2-lin',
      recipientSessionId: 'sb2-rep',
      requestId: 'sb2-corr-unadopted',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: mUnadopted.message.id,
      body: 'Correction of unadopted message',
    });
    while (h.busySessions.has('sb2-rep')) await h.completeTurn('sb2-rep', 'Noted neg');
    while (h.busySessions.has('lead-sb2')) h.finishLeadTurn('lead-sb2');
    expect(
      (h.deliveredTurns.get('lead-sb2') ?? []).filter((t) => t.clientId.startsWith('orca-peer-review:')),
    ).toHaveLength(leadReviewCountBeforeNeg);

    h.busySessions.add('sb2-rep');
    throwSteerUncertain = true;
    const cUnc = await h.hub.sendPeerMessage({
      senderSessionId: 'sb2-lin',
      recipientSessionId: 'sb2-rep',
      requestId: 'sb2-corr-unc',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: mAdopted1.message.id,
      delivery: 'steer',
      body: 'UNCERTAIN_CORR_411',
    });
    throwSteerUncertain = false;
    expect(cUnc.ok).toBe(false);
    if (cUnc.ok || !cUnc.record) throw new Error('expected uncertain correction');
    expect(cUnc.errorCode).toBe('DELIVERY_UNKNOWN');
    expect(
      (h.deliveredTurns.get('lead-sb2') ?? []).filter((t) => t.clientId.startsWith('orca-peer-review:')),
    ).toHaveLength(leadReviewCountBeforeNeg);

    const cUncId = cUnc.record.id;
    const uncQueuedItem = h.coordinator
      .getQueueControlSnapshot('sb2-rep')
      .pendingQueue.find((item) => item.clientId === cUncId);
    expect(uncQueuedItem).toBeTruthy();
    await h.hub.confirmPeerMessageDelivered({
      sessionId: 'sb2-rep',
      item: uncQueuedItem!,
      mode: 'reconcile',
    });
    expect((h.deliveredTurns.get('lead-sb2') ?? []).some((t) => t.clientId === `orca-peer-review:${r1.message.id}:${cUncId}:lead`)).toBe(true);
    h.finishLeadTurn('lead-sb2');
    const leadCountAfterUncConfirm = (h.deliveredTurns.get('lead-sb2') ?? []).length;
    await h.hub.flushPendingReviewNotices({ teamId: 'team-sb2' });
    expect((h.deliveredTurns.get('lead-sb2') ?? []).length).toBe(leadCountAfterUncConfirm);
    while (h.busySessions.has('sb2-rep')) await h.completeTurn('sb2-rep', 'Drain');

    const r2Same = await h.hub.recordLeadReportAdoption({
      teamId: 'team-sb2',
      reporterSessionId: 'sb2-rep',
      leadSessionId: 'lead-sb2',
      reportId: 'R-SB2-2',
      adoptedMessageIds: [mAdopted1.message.id],
      summary: 'Second report also adopting M1',
    });
    if (!r2Same.ok) throw new Error('expected r2Same');
    h.finishLeadTurn('lead-sb2');
    while (h.busySessions.has('sb2-rep')) await h.completeTurn('sb2-rep', 'Ack r2Same');

    const tailMarker = 'TAIL_SECRET_DESKTOP_LONG_CORR_8899';
    const longCorr = await h.hub.sendPeerMessage({
      senderSessionId: 'sb2-lin',
      recipientSessionId: 'sb2-rep',
      requestId: 'sb2-long-corr',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: mAdopted1.message.id,
      body: `Short headline 47/50. ${'L'.repeat(2100)} ${tailMarker}`,
    });
    if (!longCorr.ok) throw new Error('expected longCorr');
    h.finishLeadTurn('lead-sb2');
    while (h.busySessions.has('sb2-rep')) await h.completeTurn('sb2-rep', 'Ack longCorr');

    const dupLongCorr = await h.hub.sendPeerMessage({
      senderSessionId: 'sb2-lin',
      recipientSessionId: 'sb2-rep',
      requestId: 'sb2-long-corr',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: mAdopted1.message.id,
      body: `Short headline 47/50. ${'L'.repeat(2100)} ${tailMarker}`,
    });
    expect(dupLongCorr.ok && dupLongCorr.deduplicated).toBe(true);

    const leadLongNotices = (h.deliveredTurns.get('lead-sb2') ?? []).filter((t) =>
      t.clientId.includes(`:${longCorr.message.id}:lead`),
    );
    expect(leadLongNotices).toHaveLength(2);
    for (const notice of leadLongNotices) {
      expect(notice.text).toContain(`correction_id: ${longCorr.message.id}`);
      expect(notice.text).toContain(`corrects_message_id: ${mAdopted1.message.id}`);
      expect(notice.text).not.toContain(tailMarker);
    }

    const r1PartialRev = await h.hub.recordLeadReportAdoption({
      teamId: 'team-sb2',
      reporterSessionId: 'sb2-rep',
      leadSessionId: 'lead-sb2',
      reportId: 'R-SB2-1-REV',
      adoptedMessageIds: [longCorr.message.id, mAdopted2.message.id],
      correctsMessageId: r1.message.id,
      summary: 'Covers M1 correction only; M2 still stale',
    });
    expect(r1PartialRev.ok).toBe(true);
    const reviewsAfterPartial = await h.hub.listPendingReportReviews({ teamId: 'team-sb2' });
    expect(reviewsAfterPartial.reviews.find((r) => r.report.requestId === 'R-SB2-1')?.pendingCorrections.map((c) => c.id)).toEqual([cEarly.message.id]);
    expect(reviewsAfterPartial.reviews.find((r) => r.report.requestId === 'R-SB2-2')?.pendingCorrections.length).toBe(2);

    const summaryList = await h.hub.listTeamMessages({
      teamId: 'team-sb2',
      callerSessionId: 'lead-sb2',
      summaryMaxChars: 160,
    });
    expect(summaryList.ok).toBe(true);
    if (summaryList.ok) {
      const item = summaryList.messages.find((m) => m.id === longCorr.message.id);
      expect(item?.body.includes(tailMarker)).toBe(false);
    }
    const leadDetail = await h.hub.getTeamMessageDetail({
      teamId: 'team-sb2',
      messageId: longCorr.message.id,
      callerSessionId: 'lead-sb2',
    });
    expect(leadDetail.ok && leadDetail.message.body.includes(tailMarker)).toBe(true);
    const workerDetail = await h.hub.getTeamMessageDetail({
      teamId: 'team-sb2',
      messageId: longCorr.message.id,
      callerSessionId: 'sb2-rep',
    });
    expect(workerDetail.ok && workerDetail.message.body.includes(tailMarker)).toBe(true);
    const outsiderDetail = await h.hub.getTeamMessageDetail({
      teamId: 'team-sb2',
      messageId: longCorr.message.id,
      callerSessionId: 'sb2-out',
    });
    expect(outsiderDetail.ok).toBe(false);
    if (!outsiderDetail.ok) expect(outsiderDetail.errorCode).toBe('NOT_AUTHORIZED');

    h.busySessions.add('sb2-rep');
    const mCancel = await h.hub.sendPeerMessage({
      senderSessionId: 'sb2-lin',
      recipientSessionId: 'sb2-rep',
      requestId: 'sb2-cancel',
      body: 'SECRET_CANCEL_TEXT_DESKTOP',
    });
    if (!mCancel.ok) throw new Error('expected mCancel');
    const cancelRes = await h.hub.cancelPeerQueuedMessage({
      callerSessionId: 'sb2-lin',
      targetSessionId: 'sb2-rep',
      messageId: mCancel.message.id,
    });
    expect(cancelRes.ok).toBe(true);
    const mMerge1 = await h.hub.sendPeerMessage({
      senderSessionId: 'sb2-lin',
      recipientSessionId: 'sb2-rep',
      requestId: 'sb2-merge-1',
      body: 'DRAFT_SURVIVOR',
    });
    const mMerge2 = await h.hub.sendPeerMessage({
      senderSessionId: 'sb2-lin',
      recipientSessionId: 'sb2-rep',
      requestId: 'sb2-merge-2',
      body: 'SECRET_ABSORBED_TEXT_DESKTOP',
    });
    if (!mMerge1.ok || !mMerge2.ok) throw new Error('expected merge drafts');
    const mergeRes = await h.hub.mergePeerQueuedMessages({
      callerSessionId: 'sb2-lin',
      targetSessionId: 'sb2-rep',
      messageIds: [mMerge1.message.id, mMerge2.message.id],
      mergedBody: 'VALID_MERGED_BODY_DESKTOP',
    });
    expect(mergeRes.ok).toBe(true);
    const mVoid = await h.hub.sendPeerMessage({
      senderSessionId: 'sb2-lin',
      recipientSessionId: 'sb2-rep',
      requestId: 'sb2-void',
      body: 'SECRET_VOIDED_TEXT_DESKTOP',
    });
    if (!mVoid.ok) throw new Error('expected mVoid');
    await h.hub.setTeamLinks({
      teamId: 'team-sb2',
      actor: 'lead',
      changes: [{ memberASessionId: 'sb2-rep', memberBSessionId: 'sb2-lin', action: 'disconnect' }],
    });

    for (const [id, secret] of [
      [mCancel.message.id, 'SECRET_CANCEL_TEXT_DESKTOP'],
      [mMerge2.message.id, 'SECRET_ABSORBED_TEXT_DESKTOP'],
      [mVoid.message.id, 'SECRET_VOIDED_TEXT_DESKTOP'],
    ] as const) {
      const detail = await h.hub.getTeamMessageDetail({
        teamId: 'team-sb2',
        messageId: id,
        callerSessionId: 'lead-sb2',
      });
      expect(detail.ok).toBe(false);
      if (!detail.ok) {
        expect(detail.errorCode).toBe('MESSAGE_BODY_UNAVAILABLE');
        expect(detail.record?.body).toBe('');
      }
      const listed = await h.hub.listTeamMessages({ teamId: 'team-sb2', callerSessionId: 'lead-sb2' });
      expect(listed.ok && listed.messages.some((m) => m.body.includes(secret))).toBe(false);
    }
  });

  it('SB-4.09-C batch2: keeps all 4 read paths side-effect-free, converges proactively without board reads or on restart, preserves 3.04/3.09 pre-handoff safety, and stops on close/account switch', async () => {
    let failFinalize = false;
    let failReviewRead = false;
    let activeCtx = true;
    const h = createDesktopPr4Harness({
      pendingConfirmationRetryMs: 25,
      isActiveContext: () => activeCtx,
      onWrapTx: (txArgs) => {
        if (failFinalize && txArgs.action === 'finalizeDelivery') {
          throw new Error('SQLITE_BUSY_FINALIZE');
        }
        if (failReviewRead && txArgs.action === 'listTeamPeerGraph' && txArgs.mode === 'review') {
          failReviewRead = false;
          throw new Error('SQLITE_BUSY_REVIEW_READ');
        }
        return undefined;
      },
    });
    const sharedDir = h.tempDir;
    disposers.push(async () => {
      fs.rmSync(sharedDir, { recursive: true, force: true });
    });
    seedTeam(h.rawDb, 'team-b2-1', 'lead-b2-1', [
      { workerId: 'w-b2-rep', sessionId: 'b2-rep', label: 'Reporter' },
      { workerId: 'w-b2-auth', sessionId: 'b2-auth', label: 'Author' },
    ]);
    await h.hub.setTeamLinks({
      teamId: 'team-b2-1',
      actor: 'lead',
      changes: [{ memberASessionId: 'b2-auth', memberBSessionId: 'b2-rep', action: 'connect' }],
    });
    const m1 = await h.hub.sendPeerMessage({
      senderSessionId: 'b2-auth',
      recipientSessionId: 'b2-rep',
      requestId: 'b2-m1',
      messageKind: 'notice',
      expectsReply: false,
      body: 'base-1',
    });
    if (!m1.ok) throw new Error('expected m1');
    while (h.busySessions.has('b2-rep')) await h.completeTurn('b2-rep', 'ack m1');
    const r1 = await h.hub.recordLeadReportAdoption({
      teamId: 'team-b2-1',
      reporterSessionId: 'b2-rep',
      leadSessionId: 'lead-b2-1',
      reportId: 'R-B2-1',
      adoptedMessageIds: [m1.message.id],
      summary: 'r1',
    });
    if (!r1.ok) throw new Error('expected r1');

    failFinalize = true;
    activeCtx = false;
    const c1 = await h.hub.sendPeerMessage({
      senderSessionId: 'b2-auth',
      recipientSessionId: 'b2-rep',
      requestId: 'b2-c1',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: m1.message.id,
      body: 'corr-1',
    });
    if (!c1.ok) throw new Error('expected c1');
    failFinalize = false;

    const statusOf = (db: Database.Database, reqId: string) =>
      (db.prepare(`SELECT delivery_status FROM orca_team_messages WHERE request_id = ?`).get(reqId) as { delivery_status: string }).delivery_status;
    expect(statusOf(h.rawDb, 'b2-c1')).toBe('pending');
    const writesBeforeReads = h.txLog.length;
    const noticesBeforeReads = (h.deliveredTurns.get('lead-b2-1') ?? []).length;

    const listRes = await h.hub.listTeamMessages({ teamId: 'team-b2-1', callerSessionId: 'lead-b2-1' });
    const detailRes = await h.hub.getTeamMessageDetail({ teamId: 'team-b2-1', messageId: c1.message.id, callerSessionId: 'lead-b2-1' });
    const reviewRes = await h.hub.listPendingReportReviews({ teamId: 'team-b2-1' });
    const queueRes = await h.hub.getPeerQueueStatus({ callerSessionId: 'lead-b2-1', targetSessionId: 'b2-rep' });
    expect(listRes.ok && detailRes.ok && reviewRes.ok && queueRes.ok).toBe(true);
    expect(statusOf(h.rawDb, 'b2-c1')).toBe('pending');
    expect((h.deliveredTurns.get('lead-b2-1') ?? []).length).toBe(noticesBeforeReads);
    const readActions = h.txLog.slice(writesBeforeReads);
    expect(readActions.includes('finalizeDelivery')).toBe(false);
    expect(readActions.includes('recordReviewNoticeReceipt')).toBe(false);
    await h.dispose(true);

    activeCtx = true;
    const hBg = createDesktopPr4Harness({
      dbPath: h.dbPath,
      pendingConfirmationRetryMs: 20,
      onWrapTx: (txArgs) => {
        if (failFinalize && txArgs.action === 'finalizeDelivery') {
          throw new Error('SQLITE_BUSY_BG');
        }
        if (failReviewRead && txArgs.action === 'listTeamPeerGraph' && txArgs.mode === 'review') {
          failReviewRead = false;
          throw new Error('SQLITE_BUSY_REVIEW');
        }
        return undefined;
      },
    });
    const coldRecovery = await hBg.hub.recoverPeerCollabOnStartup({ teamId: 'team-b2-1' });
    expect(statusOf(hBg.rawDb, 'b2-c1')).toBe('accepted');
    expect(coldRecovery.reviewNoticeReceipts.some((r) => r.correctionId === c1.message.id && r.lead.state === 'accepted' && r.reporter.state === 'accepted')).toBe(true);
    while (hBg.busySessions.has('lead-b2-1')) hBg.finishLeadTurn('lead-b2-1');
    while (hBg.busySessions.has('b2-rep')) await hBg.completeTurn('b2-rep', 'ack c1');

    failFinalize = true;
    const c2 = await hBg.hub.sendPeerMessage({
      senderSessionId: 'b2-auth',
      recipientSessionId: 'b2-rep',
      requestId: 'b2-c2',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: m1.message.id,
      body: 'corr-2-proactive',
    });
    if (!c2.ok) throw new Error('expected c2');
    expect(statusOf(hBg.rawDb, 'b2-c2')).toBe('pending');
    hBg.busySessions.delete('b2-rep');
    failFinalize = false;
    await settleUntil(
      () =>
        statusOf(hBg.rawDb, 'b2-c2') === 'accepted'
        && (hBg.deliveredTurns.get('lead-b2-1') ?? []).some((t) => t.clientId === `orca-peer-review:${r1.message.id}:${c2.message.id}:lead`)
        && (hBg.deliveredTurns.get('b2-rep') ?? []).some((t) => t.clientId === `orca-peer-review:${r1.message.id}:${c2.message.id}:reporter`),
      'proactive convergence without board reads',
    );
    while (hBg.busySessions.has('lead-b2-1')) hBg.finishLeadTurn('lead-b2-1');
    while (hBg.busySessions.has('b2-rep')) await hBg.completeTurn('b2-rep', 'ack c2');

    failReviewRead = true;
    const c3 = await hBg.hub.sendPeerMessage({
      senderSessionId: 'b2-auth',
      recipientSessionId: 'b2-rep',
      requestId: 'b2-c3',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: m1.message.id,
      body: 'corr-3-review-read-retry',
    });
    if (!c3.ok) throw new Error('expected c3');
    expect((hBg.deliveredTurns.get('lead-b2-1') ?? []).some((t) => t.clientId === `orca-peer-review:${r1.message.id}:${c3.message.id}:lead`)).toBe(false);
    hBg.busySessions.delete('b2-rep');
    await settleUntil(
      () =>
        (hBg.deliveredTurns.get('lead-b2-1') ?? []).some((t) => t.clientId === `orca-peer-review:${r1.message.id}:${c3.message.id}:lead`)
        && (hBg.deliveredTurns.get('b2-rep') ?? []).some((t) => t.clientId === `orca-peer-review:${r1.message.id}:${c3.message.id}:reporter`),
      'proactive review-read retry without restart',
    );

    const nowTs = Date.now();
    const unconfirmedId = `otm_prehandoff_${randomUUID().slice(0, 8)}`;
    hBg.rawDb.prepare(
      `INSERT INTO orca_team_messages
        (id, team_id, sender_session_id, recipient_session_id, channel_kind, message_kind, request_id, expects_reply, references_json, link_epoch, body, delivery_status, revision, created_at, updated_at)
       VALUES (?, 'team-b2-1', 'b2-auth', 'b2-rep', 'peer', 'correction', 'b2-prehandoff', 0, ?, 1, 'plain-preparing', 'pending', 1, ?, ?)`,
    ).run(unconfirmedId, JSON.stringify({ correctsMessageId: m1.message.id }), nowTs, nowTs);
    hBg.rawDb.prepare(
      `INSERT INTO messages (id, session_id, client_id, role, content, created_at, agent_meta)
       VALUES (?, 'b2-rep', ?, 'user', 'plain-preparing', ?, NULL)`,
    ).run(randomUUID(), unconfirmedId, nowTs);
    await hBg.dispose(true);

    const hContrast = createDesktopPr4Harness({ dbPath: h.dbPath, pendingConfirmationRetryMs: 20 });
    await hContrast.hub.recoverPeerCollabOnStartup({ teamId: 'team-b2-1' });
    expect(statusOf(hContrast.rawDb, 'b2-prehandoff')).toBe('pending');
    expect((hContrast.deliveredTurns.get('lead-b2-1') ?? []).some((t) => t.clientId.includes(unconfirmedId))).toBe(false);
    await hContrast.dispose(true);

    failFinalize = true;
    const hStop = createDesktopPr4Harness({
      pendingConfirmationRetryMs: 15,
      onWrapTx: (txArgs) => {
        if (failFinalize && txArgs.action === 'finalizeDelivery') {
          throw new Error('SQLITE_BUSY_STOP');
        }
        return undefined;
      },
    });
    disposers.push(() => hStop.dispose());
    seedTeam(hStop.rawDb, 'team-b2-stop', 'lead-b2-stop', [
      { workerId: 'ws-rep', sessionId: 'bs-rep', label: 'Reporter' },
      { workerId: 'ws-auth', sessionId: 'bs-auth', label: 'Author' },
    ]);
    await hStop.hub.setTeamLinks({
      teamId: 'team-b2-stop',
      actor: 'lead',
      changes: [{ memberASessionId: 'bs-auth', memberBSessionId: 'bs-rep', action: 'connect' }],
    });
    const sm1 = await hStop.hub.sendPeerMessage({
      senderSessionId: 'bs-auth',
      recipientSessionId: 'bs-rep',
      requestId: 'bs-m1',
      messageKind: 'notice',
      expectsReply: false,
      body: 'stop-base',
    });
    if (!sm1.ok) throw new Error('expected sm1');
    while (hStop.busySessions.has('bs-rep')) await hStop.completeTurn('bs-rep', 'ack sm1');
    await hStop.hub.recordLeadReportAdoption({
      teamId: 'team-b2-stop',
      reporterSessionId: 'bs-rep',
      leadSessionId: 'lead-b2-stop',
      reportId: 'R-STOP',
      adoptedMessageIds: [sm1.message.id],
      summary: 'r-stop',
    });
    await hStop.hub.sendPeerMessage({
      senderSessionId: 'bs-auth',
      recipientSessionId: 'bs-rep',
      requestId: 'bs-c1',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: sm1.message.id,
      body: 'stop-corr',
    });
    hStop.hub.dispose();
    failFinalize = false;
    const deadlineDispose = performance.now() + 80;
    while (performance.now() < deadlineDispose) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(statusOf(hStop.rawDb, 'bs-c1')).toBe('pending');
    expect((hStop.deliveredTurns.get('lead-b2-stop') ?? []).length).toBe(0);

    failFinalize = true;
    const hSwitch = createDesktopPr4Harness({
      pendingConfirmationRetryMs: 15,
      onWrapTx: (txArgs) => {
        if (failFinalize && txArgs.action === 'finalizeDelivery') {
          throw new Error('SQLITE_BUSY_SWITCH');
        }
        return undefined;
      },
    });
    disposers.push(() => hSwitch.dispose());
    seedTeam(hSwitch.rawDb, 'team-b2-sw', 'lead-b2-sw', [
      { workerId: 'wsw-rep', sessionId: 'bsw-rep', label: 'Reporter' },
      { workerId: 'wsw-auth', sessionId: 'bsw-auth', label: 'Author' },
    ]);
    await hSwitch.hub.setTeamLinks({
      teamId: 'team-b2-sw',
      actor: 'lead',
      changes: [{ memberASessionId: 'bsw-auth', memberBSessionId: 'bsw-rep', action: 'connect' }],
    });
    const swm1 = await hSwitch.hub.sendPeerMessage({
      senderSessionId: 'bsw-auth',
      recipientSessionId: 'bsw-rep',
      requestId: 'bsw-m1',
      messageKind: 'notice',
      expectsReply: false,
      body: 'sw-base',
    });
    if (!swm1.ok) throw new Error('expected swm1');
    while (hSwitch.busySessions.has('bsw-rep')) await hSwitch.completeTurn('bsw-rep', 'ack swm1');
    await hSwitch.hub.recordLeadReportAdoption({
      teamId: 'team-b2-sw',
      reporterSessionId: 'bsw-rep',
      leadSessionId: 'lead-b2-sw',
      reportId: 'R-SW',
      adoptedMessageIds: [swm1.message.id],
      summary: 'r-sw',
    });
    await hSwitch.hub.sendPeerMessage({
      senderSessionId: 'bsw-auth',
      recipientSessionId: 'bsw-rep',
      requestId: 'bsw-c1',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: swm1.message.id,
      body: 'sw-corr',
    });
    const accountBDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-b2-acctb-'));
    const accountB = createMigratedSqlite(path.join(accountBDir, 'acctb.sqlite'));
    disposers.push(async () => {
      clearCurrentDbClient(accountB.client);
      await accountB.client.dispose();
      fs.rmSync(accountBDir, { recursive: true, force: true });
    });
    setCurrentDbClient(accountB.client, 'desktop-account-b');
    failFinalize = false;
    const deadlineSwitch = performance.now() + 80;
    while (performance.now() < deadlineSwitch) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(statusOf(hSwitch.rawDb, 'bsw-c1')).toBe('pending');
    expect((hSwitch.deliveredTurns.get('lead-b2-sw') ?? []).length).toBe(0);
  });

  it('SB-4.09/4.10-C batch2: respects removed on remove/stop across reopen symmetrically, handles in-flight/failed cancellation persistence, keeps pause/clear-after-accepted contrasts, and isolates write-ahead receipt failures', async () => {
    const h = createDesktopPr4Harness({ pendingConfirmationRetryMs: 25 });
    const sharedDir = h.tempDir;
    disposers.push(async () => {
      fs.rmSync(sharedDir, { recursive: true, force: true });
    });
    seedTeam(h.rawDb, 'team-b2-2', 'lead-b2-2', [
      { workerId: 'w2-rep', sessionId: 'b22-rep', label: 'Reporter' },
      { workerId: 'w2-auth', sessionId: 'b22-auth', label: 'Author' },
    ]);
    await h.hub.setTeamLinks({
      teamId: 'team-b2-2',
      actor: 'lead',
      changes: [{ memberASessionId: 'b22-auth', memberBSessionId: 'b22-rep', action: 'connect' }],
    });
    const m1 = await h.hub.sendPeerMessage({
      senderSessionId: 'b22-auth',
      recipientSessionId: 'b22-rep',
      requestId: 'b22-m1',
      messageKind: 'notice',
      expectsReply: false,
      body: 'base-b22',
    });
    if (!m1.ok) throw new Error('expected m1');
    while (h.busySessions.has('b22-rep')) await h.completeTurn('b22-rep', 'ack b22-m1');
    const r1 = await h.hub.recordLeadReportAdoption({
      teamId: 'team-b2-2',
      reporterSessionId: 'b22-rep',
      leadSessionId: 'lead-b2-2',
      reportId: 'R-B22',
      adoptedMessageIds: [m1.message.id],
      summary: 'r-b22',
    });
    if (!r1.ok) throw new Error('expected r1');

    h.busySessions.add('lead-b2-2');
    const cLeadRem = await h.hub.sendPeerMessage({
      senderSessionId: 'b22-auth',
      recipientSessionId: 'b22-rep',
      requestId: 'b22-lead-rem',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: m1.message.id,
      body: 'lead-remove-corr',
    });
    if (!cLeadRem.ok) throw new Error('expected cLeadRem');
    while (h.busySessions.has('b22-rep')) await h.completeTurn('b22-rep', 'ack cLeadRem and reporter notice');
    const leadCid = `orca-peer-review:${r1.message.id}:${cLeadRem.message.id}:lead`;
    const beforeRemove = await h.hub.listPendingReportReviews({ teamId: 'team-b2-2' });
    expect(beforeRemove.reviews[0]?.receiptsByCorrectionId?.[cLeadRem.message.id]?.lead.state).toBe('queued');
    expect(beforeRemove.reviews[0]?.receiptsByCorrectionId?.[cLeadRem.message.id]?.reporter.state).toBe('accepted');

    h.coordinator.remove('lead-b2-2', leadCid);
    await awaitAgentInputQueueSnapshotPersistence('lead-b2-2');
    await settleUntil(
      () => (h.rawDb.prepare(`SELECT count(*) n FROM messages WHERE session_id = 'lead-b2-2' AND client_id = ? AND role = 'message_tombstone'`).get(leadCid) as { n: number }).n === 1,
      'lead tombstone persisted',
    );
    const liveFlush = await h.hub.flushPendingReviewNotices({ teamId: 'team-b2-2' });
    const liveLeadReceipt = liveFlush.receipts.find((r) => r.correctionId === cLeadRem.message.id);
    expect(liveLeadReceipt?.lead.state).toBe('rejected');
    expect(liveLeadReceipt?.lead.errorCode).toBe('DELIVERY_REMOVED');
    expect(liveLeadReceipt?.reporter.state).toBe('accepted');
    expect((h.deliveredTurns.get('lead-b2-2') ?? []).filter((t) => t.clientId === leadCid)).toHaveLength(0);

    const cLeadHeld = await h.hub.sendPeerMessage({
      senderSessionId: 'b22-auth',
      recipientSessionId: 'b22-rep',
      requestId: 'b22-lead-held',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: m1.message.id,
      body: 'lead-held-corr',
    });
    if (!cLeadHeld.ok) throw new Error('expected cLeadHeld');
    const heldLeadCid = `orca-peer-review:${r1.message.id}:${cLeadHeld.message.id}:lead`;
    h.coordinator.hold('lead-b2-2', heldLeadCid);
    await awaitAgentInputQueueSnapshotPersistence('lead-b2-2');
    const heldFlush = await h.hub.flushPendingReviewNotices({ teamId: 'team-b2-2' });
    const heldEntry = heldFlush.receipts.find((r) => r.correctionId === cLeadHeld.message.id);
    expect(heldEntry?.lead.state).toBe('queued');
    expect(heldEntry?.lead.held).toBe(true);
    await h.dispose(true);

    const hReopen = createDesktopPr4Harness({ dbPath: h.dbPath });
    const rec = await hReopen.hub.recoverPeerCollabOnStartup({ teamId: 'team-b2-2' });
    const recEntry = rec.reviewNoticeReceipts.find((r) => r.correctionId === cLeadRem.message.id);
    expect(recEntry?.lead.state).toBe('rejected');
    expect(recEntry?.lead.errorCode).toBe('DELIVERY_REMOVED');
    expect(recEntry?.reporter.state).toBe('accepted');
    expect((hReopen.deliveredTurns.get('lead-b2-2') ?? []).filter((t) => t.clientId === leadCid)).toHaveLength(0);
    const recHeld = rec.reviewNoticeReceipts.find((r) => r.correctionId === cLeadHeld.message.id);
    expect(recHeld?.lead.state).toBe('queued');
    expect(recHeld?.lead.held).toBe(true);
    const pendingAfterRemove = await hReopen.hub.listPendingReportReviews({ teamId: 'team-b2-2' });
    expect(pendingAfterRemove.reviews[0]?.pendingCorrections.some((c) => c.id === cLeadRem.message.id)).toBe(true);
    hReopen.coordinator.releaseHold('lead-b2-2', heldLeadCid);
    hReopen.coordinator.resumeRestoredQueueForStartup('lead-b2-2');
    await settleUntil(
      () => hReopen.coordinator.getQueueControlSnapshot('lead-b2-2').pendingQueue.length === 0,
      'lead-b2-2 held queue drained',
    );
    await awaitAgentInputQueueSnapshotPersistence('lead-b2-2');
    while (hReopen.busySessions.has('lead-b2-2')) hReopen.finishLeadTurn('lead-b2-2');

    hReopen.busySessions.add('b22-rep');
    const cRepStop = await hReopen.hub.sendPeerMessage({
      senderSessionId: 'b22-auth',
      recipientSessionId: 'b22-rep',
      requestId: 'b22-rep-stop',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: m1.message.id,
      body: 'rep-stop-corr',
    });
    if (!cRepStop.ok) throw new Error('expected cRepStop');
    const repStopCid = `orca-peer-review:${r1.message.id}:${cRepStop.message.id}:reporter`;
    await hReopen.coordinator.stop('b22-rep', { keepQueue: false }, undefined, async () => {
      hReopen.busySessions.delete('b22-rep');
    });
    await awaitAgentInputQueueSnapshotPersistence('b22-rep');
    await settleUntil(
      () => (hReopen.rawDb.prepare(`SELECT count(*) n FROM messages WHERE session_id = 'b22-rep' AND client_id = ? AND role = 'message_tombstone'`).get(repStopCid) as { n: number }).n === 1,
      'reporter stop tombstone persisted',
    );
    await hReopen.dispose(true);

    const hReopen2 = createDesktopPr4Harness({ dbPath: h.dbPath });
    const rec2 = await hReopen2.hub.recoverPeerCollabOnStartup({ teamId: 'team-b2-2' });
    const recRep = rec2.reviewNoticeReceipts.find((r) => r.correctionId === cRepStop.message.id);
    expect(recRep?.reporter.state).toBe('rejected');
    expect(recRep?.reporter.errorCode).toBe('DELIVERY_REMOVED');
    expect(recRep?.lead.state).toBe('accepted');
    expect((hReopen2.deliveredTurns.get('b22-rep') ?? []).filter((t) => t.clientId === repStopCid)).toHaveLength(0);

    const leadAcceptedCid = `orca-peer-review:${r1.message.id}:${cRepStop.message.id}:lead`;
    hReopen2.rawDb.prepare(`UPDATE sessions SET cleared_at = ? WHERE id = 'lead-b2-2'`).run(Date.now() + 5_000);
    expect(await hReopen2.coordinator.checkPeerDeliveryReceipt('lead-b2-2', leadAcceptedCid)).toBe('removed');
    const afterClear = await hReopen2.hub.recoverPeerCollabOnStartup({ teamId: 'team-b2-2' });
    expect(afterClear.reviewNoticeReceipts.find((r) => r.correctionId === cRepStop.message.id)?.lead.state).toBe('accepted');
    expect((hReopen2.deliveredTurns.get('lead-b2-2') ?? []).filter((t) => t.clientId === leadAcceptedCid)).toHaveLength(0);

    const syntheticCancelId = `orca-peer-review:inflight:${randomUUID().slice(0, 8)}`;
    const cancelPromise = saveCancelledInputDelivery('lead-b2-2', syntheticCancelId);
    const immediateReceipt = await readPersistedInputReceiptStates('lead-b2-2', [syntheticCancelId]);
    expect(immediateReceipt.get(syntheticCancelId)).toBe('removed');
    await cancelPromise;

    const failedCancelId = `orca-peer-review:failedcancel:${randomUUID().slice(0, 8)}`;
    await expect(saveCancelledInputDelivery('nonexistent-session-fk-fail', failedCancelId)).rejects.toThrow();
    const failedCancelReceipt = await readPersistedInputReceiptStates('nonexistent-session-fk-fail', [failedCancelId]);
    expect(failedCancelReceipt.get(failedCancelId)).toBe('removed');
    await hReopen2.dispose(true);

    let failMode: 'none' | 'pre-throw' | 'pre-ok-false' | 'post-throw' | 'post-ok-false' = 'none';
    let targetSide: 'lead' | 'reporter' = 'lead';
    let dispatchMode: 'normal' | 'unknown' | 'definite-reject' = 'normal';
    let leadNoticeCalls = 0;
    let reporterNoticeCalls = 0;
    const hWrite = createDesktopPr4Harness({
      pendingConfirmationRetryMs: 5_000,
      onDispatchHostNotice: (params) => {
        if (params.targetSessionId === 'lead-b2-w') leadNoticeCalls += 1;
        if (params.targetSessionId === 'b2w-rep') reporterNoticeCalls += 1;
        const isTarget =
          (targetSide === 'lead' && params.targetSessionId === 'lead-b2-w')
          || (targetSide === 'reporter' && params.targetSessionId === 'b2w-rep');
        if (isTarget && dispatchMode === 'unknown') {
          return {
            ok: false,
            clientId: params.clientId,
            dispatchOutcome: {
              kind: 'host-send',
              accepted: false,
              code: 'DELIVERY_UNKNOWN',
              message: 'timeout',
              source: 'test/b2',
              context: 'b2-write',
            },
          };
        }
        if (isTarget && dispatchMode === 'definite-reject') {
          return {
            ok: false,
            clientId: params.clientId,
            dispatchOutcome: {
              kind: 'host-send',
              accepted: false,
              code: 'SEND_FAILED',
              message: 'rejected',
              source: 'test/b2',
              context: 'b2-write',
            },
          };
        }
        return undefined;
      },
      onWrapTx: (txArgs) => {
        if (txArgs.action !== 'recordReviewNoticeReceipt' || txArgs.recipient !== targetSide) return undefined;
        const isPre = txArgs.state === 'unknown' && txArgs.errorCode === 'DISPATCH_IN_FLIGHT';
        if (isPre && failMode === 'pre-throw') throw new Error('PRE_WRITE_FAIL');
        if (isPre && failMode === 'pre-ok-false') return { ok: false, errorCode: 'PRE_STORE_BUSY', message: 'busy' };
        if (!isPre && failMode === 'post-throw') throw new Error('POST_WRITE_FAIL');
        if (!isPre && failMode === 'post-ok-false') return { ok: false, errorCode: 'POST_STORE_BUSY', message: 'busy' };
        return undefined;
      },
    });
    const writeDir = hWrite.tempDir;
    disposers.push(async () => {
      fs.rmSync(writeDir, { recursive: true, force: true });
    });
    seedTeam(hWrite.rawDb, 'team-b2-w', 'lead-b2-w', [
      { workerId: 'ww-rep', sessionId: 'b2w-rep', label: 'Reporter' },
      { workerId: 'ww-auth', sessionId: 'b2w-auth', label: 'Author' },
    ]);
    await hWrite.hub.setTeamLinks({
      teamId: 'team-b2-w',
      actor: 'lead',
      changes: [{ memberASessionId: 'b2w-auth', memberBSessionId: 'b2w-rep', action: 'connect' }],
    });
    const wm1 = await hWrite.hub.sendPeerMessage({
      senderSessionId: 'b2w-auth',
      recipientSessionId: 'b2w-rep',
      requestId: 'b2w-m1',
      messageKind: 'notice',
      expectsReply: false,
      body: 'w-base',
    });
    if (!wm1.ok) throw new Error('expected wm1');
    while (hWrite.busySessions.has('b2w-rep')) await hWrite.completeTurn('b2w-rep', 'ack wm1');
    const wr1 = await hWrite.hub.recordLeadReportAdoption({
      teamId: 'team-b2-w',
      reporterSessionId: 'b2w-rep',
      leadSessionId: 'lead-b2-w',
      reportId: 'R-W',
      adoptedMessageIds: [wm1.message.id],
      summary: 'r-w',
    });
    if (!wr1.ok) throw new Error('expected wr1');

    targetSide = 'lead';
    failMode = 'pre-ok-false';
    dispatchMode = 'normal';
    const leadCallsBeforePre = leadNoticeCalls;
    const wcPre = await hWrite.hub.sendPeerMessage({
      senderSessionId: 'b2w-auth',
      recipientSessionId: 'b2w-rep',
      requestId: 'b2w-pre',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: wm1.message.id,
      body: 'pre-write-fail',
    });
    if (!wcPre.ok) throw new Error('expected wcPre');
    expect(leadNoticeCalls).toBe(leadCallsBeforePre);
    failMode = 'none';
    hWrite.hub.dispose();
    await hWrite.dispose(true);

    const hWriteRec1 = createDesktopPr4Harness({ dbPath: hWrite.dbPath });
    const recPre = await hWriteRec1.hub.recoverPeerCollabOnStartup({ teamId: 'team-b2-w' });
    expect(recPre.reviewNoticeReceipts.find((r) => r.correctionId === wcPre.message.id)?.lead.state).toBe('accepted');
    await hWriteRec1.dispose(true);

    const hWrite2 = createDesktopPr4Harness({
      dbPath: hWrite.dbPath,
      pendingConfirmationRetryMs: 5_000,
      onDispatchHostNotice: (params) => {
        if (params.targetSessionId === 'lead-b2-w') leadNoticeCalls += 1;
        if (params.targetSessionId === 'b2w-rep') reporterNoticeCalls += 1;
        const isTarget =
          (targetSide === 'lead' && params.targetSessionId === 'lead-b2-w')
          || (targetSide === 'reporter' && params.targetSessionId === 'b2w-rep');
        if (isTarget && dispatchMode === 'unknown') {
          return {
            ok: false,
            clientId: params.clientId,
            dispatchOutcome: {
              kind: 'host-send',
              accepted: false,
              code: 'DELIVERY_UNKNOWN',
              message: 'timeout',
              source: 'test/b2',
              context: 'b2-write',
            },
          };
        }
        if (isTarget && dispatchMode === 'definite-reject') {
          return {
            ok: false,
            clientId: params.clientId,
            dispatchOutcome: {
              kind: 'host-send',
              accepted: false,
              code: 'SEND_FAILED',
              message: 'rejected',
              source: 'test/b2',
              context: 'b2-write',
            },
          };
        }
        return undefined;
      },
      onWrapTx: (txArgs) => {
        if (txArgs.action !== 'recordReviewNoticeReceipt' || txArgs.recipient !== targetSide) return undefined;
        const isPre = txArgs.state === 'unknown' && txArgs.errorCode === 'DISPATCH_IN_FLIGHT';
        if (!isPre && failMode === 'post-throw') throw new Error('POST_WRITE_FAIL');
        if (!isPre && failMode === 'post-ok-false') return { ok: false, errorCode: 'POST_STORE_BUSY', message: 'busy' };
        return undefined;
      },
    });

    targetSide = 'reporter';
    failMode = 'post-ok-false';
    dispatchMode = 'unknown';
    const repBeforePost = reporterNoticeCalls;
    const wcPostRep = await hWrite2.hub.sendPeerMessage({
      senderSessionId: 'b2w-auth',
      recipientSessionId: 'b2w-rep',
      requestId: 'b2w-post-rep',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: wm1.message.id,
      body: 'post-write-ok-false-reporter',
    });
    if (!wcPostRep.ok) throw new Error('expected wcPostRep');
    expect(reporterNoticeCalls - repBeforePost).toBe(1);
    while (hWrite2.busySessions.has('lead-b2-w')) hWrite2.finishLeadTurn('lead-b2-w');
    while (hWrite2.busySessions.has('b2w-rep')) await hWrite2.completeTurn('b2w-rep', 'ack post-rep');

    targetSide = 'lead';
    failMode = 'post-throw';
    dispatchMode = 'unknown';
    const leadBeforePost = leadNoticeCalls;
    const wcPostLead = await hWrite2.hub.sendPeerMessage({
      senderSessionId: 'b2w-auth',
      recipientSessionId: 'b2w-rep',
      requestId: 'b2w-post-lead',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: wm1.message.id,
      body: 'post-write-throw-lead',
    });
    if (!wcPostLead.ok) throw new Error('expected wcPostLead');
    expect(leadNoticeCalls - leadBeforePost).toBe(1);
    while (hWrite2.busySessions.has('lead-b2-w')) hWrite2.finishLeadTurn('lead-b2-w');
    while (hWrite2.busySessions.has('b2w-rep')) await hWrite2.completeTurn('b2w-rep', 'ack post-lead');

    targetSide = 'reporter';
    failMode = 'none';
    dispatchMode = 'unknown';
    const wcRealUnk = await hWrite2.hub.sendPeerMessage({
      senderSessionId: 'b2w-auth',
      recipientSessionId: 'b2w-rep',
      requestId: 'b2w-real-unk',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: wm1.message.id,
      body: 'real-unknown-protected',
    });
    if (!wcRealUnk.ok) throw new Error('expected wcRealUnk');
    while (hWrite2.busySessions.has('lead-b2-w')) hWrite2.finishLeadTurn('lead-b2-w');
    while (hWrite2.busySessions.has('b2w-rep')) await hWrite2.completeTurn('b2w-rep', 'ack real-unk');
    const overwriteAttempt = await hWrite2.store.recordReviewNoticeReceipt({
      teamId: 'team-b2-w',
      reportMessageId: wr1.message.id,
      correctionId: wcRealUnk.message.id,
      recipient: 'reporter',
      clientId: `orca-peer-review:${wr1.message.id}:${wcRealUnk.message.id}:reporter`,
      targetSessionId: 'b2w-rep',
      state: 'rejected',
      errorCode: 'SEND_FAILED',
      allowResolveInFlight: true,
    });
    expect(overwriteAttempt.ok && overwriteAttempt.updated === false).toBe(true);

    targetSide = 'lead';
    failMode = 'none';
    dispatchMode = 'definite-reject';
    const wcDefReject = await hWrite2.hub.sendPeerMessage({
      senderSessionId: 'b2w-auth',
      recipientSessionId: 'b2w-rep',
      requestId: 'b2w-def-reject',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: wm1.message.id,
      body: 'definite-reject-recoverable',
    });
    if (!wcDefReject.ok) throw new Error('expected wcDefReject');
    const defBeforeReopen = await hWrite2.hub.listPendingReportReviews({ teamId: 'team-b2-w' });
    expect(defBeforeReopen.reviews[0]?.receiptsByCorrectionId?.[wcDefReject.message.id]?.lead.state).toBe('rejected');
    expect(defBeforeReopen.reviews[0]?.receiptsByCorrectionId?.[wcDefReject.message.id]?.lead.errorCode).toBe('SEND_FAILED');
    hWrite2.hub.dispose();
    await hWrite2.dispose(true);

    let reopenRepCalls = 0;
    let reopenLeadPostCalls = 0;
    let reopenLeadDefCalls = 0;
    const hWriteRec2 = createDesktopPr4Harness({
      dbPath: hWrite.dbPath,
      onDispatchHostNotice: (params) => {
        if (params.clientId.includes(`:${wcPostRep.message.id}:reporter`)) reopenRepCalls += 1;
        if (params.clientId.includes(`:${wcPostLead.message.id}:lead`)) reopenLeadPostCalls += 1;
        if (params.clientId.includes(`:${wcDefReject.message.id}:lead`)) reopenLeadDefCalls += 1;
        return undefined;
      },
    });
    const rec2Out = await hWriteRec2.hub.recoverPeerCollabOnStartup({ teamId: 'team-b2-w' });
    expect(reopenRepCalls).toBe(0);
    expect(rec2Out.reviewNoticeReceipts.find((r) => r.correctionId === wcPostRep.message.id)?.reporter.state).toBe('unknown');
    expect(reopenLeadPostCalls).toBe(0);
    expect(rec2Out.reviewNoticeReceipts.find((r) => r.correctionId === wcPostLead.message.id)?.lead.state).toBe('unknown');
    expect(reopenLeadDefCalls).toBe(1);
    expect(rec2Out.reviewNoticeReceipts.find((r) => r.correctionId === wcDefReject.message.id)?.lead.state).toBe('accepted');
    await hWriteRec2.dispose(true);
  });

  it('SB-4.09 P1 Desktop: protects clear and rewind after real handoff and fails closed on DB read errors across restart', async () => {
    let blockLeadReceiptConfirm = false;
    let failHasConfirmedHandoff = false;
    const hP1 = createDesktopPr4Harness({
      pendingConfirmationRetryMs: 60_000,
      onWrapTx: (txArgs) => {
        if (
          txArgs.action === 'recordReviewNoticeReceipt'
          && txArgs.recipient === 'lead'
          && txArgs.state === 'accepted'
          && blockLeadReceiptConfirm
        ) {
          return { ok: false, errorCode: 'BUSY', message: 'simulated receipt write failure' };
        }
        if (txArgs.action === 'hasConfirmedUserHandoff' && failHasConfirmedHandoff) {
          throw new Error('simulated sqlite busy on handoff read');
        }
        return undefined;
      },
    });
    seedTeam(hP1.rawDb, 'team-p1d', 'lead-p1d', [
      { workerId: 'w-rep', sessionId: 'p1d-rep', label: 'Reporter' },
      { workerId: 'w-auth', sessionId: 'p1d-auth', label: 'Author' },
    ]);
    await hP1.hub.setTeamLinks({
      teamId: 'team-p1d',
      actor: 'lead',
      changes: [{ memberASessionId: 'p1d-auth', memberBSessionId: 'p1d-rep', action: 'connect' }],
    });
    const baseP1 = await hP1.hub.sendPeerMessage({
      senderSessionId: 'p1d-auth',
      recipientSessionId: 'p1d-rep',
      requestId: 'p1d-m1',
      messageKind: 'notice',
      expectsReply: false,
      body: 'base-p1',
    });
    if (!baseP1.ok) throw new Error('expected baseP1 ok');
    await hP1.completeTurn('p1d-rep', 'ack base-p1');
    const repP1 = await hP1.hub.recordLeadReportAdoption({
      teamId: 'team-p1d',
      reporterSessionId: 'p1d-rep',
      leadSessionId: 'lead-p1d',
      reportId: 'R-P1D',
      adoptedMessageIds: [baseP1.message.id],
      summary: 'r-p1d',
    });
    if (!repP1.ok) throw new Error('expected repP1 ok');

    hP1.busySessions.add('lead-p1d');
    const corrClear = await hP1.hub.sendPeerMessage({
      senderSessionId: 'p1d-auth',
      recipientSessionId: 'p1d-rep',
      requestId: 'p1d-c-clear',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: baseP1.message.id,
      body: 'corr-clear-after-handoff',
    });
    if (!corrClear.ok) throw new Error('expected corrClear ok');
    await hP1.completeTurn('p1d-rep', 'ack corr-clear');
    const leadClearCid = `orca-peer-review:${repP1.message.id}:${corrClear.message.id}:lead`;
    const beforeDequeue = await hP1.hub.listPendingReportReviews({ teamId: 'team-p1d', reportId: 'R-P1D' });
    expect(beforeDequeue.reviews[0]?.receiptsByCorrectionId?.[corrClear.message.id]?.lead.state).toBe('queued');

    blockLeadReceiptConfirm = true;
    hP1.finishLeadTurn('lead-p1d');
    await settleUntil(
      () => (hP1.deliveredTurns.get('lead-p1d') ?? []).some((t) => t.clientId === leadClearCid),
      'Lead dequeued review notice',
    );
    await settleUntil(() => {
      const row = hP1.rawDb
        .prepare(`SELECT json_extract(agent_meta, '$.peerHandoffConfirmed') AS confirmed FROM messages WHERE session_id = ? AND client_id = ?`)
        .get('lead-p1d', leadClearCid) as { confirmed?: number } | undefined;
      return row?.confirmed === 1;
    }, 'peerHandoffConfirmed stamped on review notice');
    hP1.finishLeadTurn('lead-p1d');
    blockLeadReceiptConfirm = false;

    const storedBeforeClear = JSON.parse(
      (hP1.rawDb.prepare(`SELECT references_json FROM orca_team_messages WHERE id = ?`).get(repP1.message.id) as { references_json: string }).references_json,
    ).reviewNotices[corrClear.message.id].lead;
    expect(storedBeforeClear.state).toBe('queued');

    hP1.rawDb.prepare(`UPDATE sessions SET cleared_at = ? WHERE id = ?`).run(Date.now() + 10_000, 'lead-p1d');
    const afterClearRead = await hP1.hub.listPendingReportReviews({ teamId: 'team-p1d', reportId: 'R-P1D' });
    expect(afterClearRead.reviews[0]?.receiptsByCorrectionId?.[corrClear.message.id]?.lead.state).toBe('accepted');

    hP1.rawDb
      .prepare(`UPDATE messages SET rewind_at = ? WHERE session_id = ? AND client_id = ?`)
      .run(Date.now() + 20_000, 'lead-p1d', leadClearCid);

    hP1.busySessions.add('lead-p1d');
    const corrPrep = await hP1.hub.sendPeerMessage({
      senderSessionId: 'p1d-auth',
      recipientSessionId: 'p1d-rep',
      requestId: 'p1d-c-prep',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: baseP1.message.id,
      body: 'corr-preparing-not-accepted',
    });
    if (!corrPrep.ok) throw new Error('expected corrPrep ok');
    await hP1.completeTurn('p1d-rep', 'ack corr-prep');
    const leadPrepCid = `orca-peer-review:${repP1.message.id}:${corrPrep.message.id}:lead`;
    hP1.coordinator.remove('lead-p1d', leadPrepCid);
    await awaitAgentInputQueueSnapshotPersistence('lead-p1d');
    hP1.rawDb.prepare(`DELETE FROM messages WHERE session_id = 'lead-p1d' AND client_id = ?`).run(leadPrepCid);
    hP1.rawDb
      .prepare(
        `INSERT INTO messages (id, session_id, role, content, client_id, agent_meta, created_at, rewind_at)
         VALUES (?, 'lead-p1d', 'user', 'preparing only', ?, NULL, ?, ?)`,
      )
      .run('msg-prep-only-p1d', leadPrepCid, Date.now(), Date.now());

    const corrCancel = await hP1.hub.sendPeerMessage({
      senderSessionId: 'p1d-auth',
      recipientSessionId: 'p1d-rep',
      requestId: 'p1d-c-cancel',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: baseP1.message.id,
      body: 'corr-cancelled-in-queue',
    });
    if (!corrCancel.ok) throw new Error('expected corrCancel ok');
    await hP1.completeTurn('p1d-rep', 'ack corr-cancel');
    const leadCancelCid = `orca-peer-review:${repP1.message.id}:${corrCancel.message.id}:lead`;
    hP1.coordinator.remove('lead-p1d', leadCancelCid);
    await awaitAgentInputQueueSnapshotPersistence('lead-p1d');

    failHasConfirmedHandoff = true;
    const errRead = await hP1.hub.listPendingReportReviews({ teamId: 'team-p1d', reportId: 'R-P1D' });
    expect(errRead.reviews[0]?.receiptsByCorrectionId?.[corrCancel.message.id]?.lead.state).toBe('unknown');
    expect(errRead.reviews[0]?.receiptsByCorrectionId?.[corrCancel.message.id]?.lead.errorCode).toBe('RECEIPT_UNAVAILABLE');
    const errFlush = await hP1.hub.flushPendingReviewNotices({ teamId: 'team-p1d' });
    const errFlushCancel = errFlush.receipts.find((r) => r.correctionId === corrCancel.message.id);
    expect(errFlushCancel?.lead.errorCode).toBe('RECEIPT_UNAVAILABLE');
    const storedAfterErr = JSON.parse(
      (hP1.rawDb.prepare(`SELECT references_json FROM orca_team_messages WHERE id = ?`).get(repP1.message.id) as { references_json: string }).references_json,
    ).reviewNotices[corrCancel.message.id].lead;
    expect(storedAfterErr.state).toBe('queued');
    failHasConfirmedHandoff = false;

    hP1.hub.dispose();
    await hP1.dispose(true);

    const hP1Reopen = createDesktopPr4Harness({ dbPath: hP1.dbPath });
    const recP1 = await hP1Reopen.hub.recoverPeerCollabOnStartup({ teamId: 'team-p1d' });
    expect(recP1.reviewNoticeReceipts.find((r) => r.correctionId === corrClear.message.id)?.lead.state).toBe('accepted');
    expect(recP1.reviewNoticeReceipts.find((r) => r.correctionId === corrPrep.message.id)?.lead.state).toBe('rejected');
    expect(recP1.reviewNoticeReceipts.find((r) => r.correctionId === corrPrep.message.id)?.lead.errorCode).toBe('DELIVERY_REMOVED');
    expect(recP1.reviewNoticeReceipts.find((r) => r.correctionId === corrCancel.message.id)?.lead.state).toBe('rejected');
    expect(recP1.reviewNoticeReceipts.find((r) => r.correctionId === corrCancel.message.id)?.lead.errorCode).toBe('DELIVERY_REMOVED');
    expect((hP1Reopen.deliveredTurns.get('lead-p1d') ?? []).filter((t) => t.clientId === leadClearCid)).toHaveLength(0);
    expect((hP1Reopen.deliveredTurns.get('lead-p1d') ?? []).filter((t) => t.clientId === leadPrepCid)).toHaveLength(0);
    expect((hP1Reopen.deliveredTurns.get('lead-p1d') ?? []).filter((t) => t.clientId === leadCancelCid)).toHaveLength(0);
    await hP1Reopen.dispose(false);
    fs.rmSync(hP1.tempDir, { recursive: true, force: true });
  });

  it('SB-4.09 P2 Desktop: recovers queued-then-dequeued confirmations across restart', async () => {
    let failFinalizeOnce = false;
    const hP2 = createDesktopPr4Harness({
      pendingConfirmationRetryMs: 60_000,
      onWrapTx: (txArgs) => {
        if (txArgs.action === 'finalizeDelivery' && txArgs.nextStatus === 'accepted' && failFinalizeOnce) {
          failFinalizeOnce = false;
          throw new Error('simulated finalize accepted failure');
        }
        return undefined;
      },
    });
    seedTeam(hP2.rawDb, 'team-p2d', 'lead-p2d', [
      { workerId: 'w-a', sessionId: 'p2d-a', label: 'A' },
      { workerId: 'w-b', sessionId: 'p2d-b', label: 'B' },
      { workerId: 'w-c', sessionId: 'p2d-c', label: 'C' },
    ]);
    await hP2.hub.setTeamLinks({
      teamId: 'team-p2d',
      actor: 'lead',
      changes: [
        { memberASessionId: 'p2d-a', memberBSessionId: 'p2d-b', action: 'connect' },
        { memberASessionId: 'p2d-a', memberBSessionId: 'p2d-c', action: 'connect' },
      ],
    });
    hP2.busySessions.add('p2d-b');
    hP2.busySessions.add('p2d-c');
    const qDeq = await hP2.hub.sendPeerMessage({
      senderSessionId: 'p2d-a',
      recipientSessionId: 'p2d-b',
      requestId: 'p2d-q-deq',
      messageKind: 'request',
      expectsReply: true,
      body: 'queued-then-dequeued-confirm-fail',
    });
    if (!qDeq.ok) throw new Error('expected qDeq ok');
    const qHeld = await hP2.hub.sendPeerMessage({
      senderSessionId: 'p2d-a',
      recipientSessionId: 'p2d-c',
      requestId: 'p2d-q-held',
      messageKind: 'notice',
      expectsReply: false,
      body: 'held-must-not-promote',
    });
    if (!qHeld.ok) throw new Error('expected qHeld ok');
    hP2.coordinator.hold('p2d-c', qHeld.message.id);
    await awaitAgentInputQueueSnapshotPersistence('p2d-c');
    failFinalizeOnce = true;
    hP2.busySessions.delete('p2d-b');
    hP2.coordinator.onTurnEvent('p2d-b', 'done');
    hP2.coordinator.onExternalTurnSettled('p2d-b');
    await settleUntil(
      () => (hP2.deliveredTurns.get('p2d-b') ?? []).some((t) => t.clientId === qDeq.message.id),
      'p2d-b dequeued qDeq',
    );
    await settleUntil(() => {
      const row = hP2.rawDb
        .prepare(`SELECT json_extract(agent_meta, '$.peerHandoffConfirmed') AS confirmed FROM messages WHERE session_id = ? AND client_id = ?`)
        .get('p2d-b', qDeq.message.id) as { confirmed?: number } | undefined;
      return row?.confirmed === 1;
    }, 'peerHandoffConfirmed stamped on qDeq');
    await awaitAgentInputQueueSnapshotPersistence('p2d-b');
    const qPrepOnly = await hP2.store.reservePeerMessage({
      teamId: 'team-p2d',
      senderSessionId: 'p2d-a',
      recipientSessionId: 'p2d-b',
      requestId: 'p2d-prep-only',
      messageKind: 'notice',
      expectsReply: false,
      body: 'plain-prep-only',
      deliveryMode: 'queue',
    });
    if (!qPrepOnly.ok || !qPrepOnly.message) throw new Error('expected qPrepOnly');
    hP2.rawDb
      .prepare(`INSERT INTO messages (id, session_id, role, content, client_id, agent_meta, created_at) VALUES (?, 'p2d-b', 'user', 'plain', ?, NULL, ?)`)
      .run('p2d-prep-row', qPrepOnly.message.id, Date.now());
    expect(
      (hP2.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(qDeq.message.id) as { delivery_status: string }).delivery_status,
    ).toBe('queued');
    hP2.hub.dispose();
    await hP2.dispose(true);

    const hP2Reopen = createDesktopPr4Harness({ dbPath: hP2.dbPath });
    const recP2 = await hP2Reopen.hub.recoverPeerCollabOnStartup({ teamId: 'team-p2d' });
    expect(
      (hP2Reopen.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(qDeq.message.id) as { delivery_status: string }).delivery_status,
    ).toBe('accepted');
    expect(recP2.notifiedWaitKeys).toContain(qDeq.message.id);
    expect(
      (hP2Reopen.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(qHeld.message.id) as { delivery_status: string }).delivery_status,
    ).toBe('queued');
    expect(
      (hP2Reopen.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(qPrepOnly.message.id) as { delivery_status: string }).delivery_status,
    ).toBe('pending');
    await hP2Reopen.dispose(false);
    fs.rmSync(hP2.tempDir, { recursive: true, force: true });
  });

  it('SB-4.10 P3 Desktop: isolates background retries per team', async () => {
    let rejectTeamALeadCalls = 0;
    let failTeamBFinalizeOnce = false;
    const hP3 = createDesktopPr4Harness({
      pendingConfirmationRetryMs: 12,
      onWrapTx: (txArgs) => {
        if (txArgs.action === 'finalizeDelivery' && txArgs.nextStatus === 'accepted' && failTeamBFinalizeOnce) {
          failTeamBFinalizeOnce = false;
          throw new Error('simulated transient team B finalize failure');
        }
        return undefined;
      },
      onDispatchHostNotice: (params) => {
        if (params.targetSessionId === 'lead-p3a') {
          rejectTeamALeadCalls += 1;
          return {
            ok: false,
            clientId: params.clientId,
            dispatchOutcome: {
              kind: 'host-send',
              accepted: false,
              code: 'SESSION_NOT_FOUND',
              message: 'team A lead permanently unavailable',
              source: 'test',
              context: 'test',
            },
          };
        }
        return undefined;
      },
    });
    seedTeam(hP3.rawDb, 'team-p3a', 'lead-p3a', [
      { workerId: 'wa-1', sessionId: 'p3a-rep', label: 'A-Rep' },
      { workerId: 'wa-2', sessionId: 'p3a-auth', label: 'A-Auth' },
    ]);
    seedTeam(hP3.rawDb, 'team-p3b', 'lead-p3b', [
      { workerId: 'wb-1', sessionId: 'p3b-rep', label: 'B-Rep' },
      { workerId: 'wb-2', sessionId: 'p3b-auth', label: 'B-Auth' },
    ]);
    await hP3.hub.setTeamLinks({
      teamId: 'team-p3a',
      actor: 'lead',
      changes: [{ memberASessionId: 'p3a-auth', memberBSessionId: 'p3a-rep', action: 'connect' }],
    });
    await hP3.hub.setTeamLinks({
      teamId: 'team-p3b',
      actor: 'lead',
      changes: [{ memberASessionId: 'p3b-auth', memberBSessionId: 'p3b-rep', action: 'connect' }],
    });
    const mA = await hP3.hub.sendPeerMessage({
      senderSessionId: 'p3a-auth',
      recipientSessionId: 'p3a-rep',
      requestId: 'p3a-m1',
      messageKind: 'notice',
      expectsReply: false,
      body: 'a1',
    });
    if (!mA.ok) throw new Error('expected mA');
    await hP3.completeTurn('p3a-rep', 'ack a1');
    await hP3.hub.recordLeadReportAdoption({
      teamId: 'team-p3a',
      reporterSessionId: 'p3a-rep',
      leadSessionId: 'lead-p3a',
      reportId: 'R-P3A',
      adoptedMessageIds: [mA.message.id],
      summary: 'a',
    });
    await hP3.hub.sendPeerMessage({
      senderSessionId: 'p3a-auth',
      recipientSessionId: 'p3a-rep',
      requestId: 'p3a-c1',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: mA.message.id,
      body: 'ac1',
    });
    await settleUntil(() => rejectTeamALeadCalls >= 6, 'team A exhausted its 5 background retries');
    expect(rejectTeamALeadCalls).toBe(6);

    const mB = await hP3.hub.sendPeerMessage({
      senderSessionId: 'p3b-auth',
      recipientSessionId: 'p3b-rep',
      requestId: 'p3b-m1',
      messageKind: 'notice',
      expectsReply: false,
      body: 'b1',
    });
    if (!mB.ok) throw new Error('expected mB');
    await hP3.completeTurn('p3b-rep', 'ack b1');
    const repB = await hP3.hub.recordLeadReportAdoption({
      teamId: 'team-p3b',
      reporterSessionId: 'p3b-rep',
      leadSessionId: 'lead-p3b',
      reportId: 'R-P3B',
      adoptedMessageIds: [mB.message.id],
      summary: 'b',
    });
    if (!repB.ok) throw new Error('expected repB');
    failTeamBFinalizeOnce = true;
    const corrB = await hP3.hub.sendPeerMessage({
      senderSessionId: 'p3b-auth',
      recipientSessionId: 'p3b-rep',
      requestId: 'p3b-c1',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: mB.message.id,
      body: 'bc1',
    });
    if (!corrB.ok) throw new Error('expected corrB');
    const leadBCid = `orca-peer-review:${repB.message.id}:${corrB.message.id}:lead`;
    await settleUntil(
      () => (hP3.deliveredTurns.get('lead-p3b') ?? []).some((t) => t.clientId === leadBCid),
      'team B converged independently despite team A exhaustion',
    );
    expect(
      (hP3.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(corrB.message.id) as { delivery_status: string }).delivery_status,
    ).toBe('accepted');
    expect(rejectTeamALeadCalls).toBe(6);
    await hP3.dispose(false);
  });

  it('SB-4.09 P4 Desktop: keeps cold-start reads pure', async () => {
    const hP4 = createDesktopPr4Harness();
    seedTeam(hP4.rawDb, 'team-p4d', 'lead-p4d', [
      { workerId: 'w1', sessionId: 'p4d-rep', label: 'Rep' },
      { workerId: 'w2', sessionId: 'p4d-auth', label: 'Auth' },
      { workerId: 'w3', sessionId: 'p4d-w2', label: 'W2' },
    ]);
    await hP4.hub.setTeamLinks({
      teamId: 'team-p4d',
      actor: 'lead',
      changes: [
        { memberASessionId: 'p4d-auth', memberBSessionId: 'p4d-rep', action: 'connect' },
        { memberASessionId: 'p4d-w2', memberBSessionId: 'p4d-rep', action: 'connect' },
      ],
    });
    const p4Base = await hP4.hub.sendPeerMessage({
      senderSessionId: 'p4d-auth',
      recipientSessionId: 'p4d-rep',
      requestId: 'p4d-m1',
      messageKind: 'notice',
      expectsReply: false,
      body: 'p4-base',
    });
    if (!p4Base.ok) throw new Error('expected p4Base');
    await hP4.completeTurn('p4d-rep', 'ack p4-base');
    await hP4.hub.recordLeadReportAdoption({
      teamId: 'team-p4d',
      reporterSessionId: 'p4d-rep',
      leadSessionId: 'lead-p4d',
      reportId: 'R-P4D',
      adoptedMessageIds: [p4Base.message.id],
      summary: 'r-p4d',
    });
    hP4.busySessions.add('lead-p4d');
    hP4.busySessions.add('p4d-rep');
    const p4Corr = await hP4.hub.sendPeerMessage({
      senderSessionId: 'p4d-auth',
      recipientSessionId: 'p4d-rep',
      requestId: 'p4d-c1',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: p4Base.message.id,
      body: 'p4-corr',
    });
    if (!p4Corr.ok) throw new Error('expected p4Corr');
    const p4Void = await hP4.hub.sendPeerMessage({
      senderSessionId: 'p4d-w2',
      recipientSessionId: 'p4d-rep',
      requestId: 'p4d-z1',
      messageKind: 'notice',
      expectsReply: false,
      body: 'p4-void',
    });
    if (!p4Void.ok) throw new Error('expected p4Void');
    await awaitAgentInputQueueSnapshotPersistence('lead-p4d');
    await awaitAgentInputQueueSnapshotPersistence('p4d-rep');
    await hP4.store.setLinksBatch({
      teamId: 'team-p4d',
      actor: 'lead',
      changes: [{ memberASessionId: 'p4d-w2', memberBSessionId: 'p4d-rep', action: 'disconnect' }],
      confirmedQueuedMessageIds: [p4Void.message.id],
      now: Date.now(),
    });
    hP4.hub.dispose();
    await hP4.dispose(true);

    const hP4Cold = createDesktopPr4Harness({ dbPath: hP4.dbPath });
    hP4Cold.busySessions.add('lead-p4d');
    hP4Cold.busySessions.add('p4d-rep');
    const snapshotRows = () =>
      JSON.stringify(
        hP4Cold.rawDb
          .prepare(`SELECT id, delivery_status, void_notified_at, updated_at FROM orca_team_messages ORDER BY id`)
          .all(),
      );
    const rowsBefore = snapshotRows();
    const coldReviews = await hP4Cold.hub.listPendingReportReviews({ teamId: 'team-p4d' });
    const coldQueue = await hP4Cold.hub.getPeerQueueStatus({ callerSessionId: 'p4d-auth', targetSessionId: 'p4d-rep' });
    const coldList = await hP4Cold.hub.listTeamMessages({ teamId: 'team-p4d', callerSessionId: 'lead-p4d' });
    const coldDetail = await hP4Cold.hub.getTeamMessageDetail({
      teamId: 'team-p4d',
      callerSessionId: 'lead-p4d',
      messageId: p4Corr.message.id,
    });
    expect(coldReviews.reviews[0]?.receiptsByCorrectionId?.[p4Corr.message.id]?.lead.errorCode).toBe('QUEUE_NOT_RESTORED');
    expect(coldQueue.ok).toBe(false);
    if (!coldQueue.ok) expect(coldQueue.errorCode).toBe('QUEUE_NOT_RESTORED');
    expect(coldList.ok).toBe(true);
    expect(coldDetail.ok).toBe(true);
    expect(snapshotRows()).toBe(rowsBefore);
    expect((hP4Cold.deliveredTurns.get('p4d-w2') ?? []).length).toBe(0);

    await hP4Cold.hub.recoverPeerCollabOnStartup({ teamId: 'team-p4d' });
    const postReviews = await hP4Cold.hub.listPendingReportReviews({ teamId: 'team-p4d' });
    const postQueue = await hP4Cold.hub.getPeerQueueStatus({ callerSessionId: 'p4d-auth', targetSessionId: 'p4d-rep' });
    expect(postReviews.reviews[0]?.receiptsByCorrectionId?.[p4Corr.message.id]?.lead.state).toBe('queued');
    expect(postQueue.ok).toBe(true);
    await hP4Cold.dispose(false);
    fs.rmSync(hP4.tempDir, { recursive: true, force: true });
  });

  it('SB-4.06 Point 3 Desktop: removes a queued correction whose queued write-back failed', async () => {
    let failQueuedFinalizeOnce = false;
    let failPoint3Accepted = false;
    const hPt3 = createDesktopPr4Harness({
      pendingConfirmationRetryMs: 60_000,
      onWrapTx: (txArgs) => {
        if (txArgs.action === 'finalizeDelivery' && txArgs.nextStatus === 'accepted' && failPoint3Accepted) {
          failPoint3Accepted = false;
          throw new Error('simulated point3 finalize accepted failure');
        }
        if (txArgs.action === 'finalizeDelivery' && txArgs.nextStatus === 'queued' && failQueuedFinalizeOnce) {
          failQueuedFinalizeOnce = false;
          throw new Error('simulated point3 finalize queued failure');
        }
        return undefined;
      },
    });
    seedTeam(hPt3.rawDb, 'team-pt3d', 'lead-pt3d', [
      { workerId: 'w-rep', sessionId: 'pt3d-rep', label: 'Rep' },
      { workerId: 'w-auth', sessionId: 'pt3d-auth', label: 'Auth' },
    ]);
    await hPt3.hub.setTeamLinks({
      teamId: 'team-pt3d',
      actor: 'lead',
      changes: [{ memberASessionId: 'pt3d-auth', memberBSessionId: 'pt3d-rep', action: 'connect' }],
    });
    const pt3Base = await hPt3.hub.sendPeerMessage({
      senderSessionId: 'pt3d-auth',
      recipientSessionId: 'pt3d-rep',
      requestId: 'pt3d-base',
      messageKind: 'notice',
      expectsReply: false,
      body: 'pt3-base',
    });
    if (!pt3Base.ok) throw new Error('expected pt3Base');
    await hPt3.completeTurn('pt3d-rep', 'ack pt3-base');
    const pt3Rep = await hPt3.hub.recordLeadReportAdoption({
      teamId: 'team-pt3d',
      reporterSessionId: 'pt3d-rep',
      leadSessionId: 'lead-pt3d',
      reportId: 'R-PT3D',
      adoptedMessageIds: [pt3Base.message.id],
      summary: 'r-pt3d',
    });
    if (!pt3Rep.ok) throw new Error('expected pt3Rep');

    hPt3.busySessions.add('pt3d-rep');
    failQueuedFinalizeOnce = true;
    await expect(
      hPt3.hub.sendPeerMessage({
        senderSessionId: 'pt3d-auth',
        recipientSessionId: 'pt3d-rep',
        requestId: 'pt3d-corr-queued',
        messageKind: 'correction',
        expectsReply: false,
        correctsMessageId: pt3Base.message.id,
        body: 'pt3-corr-pending-queued',
      }),
    ).rejects.toThrow('simulated point3 finalize queued failure');
    await awaitAgentInputQueueSnapshotPersistence('pt3d-rep');
    hPt3.busySessions.delete('pt3d-rep');
    const pt3QueuedId = (hPt3.rawDb.prepare(`SELECT id FROM orca_team_messages WHERE request_id = ?`).get('pt3d-corr-queued') as { id: string }).id;
    expect(hPt3.coordinator.hasPendingQueueItem('pt3d-rep', pt3QueuedId)).toBe(true);
    hPt3.coordinator.remove('pt3d-rep', pt3QueuedId);
    expect(hPt3.coordinator.hasPendingQueueItem('pt3d-rep', pt3QueuedId)).toBe(false);
    await settleUntil(
      () =>
        (hPt3.rawDb.prepare(`SELECT role FROM messages WHERE session_id = 'pt3d-rep' AND client_id = ?`).get(pt3QueuedId) as { role: string } | undefined)?.role
        === 'message_tombstone',
      'removed correction sealed',
    );
    await hPt3.dispose(true);
    fs.rmSync(hPt3.tempDir, { recursive: true, force: true });
  });

  it('SB-4.06 Point 3 Desktop: reconciles confirmed normal turns and accepted corrections before startup recovery', async () => {
    let failPoint3Accepted = false;
    const hPt3Acc = createDesktopPr4Harness({
      pendingConfirmationRetryMs: 60_000,
      onWrapTx: (txArgs) => {
        if (txArgs.action === 'finalizeDelivery' && txArgs.nextStatus === 'accepted' && failPoint3Accepted) {
          failPoint3Accepted = false;
          throw new Error('simulated point3 finalize accepted failure');
        }
        return undefined;
      },
    });
    seedTeam(hPt3Acc.rawDb, 'team-pt3a', 'lead-pt3a', [
      { workerId: 'w-rep', sessionId: 'pt3a-rep', label: 'Rep' },
      { workerId: 'w-auth', sessionId: 'pt3a-auth', label: 'Auth' },
    ]);
    await hPt3Acc.hub.setTeamLinks({
      teamId: 'team-pt3a',
      actor: 'lead',
      changes: [{ memberASessionId: 'pt3a-auth', memberBSessionId: 'pt3a-rep', action: 'connect' }],
    });
    const pt3aBase = await hPt3Acc.hub.sendPeerMessage({
      senderSessionId: 'pt3a-auth',
      recipientSessionId: 'pt3a-rep',
      requestId: 'pt3a-base',
      messageKind: 'notice',
      expectsReply: false,
      body: 'pt3a-base',
    });
    if (!pt3aBase.ok) throw new Error('expected pt3aBase');
    await hPt3Acc.completeTurn('pt3a-rep', 'ack pt3a-base');
    const pt3aRep = await hPt3Acc.hub.recordLeadReportAdoption({
      teamId: 'team-pt3a',
      reporterSessionId: 'pt3a-rep',
      leadSessionId: 'lead-pt3a',
      reportId: 'R-PT3A',
      adoptedMessageIds: [pt3aBase.message.id],
      summary: 'r-pt3a',
    });
    if (!pt3aRep.ok) throw new Error('expected pt3aRep');

    const pt3Plain = await hPt3Acc.store.reservePeerMessage({
      teamId: 'team-pt3a',
      senderSessionId: 'pt3a-auth',
      recipientSessionId: 'pt3a-rep',
      requestId: 'pt3a-plain-prep',
      messageKind: 'notice',
      expectsReply: false,
      body: 'pt3a-plain-prep',
      deliveryMode: 'queue',
    });
    if (!pt3Plain.ok || !pt3Plain.message) throw new Error('expected pt3Plain');
    hPt3Acc.rawDb
      .prepare(`INSERT INTO messages (id, session_id, role, content, client_id, agent_meta, created_at) VALUES (?, 'pt3a-rep', 'user', 'plain', ?, NULL, ?)`)
      .run('pt3a-plain-row', pt3Plain.message.id, Date.now());

    failPoint3Accepted = true;
    const pt3CorrAccepted = await hPt3Acc.hub.sendPeerMessage({
      senderSessionId: 'pt3a-auth',
      recipientSessionId: 'pt3a-rep',
      requestId: 'pt3a-corr-acc',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: pt3aBase.message.id,
      body: 'pt3a-corr-confirmed-normal-turn',
    });
    if (!pt3CorrAccepted.ok) throw new Error('expected pt3CorrAccepted ok');
    expect(
      (hPt3Acc.rawDb.prepare(`SELECT delivery_status FROM orca_team_messages WHERE id = ?`).get(pt3CorrAccepted.message.id) as { delivery_status: string }).delivery_status,
    ).toBe('pending');
    expect(
      (hPt3Acc.rawDb.prepare(`SELECT json_extract(agent_meta, '$.peerHandoffConfirmed') AS c FROM messages WHERE client_id = ?`).get(pt3CorrAccepted.message.id) as { c?: number }).c,
    ).toBe(1);
    hPt3Acc.hub.dispose();
    await hPt3Acc.dispose(true);

    const hPt3Cold = createDesktopPr4Harness({ dbPath: hPt3Acc.dbPath });
    const retryConfirmed = await hPt3Cold.hub.sendPeerMessage({
      senderSessionId: 'pt3a-auth',
      recipientSessionId: 'pt3a-rep',
      requestId: 'pt3a-corr-acc',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: pt3aBase.message.id,
      body: 'pt3a-corr-confirmed-normal-turn',
    });
    expect(retryConfirmed.ok).toBe(true);
    if (retryConfirmed.ok) {
      expect(retryConfirmed.deduplicated).toBe(true);
      expect(retryConfirmed.effectiveMessage.deliveryStatus).toBe('accepted');
    }
    expect((hPt3Cold.deliveredTurns.get('pt3a-rep') ?? []).filter((t) => t.clientId === pt3CorrAccepted.message.id)).toHaveLength(0);
    const accLeadCid = `orca-peer-review:${pt3aRep.message.id}:${pt3CorrAccepted.message.id}:lead`;
    const accRepCid = `orca-peer-review:${pt3aRep.message.id}:${pt3CorrAccepted.message.id}:reporter`;
    expect((hPt3Cold.deliveredTurns.get('lead-pt3a') ?? []).filter((t) => t.clientId === accLeadCid)).toHaveLength(1);
    const accRepDeliveredOrQueued =
      (hPt3Cold.deliveredTurns.get('pt3a-rep') ?? []).filter((t) => t.clientId === accRepCid).length
      + hPt3Cold.coordinator.getQueueControlSnapshot('pt3a-rep').pendingQueue.filter((i) => i.clientId === accRepCid).length;
    expect(accRepDeliveredOrQueued).toBe(1);

    const retryPlain = await hPt3Cold.hub.sendPeerMessage({
      senderSessionId: 'pt3a-auth',
      recipientSessionId: 'pt3a-rep',
      requestId: 'pt3a-plain-prep',
      messageKind: 'notice',
      expectsReply: false,
      body: 'pt3a-plain-prep',
    });
    expect(retryPlain.ok).toBe(false);
    if (!retryPlain.ok) {
      expect(retryPlain.errorCode).toBe('DELIVERY_UNKNOWN');
      expect(retryPlain.effectiveMessage?.deliveryStatus).toBe('uncertain');
    }
    await hPt3Cold.dispose(false);
    fs.rmSync(hPt3Acc.tempDir, { recursive: true, force: true });
  });

  it('SB-4.06 Point 3 Desktop: reconciles queued corrections before startup recovery', async () => {
    let failQueuedFinalizeOnce = false;
    const hPt3Q = createDesktopPr4Harness({
      onWrapTx: (txArgs) => {
        if (txArgs.action === 'finalizeDelivery' && txArgs.nextStatus === 'queued' && failQueuedFinalizeOnce) {
          failQueuedFinalizeOnce = false;
          throw new Error('simulated point3 queued finalize failure');
        }
        return undefined;
      },
    });
    seedTeam(hPt3Q.rawDb, 'team-pt3q', 'lead-pt3q', [
      { workerId: 'w-rep', sessionId: 'pt3q-rep', label: 'Rep' },
      { workerId: 'w-auth', sessionId: 'pt3q-auth', label: 'Auth' },
    ]);
    await hPt3Q.hub.setTeamLinks({
      teamId: 'team-pt3q',
      actor: 'lead',
      changes: [{ memberASessionId: 'pt3q-auth', memberBSessionId: 'pt3q-rep', action: 'connect' }],
    });
    const pt3qBase = await hPt3Q.hub.sendPeerMessage({
      senderSessionId: 'pt3q-auth',
      recipientSessionId: 'pt3q-rep',
      requestId: 'pt3q-base',
      messageKind: 'notice',
      expectsReply: false,
      body: 'pt3q-base',
    });
    if (!pt3qBase.ok) throw new Error('expected pt3qBase');
    await hPt3Q.completeTurn('pt3q-rep', 'ack pt3q-base');
    const pt3qRep = await hPt3Q.hub.recordLeadReportAdoption({
      teamId: 'team-pt3q',
      reporterSessionId: 'pt3q-rep',
      leadSessionId: 'lead-pt3q',
      reportId: 'R-PT3Q',
      adoptedMessageIds: [pt3qBase.message.id],
      summary: 'r-pt3q',
    });
    if (!pt3qRep.ok) throw new Error('expected pt3qRep');
    hPt3Q.busySessions.add('pt3q-rep');
    failQueuedFinalizeOnce = true;
    await expect(
      hPt3Q.hub.sendPeerMessage({
        senderSessionId: 'pt3q-auth',
        recipientSessionId: 'pt3q-rep',
        requestId: 'pt3q-corr-queued',
        messageKind: 'correction',
        expectsReply: false,
        correctsMessageId: pt3qBase.message.id,
        body: 'pt3q-corr-pending-queued',
      }),
    ).rejects.toThrow('simulated point3 queued finalize failure');
    await awaitAgentInputQueueSnapshotPersistence('pt3q-rep');
    hPt3Q.hub.dispose();
    await hPt3Q.dispose(true);

    const hPt3QCold = createDesktopPr4Harness({ dbPath: hPt3Q.dbPath });
    hPt3QCold.busySessions.add('pt3q-rep');
    const retryQueuedCorr = await hPt3QCold.hub.sendPeerMessage({
      senderSessionId: 'pt3q-auth',
      recipientSessionId: 'pt3q-rep',
      requestId: 'pt3q-corr-queued',
      messageKind: 'correction',
      expectsReply: false,
      correctsMessageId: pt3qBase.message.id,
      body: 'pt3q-corr-pending-queued',
    });
    expect(retryQueuedCorr.ok).toBe(true);
    if (retryQueuedCorr.ok) {
      expect(retryQueuedCorr.deduplicated).toBe(true);
      expect(retryQueuedCorr.effectiveMessage.deliveryStatus).toBe('queued');
      const qLeadCid = `orca-peer-review:${pt3qRep.message.id}:${retryQueuedCorr.effectiveMessage.id}:lead`;
      const qRepCid = `orca-peer-review:${pt3qRep.message.id}:${retryQueuedCorr.effectiveMessage.id}:reporter`;
      const leadSeen =
        (hPt3QCold.deliveredTurns.get('lead-pt3q') ?? []).filter((t) => t.clientId === qLeadCid).length
        + hPt3QCold.coordinator.getQueueControlSnapshot('lead-pt3q').pendingQueue.filter((i) => i.clientId === qLeadCid).length;
      const repSeen =
        (hPt3QCold.deliveredTurns.get('pt3q-rep') ?? []).filter((t) => t.clientId === qRepCid).length
        + hPt3QCold.coordinator.getQueueControlSnapshot('pt3q-rep').pendingQueue.filter((i) => i.clientId === qRepCid).length;
      expect(leadSeen).toBe(1);
      expect(repSeen).toBe(1);
    }
    await hPt3QCold.dispose(false);
    fs.rmSync(hPt3Q.tempDir, { recursive: true, force: true });
  });

  it('audit c5e15e Gap #2: confirms retried active-turn review notice across supersede/clear/restart for both lead and reporter, handles double retry + transient receipt write fail + uncertain review notice, and rejects continuation/non-orca/cross-recipient spoofing', async () => {
    for (const targetRole of ['lead', 'reporter'] as const) {
      for (const failuresBeforeSuccess of [1, 2] as const) {
        const targetSid = targetRole === 'lead' ? 'lead-r2' : 'r2-rep';
        const reportId = `rep-r2-${targetRole}-${failuresBeforeSuccess}`;
        let attempts = 0;
        let failFirstAcceptRecord = failuresBeforeSuccess === 2;
        const h = createDesktopPr4Harness({
          onSendToAgentOverride: async (sid, _cid, text, persistPrepRow) => {
            if (sid !== targetSid || !text.includes(reportId)) return null;
            attempts += 1;
            if (attempts <= failuresBeforeSuccess) {
              await persistPrepRow();
              return {
                kind: 'host-send',
                code: 'SEND_FAILED',
                accepted: false,
                message: 'network',
                source: 'test/review-fail',
                context: 'test/review-fail',
              };
            }
            return null;
          },
          onWrapTx: async (txArgs) => {
            if (
              failFirstAcceptRecord
              && txArgs.action === 'recordReviewNoticeReceipt'
              && txArgs.recipient === targetRole
              && txArgs.state === 'accepted'
            ) {
              failFirstAcceptRecord = false;
              throw new Error('SQLITE_BUSY_REVIEW_RECEIPT');
            }
            return undefined;
          },
        });
        seedTeam(h.rawDb, 'team-r2', 'lead-r2', [
          { workerId: 'w-rep', sessionId: 'r2-rep', label: 'Reporter' },
          { workerId: 'w-src', sessionId: 'r2-src', label: 'Source' },
        ]);
        await h.hub.setTeamLinks({
          teamId: 'team-r2',
          actor: 'lead',
          changes: [{ memberASessionId: 'r2-src', memberBSessionId: 'r2-rep', action: 'connect' }],
        });
        const baseMsg = await h.hub.sendPeerMessage({
          senderSessionId: 'r2-src',
          recipientSessionId: 'r2-rep',
          requestId: `r2-base-${targetRole}-${failuresBeforeSuccess}`,
          body: 'BASE_FACT',
        });
        expect(baseMsg.ok).toBe(true);
        if (!baseMsg.ok) throw new Error('expected base ok');
        h.finishLeadTurn('r2-rep');
        const rep = await h.hub.recordLeadReportAdoption({
          teamId: 'team-r2',
          reporterSessionId: 'r2-rep',
          leadSessionId: 'lead-r2',
          reportId,
          adoptedMessageIds: [baseMsg.message.id],
          summary: 'sample summary',
        });
        expect(rep.ok).toBe(true);
        if (!rep.ok || !rep.message) throw new Error('expected report ok');
        h.busySessions.add(targetSid);
        const corr = await h.hub.sendPeerMessage({
          senderSessionId: 'r2-src',
          recipientSessionId: 'r2-rep',
          requestId: `r2-corr-${targetRole}-${failuresBeforeSuccess}`,
          messageKind: 'correction',
          correctsMessageId: baseMsg.message.id,
          body: 'CORRECTED_FACT',
        });
        expect(corr.ok).toBe(true);
        if (!corr.ok) throw new Error('expected corr ok');
        const origReviewCid = `orca-peer-review:${rep.message.id}:${corr.message.id}:${targetRole}`;
        await settleUntil(
          () =>
            h.coordinator
              .getQueueControlSnapshot(targetSid)
              .pendingQueue.some((item) => item.clientId === origReviewCid),
          `review notice queued on ${targetRole}`,
        );
        h.finishLeadTurn(targetSid);
        if (targetRole === 'reporter') {
          await settleUntil(
            () => (h.deliveredTurns.get(targetSid) ?? []).some((t) => t.clientId === corr.message.id),
            'reporter correction turn delivered before review notice',
          );
          h.finishLeadTurn(targetSid);
        }
        for (let step = 1; step <= failuresBeforeSuccess; step += 1) {
          await settleUntil(
            () => attempts >= step && h.coordinator.getProjection(targetSid).error !== null,
            `review attempt ${step} failed (${targetRole})`,
          );
          const retryOutcome = await h.coordinator.retryLastErrorWithOutcome(targetSid);
          expect(retryOutcome.outcome).toBe('resumed');
        }
        await settleUntil(
          () => (h.deliveredTurns.get(targetSid) ?? []).some((t) => t.text.includes(reportId)),
          `review notice delivered after retry (${targetRole}/${failuresBeforeSuccess})`,
        );
        const deliveredNotice = (h.deliveredTurns.get(targetSid) ?? []).find((t) => t.text.includes(reportId));
        expect(deliveredNotice).toBeDefined();
        expect(deliveredNotice!.clientId).not.toBe(origReviewCid);
        h.finishLeadTurn(targetSid);
        await settleUntil(
          () =>
            (
              h.rawDb
                .prepare(`SELECT json_extract(agent_meta, '$.peerHandoffConfirmed') AS ok FROM messages WHERE session_id = ? AND client_id = ?`)
                .get(targetSid, origReviewCid) as { ok?: number } | undefined
            )?.ok === 1,
          `original review cid stamped (${targetRole}/${failuresBeforeSuccess})`,
        );
        const canonicalRow = h.rawDb
          .prepare(`SELECT json_extract(agent_meta, '$.peerCanonicalClientId') AS cid, json_extract(agent_meta, '$.peerHandoffConfirmed') AS ok FROM messages WHERE session_id = ? AND client_id = ?`)
          .get(targetSid, deliveredNotice!.clientId) as { cid?: string; ok?: number } | undefined;
        expect(canonicalRow?.ok).toBe(1);
        expect(canonicalRow?.cid).toBe(origReviewCid);

        h.rawDb.prepare(`UPDATE sessions SET cleared_at = ? WHERE id = ?`).run(Date.now() + 10, targetSid);
        const afterClear = await h.hub.listPendingReportReviews({
          teamId: 'team-r2',
          reportId: `rep-r2-${targetRole}-${failuresBeforeSuccess}`,
        });
        expect(afterClear.reviews[0]?.receiptsByCorrectionId?.[corr.message.id]?.[targetRole]?.state).toBe('accepted');

        await awaitAgentInputQueueSnapshotPersistence(targetSid);
        const dbPath = h.dbPath;
        const tempDir = h.tempDir;
        await h.dispose(true);

        const h2 = createDesktopPr4Harness({ dbPath });
        await h2.coordinator.ensureQueueRestored(targetSid);
        await h2.hub.recoverPeerCollabOnStartup();
        const afterRestart = await h2.hub.listPendingReportReviews({
          teamId: 'team-r2',
          reportId: `rep-r2-${targetRole}-${failuresBeforeSuccess}`,
        });
        expect(afterRestart.reviews[0]?.receiptsByCorrectionId?.[corr.message.id]?.[targetRole]?.state).toBe('accepted');
        expect(h2.deliveredTurns.get(targetSid)?.length ?? 0).toBe(0);
        await h2.dispose(true);
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    }

    let uncReviewAttempts = 0;
    const hNeg = createDesktopPr4Harness({
      onSendToAgentOverride: async (sid, _cid, _text, persistPrepRow) => {
        if (sid !== 'lead-neg') return null;
        uncReviewAttempts += 1;
        if (uncReviewAttempts === 1) {
          await persistPrepRow();
          throw Object.assign(new Error('TURN_DISPATCH_UNCONFIRMED'), {
            name: 'TurnDispatchUnconfirmedError',
            code: 'TURN_DISPATCH_UNCONFIRMED',
          });
        }
        return null;
      },
    });
    seedTeam(hNeg.rawDb, 'team-neg', 'lead-neg', [
      { workerId: 'w-rep', sessionId: 'neg-rep', label: 'Reporter' },
      { workerId: 'w-src', sessionId: 'neg-src', label: 'Source' },
      { workerId: 'w-other', sessionId: 'neg-other', label: 'Other' },
    ]);
    await hNeg.hub.setTeamLinks({
      teamId: 'team-neg',
      actor: 'lead',
      changes: [{ memberASessionId: 'neg-src', memberBSessionId: 'neg-rep', action: 'connect' }],
    });
    hNeg.busySessions.add('lead-neg');
    hNeg.busySessions.add('neg-rep');
    const negBase = await hNeg.hub.sendPeerMessage({
      senderSessionId: 'neg-src',
      recipientSessionId: 'neg-rep',
      requestId: 'neg-base',
      body: 'NEG_BASE',
    });
    expect(negBase.ok).toBe(true);
    if (!negBase.ok) throw new Error('expected negBase ok');
    const negRep = await hNeg.hub.recordLeadReportAdoption({
      teamId: 'team-neg',
      reporterSessionId: 'neg-rep',
      leadSessionId: 'lead-neg',
      reportId: 'rep-neg',
      adoptedMessageIds: [negBase.message.id],
      summary: 'neg summary',
    });
    expect(negRep.ok).toBe(true);
    if (!negRep.ok || !negRep.message) throw new Error('expected negRep ok');
    const negCorr = await hNeg.hub.sendPeerMessage({
      senderSessionId: 'neg-src',
      recipientSessionId: 'neg-rep',
      requestId: 'neg-corr',
      messageKind: 'correction',
      correctsMessageId: negBase.message.id,
      body: 'NEG_CORR',
    });
    expect(negCorr.ok).toBe(true);
    if (!negCorr.ok) throw new Error('expected negCorr ok');
    const leadNegCid = `orca-peer-review:${negRep.message.id}:${negCorr.message.id}:lead`;
    const repNegCid = `orca-peer-review:${negRep.message.id}:${negCorr.message.id}:reporter`;
    await settleUntil(
      () =>
        hNeg.coordinator
          .getQueueControlSnapshot('neg-rep')
          .pendingQueue.some((i) => i.clientId === repNegCid),
      'neg reporter review queued',
    );

    const makeFakeItem = (overrides: Partial<AgentInputQueuedMessage>): AgentInputQueuedMessage => ({
      clientId: randomUUID(),
      text: 'FAKE',
      persistedContent: 'FAKE',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      permissionMode: 'default',
      workingDir: '/tmp/orca-pr4',
      chatMessage: { clientId: 'fake', role: 'user', content: 'FAKE', createdAt: new Date().toISOString() },
      createOpts: { agentKind: 'claude-code', workingDir: '/tmp/orca-pr4', model: 'claude-sonnet-4-6', permissionMode: 'default' },
      ...overrides,
    });

    const continuationItem = makeFakeItem({
      origin: { kind: 'orca', senderLabel: 'Orca Host', displayText: 'Continue' },
      originalSyntheticTrigger: 'continue',
      retrySourceClientId: repNegCid,
    });
    expect(resolveOrcaReviewNoticeClientId(continuationItem)).toBeNull();
    await hNeg.hub.confirmPeerMessageDelivered({ sessionId: 'neg-rep', item: continuationItem, mode: 'turn' });

    const nonOrcaItem = makeFakeItem({
      origin: { kind: 'desktop', displayText: 'User msg' } as never,
      supersedesUserClientId: repNegCid,
      retrySourceClientId: repNegCid,
    });
    expect(resolveOrcaReviewNoticeClientId(nonOrcaItem)).toBeNull();
    await hNeg.hub.confirmPeerMessageDelivered({ sessionId: 'neg-rep', item: nonOrcaItem, mode: 'turn' });

    const spoofCrossRecipient = makeFakeItem({
      origin: { kind: 'orca', senderLabel: 'Orca Host', displayText: 'Spoof' },
      supersedesUserClientId: repNegCid,
      retrySourceClientId: repNegCid,
    });
    expect(resolveOrcaReviewNoticeClientId(spoofCrossRecipient)).toBe(repNegCid);
    await hNeg.hub.confirmPeerMessageDelivered({ sessionId: 'neg-other', item: spoofCrossRecipient, mode: 'turn' });
    await hNeg.hub.confirmPeerMessageDelivered({ sessionId: 'lead-neg', item: spoofCrossRecipient, mode: 'turn' });

    const storedAfterSpoofs = JSON.parse(
      (
        hNeg.rawDb
          .prepare(`SELECT references_json FROM orca_team_messages WHERE id = ?`)
          .get(negRep.message.id) as { references_json: string }
      ).references_json,
    );
    expect(storedAfterSpoofs.reviewNotices[negCorr.message.id].reporter.state).toBe('queued');

    hNeg.finishLeadTurn('lead-neg');
    await settleUntil(
      () => uncReviewAttempts === 1 && hNeg.coordinator.getProjection('lead-neg').error !== null,
      'uncertain review notice failed',
    );
    expect(hNeg.coordinator.hasUncertainPeerDeliveryRecovery('lead-neg', leadNegCid)).toBe(true);
    const uncRetry = await hNeg.coordinator.retryLastErrorWithOutcome('lead-neg');
    expect(uncRetry.outcome).toBe('no-progress');
    expect(uncReviewAttempts).toBe(1);
    await settleUntil(
      () => {
        const refs = JSON.parse(
          (
            hNeg.rawDb
              .prepare(`SELECT references_json FROM orca_team_messages WHERE id = ?`)
              .get(negRep.message.id) as { references_json: string }
          ).references_json,
        );
        return refs.reviewNotices?.[negCorr.message.id]?.lead?.state === 'unknown';
      },
      'uncertain review notice persisted as unknown',
    );
    await hNeg.dispose(false);
  });

  it('keeps uncertain review notices non-peer and unpromoted across continue, reopen, and late confirmation while draining queued user input for both lead and reporter', async () => {
    const makeNormalInput = (clientId: string, text: string, syntheticContinue = false): AgentInputQueuedMessage => ({
      clientId,
      text,
      persistedContent: text,
      ...(syntheticContinue ? { originalSyntheticTrigger: 'continue' as const } : {}),
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      permissionMode: 'default',
      workingDir: '/tmp/orca-pr4',
      chatMessage: { clientId, role: 'user', content: text, createdAt: new Date().toISOString() },
      createOpts: { agentKind: 'claude-code', workingDir: '/tmp/orca-pr4', model: 'claude-sonnet-4-6', permissionMode: 'default' },
    });

    for (const role of ['lead', 'reporter'] as const) {
      for (const persisted of [false, true]) {
        const targetSid = role === 'lead' ? `lead-rev-${persisted}` : `rep-rev-${persisted}`;
        const leadSid = role === 'lead' ? targetSid : `lead-rev-other-${persisted}`;
        const repSid = role === 'reporter' ? targetSid : `rep-rev-other-${persisted}`;
        const srcSid = `src-rev-${role}-${persisted}`;
        let noticeAttempts = 0;
        const h = createDesktopPr4Harness({
          onSendToAgentOverride: async (sessionId, clientId, _text, persistPrepRow) => {
            if (sessionId === targetSid && clientId.startsWith('orca-peer-review:')) {
              noticeAttempts += 1;
              if (persisted) await persistPrepRow();
              throw Object.assign(new Error('TURN_DISPATCH_UNCONFIRMED'), {
                name: 'TurnDispatchUnconfirmedError',
                code: 'TURN_DISPATCH_UNCONFIRMED',
              });
            }
            return null;
          },
        });
        disposers.push(() => h.dispose());
        seedTeam(h.rawDb, `team-rev-${role}-${persisted}`, leadSid, [
          { workerId: 'w-rep', sessionId: repSid, label: 'Reporter' },
          { workerId: 'w-src', sessionId: srcSid, label: 'Source' },
        ]);
        await h.hub.setTeamLinks({
          teamId: `team-rev-${role}-${persisted}`,
          actor: 'lead',
          changes: [{ memberASessionId: srcSid, memberBSessionId: repSid, action: 'connect' }],
        });
        const orig = await h.hub.sendPeerMessage({
          senderSessionId: srcSid,
          recipientSessionId: repSid,
          requestId: `rev-orig-${role}-${persisted}`,
          body: 'ORIGINAL_FACT',
        });
        expect(orig.ok).toBe(true);
        if (!orig.ok) throw new Error('expected orig');
        const rep = await h.hub.recordLeadReportAdoption({
          teamId: `team-rev-${role}-${persisted}`,
          reporterSessionId: repSid,
          leadSessionId: leadSid,
          reportId: `rep-${role}-${persisted}`,
          adoptedMessageIds: [orig.message.id],
          summary: 'Adopted fact',
        });
        expect(rep.ok).toBe(true);
        if (!rep.ok) throw new Error('expected rep');
        h.busySessions.add(targetSid);
        const corr = await h.hub.sendPeerMessage({
          senderSessionId: srcSid,
          recipientSessionId: repSid,
          requestId: `rev-corr-${role}-${persisted}`,
          messageKind: 'correction',
          correctsMessageId: orig.message.id,
          body: 'CORRECTED_FACT',
        });
        expect(corr.ok).toBe(true);
        if (!corr.ok) throw new Error('expected corr');
        const noticeCid = `orca-peer-review:${rep.message.id}:${corr.message.id}:${role}`;
        await settleUntil(
          () => h.coordinator.getQueueControlSnapshot(targetSid).pendingQueue.some((i) => i.clientId === noticeCid),
          `review notice queued (${role}:${persisted})`,
        );
        h.coordinator.enqueue(targetSid, makeNormalInput('user-tail', 'USER_TAIL'));
        h.finishLeadTurn(targetSid);
        if (role === 'reporter') {
          await settleUntil(
            () => (h.deliveredTurns.get(repSid) ?? []).some((t) => t.clientId === corr.message.id),
            `reporter correction delivered (${persisted})`,
          );
          h.finishLeadTurn(repSid);
        }
        const readStoredState = (db: Database.Database) => {
          const refs = JSON.parse(
            (db.prepare(`SELECT references_json FROM orca_team_messages WHERE id = ?`).get(rep.message.id) as { references_json: string })
              .references_json,
          );
          return refs.reviewNotices?.[corr.message.id]?.[role]?.state;
        };
        await settleUntil(
          () =>
            noticeAttempts === 1
            && readStoredState(h.rawDb) === 'unknown'
            && (h.deliveredTurns.get(targetSid) ?? []).some((t) => t.clientId === 'user-tail'),
          `tail drains and review stays unknown (${role}:${persisted})`,
        );
        expect((h.deliveredTurns.get(targetSid) ?? []).filter((t) => t.clientId === 'user-tail')).toHaveLength(1);
        expect(noticeAttempts).toBe(1);
        if (!persisted) {
          h.finishLeadTurn(targetSid);
          const parked = h.coordinator.getQueueControlSnapshot(targetSid).pendingQueue.find((i) => i.clientId === noticeCid);
          expect(parked?.deliveryUncertain).toBe(true);
          expect(parked?.orcaPeerDelivery).toBeUndefined();
          h.coordinator.enqueue(targetSid, makeNormalInput('ui-cont', CONTINUE_AFTER_ERROR_PROMPT, true));
          await settleUntil(
            () => (h.deliveredTurns.get(targetSid) ?? []).some((t) => t.clientId === 'ui-cont'),
            `ui continue drains without resending review (${role})`,
          );
          expect(noticeAttempts).toBe(1);
          expect(readStoredState(h.rawDb)).toBe('unknown');
        }
        await awaitAgentInputQueueSnapshotPersistence(targetSid);
        const dbPath = h.dbPath;
        await h.dispose(true);

        const h2 = createDesktopPr4Harness({ dbPath });
        disposers.push(() => h2.dispose());
        await h2.coordinator.ensureQueueRestored(targetSid);
        await h2.hub.recoverPeerCollabOnStartup();
        expect(readStoredState(h2.rawDb)).toBe('unknown');
        const listed = await h2.hub.listPendingReportReviews({
          teamId: `team-rev-${role}-${persisted}`,
          reportId: `rep-${role}-${persisted}`,
        });
        expect(listed.reviews[0]?.receiptsByCorrectionId?.[corr.message.id]?.[role]?.state).toBe('unknown');
        h2.coordinator.resume(targetSid);
        await awaitAgentInputQueueSnapshotPersistence(targetSid);
        expect((h2.deliveredTurns.get(targetSid) ?? []).filter((t) => t.clientId === noticeCid)).toHaveLength(0);

        if (persisted) {
          h2.rawDb
            .prepare(
              `UPDATE messages SET agent_meta = json_set(coalesce(agent_meta, '{}'), '$.peerHandoffConfirmed', json('true'))
               WHERE session_id = ? AND client_id = ? AND role = 'user'`,
            )
            .run(targetSid, noticeCid);
          await h2.hub.recoverPeerCollabOnStartup();
          expect(readStoredState(h2.rawDb)).toBe('accepted');
          expect((h2.deliveredTurns.get(targetSid) ?? []).filter((t) => t.clientId === noticeCid)).toHaveLength(0);
        }
        await h2.dispose();
      }
    }
  });

  it('clears peer assignment tracking on manual stop, explicit idle, archive, and clearAutoBridgeState while preserving ordinary waiting_peer', async () => {
    const h = createDesktopPr4Harness();
    disposers.push(() => h.dispose());
    seedTeam(h.rawDb, 'team-abandon', 'lead-abandon', [
      { workerId: 'w-a1', sessionId: 's-a1', label: 'Alpha' },
      { workerId: 'w-a2', sessionId: 's-a2', label: 'Beta' },
    ]);
    await h.hub.setTeamLinks({
      teamId: 'team-abandon',
      actor: 'lead',
      changes: [{ memberASessionId: 's-a1', memberBSessionId: 's-a2', action: 'connect' }],
    });

    const d1 = await h.team.sendToWorker({
      callerLeadSessionId: 'lead-abandon',
      targetSessionId: 's-a1',
      message: 'Task 1 manual stop',
    });
    expect(d1.ok).toBe(true);
    expect(h.team.hasPendingWorkerReport('s-a1')).toBe(true);
    expect(h.team.hasPendingWorkerReports('lead-abandon')).toBe(true);

    h.manualInterrupts.set('s-a1', { markedAt: Date.now(), reason: 'user_stop' });
    await h.completeTurn('s-a1', 'Partial stopped output');
    expect(h.autoBridgeCalls).toHaveLength(0);
    expect(h.team.getWorkerPendingLeadAssignments('s-a1')).toEqual([]);
    expect(h.team.hasPendingWorkerReport('s-a1')).toBe(false);
    expect(h.team.hasPendingWorkerReports('lead-abandon')).toBe(false);
    expect(h.leadReportsSettled).toEqual(['lead-abandon']);

    const d2a = await h.team.sendToWorker({
      callerLeadSessionId: 'lead-abandon',
      targetSessionId: 's-a1',
      message: 'Task 2a wait peer',
    });
    const d2b = await h.team.sendToWorker({
      callerLeadSessionId: 'lead-abandon',
      targetSessionId: 's-a2',
      message: 'Task 2b parallel',
    });
    expect(d2a.ok).toBe(true);
    expect(d2b.ok).toBe(true);
    const id2a = (h.deliveredTurns.get('s-a1') ?? []).at(-1)!.clientId;

    const askPeer = await h.hub.sendPeerMessage({
      senderSessionId: 's-a1',
      recipientSessionId: 's-a2',
      requestId: 'abandon-ask-1',
      messageKind: 'request',
      expectsReply: true,
      body: 'Need peer input',
    });
    expect(askPeer.ok).toBe(true);
    await h.completeTurn('s-a1', 'Waiting on Beta');
    expect(h.team.getWorkerPendingLeadAssignments('s-a1').find((a) => a.assignmentId === id2a)?.status).toBe('waiting_peer');
    expect(h.team.hasPendingWorkerReport('s-a1')).toBe(true);
    expect(h.team.hasPendingWorkerReports('lead-abandon')).toBe(true);
    expect(h.leadReportsSettled).toEqual(['lead-abandon']);

    const doneAckWhileWaiting = await h.team.idleWorker({
      callerLeadSessionId: 'lead-abandon',
      workerId: 'w-a1',
      expectedStatus: 'done',
    });
    expect(doneAckWhileWaiting.ok).toBe(false);
    if (!doneAckWhileWaiting.ok) expect(doneAckWhileWaiting.errorCode).toBe('WORKER_STATE_CHANGED');
    const idleOnlyReleaseWhileWaiting = await h.team.archiveWorker({
      callerLeadSessionId: 'lead-abandon',
      workerId: 'w-a1',
      onlyIfIdle: true,
    });
    expect(idleOnlyReleaseWhileWaiting.ok).toBe(false);
    if (!idleOnlyReleaseWhileWaiting.ok) expect(idleOnlyReleaseWhileWaiting.errorCode).toBe('WORKER_STATE_CHANGED');
    expect(h.team.getWorkerPendingLeadAssignments('s-a1').find((a) => a.assignmentId === id2a)?.status).toBe('waiting_peer');
    expect(h.team.hasPendingWorkerReport('s-a1')).toBe(true);

    h.manualInterrupts.set('s-a2', { markedAt: Date.now(), reason: 'user_stop' });
    await h.completeTurn('s-a2', 'Stopped Beta while Alpha still waiting');
    expect(h.team.hasPendingWorkerReport('s-a2')).toBe(false);
    expect(h.team.hasPendingWorkerReport('s-a1')).toBe(true);
    expect(h.team.hasPendingWorkerReports('lead-abandon')).toBe(true);
    expect(h.leadReportsSettled).toEqual(['lead-abandon']);

    const explicitIdle = await h.team.idleWorker({
      callerLeadSessionId: 'lead-abandon',
      workerId: 'w-a1',
    });
    expect(explicitIdle.ok).toBe(true);
    expect(h.team.getWorkerPendingLeadAssignments('s-a1')).toEqual([]);
    expect(h.team.hasPendingWorkerReport('s-a1')).toBe(false);
    expect(h.team.hasPendingWorkerReports('lead-abandon')).toBe(false);
    expect(h.leadReportsSettled).toEqual(['lead-abandon', 'lead-abandon']);

    const d3 = await h.team.sendToWorker({
      callerLeadSessionId: 'lead-abandon',
      targetSessionId: 's-a1',
      message: 'Task 3 archive',
    });
    expect(d3.ok).toBe(true);
    expect(h.team.hasPendingWorkerReport('s-a1')).toBe(true);
    const archived = await h.team.archiveWorker({
      callerLeadSessionId: 'lead-abandon',
      workerId: 'w-a1',
    });
    expect(archived.ok).toBe(true);
    expect(h.team.getWorkerPendingLeadAssignments('s-a1')).toEqual([]);
    expect(h.team.hasPendingWorkerReport('s-a1')).toBe(false);
    expect(h.team.hasPendingWorkerReports('lead-abandon')).toBe(false);
    expect(h.leadReportsSettled).toEqual(['lead-abandon', 'lead-abandon', 'lead-abandon']);

    h.team.restoreWorkerLeadAssignments('s-a2', [
      { assignmentId: 'restored-a2', workerId: 'w-a2', leadSessionId: 'lead-abandon', status: 'waiting_peer' },
    ]);
    expect(h.team.hasPendingWorkerReport('s-a2')).toBe(true);
    expect(h.team.hasPendingWorkerReports('lead-abandon')).toBe(true);
    h.team.clearAutoBridgeState('s-a2');
    expect(h.team.hasPendingWorkerReport('s-a2')).toBe(false);
    expect(h.team.hasPendingWorkerReports('lead-abandon')).toBe(false);
    expect(h.leadReportsSettled).toEqual(['lead-abandon', 'lead-abandon', 'lead-abandon', 'lead-abandon']);
  });

  it('preserves settled and delivery_unknown report settlements across restarts when outstanding peer requests later reply', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-pr4-settlement-restart-'));
    const dbPath = path.join(tempDir, 'pr4-restart.sqlite');
    let activeHarness: ReturnType<typeof createDesktopPr4Harness> | null = null;
    try {
      const h1 = createDesktopPr4Harness({ dbPath });
      activeHarness = h1;
      seedTeam(h1.rawDb, 'team-sr', 'lead-sr', [
        { workerId: 'w-sr1', sessionId: 's-sr1', label: 'Alpha' },
        { workerId: 'w-sr2', sessionId: 's-sr2', label: 'Beta' },
      ]);
      await h1.hub.setTeamLinks({
        teamId: 'team-sr',
        actor: 'user',
        changes: [{ memberASessionId: 's-sr1', memberBSessionId: 's-sr2', action: 'connect' }],
      });

      const d1 = await h1.team.sendToWorker({
        callerLeadSessionId: 'lead-sr',
        targetSessionId: 's-sr1',
        message: 'Task A1 settled before restart',
      });
      expect(d1.ok).toBe(true);
      const id1 = h1.deliveredTurns.get('s-sr1')!.at(-1)!.clientId;
      const q1 = await h1.hub.sendPeerMessage({
        senderSessionId: 's-sr1',
        recipientSessionId: 's-sr2',
        requestId: 'sr-q1',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: id1,
        body: 'Question 1 for A1',
      });
      expect(q1.ok).toBe(true);
      if (!q1.ok) throw new Error('q1 failed');
      const finish1 = h1.team.captureLocalWorkerReport('s-sr1', { assignmentId: id1 });
      await finish1(true, { delivered: true });
      await h1.completeTurn('s-sr1', 'Reported A1 explicitly before peer reply');
      expect(h1.deliveredTurns.get('lead-sr') ?? []).toHaveLength(0);

      const d2 = await h1.team.sendToWorker({
        callerLeadSessionId: 'lead-sr',
        targetSessionId: 's-sr1',
        message: 'Task A2 uncertain before restart',
      });
      expect(d2.ok).toBe(true);
      const id2 = h1.deliveredTurns.get('s-sr1')!.at(-1)!.clientId;
      const q2 = await h1.hub.sendPeerMessage({
        senderSessionId: 's-sr1',
        recipientSessionId: 's-sr2',
        requestId: 'sr-q2',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: id2,
        body: 'Question 2 for A2',
      });
      expect(q2.ok).toBe(true);
      if (!q2.ok) throw new Error('q2 failed');
      const finish2 = h1.team.captureLocalWorkerReport('s-sr1', { assignmentId: id2 });
      await finish2(true, { delivered: false, deliveryUnknown: true });
      await h1.completeTurn('s-sr1', 'Reported A2 uncertain before peer reply');
      expect(h1.deliveredTurns.get('lead-sr') ?? []).toHaveLength(0);

      const d3 = await h1.team.sendToWorker({
        callerLeadSessionId: 'lead-sr',
        targetSessionId: 's-sr1',
        message: 'Task A3 reported before peer ask',
      });
      expect(d3.ok).toBe(true);
      const id3 = h1.deliveredTurns.get('s-sr1')!.at(-1)!.clientId;
      const finish3 = h1.team.captureLocalWorkerReport('s-sr1', { assignmentId: id3 });
      await finish3(true, { delivered: false, deliveryUnknown: true });
      const q3 = await h1.hub.sendPeerMessage({
        senderSessionId: 's-sr1',
        recipientSessionId: 's-sr2',
        requestId: 'sr-q3',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: id3,
        body: 'Question 3 sent after uncertain report for A3',
      });
      expect(q3.ok).toBe(true);
      if (!q3.ok) throw new Error('q3 failed');
      await h1.completeTurn('s-sr1', 'Finished A3 after late peer ask');
      expect(h1.deliveredTurns.get('lead-sr') ?? []).toHaveLength(0);

      const d4 = await h1.team.sendToWorker({
        callerLeadSessionId: 'lead-sr',
        targetSessionId: 's-sr1',
        message: 'Task A4 unreported waiting_peer control',
      });
      expect(d4.ok).toBe(true);
      const id4 = h1.deliveredTurns.get('s-sr1')!.at(-1)!.clientId;
      const q4 = await h1.hub.sendPeerMessage({
        senderSessionId: 's-sr1',
        recipientSessionId: 's-sr2',
        requestId: 'sr-q4',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: id4,
        body: 'Question 4 for unreported A4',
      });
      expect(q4.ok).toBe(true);
      if (!q4.ok) throw new Error('q4 failed');
      await h1.completeTurn('s-sr1', 'Still waiting on Beta for A4');
      expect(h1.deliveredTurns.get('lead-sr') ?? []).toHaveLength(0);

      await h1.dispose(true);
      activeHarness = null;

      const h2 = createDesktopPr4Harness({ dbPath });
      activeHarness = h2;
      expect(h2.team.getWorkerPendingLeadAssignments('s-sr1')).toEqual([]);

      const r1 = await h2.hub.sendPeerMessage({
        senderSessionId: 's-sr2',
        recipientSessionId: 's-sr1',
        requestId: 'sr-r1',
        messageKind: 'reply',
        expectsReply: false,
        replyToMessageIds: [q1.message.id],
        body: 'Late reply for settled A1',
      });
      expect(r1.ok && r1.dispatchMode === 'dispatched').toBe(true);
      await h2.completeTurn('s-sr1', 'A1_DUPLICATE_MUST_NOT_AUTOBRIDGE');
      expect(h2.deliveredTurns.get('lead-sr') ?? []).toHaveLength(0);
      expect(h2.team.getWorkerPendingLeadAssignments('s-sr1').find((a) => a.assignmentId === id1)?.status).toBe('settled');

      const r2 = await h2.hub.sendPeerMessage({
        senderSessionId: 's-sr2',
        recipientSessionId: 's-sr1',
        requestId: 'sr-r2',
        messageKind: 'reply',
        expectsReply: false,
        replyToMessageIds: [q2.message.id],
        body: 'Late reply for uncertain A2',
      });
      expect(r2.ok && r2.dispatchMode === 'dispatched').toBe(true);
      await h2.completeTurn('s-sr1', 'A2_UNCERTAIN_MUST_NOT_AUTOBRIDGE');
      expect(h2.deliveredTurns.get('lead-sr') ?? []).toHaveLength(0);
      expect(h2.team.getWorkerPendingLeadAssignments('s-sr1').find((a) => a.assignmentId === id2)?.status).toBe('delivery_unknown');

      const r3 = await h2.hub.sendPeerMessage({
        senderSessionId: 's-sr2',
        recipientSessionId: 's-sr1',
        requestId: 'sr-r3',
        messageKind: 'reply',
        expectsReply: false,
        replyToMessageIds: [q3.message.id],
        body: 'Late reply for pre-reported A3',
      });
      expect(r3.ok && r3.dispatchMode === 'dispatched').toBe(true);
      await h2.completeTurn('s-sr1', 'A3_PRE_REPORTED_MUST_NOT_AUTOBRIDGE');
      expect(h2.deliveredTurns.get('lead-sr') ?? []).toHaveLength(0);
      expect(h2.team.getWorkerPendingLeadAssignments('s-sr1').find((a) => a.assignmentId === id3)?.status).toBe('delivery_unknown');

      const r4 = await h2.hub.sendPeerMessage({
        senderSessionId: 's-sr2',
        recipientSessionId: 's-sr1',
        requestId: 'sr-r4',
        messageKind: 'reply',
        expectsReply: false,
        replyToMessageIds: [q4.message.id],
        body: 'Reply for unreported A4',
      });
      expect(r4.ok && r4.dispatchMode === 'dispatched').toBe(true);
      await h2.completeTurn('s-sr1', 'A4_FINAL_REPORT_AFTER_RESTART');
      const leadReports = h2.deliveredTurns.get('lead-sr') ?? [];
      expect(leadReports).toHaveLength(1);
      expect(leadReports[0]!.text).toContain('A4_FINAL_REPORT_AFTER_RESTART');
      expect(h2.team.getWorkerPendingLeadAssignments('s-sr1').find((a) => a.assignmentId === id4)?.status).toBe('settled');
    } finally {
      if (activeHarness) await activeHarness.dispose(true);
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('revalidates stopped-turn ownership after report-in-flight wait before mutating a replacement dispatch', async () => {
    const h = createDesktopPr4Harness();
    try {
      seedTeam(h.rawDb, 'team-own', 'lead-own', [
        { workerId: 'w-own1', sessionId: 's-own1', label: 'Alpha' },
      ]);

      const d1 = await h.team.sendToWorker({
        callerLeadSessionId: 'lead-own',
        targetSessionId: 's-own1',
        message: 'Initial task A',
      });
      expect(d1.ok).toBe(true);
      const idA = h.deliveredTurns.get('s-own1')!.at(-1)!.clientId;
      const finishInFlightReport = h.team.captureLocalWorkerReport('s-own1', { assignmentId: idA });

      h.manualInterrupts.set('s-own1', { markedAt: Date.now(), reason: 'user_stop' });
      const stoppedCapture = h.team.captureWorkerTerminalTurn('s-own1', {
        deliveredTurn: h.coordinator.getActiveTurnDeliveredInputs('s-own1'),
        vendorTurnGeneration: h.generationOf('s-own1'),
        sessionInstanceId: h.instanceIdOf('s-own1'),
      });
      h.busySessions.delete('s-own1');
      h.coordinator.onTurnEvent('s-own1', 'error');
      h.coordinator.onExternalTurnSettled('s-own1');
      const staleStoppedPromise = h.team.handleWorkerTerminalTurn({
        sessionId: 's-own1',
        status: 'error',
        finalText: 'OLD_STOPPED_TEXT',
        capture: stoppedCapture,
      });

      const d2 = await h.team.sendToWorker({
        callerLeadSessionId: 'lead-own',
        targetSessionId: 's-own1',
        message: 'Replacement task B',
      });
      expect(d2.ok).toBe(true);
      const idB = h.deliveredTurns.get('s-own1')!.at(-1)!.clientId;
      expect(idB).not.toBe(idA);

      await finishInFlightReport(true, { delivered: true });
      await staleStoppedPromise;

      const workerRowAfterStale = h.rawDb
        .prepare(`SELECT status FROM orca_workers WHERE id = 'w-own1'`)
        .get() as { status: string };
      expect(workerRowAfterStale.status).toBe('running');
      expect(h.team.getWorkerPendingLeadAssignments('s-own1').some((a) => a.assignmentId === idB)).toBe(true);

      await h.completeTurn('s-own1', 'FINAL_B_SURVIVED');
      const leadTexts = (h.deliveredTurns.get('lead-own') ?? []).map((t) => t.text);
      expect(leadTexts).toHaveLength(1);
      expect(leadTexts[0]).toContain('FINAL_B_SURVIVED');
      expect(h.team.getWorkerPendingLeadAssignments('s-own1').find((a) => a.assignmentId === idB)?.status).toBe('settled');

      h.finishLeadTurn('lead-own');
      const d3 = await h.team.sendToWorker({
        callerLeadSessionId: 'lead-own',
        targetSessionId: 's-own1',
        message: 'Control task C to stop cleanly',
      });
      expect(d3.ok).toBe(true);
      const idC = h.deliveredTurns.get('s-own1')!.at(-1)!.clientId;
      const finishControlReport = h.team.captureLocalWorkerReport('s-own1', { assignmentId: idC });
      h.manualInterrupts.set('s-own1', { markedAt: Date.now(), reason: 'user_stop' });
      const controlCapture = h.team.captureWorkerTerminalTurn('s-own1', {
        deliveredTurn: h.coordinator.getActiveTurnDeliveredInputs('s-own1'),
        vendorTurnGeneration: h.generationOf('s-own1'),
        sessionInstanceId: h.instanceIdOf('s-own1'),
      });
      h.busySessions.delete('s-own1');
      h.coordinator.onTurnEvent('s-own1', 'error');
      h.coordinator.onExternalTurnSettled('s-own1');
      const controlStoppedPromise = h.team.handleWorkerTerminalTurn({
        sessionId: 's-own1',
        status: 'error',
        finalText: 'CONTROL_STOPPED_TEXT',
        capture: controlCapture,
      });
      await finishControlReport(false);
      await controlStoppedPromise;

      const workerRowControl = h.rawDb
        .prepare(`SELECT status FROM orca_workers WHERE id = 'w-own1'`)
        .get() as { status: string };
      expect(workerRowControl.status).toBe('idle');
      expect((h.deliveredTurns.get('lead-own') ?? [])).toHaveLength(1);
    } finally {
      await h.dispose();
    }
  });

  it('reserves assignments under worker transition before releasing automatic report delivery so overlapping terminals never duplicate', async () => {
    const scenarios: Array<{ mode: 'accepted' | 'unknown' | 'rejected'; expectedCalls: number; expectedStatus: string }> = [
      { mode: 'accepted', expectedCalls: 1, expectedStatus: 'settled' },
      { mode: 'unknown', expectedCalls: 1, expectedStatus: 'delivery_unknown' },
      { mode: 'rejected', expectedCalls: 2, expectedStatus: 'settled' },
    ];
    for (const scenario of scenarios) {
      let releaseFirstDelivery: (() => void) | undefined;
      let firstBlocked = false;
      const h = createDesktopPr4Harness({
        sendAutoBridgeOverride: async () => {
          if (!firstBlocked) {
            firstBlocked = true;
            await new Promise<void>((resolve) => {
              releaseFirstDelivery = resolve;
            });
            if (scenario.mode === 'accepted') return { accepted: true };
            if (scenario.mode === 'unknown') return { accepted: false, deliveryUnknown: true };
            return { accepted: false };
          }
          return { accepted: true };
        },
      });
      try {
        seedTeam(h.rawDb, `team-res-${scenario.mode}`, `lead-res-${scenario.mode}`, [
          { workerId: `w-res-${scenario.mode}`, sessionId: `s-res-${scenario.mode}`, label: 'Alpha' },
        ]);
        const d1 = await h.team.sendToWorker({
          callerLeadSessionId: `lead-res-${scenario.mode}`,
          targetSessionId: `s-res-${scenario.mode}`,
          message: `Task for ${scenario.mode}`,
        });
        expect(d1.ok).toBe(true);
        const sid = `s-res-${scenario.mode}`;
        const idA = h.deliveredTurns.get(sid)!.at(-1)!.clientId;
        const baseSnap = h.coordinator.getActiveTurnDeliveredInputs(sid)!;

        const cap1 = h.team.captureWorkerTerminalTurn(sid, {
          deliveredTurn: { ...baseSnap, vendorTurnGeneration: 10 },
          vendorTurnGeneration: 10,
          sessionInstanceId: h.instanceIdOf(sid),
        });
        const cap2 = h.team.captureWorkerTerminalTurn(sid, {
          deliveredTurn: { ...baseSnap, vendorTurnGeneration: 11 },
          vendorTurnGeneration: 11,
          sessionInstanceId: h.instanceIdOf(sid),
        });

        const p1 = h.team.handleWorkerTerminalTurn({
          sessionId: sid,
          status: 'done',
          finalText: `RESULT_TURN_1_${scenario.mode}`,
          capture: cap1,
        });
        while (!releaseFirstDelivery) {
          await Promise.resolve();
        }
        const p2 = h.team.handleWorkerTerminalTurn({
          sessionId: sid,
          status: 'done',
          finalText: `RESULT_TURN_2_${scenario.mode}`,
          capture: cap2,
        });
        await Promise.resolve();
        await Promise.resolve();
        expect(h.autoBridgeCalls).toHaveLength(1);

        const releaseFn = releaseFirstDelivery as () => void;
        releaseFn();
        await Promise.all([p1, p2]);

        expect(h.autoBridgeCalls).toHaveLength(scenario.expectedCalls);
        expect(h.team.getWorkerPendingLeadAssignments(sid).find((a) => a.assignmentId === idA)?.status).toBe(scenario.expectedStatus);
      } finally {
        await h.dispose();
      }
    }
  });

  it('retains per-assignment queued-report withdrawal protection after settling peer assignments across turns, multi-assignment coverage, restore, and merge', async () => {
    const h = createDesktopPr4Harness();
    disposers.push(() => h.dispose());

    const leadSid = 'lead-withdraw';
    const wSid = 's-withdraw-w1';
    const peerSid = 's-withdraw-peer';
    seedTeam(h.rawDb, 'team-withdraw', leadSid, [
      { workerId: 'w-withdraw-1', sessionId: wSid, label: 'Alpha' },
      { workerId: 'w-withdraw-peer', sessionId: peerSid, label: 'Beta' },
    ]);
    await h.hub.setTeamLinks({
      teamId: 'team-withdraw',
      actor: 'lead',
      changes: [{ memberASessionId: wSid, memberBSessionId: peerSid, action: 'connect' }],
    });

    const d1 = await h.team.sendToWorker({
      callerLeadSessionId: leadSid,
      targetSessionId: wSid,
      message: 'Assignment 1',
    });
    expect(d1.ok).toBe(true);
    const idA1 = h.deliveredTurns.get(wSid)!.at(-1)!.clientId;

    const finishA1 = h.team.captureLocalWorkerReport(wSid, { assignmentId: idA1 });
    await finishA1(true, { delivered: false, queuedMessageId: 'rep-a1-only' });

    expect(h.team.hasPendingWorkerReport(wSid)).toBe(false);
    expect(h.team.workerReportWithdrawalStanding(wSid, 'rep-a1-only')).toBe('last');
    expect(h.team.workerReportWithdrawalStanding(wSid, 'rep-older-untracked')).toBe('other-assignment');

    const makeQueuedReport = (clientId: string, body: string): AgentInputQueuedMessage => ({
      clientId,
      text: `[From Orca Worker Alpha]\n${body}`,
      persistedContent: `[From Orca Worker Alpha]\n${body}`,
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      permissionMode: 'default',
      workingDir: '/tmp/orca-pr4',
      chatMessage: {
        role: 'user',
        content: `[From Orca Worker Alpha]\n${body}`,
        createdAt: '2026-12-30T00:00:00.000Z',
        clientId,
      },
      createOpts: {
        agentKind: 'claude-code',
        workingDir: '/tmp/orca-pr4',
        model: 'claude-sonnet-4-6',
        permissionMode: 'default',
      },
      origin: { kind: 'orca', senderLabel: 'Alpha', senderSessionId: wSid, displayText: body },
    });
    const leadQueue: AgentInputQueuedMessage[] = [
      makeQueuedReport('rep-older-untracked', 'Old report'),
      makeQueuedReport('rep-a1-only', 'Assignment 1 result'),
    ];
    const reportQueue = createOrcaWorkerReportQueue({
      getSessionQueueSnapshot: async () => ({
        pendingQueue: [...leadQueue],
        consumingClientIds: [],
        isWorking: true,
        willQueue: true,
        queuePaused: false,
      }),
      ensureQueueRestored: async () => true,
      replaceQueuedMessage: (_sessionId, clientId, next) => {
        const idx = leadQueue.findIndex((item) => item.clientId === clientId);
        if (idx < 0) return false;
        leadQueue[idx] = next;
        return true;
      },
      removeQueuedMessage: (_sessionId, clientId) => {
        const idx = leadQueue.findIndex((item) => item.clientId === clientId);
        if (idx < 0) return false;
        leadQueue.splice(idx, 1);
        h.team.forgetWorkerQueuedReports(wSid, [clientId]);
        return true;
      },
      mergeQueuedMessages: (_sessionId, clientIds, buildReplacement) => {
        const first = leadQueue.findIndex((item) => item.clientId === clientIds[0]);
        if (first < 0) return false;
        const targets = clientIds.map((_id, offset) => leadQueue[first + offset]);
        if (targets.some((item, offset) => item?.clientId !== clientIds[offset])) return false;
        const replacement = buildReplacement(targets as AgentInputQueuedMessage[]);
        if (!replacement) return false;
        leadQueue.splice(first, clientIds.length, replacement);
        h.team.forgetWorkerQueuedReports(wSid, clientIds.slice(1));
        return true;
      },
      resolveWorkerRole: async () => 'developer',
      reportWithdrawalStanding: (workerSessionId, queuedMessageId) =>
        h.team.workerReportWithdrawalStanding(workerSessionId, queuedMessageId),
      adoptQueuedReport: (workerSessionId, queuedMessageId, absorbedQueuedMessageIds) =>
        h.team.adoptWorkerQueuedReport(workerSessionId, queuedMessageId, absorbedQueuedMessageIds),
      log: { info: () => undefined },
    });
    const identity = { workerId: 'w-withdraw-1', workerSessionId: wSid, leadSessionId: leadSid };

    const refusedMidTurn = await reportQueue.cancel({ ...identity, queuedMessageId: 'rep-a1-only' });
    expect(refusedMidTurn).toMatchObject({ ok: false, errorCode: 'LAST_REPORT' });

    await h.completeTurn(wSid, 'Done A1');
    const refusedAfterTerminal = await reportQueue.cancel({ ...identity, queuedMessageId: 'rep-a1-only' });
    expect(refusedAfterTerminal).toMatchObject({ ok: false, errorCode: 'LAST_REPORT' });

    const peerPing = await h.hub.sendPeerMessage({
      senderSessionId: peerSid,
      recipientSessionId: wSid,
      requestId: 'peer-followup-after-a1',
      body: 'Quick follow-up question',
    });
    expect(peerPing.ok).toBe(true);
    expect(h.team.workerReportWithdrawalStanding(wSid, 'rep-a1-only')).toBe('last');
    const refusedNextPeerTurn = await reportQueue.cancel({ ...identity, queuedMessageId: 'rep-a1-only' });
    expect(refusedNextPeerTurn).toMatchObject({ ok: false, errorCode: 'LAST_REPORT' });
    await h.completeTurn(wSid, 'Peer reply done');

    const merged = await reportQueue.merge({
      ...identity,
      queuedMessageIds: ['rep-older-untracked', 'rep-a1-only'],
      message: 'Combined old + Assignment 1 result',
    });
    expect(merged).toMatchObject({ ok: true, queuedMessageId: 'rep-older-untracked' });
    expect(h.team.workerReportWithdrawalStanding(wSid, 'rep-older-untracked')).toBe('last');

    leadQueue.push(makeQueuedReport('rep-a2-only', 'Assignment 2 result'));
    const finishA2 = h.team.captureLocalWorkerReport(wSid, { assignmentId: 'restored-a2' });
    await finishA2(true, { delivered: false, queuedMessageId: 'rep-a2-only' });
    const finishA3Delivered = h.team.captureLocalWorkerReport(wSid, { assignmentId: 'restored-a3' });
    await finishA3Delivered(true, { delivered: true });
    expect(h.team.workerReportWithdrawalStanding(wSid, 'rep-a2-only')).toBe('last');
    const refusedA2DespiteA3Delivered = await reportQueue.cancel({ ...identity, queuedMessageId: 'rep-a2-only' });
    expect(refusedA2DespiteA3Delivered).toMatchObject({ ok: false, errorCode: 'LAST_REPORT' });

    const finishA2Second = h.team.captureLocalWorkerReport(wSid, { assignmentId: 'restored-a2' });
    await finishA2Second(true, { delivered: false, queuedMessageId: 'rep-a2-second' });
    leadQueue.push(makeQueuedReport('rep-a2-second', 'Assignment 2 revised'));
    expect(h.team.workerReportWithdrawalStanding(wSid, 'rep-a2-only')).toBe('covered');
    const allowedFirst = await reportQueue.cancel({ ...identity, queuedMessageId: 'rep-a2-only' });
    expect(allowedFirst).toEqual({ ok: true, queuedMessageId: 'rep-a2-only' });
    expect(h.team.workerReportWithdrawalStanding(wSid, 'rep-a2-second')).toBe('last');
    const refusedSecond = await reportQueue.cancel({ ...identity, queuedMessageId: 'rep-a2-second' });
    expect(refusedSecond).toMatchObject({ ok: false, errorCode: 'LAST_REPORT' });
  });

  it('retries deferred done acknowledgements after peer terminal handling across turn-busy, send-lock authority, missing worker, and open peer wait', async () => {
    for (const scenario of ['active-turn-healthy', 'send-lock-revoked', 'missing-worker'] as const) {
      let sendLocked = false;
      let closeCalls = 0;
      const h = createDesktopPr4Harness({
        hasSendToSessionLock: () => sendLocked,
        onCloseWorkerSessionIfIdle: async () => {
          closeCalls += 1;
          return true;
        },
      });
      try {
        const leadSid = `lead-defer-${scenario}`;
        const wSid = `s-defer-${scenario}`;
        const wId = `w-defer-${scenario}`;
        seedTeam(h.rawDb, `team-defer-${scenario}`, leadSid, [
          { workerId: wId, sessionId: wSid, label: 'Alpha' },
        ]);

        const dispatched = await h.team.sendToWorker({
          callerLeadSessionId: leadSid,
          targetSessionId: wSid,
          message: `Task for ${scenario}`,
        });
        expect(dispatched.ok).toBe(true);
        const idA = h.deliveredTurns.get(wSid)!.at(-1)!.clientId;

        if (scenario === 'missing-worker') {
          const cap = h.team.captureWorkerTerminalTurn(wSid);
          h.rawDb.prepare(`DELETE FROM orca_workers WHERE id = ?`).run(wId);
          await h.team.handleWorkerTerminalTurn({
            sessionId: wSid,
            status: 'done',
            finalText: 'SHOULD_NOT_AUTOBRIDGE',
            capture: cap,
          });
          expect(h.autoBridgeCalls).toHaveLength(0);
          expect(closeCalls).toBe(0);
          continue;
        }

        const finishReport = h.team.captureLocalWorkerReport(wSid, { assignmentId: idA });
        await finishReport(true, { delivered: true });
        h.rawDb.prepare(`UPDATE orca_workers SET status = 'done' WHERE id = ?`).run(wId);

        let authorityAllowed = true;
        const assertCurrent = async () => {
          if (!authorityAllowed) throw new Error('Revoked');
        };
        if (scenario === 'send-lock-revoked') {
          h.busySessions.delete(wSid);
          sendLocked = true;
        }

        const deferred = await h.team.idleWorker(
          { callerLeadSessionId: leadSid, workerId: wId, expectedStatus: 'done' },
          { assertCurrent },
        );
        expect(deferred).toMatchObject({ ok: false, errorCode: 'WORKER_STATE_CHANGED' });
        expect(closeCalls).toBe(0);

        sendLocked = false;
        if (scenario === 'send-lock-revoked') {
          authorityAllowed = false;
        }
        await h.completeTurn(wSid, 'Worker finished');

        const statusRow = h.rawDb.prepare(`SELECT status FROM orca_workers WHERE id = ?`).get(wId) as { status: string };
        if (scenario === 'active-turn-healthy') {
          expect(statusRow.status).toBe('idle');
          expect(closeCalls).toBe(1);
          await h.team.handleWorkerTerminalTurn({
            sessionId: wSid,
            status: 'done',
            finalText: 'Duplicate terminal',
          });
          expect(closeCalls).toBe(1);
        } else {
          expect(statusRow.status).toBe('done');
          expect(closeCalls).toBe(0);
        }
      } finally {
        await h.dispose();
      }
    }
  });

  it('restores per-assignment queued-report withdrawal protection across restarts, pre-restart cancels, delivered coverage, merges, fail-closed errors, and disabled-flag controls', async () => {
    const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-pr4-rcov-'));
    const dbPath = path.join(dbDir, 'pr4-rcov.sqlite');
    disposers.push(async () => {
      fs.rmSync(dbDir, { recursive: true, force: true });
    });

    const leadSid = 'lead-rcov';
    const wSid = 's-rcov-w1';
    const peerSid = 's-rcov-w2';
    const identity = { workerId: 'w-rcov-1', workerSessionId: wSid, leadSessionId: leadSid };

    const makeQueuedReport = (
      clientId: string,
      body: string,
      mergedDeliveryClientIds?: string[],
    ): AgentInputQueuedMessage => ({
      clientId,
      text: `[From Orca Worker Alpha]\n${body}`,
      persistedContent: `[From Orca Worker Alpha]\n${body}`,
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      permissionMode: 'default',
      workingDir: '/tmp/orca-pr4',
      chatMessage: {
        role: 'user',
        content: `[From Orca Worker Alpha]\n${body}`,
        createdAt: '2026-12-30T00:00:00.000Z',
        clientId,
      },
      createOpts: {
        agentKind: 'claude-code',
        workingDir: '/tmp/orca-pr4',
        model: 'claude-sonnet-4-6',
        permissionMode: 'default',
      },
      origin: { kind: 'orca', senderLabel: 'Alpha', senderSessionId: wSid, displayText: body },
      ...(mergedDeliveryClientIds ? { mergedDeliveryClientIds } : {}),
    });

    const createWiredReportQueue = (
      harness: ReturnType<typeof createDesktopPr4Harness>,
      leadQueue: AgentInputQueuedMessage[],
    ) =>
      createOrcaWorkerReportQueue({
        getSessionQueueSnapshot: async () => ({
          pendingQueue: [...leadQueue],
          consumingClientIds: [],
          isWorking: true,
          willQueue: true,
          queuePaused: false,
        }),
        ensureQueueRestored: async () => true,
        replaceQueuedMessage: (_sessionId, clientId, next) => {
          const idx = leadQueue.findIndex((item) => item.clientId === clientId);
          if (idx < 0) return false;
          leadQueue[idx] = next;
          return true;
        },
        removeQueuedMessage: (_sessionId, clientId) => {
          const idx = leadQueue.findIndex((item) => item.clientId === clientId);
          if (idx < 0) return false;
          leadQueue.splice(idx, 1);
          harness.team.forgetWorkerQueuedReports(wSid, [clientId]);
          return true;
        },
        mergeQueuedMessages: (_sessionId, clientIds, buildReplacement) => {
          const first = leadQueue.findIndex((item) => item.clientId === clientIds[0]);
          if (first < 0) return false;
          const targets = clientIds.map((_id, offset) => leadQueue[first + offset]);
          if (targets.some((item, offset) => item?.clientId !== clientIds[offset])) return false;
          const replacement = buildReplacement(targets as AgentInputQueuedMessage[]);
          if (!replacement) return false;
          const absorbed = clientIds.slice(1);
          const mergedDeliveryClientIds = [
            ...new Set([
              ...(targets[0]?.mergedDeliveryClientIds ?? []),
              ...absorbed,
              ...targets.slice(1).flatMap((item) => item?.mergedDeliveryClientIds ?? []),
            ]),
          ];
          leadQueue.splice(first, clientIds.length, {
            ...replacement,
            mergedDeliveryClientIds,
          });
          harness.team.forgetWorkerQueuedReports(wSid, absorbed);
          return true;
        },
        resolveWorkerRole: async () => 'developer',
        reportWithdrawalStanding: (workerSessionId, queuedMessageId, liveQueuedReports) =>
          harness.team.resolveWorkerReportWithdrawalStanding(
            workerSessionId,
            queuedMessageId,
            liveQueuedReports,
          ),
        adoptQueuedReport: (workerSessionId, queuedMessageId, absorbedQueuedMessageIds) =>
          harness.team.adoptWorkerQueuedReport(
            workerSessionId,
            queuedMessageId,
            absorbedQueuedMessageIds,
          ),
        log: { info: () => undefined },
      });

    let qA2Id = '';
    let idA2 = '';
    const h1 = createDesktopPr4Harness({ dbPath });
    try {
      seedTeam(h1.rawDb, 'team-rcov', leadSid, [
        { workerId: 'w-rcov-1', sessionId: wSid, label: 'Alpha' },
        { workerId: 'w-rcov-2', sessionId: peerSid, label: 'Beta' },
      ]);
      await h1.hub.setTeamLinks({
        teamId: 'team-rcov',
        actor: 'lead',
        changes: [{ memberASessionId: wSid, memberBSessionId: peerSid, action: 'connect' }],
      });

      const d1 = await h1.team.sendToWorker({
        callerLeadSessionId: leadSid,
        targetSessionId: wSid,
        message: 'Assignment 1 with two queued reports',
      });
      expect(d1.ok).toBe(true);
      const idA1 = h1.deliveredTurns.get(wSid)!.at(-1)!.clientId;
      const q1 = await h1.hub.sendPeerMessage({
        senderSessionId: wSid,
        recipientSessionId: peerSid,
        requestId: 'rcov-q1',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: idA1,
        body: 'Q1',
      });
      expect(q1.ok).toBe(true);
      await h1.team.captureLocalWorkerReport(wSid, { assignmentId: idA1 })(true, {
        delivered: false,
        queuedMessageId: 'rep-a1-a',
      });
      await h1.team.captureLocalWorkerReport(wSid, { assignmentId: idA1 })(true, {
        delivered: false,
        queuedMessageId: 'rep-a1-b',
      });
      const preRestartQueue = [
        makeQueuedReport('rep-a1-a', 'A1 draft 1'),
        makeQueuedReport('rep-a1-b', 'A1 draft 2'),
      ];
      const preQueueCtl = createWiredReportQueue(h1, preRestartQueue);
      const cancelledPre = await preQueueCtl.cancel({ ...identity, queuedMessageId: 'rep-a1-a' });
      expect(cancelledPre).toEqual({ ok: true, queuedMessageId: 'rep-a1-a' });
      await h1.completeTurn(wSid, 'Done A1');

      const d2 = await h1.team.sendToWorker({
        callerLeadSessionId: leadSid,
        targetSessionId: wSid,
        message: 'Assignment 2 with sole queued report',
      });
      expect(d2.ok).toBe(true);
      idA2 = h1.deliveredTurns.get(wSid)!.at(-1)!.clientId;
      const q2 = await h1.hub.sendPeerMessage({
        senderSessionId: wSid,
        recipientSessionId: peerSid,
        requestId: 'rcov-q2',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: idA2,
        body: 'Q2',
      });
      expect(q2.ok).toBe(true);
      if (q2.ok) qA2Id = q2.message.id;
      await h1.team.captureLocalWorkerReport(wSid, { assignmentId: idA2 })(true, {
        delivered: false,
        queuedMessageId: 'rep-a2-only',
      });
      await h1.completeTurn(wSid, 'Done A2');

      const d3 = await h1.team.sendToWorker({
        callerLeadSessionId: leadSid,
        targetSessionId: wSid,
        message: 'Assignment 3 delivered plus supplementary queued report',
      });
      expect(d3.ok).toBe(true);
      const idA3 = h1.deliveredTurns.get(wSid)!.at(-1)!.clientId;
      const q3 = await h1.hub.sendPeerMessage({
        senderSessionId: wSid,
        recipientSessionId: peerSid,
        requestId: 'rcov-q3',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: idA3,
        body: 'Q3',
      });
      expect(q3.ok).toBe(true);
      await h1.team.captureLocalWorkerReport(wSid, { assignmentId: idA3 })(true, { delivered: true });
      await h1.team.captureLocalWorkerReport(wSid, { assignmentId: idA3 })(true, {
        delivered: false,
        queuedMessageId: 'rep-a3-extra',
      });
      await h1.completeTurn(wSid, 'Done A3');

      const d4 = await h1.team.sendToWorker({
        callerLeadSessionId: leadSid,
        targetSessionId: wSid,
        message: 'Assignment 4 report before peer send',
      });
      expect(d4.ok).toBe(true);
      const idA4 = h1.deliveredTurns.get(wSid)!.at(-1)!.clientId;
      await h1.team.captureLocalWorkerReport(wSid, { assignmentId: idA4 })(true, {
        delivered: false,
        queuedMessageId: 'rep-a4-only',
      });
      const q4 = await h1.hub.sendPeerMessage({
        senderSessionId: wSid,
        recipientSessionId: peerSid,
        requestId: 'rcov-q4',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: idA4,
        body: 'Q4 after report',
      });
      expect(q4.ok).toBe(true);
      await h1.completeTurn(wSid, 'Done A4');
    } finally {
      await h1.dispose(true);
    }

    const restartedQueue: AgentInputQueuedMessage[] = [
      makeQueuedReport('rep-older-untracked', 'Older untracked report'),
      makeQueuedReport('rep-a1-b', 'A1 surviving draft'),
      makeQueuedReport('rep-a2-only', 'A2 sole report'),
      makeQueuedReport('rep-a3-extra', 'A3 extra note'),
      makeQueuedReport('rep-a4-only', 'A4 sole report'),
    ];
    const h2 = createDesktopPr4Harness({ dbPath });
    try {
      const q2Ctl = createWiredReportQueue(h2, restartedQueue);

      expect(await q2Ctl.cancel({ ...identity, queuedMessageId: 'rep-a1-b' })).toMatchObject({
        ok: false,
        errorCode: 'LAST_REPORT',
      });
      expect(await q2Ctl.cancel({ ...identity, queuedMessageId: 'rep-a2-only' })).toMatchObject({
        ok: false,
        errorCode: 'LAST_REPORT',
      });
      expect(await q2Ctl.cancel({ ...identity, queuedMessageId: 'rep-a4-only' })).toMatchObject({
        ok: false,
        errorCode: 'LAST_REPORT',
      });
      expect(await q2Ctl.cancel({ ...identity, queuedMessageId: 'rep-a3-extra' })).toEqual({
        ok: true,
        queuedMessageId: 'rep-a3-extra',
      });
      expect(await q2Ctl.cancel({ ...identity, queuedMessageId: 'rep-older-untracked' })).toEqual({
        ok: true,
        queuedMessageId: 'rep-older-untracked',
      });

      restartedQueue.unshift(makeQueuedReport('rep-merge-base', 'Untracked merge base'));
      const a2Idx = restartedQueue.findIndex((item) => item.clientId === 'rep-a2-only');
      const [a2Item] = restartedQueue.splice(a2Idx, 1);
      restartedQueue.splice(1, 0, a2Item!);
      const merged = await q2Ctl.merge({
        ...identity,
        queuedMessageIds: ['rep-merge-base', 'rep-a2-only'],
        message: 'Combined base + A2',
      });
      expect(merged).toMatchObject({ ok: true, queuedMessageId: 'rep-merge-base' });
      expect(await q2Ctl.cancel({ ...identity, queuedMessageId: 'rep-merge-base' })).toMatchObject({
        ok: false,
        errorCode: 'LAST_REPORT',
      });
    } finally {
      await h2.dispose(true);
    }

    const h3 = createDesktopPr4Harness({ dbPath });
    try {
      const crashMergedQueue: AgentInputQueuedMessage[] = [
        makeQueuedReport('rep-merge-base', 'Combined base + A2', ['rep-a2-only']),
        makeQueuedReport('rep-unpersisted-survivor', 'Merged A1 before DB adopt', ['rep-a1-b']),
      ];
      const q3Ctl = createWiredReportQueue(h3, crashMergedQueue);
      expect(await q3Ctl.cancel({ ...identity, queuedMessageId: 'rep-merge-base' })).toMatchObject({
        ok: false,
        errorCode: 'LAST_REPORT',
      });
      expect(
        await q3Ctl.cancel({ ...identity, queuedMessageId: 'rep-unpersisted-survivor' }),
      ).toMatchObject({
        ok: false,
        errorCode: 'LAST_REPORT',
      });

      const lateReply = await h3.hub.sendPeerMessage({
        senderSessionId: peerSid,
        recipientSessionId: wSid,
        requestId: 'rcov-r2-late',
        messageKind: 'reply',
        expectsReply: false,
        replyToMessageIds: [qA2Id],
        body: 'Late reply for A2 after restart',
      });
      expect(lateReply.ok).toBe(true);
      await h3.completeTurn(wSid, 'SHOULD_NOT_DUPLICATE_A2');
      expect(h3.autoBridgeCalls).toHaveLength(0);
      expect(
        h3.team.getWorkerPendingLeadAssignments(wSid).find((a) => a.assignmentId === idA2)?.status,
      ).toBe('settled');
      expect(h3.team.workerReportWithdrawalStanding(wSid, 'rep-merge-base')).toBe('last');
    } finally {
      await h3.dispose(true);
    }

    const hSoleNonPeer = createDesktopPr4Harness({ dbPath });
    try {
      const soleNonPeerQueue = [makeQueuedReport('rep-nonpeer-sole', 'New non-peer sole report')];
      const soleCtl = createWiredReportQueue(hSoleNonPeer, soleNonPeerQueue);
      expect(await soleCtl.cancel({ ...identity, queuedMessageId: 'rep-nonpeer-sole' })).toMatchObject({
        ok: false,
        errorCode: 'LAST_REPORT',
      });
    } finally {
      await hSoleNonPeer.dispose(true);
    }

    const hErr = createDesktopPr4Harness({
      dbPath,
      onWrapTx: (args) => {
        if (args.action === 'getLeadAssignmentReportCoverage') {
          throw new Error('SQLITE_BUSY');
        }
      },
    });
    try {
      const errQueue = [
        makeQueuedReport('rep-a1-b', 'A1'),
        makeQueuedReport('rep-a2-only', 'A2'),
      ];
      const errCtl = createWiredReportQueue(hErr, errQueue);
      expect(await errCtl.cancel({ ...identity, queuedMessageId: 'rep-a2-only' })).toMatchObject({
        ok: false,
        errorCode: 'LAST_REPORT',
      });
    } finally {
      await hErr.dispose(true);
    }

    let disabledCoverageReads = 0;
    const hOff = createDesktopPr4Harness({
      dbPath,
      enabled: false,
      onWrapTx: (args) => {
        if (args.action === 'getLeadAssignmentReportCoverage') {
          disabledCoverageReads += 1;
        }
      },
    });
    try {
      const standingOff = await hOff.team.resolveWorkerReportWithdrawalStanding(wSid, 'rep-a2-only', [
        { queuedMessageId: 'rep-a1-b' },
        { queuedMessageId: 'rep-a2-only' },
      ]);
      expect(standingOff).toBe('untracked');
      expect(disabledCoverageReads).toBe(0);
    } finally {
      await hOff.dispose(true);
    }
  });

  it('closure notices require confirmed handoff evidence across prep rows, queued dequeue, uncertain isolation, canonical retry, screen clear, and restart', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-pr4-closure-handoff-'));
    const dbPath = path.join(tempDir, 'closure.db');
    const teamId = 'team-d-closure-handoff';
    const leadSid = 'lead-d-closure';
    const wA = 'w-d-cl-a';
    const wA2 = 'w-d-cl-a2';
    const wB = 'w-d-cl-b';
    const wC = 'w-d-cl-c';
    const wD = 'w-d-cl-d';
    const wE = 'w-d-cl-e';
    const wF = 'w-d-cl-f';

    const makeClosureLineageItem = (
      clientId: string,
      extra: Partial<AgentInputQueuedMessage> = {},
    ): AgentInputQueuedMessage => ({
      clientId,
      text: clientId,
      persistedContent: clientId,
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      permissionMode: 'default',
      workingDir: '/tmp/orca-pr4',
      chatMessage: { clientId, role: 'user', content: clientId, createdAt: new Date().toISOString() },
      createOpts: {
        agentKind: 'claude-code',
        workingDir: '/tmp/orca-pr4',
        model: 'claude-sonnet-4-6',
        permissionMode: 'default',
      },
      ...extra,
    });
    const spoofNonOrca = makeClosureLineageItem('user-spoof-1', {
      retrySourceClientId: 'orca-peer-noreply:q1',
    });
    const spoofContinue = makeClosureLineageItem('cont-spoof-1', {
      origin: { kind: 'orca', senderLabel: 'Orca Host' },
      originalSyntheticTrigger: 'continue',
      retrySourceClientId: 'orca-peer-noreply:q1',
    });
    const validRetry = makeClosureLineageItem('retry-valid-1', {
      origin: { kind: 'orca', senderLabel: 'Orca Host' },
      retrySourceClientId: 'orca-peer-archived:q1',
    });
    expect(resolveOrcaPeerClosureNoticeClientId(spoofNonOrca)).toBeNull();
    expect(resolveOrcaPeerHostNoticeClientId(spoofNonOrca)).toBeNull();
    expect(resolveOrcaPeerClosureNoticeClientId(spoofContinue)).toBeNull();
    expect(resolveOrcaPeerHostNoticeClientId(spoofContinue)).toBeNull();
    expect(resolveOrcaPeerClosureNoticeClientId(validRetry)).toBe('orca-peer-archived:q1');
    expect(resolveOrcaPeerHostNoticeClientId(validRetry)).toBe('orca-peer-archived:q1');

    let qPrepNoreplyId = '';
    let qPrepArchivedId = '';
    let qPrepHotoffId = '';
    let qRewoundId = '';
    let qQueuedId = '';
    let qUncertainId = '';

    const h1 = createDesktopPr4Harness({ dbPath });
    try {
      seedTeam(h1.rawDb, teamId, leadSid, [
        { workerId: 'w-a', sessionId: wA, label: 'Alice' },
        { workerId: 'w-a2', sessionId: wA2, label: 'Alice2' },
        { workerId: 'w-b', sessionId: wB, label: 'Bob' },
        { workerId: 'w-c', sessionId: wC, label: 'Carol' },
        { workerId: 'w-d', sessionId: wD, label: 'Dave' },
        { workerId: 'w-e', sessionId: wE, label: 'Eve' },
        { workerId: 'w-f', sessionId: wF, label: 'Frank' },
      ]);
      await h1.hub.setTeamLinks({
        teamId,
        actor: 'lead',
        changes: [
          { memberASessionId: wA, memberBSessionId: wB, action: 'connect' },
          { memberASessionId: wA, memberBSessionId: wC, action: 'connect' },
          { memberASessionId: wA, memberBSessionId: wD, action: 'connect' },
          { memberASessionId: wA2, memberBSessionId: wE, action: 'connect' },
          { memberASessionId: wA2, memberBSessionId: wF, action: 'connect' },
        ],
      });

      const sendReq = async (recipientSessionId: string, requestId: string, assignmentId: string) => {
        const res = await h1.hub.sendPeerMessage({
          senderSessionId: wA,
          recipientSessionId,
          requestId,
          messageKind: 'request',
          expectsReply: true,
          assignmentId,
          body: `Desktop Q ${requestId}`,
        });
        expect(res.ok).toBe(true);
        if (!res.ok) throw new Error(`sendReq failed: ${requestId}`);
        return res.message.id;
      };

      qPrepNoreplyId = await sendReq(wB, 'dcl-prep-noreply', 'dasgn-prep-noreply');
      qPrepArchivedId = await sendReq(wC, 'dcl-prep-archived', 'dasgn-prep-archived');
      qPrepHotoffId = await sendReq(wD, 'dcl-prep-hotoff', 'dasgn-prep-hotoff');
      qRewoundId = await sendReq(wB, 'dcl-rewound', 'dasgn-rewound');

      const insertPrepRow = (id: string, clientId: string, rewindAt: number | null = null) => {
        h1.rawDb
          .prepare(
            `INSERT INTO messages (id, session_id, client_id, role, content, created_at, rewind_at)
             VALUES (?, ?, ?, 'user', ?, ?, ?)`,
          )
          .run(id, wA, clientId, `prep ${clientId}`, Date.now(), rewindAt);
      };
      insertPrepRow('dmsg-prep-noreply', `orca-peer-noreply:${qPrepNoreplyId}`);
      insertPrepRow('dmsg-prep-archived', `orca-peer-archived:${qPrepArchivedId}`);
      insertPrepRow('dmsg-prep-hotoff', `orca-peer-hotoff:${qPrepHotoffId}`);
      insertPrepRow('dmsg-rewound', `orca-peer-noreply:${qRewoundId}`, Date.now());
    } finally {
      await h1.dispose(false);
    }

    const h2 = createDesktopPr4Harness({ dbPath });
    try {
      const waitGraph = await h2.store.listTeamPeerGraph({ teamId, mode: 'wait' });
      const closedIds = new Set(waitGraph.closedByNoticeQuestionIds ?? []);
      const uncertainIds = new Set(waitGraph.uncertainByNoticeQuestionIds ?? []);
      const openIds = new Set(waitGraph.messages.map((m) => m.id));

      for (const prepId of [qPrepNoreplyId, qPrepArchivedId, qPrepHotoffId]) {
        expect(closedIds.has(prepId)).toBe(false);
        expect(openIds.has(prepId)).toBe(true);
        expect(uncertainIds.has(prepId)).toBe(true);
      }
      expect(closedIds.has(qRewoundId)).toBe(false);
      expect(uncertainIds.has(qRewoundId)).toBe(false);
      expect(openIds.has(qRewoundId)).toBe(true);

      const rec = await h2.hub.recoverPeerCollabOnStartup({ teamId });
      for (const prepId of [qPrepNoreplyId, qPrepArchivedId, qPrepHotoffId, qRewoundId]) {
        expect(rec.notifiedWaitKeys).not.toContain(prepId);
      }
      expect(h2.deliveredTurns.get(wA)?.length ?? 0).toBe(0);

      const evalCrash = await h2.hub.evaluateWorkerTurnPeerState({
        sessionId: wA,
        deliveredTurn: null,
        finalText: 'Evaluating uncertain closure state',
        status: 'done',
      });
      expect(evalCrash.uncertainLeadAssignmentIds).toContain('dasgn-prep-noreply');
      expect(evalCrash.waitingLeadAssignmentIds).toContain('dasgn-prep-noreply');
      expect(evalCrash.uncertainLeadAssignmentIds).toContain('dasgn-prep-archived');
      expect(evalCrash.uncertainLeadAssignmentIds).toContain('dasgn-prep-hotoff');

      h2.busySessions.add(wA2);
      const qQueued = await h2.hub.sendPeerMessage({
        senderSessionId: wA2,
        recipientSessionId: wE,
        requestId: 'dcl-queued',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: 'dasgn-queued',
        body: 'Desktop queued closure notice test',
      });
      expect(qQueued.ok).toBe(true);
      if (!qQueued.ok) throw new Error('expected qQueued ok');
      qQueuedId = qQueued.message.id;

      await h2.completeTurn(wE, 'Eve finishes without replying');
      await settleUntil(
        () => h2.coordinator.hasPendingQueueItem(wA2, `orca-peer-noreply:${qQueuedId}`),
        'desktop queued closure notice present',
      );
      const waitWhileQueued = await h2.store.listTeamPeerGraph({ teamId, mode: 'wait' });
      expect(waitWhileQueued.closedByNoticeQuestionIds ?? []).not.toContain(qQueuedId);
      expect(waitWhileQueued.messages.some((m) => m.id === qQueuedId)).toBe(true);

      h2.finishLeadTurn(wA2);
      await settleUntil(
        () => (h2.deliveredTurns.get(wA2) ?? []).some((t) => t.clientId === `orca-peer-noreply:${qQueuedId}`),
        'desktop queued closure notice dequeued and dispatched',
      );
      const waitAfterDequeue = await h2.store.listTeamPeerGraph({ teamId, mode: 'wait' });
      expect(waitAfterDequeue.closedByNoticeQuestionIds ?? []).toContain(qQueuedId);
      expect(waitAfterDequeue.messages.some((m) => m.id === qQueuedId)).toBe(false);

      h2.rawDb
        .prepare(`UPDATE messages SET created_at = created_at - 10000 WHERE session_id = ?`)
        .run(wA2);
      h2.rawDb
        .prepare(`UPDATE sessions SET cleared_at = ? WHERE id = ?`)
        .run(Date.now() - 1_000, wA2);
    } finally {
      await h2.dispose(false);
    }

    let failUncertainClosureOnce = false;
    const h3 = createDesktopPr4Harness({
      dbPath,
      onSendToAgentOverride: async (sid, cid, _text, persistPrepRow) => {
        if (sid === wA2 && failUncertainClosureOnce && cid === `orca-peer-noreply:${qUncertainId}`) {
          failUncertainClosureOnce = false;
          await persistPrepRow();
          throw Object.assign(new Error('TURN_DISPATCH_UNCONFIRMED'), {
            name: 'TurnDispatchUnconfirmedError',
            code: 'TURN_DISPATCH_UNCONFIRMED',
          });
        }
        return null;
      },
    });
    try {
      const waitAfterClear = await h3.store.listTeamPeerGraph({ teamId, mode: 'wait' });
      expect(waitAfterClear.closedByNoticeQuestionIds ?? []).toContain(qQueuedId);
      expect(waitAfterClear.messages.some((m) => m.id === qQueuedId)).toBe(false);
      const recAfterClear = await h3.hub.recoverPeerCollabOnStartup({ teamId });
      expect(recAfterClear.notifiedWaitKeys).not.toContain(qQueuedId);
      expect(
        (h3.deliveredTurns.get(wA2) ?? []).filter((t) => t.clientId === `orca-peer-noreply:${qQueuedId}`).length,
      ).toBe(0);

      h3.busySessions.add(wA2);
      const qUnc = await h3.hub.sendPeerMessage({
        senderSessionId: wA2,
        recipientSessionId: wF,
        requestId: 'dcl-uncertain',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: 'dasgn-uncertain',
        body: 'Desktop uncertain closure notice test',
      });
      expect(qUnc.ok).toBe(true);
      if (!qUnc.ok) throw new Error('expected qUnc ok');
      qUncertainId = qUnc.message.id;

      await h3.completeTurn(wF, 'Frank finishes without replying for uncertain desktop notice');
      await settleUntil(
        () => h3.coordinator.hasPendingQueueItem(wA2, `orca-peer-noreply:${qUncertainId}`),
        'desktop uncertain closure notice queued',
      );
      h3.coordinator.enqueue(wA2, {
        clientId: 'd-user-after-uncertain-closure',
        text: 'Normal desktop user input after uncertain closure notice',
        persistedContent: 'Normal desktop user input after uncertain closure notice',
        model: 'claude-sonnet-4-6',
        effort: 'medium',
        permissionMode: 'default',
        workingDir: '/tmp/orca-pr4',
        chatMessage: {
          clientId: 'd-user-after-uncertain-closure',
          role: 'user',
          content: 'Normal desktop user input after uncertain closure notice',
          createdAt: new Date().toISOString(),
        },
        createOpts: {
          agentKind: 'claude-code',
          workingDir: '/tmp/orca-pr4',
          model: 'claude-sonnet-4-6',
          permissionMode: 'default',
        },
      });
      failUncertainClosureOnce = true;
      h3.finishLeadTurn(wA2);
      await settleUntil(
        () => (h3.deliveredTurns.get(wA2) ?? []).some((t) => t.clientId === 'd-user-after-uncertain-closure'),
        'normal desktop user input behind uncertain closure notice drains',
      );

      const waitUnc = await h3.store.listTeamPeerGraph({ teamId, mode: 'wait' });
      expect(waitUnc.closedByNoticeQuestionIds ?? []).not.toContain(qUncertainId);
      expect(waitUnc.messages.some((m) => m.id === qUncertainId)).toBe(true);
      expect(waitUnc.uncertainByNoticeQuestionIds ?? []).toContain(qUncertainId);
    } finally {
      await h3.dispose(false);
    }

    const h4 = createDesktopPr4Harness({ dbPath });
    try {
      const recAfterUnc = await h4.hub.recoverPeerCollabOnStartup({ teamId });
      expect(recAfterUnc.notifiedWaitKeys).not.toContain(qUncertainId);
      expect(h4.deliveredTurns.get(wA2)?.length ?? 0).toBe(0);

      h4.rawDb
        .prepare(
          `INSERT INTO messages (id, session_id, client_id, role, content, created_at)
           VALUES (?, ?, ?, 'user', ?, ?)`,
        )
        .run('dmsg-retry-closure-1', wA, 'd-retry-closure-1', 'retried closure notice', Date.now());
      await h4.hub.confirmPeerMessageDelivered({
        sessionId: wA,
        mode: 'turn',
        item: makeClosureLineageItem('d-retry-closure-1', {
          origin: { kind: 'orca', senderLabel: 'Orca Host' },
          retrySourceClientId: `orca-peer-noreply:${qPrepNoreplyId}`,
        }),
      });
      const waitAfterRetry = await h4.store.listTeamPeerGraph({ teamId, mode: 'wait' });
      expect(waitAfterRetry.closedByNoticeQuestionIds ?? []).toContain(qPrepNoreplyId);
      expect(waitAfterRetry.uncertainByNoticeQuestionIds ?? []).not.toContain(qPrepNoreplyId);
      expect(waitAfterRetry.messages.some((m) => m.id === qPrepNoreplyId)).toBe(false);

      const retriedNoticeTurn: ActiveTurnDeliveredSnapshot = {
        sessionId: wA,
        sessionInstanceId: 'inst-retry-notice',
        vendorTurnGeneration: 1,
        provenanceComplete: true,
        inputs: [
          {
            clientId: 'd-retry-closure-1',
            retrySourceClientId: `orca-peer-noreply:${qPrepNoreplyId}`,
            delivery: 'turn',
            sourceKind: 'other',
          },
        ],
      };
      const resolvedRetryTurn = await h4.hub.resolveTurnLeadAssignments({
        sessionId: wA,
        deliveredTurn: retriedNoticeTurn,
      });
      expect(resolvedRetryTurn.lookupFailed).toBe(false);
      expect(resolvedRetryTurn.resumedLeadAssignmentIds).toContain('dasgn-prep-noreply');
      const evaluatedRetryTurn = await h4.hub.evaluateWorkerTurnPeerState({
        sessionId: wA,
        deliveredTurn: retriedNoticeTurn,
        finalText: 'Completed after retried closure notice',
        status: 'done',
      });
      expect(evaluatedRetryTurn.resumedLeadAssignmentIds).toContain('dasgn-prep-noreply');
      expect(evaluatedRetryTurn.waitingLeadAssignmentIds).not.toContain('dasgn-prep-noreply');
      expect(evaluatedRetryTurn.uncertainLeadAssignmentIds).not.toContain('dasgn-prep-noreply');
    } finally {
      await h4.dispose(true);
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('retries failed closure-notice confirmation writes and persists report coverage across restarts for independent assignments without peer messages', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-pr4-r11-conv-'));
    const dbPath = path.join(tempDir, 'r11-conv.db');
    disposers.push(async () => {
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    const teamId = 'team-d-r11';
    const leadSid = 'lead-d-r11';
    const wA = 'w-d-r11-a';
    const wB = 'w-d-r11-b';
    const wC = 'w-d-r11-c';

    let failConfirmOnce = true;
    let confirmFailCount = 0;
    let q1Id = '';
    let q2Id = '';

    const h1 = createDesktopPr4Harness({
      dbPath,
      onWrapTx: (txArgs) => {
        if (
          failConfirmOnce
          && txArgs.action === 'markPeerUserMessageConfirmed'
          && typeof txArgs.clientId === 'string'
          && txArgs.clientId === `orca-peer-noreply:${q1Id}`
        ) {
          failConfirmOnce = false;
          confirmFailCount += 1;
          throw new Error('SQLITE_BUSY_CLOSURE_CONFIRM');
        }
        return undefined;
      },
    });
    try {
      seedTeam(h1.rawDb, teamId, leadSid, [
        { workerId: 'w-a', sessionId: wA, label: 'Alpha' },
        { workerId: 'w-b', sessionId: wB, label: 'Beta' },
        { workerId: 'w-c', sessionId: wC, label: 'Gamma' },
      ]);
      await h1.hub.setTeamLinks({
        teamId,
        actor: 'lead',
        changes: [
          { memberASessionId: wA, memberBSessionId: wB, action: 'connect' },
          { memberASessionId: wA, memberBSessionId: wC, action: 'connect' },
        ],
      });

      const dMulti = await h1.team.sendToWorker({
        callerLeadSessionId: leadSid,
        targetSessionId: wA,
        message: 'Multi-peer assignment',
      });
      expect(dMulti.ok).toBe(true);
      const multiAssignmentId = h1.deliveredTurns.get(wA)!.at(-1)!.clientId;

      const req1 = await h1.hub.sendPeerMessage({
        senderSessionId: wA,
        recipientSessionId: wB,
        requestId: 'r11-q1',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: multiAssignmentId,
        body: 'Ask Beta',
      });
      const req2 = await h1.hub.sendPeerMessage({
        senderSessionId: wA,
        recipientSessionId: wC,
        requestId: 'r11-q2',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: multiAssignmentId,
        body: 'Ask Gamma',
      });
      if (!req1.ok || !req2.ok) throw new Error('expected peer requests ok');
      q1Id = req1.message.id;
      q2Id = req2.message.id;

      await h1.completeTurn(wB, 'Beta ended without replying');
      await h1.completeTurn(wA, 'Alpha finished initial turn, dequeuing queued closure notice');
      await settleUntil(
        () => (h1.deliveredTurns.get(wA) ?? []).some((t) => t.clientId === `orca-peer-noreply:${q1Id}`),
        'queued closure notice dequeued on wA',
      );
      expect(confirmFailCount).toBe(1);

      const rep2 = await h1.hub.sendPeerMessage({
        senderSessionId: wC,
        recipientSessionId: wA,
        requestId: 'r11-rep2',
        messageKind: 'reply',
        expectsReply: false,
        replyToMessageIds: [q2Id],
        body: 'Gamma reply',
      });
      expect(rep2.ok).toBe(true);
      if (!rep2.ok) throw new Error('expected rep2 ok');
      await h1.completeTurn(wC, 'Gamma finished');
      await h1.completeTurn(wA, 'Alpha finished closure notice turn');
      await settleUntil(
        () => (h1.deliveredTurns.get(wA) ?? []).some((t) => t.clientId === rep2.message.id),
        'Gamma reply delivered to wA',
      );

      const evalAfterRetry = await h1.hub.evaluateWorkerTurnPeerState({
        sessionId: wA,
        deliveredTurn: h1.coordinator.getActiveTurnDeliveredInputs(wA),
        finalText: 'Multi-peer complete',
        status: 'done',
      });
      expect(evalAfterRetry.waitingLeadAssignmentIds).not.toContain(multiAssignmentId);
      expect(evalAfterRetry.uncertainLeadAssignmentIds).not.toContain(multiAssignmentId);
      expect(evalAfterRetry.resumedLeadAssignmentIds).toContain(multiAssignmentId);

      const persistedMeta = h1.rawDb
        .prepare(`SELECT agent_meta FROM messages WHERE session_id = ? AND client_id = ?`)
        .get(wA, `orca-peer-noreply:${q1Id}`) as { agent_meta: string | null } | undefined;
      expect(JSON.parse(persistedMeta?.agent_meta ?? '{}')).toMatchObject({ peerHandoffConfirmed: true });
      await h1.completeTurn(wA, 'Multi-peer final report');

      const makeQueuedSoloReport = (
        clientId: string,
        body: string,
        mergedDeliveryClientIds?: string[],
      ): AgentInputQueuedMessage => ({
        clientId,
        text: `[From Orca Worker Alpha]\n${body}`,
        persistedContent: `[From Orca Worker Alpha]\n${body}`,
        model: 'claude-sonnet-4-6',
        effort: 'medium',
        permissionMode: 'default',
        workingDir: '/tmp/orca-pr4',
        chatMessage: {
          role: 'user',
          content: `[From Orca Worker Alpha]\n${body}`,
          createdAt: '2026-12-30T00:00:00.000Z',
          clientId,
        },
        createOpts: {
          agentKind: 'claude-code',
          workingDir: '/tmp/orca-pr4',
          model: 'claude-sonnet-4-6',
          permissionMode: 'default',
        },
        origin: { kind: 'orca', senderLabel: 'Alpha', senderSessionId: wA, displayText: body },
        ...(mergedDeliveryClientIds ? { mergedDeliveryClientIds } : {}),
      });

      const wireSoloQueue = (
        harness: ReturnType<typeof createDesktopPr4Harness>,
        leadQueue: AgentInputQueuedMessage[],
      ) =>
        createOrcaWorkerReportQueue({
          getSessionQueueSnapshot: async () => ({
            pendingQueue: [...leadQueue],
            consumingClientIds: [],
            isWorking: true,
            willQueue: true,
            queuePaused: false,
          }),
          ensureQueueRestored: async () => true,
          replaceQueuedMessage: (_sessionId, clientId, next) => {
            const idx = leadQueue.findIndex((item) => item.clientId === clientId);
            if (idx < 0) return false;
            leadQueue[idx] = next;
            return true;
          },
          removeQueuedMessage: (_sessionId, clientId) => {
            const idx = leadQueue.findIndex((item) => item.clientId === clientId);
            if (idx < 0) return false;
            leadQueue.splice(idx, 1);
            harness.team.forgetWorkerQueuedReports(wA, [clientId]);
            return true;
          },
          mergeQueuedMessages: (_sessionId, clientIds, buildReplacement) => {
            const first = leadQueue.findIndex((item) => item.clientId === clientIds[0]);
            if (first < 0) return false;
            const targets = clientIds.map((_id, offset) => leadQueue[first + offset]);
            if (targets.some((item, offset) => item?.clientId !== clientIds[offset])) return false;
            const replacement = buildReplacement(targets as AgentInputQueuedMessage[]);
            if (!replacement) return false;
            const absorbed = clientIds.slice(1);
            const mergedDeliveryClientIds = [
              ...new Set([
                ...(targets[0]?.mergedDeliveryClientIds ?? []),
                ...absorbed,
                ...targets.slice(1).flatMap((item) => item?.mergedDeliveryClientIds ?? []),
              ]),
            ];
            leadQueue.splice(first, clientIds.length, {
              ...replacement,
              mergedDeliveryClientIds,
            });
            harness.team.forgetWorkerQueuedReports(wA, absorbed);
            return true;
          },
          resolveWorkerRole: async () => 'developer',
          reportWithdrawalStanding: (workerSessionId, queuedMessageId, liveQueuedReports) =>
            harness.team.resolveWorkerReportWithdrawalStanding(
              workerSessionId,
              queuedMessageId,
              liveQueuedReports,
            ),
          adoptQueuedReport: (workerSessionId, queuedMessageId, absorbedQueuedMessageIds) =>
            harness.team.adoptWorkerQueuedReport(
              workerSessionId,
              queuedMessageId,
              absorbedQueuedMessageIds,
            ),
          log: { info: () => undefined },
        });

      const solo1 = await h1.team.sendToWorker({
        callerLeadSessionId: leadSid,
        targetSessionId: wA,
        message: 'Solo assignment 1 without peer messages',
      });
      expect(solo1.ok).toBe(true);
      const soloA1 = h1.deliveredTurns.get(wA)!.at(-1)!.clientId;
      const doneSolo1 = h1.team.captureLocalWorkerReport(wA, { assignmentId: soloA1 });
      await doneSolo1(true, { delivered: false, queuedMessageId: 'solo-rep-1' });
      await h1.completeTurn(wA, 'Solo 1 done');

      const solo2 = await h1.team.sendToWorker({
        callerLeadSessionId: leadSid,
        targetSessionId: wA,
        message: 'Solo assignment 2 without peer messages',
      });
      expect(solo2.ok).toBe(true);
      const soloA2 = h1.deliveredTurns.get(wA)!.at(-1)!.clientId;
      const doneSolo2 = h1.team.captureLocalWorkerReport(wA, { assignmentId: soloA2 });
      await doneSolo2(true, { delivered: false, queuedMessageId: 'solo-rep-2' });
      await h1.completeTurn(wA, 'Solo 2 done');

      const solo3 = await h1.team.sendToWorker({
        callerLeadSessionId: leadSid,
        targetSessionId: wA,
        message: 'Solo assignment 3 with delivered and queued reports',
      });
      expect(solo3.ok).toBe(true);
      const soloA3 = h1.deliveredTurns.get(wA)!.at(-1)!.clientId;
      const doneSolo3a = h1.team.captureLocalWorkerReport(wA, { assignmentId: soloA3 });
      await doneSolo3a(true, { delivered: true });
      const doneSolo3b = h1.team.captureLocalWorkerReport(wA, { assignmentId: soloA3 });
      await doneSolo3b(true, { delivered: false, queuedMessageId: 'solo-rep-3b' });
      await h1.completeTurn(wA, 'Solo 3 done');

      const peerRowsForSolo = h1.rawDb
        .prepare(
          `SELECT COUNT(*) AS cnt FROM orca_team_messages
           WHERE team_id = ? AND channel_kind = 'peer' AND assignment_id IN (?, ?, ?)`,
        )
        .get(teamId, soloA1, soloA2, soloA3) as { cnt: number };
      expect(peerRowsForSolo.cnt).toBe(0);

      await h1.dispose(false);

      const leadQueueAfterRestart: AgentInputQueuedMessage[] = [
        makeQueuedSoloReport('solo-rep-1', 'Solo 1 result'),
        makeQueuedSoloReport('solo-rep-2', 'Solo 2 result'),
        makeQueuedSoloReport('solo-rep-3b', 'Solo 3 extra queued result'),
      ];
      const soloIdentity = { workerId: 'w-a', workerSessionId: wA, leadSessionId: leadSid };
      const h2 = createDesktopPr4Harness({ dbPath });
      try {
        const persistedCov = await h2.hub.getLeadAssignmentReportCoverage!({ sessionId: wA });
        expect(persistedCov[soloA1]?.queuedReportIds).toEqual(['solo-rep-1']);
        expect(persistedCov[soloA2]?.queuedReportIds).toEqual(['solo-rep-2']);
        expect(persistedCov[soloA3]?.delivered).toBe(true);
        expect(persistedCov[soloA3]?.queuedReportIds).toEqual(['solo-rep-3b']);

        const rq = wireSoloQueue(h2, leadQueueAfterRestart);
        const cancel1 = await rq.cancel({ ...soloIdentity, queuedMessageId: 'solo-rep-1' });
        expect(cancel1.ok).toBe(false);
        if (!cancel1.ok) expect(cancel1.errorCode).toBe('LAST_REPORT');

        const cancel2 = await rq.cancel({ ...soloIdentity, queuedMessageId: 'solo-rep-2' });
        expect(cancel2.ok).toBe(false);
        if (!cancel2.ok) expect(cancel2.errorCode).toBe('LAST_REPORT');

        const cancel3b = await rq.cancel({ ...soloIdentity, queuedMessageId: 'solo-rep-3b' });
        expect(cancel3b.ok).toBe(true);

        const merged = await rq.merge({
          ...soloIdentity,
          queuedMessageIds: ['solo-rep-1', 'solo-rep-2'],
          message: 'Combined Solo 1 + Solo 2',
        });
        expect(merged.ok).toBe(true);
      } finally {
        await h2.dispose(false);
      }

      const h3 = createDesktopPr4Harness({ dbPath });
      try {
        const rq3 = wireSoloQueue(h3, leadQueueAfterRestart);
        const cancelMerged = await rq3.cancel({ ...soloIdentity, queuedMessageId: 'solo-rep-1' });
        expect(cancelMerged.ok).toBe(false);
        if (!cancelMerged.ok) expect(cancelMerged.errorCode).toBe('LAST_REPORT');
      } finally {
        await h3.dispose(true);
      }
    } finally {
      await h1.dispose(false);
    }
  });

  describe('PR 5 Desktop lifecycle boundaries', () => {
    const settleUntil = async (check: () => boolean, label: string, timeoutMs = 5_000) => {
      const deadline = performance.now() + timeoutMs;
      while (!check()) {
        if (performance.now() > deadline) {
          throw new Error(`condition not reached: ${label}`);
        }
        await new Promise((resolve) => setImmediate(resolve));
      }
    };

    const setupPair = async (h: ReturnType<typeof createDesktopPr4Harness>, suffix: string) => {
      const teamId = `team-dlb-${suffix}`;
      const lead = `lead-dlb-${suffix}`;
      const sender = `sender-dlb-${suffix}`;
      const receiver = `receiver-dlb-${suffix}`;
      seedTeam(h.rawDb, teamId, lead, [
        { workerId: `w1-dlb-${suffix}`, sessionId: sender, label: 'One' },
        { workerId: `w2-dlb-${suffix}`, sessionId: receiver, label: 'Two' },
      ]);
      const connected = await h.hub.setTeamLinks({
        teamId,
        actor: 'lead',
        changes: [{ memberASessionId: sender, memberBSessionId: receiver, action: 'connect' }],
      });
      expect(connected.ok).toBe(true);
      const assign = async (message: string) => {
        const prev = (h.deliveredTurns.get(sender) ?? []).length;
        const sent = await h.team.sendToWorker({ callerLeadSessionId: lead, targetSessionId: sender, message });
        expect(sent.ok).toBe(true);
        await settleUntil(() => (h.deliveredTurns.get(sender) ?? []).length > prev, `assign ${suffix}`);
        return h.deliveredTurns.get(sender)!.at(-1)!.clientId;
      };
      const statusOf = (aid: string) =>
        h.team.getWorkerPendingLeadAssignments(sender).find((r) => r.assignmentId === aid)?.status ?? 'absent';
      const leadReceipts = () => (h.deliveredTurns.get(lead) ?? []).map((t) => t.text);
      const msgRow = (id: string) =>
        h.rawDb
          .prepare(`SELECT delivery_status, error_code, void_notified_at FROM orca_team_messages WHERE id = ?`)
          .get(id) as { delivery_status: string; error_code: string | null; void_notified_at: number | null };
      const leadRowCount = () =>
        (h.rawDb.prepare(`SELECT COUNT(*) AS cnt FROM messages WHERE session_id = ? AND role = 'user'`).get(lead) as { cnt: number }).cnt;
      return { teamId, lead, sender, receiver, workerId: `w1-dlb-${suffix}`, assign, statusOf, leadReceipts, msgRow, leadRowCount };
    };

    for (const mode of ['remove', 'stop', 'disconnect', 'disconnectBusyLead'] as const) {
      it(`settles a question withdrawn before the turn ends (${mode})`, async () => {
        const h = createDesktopPr4Harness();
        disposers.push(() => h.dispose());
        const s = await setupPair(h, `bw-${mode}`);
        h.busySessions.add(s.receiver);
        const a = await s.assign('ASSIGNMENT_A');
        const q = await h.hub.sendPeerMessage({
          senderSessionId: s.sender,
          recipientSessionId: s.receiver,
          requestId: `q-bw-${mode}`,
          body: 'QUESTION_A',
          messageKind: 'request',
          expectsReply: true,
          assignmentId: a,
        });
        expect(q.ok && q.dispatchMode === 'queued').toBe(true);
        if (!q.ok) throw new Error('expected queued');

        const expectedNoticeId = mode.startsWith('disconnect')
          ? `orca-peer-void:${q.message.id}`
          : `orca-peer-removed:${q.message.id}`;
        if (mode === 'remove') {
          h.coordinator.remove(s.receiver, q.message.id);
        } else if (mode === 'stop') {
          h.coordinator.stop(s.receiver, { keepQueue: false });
        } else {
          const disc = await h.hub.setTeamLinks({
            teamId: s.teamId,
            actor: 'lead',
            changes: [{ memberASessionId: s.sender, memberBSessionId: s.receiver, action: 'disconnect' }],
          });
          expect(disc.ok).toBe(true);
        }
        await settleUntil(
          () => h.coordinator.getQueueControlSnapshot(s.sender).pendingQueue.some((i) => i.clientId === expectedNoticeId),
          `queued notice ${mode}`,
        );

        await h.completeTurn(s.sender, '我还在等同伴答复，尚未完成。');
        await settleUntil(
          () => (h.deliveredTurns.get(s.sender) ?? []).length === 2,
          `turn 2 woken by ${expectedNoticeId}`,
        );
        expect(h.deliveredTurns.get(s.sender)!.at(-1)!.clientId).toBe(expectedNoticeId);
        expect(s.statusOf(a)).toBe('waiting_peer');
        expect(h.team.hasPendingWorkerReport(s.sender)).toBe(true);
        expect(s.leadReceipts()).toHaveLength(0);
        expect(h.coordinator.getQueueControlSnapshot(s.lead).pendingQueue).toHaveLength(0);
        expect(s.leadRowCount()).toBe(0);

        if (mode === 'disconnectBusyLead') {
          h.busySessions.add(s.lead);
        }
        await h.completeTurn(s.sender, 'FINISHED_A');
        if (mode === 'disconnectBusyLead') {
          await settleUntil(
            () => h.coordinator.getQueueControlSnapshot(s.lead).pendingQueue.length === 1,
            'queued final report on busy lead',
          );
          expect(s.leadReceipts()).toHaveLength(0);
          h.finishLeadTurn(s.lead);
        }
        await settleUntil(() => s.leadReceipts().length === 1, `lead final receipt ${mode}`);
        expect(s.leadReceipts()[0]).toContain('FINISHED_A');
        expect(s.leadReceipts()[0]).not.toContain('尚未完成');
        expect(s.statusOf(a)).toBe('settled');
        expect(h.team.hasPendingWorkerReport(s.sender)).toBe(false);
        expect(h.coordinator.getQueueControlSnapshot(s.lead).pendingQueue).toHaveLength(0);
        expect(s.leadRowCount()).toBe(1);
      });
    }

    it('retries a transient void notice failure on turn finish', async () => {
      let failNoticeOnce = true;
      const h = createDesktopPr4Harness({
        pendingConfirmationRetryMs: 60_000,
        onDispatchHostNotice: ({ clientId }) => {
          if (failNoticeOnce && clientId.startsWith('orca-peer-void:')) {
            failNoticeOnce = false;
            return {
              ok: false,
              dispatchOutcome: {
                kind: 'host-send',
                code: 'SEND_FAILED',
                accepted: false,
                message: 'simulated transient notice failure',
                source: 'test',
                context: 'test',
              },
            };
          }
          return undefined;
        },
      });
      disposers.push(() => h.dispose());
      const s = await setupPair(h, 'void-transient');
      h.busySessions.add(s.receiver);
      const a = await s.assign('ASSIGNMENT_A');
      const q = await h.hub.sendPeerMessage({
        senderSessionId: s.sender,
        recipientSessionId: s.receiver,
        requestId: 'q-void-trans',
        body: 'QUESTION_A',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: a,
      });
      if (!q.ok) throw new Error('expected queued');
      const disc = await h.hub.setTeamLinks({
        teamId: s.teamId,
        actor: 'lead',
        changes: [{ memberASessionId: s.sender, memberBSessionId: s.receiver, action: 'disconnect' }],
      });
      expect(disc.ok).toBe(true);
      expect(s.msgRow(q.message.id).void_notified_at).toBeNull();
      await h.completeTurn(s.sender, '我还在等同伴答复，尚未完成。');
      await settleUntil(
        () => (h.deliveredTurns.get(s.sender) ?? []).length === 2,
        'retry emit void notice on turn finish',
      );
      expect(s.statusOf(a)).toBe('waiting_peer');
      expect(s.leadReceipts()).toHaveLength(0);
      await h.completeTurn(s.sender, 'FINISHED_A');
      await settleUntil(() => s.leadReceipts().length === 1, 'lead receipt after transient void');
      expect(s.leadReceipts()[0]).toContain('FINISHED_A');
      expect(s.statusOf(a)).toBe('settled');
      expect(h.team.hasPendingWorkerReport(s.sender)).toBe(false);
    });

    for (const order of ['removeBeforeExplicitIdleLead', 'removeBeforeExplicitBusyLead', 'explicitBeforeRemove'] as const) {
      it(`settles removed questions around an explicit report (${order})`, async () => {
        const h = createDesktopPr4Harness();
        disposers.push(() => h.dispose());
        const s = await setupPair(h, `exp-${order}`);
        h.busySessions.add(s.receiver);
        if (order === 'removeBeforeExplicitBusyLead') h.busySessions.add(s.lead);
        const a = await s.assign('ASSIGNMENT_A');
        const q = await h.hub.sendPeerMessage({
          senderSessionId: s.sender,
          recipientSessionId: s.receiver,
          requestId: `q-${order}`,
          body: 'QUESTION_A',
          messageKind: 'request',
          expectsReply: true,
          assignmentId: a,
        });
        if (!q.ok) throw new Error('expected queued');

        if (order === 'explicitBeforeRemove') {
          const exp = await h.explicitReportToLead({
            workerSessionId: s.sender,
            workerId: s.workerId,
            leadSessionId: s.lead,
            message: 'FINISHED_A_EXPLICIT',
            assignmentId: a,
          });
          expect(exp.ok).toBe(true);
          h.coordinator.remove(s.receiver, q.message.id);
          await settleUntil(() => s.msgRow(q.message.id).delivery_status === 'rejected', 'converged after explicit');
          await settleUntil(() => s.msgRow(q.message.id).void_notified_at !== null, 'marked notified without wake');
          await h.completeTurn(s.sender, 'Done explicitly.');
          expect(h.coordinator.getQueueControlSnapshot(s.sender).pendingQueue).toHaveLength(0);
          expect(h.deliveredTurns.get(s.sender)).toHaveLength(1);
          expect(s.leadReceipts()).toHaveLength(1);
          expect(s.leadReceipts()[0]).toContain('FINISHED_A_EXPLICIT');
          expect(s.statusOf(a)).toBe('settled');
          expect(h.team.hasPendingWorkerReport(s.sender)).toBe(false);
        } else {
          h.coordinator.remove(s.receiver, q.message.id);
          await settleUntil(
            () => h.coordinator.getQueueControlSnapshot(s.sender).pendingQueue.some((i) => i.clientId === `orca-peer-removed:${q.message.id}`),
            `queued removed notice ${order}`,
          );
          const exp = await h.explicitReportToLead({
            workerSessionId: s.sender,
            workerId: s.workerId,
            leadSessionId: s.lead,
            message: 'FINISHED_A_EXPLICIT',
            assignmentId: a,
          });
          expect(exp.ok).toBe(true);
          await h.completeTurn(s.sender, 'Done explicitly.');
          await settleUntil(() => (h.deliveredTurns.get(s.sender) ?? []).length === 2, `notice turn 2 ${order}`);
          await h.completeTurn(s.sender, 'Already reported A.');
          if (order === 'removeBeforeExplicitBusyLead') {
            h.finishLeadTurn(s.lead);
          }
          await settleUntil(() => s.leadReceipts().length === 1, `lead explicit receipt ${order}`);
          expect(s.leadReceipts()).toHaveLength(1);
          expect(s.leadReceipts()[0]).toContain('FINISHED_A_EXPLICIT');
          expect(h.coordinator.getQueueControlSnapshot(s.lead).pendingQueue).toHaveLength(0);
          expect(s.statusOf(a)).toBe('settled');
          expect(h.team.hasPendingWorkerReport(s.sender)).toBe(false);
        }
      });
    }

    for (const op of ['removeAfterWait', 'stopAfterWait'] as const) {
      it(`wakes the sender in order after a post-wait withdrawal (${op})`, async () => {
        const h = createDesktopPr4Harness();
        disposers.push(() => h.dispose());
        const s = await setupPair(h, op);
        h.busySessions.add(s.receiver);
        const a = await s.assign('ASSIGNMENT_A');
        const q = await h.hub.sendPeerMessage({
          senderSessionId: s.sender,
          recipientSessionId: s.receiver,
          requestId: `q-${op}`,
          body: 'QUESTION_A',
          messageKind: 'request',
          expectsReply: true,
          assignmentId: a,
        });
        if (!q.ok) throw new Error('expected queued');
        await h.completeTurn(s.sender, 'Waiting on Two.');
        expect(s.statusOf(a)).toBe('waiting_peer');
        expect(h.team.hasPendingWorkerReport(s.sender)).toBe(true);

        const b = await s.assign('UNRELATED_ASSIGNMENT_B');
        expect(b).not.toBe(a);
        if (op === 'removeAfterWait') {
          h.coordinator.remove(s.receiver, q.message.id);
        } else {
          h.coordinator.stop(s.receiver, { keepQueue: false });
        }
        await settleUntil(
          () => h.coordinator.getQueueControlSnapshot(s.sender).pendingQueue.some((i) => i.clientId === `orca-peer-removed:${q.message.id}`),
          `removed notice queued during B (${op})`,
        );
        await h.completeTurn(s.sender, 'RESULT_B');
        await settleUntil(() => (h.deliveredTurns.get(s.sender) ?? []).length === 3, `woken after B (${op})`);
        expect(s.statusOf(b)).toBe('settled');
        expect(s.statusOf(a)).toBe('waiting_peer');
        expect(h.deliveredTurns.get(s.sender)!.at(-1)!.clientId).toBe(`orca-peer-removed:${q.message.id}`);

        h.finishLeadTurn(s.lead);
        await h.completeTurn(s.sender, 'FINISHED_A');
        await settleUntil(() => s.leadReceipts().length === 2, `both B and A delivered (${op})`);
        expect(s.leadReceipts()[0]).toContain('RESULT_B');
        expect(s.leadReceipts()[0]).not.toContain('FINISHED_A');
        expect(s.leadReceipts()[1]).toContain('FINISHED_A');
        expect(s.leadReceipts()[1]).not.toContain('RESULT_B');
        expect(s.statusOf(a)).toBe('settled');
        expect(h.team.hasPendingWorkerReport(s.sender)).toBe(false);

        const formalDisc = await h.hub.setTeamLinks({
          teamId: s.teamId,
          actor: 'lead',
          changes: [{ memberASessionId: s.sender, memberBSessionId: s.receiver, action: 'disconnect' }],
        });
        expect(formalDisc.ok).toBe(true);
        if (formalDisc.ok) expect(formalDisc.voidedMessages).toHaveLength(0);
        expect((h.deliveredTurns.get(s.sender) ?? []).some((t) => t.clientId.startsWith('orca-peer-void:'))).toBe(false);
      });
    }

    it('recovers a withdrawn question after restart', async () => {
      const h1 = createDesktopPr4Harness({ skipPeerDiscardReconcile: true });
      const dbPath = h1.dbPath;
      const tempDir = h1.tempDir;
      const s = await setupPair(h1, 'restart-tomb');
      h1.busySessions.add(s.receiver);
      const a = await s.assign('ASSIGNMENT_A');
      const q = await h1.hub.sendPeerMessage({
        senderSessionId: s.sender,
        recipientSessionId: s.receiver,
        requestId: 'q-restart-tomb',
        body: 'QUESTION_A',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: a,
      });
      if (!q.ok) throw new Error('expected queued');
      await h1.completeTurn(s.sender, 'Waiting before crash.');
      expect(s.statusOf(a)).toBe('waiting_peer');
      h1.coordinator.remove(s.receiver, q.message.id);
      await awaitAgentInputQueueSnapshotPersistence(s.receiver);
      await settleUntil(
        () =>
          (
            h1.rawDb
              .prepare(`SELECT COUNT(*) AS cnt FROM messages WHERE session_id = ? AND client_id = ? AND role = 'message_tombstone'`)
              .get(s.receiver, q.message.id) as { cnt: number }
          ).cnt === 1,
        'tombstone written before crash',
      );
      expect(s.msgRow(q.message.id).delivery_status).toBe('queued');
      h1.hub.dispose();
      await h1.dispose(true);

      const h2 = createDesktopPr4Harness({ dbPath });
      try {
        const rec2 = await h2.hub.recoverPeerCollabOnStartup({ teamId: s.teamId });
        expect(rec2.notifiedWaitKeys).toContain(q.message.id);
        await settleUntil(() => (h2.deliveredTurns.get(s.sender) ?? []).length === 1, 'sender woken on cold restart');
        expect(h2.deliveredTurns.get(s.sender)![0]!.clientId).toBe(`orca-peer-removed:${q.message.id}`);
        const rowAfterRec = h2.rawDb
          .prepare(`SELECT delivery_status, error_code, void_notified_at FROM orca_team_messages WHERE id = ?`)
          .get(q.message.id) as { delivery_status: string; error_code: string | null; void_notified_at: number | null };
        expect(rowAfterRec.delivery_status).toBe('rejected');
        expect(rowAfterRec.error_code).toBe('DELIVERY_REMOVED');
        expect(rowAfterRec.void_notified_at).not.toBeNull();
        await h2.completeTurn(s.sender, 'FINISHED_A_AFTER_RESTART');
        await settleUntil(() => (h2.deliveredTurns.get(s.lead) ?? []).length === 1, 'lead receipt after restart');
        expect(h2.deliveredTurns.get(s.lead)![0]!.text).toContain('FINISHED_A_AFTER_RESTART');
        expect(h2.team.hasPendingWorkerReport(s.sender)).toBe(false);
        h2.hub.dispose();
      } finally {
        await h2.dispose(true);
      }

      const h3 = createDesktopPr4Harness({ dbPath });
      try {
        const rec3 = await h3.hub.recoverPeerCollabOnStartup({ teamId: s.teamId });
        expect(rec3.notifiedWaitKeys).not.toContain(q.message.id);
        expect(h3.deliveredTurns.get(s.sender) ?? []).toHaveLength(0);
        expect(h3.deliveredTurns.get(s.lead) ?? []).toHaveLength(0);
        h3.hub.dispose();
      } finally {
        await h3.dispose(true);
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('settles after the sender discards the withdrawal notice across restart', async () => {
      const h1 = createDesktopPr4Harness();
      const dbPath = h1.dbPath;
      const tempDir = h1.tempDir;
      const s = await setupPair(h1, 'sender-removes-notice');
      h1.busySessions.add(s.receiver);
      const a = await s.assign('ASSIGNMENT_A');
      const q = await h1.hub.sendPeerMessage({
        senderSessionId: s.sender,
        recipientSessionId: s.receiver,
        requestId: 'q-srn',
        body: 'QUESTION_A',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: a,
      });
      if (!q.ok) throw new Error('expected queued');
      const noticeCid = `orca-peer-removed:${q.message.id}`;
      h1.coordinator.remove(s.receiver, q.message.id);
      await settleUntil(
        () => h1.coordinator.getQueueControlSnapshot(s.sender).pendingQueue.some((i) => i.clientId === noticeCid),
        'notice queued on sender',
      );
      h1.coordinator.remove(s.sender, noticeCid);
      await awaitAgentInputQueueSnapshotPersistence(s.sender);
      await h1.completeTurn(s.sender, 'FINISHED_WITHOUT_NOTICE');
      await settleUntil(() => s.leadReceipts().length === 1, 'settled after sender discarded notice');
      h1.hub.dispose();
      await h1.dispose(true);

      const h2 = createDesktopPr4Harness({ dbPath });
      try {
        const rec = await h2.hub.recoverPeerCollabOnStartup({ teamId: s.teamId });
        expect(rec.notifiedWaitKeys).not.toContain(q.message.id);
        expect(h2.deliveredTurns.get(s.sender) ?? []).toHaveLength(0);
        h2.hub.dispose();
      } finally {
        await h2.dispose(true);
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('keeps cross-turn self-cancel reminders exact', async () => {
      const h = createDesktopPr4Harness();
      disposers.push(() => h.dispose());
      const s = await setupPair(h, 'cancel-later-turn-b');
      h.busySessions.add(s.receiver);
      const a = await s.assign('ASSIGNMENT_A');
      const qA = await h.hub.sendPeerMessage({
        senderSessionId: s.sender,
        recipientSessionId: s.receiver,
        requestId: 'q-cltb-a',
        body: 'QUESTION_A',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: a,
      });
      if (!qA.ok) throw new Error('expected qA queued');
      await h.completeTurn(s.sender, 'Waiting for A.');
      expect(s.statusOf(a)).toBe('waiting_peer');

      const c = await s.assign('ASSIGNMENT_C');
      const qC = await h.hub.sendPeerMessage({
        senderSessionId: s.sender,
        recipientSessionId: s.receiver,
        requestId: 'q-cltb-c',
        body: 'QUESTION_C',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: c,
      });
      if (!qC.ok) throw new Error('expected qC queued');
      await h.completeTurn(s.sender, 'Waiting for C.');
      expect(s.statusOf(c)).toBe('waiting_peer');

      const b = await s.assign('UNRELATED_ASSIGNMENT_B');
      const cancelled = await h.hub.cancelPeerQueuedMessage({
        callerSessionId: s.sender,
        targetSessionId: s.receiver,
        messageId: qA.message.id,
      });
      expect(cancelled.ok).toBe(true);
      await h.completeTurn(s.sender, 'RESULT_B');
      await settleUntil(() => s.leadReceipts().length === 1, 'lead received B');
      expect(s.statusOf(b)).toBe('settled');
      expect(s.statusOf(a)).toBe('reminded');
      expect(s.statusOf(c)).toBe('waiting_peer');
      expect(h.team.hasPendingWorkerReport(s.sender)).toBe(true);
      expect(h.coordinator.getQueueControlSnapshot(s.lead).pendingQueue).toHaveLength(1);
      h.finishLeadTurn(s.lead);
      await settleUntil(() => s.leadReceipts().length === 2, 'lead drained reminder for A');
      expect(s.leadReceipts()[0]).toContain('worker 已完成');
      expect(s.leadReceipts()[0]).toContain('RESULT_B');
      expect(s.leadReceipts()[1]).toContain('[Auto-bridged reminder:');
      expect(s.leadReceipts()[1]).toContain(a);
      expect(s.leadReceipts()[1]).toContain('not marked completed');
      expect(s.leadReceipts()[1]).not.toContain('worker 已完成');
      expect(s.leadReceipts()[1]).not.toContain('RESULT_B');
      expect(s.leadReceipts()[1]).not.toContain(c);

      const d = await s.assign('UNRELATED_ASSIGNMENT_D');
      const cancelledC = await h.hub.cancelPeerQueuedMessage({
        callerSessionId: s.sender,
        targetSessionId: s.receiver,
        messageId: qC.message.id,
      });
      expect(cancelledC.ok).toBe(true);
      const qC2 = await h.hub.sendPeerMessage({
        senderSessionId: s.sender,
        recipientSessionId: s.receiver,
        requestId: 'q-cltb-c2',
        body: 'QUESTION_C_REPLACEMENT',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: c,
      });
      expect(qC2.ok && qC2.dispatchMode === 'queued').toBe(true);
      h.finishLeadTurn(s.lead);
      await h.completeTurn(s.sender, 'RESULT_D');
      await settleUntil(() => s.leadReceipts().length === 3, 'lead received D');
      expect(s.statusOf(d)).toBe('settled');
      expect(s.statusOf(c)).toBe('waiting_peer');
      expect(h.coordinator.getQueueControlSnapshot(s.lead).pendingQueue).toHaveLength(0);

      const e = await s.assign('UNRELATED_ASSIGNMENT_E');
      if (!qC2.ok) throw new Error('expected qC2');
      expect(
        (await h.hub.cancelPeerQueuedMessage({
          callerSessionId: s.sender,
          targetSessionId: s.receiver,
          messageId: qC2.message.id,
        })).ok,
      ).toBe(true);
      h.finishLeadTurn(s.lead);
      await h.completeTurn(s.sender, 'RESULT_E');
      await settleUntil(() => s.statusOf(c) === 'reminded', 'C reminded after final cancel');
      expect(s.statusOf(e)).toBe('settled');
      expect(h.team.hasPendingWorkerReport(s.sender)).toBe(false);
    });

    it('respects pause, stop, and idle controls', async () => {
      const h = createDesktopPr4Harness();
      disposers.push(() => h.dispose());
      const s = await setupPair(h, 'controls');
      h.busySessions.add(s.receiver);

      const a1 = await s.assign('SAME_TURN_CANCEL');
      const q1 = await h.hub.sendPeerMessage({
        senderSessionId: s.sender,
        recipientSessionId: s.receiver,
        requestId: 'q-ctrl-1',
        body: 'Q1',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: a1,
      });
      if (!q1.ok) throw new Error('expected q1');
      expect((await h.hub.cancelPeerQueuedMessage({ callerSessionId: s.sender, targetSessionId: s.receiver, messageId: q1.message.id })).ok).toBe(true);
      await h.completeTurn(s.sender, 'FINISHED_A1');
      await settleUntil(() => s.leadReceipts().length === 1, 'same-turn cancel settled');
      expect(s.statusOf(a1)).toBe('settled');
      expect(s.leadReceipts()[0]).toContain('FINISHED_A1');
      h.finishLeadTurn(s.lead);

      const a2 = await s.assign('PAUSE_AND_HOLD');
      const q2 = await h.hub.sendPeerMessage({
        senderSessionId: s.sender,
        recipientSessionId: s.receiver,
        requestId: 'q-ctrl-2',
        body: 'Q2',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: a2,
      });
      if (!q2.ok) throw new Error('expected q2');
      await h.completeTurn(s.sender, 'Waiting on paused receiver.');
      expect(s.statusOf(a2)).toBe('waiting_peer');
      h.coordinator.stop(s.receiver, { keepQueue: true, pauseQueue: true });
      await awaitAgentInputQueueSnapshotPersistence(s.receiver);
      expect(s.msgRow(q2.message.id).delivery_status).toBe('queued');
      expect(
        (
          h.rawDb
            .prepare(`SELECT COUNT(*) AS cnt FROM messages WHERE session_id = ? AND client_id = ? AND role = 'message_tombstone'`)
            .get(s.receiver, q2.message.id) as { cnt: number }
        ).cnt,
      ).toBe(0);
      expect(s.statusOf(a2)).toBe('waiting_peer');

      h.busySessions.add(s.sender);
      await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: s.sender,
        rawContent: 'Held sender placeholder',
        initialTaskClientId: 'sender-pause-placeholder',
        source: 'lead',
        senderLabel: 'Lead',
        workerId: s.workerId,
        meta: { source: 'test/pause-placeholder', context: 'pause' },
      });
      h.busySessions.delete(s.sender);
      h.coordinator.stop(s.sender, { keepQueue: true, pauseQueue: true });
      expect(h.coordinator.isQueuePaused(s.sender)).toBe(true);
      h.coordinator.remove(s.receiver, q2.message.id);
      await settleUntil(
        () => h.coordinator.getQueueControlSnapshot(s.sender).pendingQueue.some((i) => i.clientId === `orca-peer-removed:${q2.message.id}`),
        'removed notice queued on paused sender without waking',
      );
      expect(h.deliveredTurns.get(s.sender)).toHaveLength(2);
      h.coordinator.remove(s.sender, 'sender-pause-placeholder');
      h.coordinator.resume(s.sender);
      await settleUntil(() => (h.deliveredTurns.get(s.sender) ?? []).length === 3, 'paused sender woke after resume');
      await h.completeTurn(s.sender, 'FINISHED_A2_AFTER_RESUME');
      await settleUntil(() => s.leadReceipts().length === 2, 'A2 settled after resume');
      expect(s.statusOf(a2)).toBe('settled');
      h.finishLeadTurn(s.lead);

      const a3 = await s.assign('IDLE_ABANDON');
      const q3 = await h.hub.sendPeerMessage({
        senderSessionId: s.sender,
        recipientSessionId: s.receiver,
        requestId: 'q-ctrl-3',
        body: 'Q3',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: a3,
      });
      if (!q3.ok) throw new Error('expected q3');
      await h.completeTurn(s.sender, 'Waiting before idle.');
      expect(s.statusOf(a3)).toBe('waiting_peer');
      expect((await h.team.idleWorker({ callerLeadSessionId: s.lead, workerId: s.workerId })).ok).toBe(true);
      expect(h.team.hasPendingWorkerReport(s.sender)).toBe(false);
      const turnsBeforeIdleRemove = (h.deliveredTurns.get(s.sender) ?? []).length;
      h.coordinator.remove(s.receiver, q3.message.id);
      await settleUntil(() => s.msgRow(q3.message.id).void_notified_at !== null, 'abandoned idle worker skipped wake');
      expect(h.deliveredTurns.get(s.sender)).toHaveLength(turnsBeforeIdleRemove);
      expect(s.leadReceipts()).toHaveLength(2);

      const a4 = await s.assign('MANUAL_STOP_ABANDON');
      const q4 = await h.hub.sendPeerMessage({
        senderSessionId: s.sender,
        recipientSessionId: s.receiver,
        requestId: 'q-ctrl-4',
        body: 'Q4',
        messageKind: 'request',
        expectsReply: true,
        assignmentId: a4,
      });
      if (!q4.ok) throw new Error('expected q4');
      h.manualInterrupts.set(s.sender, { markedAt: Date.now(), reason: 'user_stop' });
      await h.completeTurn(s.sender, 'Aborted by user stop');
      expect(h.team.hasPendingWorkerReport(s.sender)).toBe(false);
      const turnsBeforeStopRemove = (h.deliveredTurns.get(s.sender) ?? []).length;
      h.coordinator.remove(s.receiver, q4.message.id);
      await settleUntil(() => s.msgRow(q4.message.id).void_notified_at !== null, 'abandoned stopped worker skipped wake');
      expect(h.deliveredTurns.get(s.sender)).toHaveLength(turnsBeforeStopRemove);
      expect(s.leadReceipts()).toHaveLength(2);
    });
  });

  describe('4.06 partial revision regression: never clears unaddressed corrections', () => {
    const setupScenario = async (teamId: string) => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `orca-pr5-partial-${teamId}-`));
      const dbPath = path.join(tempDir, 'partial.sqlite');
      disposers.push(async () => {
        fs.rmSync(tempDir, { recursive: true, force: true });
      });
      const h = createDesktopPr4Harness({ dbPath });
      disposers.push(() => h.dispose(true));
      const lead = `lead-${teamId}`;
      const rep = `rep-${teamId}`;
      const lin = `lin-${teamId}`;
      const win = `win-${teamId}`;
      const rev = `rev-${teamId}`;
      seedTeam(h.rawDb, teamId, lead, [
        { workerId: 'w-rep', sessionId: rep, label: 'TotalQA' },
        { workerId: 'w-lin', sessionId: lin, label: 'LinuxQA' },
        { workerId: 'w-win', sessionId: win, label: 'WindowsQA' },
        { workerId: 'w-rev', sessionId: rev, label: 'Reviewer' },
      ]);
      for (const [a, b] of [
        [rep, lin],
        [rep, win],
        [rep, rev],
      ] as const) {
        const lk = await h.hub.setTeamLinks({
          teamId,
          actor: 'user',
          changes: [{ memberASessionId: a, memberBSessionId: b, action: 'connect' }],
        });
        expect(lk.ok).toBe(true);
      }
      const drain = async () => {
        await settleUntil(
          async () => {
            if (h.busySessions.has(rep)) {
              await h.completeTurn(rep, 'Ack rep');
              return false;
            }
            if (h.busySessions.has(lead)) {
              h.finishLeadTurn(lead);
              return false;
            }
            return (
              h.coordinator.getQueueControlSnapshot(rep).pendingQueue.length === 0
              && h.coordinator.getQueueControlSnapshot(lead).pendingQueue.length === 0
            );
          },
          `drain ${teamId}`,
        );
      };
      const sendPeer = async (
        from: string,
        requestId: string,
        body: string,
        extra: { messageKind?: 'notice' | 'correction'; correctsMessageId?: string } = {},
      ) => {
        const res = await h.hub.sendPeerMessage({
          senderSessionId: from,
          recipientSessionId: rep,
          requestId,
          body,
          messageKind: extra.messageKind ?? 'notice',
          expectsReply: false,
          ...(extra.correctsMessageId ? { correctsMessageId: extra.correctsMessageId } : {}),
        });
        expect(res.ok).toBe(true);
        if (!res.ok) throw new Error(res.message);
        await drain();
        return res.message.id;
      };
      const mLin = await sendPeer(lin, `${teamId}-lin-1`, 'Linux 49/50');
      const mWin = await sendPeer(win, `${teamId}-win-1`, 'Windows 19/20');
      const mOther = await sendPeer(rev, `${teamId}-rev-1`, 'Reviewer check');
      const r1 = await h.hub.recordLeadReportAdoption({
        teamId,
        reporterSessionId: rep,
        leadSessionId: lead,
        reportId: 'R1',
        adoptedMessageIds: [mLin, mWin],
        summary: 'R1 Linux and Windows',
      });
      if (!r1.ok) throw new Error(r1.message);
      const cLin = await sendPeer(lin, `${teamId}-clin-1`, 'Linux corrected 47/50', {
        messageKind: 'correction',
        correctsMessageId: mLin,
      });
      await settleUntil(
        () =>
          (h.deliveredTurns.get(lead) ?? []).filter((t) => t.clientId.startsWith('orca-peer-review:')).length === 1
          && (h.deliveredTurns.get(rep) ?? []).filter((t) => t.clientId.startsWith('orca-peer-review:')).length === 1,
        `cLin notices delivered for ${teamId}`,
      );
      await drain();
      const cWin = await sendPeer(win, `${teamId}-cwin-1`, 'Windows corrected 18/20', {
        messageKind: 'correction',
        correctsMessageId: mWin,
      });
      await settleUntil(
        () =>
          (h.deliveredTurns.get(lead) ?? []).filter((t) => t.clientId.startsWith('orca-peer-review:')).length === 2
          && (h.deliveredTurns.get(rep) ?? []).filter((t) => t.clientId.startsWith('orca-peer-review:')).length === 2,
        `cWin notices delivered for ${teamId}`,
      );
      await drain();
      const noticeCounts = (harness: ReturnType<typeof createDesktopPr4Harness> = h) => ({
        lead: (harness.deliveredTurns.get(lead) ?? []).filter((t) => t.clientId.startsWith('orca-peer-review:')).length,
        reporter: (harness.deliveredTurns.get(rep) ?? []).filter((t) => t.clientId.startsWith('orca-peer-review:')).length,
      });
      return { dbPath, h, teamId, lead, rep, lin, win, rev, mLin, mWin, mOther, cLin, cWin, r1Id: r1.message.id, sendPeer, drain, noticeCounts };
    };

    it('clears both corrections when the revision adopts both', async () => {
      const s = await setupScenario('d-pr-both');
      const r2 = await s.h.hub.recordLeadReportAdoption({
        teamId: s.teamId,
        reporterSessionId: s.rep,
        leadSessionId: s.lead,
        reportId: 'R2',
        adoptedMessageIds: [s.cLin, s.cWin],
        correctsMessageId: s.r1Id,
        summary: 'R2 addresses both',
      });
      if (!r2.ok) throw new Error(r2.message);
      const rev = await s.h.hub.listPendingReportReviews({ teamId: s.teamId, reportId: 'R1' });
      expect(rev.reviews[0]?.pendingCorrections).toHaveLength(0);
      expect(rev.reviews[0]?.resolvedByReportId).toBe(r2.message.id);
      expect(s.noticeCounts()).toEqual({ lead: 2, reporter: 2 });
    });

    it('keeps an omitted correction pending across restart until a later revision adopts it', async () => {
      const s = await setupScenario('d-pr-omit');
      const r2 = await s.h.hub.recordLeadReportAdoption({
        teamId: s.teamId,
        reporterSessionId: s.rep,
        leadSessionId: s.lead,
        reportId: 'R2',
        adoptedMessageIds: [s.cLin],
        correctsMessageId: s.r1Id,
        summary: 'R2 addresses Linux only, omits Windows',
      });
      if (!r2.ok) throw new Error(r2.message);
      const afterR2 = await s.h.hub.listPendingReportReviews({ teamId: s.teamId });
      expect(afterR2.reviews.find((r) => r.report.requestId === 'R1')?.pendingCorrections.map((c) => c.id)).toEqual([s.cWin]);
      expect(afterR2.reviews.find((r) => r.report.requestId === 'R1')?.resolvedByReportId).toBeNull();
      expect(afterR2.reviews.find((r) => r.report.requestId === 'R2')?.pendingCorrections).toHaveLength(0);
      const boardReviews = await s.h.hub.listAuthorizedPendingReportReviews({
        teamId: s.teamId,
        callerSessionId: s.lead,
        callerRole: 'lead',
      });
      expect(boardReviews.ok).toBe(true);
      if (boardReviews.ok) {
        expect(boardReviews.reviews.find((r) => r.report.requestId === 'R1')?.pendingCorrections.map((c) => c.id)).toEqual([s.cWin]);
      }
      expect(s.noticeCounts()).toEqual({ lead: 2, reporter: 2 });

      await s.h.dispose(true);
      const h2 = createDesktopPr4Harness({ dbPath: s.dbPath });
      disposers.push(() => h2.dispose(true));
      const afterRestart = await h2.hub.listPendingReportReviews({ teamId: s.teamId, reportId: 'R1' });
      expect(afterRestart.reviews[0]?.pendingCorrections.map((c) => c.id)).toEqual([s.cWin]);
      expect(afterRestart.reviews[0]?.resolvedByReportId).toBeNull();
      const rec = await h2.hub.recoverPeerCollabOnStartup({ teamId: s.teamId });
      expect(rec.notifiedReviewKeys).toEqual([`${s.r1Id}:${s.cWin}`]);
      expect(s.noticeCounts(h2)).toEqual({ lead: 0, reporter: 0 });

      const r3 = await h2.hub.recordLeadReportAdoption({
        teamId: s.teamId,
        reporterSessionId: s.rep,
        leadSessionId: s.lead,
        reportId: 'R3',
        adoptedMessageIds: [s.cWin],
        correctsMessageId: r2.message.id,
        summary: 'R3 addresses Windows',
      });
      if (!r3.ok) throw new Error(r3.message);
      const afterR3 = await h2.hub.listPendingReportReviews({ teamId: s.teamId, reportId: 'R1' });
      expect(afterR3.reviews[0]?.pendingCorrections).toHaveLength(0);
      expect(afterR3.reviews[0]?.resolvedByReportId).toBe(r3.message.id);
      const flushAfterR3 = await h2.hub.flushPendingReviewNotices({ teamId: s.teamId });
      expect(flushAfterR3.notifiedReviewKeys).toEqual([]);

      const r4Empty = await h2.hub.recordLeadReportAdoption({
        teamId: s.teamId,
        reporterSessionId: s.rep,
        leadSessionId: s.lead,
        reportId: 'R4-empty',
        adoptedMessageIds: [],
        correctsMessageId: r3.message.id,
        summary: 'Empty follow-up should not steal resolvedByReportId',
      });
      expect(r4Empty.ok).toBe(true);
      const afterR4 = await h2.hub.listPendingReportReviews({ teamId: s.teamId, reportId: 'R1' });
      expect(afterR4.reviews[0]?.pendingCorrections).toHaveLength(0);
      expect(afterR4.reviews[0]?.resolvedByReportId).toBe(r3.message.id);
    });

    it('keeps corrections pending after empty or unrelated revisions across restart', async () => {
      const s = await setupScenario('d-pr-empty-unrel');
      const rEmpty = await s.h.hub.recordLeadReportAdoption({
        teamId: s.teamId,
        reporterSessionId: s.rep,
        leadSessionId: s.lead,
        reportId: 'R2-empty',
        adoptedMessageIds: [],
        correctsMessageId: s.r1Id,
        summary: 'Empty revision',
      });
      expect(rEmpty.ok).toBe(true);
      const afterEmpty = await s.h.hub.listPendingReportReviews({ teamId: s.teamId, reportId: 'R1' });
      expect(afterEmpty.reviews[0]?.pendingCorrections.map((c) => c.id)).toEqual([s.cLin, s.cWin]);
      expect(afterEmpty.reviews[0]?.resolvedByReportId).toBeNull();

      const rUnrelated = await s.h.hub.recordLeadReportAdoption({
        teamId: s.teamId,
        reporterSessionId: s.rep,
        leadSessionId: s.lead,
        reportId: 'R3-unrelated',
        adoptedMessageIds: [s.mOther],
        correctsMessageId: s.r1Id,
        summary: 'Unrelated citation',
      });
      expect(rUnrelated.ok).toBe(true);
      const afterUnrel = await s.h.hub.listPendingReportReviews({ teamId: s.teamId, reportId: 'R1' });
      expect(afterUnrel.reviews[0]?.pendingCorrections.map((c) => c.id)).toEqual([s.cLin, s.cWin]);
      expect(afterUnrel.reviews[0]?.resolvedByReportId).toBeNull();
      expect(s.noticeCounts()).toEqual({ lead: 2, reporter: 2 });

      await s.h.dispose(true);
      const h2 = createDesktopPr4Harness({ dbPath: s.dbPath });
      disposers.push(() => h2.dispose(true));
      const afterRestart = await h2.hub.listPendingReportReviews({ teamId: s.teamId, reportId: 'R1' });
      expect(afterRestart.reviews[0]?.pendingCorrections.map((c) => c.id)).toEqual([s.cLin, s.cWin]);
      const rec = await h2.hub.recoverPeerCollabOnStartup({ teamId: s.teamId });
      expect(rec.notifiedReviewKeys).toEqual([`${s.r1Id}:${s.cLin}`, `${s.r1Id}:${s.cWin}`]);
      expect(s.noticeCounts(h2)).toEqual({ lead: 0, reporter: 0 });
    });

    it('routes chained corrections to the branch that adopted them', async () => {
      const s = await setupScenario('d-pr-chain');
      const rStale = await s.h.hub.recordLeadReportAdoption({
        teamId: s.teamId,
        reporterSessionId: s.rep,
        leadSessionId: s.lead,
        reportId: 'R2-stale',
        adoptedMessageIds: [s.mLin, s.mWin],
        correctsMessageId: s.r1Id,
        summary: 'Parallel stale sibling',
      });
      expect(rStale.ok).toBe(true);
      await s.drain();
      const rLinOnly = await s.h.hub.recordLeadReportAdoption({
        teamId: s.teamId,
        reporterSessionId: s.rep,
        leadSessionId: s.lead,
        reportId: 'R3-lin',
        adoptedMessageIds: [s.cLin],
        correctsMessageId: s.r1Id,
        summary: 'Linux only',
      });
      if (!rLinOnly.ok) throw new Error(rLinOnly.message);
      await s.drain();

      const leadBeforeChain = (s.h.deliveredTurns.get(s.lead) ?? []).length;
      const cLin2 = await s.sendPeer(s.lin, `${s.teamId}-clin-2`, 'Linux corrected again 46/50', {
        messageKind: 'correction',
        correctsMessageId: s.cLin,
      });
      const leadAfterLin2 = (s.h.deliveredTurns.get(s.lead) ?? [])
        .slice(leadBeforeChain)
        .filter((t) => t.clientId.includes(`:${cLin2}:lead`));
      expect(leadAfterLin2.some((t) => t.text.includes('report_id: R3-lin'))).toBe(true);
      expect(leadAfterLin2.some((t) => t.text.includes('report_id: R1'))).toBe(false);

      const leadBeforeWin2 = (s.h.deliveredTurns.get(s.lead) ?? []).length;
      const cWin2 = await s.sendPeer(s.win, `${s.teamId}-cwin-2`, 'Windows corrected again 17/20', {
        messageKind: 'correction',
        correctsMessageId: s.cWin,
      });
      const leadAfterWin2 = (s.h.deliveredTurns.get(s.lead) ?? [])
        .slice(leadBeforeWin2)
        .filter((t) => t.clientId.includes(`:${cWin2}:lead`));
      expect(leadAfterWin2.some((t) => t.text.includes('report_id: R2-stale'))).toBe(true);
      expect(leadAfterWin2.some((t) => t.text.includes('report_id: R1'))).toBe(false);

      const mid = await s.h.hub.listPendingReportReviews({ teamId: s.teamId });
      expect(mid.reviews.find((r) => r.report.requestId === 'R1')?.pendingCorrections.map((c) => c.id)).toEqual([
        s.cWin,
        cLin2,
        cWin2,
      ]);
      expect(mid.reviews.find((r) => r.report.requestId === 'R3-lin')?.pendingCorrections.map((c) => c.id)).toEqual([cLin2]);

      const rFinal = await s.h.hub.recordLeadReportAdoption({
        teamId: s.teamId,
        reporterSessionId: s.rep,
        leadSessionId: s.lead,
        reportId: 'R4-final',
        adoptedMessageIds: [cLin2, cWin2],
        correctsMessageId: rLinOnly.message.id,
        summary: 'Covers latest Linux and Windows corrections',
      });
      if (!rFinal.ok) throw new Error(rFinal.message);
      const finalState = await s.h.hub.listPendingReportReviews({ teamId: s.teamId });
      expect(finalState.reviews.find((r) => r.report.requestId === 'R1')?.pendingCorrections).toHaveLength(0);
      expect(finalState.reviews.find((r) => r.report.requestId === 'R1')?.resolvedByReportId).toBe(rFinal.message.id);
      expect(finalState.reviews.find((r) => r.report.requestId === 'R3-lin')?.pendingCorrections).toHaveLength(0);
      expect(finalState.reviews.find((r) => r.report.requestId === 'R2-stale')?.pendingCorrections.map((c) => c.id)).toEqual([
        s.cLin,
        s.cWin,
        cLin2,
        cWin2,
      ]);
    });

    it('routes a follow-up correction to the original report when no sibling adopted it', async () => {
      const s = await setupScenario('d-pr-omit-followup');
      const rLinOnly = await s.h.hub.recordLeadReportAdoption({
        teamId: s.teamId,
        reporterSessionId: s.rep,
        leadSessionId: s.lead,
        reportId: 'R2-lin',
        adoptedMessageIds: [s.cLin],
        correctsMessageId: s.r1Id,
        summary: 'Linux only, omits Windows with no stale sibling',
      });
      if (!rLinOnly.ok) throw new Error(rLinOnly.message);
      const leadBeforeWin2 = (s.h.deliveredTurns.get(s.lead) ?? []).length;
      const cWin2 = await s.sendPeer(s.win, `${s.teamId}-cwin-2`, 'Windows follow-up 16/20', {
        messageKind: 'correction',
        correctsMessageId: s.cWin,
      });
      const leadAfterWin2 = (s.h.deliveredTurns.get(s.lead) ?? [])
        .slice(leadBeforeWin2)
        .filter((t) => t.clientId.includes(`:${cWin2}:lead`));
      expect(leadAfterWin2).toHaveLength(1);
      expect(leadAfterWin2[0]!.text).toContain('report_id: R1');
      const mid = await s.h.hub.listPendingReportReviews({ teamId: s.teamId, reportId: 'R1' });
      expect(mid.reviews[0]?.pendingCorrections.map((c) => c.id)).toEqual([s.cWin, cWin2]);
      const r3 = await s.h.hub.recordLeadReportAdoption({
        teamId: s.teamId,
        reporterSessionId: s.rep,
        leadSessionId: s.lead,
        reportId: 'R3-win2',
        adoptedMessageIds: [cWin2],
        correctsMessageId: rLinOnly.message.id,
        summary: 'Covers Windows follow-up',
      });
      if (!r3.ok) throw new Error(r3.message);
      const done = await s.h.hub.listPendingReportReviews({ teamId: s.teamId, reportId: 'R1' });
      expect(done.reviews[0]?.pendingCorrections).toHaveLength(0);
      expect(done.reviews[0]?.resolvedByReportId).toBe(r3.message.id);
    });

    it('tracks sibling corrections of the same message independently', async () => {
      const s = await setupScenario('d-pr-sib');
      const cLinSibling = await s.sendPeer(s.lin, `${s.teamId}-clin-sib`, 'Linux direct sibling 45/50', {
        messageKind: 'correction',
        correctsMessageId: s.mLin,
      });
      const rOlderOnly = await s.h.hub.recordLeadReportAdoption({
        teamId: s.teamId,
        reporterSessionId: s.rep,
        leadSessionId: s.lead,
        reportId: 'R2-older-sib',
        adoptedMessageIds: [s.cLin],
        correctsMessageId: s.r1Id,
        summary: 'Adopts older Linux sibling only',
      });
      expect(rOlderOnly.ok).toBe(true);
      const afterOlder = await s.h.hub.listPendingReportReviews({ teamId: s.teamId, reportId: 'R1' });
      expect(afterOlder.reviews[0]?.pendingCorrections.map((c) => c.id)).toEqual([s.cWin, cLinSibling]);

      const rNewerSib = await s.h.hub.recordLeadReportAdoption({
        teamId: s.teamId,
        reporterSessionId: s.rep,
        leadSessionId: s.lead,
        reportId: 'R3-newer-sib',
        adoptedMessageIds: [cLinSibling],
        correctsMessageId: s.r1Id,
        summary: 'Adopts newer Linux sibling, omits Windows',
      });
      expect(rNewerSib.ok).toBe(true);
      const afterNewer = await s.h.hub.listPendingReportReviews({ teamId: s.teamId, reportId: 'R1' });
      expect(afterNewer.reviews[0]?.pendingCorrections.map((c) => c.id)).toEqual([s.cWin]);
      expect(afterNewer.reviews[0]?.resolvedByReportId).toBeNull();
    });
  });
});
