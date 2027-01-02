import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getDbClient: vi.fn(),
  epoch: 1,
}));

vi.mock('../client/current', () => ({
  getDbClient: mocks.getDbClient,
  getCurrentDbClientSnapshot: () => ({ client: mocks.getDbClient(), userId: "test", clientEpoch: mocks.epoch }),
}));

import {
  AgentInputQueueSnapshotTooLargeError,
  awaitAgentInputQueueSnapshotPersistence,
  getPersistedInputClientIds,
  loadAgentInputQueueSnapshotCounts,
  loadAgentInputQueueSnapshot,
  loadAgentInputQueueSnapshotState,
  listQueuedOrcaReportSessionIds,
  listResumableQueuedSessionIds,
  hasPendingStartupQueueError,
  saveAgentInputQueueSnapshot,
  saveCancelledInputDelivery,
  hasInputDeliveryCancellation,
  readInputDeliveryReceipts,
  readExpiredSessionInput,
} from '../agentInputQueueSnapshots.js';
import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { localTaskActionAuthDigest, type PersistedLocalTaskActionAuth } from '../../maker-ipc/taskActionAuthorization.js';

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function queued(text = 'queued', clientId = `client-${text}`): AgentInputQueuedMessage {
  return {
    clientId,
    text,
    persistedContent: text,
    model: 'test-model',
    effort: 'medium',
    permissionMode: 'default',
    workingDir: '/tmp/cindy-test',
    chatMessage: { clientId, role: 'user' as const, content: text },
    createOpts: {
      agentKind: 'pi' as const,
      model: 'test-model',
      effort: 'medium',
      permissionMode: 'default',
      workingDir: '/tmp/cindy-test',
    },
  };
}

const dropListCount = () => ({ set: () => ({ where: async () => undefined }) });

function installDb(
  opts: {
    write?: () => void | Promise<void>;
  } = {},
) {
  const onConflictDoUpdate = vi.fn(() => opts.write?.());
  const values = vi.fn(() => ({ onConflictDoUpdate }));
  const insert = vi.fn(() => ({ values }));
  const where = vi.fn(() => Promise.resolve());
  const del = vi.fn(() => ({ where }));
  const db = { insert, delete: del, update: dropListCount };
  mocks.getDbClient.mockReturnValue({ drizzle: db });
  return { db, insert, onConflictDoUpdate };
}

