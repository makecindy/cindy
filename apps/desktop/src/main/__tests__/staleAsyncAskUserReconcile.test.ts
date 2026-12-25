import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  sqlite: null as Database.Database | null,
  db: null as ReturnType<typeof drizzle> | null,
  client: null as unknown,
  broadcasts: [] as Array<{ sessionId: string; message: unknown }>,
}));

vi.mock('../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../localDb/client/current.js', () => ({
  getDbClient: () => h.client,
  tryGetDbClient: () => h.client,
}));
vi.mock('../assistantSamplingSettlement.js', () => ({
  assistantSamplingSettlements: { put: vi.fn(), list: () => [], acknowledge: vi.fn() },
}));
vi.mock('../cindy-media/toolProcessMedia.js', () => ({
  materializeToolProcessMedia: vi.fn(async () => []),
}));
vi.mock('../botTaskReplyResults.js', () => ({
  readTaskResultsForReply: vi.fn(async () => []),
}));
vi.mock('../maker-host/session-provider-store.js', () => ({
  getSessionProvider: vi.fn(() => null),
}));
vi.mock('../mcp-integrations/mediaToolResultFallback.js', () => ({
  takeMediaToolResult: vi.fn(() => null),
}));
vi.mock('../mcp-integrations/hostMcpPresentationStore.js', () => ({
  clearHostMcpPresentationReceipts: vi.fn(),
  recoverHostMcpPresentationResult: vi.fn(() => null),
}));
vi.mock('../localDb/subagentRuns.js', () => ({
  getSubagentRunDetail: vi.fn(async () => null),
}));
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../device-link/broadcast-tap.js', () => ({
  captureDataOwnerBroadcastScope: vi.fn(() => null),
  isDataOwnerBroadcastScopeCurrent: vi.fn(() => true),
  getSafeDataOwnerPushStamp: vi.fn(() => undefined),
  tapWindowBroadcast: vi.fn(),
}));
vi.mock('../cindy-media/chatAttachments.js', () => ({
  commitMessageMediaRefs: vi.fn(async () => null),
  collectCindyMediaHashes: vi.fn(() => []),
}));
vi.mock('../cindy-media/ledger.js', () => ({
  removeRefs: vi.fn(async () => undefined),
  removeSessionAttachmentRefIfUnreferencedByLiveMessage: vi.fn(async () => undefined),
}));
vi.mock('../embedders/chat-history-embedder', () => ({
  onMessageCreated: vi.fn(async () => undefined),
}));
vi.mock('../git-context/prRefsStore', () => ({
  recomputePrRefsForSession: vi.fn(async () => undefined),
  recordPrRefsForMessage: vi.fn(async () => undefined),
}));
vi.mock('../session-import/legacy', () => ({
  adoptLegacySessionBeforeOpen: vi.fn(async () => undefined),
}));
vi.mock('../device-link/invoke-context', () => ({
  isDeviceLinkInvoke: vi.fn(() => false),
}));
vi.mock('../localDb/ipc/subagentRuns.js', () => ({
  broadcastSubagentRunsInvalidated: vi.fn(),
}));

import { Session } from '@cindy/maker-core';
import type { AgentEvent, AgentSessionHandle, InteractionDecision, InteractionRequest } from '@cindy/maker-core';

function createIdleEventStream(): { events: () => AsyncIterable<AgentEvent>; end: () => void } {
  let done = false;
  let wake: (() => void) | null = null;
  return {
    events: () => ({
      [Symbol.asyncIterator]() {
        return {
          async next() {
            if (done) return { value: undefined, done: true as const };
            await new Promise<void>((resolve) => { wake = resolve; });
            return { value: undefined, done: true as const };
          },
        };
      },
    }),
    end() {
      done = true;
      wake?.();
    },
  };
}
import { createMessagePersistence } from '../messagePersistBroadcaster.js';
import { handleInteractionDismissedEvent, defaultDecisionForPending } from '../maker-ipc/sessionEventPreparationSteps.js';
import { messages, sessions } from '../localDb/schema.js';
import { findInterruptedAwaitingAnswerCards } from '../localDb/interruptedResumeCandidates.js';
import {
  reconcileStaleAsyncAskUserRows,
  reconcileStaleAsyncAskUserRowsAtStartup,
} from '../localDb/staleAsyncAskUserReconcile.js';
import { tx as runInprocTx } from '../localDb/worker/opHandlers/tx.js';
import { createMessage, updateMessageContent, patchMessageAgentMetaWithResult, findVisibleToolUseMessageByAliases } from '../localDb/ipc/messages.js';

