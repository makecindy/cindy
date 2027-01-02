import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeApi, fakeLocal } from '../../../companion-cloud/__tests__/fakes';
import { importCloudHistoryDetailed } from '../../../companion-cloud/materialize';
import { messages, sessions } from '../../schema';
import { tx as runInprocTx } from '../../worker/opHandlers/tx';

const h = vi.hoisted(() => ({
  db: null as ReturnType<typeof drizzle> | null,
  sqlite: null as Database.Database | null,
  client: null as any,
  broadcast: vi.fn(),
  clearBoundariesOnInsert: [] as number[],
  userOnInsert: false,
}));

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../../session-import/legacy', () => ({
  adoptLegacySessionBeforeOpen: vi.fn(async () => undefined),
}));
vi.mock('../../../embedders/chat-history-embedder', () => ({
  onMessageCreated: vi.fn(async () => undefined),
}));
vi.mock('../../../git-context/prRefsStore', () => ({
  recomputePrRefsForSession: vi.fn(async () => undefined),
  recordPrRefsForMessage: vi.fn(async () => undefined),
}));
vi.mock('../../../cindy-media/chatAttachments', () => ({
  commitMessageMediaRefs: vi.fn(async () => undefined),
  collectCindyMediaHashes: vi.fn(() => []),
}));
vi.mock('../../../cindy-media/ledger', () => ({
  removeRefs: vi.fn(async () => undefined),
  removeSessionAttachmentRefIfUnreferencedByLiveMessage: vi.fn(async () => undefined),
}));
vi.mock('../../../device-link/invoke-context', () => ({
  isDeviceLinkInvoke: vi.fn(() => false),
}));
vi.mock('../../../device-link/broadcast-tap', () => ({
  captureDataOwnerBroadcastScope: vi.fn(() => null),
  getSafeDataOwnerPushStamp: vi.fn(() => undefined),
  tapWindowBroadcast: h.broadcast,
}));
vi.mock('../../client/current', () => ({
  getDbClient: () => h.client,
}));

import { createMessage, purgeRewoundSchedulerPrompts, rewindPersistedUserMessageAfterClear } from '../messages';

function createDb(): Database.Database {
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      list_preview TEXT,
      list_preview_role TEXT,
      list_message_count INTEGER,
      cleared_at INTEGER,
      source TEXT NOT NULL DEFAULT 'desktop',
      last_activity_at INTEGER,
      last_turn_inbox_policy TEXT,
      status TEXT NOT NULL DEFAULT 'active'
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
  sqlite.prepare('INSERT INTO sessions (id, cleared_at, status) VALUES (?, NULL, ?)').run('s1', 'active');
  const db = drizzle(sqlite, { schema: { messages, sessions } });
  h.sqlite = sqlite;
  h.db = db;
  h.client = {
    drizzle: db,
    tx: vi.fn(async (name: string, args: unknown) => {
      if (name === 'message.insert') {
        const boundary = h.clearBoundariesOnInsert.shift();
        if (boundary !== undefined) sqlite.prepare('UPDATE sessions SET cleared_at = ? WHERE id = ?').run(boundary, 's1');
      }
      if (h.userOnInsert && name === 'message.insert') {
        sqlite.prepare("INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES ('user-row', 'user-first', 's1', 'user', 'hello', 100)").run();
        h.userOnInsert = false;
      }
      return runInprocTx(sqlite, { name, args });
    }),
    exec: vi.fn(async (sql: string, params: unknown[] = []) => {
      return sqlite.prepare(sql).run(...params);
    }),
  };
  return sqlite;
}

afterEach(() => { h.sqlite?.close(); });

async function expectOriginPatch(lastUserMessageOrigin: string | null) {
  await vi.waitFor(() => expect(h.broadcast).toHaveBeenCalledWith('local-db:sessions:patched', {
    sessionId: 's1', patch: { lastUserMessageOrigin },
  }));
}

