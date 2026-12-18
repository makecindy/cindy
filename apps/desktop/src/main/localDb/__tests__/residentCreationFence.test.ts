import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { describe, expect, it } from 'vitest';

import * as schema from '../schema.js';
import { createDbClientForHandle } from '../client/createDbClientForHandle.js';
import { residentCreationFence } from '../residentCreationFence.js';
import { OwnerSessionStorage } from '../sessionStorageAdapter.js';

describe('resident session creation fence', () => {
  it('rejects a generation replaced before the real SQLite insertion', async () => {
    const sqlite = new Database(':memory:');
    sqlite.exec(`CREATE TABLE schedules (id TEXT PRIMARY KEY, resident_lease TEXT, status TEXT DEFAULT \'active\', expire_at INTEGER);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, working_dir TEXT, workspace_kind TEXT, project_dir TEXT,
        model TEXT, provider_id TEXT, effort TEXT, permission_mode TEXT, fast_mode INTEGER, plan_mode_enabled INTEGER,
        status TEXT, sdk_session_id TEXT, agent_kind TEXT, parent_session_id TEXT, remote_host_id TEXT,
        agent_device_id TEXT, source TEXT, hidden_at INTEGER, created_at INTEGER, updated_at INTEGER);`);
    sqlite.prepare('INSERT INTO schedules (id, resident_lease) VALUES (?, ?)').run('schedule', JSON.stringify({ generation: 1, state: 'ready' }));
    const client = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite, { schema }) });
    let proceed!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { proceed = resolve; });
    const storage = new OwnerSessionStorage({ db: () => ({
      ...client,
      exec: async (sql, params, preSend) => { entered(); await gate; return client.exec(sql, params, preSend); },
    }) });
    try {
      const create = residentCreationFence.run({ scheduleId: 'schedule', generation: 1 }, () => storage.create({
        id: 'task', agentKind: 'codex', workDir: '/project', title: 'test', model: 'model',
      }));
      const rejected = expect(create).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      await waiting;
      sqlite.prepare('UPDATE schedules SET resident_lease = ? WHERE id = ?').run(JSON.stringify({ generation: 2, state: 'ready' }), 'schedule');
      proceed();
      await rejected;
      expect(sqlite.prepare('SELECT id FROM sessions').all()).toEqual([]);
      await residentCreationFence.run({ scheduleId: 'schedule', generation: 2 }, () => storage.create({
        id: 'task', agentKind: 'codex', workDir: '/project', title: 'test', model: 'model',
      }));
      expect(sqlite.prepare('SELECT id, status, model FROM sessions').all()).toEqual([{ id: 'task', status: 'active', model: 'model' }]);
      const controller = new AbortController();
      const abortingStorage = new OwnerSessionStorage({ db: () => ({
        ...client,
        exec: async (sql, params, preSend) => {
          const result = await client.exec(sql, params, preSend);
          controller.abort();
          return result;
        },
      }) });
      await expect(residentCreationFence.run({ scheduleId: 'schedule', generation: 2, signal: controller.signal }, () => abortingStorage.create({
        id: 'committed', agentKind: 'codex', workDir: '/project', title: 'test', model: 'model',
      }))).rejects.toMatchObject({ name: 'AbortError' });
      expect(sqlite.prepare('SELECT id FROM sessions WHERE id = ?').get('committed')).toEqual({ id: 'committed' });
    } finally {
      await client.dispose();
      sqlite.close();
    }
  });
});
