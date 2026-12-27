import type { EventEmitter } from 'node:events';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RpcRequest } from '../../client/DbTransport';

const h = vi.hoisted(() => ({
  sqlite: null as Database.Database | null,
  worker: null as EventEmitter | null,
  holds: (_req: RpcRequest): boolean => false,
  refuses: (_req: RpcRequest): boolean => false,
  stalled: null as Array<() => void> | null,
  requests: [] as RpcRequest[],
  warn: vi.fn(),
  held: [] as Array<() => void>,
  scope: { current: true },
  broadcast: vi.fn(),
  embed: vi.fn(async () => undefined),
  prRefs: vi.fn(async () => undefined),
  mediaRefs: vi.fn(async () => undefined),
}));

vi.mock('node:worker_threads', async importOriginal => {
  const original = await importOriginal<typeof import('node:worker_threads')>();
  const { EventEmitter } = await import('node:events');
  const { dispatch, serializeWorkerError } = await import('../../worker/dispatcher');
  return {
    ...original,
    Worker: class extends EventEmitter {
      constructor() {
        super();
        h.worker = this;
      }
      postMessage(req: RpcRequest) {
        h.requests.push(req);
        if (h.stalled) h.stalled.push(() => { this.run(req); });
        else this.run(req);
      }
      private run(req: RpcRequest) {
        const held = h.holds(req);
        const deliver = (reply: object) => {
          const emit = () => { this.emit('message', { id: req.id, ...reply }); };
          if (held) h.held.push(emit);
          else emit();
        };
        if (h.refuses(req)) {
          deliver({ ok: false, error: { code: 'SQLITE_ERROR', message: 'private row text' } });
          return;
        }
        void dispatch(req.op, req.args, h.sqlite!).then(
          result => deliver({ ok: true, result }),
          error => deliver({ ok: false, error: serializeWorkerError(error) }),
        );
      }
      async terminate() { return 0; }
    },
  };
});
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: h.warn, error: vi.fn() }),
}));
vi.mock('../../../session-import/legacy', () => ({
  adoptLegacySessionBeforeOpen: vi.fn(async () => undefined),
}));
vi.mock('../../../embedders/chat-history-embedder', () => ({ onMessageCreated: h.embed }));
vi.mock('../../../git-context/prRefsStore', () => ({
  recomputePrRefsForSession: vi.fn(async () => undefined),
  recordPrRefsForMessage: h.prRefs,
}));
vi.mock('../../../cindy-media/chatAttachments', () => ({
  commitMessageMediaRefs: h.mediaRefs,
  collectCindyMediaHashes: vi.fn(() => []),
}));
vi.mock('../../../cindy-media/ledger', () => ({
  removeRefs: vi.fn(async () => undefined),
  removeSessionAttachmentRefIfUnreferencedByLiveMessage: vi.fn(async () => undefined),
}));
vi.mock('../../../device-link/invoke-context', () => ({ isDeviceLinkInvoke: vi.fn(() => false) }));
vi.mock('../../../device-link/broadcast-tap', () => ({
  captureDataOwnerBroadcastScope: vi.fn(() => ({ ownerScopeKey: 'owner' })),
  isDataOwnerBroadcastScopeCurrent: vi.fn(() => h.scope.current),
  getSafeDataOwnerPushStamp: vi.fn(() => undefined),
  tapWindowBroadcast: h.broadcast,
}));

import { clearCurrentDbClient, setCurrentDbClient } from '../../client/current';
import { createDbClient, type DbClient } from '../../client/DbClient';
import { createMessage } from '../messages';
import { drainPersistQueue, onStandaloneTextEvent } from '../../../messagePersistBroadcaster.desktop';

const RPC_TIMEOUT_MS = 30_000;
const body = { clientId: 'reply', role: 'assistant' as const, content: 'done' };

const isInsert = (req: RpcRequest) => (req.args as { name?: string } | undefined)?.name === 'message.insert';
const holdInsertReply = () => { h.holds = isInsert; };
const holdEveryReplyFromInsert = () => {
  let stalled = false;
  h.holds = req => (stalled ||= isInsert(req));
};
const refuseReadsAfterInsert = () => {
  let inserted = false;
  h.holds = isInsert;
  h.refuses = req => {
    if (isInsert(req)) inserted = true;
    return inserted && !isInsert(req);
  };
};
const flush = () => vi.advanceTimersByTimeAsync(0);
const expireRpc = () => vi.advanceTimersByTimeAsync(RPC_TIMEOUT_MS);
async function recover() {
  h.holds = () => false;
  h.refuses = () => false;
  for (const deliver of h.held.splice(0)) {
    deliver();
    await flush();
  }
}

