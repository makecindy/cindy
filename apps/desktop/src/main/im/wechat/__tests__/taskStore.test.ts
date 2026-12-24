import { randomBytes } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import type { DbClient } from '../../../localDb/client/DbClient.js';
import { encryptWechatContextToken } from '../contextCrypto.js';
import { WechatTaskStore } from '../taskStore.js';

describe('WechatTaskStore', () => {
  it('encrypts context before crossing the DbClient boundary and applies the 30 minute TTL', async () => {
    const tx = vi.fn().mockResolvedValue({
      committed: true,
      insertedTaskIds: ['task-1'],
      duplicateTaskIds: [],
      rejectedTaskIds: [],
    });
    const store = new WechatTaskStore(fakeDb(tx), randomBytes(32));

    await store.commitPollBatch({
      bindingEpoch: 'epoch-1',
      expectedCursor: '',
      nextCursor: 'cursor-1',
      now: 100,
      messages: [
        {
          id: 'task-1',
          platformMessageId: 'platform-1',
          platformSeq: 1,
          peerId: 'peer-1',
          receivedAt: 100,
          platformCreatedAt: 90,
          sessionId: 'session-1',
          conversationEpoch: 0,
          payloadJson: '{"text":"hello"}',
          contextToken: 'plain-context-secret',
        },
      ],
    });

    const [, args] = tx.mock.calls[0] as [string, Record<string, unknown>];
    expect(tx.mock.calls[0]?.[0]).toBe('wechatCommitPollBatch');
    expect(JSON.stringify(args)).not.toContain('plain-context-secret');
    expect(args.messages).toEqual([
      expect.objectContaining({
        id: 'task-1',
        expiresAt: 1_800_100,
        context: {
          nonce: expect.any(String),
          ciphertext: expect.any(String),
          tag: expect.any(String),
        },
      }),
    ]);
  });

  it('decrypts a leased task only inside the main-process store', async () => {
    const key = randomBytes(32);
    const tx = vi.fn().mockResolvedValue({
      id: 'task-1',
      bindingEpoch: 'epoch-1',
      peerId: 'peer-1',
      sessionId: 'session-1',
      conversationEpoch: 0,
      payloadJson: '{}',
      context: encryptWechatContextToken('plain-context-secret', key, 'epoch-1', 'task-1'),
      attempts: 1,
      receivedAt: 100,
      expiresAt: 1_800_100,
    });
    const store = new WechatTaskStore(fakeDb(tx), key);

    await expect(store.leaseNextTask({ bindingEpoch: 'epoch-1', now: 200 })).resolves.toMatchObject(
      {
        id: 'task-1',
        contextToken: 'plain-context-secret',
      },
    );
  });

  it('reads the current recipient and decrypts its task-bound token for a send attempt', async () => {
    const key = randomBytes(32);
    const encrypted = encryptWechatContextToken('fresh-send-context', key, 'epoch-1', 'task-1');
    const db = fakeDb(vi.fn());
    vi.mocked(db.queryOne).mockResolvedValue({ peerId: 'peer-1', ...encrypted });
    const store = new WechatTaskStore(db, key);
    await expect(store.getOutboxTarget('epoch-1', 'task-1')).resolves.toEqual({
      peerId: 'peer-1', contextToken: 'fresh-send-context',
    });
  });

  it('re-encrypts a newer peer token separately for every pending reply task', async () => {
    const tx = vi.fn().mockResolvedValue({ refreshedTasks: 2, outboxWoken: 2 });
    const query = vi.fn().mockResolvedValue([
      { taskId: 'task-1' },
      { taskId: 'task-2' },
    ]);
    const store = new WechatTaskStore(fakeDb(tx, query), randomBytes(32));

    await store.refreshPendingOutboxContext({
      bindingEpoch: 'epoch-1',
      peerId: 'peer-1',
      contextToken: 'new-peer-context',
      now: 300,
    });

    expect(tx).toHaveBeenCalledWith(
      'wechatRefreshOutboxContexts',
      expect.objectContaining({
        bindingEpoch: 'epoch-1',
        peerId: 'peer-1',
        contexts: [
          { taskId: 'task-1', context: expect.any(Object) },
          { taskId: 'task-2', context: expect.any(Object) },
        ],
      }),
    );
    expect(JSON.stringify(tx.mock.calls[0]?.[1])).not.toContain('new-peer-context');
  });

  it('excludes later task outbox rows while an earlier chunk is backed off or sending', async () => {
    const Database = (await import('better-sqlite3')).default;
    const { readFileSync } = await import('node:fs');
    const path = await import('node:path');
    const sql = new Database(':memory:');
    try {
      sql.pragma('foreign_keys = ON');
      sql.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY NOT NULL);
        INSERT INTO sessions(id) VALUES('session-1');`);
      sql.exec(
        readFileSync(
          path.resolve(process.cwd(), 'drizzle/0082_daffy_calypso.sql'),
          'utf8',
        ).replaceAll('--> statement-breakpoint', ''),
      );
      const key = randomBytes(32);
      const context = encryptWechatContextToken('ctx', key, 'epoch-1', 'task-1');
      sql.prepare(`INSERT INTO wechat_sync_state(binding_epoch, is_active, sync_cursor, updated_at)
        VALUES('epoch-1', 1, '', 100)`).run();
      sql.prepare(`INSERT INTO wechat_inbox(id, binding_epoch, platform_message_id, platform_seq, peer_id,
        received_at, platform_created_at, expires_at, status, session_id, conversation_epoch, payload_json,
        context_nonce, context_ciphertext, context_tag)
        VALUES('task-1', 'epoch-1', 'm1', 1, 'peer-1', 100, 100, 1800100, 'delivery_pending', 'session-1', 0, '{}', ?, ?, ?)`).run(
        context.nonce, context.ciphertext, context.tag,
      );
      sql.prepare(`INSERT INTO wechat_outbox(id, binding_epoch, task_id, client_id, kind, chunk_index, text, media_json, status, attempts, next_retry_at, created_at)
        VALUES('out-0', 'epoch-1', 'task-1', 'c0', 'final', 0, 'hello', '[]', 'pending', 1, 5000, 100),
              ('out-1', 'epoch-1', 'task-1', 'c1', 'final', 1, '', '[{"absPath":"/a.txt","clientId":"m1"}]', 'pending', 0, 100, 100)`).run();
      const db = {
        tx: vi.fn(),
        query: vi.fn(async (q: string, params: unknown[] = []) => sql.prepare(q).all(...params)),
        queryOne: vi.fn(async (q: string, params: unknown[] = []) => sql.prepare(q).get(...params)),
        exec: vi.fn(async (q: string, params: unknown[] = []) => sql.prepare(q).run(...params)),
        drizzle: {} as DbClient['drizzle'],
        vecAvailable: false,
        dispose: vi.fn(),
      } as unknown as DbClient;
      const store = new WechatTaskStore(db, key);
      expect(await store.listDueOutbox('epoch-1', 2_000)).toEqual([]);
      sql.prepare("UPDATE wechat_outbox SET status = 'sending', next_retry_at = 100 WHERE id = 'out-0'").run();
      expect(await store.listDueOutbox('epoch-1', 2_000)).toEqual([]);
      sql.prepare("UPDATE wechat_outbox SET status = 'delivered', delivered_at = 2000 WHERE id = 'out-0'").run();
      expect((await store.listDueOutbox('epoch-1', 2_000)).map((row) => row.id)).toEqual(['out-1']);
    } finally {
      sql.close();
    }
  });
});

function fakeDb(tx: ReturnType<typeof vi.fn>, query: ReturnType<typeof vi.fn> = vi.fn()): DbClient {
  return {
    tx,
    query,
    queryOne: vi.fn(),
    exec: vi.fn(),
    drizzle: {} as DbClient['drizzle'],
    vecAvailable: false,
    dispose: vi.fn(),
  } as unknown as DbClient;
}
