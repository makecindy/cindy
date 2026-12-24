import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';

import * as schema from '../../../desktop/src/main/localDb/schema.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { createInteractionBroker } from './interactions.mjs';
import { createInputQueue } from './input-queue.mjs';
import { createTurnExecutor } from './turn-executor.mjs';

function createDelayedClient(
  sqlite: Database.Database,
  db: ReturnType<typeof drizzle<typeof schema>>,
  updateDelayMs: number,
) {
  const base = createDbClientForHandle({ db: sqlite, drizzle: db });
  const wrapDrizzle = (target: any): any => new Proxy(target, {
    get(obj, prop, receiver) {
      if (prop === 'update') {
        return (...args: unknown[]) => {
          const builder = obj.update(...args);
          const wrapBuilder = (b: any): any => new Proxy(b, {
            get(bo, bp, br) {
              if (bp === 'then') {
                return (onFulfilled?: any, onRejected?: any) =>
                  new Promise((resolve) => setTimeout(resolve, updateDelayMs))
                    .then(() => bo)
                    .then(onFulfilled, onRejected);
              }
              const val = Reflect.get(bo, bp, br);
              if (typeof val !== 'function') return val;
              return (...bArgs: unknown[]) => {
                const next = val.apply(bo, bArgs);
                return next && typeof next === 'object' ? wrapBuilder(next) : next;
              };
            },
          });
          return wrapBuilder(builder);
        };
      }
      const value = Reflect.get(obj, prop, receiver);
      return typeof value === 'function' ? value.bind(obj) : value;
    },
  });
  return { ...base, drizzle: wrapDrizzle(base.drizzle) };
}

function setupDb(t: import('node:test').TestContext, sessionIds: string[], updateDelayMs = 40) {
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
  for (const sid of sessionIds) {
    sqlite.prepare("INSERT INTO sessions (id, status) VALUES (?, 'active')").run(sid);
  }
  const db = drizzle(sqlite, { schema });
  const client = createDelayedClient(sqlite, db, updateDelayMs);
  setCurrentDbClient(client, 'test-owner');
  t.after(() => {
    clearCurrentDbClient(client);
    sqlite.close();
  });
  return { sqlite, client };
}

function readAskRow(sqlite: Database.Database, sessionId: string, clientId: string) {
  return sqlite.prepare(
    'SELECT content, agent_meta FROM messages WHERE session_id = ? AND client_id = ?',
  ).get(sessionId, clientId) as { content: string; agent_meta: string | null } | undefined;
}