describe('message persistence clear boundary', () => {
  let sqlite: Database.Database;

  beforeEach(() => {
    vi.clearAllMocks();
    h.clearBoundariesOnInsert = [];
    h.userOnInsert = false;
    sqlite = createDb();
  });

  it('keeps the manual delivery origin when direct Orca input arrives before a scheduler task settles', async () => {
    sqlite.prepare("UPDATE sessions SET source = 'scheduler', last_activity_at = 2000 WHERE id = 's1'").run();
    sqlite.prepare(
      "INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at) VALUES ('m', 'm', 's1', 'user', 'continue', ?, 1000)",
    ).run(JSON.stringify({ origin: { kind: 'desktop' } }));
    await createMessage('s1', {
      clientId: 'report', role: 'user', content: 'report',
      agentMeta: { origin: { kind: 'orca', senderLabel: 'worker', displayText: 'report' } },
    });
    await expectOriginPatch('desktop');
  });

  it('publishes the persisted origin for direct Orca delivery and restores the manual origin on rewind', async () => {
    await createMessage('s1', { clientId: 'manual', role: 'user', content: 'continue' });
    await createMessage('s1', {
      clientId: 'report', role: 'user', content: 'report',
      agentMeta: { origin: { kind: 'orca', senderLabel: 'worker', displayText: 'report' } },
    });
    await expectOriginPatch('orca');
    h.broadcast.mockClear();
    await rewindPersistedUserMessageAfterClear('s1', 'report');
    await expectOriginPatch('');
  });

  it('uses an atomic clear-token guard for optimistic inserts', async () => {
    await expect(
      createMessage(
        's1',
        { clientId: 'client-ok', role: 'user', content: 'hello' },
        { expectedClearBoundaryMs: null },
      ),
    ).resolves.toMatchObject({ clientId: 'client-ok', content: 'hello' });

    h.clearBoundariesOnInsert = [200];
    await expect(
      createMessage(
        's1',
        { clientId: 'client-raced', role: 'user', content: 'stale' },
        { expectedClearBoundaryMs: null },
      ),
    ).rejects.toMatchObject({ code: 'REMOTE_OPTIMISTIC_INPUT_CLEARED' });

    expect(
      sqlite
        .prepare('SELECT 1 FROM messages WHERE session_id = ? AND client_id = ?')
        .get('s1', 'client-raced'),
    ).toBeUndefined();
  });

  it.each([
    { clears: [200], timestamps: [201, 202], kept: [201, 202] },
    { clears: [200, 201], timestamps: [199, 201, 202, 203], kept: [202, 203] },
    { clears: [200, 201], timestamps: [202, 203], kept: [202, 203] },
  ])('imports all post-clear history in the same pass with commit boundaries $clears and messages $timestamps', async ({ clears, timestamps, kept }) => {
    h.clearBoundariesOnInsert = [...clears];
    const room = timestamps.map((createdAt, index) => ({
      id: `m${createdAt}`, seq: String(index + 1), authorId: 'human', origin: 'chat',
      deleted: false, threadRootId: null, createdAt: new Date(createdAt).toISOString(),
      content: [{ type: 'text', text: `Message ${createdAt}` }],
    })).reverse();
    const { api } = fakeApi(() => room);
    const readBoundary = sqlite.prepare<[string], number | null>('SELECT cleared_at FROM sessions WHERE id = ?').pluck();
    const readRows = sqlite.prepare<[string, number], { clientId: string; createdAt: number; role: string }>(
      'SELECT client_id AS clientId, created_at AS createdAt, role FROM messages WHERE session_id = ? AND created_at >= ? ORDER BY created_at',
    );
    const { host } = fakeLocal({
      sessionClearedAt: async sessionId => readBoundary.get(sessionId) ?? null,
      localMessageTimes: async (sessionId, from) => readRows.all(sessionId, from),
      insertHistory: async (sessionId, { clientId, role, text, createdAt, expectedClearBoundaryMs }, fence) => {
        await createMessage(sessionId, { clientId, role, content: text, createdAt }, {
          expectedClearBoundaryMs, assertCommit: fence.assertCurrent,
        });
      },
    });
    const run = () => importCloudHistoryDetailed({
      api, host, sessionId: 's1', botActorId: 'actor', roomId: 'room', mode: 'full',
    });

    await expect(run()).resolves.toEqual({ inserted: kept.length, hasMoreOlder: false, maxInsertedCreatedAt: kept.at(-1) });
    expect(readBoundary.get('s1')).toBe(clears.at(-1));
    const expected = kept.map(createdAt => ({ clientId: `cloud-history:m${createdAt}`, createdAt, role: 'user' }));
    expect(readRows.all('s1', 0)).toEqual(expected);
    await expect(run()).resolves.toEqual({ inserted: 0, hasMoreOlder: false, maxInsertedCreatedAt: null });
    expect(readRows.all('s1', 0)).toEqual(expected);
  });

  it('omits an opening when a user message wins the insert race, without broadcasting it', async () => {
    h.userOnInsert = true;
    await expect(createMessage('s1', {
      clientId: 'opening', role: 'assistant', content: 'Welcome',
    }, { requireNoUserMessage: true })).rejects.toMatchObject({ code: 'MESSAGE_USER_ALREADY_SPOKE' });
    expect(sqlite.prepare('SELECT client_id FROM messages').all()).toEqual([{ client_id: 'user-first' }]);
    expect(h.broadcast).not.toHaveBeenCalled();

    sqlite.prepare('DELETE FROM messages').run();
    const body = { clientId: 'opening', role: 'assistant' as const, content: 'Welcome' };
    const first = await createMessage('s1', body, { requireNoUserMessage: true });
    expect(await createMessage('s1', body, { requireNoUserMessage: true })).toEqual(first);
    expect(sqlite.prepare('SELECT COUNT(*) AS count FROM messages').get()).toEqual({ count: 1 });

    sqlite.prepare('DELETE FROM messages').run();
    sqlite.prepare(
      `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
       VALUES ('syn-1', 'legacy-1', 's1', 'user', ?, 10),
              ('syn-2', 'legacy-2', 's1', 'user', ?, 11)`,
    ).run(
      JSON.stringify({ text: '[UI_ACTION_TRIGGER]The user has just invited you.' }),
      '[UI_ACTION_TRIGGER]raw trigger',
    );
    await expect(createMessage('s1', {
      clientId: 'opening-after-legacy', role: 'assistant', content: 'Welcome',
    }, { requireNoUserMessage: true })).resolves.toMatchObject({ clientId: 'opening-after-legacy', content: 'Welcome' });

    sqlite.prepare(
      `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
       VALUES ('img-1', 'user-img', 's1', 'user', ?, 12)`,
    ).run(JSON.stringify({ text: '[UI_ACTION_TRIGGER]attached', images: [{ id: 'i1' }] }));
    await expect(createMessage('s1', {
      clientId: 'opening-blocked', role: 'assistant', content: 'Welcome',
    }, { requireNoUserMessage: true })).rejects.toMatchObject({ code: 'MESSAGE_USER_ALREADY_SPOKE' });
  });

  it('rewinds a row that lost the clear race and is idempotent', async () => {
    sqlite
      .prepare(
        `INSERT INTO messages
          (id, client_id, session_id, role, content, created_at, rewind_at)
         VALUES (?, ?, ?, 'user', ?, ?, NULL)`,
      )
      .run('row-1', 'client-1', 's1', 'attachment', 100);

    await rewindPersistedUserMessageAfterClear('s1', 'client-1');

    const row = sqlite
      .prepare('SELECT rewind_at AS rewindAt FROM messages WHERE session_id = ? AND client_id = ?')
      .get('s1', 'client-1') as { rewindAt: number | null };
    expect(row.rewindAt).toEqual(expect.any(Number));
    expect(h.broadcast).toHaveBeenCalledWith('local-db:messages:deleted', {
      sessionId: 's1',
      clientId: 'client-1',
      clientIds: ['client-1'],
    });
    await expectOriginPatch(null);
    h.broadcast.mockClear();
    await rewindPersistedUserMessageAfterClear('s1', 'client-1');
    expect(h.broadcast).not.toHaveBeenCalled();
  });

  it('discards an undispatched scheduled row instead of keeping a tombstone', async () => {
    sqlite.exec("CREATE TABLE embedding_jobs (source TEXT NOT NULL, source_id TEXT NOT NULL); CREATE TABLE chat_messages_vec_v1 (embedding BLOB); CREATE TRIGGER trg_chat_rewind_clean_vec AFTER UPDATE OF rewind_at ON messages WHEN NEW.rewind_at IS NOT NULL AND OLD.rewind_at IS NULL BEGIN DELETE FROM chat_messages_vec_v1 WHERE rowid IN (SELECT rowid FROM embedding_jobs WHERE source = 'chat' AND source_id = NEW.id); DELETE FROM embedding_jobs WHERE source = 'chat' AND source_id = NEW.id; END;");
    const insert = sqlite.prepare("INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES (?, ?, ?, 'user', ?, ?, NULL)");
    insert.run('row-owner', 'owner-1', 's1', 'owner message', 100);
    insert.run('row-scheduled', 'scheduled-1', 's1', 'check tasks', 200);
    const setOrigin = sqlite.prepare('UPDATE messages SET agent_meta = ? WHERE client_id = ?');
    setOrigin.run(JSON.stringify({ origin: { kind: 'desktop' } }), 'owner-1');
    setOrigin.run(JSON.stringify({ origin: { kind: 'scheduler' } }), 'scheduled-1');
    sqlite.prepare("INSERT INTO embedding_jobs (source, source_id) VALUES ('chat', ?)").run('row-owner');
    sqlite.prepare("INSERT INTO embedding_jobs (source, source_id) VALUES ('chat', ?)").run('row-scheduled');
    sqlite.prepare("INSERT INTO chat_messages_vec_v1 (rowid, embedding) VALUES (?, X'00')").run(1);
    sqlite.prepare("INSERT INTO chat_messages_vec_v1 (rowid, embedding) VALUES (?, X'00')").run(2);
    sqlite.prepare('UPDATE sessions SET list_preview = ?, list_preview_role = ?, list_message_count = ? WHERE id = ?').run('check tasks', 'user', 2, 's1');
    await rewindPersistedUserMessageAfterClear('s1', 'scheduled-1', { discard: true });
    await expectOriginPatch('desktop');
    expect(sqlite.prepare('SELECT client_id AS clientId FROM messages').all()).toEqual([{ clientId: 'owner-1' }]);
    expect(sqlite.prepare('SELECT source_id AS sourceId FROM embedding_jobs').all()).toEqual([{ sourceId: 'row-owner' }]);
    expect(sqlite.prepare('SELECT rowid FROM chat_messages_vec_v1').all()).toEqual([{ rowid: 1 }]);
    expect(sqlite.prepare('SELECT list_preview AS preview, list_message_count AS count FROM sessions WHERE id = ?').get('s1')).toEqual({ preview: null, count: null });
    expect(h.broadcast).toHaveBeenCalledWith('local-db:messages:deleted', {
      sessionId: 's1', clientId: 'scheduled-1', clientIds: ['scheduled-1'],
    });
  });

  it('purges only undelivered hidden scheduler prompts and keeps manually rewound history', async () => {
    const insert = sqlite.prepare("INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at, rewind_at) VALUES (?, ?, 's1', ?, ?, ?, ?, ?)");
    const schedulerMeta = "{\"origin\": {\"kind\": \"scheduler\"}}";
    insert.run('visible-scheduler', 'sched-live', 'user', 'live', schedulerMeta, 1, null);
    insert.run('hidden-scheduler', 'sched-hidden', 'user', 'hidden', schedulerMeta, 2, 50);
    insert.run('hidden-user', 'user-hidden', 'user', 'hello', null, 3, 60);
    insert.run('manual-prompt', 'sched-manual', 'user', 'manual', schedulerMeta, 4, 70);
    insert.run('manual-reply', 'reply-manual', 'assistant', 'done', null, 5, 70);
    insert.run('dispatched-prompt', 'sched-dispatched', 'user', 'dispatched', "{\"origin\": {\"kind\": \"scheduler\"}, \"executionModel\": {\"model\": \"m\"}}", 6, 80);
    sqlite.prepare('UPDATE sessions SET list_preview = ?, list_message_count = ? WHERE id = ?').run('hidden', 6, 's1');
    await expect(purgeRewoundSchedulerPrompts(100)).resolves.toEqual({ deleted: 1, sessionIds: ['s1'], cursor: null });
    expect(sqlite.prepare('SELECT id FROM messages ORDER BY created_at').all()).toEqual([
      { id: 'visible-scheduler' },
      { id: 'hidden-user' },
      { id: 'manual-prompt' },
      { id: 'manual-reply' },
      { id: 'dispatched-prompt' },
    ]);
    expect(sqlite.prepare('SELECT list_preview AS preview, list_message_count AS count FROM sessions WHERE id = ?').get('s1')).toEqual({ preview: null, count: null });
    await expect(purgeRewoundSchedulerPrompts(100)).resolves.toEqual({ deleted: 0, sessionIds: [], cursor: null });
  });

  it('bounds each purge to a window of the rewind index and hands back a cursor', async () => {
    const insert = sqlite.prepare("INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at, rewind_at) VALUES (?, ?, 's1', 'user', 'x', ?, ?, ?)");
    const schedulerMeta = "{\"origin\": {\"kind\": \"scheduler\"}}";
    const total = 620;
    for (let i = 0; i < total; i += 1) {
      const meta = i === 510 || i === 600 ? schedulerMeta : null;
      insert.run(`t-${i}`, `c-${i}`, meta, i, 1_000 + i);
    }
    const first = await purgeRewoundSchedulerPrompts(100);
    expect(first).toEqual({ deleted: 0, sessionIds: [], cursor: 1_499 });
    const second = await purgeRewoundSchedulerPrompts(100, first.cursor!);
    expect(second).toEqual({ deleted: 2, sessionIds: ['s1'], cursor: null });
    expect(sqlite.prepare('SELECT COUNT(*) AS n FROM messages').get()).toEqual({ n: total - 2 });
    for (let i = 0; i < 3; i += 1) insert.run(`s-${i}`, `sc-${i}`, schedulerMeta, 2_000 + i, 3_000 + i);
    await expect(purgeRewoundSchedulerPrompts(2, 2_000)).resolves.toEqual({ deleted: 2, sessionIds: ['s1'], cursor: 2_000 });
    await expect(purgeRewoundSchedulerPrompts(2, 2_000)).resolves.toEqual({ deleted: 1, sessionIds: ['s1'], cursor: null });
  });
  it('reconciles session attachment refs for a rewound user row', async () => {
    const { collectCindyMediaHashes } = await import('../../../cindy-media/chatAttachments');
    const { removeSessionAttachmentRefIfUnreferencedByLiveMessage } = await import(
      '../../../cindy-media/ledger',
    );
    const hash = 'a'.repeat(64);
    vi.mocked(collectCindyMediaHashes).mockReturnValue([hash]);
    sqlite
      .prepare(
        `INSERT INTO messages
          (id, client_id, session_id, role, content, created_at, rewind_at)
         VALUES (?, ?, ?, 'user', ?, ?, NULL)`,
      )
      .run('row-media', 'client-media', 's1', `cindy-media://blobs/${hash}.png`, 100);

    await rewindPersistedUserMessageAfterClear('s1', 'client-media');

    expect(removeSessionAttachmentRefIfUnreferencedByLiveMessage).toHaveBeenCalledWith({
      sessionId: 's1',
      hash,
    });
  });
});
