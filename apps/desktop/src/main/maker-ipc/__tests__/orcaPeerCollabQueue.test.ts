import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { TurnDispatchRejectedError } from '@cindy/maker-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isOrcaPeerDeliveryItem,
  isUncertainPeerSteerItem,
  type AgentInputQueuedMessage,
} from '../../../shared/agentInputQueue.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import type { DbClient } from '../../localDb/client/DbClient.js';
import {
  awaitAgentInputQueueSnapshotPersistence,
  getPersistedInputClientIds,
  listResumableQueuedSessionIds,
  loadAgentInputQueueSnapshotState,
  readInputDeliveryReceipts,
  readPersistedInputReceiptStates,
  saveAgentInputQueueSnapshot,
  type AgentInputQueueSnapshotState,
} from '../../localDb/agentInputQueueSnapshots.js';
import * as schema from '../../localDb/schema.js';
import { createDbClientForHandle } from '../../localDb/client/createDbClientForHandle.js';
import { AgentInputCoordinator } from '../agent-input-coordinator.desktop.js';
import { createMakerSteerTransaction } from '../makerSteerTransaction.js';
import { createOrcaInterAgentDispatcher } from '../orcaInterAgentDispatcher.js';
import { isOrcaPeerCollabEnabled } from '../orcaPeerCollabMode.js';
import { QUEUED_TURN_BATCH } from '../queuedTurnBatch.js';
import { attemptHandoffSteer } from '../sessionHandoffCore.js';
import { createQueueReorderAdapter, createSessionQueueControlService } from '../sessionQueueControl.js';
import { classifySteerFailure } from '../steerDeliveryCore.js';
import { createUserMessageDurableWrite } from '../userMessageDurableWrite.js';
import { createModelImageInputUnsupportedError } from '../../../shared/inputError.js';
import { RemoteAgentRemoteError } from '../../remote-agent/controller/runClient.js';

async function flushAsync(ticks = 12): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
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
    workingDir: '/tmp/orca-pr1-desktop-test',
    chatMessage: { clientId, role: 'user', content: text },
    createOpts: {
      agentKind: 'claude-code',
      model: 'claude-sonnet-4-6',
      workingDir: '/tmp/orca-pr1-desktop-test',
      permissionMode: 'default',
    },
    ...overrides,
  };
}

function makePeerItem(
  clientId: string,
  text: string,
  senderSessionId = 'dev-1',
  senderLabel = 'Developer',
): AgentInputQueuedMessage {
  return makeQueuedItem(clientId, text, {
    origin: {
      kind: 'orca',
      senderLabel,
      senderSessionId,
      displayText: text,
    },
    orcaPeerDelivery: { peerRole: 'peer' },
  });
}

function makeLeadItem(clientId: string, text: string): AgentInputQueuedMessage {
  return makeQueuedItem(clientId, text, {
    origin: {
      kind: 'orca',
      senderLabel: 'Lead',
      senderSessionId: 'lead-1',
      displayText: text,
    },
  });
}

let snapshotDbOwnerSeq = 0;