async function resumeWorker() {
  const queued = h.stalled ?? [];
  h.stalled = null;
  for (const run of queued) {
    run();
    await flush();
  }
}

const channels = () => h.broadcast.mock.calls.map(call => call[0] as string);
function effects() {
  const count = (channel: string) => channels().filter(name => name === channel).length;
  return {
    messages: count('local-db:messages:created'),
    previews: count('local-db:sessions:patched'),
    embeddings: h.embed.mock.calls.length,
    prRefs: h.prRefs.mock.calls.length,
    mediaRefs: h.mediaRefs.mock.calls.length,
  };
}
const once = { messages: 1, previews: 1, embeddings: 1, prRefs: 1, mediaRefs: 1 };
const none = { messages: 0, previews: 0, embeddings: 0, prRefs: 0, mediaRefs: 0 };
const storedRows = () => h.sqlite!.prepare('SELECT COUNT(*) FROM messages').pluck().get();

describe('message writes whose database reply is lost', () => {
  let client: DbClient;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.useFakeTimers({ now: 1_000 });
    h.holds = () => false;
    h.refuses = () => false;
    h.held = [];
    h.stalled = null;
    h.requests = [];
    h.scope.current = true;
    h.sqlite = new Database(':memory:');
    h.sqlite.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, list_preview TEXT, list_preview_role TEXT, list_message_count INTEGER,
        cleared_at INTEGER, status TEXT NOT NULL DEFAULT 'active'
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY, client_id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL,
        content TEXT NOT NULL, tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT,
        created_at INTEGER NOT NULL, rewind_at INTEGER
      );
      CREATE UNIQUE INDEX uniq_messages_session_client ON messages(session_id, client_id);
      INSERT INTO sessions (id) VALUES ('s1');
    `);
    client = await createDbClient({ useInlineWorker: true });
    setCurrentDbClient(client, 'user');
  });

  afterEach(async () => {
    clearCurrentDbClient(client);
    await recover();
    await client.dispose();
    vi.useRealTimers();
    h.sqlite?.close();
  });

  it.each([
    ['an ordinary write', undefined],
    ['a clear-guarded write', { expectedClearBoundaryMs: null }],
  ])('publishes %s once when the read-back finds its own row', async (_name, opts) => {
    holdInsertReply();
    const saved = createMessage('s1', body, opts);
    await expireRpc();

    await expect(saved).resolves.toMatchObject({ clientId: 'reply', content: 'done' });
    expect(effects()).toEqual(once);

    await recover();
    await createMessage('s1', body, opts);
    expect(storedRows()).toBe(1);
    expect(effects()).toEqual(once);
  });

  it('publishes once after the late reply when the read-back also times out', async () => {
    holdEveryReplyFromInsert();
    const failed = expect(createMessage('s1', body)).rejects.toMatchObject({
      code: 'DB_TRANSPORT_OUTCOME_UNKNOWN',
    });
    await expireRpc();
    await expireRpc();
    await failed;
    expect(storedRows()).toBe(1);
    expect(effects()).toEqual(none);

    await recover();
    expect(effects()).toEqual(once);
    await createMessage('s1', body);
    expect(storedRows()).toBe(1);
    expect(effects()).toEqual(once);
  });

  it.each([
    ['only the write', 1],
    ['the write and its read-back', 2],
  ])('keeps an assistant reply and publishes it once when a stalled worker outlasts %s', async (_name, timeouts) => {
    h.stalled = [];
    const clientId = onStandaloneTextEvent('s1', 'done')!;
    const drained = drainPersistQueue();
    for (let elapsed = 0; elapsed < timeouts; elapsed += 1) await expireRpc();
    expect(storedRows()).toBe(0);

    await resumeWorker();
    await drained;
    expect(storedRows()).toBe(1);
    expect(effects()).toEqual(once);
    await createMessage('s1', { ...body, clientId });
    expect(storedRows()).toBe(1);
    expect(effects()).toEqual(once);
  });

  it('writes an assistant reply without looking it up first', async () => {
    h.requests = [];
    onStandaloneTextEvent('s1', 'done');
    await flush();
    await drainPersistQueue();
    expect(h.requests.slice(0, 2).map(isInsert)).toEqual([true, false]);
    expect(h.requests.filter(isInsert)).toHaveLength(1);
    expect(storedRows()).toBe(1);
    expect(effects()).toEqual(once);
  });

  it('returns the stored row without publishing again when the skipped lookup hides a duplicate', async () => {
    const first = await createMessage('s1', body);
    h.requests = [];
    await expect(createMessage('s1', { ...body, content: 'changed' }, { skipExistingLookup: true })).resolves.toEqual(first);
    expect(h.requests.map(isInsert)).toEqual([true, false]);
    expect(storedRows()).toBe(1);
    expect(effects()).toEqual(once);
  });

  it('never stores other messages after reporting that a stalled worker lost them', async () => {
    h.stalled = [];
    const failed = expect(createMessage('s1', body)).rejects.toMatchObject({ code: 'DB_TRANSPORT_OUTCOME_UNKNOWN' });
    await expireRpc();
    await failed;
    await resumeWorker();
    expect(storedRows()).toBe(0);
    expect(effects()).toEqual(none);
  });

  it('keeps the unknown outcome when the read-back fails and still publishes on the late reply', async () => {
    refuseReadsAfterInsert();
    const failed = expect(createMessage('s1', body)).rejects.toMatchObject({ code: 'DB_TRANSPORT_OUTCOME_UNKNOWN' });
    await expireRpc();
    await failed;
    expect(h.warn.mock.calls.map(call => call[1])).toContainEqual({
      stage: 'read-back', rowId: expect.any(String), code: 'SQLITE_ERROR',
    });
    expect(JSON.stringify(h.warn.mock.calls)).not.toContain('private row text');
    expect(effects()).toEqual(none);

    await recover();
    expect(effects()).toEqual(once);
  });

  it('publishes on the replacement worker when the worker exits before the write times out', async () => {
    refuseReadsAfterInsert();
    const failed = expect(createMessage('s1', body)).rejects.toMatchObject({ code: 'DB_TRANSPORT_OUTCOME_UNKNOWN' });
    await flush();
    const refuses = h.refuses;
    let refused = false;
    h.refuses = req => !refused && (refused = refuses(req));
    h.held = [];
    h.worker!.emit('exit', 1);
    await failed;
    await flush();
    expect(refused).toBe(true);
    expect(effects()).toEqual(once);
  });

  it('stops following the oldest write once 128 newer ones are unconfirmed', async () => {
    const lose = async (clientIds: string[]) => {
      h.refuses = () => false;
      h.holds = isInsert;
      const writes = clientIds.map(clientId => createMessage('s1', { ...body, clientId }).catch(() => undefined));
      await flush();
      h.refuses = req => !isInsert(req);
      await expireRpc();
      await Promise.all(writes);
    };
    await lose(['oldest']);
    await lose(Array.from({ length: 128 }, (_, index) => `newer-${index}`));
    expect(storedRows()).toBe(129);
    expect(effects()).toEqual(none);

    await recover();
    const published = h.embed.mock.calls.map(call => (call as unknown as [{ clientId: string }])[0].clientId);
    expect(published).toHaveLength(128);
    expect(published).not.toContain('oldest');
  });

  async function loseInsertAndReadBack(opts?: Parameters<typeof createMessage>[2]) {
    holdEveryReplyFromInsert();
    const failed = expect(createMessage('s1', body, opts)).rejects.toMatchObject({ code: 'DB_TRANSPORT_OUTCOME_UNKNOWN' });
    await expireRpc();
    await expireRpc();
    await failed;
  }

  it.each([
    ['an ordinary retry', undefined],
    ['a clear-guarded retry', { expectedClearBoundaryMs: null }],
  ])('lets %s publish the stored row before the late reply arrives', async (_name, opts) => {
    await loseInsertAndReadBack(opts);
    h.holds = () => false;

    const [first, second] = await Promise.all([createMessage('s1', body, opts), createMessage('s1', body, opts)]);
    expect(second.id).toBe(first.id);
    expect(storedRows()).toBe(1);
    expect(effects()).toEqual(once);

    await recover();
    expect(effects()).toEqual(once);
  });

  it('leaves publication to the write that stored the row when duplicates run concurrently', async () => {
    holdInsertReply();
    const original = createMessage('s1', body);
    await flush();
    await expect(createMessage('s1', body)).resolves.toMatchObject({ clientId: 'reply' });
    expect(effects()).toEqual(none);

    await expireRpc();
    await original;
    expect(effects()).toEqual(once);
  });

  it.each([
    ['cleared', 'UPDATE sessions SET cleared_at = 5000'],
    ['rewound', 'UPDATE messages SET rewind_at = 5000'],
    ['deleted with its task', "UPDATE sessions SET status = 'deleted'"],
  ])('does not bring back a row that was %s while its reply was missing', async (_name, change) => {
    holdInsertReply();
    const saved = createMessage('s1', body);
    await flush();
    h.sqlite!.exec(change);
    await expireRpc();
    await saved;
    expect(effects()).toEqual(none);

    h.sqlite!.exec("DELETE FROM messages; UPDATE sessions SET cleared_at = NULL, status = 'active'");
    await loseInsertAndReadBack();
    h.sqlite!.exec(change.replace('5000', String(Date.now())));
    await recover();
    await createMessage('s1', body);
    expect(effects()).toEqual(none);
  });

  it.each([
    ['the read-back', holdInsertReply],
    ['the late reply', holdEveryReplyFromInsert],
  ])('publishes nothing when the account changed before %s', async (_name, hold) => {
    hold();
    const saved = createMessage('s1', body).catch(() => undefined);
    await flush();
    clearCurrentDbClient(client);
    h.scope.current = false;
    await expireRpc();
    await expireRpc();
    await saved;
    await recover();
    expect(storedRows()).toBe(1);
    expect(effects()).toEqual(none);
  });

  it('reconciles once on the replacement worker when the worker exits before replying', async () => {
    await loseInsertAndReadBack();
    h.held = [];
    h.holds = () => false;
    h.worker!.emit('exit', 1);
    await flush();
    expect(effects()).toEqual(once);
    await createMessage('s1', body);
    expect(effects()).toEqual(once);
  });

  it.each([
    ['in flight', 0],
    ['still queued', 128],
  ])('publishes once when the worker exits while the late check is %s', async (_name, busyRpcs) => {
    await loseInsertAndReadBack();
    const [insertReply] = h.held.splice(0);
    const busy = Array.from({ length: busyRpcs }, () => client.query('SELECT 1').catch(() => undefined));
    await flush();
    insertReply();
    await flush();
    expect(h.held).toHaveLength(busyRpcs || 1);
    expect(effects()).toEqual(none);

    h.held = [];
    h.holds = () => false;
    h.worker!.emit('exit', 1);
    await Promise.all(busy);
    await flush();
    expect(effects()).toEqual(once);
    await createMessage('s1', body);
    expect(effects()).toEqual(once);
  });

  it.each([
    [1, once],
    [2, none],
  ])('checks a late reply at most twice when %i checks fail', async (failures, published) => {
    await loseInsertAndReadBack();
    const [insertReply] = h.held.splice(0);
    h.held = [];
    h.holds = () => false;
    h.warn.mockClear();
    let checks = 0;
    h.refuses = () => effects().messages === 0 && ++checks <= failures;
    insertReply();
    await flush();
    expect(checks).toBe(2);
    expect(effects()).toEqual(published);
    expect(h.warn.mock.calls.filter(call => call[1]?.stage === 'late-read').map(call => call[1].code))
      .toEqual(Array(failures).fill('SQLITE_ERROR'));

    h.refuses = () => false;
    await createMessage('s1', body);
    expect(effects()).toEqual(once);
  });

  it('publishes nothing when the late reply reports that the write failed', async () => {
    h.sqlite!.exec("CREATE TRIGGER reject_reply BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    await loseInsertAndReadBack();
    await recover();
    expect(effects()).toEqual(none);

    h.sqlite!.exec('DROP TRIGGER reject_reply');
    await createMessage('s1', body);
    expect(storedRows()).toBe(1);
    expect(effects()).toEqual(once);
  });
});
