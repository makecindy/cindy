import path from 'node:path';

import type Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createBetterSqliteDatabase } from '../betterSqliteFactory';
import { searchChatHistoryHybrid } from '../chatHistorySearch';
import type { DbClient } from '../client/DbClient';
import { searchConversations } from '../conversationSearch';
import { regenerateTitleMaterial } from '../latestMessageText';
import { runMigrationReplay } from '../migrationRunner';
import { registerCjkSeg } from '../registerCjkSeg';
import * as schema from '../schema';
import { loadSqliteVec, supportsBundledSqliteVec } from './sqliteVecTestUtils';

const h = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('../client/current', () => ({ getDbClient: () => h.client }));
vi.mock('../../embedding-host', () => ({ getEmbeddingService: () => null }));

type SearchArgs = Parameters<typeof searchChatHistoryHybrid>[0];
type Role = NonNullable<SearchArgs['roles']>[number];
type Read = { sql: string; params: unknown[]; visits: number };

const HITS = 6_000;
const TOOL_RUN = 3_000;
const NEWEST = 1_000_000;
const DEFAULT_ROLES: Role[] = ['user', 'assistant', 'ask_user', 'plan_review'];
const defaults: SearchArgs = {
  query: 'common', sessionIds: null, workdir: null, fromMs: null, toMs: null, agentKind: null,
  roles: DEFAULT_ROLES, contextRadius: 0, limit: 50, offset: 0, skipVector: true,
};

let sqlite: Database.Database;
let visits = 0;
const reads: Read[] = [];

