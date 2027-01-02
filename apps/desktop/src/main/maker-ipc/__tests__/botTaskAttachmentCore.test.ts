import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DbClient } from '../../localDb/client/DbClient.js';
import * as schema from '../../localDb/schema.js';
import { setTaskBotAttachment } from '../botTaskAttachmentCore.js';
import { attachedSessionIds, readTaskResponsibilities, setTaskResponsibility } from '../botTaskResponsibility.js';

vi.mock('../../device-link/crossProcessLock.js', () => ({
  withCrossProcessLock: async (_file: string, _options: unknown, run: (lock: { held: true }) => unknown) =>
    run({ held: true }),
}));

let raw: Database.Database;
let client: DbClient;
let tempDir: string;
let root: string;

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bot-task-attach-'));
  root = path.join(tempDir, 'owners', 'owner-1');
  await fs.mkdir(root, { recursive: true });
  raw = new Database(':memory:');
  for (const table of [schema.sessions, schema.botProfiles, schema.botSessionLinks, schema.botDelegations]) {
    raw.exec(
      `CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table))
        .map((column) => `"${column.name}" ${column.getSQLType()}`)
        .join(',')})`,
    );
  }
  const now = Date.now();
  raw
    .prepare('INSERT INTO bot_profiles (id, display_name, status, hidden_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('teacher', '教师工作台', 'active', null, now, now);
  raw
    .prepare('INSERT INTO bot_profiles (id, display_name, status, hidden_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('reviewer', '代码审校', 'paused', null, now, now);
  raw
    .prepare('INSERT INTO bot_profiles (id, display_name, status, hidden_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('archived-bot', 'Archived Bot', 'archived', null, now, now);

  const insertSession = raw.prepare(`
    INSERT INTO sessions (id, title, status, source, workspace_kind, working_dir, project_dir, created_at, updated_at, created_by_session, side_chat_promoted)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
  `);
  insertSession.run('plain-1', 'Dev group 1', 'active', 'desktop', 'project', '/repo/scan4score', '/repo/scan4score', now, now, null);
  insertSession.run('plain-2', 'Dev group 2', 'archived', 'plugin', 'project', '/repo/scan4score', '/repo/scan4score', now, now, null);
  insertSession.run('bot-chat', 'Bot main', 'active', 'bot', 'dialogue', null, null, now, now, null);
  insertSession.run('delegated-1', 'Bot child', 'active', 'desktop', 'project', '/repo/app', '/repo/app', now, now,
    JSON.stringify({ kind: 'session', sessionId: 'bot-chat', botId: 'reviewer' }));
  insertSession.run('bot-workspace-task', 'Workspace task', 'active', 'desktop', 'project',
    path.join(root, 'bots', 'teacher', 'workspace'), path.join(root, 'bots', 'teacher', 'workspace'), now, now, null);

  raw
    .prepare('INSERT INTO bot_session_links (id, bot_id, session_id, role, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('l1', 'teacher', 'bot-chat', 'canonical', now);

  client = { drizzle: drizzle(raw, { schema }) } as unknown as DbClient;
});

afterEach(async () => {
  raw.close();
  await fs.rm(tempDir, { recursive: true, force: true });
});

describe('setTaskBotAttachment', () => {
  it('attaches existing active and archived ordinary tasks, transfers between partners, and detaches cleanly', async () => {
    const notified: string[] = [];
    const first = await setTaskBotAttachment(
      { client, userDataDir: root, assertCurrent: () => {}, notifyBotChanged: (id) => notified.push(id) },
      { sessionIds: ['plain-1', 'plain-2'], botId: 'teacher' },
    );
    expect(first).toEqual({
      ok: true,
      botId: 'teacher',
      updatedSessionIds: ['plain-1', 'plain-2'],
      unchangedSessionIds: [],
      affectedBotIds: ['teacher'],
    });
    expect(notified).toEqual(['teacher']);
    expect(attachedSessionIds(await readTaskResponsibilities(root, 'teacher'))).toEqual(['plain-1', 'plain-2']);

    const idempotent = await setTaskBotAttachment(
      { client, userDataDir: root, assertCurrent: () => {}, notifyBotChanged: (id) => notified.push(id) },
      { sessionIds: ['plain-1'], botId: 'teacher' },
    );
    expect(idempotent).toEqual({
      ok: true,
      botId: 'teacher',
      updatedSessionIds: [],
      unchangedSessionIds: ['plain-1'],
      affectedBotIds: [],
    });

    notified.length = 0;
    const transferred = await setTaskBotAttachment(
      { client, userDataDir: root, assertCurrent: () => {}, notifyBotChanged: (id) => notified.push(id) },
      { sessionIds: ['plain-1'], botId: 'reviewer' },
    );
    expect(transferred).toEqual({
      ok: true,
      botId: 'reviewer',
      updatedSessionIds: ['plain-1'],
      unchangedSessionIds: [],
      affectedBotIds: ['reviewer', 'teacher'],
    });
    expect(notified).toEqual(['reviewer', 'teacher']);
    expect(attachedSessionIds(await readTaskResponsibilities(root, 'teacher'))).toEqual(['plain-2']);
    expect(attachedSessionIds(await readTaskResponsibilities(root, 'reviewer'))).toEqual(['plain-1']);

    notified.length = 0;
    const detached = await setTaskBotAttachment(
      { client, userDataDir: root, assertCurrent: () => {}, notifyBotChanged: (id) => notified.push(id) },
      { sessionIds: ['plain-1', 'plain-2'], botId: null },
    );
    expect(detached).toEqual({
      ok: true,
      botId: null,
      updatedSessionIds: ['plain-1', 'plain-2'],
      unchangedSessionIds: [],
      affectedBotIds: ['reviewer', 'teacher'],
    });
    expect(attachedSessionIds(await readTaskResponsibilities(root, 'teacher'))).toEqual([]);
    expect(attachedSessionIds(await readTaskResponsibilities(root, 'reviewer'))).toEqual([]);
  });

  it('rejects ineligible targets, remote IDs, archived bots, and tasks created by another partner', async () => {
    await expect(setTaskBotAttachment(
      { client, userDataDir: root, assertCurrent: () => {} },
      { sessionIds: ['dev-1::plain-1'], botId: 'teacher' },
    )).resolves.toMatchObject({ ok: false, errorCode: 'REMOTE_UNSUPPORTED' });

    await expect(setTaskBotAttachment(
      { client, userDataDir: root, assertCurrent: () => {} },
      { sessionIds: ['plain-1'], botId: 'archived-bot' },
    )).resolves.toMatchObject({ ok: false, errorCode: 'BOT_UNAVAILABLE' });

    await expect(setTaskBotAttachment(
      { client, userDataDir: root, assertCurrent: () => {} },
      { sessionIds: ['bot-chat'], botId: 'teacher' },
    )).resolves.toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_TARGET' });

    await expect(setTaskBotAttachment(
      { client, userDataDir: root, assertCurrent: () => {} },
      { sessionIds: ['bot-workspace-task'], botId: 'teacher' },
    )).resolves.toMatchObject({ ok: false, errorCode: 'TASK_IN_BOT_WORKSPACE' });

    await expect(setTaskBotAttachment(
      { client, userDataDir: root, assertCurrent: () => {} },
      { sessionIds: ['delegated-1'], botId: 'teacher' },
    )).resolves.toMatchObject({ ok: false, errorCode: 'TASK_CREATED_BY_BOT' });

    await setTaskResponsibility(root, 'reviewer', 'plain-1', true, () => {}, { created: true });
    await expect(setTaskBotAttachment(
      { client, userDataDir: root, assertCurrent: () => {} },
      { sessionIds: ['plain-1'], botId: null },
    )).resolves.toMatchObject({ ok: false, errorCode: 'TASK_CREATED_BY_BOT' });
  });
});
