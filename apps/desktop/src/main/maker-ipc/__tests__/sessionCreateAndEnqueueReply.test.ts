import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createBetterSqliteDatabase } from '../../localDb/betterSqliteFactory';
import type { DbClient } from '../../localDb/client/DbClient';
import { runMigrationReplay } from '../../localDb/migrationRunner';
import * as schema from '../../localDb/schema';
import { readProjectedSession } from '../../localDb/sessionBatchReads';
import { loadSqliteVec, supportsBundledSqliteVec } from '../../localDb/__tests__/sqliteVecTestUtils';
import {
  createDispatchBackedSessionCreateAndEnqueuePorts,
  runSessionCreateAndEnqueue,
} from '../sessionCreateAndEnqueueCore.js';

const createdAt = Date.parse('2026-01-01T00:00:00.000Z');
const sentAt = Date.parse('2026-01-01T00:00:04.000Z');
const describeWithDb = supportsBundledSqliteVec ? describe : describe.skip;

describeWithDb('create-and-enqueue reply for a stored task', () => {
  let dir: string;
  let db: Database.Database;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'cindy-create-reply-'));
    db = createBetterSqliteDatabase(path.join(dir, 'tasks.db'));
    loadSqliteVec(db);
    runMigrationReplay(db, { drizzleDir: path.resolve(__dirname, '../../../../drizzle') });
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function insertTask(status: string, userSendAt: number | null) {
    db.prepare(
      `INSERT INTO sessions (id, title, status, source, agent_kind, model, workspace_kind, working_dir, user_send_at, created_at, updated_at)
       VALUES ('task-1', 'Task', ?, 'desktop', 'cc', 'claude-sonnet-4-6', 'project', '/workspace/repo', ?, ?, ?)`,
    ).run(status, userSendAt, createdAt, createdAt);
  }

  function send() {
    const orm = drizzle(db, { schema }) as unknown as DbClient['drizzle'];
    return runSessionCreateAndEnqueue({
      id: 'task-1',
      agentKind: 'claude-code',
      model: 'claude-sonnet-4-6',
      workspaceKind: 'project',
      workingDir: '/workspace/repo',
      firstMessage: { clientId: 'client-1', text: 'hello' },
    }, createDispatchBackedSessionCreateAndEnqueuePorts({
      assertOwnerCurrent: vi.fn(),
      modelGroupNoteText: { t: (key) => key, locale: () => 'en', locationName: (id) => id },
      getExistingSession: (id) => readProjectedSession(orm, id),
      getWorktreeProvisioning: () => null,
      hasAcceptedInput: async () => false,
      async dispatchLocal(channel) {
        if (channel !== 'maker:create-session') return {};
        insertTask('active', null);
        return { sessionId: 'task-1', agentKind: 'claude-code', workDir: '/workspace/repo' };
      },
    }));
  }

  it('returns ISO times when the runtime starts right away and reports no task row', async () => {
    expect(await send()).toMatchObject({
      status: 'accepted',
      session: {
        id: 'task-1',
        workingDir: '/workspace/repo',
        userSendAt: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    });
  });

  it.each([
    ['active', 'accepted'],
    ['archived', 'archived'],
  ])('returns ISO times when a retry finds the %s task', async (stored, status) => {
    insertTask(stored, sentAt);

    expect(await send()).toMatchObject({
      status,
      session: {
        id: 'task-1',
        status: stored,
        userSendAt: '2026-01-01T00:00:04.000Z',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    });
  });

  it('still reports a deleted task without its row', async () => {
    insertTask('deleted', sentAt);

    expect(await send()).toEqual({ status: 'deleted', sessionId: 'task-1' });
  });
});
