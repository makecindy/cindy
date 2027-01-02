import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DbClient } from '../client/DbClient.js';
import { prepareChatHistorySearch, searchChatHistoryHybrid } from '../chatHistorySearch';
import { cjkSeg } from '../cjkSeg';

const state = vi.hoisted(() => ({ client: null as DbClient | null }));
vi.mock('../client/current', () => ({ getDbClient: () => state.client }));
vi.mock('../../embedding-host', () => ({ getEmbeddingService: () => null }));
vi.mock('../../logger', () => ({ createLogger: () => ({ info() {}, warn() {} }) }));

type SearchArgs = Parameters<typeof searchChatHistoryHybrid>[0];
const defaults: SearchArgs = {
  query: 'alpha', sessionIds: null, workdir: null, fromMs: null, toMs: null,
  agentKind: null, roles: null, contextRadius: 0, limit: 50, offset: 0,
  skipVector: true, remoteVisibleOnly: true,
};

describe('history FTS ranking through production search', () => {
  let db: Database.Database;
  let plans: string[];
  let comparisons: Array<{ actual: unknown[]; legacy: unknown[] }>;

  function add(id: string, sessionId: string, role = 'user', at = 2000, content = 'alpha login 登录', rewind: number | null = null, rowid?: number) {
    db.prepare('INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES(?,?,?,?,?,?,?)')
      .run(id, id, sessionId, role, JSON.stringify(content), at, rewind);
    db.prepare('INSERT INTO messages_fts(rowid,message_id,session_id,role,content) VALUES(?,?,?,?,?)')
      .run(rowid ?? null, id, sessionId, role, cjkSeg(JSON.stringify(content)));
  }

  beforeEach(() => {
    db = new Database(':memory:');
    plans = [];
    comparisons = [];
    db.exec(`
      CREATE TABLE sessions(id TEXT PRIMARY KEY, title TEXT DEFAULT '', working_dir TEXT, project_dir TEXT,
        workspace_kind TEXT DEFAULT 'project', agent_kind TEXT DEFAULT 'cc', source TEXT DEFAULT 'desktop',
        status TEXT DEFAULT 'active', updated_at INTEGER DEFAULT 1000, user_send_at INTEGER, cleared_at INTEGER);
      CREATE TABLE messages(id TEXT PRIMARY KEY, client_id TEXT, session_id TEXT, role TEXT, content TEXT,
        tool_use_id TEXT, agent_meta TEXT, agent_kind TEXT, created_at INTEGER, rewind_at INTEGER);
      CREATE VIRTUAL TABLE messages_fts USING fts5(message_id UNINDEXED,session_id UNINDEXED,role UNINDEXED,content,tokenize='porter unicode61');
      CREATE UNIQUE INDEX uniq_messages_session_client ON messages(session_id,client_id);
      CREATE VIEW messages_fts_rows AS SELECT rowid AS fts_rowid, message_id FROM messages_fts;
      CREATE TABLE bot_profiles(id TEXT PRIMARY KEY, hidden_at INTEGER, status TEXT);
      CREATE TABLE bot_session_links(session_id TEXT PRIMARY KEY,bot_id TEXT,role TEXT DEFAULT 'channel',route_key TEXT);
      INSERT INTO sessions(id,working_dir) VALUES('a','E:/fixture/a'),('b','E:/fixture/a'),('c','E:/fixture/c'),
        ('v',NULL),('z',NULL),('hidden',NULL),('archived-bot',NULL),('orphan',NULL),('cleared',NULL),('deleted',NULL);
      UPDATE sessions SET status='archived', agent_kind='pi' WHERE id='b';
      UPDATE sessions SET source='telegram', agent_kind='pi', user_send_at=9000 WHERE id='c';
      UPDATE sessions SET source='bot' WHERE id IN ('v','z','hidden','archived-bot','orphan');
      UPDATE sessions SET cleared_at=3000 WHERE id='cleared';
      UPDATE sessions SET status='deleted' WHERE id='deleted';
      INSERT INTO bot_profiles VALUES('visible',NULL,'active'),('zero',0,'active'),('hidden',1,'active'),('archived',NULL,'archived');
      INSERT INTO bot_session_links(session_id,bot_id) VALUES('v','visible'),('z','zero'),('hidden','hidden'),('archived-bot','archived');
    `);
    add('a', 'a', 'user', 1000);
    add('b', 'b', 'assistant', 2000, 'alpha alpha beta login 登录 extra text');
    add('c', 'c', 'ask_user', 3000, 'alpha beta');
    add('v', 'v', 'plan_review', 4000);
    add('z', 'z', 'assistant', 4500);
    add('before-clear', 'cleared', 'user', 2000);
    add('after-clear', 'cleared', 'user', 4000);
    add('deleted', 'deleted', 'user', 5000);
    add('rewound', 'a', 'user', 6000, 'alpha alpha alpha', 7000);
    add('archived-bot', 'archived-bot');
    add('orphan', 'orphan');
    for (let i = 0; i < 65; i++) add(`hidden-${i}`, 'hidden', 'user', 2000, 'alpha alpha alpha alpha');
    state.client = {
      drizzle: drizzle(db), vecAvailable: false,
      query: async <T = unknown,>(sql: string, params: unknown[] = []): Promise<T[]> => {
        const actual = db.prepare(sql).all(...params);
        if (sql.includes('json_group_array(messages_fts.rowid')) {
          const legacy = db.prepare(
            'SELECT rowid FROM messages_fts WHERE messages_fts MATCH ? ORDER BY bm25(messages_fts)',
          ).pluck().all(...params);
          comparisons.push({ actual: JSON.parse((actual[0] as { rowids: string }).rowids), legacy });
          plans.push(...db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...params).map(row => (row as { detail: string }).detail));
        }
        return actual as T[];
      },
    } as unknown as DbClient;
  });

  afterEach(() => {
    state.client = null;
    db.close();
    for (const comparison of comparisons) expect(comparison.actual).toEqual(comparison.legacy);
  });

  const visible = ['a','b','c','v','z','before-clear','after-clear','deleted'];
  const cases: Array<[string, Partial<SearchArgs>, string[]]> = [
    ['remote visibility', {}, visible],
    ['teammate', { teammateId: 'visible' }, ['v']],
    ['source', { source: 'telegram' }, ['c']],
    ['session IDs', { sessionIds: ['a','b'] }, ['a','b']],
    ['empty session IDs', { sessionIds: [] }, []],
    ['working directory', { workdir: 'E:/fixture/a' }, ['a','b']],
    ['from inclusive', { fromMs: 3000 }, ['c','v','z','after-clear','deleted']],
    ['to exclusive', { toMs: 3000 }, ['a','b','before-clear']],
    ['agent kind', { agentKind: 'pi' }, ['b','c']],
    ['source set', { sessionSources: ['desktop'] }, ['a','b','before-clear','after-clear','deleted']],
    ['status set', { sessionStatuses: ['archived'] }, ['b']],
    ['activity cutoff', { sessionActivityFromMs: 9000 }, ['c']],
    ['clear boundary', { excludeCleared: true }, ['a','b','c','v','z','after-clear','deleted']],
    ['roles', { roles: ['assistant'] }, ['b','z']],
    ['empty roles', { roles: [] }, visible],
    ['combined filters', { sessionSources: ['desktop'], sessionStatuses: ['active'], roles: ['user'], excludeCleared: true, fromMs: 3000 }, ['after-clear']],
    ['multiword OR', { query: 'beta missing' }, ['b','c']],
    ['CJK', { query: '登录' }, ['a','b','v','z','before-clear','after-clear','deleted']],
    ['CJK and Latin OR', { query: '登录 beta' }, visible],
  ];

  it.each(cases)('keeps BM25 results and %s before the pool limit', async (_name, args, expected) => {
    const result = await searchChatHistoryHybrid({ ...defaults, ...args });
    expect(result.hits.map(hit => hit.messageId).sort()).toEqual(expected.slice().sort());
  });

  it('keeps permission filtering ahead of a small candidate limit', async () => {
    const result = await searchChatHistoryHybrid({ ...defaults, ftsPoolLimit: 2 });
    expect(result.hits).toHaveLength(2);
    expect(result.hits.every(hit => visible.includes(hit.messageId))).toBe(true);
  });

  it('keeps local history access when remote visibility is not requested', async () => {
    const fetch = await prepareChatHistorySearch({ ...defaults, remoteVisibleOnly: false, ftsPoolLimit: 100 });
    const first = await fetch({ offset: 0, limit: 50 });
    const second = await fetch({ offset: first.nextOffset!, limit: 50 });
    expect([...first.hits, ...second.hits].map(hit => hit.messageId).sort()).toEqual([
      ...visible, 'archived-bot', 'orphan', ...Array.from({ length: 65 }, (_, i) => `hidden-${i}`),
    ].sort());
  });

  it('keeps messages at the clear timestamp excluded', async () => {
    db.prepare("UPDATE sessions SET cleared_at=2000 WHERE id='cleared'").run();
    const result = await searchChatHistoryHybrid({ ...defaults, sessionIds: ['cleared'], excludeCleared: true });
    expect(result.hits.map(hit => hit.messageId)).toEqual(['after-clear']);
  });

  it.each(['bm25(0,0,0,0)', 'bm25(0,0,0,7)'])('keeps explicit BM25 weights despite stored %s', async config => {
    db.prepare("INSERT INTO messages_fts(messages_fts,rank) VALUES('rank',?)").run(config);
    const result = await searchChatHistoryHybrid(defaults);
    expect(result.hits).toHaveLength(visible.length);
  });

  it('keeps tied row order, candidate caps and subsequent pages', async () => {
    for (const [i, rowid] of [140,100,120,110,150,130,160,170].entries()) add(`tie-${8-i}`, 'a', 'user', 2000, 'tiedword', null, rowid);
    const fetch = await prepareChatHistorySearch({ ...defaults, query: 'tiedword', ftsPoolLimit: 7 });
    const ids: string[] = [];
    let offset = 0;
    for (let i = 0; i < 3; i++) {
      const page = await fetch({ offset, limit: 3 });
      ids.push(...page.hits.map(hit => hit.messageId));
      expect(page.hasMore).toBe(i < 2);
      if (page.nextOffset !== null) offset = page.nextOffset;
    }
    expect(ids).toEqual(['tie-7','tie-5','tie-6','tie-3','tie-8','tie-4','tie-2']);
  });

  it('ranks high-hit searches without reading message rows', async () => {
    await searchChatHistoryHybrid(defaults);
    expect(comparisons[0]?.actual.length).toBeGreaterThan(65);
    expect(plans.filter(detail => /^(SCAN|SEARCH) /.test(detail))).toEqual([
      expect.stringMatching(/^SCAN messages_fts VIRTUAL TABLE/),
    ]);
  });

  it('keeps underscore, dot, colon, and hyphen identifiers intact without scattered or space-separated noise', async () => {
    for (let i = 0; i < 80; i++) {
      add(`ios-noise-${i}`, 'a', 'user', 5000 + i, 'iOS app build and manifest.json build_ios');
    }
    for (let i = 0; i < 160; i++) {
      add(`ios-space-${i}`, 'a', 'user', 6000 + i, 'ios build manifest');
      add(`dot-space-${i}`, 'a', 'user', 7000 + i, 'Directory Build targets');
      add(`colon-space-${i}`, 'a', 'user', 8000 + i, 'maker get session');
      add(`hyphen-space-${i}`, 'a', 'user', 9000 + i, 'cindy github');
      add(`env-noise-${i}`, 'a', 'user', 9500 + i, 'check env variable');
    }
    add('exact-manifest', 'a', 'user', 1000, 'inspect ios_build_manifest output');
    add('exact-targets', 'a', 'user', 1100, 'edit Client/Directory.Build.targets now');
    add('exact-ipc', 'a', 'user', 1200, 'invoke maker:get-session handler');
    add('exact-kebab', 'a', 'user', 1300, 'update cindy-github plugin');
    add('exact-dotenv', 'a', 'user', 1400, 'load .env secrets');
    add('exact-flag', 'a', 'user', 1500, 'run git push --force-with-lease');

    for (const [query, expectedId] of [
      ['ios_build_manifest', 'exact-manifest'],
      ['Directory.Build.targets', 'exact-targets'],
      ['maker:get-session', 'exact-ipc'],
      ['cindy-github', 'exact-kebab'],
      ['.env', 'exact-dotenv'],
      ['--force-with-lease', 'exact-flag'],
    ] as const) {
      const result = await searchChatHistoryHybrid({
        ...defaults,
        query,
        ftsPoolLimit: 50,
        filterVisibleConversationHits: true,
      });
      expect(result.hits.map(hit => hit.messageId)).toEqual([expectedId]);
    }
  });

  it('strips trailing prose punctuation so queries like error: timeout and done. still match normal text', async () => {
    add('prose-hit', 'a', 'user', 1000, 'request error caused timeout and is done now');
    const colonResult = await searchChatHistoryHybrid({
      ...defaults,
      query: 'error: timeout',
      ftsPoolLimit: 20,
      filterVisibleConversationHits: true,
    });
    expect(colonResult.hits.map(hit => hit.messageId)).toContain('prose-hit');

    const periodResult = await searchChatHistoryHybrid({
      ...defaults,
      query: 'done.',
      ftsPoolLimit: 20,
      filterVisibleConversationHits: true,
    });
    expect(periodResult.hits.map(hit => hit.messageId)).toContain('prose-hit');
  });

  it('ranks exact phrase hits ahead of AND and scattered OR noise for multi-word queries', async () => {
    for (let i = 0; i < 80; i++) {
      add(`build-noise-${i}`, 'a', 'user', 5000 + i, 'Build Build Build step failed');
    }
    add('all-tokens', 'a', 'user', 2000, 'check Directory settings and targets for Build');
    add('exact-phrase', 'a', 'user', 1000, 'edit Directory Build targets now');
    const result = await searchChatHistoryHybrid({
      ...defaults,
      query: 'Directory Build targets',
      ftsPoolLimit: 20,
    });
    expect(result.hits[0]?.messageId).toBe('exact-phrase');
    expect(result.hits[1]?.messageId).toBe('all-tokens');
  });

  it('does not let hidden attachment phrase hits exhaust the visible conversation FTS pool', async () => {
    for (let i = 0; i < 151; i++) {
      const hidden = JSON.stringify({
        text: 'Done.',
        files: [{ name: `login error ${i}.log` }],
      });
      db.prepare('INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES(?,?,?,?,?,?,?)')
        .run(`hidden-phrase-${i}`, `hidden-phrase-${i}`, 'a', 'user', hidden, 5000 + i, null);
      db.prepare('INSERT INTO messages_fts(message_id,session_id,role,content) VALUES(?,?,?,?)')
        .run(`hidden-phrase-${i}`, 'a', 'user', cjkSeg(hidden));
    }
    add('visible-and', 'a', 'user', 2000, 'login worked but error occurred');
    const result = await searchChatHistoryHybrid({
      ...defaults,
      query: 'login error',
      ftsPoolLimit: 151,
      fusePoolLimit: 150,
      filterVisibleConversationHits: true,
    });
    expect(result.hits.map(hit => hit.messageId)).toContain('visible-and');
    expect(result.hits.some(hit => hit.messageId.startsWith('hidden-phrase-'))).toBe(false);
  });

  it('does not let Porter-stemmed phrase hits starve literal all-token matches', async () => {
    const filler = ' filler'.repeat(40);
    for (let i = 0; i < 151; i++) {
      add(`stemmed-phrase-${i}`, 'a', 'user', 5000 + i, `building targets${filler}`);
    }
    add('literal-all-tokens', 'a', 'user', 2000, 'build succeeded after selecting target');
    const result = await searchChatHistoryHybrid({
      ...defaults,
      query: 'build target',
      ftsPoolLimit: 151,
      fusePoolLimit: 150,
      filterVisibleConversationHits: true,
    });
    expect(result.hits[0]?.messageId).toBe('literal-all-tokens');
  });

  it('promotes OR-only normalized exact JSON matches even when AND or phrase stages fill the pool', async () => {
    for (let i = 0; i < 400; i++) {
      add(`bg-${i}`, 'a', 'assistant', 1000 + i, 'unrelated short status note');
    }
    const filler = ' filler'.repeat(200);
    for (let i = 0; i < 151; i++) {
      add(`and-long-${i}`, 'a', 'assistant', 5000 + i, `login${filler} error`);
    }
    const structuredJson = JSON.stringify([{ type: 'text', text: 'login\nerror' }]);
    db.prepare('INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES(?,?,?,?,?,?,?)')
      .run('json-exact', 'json-exact', 'a', 'assistant', structuredJson, 2000, null);
    db.prepare('INSERT INTO messages_fts(message_id,session_id,role,content) VALUES(?,?,?,?)')
      .run('json-exact', 'a', 'assistant', cjkSeg(structuredJson));

    const fromAndPool = await searchChatHistoryHybrid({
      ...defaults,
      query: 'login error',
      ftsPoolLimit: 151,
      fusePoolLimit: 150,
      filterVisibleConversationHits: true,
    });
    expect(fromAndPool.hits[0]?.messageId).toBe('json-exact');
    expect(fromAndPool.poolCapped).toBe(true);

    for (let i = 0; i < 151; i++) {
      add(`phrase-long-${i}`, 'a', 'assistant', 6000 + i, `login error${filler}`);
    }
    const fromPhrasePool = await searchChatHistoryHybrid({
      ...defaults,
      query: 'login error',
      ftsPoolLimit: 151,
      fusePoolLimit: 150,
      filterVisibleConversationHits: true,
    });
    expect(fromPhrasePool.hits.slice(0, 10).map((hit) => hit.messageId)).toContain('json-exact');
    expect(fromPhrasePool.poolCapped).toBe(true);
  });

  it('pages past hidden single-word FTS hits and preserves raw truncation when hidden rows exceed the page budget', async () => {
    const insertHidden = (id: string, at: number) => {
      const hidden = JSON.stringify({
        text: 'Done.',
        files: [{ name: `login_${id}.log` }],
      });
      db.prepare('INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES(?,?,?,?,?,?,?)')
        .run(id, id, 'a', 'user', hidden, at, null);
      db.prepare('INSERT INTO messages_fts(message_id,session_id,role,content) VALUES(?,?,?,?)')
        .run(id, 'a', 'user', cjkSeg(hidden));
    };
    const filler = ' filler'.repeat(80);
    for (let i = 0; i < 151; i++) insertHidden(`hidden-one-${i}`, 5000 + i);
    add('visible-beyond-151', 'a', 'user', 1000, `login${filler}`);

    const recovered = await searchChatHistoryHybrid({
      ...defaults,
      sessionIds: ['a'],
      query: 'login',
      ftsPoolLimit: 151,
      fusePoolLimit: 150,
      filterVisibleConversationHits: true,
    });
    expect(recovered.hits.map((hit) => hit.messageId)).toContain('visible-beyond-151');
    expect(recovered.poolCapped).toBe(false);

    db.prepare("DELETE FROM messages WHERE id = 'visible-beyond-151'").run();
    db.prepare("DELETE FROM messages_fts WHERE message_id = 'visible-beyond-151'").run();
    db.prepare("DELETE FROM messages WHERE id = 'a'").run();
    db.prepare("DELETE FROM messages_fts WHERE message_id = 'a'").run();
    for (let i = 151; i < 620; i++) insertHidden(`hidden-one-${i}`, 5000 + i);
    add('visible-beyond-budget', 'a', 'user', 900, `login${filler}${filler}`);

    const capped = await searchChatHistoryHybrid({
      ...defaults,
      sessionIds: ['a'],
      query: 'login',
      ftsPoolLimit: 151,
      fusePoolLimit: 150,
      filterVisibleConversationHits: true,
    });
    expect(capped.hits).toEqual([]);
    expect(capped.poolCapped).toBe(true);
  });

  it('validates complete visible content for rows longer than 16KB before tiering', async () => {
    const longUnrelatedText = 'unrelated status line '.repeat(850);
    for (let i = 0; i < 151; i++) {
      const hiddenLong = JSON.stringify({
        text: longUnrelatedText,
        files: [{ name: `login error ${i}.log` }],
      });
      db.prepare('INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES(?,?,?,?,?,?,?)')
        .run(`hidden-long-${i}`, `hidden-long-${i}`, 'a', 'user', hiddenLong, 5000 + i, null);
      db.prepare('INSERT INTO messages_fts(message_id,session_id,role,content) VALUES(?,?,?,?)')
        .run(`hidden-long-${i}`, 'a', 'user', cjkSeg(hiddenLong));
    }
    add('short-visible-and', 'a', 'user', 2000, 'login worked but error occurred');
    const longVisibleExact = JSON.stringify({
      text: `${longUnrelatedText} hit login error at tail`,
    });
    db.prepare('INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES(?,?,?,?,?,?,?)')
      .run('long-visible-exact', 'long-visible-exact', 'a', 'user', longVisibleExact, 3000, null);
    db.prepare('INSERT INTO messages_fts(message_id,session_id,role,content) VALUES(?,?,?,?)')
      .run('long-visible-exact', 'a', 'user', cjkSeg(longVisibleExact));

    const result = await searchChatHistoryHybrid({
      ...defaults,
      sessionIds: ['a'],
      query: 'login error',
      ftsPoolLimit: 151,
      fusePoolLimit: 150,
      filterVisibleConversationHits: true,
    });
    expect(result.hits[0]?.messageId).toBe('long-visible-exact');
    expect(result.hits.map((hit) => hit.messageId)).toContain('short-visible-and');
    expect(result.hits.some((hit) => hit.messageId.startsWith('hidden-long-'))).toBe(false);
  });

  it('projects cloud-history imported replies before assigning visible-match tiers', async () => {
    for (let i = 0; i < 400; i++) {
      add(`bg-cloud-${i}`, 'a', 'assistant', 1000 + i, 'unrelated short note');
    }
    const filler = ' filler'.repeat(200);
    for (let i = 0; i < 151; i++) {
      add(`and-cloud-${i}`, 'a', 'assistant', 5000 + i, `build${filler} target`);
    }
    const importedBlocks = JSON.stringify([
      { type: 'text', text: 'bui' },
      { type: 'text', text: 'ld target' },
    ]);
    db.prepare('INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES(?,?,?,?,?,?,?)')
      .run('imported-exact', 'cloud-history:imported-exact', 'a', 'assistant', importedBlocks, 2000, null);
    db.prepare('INSERT INTO messages_fts(message_id,session_id,role,content) VALUES(?,?,?,?)')
      .run('imported-exact', 'a', 'assistant', cjkSeg(importedBlocks));

    const result = await searchChatHistoryHybrid({
      ...defaults,
      sessionIds: ['a'],
      query: 'build target',
      ftsPoolLimit: 151,
      fusePoolLimit: 150,
      filterVisibleConversationHits: true,
    });
    expect(result.hits[0]?.messageId).toBe('imported-exact');
    expect(result.poolCapped).toBe(true);
  });

  it('bounds escaped word candidates and keeps session, role, clear and rewind filters', async () => {
    const args: SearchArgs = {
      ...defaults, query: 'quartz', sessionIds: ['a', 'cleared'], roles: ['user'],
      excludeCleared: true, filterVisibleConversationHits: true, ftsPoolLimit: 2,
    };
    add('outside', 'b', 'user', 2000, '\nquartz');
    add('wrong-role', 'a', 'assistant', 2000, '\nquartz');
    add('past', 'cleared', 'user', 3000, '\nquartz');
    add('undone', 'a', 'user', 2000, '\nquartz', 3000);
    add('valid', 'a', 'user', 2000, 'stone\nquartz');
    for (let i = 0; i < 7; i++) add('prefix-' + i, 'a', 'user', 2000, 'nquartz');
    const lastPage = await searchChatHistoryHybrid(args);
    expect(lastPage.hits.map(hit => hit.messageId)).toEqual(['valid']);
    expect(lastPage.poolCapped).toBe(false);

    add('more-noise', 'a', 'user', 2000, 'nquartz');
    const capped = await searchChatHistoryHybrid(args);
    expect(capped.hits).toEqual([]);
    expect(capped.poolCapped).toBe(true);
  });

  it('recovers underscore identifiers immediately after JSON-escaped newline or tab without admitting scattered noise', async () => {
    for (let i = 0; i < 80; i++) {
      add(`noise-scatter-${i}`, 'a', 'assistant', 5000 + i, 'iOS app build and manifest.json');
    }
    const nlJson = JSON.stringify([{ type: 'text', text: 'Check:\nios_build_manifest' }]);
    const tabJson = JSON.stringify([{ type: 'text', text: 'Path:\tios_build_manifest' }]);
    const importedSplitJson = JSON.stringify([
      { type: 'text', text: 'ios_' },
      { type: 'text', text: 'build_manifest' },
    ]);
    db.prepare('INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES(?,?,?,?,?,?,?)')
      .run('json-nl-ident', 'json-nl-ident', 'a', 'assistant', nlJson, 2000, null);
    db.prepare('INSERT INTO messages_fts(message_id,session_id,role,content) VALUES(?,?,?,?)')
      .run('json-nl-ident', 'a', 'assistant', cjkSeg(nlJson));
    db.prepare('INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES(?,?,?,?,?,?,?)')
      .run('json-tab-ident', 'json-tab-ident', 'a', 'assistant', tabJson, 2100, null);
    db.prepare('INSERT INTO messages_fts(message_id,session_id,role,content) VALUES(?,?,?,?)')
      .run('json-tab-ident', 'a', 'assistant', cjkSeg(tabJson));
    db.prepare('INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES(?,?,?,?,?,?,?)')
      .run('cloud-split-ident', 'cloud-history:cloud-split-ident', 'a', 'assistant', importedSplitJson, 2200, null);
    db.prepare('INSERT INTO messages_fts(message_id,session_id,role,content) VALUES(?,?,?,?)')
      .run('cloud-split-ident', 'a', 'assistant', cjkSeg(importedSplitJson));

    const result = await searchChatHistoryHybrid({
      ...defaults,
      sessionIds: ['a'],
      query: 'ios_build_manifest',
      ftsPoolLimit: 151,
      fusePoolLimit: 150,
      filterVisibleConversationHits: true,
    });
    expect(result.hits.map((hit) => hit.messageId).sort()).toEqual([
      'cloud-split-ident',
      'json-nl-ident',
      'json-tab-ident',
    ]);
  });

  it('preserves earlier FTS stage hits and marks poolCapped on later SQLITE_BUSY while rethrowing client-not-ready errors', async () => {
    add('phrase-hit', 'a', 'assistant', 1000, 'alpha beta exact phrase');
    add('and-hit', 'a', 'assistant', 1100, 'alpha middle text beta');

    const baseClient = state.client!;
    for (const filterVisible of [true, false]) {
      let ftsCalls = 0;
      const busyClient: DbClient = {
        ...baseClient,
        query: async <T,>(sql: string, params: unknown[] = []): Promise<T[]> => {
          if (sql.includes(' AS rowids')) {
            ftsCalls += 1;
            if (ftsCalls === 2) {
              throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
            }
          }
          return baseClient.query<T>(sql, params);
        },
      };
      const fetchPage = await prepareChatHistorySearch(
        {
          ...defaults,
          sessionIds: ['a'],
          query: 'alpha beta',
          filterVisibleConversationHits: filterVisible,
        },
        () => busyClient,
      );
      const res = await fetchPage({ limit: 10, offset: 0 });
      expect(res.hits.map((hit) => hit.messageId)).toEqual(['phrase-hit']);
      expect(res.poolCapped).toBe(true);
    }

    const stage0BusyClient: DbClient = {
      ...baseClient,
      query: async <T,>(sql: string, params: unknown[] = []): Promise<T[]> => {
        if (sql.includes('messages_fts')) {
          throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
        }
        return baseClient.query<T>(sql, params);
      },
    };
    const stage0Page = await prepareChatHistorySearch(
      { ...defaults, sessionIds: ['a'], query: 'alpha beta' },
      () => stage0BusyClient,
    );
    const stage0Res = await stage0Page({ limit: 10, offset: 0 });
    expect(stage0Res.hits).toEqual([]);
    expect(stage0Res.poolCapped).toBe(true);

    let switched = false;
    const ownerSwitchClient: DbClient = {
      ...baseClient,
      query: async <T,>(sql: string, params: unknown[] = []): Promise<T[]> => {
        if (sql.includes('messages_fts')) {
          switched = true;
          throw new Error('aborted during switch');
        }
        return baseClient.query<T>(sql, params);
      },
    };
    await expect(
      prepareChatHistorySearch(
        { ...defaults, sessionIds: ['a'], query: 'alpha beta' },
        () => {
          if (switched) throw Object.assign(new Error('owner changed'), { code: 'HOST_OWNER_CHANGED' });
          return ownerSwitchClient;
        },
      ),
    ).rejects.toThrow('owner changed');

    const notReadyClient: DbClient = {
      ...baseClient,
      query: async <T,>(): Promise<T[]> => {
        throw Object.assign(new Error('not ready'), { code: 'HOST_NOT_READY' });
      },
    };
    await expect(
      prepareChatHistorySearch(
        { ...defaults, sessionIds: ['a'], query: 'alpha beta' },
        () => notReadyClient,
      ),
    ).rejects.toThrow('not ready');

    const dbClientNotReady: DbClient = {
      ...baseClient,
      query: async <T,>(): Promise<T[]> => {
        throw new Error('DbClient not ready');
      },
    };
    await expect(
      prepareChatHistorySearch(
        { ...defaults, sessionIds: ['a'], query: 'alpha beta' },
        () => dbClientNotReady,
      ),
    ).rejects.toThrow('DbClient not ready');

    const longBody = `${'alpha '.repeat(2)}beta ${'x'.repeat(17_000)}`;
    add('long-and-hit', 'a', 'assistant', 1200, longBody);
    let sawCrossJoinAfterHydrateFail = false;
    const hydrateFailClient: DbClient = {
      ...baseClient,
      query: async <T,>(sql: string, params: unknown[] = []): Promise<T[]> => {
        if (sql.startsWith('SELECT id, content FROM messages')) {
          throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
        }
        if (sql.includes(') picked')) {
          sawCrossJoinAfterHydrateFail = true;
        }
        return baseClient.query<T>(sql, params);
      },
    };
    const hydrateFailPage = await prepareChatHistorySearch(
      {
        ...defaults,
        sessionIds: ['a'],
        query: 'alpha beta',
        filterVisibleConversationHits: true,
      },
      () => hydrateFailClient,
    );
    const hydrateFailRes = await hydrateFailPage({ limit: 10, offset: 0 });
    expect(hydrateFailRes.poolCapped).toBe(true);
    expect(sawCrossJoinAfterHydrateFail).toBe(false);
  });

  it('aborts instead of recording a partial result when the owner client is replaced after a failed query', async () => {
    add('phrase-hit', 'a', 'assistant', 1000, 'alpha beta exact phrase');
    const baseClient = state.client!;
    let ftsCalls = 0;
    const failingOwnerClient: DbClient = {
      ...baseClient,
      query: async <T,>(sql: string, params: unknown[] = []): Promise<T[]> => {
        if (sql.includes(' AS rowids')) {
          ftsCalls += 1;
          if (ftsCalls === 2) throw new Error('database handle closed by owner switch');
        }
        return baseClient.query<T>(sql, params);
      },
    };
    const replacementClient: DbClient = { ...baseClient };
    let replaced = false;
    const original = failingOwnerClient.query.bind(failingOwnerClient);
    failingOwnerClient.query = (async <T,>(sql: string, params: unknown[] = []): Promise<T[]> => {
      try {
        return await original<T>(sql, params);
      } catch (error) {
        replaced = true;
        throw error;
      }
    }) as DbClient['query'];

    await expect(
      prepareChatHistorySearch(
        { ...defaults, sessionIds: ['a'], query: 'alpha beta' },
        () => (replaced ? replacementClient : failingOwnerClient),
      ),
    ).rejects.toThrow();
  });

  it.each([true, false])(
    'ranks only imported replies with the same rows, order and pages as ranking every match (visible filter %s)',
    async (filterVisibleConversationHits) => {
      const blocks = (...texts: string[]) => JSON.stringify(texts.map((text) => ({ type: 'text', text })));
      const addCloud = (id: string, sessionId: string, content: string, at: number, rewind: number | null = null) => {
        db.prepare('INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES(?,?,?,?,?,?,?)')
          .run(id, `cloud-history:${id}`, sessionId, 'assistant', content, at, rewind);
        db.prepare('INSERT INTO messages_fts(message_id,session_id,role,content) VALUES(?,?,?,?)')
          .run(id, sessionId, 'assistant', cjkSeg(content));
      };
      for (let i = 0; i < 200; i++) add(`common-${i}`, 'a', 'assistant', 3000 + i, '登录 失败 cloud target');
      for (let i = 0; i < 47; i++) {
        addCloud(`tied-${i}`, i % 2 ? 'a' : 'b', blocks('登 失 录 败', 'cloud target'), 6000 - i);
        addCloud(`varied-${i}`, 'a', blocks('登录失', `败 cloud-target${' pad'.repeat(i % 5)}`), 7000 + (i % 3));
      }
      addCloud('cloud-outside', 'c', blocks('登录失', '败 cloud-target'), 9000);
      addCloud('cloud-rewound', 'a', blocks('登录失', '败 cloud-target'), 9100, 9200);
      db.exec(`
        DROP VIEW messages_fts_rows;
        CREATE TABLE messages_fts_rows(fts_rowid INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, message_id TEXT NOT NULL);
        CREATE UNIQUE INDEX messages_fts_rows_message_id_idx ON messages_fts_rows(message_id);
        INSERT INTO messages_fts_rows SELECT rowid, message_id FROM messages_fts;
      `);

      const calls: Array<{ sql: string; params: unknown[]; rows: unknown[] }> = [];
      let issued = 0;
      const baseClient = state.client!;
      const client: DbClient = {
        ...baseClient,
        query: async <T,>(sql: string, params: unknown[] = []): Promise<T[]> => {
          const isCloudFts = sql.includes('messages_fts MATCH') && sql.includes('m.client_id >=');
          if (isCloudFts) issued += 1;
          const rows = await baseClient.query<T>(sql, params);
          if (isCloudFts) calls.push({ sql, params, rows });
          return rows;
        },
      };
      const fetchPage = await prepareChatHistorySearch(
        {
          ...defaults, sessionIds: ['a', 'b'], query: '登录失败 cloud-target',
          ftsPoolLimit: 10, filterVisibleConversationHits,
        },
        () => client,
      );
      await fetchPage({ limit: 10, offset: 0 });

      expect(calls).toHaveLength(issued);
      expect(new Set(calls.map((call) => call.params[1])).size).toBe(2);
      expect(calls.some((call) => call.sql.includes('OFFSET'))).toBe(true);
      for (const { sql, params, rows } of calls) {
        const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params)
          .map((row) => (row as { detail: string }).detail);
        expect(plan).toEqual(expect.arrayContaining([
          expect.stringMatching(/^SEARCH candidate USING .*uniq_messages_session_client \(session_id=\? AND client_id>\? AND client_id<\?\)/),
          expect.stringMatching(/^SEARCH candidate_row USING .*messages_fts_rows_message_id_idx \(message_id=\?\)/),
        ]));
        const everyMatchSql = sql
          .replace(/\+messages_fts\.rowid IN \([^)]*\)/, '1')
          .replaceAll('CROSS JOIN', 'JOIN')
          .replace('+messages_fts.rank, messages_fts.rowid', 'messages_fts.rank');
        expect(everyMatchSql).not.toContain('candidate');
        expect(everyMatchSql).toContain('ORDER BY messages_fts.rank\n');
        expect(rows.length).toBeGreaterThan(0);
        expect(rows).toEqual(db.prepare(everyMatchSql).all(...params));
      }
    },
  );

  it('reads a bounded number of cloud-history batches and still reaches matches beyond the first page', async () => {
    const insertRaw = (id: string, clientId: string, content: string, createdAt: number) => {
      db.prepare('INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES(?,?,?,?,?,?,?)')
        .run(id, clientId, 'a', 'assistant', content, createdAt, null);
      db.prepare('INSERT INTO messages_fts(message_id,session_id,role,content) VALUES(?,?,?,?)')
        .run(id, 'a', 'assistant', cjkSeg(content));
    };
    for (let i = 0; i < 30; i++) {
      insertRaw(
        `scan-noise-${i}`,
        `cloud-history:scan-noise-${i}`,
        JSON.stringify([{ type: 'text', text: `noise ${i} ` }, { type: 'text', text: 'plain' }]),
        5000 + i,
      );
    }
    insertRaw(
      'scan-target',
      'cloud-history:scan-target',
      JSON.stringify([{ type: 'text', text: 'run bui' }, { type: 'text', text: 'ld step' }]),
      4000,
    );

    const baseClient = state.client!;
    let scanQueries = 0;
    const countingClient: DbClient = {
      ...baseClient,
      query: async <T,>(sql: string, params: unknown[] = []): Promise<T[]> => {
        if (sql.includes('CROSS JOIN messages m')) scanQueries += 1;
        return baseClient.query<T>(sql, params);
      },
    };
    const fetchPage = await prepareChatHistorySearch(
      {
        ...defaults,
        sessionIds: ['a'],
        query: 'build',
        ftsPoolLimit: 10,
        fusePoolLimit: 10,
        filterVisibleConversationHits: false,
      },
      () => countingClient,
    );
    const res = await fetchPage({ limit: 10, offset: 0 });
    expect(res.hits.map((hit) => hit.messageId)).toContain('scan-target');
    expect(scanQueries).toBe(6);

    scanQueries = 0;
    const missPage = await prepareChatHistorySearch(
      {
        ...defaults,
        sessionIds: ['a'],
        query: 'zzzabsent',
        ftsPoolLimit: 5,
        fusePoolLimit: 5,
        filterVisibleConversationHits: false,
      },
      () => countingClient,
    );
    const missRes = await missPage({ limit: 5, offset: 0 });
    expect(missRes.hits).toEqual([]);
    expect(scanQueries).toBe(6);
  });

  it('recovers split Chinese and single English words in cloud-history across pages with visibleTier narrowing', async () => {
    const splitZh = JSON.stringify([
      { type: 'text', text: '检查登' },
      { type: 'text', text: '录失败原因' },
    ]);
    const nonAdjacentZh = JSON.stringify([
      { type: 'text', text: '登' },
      { type: 'text', text: '陆后录入日志' },
    ]);
    const splitEn = JSON.stringify([
      { type: 'text', text: 'run bui' },
      { type: 'text', text: 'ld step' },
    ]);
    const splitSubstringEn = JSON.stringify([
      { type: 'text', text: 'rebui' },
      { type: 'text', text: 'lding cache' },
    ]);
    const splitPairEn = JSON.stringify([
      { type: 'text', text: 'bui' },
      { type: 'text', text: 'ld target now' },
    ]);
    const insertRaw = (id: string, clientId: string, content: string, createdAt: number) => {
      db.prepare('INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES(?,?,?,?,?,?,?)')
        .run(id, clientId, 'a', 'assistant', content, createdAt, null);
      db.prepare('INSERT INTO messages_fts(message_id,session_id,role,content) VALUES(?,?,?,?)')
        .run(id, 'a', 'assistant', cjkSeg(content));
    };

    insertRaw('zh-split', 'cloud-history:zh-split', splitZh, 2000);
    insertRaw('zh-non-adj', 'cloud-history:zh-non-adj', nonAdjacentZh, 2100);
    insertRaw('en-split-old', 'cloud-history:en-split-old', splitEn, 1000);
    insertRaw('en-substring', 'cloud-history:en-substring', splitSubstringEn, 3000);
    insertRaw('en-pair', 'cloud-history:en-pair', splitPairEn, 2500);
    add('en-and', 'a', 'assistant', 2600, `build ${'spacer '.repeat(40)} target`);

    for (let i = 0; i < 60; i++) {
      const filler = JSON.stringify([{ type: 'text', text: `note ${i} ` }, { type: 'text', text: 'plain' }]);
      insertRaw(`cloud-noise-${i}`, `cloud-history:noise-${i}`, filler, 4000 + i);
    }
    for (let i = 0; i < 10; i++) {
      insertRaw(`cloud-bracket-${i}`, `cloud-history:bracket-${i}`, `[附件: img-${i}.png] note`, 5000 + i);
    }

    for (const filterVisible of [true, false]) {
      const zhRes = await searchChatHistoryHybrid({
        ...defaults,
        sessionIds: ['a'],
        query: '登录失败',
        filterVisibleConversationHits: filterVisible,
      });
      expect(zhRes.hits.map((hit) => hit.messageId)).toEqual(['zh-split']);
      expect(zhRes.hits[0]?.snippet).toContain('<mark>登录失败</mark>');
      expect(zhRes.hits[0]?.snippet).not.toContain('"type"');
    }

    const toolSingleEn = await searchChatHistoryHybrid({
      ...defaults,
      sessionIds: ['a'],
      query: 'build',
      ftsPoolLimit: 50,
      fusePoolLimit: 50,
      filterVisibleConversationHits: false,
    });
    const toolSingleIds = toolSingleEn.hits.map((hit) => hit.messageId);
    expect(toolSingleIds).toContain('en-split-old');
    expect(toolSingleIds).not.toContain('en-substring');
    const splitHit = toolSingleEn.hits.find((hit) => hit.messageId === 'en-split-old');
    expect(splitHit?.snippet).toContain('<mark>build</mark>');
    expect(splitHit?.snippet).not.toContain('"type"');

    const toolPairEn = await searchChatHistoryHybrid({
      ...defaults,
      sessionIds: ['a'],
      query: 'build target',
      ftsPoolLimit: 50,
      fusePoolLimit: 50,
      filterVisibleConversationHits: false,
    });
    expect(toolPairEn.hits[0]?.messageId).toBe('en-pair');
    expect(toolPairEn.hits[0]?.snippet).not.toContain('"type"');
  });

  it('does not mark poolCapped when visible or multi-page rows exactly equal the limit boundary', async () => {
    for (let i = 0; i < 5; i++) {
      add(`exact-${i}`, 'a', 'assistant', 1000 + i, `exactboundary item ${i}`);
    }
    const exactSinglePage = await searchChatHistoryHybrid({
      ...defaults,
      sessionIds: ['a'],
      query: 'exactboundary',
      ftsPoolLimit: 5,
      fusePoolLimit: 5,
      filterVisibleConversationHits: true,
    });
    expect(exactSinglePage.hits).toHaveLength(5);
    expect(exactSinglePage.poolCapped).toBe(false);

    for (let i = 0; i < 19; i++) {
      const hidden = JSON.stringify({
        text: `plain text ${i}`,
        files: [{ name: 'fourpageboundary.txt', path: `/tmp/fourpageboundary-${i}.txt` }],
      });
      db.prepare('INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES(?,?,?,?,?,?,?)')
        .run(`hidden-4p-${i}`, `hidden-4p-${i}`, 'a', 'user', hidden, 2000 + i, null);
      db.prepare('INSERT INTO messages_fts(message_id,session_id,role,content) VALUES(?,?,?,?)')
        .run(`hidden-4p-${i}`, 'a', 'user', cjkSeg(hidden));
    }
    add('visible-4p', 'a', 'assistant', 1500, 'fourpageboundary visible');

    const exactFourPages = await searchChatHistoryHybrid({
      ...defaults,
      sessionIds: ['a'],
      query: 'fourpageboundary',
      ftsPoolLimit: 5,
      fusePoolLimit: 5,
      filterVisibleConversationHits: true,
    });
    expect(exactFourPages.hits.map((hit) => hit.messageId)).toEqual(['visible-4p']);
    expect(exactFourPages.poolCapped).toBe(false);

    add('overflow-4p', 'a', 'assistant', 1400, 'fourpageboundary overflow');
    const overFourPages = await searchChatHistoryHybrid({
      ...defaults,
      sessionIds: ['a'],
      query: 'fourpageboundary',
      ftsPoolLimit: 5,
      fusePoolLimit: 5,
      filterVisibleConversationHits: true,
    });
    expect(overFourPages.poolCapped).toBe(true);
  });

  it('enforces literal underscore filters in multi-token OR queries and shields ordinary hits from >4 pages of high-BM25 cloud-history noise', async () => {
    add('other-session-leak', 'b', 'assistant', 9000, 'foo_bar baz_qux in session b');
    add('space-noise', 'a', 'assistant', 8000, 'foo bar noise only');
    add('space-noise-2', 'a', 'assistant', 8001, 'baz qux noise only');
    add('baz-only', 'a', 'assistant', 7000, 'handle baz request');
    const nlUmlaut = JSON.stringify([{ type: 'text', text: 'check:\nÜ_build ok' }]);
    db.prepare('INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES(?,?,?,?,?,?,?)')
      .run('nl-umlaut', 'nl-umlaut', 'a', 'assistant', nlUmlaut, 6500, null);
    db.prepare('INSERT INTO messages_fts(message_id,session_id,role,content) VALUES(?,?,?,?)')
      .run('nl-umlaut', 'a', 'assistant', cjkSeg(nlUmlaut));
    const nlFooBar = JSON.stringify([{ type: 'text', text: 'check:\nfoo_bar ok' }]);
    db.prepare('INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES(?,?,?,?,?,?,?)')
      .run('nl-foo-bar', 'nl-foo-bar', 'a', 'assistant', nlFooBar, 6600, null);
    db.prepare('INSERT INTO messages_fts(message_id,session_id,role,content) VALUES(?,?,?,?)')
      .run('nl-foo-bar', 'a', 'assistant', cjkSeg(nlFooBar));

    const longBody = `${'documentation paragraph '.repeat(120)} foo_bar ${'closing notes '.repeat(120)}`;
    add('ordinary-long-true-hit', 'a', 'assistant', 1000, longBody);

    for (let i = 0; i < 45; i++) {
      const cloudMultiNoise = JSON.stringify([{ type: 'text', text: 'foo ' }, { type: 'text', text: 'bar' }]);
      db.prepare('INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES(?,?,?,?,?,?,?)')
        .run(`cloud-foo-bar-multi-${i}`, `cloud-history:foo-bar-multi-${i}`, 'a', 'assistant', cloudMultiNoise, 5000 + i, null);
      db.prepare('INSERT INTO messages_fts(message_id,session_id,role,content) VALUES(?,?,?,?)')
        .run(`cloud-foo-bar-multi-${i}`, 'a', 'assistant', cjkSeg(cloudMultiNoise));
    }
    for (let i = 0; i < 10; i++) {
      const cloudSingleNoise = JSON.stringify([{ type: 'text', text: 'foo bar' }]);
      db.prepare('INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES(?,?,?,?,?,?,?)')
        .run(`cloud-foo-bar-single-${i}`, `cloud-history:foo-bar-single-${i}`, 'a', 'assistant', cloudSingleNoise, 5100 + i, null);
      db.prepare('INSERT INTO messages_fts(message_id,session_id,role,content) VALUES(?,?,?,?)')
        .run(`cloud-foo-bar-single-${i}`, 'a', 'assistant', cjkSeg(cloudSingleNoise));
    }

    for (const filterVisible of [true, false]) {
      const singleRes = await searchChatHistoryHybrid({
        ...defaults,
        sessionIds: ['a'],
        query: 'foo_bar',
        ftsPoolLimit: 10,
        fusePoolLimit: 10,
        filterVisibleConversationHits: filterVisible,
      });
      expect(singleRes.hits.map((hit) => hit.messageId).sort()).toEqual([
        'nl-foo-bar',
        'ordinary-long-true-hit',
      ]);

      const multiRes = await searchChatHistoryHybrid({
        ...defaults,
        sessionIds: ['a'],
        query: 'foo_bar baz',
        ftsPoolLimit: 10,
        fusePoolLimit: 10,
        filterVisibleConversationHits: filterVisible,
      });
      const multiIds = multiRes.hits.map((hit) => hit.messageId);
      expect(multiIds).toContain('ordinary-long-true-hit');
      expect(multiIds).toContain('nl-foo-bar');
      expect(multiIds).toContain('baz-only');
      expect(multiIds).not.toContain('space-noise');
      expect(multiIds).not.toContain('other-session-leak');
      expect(multiIds.some((id) => id.startsWith('cloud-foo-bar-'))).toBe(false);

      const dualUnderscoreRes = await searchChatHistoryHybrid({
        ...defaults,
        sessionIds: ['a'],
        query: 'foo_bar baz_qux',
        ftsPoolLimit: 10,
        fusePoolLimit: 10,
        filterVisibleConversationHits: filterVisible,
      });
      expect(dualUnderscoreRes.hits.map((hit) => hit.messageId).sort()).toEqual([
        'nl-foo-bar',
        'ordinary-long-true-hit',
      ]);
    }

    const umlautRes = await searchChatHistoryHybrid({
      ...defaults,
      sessionIds: ['a'],
      query: 'foo_bar Ü_build',
      ftsPoolLimit: 10,
      fusePoolLimit: 10,
      filterVisibleConversationHits: true,
    });
    expect(umlautRes.hits.map((hit) => hit.messageId).sort()).toEqual([
      'nl-foo-bar',
      'nl-umlaut',
      'ordinary-long-true-hit',
    ]);

    const baseClient = state.client!;
    let nonCloudInitFtsQueries = 0;
    const countingClient: DbClient = {
      ...baseClient,
      query: async <T,>(sql: string, params: unknown[] = []): Promise<T[]> => {
        if (sql.includes('messages_fts') && !sql.includes('m.content GLOB ?')) {
          nonCloudInitFtsQueries += 1;
        }
        return baseClient.query<T>(sql, params);
      },
    };
    const initPage = await prepareChatHistorySearch(
      { ...defaults, sessionIds: ['a'], query: '__init__', filterVisibleConversationHits: false },
      () => countingClient,
    );
    await initPage({ limit: 10, offset: 0 });
    expect(nonCloudInitFtsQueries).toBe(1);

    const splitCloudTrue = JSON.stringify([
      { type: 'text', text: 'foo_' },
      { type: 'text', text: 'bar' },
    ]);
    db.prepare('INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES(?,?,?,?,?,?,?)')
      .run('cloud-split-true', 'cloud-history:split-true', 'c', 'assistant', splitCloudTrue, 2000, null);
    db.prepare('INSERT INTO messages_fts(message_id,session_id,role,content) VALUES(?,?,?,?)')
      .run('cloud-split-true', 'c', 'assistant', cjkSeg(splitCloudTrue));
    add('ordinary-c', 'c', 'assistant', 1000, longBody);
    const splitRes = await searchChatHistoryHybrid({
      ...defaults,
      sessionIds: ['c'],
      query: 'foo_bar',
      ftsPoolLimit: 10,
      fusePoolLimit: 10,
      filterVisibleConversationHits: false,
    });
    expect(splitRes.hits.map((hit) => hit.messageId)).toEqual(['ordinary-c', 'cloud-split-true']);
  });

  it('folds Greek final sigma consistently between FTS5 and visible tier checks', async () => {
    add('greek-osa', 'a', 'assistant', 1000, 'check ΟΣΑ prefix match');
    add('greek-odos', 'a', 'assistant', 1100, 'follow οδος route');
    const odosRes = await searchChatHistoryHybrid({
      ...defaults,
      sessionIds: ['a'],
      query: 'ΟΔΟΣ',
      filterVisibleConversationHits: true,
    });
    expect(odosRes.hits.map((hit) => hit.messageId)).toEqual(['greek-odos']);
    const sigmaRes = await searchChatHistoryHybrid({
      ...defaults,
      sessionIds: ['a'],
      query: 'οδοσ',
      filterVisibleConversationHits: true,
    });
    expect(sigmaRes.hits.map((hit) => hit.messageId)).toEqual(['greek-odos']);
  });
});
