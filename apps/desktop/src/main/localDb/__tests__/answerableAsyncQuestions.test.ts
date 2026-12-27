import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import type { DbClient } from '../client/DbClient.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../client/current.js';
import * as schema from '../schema.js';
import { hasAnswerableAsyncQuestion } from '../answerableAsyncQuestions.js';

describe('hasAnswerableAsyncQuestion', () => {
  let client: DbClient | null = null;
  let raw: Database.Database | null = null;

  afterEach(() => {
    if (client) clearCurrentDbClient(client);
    client = null;
    raw?.close();
    raw = null;
  });

  function open(clearedAt: number | null = null) {
    raw = new Database(':memory:');
    raw.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, cleared_at INTEGER);
      CREATE TABLE messages (id TEXT PRIMARY KEY, client_id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL,
        content TEXT NOT NULL, created_at INTEGER NOT NULL, rewind_at INTEGER);
    `);
    raw.prepare('INSERT INTO sessions (id, cleared_at) VALUES (?, ?)').run('s1', clearedAt);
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
  function question(requestId: string, content: Record<string, unknown>, createdAt = 100, rewindAt: number | null = null) {
    raw!.prepare('INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(`m${++seq}`, `c${seq}`, 's1', 'ask_user', JSON.stringify({ requestId, questions: [{ question: 'Which week?' }], delivery: 'async', ...content }), createdAt, rewindAt);
  }
  function followUp(requestId: string) {
    raw!.prepare('INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(`m${++seq}`, `question-reply:followup:${requestId}:abc`, 's1', 'user', '"answer"', 200);
  }

  it('counts a card cancelled by the restart until it is followed up', async () => {
    open();
    question('q1', { status: 'cancelled' });
    expect(await hasAnswerableAsyncQuestion('s1')).toBe(true);
    followUp('q1');
    expect(await hasAnswerableAsyncQuestion('s1')).toBe(false);
  });

  it('counts a card still pending, so a slow cancellation never clears the dot early', async () => {
    open();
    question('q1', { status: 'pending' });
    expect(await hasAnswerableAsyncQuestion('s1')).toBe(true);
  });

  it('ignores withdrawn, answered, blocking, rewound and cleared cards', async () => {
    open(150);
    question('q1', { status: 'cancelled', withdrawalReason: 'No longer needed' }, 200);
    question('q2', { status: 'answered' }, 200);
    question('q3', { status: 'cancelled', delivery: undefined }, 200);
    question('q4', { status: 'cancelled' }, 200, 300);
    question('q5', { status: 'cancelled' }, 100);
    expect(await hasAnswerableAsyncQuestion('s1')).toBe(false);
  });

  it('does not treat a follow-up for another card as answering this one', async () => {
    open();
    question('q1', { status: 'cancelled' });
    followUp('q10');
    expect(await hasAnswerableAsyncQuestion('s1')).toBe(true);
  });
});