function readRow(sessionId: string, clientId: string) {
  return h.sqlite!.prepare(
    'SELECT content, agent_meta, role, rewind_at FROM messages WHERE session_id = ? AND client_id = ?',
  ).get(sessionId, clientId) as {
    content: string;
    agent_meta: string | null;
    role: string;
    rewind_at: number | null;
  } | undefined;
}

function insertAskRow(
  id: string,
  sessionId: string,
  content: Record<string, unknown>,
  opts: { createdAt?: number; rewindAt?: number | null; agentMeta?: string | null; role?: string } = {},
) {
  h.sqlite!.prepare(
    'INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at, rewind_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    id,
    id,
    sessionId,
    opts.role ?? 'ask_user',
    JSON.stringify(content),
    opts.agentMeta ?? null,
    opts.createdAt ?? 1000,
    opts.rewindAt ?? null,
  );
}

function makePersistence(extra: Partial<Parameters<typeof createMessagePersistence>[0]> = {}) {
  return createMessagePersistence({
    assistantSamplingSettlements: { put: vi.fn(), list: () => [], acknowledge: vi.fn() } as never,
    broadcastTap: {
      captureDataOwnerBroadcastScope: () => ({ ownerScopeKey: 'owner-1', ownerStamp: undefined as never }),
      isDataOwnerBroadcastScopeCurrent: () => true,
    },
    commitMessageMediaRefs: vi.fn(async () => null),
    broadcastMessageRow: (sessionId, message) => {
      h.broadcasts.push({ sessionId, message });
    },
    broadcastMessageDeleted: vi.fn(),
    discardPersistedAssistantMessage: vi.fn(async () => false),
    broadcastMessageAgentMetaUpdate: vi.fn(async () => false),
    createDbMessage: createMessage,
    findVisibleToolUseMessageByAliases,
    patchMessageAgentMetaWithResult,
    updateDbMessageContent: updateMessageContent,
    materializeToolProcessMedia: vi.fn(async () => []),
    onErrorPersisted: vi.fn(),
    ...extra,
  });
}

