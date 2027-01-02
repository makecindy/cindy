import path from 'node:path';

import type Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Message } from '../../../../renderer/lib/ccAgent.types';
import { createBetterSqliteDatabase } from '../../betterSqliteFactory';
import { runMigrationReplay } from '../../migrationRunner';
import * as schema from '../../schema';
import { loadSqliteVec, supportsBundledSqliteVec } from '../../__tests__/sqliteVecTestUtils';
import type { HistoryViewReaderDependencies } from '../historyViewReader';

const h = vi.hoisted(() => ({
  db: null as unknown,
  hydrate: null as HistoryViewReaderDependencies<Message>['hydrate'] | null,
  validate: null as ((sessionId: string, ids: string[]) => Promise<void>) | null,
}));

vi.mock('../../client/current', () => ({
  getDbClient: () => ({ drizzle: h.db }),
  getCurrentDbClientSnapshot: () => undefined,
}));

vi.mock('../historyViewReader', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../historyViewReader')>();
  return {
    ...actual,
    createHistoryViewReader: (deps: HistoryViewReaderDependencies<Message>) => {
      h.hydrate = deps.hydrate;
      h.validate = deps.validate ?? null;
      return actual.createHistoryViewReader(deps);
    },
  };
});

import { createLocalHistoryViewReader } from '../localHistoryViewReader';

type PlannerStats = 'none' | 'analyzed';

let sqlite: Database.Database;
const statements: Array<{ query: string; params: unknown[] }> = [];
const liveRows = new Map<string, Message[]>();

function seed(db: Database.Database): void {
  const addSession = db.prepare(
    `INSERT INTO sessions (id, title, status, source, agent_kind, created_at, updated_at, cleared_at)
     VALUES (?, ?, 'active', 'desktop', 'cc', 1, 1, ?)`,
  );
  const addMessage = db.prepare(
    `INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at)
     VALUES (?, ?, ?, ?, '""', ?, ?)`,
  );
  const roles = ['user', 'assistant', 'tool_use', 'tool_result'];
  db.transaction(() => {
    addSession.run('task', 'task', null);
    addSession.run('cleared', 'cleared', 1_100);
    addSession.run('other', 'other', null);
    for (let index = 0; index < 400; index++) {
      addMessage.run(`m-${index}`, `c-${index}`, 'task', roles[index % 4], 1_000 + index, index === 5 ? 0 : null);
    }
    for (let index = 0; index < 200; index++) {
      addMessage.run(`cm-${index}`, `cc-${index}`, 'cleared', roles[index % 4], 1_000 + index, null);
    }
    addMessage.run('x-0', 'xc-0', 'other', 'user', 1_000, null);
  })();
}

function setPlannerStats(db: Database.Database, stats: PlannerStats): void {
  if (stats === 'analyzed') {
    db.exec('ANALYZE');
  } else {
    for (const table of ['sqlite_stat1', 'sqlite_stat4']) {
      if (db.prepare('SELECT 1 FROM sqlite_master WHERE name = ?').get(table)) db.exec(`DELETE FROM ${table}`);
    }
  }
  db.exec('ANALYZE sqlite_schema');
}

function messageStatements() {
  return statements.filter(statement => statement.query.includes('from "messages"'));
}

