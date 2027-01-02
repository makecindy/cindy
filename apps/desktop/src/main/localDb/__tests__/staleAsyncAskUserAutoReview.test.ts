import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { readAutoReviewProjectionTransaction } from '../autoReviewProjection.js';
import { reconcileStaleAsyncAskUserRows } from '../staleAsyncAskUserReconcile.js';

const migration = fs.readFileSync(path.resolve('drizzle/0122_auto_review_projections.sql'), 'utf8');
const databases: Database.Database[] = [];
afterEach(() => {
  databases.splice(0).forEach((db) => db.close());
});

function open() {
  const db = new Database(':memory:');
  databases.push(db);
  db.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, cleared_at INTEGER);
    CREATE TABLE messages(id TEXT PRIMARY KEY, session_id TEXT, client_id TEXT, role TEXT,
      content TEXT, created_at INTEGER, agent_meta TEXT, rewind_at INTEGER);
    CREATE INDEX idx_messages_session_visible ON messages(session_id, created_at)
      WHERE role IN ('user', 'assistant') AND rewind_at IS NULL;
    CREATE INDEX idx_messages_session_authority ON messages(session_id, created_at)
      WHERE role IN ('user', 'ask_user', 'plan_review') AND rewind_at IS NULL;
    INSERT INTO sessions(id) VALUES ('lead'),('worker');`);
  db.exec(migration);
  const companion = fs.readFileSync(path.resolve('drizzle/scripts/0122_auto_review_projections.ts'), 'utf8');
  const module = { exports: {} as { run?: (db: Database.Database) => void } };
  new Function('module', companion)(module);
  module.exports.run!(db);
  return db;
}

function addUser(db: Database.Database, id: string, at: number, text: string) {
  db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?,NULL)').run(
    id, 'worker', id, 'user', JSON.stringify({ text }), at,
    JSON.stringify({ delivery: 'turn', autoReviewUserText: text }),
  );
}

function addPendingAsync(db: Database.Database, id: string, at: number) {
  db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?,NULL)').run(
    id, 'worker', id, 'ask_user',
    JSON.stringify({
      requestId: `async-question:${id}`,
      delivery: 'async',
      questions: [{ question: 'Continue?' }],
      status: 'pending',
      answers: null,
    }),
    at,
    JSON.stringify({ autoReviewUserText: { kind: 'pending' } }),
  );
}

function read(db: Database.Database) {
  return readAutoReviewProjectionTransaction(db, { sessionId: 'worker', leadId: 'lead' });
}

describe('startup reconciliation of stale async ask_user rows and auto-review intent', () => {
  it('keeps user intent when multiple stale async cards are cancelled with one timestamp', () => {
    const db = open();
    addUser(db, 'u1', 1, '只读检查，不要修改文件');
    addPendingAsync(db, 'q1', 2);
    addPendingAsync(db, 'q2', 3);
    expect(read(db).sessionIntent).toBe('只读检查，不要修改文件');

    expect(reconcileStaleAsyncAskUserRows(db, 123456)).toBe(2);
    expect(read(db).sessionIntent).toBe('只读检查，不要修改文件');
    expect(read(db).reviewIntent).toBe('只读检查，不要修改文件');

    addUser(db, 'u2', 123457, '允许运行测试');
    const expected = {
      earlierUserMessages: ['只读检查，不要修改文件'],
      currentUserMessage: '允许运行测试',
    };
    expect(read(db).sessionIntent).toEqual(expected);
    expect(read(db).reviewIntent).toEqual(expected);

    db.prepare("UPDATE auto_review_projections SET payload='{}'").run();
    expect(read(db).sessionIntent).toEqual(expected);
    expect(read(db).reviewIntent).toEqual(expected);
  });

  it('rebuilds a persisted version 6 cache that already recorded the empty-text ambiguity', () => {
    const db = open();
    addUser(db, 'u1', 1, '只读检查，不要修改文件');
    addPendingAsync(db, 'q1', 2);
    addPendingAsync(db, 'q2', 3);
    expect(reconcileStaleAsyncAskUserRows(db, 123456)).toBe(2);
    db.prepare('INSERT INTO auto_review_projections VALUES (?,?,?,?,?,?)').run(
      'worker', 'lead', 1, 1, 6,
      JSON.stringify({
        sessionIntent: '',
        reviewIntent: {
          earlierUserMessages: [],
          currentUserMessage: '只读检查，不要修改文件',
          historyOmitted: true as const,
        },
        reviewUnverified: true,
        sessionAmbiguous: true,
        lastEventAt: 123456,
      }),
    );

    expect(read(db).sessionIntent).toBe('只读检查，不要修改文件');
    expect(read(db).reviewIntent).toBe('只读检查，不要修改文件');

    addUser(db, 'u2', 123457, '允许运行测试');
    const expected = {
      earlierUserMessages: ['只读检查，不要修改文件'],
      currentUserMessage: '允许运行测试',
    };
    expect(read(db).sessionIntent).toEqual(expected);
    expect(read(db).reviewIntent).toEqual(expected);
  });
});
