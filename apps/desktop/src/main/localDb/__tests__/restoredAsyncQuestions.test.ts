import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import type { DbClient } from '../client/DbClient.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../client/current.js';
import * as schema from '../schema.js';
import { verifyRestoredAsyncQuestions } from '../restoredAsyncQuestions.js';

describe('verifyRestoredAsyncQuestions', () => {
  let client: DbClient | null = null;
  let raw: Database.Database | null = null;

  afterEach(() => {
    if (client) clearCurrentDbClient(client);
    client = null;
    raw?.close();
    raw = null;
  });

  function open(status = 'active', clearedAt: number | null = null) {
    raw = new Database(':memory:');
    raw.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT NOT NULL, cleared_at INTEGER);
      CREATE TABLE messages (id TEXT PRIMARY KEY, client_id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL,
        content TEXT NOT NULL, agent_meta TEXT, created_at INTEGER NOT NULL, rewind_at INTEGER);
      CREATE TABLE agent_input_queue_snapshots (session_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at INTEGER NOT NULL);
    `);
    raw.prepare('INSERT INTO sessions (id, status, cleared_at) VALUES (?, ?, ?)').run('s1', status, clearedAt);
    const handle = raw;
    client = {
      query: async <T = unknown>(sql: string, params: unknown[] = []) => handle.prepare(sql).all(...params) as T[],
      queryOne: async <T = unknown>(sql: string, params: unknown[] = []) => handle.prepare(sql).get(...params) as T | undefined,
      exec: async (sql, params = []) => handle.prepare(sql).run(...params),
      tx: (async () => undefined) as unknown as DbClient['tx'],
      drizzle: drizzle(handle, { schema }),
      vecAvailable: false,
      dispose: async () => {},
    };
    setCurrentDbClient(client, 'test-user');
  }

  let seq = 0;
  function card(clientId: string, requestId: string, content: Record<string, unknown> = {}, extra: { createdAt?: number; rewindAt?: number | null; sessionId?: string; role?: string } = {}) {
    raw!.prepare('INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(`m${++seq}`, clientId, extra.sessionId ?? 's1', extra.role ?? 'ask_user', JSON.stringify({
        requestId, questions: [{ question: 'Which week?' }], delivery: 'async', status: 'cancelled', ...content,
      }), extra.createdAt ?? 100, extra.rewindAt ?? null);
  }
  function reply(clientId: string, createdAt = 200, rewindAt: number | null = null, agentMeta: string | null = null) {
    raw!.prepare('INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at, rewind_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(`m${++seq}`, clientId, 's1', 'user', '"answer"', agentMeta, createdAt, rewindAt);
  }
  function snapshot(items: unknown[]) {
    raw!.prepare('INSERT OR REPLACE INTO agent_input_queue_snapshots (session_id, payload, updated_at) VALUES (?, ?, ?)')
      .run('s1', JSON.stringify(items), 300);
  }
  function queuedFollowUp(clientId: string, extra: Record<string, unknown> = {}) {
    return {
      clientId,
      text: 'answer',
      persistedContent: 'answer',
      chatMessage: { clientId, role: 'user', content: 'answer' },
      createOpts: { agentKind: 'claude-code', workingDir: '/tmp', model: 'test-model' },
      ...extra,
    };
  }
  const ref = (clientId: string, requestId: string) => ({ clientId, requestId, until: 9_999 });
  const verified = async (...cards: ReturnType<typeof ref>[]) =>
    (await verifyRestoredAsyncQuestions('s1', cards)).map((item) => item.clientId);

  it('keeps only the exact original cards that are still unanswered and displayable', async () => {
    open();
    card('c1', 'q1');
    card('c2', 'q2', { status: 'pending' });
    card('c3', 'q3', { status: 'answered', answers: { a: 'b' } });
    card('c4', 'q4', { withdrawalReason: 'no longer needed' });
    card('c5', 'q5', { questions: [] });
    card('c6', 'q6', { delivery: undefined });
    card('c7', 'q7', {}, { rewindAt: 150 });
    card('c8', 'q8', {}, { role: 'user' });
    expect(await verified(ref('c1', 'q1'), ref('c2', 'q2'), ref('c3', 'q3'), ref('c4', 'q4'), ref('c5', 'q5'),
      ref('c6', 'q6'), ref('c7', 'q7'), ref('c8', 'q8'))).toEqual(['c1', 'c2']);
  });

  it('never substitutes another card when the recorded one is missing or carries a different request', async () => {
    open();
    card('c1', 'q-other');
    card('c2', 'q2', {}, { sessionId: 's2' });
    card('older', 'q1');
    expect(await verified(ref('c1', 'q1'), ref('c2', 'q2'), ref('missing', 'q1'))).toEqual([]);
  });

  it('drops a card once it was answered as a follow-up, matching the request id exactly', async () => {
    open();
    card('c1', 'q');
    card('c2', 'q:0');
    reply('question-reply:followup:q:0:abc');
    expect(await verified(ref('c1', 'q'), ref('c2', 'q:0'))).toEqual(['c1']);
    reply('question-reply:followup:q:def');
    expect(await verified(ref('c1', 'q'))).toEqual([]);
  });

  it('keeps a card whose follow-up was rewound or came before a clear that removed it', async () => {
    open('active', 50);
    card('c1', 'q1');
    reply('question-reply:followup:q1:abc', 200, 300);
    reply('question-reply:followup:q1:old', 40);
    expect(await verified(ref('c1', 'q1'))).toEqual(['c1']);
  });

  it('returns nothing for an archived task or cards cleared from the history', async () => {
    open('archived');
    card('c1', 'q1');
    expect(await verified(ref('c1', 'q1'))).toEqual([]);
    clearCurrentDbClient(client!);
    raw!.close();
    open('active', 500);
    card('c1', 'q1');
    expect(await verified(ref('c1', 'q1'))).toEqual([]);
  });

  it('counts only owner-authored persisted replies as answering a restored question', async () => {
    open();
    card('c1', 'q1');
    card('c2', 'q2');
    card('c3', 'q3');
    card('c4', 'q4');
    reply('question-reply:followup:q1:guest', 200, null, JSON.stringify({ sharedTaskAuthor: { memberId: 'm1' } }));
    reply('question-reply:followup:q2:channel-guest', 200, null, JSON.stringify({ channelGuestInput: true }));
    reply('question-reply:followup:q3:corrupt', 200, null, '{not-json');
    reply('question-reply:followup:q4:owner', 200, null, JSON.stringify({ delivery: 'turn' }));
    expect(await verified(ref('c1', 'q1'), ref('c2', 'q2'), ref('c3', 'q3'), ref('c4', 'q4'))).toEqual(['c1', 'c2', 'c3']);
  });

  it('excludes cards that already have an owner follow-up persisted in the pending queue snapshot', async () => {
    open('active', 50);
    card('c1', 'q1', {}, { createdAt: 100 });
    card('c2', 'q2', {}, { createdAt: 100 });
    card('c3', 'q3', {}, { createdAt: 100 });
    card('c4', 'q4', {}, { createdAt: 100 });
    card('c5', 'q5', {}, { createdAt: 100 });
    card('c6', 'q6', {}, { createdAt: 100 });
    card('c7', 'q7', {}, { createdAt: 100 });
    reply('question-reply:followup:q6:rewound', 200, 250);
    snapshot([
      queuedFollowUp('question-reply:followup:q1:phone', { hostAcceptedAtMs: 200 }),
      { type: 'unsent-input', generation: 'g1', item: queuedFollowUp('question-reply:followup:q2:unsent', { hostAcceptedAtMs: 200 }) },
      queuedFollowUp('question-reply:followup:q3:guest', { hostAcceptedAtMs: 200, sharedTaskAuthor: { memberId: 'm1' } }),
      queuedFollowUp('question-reply:followup:q4:channel', { hostAcceptedAtMs: 200, channelGuestInput: true }),
      queuedFollowUp('question-reply:followup:q5:stale', { hostAcceptedAtMs: 40 }),
      queuedFollowUp('question-reply:followup:q6:rewound', { hostAcceptedAtMs: 200 }),
      queuedFollowUp('merged-head', { hostAcceptedAtMs: 200, mergedDeliveryClientIds: ['question-reply:followup:q7:merged'] }),
    ]);
    expect(await verified(
      ref('c1', 'q1'), ref('c2', 'q2'), ref('c3', 'q3'), ref('c4', 'q4'),
      ref('c5', 'q5'), ref('c6', 'q6'), ref('c7', 'q7'),
    )).toEqual(['c3', 'c4', 'c5', 'c6']);
  });
});
