import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { TurnDispatchRejectedError } from '@cindy/maker-core';
import { afterEach, describe, expect, it } from 'vitest';
import { createModelImageInputUnsupportedError } from '../../../shared/inputError.js';
import {
  isOrcaPeerDeliveryItem,
  type AgentInputQueuedMessage,
  type OrcaPeerDelivery,
} from '../../../shared/agentInputQueue.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import type { DbClient } from '../../localDb/client/DbClient.js';
import {
  awaitAgentInputQueueSnapshotPersistence,
  loadAgentInputQueueSnapshotState,
  readPersistedInputReceiptStates,
  saveAgentInputQueueSnapshot,
  saveCancelledInputDelivery,
} from '../../localDb/agentInputQueueSnapshots.js';
import * as schema from '../../localDb/schema.js';
import { createDbClientForHandle } from '../../localDb/client/createDbClientForHandle.js';
import { AgentInputCoordinator } from '../agent-input-coordinator.desktop.js';
import {
  createOrcaInterAgentDispatcher,
  formatOrcaAgentText,
  formatOrcaPeerAgentText,
} from '../orcaInterAgentDispatcher.js';
import { createOrcaTeamService, type OrcaWorkerRecordSnapshot } from '../orcaTeamService.js';
import {
  evaluateOrcaTurnAttribution,
  resolvePrimaryLeadAssignmentClientId,
} from '../orcaTurnAttribution.js';
import { QUEUE_BATCH_MAX_CHARS, QUEUE_BATCH_SEPARATOR } from '../queuedTurnBatch.js';

