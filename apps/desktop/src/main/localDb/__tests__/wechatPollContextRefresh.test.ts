import { readFileSync } from 'node:fs';
import path from 'node:path';

import { expect, it } from 'vitest';

import type { DbClient } from '../client/DbClient';
import { encryptWechatContextToken } from '../../im/wechat/contextCrypto';
import { WechatTaskStore } from '../../im/wechat/taskStore';
import { fakeDb } from '../../im/wechat/__tests__/wechatFixtures';
import { tx } from '../worker/opHandlers/tx';

// PR #3299 review r4785416702: db tier (localDb/**), real SQLite, migration,
// WechatTaskStore and transaction handlers. The poll batch prepares reply-context
// ciphertexts before its transaction; an Agent turn finishing in between used to
// be left out, so its reply kept the stale token and could be rejected into
// needs_reauth. Minimal failing input: one running task of the same peer whose
// final reply commits after the candidate read. Synthetic key and tokens only.
it('refreshes the reply context of a task that finishes between candidate read and poll commit', async () => {
  const Database = (await import('better-sqlite3')).default;
  const sql = new Database(':memory:');
  sql.pragma('foreign_keys = ON');
  sql.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY NOT NULL);
    CREATE TABLE media_blobs(hash TEXT PRIMARY KEY, ext TEXT, mime_type TEXT, bytes INTEGER, is_cache INTEGER, created_at INTEGER, last_access_at INTEGER);
    CREATE TABLE media_refs(id TEXT PRIMARY KEY, hash TEXT, ref_kind TEXT, ref_id TEXT, origin_session_id TEXT, origin_kind TEXT, origin_id TEXT, label TEXT, created_at INTEGER);
    INSERT INTO sessions(id) VALUES('running-session'),('new-session');`);
  sql.exec(readFileSync(path.resolve(process.cwd(), 'drizzle/0082_daffy_calypso.sql'), 'utf8').replaceAll('--> statement-breakpoint', ''));
  const key = Buffer.alloc(32, 7);
  const now = 1_800_000_000_000;
  let store!: WechatTaskStore;
  let finished = false;
  const db = fakeDb({
    query: (async (q: string, params: unknown[] = []) => {
      const rows = sql.prepare(q).all(...params);
      if (!finished && q.includes('FROM wechat_inbox') && q.includes('peer_id = ?')) {
        finished = true;
        // The Agent's final reply lands after the candidate read.
        await expect(store.commitTerminal({
          bindingEpoch: 'epoch',
          taskId: 'running',
          now,
          outbox: [{ id: 'running-out', clientId: 'running-client', kind: 'final', chunkIndex: 0, text: 'reply' }],
        })).resolves.toMatchObject({ committed: true });
      }
      return rows;
    }) as DbClient['query'],
    queryOne: (async (q: string, params: unknown[] = []) => sql.prepare(q).get(...params)) as DbClient['queryOne'],
    exec: (async (q: string, params: unknown[] = []) => sql.prepare(q).run(...params)) as DbClient['exec'],
    tx: (async (name: string, args: unknown) => tx(sql, { name, args } as never)) as DbClient['tx'],
  });
  store = new WechatTaskStore(db, key);
  await store.activateBindingEpoch({ bindingEpoch: 'epoch', expectedActiveEpoch: null, now });
  const stale = encryptWechatContextToken('stale-context', key, 'epoch', 'running');
  sql.prepare(`INSERT INTO wechat_inbox(id,binding_epoch,platform_message_id,platform_seq,peer_id,received_at,platform_created_at,expires_at,status,session_id,conversation_epoch,payload_json,context_nonce,context_ciphertext,context_tag)
    VALUES('running','epoch','running-platform',1,'owner',?,?,?,'accepted_running','running-session',0,'{}',?,?,?)`)
    .run(now, now, now + 1_800_000, stale.nonce, stale.ciphertext, stale.tag);

  await expect(store.commitPollBatch({
    bindingEpoch: 'epoch',
    expectedCursor: '',
    nextCursor: 'cursor-1',
    now,
    messages: [{
      id: 'new',
      platformMessageId: 'new-platform',
      platformSeq: 2,
      peerId: 'owner',
      receivedAt: now,
      platformCreatedAt: now,
      sessionId: 'new-session',
      conversationEpoch: 0,
      payloadJson: '{"text":"hello"}',
      contextToken: 'fresh-context',
    }],
    pollEffects: [{ peerId: 'owner', contextToken: 'fresh-context' }],
  })).resolves.toMatchObject({ committed: true });

  expect(finished).toBe(true);
  await expect(store.listDueOutbox('epoch', now)).resolves.toEqual([
    expect.objectContaining({ id: 'running-out', taskId: 'running' }),
  ]);
  // The outbox loop resolves the reply context at send time.
  await expect(store.getOutboxTarget('epoch', 'running')).resolves.toEqual({
    peerId: 'owner',
    contextToken: 'fresh-context',
  });
  sql.close();
});
