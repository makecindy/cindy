import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DbClient } from '../client/DbClient.js';
import { createDrizzleProxy } from '../client/drizzleProxy.js';
import { dispatch } from '../worker/dispatcher.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../client/current.js';
import {
  claimOwnedProvisionalSession,
  configureProvisionalSessions,
  deleteUnsentSessionRow,
  isProvisionalSession,
  markProvisionalSession,
  removeEmptyDialogueDir,
  resetProvisionalSessionsForTest,
  sweepLeftoverProvisionalSessions,
} from '../provisionalSessions.js';
import * as schema from '../schema.js';

describe('provisional sessions', () => {
  let rawDb: Database.Database | null = null;
  let detach: (() => void) | null = null;
  let userData = '';

  beforeEach(() => {
    resetProvisionalSessionsForTest();
    userData = fs.mkdtempSync(path.join(os.tmpdir(), 'provisional-sessions-'));
  });

  afterEach(() => {
    detach?.();
    detach = null;
    rawDb?.close();
    rawDb = null;
    fs.rmSync(userData, { recursive: true, force: true });
  });

  function openDb(file = ':memory:', beforeSql?: (value: string) => void): Database.Database {
    const db = new Database(file);
    rawDb = db;
    db.pragma('foreign_keys = ON');
    if (file !== ':memory:') db.pragma('journal_mode = WAL');
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        workspace_kind TEXT,
        working_dir TEXT,
        user_send_at INTEGER
      );
      CREATE TABLE messages (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE
      );
      CREATE INDEX idx_messages_session_created ON messages(session_id);
    `);
    const client = {
      query: async () => [],
      queryOne: async () => undefined,
      exec: async () => ({ changes: 0 }) as never,
      tx: async () => {
        throw new Error('unused');
      },
      drizzle: beforeSql ? createDrizzleProxy({
        async send<R>(op: string, args: unknown): Promise<R> {
          beforeSql((args as { sql: string }).sql);
          return await dispatch(op, args, db) as R;
        },
      }) : drizzle(db, { schema }),
      vecAvailable: false,
      dispose: async () => {},
    } as DbClient;
    setCurrentDbClient(client, 'user-a');
    detach = () => clearCurrentDbClient(client);
    return db;
  }

  const rowExists = (db: Database.Database, id: string) =>
    !!db.prepare('SELECT id FROM sessions WHERE id = ?').get(id);

  it('remembers unsent tasks across a restart and deletes the ones that were never sent', async () => {
    configureProvisionalSessions(userData);
    const dialogueDir = path.join(userData, 'dialogues', 'unsent');
    markProvisionalSession('unsent', 1_000, dialogueDir);
    markProvisionalSession('sent-later', 1_000);
    markProvisionalSession('explicit', 1_000);
    expect(isProvisionalSession('unsent')).toBe(true);

    resetProvisionalSessionsForTest();
    const db = openDb();
    fs.mkdirSync(dialogueDir, { recursive: true });
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run('unsent', 'dialogue', dialogueDir, null);
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run('sent-later', 'project', '/repo', 2_000);
    const explicitDir = path.join(userData, 'elsewhere', 'explicit');
    fs.mkdirSync(explicitDir, { recursive: true });
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run('explicit', 'dialogue', explicitDir, null);
    configureProvisionalSessions(userData);
    expect(isProvisionalSession('unsent')).toBe(true);
    await expect(sweepLeftoverProvisionalSessions(5_000)).resolves.toEqual(['unsent', 'explicit']);
    expect(fs.existsSync(explicitDir)).toBe(true);
    expect(isProvisionalSession('unsent')).toBe(false);

    expect(rowExists(db, 'unsent')).toBe(false);
    expect(fs.existsSync(dialogueDir)).toBe(false);
    expect(rowExists(db, 'sent-later')).toBe(true);
    expect(fs.existsSync(path.join(userData, 'provisional-sessions.json'))).toBe(false);
  });

  it('keeps entries of another account until that account sweeps them', async () => {
    configureProvisionalSessions(userData);
    markProvisionalSession('other-account', 1_000);
    resetProvisionalSessionsForTest();
    openDb();
    configureProvisionalSessions(userData);
    await sweepLeftoverProvisionalSessions(2_000);
    const saved = JSON.parse(fs.readFileSync(path.join(userData, 'provisional-sessions.json'), 'utf8'));
    expect(saved.entries.map((entry: { id: string }) => entry.id)).toEqual(['other-account']);
  });

  it('after an account switch, leaves the old account\'s unsent task for that account to clean up', async () => {
    configureProvisionalSessions(userData);
    openDb();
    markProvisionalSession('from-a', 1_000);
    detach?.();
    openDb();
    expect(claimOwnedProvisionalSession('from-a')).toBe('foreign');
    expect(isProvisionalSession('from-a')).toBe(true);
    const saved = JSON.parse(fs.readFileSync(path.join(userData, 'provisional-sessions.json'), 'utf8'));
    expect(saved.entries.map((entry: { id: string }) => entry.id)).toEqual(['from-a']);
  });

  it('only hard-deletes a task that is still unsent and has no messages', async () => {
    const db = openDb();
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run('empty', 'project', '/repo', null);
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run('has-message', 'project', '/repo', null);
    db.prepare('INSERT INTO messages VALUES (?, ?)').run('m1', 'has-message');
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run('sent', 'project', '/repo', 10);

    await expect(deleteUnsentSessionRow('empty')).resolves.toMatchObject({ workingDir: '/repo' });
    await expect(deleteUnsentSessionRow('has-message')).resolves.toBeNull();
    await expect(deleteUnsentSessionRow('sent')).resolves.toBeNull();
    await expect(deleteUnsentSessionRow('missing')).resolves.toBeNull();
    expect(rowExists(db, 'empty')).toBe(false);
    expect(rowExists(db, 'has-message')).toBe(true);
    expect(rowExists(db, 'sent')).toBe(true);
  });

  it.each(['message', 'send marker'] as const)('does not sweep a draft when a %s is committed before deletion', async (write) => {
    const onSwept = vi.fn();
    const dialogueDir = path.join(userData, 'dialogues', 'late-input');
    configureProvisionalSessions(userData);
    markProvisionalSession('late-input', 1_000, dialogueDir);
    resetProvisionalSessionsForTest();

    const file = path.join(userData, 'fixture.sqlite');
    let beforeDelete = () => {};
    const db = openDb(file, (statement) => {
      if (statement.startsWith('delete from "sessions"')) beforeDelete();
    });
    fs.mkdirSync(dialogueDir, { recursive: true });
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?)').run('late-input', 'dialogue', dialogueDir, null);
    configureProvisionalSessions(userData, { onSwept });

    const writer = new Database(file);
    try {
      beforeDelete = () => {
        if (write === 'message') {
          writer.prepare('INSERT INTO messages VALUES (?, ?)').run('late-message', 'late-input');
        } else {
          writer.prepare('UPDATE sessions SET user_send_at = ? WHERE id = ?').run(2_000, 'late-input');
        }
      };
      const removed = await sweepLeftoverProvisionalSessions(5_000);
      expect({
        removed,
        session: db.prepare('SELECT id, user_send_at FROM sessions WHERE id = ?').get('late-input'),
        message: db.prepare('SELECT id FROM messages WHERE session_id = ?').get('late-input'),
        directoryExists: fs.existsSync(dialogueDir),
        sweptEvents: onSwept.mock.calls,
      }).toEqual({
        removed: [],
        session: { id: 'late-input', user_send_at: write === 'send marker' ? 2_000 : null },
        message: write === 'message' ? { id: 'late-message' } : undefined,
        directoryExists: true,
        sweptEvents: [],
      });
    } finally {
      writer.close();
    }
  });

  it('leaves a dialogue folder alone once something was written into it', async () => {
    const dir = path.join(userData, 'dialogues', 'task-1');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'notes.md'), 'x');
    removeEmptyDialogueDir('task-1', dir);
    expect(fs.existsSync(dir)).toBe(true);
    const shared = path.join(userData, 'shared');
    fs.mkdirSync(shared);
    removeEmptyDialogueDir('task-1', shared);
    expect(fs.existsSync(shared)).toBe(true);
  });
});