function messagePlans(): string[] {
  return messageStatements().map(statement => sqlite
    .prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${statement.query}`)
    .all(...statement.params).map(row => row.detail).join('\n'));
}

function validate(sessionId: string, ids: string[]): Promise<void> {
  if (!h.validate) throw new Error('validate dependency was not wired');
  return h.validate(sessionId, ids);
}

function expectKeyLookupsOnly(plans: string[]): void {
  for (const plan of plans) {
    expect(plan).not.toMatch(/idx_messages_session_created|SCAN messages/);
    expect(plan).toMatch(/SEARCH messages USING INDEX (sqlite_autoindex_messages_1 \(id=\?\)|uniq_messages_session_client \(session_id=\? AND client_id=\?\))/);
  }
  for (const statement of messageStatements()) expect(statement.query).not.toMatch(/\b(or false|false or)\b/);
}

const describeWithDb = supportsBundledSqliteVec ? describe : describe.skip;

describeWithDb('local history view validation', () => {
  beforeAll(() => {
    sqlite = createBetterSqliteDatabase(':memory:');
    loadSqliteVec(sqlite);
    runMigrationReplay(sqlite, { drizzleDir: path.resolve(__dirname, '../../../../../drizzle') });
    seed(sqlite);
    h.db = drizzle(sqlite, { schema, logger: { logQuery: (query, params) => statements.push({ query, params }) } });
    createLocalHistoryViewReader({ running: () => false, live: sessionId => liveRows.get(sessionId) ?? [] });
  });

  afterAll(() => {
    sqlite?.close();
  });

  beforeEach(() => {
    statements.length = 0;
    liveRows.clear();
  });

  describe.each<PlannerStats>(['none', 'analyzed'])('planner stats: %s', (stats) => {
    beforeEach(() => {
      setPlannerStats(sqlite, stats);
      statements.length = 0;
    });

    it('hydrates a full page by message key even with short average sessions', async () => {
      if (!h.hydrate) throw new Error('hydrate dependency was not wired');
      if (stats === 'analyzed') {
        sqlite.exec(`UPDATE sqlite_stat1 SET stat = '1177617 251 1' WHERE idx = 'idx_messages_session_created'`);
        if (sqlite.prepare("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_stat4'").get()) {
          sqlite.exec("DELETE FROM sqlite_stat4 WHERE tbl = 'messages'");
        }
        sqlite.exec('ANALYZE sqlite_schema');
      }
      const ids = Array.from({ length: 100 }, (_, i) => 'm-' + (i + 20));
      const page = await h.hydrate('task', ids);
      expect(new Set(page.map(row => row.id))).toEqual(new Set(ids));
      expectKeyLookupsOnly([messagePlans()[0]]);
      statements.length = 0;
      const cleared = Array.from({ length: 99 }, (_, i) => 'cm-' + (i + 101));
      expect(await h.hydrate('cleared', cleared)).toHaveLength(99);
      expectKeyLookupsOnly([messagePlans()[0]]);
      statements.length = 0;
      await validate('task', ids);
      await validate('cleared', cleared);
      expectKeyLookupsOnly(messagePlans());
      for (const id of ['m-5', 'x-0', 'missing']) {
        await expect(h.hydrate('task', [id])).rejects.toThrow('[NOT_FOUND]');
      }
      await expect(h.hydrate('cleared', ['cm-100'])).rejects.toThrow('[NOT_FOUND]');
    });

    it('checks stored ids through the primary key', async () => {
      await validate('task', ['m-10', 'm-399']);
      expect(messageStatements()).toHaveLength(1);
      const plans = messagePlans();
      expectKeyLookupsOnly(plans);
      expect(plans[0]).toMatch(/sqlite_autoindex_messages_1 \(id=\?\)/);
    });

    it('checks persisted live ids through the session client index', async () => {
      await validate('task', ['history-live:c-10', 'history-live:c-11']);
      const plans = messagePlans();
      expect(plans).toHaveLength(1);
      expectKeyLookupsOnly(plans);
      expect(plans[0]).toMatch(/uniq_messages_session_client \(session_id=\? AND client_id=\?\)/);
    });

    it('checks mixed stored and live ids through both key indexes', async () => {
      await validate('task', ['m-10', 'history-live:c-11']);
      const plans = messagePlans();
      expect(plans).toHaveLength(1);
      expect(plans[0]).toMatch(/MULTI-INDEX OR/);
      expect(plans[0]).toMatch(/sqlite_autoindex_messages_1 \(id=\?\)/);
      expect(plans[0]).toMatch(/uniq_messages_session_client \(session_id=\? AND client_id=\?\)/);
      expect(plans[0]).not.toMatch(/idx_messages_session_created|SCAN messages/);
    });

    it('hides rows up to the session clear point', async () => {
      await validate('cleared', ['cm-150', 'history-live:cc-199']);
      await expect(validate('cleared', ['cm-50'])).rejects.toThrow('[NOT_FOUND]');
      await expect(validate('cleared', ['history-live:cc-50'])).rejects.toThrow('[NOT_FOUND]');
      await expect(validate('cleared', ['cm-150', 'history-live:cc-100'])).rejects.toThrow('[NOT_FOUND]');
    });

    it('splits more than one hundred pending ids into batches', async () => {
      const stored = Array.from({ length: 150 }, (_, index) => `m-${20 + index}`);
      const live = Array.from({ length: 60 }, (_, index) => `history-live:c-${200 + index}`);
      await validate('task', [...stored, ...live]);
      expect(messageStatements()).toHaveLength(3);
      await expect(validate('task', [...stored, 'history-live:c-5', 'm-5'])).rejects.toThrow('[NOT_FOUND]');
    });

    it('accepts in-memory live rows without reading messages', async () => {
      liveRows.set('task', [{
        id: 'history-live:streaming', clientId: 'streaming', sessionId: 'task', role: 'assistant', content: '',
        createdAt: new Date(5_000).toISOString(),
      } as Message]);
      await validate('task', ['history-live:streaming']);
      expect(messageStatements()).toHaveLength(0);
    });

    it.each([
      ['a rewound row', ['m-5']],
      ['a row from another task', ['x-0']],
      ['a missing stored id', ['missing']],
      ['a missing live id', ['history-live:missing']],
      ['a live id from another task', ['m-10', 'history-live:xc-0']],
    ])('rejects %s', async (_label, ids) => {
      await expect(validate('task', ids)).rejects.toThrow('[NOT_FOUND]');
      expectKeyLookupsOnly(messagePlans());
    });

    it('rejects an unknown task before reading messages', async () => {
      await expect(validate('unknown', ['m-10'])).rejects.toThrow('[NOT_FOUND]');
      expect(messageStatements()).toHaveLength(0);
    });
  });

  describe('with the statistics the app collects when it opens the database', () => {
    beforeEach(() => {
      setPlannerStats(sqlite, 'analyzed');
      statements.length = 0;
    });

    it('keeps key lookups when the task has a clear point', async () => {
      await validate('cleared', ['cm-150', 'history-live:cc-199']);
      await validate('cleared', ['cm-151']);
      await validate('cleared', ['history-live:cc-198']);
      expect(messageStatements()).toHaveLength(3);
      expectKeyLookupsOnly(messagePlans());
    });

    it('keeps key lookups for every batch of a long id list', async () => {
      const stored = Array.from({ length: 150 }, (_, index) => `m-${20 + index}`);
      const live = Array.from({ length: 60 }, (_, index) => `history-live:c-${200 + index}`);
      await validate('task', [...stored, ...live]);
      expect(messageStatements()).toHaveLength(3);
      expectKeyLookupsOnly(messagePlans());
    });
  });
});
