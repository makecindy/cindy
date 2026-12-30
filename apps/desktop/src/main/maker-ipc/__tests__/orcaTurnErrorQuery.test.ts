import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { messages, sessions } from '../../localDb/schema.js';

const state = vi.hoisted(() => ({ db: null as ReturnType<typeof drizzle> | null }));
vi.mock('../../localDb/client/current.js', () => ({ getDbClient: () => ({ drizzle: state.db }) }));

import { readLatestWorkerTurnError } from '../orcaTurnErrorQuery.js';

const SESSION_ID = 'worker-session-1';

let sqlite: Database.Database;

function createDb(): Database.Database {
  const raw = new Database(':memory:');
  raw.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      cleared_at INTEGER
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      agent_meta TEXT,
      created_at INTEGER NOT NULL,
      rewind_at INTEGER
    );
  `);
  state.db = drizzle(raw, { schema: { messages, sessions } });
  return raw;
}

function seedSession(clearedAt: number | null = null): void {
  sqlite
    .prepare(`INSERT INTO sessions (id, title, cleared_at) VALUES (?, 'Worker', ?)`)
    .run(SESSION_ID, clearedAt);
}

function seedMessage(input: {
  id: string;
  role: string;
  content: unknown;
  agentMeta?: unknown;
  createdAt: number;
  rewindAt?: number | null;
  sessionId?: string;
}): void {
  sqlite
    .prepare(`
      INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at, rewind_at)
      VALUES (@id, @id, @sessionId, @role, @content, @agentMeta, @createdAt, @rewindAt)
    `)
    .run({
      id: input.id,
      sessionId: input.sessionId ?? SESSION_ID,
      role: input.role,
      content: JSON.stringify(input.content),
      agentMeta: input.agentMeta === undefined ? null : JSON.stringify(input.agentMeta),
      createdAt: input.createdAt,
      rewindAt: input.rewindAt ?? null,
    });
}

beforeEach(() => {
  sqlite = createDb();
  seedSession();
});
afterEach(() => sqlite.close());

describe('readLatestWorkerTurnError', () => {
  it('returns the summary while the error row is still the session tail', async () => {
    seedMessage({ id: 'm1', role: 'user', content: 'go', createdAt: 1000 });
    seedMessage({ id: 'e1', role: 'error', content: { message: 'boom' }, createdAt: 1001 });

    await expect(readLatestWorkerTurnError(SESSION_ID)).resolves.toEqual({
      message: 'boom',
      createdAt: 1001,
    });
  });

  it('returns null once a newer message lands after the error row', async () => {
    seedMessage({ id: 'e1', role: 'error', content: { message: 'stale' }, createdAt: 1000 });
    seedMessage({ id: 'm2', role: 'user', content: 'retry', createdAt: 1001 });

    await expect(readLatestWorkerTurnError(SESSION_ID)).resolves.toBeNull();
  });

  it('keeps the error row when only a compactBoundary marker lands after the error', async () => {
    seedMessage({ id: 'e1', role: 'error', content: { message: 'quota exhausted' }, createdAt: 1000 });
    seedMessage({
      id: 'compact:b-1',
      role: 'assistant',
      content: '',
      agentMeta: { compactBoundary: { trigger: 'auto', turnScope: 'background' } },
      createdAt: 1001,
    });

    await expect(readLatestWorkerTurnError(SESSION_ID)).resolves.toEqual({
      message: 'quota exhausted',
      createdAt: 1000,
    });
  });

  it('orders same-millisecond rows by insertion order — error inserted last wins', async () => {
    seedMessage({ id: 'm1', role: 'user', content: 'go', createdAt: 1000 });
    seedMessage({ id: 'e1', role: 'error', content: { message: 'tail-error' }, createdAt: 1000 });

    await expect(readLatestWorkerTurnError(SESSION_ID)).resolves.toMatchObject({
      message: 'tail-error',
      createdAt: 1000,
    });
  });

  it('orders same-millisecond rows by insertion order — error inserted first loses', async () => {
    seedMessage({ id: 'e1', role: 'error', content: { message: 'stale-error' }, createdAt: 1000 });
    seedMessage({ id: 'm2', role: 'user', content: 'go', createdAt: 1000 });

    await expect(readLatestWorkerTurnError(SESSION_ID)).resolves.toBeNull();
  });

  it('ignores an error row that was itself rewound', async () => {
    seedMessage({
      id: 'e1',
      role: 'error',
      content: { message: 'boom' },
      createdAt: 1000,
      rewindAt: 2000,
    });

    await expect(readLatestWorkerTurnError(SESSION_ID)).resolves.toBeNull();
  });

  it('keeps the error row when only the later row was rewound', async () => {
    seedMessage({ id: 'e1', role: 'error', content: { message: 'boom' }, createdAt: 1000 });
    seedMessage({
      id: 'm2',
      role: 'user',
      content: 'gone',
      createdAt: 1001,
      rewindAt: 2000,
    });

    await expect(readLatestWorkerTurnError(SESSION_ID)).resolves.toMatchObject({
      message: 'boom',
    });
  });

  it('excludes an error row at sessions.cleared_at', async () => {
    sqlite.prepare(`UPDATE sessions SET cleared_at = 1000 WHERE id = ?`).run(SESSION_ID);
    seedMessage({ id: 'e1', role: 'error', content: { message: 'before clear' }, createdAt: 1000 });

    await expect(readLatestWorkerTurnError(SESSION_ID)).resolves.toBeNull();
  });

  it('includes an error row strictly after sessions.cleared_at', async () => {
    sqlite.prepare(`UPDATE sessions SET cleared_at = 1000 WHERE id = ?`).run(SESSION_ID);
    seedMessage({ id: 'e2', role: 'error', content: { message: 'after clear' }, createdAt: 1001 });

    await expect(readLatestWorkerTurnError(SESSION_ID)).resolves.toMatchObject({
      message: 'after clear',
    });
  });

  it('still reports a dismissed error (deliberate divergence from the red-dot query)', async () => {
    seedMessage({
      id: 'e1',
      role: 'error',
      content: { message: 'boom', dismissed: true },
      createdAt: 1000,
    });

    await expect(readLatestWorkerTurnError(SESSION_ID)).resolves.toMatchObject({
      message: 'boom',
    });
  });

  it('returns null when the error content is not valid JSON', async () => {
    sqlite
      .prepare(`
        INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at)
        VALUES ('e1', 'e1', ?, 'error', 'not json', 1000, NULL)
      `)
      .run(SESSION_ID);

    await expect(readLatestWorkerTurnError(SESSION_ID)).resolves.toBeNull();
  });

  it('never reads another session error row', async () => {
    seedMessage({ id: 'e1', role: 'error', content: { message: 'mine' }, createdAt: 1000 });
    seedMessage({
      id: 'e2',
      role: 'error',
      content: { message: 'other' },
      createdAt: 2000,
      sessionId: 'other-session',
    });

    await expect(readLatestWorkerTurnError(SESSION_ID)).resolves.toMatchObject({
      message: 'mine',
    });
  });
});