describe('agent input queue snapshot durability boundary', () => {
  it('checks the captured writer at SQL execution before replacing or removing a saved queue', async () => {
    const sqlite = new Database(':memory:');
    sqlite.exec('CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER)');
    const sid = 'writer-bound-snapshot';
    let current = true;
    const client = {
      drizzle: drizzle(sqlite),
      exec(sql: string, values: unknown[], guard: () => void) {
        current = false;
        guard();
        return sqlite.prepare(sql).run(...values);
      },
    };
    mocks.getDbClient.mockReturnValue(client);
    try {
      await saveAgentInputQueueSnapshot(sid, [queued('original')]);
      const payload = () => sqlite.prepare('SELECT payload FROM agent_input_queue_snapshots WHERE session_id = ?').pluck().get(sid);
      const original = payload();
      for (const rows of [[queued('edited')], []]) {
        current = true;
        await expect(saveAgentInputQueueSnapshot(sid, rows, false, false, () => {
          if (!current) throw new Error('writer changed');
        })).rejects.toThrow('writer changed');
        expect(payload()).toBe(original);
      }
      await expect(awaitAgentInputQueueSnapshotPersistence(sid)).resolves.toBeUndefined();
      const first = saveAgentInputQueueSnapshot(sid, [queued('aborted-1')], false, false, () => {
        throw new Error('aborted 1');
      });
      const second = saveAgentInputQueueSnapshot(sid, [queued('aborted-2')], false, false, () => {
        throw new Error('aborted 2');
      });
      await expect(first).rejects.toThrow('aborted 1');
      await expect(second).rejects.toThrow('aborted 2');
      await expect(awaitAgentInputQueueSnapshotPersistence(sid)).resolves.toBeUndefined();
    } finally {
      sqlite.close();
    }
  });

  it('reads the sender expiry receipt after queue removal and restart', async () => {
    const sqlite = new Database(':memory:');
    sqlite.exec(`CREATE TABLE messages (id TEXT, session_id TEXT, client_id TEXT, role TEXT, content TEXT,
      tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT, rewind_at INTEGER, created_at INTEGER, UNIQUE(session_id, client_id));
      CREATE TABLE sessions (id TEXT PRIMARY KEY, list_message_count INTEGER);`);
    mocks.getDbClient.mockReturnValue({ drizzle: drizzle(sqlite) });
    try {
      await saveCancelledInputDelivery('receiver', 'A', { senderSessionId: 'sender', expiresAtMs: 1000 });
      mocks.epoch += 1;
      expect(await readExpiredSessionInput('receiver', 'A', 'sender')).toEqual({
        status: 'expired', source: 'sender', expires_at: '1970-01-01T00:00:01.000Z',
      });
      expect(await readExpiredSessionInput('receiver', 'A', 'other')).toBeNull();
    } finally { sqlite.close(); }
  });
  it.each(['snapshot', 'alias'] as const)('retains every coalesced report across a failed %s write', async failure => {
    const sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER);
      CREATE TABLE messages (id TEXT, session_id TEXT, client_id TEXT, role TEXT, content TEXT,
        tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT, rewind_at INTEGER, created_at INTEGER, UNIQUE(session_id, client_id));
      CREATE TABLE sessions (id TEXT PRIMARY KEY, cleared_at INTEGER, list_message_count INTEGER);
    `);
    const sid = `batch-failure-${failure}`;
    const db = { drizzle: drizzle(sqlite) };
    mocks.getDbClient.mockReturnValue(db);
    const a = queued('first', 'a'), b = queued('second', 'b');
    const batch = { ...a, text: 'first + second', persistedContent: 'first + second', mergedDeliveryClientIds: ['b'],
      orcaReportDelivery: { workerId: 'w-a', members: [
        { clientId: 'a', workerId: 'w-a', senderSessionId: 's-a' },
        { clientId: 'b', workerId: 'w-b', senderSessionId: 's-b' },
      ] } };
    try {
      await saveAgentInputQueueSnapshot(sid, [a, b]);
      sqlite.exec(failure === 'snapshot'
        ? `CREATE TRIGGER fail_write BEFORE UPDATE ON agent_input_queue_snapshots BEGIN SELECT RAISE(FAIL, 'snapshot unavailable'); END;`
        : `CREATE TRIGGER fail_write BEFORE INSERT ON messages BEGIN SELECT RAISE(FAIL, 'alias unavailable'); END;`);
      await expect(saveAgentInputQueueSnapshot(sid, [batch])).rejects.toThrow('unavailable');
      expect(sqlite.prepare('SELECT * FROM messages').all()).toEqual([]);
      mocks.epoch += 1;
      expect(await loadAgentInputQueueSnapshot(sid)).toEqual(failure === 'snapshot' ? [a, b] : [batch]);
      expect(await readInputDeliveryReceipts(sid, ['a', 'b'])).toEqual([
        { clientId: 'a', state: 'pending' }, { clientId: 'b', state: 'pending' },
      ]);
      sqlite.exec('DROP TRIGGER fail_write');
      const next = failure === 'alias' ? { ...batch, orcaReportDelivery: undefined } : batch;
      await saveAgentInputQueueSnapshot(sid, [next]);
      expect(await loadAgentInputQueueSnapshot(sid)).toEqual([JSON.parse(JSON.stringify(next))]);
      expect(await readInputDeliveryReceipts(sid, ['a', 'b'])).toEqual([
        { clientId: 'a', state: 'pending' }, { clientId: 'b', state: 'removed' },
      ]);
    } finally { sqlite.close(); }
  });

  it('persists an empty report Stop separately from queued messages and clears it on resume', async () => {
    const sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER);
      CREATE TABLE messages (session_id TEXT, client_id TEXT, role TEXT, rewind_at INTEGER, created_at INTEGER DEFAULT 1);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, cleared_at INTEGER, list_message_count INTEGER);
      INSERT INTO sessions (id, cleared_at) VALUES ('stopped-lead', NULL);
    `);
    mocks.getDbClient.mockReturnValue({ drizzle: drizzle(sqlite),
      query: async (text: string, args: unknown[]) => sqlite.prepare(text).all(...args) });
    const sid = 'stopped-lead';
    const report = { ...queued('report'), origin: { kind: 'orca' as const, senderLabel: 'reviewer' },
      orcaReportDelivery: { workerId: 'worker' } };
    try {
      await saveAgentInputQueueSnapshot(sid, [], true);
      expect(await loadAgentInputQueueSnapshotState(sid)).toEqual({ items: [], orcaReportsStopped: true });
      expect(await loadAgentInputQueueSnapshotCounts([sid])).toEqual({ [sid]: 0 });
      await saveAgentInputQueueSnapshot(sid, [report], true);
      expect(await loadAgentInputQueueSnapshotState(sid)).toEqual({ items: [report], orcaReportsStopped: true });
      expect(await loadAgentInputQueueSnapshot(sid)).toEqual([report]);
      expect(await loadAgentInputQueueSnapshotCounts([sid])).toEqual({ [sid]: 1 });
      expect(await listQueuedOrcaReportSessionIds()).toEqual([]);
      expect(await readInputDeliveryReceipts(sid, [report.clientId])).toEqual([{ clientId: report.clientId, state: 'pending' }]);
      await saveAgentInputQueueSnapshot(sid, [report]);
      expect(await loadAgentInputQueueSnapshotState(sid)).toEqual({ items: [report], orcaReportsStopped: false });
      expect(await listQueuedOrcaReportSessionIds()).toEqual([sid]);
      const withMarkerFields = { ...report, type: 'orca-report-stop', version: 1 };
      await saveAgentInputQueueSnapshot(sid, [withMarkerFields]);
      expect(await loadAgentInputQueueSnapshotState(sid)).toEqual({ items: [withMarkerFields], orcaReportsStopped: false });
      expect(await listQueuedOrcaReportSessionIds()).toEqual([sid]);
      await saveAgentInputQueueSnapshot(sid, []);
      expect(sqlite.prepare('SELECT * FROM agent_input_queue_snapshots').all()).toEqual([]);
    } finally { sqlite.close(); }
  });

  it('round-trips the accepted replay mark as a separate record and ignores an inline mark', async () => {
    const sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER);
      CREATE TABLE messages (session_id TEXT, client_id TEXT, role TEXT, rewind_at INTEGER, created_at INTEGER DEFAULT 1);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, cleared_at INTEGER, list_message_count INTEGER);
    `);
    mocks.getDbClient.mockReturnValue({ drizzle: drizzle(sqlite) });
    const sid = 'accepted-replay';
    const copy = queued('two', 'copy'), next = queued('three', 'next');
    const payload = () => JSON.parse((sqlite.prepare('SELECT payload FROM agent_input_queue_snapshots').get() as { payload: string }).payload);
    try {
      await saveAgentInputQueueSnapshot(sid, [{ ...copy, acceptedReplay: true }, next]);
      expect(payload()).toEqual([copy, { type: 'accepted-history-replay', clientId: 'copy' }, next]);
      expect((await loadAgentInputQueueSnapshotState(sid)).items).toEqual([{ ...copy, acceptedReplay: true }, next]);
      sqlite.prepare('UPDATE agent_input_queue_snapshots SET payload = ?')
        .run(JSON.stringify([{ ...copy, acceptedReplay: true }, next]));
      expect((await loadAgentInputQueueSnapshotState(sid)).items).toEqual([copy, next]);
    } finally { sqlite.close(); }
  });

  it('round-trips the codex account read retry mark as a separate record and ignores an inline mark', async () => {
    const sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER);
      CREATE TABLE messages (session_id TEXT, client_id TEXT, role TEXT, rewind_at INTEGER, created_at INTEGER DEFAULT 1);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, cleared_at INTEGER);
    `);
    mocks.getDbClient.mockReturnValue({ drizzle: drizzle(sqlite) });
    const sid = 'codex-account-read-retry';
    const guarded = queued('two', 'guarded'), next = queued('three', 'next'), retired = queued('four', 'retired');
    const payload = () => JSON.parse((sqlite.prepare('SELECT payload FROM agent_input_queue_snapshots').get() as { payload: string }).payload);
    try {
      await saveAgentInputQueueSnapshot(sid, [
        { ...guarded, codexAccountReadRetry: true },
        next,
        { ...retired, unsentGeneration: 'gen-1', codexAccountReadRetry: true },
      ], false, true);
      expect(payload()).toEqual([
        guarded,
        { type: 'codex-account-read-retry', clientId: 'guarded' },
        next,
        { type: 'unsent-input', generation: 'gen-1', item: retired },
        { type: 'codex-account-read-retry', clientId: 'retired' },
        { type: 'queue-user-paused', version: 1 },
      ]);
      expect(await loadAgentInputQueueSnapshotState(sid)).toEqual({
        items: [
          { ...guarded, codexAccountReadRetry: true },
          next,
          { ...retired, unsentGeneration: 'gen-1', codexAccountReadRetry: true },
        ],
        orcaReportsStopped: false,
        queuePausedByUser: true,
      });
      sqlite.prepare('UPDATE agent_input_queue_snapshots SET payload = ?')
        .run(JSON.stringify([{ ...guarded, codexAccountReadRetry: true }, next]));
      expect((await loadAgentInputQueueSnapshotState(sid)).items).toEqual([guarded, next]);
    } finally { sqlite.close(); }
  });

  it('discovers only eligible report snapshots for startup restoration', async () => {
    const sqlite = new Database(':memory:');
    sqlite.exec('CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER)');
    const insert = sqlite.prepare('INSERT INTO agent_input_queue_snapshots VALUES (?, ?, 1)');
    const report = { ...queued('report'), origin: { kind: 'orca', senderLabel: 'reviewer' },
      orcaReportDelivery: { workerId: 'worker' } };
    insert.run('pending', JSON.stringify([null, 'legacy', report]));
    insert.run('stopped', JSON.stringify([{ ...report, orcaReportDelivery: { workerId: 'worker', recoveryBlocked: true } }]));
    insert.run('ordinary', JSON.stringify([queued('ordinary')]));
    insert.run('corrupt', '{');
    mocks.getDbClient.mockReturnValue({ query: async (text: string, args: unknown[]) => sqlite.prepare(text).all(...args) });
    try { expect(await listQueuedOrcaReportSessionIds()).toEqual(['pending']); }
    finally { sqlite.close(); }
  });

  it('persists explicit user pause marker without affecting counts and filters startup discovery', async () => {
    const sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER);
      CREATE TABLE messages (session_id TEXT, client_id TEXT, role TEXT, content TEXT, agent_meta TEXT, rewind_at INTEGER, created_at INTEGER DEFAULT 1);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'active',
        archived_at INTEGER,
        cleared_at INTEGER,
        active_turn_started_at INTEGER,
        last_turn_ended_at INTEGER,
        list_message_count INTEGER
      );
      INSERT INTO sessions (id, status, active_turn_started_at, last_turn_ended_at) VALUES
        ('resumable-older', 'active', 100, 200),
        ('resumable-newer', 'active', NULL, NULL),
        ('user-paused', 'active', 100, 200),
        ('interrupted-turn', 'active', 300, 200),
        ('archived-task', 'archived', 100, 200),
        ('orca-stopped', 'active', 100, 200),
        ('scheduler-only', 'active', 100, 200),
        ('corrupt-task', 'active', 100, 200);
      UPDATE sessions SET archived_at = 250 WHERE id = 'archived-task';
    `);
    mocks.getDbClient.mockReturnValue({
      drizzle: drizzle(sqlite),
      query: async (text: string, args: unknown[]) => sqlite.prepare(text).all(...args),
    });
    const ordinary = queued('ordinary', 'queued-1');
    const schedulerItem = { ...queued('sched', 'sched-1'), origin: { kind: 'scheduler' as const, scheduleId: 's1', runId: 'r1' } };
    try {
      await saveAgentInputQueueSnapshot('user-paused', [ordinary], false, true);
      expect(await loadAgentInputQueueSnapshotState('user-paused')).toEqual({
        items: [ordinary],
        orcaReportsStopped: false,
        queuePausedByUser: true,
      });
      expect(await loadAgentInputQueueSnapshotCounts(['user-paused'])).toEqual({ 'user-paused': 1 });
      expect(await readInputDeliveryReceipts('user-paused', [ordinary.clientId])).toEqual([
        { clientId: ordinary.clientId, state: 'pending' },
      ]);

      const forged = { ...ordinary, type: 'queue-user-paused', version: 1 };
      await saveAgentInputQueueSnapshot('resumable-older', [forged]);
      expect(await loadAgentInputQueueSnapshotState('resumable-older')).toEqual({
        items: [forged],
        orcaReportsStopped: false,
      });
      sqlite.prepare('UPDATE agent_input_queue_snapshots SET updated_at = 1000 WHERE session_id = ?').run('resumable-older');

      await saveAgentInputQueueSnapshot('resumable-newer', [ordinary]);
      sqlite.prepare('UPDATE agent_input_queue_snapshots SET updated_at = 2000 WHERE session_id = ?').run('resumable-newer');
      await saveAgentInputQueueSnapshot('interrupted-turn', [ordinary]);
      await saveAgentInputQueueSnapshot('archived-task', [ordinary]);
      await saveAgentInputQueueSnapshot('orca-stopped', [ordinary], true, false);
      sqlite.prepare('INSERT INTO agent_input_queue_snapshots VALUES (?, ?, 1500)').run('scheduler-only', JSON.stringify([schedulerItem]));
      sqlite.prepare('INSERT INTO agent_input_queue_snapshots VALUES (?, ?, 1500)').run('corrupt-task', '{');

      expect(await listResumableQueuedSessionIds()).toEqual(['resumable-newer', 'resumable-older']);

      await saveAgentInputQueueSnapshot('user-paused', [ordinary], false, false);
      expect(await loadAgentInputQueueSnapshotState('user-paused')).toEqual({
        items: [ordinary],
        orcaReportsStopped: false,
      });
      expect(await listResumableQueuedSessionIds()).toContain('user-paused');
    } finally { sqlite.close(); }
  });

  it('keeps a finished but undismissed error ahead of startup queued input', async () => {
    const sqlite = new Database(':memory:');
    try {
      sqlite.exec(
        'CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY, payload TEXT, updated_at INTEGER);' +
        'CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, archived_at INTEGER, cleared_at INTEGER, active_turn_started_at INTEGER, last_turn_ended_at INTEGER, list_message_count INTEGER);' +
        'CREATE TABLE messages (session_id TEXT, role TEXT, content TEXT, agent_meta TEXT, created_at INTEGER, rewind_at INTEGER);' +
        "INSERT INTO sessions VALUES ('task', 'active', NULL, 0, 100, 200, NULL);" +
        "INSERT INTO messages (session_id, role, content, created_at, rewind_at) VALUES ('task', 'error', 'legacy error', 200, NULL);",
      );
      sqlite.prepare('INSERT INTO agent_input_queue_snapshots VALUES (?, ?, 210)')
        .run('task', JSON.stringify([queued('follow-up')]));
      mocks.getDbClient.mockReturnValue({ query: async (text: string, args: unknown[]) => sqlite.prepare(text).all(...args) });
      expect(await listResumableQueuedSessionIds()).toEqual([]);
      sqlite.prepare('UPDATE messages SET content = ?').run(JSON.stringify({ dismissed: true }));
      expect(await listResumableQueuedSessionIds()).toEqual(['task']);
      sqlite.prepare('UPDATE messages SET content = ?').run('{}');
      sqlite.exec("INSERT INTO messages (session_id, role, content, created_at, rewind_at) VALUES ('task', 'assistant', '', 200, NULL)");
      expect(await listResumableQueuedSessionIds()).toEqual(['task']);
      sqlite.exec("UPDATE messages SET rewind_at = 220 WHERE role = 'assistant'");
      expect(await hasPendingStartupQueueError('task')).toBe(true);
      expect(await listResumableQueuedSessionIds()).toEqual([]);
      sqlite.exec('UPDATE sessions SET cleared_at = 200');
      expect(await hasPendingStartupQueueError('task')).toBe(false);
      expect(await listResumableQueuedSessionIds()).toEqual(['task']);
    } finally { sqlite.close(); }
  });

  it.each([
    ['agent_switch', 'agent_switch', '{"toAgentKind":"codex"}', null],
    ['context_rebuild', 'context_rebuild', '{"reason":"manual"}', null],
    ['modelChange', 'assistant', '""', '{"modelChange":{"fromModel":"a","toModel":"b"}}'],
    ['contextRebuild', 'assistant', '', '{"contextRebuild":{"reason":"manual"}}'],
    ['sessionImport', 'assistant', '""', '{"sessionImport":{"source":"claude"}}'],
    ['taskMove', 'assistant', '""', '{"taskMove":{"from":"a","to":"b"}}'],
  ] as const)(
    'keeps startup queue blocked when an undismissed error is followed by a %s boundary card until a real reply lands',
    async (_label, boundaryRole, boundaryContent, boundaryMeta) => {
      const sqlite = new Database(':memory:');
      try {
        sqlite.exec(
          'CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY, payload TEXT, updated_at INTEGER);' +
          'CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, archived_at INTEGER, cleared_at INTEGER, active_turn_started_at INTEGER, last_turn_ended_at INTEGER);' +
          'CREATE TABLE messages (session_id TEXT, role TEXT, content TEXT, agent_meta TEXT, created_at INTEGER, rewind_at INTEGER);' +
          "INSERT INTO sessions VALUES ('task', 'active', NULL, NULL, 100, 200);",
        );
        sqlite.prepare('INSERT INTO agent_input_queue_snapshots VALUES (?, ?, 220)')
          .run('task', JSON.stringify([queued('follow-up')]));
        const insertMessage = sqlite.prepare(
          'INSERT INTO messages (session_id, role, content, agent_meta, created_at, rewind_at) VALUES (?, ?, ?, ?, ?, NULL)',
        );
        insertMessage.run('task', 'error', '{"message":"boom"}', null, 200);
        insertMessage.run('task', boundaryRole, boundaryContent, boundaryMeta, 201);
        mocks.getDbClient.mockReturnValue({
          query: async (text: string, args: unknown[]) => sqlite.prepare(text).all(...args),
        });

        expect(await hasPendingStartupQueueError('task')).toBe(true);
        expect(await listResumableQueuedSessionIds()).toEqual([]);

        insertMessage.run('task', 'assistant', '"recovered"', null, 202);
        expect(await hasPendingStartupQueueError('task')).toBe(false);
        expect(await listResumableQueuedSessionIds()).toEqual(['task']);
      } finally { sqlite.close(); }
    },
  );

  it('does not treat interactive assistant cards or non-empty meta replies as non-terminal boundaries for startup queue recovery', async () => {
    const sqlite = new Database(':memory:');
    try {
      sqlite.exec(
        'CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY, payload TEXT, updated_at INTEGER);' +
        'CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, archived_at INTEGER, cleared_at INTEGER, active_turn_started_at INTEGER, last_turn_ended_at INTEGER);' +
        'CREATE TABLE messages (session_id TEXT, role TEXT, content TEXT, agent_meta TEXT, created_at INTEGER, rewind_at INTEGER);' +
        "INSERT INTO sessions VALUES ('interactive', 'active', NULL, NULL, 100, 200), ('text-with-meta', 'active', NULL, NULL, 100, 200);",
      );
      const insertSnapshot = sqlite.prepare('INSERT INTO agent_input_queue_snapshots VALUES (?, ?, ?)');
      insertSnapshot.run('interactive', JSON.stringify([queued('a')]), 220);
      insertSnapshot.run('text-with-meta', JSON.stringify([queued('b')]), 210);
      const insertMessage = sqlite.prepare(
        'INSERT INTO messages (session_id, role, content, agent_meta, created_at, rewind_at) VALUES (?, ?, ?, ?, ?, NULL)',
      );
      insertMessage.run('interactive', 'error', '{"message":"boom"}', null, 200);
      insertMessage.run('interactive', 'assistant', '""', '{"botAuthorization":{"requestId":"r1"}}', 201);
      insertMessage.run('text-with-meta', 'error', '{"message":"boom"}', null, 200);
      insertMessage.run('text-with-meta', 'assistant', '"real answer"', '{"modelChange":{"fromModel":"a","toModel":"b"}}', 201);
      mocks.getDbClient.mockReturnValue({
        query: async (text: string, args: unknown[]) => sqlite.prepare(text).all(...args),
      });

      expect(await hasPendingStartupQueueError('interactive')).toBe(false);
      expect(await hasPendingStartupQueueError('text-with-meta')).toBe(false);
      expect(await listResumableQueuedSessionIds()).toEqual(['interactive', 'text-with-meta']);
    } finally { sqlite.close(); }
  });

  it('restores both ACP worker replies and phone inputs from a restart snapshot', async () => {
    const sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, archived_at INTEGER, cleared_at INTEGER, active_turn_started_at INTEGER, last_turn_ended_at INTEGER);
      CREATE TABLE messages (session_id TEXT, client_id TEXT, role TEXT, content TEXT, agent_meta TEXT, rewind_at INTEGER, created_at INTEGER DEFAULT 1);
      INSERT INTO sessions VALUES ('shared-acp-restart', 'active', NULL, NULL, NULL, 0);
    `);
    const sid = 'shared-acp-restart';
    const workerReply = {
      ...queued('worker reply', 'orca-worker-reply'),
      createOpts: { ...queued().createOpts, agentKind: 'acp' as const },
    };
    const phoneInput = {
      ...queued('phone input', 'iphone-input'),
      createOpts: { ...queued().createOpts, agentKind: 'acp' as const },
    };
    sqlite.prepare('INSERT INTO agent_input_queue_snapshots VALUES (?, ?, ?)')
      .run(sid, JSON.stringify([workerReply, phoneInput]), 1);
    mocks.getDbClient.mockReturnValue({
      drizzle: drizzle(sqlite),
      query: async (text: string, args: unknown[]) => sqlite.prepare(text).all(...args),
    });
    try {
      expect(await loadAgentInputQueueSnapshot(sid)).toEqual([workerReply, phoneInput]);
      expect(await readInputDeliveryReceipts(sid, [workerReply.clientId, phoneInput.clientId])).toEqual([
        { clientId: workerReply.clientId, state: 'pending' },
        { clientId: phoneInput.clientId, state: 'pending' },
      ]);
      expect(await listResumableQueuedSessionIds()).toEqual([sid]);
      expect(await loadAgentInputQueueSnapshotCounts([sid])).toEqual({ [sid]: 2 });

      const restored = await loadAgentInputQueueSnapshot(sid);
      expect(restored.map(item => item.clientId)).toEqual([workerReply.clientId, phoneInput.clientId]);
      for (const item of restored) {
        sqlite.prepare('INSERT INTO messages (session_id, client_id, role, content) VALUES (?, ?, ?, ?)')
          .run(sid, item.clientId, 'user', item.text);
      }
      expect(await readInputDeliveryReceipts(sid, [workerReply.clientId, phoneInput.clientId])).toEqual([
        { clientId: workerReply.clientId, state: 'accepted' },
        { clientId: phoneInput.clientId, state: 'accepted' },
      ]);
      expect(sqlite.prepare(
        'SELECT client_id, COUNT(*) AS count FROM messages WHERE session_id = ? GROUP BY client_id ORDER BY client_id',
      ).all(sid)).toEqual([
        { client_id: 'iphone-input', count: 1 },
        { client_id: 'orca-worker-reply', count: 1 },
      ]);
      expect(await getPersistedInputClientIds(sid, [workerReply.clientId, phoneInput.clientId]))
        .toEqual(new Set([workerReply.clientId, phoneInput.clientId]));
      expect(await loadAgentInputQueueSnapshotCounts([sid])).toEqual({ [sid]: 0 });
      expect(await readInputDeliveryReceipts(sid, ['unknown-acp-client'])).toEqual([
        { clientId: 'unknown-acp-client', state: 'unknown' },
      ]);
      expect(await hasPendingStartupQueueError(sid)).toBe(false);
    } finally { sqlite.close(); }
  });

  it.each([false, true])('matches restoration when a persisted array contains malformed rows (all malformed: %s)', async (allMalformed) => {
    const sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER);
      CREATE TABLE messages (session_id TEXT, client_id TEXT, role TEXT, rewind_at INTEGER, created_at INTEGER DEFAULT 1);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, cleared_at INTEGER, list_message_count INTEGER);
    `);
    const sid = `receipt-malformed-${allMalformed}`;
    const good = allMalformed ? [] : [queued('pending', 'valid'), queued('accepted', 'history')];
    const payload = JSON.stringify([...good, null, 'legacy row', { clientId: 'bad' }, { clientId: 'removed' }]);
    sqlite.prepare('INSERT INTO agent_input_queue_snapshots VALUES (?, ?, ?)').run(sid, payload, 1);
    sqlite.prepare('INSERT INTO messages (session_id, client_id, role, rewind_at) VALUES (?, ?, ?, ?)').run(sid, 'history', 'user', null);
    sqlite.prepare('INSERT INTO messages (session_id, client_id, role, rewind_at) VALUES (?, ?, ?, ?)').run(sid, 'removed', 'message_tombstone', 1);
    mocks.getDbClient.mockReturnValue({ drizzle: drizzle(sqlite) });
    try {
      expect((await loadAgentInputQueueSnapshot(sid)).map((item) => item.clientId)).toEqual(good.map((item) => item.clientId));
      const expected = [
        { clientId: 'valid', state: allMalformed ? 'unknown' : 'pending' },
        { clientId: 'bad', state: 'unknown' },
        { clientId: 'history', state: 'accepted' },
        { clientId: 'removed', state: 'removed' },
      ];
      await expect(readInputDeliveryReceipts(sid, expected.map((item) => item.clientId))).resolves.toEqual(expected);
      await expect(readInputDeliveryReceipts(sid, ['bad'])).resolves.toEqual([{ clientId: 'bad', state: 'unknown' }]);
      expect(sqlite.prepare('SELECT payload FROM agent_input_queue_snapshots').get()).toEqual({ payload });
    } finally { sqlite.close(); }
  });
  it('reports a queued ACP item as pending and preserves it when restoring', async () => {
    const sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER);
      CREATE TABLE messages (session_id TEXT, client_id TEXT, role TEXT, rewind_at INTEGER, created_at INTEGER DEFAULT 1);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, cleared_at INTEGER, list_message_count INTEGER);
    `);
    const sid = 'acp-receipt';
    const acp = { ...queued('shared acp', 'acp-client'), createOpts: { ...queued().createOpts, agentKind: 'acp' as const } };
    sqlite.prepare('INSERT INTO agent_input_queue_snapshots VALUES (?, ?, ?)').run(sid, JSON.stringify([acp]), 1);
    mocks.getDbClient.mockReturnValue({ drizzle: drizzle(sqlite) });
    try {
      await expect(readInputDeliveryReceipts(sid, ['acp-client', 'other'])).resolves.toEqual([
        { clientId: 'acp-client', state: 'pending' },
        { clientId: 'other', state: 'unknown' },
      ]);
      await expect(loadAgentInputQueueSnapshot(sid)).resolves.toEqual([acp]);
      await awaitAgentInputQueueSnapshotPersistence(sid);
      expect(sqlite.prepare('SELECT payload FROM agent_input_queue_snapshots WHERE session_id = ?').get(sid)).toEqual({
        payload: JSON.stringify([acp]),
      });
      await expect(readInputDeliveryReceipts(sid, ['acp-client'])).resolves.toEqual([{ clientId: 'acp-client', state: 'pending' }]);
    } finally { sqlite.close(); }
  });
  it.each(['preparing', 'unconfirmed'] as const)('keeps merged delivery ids pending while an Orca batch is %s after restart', async phase => {
    const sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER);
      CREATE TABLE messages (session_id TEXT, client_id TEXT, role TEXT, rewind_at INTEGER, created_at INTEGER DEFAULT 1);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, cleared_at INTEGER, list_message_count INTEGER);
    `);
    const sid = 'orca-merged-unconfirmed-restart';
    const batch = {
      ...queued('merged batch', 'lead'),
      origin: { kind: 'orca' as const, senderSessionId: 'worker', senderLabel: 'worker' },
      orcaBatchDispatch: phase,
      durableDelivery: true as const,
      mergedDeliveryClientIds: ['merged'],
    };
    sqlite.prepare('INSERT INTO agent_input_queue_snapshots VALUES (?, ?, ?)')
      .run(sid, JSON.stringify([batch]), 1);
    sqlite.prepare('INSERT INTO messages (session_id, client_id, role) VALUES (?, ?, ?)')
      .run(sid, 'lead', 'user');
    sqlite.prepare('INSERT INTO messages (session_id, client_id, role) VALUES (?, ?, ?)')
      .run(sid, 'merged', 'user');
    mocks.getDbClient.mockReturnValue({ drizzle: drizzle(sqlite) });
    try {
      await expect(readInputDeliveryReceipts(sid, ['lead', 'merged'])).resolves.toEqual([
        { clientId: 'lead', state: 'pending' },
        { clientId: 'merged', state: 'pending' },
      ]);
    } finally { sqlite.close(); }
  });
  it.each(['cancellation', 'merge'] as const)('drops the cached session list count when a queued input is tombstoned by %s', async (writer) => {
    const sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER);
      CREATE TABLE messages (id TEXT, session_id TEXT, client_id TEXT, role TEXT, content TEXT,
        tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT, rewind_at INTEGER, created_at INTEGER, UNIQUE(session_id, client_id));
      CREATE TABLE sessions (id TEXT PRIMARY KEY, cleared_at INTEGER, list_message_count INTEGER);
    `);
    const sid = `count-${writer}`;
    sqlite.prepare('INSERT INTO sessions (id, list_message_count) VALUES (?, 4)').run(sid);
    mocks.getDbClient.mockReturnValue({ drizzle: drizzle(sqlite) });
    try {
      if (writer === 'cancellation') await saveCancelledInputDelivery(sid, 'cancelled-id');
      else await saveAgentInputQueueSnapshot(sid, [{ ...queued('lead'), mergedDeliveryClientIds: ['merged-id'] }]);
      expect(sqlite.prepare('SELECT count(*) AS n FROM messages WHERE role = ?').get('message_tombstone')).toEqual({ n: 1 });
      expect(sqlite.prepare('SELECT list_message_count AS n FROM sessions WHERE id = ?').get(sid)).toEqual({ n: null });
    } finally { sqlite.close(); }
  });
  it('reports cleared history as removed while preserving later messages and pending inputs', async () => {
    const sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER);
      CREATE TABLE messages (session_id TEXT, client_id TEXT, role TEXT, rewind_at INTEGER, created_at INTEGER);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, cleared_at INTEGER, list_message_count INTEGER);
      INSERT INTO sessions (id, cleared_at) VALUES ('clear-receipts', NULL);
      INSERT INTO sessions (id, cleared_at) VALUES ('other-task', 999);
      INSERT INTO messages VALUES ('clear-receipts', 'before', 'user', NULL, 99);
      INSERT INTO messages VALUES ('clear-receipts', 'at', 'user', NULL, 100);
      INSERT INTO messages VALUES ('clear-receipts', 'after', 'user', NULL, 101);
    `);
    sqlite.prepare('INSERT INTO agent_input_queue_snapshots VALUES (?, ?, ?)')
      .run('clear-receipts', JSON.stringify([queued('pending', 'pending')]), 1);
    mocks.getDbClient.mockReturnValue({ drizzle: drizzle(sqlite) });
    try {
      const ids = ['before', 'at', 'after', 'pending', 'unknown'];
      const states = async () => (await readInputDeliveryReceipts('clear-receipts', ids)).map(row => row.state);
      expect(await states()).toEqual(['accepted', 'accepted', 'accepted', 'pending', 'unknown']);
      sqlite.prepare('UPDATE sessions SET cleared_at = ? WHERE id = ?').run(100, 'clear-receipts');
      expect(await states()).toEqual(['removed', 'removed', 'accepted', 'pending', 'unknown']);
      expect(await states()).toEqual(['removed', 'removed', 'accepted', 'pending', 'unknown']);
    } finally { sqlite.close(); }
  });
  it.each(['settled', 'pending', 'receipt-retry'] as const)('does not let %s cancellation replace a failed snapshot boundary', async (timing) => {
    const sid = `snapshot-cancel-${timing}`;
    const failure = new Error('snapshot failed');
    const gate = deferred<void>();
    const snapshotWrite = vi.fn().mockImplementationOnce(() => gate.promise).mockResolvedValue(undefined);
    const cancelWrite = vi.fn().mockResolvedValue(undefined);
    if (timing === 'receipt-retry') cancelWrite.mockRejectedValueOnce(new Error('cancel failed'));
    const select = vi.fn(() => ({ from: () => ({ where: async () => [{ role: 'message_tombstone' }] }) }));
    mocks.getDbClient.mockReturnValue({ drizzle: {
      insert: () => ({ values: () => ({ onConflictDoUpdate: snapshotWrite, onConflictDoNothing: cancelWrite }) }),
      update: dropListCount,
      select,
    } });
    const snapshot = saveAgentInputQueueSnapshot(sid, [queued()]);
    const rejectedSnapshot = expect(snapshot).rejects.toBe(failure);
    if (timing !== 'pending') { gate.reject(failure); await rejectedSnapshot; }
    const cancel = saveCancelledInputDelivery(sid, 'cancelled-other');
    if (timing === 'pending') { gate.reject(failure); await rejectedSnapshot; }
    if (timing === 'receipt-retry') await expect(cancel).rejects.toThrow('cancel failed');
    else await expect(cancel).resolves.toBe(true);
    await expect(awaitAgentInputQueueSnapshotPersistence(sid)).rejects.toBe(failure);
    const priorReads = select.mock.calls.length;
    await expect(readInputDeliveryReceipts(sid, ['client-queued'])).rejects.toBe(failure);
    expect(select.mock.calls.length).toBe(priorReads);
    expect(cancelWrite).toHaveBeenCalledTimes(timing === 'receipt-retry' ? 2 : 1);
    await saveAgentInputQueueSnapshot(sid, [queued()]);
    await expect(awaitAgentInputQueueSnapshotPersistence(sid)).resolves.toBeUndefined();
  });

  it('rejects through Promise handlers when the database owner is unavailable', async () => {
    mocks.getDbClient.mockImplementation(() => { throw new Error('DbClient not ready'); });
    try {
      const operations = [
        () => saveAgentInputQueueSnapshot('owner-unavailable', [queued()]),
        () => saveCancelledInputDelivery('owner-unavailable', 'client-1'),
        () => awaitAgentInputQueueSnapshotPersistence('owner-unavailable'),
        () => readInputDeliveryReceipts('owner-unavailable', ['client-1']),
      ];
      for (const operation of operations) {
        const cleanup = vi.fn();
        await operation().catch(cleanup);
        expect(cleanup).toHaveBeenCalledWith(expect.objectContaining({ message: 'DbClient not ready' }));
      }
    } finally {
      mocks.getDbClient.mockReset();
    }
  });

  it('waits for the current session write and resolves after the DB operation', async () => {
    const gate = deferred<void>();
    const { onConflictDoUpdate } = installDb({ write: () => gate.promise });

    const savePromise = saveAgentInputQueueSnapshot('snapshot-flush', [queued()]);
    const flushPromise = awaitAgentInputQueueSnapshotPersistence('snapshot-flush');

    let settled = false;
    void flushPromise.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(onConflictDoUpdate).toHaveBeenCalledTimes(1);

    gate.resolve();
    await expect(savePromise).resolves.toBeUndefined();
    await expect(flushPromise).resolves.toBeUndefined();
  });

  it('exposes a failed write to the durable waiter while allowing a later retry', async () => {
    const failure = new Error('db unavailable');
    let attempt = 0;
    const retryGate = deferred<void>();
    const { onConflictDoUpdate } = installDb({
      write: () => {
        attempt += 1;
        if (attempt === 1) return Promise.reject(failure);
        return retryGate.promise;
      },
    });

    const failedSave = saveAgentInputQueueSnapshot('snapshot-retry', [queued('first')]);
    const failedFlush = awaitAgentInputQueueSnapshotPersistence('snapshot-retry');
    await expect(failedFlush).rejects.toBe(failure);
    await expect(failedSave).rejects.toBe(failure);
    await expect(awaitAgentInputQueueSnapshotPersistence('snapshot-retry')).rejects.toBe(failure);

    const retrySave = saveAgentInputQueueSnapshot('snapshot-retry', [queued('second')]);
    const retryFlush = awaitAgentInputQueueSnapshotPersistence('snapshot-retry');
    await Promise.resolve();
    await Promise.resolve();
    expect(onConflictDoUpdate).toHaveBeenCalledTimes(2);
    retryGate.resolve();
    await expect(retrySave).resolves.toBeUndefined();
    await expect(retryFlush).resolves.toBeUndefined();
  });

  it('fails explicitly when sanitization still leaves the snapshot over the size cap', async () => {
    const { insert } = installDb();
    const hugeText = 'x'.repeat(16 * 1024 * 1024 + 1);
    const item = queued(hugeText, 'client-oversize');
    const savePromise = saveAgentInputQueueSnapshot('snapshot-oversize', [item]);
    const flushPromise = awaitAgentInputQueueSnapshotPersistence('snapshot-oversize');

    await expect(flushPromise).rejects.toBeInstanceOf(AgentInputQueueSnapshotTooLargeError);
    await expect(savePromise).rejects.toMatchObject({
      code: 'AGENT_INPUT_QUEUE_SNAPSHOT_TOO_LARGE',
      sessionId: 'snapshot-oversize',
    });
    expect(insert).not.toHaveBeenCalled();
  });

  it('counts selected snapshots in SQLite without returning payload bodies', async () => {
    const query = vi.fn().mockResolvedValue([{ sessionId: 'session-1', itemCount: 2 }]);
    mocks.getDbClient.mockReturnValue({ query } as never);

    await expect(
      loadAgentInputQueueSnapshotCounts(['session-1', 'session-2', 'session-1']),
    ).resolves.toEqual({ 'session-1': 2, 'session-2': 0 });
    expect(query).toHaveBeenCalledWith(expect.stringContaining('json_each(snapshot.payload)'), [
      'session-1',
      'session-2',
    ]);
    expect(query.mock.calls[0]?.[0]).not.toContain('SELECT payload');
  });

  it('matches restore de-duplication and clear-boundary filtering for cold queued counts', async () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        cleared_at INTEGER
      );
      CREATE TABLE agent_input_queue_snapshots (
        session_id TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE messages (
        session_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        role TEXT DEFAULT 'user',
        rewind_at INTEGER,
        UNIQUE(session_id, client_id)
      );
    `);
    const accepted = {
      ...queued('accepted', 'client-accepted'),
      hostAcceptedAtMs: 301,
    };
    const beforeClear = {
      ...queued('before clear', 'client-before-clear'),
      hostAcceptedAtMs: 299,
    };
    const missingReceipt = queued('missing receipt', 'client-missing-receipt');
    const waiting = {
      ...queued('waiting', 'client-waiting'),
      hostAcceptedAtMs: 301,
    };
    const staleScheduler = {
      ...queued('stale scheduler', 'client-stale-scheduler'),
      hostAcceptedAtMs: 301,
      origin: {
        kind: 'scheduler' as const,
        scheduleId: 'schedule-legacy',
        scheduleName: 'Legacy heartbeat',
      },
    };
    db.prepare('INSERT INTO sessions (id, cleared_at) VALUES (?, ?)').run(
      'session-crash-window',
      300,
    );
    db.prepare(
      'INSERT INTO agent_input_queue_snapshots (session_id, payload, updated_at) VALUES (?, ?, ?)',
    ).run(
      'session-crash-window',
      JSON.stringify([
        accepted,
        beforeClear,
        missingReceipt,
        waiting,
        staleScheduler,
        'malformed legacy row',
      ]),
      Date.now(),
    );
    db.prepare('INSERT INTO messages (session_id, client_id) VALUES (?, ?)').run(
      'session-crash-window',
      accepted.clientId,
    );
    const query = vi.fn(async <T = unknown>(sql: string, params: unknown[] = []) =>
      db.prepare(sql).all(...params) as T[]);
    mocks.getDbClient.mockReturnValue({ query } as never);

    try {
      await expect(
        loadAgentInputQueueSnapshotCounts(['session-crash-window']),
      ).resolves.toEqual({ 'session-crash-window': 1 });
      expect(query.mock.calls[0]?.[0]).toContain('NOT EXISTS');
      expect(query.mock.calls[0]?.[0]).toContain('FROM messages');
      expect(query.mock.calls[0]?.[0]).toContain('session.cleared_at');
      expect(query.mock.calls[0]?.[0]).toContain('$.hostAcceptedAtMs');
      expect(query.mock.calls[0]?.[0]).toContain('$.origin.kind');
    } finally {
      db.close();
    }
  });

  it('isolates corrupt snapshots while preserving database read failures', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce([
        { sessionId: 'corrupt', itemCount: null },
        { sessionId: 'healthy', itemCount: 2 },
      ])
      .mockRejectedValueOnce(new Error('db unavailable'));
    mocks.getDbClient.mockReturnValue({ query } as never);

    await expect(loadAgentInputQueueSnapshotCounts(['corrupt', 'healthy'])).resolves.toEqual({
      corrupt: 0,
      healthy: 2,
    });
    await expect(loadAgentInputQueueSnapshotCounts(['unavailable'])).rejects.toThrow(
      'db unavailable',
    );
  });
  it('does not erase a snapshot when cancellation persistence fails, and retries the intent first', async () => {
    let failing = true;
    const inserted: Array<Record<string, unknown>> = [];
    const insert = vi.fn(() => ({ values: (row: Record<string, unknown>) => ({
      onConflictDoNothing: async () => {
        if (failing) throw new Error('disk full');
        inserted.push(row);
      },
      onConflictDoUpdate: async () => { inserted.push(row); },
    }) }));
    const where = vi.fn(async () => undefined);
    mocks.getDbClient.mockReturnValue({ drizzle: { insert, update: dropListCount, delete: () => ({ where }) } });
    await expect(saveCancelledInputDelivery('cancel-retry', 'cancelled-id')).rejects.toThrow('disk full');
    await expect(saveAgentInputQueueSnapshot('cancel-retry', [])).rejects.toThrow('disk full');
    expect(where).not.toHaveBeenCalled();
    failing = false;
    await saveAgentInputQueueSnapshot('cancel-retry', []);
    expect(inserted).toEqual([expect.objectContaining({ role: 'message_tombstone', content: 'null', clientId: 'cancelled-id' })]);
    expect(where).toHaveBeenCalledOnce();
    expect(hasInputDeliveryCancellation('cancel-retry', 'cancelled-id')).toBe(true);
    await expect(awaitAgentInputQueueSnapshotPersistence('cancel-retry')).resolves.toBeUndefined();
  });
  it.each(['user', 'rewound-user', 'message_tombstone', 'absent'])('only confirms cancellation when its durable namespace is sealed: %s', async (existing) => {
    const sqlite = new Database(':memory:');
    sqlite.exec('CREATE TABLE messages (session_id TEXT, client_id TEXT, role TEXT, content TEXT, rewind_at INTEGER, UNIQUE(session_id, client_id))');
    const sid = `cancel-conflict-${existing}`;
    const cid = 'same-client-id';
    if (existing !== 'absent') sqlite.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?)')
      .run(sid, cid, existing === 'rewound-user' ? 'user' : existing, 'original', existing === 'rewound-user' ? 1 : null);
    mocks.getDbClient.mockReturnValue({ drizzle: {
      insert: () => ({ values: (row: Record<string, unknown>) => ({ onConflictDoNothing: async () => {
        sqlite.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING')
          .run(row.sessionId, row.clientId, row.role, row.content, row.rewindAt);
      } }) }),
      update: dropListCount,
      select: () => ({ from: () => ({ where: async () => sqlite.prepare('SELECT role FROM messages WHERE session_id = ? AND client_id = ?').all(sid, cid) }) }),
    } });
    try {
      const expected = existing === 'absent' || existing === 'message_tombstone';
      const cancellation = saveCancelledInputDelivery(sid, cid);
      expect(hasInputDeliveryCancellation(sid, cid)).toBe(true);
      expect(await cancellation).toBe(expected);
      expect(hasInputDeliveryCancellation(sid, cid)).toBe(true);
      expect(await saveCancelledInputDelivery(sid, cid)).toBe(expected);
      expect(sqlite.prepare('SELECT content FROM messages').get()).toEqual({ content: existing === 'absent' ? 'null' : 'original' });
    } finally { sqlite.close(); }
  });
  it.each(['missing', 'read-error'])('does not acknowledge an unverified cancellation and can retry: %s', async (failure) => {
    const where = vi.fn();
    if (failure === 'missing') where.mockResolvedValueOnce([]);
    else where.mockRejectedValueOnce(new Error('db unavailable'));
    where.mockResolvedValue([{ role: 'message_tombstone' }]);
    mocks.getDbClient.mockReturnValue({ drizzle: {
      insert: () => ({ values: () => ({ onConflictDoNothing: async () => undefined }) }),
      update: dropListCount,
      select: () => ({ from: () => ({ where }) }),
    } });
    const sid = `cancel-unverified-${failure}`;
    await expect(saveCancelledInputDelivery(sid, 'id')).rejects.toThrow();
    expect(hasInputDeliveryCancellation(sid, 'id')).toBe(true);
    await expect(saveCancelledInputDelivery(sid, 'id')).resolves.toBe(true);
  });
  it('fences queued writes at an account switch without writing to the next account', async () => {
    const gate = deferred<void>();
    const first = installDb({ write: () => gate.promise });
    const write1 = saveAgentInputQueueSnapshot('owner-switch', [queued('a')]);
    const write2 = saveAgentInputQueueSnapshot('owner-switch', [queued('b')]);
    await Promise.resolve();
    mocks.epoch += 1;
    const second = installDb();
    gate.resolve();
    await expect(write1).rejects.toThrow('DbClient not ready');
    await expect(write2).rejects.toThrow('DbClient not ready');
    expect(first.insert).toHaveBeenCalledOnce();
    expect(second.insert).not.toHaveBeenCalled();
    await saveAgentInputQueueSnapshot('owner-switch', [queued('new-owner')]);
    expect(second.insert).toHaveBeenCalledOnce();
  });
  it('reads the queue before history so a queue-to-message transfer cannot appear unknown', async () => {
    const events: string[] = [];
    const where = vi.fn()
      .mockImplementationOnce(async () => { events.push('queue'); return [{ payload: JSON.stringify([queued('a', 'id-a')]) }]; })
      .mockImplementationOnce(async () => { events.push('history'); return [
        { clientId: 'id-a', role: 'user', rewindAt: null },
        { clientId: 'id-b', role: 'message_tombstone', rewindAt: 123 },
      ]; });
    mocks.getDbClient.mockReturnValue({ drizzle: { select: () => ({ from: () => ({ where }) }) } });
    expect(await readInputDeliveryReceipts('receipt-transfer', ['id-a', 'id-b', 'id-c'])).toEqual([
      { clientId: 'id-a', state: 'accepted' }, { clientId: 'id-b', state: 'removed' }, { clientId: 'id-c', state: 'unknown' },
    ]);
    expect(events).toEqual(['queue', 'history']);
  });
  it.each(['{invalid', '{}', 'null'])('does not report unknown when the delivery snapshot is corrupt (%s) or its database read fails', async (payload) => {
    const where = vi.fn().mockResolvedValue([{ payload }]);
    mocks.getDbClient.mockReturnValue({ drizzle: { select: () => ({ from: () => ({ where }) }) } });
    await expect(readInputDeliveryReceipts('receipt-invalid', ['id-a'])).rejects.toThrow();
    where.mockRejectedValueOnce(new Error('db unavailable'));
    await expect(readInputDeliveryReceipts('receipt-invalid', ['id-a'])).rejects.toThrow('db unavailable');
  });

  it('only restores the legacy empty group reply slot for the original local message and a unique marker', async () => {
    const sqlite = new Database(':memory:');
    sqlite.exec('CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER)');
    mocks.getDbClient.mockReturnValue({ drizzle: drizzle(sqlite) });
    const sid = 'target';
    const origin = { kind: 'session' as const, senderSessionId: 'sender-a', displayText: 'Approved body' };
    const item: AgentInputQueuedMessage = {
      ...queued(origin.displayText, 'queued-before-upgrade'), origin, taskActionRequiresAuthorization: true,
    };
    const baseline = { senderSessionId: 'sender-a', senderClearedAt: null, senderClearBoundaryMs: null };
    const auth = { ...baseline, textDigest: 'fc0f729ee2db279bf4356713ccfa64a63a991726ab08794dd356843995e5830f' };
    const marker = { type: 'local-task-action-auth', version: 1, clientId: item.clientId, auth };
    const load = async (rows: unknown[], target = sid) => {
      sqlite.prepare('INSERT OR REPLACE INTO agent_input_queue_snapshots VALUES (?, ?, 1)').run(target, JSON.stringify(rows));
      return (await loadAgentInputQueueSnapshotState(target)).items;
    };
    try {
      expect(await load([item, marker])).toEqual([{
        ...item, localTaskActionAuth: { ...baseline, textDigest: localTaskActionAuthDigest(sid, item, baseline) },
      }]);
      expect(await load([item, marker], 'other-target')).toEqual([item]);
      expect(await load([item, marker, marker])).toEqual([item]);
      expect(await load([item, item, marker])).toEqual([item, item]);
      expect(await load([item, { ...marker, auth: { ...auth, senderClearBoundaryMs: 1 } }])).toEqual([item]);
      for (const changed of [
        { ...item, text: 'Changed' },
        { ...item, origin: { ...origin, senderSessionId: 'sender-b' } },
        { ...item, origin: { ...origin, groupReplyUnavailable: true } },
        { ...item, origin: { ...origin, dispatchReceipt: {} } },
        { ...item, sourcePlugin: { id: 'plugin' } },
      ]) {
        expect(await load([changed, marker])).toEqual([changed]);
      }
    } finally {
      sqlite.close();
    }
  });

  it('round-trips local task action auth as a separate marker and ignores inline, tampered, or duplicate markers', async () => {
    const sqlite = new Database(':memory:');
    sqlite.exec(`
      CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER);
      CREATE TABLE messages (session_id TEXT, client_id TEXT, role TEXT, content TEXT, agent_meta TEXT, rewind_at INTEGER, created_at INTEGER DEFAULT 1);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT DEFAULT 'active', archived_at INTEGER, cleared_at INTEGER, active_turn_started_at INTEGER, last_turn_ended_at INTEGER);
      INSERT INTO sessions (id) VALUES ('local-auth');
    `);
    mocks.getDbClient.mockReturnValue({
      drizzle: drizzle(sqlite),
      query: async (text: string, args: unknown[]) => sqlite.prepare(text).all(...args),
    });
    const sid = 'local-auth';
    const item: AgentInputQueuedMessage = {
      ...queued('Please fix PR #17299', 'msg-1'),
      taskActionRequiresAuthorization: true,
      origin: { kind: 'session', senderSessionId: 'host-session', displayText: 'Please fix PR #17299' },
    };
    const baseline = {
      senderSessionId: 'host-session',
      senderClearedAt: null,
      senderClearBoundaryMs: null,
    };
    const auth: PersistedLocalTaskActionAuth = {
      ...baseline,
      textDigest: localTaskActionAuthDigest(sid, item, baseline),
    };
    const readPayload = () => JSON.parse(
      (sqlite.prepare('SELECT payload FROM agent_input_queue_snapshots WHERE session_id = ?').get(sid) as { payload: string }).payload,
    );
    try {
      await saveAgentInputQueueSnapshot(sid, [{ ...item, localTaskActionAuth: auth }]);
      expect(readPayload()).toEqual([
        item,
        { type: 'local-task-action-auth', version: 1, clientId: 'msg-1', auth },
      ]);
      expect((await loadAgentInputQueueSnapshotState(sid)).items).toEqual([{ ...item, localTaskActionAuth: auth }]);
      expect(await loadAgentInputQueueSnapshotCounts([sid])).toEqual({ [sid]: 1 });
      expect(await listResumableQueuedSessionIds()).toEqual([sid]);

      sqlite.prepare('UPDATE agent_input_queue_snapshots SET payload = ? WHERE session_id = ?')
        .run(JSON.stringify([{ ...item, localTaskActionAuth: auth }]), sid);
      expect((await loadAgentInputQueueSnapshotState(sid)).items).toEqual([item]);

      sqlite.prepare('UPDATE agent_input_queue_snapshots SET payload = ? WHERE session_id = ?')
        .run(JSON.stringify([
          { ...item, text: 'Tampered body' },
          { type: 'local-task-action-auth', version: 1, clientId: 'msg-1', auth },
        ]), sid);
      expect((await loadAgentInputQueueSnapshotState(sid)).items).toEqual([{ ...item, text: 'Tampered body' }]);

      for (const tampered of [
        { ...item, persistedContent: 'tampered persisted content' },
        { ...item, sessionRefs: [{ sessionId: 'other-task' }] },
        { ...item, chatMessage: { ...item.chatMessage, content: 'tampered rich content' } },
        { ...item, mentions: [{ type: 'file' as const, name: 'other', path: '/other' }] },
      ]) {
        sqlite.prepare('UPDATE agent_input_queue_snapshots SET payload = ? WHERE session_id = ?')
          .run(JSON.stringify([
            tampered,
            { type: 'local-task-action-auth', version: 1, clientId: 'msg-1', auth },
          ]), sid);
        expect((await loadAgentInputQueueSnapshotState(sid)).items).toEqual([tampered]);
      }

      sqlite.prepare('UPDATE agent_input_queue_snapshots SET payload = ? WHERE session_id = ?')
        .run(JSON.stringify([
          item,
          { type: 'local-task-action-auth', version: 1, clientId: 'msg-1', auth: { ...auth, senderSessionId: 'other-session' } },
        ]), sid);
      expect((await loadAgentInputQueueSnapshotState(sid)).items).toEqual([item]);

      sqlite.prepare('UPDATE agent_input_queue_snapshots SET payload = ? WHERE session_id = ?')
        .run(JSON.stringify([
          item,
          { type: 'local-task-action-auth', version: 1, clientId: 'msg-1', auth },
          { type: 'local-task-action-auth', version: 1, clientId: 'msg-1', auth },
        ]), sid);
      expect((await loadAgentInputQueueSnapshotState(sid)).items).toEqual([item]);

      const remoteItem: AgentInputQueuedMessage = {
        ...item,
        clientId: 'remote-task-action:r1',
        origin: { kind: 'session', senderSessionId: 'peer::host-session', displayText: item.text },
      };
      const remoteAuth: PersistedLocalTaskActionAuth = {
        ...baseline,
        textDigest: localTaskActionAuthDigest(sid, remoteItem, baseline),
      };
      sqlite.prepare('UPDATE agent_input_queue_snapshots SET payload = ? WHERE session_id = ?')
        .run(JSON.stringify([
          remoteItem,
          { type: 'local-task-action-auth', version: 1, clientId: remoteItem.clientId, auth: remoteAuth },
        ]), sid);
      expect((await loadAgentInputQueueSnapshotState(sid)).items).toEqual([remoteItem]);
    } finally {
      sqlite.close();
    }
  });

});