function seed(): void {
  const addSession = sqlite.prepare(
    `INSERT INTO sessions (id, title, status, source, agent_kind, working_dir, created_at, updated_at)
     VALUES (?, 'task', 'active', ?, 'cc', ?, 1, 1)`,
  );
  const addMessage = sqlite.prepare(
    `INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const add = (id: string, session: string, role: string, text: string, at: number, rewindAt: number | null = null) =>
    addMessage.run(id, `client-${id}`, session, role, JSON.stringify(text), at, rewindAt);
  sqlite.transaction(() => {
    for (let task = 0; task < 20; task++) addSession.run(`task-${task}`, 'desktop', '/work/main');
    addSession.run('rare', 'telegram', '/work/rare');
    for (let index = 0; index < HITS; index++) {
      add(`hit-${(index * 7_919) % HITS}`, `task-${index % 20}`, index % 5 ? 'assistant' : 'user',
        `common${' filler'.repeat(index % 4)}`, 1_000 + index);
    }
    for (let index = 0; index < 120; index++) {
      add(`rare-${index}`, 'rare', index % 2 ? 'assistant' : 'user',
        `common${' filler'.repeat(4 + (index % 3))}${index % 10 ? '' : ' part_name'}`, NEWEST + index);
    }
    addSession.run('long', 'desktop', '/work/long');
    let at = 2_000_000;
    for (let block = 0; block < 4; block++) {
      add(`long-user-${block}`, 'long', 'user', `question ${block}`, at++);
      add(`long-ask-${block}`, 'long', 'ask_user', block === 1 ? 'pivot choice' : `choice ${block}`, at);
      add(`long-reply-${block}`, 'long', 'assistant', block === 1 ? 'needle answer' : `answer ${block}`, at++);
      add(`long-undone-${block}`, 'long', 'assistant', 'needle undone', at++, at);
      for (let tool = 0; tool < TOOL_RUN; tool++) {
        add(`long-tool-${block}-${tool}`, 'long', tool % 2 ? 'tool_result' : 'tool_use', 'output', at + Math.floor(tool / 5));
      }
      at += TOOL_RUN;
      add(`long-plan-${block}`, 'long', 'plan_review', `plan ${block}`, at++);
    }
  })();
}

function countVisits(sql: string): string {
  return sql.replace(/(WHERE|AND) (m\.rewind_at IS NULL)/g, '$1 count_visit(m.id) AND $2');
}

function totalVisits(rows: Read[]): number {
  return rows.reduce((sum, read) => sum + read.visits, 0);
}

function rankedReference(args: SearchArgs, match: string, limit: number): string[] {
  const conds = ['m.rewind_at IS NULL'];
  const params: unknown[] = [];
  const add = (cond: string, value: unknown) => { conds.push(cond); params.push(value); };
  if (args.source) add('s.source = ?', args.source);
  if (args.fromMs !== null) add('m.created_at >= ?', args.fromMs);
  if (args.toMs !== null) add('m.created_at < ?', args.toMs);
  if (args.sessionIds) add('m.session_id IN (SELECT value FROM json_each(?))', JSON.stringify(args.sessionIds));
  if (args.roles) add('m.role IN (SELECT value FROM json_each(?))', JSON.stringify(args.roles));
  if (args.query.includes('_')) add('instr(lower(m.content), ?) > 0', args.query);
  return sqlite.prepare<unknown[], { id: string }>(
    `SELECT m.id FROM messages_fts JOIN messages m ON m.id = messages_fts.message_id JOIN sessions s ON s.id = m.session_id
      WHERE messages_fts MATCH ? AND messages_fts.rank MATCH 'bm25()' AND ${conds.join(' AND ')}
      ORDER BY messages_fts.rank LIMIT ?`,
  ).all(match, ...params, limit).map((row) => row.id);
}

function contextReference(anchorId: string, roles: readonly Role[] | null, radius: number): string[] {
  const anchor = sqlite.prepare('SELECT session_id, created_at FROM messages WHERE id = ?')
    .get(anchorId) as { session_id: string; created_at: number };
  const rows = (sqlite.prepare('SELECT id, role, created_at FROM messages WHERE session_id = ? AND rewind_at IS NULL')
    .all(anchor.session_id) as Array<{ id: string; role: Role; created_at: number }>)
    .filter((row) => row.id === anchorId || !roles?.length || roles.includes(row.role))
    .sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1));
  const position = rows.findIndex((row) => row.id === anchorId);
  return rows.slice(Math.max(0, position - radius), position + radius + 1).map((row) => row.id);
}

const describeWithDb = supportsBundledSqliteVec ? describe : describe.skip;

describeWithDb.each(['none', 'collected'] as const)('history search reads (planner stats: %s)', (stats) => {
  beforeAll(() => {
    sqlite = createBetterSqliteDatabase(':memory:');
    loadSqliteVec(sqlite);
    runMigrationReplay(sqlite, { drizzleDir: path.resolve(__dirname, '../../../../drizzle') });
    registerCjkSeg(sqlite);
    seed();
    if (stats === 'collected') sqlite.exec('ANALYZE');
    else if (sqlite.prepare("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_stat1'").get()) sqlite.exec('DELETE FROM sqlite_stat1');
    sqlite.exec('ANALYZE sqlite_schema');
    sqlite.function('count_visit', { deterministic: false, varargs: true }, () => { visits++; return 1; });
    const run = (sql: string, params: unknown[]) => {
      visits = 0;
      const rows = sqlite.prepare(countVisits(sql)).all(...params);
      reads.push({ sql, params, visits });
      return rows;
    };
    h.client = {
      drizzle: drizzle(sqlite, {
        schema,
        logger: {
          logQuery: (query, params) => {
            if (!query.includes('order by')) return;
            visits = 0;
            sqlite.prepare(query.replace(' where ', ' where count_visit() and ')).all(...params);
            reads.push({ sql: query, params, visits });
          },
        },
      }),
      vecAvailable: false,
      query: async (sql: string, params: unknown[] = []) => run(sql, params),
    } as unknown as DbClient;
  });

  afterAll(() => { sqlite?.close(); });
  beforeEach(() => { reads.length = 0; });

  const filters: Array<[string, Partial<SearchArgs>, string]> = [
    ['no filter', {}, '"common"'],
    ['a recent time range', { fromMs: NEWEST + 60 }, '"common"'],
    ['an old time range', { toMs: 1_040 }, '"common"'],
    ['one task source', { source: 'telegram' }, '"common"'],
    ['selected tasks', { sessionIds: ['rare', 'task-3'] }, '"common"'],
    ['one role', { roles: ['user'], fromMs: NEWEST }, '"common"'],
    ['an identifier', { query: 'part_name' }, '"part name"'],
    ['no match', { fromMs: NEWEST * 5 }, '"common"'],
  ];

  it.each(filters)('returns the ranked rows for %s without one long read', async (_name, filter, match) => {
    const args = { ...defaults, ...filter };
    const result = await searchChatHistoryHybrid(args);
    expect(result.hits.map((hit) => hit.messageId)).toEqual(rankedReference(args, match, 50));
    const rowReads = reads.filter(({ sql }) => sql.includes('messages_fts') && !sql.includes('m.client_id >='));
    expect(rowReads.length).toBeGreaterThan(0);
    expect(totalVisits(rowReads)).toBeGreaterThanOrEqual(result.hits.length);
    for (const read of rowReads) expect(read.visits).toBeLessThanOrEqual(500);
  });

  it('finds single words after JSON whitespace in existing and edited messages', async () => {
    const search = (query: string) => searchConversations({ query, semanticMode: 'keyword' });
    const addTask = sqlite.prepare(
      "INSERT INTO sessions (id, title, created_at, updated_at) VALUES (?, 'Notes', 1, 1)",
    );
    const addMessage = sqlite.prepare(
      "INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, 'user', ?, 2)",
    );
    const gaps = [' ', '\n', '\t', '\n ', '\r', '\r\n'];
    sqlite.exec('SAVEPOINT whitespace');
    try {
      for (const [index, gap] of gaps.entries()) {
        const id = 'note-' + index;
        addTask.run(id);
        addMessage.run(id, id, id, JSON.stringify('mineral' + gap + 'Quartz sample'));
      }
      addTask.run('unrelated');
      addMessage.run('noise', 'noise', 'unrelated', JSON.stringify('nquartz tquartz rquartz \\nquartz'));
      addMessage.run('hidden', 'hidden', 'unrelated', JSON.stringify({
        text: 'attached', files: [{ name: 'rock\nquartz' }],
      }));

      const result = await search('quartz');
      expect(result.vectorUsed).toBe(false);
      expect(result.poolCapped).toBe(false);
      expect(result.results.map(item => item.session.id).sort()).toEqual(gaps.map((_, i) => 'note-' + i));
      for (const item of result.results) {
        expect(item.contentHits).toMatchObject([{
          messageId: item.session.id, snippet: 'mineral Quartz sample', vectorRank: null,
        }]);
      }

      sqlite.prepare("UPDATE messages SET content = ? WHERE id = 'note-1'")
        .run(JSON.stringify({ text: 'rock\topal' }));
      expect((await search('quartz')).results.map(item => item.session.id)).not.toContain('note-1');
      expect((await search('opal')).results).toMatchObject([{
        session: { id: 'note-1' }, contentHits: [{ messageId: 'note-1', snippet: 'rock opal' }],
      }]);
    } finally {
      sqlite.exec('ROLLBACK TO whitespace; RELEASE whitespace');
    }
  });

  it('checks the task before reading message rows', async () => {
    const result = await searchChatHistoryHybrid({ ...defaults, source: 'telegram' });
    expect(result.hits).toHaveLength(50);
    expect(totalVisits(reads)).toBeGreaterThanOrEqual(50);
    expect(totalVisits(reads)).toBeLessThanOrEqual(120);
  });

  it('keeps every ranked row across filtered pages', async () => {
    const result = await searchChatHistoryHybrid({
      ...defaults, fromMs: NEWEST, limit: 200, ftsPoolLimit: 40, filterVisibleConversationHits: true,
    });
    expect(result.hits.map((hit) => hit.messageId))
      .toEqual(rankedReference({ ...defaults, fromMs: NEWEST }, '"common"', 40));
    expect(result.poolCapped).toBe(true);
  });

  it('continues after the last returned row when a page holds hidden messages', async () => {
    const args = { ...defaults, fromMs: NEWEST };
    const addHidden = sqlite.prepare(
      `INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, 'rare', 'user', ?, ?)`,
    );
    sqlite.exec('SAVEPOINT hidden');
    try {
      for (let index = 0; index < 10; index++) {
        const content = JSON.stringify({ text: 'note', files: [{ name: 'common.txt', path: `/tmp/${index}/common.txt` }] });
        addHidden.run(`hidden-${index}`, `client-hidden-${index}`, content, NEWEST + 500 + index);
      }
      const ranked = rankedReference(args, '"common"', 81);
      expect(ranked.slice(0, 40).some((id) => id.startsWith('hidden-'))).toBe(true);
      const result = await searchChatHistoryHybrid({
        ...args, limit: 200, ftsPoolLimit: 40, filterVisibleConversationHits: true,
      });
      expect(result.hits.map((hit) => hit.messageId))
        .toEqual(ranked.filter((id) => !id.startsWith('hidden-')).slice(0, 40));
      expect(result.poolCapped).toBe(true);
    } finally {
      sqlite.exec('ROLLBACK TO hidden; RELEASE hidden');
    }
  });

  it('leaves out messages edited or removed after the ranking was read', async () => {
    const client = h.client as DbClient;
    const args = { ...defaults, fromMs: NEWEST };
    const [edited, removed, ...kept] = rankedReference(args, '"common"', 52);
    const change = sqlite.transaction(() => {
      sqlite.prepare('UPDATE messages SET content = ? WHERE id = ?').run('"replaced"', edited);
      sqlite.prepare('UPDATE messages SET rewind_at = 1 WHERE id = ?').run(removed);
    });
    sqlite.exec('SAVEPOINT edits');
    try {
      h.client = {
        ...client,
        query: async (sql: string, params: unknown[] = []) => {
          const rows = await client.query(sql, params);
          if (sql.includes('AS rowids') && params[0] === '"common"') change();
          return rows;
        },
      };
      const result = await searchChatHistoryHybrid(args);
      expect(result.hits.map((hit) => hit.messageId)).toEqual(kept);
    } finally {
      h.client = client;
      sqlite.exec('ROLLBACK TO edits; RELEASE edits');
    }
  });

  it.each([
    ['default roles', DEFAULT_ROLES, 'needle', 'long-reply-1'],
    ['default roles around a question', DEFAULT_ROLES, 'pivot', 'long-ask-1'],
    ['user and assistant', ['user', 'assistant'], 'needle', 'long-reply-1'],
    ['assistant and user', ['assistant', 'user'], 'needle', 'long-reply-1'],
    ['assistant', ['assistant'], 'needle', 'long-reply-1'],
    ['assistant and questions', ['assistant', 'ask_user'], 'needle', 'long-reply-1'],
    ['questions and plans', ['ask_user', 'plan_review'], 'pivot', 'long-ask-1'],
    ['every role', null, 'needle', 'long-reply-1'],
    ['tool output', ['assistant', 'tool_result'], 'needle', 'long-reply-1'],
  ] as Array<[string, Role[] | null, string, string]>)('reads the same neighbours for %s', async (_name, roles, query, anchorId) => {
    for (const contextRadius of [1, 2, 6]) {
      reads.length = 0;
      const result = await searchChatHistoryHybrid({ ...defaults, query, roles, contextRadius });
      expect(result.hits.map((hit) => hit.messageId)).toEqual([anchorId]);
      expect(result.hits[0]!.context.map((row) => row.id)).toEqual(contextReference(anchorId, roles, contextRadius));
      const [contextRead] = reads.filter(({ sql }) => sql.includes('_anchorOrder'));
      expect(contextRead!.visits).toBeGreaterThan(0);
      expect(contextRead!.visits).toBeLessThan(80);
    }
  });

  it('reads recent conversation text without walking tool output', async () => {
    const material = await regenerateTitleMaterial('long', 6);
    expect(material.recent.length).toBeGreaterThan(0);
    expect(reads.length).toBeGreaterThan(0);
    for (const read of reads) {
      expect(read.visits, read.sql).toBeGreaterThan(0);
      expect(read.visits, read.sql).toBeLessThan(200);
    }
  });
});