async function settleUntil(check: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!check()) {
    if (performance.now() > deadline) throw new Error(`condition not reached: ${label}`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function makeQueuedItem(
  clientId: string,
  text: string,
  overrides: Partial<AgentInputQueuedMessage> = {},
): AgentInputQueuedMessage {
  return {
    clientId,
    text,
    persistedContent: text,
    model: 'claude-sonnet-4-6',
    effort: 'medium',
    permissionMode: 'default',
    workingDir: '/tmp/orca-pr2-desktop-test',
    chatMessage: { clientId, role: 'user', content: text },
    createOpts: {
      agentKind: 'claude-code',
      model: 'claude-sonnet-4-6',
      workingDir: '/tmp/orca-pr2-desktop-test',
      permissionMode: 'default',
      orcaRole: 'worker',
    },
    ...overrides,
  };
}

function makePeerItem(
  clientId: string,
  rawText: string,
  opts: {
    senderSessionId?: string;
    senderLabel?: string;
    peer?: Partial<OrcaPeerDelivery>;
    overrides?: Partial<AgentInputQueuedMessage>;
  } = {},
): AgentInputQueuedMessage {
  const senderSessionId = opts.senderSessionId ?? 'peer-a';
  const senderLabel = opts.senderLabel ?? 'PeerA';
  const peerDelivery: OrcaPeerDelivery = {
    peerRole: 'peer',
    ...opts.peer,
  };
  const wrapped = formatOrcaPeerAgentText({
    clientId,
    senderLabel,
    rawContent: rawText,
    peer: peerDelivery,
  });
  return makeQueuedItem(clientId, wrapped, {
    persistedContent: JSON.stringify({ orcaSource: 'worker', content: rawText }),
    origin: {
      kind: 'orca',
      senderLabel,
      senderSessionId,
      displayText: rawText,
    },
    orcaPeerDelivery: peerDelivery,
    ...opts.overrides,
  });
}

function makeLeadItem(
  clientId: string,
  rawText: string,
  leadSessionId = 'lead-1',
  overrides: Partial<AgentInputQueuedMessage> = {},
): AgentInputQueuedMessage {
  return makeQueuedItem(clientId, `[From Orca Lead]\n${rawText}`, {
    persistedContent: JSON.stringify({ orcaSource: 'lead', content: rawText }),
    origin: {
      kind: 'orca',
      senderLabel: 'Lead',
      senderSessionId: leadSessionId,
      displayText: rawText,
    },
    ...overrides,
  });
}

let dbSeq = 0;

function createSqliteHarness() {
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT,
      status TEXT DEFAULT 'active',
      archived_at INTEGER,
      cleared_at INTEGER,
      list_message_count INTEGER,
      active_turn_started_at INTEGER,
      last_turn_ended_at INTEGER
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      client_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      tool_use_id TEXT,
      agent_meta TEXT,
      agent_kind TEXT,
      created_at INTEGER NOT NULL,
      rewind_at INTEGER,
      UNIQUE(session_id, client_id)
    );
    CREATE TABLE agent_input_queue_snapshots (
      session_id TEXT PRIMARY KEY,
      payload TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      source TEXT,
      message_id TEXT,
      authority TEXT,
      phase TEXT,
      target_session_id TEXT,
      target_client_id TEXT
    );
  `);
  const db = drizzle(sqlite, { schema });
  const client: DbClient = createDbClientForHandle({
    db: sqlite,
    drizzle: db,
    dispose: async () => { sqlite.close(); },
  });
  dbSeq += 1;
  setCurrentDbClient(client, `pr2-desktop-owner-${dbSeq}`);
  return {
    sqlite,
    insertSession(id: string) {
      sqlite.prepare('INSERT OR IGNORE INTO sessions (id, title, status) VALUES (?, ?, ?)').run(id, id, 'active');
    },
    insertUserMessage(sessionId: string, clientId: string, content: string) {
      sqlite.prepare(
        'INSERT OR IGNORE INTO messages (id, session_id, client_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(`msg-${sessionId}-${clientId}`, sessionId, clientId, 'user', content, Date.now());
    },
    close() {
      clearCurrentDbClient();
      sqlite.close();
    },
  };
}

function createDesktopRuntimeHarness(options: {
  sessionId: string;
  peerCollabEnabled?: boolean;
  db?: ReturnType<typeof createSqliteHarness>;
  steerBehavior?: 'accept' | 'fallback' | 'reject' | 'uncertain';
  queueNote?: string;
} = { sessionId: 'worker-1' }) {
  const sid = options.sessionId;
  let running = false;
  let turnGeneration = 1;
  const instanceId = `inst-${sid}-1`;
  const sentTurns: Array<{ clientId: string; text: string; memberClientIds?: string[] }> = [];
  const sentSteers: Array<{ clientId: string; text: string }> = [];
  const persistedMessages: Array<{ sessionId: string; clientId: string; content: string }> = [];
  const transferredAttachments: Array<{ sessionId: string; fromClientId: string; toClientId: string }> = [];
  let peerEnabled = options.peerCollabEnabled ?? true;

  const liveSession = {
    id: sid,
    instanceId,
    agentKind: 'claude-code' as const,
    isTurnRunning: () => running,
    getTurnGeneration: () => turnGeneration,
    capabilities: { sameTurnSteer: { supported: true } },
    send: async (
      message: { type: 'user'; content: string | Array<{ type: string; text?: string }> },
      opts?: { onAccepted?: (signal?: AbortSignal) => void | Promise<void> },
    ) => {
      running = true;
      const text = typeof message.content === 'string'
        ? message.content
        : message.content.map((b) => b.text ?? '').join('\n');
      sentTurns.push({ clientId: 'direct', text });
      await opts?.onAccepted?.();
      return { accepted: true as const };
    },
  };

  let snapshotQueue: AgentInputQueuedMessage[] = [];
  let lastPersistPromise: Promise<void> = Promise.resolve();

  const coordinator = new AgentInputCoordinator({
    emitProjection: () => {},
    getSdkSessionId: async () => `sdk-${sid}`,
    getAgentKind: () => 'claude-code',
    closeSessionForRebuild: async () => {},
    isTurnRunning: () => running,
    hasPendingInteraction: () => false,
    getTurnGeneration: () => turnGeneration,
    getTurnSessionIdentity: () => liveSession,
    supportsSameTurnSteer: () => true,
    isOrcaPeerCollabEnabled: () => peerEnabled,
    transferQueueAttachments: (sessionId, fromClientId, toClientId) => {
      transferredAttachments.push({ sessionId, fromClientId, toClientId });
    },
    readPersistedInputReceipts: options.db
      ? (sessionId, clientIds) => readPersistedInputReceiptStates(sessionId, clientIds)
      : undefined,
    loadQueueSnapshot: options.db
      ? (sessionId) => loadAgentInputQueueSnapshotState(sessionId)
      : async () => [...snapshotQueue],
    persistQueueSnapshot: (sessionId, items) => {
      snapshotQueue = [...items];
      if (options.db) {
        lastPersistPromise = saveAgentInputQueueSnapshot(sessionId, items);
        void lastPersistPromise;
      }
    },
    awaitQueuePersistence: async (sessionId) => {
      await lastPersistPromise;
      if (options.db) await awaitAgentInputQueueSnapshotPersistence(sessionId);
    },
    onDiscardedQueuedMessage: (sessionId, item, opts) => {
      if (options.db && isOrcaPeerDeliveryItem(item) && !opts?.admissionFailed) {
        const ids = new Set([item.clientId, ...(item.mergedDeliveryClientIds ?? [])]);
        for (const id of ids) {
          void saveCancelledInputDelivery(sessionId, id);
        }
      }
    },
    sendToAgent: async (
      _sessionId,
      message,
      _createOpts,
      sendOpts,
    ) => {
      turnGeneration += 1;
      sendOpts.onVendorTurnReserved?.(turnGeneration);
      const text = typeof message === 'string'
        ? message
        : typeof message.content === 'string'
          ? message.content
          : message.content.map((b) => (b.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('\n');
      const finalText = options.queueNote ? `${options.queueNote}\n\n${text}` : text;
      const clientId = sendOpts.persistUserMessage?.clientId ?? `turn-${sentTurns.length + 1}`;
      sentTurns.push({ clientId, text: finalText });
      if (options.db && sendOpts.persistUserMessage?.clientId) {
        options.db.insertUserMessage(sid, sendOpts.persistUserMessage.clientId, finalText);
      }
      await sendOpts.persistUserMessage?.onPersisted?.();
      running = true;
      return { kind: 'session-dispatch', source: 'pr2-test', dispatched: true };
    },
    steerToAgent: async (_sessionId, message, sendOpts) => {
      const text = typeof message === 'string'
        ? message
        : typeof message.content === 'string'
          ? message.content
          : '';
      if (options.steerBehavior === 'fallback') {
        throw new TurnDispatchRejectedError('steer rejected by engine');
      }
      if (options.steerBehavior === 'reject') {
        throw createModelImageInputUnsupportedError();
      }
      if (options.steerBehavior === 'uncertain') {
        throw new Error('transport socket closed before ack');
      }
      sentSteers.push({ clientId: sendOpts?.messageUuid ?? 'steer', text });
    },
    abortSession: async () => { running = false; },
    createUserMessage: async (sessionId, row) => {
      const clientId = typeof row?.clientId === 'string' ? row.clientId : `msg-${persistedMessages.length + 1}`;
      const content = typeof row?.content === 'string' ? row.content : '';
      persistedMessages.push({ sessionId, clientId, content });
      if (options.db) {
        options.db.insertUserMessage(sessionId, clientId, content);
      }
      return { id: `msg-${clientId}` } as never;
    },
    touchUserSend: async () => {},
  });

  const dispatcher = createOrcaInterAgentDispatcher({
    planOrcaRosterNote: async () => null,
    createId: () => `auto-${Math.random().toString(36).slice(2, 8)}`,
    getSessionMeta: async () => ({ id: sid }),
    getSessionRowSnapshot: async () => ({ title: sid, status: 'active', userSendAt: null }),
    getLiveSession: () => liveSession,
    isOrcaPeerCollabEnabled: () => peerEnabled,
    checkPeerDeliveryReceipt: (sessionId, clientId) => coordinator.checkPeerDeliveryReceipt(sessionId, clientId),
    steerControlInputWithOutcome: (sessionId, item, expectedTurn) =>
      coordinator.steerControlInputWithOutcome(sessionId, { item }, expectedTurn),
    shouldQueueNewTurn: (sessionId) => running || coordinator.shouldQueueNewTurn(sessionId),
    hasSendToSessionLock: () => false,
    directWorkerRecovery: {
      getInputAbortSignal: (sessionId) => coordinator.getInputAbortSignal(sessionId),
      rememberDirectWorkerInput: (runtime, generation, item, signal) =>
        coordinator.rememberDirectWorkerInput(runtime, generation, item, signal),
    },
    buildCreateOptsForQueuedSession: async () => ({
      agentKind: 'claude-code',
      model: 'claude-sonnet-4-6',
      workingDir: '/tmp/orca-pr2-desktop-test',
      permissionMode: 'default',
      orcaRole: 'worker',
    }),
    enqueueQueuedMessage: async (sessionId, item, onQueueOwned) => {
      await coordinator.enqueueDurably(sessionId, item, () => true, onQueueOwned);
    },
    reserveNextQueuedMessage: async () => false,
    sendToSessionInternal: async () => ({
      ok: false as const,
      errorCode: 'INTERNAL' as const,
      message: 'unused',
    }),
    createDbMessage: async (sessionId, msg) => {
      persistedMessages.push({ sessionId, clientId: msg.clientId, content: msg.content });
      if (options.db) options.db.insertUserMessage(sessionId, msg.clientId, msg.content);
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

  return {
    sid,
    coordinator,
    dispatcher,
    liveSession,
    sentTurns,
    sentSteers,
    persistedMessages,
    transferredAttachments,
    setRunning(next: boolean) { running = next; },
    setTurnGeneration(next: number) { turnGeneration = next; },
    setPeerEnabled(next: boolean) { peerEnabled = next; },
    completeTurn(status: 'done' | 'error' = 'done') {
      const gen = turnGeneration;
      running = false;
      turnGeneration += 1;
      coordinator.onTurnEvent(
        sid,
        status,
        status === 'error' ? 'turn failed' : undefined,
        undefined,
        { sessionTurnGeneration: gen, sessionInstanceId: instanceId },
      );
    },
    async flushDb() {
      await lastPersistPromise;
      if (options.db) await awaitAgentInputQueueSnapshotPersistence(sid);
    },
  };
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    cleanups.pop()?.();
  }
});

describe('PR2 Desktop Message Attribution and Batching (2.01-C .. 2.08-C)', () => {
  it('2.01-C: batches 3 same-peer questions (including >1000-char inline body) into 1 turn, preserves all 3 IDs, and settles all 3 in 1 explicit reply', async () => {
    const db = createSqliteHarness();
    cleanups.push(() => db.close());
    db.insertSession('worker-201');
    const h = createDesktopRuntimeHarness({ sessionId: 'worker-201', db });
    h.setRunning(true);

    const longBody = '长正文校验：' + '甲'.repeat(1_050) + '【尾标-201】';
    expect(longBody.length).toBeGreaterThan(1_000);

    const r1 = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: h.sid,
      rawContent: '问题一：请核对配置项 A',
      source: 'worker',
      senderLabel: 'PeerA',
      workerId: 'peer-a',
      reportClientId: 'q1',
      peerDelivery: true,
      peerDeliveryMeta: { messageKind: 'request', expectsReply: true },
      meta: { source: 'test', context: '2.01-q1' },
    });
    const r2 = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: h.sid,
      rawContent: longBody,
      source: 'worker',
      senderLabel: 'PeerA',
      workerId: 'peer-a',
      reportClientId: 'q2',
      peerDelivery: true,
      peerDeliveryMeta: { messageKind: 'request', expectsReply: true },
      meta: { source: 'test', context: '2.01-q2' },
    });
    const r3 = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: h.sid,
      rawContent: '问题三：补充检查 C',
      source: 'worker',
      senderLabel: 'PeerA',
      workerId: 'peer-a',
      reportClientId: 'q3',
      peerDelivery: true,
      peerDeliveryMeta: { messageKind: 'request', expectsReply: true },
      meta: { source: 'test', context: '2.01-q3' },
    });
    expect(r1.ok && r2.ok && r3.ok).toBe(true);

    const legacyLongReport = formatOrcaAgentText({
      source: 'worker',
      rawContent: longBody,
      reportId: 'legacy-report-1',
      workerId: 'w-legacy',
      workerRole: 'LegacyWorker',
    });
    expect(legacyLongReport).toContain('read_report');

    h.completeTurn('done');
    await settleUntil(() => h.sentTurns.length === 1, '3 peer questions drained into 1 turn');

    const combinedText = h.sentTurns[0]!.text;
    expect(combinedText).toContain('message_id: q1');
    expect(combinedText).toContain('message_id: q2');
    expect(combinedText).toContain('message_id: q3');
    expect(combinedText).toContain('问题一：请核对配置项 A');
    expect(combinedText).toContain('【尾标-201】');
    expect(combinedText).toContain('问题三：补充检查 C');
    expect(combinedText).not.toContain('read_report');

    const snapshot = h.coordinator.getActiveTurnDeliveredInputs(h.sid);
    expect(snapshot?.provenanceComplete).toBe(true);
    expect(snapshot?.inputs.map((i) => i.clientId)).toEqual(['q1', 'q2', 'q3']);

    const plan = evaluateOrcaTurnAttribution({
      snapshot: snapshot!,
      explicitReplies: [
        { targetSessionId: 'peer-a', replyToMessageIds: ['q1', 'q2', 'q3'], delivered: true },
      ],
      hasExecutableFollowUp: false,
    });
    expect(plan.settledPeerClientIds).toEqual(['q1', 'q2', 'q3']);
    expect(plan.unsettledPeerClientIds).toEqual([]);
    expect(plan.peerNotices).toEqual([]);
  });

  it('2.02-C: answering only #2 keeps #1/#3 pending, ordinary progress settles 0, defers notice while follow-up exists, and emits 1 combined notice when idle', async () => {
    const h = createDesktopRuntimeHarness({ sessionId: 'worker-202' });
    h.setRunning(true);
    h.coordinator.enqueue(h.sid, makePeerItem('q1', '第一题'));
    h.coordinator.enqueue(h.sid, makePeerItem('q2', '第二题'));
    h.coordinator.enqueue(h.sid, makePeerItem('q3', '第三题'));

    h.completeTurn('done');
    await settleUntil(() => h.sentTurns.length === 1, '2.02 batch drained');
    const snapshot = h.coordinator.getActiveTurnDeliveredInputs(h.sid)!;

    const withFollowUp = evaluateOrcaTurnAttribution({
      snapshot,
      explicitReplies: [
        { targetSessionId: 'peer-a', replyToMessageIds: ['q1'], delivered: true, isProgressOnly: true },
        { targetSessionId: 'peer-a', replyToMessageIds: ['q2'], delivered: true },
      ],
      hasExecutableFollowUp: true,
    });
    expect(withFollowUp.settledPeerClientIds).toEqual(['q2']);
    expect(withFollowUp.unsettledPeerClientIds).toEqual(['q1', 'q3']);
    expect(withFollowUp.peerNotices).toEqual([]);

    const whenIdle = evaluateOrcaTurnAttribution({
      snapshot,
      explicitReplies: [
        { targetSessionId: 'peer-a', replyToMessageIds: ['q1'], delivered: true, isProgressOnly: true },
        { targetSessionId: 'peer-a', replyToMessageIds: ['q2'], delivered: true },
      ],
      hasExecutableFollowUp: false,
    });
    expect(whenIdle.peerNotices).toEqual([
      {
        targetSessionId: 'peer-a',
        missingClientIds: ['q1', 'q3'],
        includeFinalText: false,
      },
    ]);
  });

  it('2.03-C: explicit merge of 3 adjacent peer follow-ups replaces at head, steers once, and blocks m2 replay before handoff, across restart, and after completion', async () => {
    const db = createSqliteHarness();
    cleanups.push(() => db.close());
    db.insertSession('worker-203');
    const h = createDesktopRuntimeHarness({ sessionId: 'worker-203', db });
    h.setRunning(true);

    for (const [id, text] of [['m1', '旧要求1'], ['m2', '旧要求2'], ['m3', '旧要求3']] as const) {
      const res = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: h.sid,
        rawContent: text,
        source: 'worker',
        senderLabel: 'PeerA',
        workerId: 'peer-a',
        reportClientId: id,
        peerDelivery: true,
        peerDeliveryMeta: { messageKind: 'request', expectsReply: true, linkEpoch: 3 },
        meta: { source: 'test', context: `2.03-${id}` },
      });
      expect(res.ok).toBe(true);
    }

    const merged = h.coordinator.mergePeerQueuedMessages(h.sid, {
      callerSessionId: 'peer-a',
      clientIds: ['m1', 'm2', 'm3'],
      message: '合并后的统一说明',
      expectedLinkEpoch: 3,
    });
    expect(merged.ok).toBe(true);
    if (!merged.ok) throw new Error('expected merge ok');
    expect(merged.survivorClientId).toBe('m1');
    expect(merged.mergedClientIds).toEqual(['m2', 'm3']);

    const queued = h.coordinator.getQueueControlSnapshot(h.sid).pendingQueue;
    expect(queued).toHaveLength(1);
    expect(queued[0]!.clientId).toBe('m1');
    expect(queued[0]!.mergedDeliveryClientIds).toEqual(['m2', 'm3']);
    expect(queued[0]!.durableDelivery).not.toBe(true);
    expect(queued[0]!.text).toContain('message_id: m1');
    expect(queued[0]!.text).toContain('合并后的统一说明');
    expect(queued[0]!.text).not.toContain('旧要求2');

    expect(await h.coordinator.checkPeerDeliveryReceipt(h.sid, 'm2')).toBe('merged');
    const retryBeforeHandoff = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: h.sid,
      rawContent: '旧要求2',
      source: 'worker',
      senderLabel: 'PeerA',
      workerId: 'peer-a',
      reportClientId: 'm2',
      peerDelivery: true,
      meta: { source: 'test', context: '2.03-retry-before-handoff' },
    });
    expect(retryBeforeHandoff.ok).toBe(false);
    expect(h.coordinator.getQueueControlSnapshot(h.sid).pendingQueue).toHaveLength(1);

    await h.flushDb();
    const restartedBeforeHandoff = createDesktopRuntimeHarness({ sessionId: 'worker-203', db });
    expect(await restartedBeforeHandoff.coordinator.checkPeerDeliveryReceipt(h.sid, 'm2')).toBe('merged');

    const steered = await h.coordinator.steerControlInputWithOutcome(
      h.sid,
      { queuedClientId: 'm1' },
      { session: h.liveSession, turnGeneration: h.liveSession.getTurnGeneration() },
    );
    expect(steered.kind).toBe('steered');
    expect(h.sentSteers).toHaveLength(1);
    expect(h.sentSteers[0]!.text).toContain('合并后的统一说明');
    expect(h.sentSteers[0]!.text).not.toContain('旧要求2');

    expect(await h.coordinator.checkPeerDeliveryReceipt(h.sid, 'm2')).toBe('merged');
    const activeSnapshot = h.coordinator.getActiveTurnDeliveredInputs(h.sid)!;
    const plan = evaluateOrcaTurnAttribution({
      snapshot: activeSnapshot,
      explicitReplies: [{ targetSessionId: 'peer-a', replyToMessageIds: ['m2'], delivered: true }],
    });
    expect(plan.mergedAliasToSurvivor).toEqual({ m2: 'm1', m3: 'm1' });
    expect(plan.settledPeerClientIds).toEqual(['m1']);

    h.completeTurn('done');
    await h.flushDb();

    expect(await h.coordinator.checkPeerDeliveryReceipt(h.sid, 'm2')).toBe('removed');
    const retryAfterHandoff = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: h.sid,
      rawContent: '旧要求2',
      source: 'worker',
      senderLabel: 'PeerA',
      workerId: 'peer-a',
      reportClientId: 'm2',
      peerDelivery: true,
      meta: { source: 'test', context: '2.03-retry-after-handoff' },
    });
    expect(retryAfterHandoff.ok).toBe(false);
    expect(h.sentTurns).toHaveLength(0);
    expect(h.sentSteers).toHaveLength(1);

    const restartedAfterHandoff = createDesktopRuntimeHarness({ sessionId: 'worker-203', db });
    expect(await restartedAfterHandoff.coordinator.checkPeerDeliveryReceipt(h.sid, 'm2')).toBe('removed');
  });

  it('2.04-C: rejects all invalid peer merges (including same display name different senderSessionId) without altering queue, and enforces source checks across orcaTeamService controls', async () => {
    const h = createDesktopRuntimeHarness({ sessionId: 'worker-204' });
    h.setRunning(true);

    const pA1 = makePeerItem('pa-1', 'A1', { senderSessionId: 'peer-a', senderLabel: 'Reviewer', peer: { expectsReply: true, linkEpoch: 2 } });
    const pB1 = makePeerItem('pb-1', 'B1', { senderSessionId: 'peer-b', senderLabel: 'Reviewer', peer: { expectsReply: true, linkEpoch: 2 } });
    const u1 = makeQueuedItem('user-1', 'User msg');
    const pA2 = makePeerItem('pa-2', 'A2', { senderSessionId: 'peer-a', senderLabel: 'Reviewer', peer: { expectsReply: true, linkEpoch: 2 } });
    const pAHeld = makePeerItem('pa-held', 'A-held', { senderSessionId: 'peer-a', senderLabel: 'Reviewer', peer: { expectsReply: true, linkEpoch: 2 }, overrides: { held: true } });
    const pALocked = makePeerItem('pa-locked', 'A-locked', { senderSessionId: 'peer-a', senderLabel: 'Reviewer', peer: { expectsReply: true, linkEpoch: 2 } });
    const pANotice = makePeerItem('pa-notice', 'A-notice', { senderSessionId: 'peer-a', senderLabel: 'Reviewer', peer: { messageKind: 'notice', expectsReply: false, linkEpoch: 2 } });
    const pAAssign = makePeerItem('pa-assign', 'A-assign', { senderSessionId: 'peer-a', senderLabel: 'Reviewer', peer: { assignmentId: 'assign-1', linkEpoch: 2 } });
    const pAReply = makePeerItem('pa-reply', 'A-reply', { senderSessionId: 'peer-a', senderLabel: 'Reviewer', peer: { messageKind: 'reply', replyToMessageId: 'q0', linkEpoch: 2 } });
    const pACorr = makePeerItem('pa-corr', 'A-corr', { senderSessionId: 'peer-a', senderLabel: 'Reviewer', peer: { messageKind: 'correction', correctsMessageId: 'q0', linkEpoch: 2 } });
    const pAEpoch = makePeerItem('pa-epoch', 'A-epoch', { senderSessionId: 'peer-a', senderLabel: 'Reviewer', peer: { expectsReply: true, linkEpoch: 1 } });
    const pAImpostorLead = makePeerItem('pa-lead-impostor', 'Impostor', { senderSessionId: 'peer-a', senderLabel: 'Lead', peer: { expectsReply: true, linkEpoch: 2 } });
    const leadItem = makeLeadItem('lead-msg-1', 'Lead task', 'lead-1');

    const allItems = [pA1, pB1, u1, pA2, pAHeld, pALocked, pANotice, pAAssign, pAReply, pACorr, pAEpoch, pAImpostorLead, leadItem];
    for (const item of allItems) h.coordinator.enqueue(h.sid, item);
    h.coordinator.hold(h.sid, 'pa-held');
    h.coordinator.setEditLock(h.sid, 'pa-locked', true);

    const snapshotBefore = () => h.coordinator.getQueueControlSnapshot(h.sid).pendingQueue.map((i) => ({ id: i.clientId, text: i.text }));
    const initial = snapshotBefore();

    const cases: Array<{ ids: string[]; caller?: string; epoch?: number; expected: string }> = [
      { ids: ['pa-1', 'pb-1'], expected: 'SENDER_MISMATCH' },
      { ids: ['pa-1', 'pa-2'], expected: 'NOT_ADJACENT' },
      { ids: ['pa-2', 'pa-held'], expected: 'HELD_ITEM' },
      { ids: ['pa-held', 'pa-locked'], expected: 'BUSY' },
      { ids: ['pa-locked', 'pa-notice'], expected: 'BUSY' },
      { ids: ['pa-2', 'pa-notice'], expected: 'NOT_ADJACENT' },
      { ids: ['pa-notice', 'pa-assign'], expected: 'INDEPENDENT_ASSIGNMENT' },
      { ids: ['pa-assign', 'pa-reply'], expected: 'INDEPENDENT_ASSIGNMENT' },
      { ids: ['pa-reply', 'pa-corr'], expected: 'SPECIAL_MESSAGE_KIND' },
      { ids: ['pa-corr', 'pa-epoch'], expected: 'SPECIAL_MESSAGE_KIND' },
      { ids: ['pa-epoch', 'pa-lead-impostor'], epoch: 2, expected: 'LINK_EPOCH_MISMATCH' },
      { ids: ['pa-lead-impostor', 'lead-msg-1'], expected: 'NON_PEER_ITEM' },
    ];
    for (const testCase of cases) {
      const res = h.coordinator.mergePeerQueuedMessages(h.sid, {
        callerSessionId: testCase.caller ?? 'peer-a',
        clientIds: testCase.ids,
        message: '不应成功',
        ...(testCase.epoch !== undefined ? { expectedLinkEpoch: testCase.epoch } : {}),
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.reason).toBe(testCase.expected);
      expect(snapshotBefore()).toEqual(initial);
    }

    const hUnc = createDesktopRuntimeHarness({ sessionId: 'worker-204-unc', steerBehavior: 'uncertain' });
    hUnc.setRunning(true);
    const uncOutcome = await hUnc.coordinator.steerControlInputWithOutcome(
      hUnc.sid,
      { item: makePeerItem('u-unc', '未知插话', { peer: { linkEpoch: 2 } }) },
      { session: hUnc.liveSession, turnGeneration: hUnc.liveSession.getTurnGeneration() },
    );
    expect(uncOutcome.kind).toBe('uncertain');
    hUnc.coordinator.enqueue(hUnc.sid, makePeerItem('u-next', '普通后续', { peer: { linkEpoch: 2 } }));
    const resUnc = hUnc.coordinator.mergePeerQueuedMessages(hUnc.sid, {
      callerSessionId: 'peer-a',
      clientIds: ['u-unc', 'u-next'],
      message: 'mix-unc',
      expectedLinkEpoch: 2,
    });
    expect(resUnc.ok).toBe(false);
    if (!resUnc.ok) expect(resUnc.reason).toBe('UNCERTAIN_ITEM');

    const hExpects = createDesktopRuntimeHarness({ sessionId: 'worker-204-expects' });
    hExpects.setRunning(true);
    hExpects.coordinator.enqueue(hExpects.sid, makePeerItem('e1', 'req', { peer: { messageKind: 'request', expectsReply: true, linkEpoch: 2 } }));
    hExpects.coordinator.enqueue(hExpects.sid, makePeerItem('e2', 'notice', { peer: { messageKind: 'notice', expectsReply: false, linkEpoch: 2 } }));
    const resExpects = hExpects.coordinator.mergePeerQueuedMessages(hExpects.sid, {
      callerSessionId: 'peer-a',
      clientIds: ['e1', 'e2'],
      message: 'mix',
      expectedLinkEpoch: 2,
    });
    expect(resExpects.ok).toBe(false);
    if (!resExpects.ok) expect(resExpects.reason).toBe('EXPECTS_REPLY_MISMATCH');

    const hEpoch = createDesktopRuntimeHarness({ sessionId: 'worker-204-epoch' });
    hEpoch.setRunning(true);
    hEpoch.coordinator.enqueue(hEpoch.sid, makePeerItem('ep1', 'm1', { peer: { linkEpoch: 1 } }));
    hEpoch.coordinator.enqueue(hEpoch.sid, makePeerItem('ep2', 'm2', { peer: { linkEpoch: 2 } }));
    const resEpoch = hEpoch.coordinator.mergePeerQueuedMessages(hEpoch.sid, {
      callerSessionId: 'peer-a',
      clientIds: ['ep1', 'ep2'],
      message: 'mix-epoch',
    });
    expect(resEpoch.ok).toBe(false);
    if (!resEpoch.ok) expect(resEpoch.reason).toBe('LINK_EPOCH_MISMATCH');

    const workerRec: OrcaWorkerRecordSnapshot = {
      id: 'w-1',
      teamId: 'team-1',
      leadSessionId: 'lead-1',
      sessionId: h.sid,
      status: 'running',
      label: 'Worker 1',
      role: 'dev',
      focused: false,
      idleSince: null,
      session: {
        title: 'Worker 1',
        agentKind: 'claude-code',
        model: 'claude-sonnet-4-6',
        effort: null,
        permissionMode: 'default',
        fastMode: false,
      },
    };
    const leadInboxId = 'lead-1';
    const leadInboxQueue = [
      makeQueuedItem('report-1', 'Worker report 1', {
        origin: { kind: 'orca', senderLabel: 'dev', senderSessionId: h.sid, displayText: 'Worker report 1' },
      }),
      makeQueuedItem('report-2', 'Worker report 2', {
        origin: { kind: 'orca', senderLabel: 'dev', senderSessionId: h.sid, displayText: 'Worker report 2' },
      }),
    ];
    for (const item of leadInboxQueue) h.coordinator.enqueue(leadInboxId, item);
    const team = createOrcaTeamService({
      getWorkerLinkBySessionId: async () => null,
      getWorkerLinkByWorkerId: async () => null,
      listWorkersByLead: async () => [workerRec],
      getLiveSession: () => null,
      hasPendingAgentSwitch: () => false,
      resumeWorkerSession: async () => {},
      cancelWorkerResume: () => {},
      updateWorkerStatus: async () => {},
      updateWorkerIdentity: async () => ({ ok: true as const }),
      markWorkerIdle: async () => {},
      markWorkerIdleIfStatus: async () => true,
      restoreWorkerDoneIfIdle: async () => true,
      closeWorkerSession: async () => {},
      closeWorkerSessionIfIdle: async () => true,
      hasPendingWorkerInput: async () => false,
      hasSendToSessionLock: () => false,
      withSessionSendLock: (_sessionId, operation) => operation(),
      archiveWorkerSession: async () => {},
      getManualInterrupt: () => null,
      clearManualInterrupt: () => {},
      restoreManualInterrupt: () => {},
      forgetWorkerSession: () => {},
      broadcastOrcaWorkerChanged: () => {},
      dispatchWorkerMessage: async () => ({ ok: false, dispatchOutcome: { kind: 'host-send', accepted: false, code: 'SEND_FAILED', message: 'unused', source: 'test', context: 'test' } }),
      reserveWorkerMessage: async () => ({ ok: false, dispatchOutcome: { kind: 'host-send', accepted: false, code: 'SEND_FAILED', message: 'unused', source: 'test', context: 'test' } }),
      requestWorkerInterrupt: async () => ({ stopOutcome: 'no-active-turn', queuePaused: false }),
      getWorkerQueuePaused: (sessionId) => h.coordinator.isQueuePaused(sessionId),
      getActiveInputClientId: (sessionId, gen) => h.coordinator.getActiveInputClientId(sessionId, gen),
      getActiveTurnDeliveredInputs: (sessionId, opts) => h.coordinator.getActiveTurnDeliveredInputs(sessionId, opts),
      holdQueuedMessage: (sessionId, clientId) => { h.coordinator.hold(sessionId, clientId); },
      releaseQueueHold: (sessionId, _gate, clientId) => {
        h.coordinator.releaseHold(sessionId, clientId);
      },
      sendAutoBridgeToLead: async () => ({ accepted: true }),
      getSessionQueueSnapshot: async (sessionId) => {
        const snap = h.coordinator.getQueueControlSnapshot(sessionId);
        const inspection = h.coordinator.getQueueInspection(sessionId);
        const orcaSources = h.coordinator.getOrcaQueueInspectionSources(sessionId);
        return {
          pendingQueue: snap.pendingQueue,
          steeringClientIds: snap.steeringQueueClientIds,
          consumingClientIds: inspection.filter((e) => e.consuming).map((e) => e.queuedMessageId),
          inspectionMessages: inspection.map((entry) => ({
            queuedMessageId: entry.queuedMessageId,
            position: entry.position,
            source:
              entry.source === 'orca'
                ? orcaSources.get(entry.queuedMessageId) === 'peer' || orcaSources.get(entry.queuedMessageId) === 'worker'
                  ? ('worker' as const)
                  : ('lead' as const)
                : entry.source === 'scheduler'
                  ? ('scheduler' as const)
                  : ('user' as const),
            content: entry.content,
            consuming: entry.consuming,
            held: entry.held,
          })),
          isWorking: true,
          willQueue: true,
          queuePaused: false,
        };
      },
      ensureWorkerQueueRestored: async () => true,
      removeQueuedMessage: (sessionId, clientId) => {
        h.coordinator.remove(sessionId, clientId);
        return true;
      },
      replaceQueuedMessage: (sessionId, clientId, next) => h.coordinator.replaceQueuedMessage(sessionId, clientId, next),
      steerStoredQueuedMessage: async () => ({ kind: 'queued' as const, reason: 'NO_ACTIVE_TURN' as const }),
      moveQueuedMessage: (sessionId, clientId, position) => {
        h.coordinator.move(sessionId, clientId, position);
        return position;
      },
      mergeQueuedMessages: (sessionId, ids, build) =>
        h.coordinator.mergeQueuedMessagesAtomically(sessionId, ids, build).merged,
      log: { info: () => {}, warn: () => {} },
    });

    const listed = await team.listWorkerQueuedMessages({ callerLeadSessionId: 'lead-1', workerRef: 'w-1' });
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      const byId = new Map(listed.messages.map((m) => [m.queuedMessageId, m.source]));
      expect(byId.get('pa-1')).toBe('worker');
      expect(byId.get('pa-lead-impostor')).toBe('worker');
      expect(byId.get('lead-msg-1')).toBe('lead');
      expect(byId.get('user-1')).toBe('user');
    }

    const updImpostor = await team.updateWorkerQueuedMessage({
      callerLeadSessionId: 'lead-1',
      workerRef: 'w-1',
      queuedMessageId: 'pa-lead-impostor',
      message: 'hijack',
    });
    expect(updImpostor.ok).toBe(false);

    const cancelPeer = await team.cancelWorkerQueuedMessage({
      callerLeadSessionId: 'lead-1',
      workerRef: 'w-1',
      queuedMessageId: 'pa-1',
    });
    expect(cancelPeer.ok).toBe(false);

    const movePeer = await team.moveWorkerQueuedMessage({
      callerLeadSessionId: 'lead-1',
      workerRef: 'w-1',
      queuedMessageId: 'pa-1',
      position: 0,
    });
    expect(movePeer.ok).toBe(false);

    const holdPeer = await team.holdWorkerQueuedMessage({
      callerLeadSessionId: 'lead-1',
      workerRef: 'w-1',
      queuedMessageId: 'pa-1',
    });
    expect(holdPeer.ok).toBe(false);

    const steerPeer = await team.steerWorkerQueuedMessage({
      callerLeadSessionId: 'lead-1',
      workerRef: 'w-1',
      queuedMessageId: 'pa-1',
    });
    expect(steerPeer.ok).toBe(false);

    const mergeWithImpostor = await team.mergeWorkerQueuedMessages({
      callerLeadSessionId: 'lead-1',
      workerRef: 'w-1',
      queuedMessageIds: ['pa-lead-impostor', 'lead-msg-1'],
      message: 'merged by lead',
    });
    expect(mergeWithImpostor.ok).toBe(false);

    const ownMove = await team.moveWorkerQueuedMessage({
      callerLeadSessionId: 'lead-1',
      queuedMessageId: 'report-2',
      position: 0,
    });
    expect(ownMove.ok).toBe(true);
    const ownHold = await team.holdWorkerQueuedMessage({
      callerLeadSessionId: 'lead-1',
      queuedMessageId: 'report-1',
    });
    expect(ownHold.ok).toBe(true);
  });

  it('2.05-C: enforces 8 vs 9 item cap and exact 31,999 / 32,000 / 32,001 UTF-16 code unit boundaries on wrapped peer text (including Chinese + emoji surrogates) and tracks appended queueNote length separately', async () => {
    const h8 = createDesktopRuntimeHarness({ sessionId: 'worker-205-8' });
    h8.setRunning(true);
    for (let i = 1; i <= 8; i += 1) h8.coordinator.enqueue(h8.sid, makePeerItem(`m${i}`, `msg-${i}`));
    h8.completeTurn('done');
    await settleUntil(() => h8.sentTurns.length === 1, '8 items batched into 1 turn');
    expect(h8.coordinator.getQueueControlSnapshot(h8.sid).pendingQueue).toHaveLength(0);

    const h9 = createDesktopRuntimeHarness({ sessionId: 'worker-205-9' });
    h9.setRunning(true);
    for (let i = 1; i <= 9; i += 1) h9.coordinator.enqueue(h9.sid, makePeerItem(`n${i}`, `msg-${i}`));
    h9.completeTurn('done');
    await settleUntil(() => h9.sentTurns.length === 1, 'first 8 items drained');
    expect(h9.coordinator.getQueueControlSnapshot(h9.sid).pendingQueue).toHaveLength(1);
    h9.completeTurn('done');
    await settleUntil(() => h9.sentTurns.length === 2, '9th item drained in 2nd turn');

    const runCharBoundary = async (targetTotalUtf16: number, queueNote?: string) => {
      const h = createDesktopRuntimeHarness({ sessionId: `worker-205-${targetTotalUtf16}`, queueNote });
      h.setRunning(true);
      const item1 = makePeerItem('c1', '第一条中文🚀内容');
      const shell2 = makePeerItem('c2', '');
      const neededRawLen =
        targetTotalUtf16 - item1.text.length - QUEUE_BATCH_SEPARATOR.length - shell2.text.length;
      expect(neededRawLen).toBeGreaterThan(0);
      const pairCount = Math.floor(neededRawLen / 2);
      const raw2 = '🚀'.repeat(pairCount) + (neededRawLen % 2 === 1 ? '中' : '');
      const item2 = makePeerItem('c2', raw2);
      expect(item1.text.length + QUEUE_BATCH_SEPARATOR.length + item2.text.length).toBe(targetTotalUtf16);
      h.coordinator.enqueue(h.sid, item1);
      h.coordinator.enqueue(h.sid, item2);
      h.completeTurn('done');
      await settleUntil(() => h.sentTurns.length === 1, `boundary ${targetTotalUtf16} turn 1`);
      const remaining = h.coordinator.getQueueControlSnapshot(h.sid).pendingQueue.length;
      if (remaining > 0) {
        h.completeTurn('done');
        await settleUntil(() => h.sentTurns.length === 2, `boundary ${targetTotalUtf16} turn 2`);
      }
      return { turnCount: h.sentTurns.length, firstWireLen: h.sentTurns[0]!.text.length };
    };

    const r31999 = await runCharBoundary(QUEUE_BATCH_MAX_CHARS - 1);
    const r32000 = await runCharBoundary(QUEUE_BATCH_MAX_CHARS, '[Queue Note: system header]');
    const r32001 = await runCharBoundary(QUEUE_BATCH_MAX_CHARS + 1);
    expect(r31999.turnCount).toBe(1);
    expect(r31999.firstWireLen).toBe(31_999);
    expect(r32000.turnCount).toBe(1);
    expect(r32000.firstWireLen).toBeGreaterThan(32_000);
    expect(r32001.turnCount).toBe(2);
  });

  it('2.06-C: keeps corrections separate from ordinary peer messages and separates replies to two distinct assignments into distinct turns without duplicating final text', async () => {
    const hCorr = createDesktopRuntimeHarness({ sessionId: 'worker-206-corr' });
    hCorr.setRunning(true);
    hCorr.coordinator.enqueue(hCorr.sid, makePeerItem('ord-1', '普通提问'));
    hCorr.coordinator.enqueue(
      hCorr.sid,
      makePeerItem('corr-1', '更正为 94%', {
        peer: { messageKind: 'correction', correctsMessageId: 'orig-1', expectsReply: false },
      }),
    );
    hCorr.completeTurn('done');
    await settleUntil(() => hCorr.sentTurns.length === 1, 'ordinary message drained alone');
    expect(hCorr.sentTurns[0]!.text).toContain('message_id: ord-1');
    expect(hCorr.sentTurns[0]!.text).not.toContain('corr-1');
    expect(hCorr.coordinator.getQueueControlSnapshot(hCorr.sid).pendingQueue).toHaveLength(1);
    hCorr.completeTurn('done');
    await settleUntil(() => hCorr.sentTurns.length === 2, 'correction drained in separate turn');
    expect(hCorr.sentTurns[1]!.text).toContain('message_id: corr-1');

    const hReply = createDesktopRuntimeHarness({ sessionId: 'worker-206-reply' });
    hReply.setRunning(true);
    hReply.coordinator.enqueue(
      hReply.sid,
      makePeerItem('rep-a', '派工 A 答复', {
        peer: { messageKind: 'reply', replyToMessageId: 'qa', assignmentId: 'assign-a', expectsReply: false },
      }),
    );
    hReply.coordinator.enqueue(
      hReply.sid,
      makePeerItem('rep-b', '派工 B 答复', {
        peer: { messageKind: 'reply', replyToMessageId: 'qb', assignmentId: 'assign-b', expectsReply: false },
      }),
    );
    hReply.completeTurn('done');
    await settleUntil(() => hReply.sentTurns.length === 1, 'reply A drained alone');
    expect(hReply.sentTurns[0]!.text).toContain('rep-a');
    expect(hReply.sentTurns[0]!.text).not.toContain('rep-b');
    hReply.completeTurn('done');
    await settleUntil(() => hReply.sentTurns.length === 2, 'reply B drained in separate turn');
    expect(hReply.sentTurns[1]!.text).toContain('rep-b');

    const unsplitMulti = evaluateOrcaTurnAttribution({
      snapshot: {
        sessionId: 'worker-206',
        sessionInstanceId: 'inst-1',
        vendorTurnGeneration: 4,
        provenanceComplete: true,
        inputs: [
          {
            clientId: 'a1',
            delivery: 'turn',
            sourceKind: 'orca-peer',
            senderSessionId: 'peer-a',
            orcaPeer: { messageKind: 'request', expectsReply: true, assignmentId: 'assign-1' },
          },
          {
            clientId: 'a2',
            delivery: 'steer',
            sourceKind: 'orca-peer',
            senderSessionId: 'peer-a',
            orcaPeer: { messageKind: 'request', expectsReply: true, assignmentId: 'assign-2' },
          },
        ],
      },
    });
    expect(unsplitMulti.canAutoForwardFinalTextToPeer).toBe(false);
    expect(unsplitMulti.canDuplicateSingleFinalTextAcrossAssignments).toBe(false);
    expect(unsplitMulti.peerNotices).toEqual([
      { targetSessionId: 'peer-a', missingClientIds: ['a1', 'a2'], includeFinalText: false },
    ]);
  });

  it('2.07 module contract: Lead same-turn steer preserves primary Lead assignment ID, settles in 1 report, and retry/supersede IDs do not add extra obligations', async () => {
    const h = createDesktopRuntimeHarness({ sessionId: 'worker-207' });
    h.coordinator.enqueue(
      h.sid,
      makeLeadItem('lead-task-1', '实现功能 A', 'lead-1', {
        retrySourceClientId: 'lead-retry-0',
        supersedesUserClientId: 'lead-sup-0',
      }),
    );
    await settleUntil(() => h.sentTurns.length === 1, 'lead task 1 dispatched');

    const legacyIds = h.coordinator.getActiveInputClientIds(h.sid);
    expect(legacyIds).toContain('lead-retry-0');
    expect(legacyIds).toContain('lead-sup-0');

    const steered = await h.coordinator.steerControlInputWithOutcome(
      h.sid,
      { item: makeLeadItem('lead-steer-2', '记得加测试', 'lead-1') },
      { session: h.liveSession, turnGeneration: h.liveSession.getTurnGeneration() },
    );
    expect(steered.kind).toBe('steered');
    expect(h.coordinator.getActiveInputClientId(h.sid)).toBe('lead-steer-2');

    const snapshot = h.coordinator.getActiveTurnDeliveredInputs(h.sid)!;
    expect(snapshot.inputs.map((i) => i.clientId)).toEqual(['lead-task-1', 'lead-steer-2']);
    expect(resolvePrimaryLeadAssignmentClientId(snapshot)).toBe('lead-task-1');

    const plan = evaluateOrcaTurnAttribution({
      snapshot,
      hasExplicitLeadReport: true,
    });
    expect(plan.leadObligations).toEqual([
      {
        primaryClientId: 'lead-task-1',
        supplementClientIds: ['lead-steer-2'],
        settled: true,
      },
    ]);
    expect(plan.unsettledLeadObligations).toEqual([]);
  });

  it('2.08-C: blocks auto-forward when user/third-party steers on queued, direct-send, or incomplete-provenance paths, excludes rejected steers, and preserves Desktop prepare->deliver capture timing across done/error/stale events', async () => {
    const hQueued = createDesktopRuntimeHarness({ sessionId: 'worker-208-queued' });
    hQueued.coordinator.enqueue(hQueued.sid, makePeerItem('p-q1', '同伴任务'));
    await settleUntil(() => hQueued.sentTurns.length === 1, 'peer turn dispatched');
    expect(
      evaluateOrcaTurnAttribution({
        snapshot: hQueued.coordinator.getActiveTurnDeliveredInputs(hQueued.sid)!,
      }).canAutoForwardFinalTextToPeer,
    ).toBe(true);

    const userSteer = await hQueued.coordinator.steerControlInputWithOutcome(
      hQueued.sid,
      { item: makeQueuedItem('u-steer-1', '用户机密插话 SECRET_USER_MARKER') },
      { session: hQueued.liveSession, turnGeneration: hQueued.liveSession.getTurnGeneration() },
    );
    expect(userSteer.kind).toBe('steered');
    const mixedQueuedPlan = evaluateOrcaTurnAttribution({
      snapshot: hQueued.coordinator.getActiveTurnDeliveredInputs(hQueued.sid)!,
    });
    expect(mixedQueuedPlan.isPureSinglePeerTurn).toBe(false);
    expect(mixedQueuedPlan.canAutoForwardFinalTextToPeer).toBe(false);
    expect(mixedQueuedPlan.peerNotices).toEqual([
      { targetSessionId: 'peer-a', missingClientIds: ['p-q1'], includeFinalText: false },
    ]);

    const hDirect = createDesktopRuntimeHarness({ sessionId: 'worker-208-direct' });
    const directRes = await hDirect.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: hDirect.sid,
      rawContent: '空闲直发同伴任务',
      source: 'worker',
      senderLabel: 'PeerA',
      workerId: 'peer-a',
      reportClientId: 'p-direct-1',
      peerDelivery: true,
      meta: { source: 'test', context: '2.08-direct' },
    });
    expect(directRes.ok && directRes.mode === 'dispatched').toBe(true);
    expect(
      hDirect.coordinator.getActiveTurnDeliveredInputs(hDirect.sid)?.inputs.map((i) => i.clientId),
    ).toEqual(['p-direct-1']);

    const peerCSteer = await hDirect.coordinator.steerControlInputWithOutcome(
      hDirect.sid,
      { item: makePeerItem('p-c-steer', '第三人插话', { senderSessionId: 'peer-c', senderLabel: 'PeerC' }) },
      { session: hDirect.liveSession, turnGeneration: hDirect.liveSession.getTurnGeneration() },
    );
    expect(peerCSteer.kind).toBe('steered');
    const directMixedSnapshot = hDirect.coordinator.getActiveTurnDeliveredInputs(hDirect.sid)!;
    expect(directMixedSnapshot.provenanceComplete).toBe(true);
    expect(directMixedSnapshot.inputs.map((i) => i.clientId)).toEqual(['p-direct-1', 'p-c-steer']);
    expect(evaluateOrcaTurnAttribution({ snapshot: directMixedSnapshot }).canAutoForwardFinalTextToPeer).toBe(false);

    const hIncomplete = createDesktopRuntimeHarness({ sessionId: 'worker-208-incomplete' });
    hIncomplete.setRunning(true);
    const steerOntoUnknown = await hIncomplete.coordinator.steerControlInputWithOutcome(
      hIncomplete.sid,
      { item: makePeerItem('p-only-steer', '插进未知来源回合') },
      { session: hIncomplete.liveSession, turnGeneration: hIncomplete.liveSession.getTurnGeneration() },
    );
    expect(steerOntoUnknown.kind).toBe('steered');
    const incompleteSnap = hIncomplete.coordinator.getActiveTurnDeliveredInputs(hIncomplete.sid)!;
    expect(incompleteSnap.provenanceComplete).toBe(false);
    expect(evaluateOrcaTurnAttribution({ snapshot: incompleteSnap }).canAutoForwardFinalTextToPeer).toBe(false);

    const hFallback = createDesktopRuntimeHarness({ sessionId: 'worker-208-fallback', steerBehavior: 'fallback' });
    hFallback.coordinator.enqueue(hFallback.sid, makePeerItem('p-pure-fb', '纯同伴问题'));
    await settleUntil(() => hFallback.sentTurns.length === 1, 'pure peer dispatched for fallback steer check');
    const fallbackRes = await hFallback.coordinator.steerControlInputWithOutcome(
      hFallback.sid,
      { item: makePeerItem('p-fb', '回落插话', { senderSessionId: 'peer-b', senderLabel: 'PeerB' }) },
      { session: hFallback.liveSession, turnGeneration: hFallback.liveSession.getTurnGeneration() },
    );
    expect(fallbackRes.kind).toBe('fallback');
    expect(hFallback.coordinator.getActiveTurnDeliveredInputs(hFallback.sid)?.inputs.map((i) => i.clientId)).toEqual([
      'p-pure-fb',
    ]);

    const hReject = createDesktopRuntimeHarness({ sessionId: 'worker-208-reject', steerBehavior: 'reject' });
    hReject.coordinator.enqueue(hReject.sid, makePeerItem('p-pure', '纯同伴问题'));
    await settleUntil(() => hReject.sentTurns.length === 1, 'pure peer dispatched');
    const rejected = await hReject.coordinator.steerControlInputWithOutcome(
      hReject.sid,
      { item: makePeerItem('p-rejected', '被拒插话', { senderSessionId: 'peer-b', senderLabel: 'PeerB' }) },
      { session: hReject.liveSession, turnGeneration: hReject.liveSession.getTurnGeneration() },
    );
    expect(rejected.kind).toBe('rejected');
    const stillPure = hReject.coordinator.getActiveTurnDeliveredInputs(hReject.sid)!;
    expect(stillPure.inputs.map((i) => i.clientId)).toEqual(['p-pure']);
    expect(evaluateOrcaTurnAttribution({ snapshot: stillPure }).canAutoForwardFinalTextToPeer).toBe(true);

    const hUncertain = createDesktopRuntimeHarness({ sessionId: 'worker-208-uncertain', steerBehavior: 'uncertain' });
    hUncertain.coordinator.enqueue(hUncertain.sid, makePeerItem('p-pure-u', '纯同伴问题'));
    await settleUntil(() => hUncertain.sentTurns.length === 1, 'pure peer dispatched for uncertain steer check');
    const uncertainRes = await hUncertain.coordinator.steerControlInputWithOutcome(
      hUncertain.sid,
      { item: makePeerItem('p-unc-steer', '未知结果插话', { senderSessionId: 'peer-b', senderLabel: 'PeerB' }) },
      { session: hUncertain.liveSession, turnGeneration: hUncertain.liveSession.getTurnGeneration() },
    );
    expect(uncertainRes.kind).toBe('uncertain');
    const stillPureAfterUncertain = hUncertain.coordinator.getActiveTurnDeliveredInputs(hUncertain.sid)!;
    expect(stillPureAfterUncertain.inputs.map((i) => i.clientId)).toEqual(['p-pure-u']);
    expect(evaluateOrcaTurnAttribution({ snapshot: stillPureAfterUncertain }).canAutoForwardFinalTextToPeer).toBe(true);
  });

  it('peer merge preserves absorbed attachments, transfers ownership, and rejects undefined-vs-numbered linkEpoch mismatch', () => {
    const h = createDesktopRuntimeHarness({ sessionId: 'worker-pr2-codex-p2' });
    h.setRunning(true);
    const first = makePeerItem('pm-att-1', 'first msg', {
      senderSessionId: 'peer-a',
      peer: { linkEpoch: 3 },
    });
    first.files = [
      {
        id: 'att-1',
        name: 'img1.png',
        path: '/tmp/img1.png',
        ext: '.png',
        size: 16,
        category: 'image',
        mimeType: 'image/png',
        base64: 'aW1nMQ==',
      },
    ];
    first.chatMessage = {
      ...first.chatMessage,
      images: [{ url: 'cindy-media://img-1', mimeType: 'image/png', originalName: 'img1.png' }],
    };
    const second = makePeerItem('pm-att-2', 'second msg', {
      senderSessionId: 'peer-a',
      peer: { linkEpoch: 3 },
    });
    second.files = [
      {
        id: 'att-2',
        name: 'img2.png',
        path: '/tmp/img2.png',
        ext: '.png',
        size: 16,
        category: 'image',
        mimeType: 'image/png',
        base64: 'aW1nMg==',
      },
    ];
    second.chatMessage = {
      ...second.chatMessage,
      images: [{ url: 'cindy-media://img-2', mimeType: 'image/png', originalName: 'img2.png' }],
    };
    h.coordinator.enqueue(h.sid, first);
    h.coordinator.enqueue(h.sid, second);

    const merged = h.coordinator.mergePeerQueuedMessages(h.sid, {
      callerSessionId: 'peer-a',
      clientIds: ['pm-att-1', 'pm-att-2'],
      message: 'merged with both images',
    });
    expect(merged.ok).toBe(true);
    const surviving = h.coordinator.getQueueControlSnapshot(h.sid).pendingQueue[0]!;
    expect(surviving.clientId).toBe('pm-att-1');
    expect(surviving.files).toHaveLength(2);
    expect(surviving.files?.map((f) => f.id)).toEqual(['att-1', 'att-2']);
    expect(surviving.chatMessage.images?.map((img) => ('url' in img ? img.url : undefined))).toEqual([
      'cindy-media://img-1',
      'cindy-media://img-2',
    ]);
    expect(h.transferredAttachments).toEqual([
      { sessionId: h.sid, fromClientId: 'pm-att-2', toClientId: 'pm-att-1' },
    ]);

    const hEpoch = createDesktopRuntimeHarness({ sessionId: 'worker-pr2-codex-epoch' });
    hEpoch.setRunning(true);
    const noEpoch = makePeerItem('pm-ep-1', 'without epoch', { senderSessionId: 'peer-a' });
    delete noEpoch.orcaPeerDelivery?.linkEpoch;
    const epochTwo = makePeerItem('pm-ep-2', 'with epoch 2', {
      senderSessionId: 'peer-a',
      peer: { linkEpoch: 2 },
    });
    hEpoch.coordinator.enqueue(hEpoch.sid, noEpoch);
    hEpoch.coordinator.enqueue(hEpoch.sid, epochTwo);

    const mismatch = hEpoch.coordinator.mergePeerQueuedMessages(hEpoch.sid, {
      callerSessionId: 'peer-a',
      clientIds: ['pm-ep-1', 'pm-ep-2'],
      message: 'should reject',
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.reason).toBe('LINK_EPOCH_MISMATCH');
    expect(hEpoch.coordinator.getQueueControlSnapshot(hEpoch.sid).pendingQueue.map((item) => item.clientId)).toEqual([
      'pm-ep-1',
      'pm-ep-2',
    ]);
  });
});