describe('stale async ask_user reconciliation', () => {
  beforeEach(() => {
    h.broadcasts = [];
    const sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        list_preview TEXT,
        list_preview_role TEXT,
        list_message_count INTEGER,
        cleared_at INTEGER,
        sdk_session_id TEXT,
        working_dir TEXT,
        agent_kind TEXT NOT NULL DEFAULT 'cc',
        title TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'active',
        active_turn_started_at INTEGER,
        active_turn_interrupted_at INTEGER
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        tool_use_id TEXT,
        agent_meta TEXT,
        agent_kind TEXT,
        created_at INTEGER NOT NULL,
        rewind_at INTEGER
      );
      CREATE UNIQUE INDEX uniq_messages_session_client ON messages(session_id, client_id);
    `);
    for (const sid of ['s1', 's2', 's-sync']) {
      sqlite.prepare("INSERT INTO sessions (id, status) VALUES (?, 'active')").run(sid);
    }
    const db = drizzle(sqlite, { schema: { messages, sessions } });
    h.sqlite = sqlite;
    h.db = db;
    h.client = {
      drizzle: db,
      tx: async (name: string, args: unknown) => runInprocTx(sqlite, { name, args }),
      exec: async (sql: string, params: unknown[] = []) => sqlite.prepare(sql).run(...params),
      query: async (sql: string, params: unknown[] = []) => sqlite.prepare(sql).all(...params),
    };
  });

  afterEach(() => {
    h.sqlite?.close();
    h.sqlite = null;
    h.db = null;
    h.client = null;
  });

  it('converges stale async ask_user rows after restart when not_pending arrives without in-memory tracking', async () => {
    const messagesMod = await import('../localDb/ipc/messages.js') as typeof import('../localDb/ipc/messages.js') & {
      reconcilePendingAsyncAskUserByRequestId?: (
        sessionId: string,
        requestId: string,
        acceptedAt: number,
      ) => Promise<unknown[]>;
    };
    insertAskRow('async-delivery', 's1', {
      requestId: 'req-delivery',
      delivery: 'async',
      questions: [{ question: 'Still needed?' }],
      status: 'pending',
      answers: null,
    });
    insertAskRow('async-prefix', 's1', {
      requestId: 'async-question:legacy-1',
      questions: [{ question: 'Legacy async?' }],
      status: 'pending',
      answers: null,
    });
    insertAskRow('codex-async', 's1', {
      requestId: 'codex:conn:async:turn:item',
      questions: [{ question: 'Codex async?' }],
      status: 'pending',
      answers: null,
    });
    insertAskRow('other-session', 's2', {
      requestId: 'req-delivery',
      delivery: 'async',
      questions: [{ question: 'Other session?' }],
      status: 'pending',
      answers: null,
    });
    insertAskRow('answered-async', 's1', {
      requestId: 'req-answered',
      delivery: 'async',
      questions: [{ question: 'Answered?' }],
      status: 'answered',
      answers: { 'Answered?': 'yes' },
    });
    insertAskRow('sync-card', 's-sync', {
      requestId: 'req-sync',
      questions: [{ question: 'Blocking?' }],
      status: 'pending',
      answers: null,
    });

    const persistence = makePersistence(
      messagesMod.reconcilePendingAsyncAskUserByRequestId
        ? {
            reconcilePendingAsyncQuestionInDb: (sessionId, requestId, acceptedAt) =>
              messagesMod.reconcilePendingAsyncAskUserByRequestId!(sessionId, requestId, acceptedAt) as never,
          }
        : {},
    );

    persistence.reconcileAsyncQuestionNotPending('s1', 'req-delivery');
    persistence.reconcileAsyncQuestionNotPending('s1', 'async-question:legacy-1');
    persistence.reconcileAsyncQuestionNotPending('s1', 'codex:conn:async:turn:item');
    persistence.reconcileAsyncQuestionNotPending('s1', 'req-answered');
    persistence.reconcileAsyncQuestionNotPending('s-sync', 'req-sync');
    await persistence.drainPersistQueue();

    for (const id of ['async-delivery', 'async-prefix', 'codex-async']) {
      const row = readRow('s1', id)!;
      const content = JSON.parse(row.content) as Record<string, unknown>;
      expect(content.status).toBe('cancelled');
      expect(content.answers).toEqual({});
      expect(JSON.parse(row.agent_meta!).autoReviewUserText.acceptedAt).toEqual(expect.any(Number));
    }
    expect(JSON.parse(readRow('s2', 'other-session')!.content).status).toBe('pending');
    expect(JSON.parse(readRow('s1', 'answered-async')!.content).status).toBe('answered');
    expect(JSON.parse(readRow('s1', 'answered-async')!.content).answers).toEqual({ 'Answered?': 'yes' });
    expect(JSON.parse(readRow('s-sync', 'sync-card')!.content).status).toBe('pending');
    expect(h.broadcasts).toHaveLength(3);
  });

  it('converges pending async ask_user row in SQLite when session closes via closeIfIdle', async () => {
    const queue = createIdleEventStream();
    let resolveInteraction!: (decision: InteractionDecision) => void;
    const handle = {
      id: 'thread-idle',
      agentKind: 'claude-code',
      model: 'test-model',
      events: () => queue.events(),
      send: vi.fn(async () => {}),
      steer: vi.fn(async () => {}),
      abort: vi.fn(async () => {}),
      close: vi.fn(async () => { queue.end(); }),
      isTurnRunning: () => false,
      setInteractionResolver: vi.fn(),
      getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
    } as unknown as AgentSessionHandle;
    const silentLogger = {
      trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
      child() { return silentLogger; },
    };
    const session = new Session({
      id: 's1',
      agentKind: 'claude-code',
      workDir: '/tmp',
      handle,
      logger: silentLogger,
      capabilities: { sameTurnSteer: { supported: true } } as never,
      turnStallMs: 0,
    });
    const persistence = makePersistence();
    const pending = new Map<string, {
      kind: InteractionRequest['kind'];
      request: InteractionRequest;
      persistId?: string;
      resolve: (decision: InteractionDecision) => void;
    }>();
    session.setInteractionListener((request) => {
      const persistId = persistence.onInteractionMessage(session.id, request);
      return new Promise<InteractionDecision>((resolve) => {
        resolveInteraction = resolve;
        pending.set(request.requestId, { kind: request.kind, request, persistId, resolve });
      });
    });
    session.onEvent((event) => {
      handleInteractionDismissedEvent({
        handleAgentIslandInteractionDismissed: () => {},
        clearPendingInteraction: (requestId) => {
          const entry = pending.get(requestId) ?? null;
          if (entry) pending.delete(requestId);
          return entry;
        },
        defaultDecisionForPending,
        persistInteractionDecision: (sid, persistId, kind, req, decision) => {
          if (kind === 'ask_user_question' || kind === 'plan_review') {
            persistence.onInteractionResolved(sid, persistId, kind, req, decision as Record<string, unknown>);
          }
        },
        broadcastToAllWindows: () => {},
      }, session, event);
    });

    const receipt = session.askUserQuestionAsync([{ question: 'Proceed?' }]);
    await vi.waitFor(() => expect(pending.size).toBe(1));
    const persistId = pending.get(receipt.request_id)!.persistId!;
    await persistence.drainPersistQueue();
    expect(JSON.parse(readRow('s1', persistId)!.content).status).toBe('pending');

    expect(await session.closeIfIdle()).toBe(true);
    await persistence.drainPersistQueue();
    const row = readRow('s1', persistId)!;
    const content = JSON.parse(row.content) as Record<string, unknown>;
    expect(content.status).toBe('cancelled');
    expect(content.answers).toEqual({});
    expect(resolveInteraction).toBeTypeOf('function');
  });

  it('keeps blocking ask_user cards pending for interrupted turn recovery', async () => {
    insertAskRow('sync-pending', 's-sync', {
      requestId: 'sync-1',
      questions: [{ question: 'Choose?' }],
      status: 'pending',
      answers: null,
    }, { createdAt: 2000 });
    const cards = await findInterruptedAwaitingAnswerCards(
      [{ sessionId: 's-sync', startedAt: 1000 }],
      h.client as never,
    );
    expect(cards.get('s-sync')).toBe('sync-pending');
  });

  it('reconciles leftover async ask_user rows at startup without touching blocking or settled rows', async () => {
    insertAskRow('stale-delivery', 's1', {
      requestId: 'req-1',
      delivery: 'async',
      questions: [{ question: 'Q1?' }],
      status: 'pending',
      answers: null,
    }, { createdAt: 1500, agentMeta: JSON.stringify({ keep: 'meta' }) });
    insertAskRow('stale-prefix', 's1', {
      requestId: 'async-question:old-1',
      questions: [{ question: 'Q2?' }],
      status: 'pending',
      answers: null,
    }, { createdAt: 1600 });
    insertAskRow('stale-codex', 's1', {
      requestId: 'codex:conn:async:turn:item',
      questions: [{ question: 'Q3?' }],
      status: 'pending',
      answers: null,
    }, { createdAt: 1700 });
    insertAskRow('sync-blocking', 's-sync', {
      requestId: 'sync-blocking-1',
      questions: [{ question: 'Blocking?' }],
      status: 'pending',
      answers: null,
    }, { createdAt: 2000 });
    insertAskRow('answered-async', 's1', {
      requestId: 'req-answered',
      delivery: 'async',
      questions: [{ question: 'Q4?' }],
      status: 'answered',
      answers: { 'Q4?': 'ok' },
    }, { createdAt: 1800 });
    insertAskRow('rewound-async', 's1', {
      requestId: 'req-rewound',
      delivery: 'async',
      questions: [{ question: 'Q5?' }],
      status: 'pending',
      answers: null,
    }, { createdAt: 1850, rewindAt: 1900 });
    h.sqlite!.prepare(
      'INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('bad-json', 'bad-json', 's1', 'ask_user', '{not-json', 1900);
    insertAskRow('not-ask', 's1', {
      requestId: 'req-non-ask',
      delivery: 'async',
      status: 'pending',
      answers: null,
    }, { role: 'assistant', createdAt: 1910 });

    const changed = reconcileStaleAsyncAskUserRows(h.sqlite!, 123456);
    expect(changed).toBe(3);

    for (const id of ['stale-delivery', 'stale-prefix', 'stale-codex']) {
      const row = readRow('s1', id)!;
      const content = JSON.parse(row.content) as Record<string, unknown>;
      expect(content.status).toBe('cancelled');
      expect(content.answers).toEqual({});
      expect(JSON.parse(row.agent_meta!).autoReviewUserText).toEqual({ acceptedAt: 123456, text: '' });
    }
    expect(JSON.parse(readRow('s1', 'stale-delivery')!.agent_meta!).keep).toBe('meta');
    expect(JSON.parse(readRow('s1', 'stale-delivery')!.content).requestId).toBe('req-1');
    expect(JSON.parse(readRow('s1', 'stale-delivery')!.content).delivery).toBe('async');

    const syncRow = readRow('s-sync', 'sync-blocking')!;
    expect(JSON.parse(syncRow.content).status).toBe('pending');
    expect(JSON.parse(syncRow.content).answers).toBeNull();
    expect(syncRow.agent_meta).toBeNull();

    expect(JSON.parse(readRow('s1', 'answered-async')!.content).status).toBe('answered');
    expect(JSON.parse(readRow('s1', 'rewound-async')!.content).status).toBe('pending');
    expect(readRow('s1', 'bad-json')!.content).toBe('{not-json');
    expect(JSON.parse(readRow('s1', 'not-ask')!.content).status).toBe('pending');

    const cards = await findInterruptedAwaitingAnswerCards(
      [{ sessionId: 's-sync', startedAt: 1000 }],
      h.client as never,
    );
    expect(cards.get('s-sync')).toBe('sync-blocking');

    expect(() => reconcileStaleAsyncAskUserRowsAtStartup({
      prepare: () => { throw Object.assign(new Error('boom'), { code: 'SQLITE_BUSY' }); },
    } as never)).not.toThrow();
  });
});