function createSnapshotDb() {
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
      client_id TEXT,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      agent_meta TEXT,
      created_at INTEGER NOT NULL,
      rewind_at INTEGER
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
  snapshotDbOwnerSeq += 1;
  setCurrentDbClient(client, `pr1-test-owner-${snapshotDbOwnerSeq}`);
  let closed = false;
  return {
    sqlite,
    isClosed: () => closed,
    insertSession(id: string) {
      sqlite.prepare('INSERT OR IGNORE INTO sessions (id, title, status) VALUES (?, ?, ?)').run(id, id, 'active');
    },
    insertUserMessage(sessionId: string, clientId: string, content: string) {
      sqlite.prepare(
        'INSERT OR IGNORE INTO messages (id, session_id, client_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(`msg-${clientId}`, sessionId, clientId, 'user', content, Date.now());
    },
    async close() {
      closed = true;
      clearCurrentDbClient();
      await client.dispose();
    },
  };
}

function createDesktopHarness(opts: {
  peerCollabEnabled?: boolean;
  sameTurnSteerSupported?: boolean;
  onEngineSteer?: (payload: unknown, sendOpts: Record<string, unknown> | undefined) => Promise<void>;
  screenUserMessage?: NonNullable<ConstructorParameters<typeof AgentInputCoordinator>[0]['screenUserMessage']>;
  sqliteDb?: ReturnType<typeof createSnapshotDb>;
  durableReceipts?: boolean;
} = {}) {
  let peerCollab = opts.peerCollabEnabled ?? false;
  let running = true;
  let turnGeneration = 1;
  let supported = opts.sameTurnSteerSupported ?? true;
  let inMemorySnapshot: AgentInputQueueSnapshotState = {
    items: [],
    orcaReportsStopped: false,
    queuePausedByUser: false,
  };
  const persistedBySession = new Map<string, Set<string>>();
  const sentTurns: Array<{ clientId: string; text: string }> = [];
  const engineSteerCalls: Array<{ payload: unknown; messageUuid?: string; turnGeneration: number }> = [];

  const liveSession = {
    id: 'worker-a',
    instanceId: 'desktop-inst-1',
    agentKind: 'claude-code' as const,
    capabilities: {
      sameTurnSteer: {
        get supported() { return supported; },
      },
    },
    isTurnRunning: () => running,
    getTurnGeneration: () => turnGeneration,
    steer: async (payload: unknown, sendOpts?: Record<string, unknown>) => {
      engineSteerCalls.push({
        payload,
        messageUuid: typeof sendOpts?.messageUuid === 'string' ? sendOpts.messageUuid : undefined,
        turnGeneration,
      });
      if (opts.onEngineSteer) {
        await opts.onEngineSteer(payload, sendOpts);
      }
    },
  };

  const steerTx = createMakerSteerTransaction({
    maker: {
      getSession: (id) => (id === liveSession.id ? liveSession as never : null),
      getSessionMeta: async () => ({ title: 'Worker A', parentSessionId: null }),
    },
    assertInputAllowed: async () => {},
    assertInputCurrent: () => {},
    prepareUserMessageForAgent: async (_id, message) => message as never,
    readReplyQuoteNote: async () => null,
    readAutoReviewHistory: async () => [],
    readSessionSource: async () => null,
    getHostSourceDevice: () => undefined,
    getResolvedMainLocale: () => 'en',
    getMainClassicalStyle: () => 'plain',
    wireNoteMemory: {
      reserve: async () => ({
        notes: {},
        commit: () => {},
        markDeviceUncertain: () => {},
        [Symbol.dispose]: () => {},
      }) as never,
    },
    inputHandoffSteerNote: () => null,
    inputHandoffNoteDelivered: () => {},
    mcpAppModelContext: async () => undefined as never,
    publishUiSessionIntervention: () => {},
    log: { info: () => {}, warn: () => {}, debug: () => {} },
  });

  const durableEnabled = opts.durableReceipts !== false;
  const useSqlite = opts.sqliteDb !== undefined;

  const makeCoordinator = (enabledOverride?: () => boolean) => new AgentInputCoordinator({
    emitProjection: () => {},
    getSdkSessionId: async () => 'sdk-worker-a',
    getAgentKind: () => 'claude-code',
    closeSessionForRebuild: async () => {},
    isTurnRunning: () => running,
    getTurnSessionIdentity: () => liveSession,
    getTurnGeneration: () => turnGeneration,
    supportsSameTurnSteer: () => supported,
    hasPendingInteraction: () => false,
    isOrcaPeerCollabEnabled: enabledOverride ?? (() => peerCollab),
    ...(opts.screenUserMessage ? { screenUserMessage: opts.screenUserMessage } : {}),
    sendToAgent: async (_sid, message, _createOpts, sendOpts) => {
      turnGeneration += 1;
      sendOpts.onVendorTurnReserved?.(turnGeneration);
      const clientId = sendOpts.persistUserMessage?.clientId ?? 'unknown';
      const text = typeof message === 'string'
        ? message
        : typeof message.content === 'string'
          ? message.content
          : JSON.stringify(message.content);
      sentTurns.push({ clientId, text });
      await sendOpts.persistUserMessage?.onPersisted?.();
      running = true;
      return { kind: 'session-dispatch', source: 'pr1-test', dispatched: true };
    },
    steerToAgent: async (sid, msg, sendOpts) => {
      await steerTx(sid, msg, sendOpts);
    },
    abortSession: async () => {
      running = false;
    },
    createUserMessage: async (sid, row) => {
      const clientId = typeof row?.clientId === 'string' ? row.clientId : undefined;
      if (clientId && durableEnabled) {
        if (opts.sqliteDb) {
          opts.sqliteDb.insertUserMessage(sid, clientId, typeof row.content === 'string' ? row.content : '');
        } else {
          const set = persistedBySession.get(sid) ?? new Set<string>();
          set.add(clientId);
          persistedBySession.set(sid, set);
        }
      }
      return { id: `msg-${clientId ?? '1'}` } as never;
    },
    ...(durableEnabled
      ? {
          getPersistedClientIds: useSqlite
            ? getPersistedInputClientIds
            : async (sid: string, ids: string[], batchRecoveryIds?: ReadonlySet<string>) => {
                if (batchRecoveryIds && batchRecoveryIds.size > 0) return new Set<string>();
                const stored = persistedBySession.get(sid) ?? new Set<string>();
                return new Set(ids.filter((id) => stored.has(id)));
              },
          readPersistedInputReceipts: useSqlite
            ? readPersistedInputReceiptStates
            : async (sid: string, ids: string[]) => {
                const stored = persistedBySession.get(sid) ?? new Set<string>();
                return new Map(ids.map((id) => [id, stored.has(id) ? 'accepted' as const : 'absent' as const]));
              },
        }
      : {}),
    touchUserSend: async () => {},
    persistQueueSnapshot: async (sid, items, orcaReportsStopped, queuePausedByUser) => {
      if (useSqlite) {
        if (opts.sqliteDb?.isClosed()) return;
        await saveAgentInputQueueSnapshot(sid, items, orcaReportsStopped, queuePausedByUser);
      } else {
        inMemorySnapshot = {
          items: JSON.parse(JSON.stringify(items)),
          orcaReportsStopped: Boolean(orcaReportsStopped),
          queuePausedByUser: Boolean(queuePausedByUser),
        };
      }
    },
    loadQueueSnapshot: async (sid) => (
      useSqlite
        ? loadAgentInputQueueSnapshotState(sid)
        : JSON.parse(JSON.stringify(inMemorySnapshot))
    ),
    awaitQueuePersistence: async (sid) => {
      if (useSqlite) await awaitAgentInputQueueSnapshotPersistence(sid);
    },
  });

  const coordinator = makeCoordinator();
  return {
    coordinator,
    makeCoordinator,
    liveSession,
    sentTurns,
    engineSteerCalls,
    setRunning(next: boolean) { running = next; },
    setTurnGeneration(next: number) { turnGeneration = next; },
    setSupported(next: boolean) { supported = next; },
    setPeerCollab(next: boolean) { peerCollab = next; },
    getTurnGeneration: () => turnGeneration,
    getSnapshot: () => inMemorySnapshot,
    setSnapshot(next: AgentInputQueueSnapshotState) { inMemorySnapshot = next; },
  };
}

function createDesktopDispatcher(
  h: ReturnType<typeof createDesktopHarness>,
  opts: {
    sid?: string;
    locked?: boolean;
    enabled?: () => boolean;
    shouldQueueNewTurn?: () => boolean;
    onEnqueue?: (item: AgentInputQueuedMessage) => void;
    onDirectSend?: (clientId: string) => void;
    resolveWorkerSessionLink?: (workerId: string) => Promise<{ leadSessionId: string; workerSessionId: string } | null>;
  } = {},
) {
  const sid = opts.sid ?? 'worker-a';
  return createOrcaInterAgentDispatcher({
    planOrcaRosterNote: async () => null,
    createId: () => 'generated-id',
    getSessionMeta: async () => ({ id: sid }),
    getSessionRowSnapshot: async () => ({ title: 'Worker A', status: 'active', userSendAt: null }),
    getLiveSession: () => h.liveSession as never,
    shouldQueueNewTurn: opts.shouldQueueNewTurn ?? (() => true),
    hasSendToSessionLock: () => Boolean(opts.locked),
    steerControlInput: (id, item, turn) => h.coordinator.steerControlInput(id, { item }, turn),
    steerControlInputWithOutcome: (id, item, turn) => h.coordinator.steerControlInputWithOutcome(id, { item }, turn),
    checkPeerDeliveryReceipt: (id, clientId) => h.coordinator.checkPeerDeliveryReceipt(id, clientId),
    isOrcaPeerCollabEnabled: opts.enabled ?? (() => true),
    buildCreateOptsForQueuedSession: async () => ({
      agentKind: 'claude-code',
      model: 'claude-sonnet-4-6',
      workingDir: '/tmp/orca-pr1-desktop-test',
      permissionMode: 'default',
    }),
    enqueueQueuedMessage: async (id, item) => {
      if (isOrcaPeerDeliveryItem(item)) {
        await h.coordinator.enqueueDurably(id, item);
        opts.onEnqueue?.(item);
        return;
      }
      opts.onEnqueue?.(item);
      h.coordinator.enqueue(id, item);
    },
    reserveNextQueuedMessage: async () => false,
    sendToSessionInternal: async (sendParams) => {
      opts.onDirectSend?.(sendParams.clientId);
      return { ok: false, errorCode: 'BUSY', message: 'busy' };
    },
    isSessionRunningError: () => false,
    createDbMessage: async () => ({ id: 'db-1' }),
    beginDirectTurnChangeSet: async () => {},
    abortDirectTurnChangeSet: () => {},
    resolveWorkerSenderLabel: async () => 'Developer',
    resolveWorkerSessionLink: opts.resolveWorkerSessionLink
      ?? (async (workerId) => ({ leadSessionId: 'lead-1', workerSessionId: `dev-${workerId}` })),
  });
}

describe('PR1 Desktop queue & steer isolation (1.05-C to 1.10-C)', () => {
  const originalFlag = process.env.CINDY_ORCA_PEER_COLLAB;

  afterEach(() => {
    if (originalFlag === undefined) delete process.env.CINDY_ORCA_PEER_COLLAB;
    else process.env.CINDY_ORCA_PEER_COLLAB = originalFlag;
    clearCurrentDbClient();
  });

  it('1.05-C: isolates single uncertain peer steer across direct/queued, in-flight switch-off/stop/idle, standard steer retry, and restart', async () => {
    const db = createSnapshotDb();
    db.insertSession('worker-a');
    try {
      const h = createDesktopHarness({
        peerCollabEnabled: true,
        sqliteDb: db,
        onEngineSteer: async () => {
          throw new Error('Codex turn/steer did not acknowledge within 15000ms');
        },
      });
      await h.coordinator.ensureQueueRestored('worker-a');

      const directOutcome = await h.coordinator.steerControlInputWithOutcome(
        'worker-a',
        { item: makePeerItem('peer-direct-1', 'check build status') },
        { session: h.liveSession, turnGeneration: h.getTurnGeneration() },
      );
      expect(directOutcome).toEqual({ kind: 'uncertain', reason: 'STEER_UNCERTAIN', isolated: true });
      expect(h.engineSteerCalls).toHaveLength(1);
      expect(h.coordinator.isQueuePaused('worker-a')).toBe(false);
      expect(h.coordinator.hasUncertainPeerSteerItem('worker-a', 'peer-direct-1')).toBe(true);

      h.coordinator.enqueue('worker-a', makePeerItem('peer-queued-2', 'queued steer check', 'dev-2', 'Dev2'));
      const reorder = createQueueReorderAdapter({
        getLiveSession: () => h.liveSession,
        hasSendToSessionLock: () => false,
        getCoordinator: () => h.coordinator,
      });
      expect(await reorder.steerStoredControlMessageDetailed('worker-a', 'peer-queued-2'))
        .toEqual({ kind: 'queued', reason: 'STEER_UNCERTAIN' });
      expect(h.engineSteerCalls).toHaveLength(2);
      expect(h.coordinator.isQueuePaused('worker-a')).toBe(false);
      expect(h.coordinator.getUncertainPeerSteerClientIds('worker-a')).toEqual(['peer-direct-1', 'peer-queued-2']);

      h.coordinator.enqueue('worker-a', makeQueuedItem('user-1', 'user follow-up'));
      h.coordinator.enqueue('worker-a', makeLeadItem('lead-1', 'lead directive'));
      h.coordinator.enqueue('worker-a', makePeerItem('peer-other-3', 'other peer note', 'qa-1', 'QA'));

      expect(await h.coordinator.steerControlInputWithOutcome(
        'worker-a',
        { item: makePeerItem('peer-direct-1', 'check build status') },
        { session: h.liveSession, turnGeneration: h.getTurnGeneration() },
      )).toEqual({ kind: 'uncertain', reason: 'STEER_UNCERTAIN', isolated: true });
      expect(await h.coordinator.steer('worker-a', makePeerItem('peer-direct-1', 'check build status'), { removeFromQueue: true })).toBe(false);
      expect(h.engineSteerCalls).toHaveLength(2);

      for (let i = 0; i < 4; i += 1) {
        h.setRunning(false);
        h.coordinator.onTurnEvent('worker-a', 'done');
        await flushAsync();
      }
      expect(h.sentTurns.map((t) => t.clientId)).toEqual(['user-1', 'lead-1', 'peer-other-3']);

      await awaitAgentInputQueueSnapshotPersistence('worker-a');
      expect(await listResumableQueuedSessionIds()).toEqual([]);
      expect(await readInputDeliveryReceipts('worker-a', ['peer-direct-1', 'peer-queued-2'])).toEqual([
        { clientId: 'peer-direct-1', state: 'unknown' },
        { clientId: 'peer-queued-2', state: 'unknown' },
      ]);

      const restarted = h.makeCoordinator(() => true);
      await restarted.ensureQueueRestored('worker-a');
      expect(restarted.getUncertainPeerSteerClientIds('worker-a')).toEqual(['peer-direct-1', 'peer-queued-2']);
      expect(restarted.isQueuePaused('worker-a')).toBe(false);
      restarted.resume('worker-a');
      await flushAsync();
      expect(h.sentTurns.map((t) => t.clientId)).toEqual(['user-1', 'lead-1', 'peer-other-3']);
      expect(h.engineSteerCalls).toHaveLength(2);
    } finally {
      await db.close();
    }

    for (const mode of ['stop', 'disable', 'both', 'idle'] as const) {
      for (const stored of [true, false]) {
        let fail!: () => void;
        const engine = new Promise<void>((_, reject) => {
          fail = () => reject(new Error('delivery uncertain'));
        });
        const h = createDesktopHarness({ peerCollabEnabled: true, onEngineSteer: async () => engine });
        await h.coordinator.ensureQueueRestored('worker-a');
        const item = makePeerItem('inflight-peer', 'only once');
        if (stored) h.coordinator.enqueue('worker-a', item);
        const pending = h.coordinator.steerControlInputWithOutcome(
          'worker-a',
          stored ? { queuedClientId: 'inflight-peer' } : { item },
          { session: h.liveSession, turnGeneration: 1 },
        );
        await flushAsync();
        expect(h.engineSteerCalls).toHaveLength(1);
        if (mode === 'disable' || mode === 'both') h.setPeerCollab(false);
        if (mode === 'stop' || mode === 'both') h.coordinator.stop('worker-a', { keepQueue: true, pauseQueue: true });
        if (mode === 'idle') {
          h.setRunning(false);
          h.coordinator.onTurnEvent('worker-a', 'done');
        }
        await flushAsync();
        if (mode === 'disable') {
          const midSnapshot = h.getSnapshot().items.find((entry) => entry.clientId === 'inflight-peer');
          expect(isUncertainPeerSteerItem(midSnapshot), `${mode}:${stored}`).toBe(true);
        }
        fail();
        const result = await pending;
        await flushAsync();
        expect(result, `${mode}:${stored}`).toEqual({ kind: 'uncertain', reason: 'STEER_UNCERTAIN', isolated: true });
        expect(h.coordinator.getUncertainPeerSteerClientIds('worker-a'), `${mode}:${stored}`).toContain('inflight-peer');
        h.setRunning(false);
        h.coordinator.onTurnEvent('worker-a', 'done');
        h.coordinator.resume('worker-a');
        await flushAsync();
        expect(h.sentTurns.map((t) => t.clientId), `${mode}:${stored}`).not.toContain('inflight-peer');
      }
    }
  });

  it('1.06-C: preserves per-item hold, user whole-queue pause, restore protection, and engine recovery without auto-resending uncertain peer items', async () => {
    const h = createDesktopHarness({
      peerCollabEnabled: true,
      onEngineSteer: async () => {
        throw Object.assign(new Error('pi rpc timeout after 15000ms: steer'), {
          code: 'PI_RPC_TIMEOUT',
          commandType: 'steer',
        });
      },
    });
    await h.coordinator.ensureQueueRestored('worker-a');

    h.coordinator.enqueue('worker-a', makeQueuedItem('held-item', 'hold me'));
    h.coordinator.hold('worker-a', 'held-item');
    h.coordinator.enqueue('worker-a', makeQueuedItem('normal-item', 'run me'));

    expect(await h.coordinator.steerControlInputWithOutcome(
      'worker-a',
      { item: makePeerItem('peer-uncertain-1', 'uncertain with hold') },
      { session: h.liveSession, turnGeneration: h.getTurnGeneration() },
    )).toEqual({ kind: 'uncertain', reason: 'STEER_UNCERTAIN', isolated: true });
    expect(h.coordinator.getQueueControlSnapshot('worker-a').pendingQueue.find((i) => i.clientId === 'held-item')?.held).toBe(true);

    h.coordinator.stop('worker-a', { keepQueue: true, pauseQueue: true });
    await flushAsync();
    expect(h.coordinator.isQueuePaused('worker-a')).toBe(true);
    expect(h.coordinator.hasUncertainPeerSteerItem('worker-a', 'peer-uncertain-1')).toBe(true);

    const afterRestart = h.makeCoordinator(() => true);
    await afterRestart.ensureQueueRestored('worker-a');
    expect(afterRestart.isQueuePaused('worker-a')).toBe(true);
    expect(afterRestart.hasUncertainPeerSteerItem('worker-a', 'peer-uncertain-1')).toBe(true);
    expect(afterRestart.getQueueControlSnapshot('worker-a').pendingQueue.find((i) => i.clientId === 'held-item')?.held).toBe(true);
    expect(h.sentTurns).toHaveLength(0);

    afterRestart.resume('worker-a');
    await flushAsync();
    expect(h.sentTurns.map((t) => t.clientId)).toEqual(['normal-item']);

    h.setRunning(false);
    afterRestart.onTurnEvent('worker-a', 'done');
    await flushAsync();
    expect(h.sentTurns.map((t) => t.clientId)).toEqual(['normal-item']);

    afterRestart.releaseHold('worker-a');
    await flushAsync();
    expect(h.sentTurns.map((t) => t.clientId)).toEqual(['normal-item', 'held-item']);

    h.setRunning(false);
    afterRestart.onTurnEvent('worker-a', 'done');
    await flushAsync();
    expect(h.sentTurns.map((t) => t.clientId)).toEqual(['normal-item', 'held-item']);
    expect(afterRestart.hasUncertainPeerSteerItem('worker-a', 'peer-uncertain-1')).toBe(true);

    const restoreHarness = createDesktopHarness({
      peerCollabEnabled: true,
      onEngineSteer: async () => {
        throw new Error('Codex turn/steer did not acknowledge within 15000ms');
      },
    });
    restoreHarness.setRunning(false);
    restoreHarness.setSnapshot({
      items: [
        makeQueuedItem('restored-user', 'after crash'),
        makePeerItem('peer-restored-uncertain', 'isolated before crash'),
      ].map((entry) => entry.clientId === 'peer-restored-uncertain'
        ? { ...entry, orcaPeerDelivery: { peerRole: 'peer' as const, steerState: 'uncertain' as const } }
        : entry),
      orcaReportsStopped: false,
      queuePausedByUser: false,
    });
    await restoreHarness.coordinator.ensureQueueRestored('worker-a');
    expect(restoreHarness.coordinator.getProjection('worker-a').queuePaused).toBe(true);

    restoreHarness.setRunning(true);
    expect(await restoreHarness.coordinator.steerControlInputWithOutcome(
      'worker-a',
      { item: makePeerItem('peer-during-restore', 'do not break restore pause') },
      { session: restoreHarness.liveSession, turnGeneration: restoreHarness.getTurnGeneration() },
    )).toEqual({ kind: 'fallback', reason: 'INPUT_BOUNDARY_BUSY' });
    expect(restoreHarness.coordinator.getProjection('worker-a').queuePaused).toBe(true);
    expect(restoreHarness.sentTurns).toHaveLength(0);

    restoreHarness.setRunning(false);
    restoreHarness.coordinator.onTurnEvent('worker-a', 'done');
    await flushAsync();
    expect(restoreHarness.sentTurns).toHaveLength(0);

    restoreHarness.coordinator.resume('worker-a');
    await flushAsync();
    expect(restoreHarness.sentTurns.map((t) => t.clientId)).toEqual(['restored-user']);
    expect(restoreHarness.coordinator.hasUncertainPeerSteerItem('worker-a', 'peer-restored-uncertain')).toBe(true);
  });

  it('1.07-C: classifies all 5 steer causes and conflicting structured rejections across direct steer and queued->steer promotion', async () => {
    expect(classifySteerFailure(new TurnDispatchRejectedError('not dispatched'))).toBe('not-inserted-queue-allowed');
    expect(classifySteerFailure(Object.assign(new TurnDispatchRejectedError('refused'), { queueAllowed: false }))).toBe('rejected');
    expect(classifySteerFailure(Object.assign(new Error('not inserted'), { code: 'STEER_NOT_INSERTED', queueAllowed: true }))).toBe('not-inserted-queue-allowed');
    expect(classifySteerFailure(Object.assign(new Error('not inserted'), { code: 'STEER_NOT_INSERTED', queueAllowed: false }))).toBe('rejected');
    expect(classifySteerFailure(Object.assign(new Error('not inserted'), { code: 'STEER_NOT_INSERTED' }))).toBe('uncertain');
    expect(classifySteerFailure(new RemoteAgentRemoteError({ code: 'TURN_DISPATCH_REJECTED', message: 'not sent' }))).toBe('not-inserted-queue-allowed');
    expect(classifySteerFailure(Object.assign(new Error('This session does not support same-turn steer'), { code: 'PERMISSION_DENIED' }))).toBe('rejected');
    expect(classifySteerFailure(Object.assign(new Error('Session worker-a has no active turn'), { code: 'PERMISSION_DENIED' }))).toBe('rejected');
    expect(classifySteerFailure(new Error('untyped engine failure'))).toBe('uncertain');

    const scenarios: Array<{
      name: string;
      supported?: boolean;
      locked?: boolean;
      error?: Error;
      screenBlock?: boolean;
      expectedDirectKind: 'fallback' | 'rejected' | 'queued';
      expectedDirectReason?: string;
      expectedDirectNotInserted?: boolean;
      expectedDirectEngineCalls: number;
      expectedQueuedDetailed: Record<string, unknown>;
      expectedQueuedLegacy: Record<string, unknown>;
      expectedQueuedEngineCalls: number;
    }> = [
      {
        name: 'unsupported',
        supported: false,
        expectedDirectKind: 'fallback',
        expectedDirectReason: 'STEER_UNSUPPORTED',
        expectedDirectEngineCalls: 0,
        expectedQueuedDetailed: { kind: 'queued', reason: 'STEER_UNSUPPORTED' },
        expectedQueuedLegacy: { kind: 'queued', reason: 'STEER_UNSUPPORTED' },
        expectedQueuedEngineCalls: 0,
      },
      {
        name: 'boundary-busy',
        locked: true,
        expectedDirectKind: 'fallback',
        expectedDirectReason: 'INPUT_BOUNDARY_BUSY',
        expectedDirectEngineCalls: 0,
        expectedQueuedDetailed: { kind: 'queued', reason: 'INPUT_BOUNDARY_BUSY' },
        expectedQueuedLegacy: { kind: 'queued', reason: 'INPUT_BOUNDARY_BUSY' },
        expectedQueuedEngineCalls: 0,
      },
      {
        name: 'not-inserted-queue-allowed',
        error: new TurnDispatchRejectedError('pre-dispatch reject'),
        expectedDirectKind: 'fallback',
        expectedDirectReason: 'INPUT_BOUNDARY_BUSY',
        expectedDirectNotInserted: true,
        expectedDirectEngineCalls: 1,
        expectedQueuedDetailed: { kind: 'queued', reason: 'STEER_NOT_INSERTED' },
        expectedQueuedLegacy: { kind: 'queued', reason: 'INPUT_BOUNDARY_BUSY' },
        expectedQueuedEngineCalls: 1,
      },
      {
        name: 'permission-rejected',
        error: Object.assign(new Error('[PERMISSION_DENIED] blocked by policy'), { code: 'PERMISSION_DENIED' }),
        expectedDirectKind: 'rejected',
        expectedDirectEngineCalls: 1,
        expectedQueuedDetailed: { kind: 'rejected', reason: 'STEER_REJECTED', message: '[INTERNAL] [PERMISSION_DENIED] blocked by policy' },
        expectedQueuedLegacy: { kind: 'gone' },
        expectedQueuedEngineCalls: 1,
      },
      {
        name: 'denied-with-unsupported-text',
        error: Object.assign(new Error('This session does not support same-turn steer'), { code: 'PERMISSION_DENIED' }),
        expectedDirectKind: 'rejected',
        expectedDirectEngineCalls: 1,
        expectedQueuedDetailed: { kind: 'rejected', reason: 'STEER_REJECTED', message: 'This session does not support same-turn steer' },
        expectedQueuedLegacy: { kind: 'gone' },
        expectedQueuedEngineCalls: 1,
      },
      {
        name: 'denied-with-no-active-turn-text',
        error: Object.assign(new Error('Session worker-a has no active turn'), { code: 'PERMISSION_DENIED' }),
        expectedDirectKind: 'rejected',
        expectedDirectEngineCalls: 1,
        expectedQueuedDetailed: { kind: 'rejected', reason: 'STEER_REJECTED', message: 'Session worker-a has no active turn' },
        expectedQueuedLegacy: { kind: 'gone' },
        expectedQueuedEngineCalls: 1,
      },
      {
        name: 'denied-fallback-queue-allowed-false',
        error: Object.assign(new TurnDispatchRejectedError('refused before dispatch'), { queueAllowed: false }),
        expectedDirectKind: 'rejected',
        expectedDirectEngineCalls: 1,
        expectedQueuedDetailed: { kind: 'rejected', reason: 'STEER_REJECTED', message: 'refused before dispatch' },
        expectedQueuedLegacy: { kind: 'gone' },
        expectedQueuedEngineCalls: 1,
      },
      {
        name: 'content-blocked',
        screenBlock: true,
        expectedDirectKind: 'rejected',
        expectedDirectEngineCalls: 0,
        expectedQueuedDetailed: { kind: 'rejected', reason: 'STEER_REJECTED', message: 'Message was blocked by input screening.' },
        expectedQueuedLegacy: { kind: 'gone' },
        expectedQueuedEngineCalls: 0,
      },
      {
        name: 'untyped-unknown',
        error: new Error('unclassified transport failure'),
        expectedDirectKind: 'queued',
        expectedDirectReason: 'STEER_UNCERTAIN',
        expectedDirectEngineCalls: 1,
        expectedQueuedDetailed: { kind: 'queued', reason: 'STEER_UNCERTAIN' },
        expectedQueuedLegacy: { kind: 'queued', reason: 'STEER_UNCERTAIN' },
        expectedQueuedEngineCalls: 1,
      },
    ];

    for (const scenario of scenarios) {
      const h = createDesktopHarness({
        peerCollabEnabled: true,
        sameTurnSteerSupported: scenario.supported ?? true,
        onEngineSteer: async () => {
          if (scenario.error) throw scenario.error;
        },
        ...(scenario.screenBlock
          ? {
              screenUserMessage: async () => ({
                action: 'block' as const,
                ghostId: 'guard',
                ghostName: 'Guard',
                reason: 'blocked by content policy',
              }),
            }
          : {}),
      });
      await h.coordinator.ensureQueueRestored('worker-a');
      if (scenario.locked) h.coordinator.setInteractionLock('worker-a', 'test-boundary-lock', true);

      const enqueuedDirect: string[] = [];
      const dispatcher = createDesktopDispatcher(h, {
        locked: scenario.locked,
        onEnqueue: (item) => { enqueuedDirect.push(item.clientId); },
      });

      const directHandoff = await attemptHandoffSteer({
        delivery: 'steer',
        deferredUntilIdle: Boolean(scenario.locked),
        getLiveSession: () => h.liveSession,
        buildItem: async () => makePeerItem(`handoff-${scenario.name}`, `msg ${scenario.name}`),
        steerControlInput: (item, expectedTurn) => h.coordinator.steerControlInput('worker-a', { item }, expectedTurn),
        steerControlInputWithOutcome: (item, expectedTurn) =>
          h.coordinator.steerControlInputWithOutcome('worker-a', { item }, expectedTurn),
      });
      expect(directHandoff.kind, scenario.name).toBe(scenario.expectedDirectKind);
      if (scenario.expectedDirectReason && 'steerFallbackReason' in directHandoff) {
        expect(directHandoff.steerFallbackReason, scenario.name).toBe(scenario.expectedDirectReason);
      }
      if (scenario.expectedDirectNotInserted && directHandoff.kind === 'fallback') {
        expect(directHandoff.steerNotInserted, scenario.name).toBe(true);
      }
      expect(h.engineSteerCalls.length, scenario.name).toBe(scenario.expectedDirectEngineCalls);

      const dispatchRes = await dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: 'worker-a',
        rawContent: `peer ${scenario.name}`,
        source: 'worker',
        workerId: 'a',
        senderLabel: 'Developer',
        delivery: 'steer',
        peerDelivery: true,
        reportClientId: `direct-${scenario.name}`,
        meta: { source: 'orca-peer-test', context: scenario.name },
      });
      if (scenario.expectedDirectKind === 'rejected') {
        expect(dispatchRes.ok, scenario.name).toBe(false);
        expect(enqueuedDirect, scenario.name).toEqual([]);
      } else if (scenario.expectedDirectKind === 'queued') {
        expect(dispatchRes.ok, scenario.name).toBe(false);
        if (!dispatchRes.ok) {
          expect(dispatchRes.clientId).toBe(`direct-${scenario.name}`);
          expect(dispatchRes.steerFallbackReason).toBe('STEER_UNCERTAIN');
          expect(dispatchRes.dispatchOutcome).toMatchObject({ kind: 'host-send', accepted: false, code: 'DELIVERY_UNKNOWN' });
        }
        expect(enqueuedDirect, scenario.name).toEqual([]);
        expect(h.coordinator.hasUncertainPeerSteerItem('worker-a', `direct-${scenario.name}`)).toBe(true);
      } else {
        expect(dispatchRes.ok, scenario.name).toBe(true);
        if (dispatchRes.ok) {
          expect(dispatchRes.mode).toBe('queued');
          expect(dispatchRes.clientId).toBe(`direct-${scenario.name}`);
          expect(dispatchRes.steerFallbackReason).toBe(scenario.expectedDirectReason);
          if (scenario.expectedDirectNotInserted) expect(dispatchRes.steerNotInserted).toBe(true);
        }
        expect(enqueuedDirect, scenario.name).toEqual([`direct-${scenario.name}`]);
      }

      const qh = createDesktopHarness({
        peerCollabEnabled: true,
        sameTurnSteerSupported: scenario.supported ?? true,
        onEngineSteer: async () => {
          if (scenario.error) throw scenario.error;
        },
        ...(scenario.screenBlock
          ? {
              screenUserMessage: async () => ({
                action: 'block' as const,
                ghostId: 'guard',
                ghostName: 'Guard',
                reason: 'blocked by content policy',
              }),
            }
          : {}),
      });
      await qh.coordinator.ensureQueueRestored('worker-a');
      qh.coordinator.enqueue('worker-a', makePeerItem(`queued-${scenario.name}`, `queued ${scenario.name}`));
      if (scenario.locked) qh.coordinator.setInteractionLock('worker-a', 'test-boundary-lock', true);
      const reorder = createQueueReorderAdapter({
        getLiveSession: () => qh.liveSession,
        hasSendToSessionLock: () => (scenario.locked ? Promise.resolve() : false),
        getCoordinator: () => qh.coordinator,
      });
      expect(await reorder.steerStoredControlMessageDetailed('worker-a', `queued-${scenario.name}`), scenario.name)
        .toEqual(scenario.expectedQueuedDetailed);
      expect(qh.engineSteerCalls.length, scenario.name).toBe(scenario.expectedQueuedEngineCalls);
      if (scenario.expectedDirectKind === 'rejected') {
        expect(qh.coordinator.hasPendingQueueItem('worker-a', `queued-${scenario.name}`)).toBe(false);
      }

      const ql = createDesktopHarness({
        peerCollabEnabled: true,
        sameTurnSteerSupported: scenario.supported ?? true,
        onEngineSteer: async () => {
          if (scenario.error) throw scenario.error;
        },
        ...(scenario.screenBlock
          ? {
              screenUserMessage: async () => ({
                action: 'block' as const,
                ghostId: 'guard',
                ghostName: 'Guard',
                reason: 'blocked by content policy',
              }),
            }
          : {}),
      });
      await ql.coordinator.ensureQueueRestored('worker-a');
      ql.coordinator.enqueue('worker-a', makePeerItem(`legacy-${scenario.name}`, `legacy ${scenario.name}`));
      if (scenario.locked) ql.coordinator.setInteractionLock('worker-a', 'test-boundary-lock', true);
      const legacyReorder = createQueueReorderAdapter({
        getLiveSession: () => ql.liveSession,
        hasSendToSessionLock: () => (scenario.locked ? Promise.resolve() : false),
        getCoordinator: () => ql.coordinator,
      });
      expect(await legacyReorder.steerStoredControlMessage('worker-a', `legacy-${scenario.name}`), scenario.name)
        .toEqual(scenario.expectedQueuedLegacy);
    }
  });

  it('sends a message once after the turn when the other computer refused to add it for its quota reserve', async () => {
    const h = createDesktopHarness({
      peerCollabEnabled: true,
      onEngineSteer: async () => {
        throw new RemoteAgentRemoteError({ code: 'TURN_DISPATCH_REJECTED',
          message: '[MODEL_SELECTION_UNAVAILABLE] Route unavailable: {"name":"","reasons":["belowReserve"]}' });
      },
    });
    await h.coordinator.ensureQueueRestored('worker-a');
    h.coordinator.enqueue('worker-a', makePeerItem('refused-for-reserve', 'one more thing'));
    const reorder = createQueueReorderAdapter({
      getLiveSession: () => h.liveSession,
      hasSendToSessionLock: () => false,
      getCoordinator: () => h.coordinator,
    });

    expect(await reorder.steerStoredControlMessageDetailed('worker-a', 'refused-for-reserve'))
      .toEqual({ kind: 'queued', reason: 'STEER_NOT_INSERTED' });
    expect(h.coordinator.hasUncertainPeerSteerItem('worker-a', 'refused-for-reserve')).toBe(false);
    expect(h.sentTurns).toEqual([]);

    h.setRunning(false);
    h.coordinator.onTurnEvent('worker-a', 'done');
    await flushAsync();
    h.setRunning(false);
    h.coordinator.onTurnEvent('worker-a', 'done');
    await flushAsync();

    expect(h.engineSteerCalls).toHaveLength(1);
    expect(h.sentTurns.map(turn => turn.clientId)).toEqual(['refused-for-reserve']);
  });

  it('1.08-C: enforces full stored correlation (including omitted UUID), requires durable receipt, preserves turn B, and blocks post-restart duplicate resend', async () => {
    const db = createSnapshotDb();
    db.insertSession('worker-a');
    try {
      const h = createDesktopHarness({
        peerCollabEnabled: true,
        sqliteDb: db,
        onEngineSteer: async () => {
          throw new Error('Codex turn/steer did not acknowledge within 15000ms');
        },
      });
      await h.coordinator.ensureQueueRestored('worker-a');

      expect(await h.coordinator.steerControlInputWithOutcome(
        'worker-a',
        { item: makePeerItem('peer-108', 'late ack check') },
        { session: h.liveSession, turnGeneration: 1 },
      )).toEqual({ kind: 'uncertain', reason: 'STEER_UNCERTAIN', isolated: true });
      const steerUuid = h.engineSteerCalls[0]?.messageUuid;
      expect(typeof steerUuid).toBe('string');

      h.coordinator.enqueue('worker-a', makeQueuedItem('turn-b', 'active turn B work'));
      h.setRunning(false);
      h.coordinator.onTurnEvent('worker-a', 'done');
      await flushAsync();
      expect(h.sentTurns.map((t) => t.clientId)).toEqual(['turn-b']);
      expect(h.getTurnGeneration()).toBe(2);

      expect(await h.coordinator.reconcileUncertainPeerSteer('worker-a', {
        clientId: 'peer-108', turnGeneration: 0, sessionInstanceId: 'desktop-inst-1', messageUuid: steerUuid, outcome: 'confirmed',
      })).toEqual({ applied: false, reason: 'turn-mismatch' });
      expect(await h.coordinator.reconcileUncertainPeerSteer('worker-a', {
        clientId: 'peer-108', turnGeneration: 2, sessionInstanceId: 'desktop-inst-1', messageUuid: steerUuid, outcome: 'confirmed',
      })).toEqual({ applied: false, reason: 'turn-mismatch' });
      expect(await h.coordinator.reconcileUncertainPeerSteer('worker-a', {
        clientId: 'wrong-client-id', turnGeneration: 1, sessionInstanceId: 'desktop-inst-1', messageUuid: steerUuid, outcome: 'confirmed',
      })).toEqual({ applied: false, reason: 'not-found' });
      expect(await h.coordinator.reconcileUncertainPeerSteer('worker-a', {
        clientId: 'peer-108', turnGeneration: 1, sessionInstanceId: 'other-inst', messageUuid: steerUuid, outcome: 'confirmed',
      })).toEqual({ applied: false, reason: 'instance-mismatch' });
      expect(await h.coordinator.reconcileUncertainPeerSteer('worker-a', {
        clientId: 'peer-108', turnGeneration: 1, sessionInstanceId: 'desktop-inst-1', messageUuid: 'wrong-uuid', outcome: 'confirmed',
      })).toEqual({ applied: false, reason: 'uuid-mismatch' });
      expect(await h.coordinator.reconcileUncertainPeerSteer('worker-a', {
        clientId: 'peer-108', turnGeneration: 1, sessionInstanceId: 'desktop-inst-1', messageUuid: undefined, outcome: 'confirmed',
      })).toEqual({ applied: false, reason: 'uuid-mismatch' });
      expect(await h.coordinator.reconcileUncertainPeerSteer('worker-a', {
        clientId: 'peer-108', outcome: 'confirmed',
      })).toEqual({ applied: false, reason: 'correlation-unavailable' });

      expect(await h.coordinator.steerControlInputWithOutcome(
        'worker-a',
        { item: makePeerItem('peer-108', 'late ack check') },
        { session: h.liveSession, turnGeneration: 2 },
      )).toEqual({ kind: 'uncertain', reason: 'STEER_UNCERTAIN', isolated: true });
      expect(h.engineSteerCalls).toHaveLength(1);
      expect(h.coordinator.getActiveInputClientId('worker-a')).toBe('turn-b');

      expect(await h.coordinator.reconcileUncertainPeerSteer('worker-a', {
        clientId: 'peer-108', turnGeneration: 1, sessionInstanceId: 'desktop-inst-1', messageUuid: steerUuid, outcome: 'confirmed',
      })).toEqual({ applied: true, clientId: 'peer-108', status: 'confirmed' });
      expect(h.coordinator.hasUncertainPeerSteerItem('worker-a', 'peer-108')).toBe(false);
      expect(h.coordinator.getActiveInputClientId('worker-a')).toBe('turn-b');
      expect(await readInputDeliveryReceipts('worker-a', ['peer-108'])).toEqual([{ clientId: 'peer-108', state: 'accepted' }]);
      expect(await h.coordinator.reconcileUncertainPeerSteer('worker-a', {
        clientId: 'peer-108', turnGeneration: 1, sessionInstanceId: 'desktop-inst-1', messageUuid: steerUuid, outcome: 'confirmed',
      })).toEqual({ applied: false, reason: 'already-settled' });

      const restarted = h.makeCoordinator(() => true);
      await restarted.ensureQueueRestored('worker-a');
      expect(await restarted.steerControlInputWithOutcome(
        'worker-a',
        { item: makePeerItem('peer-108', 'duplicate after restart') },
        { session: h.liveSession, turnGeneration: 2 },
      )).toEqual({ kind: 'steered' });
      expect(await restarted.reconcileUncertainPeerSteer('worker-a', {
        clientId: 'peer-108', turnGeneration: 1, sessionInstanceId: 'desktop-inst-1', messageUuid: steerUuid, outcome: 'confirmed',
      })).toEqual({ applied: false, reason: 'already-settled' });
      expect(h.engineSteerCalls).toHaveLength(1);
      expect(h.sentTurns.map((t) => t.clientId)).toEqual(['turn-b']);
    } finally {
      await db.close();
    }

    const noReceipt = createDesktopHarness({
      peerCollabEnabled: true,
      durableReceipts: false,
      onEngineSteer: async () => {
        throw new Error('delivery uncertain');
      },
    });
    await noReceipt.coordinator.ensureQueueRestored('worker-a');
    await noReceipt.coordinator.steerControlInputWithOutcome(
      'worker-a',
      { item: makePeerItem('peer-no-durable', 'stay unknown without durable store') },
      { session: noReceipt.liveSession, turnGeneration: 1 },
    );
    expect(await noReceipt.coordinator.reconcileUncertainPeerSteer('worker-a', {
      clientId: 'peer-no-durable',
      turnGeneration: 1,
      sessionInstanceId: 'desktop-inst-1',
      messageUuid: noReceipt.engineSteerCalls[0]?.messageUuid,
      outcome: 'confirmed',
    })).toEqual({ applied: false, reason: 'durable-receipt-unavailable' });
    expect(noReceipt.coordinator.hasUncertainPeerSteerItem('worker-a', 'peer-no-durable')).toBe(true);
  });

  it('1.09-C: stays default OFF, restores complete legacy snapshots (user/lead/held/report), rejects new peer input when OFF, and preserves already-admitted peer isolation', async () => {
    delete process.env.CINDY_ORCA_PEER_COLLAB;
    expect(isOrcaPeerCollabEnabled()).toBe(false);

    const db = createSnapshotDb();
    db.insertSession('worker-a');
    try {
      const legacyItems: AgentInputQueuedMessage[] = [
        makeQueuedItem('legacy-user', 'hello from old version'),
        makeLeadItem('legacy-lead', 'lead instruction from old version'),
        makeQueuedItem('legacy-held', 'held from old version', { held: true }),
        makeQueuedItem('legacy-report', 'worker report', {
          origin: { kind: 'orca', senderLabel: 'Worker', senderSessionId: 'w-1', displayText: 'worker report' },
          orcaReportDelivery: { workerId: 'worker-1' },
          durableDelivery: true,
        }),
      ];
      await saveAgentInputQueueSnapshot('worker-a', legacyItems, false, false);

      const offHarness = createDesktopHarness({ peerCollabEnabled: false, sqliteDb: db });
      offHarness.setRunning(false);
      await offHarness.coordinator.ensureQueueRestored('worker-a');
      expect(offHarness.coordinator.getQueueControlSnapshot('worker-a').pendingQueue.map((i) => i.clientId))
        .toEqual(['legacy-user', 'legacy-lead', 'legacy-held', 'legacy-report']);

      offHarness.coordinator.resume('worker-a');
      await flushAsync();
      for (let i = 0; i < 3; i += 1) {
        offHarness.setRunning(false);
        offHarness.coordinator.onTurnEvent('worker-a', 'done');
        await flushAsync();
      }
      expect(offHarness.sentTurns.map((t) => t.clientId)).toEqual(['legacy-user', 'legacy-lead', 'legacy-report']);
      expect(offHarness.coordinator.getQueueControlSnapshot('worker-a').pendingQueue.map((i) => i.clientId))
        .toEqual(['legacy-held']);

      const disabledEnqueued: AgentInputQueuedMessage[] = [];
      const disabledDispatcher = createDesktopDispatcher(offHarness, {
        enabled: () => false,
        onEnqueue: (item) => { disabledEnqueued.push(item); },
      });
      const rejectedPeer = await disabledDispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: 'worker-a',
        rawContent: 'peer blocked when off',
        source: 'worker',
        workerId: 'a',
        senderLabel: 'Developer',
        delivery: 'queue',
        peerDelivery: true,
        reportClientId: 'peer-when-off',
        meta: { source: 'orca-peer-test', context: 'disabled' },
      });
      expect(rejectedPeer.ok).toBe(false);
      expect(disabledEnqueued).toHaveLength(0);
      expect(offHarness.coordinator.hasPendingQueueItem('worker-a', 'peer-when-off')).toBe(false);

      offHarness.coordinator.enqueue('worker-a', makePeerItem('direct-enq-off', 'must reject'));
      expect(offHarness.coordinator.hasPendingQueueItem('worker-a', 'direct-enq-off')).toBe(false);

      offHarness.setRunning(true);
      expect(await offHarness.coordinator.steerControlInputWithOutcome(
        'worker-a',
        { item: makePeerItem('direct-steer-off', 'must reject') },
        { session: offHarness.liveSession, turnGeneration: offHarness.getTurnGeneration() },
      )).toEqual({ kind: 'rejected', reason: 'STEER_REJECTED', message: 'Orca peer collaboration is disabled' });
      expect(offHarness.engineSteerCalls).toHaveLength(0);

      const legacyReportRes = await disabledDispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: 'worker-a',
        rawContent: 'ordinary legacy report',
        source: 'worker',
        workerId: 'a',
        senderLabel: 'Developer',
        delivery: 'queue',
        reportClientId: 'legacy-report-off',
        meta: { source: 'orca-legacy-test', context: 'disabled-legacy' },
      });
      expect(legacyReportRes.ok).toBe(true);
      expect(disabledEnqueued.at(-1)?.orcaReportDelivery).toEqual({ workerId: 'a' });

      const onHarness = createDesktopHarness({
        peerCollabEnabled: true,
        sqliteDb: db,
        onEngineSteer: async () => {
          throw new Error('Codex turn/steer did not acknowledge within 15000ms');
        },
      });
      await saveAgentInputQueueSnapshot('worker-a', [], false, false);
      await onHarness.coordinator.ensureQueueRestored('worker-a');
      await onHarness.coordinator.steerControlInputWithOutcome(
        'worker-a',
        { item: makePeerItem('peer-rollback', 'must stay isolated when off') },
        { session: onHarness.liveSession, turnGeneration: 1 },
      );
      onHarness.coordinator.enqueue('worker-a', makeQueuedItem('user-after-rollback', 'ordinary user msg'));
      await awaitAgentInputQueueSnapshotPersistence('worker-a');

      const rolledBack = onHarness.makeCoordinator(() => false);
      onHarness.setRunning(false);
      await rolledBack.ensureQueueRestored('worker-a');
      expect(rolledBack.hasUncertainPeerSteerItem('worker-a', 'peer-rollback')).toBe(true);
      const restoredPeer = rolledBack.getQueueControlSnapshot('worker-a').pendingQueue[0];
      expect(isOrcaPeerDeliveryItem(restoredPeer)).toBe(true);
      expect(isUncertainPeerSteerItem(restoredPeer)).toBe(true);

      const queueControl = createSessionQueueControlService({
        getSnapshot: async (sid) => ({
          pendingQueue: [...rolledBack.getQueueControlSnapshot(sid).pendingQueue],
          consumingClientIds: [],
        }),
        replaceQueuedMessage: (sid, cid, next) => rolledBack.replaceQueuedMessage(sid, cid, next),
        removeQueuedMessage: (sid, cid) => {
          rolledBack.remove(sid, cid);
          return !rolledBack.hasPendingQueueItem(sid, cid);
        },
        steerQueuedMessage: async () => ({ kind: 'queued', reason: 'STEER_UNCERTAIN' }),
        moveQueuedMessage: () => null,
        holdQueuedMessage: (sid, cid) => { rolledBack.hold(sid, cid); },
        releaseQueueHold: (sid, _gate, cid) => { rolledBack.releaseHold(sid, cid); },
      });
      expect(await queueControl.update({
        sessionId: 'worker-a',
        queuedMessageId: 'peer-rollback',
        message: 'tamper',
        authorize: () => ({ ok: true }),
        updateText: () => true,
      })).toMatchObject({ ok: false, errorCode: 'MESSAGE_CONSUMING' });

      rolledBack.resume('worker-a');
      await flushAsync();
      expect(onHarness.sentTurns.map((t) => t.clientId)).toEqual(['user-after-rollback']);
      onHarness.setRunning(false);
      rolledBack.onTurnEvent('worker-a', 'done');
      await flushAsync();
      expect(onHarness.sentTurns.map((t) => t.clientId)).toEqual(['user-after-rollback']);
      expect(rolledBack.hasUncertainPeerSteerItem('worker-a', 'peer-rollback')).toBe(true);
    } finally {
      await awaitAgentInputQueueSnapshotPersistence('worker-a');
      await db.close();
    }
  });

  it('1.10-C: separates alternating peer senders via real dispatcher (8/9), batches same-sender peers (1/2) without worker-report mislabeling, preserves legacy report batching, and keeps 12-turn FIFO + move', async () => {
    for (const mode of ['same', 'alternate'] as const) {
      const h = createDesktopHarness({ peerCollabEnabled: true });
      await h.coordinator.ensureQueueRestored('worker-a');
      const dispatcher = createDesktopDispatcher(h);
      for (let i = 0; i < 8; i += 1) {
        const workerId = mode === 'alternate' && i % 2 === 1 ? 'b' : 'a';
        const res = await dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
          targetSessionId: 'worker-a',
          rawContent: `note-${i}`,
          source: 'worker',
          workerId,
          senderLabel: 'Developer',
          delivery: 'queue',
          peerDelivery: true,
          reportClientId: `peer-${mode}-${i}`,
          meta: { source: 'orca-peer-test', context: mode },
        });
        expect(res.ok).toBe(true);
      }
      h.coordinator.enqueue('worker-a', makeQueuedItem('u', 'user'));
      h.coordinator.enqueue('worker-a', makeLeadItem('l', 'lead'));
      while (h.coordinator.hasPendingQueuedWork('worker-a')) {
        h.setRunning(false);
        h.coordinator.onTurnEvent('worker-a', 'done');
        await flushAsync();
      }
      const order = h.sentTurns.map((t) => t.clientId);
      expect(order.indexOf('u'), mode).toBe(mode === 'alternate' ? 8 : 1);
      expect(order.indexOf('l'), mode).toBe(mode === 'alternate' ? 9 : 2);
      expect(h.sentTurns[0]?.text ?? '', mode).not.toContain('worker reports');
    }

    const hNoSender = createDesktopHarness({ peerCollabEnabled: true });
    await hNoSender.coordinator.ensureQueueRestored('worker-a');
    const noSenderDispatcher = createDesktopDispatcher(hNoSender, {
      resolveWorkerSessionLink: async () => null,
    });
    for (let i = 0; i < 2; i += 1) {
      const res = await noSenderDispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: 'worker-a',
        rawContent: `anon-${i}`,
        source: 'worker',
        workerId: 'a',
        senderLabel: 'Developer',
        delivery: 'queue',
        peerDelivery: true,
        reportClientId: `anon-${i}`,
        meta: { source: 'orca-peer-test', context: 'no-sender' },
      });
      expect(res.ok).toBe(true);
    }
    while (hNoSender.coordinator.hasPendingQueuedWork('worker-a')) {
      hNoSender.setRunning(false);
      hNoSender.coordinator.onTurnEvent('worker-a', 'done');
      await flushAsync();
    }
    expect(hNoSender.sentTurns.map((t) => t.clientId)).toEqual(['anon-0', 'anon-1']);

    const hLegacyReports = createDesktopHarness({ peerCollabEnabled: false });
    await hLegacyReports.coordinator.ensureQueueRestored('worker-a');
    const legacyDispatcher = createDesktopDispatcher(hLegacyReports, { enabled: () => false });
    for (let i = 0; i < 8; i += 1) {
      const res = await legacyDispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: 'worker-a',
        rawContent: `report-${i}`,
        source: 'worker',
        workerId: i % 2 === 1 ? 'b' : 'a',
        senderLabel: 'Developer',
        delivery: 'queue',
        reportClientId: `legacy-rep-${i}`,
        meta: { source: 'orca-legacy-test', context: 'legacy-reports' },
      });
      expect(res.ok).toBe(true);
    }
    hLegacyReports.coordinator.enqueue('worker-a', makeQueuedItem('u-leg', 'user'));
    while (hLegacyReports.coordinator.hasPendingQueuedWork('worker-a')) {
      hLegacyReports.setRunning(false);
      hLegacyReports.coordinator.onTurnEvent('worker-a', 'done');
      await flushAsync();
    }
    expect(hLegacyReports.sentTurns.map((t) => t.clientId)).toEqual(['legacy-rep-0', 'u-leg']);
    expect(hLegacyReports.sentTurns[0]?.text).toContain('[8 worker reports, in the order they were sent]');

    const hSessionAlt = createDesktopHarness({ peerCollabEnabled: true });
    await hSessionAlt.coordinator.ensureQueueRestored('worker-a');
    for (let i = 1; i <= 8; i += 1) {
      hSessionAlt.coordinator.enqueue('worker-a', makeQueuedItem(`s-alt-${i}`, `s-alt-${i}`, {
        origin: { kind: 'session', senderSessionId: i % 2 === 1 ? 'peer-a' : 'peer-b', displayText: `s-alt-${i}` },
      }));
    }
    hSessionAlt.coordinator.enqueue('worker-a', makeQueuedItem('s-user', 'user'));
    hSessionAlt.coordinator.enqueue('worker-a', makeLeadItem('s-lead', 'lead'));
    while (hSessionAlt.coordinator.hasPendingQueuedWork('worker-a')) {
      hSessionAlt.setRunning(false);
      hSessionAlt.coordinator.onTurnEvent('worker-a', 'done');
      await flushAsync();
    }
    expect(hSessionAlt.sentTurns.map((t) => t.clientId).indexOf('s-user')).toBe(8);
    expect(hSessionAlt.sentTurns.map((t) => t.clientId).indexOf('s-lead')).toBe(9);

    const hStream = createDesktopHarness({ peerCollabEnabled: true });
    await hStream.coordinator.ensureQueueRestored('worker-a');
    hStream.coordinator.enqueue('worker-a', makeQueuedItem('m-1', 'msg 1'));
    hStream.coordinator.enqueue('worker-a', makeQueuedItem('m-2', 'msg 2'));
    hStream.coordinator.enqueue('worker-a', makeQueuedItem('m-3', 'msg 3'));
    hStream.coordinator.move('worker-a', 'm-3', 0);
    for (let turn = 1; turn <= 12; turn += 1) {
      if (turn >= 4) hStream.coordinator.enqueue('worker-a', makeQueuedItem(`m-${turn}`, `msg ${turn}`));
      hStream.setRunning(false);
      hStream.coordinator.onTurnEvent('worker-a', 'done');
      await flushAsync();
    }
    expect(hStream.sentTurns.map((t) => t.clientId))
      .toEqual(['m-3', 'm-1', 'm-2', 'm-4', 'm-5', 'm-6', 'm-7', 'm-8', 'm-9', 'm-10', 'm-11', 'm-12']);
  });

  it('1.08-C/1.09-C: enforces single-flight ack, receipt read-error/removed fail-closed, cross-delivery dedup, and async switch-off admission', async () => {
    const sid = 'worker-a';
    const dispatchPeer = (
      dispatcher: ReturnType<typeof createDesktopDispatcher>,
      clientId: string,
      delivery: 'steer' | 'queue' = 'steer',
    ) => dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: sid,
      rawContent: 'only-one-desktop',
      source: 'worker',
      workerId: 'a',
      senderLabel: 'Developer',
      delivery,
      peerDelivery: true,
      reportClientId: clientId,
      meta: { source: 'orca-peer-test', context: 'r3-boundary' },
    });

    const modes = [
      'concurrent-ack',
      'removed',
      'confirmed-read-error',
      'closed-before-enqueue',
      'queue-retry',
      'steer-retry-idle',
      'steer-retry-idle-live',
      'steer-retry-active',
      'concurrent-retry',
      'read-error',
    ] as const;

    for (const mode of modes) {
      const db = createSnapshotDb();
      db.insertSession(sid);
      try {
        const clientId = `desktop-r3-${mode}`;
        const h = createDesktopHarness({
          peerCollabEnabled: true,
          sqliteDb: db,
          onEngineSteer: async () => {
            throw new Error('delivery uncertain');
          },
        });
        const c = h.coordinator;
        await c.ensureQueueRestored(sid);

        if (mode === 'closed-before-enqueue') {
          let enabled = true;
          const d = createDesktopDispatcher(h, {
            enabled: () => enabled,
            resolveWorkerSessionLink: async () => {
              enabled = false;
              h.setPeerCollab(false);
              return { leadSessionId: 'lead-1', workerSessionId: 'dev-a' };
            },
          });
          const res = await dispatchPeer(d, clientId, 'queue');
          expect(res.ok, mode).toBe(false);
          expect(c.hasPendingQueueItem(sid, clientId), mode).toBe(false);
          continue;
        }

        const first = await dispatchPeer(createDesktopDispatcher(h), clientId, 'steer');
        expect(first.ok, mode).toBe(false);
        if (!first.ok) {
          expect(first.steerFallbackReason, mode).toBe('STEER_UNCERTAIN');
          expect(first.dispatchOutcome, mode).toMatchObject({ kind: 'host-send', accepted: false, code: 'DELIVERY_UNKNOWN' });
        }
        expect(h.engineSteerCalls, mode).toHaveLength(1);
        expect(c.hasUncertainPeerSteerItem(sid, clientId), mode).toBe(true);
        const receipt = {
          clientId,
          sessionInstanceId: h.liveSession.instanceId,
          turnGeneration: h.getTurnGeneration(),
          messageUuid: h.engineSteerCalls[0]?.messageUuid,
          outcome: 'confirmed' as const,
        };

        if (mode === 'concurrent-ack') {
          const writeSpy = vi.spyOn(db, 'insertUserMessage');
          const acks = await Promise.all([
            c.reconcileUncertainPeerSteer(sid, receipt),
            c.reconcileUncertainPeerSteer(sid, receipt),
            c.reconcileUncertainPeerSteer(sid, receipt),
          ]);
          const row = db.sqlite.prepare('SELECT COUNT(*) AS n FROM messages WHERE client_id = ?').get(clientId) as { n: number };
          expect(acks.filter((item) => item.applied), mode).toHaveLength(1);
          expect(acks.filter((item) => !item.applied && item.reason === 'already-settled'), mode).toHaveLength(2);
          expect(writeSpy, mode).toHaveBeenCalledTimes(1);
          expect(row.n, mode).toBe(1);
          continue;
        }

        if (mode === 'removed') {
          db.sqlite.prepare(
            "INSERT INTO messages (id, session_id, client_id, role, content, created_at) VALUES (?, ?, ?, 'message_tombstone', '{}', ?)",
          ).run(`rm-${clientId}`, sid, clientId, Date.now());
          const ack = await c.reconcileUncertainPeerSteer(sid, receipt);
          expect(ack, mode).toEqual({ applied: false, reason: 'already-removed' });
          expect(await readInputDeliveryReceipts(sid, [clientId]), mode).toEqual([{ clientId, state: 'removed' }]);
          expect(c.hasUncertainPeerSteerItem(sid, clientId), mode).toBe(true);
          const retryRemoved = await dispatchPeer(createDesktopDispatcher(h), clientId, 'queue');
          expect(retryRemoved.ok, mode).toBe(false);
          expect(h.engineSteerCalls, mode).toHaveLength(1);
          continue;
        }

        if (mode === 'confirmed-read-error') {
          const deps = (c as unknown as { deps: { readPersistedInputReceipts: typeof readPersistedInputReceiptStates } }).deps;
          const fault = vi.spyOn(deps, 'readPersistedInputReceipts').mockRejectedValue(new Error('injected temporary storage failure'));
          const writeSpy = vi.spyOn(db, 'insertUserMessage');
          const ack = await c.reconcileUncertainPeerSteer(sid, receipt);
          fault.mockRestore();
          expect(ack, mode).toEqual({ applied: false, reason: 'durable-receipt-unavailable' });
          expect(writeSpy, mode).toHaveBeenCalledTimes(0);
          expect(c.hasUncertainPeerSteerItem(sid, clientId), mode).toBe(true);
          expect(await readInputDeliveryReceipts(sid, [clientId]), mode).toEqual([{ clientId, state: 'unknown' }]);
          continue;
        }

        expect(await c.reconcileUncertainPeerSteer(sid, receipt), mode)
          .toEqual({ applied: true, clientId, status: 'confirmed' });
        expect(await readInputDeliveryReceipts(sid, [clientId]), mode).toEqual([{ clientId, state: 'accepted' }]);
        h.setRunning(false);
        c.onTurnEvent(sid, 'done');
        await flushAsync();
        await awaitAgentInputQueueSnapshotPersistence(sid);

        const c2 = h.makeCoordinator();
        await c2.ensureQueueRestored(sid);
        const isIdleMode = mode === 'steer-retry-idle' || mode === 'steer-retry-idle-live';
        h.setRunning(!isIdleMode);
        const directSends: string[] = [];
        const d2 = createDesktopDispatcher(
          {
            ...h,
            coordinator: c2,
            liveSession: mode === 'steer-retry-idle' ? undefined as never : h.liveSession,
          },
          {
            ...(mode === 'steer-retry-idle-live' ? { shouldQueueNewTurn: () => false } : {}),
            onDirectSend: (id) => { directSends.push(id); },
          },
        );

        if (mode === 'read-error') {
          const deps2 = (c2 as unknown as { deps: { readPersistedInputReceipts: typeof readPersistedInputReceiptStates } }).deps;
          vi.spyOn(deps2, 'readPersistedInputReceipts').mockRejectedValue(new Error('injected temporary storage failure'));
          const retrySteer = await dispatchPeer(d2, clientId, 'steer');
          const retryQueue = await dispatchPeer(d2, clientId, 'queue');
          expect(retrySteer.ok, mode).toBe(false);
          expect(retryQueue.ok, mode).toBe(false);
        } else if (mode === 'concurrent-retry') {
          const retries = await Promise.all([
            dispatchPeer(d2, clientId, 'steer'),
            dispatchPeer(d2, clientId, 'queue'),
          ]);
          expect(retries.every((item) => item.ok), mode).toBe(true);
        } else {
          const retry = await dispatchPeer(d2, clientId, mode === 'queue-retry' ? 'queue' : 'steer');
          expect(retry.ok, mode).toBe(true);
        }

        h.setRunning(false);
        c2.onTurnEvent(sid, 'done');
        await flushAsync(24);
        expect(h.engineSteerCalls, mode).toHaveLength(1);
        expect(directSends, mode).toEqual([]);
        expect(h.sentTurns.map((turn) => turn.clientId), mode).not.toContain(clientId);
      } finally {
        await flushAsync();
        await db.close();
      }
    }
  });

  it('1.05-C/1.06-C/1.08-C: preserves uncertain peer records across remove and stop(keepQueue:false), distinguishes executable work from retained records, avoids dangling onAccepted, verifies single-query tombstone/rewind/clear receipts, and blocks truly-idle direct resend', async () => {
    const sid = 'worker-a';
    for (const action of ['remove', 'stop', 'idle'] as const) {
      const db = createSnapshotDb();
      db.insertSession(sid);
      try {
        const clientId = `desktop-keep-${action}`;
        const h = createDesktopHarness({
          peerCollabEnabled: true,
          sqliteDb: db,
          onEngineSteer: async () => {
            throw new Error('delivery uncertain');
          },
        });
        const c = h.coordinator;
        await c.ensureQueueRestored(sid);
        const onAccepted = vi.fn();
        const onAcceptedRollback = vi.fn();
        const onAcceptedCommit = vi.fn();
        const d = createDesktopDispatcher(h);
        const first = await d.dispatchOrEnqueueOrcaInterAgentMessage({
          targetSessionId: sid,
          rawContent: 'keep-me-only-one',
          source: 'worker',
          workerId: 'a',
          senderLabel: 'Developer',
          delivery: 'steer',
          peerDelivery: true,
          reportClientId: clientId,
          onAccepted,
          onAcceptedRollback,
          onAcceptedCommit,
          meta: { source: 'orca-peer-test', context: `keep-${action}` },
        });
        expect(first.ok, action).toBe(false);
        if (!first.ok) {
          expect(first.steerFallbackReason, action).toBe('STEER_UNCERTAIN');
          expect(first.dispatchOutcome, action).toMatchObject({ kind: 'host-send', accepted: false, code: 'DELIVERY_UNKNOWN' });
        }
        expect(onAccepted, action).not.toHaveBeenCalled();
        expect(onAcceptedRollback, action).not.toHaveBeenCalled();
        expect(onAcceptedCommit, action).not.toHaveBeenCalled();
        expect(d.runQueuedOrcaInterAgentAcceptedCallback(sid, makePeerItem(clientId, 'probe'))).toBeUndefined();

        c.enqueue(sid, makeQueuedItem(`ord-${action}`, 'ordinary queued item'));
        expect(c.hasPendingQueuedWork(sid), action).toBe(true);
        if (action === 'remove') {
          c.remove(sid, `ord-${action}`);
          expect(c.hasPendingQueueItem(sid, `ord-${action}`), action).toBe(false);
        }
        h.setRunning(false);
        if (action === 'stop') {
          c.stop(sid, { keepQueue: false });
          expect(c.hasPendingQueueItem(sid, `ord-${action}`), action).toBe(false);
        } else {
          if (action === 'idle') c.remove(sid, `ord-${action}`);
          c.onTurnEvent(sid, 'done');
        }
        await flushAsync();
        await awaitAgentInputQueueSnapshotPersistence(sid);

        expect(c.hasPendingQueuedWork(sid), action).toBe(false);
        expect(c.getQueueInspection(sid).find((entry) => entry.queuedMessageId === clientId)?.consuming, action).toBe(true);
        expect((await loadAgentInputQueueSnapshotState(sid)).items.map((item) => item.clientId), action).toContain(clientId);

        if (action === 'remove') c.remove(sid, clientId);
        if (action === 'stop') c.stop(sid, { keepQueue: false });
        await flushAsync();
        await awaitAgentInputQueueSnapshotPersistence(sid);

        expect(c.hasUncertainPeerSteerItem(sid, clientId), action).toBe(true);
        expect((await loadAgentInputQueueSnapshotState(sid)).items.map((item) => item.clientId), action).toContain(clientId);

        const retryWhileParked = await d.dispatchOrEnqueueOrcaInterAgentMessage({
          targetSessionId: sid,
          rawContent: 'keep-me-only-one',
          source: 'worker',
          workerId: 'a',
          senderLabel: 'Developer',
          delivery: 'queue',
          peerDelivery: true,
          reportClientId: clientId,
          meta: { source: 'orca-peer-test', context: `retry-parked-${action}` },
        });
        expect(retryWhileParked.ok, action).toBe(false);
        if (!retryWhileParked.ok) {
          expect(retryWhileParked.steerFallbackReason, action).toBe('STEER_UNCERTAIN');
          expect(retryWhileParked.dispatchOutcome, action).toMatchObject({ kind: 'host-send', accepted: false, code: 'DELIVERY_UNKNOWN' });
        }
        await expect(c.enqueueDurably(sid, makePeerItem(clientId, 'keep-me-only-one')))
          .rejects.toThrow('Peer steer delivery outcome is unknown; parked for reconciliation.');
        await flushAsync(20);
        expect(h.sentTurns.filter((turn) => turn.clientId === clientId), action).toHaveLength(0);

        const receipt = {
          clientId,
          sessionInstanceId: h.liveSession.instanceId,
          turnGeneration: 1,
          messageUuid: h.engineSteerCalls[0]?.messageUuid,
          outcome: 'confirmed' as const,
        };
        expect(await c.reconcileUncertainPeerSteer(sid, receipt), action)
          .toEqual({ applied: true, clientId, status: 'confirmed' });
        expect(c.hasUncertainPeerSteerItem(sid, clientId), action).toBe(false);
      } finally {
        await flushAsync();
        await db.close();
      }
    }

    for (const removalKind of ['tombstone', 'rewind', 'cleared'] as const) {
      const db = createSnapshotDb();
      db.insertSession(sid);
      try {
        const clientId = `desktop-single-query-${removalKind}`;
        const h = createDesktopHarness({
          peerCollabEnabled: true,
          sqliteDb: db,
          onEngineSteer: async () => {
            throw new Error('delivery uncertain');
          },
        });
        const c = h.coordinator;
        await c.ensureQueueRestored(sid);
        await createDesktopDispatcher(h).dispatchOrEnqueueOrcaInterAgentMessage({
          targetSessionId: sid,
          rawContent: 'single-query-check',
          source: 'worker',
          workerId: 'a',
          senderLabel: 'Developer',
          delivery: 'steer',
          peerDelivery: true,
          reportClientId: clientId,
          meta: { source: 'orca-peer-test', context: removalKind },
        });
        const receipt = {
          clientId,
          sessionInstanceId: h.liveSession.instanceId,
          turnGeneration: h.getTurnGeneration(),
          messageUuid: h.engineSteerCalls[0]?.messageUuid,
          outcome: 'confirmed' as const,
        };
        const now = Date.now();
        if (removalKind === 'tombstone') {
          db.sqlite.prepare(
            "INSERT INTO messages (id, session_id, client_id, role, content, created_at) VALUES (?, ?, ?, 'message_tombstone', '{}', ?)",
          ).run(`tomb-${clientId}`, sid, clientId, now);
        } else if (removalKind === 'rewind') {
          db.sqlite.prepare(
            "INSERT INTO messages (id, session_id, client_id, role, content, created_at, rewind_at) VALUES (?, ?, ?, 'user', 'x', ?, ?)",
          ).run(`rew-${clientId}`, sid, clientId, now - 100, now);
        } else {
          db.sqlite.prepare('UPDATE sessions SET cleared_at = ? WHERE id = ?').run(now, sid);
          db.sqlite.prepare(
            "INSERT INTO messages (id, session_id, client_id, role, content, created_at) VALUES (?, ?, ?, 'user', 'x', ?)",
          ).run(`clr-${clientId}`, sid, clientId, now - 10);
        }
        const deps = (c as unknown as {
          deps: {
            readPersistedInputReceipts: typeof readPersistedInputReceiptStates;
          };
        }).deps;
        const singleSpy = vi.spyOn(deps, 'readPersistedInputReceipts');
        const ack = await c.reconcileUncertainPeerSteer(sid, receipt);
        expect(ack, removalKind).toEqual({ applied: false, reason: 'already-removed' });
        expect(singleSpy, removalKind).toHaveBeenCalledTimes(1);
        expect(await readInputDeliveryReceipts(sid, [clientId]), removalKind).toEqual([{ clientId, state: 'removed' }]);
        singleSpy.mockRejectedValueOnce(new Error('single-query temporary failure'));
        const errAck = await c.reconcileUncertainPeerSteer(sid, receipt);
        expect(errAck, removalKind).toEqual({ applied: false, reason: 'durable-receipt-unavailable' });
        expect(c.hasUncertainPeerSteerItem(sid, clientId), removalKind).toBe(true);
      } finally {
        await flushAsync();
        await db.close();
      }
    }

    const dbDirect = createSnapshotDb();
    dbDirect.insertSession(sid);
    try {
      const h = createDesktopHarness({
        peerCollabEnabled: true,
        sqliteDb: dbDirect,
        onEngineSteer: async () => {
          throw new Error('delivery uncertain');
        },
      });
      await h.coordinator.ensureQueueRestored(sid);
      let entryEnabled = true;
      let enqueueInvocations = 0;
      const entryClosedDispatcher = createDesktopDispatcher(h, {
        enabled: () => entryEnabled,
        resolveWorkerSessionLink: async () => {
          entryEnabled = false;
          h.setPeerCollab(false);
          return { leadSessionId: 'lead-1', workerSessionId: 'dev-a' };
        },
        onEnqueue: () => { enqueueInvocations += 1; },
      });
      const closedRes = await entryClosedDispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: sid,
        rawContent: 'closed-at-entry',
        source: 'worker',
        workerId: 'a',
        senderLabel: 'Developer',
        delivery: 'queue',
        peerDelivery: true,
        reportClientId: 'desktop-closed-entry',
        meta: { source: 'orca-peer-test', context: 'closed-entry' },
      });
      expect(closedRes.ok).toBe(false);
      expect(enqueueInvocations).toBe(0);
      expect(h.coordinator.hasPendingQueueItem(sid, 'desktop-closed-entry')).toBe(false);

      h.setPeerCollab(true);
      const directClientId = 'desktop-direct-idle-retry';
      await createDesktopDispatcher(h).dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: sid,
        rawContent: 'direct-idle-once',
        source: 'worker',
        workerId: 'a',
        senderLabel: 'Developer',
        delivery: 'steer',
        peerDelivery: true,
        reportClientId: directClientId,
        meta: { source: 'orca-peer-test', context: 'direct-idle' },
      });
      expect(await h.coordinator.reconcileUncertainPeerSteer(sid, {
        clientId: directClientId,
        sessionInstanceId: h.liveSession.instanceId,
        turnGeneration: 1,
        messageUuid: h.engineSteerCalls[0]?.messageUuid,
        outcome: 'confirmed',
      })).toEqual({ applied: true, clientId: directClientId, status: 'confirmed' });
      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'done');
      await flushAsync();
      await awaitAgentInputQueueSnapshotPersistence(sid);

      const rebuilt = h.makeCoordinator(() => true);
      await rebuilt.ensureQueueRestored(sid);
      let liveSendCalls = 0;
      const idleLiveSession = {
        ...h.liveSession,
        isTurnRunning: () => false,
        send: async () => {
          liveSendCalls += 1;
          return { accepted: true, messageId: 'direct-msg-1' };
        },
      };
      const directIdleDispatcher = createDesktopDispatcher(
        { ...h, coordinator: rebuilt, liveSession: idleLiveSession as never },
        { shouldQueueNewTurn: () => false },
      );
      const retryDirectSteer = await directIdleDispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: sid,
        rawContent: 'direct-idle-once',
        source: 'worker',
        workerId: 'a',
        senderLabel: 'Developer',
        delivery: 'steer',
        peerDelivery: true,
        reportClientId: directClientId,
        meta: { source: 'orca-peer-test', context: 'direct-idle-steer' },
      });
      const retryDirectQueue = await directIdleDispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: sid,
        rawContent: 'direct-idle-once',
        source: 'worker',
        workerId: 'a',
        senderLabel: 'Developer',
        delivery: 'queue',
        peerDelivery: true,
        reportClientId: directClientId,
        meta: { source: 'orca-peer-test', context: 'direct-idle-queue' },
      });
      expect(retryDirectSteer.ok).toBe(true);
      expect(retryDirectQueue.ok).toBe(true);
      if (retryDirectSteer.ok) expect(retryDirectSteer.mode).toBe('dispatched');
      if (retryDirectQueue.ok) expect(retryDirectQueue.mode).toBe('dispatched');
      expect(liveSendCalls).toBe(0);
      expect(h.engineSteerCalls).toHaveLength(1);
      expect(h.sentTurns.map((turn) => turn.clientId)).not.toContain(directClientId);
    } finally {
      await flushAsync();
      await dbDirect.close();
    }
  });

  it('1.12-A: preserves exact legacy non-peer steer behavior across 15 errors x 6 entries when peer collab is OFF', async () => {
    delete process.env.CINDY_ORCA_PEER_COLLAB;
    const sid = 'worker-a';
    const withCode = (message: string, extra: object) => Object.assign(new Error(message), extra);
    const errorMatrix: Record<string, () => unknown> = {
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
    const entries = ['lead', 'report', 'session', 'promote-user', 'promote-lead', 'promote-report'] as const;
    for (const [errorName, buildErr] of Object.entries(errorMatrix)) {
      for (const entry of entries) {
        let calls = 0;
        const h = createDesktopHarness({
          peerCollabEnabled: false,
          onEngineSteer: async () => {
            calls += 1;
            throw buildErr();
          },
        });
        await h.coordinator.ensureQueueRestored(sid);
        let result: unknown;
        if (entry === 'lead' || entry === 'report') {
          result = await createDesktopDispatcher(h).dispatchOrEnqueueOrcaInterAgentMessage({
            targetSessionId: sid,
            rawContent: 'legacy-target',
            source: entry === 'lead' ? 'lead' : 'worker',
            ...(entry === 'report' ? { workerId: 'a' } : {}),
            senderLabel: 'L',
            delivery: 'steer',
            reportClientId: 'target',
            meta: { source: 'orca-legacy-test', context: `${errorName}/${entry}` },
          });
        } else if (entry === 'session') {
          result = await attemptHandoffSteer({
            delivery: 'steer',
            getLiveSession: () => h.liveSession,
            buildItem: async () => makeQueuedItem('target', 'legacy-target', {
              origin: { kind: 'session', senderSessionId: 'o', displayText: 'legacy-target' },
            }),
            steerControlInput: (item, turn) => h.coordinator.steerControlInput(sid, { item }, turn),
            steerControlInputWithOutcome: (item, turn) => h.coordinator.steerControlInputWithOutcome(sid, { item }, turn),
          });
        } else {
          const extra: Partial<AgentInputQueuedMessage> = entry === 'promote-lead'
            ? { origin: { kind: 'orca', senderLabel: 'Lead', senderSessionId: 'lead-1', displayText: 'legacy-target' } }
            : entry === 'promote-report'
              ? { origin: { kind: 'orca', senderLabel: 'W', senderSessionId: 'w1', displayText: 'legacy-target' }, orcaReportDelivery: { workerId: 'w' }, durableDelivery: true }
              : {};
          h.coordinator.enqueue(sid, makeQueuedItem('target', 'legacy-target', extra));
          const reorder = createQueueReorderAdapter({
            getLiveSession: () => h.liveSession,
            hasSendToSessionLock: () => false,
            getCoordinator: () => h.coordinator,
          });
          result = await reorder.steerStoredControlMessage(sid, 'target');
        }
        const projection = h.coordinator.getProjection(sid);
        expect(calls, `${errorName}/${entry}`).toBe(1);
        if (errorName === 'uncertainInCause') {
          expect(projection.queuePaused, `${errorName}/${entry}`).toBe(false);
          if (entry === 'lead' || entry === 'report') {
            expect(result, `${errorName}/${entry}`).toMatchObject({ ok: true, mode: 'queued', steerFallbackReason: 'INPUT_BOUNDARY_BUSY' });
          } else if (entry === 'session') {
            expect(result, `${errorName}/${entry}`).toEqual({ kind: 'fallback', steerFallbackReason: 'INPUT_BOUNDARY_BUSY' });
          } else {
            expect(result, `${errorName}/${entry}`).toEqual({ kind: 'queued', reason: 'INPUT_BOUNDARY_BUSY' });
          }
        } else if (errorName === 'uncertain' || errorName === 'piTimeout') {
          expect(projection.queuePaused, `${errorName}/${entry}`).toBe(true);
          if (entry === 'lead' || entry === 'report') {
            expect(result, `${errorName}/${entry}`).toMatchObject({ ok: true, mode: 'queued', steerFallbackReason: 'STEER_UNCERTAIN' });
          } else if (entry === 'session') {
            expect(result, `${errorName}/${entry}`).toEqual({ kind: 'queued', steerFallbackReason: 'STEER_UNCERTAIN' });
          } else {
            expect(result, `${errorName}/${entry}`).toEqual({ kind: 'queued', reason: 'STEER_UNCERTAIN' });
          }
        } else if (errorName === 'imageTooLarge' || errorName === 'imageUnsupported') {
          expect(projection.queuePaused, `${errorName}/${entry}`).toBe(false);
          if (entry === 'lead' || entry === 'report') {
            expect(result, `${errorName}/${entry}`).toMatchObject({ ok: true, mode: 'queued', steerFallbackReason: 'STEER_UNCERTAIN' });
          } else if (entry === 'session') {
            expect(result, `${errorName}/${entry}`).toEqual({ kind: 'queued', steerFallbackReason: 'STEER_UNCERTAIN' });
          }
        } else if (errorName === 'noActiveTurn' || errorName === 'deniedNoTurnText' || errorName === 'contentFilterNoTurnText') {
          expect(projection.queuePaused, `${errorName}/${entry}`).toBe(false);
          if (entry === 'session') {
            expect(result, `${errorName}/${entry}`).toEqual({ kind: 'fallback', steerFallbackReason: 'INPUT_BOUNDARY_BUSY' });
          } else if (entry.startsWith('promote-')) {
            expect(result, `${errorName}/${entry}`).toEqual({ kind: 'queued', reason: 'INPUT_BOUNDARY_BUSY' });
          }
        } else {
          expect(projection.queuePaused, `${errorName}/${entry}`).toBe(false);
        }
      }
    }
  });

  it('1.07-C: distinguishes pre-engine handoff failures from engine failures without onProviderDispatch', async () => {
    const sid = 'worker-a';
    const stages = [
      { stage: 'none', expectedMode: 'steered', engineCalled: 1, isolated: false, expectedTurns: [] as string[] },
      { stage: 'prepare', expectedMode: 'queued', engineCalled: 0, isolated: false, expectedTurns: ['pre-prepare'] },
      { stage: 'history', expectedMode: 'queued', engineCalled: 0, isolated: false, expectedTurns: ['pre-history'] },
      { stage: 'prepare-denied', expectedMode: 'rejected', engineCalled: 0, isolated: false, expectedTurns: [] as string[] },
      { stage: 'prepare-image-unsupported', expectedMode: 'rejected', engineCalled: 0, isolated: false, expectedTurns: [] as string[] },
      { stage: 'precondition-blocked', expectedMode: 'rejected', engineCalled: 0, isolated: false, expectedTurns: [] as string[] },
      { stage: 'engine-without-provider-dispatch', expectedMode: 'uncertain', engineCalled: 1, isolated: true, expectedTurns: [] as string[] },
    ] as const;
    for (const sc of stages) {
      const db = createSnapshotDb();
      db.insertSession(sid);
      try {
        const h = createDesktopHarness({ peerCollabEnabled: true, sqliteDb: db });
        await h.coordinator.ensureQueueRestored(sid);
        let dispatched = 0;
        const live = h.liveSession;
        live.steer = async () => {
          dispatched += 1;
          if (sc.stage === 'engine-without-provider-dispatch') {
            throw new Error('SQLITE_BUSY: database is locked');
          }
        };
        const tx = createMakerSteerTransaction({
          maker: { getSession: () => live as never, getSessionMeta: async () => ({ title: 'W', parentSessionId: null }) },
          assertInputAllowed: async () => {
            if (sc.stage === 'precondition-blocked') {
              throw Object.assign(new Error('[PRECONDITION_FAILED] session blocked'), { code: 'PRECONDITION_FAILED' });
            }
          },
          assertInputCurrent: () => {},
          prepareUserMessageForAgent: async (_id: string, m: unknown) => {
            if (sc.stage === 'prepare') throw new Error('SQLITE_BUSY: database is locked');
            if (sc.stage === 'prepare-denied') throw Object.assign(new Error('denied'), { code: 'PERMISSION_DENIED' });
            if (sc.stage === 'prepare-image-unsupported') throw createModelImageInputUnsupportedError();
            return m as never;
          },
          readReplyQuoteNote: async () => null,
          readAutoReviewHistory: async () => {
            if (sc.stage === 'history') throw new Error('SQLITE_BUSY: database is locked');
            return [];
          },
          readSessionSource: async () => null,
          getHostSourceDevice: () => undefined,
          getResolvedMainLocale: () => 'en',
          getMainClassicalStyle: () => 'plain',
          wireNoteMemory: {
            reserve: async () => ({
              notes: {},
              commit: () => {},
              markDeviceUncertain: () => {},
              [Symbol.dispose]: () => {},
            }) as never,
          },
          inputHandoffSteerNote: () => null,
          inputHandoffNoteDelivered: () => {},
          mcpAppModelContext: async () => undefined as never,
          publishUiSessionIntervention: () => {},
          log: { info: () => {}, warn: () => {}, debug: () => {} },
        } as never);
        (h.coordinator as unknown as { deps: { steerToAgent: typeof tx } }).deps.steerToAgent =
          async (s, m, o) => { await tx(s, m, o); };
        const cid = `pre-${sc.stage}`;
        const res = await createDesktopDispatcher(h).dispatchOrEnqueueOrcaInterAgentMessage({
          targetSessionId: sid,
          rawContent: `payload-${sc.stage}`,
          source: 'worker',
          workerId: 'a',
          senderLabel: 'Developer',
          delivery: 'steer',
          peerDelivery: true,
          reportClientId: cid,
          meta: { source: 'orca-peer-test', context: sc.stage },
        });
        h.setRunning(false);
        h.coordinator.onTurnEvent(sid, 'done');
        await flushAsync(24);
        h.setRunning(false);
        h.coordinator.onTurnEvent(sid, 'done');
        await flushAsync(24);
        expect(dispatched, sc.stage).toBe(sc.engineCalled);
        expect(h.coordinator.hasUncertainPeerSteerItem(sid, cid), sc.stage).toBe(sc.isolated);
        expect(h.sentTurns.map((t) => t.clientId), sc.stage).toEqual(sc.expectedTurns);
        if (sc.expectedMode === 'steered') {
          expect(res.ok, sc.stage).toBe(true);
          if (res.ok) expect(res.mode, sc.stage).toBe('steered');
        } else if (sc.expectedMode === 'queued') {
          expect(res.ok, sc.stage).toBe(true);
          if (res.ok) {
            expect(res.mode, sc.stage).toBe('queued');
            expect(res.clientId, sc.stage).toBe(cid);
            expect(res.steerFallbackReason, sc.stage).toBe('INPUT_BOUNDARY_BUSY');
            expect(res.steerNotInserted, sc.stage).toBe(true);
          }
        } else if (sc.expectedMode === 'rejected') {
          expect(res.ok, sc.stage).toBe(false);
          if (!res.ok) expect(res.steerFallbackReason, sc.stage).toBeUndefined();
        } else {
          expect(res.ok, sc.stage).toBe(false);
          if (!res.ok) {
            expect(res.steerFallbackReason, sc.stage).toBe('STEER_UNCERTAIN');
            expect(res.dispatchOutcome, sc.stage).toMatchObject({ kind: 'host-send', accepted: false, code: 'DELIVERY_UNKNOWN' });
          }
        }
      } finally {
        await flushAsync();
        await db.close();
      }
    }
  });

  it('1.05-C/1.06-C/1.08-C/1.09-C: enforces truthful duplicate receipts, rejects queue-control cancel on uncertain items, and avoids turn-B side effects on late confirmation', async () => {
    const sid = 'worker-a';

    const dbA = createSnapshotDb();
    dbA.insertSession(sid);
    try {
      const h = createDesktopHarness({ peerCollabEnabled: true, sqliteDb: dbA });
      await h.coordinator.ensureQueueRestored(sid);
      let running = false;
      const directCalls: string[] = [];
      const idleLive = {
        ...h.liveSession,
        id: sid,
        isTurnRunning: () => running,
        send: async (_m: unknown, opts: { onAccepted?: () => Promise<void> }) => {
          directCalls.push('send');
          await opts.onAccepted?.();
          running = true;
          return { accepted: true, turnId: 't1' };
        },
      };
      h.setRunning(false);
      const disp = createOrcaInterAgentDispatcher({
        planOrcaRosterNote: async () => null,
        createId: () => 'gen',
        getSessionMeta: async () => ({ id: sid }),
        getSessionRowSnapshot: async () => ({ title: 'W', status: 'active', userSendAt: null }),
        getLiveSession: () => idleLive as never,
        shouldQueueNewTurn: (s, r) => h.coordinator.shouldQueueNewTurn(s, r),
        hasSendToSessionLock: () => false,
        isOrcaPeerCollabEnabled: () => true,
        checkPeerDeliveryReceipt: (id, cid) => h.coordinator.checkPeerDeliveryReceipt(id, cid),
        steerControlInput: (id, item, t) => h.coordinator.steerControlInput(id, { item }, t),
        steerControlInputWithOutcome: (id, item, t) => h.coordinator.steerControlInputWithOutcome(id, { item }, t),
        buildCreateOptsForQueuedSession: async () => ({ agentKind: 'claude-code', model: 'm', workingDir: '/tmp', permissionMode: 'default' }),
        enqueueQueuedMessage: async (id, item) => { h.coordinator.enqueue(id, item); },
        reserveNextQueuedMessage: async () => false,
        sendToSessionInternal: async () => ({ ok: false, errorCode: 'BUSY', message: 'busy' }),
        isSessionRunningError: () => false,
        createDbMessage: async (s, m) => { dbA.insertUserMessage(s, m.clientId, 'x'); return { id: 'x' }; },
        beginDirectTurnChangeSet: async () => {},
        abortDirectTurnChangeSet: () => {},
        resolveWorkerSenderLabel: async () => 'Developer',
        resolveWorkerSessionLink: async (w) => ({ leadSessionId: 'lead-1', workerSessionId: `dev-${w}` }),
      });
      const first = await disp.dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: sid,
        rawContent: 'idle-once',
        source: 'worker',
        workerId: 'a',
        senderLabel: 'Developer',
        delivery: 'queue',
        peerDelivery: true,
        reportClientId: 'idle-truth-1',
        meta: { source: 'orca-peer-test', context: 'idle-truth' },
      });
      running = false;
      const again = await disp.dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: sid,
        rawContent: 'idle-once',
        source: 'worker',
        workerId: 'a',
        senderLabel: 'Developer',
        delivery: 'queue',
        peerDelivery: true,
        reportClientId: 'idle-truth-1',
        meta: { source: 'orca-peer-test', context: 'idle-truth-again' },
      });
      expect(first.ok).toBe(true);
      expect(again.ok).toBe(true);
      if (first.ok) expect(first.mode).toBe('dispatched');
      if (again.ok) {
        expect(again.mode).toBe('dispatched');
        expect(again.dispatchOutcome).toMatchObject({ kind: 'session-dispatch', dispatched: true });
      }
      expect(directCalls).toHaveLength(1);
    } finally {
      await flushAsync();
      await dbA.close();
    }

    const dbB = createSnapshotDb();
    dbB.insertSession(sid);
    try {
      const h = createDesktopHarness({
        peerCollabEnabled: true,
        sqliteDb: dbB,
        onEngineSteer: async () => { throw new Error('delivery uncertain'); },
      });
      await h.coordinator.ensureQueueRestored(sid);
      const disp = createDesktopDispatcher(h);
      const parked = await disp.dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: sid,
        rawContent: 'cancel-and-late-confirm',
        source: 'worker',
        workerId: 'a',
        senderLabel: 'Developer',
        delivery: 'steer',
        peerDelivery: true,
        reportClientId: 'unk-cancel-late',
        meta: { source: 'orca-peer-test', context: 'cancel-late' },
      });
      expect(parked.ok).toBe(false);
      if (!parked.ok) expect(parked.steerFallbackReason).toBe('STEER_UNCERTAIN');

      const control = createSessionQueueControlService({
        getSnapshot: async (s) => ({
          pendingQueue: [...h.coordinator.getQueueControlSnapshot(s).pendingQueue],
          consumingClientIds: [],
        }),
        replaceQueuedMessage: (s, c, n) => h.coordinator.replaceQueuedMessage(s, c, n),
        removeQueuedMessage: (s, c) => {
          h.coordinator.remove(s, c);
          return !h.coordinator.hasPendingQueueItem(s, c);
        },
        steerQueuedMessage: async () => ({ kind: 'gone' }),
        moveQueuedMessage: () => null,
        holdQueuedMessage: () => {},
        releaseQueueHold: () => {},
      });
      const cancelled = await control.cancel({
        sessionId: sid,
        queuedMessageId: 'unk-cancel-late',
        authorize: () => ({ ok: true }),
      });
      expect(cancelled).toMatchObject({ ok: false, errorCode: 'MESSAGE_CONSUMING' });

      const resent = await disp.dispatchOrEnqueueOrcaInterAgentMessage({
        targetSessionId: sid,
        rawContent: 'cancel-and-late-confirm',
        source: 'worker',
        workerId: 'a',
        senderLabel: 'Developer',
        delivery: 'queue',
        peerDelivery: true,
        reportClientId: 'unk-cancel-late',
        meta: { source: 'orca-peer-test', context: 'cancel-resend' },
      });
      expect(resent.ok).toBe(false);
      if (!resent.ok) {
        expect(resent.steerFallbackReason).toBe('STEER_UNCERTAIN');
        expect(resent.dispatchOutcome).toMatchObject({ kind: 'host-send', accepted: false, code: 'DELIVERY_UNKNOWN' });
      }

      const gen = h.getTurnGeneration();
      h.coordinator.enqueue(sid, makeQueuedItem('turn-b', 'user turn B'));
      h.setRunning(false);
      h.coordinator.onTurnEvent(sid, 'done');
      await flushAsync(24);
      expect(h.coordinator.getActiveInputClientId(sid)).toBe('turn-b');

      const effectsOnTurnB: string[] = [];
      (h.coordinator as unknown as { deps: { createUserMessage: unknown } }).deps.createUserMessage = createUserMessageDurableWrite({
        autoResumeBookkeeping: { registerPendingOutcome: () => {}, releasePendingOutcome: () => {} },
        silentStopAutoResumeGuard: { noteUserSend: () => { effectsOnTurnB.push('silentStop.noteUserSend'); } },
        interruptedTurnAutoResumeGuard: {
          noteUserSend: () => { effectsOnTurnB.push('interrupted.noteUserSend'); },
          noteAutomaticTurn: () => { effectsOnTurnB.push('interrupted.noteAutomaticTurn'); },
        },
        usageLimitAutoResume: { noteUserAction: () => { effectsOnTurnB.push('usageLimit.noteUserAction'); } },
        startFallbackTurn: () => { effectsOnTurnB.push('startFallbackTurn'); },
        getProviderGroupService: () => null,
        enqueueDurableWrite: async (_k, fn) => fn(null),
        getLastAssistantTranscriptUuid: () => 'turn-b-assistant-uuid',
        getSessionDbAgentKind: () => null,
        createDbMessage: async (s, m) => {
          dbB.insertUserMessage(s, m.clientId, 'x');
          return { id: 'reconciled-desktop' } as never;
        },
      });
      const ack = await h.coordinator.reconcileUncertainPeerSteer(sid, {
        clientId: 'unk-cancel-late',
        sessionInstanceId: h.liveSession.instanceId,
        turnGeneration: gen,
        messageUuid: h.engineSteerCalls[0]?.messageUuid,
        outcome: 'confirmed',
      });
      expect(ack).toEqual({ applied: true, clientId: 'unk-cancel-late', status: 'confirmed' });
      expect(effectsOnTurnB).toEqual([]);
      expect(h.coordinator.getActiveInputClientId(sid)).toBe('turn-b');
      expect(await readInputDeliveryReceipts(sid, ['unk-cancel-late'])).toEqual([{ clientId: 'unk-cancel-late', state: 'accepted' }]);
    } finally {
      await flushAsync();
      await dbB.close();
    }
  });

  it('1.10-C: preserves full batch order and visible queue-head recovery on temporary receipt read failure during dequeue', async () => {
    const scenarios = [
      { name: 'single', ids: ['m1'], failId: 'm1', preAccepted: [] as string[] },
      { name: 'two-first', ids: ['m1', 'm2'], failId: 'm1', preAccepted: [] as string[] },
      { name: 'three-middle', ids: ['m1', 'm2', 'm3'], failId: 'm2', preAccepted: [] as string[] },
      { name: 'three-accepted-then-read-error', ids: ['m1', 'm2', 'm3'], failId: 'm2', preAccepted: ['m1'] },
    ];
    for (const sc of scenarios) {
      const sid = `worker-drain-readerr-${sc.name}`;
      const db = createSnapshotDb();
      db.insertSession(sid);
      try {
        const h = createDesktopHarness({ peerCollabEnabled: true, sqliteDb: db });
        const c = h.coordinator;
        const deps = (c as unknown as {
          deps: {
            readPersistedInputReceipts: typeof readPersistedInputReceiptStates;
            sendToAgent: (s: string, m: unknown, o: unknown, p: Record<string, unknown>) => Promise<unknown>;
          };
        }).deps;
        const origSend = deps.sendToAgent;
        deps.sendToAgent = async (s, m, o, p) => {
          const rows = [
            p.persistUserMessage as { clientId?: string; onPersisted?: () => Promise<void> } | undefined,
            ...((p[QUEUED_TURN_BATCH as unknown as string] as Array<{ clientId?: string; onPersisted?: () => Promise<void> }>) ?? []),
          ].filter((row): row is { clientId?: string; onPersisted?: () => Promise<void> } => Boolean(row));
          for (const row of rows) {
            if (row.clientId) db.insertUserMessage(s, row.clientId, row.clientId);
          }
          const result = await origSend(s, m, o, p);
          for (const row of rows.slice(1)) await row.onPersisted?.();
          return result;
        };

        await c.ensureQueueRestored(sid);
        for (const id of sc.ids) {
          await c.enqueueDurably(sid, makePeerItem(id, `body-${id}`));
        }
        c.enqueue(sid, makeQueuedItem('user-after', 'body-user-after'));
        await awaitAgentInputQueueSnapshotPersistence(sid);

        for (const preId of sc.preAccepted) {
          db.insertUserMessage(sid, preId, `body-${preId}`);
        }

        const expectedQueueOrder = [...sc.ids, 'user-after'];
        const origRead = deps.readPersistedInputReceipts;
        let failedCalls = 0;
        let totalReadCalls = 0;
        deps.readPersistedInputReceipts = async (session, keys) => {
          totalReadCalls += 1;
          if (keys.includes(sc.failId) && failedCalls === 0) {
            failedCalls += 1;
            throw new Error('SQLITE_BUSY: transient read error on dequeue');
          }
          return origRead(session, keys);
        };

        h.setRunning(false);
        c.onTurnEvent(sid, 'done');
        await flushAsync(40);
        await awaitAgentInputQueueSnapshotPersistence(sid);

        const midProj = c.getProjection(sid);
        const midSnap = (await loadAgentInputQueueSnapshotState(sid)).items.map((item) => item.clientId);
        expect(failedCalls, sc.name).toBe(1);
        expect(h.sentTurns, sc.name).toEqual([]);
        expect(midProj.pendingQueue.map((item) => item.clientId), sc.name).toEqual(expectedQueueOrder);
        expect(midSnap, sc.name).toEqual(expectedQueueOrder);
        expect(midProj.error, sc.name).toBe('Peer delivery receipt check unavailable');
        expect(midProj.recovery, sc.name).toEqual({ kind: 'queue-head', clientId: sc.ids[0] });

        const callsBeforeExtraDone = totalReadCalls;
        c.onTurnEvent(sid, 'done');
        await flushAsync(24);
        expect(totalReadCalls, sc.name).toBe(callsBeforeExtraDone);
        expect(h.sentTurns, sc.name).toEqual([]);

        deps.readPersistedInputReceipts = origRead;
        await c.retryLastError(sid);
        await flushAsync(40);
        h.setRunning(false);
        c.onTurnEvent(sid, 'done');
        await flushAsync(40);
        h.setRunning(false);
        c.onTurnEvent(sid, 'done');
        await flushAsync(40);
        await awaitAgentInputQueueSnapshotPersistence(sid);

        const expectedPeerIds = sc.ids.filter((id) => !sc.preAccepted.includes(id));
        expect(h.sentTurns.map((turn) => turn.clientId), sc.name).toEqual([expectedPeerIds[0], 'user-after']);
        const peerTurn = h.sentTurns[0]?.text ?? '';
        let prevIdx = -1;
        for (const id of expectedPeerIds) {
          expect(peerTurn.split(`body-${id}`).length - 1, `${sc.name}:${id}`).toBe(1);
          const idx = peerTurn.indexOf(`body-${id}`);
          expect(idx, `${sc.name}:order:${id}`).toBeGreaterThan(prevIdx);
          prevIdx = idx;
        }
        for (const preId of sc.preAccepted) {
          expect(peerTurn.includes(`body-${preId}`), `${sc.name}:dedup:${preId}`).toBe(false);
        }
        expect(h.sentTurns[1]?.text, sc.name).toBe('body-user-after');

        const finalProj = c.getProjection(sid);
        expect(finalProj.error, sc.name).toBeNull();
        expect(finalProj.recovery, sc.name).toBeNull();
        expect(finalProj.pendingQueue, sc.name).toEqual([]);
        expect((await loadAgentInputQueueSnapshotState(sid)).items, sc.name).toEqual([]);
        const receipts = await readInputDeliveryReceipts(sid, sc.ids);
        expect(receipts.map((entry) => entry.state), sc.name).toEqual(sc.ids.map(() => 'accepted'));
      } finally {
        await flushAsync();
        await db.close();
      }
    }
  });

  it('1.08-C: unifies batch recovery (preparing/unconfirmed), cold-start retry and read-failure, removed/cleared/rewound/read-error checks, and legacy getPersistedInputClientIds isolation', async () => {
    const crashPoints = [
      { point: 'before-rows' as const, expectedPhase: 'preparing', expectDuplicateNotice: false, expectUncertainPause: false },
      { point: 'head-row-only' as const, expectedPhase: 'preparing', expectDuplicateNotice: false, expectUncertainPause: false },
      { point: 'all-rows' as const, expectedPhase: 'unconfirmed', expectDuplicateNotice: true, expectUncertainPause: true },
    ];
    for (const sc of crashPoints) {
      const sid = `worker-batch-${sc.point}`;
      const db = createSnapshotDb();
      db.insertSession(sid);
      try {
        const h1 = createDesktopHarness({ peerCollabEnabled: true, sqliteDb: db });
        const c1 = h1.coordinator;
        await c1.ensureQueueRestored(sid);
        const ids = [`m1-${sc.point}`, `m2-${sc.point}`];
        await c1.enqueueDurably(sid, makePeerItem(ids[0], `batch-text-0-${sc.point}`));
        await c1.enqueueDurably(sid, makePeerItem(ids[1], `batch-text-1-${sc.point}`));

        const c1Deps = (c1 as unknown as {
          deps: { sendToAgent: (s: string, m: unknown, o: unknown, p: Record<string, unknown>) => Promise<unknown> };
        }).deps;
        c1Deps.sendToAgent = async (s, _m, _o, p) => {
          const rows = [
            p.persistUserMessage as { clientId?: string; onPersisted?: () => Promise<void> },
            ...((p[QUEUED_TURN_BATCH as unknown as string] as Array<{ clientId?: string; onPersisted?: () => Promise<void> }>) ?? []),
          ];
          const writeCount = sc.point === 'before-rows' ? 0 : sc.point === 'head-row-only' ? 1 : rows.length;
          for (const row of rows.slice(0, writeCount)) {
            if (row.clientId) db.insertUserMessage(s, row.clientId, row.clientId);
            await row.onPersisted?.();
          }
          return new Promise(() => {});
        };
        h1.setRunning(false);
        c1.onTurnEvent(sid, 'done');
        await flushAsync(48);
        await awaitAgentInputQueueSnapshotPersistence(sid);

        const snapPhases = (await loadAgentInputQueueSnapshotState(sid)).items
          .map((item) => `${item.clientId}:${item.orcaBatchDispatch ?? '-'}`);
        expect(snapPhases, sc.point).toEqual(ids.map((id) => `${id}:${sc.expectedPhase}`));

        if (sc.point !== 'before-rows') {
          const cFail = h1.makeCoordinator(() => true);
          const failDeps = (cFail as unknown as { deps: { loadQueueSnapshot: () => Promise<AgentInputQueueSnapshotState> } }).deps;
          const origLoad = failDeps.loadQueueSnapshot;
          let loadCalls = 0;
          failDeps.loadQueueSnapshot = async () => {
            loadCalls += 1;
            throw new Error('SQLITE_BUSY: snapshot load failed on cold start');
          };
          const dFail = createDesktopDispatcher({ ...h1, coordinator: cFail, liveSession: undefined as never });
          expect(await cFail.checkPeerDeliveryReceipt(sid, ids[0]), `${sc.point}:cold-fail-check`).toBe('read-error');
          const failRetry = await dFail.dispatchOrEnqueueOrcaInterAgentMessage({
            targetSessionId: sid,
            rawContent: `batch-text-0-${sc.point}`,
            source: 'worker',
            workerId: 'a',
            senderLabel: 'Developer',
            delivery: 'queue',
            peerDelivery: true,
            reportClientId: ids[0],
            meta: { source: 'orca-peer-test', context: 'cold-load-fail' },
          });
          expect(failRetry.ok, `${sc.point}:cold-fail-retry`).toBe(false);
          expect(loadCalls, `${sc.point}:cold-load-calls`).toBeGreaterThanOrEqual(1);
          expect(cFail.isQueueRestored(sid), `${sc.point}:still-unrestored`).toBe(false);

          failDeps.loadQueueSnapshot = origLoad;
          const recoveredRetry = await dFail.dispatchOrEnqueueOrcaInterAgentMessage({
            targetSessionId: sid,
            rawContent: `batch-text-0-${sc.point}`,
            source: 'worker',
            workerId: 'a',
            senderLabel: 'Developer',
            delivery: 'queue',
            peerDelivery: true,
            reportClientId: ids[0],
            meta: { source: 'orca-peer-test', context: 'cold-load-recovered' },
          });
          expect(recoveredRetry.ok, `${sc.point}:cold-recovered-ok`).toBe(true);
          if (recoveredRetry.ok) expect(recoveredRetry.mode, `${sc.point}:cold-recovered-mode`).toBe('queued');
          expect(cFail.isQueueRestored(sid), `${sc.point}:cold-recovered-restored`).toBe(true);
        }

        const h2 = createDesktopHarness({ peerCollabEnabled: true, sqliteDb: db });
        h2.setRunning(false);
        const c2 = h2.coordinator;
        const c2Deps = (c2 as unknown as {
          deps: { sendToAgent: (s: string, m: unknown, o: unknown, p: Record<string, unknown>) => Promise<unknown> };
        }).deps;
        const origSend2 = c2Deps.sendToAgent;
        c2Deps.sendToAgent = async (s, m, o, p) => {
          const rows = [
            p.persistUserMessage as { clientId?: string; onPersisted?: () => Promise<void> } | undefined,
            ...((p[QUEUED_TURN_BATCH as unknown as string] as Array<{ clientId?: string; onPersisted?: () => Promise<void> }>) ?? []),
          ].filter((row): row is { clientId?: string; onPersisted?: () => Promise<void> } => Boolean(row));
          for (const row of rows) {
            if (row.clientId) db.insertUserMessage(s, row.clientId, row.clientId);
          }
          const result = await origSend2(s, m, o, p);
          for (const row of rows.slice(1)) await row.onPersisted?.();
          return result;
        };

        const d2 = createDesktopDispatcher({ ...h2, liveSession: undefined as never });
        expect(c2.isQueueRestored(sid), `${sc.point}:starts-cold`).toBe(false);
        const coldRetry = await d2.dispatchOrEnqueueOrcaInterAgentMessage({
          targetSessionId: sid,
          rawContent: `batch-text-0-${sc.point}`,
          source: 'worker',
          workerId: 'a',
          senderLabel: 'Developer',
          delivery: 'queue',
          peerDelivery: true,
          reportClientId: ids[0],
          meta: { source: 'orca-peer-test', context: 'cold-retry' },
        });
        expect(coldRetry.ok, `${sc.point}:cold-retry-ok`).toBe(true);
        if (coldRetry.ok) expect(coldRetry.mode, `${sc.point}:cold-retry-queued`).toBe('queued');
        expect(c2.isQueueRestored(sid), `${sc.point}:restored-by-cold-retry`).toBe(true);
        expect(await c2.checkPeerDeliveryReceipt(sid, ids[0]), `${sc.point}:check-absent-before-resume`).toBe('absent');
        expect((await readInputDeliveryReceipts(sid, ids)).map((r) => r.state), `${sc.point}:receipts-pending`).toEqual(['pending', 'pending']);
        expect(c2.getQueueControlSnapshot(sid).pendingQueue.map((item) => item.clientId), `${sc.point}:no-dup`).toEqual(ids);
        expect(c2.isQueuePaused(sid), `${sc.point}:paused`).toBe(true);
        expect(c2.isPausedForUncertainDelivery(sid), `${sc.point}:uncertain-pause`).toBe(sc.expectUncertainPause);
        expect(h2.sentTurns, `${sc.point}:no-engine-handoff-before-resume`).toEqual([]);

        c2.onTurnEvent(sid, 'done');
        await flushAsync(24);
        expect(h2.sentTurns, `${sc.point}:no-auto-resend-on-done`).toEqual([]);

        if (sc.point === 'head-row-only') {
          h2.setRunning(true);
          const warmSteer = await createDesktopDispatcher(h2).dispatchOrEnqueueOrcaInterAgentMessage({
            targetSessionId: sid,
            rawContent: `batch-text-0-${sc.point}`,
            source: 'worker',
            workerId: 'a',
            senderLabel: 'Developer',
            delivery: 'steer',
            peerDelivery: true,
            reportClientId: ids[0],
            meta: { source: 'orca-peer-test', context: 'warm-steer-provisional' },
          });
          expect(warmSteer.ok, `${sc.point}:warm-steer-ok`).toBe(true);
          if (warmSteer.ok) expect(warmSteer.mode, `${sc.point}:warm-steer-stays-queued`).toBe('queued');
          expect(h2.engineSteerCalls, `${sc.point}:warm-steer-no-engine-steer`).toEqual([]);
          h2.setRunning(false);
        }

        c2.resume(sid);
        await flushAsync(56);
        await awaitAgentInputQueueSnapshotPersistence(sid);

        expect(h2.sentTurns, `${sc.point}:single-handoff`).toHaveLength(1);
        const sentText = h2.sentTurns[0]?.text ?? '';
        expect(sentText.includes(`batch-text-0-${sc.point}`), `${sc.point}:member0-sent`).toBe(true);
        expect(sentText.includes(`batch-text-1-${sc.point}`), `${sc.point}:member1-sent`).toBe(true);
        expect(
          /possible duplicate|already have been delivered|may have/i.test(sentText),
          `${sc.point}:duplicate-notice`,
        ).toBe(sc.expectDuplicateNotice);
        expect(c2.getQueueControlSnapshot(sid).pendingQueue, `${sc.point}:queue-empty`).toEqual([]);
        expect((await readInputDeliveryReceipts(sid, ids)).map((r) => r.state), `${sc.point}:receipts-accepted`).toEqual(['accepted', 'accepted']);
        expect(await c2.checkPeerDeliveryReceipt(sid, ids[0]), `${sc.point}:check-accepted`).toBe('accepted');

        const retryConfirmed = await d2.dispatchOrEnqueueOrcaInterAgentMessage({
          targetSessionId: sid,
          rawContent: `batch-text-0-${sc.point}`,
          source: 'worker',
          workerId: 'a',
          senderLabel: 'Developer',
          delivery: 'queue',
          peerDelivery: true,
          reportClientId: ids[0],
          meta: { source: 'orca-peer-test', context: 'after-confirm' },
        });
        expect(retryConfirmed.ok, `${sc.point}:confirmed-ok`).toBe(true);
        if (retryConfirmed.ok) expect(retryConfirmed.mode, `${sc.point}:confirmed-dispatched`).toBe('dispatched');
        expect(h2.sentTurns, `${sc.point}:no-extra-handoff`).toHaveLength(1);
      } finally {
        await flushAsync();
        await db.close();
      }
    }

    for (const reason of ['tombstone', 'rewind', 'cleared'] as const) {
      const sid = `worker-batch-removed-${reason}`;
      const db = createSnapshotDb();
      db.insertSession(sid);
      try {
        const ids = [`rm-a-${reason}`, `rm-b-${reason}`];
        const now = Date.now();
        await saveAgentInputQueueSnapshot(
          sid,
          ids.map((id, index) => ({
            ...makePeerItem(id, `rm-body-${index}-${reason}`),
            orcaBatchDispatch: 'preparing' as const,
            hostAcceptedAtMs: now + 5000,
          })),
          false,
          false,
        );
        if (reason === 'tombstone') {
          db.sqlite.prepare(
            `INSERT INTO messages (id, session_id, client_id, role, content, created_at) VALUES (?, ?, ?, 'message_tombstone', '{}', ?)`,
          ).run(`t-${reason}`, sid, ids[0], now);
        } else if (reason === 'rewind') {
          db.sqlite.prepare(
            `INSERT INTO messages (id, session_id, client_id, role, content, created_at, rewind_at) VALUES (?, ?, ?, 'user', 'rm-0', ?, ?)`,
          ).run(`r-${reason}`, sid, ids[0], now, now + 10);
        } else {
          db.insertUserMessage(sid, ids[0], 'rm-0');
          db.sqlite.prepare(`UPDATE sessions SET cleared_at = ? WHERE id = ?`).run(now + 1000, sid);
        }

        const h = createDesktopHarness({ peerCollabEnabled: true, sqliteDb: db });
        h.setRunning(false);
        const d = createDesktopDispatcher({ ...h, liveSession: undefined as never });
        expect(await h.coordinator.checkPeerDeliveryReceipt(sid, ids[0]), reason).toBe('removed');
        const retryRemoved = await d.dispatchOrEnqueueOrcaInterAgentMessage({
          targetSessionId: sid,
          rawContent: `rm-body-0-${reason}`,
          source: 'worker',
          workerId: 'a',
          senderLabel: 'Developer',
          delivery: 'queue',
          peerDelivery: true,
          reportClientId: ids[0],
          meta: { source: 'orca-peer-test', context: `removed-${reason}` },
        });
        expect(retryRemoved.ok, reason).toBe(false);

        h.coordinator.resume(sid);
        await flushAsync(48);
        expect(h.sentTurns, reason).toHaveLength(1);
        expect(h.sentTurns[0]?.text.includes(`rm-body-0-${reason}`), reason).toBe(false);
        expect(h.sentTurns[0]?.text.includes(`rm-body-1-${reason}`), reason).toBe(true);
      } finally {
        await flushAsync();
        await db.close();
      }
    }

    const dbErr = createSnapshotDb();
    dbErr.insertSession('worker-batch-readerr');
    try {
      const sid = 'worker-batch-readerr';
      const ids = ['u-err-1', 'u-err-2'];
      const now = Date.now();
      await saveAgentInputQueueSnapshot(
        sid,
        ids.map((id, index) => ({
          ...makePeerItem(id, `u-err-body-${index}`),
          orcaBatchDispatch: 'unconfirmed' as const,
          hostAcceptedAtMs: now,
        })),
        false,
        false,
      );
      for (const id of ids) dbErr.insertUserMessage(sid, id, id);
      const h = createDesktopHarness({ peerCollabEnabled: true, sqliteDb: dbErr });
      h.setRunning(false);
      await h.coordinator.ensureQueueRestored(sid);
      const deps = (h.coordinator as unknown as {
        deps: { readPersistedInputReceipts: typeof readPersistedInputReceiptStates };
      }).deps;
      const origRead = deps.readPersistedInputReceipts;
      deps.readPersistedInputReceipts = async () => {
        throw new Error('SQLITE_BUSY: provisional read failure');
      };
      expect(await h.coordinator.checkPeerDeliveryReceipt(sid, ids[0])).toBe('read-error');
      h.coordinator.resume(sid);
      await flushAsync(40);
      await awaitAgentInputQueueSnapshotPersistence(sid);
      expect(h.sentTurns).toEqual([]);
      expect(h.coordinator.getProjection(sid).error).toBe('Peer delivery receipt check unavailable');
      expect(h.coordinator.getProjection(sid).recovery).toEqual({ kind: 'queue-head', clientId: ids[0] });
      expect((await loadAgentInputQueueSnapshotState(sid)).items.map((item) => `${item.clientId}:${item.orcaBatchDispatch}`))
        .toEqual(['u-err-1:unconfirmed', 'u-err-2:unconfirmed']);
      deps.readPersistedInputReceipts = origRead;
      await h.coordinator.retryLastError(sid);
      await flushAsync(56);
      expect(h.sentTurns).toHaveLength(1);
      expect(h.sentTurns[0]?.text.includes('u-err-body-0')).toBe(true);
      expect(h.sentTurns[0]?.text.includes('u-err-body-1')).toBe(true);
      expect(/possible duplicate|already have been delivered|may have/i.test(h.sentTurns[0]?.text ?? '')).toBe(true);

      const legacySid = 'worker-legacy-cleared-off';
      dbErr.insertSession(legacySid);
      dbErr.insertUserMessage(legacySid, 'legacy-batch-1', 'legacy');
      dbErr.sqlite.prepare(`UPDATE sessions SET cleared_at = ? WHERE id = ?`).run(Date.now() + 1000, legacySid);
      const legacyPersisted = await getPersistedInputClientIds(legacySid, ['legacy-batch-1'], new Set(['legacy-batch-1']));
      expect(legacyPersisted.has('legacy-batch-1')).toBe(false);
      const peerReceiptCleared = await readPersistedInputReceiptStates(legacySid, ['legacy-batch-1']);
      expect(peerReceiptCleared.get('legacy-batch-1')).toBe('removed');
    } finally {
      await flushAsync();
      await dbErr.close();
    }
  });

  it('persists peer steer correlation before engine handoff so crash mid-steer reconciles after restart', async () => {
    const sid = 'worker-a';
    const dbDirect = createSnapshotDb();
    dbDirect.insertSession(sid);
    try {
      let releaseDirect!: () => void;
      const directGate = new Promise<void>((resolve) => { releaseDirect = resolve; });
      let directEntered!: (snapshot: AgentInputQueueSnapshotState) => void;
      const directEnteredPromise = new Promise<AgentInputQueueSnapshotState>((resolve) => { directEntered = resolve; });
      let directUuid: string | undefined;

      const hDirect = createDesktopHarness({
        peerCollabEnabled: true,
        sqliteDb: dbDirect,
        onEngineSteer: async (_payload, sendOpts) => {
          directUuid = typeof sendOpts?.messageUuid === 'string' ? sendOpts.messageUuid : undefined;
          directEntered(await loadAgentInputQueueSnapshotState(sid));
          await directGate;
        },
      });
      hDirect.setTurnGeneration(3);
      await hDirect.coordinator.ensureQueueRestored(sid);

      const directSteerPromise = hDirect.coordinator.steerControlInputWithOutcome(
        sid,
        { item: makePeerItem('peer-inflight-direct', 'direct peer steer before crash') },
        { session: hDirect.liveSession, turnGeneration: 3 },
      );
      const directSnapshotAtEntry = await directEnteredPromise;
      expect(typeof directUuid).toBe('string');
      expect(directSnapshotAtEntry.items).toHaveLength(1);
      expect(directSnapshotAtEntry.items[0]?.clientId).toBe('peer-inflight-direct');
      expect(directSnapshotAtEntry.items[0]?.orcaPeerDelivery).toEqual({
        peerRole: 'peer',
        steerState: 'uncertain',
        steerMessageUuid: directUuid,
        steerSessionInstanceId: 'desktop-inst-1',
        steerTurnGeneration: 3,
      });

      const directDeps = (hDirect.coordinator as unknown as {
        deps: {
          persistQueueSnapshot: () => Promise<void>;
          awaitQueuePersistence: () => Promise<void>;
        };
      }).deps;
      directDeps.persistQueueSnapshot = async () => {};
      directDeps.awaitQueuePersistence = async () => {};

      const restartedDirect = hDirect.makeCoordinator(() => true);
      hDirect.setRunning(false);
      await restartedDirect.ensureQueueRestored(sid);
      expect(restartedDirect.hasUncertainPeerSteerItem(sid, 'peer-inflight-direct')).toBe(true);
      expect(restartedDirect.isQueuePaused(sid)).toBe(false);

      restartedDirect.enqueue(sid, makeQueuedItem('after-crash-normal', 'normal turn after crash'));
      await flushAsync(40);
      expect(hDirect.sentTurns.map((turn) => turn.clientId)).toEqual(['after-crash-normal']);
      expect(hDirect.engineSteerCalls).toHaveLength(1);

      expect(await restartedDirect.reconcileUncertainPeerSteer(sid, {
        clientId: 'peer-inflight-direct',
        messageUuid: 'wrong-uuid',
        sessionInstanceId: 'desktop-inst-1',
        turnGeneration: 3,
        outcome: 'confirmed',
      })).toEqual({ applied: false, reason: 'uuid-mismatch' });
      expect(await restartedDirect.reconcileUncertainPeerSteer(sid, {
        clientId: 'peer-inflight-direct',
        messageUuid: directUuid,
        sessionInstanceId: 'other-inst',
        turnGeneration: 3,
        outcome: 'confirmed',
      })).toEqual({ applied: false, reason: 'instance-mismatch' });
      expect(await restartedDirect.reconcileUncertainPeerSteer(sid, {
        clientId: 'peer-inflight-direct',
        messageUuid: directUuid,
        sessionInstanceId: 'desktop-inst-1',
        turnGeneration: 4,
        outcome: 'confirmed',
      })).toEqual({ applied: false, reason: 'turn-mismatch' });
      expect(await restartedDirect.reconcileUncertainPeerSteer(sid, {
        clientId: 'peer-inflight-direct',
        messageUuid: directUuid,
        sessionInstanceId: 'desktop-inst-1',
        turnGeneration: 3,
        outcome: 'confirmed',
      })).toEqual({ applied: true, clientId: 'peer-inflight-direct', status: 'confirmed' });
      expect(restartedDirect.hasUncertainPeerSteerItem(sid, 'peer-inflight-direct')).toBe(false);
      expect(await readInputDeliveryReceipts(sid, ['peer-inflight-direct'])).toEqual([
        { clientId: 'peer-inflight-direct', state: 'accepted' },
      ]);
      releaseDirect();
      await directSteerPromise;
    } finally {
      await flushAsync();
      await dbDirect.close();
    }

    const dbQueued = createSnapshotDb();
    dbQueued.insertSession(sid);
    try {
      let releaseQueued!: () => void;
      const queuedGate = new Promise<void>((resolve) => { releaseQueued = resolve; });
      let queuedEntered!: (snapshot: AgentInputQueueSnapshotState) => void;
      const queuedEnteredPromise = new Promise<AgentInputQueueSnapshotState>((resolve) => { queuedEntered = resolve; });
      let queuedUuid: string | undefined;

      const hQueued = createDesktopHarness({
        peerCollabEnabled: true,
        sqliteDb: dbQueued,
        onEngineSteer: async (_payload, sendOpts) => {
          queuedUuid = typeof sendOpts?.messageUuid === 'string' ? sendOpts.messageUuid : undefined;
          queuedEntered(await loadAgentInputQueueSnapshotState(sid));
          await queuedGate;
        },
      });
      hQueued.setTurnGeneration(5);
      await hQueued.coordinator.ensureQueueRestored(sid);
      hQueued.coordinator.enqueue(sid, makePeerItem('peer-inflight-queued', 'queued peer steer before crash'));
      await awaitAgentInputQueueSnapshotPersistence(sid);

      const queuedSteerPromise = hQueued.coordinator.steerControlInputWithOutcome(
        sid,
        { queuedClientId: 'peer-inflight-queued' },
        { session: hQueued.liveSession, turnGeneration: 5 },
      );
      const queuedSnapshotAtEntry = await queuedEnteredPromise;
      expect(typeof queuedUuid).toBe('string');
      expect(queuedSnapshotAtEntry.items[0]?.orcaPeerDelivery).toEqual({
        peerRole: 'peer',
        steerState: 'uncertain',
        steerMessageUuid: queuedUuid,
        steerSessionInstanceId: 'desktop-inst-1',
        steerTurnGeneration: 5,
      });

      const queuedDeps = (hQueued.coordinator as unknown as {
        deps: {
          persistQueueSnapshot: () => Promise<void>;
          awaitQueuePersistence: () => Promise<void>;
        };
      }).deps;
      queuedDeps.persistQueueSnapshot = async () => {};
      queuedDeps.awaitQueuePersistence = async () => {};

      const restartedQueued = hQueued.makeCoordinator(() => true);
      hQueued.setRunning(false);
      await restartedQueued.ensureQueueRestored(sid);
      expect(restartedQueued.hasUncertainPeerSteerItem(sid, 'peer-inflight-queued')).toBe(true);
      expect(await restartedQueued.reconcileUncertainPeerSteer(sid, {
        clientId: 'peer-inflight-queued',
        messageUuid: queuedUuid,
        sessionInstanceId: 'desktop-inst-1',
        turnGeneration: 5,
        outcome: 'confirmed',
      })).toEqual({ applied: true, clientId: 'peer-inflight-queued', status: 'confirmed' });
      releaseQueued();
      await queuedSteerPromise;
    } finally {
      await flushAsync();
      await dbQueued.close();
    }

    const dbPreFail = createSnapshotDb();
    dbPreFail.insertSession(sid);
    try {
      const hPreFail = createDesktopHarness({
        peerCollabEnabled: true,
        sqliteDb: dbPreFail,
      });
      hPreFail.setTurnGeneration(2);
      await hPreFail.coordinator.ensureQueueRestored(sid);
      const preFailDeps = (hPreFail.coordinator as unknown as {
        deps: {
          persistQueueSnapshot: () => Promise<void>;
          awaitQueuePersistence: () => Promise<void>;
        };
      }).deps;
      preFailDeps.persistQueueSnapshot = async () => {
        throw new Error('SQLITE_BUSY: snapshot write failed');
      };
      preFailDeps.awaitQueuePersistence = async () => {
        throw new Error('SQLITE_BUSY: snapshot write failed');
      };
      expect(await hPreFail.coordinator.steerControlInputWithOutcome(
        sid,
        { item: makePeerItem('peer-prefail', 'should not mark uncertain before engine handoff') },
        { session: hPreFail.liveSession, turnGeneration: 2 },
      )).toEqual({ kind: 'fallback', reason: 'STEER_NOT_INSERTED' });
      expect(hPreFail.engineSteerCalls).toHaveLength(0);
      expect(hPreFail.coordinator.hasUncertainPeerSteerItem(sid, 'peer-prefail')).toBe(false);
    } finally {
      await flushAsync();
      await dbPreFail.close();
    }
  });

  it('preserves in-flight direct and queued peer steers with correlations across stop and exit before ack without regressing legacy stop', async () => {
    const sid = 'worker-a';

    const dbDirectStop = createSnapshotDb();
    dbDirectStop.insertSession(sid);
    try {
      let releaseSteer!: () => void;
      const steerGate = new Promise<void>((resolve) => { releaseSteer = resolve; });
      let steerEntered!: () => void;
      const steerEnteredPromise = new Promise<void>((resolve) => { steerEntered = resolve; });
      let directUuid: string | undefined;

      const h = createDesktopHarness({
        peerCollabEnabled: true,
        sqliteDb: dbDirectStop,
        onEngineSteer: async (_payload, sendOpts) => {
          directUuid = typeof sendOpts?.messageUuid === 'string' ? sendOpts.messageUuid : undefined;
          steerEntered();
          await steerGate;
        },
      });
      h.setTurnGeneration(7);
      await h.coordinator.ensureQueueRestored(sid);
      h.coordinator.enqueue(sid, makeQueuedItem('normal-drop-on-stop', 'normal queued item dropped on stop'));
      await awaitAgentInputQueueSnapshotPersistence(sid);

      const directPeerItem = makePeerItem('peer-stop-direct', 'direct peer steer stopped before ack');
      const steerPromise = h.coordinator.steerControlInputWithOutcome(
        sid,
        { item: directPeerItem },
        { session: h.liveSession, turnGeneration: 7 },
      );
      await steerEnteredPromise;
      expect(typeof directUuid).toBe('string');

      h.coordinator.stop(sid, { keepQueue: false });
      await awaitAgentInputQueueSnapshotPersistence(sid);

      const snapshotAfterStop = await loadAgentInputQueueSnapshotState(sid);
      expect(snapshotAfterStop.items.map((item) => item.clientId)).toEqual(['peer-stop-direct']);
      expect(snapshotAfterStop.items[0]?.origin).toEqual(directPeerItem.origin);
      expect(snapshotAfterStop.items[0]?.orcaPeerDelivery).toEqual({
        peerRole: 'peer',
        steerState: 'uncertain',
        steerMessageUuid: directUuid,
        steerSessionInstanceId: 'desktop-inst-1',
        steerTurnGeneration: 7,
      });

      const liveDeps = (h.coordinator as unknown as {
        deps: { persistQueueSnapshot: () => Promise<void>; awaitQueuePersistence: () => Promise<void> };
      }).deps;
      liveDeps.persistQueueSnapshot = async () => {};
      liveDeps.awaitQueuePersistence = async () => {};

      const restarted = h.makeCoordinator(() => true);
      h.setRunning(false);
      await restarted.ensureQueueRestored(sid);
      expect(restarted.hasUncertainPeerSteerItem(sid, 'peer-stop-direct')).toBe(true);
      expect(restarted.isQueuePaused(sid)).toBe(false);
      expect(h.engineSteerCalls).toHaveLength(1);
      expect(h.sentTurns.map((t) => t.clientId)).toEqual([]);

      restarted.enqueue(sid, makeQueuedItem('after-stop-restart-normal', 'normal turn after stop restart'));
      await flushAsync(40);
      expect(h.sentTurns.map((t) => t.clientId)).toEqual(['after-stop-restart-normal']);
      expect(h.engineSteerCalls).toHaveLength(1);

      expect(await restarted.steerControlInputWithOutcome(
        sid,
        { item: makePeerItem('peer-stop-direct', 'duplicate direct resend after stop restart') },
        { session: h.liveSession, turnGeneration: 8 },
      )).toEqual({
        kind: 'uncertain',
        reason: 'STEER_UNCERTAIN',
        isolated: true,
      });

      expect(await restarted.reconcileUncertainPeerSteer(sid, {
        clientId: 'peer-stop-direct',
        messageUuid: 'wrong-uuid',
        sessionInstanceId: 'desktop-inst-1',
        turnGeneration: 7,
        outcome: 'confirmed',
      })).toEqual({ applied: false, reason: 'uuid-mismatch' });
      expect(await restarted.reconcileUncertainPeerSteer(sid, {
        clientId: 'peer-stop-direct',
        messageUuid: directUuid,
        sessionInstanceId: 'desktop-inst-1',
        turnGeneration: 7,
        outcome: 'confirmed',
      })).toEqual({ applied: true, clientId: 'peer-stop-direct', status: 'confirmed' });
      expect(restarted.hasUncertainPeerSteerItem(sid, 'peer-stop-direct')).toBe(false);

      releaseSteer();
      await steerPromise;
    } finally {
      await flushAsync();
      await dbDirectStop.close();
    }

    for (const keepQueue of [false, true]) {
      const dbQueuedStop = createSnapshotDb();
      dbQueuedStop.insertSession(sid);
      try {
        let releaseSteer!: () => void;
        const steerGate = new Promise<void>((resolve) => { releaseSteer = resolve; });
        let steerEntered!: () => void;
        const steerEnteredPromise = new Promise<void>((resolve) => { steerEntered = resolve; });
        let queuedUuid: string | undefined;

        const h = createDesktopHarness({
          peerCollabEnabled: true,
          sqliteDb: dbQueuedStop,
          onEngineSteer: async (_payload, sendOpts) => {
            queuedUuid = typeof sendOpts?.messageUuid === 'string' ? sendOpts.messageUuid : undefined;
            steerEntered();
            await steerGate;
          },
        });
        h.setTurnGeneration(9);
        await h.coordinator.ensureQueueRestored(sid);
        const queuedPeerItem = makePeerItem('peer-stop-queued', 'queued peer steer stopped before ack');
        h.coordinator.enqueue(sid, queuedPeerItem);
        h.coordinator.enqueue(sid, makeQueuedItem('sibling-normal-item', 'sibling normal queued item'));
        await awaitAgentInputQueueSnapshotPersistence(sid);

        const steerPromise = h.coordinator.steerControlInputWithOutcome(
          sid,
          { queuedClientId: 'peer-stop-queued' },
          { session: h.liveSession, turnGeneration: 9 },
        );
        await steerEnteredPromise;
        expect(typeof queuedUuid).toBe('string');

        h.coordinator.stop(sid, keepQueue ? { keepQueue: true, pauseQueue: true } : { keepQueue: false });
        await awaitAgentInputQueueSnapshotPersistence(sid);

        const snapshotAfterStop = await loadAgentInputQueueSnapshotState(sid);
        expect(snapshotAfterStop.items.map((item) => item.clientId)).toEqual(
          keepQueue ? ['peer-stop-queued', 'sibling-normal-item'] : ['peer-stop-queued'],
        );
        expect(snapshotAfterStop.items[0]?.origin).toEqual(queuedPeerItem.origin);
        expect(snapshotAfterStop.items[0]?.orcaPeerDelivery).toEqual({
          peerRole: 'peer',
          steerState: 'uncertain',
          steerMessageUuid: queuedUuid,
          steerSessionInstanceId: 'desktop-inst-1',
          steerTurnGeneration: 9,
        });

        const liveDeps = (h.coordinator as unknown as {
          deps: { persistQueueSnapshot: () => Promise<void>; awaitQueuePersistence: () => Promise<void> };
        }).deps;
        liveDeps.persistQueueSnapshot = async () => {};
        liveDeps.awaitQueuePersistence = async () => {};

        const restarted = h.makeCoordinator(() => true);
        h.setRunning(false);
        await restarted.ensureQueueRestored(sid);
        expect(restarted.hasUncertainPeerSteerItem(sid, 'peer-stop-queued')).toBe(true);
        expect(restarted.isQueuePaused(sid)).toBe(keepQueue);
        if (keepQueue) {
          restarted.resume(sid);
          await flushAsync(40);
          expect(h.sentTurns.map((t) => t.clientId)).toEqual(['sibling-normal-item']);
        } else {
          expect(h.sentTurns.map((t) => t.clientId)).toEqual([]);
        }
        expect(h.engineSteerCalls).toHaveLength(1);
        expect(restarted.hasUncertainPeerSteerItem(sid, 'peer-stop-queued')).toBe(true);
        expect(await restarted.reconcileUncertainPeerSteer(sid, {
          clientId: 'peer-stop-queued',
          messageUuid: queuedUuid,
          sessionInstanceId: 'desktop-inst-1',
          turnGeneration: 9,
          outcome: 'confirmed',
        })).toEqual({ applied: true, clientId: 'peer-stop-queued', status: 'confirmed' });

        releaseSteer();
        await steerPromise;
      } finally {
        await flushAsync();
        await dbQueuedStop.close();
      }
    }

    for (const outcome of ['accepted', 'uncertain', 'definite-no-turn'] as const) {
      const dbSameProc = createSnapshotDb();
      dbSameProc.insertSession(sid);
      try {
        let resolveSteer!: () => void;
        let rejectSteer!: (err: unknown) => void;
        const steerGate = new Promise<void>((resolve, reject) => {
          resolveSteer = resolve;
          rejectSteer = reject;
        });
        let steerEntered!: () => void;
        const steerEnteredPromise = new Promise<void>((resolve) => { steerEntered = resolve; });
        let capturedUuid: string | undefined;

        const h = createDesktopHarness({
          peerCollabEnabled: true,
          sqliteDb: dbSameProc,
          onEngineSteer: async (_payload, sendOpts) => {
            capturedUuid = typeof sendOpts?.messageUuid === 'string' ? sendOpts.messageUuid : undefined;
            steerEntered();
            await steerGate;
          },
        });
        h.setTurnGeneration(11);
        await h.coordinator.ensureQueueRestored(sid);
        const cid = `peer-stop-sameproc-${outcome}`;
        const steerPromise = h.coordinator.steerControlInputWithOutcome(
          sid,
          { item: makePeerItem(cid, `same-process ${outcome}`) },
          { session: h.liveSession, turnGeneration: 11 },
        );
        await steerEnteredPromise;
        h.coordinator.stop(sid, { keepQueue: false });
        h.setTurnGeneration(12);
        expect(h.coordinator.hasUncertainPeerSteerItem(sid, cid)).toBe(true);

        if (outcome === 'accepted') {
          resolveSteer();
          const res = await steerPromise;
          expect(res).toEqual({ kind: 'steered' });
          expect(h.coordinator.hasUncertainPeerSteerItem(sid, cid)).toBe(false);
          expect(await h.coordinator.checkPeerDeliveryReceipt(sid, cid)).toBe('accepted');
        } else if (outcome === 'uncertain') {
          const abortErr = new Error('aborted during engine ack');
          abortErr.name = 'AbortError';
          rejectSteer(abortErr);
          const res = await steerPromise;
          expect(res).toEqual({
            kind: 'uncertain',
            reason: 'STEER_UNCERTAIN',
            isolated: true,
          });
          expect(h.coordinator.hasUncertainPeerSteerItem(sid, cid)).toBe(true);
          expect(await h.coordinator.reconcileUncertainPeerSteer(sid, {
            clientId: cid,
            messageUuid: capturedUuid,
            sessionInstanceId: 'desktop-inst-1',
            turnGeneration: 11,
            outcome: 'confirmed',
          })).toEqual({ applied: true, clientId: cid, status: 'confirmed' });
        } else {
          rejectSteer(new Error('No active turn to steer'));
          const res = await steerPromise;
          expect(res).toEqual({ kind: 'fallback', reason: 'NO_ACTIVE_TURN' });
          expect(h.coordinator.hasUncertainPeerSteerItem(sid, cid)).toBe(false);
        }
      } finally {
        await flushAsync();
        await dbSameProc.close();
      }
    }

    const dbLegacyStop = createSnapshotDb();
    dbLegacyStop.insertSession(sid);
    try {
      let releaseUserSteer!: () => void;
      const userSteerGate = new Promise<void>((resolve) => { releaseUserSteer = resolve; });
      let userSteerEntered!: () => void;
      const userSteerEnteredPromise = new Promise<void>((resolve) => { userSteerEntered = resolve; });

      const hLegacy = createDesktopHarness({
        peerCollabEnabled: false,
        sqliteDb: dbLegacyStop,
        onEngineSteer: async () => {
          userSteerEntered();
          await userSteerGate;
        },
      });
      hLegacy.setTurnGeneration(4);
      await hLegacy.coordinator.ensureQueueRestored(sid);
      hLegacy.coordinator.enqueue(sid, makeQueuedItem('legacy-queued-item', 'legacy queued message'));
      await awaitAgentInputQueueSnapshotPersistence(sid);

      const userSteerPromise = hLegacy.coordinator.steer(
        sid,
        makeQueuedItem('legacy-user-steer', 'legacy user steer in-flight'),
        { fallbackToTurn: false },
      );
      await userSteerEnteredPromise;

      hLegacy.coordinator.stop(sid, { keepQueue: false });
      await awaitAgentInputQueueSnapshotPersistence(sid);

      const legacySnap = await loadAgentInputQueueSnapshotState(sid);
      expect(legacySnap.items).toEqual([]);
      expect(hLegacy.coordinator.hasUncertainPeerSteerItem(sid)).toBe(false);

      releaseUserSteer();
      await userSteerPromise;
    } finally {
      await flushAsync();
      await dbLegacyStop.close();
    }
  });

  it('isolates receipt-write failures and mid-persist stops on the normal peer steer path', async () => {
    const sid = 'worker-a';
    for (const mode of ['direct', 'queued'] as const) {
      const db = createSnapshotDb();
      db.insertSession(sid);
      try {
        let capturedUuid: string | undefined;
        const h = createDesktopHarness({
          peerCollabEnabled: true,
          sqliteDb: db,
          onEngineSteer: async (_payload, sendOpts) => {
            capturedUuid = typeof sendOpts?.messageUuid === 'string' ? sendOpts.messageUuid : undefined;
          },
        });
        h.setTurnGeneration(6);
        await h.coordinator.ensureQueueRestored(sid);

        const deps = (h.coordinator as unknown as {
          deps: { createUserMessage: (...args: unknown[]) => Promise<unknown> };
        }).deps;
        const origCreateUserMessage = deps.createUserMessage;
        let failOnce = true;
        deps.createUserMessage = async (...args: unknown[]) => {
          if (failOnce) {
            failOnce = false;
            throw new Error('SQLITE_BUSY: receipt write failed');
          }
          return origCreateUserMessage(...args);
        };

        const cid = `peer-normal-persist-fail-${mode}`;
        if (mode === 'queued') {
          h.coordinator.enqueue(sid, makePeerItem(cid, `queued peer receipt fail ${mode}`));
          await awaitAgentInputQueueSnapshotPersistence(sid);
        }

        const outcome = await h.coordinator.steerControlInputWithOutcome(
          sid,
          mode === 'queued'
            ? { queuedClientId: cid }
            : { item: makePeerItem(cid, `direct peer receipt fail ${mode}`) },
          { session: h.liveSession, turnGeneration: 6 },
        );
        expect(outcome, mode).toEqual({ kind: 'steered' });
        await awaitAgentInputQueueSnapshotPersistence(sid);

        expect(typeof capturedUuid, mode).toBe('string');
        expect(h.coordinator.hasUncertainPeerSteerItem(sid, cid), mode).toBe(true);
        expect(h.coordinator.hasPendingQueuedWork(sid), mode).toBe(false);
        const snap = await loadAgentInputQueueSnapshotState(sid);
        expect(snap.items, mode).toHaveLength(1);
        expect(snap.items[0]?.clientId, mode).toBe(cid);
        expect(snap.items[0]?.orcaPeerDelivery, mode).toEqual({
          peerRole: 'peer',
          steerState: 'uncertain',
          steerMessageUuid: capturedUuid,
          steerSessionInstanceId: 'desktop-inst-1',
          steerTurnGeneration: 6,
        });

        const restarted = h.makeCoordinator(() => true);
        h.setRunning(false);
        await restarted.ensureQueueRestored(sid);
        expect(restarted.hasUncertainPeerSteerItem(sid, cid), mode).toBe(true);
        restarted.enqueue(sid, makeQueuedItem(`after-fail-${mode}`, `follow-up user ${mode}`));
        restarted.resume(sid);
        await flushAsync(40);
        await awaitAgentInputQueueSnapshotPersistence(sid);

        expect(h.sentTurns.map((t) => t.clientId), mode).toEqual([`after-fail-${mode}`]);
        await expect(
          restarted.enqueueDurably(sid, makePeerItem(cid, `duplicate resend ${mode}`), () => true),
        ).rejects.toThrow(/unknown|reconciliation/i);

        const reconciled = await restarted.reconcileUncertainPeerSteer(sid, {
          clientId: cid,
          messageUuid: capturedUuid,
          sessionInstanceId: 'desktop-inst-1',
          turnGeneration: 6,
          outcome: 'confirmed',
        });
        expect(reconciled, mode).toEqual({ applied: true, clientId: cid, status: 'confirmed' });
        expect(restarted.hasUncertainPeerSteerItem(sid, cid), mode).toBe(false);
        expect((await loadAgentInputQueueSnapshotState(sid)).items, mode).toEqual([]);
      } finally {
        await flushAsync();
        await db.close();
      }
    }

    const dbLive = createSnapshotDb();
    dbLive.insertSession(sid);
    try {
      let liveUuid: string | undefined;
      const hLive = createDesktopHarness({
        peerCollabEnabled: true,
        sqliteDb: dbLive,
        onEngineSteer: async (_payload, sendOpts) => {
          liveUuid = typeof sendOpts?.messageUuid === 'string' ? sendOpts.messageUuid : undefined;
        },
      });
      hLive.setTurnGeneration(8);
      await hLive.coordinator.ensureQueueRestored(sid);
      const liveDeps = (hLive.coordinator as unknown as {
        deps: { createUserMessage: (...args: unknown[]) => Promise<unknown> };
      }).deps;
      const origLiveCreate = liveDeps.createUserMessage;
      let failLiveOnce = true;
      liveDeps.createUserMessage = async (...args: unknown[]) => {
        if (failLiveOnce) {
          failLiveOnce = false;
          throw new Error('SQLITE_BUSY: live persist fail');
        }
        return origLiveCreate(...args);
      };

      const cidLive = 'peer-live-reconcile';
      const resLive = await hLive.coordinator.steerControlInputWithOutcome(
        sid,
        { item: makePeerItem(cidLive, 'peer live reconcile') },
        { session: hLive.liveSession, turnGeneration: 8 },
      );
      expect(resLive).toEqual({ kind: 'steered' });
      await awaitAgentInputQueueSnapshotPersistence(sid);
      expect(hLive.coordinator.hasUncertainPeerSteerItem(sid, cidLive)).toBe(true);

      const reconciledLive = await hLive.coordinator.reconcileUncertainPeerSteer(sid, {
        clientId: cidLive,
        messageUuid: liveUuid,
        sessionInstanceId: 'desktop-inst-1',
        turnGeneration: 8,
        outcome: 'confirmed',
      });
      expect(reconciledLive).toEqual({ applied: true, clientId: cidLive, status: 'confirmed' });
      expect((await loadAgentInputQueueSnapshotState(sid)).items).toEqual([]);
    } finally {
      await flushAsync();
      await dbLive.close();
    }

    const dbStop = createSnapshotDb();
    dbStop.insertSession(sid);
    try {
      let stopUuid: string | undefined;
      let enteredPersist!: () => void;
      const enteredPersistPromise = new Promise<void>((resolve) => { enteredPersist = resolve; });
      let releasePersist!: () => void;
      const persistGate = new Promise<void>((resolve) => { releasePersist = resolve; });
      const hStop = createDesktopHarness({
        peerCollabEnabled: true,
        sqliteDb: dbStop,
        onEngineSteer: async (_payload, sendOpts) => {
          stopUuid = typeof sendOpts?.messageUuid === 'string' ? sendOpts.messageUuid : undefined;
        },
      });
      hStop.setTurnGeneration(9);
      await hStop.coordinator.ensureQueueRestored(sid);
      const stopDeps = (hStop.coordinator as unknown as {
        deps: { createUserMessage: (...args: unknown[]) => Promise<unknown> };
      }).deps;
      const origStopCreate = stopDeps.createUserMessage;
      stopDeps.createUserMessage = async (...args: unknown[]) => {
        enteredPersist();
        await persistGate;
        return origStopCreate(...args);
      };

      const cidStop = 'peer-mid-persist-stop';
      const steerPromise = hStop.coordinator.steerControlInputWithOutcome(
        sid,
        { item: makePeerItem(cidStop, 'peer mid-persist stop') },
        { session: hStop.liveSession, turnGeneration: 9 },
      );
      await enteredPersistPromise;
      hStop.coordinator.stop(sid, { keepQueue: false });
      await awaitAgentInputQueueSnapshotPersistence(sid);

      const snapMidStop = await loadAgentInputQueueSnapshotState(sid);
      expect(snapMidStop.items).toHaveLength(1);
      expect(snapMidStop.items[0]?.clientId).toBe(cidStop);
      expect(snapMidStop.items[0]?.orcaPeerDelivery).toEqual({
        peerRole: 'peer',
        steerState: 'uncertain',
        steerMessageUuid: stopUuid,
        steerSessionInstanceId: 'desktop-inst-1',
        steerTurnGeneration: 9,
      });

      releasePersist();
      await steerPromise;
      await awaitAgentInputQueueSnapshotPersistence(sid);
      expect(hStop.coordinator.hasUncertainPeerSteerItem(sid, cidStop)).toBe(false);
      expect((await loadAgentInputQueueSnapshotState(sid)).items).toEqual([]);
    } finally {
      await flushAsync();
      await dbStop.close();
    }
  });
});
