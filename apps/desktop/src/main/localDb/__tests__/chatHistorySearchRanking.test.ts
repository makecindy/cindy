import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prepareChatHistorySearch, searchChatHistoryHybrid } from '../chatHistorySearch';
import { cjkSeg } from '../cjkSeg';

const state = vi.hoisted(() => ({ client: null as unknown }));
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
      query: async (sql: string, params: unknown[] = []) => {
        const actual = db.prepare(sql).all(...params);
        if (sql.includes('ORDER BY') && sql.includes('messages_fts MATCH')) {
          const legacy = sql.replace("AND messages_fts.rank MATCH 'bm25()'", '')
            .replace('ORDER BY messages_fts.rank', 'ORDER BY bm25(messages_fts)');
          comparisons.push({ actual, legacy: db.prepare(legacy).all(...params) });
          plans.push(...db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...params).map(row => (row as { detail: string }).detail));
        }
        return actual;
      },
    };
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

  it('avoids an external sort for high-hit FTS ranking', async () => {
    await searchChatHistoryHybrid(defaults);
    expect(plans.some(detail => detail.includes('USE TEMP B-TREE FOR ORDER BY'))).toBe(false);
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
});