function createFakeSession(id: string) {
  const listeners = new Set<(event: unknown) => void>();
  let interactionListener: ((req: unknown) => Promise<unknown>) | null = null;
  let closed = false;
  return {
    id,
    agentKind: 'claude-code',
    instanceId: `inst-${id}`,
    model: 'test-model',
    workDir: '/tmp',
    getStatus: () => (closed ? 'closed' : 'active'),
    hasStartedClosing: () => closed,
    isTurnRunning: () => false,
    onEvent(fn: (event: unknown) => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    onStatusChange: () => () => {},
    setInteractionListener(fn: ((req: unknown) => Promise<unknown>) | null) {
      interactionListener = fn;
    },
    triggerInteraction(req: unknown) {
      if (!interactionListener) throw new Error('no interaction listener');
      return interactionListener(req);
    },
    async close() {
      closed = true;
    },
    async closeIfIdle() {
      closed = true;
      return true;
    },
  };
}

async function createDelayedPersistMessage(sqlite: Database.Database, delayMs: number) {
  return async (sessionId: string, body: {
    clientId: string;
    role: string;
    content: unknown;
    toolUseId?: string;
    agentMeta?: unknown;
    agentKind?: string | null;
    createdAt?: number;
  }) => {
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    const id = body.clientId;
    sqlite.prepare(
      'INSERT OR IGNORE INTO messages (id, client_id, session_id, role, content, tool_use_id, agent_meta, agent_kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      id,
      body.clientId,
      sessionId,
      body.role,
      JSON.stringify(body.content),
      body.toolUseId ?? null,
      body.agentMeta ? JSON.stringify(body.agentMeta) : null,
      body.agentKind ?? null,
      body.createdAt ?? Date.now(),
    );
    return {
      id,
      clientId: body.clientId,
      sessionId,
      role: body.role,
      content: body.content,
      createdAt: body.createdAt ?? Date.now(),
    };
  };
}

test('closeRuntime drains pending async ask_user cancellation into SQLite before returning', async (t) => {
  const sessionId = 's-close-runtime';
  const { sqlite } = setupDb(t, [sessionId]);
  const session = createFakeSession(sessionId);
  const maker = createFakeMaker();
  maker.sessions.set(sessionId, session);
  const hub = { publish() {} };
  const interactions = createInteractionBroker({ hub });
  const persistMessage = await createDelayedPersistMessage(sqlite, 25);
  const executor = createTurnExecutor({
    getOwner: getCurrentDbClientSnapshot,
    isCurrent: () => true,
    assertCurrent() {},
    getMaker: () => maker,
    interactions,
    hub,
    persistMessage,
    readSession: async () => null,
    log: { info() {}, warn() {}, error() {}, debug() {} },
  });

  executor.startPorts.bindSession(sessionId, session);
  void session.triggerInteraction({
    kind: 'ask_user_question',
    requestId: 'async-close-runtime-1',
    delivery: 'async',
    questions: [{ question: 'Still open?' }],
  });
  await executor.drainHistory(sessionId);
  const persistId = interactions.pending(sessionId)[0]!.request.persistId as string;
  assert.equal(JSON.parse(readAskRow(sqlite, sessionId, persistId)!.content).status, 'pending');

  await executor.closeRuntime(sessionId);
  const afterClose = readAskRow(sqlite, sessionId, persistId)!;
  assert.equal(JSON.parse(afterClose.content).status, 'cancelled');
  assert.deepEqual(JSON.parse(afterClose.content).answers, {});
});

test('inputQueue.dispose drains pending async ask_user cancellation for histories not in states', async (t) => {
  const sessionId = 's-dispose-orphan-history';
  const { sqlite } = setupDb(t, [sessionId]);
  const hub = { publish() {} };
  const interactions = createInteractionBroker({ hub });
  const persistMessage = await createDelayedPersistMessage(sqlite, 25);
  const maker = createFakeMaker();
  const session = createFakeSession(sessionId);
  maker.sessions.set(sessionId, session);

  const inputQueue = createInputQueue({
    isCurrent: () => true,
    assertCurrent() {},
    getMaker: () => maker,
    interactions,
    hub,
    persistMessage,
    readSession: async () => null,
    loadSnapshot: async () => null,
    saveSnapshot: async () => {},
    markSessionTurnStarted: async () => {},
    markSessionTurnEnded: async () => {},
    listInterruptedPending: async () => [],
    log: { info() {}, warn() {}, error() {}, debug() {} },
  });

  inputQueue.startPorts().bindSession(sessionId, session);
  void session.triggerInteraction({
    kind: 'ask_user_question',
    requestId: 'async-dispose-1',
    delivery: 'async',
    questions: [{ question: 'Open at shutdown?' }],
  });
  await inputQueue.drainHistory(sessionId);
  const persistId = interactions.pending(sessionId)[0]!.request.persistId as string;
  assert.equal(JSON.parse(readAskRow(sqlite, sessionId, persistId)!.content).status, 'pending');

  interactions.dispose();
  await inputQueue.dispose();
  const afterDispose = readAskRow(sqlite, sessionId, persistId)!;
  assert.equal(JSON.parse(afterDispose.content).status, 'cancelled');
  assert.deepEqual(JSON.parse(afterDispose.content).answers, {});
});
