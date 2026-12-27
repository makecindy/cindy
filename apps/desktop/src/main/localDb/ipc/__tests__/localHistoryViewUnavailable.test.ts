import path from 'node:path';

import type Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createBetterSqliteDatabase } from '../../betterSqliteFactory';
import { runMigrationReplay } from '../../migrationRunner';
import * as schema from '../../schema';
import { loadSqliteVec, supportsBundledSqliteVec } from '../../__tests__/sqliteVecTestUtils';

const h = vi.hoisted(() => ({
  db: null as unknown,
  query: null as ((sql: string, params?: unknown[]) => Promise<unknown[]>) | null,
  warn: vi.fn(),
}));

vi.mock('../../client/current', () => ({
  getDbClient: () => ({ drizzle: h.db }),
  getCurrentDbClientSnapshot: () => ({ clientEpoch: 1, client: { query: h.query } }),
}));
vi.mock('../../../logger', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../logger')>(),
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: h.warn, error: vi.fn() }),
}));

import { createLocalHistoryViewReader } from '../localHistoryViewReader';

const describeWithDb = supportsBundledSqliteVec ? describe : describe.skip;

describeWithDb('history pages that cannot be served', () => {
  let sqlite: Database.Database;

  beforeEach(() => {
    sqlite = createBetterSqliteDatabase(':memory:');
    loadSqliteVec(sqlite);
    runMigrationReplay(sqlite, { drizzleDir: path.resolve(__dirname, '../../../../../drizzle') });
    h.db = drizzle(sqlite, { schema });
    h.query = async (sql, params = []) => sqlite.prepare(sql).all(...params);
    sqlite.prepare(`INSERT INTO sessions (id, title, status, source, agent_kind, created_at, updated_at)
      VALUES ('oversized-task', 'private title', 'active', 'desktop', 'cc', 1, 1)`).run();
    const addMessage = sqlite.prepare(`INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at)
      VALUES (?, ?, 'oversized-task', 'thinking', '"private text"', ?, ?)`);
    const agentMeta = JSON.stringify({ padding: 'x'.repeat(100_000) });
    for (let index = 0; index < 200; index++) addMessage.run(`m-${index}`, `c-${index}`, agentMeta, 1_000 + index);
    h.warn.mockClear();
    vi.useFakeTimers({ toFake: ['Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
    sqlite.close();
  });

  it('reuses a complete latest page and pages through large turns within the scan budget', async () => {
    sqlite.exec("UPDATE messages SET role = 'user', agent_meta = NULL WHERE created_at % 10 = 0");
    const importBeforeList = vi.fn(async () => {});
    const reader = createLocalHistoryViewReader({ running: () => false, live: () => [], importBeforeList });
    const latest = () => reader.page('oversized-task', undefined, true);
    let page = await latest();
    expect(page.hasMore).toBe(true);
    vi.advanceTimersByTime(5_000);
    expect(await latest()).toEqual(page);
    expect(importBeforeList).toHaveBeenCalledTimes(1);

    const ids: string[] = [];
    for (;;) {
      ids.unshift(...page.items.flatMap(item => item.type === 'messages'
        ? item.messages.map(message => message.id)
        : [item.summary.firstMessageId, item.summary.lastMessageId]));
      if (!page.hasMore) break;
      expect(page.nextCursor).toBe(ids[0]);
      expect(ids.length).toBeLessThan(60);
      page = await reader.page('oversized-task', page.nextCursor!, true);
    }
    expect(ids).toEqual(Array.from({ length: 20 }, (_, turn) =>
      [0, 1, 9].map(offset => `m-${turn * 10 + offset}`)).flat());
    expect(h.warn).not.toHaveBeenCalled();
  });

  it('logs the reason once a minute for each direction', async () => {
    const reader = createLocalHistoryViewReader({ running: () => false, live: () => [] });
    const readPage = (before?: string) => expect(reader.page('oversized-task', before, true))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    const logged = (read: string) => ['history page unavailable',
      { sessionRef: 'oversize', read, code: 'UNSUPPORTED_CAPABILITY', reason: 'scan-budget' }];

    await readPage();
    await readPage('m-190');
    vi.advanceTimersByTime(59_999);
    await readPage();
    expect(h.warn.mock.calls).toEqual([logged('latest'), logged('older')]);

    vi.advanceTimersByTime(1);
    await readPage();
    expect(h.warn.mock.calls.slice(2)).toEqual([logged('latest')]);
  });

  it('does not log a page whose anchor is gone', async () => {
    const reader = createLocalHistoryViewReader({ running: () => false, live: () => [] });
    await expect(reader.page('oversized-task', 'deleted', true)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(h.warn).not.toHaveBeenCalled();
  });
});
