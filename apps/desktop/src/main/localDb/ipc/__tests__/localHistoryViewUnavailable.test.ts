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

  it.each([true, false])('keeps the live reply when an older batch fills the budget (lazyDetails=%s)', async (lazyDetails) => {
    const count = lazyDetails ? 1000 : 100;
    const insert = sqlite.prepare(`INSERT INTO messages (id, client_id, session_id, role, content, created_at)
      VALUES (?, ?, 'oversized-task', ?, '"recent"', ?)`);
    for (let i = 0; i < count; i++) {
      insert.run(`new-${i}`, `recent-${i}`, i % (count / 4) === 0 ? 'user' : 'thinking', 2000 + i);
    }
    const reader = createLocalHistoryViewReader({
      running: () => true,
      live: () => [{
        id: 'history-live:reply', clientId: 'reply', sessionId: 'oversized-task', role: 'assistant',
        content: 'x'.repeat(110_000), agentMeta: null, toolUseId: null,
        createdAt: new Date(3000).toISOString(),
      }],
    });
    const page = await reader.page('oversized-task', undefined, lazyDetails);
    expect(page.nextCursor).toBe('new-0');
    expect(page.items).toHaveLength(9);
    expect(page.items.at(-1)).toMatchObject({ type: 'messages', messages: [{ id: 'history-live:reply' }] });
    expect(h.warn).not.toHaveBeenCalled();
  });

  it('includes live thinking when the first outline batch exceeds the budget', async () => {
    sqlite.exec("UPDATE messages SET role = 'user', agent_meta = NULL WHERE id = 'm-190'");
    const reader = createLocalHistoryViewReader({
      running: () => true,
      live: () => [{
        id: 'history-live:block', clientId: 'block', sessionId: 'oversized-task', role: 'thinking',
        content: { kind: 'thinking', text: 'x'.repeat(110_000), durationMs: 0 },
        agentMeta: null, toolUseId: null, createdAt: new Date(2000).toISOString(),
      }],
    });
    const page = await reader.page('oversized-task', undefined, true, { workLines: true });
    expect(page.nextCursor).toBe('m-190');
    expect(page.items.at(-1)).toMatchObject({
      type: 'work', summary: { firstMessageId: 'm-191', lastMessageId: 'history-live:block', isStreaming: true },
    });
    expect(h.warn).not.toHaveBeenCalled();
  });

  it('pages one unfinished turn from the database past the scan budget', async () => {
    sqlite.exec("UPDATE messages SET role = 'user', agent_meta = NULL WHERE id = 'm-0'");
    const reader = createLocalHistoryViewReader({ running: () => true, live: () => [] });
    const ranges: [number, number][] = [];
    let before: string | undefined;
    do {
      const page = await reader.page('oversized-task', before, true);
      const order = (id: string) => Number(id.slice(2));
      ranges.unshift(...page.items.map((item): [number, number] => item.type === 'messages'
        ? [order(item.messages[0].id), order(item.messages.at(-1)!.id)]
        : [order(item.summary.firstMessageId), order(item.summary.lastMessageId)]));
      before = page.nextCursor ?? undefined;
      expect(ranges.length).toBeLessThan(20);
    } while (before);
    expect(ranges[0][0]).toBe(0);
    expect(ranges.at(-1)![1]).toBe(199);
    ranges.slice(1).forEach(([first], index) => expect(first).toBe(ranges[index][1] + 1));
    expect(h.warn).not.toHaveBeenCalled();
  });

  it('logs the reason once a minute for each direction', async () => {
    const oversized = JSON.stringify({ padding: 'x'.repeat(8 * 1024 * 1024) });
    sqlite.prepare("UPDATE messages SET agent_meta = ? WHERE id IN ('m-189', 'm-199')").run(oversized);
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
