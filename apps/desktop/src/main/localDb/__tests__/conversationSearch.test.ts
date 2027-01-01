import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DbClient } from '../client/DbClient.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../client/current.js';
import * as schema from '../schema.js';

const mocks = vi.hoisted(() => ({
  searchChatHistoryHybrid: vi.fn(),
}));

vi.mock('../chatHistorySearch.js', () => ({
  prepareChatHistorySearch: async (args: unknown) => (page: unknown) =>
    mocks.searchChatHistoryHybrid({ ...(args as object), ...(page as object) }),
}));

import { searchConversations } from '../conversationSearch.js';
import { searchCompanionHistory } from '../ipc/botHistoryCore.js';
import { executeConversationSearch } from '../ipc/search.js';
import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import { cjkSeg } from '../cjkSeg.js';

const conversationSearchSource = readFileSync(
  resolve(__dirname, '..', 'conversationSearch.ts'),
  'utf8',
).replace(/\r\n?/g, '\n');

describe('conversationSearch source invariants', () => {
  it('includes visible AskUser cards in content search roles', () => {
    expect(conversationSearchSource).toContain(
      "const SEARCH_ROLES = ['user', 'assistant', 'ask_user', 'plan_review'] as const;",
    );
  });

  it('matches session titles through the shared display projection', () => {
    expect(conversationSearchSource).toContain(
      'conversationSearchTitle(row.title, request.unnamedLabel);',
    );
  });

  it('keeps the raw stored title in the session summary', () => {
    expect(conversationSearchSource).toContain('title: row.title,');
  });

  it('applies grouping-normalized workingDirs so remote project search is not window-bound', () => {
    expect(conversationSearchSource).toContain('applyWorkingDirFilter');
    expect(conversationSearchSource).toContain('normalizeWorkingDirForGrouping');
  });

  it('scopes content retrieval to searchable session ids including global search', () => {
    expect(conversationSearchSource).toContain('sessionIds: allowedSessionIds');
    expect(conversationSearchSource).not.toContain(
      'filters.sessionIds !== null || filters.workingDirs !== null',
    );
  });

  it('keeps FTS hits only when visible text matches, not merely because preview is non-empty', () => {
    expect(conversationSearchSource).toContain('visibleTextMatchesMessagesFtsQuery');
    expect(conversationSearchSource).toContain('preview.keywordMatchedVisibleText');
    expect(conversationSearchSource).not.toContain('preview.preview.length === 0 ? null : hit.ftsRank');
  });
});

function createSearchDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT 'New Maker',
      working_dir TEXT,
      project_dir TEXT,
      workspace_kind TEXT NOT NULL DEFAULT 'project',
      model TEXT NOT NULL DEFAULT 'claude-sonnet-4-6',
      scheduled_model_baseline TEXT,
      effort TEXT NOT NULL DEFAULT 'high',
      permission_mode TEXT NOT NULL DEFAULT 'ask',
      status TEXT NOT NULL DEFAULT 'active',
      sdk_session_id TEXT,
      total_token_usage INTEGER NOT NULL DEFAULT 0,
      total_cost_usd REAL NOT NULL DEFAULT 0,
      total_cost_usd_is_approximate INTEGER DEFAULT 0,
      total_cost_amount REAL NOT NULL DEFAULT 0,
      total_cost_currency TEXT,
      total_cost_is_approximate INTEGER NOT NULL DEFAULT 0,
      context_tokens INTEGER NOT NULL DEFAULT 0,
      context_window INTEGER NOT NULL DEFAULT 0,
      context_window_runtime INTEGER,
      fast_mode INTEGER NOT NULL DEFAULT 0,
      plan_mode_enabled INTEGER NOT NULL DEFAULT 0,
      cleared_at INTEGER,
      pinned_at INTEGER, snoozed_until INTEGER, snoozed_at INTEGER, archived_at INTEGER,
      hidden_at INTEGER,
      notifications_muted INTEGER NOT NULL DEFAULT 0,
      summary TEXT,
      provider_id TEXT,
      user_send_at INTEGER,
      last_activity_at INTEGER,
      agent_kind TEXT NOT NULL DEFAULT 'cc',
      orca_role TEXT,
      parent_session_id TEXT,
      forked_at_message_id TEXT,
      worktree_path TEXT,
      source TEXT NOT NULL DEFAULT 'desktop',
      feishu_open_id TEXT,
      feishu_bot_app_id TEXT,
      im_bot_context_id TEXT,
      im_user_id TEXT,
      im_default_route TEXT,
      used_project_context INTEGER NOT NULL DEFAULT 0,
      codex_history_has_product_prompt INTEGER,
      codex_plan_json TEXT,
      extra_dirs TEXT NOT NULL DEFAULT '[]',
      writable_dirs TEXT NOT NULL DEFAULT '[]',
      remote_host_id TEXT,
      agent_device_id TEXT,
      orca_remote_lead TEXT,
      created_by_session TEXT,
      active_turn_started_at INTEGER,
      active_turn_pid INTEGER,
      last_turn_ended_at INTEGER,
      last_turn_inbox_policy TEXT,
      list_preview TEXT,
      list_preview_role TEXT,
      list_message_count INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      tool_use_id TEXT,
      agent_meta TEXT,
      agent_kind TEXT,
      created_at INTEGER NOT NULL,
      rewind_at INTEGER
    );
    CREATE INDEX idx_messages_rewind_at ON messages(rewind_at) WHERE rewind_at IS NOT NULL;
    CREATE TABLE bot_profiles (
      id TEXT PRIMARY KEY, display_name TEXT NOT NULL, status TEXT NOT NULL, hidden_at INTEGER
    );
    CREATE TABLE bot_session_links (
      session_id TEXT PRIMARY KEY, bot_id TEXT NOT NULL, role TEXT NOT NULL, route_key TEXT
    );
    CREATE TABLE task_tags (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, name_customized INTEGER NOT NULL DEFAULT 0,
      color TEXT NOT NULL, favorite_order INTEGER, sort_order INTEGER, revision INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE session_task_tags (session_id TEXT NOT NULL, tag_id TEXT NOT NULL);
    CREATE TABLE plugin_task_requests(id TEXT PRIMARY KEY, plugin_id TEXT, operation TEXT, payload TEXT);
    CREATE TABLE project_aliases (
      project_key TEXT PRIMARY KEY, alias TEXT NOT NULL, updated_at INTEGER NOT NULL
    );
  `);
  return db;
}

function makeSearchDbClient(db: Database.Database): DbClient {
  return {
    drizzle: drizzle(db, { schema }),
    query: async (sql: string, params: unknown[] = []) => db.prepare(sql).all(...params),
  } as unknown as DbClient;
}

function insertSearchSession(
  db: Database.Database,
  id: string,
  updatedAt: number,
  userSendAt: number | null,
): void {
  db.prepare(
    `INSERT INTO sessions (id, title, status, source, agent_kind, user_send_at, created_at, updated_at)
     VALUES (?, ?, 'active', 'desktop', 'cc', ?, ?, ?)`,
  ).run(id, `needle ${id}`, userSendAt, updatedAt, updatedAt);
}

afterEach(() => {
  clearCurrentDbClient();
  vi.useRealTimers();
  mocks.searchChatHistoryHybrid.mockReset();
});

it('matches whole title characters and returns offsets in the original title', async () => {
  const db = createSearchDb();
  setCurrentDbClient(makeSearchDbClient(db), 'test-user');
  mocks.searchChatHistoryHybrid.mockResolvedValue({ hits: [], vectorUsed: false, vectorSkipReason: null });
  try {
    db.exec(`
      INSERT INTO sessions (id, title, created_at, updated_at) VALUES
        ('release', '📌 发布 🚀', 1, 1),
        ('unrelated', '🙂 周报 🪀', 2, 2),
        ('city', 'İstanbul', 3, 3);
    `);
    for (const [query, id, indices] of [['🚀', 'release', [6, 7]], ['bul', 'city', [5, 6, 7]]] as const) {
      const { results } = await searchConversations({ query, semanticMode: 'keyword' });
      expect(results.map(item => [item.session.id, item.titleMatchIndices])).toEqual([[id, indices]]);
    }
  } finally { db.close(); }
});

it('searches task pins and pinned project history before limiting the page', async () => {
  const db = createSearchDb();
  setCurrentDbClient(makeSearchDbClient(db), 'test-user');
  mocks.searchChatHistoryHybrid.mockResolvedValue({ hits: [], vectorUsed: false, vectorSkipReason: null });
  try {
    db.exec(`
      INSERT INTO sessions (id, title, working_dir, remote_host_id, pinned_at, created_at, updated_at) VALUES
        ('older', 'needle', '/repo', NULL, NULL, 1, 1),
        ('pinned', 'needle', '/another', NULL, 2, 2, 2),
        ('ssh', 'needle', '/repo', 'another-host', NULL, 3, 3),
        ('unrelated', 'needle', '/another', NULL, NULL, 4, 4);
    `);
    const request = { query: 'needle', limit: 2, filters: { pinnedProjectKeys: ['local:/repo'] } };
    expect((await searchConversations(request)).results.map(item => item.session.id)).toEqual(['pinned', 'older']);
    const individualPins = await searchConversations({ ...request, filters: { pinnedProjectKeys: [] } });
    expect(individualPins.results.map(item => item.session.id)).toEqual(['pinned']);
  } finally { db.close(); }
});

it('applies remote project membership before cutting the directory result page', async () => {
  const db = createSearchDb();
  setCurrentDbClient(makeSearchDbClient(db), 'test-user');
  mocks.searchChatHistoryHybrid.mockResolvedValue({ hits: [], vectorUsed: false, vectorSkipReason: null });
  try {
    db.exec(`
      INSERT INTO sessions (id, title, working_dir, workspace_kind, created_at, updated_at) VALUES
        ('task', 'needle', '/repo', 'project', 1, 1),
        ('dialogue', 'needle', '/repo', 'dialogue', 2, 2);
    `);
    const rows = await runDeviceLinkInvokeContext(
      { controllerDeviceId: 'fixture', channel: 'local-db:conversations:search' },
      () => executeConversationSearch({
        query: 'needle', sortBy: 'activityDesc', limit: 1,
        filters: { workingDirs: ['/repo'], projectTasksOnly: true },
      }),
    );
    expect(rows.results.map(item => item.session.id)).toEqual(['task']);
  } finally { db.close(); }
});

it('finds a pure page task by its persisted plugin name', async () => {
  const db = createSearchDb();
  setCurrentDbClient(makeSearchDbClient(db), 'test-user');
  mocks.searchChatHistoryHybrid.mockResolvedValue({ hits: [], vectorUsed: false, vectorSkipReason: null });
  try {
    db.exec(`
      INSERT INTO sessions (id, title, source, agent_kind, model, created_at, updated_at)
        VALUES ('page', 'New Maker', 'plugin-page', '', '', 100, 100);
      INSERT INTO plugin_task_requests VALUES
        ('page', 'fixture', 'createPage', '{"name":"Boards by Example","viewId":"editor","sourceKey":"local"}');
    `);
    const hit = (await searchConversations({ query: 'Boards', unnamedLabel: 'Unnamed task' })).results[0];
    expect(hit?.session).toMatchObject({ id: 'page', title: 'New Maker', source: 'plugin-page',
      pluginSession: { instanceId: 'fixture', name: 'Boards by Example' } });
    expect((await searchConversations({ query: 'Boards', filters: { agentKind: 'cc' } })).results).toEqual([]);
  } finally { db.close(); }
});

it.each(['ordinary', 'specific'] as const)('applies the %s task source before ranking the top 24', async (scope) => {
  const db = createSearchDb();
  setCurrentDbClient(makeSearchDbClient(db), 'test-user');
  mocks.searchChatHistoryHybrid.mockResolvedValue({ hits: [], vectorUsed: false, vectorSkipReason: null });
  const addPage = (id: string, plugin: string, updatedAt: number) => {
    db.prepare("INSERT INTO sessions (id, title, source, agent_kind, created_at, updated_at) VALUES (?, 'needle', 'plugin-page', '', ?, ?)")
      .run(id, updatedAt, updatedAt);
    db.prepare("INSERT INTO plugin_task_requests VALUES (?, ?, 'createPage', ?)").run(id, plugin, '{"name":"Editor"}');
  };
  try {
    for (let index = 0; index < 24; index++) {
      if (scope === 'ordinary') addPage('other-' + index, 'other', 200 + index);
      else insertSearchSession(db, 'other-' + index, 200 + index, null);
    }
    if (scope === 'ordinary') insertSearchSession(db, 'target', 100, null);
    else {
      addPage('target', 'editor', 100);
      addPage('other-plugin', 'other', 300);
    }
    const pluginSource = scope === 'ordinary' ? 'ordinary' : ['editor'];
    const filters = { pluginSource } satisfies NonNullable<Parameters<typeof searchConversations>[0]['filters']>;
    const request = { query: 'needle', limit: 24, sortBy: 'activityDesc' as const };
    expect((await searchConversations(request)).results).toHaveLength(24);
    expect((await searchConversations({ ...request, filters })).results.map(hit => hit.session.id)).toEqual(['target']);
  } finally { db.close(); }
});

describe('explicit task search', () => {
  it('requires all keywords in one visible message and never combines title or other messages', async () => {
    const db = createSearchDb();
    const client = makeSearchDbClient(db);
    setCurrentDbClient(client, 'test-user');
    db.exec('CREATE VIRTUAL TABLE messages_fts USING fts5(message_id UNINDEXED, content)');
    db.exec('CREATE VIEW messages_fts_rows AS SELECT rowid AS fts_rowid, message_id FROM messages_fts');
    const add = (id: string, sessionId: string, content: string, rewindAt: number | null = null) => {
      db.prepare('INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES(?,?,?,?,?,?,?)')
        .run(id, id, sessionId, 'user', content, 100, rewindAt);
      db.prepare('INSERT INTO messages_fts(message_id,content) VALUES(?,?)').run(id, cjkSeg(content));
    };
    try {
      for (const id of ['both', 'one', 'gapped', 'hidden', 'same']) insertSearchSession(db, id, 100, null);
      for (let index = 0; index < 205; index++) {
        add(`noise-${index}`, 'one', JSON.stringify({ text: '登录', attachments: [{ filename: '缓存' }] }));
      }
      add('a', 'both', '登录失败');
      add('b', 'both', '缓存');
      add('c', 'gapped', '登录，失败');
      add('d', 'hidden', JSON.stringify({ text: '登录', attachments: [{ filename: '缓存' }] }));
      add('e', 'hidden', '缓存', 101);
      add('same-message', 'same', '登录后清除缓存');
      add('middle-chinese', 'one', '这里的构建目录太大了，清理一下旧缓存再继续。');
      const middlePhrase = await searchConversations({ query: '"目录太大了，清理一下"' });
      expect(middlePhrase.results.map((item) => item.session.id)).toEqual(['one']);
      const middleAll = await searchConversations({ query: '+ 目录太大 清理一下' });
      expect(middleAll.results[0]?.contentHits.map((hit) => hit.messageId)).toEqual(['middle-chinese']);
      const separatedCharacters = await searchConversations({ query: '+ 目录太大 清下' });
      expect(separatedCharacters.results).toEqual([]);
      const exact = await searchConversations({ query: '"登录失败"' });
      expect(exact.results.map((item) => item.session.id)).toEqual(['both']);
      const all = await searchConversations({ query: '登录 + 缓存' });
      expect(all.results.map((item) => item.session.id)).toEqual(['same']);
      expect(all.results[0].contentHits.map((hit) => hit.messageId)).toEqual(['same-message']);
      expect(all.vectorUsed).toBe(false);
      const titleAndContent = await searchConversations({ query: '+ both 缓存' });
      expect(titleAndContent.results).toEqual([]);
      const titleOnly = await searchConversations({ query: '+ needle both' });
      expect(titleOnly.results.map((item) => item.session.id)).toEqual(['both']);
      const scoped = await searchConversations({ query: '+ 登录 缓存', filters: { sessionIds: ['one'] } });
      expect(scoped.results).toEqual([]);
      db.prepare('UPDATE messages SET created_at = 1000 WHERE id = ?').run('same-message');
      const newest = await searchConversations({ query: '+ 登录', limit: 1 });
      expect(newest.results.map((item) => item.session.id)).toEqual(['same']);
      add('emoji-only', 'one', '🔥 build failed');
      add('punctuation-only', 'gapped', '!!!');
      add('indexed-only', 'both', 'cache');
      add('emoji-and-cache', 'same', '🔥 cache');
      for (const query of ['"🔥" cache', '"!!!" cache']) {
        const mixed = await searchConversations({ query });
        const messageIds = mixed.results.flatMap((item) => item.contentHits.map((hit) => hit.messageId));
        expect(messageIds.sort()).toEqual([
          query.includes('🔥') ? 'emoji-only' : 'punctuation-only',
          'indexed-only', 'emoji-and-cache',
        ].sort());
      }
      const mixedAll = await searchConversations({ query: '+ "🔥" cache' });
      expect(mixedAll.results.flatMap((item) => item.contentHits.map((hit) => hit.messageId))).toEqual(['emoji-and-cache']);
      for (let index = 0; index < 1001; index++) add(`wide-${index}`, 'one', 'wide');
      const querySpy = vi.spyOn(client, 'query');
      const capped = await searchConversations({ query: '+ wide' });
      expect(capped.poolCapped).toBe(true);
      expect(querySpy).toHaveBeenCalledTimes(6);
    } finally { clearCurrentDbClient(client); db.close(); }
  });

  it('uses FTS phrase pre-filtering for quoted queries without requiring + or match-all', async () => {
    const db = createSearchDb();
    const client = makeSearchDbClient(db);
    setCurrentDbClient(client, 'test-user');
    db.exec("CREATE VIRTUAL TABLE messages_fts USING fts5(message_id UNINDEXED, content, tokenize='porter unicode61')");
    const add = (id: string, sessionId: string, content: string, createdAt: number) => {
      db.prepare('INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES(?,?,?,?,?,?,?)')
        .run(id, id, sessionId, 'assistant', content, createdAt, null);
      db.prepare('INSERT INTO messages_fts(message_id,content) VALUES(?,?)').run(id, cjkSeg(content));
    };
    try {
      insertSearchSession(db, 'target', 100, null);
      insertSearchSession(db, 'noise', 9000, null);
      const longPreamble = `iOS build step ${'x'.repeat(240)} manifest.json `;
      add('old-exact-manifest', 'target', `${longPreamble}updated ios_build_manifest path`, 100);
      add('old-exact-phrase', 'target', `login check ${'y'.repeat(240)} failed with login error today`, 110);
      for (let index = 0; index < 1050; index++) {
        add(`noise-${index}`, 'noise', `iOS build ${index} and manifest.json with login retry`, 1000 + index);
      }

      const quotedUnderscore = await searchConversations({ query: '"ios_build_manifest"' });
      expect(quotedUnderscore.poolCapped).toBe(true);
      expect(quotedUnderscore.results.map((item) => item.session.id)).toEqual(['target']);
      expect(quotedUnderscore.results[0]?.contentHits.map((hit) => hit.messageId)).toEqual(['old-exact-manifest']);
      expect(quotedUnderscore.results[0]?.contentHit?.snippet).toContain('ios_build_manifest');

      const quotedPrefix = await searchConversations({ query: '"ios_build_man"' });
      expect(quotedPrefix.poolCapped).toBe(true);
      expect(quotedPrefix.results.map((item) => item.session.id)).toEqual(['target']);
      expect(quotedPrefix.results[0]?.contentHits.map((hit) => hit.messageId)).toEqual(['old-exact-manifest']);

      const quotedPhrase = await searchConversations({ query: '"login error"' });
      expect(quotedPhrase.poolCapped).toBe(true);
      expect(quotedPhrase.results.map((item) => item.session.id)).toEqual(['target']);
      expect(quotedPhrase.results[0]?.contentHits.map((hit) => hit.messageId)).toEqual(['old-exact-phrase']);
      expect(quotedPhrase.results[0]?.contentHit?.snippet).toContain('login error');

      const curlyQuoted = await searchConversations({ query: '“ios_build_manifest”' });
      expect(curlyQuoted.poolCapped).toBe(true);
      expect(curlyQuoted.results[0]?.contentHits.map((hit) => hit.messageId)).toEqual(['old-exact-manifest']);
    } finally { clearCurrentDbClient(client); db.close(); }
  });

  it('keeps fallback budget, truncation accuracy, newest-3 per session, and cloud relevance tiers', async () => {
    const db = createSearchDb();
    const client = makeSearchDbClient(db);
    setCurrentDbClient(client, 'test-user');
    db.exec("CREATE VIRTUAL TABLE messages_fts USING fts5(message_id UNINDEXED, content, tokenize='porter unicode61')");
    const add = (id: string, sessionId: string, content: string, createdAt: number) => {
      db.prepare('INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES(?,?,?,?,?,?,?)')
        .run(id, id, sessionId, 'assistant', content, createdAt, null);
      db.prepare('INSERT INTO messages_fts(message_id,content) VALUES(?,?)').run(id, cjkSeg(content));
    };
    try {
      insertSearchSession(db, 'multi', 1000, null);
      insertSearchSession(db, 'structured-old', 900, null);
      insertSearchSession(db, 'noise', 2000, null);
      add('raw-1', 'multi', 'login error 1', 100);
      add('raw-2', 'multi', 'login error 2', 110);
      add('raw-3', 'multi', 'login error 3', 120);
      add('json-newest', 'multi', JSON.stringify([{ type: 'text', text: 'login\nerror newest' }]), 500);
      add('json-beyond-200', 'structured-old', JSON.stringify([{ type: 'text', text: 'login\nerror old' }]), 90);
      for (let index = 0; index < 210; index++) {
        add(`login-fine-${index}`, 'noise', `login fine ${index}`, 1000 + index);
      }

      const merged = await searchConversations({ query: '"login error"' });
      expect(merged.poolCapped).toBe(false);
      expect(merged.results.map((item) => item.session.id).sort()).toEqual(['multi', 'structured-old']);
      const multiResult = merged.results.find((item) => item.session.id === 'multi');
      expect(multiResult?.contentHits.map((hit) => hit.messageId)).toEqual(['json-newest', 'raw-3', 'raw-2']);

      insertSearchSession(db, 'bot-cloud', 100, null);
      insertSearchSession(db, 'local-all', 5000, null);
      db.exec(`
        UPDATE sessions SET title = 'Cloud', source = 'bot' WHERE id = 'bot-cloud';
        INSERT INTO bot_profiles (id, display_name, status) VALUES ('bot-1', 'Cloud', 'active');
        INSERT INTO bot_session_links (session_id, bot_id, role) VALUES ('bot-cloud', 'bot-1', 'canonical');
      `);
      db.prepare('INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES(?,?,?,?,?,?,?)')
        .run('local-all-msg', 'local-all-client', 'local-all', 'assistant', 'login worked, then error happened', 5000, null);
      mocks.searchChatHistoryHybrid.mockResolvedValueOnce({
        hits: [
          {
            messageId: 'local-all-msg',
            sessionId: 'local-all',
            role: 'assistant',
            createdAt: 5000,
            snippet: 'login worked, then error happened',
            score: 0.03,
            ftsRank: 1,
            vectorRank: null,
            vectorDistance: null,
            context: [{
              id: 'local-all-msg',
              sessionId: 'local-all',
              role: 'assistant',
              content: 'login worked, then error happened',
              toolUseId: null,
              agentMeta: null,
              createdAt: 5000,
              rewindAt: null,
              isHit: true,
            }],
          },
        ],
        sessions: {},
        vectorUsed: false,
        vectorSkipReason: null,
        nextOffset: null,
        hasMore: false,
        poolSize: 1,
        poolCapped: false,
      });
      const cloudRanked = await searchConversations(
        { query: 'login error', semanticMode: 'keyword', limit: 2 },
        {
          searchCloudCompanions: async () => [
            { teammateId: 'bot-1', messageId: 'cloud-exact', role: 'assistant', text: 'hit login error on startup', createdAt: 100 },
          ],
        },
      );
      expect(cloudRanked.results.map((item) => item.session.id)).toEqual(['bot-cloud', 'local-all']);
    } finally { clearCurrentDbClient(client); db.close(); }
  });

  it('preserves explicit substring matches for mid-word, Porter stem, combining mark, and structured JSON messages', async () => {
    const db = createSearchDb();
    const client = makeSearchDbClient(db);
    setCurrentDbClient(client, 'test-user');
    db.exec("CREATE VIRTUAL TABLE messages_fts USING fts5(message_id UNINDEXED, content, tokenize='porter unicode61')");
    const add = (id: string, sessionId: string, content: string, createdAt: number) => {
      db.prepare('INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES(?,?,?,?,?,?,?)')
        .run(id, id, sessionId, 'assistant', content, createdAt, null);
      db.prepare('INSERT INTO messages_fts(message_id,content) VALUES(?,?)').run(id, cjkSeg(content));
    };
    try {
      for (const id of ['midword', 'porter', 'combining', 'json-nl', 'json-blocks']) {
        insertSearchSession(db, id, 100, null);
      }
      add('m-midword', 'midword', 'prelogin error and ios_build_manifest', 100);
      add('m-porter', 'porter', 'foo running fast', 110);
      add('m-combining', 'combining', 'foo cafe\u0301teria open', 120);
      add('m-json-nl', 'json-nl', JSON.stringify([{ type: 'text', text: 'login\nerror' }]), 130);
      add('m-json-blocks', 'json-blocks', JSON.stringify([{ type: 'text', text: 'login' }, { type: 'text', text: 'error' }]), 140);

      const loginError = await searchConversations({ query: '"login error"' });
      expect(loginError.results.map((item) => item.session.id).sort()).toEqual([
        'json-blocks',
        'json-nl',
        'midword',
      ]);

      const midUnderscore = await searchConversations({ query: '"os_build_manifest"' });
      expect(midUnderscore.results.map((item) => item.session.id)).toEqual(['midword']);

      const porterPrefix = await searchConversations({ query: '"foo runn"' });
      expect(porterPrefix.results.map((item) => item.session.id)).toEqual(['porter']);

      const combiningPrefix = await searchConversations({ query: '"foo cafe\u0301"' });
      expect(combiningPrefix.results.map((item) => item.session.id)).toEqual(['combining']);
    } finally { clearCurrentDbClient(client); db.close(); }
  });

  it('finds older structured JSON phrase hits before broad explicit fallback saturates on single-token noise', async () => {
    const db = createSearchDb();
    const client = makeSearchDbClient(db);
    setCurrentDbClient(client, 'test-user');
    db.exec("CREATE VIRTUAL TABLE messages_fts USING fts5(message_id UNINDEXED, content, tokenize='porter unicode61')");
    const add = (id: string, sessionId: string, content: string, createdAt: number) => {
      db.prepare('INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES(?,?,?,?,?,?,?)')
        .run(id, id, sessionId, 'assistant', content, createdAt, null);
      db.prepare('INSERT INTO messages_fts(message_id,content) VALUES(?,?)').run(id, cjkSeg(content));
    };
    try {
      insertSearchSession(db, 'structured-old', 100, null);
      insertSearchSession(db, 'noise', 5000, null);
      add(
        'old-json',
        'structured-old',
        JSON.stringify([{ type: 'text', text: 'login' }, { type: 'text', text: 'error' }]),
        100,
      );
      for (let index = 0; index < 1005; index++) {
        add(`login-fine-${index}`, 'noise', `login fine ${index}`, 1000 + index);
      }

      const matchAll = await searchConversations({ query: '+ "login error"' });
      expect(matchAll.results.map((item) => item.session.id)).toEqual(['structured-old']);
      expect(matchAll.poolCapped).toBe(true);

      const quoted = await searchConversations({ query: '"login error"' });
      expect(quoted.results.map((item) => item.session.id)).toEqual(['structured-old']);
      expect(quoted.poolCapped).toBe(true);
    } finally { clearCurrentDbClient(client); db.close(); }
  });

  it('still runs broad explicit fallback to find newer newline JSON matches after all-token pass caps', async () => {
    const db = createSearchDb();
    const client = makeSearchDbClient(db);
    setCurrentDbClient(client, 'test-user');
    db.exec("CREATE VIRTUAL TABLE messages_fts USING fts5(message_id UNINDEXED, content, tokenize='porter unicode61')");
    const add = (id: string, sessionId: string, content: string, createdAt: number) => {
      db.prepare('INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES(?,?,?,?,?,?,?)')
        .run(id, id, sessionId, 'assistant', content, createdAt, null);
      db.prepare('INSERT INTO messages_fts(message_id,content) VALUES(?,?)').run(id, cjkSeg(content));
    };
    try {
      insertSearchSession(db, 'and-noise', 3000, null);
      insertSearchSession(db, 'newer-json', 5000, null);
      for (let index = 0; index < 1001; index++) {
        add(`and-noise-${index}`, 'and-noise', `login succeeded but error persists ${index}`, 1000 + index);
      }
      add(
        'newer-json-nl',
        'newer-json',
        JSON.stringify([{ type: 'text', text: 'login\nerror' }]),
        5000,
      );

      const quoted = await searchConversations({ query: '"login error"' });
      expect(quoted.results.map((item) => item.session.id)).toEqual(['newer-json']);
      expect(quoted.poolCapped).toBe(true);
    } finally { clearCurrentDbClient(client); db.close(); }
  });

  it('runs the broader pass for capped repeated-token phrases and projects cloud-history imported replies', async () => {
    const db = createSearchDb();
    const client = makeSearchDbClient(db);
    setCurrentDbClient(client, 'test-user');
    db.exec("CREATE VIRTUAL TABLE messages_fts USING fts5(message_id UNINDEXED, content, tokenize='porter unicode61')");
    const add = (id: string, sessionId: string, content: string, createdAt: number, clientId = id) => {
      db.prepare('INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES(?,?,?,?,?,?,?)')
        .run(id, clientId, sessionId, 'assistant', content, createdAt, null);
      db.prepare('INSERT INTO messages_fts(message_id,content) VALUES(?,?)').run(id, cjkSeg(content));
    };
    try {
      insertSearchSession(db, 'older-repeat', 3000, null);
      insertSearchSession(db, 'newer-repeat-json', 5000, null);
      insertSearchSession(db, 'cloud-imported', 4000, null);
      for (let index = 0; index < 1001; index++) {
        add(`repeat-${index}`, 'older-repeat', `very very old ${index}`, 1000 + index);
      }
      add(
        'newer-very-nl',
        'newer-repeat-json',
        JSON.stringify([{ type: 'text', text: 'very\nvery' }]),
        5000,
      );
      add(
        'cloud-split',
        'cloud-imported',
        JSON.stringify([{ type: 'text', text: 'bui' }, { type: 'text', text: 'ld target' }]),
        4000,
        'cloud-history:cloud-split',
      );

      const repeated = await searchConversations({ query: '"very very"' });
      expect(repeated.results.map((item) => item.session.id)).toContain('newer-repeat-json');
      expect(repeated.poolCapped).toBe(true);

      const imported = await searchConversations({ query: '"build target"' });
      expect(imported.results.map((item) => item.session.id)).toEqual(['cloud-imported']);
    } finally { clearCurrentDbClient(client); db.close(); }
  });

  it('does not let Porter prefix expansion on single-token quoted queries exhaust the budget with stem-distinct words', async () => {
    const db = createSearchDb();
    const client = makeSearchDbClient(db);
    setCurrentDbClient(client, 'test-user');
    db.exec("CREATE VIRTUAL TABLE messages_fts USING fts5(message_id UNINDEXED, content, tokenize='porter unicode61')");
    const add = (id: string, sessionId: string, content: string, createdAt: number) => {
      db.prepare('INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES(?,?,?,?,?,?,?)')
        .run(id, id, sessionId, 'assistant', content, createdAt, null);
      db.prepare('INSERT INTO messages_fts(message_id,content) VALUES(?,?)').run(id, cjkSeg(content));
    };
    try {
      insertSearchSession(db, 'older-running', 100, null);
      insertSearchSession(db, 'runner-noise', 5000, null);
      add('old-running', 'older-running', 'task is running smoothly', 100);
      for (let index = 0; index < 1001; index++) {
        add(`runner-${index}`, 'runner-noise', `runner job ${index}`, 1000 + index);
      }

      const running = await searchConversations({ query: '"running"' });
      expect(running.results.map((item) => item.session.id)).toEqual(['older-running']);
      expect(running.poolCapped).toBe(false);
    } finally { clearCurrentDbClient(client); db.close(); }
  });

  it('skips vector noise for single underscore identifiers and promotes exact literal content matches', async () => {
    const db = createSearchDb();
    const client = makeSearchDbClient(db);
    setCurrentDbClient(client, 'test-user');
    try {
      insertSearchSession(db, 'scattered', 300, null);
      insertSearchSession(db, 'exact', 200, null);
      db.prepare('INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES(?,?,?,?,?,?,?)')
        .run('m-scatter', 'c-scatter', 'scattered', 'assistant', 'iOS app build step', 300, null);
      db.prepare('INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES(?,?,?,?,?,?,?)')
        .run('m-exact', 'c-exact', 'exact', 'assistant', 'read Directory.Build.targets now', 200, null);
      db.prepare('INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES(?,?,?,?,?,?,?)')
        .run('m-partial', 'c-partial', 'scattered', 'assistant', 'Build Build Build', 250, null);

      for (const compoundQuery of [
        'ios_build_manifest',
        'Directory.Build.targets',
        'maker:get-session',
        'cindy-github',
        '.env',
        '--force-with-lease',
      ]) {
        mocks.searchChatHistoryHybrid.mockResolvedValueOnce({
          hits: [],
          sessions: {},
          vectorUsed: false,
          vectorSkipReason: null,
          nextOffset: null,
          hasMore: false,
          poolSize: 0,
          poolCapped: false,
        });
        await searchConversations({ query: compoundQuery });
        expect(mocks.searchChatHistoryHybrid).toHaveBeenLastCalledWith(
          expect.objectContaining({ query: compoundQuery, skipVector: true }),
        );
      }

      for (const nonCompoundQuery of ['done.', 'error: timeout', 'cindy-github hotfix']) {
        mocks.searchChatHistoryHybrid.mockResolvedValueOnce({
          hits: [],
          sessions: {},
          vectorUsed: false,
          vectorSkipReason: null,
          nextOffset: null,
          hasMore: false,
          poolSize: 0,
          poolCapped: false,
        });
        await searchConversations({ query: nonCompoundQuery });
        expect(mocks.searchChatHistoryHybrid).toHaveBeenLastCalledWith(
          expect.objectContaining({ query: nonCompoundQuery, skipVector: false }),
        );
      }

      mocks.searchChatHistoryHybrid.mockResolvedValueOnce({
        hits: [
          {
            messageId: 'm-partial',
            sessionId: 'scattered',
            role: 'assistant',
            createdAt: 250,
            snippet: 'Build Build Build',
            score: 0.03,
            ftsRank: 1,
            vectorRank: null,
            vectorDistance: null,
            context: [{ id: 'm-partial', sessionId: 'scattered', role: 'assistant', content: 'Build Build Build', toolUseId: null, agentMeta: null, createdAt: 250, rewindAt: null, isHit: true }],
          },
          {
            messageId: 'm-exact',
            sessionId: 'exact',
            role: 'assistant',
            createdAt: 200,
            snippet: 'read Directory.Build.targets now',
            score: 0.01,
            ftsRank: 2,
            vectorRank: null,
            vectorDistance: null,
            context: [{ id: 'm-exact', sessionId: 'exact', role: 'assistant', content: 'read Directory.Build.targets now', toolUseId: null, agentMeta: null, createdAt: 200, rewindAt: null, isHit: true }],
          },
        ],
        sessions: {},
        vectorUsed: false,
        vectorSkipReason: null,
        nextOffset: null,
        hasMore: false,
        poolSize: 2,
        poolCapped: false,
      });
      const compoundOnly = await searchConversations({ query: 'Directory.Build.targets', semanticMode: 'keyword' });
      expect(compoundOnly.results.map((item) => item.session.id)).toEqual(['exact']);

      mocks.searchChatHistoryHybrid.mockResolvedValueOnce({
        hits: [
          {
            messageId: 'm-partial',
            sessionId: 'scattered',
            role: 'assistant',
            createdAt: 250,
            snippet: 'Build Build Build',
            score: 0.03,
            ftsRank: 1,
            vectorRank: null,
            vectorDistance: null,
            context: [{ id: 'm-partial', sessionId: 'scattered', role: 'assistant', content: 'Build Build Build', toolUseId: null, agentMeta: null, createdAt: 250, rewindAt: null, isHit: true }],
          },
          {
            messageId: 'm-exact',
            sessionId: 'exact',
            role: 'assistant',
            createdAt: 200,
            snippet: 'read Directory.Build.targets now',
            score: 0.01,
            ftsRank: 2,
            vectorRank: null,
            vectorDistance: null,
            context: [{ id: 'm-exact', sessionId: 'exact', role: 'assistant', content: 'read Directory.Build.targets now', toolUseId: null, agentMeta: null, createdAt: 200, rewindAt: null, isHit: true }],
          },
        ],
        sessions: {},
        vectorUsed: false,
        vectorSkipReason: null,
        nextOffset: null,
        hasMore: false,
        poolSize: 2,
        poolCapped: false,
      });
      const ranked = await searchConversations({ query: 'Directory Build targets', semanticMode: 'keyword' });
      expect(ranked.results.map((item) => item.session.id)).toEqual(['exact', 'scattered']);
    } finally { clearCurrentDbClient(client); db.close(); }
  });
});

describe('conversationSearch remote project aliases', () => {
  it.each(['/repo', 'C:/Repo'])('finds uncached alias hits in %s before limiting results', async (root) => {
    const db = createSearchDb();
    const client = makeSearchDbClient(db);
    setCurrentDbClient(client, 'test-user');
    mocks.searchChatHistoryHybrid.mockResolvedValue({
      hits: [], sessions: {}, vectorUsed: false, vectorSkipReason: null,
      nextOffset: null, hasMore: false, poolSize: 0, poolCapped: false,
    });
    try {
      for (let i = 0; i < 200; i += 1) insertSearchSession(db, `recent-${i}`, 1000 + i, null);
      const worktree = `${root}/.cindy-worktrees/branch`;
      for (const id of ['older', 'worktree', 'archived', 'hidden', 'worker', 'dialogue', 'ssh']) {
        insertSearchSession(db, id, 10, null);
        db.prepare('UPDATE sessions SET working_dir = ? WHERE id = ?').run(root, id);
      }
      db.prepare('UPDATE sessions SET working_dir = ? WHERE id = ?').run(worktree, 'worktree');
      db.prepare('UPDATE sessions SET working_dir = ?, project_dir = ? WHERE id = ?').run('/tmp/arbitrary-checkout', root, 'older');
      db.exec("UPDATE sessions SET status = 'archived' WHERE id = 'archived'");
      db.exec("UPDATE sessions SET hidden_at = 1 WHERE id = 'hidden'");
      db.exec("UPDATE sessions SET orca_role = 'worker' WHERE id = 'worker'");
      db.exec("UPDATE sessions SET workspace_kind = 'dialogue' WHERE id = 'dialogue'");
      db.exec("UPDATE sessions SET remote_host_id = 'ssh-host' WHERE id = 'ssh'");
      db.prepare('INSERT INTO project_aliases VALUES (?, ?, ?)').run(`local:${root.toLowerCase()}`, 'Customer Portal', 10);
      const request = { query: 'CUSTOMER', limit: 2, semanticMode: 'keyword' as const, filters: { status: 'active' as const } };
      const result = await searchConversations(request, { remoteVisibleOnly: true });
      expect(result.results.map(item => item.session.id).sort()).toEqual(['older', 'worktree']);
      expect(result.results.find(item => item.session.id === 'older')?.session)
        .toMatchObject({ workingDir: '/tmp/arbitrary-checkout', projectDir: root });
      expect((await searchConversations({ ...request, filters: { workingDirs: [root], status: 'active' } }, { remoteVisibleOnly: true })).results.map(item => item.session.id).sort())
        .toEqual(['older', 'worktree']);
      expect(result.results.every(item => item.titleMatchIndices.length === 0)).toBe(true);
      expect(result.results.every(item => item.session.title.startsWith('needle '))).toBe(true);
      expect((await searchConversations(request)).results).toEqual([]);
      expect((await searchConversations({ ...request, filters: { workingDirs: ['/elsewhere'] } }, { remoteVisibleOnly: true })).results).toEqual([]);
      expect((await searchConversations({ ...request, filters: { agentKind: 'pi' } }, { remoteVisibleOnly: true })).results).toEqual([]);
      expect((await searchConversations({ ...request, filters: { status: 'archived' } }, { remoteVisibleOnly: true })).results.map(item => item.session.id)).toEqual(['archived']);
      db.exec('DELETE FROM project_aliases');
      db.prepare('INSERT INTO project_aliases VALUES (?, ?, ?)').run(`remote:ssh-host:${root}`, 'Customer Portal', 10);
      db.prepare('INSERT INTO project_aliases VALUES (?, ?, ?)').run(`device:other:${root}`, 'Customer Portal', 10);
      expect((await searchConversations(request, { remoteVisibleOnly: true })).results).toEqual([]);
    } finally {
      clearCurrentDbClient(client);
      db.close();
    }
  });
});

describe('conversationSearch workingDir filtering', () => {
  it('retains Windows drive and UNC case variants without merging POSIX paths', async () => {
    const db = createSearchDb();
    const client = makeSearchDbClient(db);
    setCurrentDbClient(client, 'test-user');
    mocks.searchChatHistoryHybrid.mockResolvedValue({
      hits: [], sessions: {}, vectorUsed: false, vectorSkipReason: null,
      nextOffset: null, hasMore: false, poolSize: 0, poolCapped: false,
    });
    try {
      const rows = [
        ['drive', 'C:/work/repo'],
        ['unc', '//SERVER/Share/Work/Repo'],
        ['worktree-drive', 'C:/Work/Repo/.CINDY-WORKTREES/topic'],
        ['worktree-unc', '//server/share/work/repo/.XDT-WORKTREES/topic'],
        ['other', 'C:/work/other'],
        ['posix-lower', '/work/repo'],
        ['posix-upper', '/Work/Repo'],
      ] as const;
      rows.forEach(([id, workingDir], index) => {
        insertSearchSession(db, id, index + 1, null);
        db.prepare('UPDATE sessions SET working_dir = ? WHERE id = ?').run(workingDir, id);
      });

      const windows = await searchConversations({
        query: 'needle',
        semanticMode: 'keyword',
        filters: { workingDirs: ['c:\\Work\\Repo', '\\\\server\\share\\work\\repo'] },
      });
      expect(windows.results.map((item) => item.session.id).sort()).toEqual([
        'drive', 'unc', 'worktree-drive', 'worktree-unc',
      ]);

      const posix = await searchConversations({
        query: 'needle',
        semanticMode: 'keyword',
        filters: { workingDirs: ['/work/repo'] },
      });
      expect(posix.results.map((item) => item.session.id)).toEqual(['posix-lower']);
    } finally {
      clearCurrentDbClient(client);
      db.close();
    }
  });
});

describe('conversationSearch recent activity SQL filtering', () => {
  it('filters the SQLite session candidates before title and content matching', async () => {
    const db = createSearchDb();
    const client = makeSearchDbClient(db);
    setCurrentDbClient(client, 'test-user');
    vi.useFakeTimers();
    const now = Date.parse('2026-09-02T00:00:00.000Z');
    vi.setSystemTime(now);
    mocks.searchChatHistoryHybrid.mockResolvedValue({
      hits: [],
      sessions: {},
      vectorUsed: false,
      vectorSkipReason: null,
      nextOffset: null,
      hasMore: false,
      poolSize: 0,
      poolCapped: false,
    });

    try {
      const day = 24 * 60 * 60 * 1000;
      insertSearchSession(db, 'updated-recently', now - day, null);
      insertSearchSession(db, 'sent-recently', now - 10 * day, now - day);
      insertSearchSession(db, 'stale', now - 10 * day, now - 10 * day);

      const response = await searchConversations({
        query: 'needle',
        semanticMode: 'keyword',
        filters: { lastActivity: '3d' },
      });

      expect(response.results.map((result) => result.session.id).sort()).toEqual([
        'updated-recently',
        'sent-recently',
      ].sort());
      expect(mocks.searchChatHistoryHybrid).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionIds: ['updated-recently', 'sent-recently'],
          sessionActivityFromMs: now - 3 * day,
        }),
      );
    } finally {
      clearCurrentDbClient(client);
      db.close();
    }
  });
});

describe('conversationSearch plugin background tasks', () => {
  it('includes hidden tasks in title and content candidates', async () => {
    const db = createSearchDb();
    const client = makeSearchDbClient(db);
    setCurrentDbClient(client, 'test-user');
    mocks.searchChatHistoryHybrid.mockResolvedValue({
      hits: [], sessions: {}, vectorUsed: false, vectorSkipReason: null,
      nextOffset: null, hasMore: false, poolSize: 0, poolCapped: false,
    });
    try {
      insertSearchSession(db, 'shown', 10, null);
      insertSearchSession(db, 'background', 20, null);
      db.prepare('UPDATE sessions SET hidden_at = 5 WHERE id = ?').run('background');
      const response = await searchConversations({ query: 'needle', semanticMode: 'keyword' });
      expect(response.results.map((result) => result.session.id).sort()).toEqual(['background', 'shown']);
      expect(mocks.searchChatHistoryHybrid).toHaveBeenCalledWith(
        expect.objectContaining({ sessionIds: expect.arrayContaining(['background', 'shown']) }),
      );
    } finally {
      clearCurrentDbClient(client);
      db.close();
    }
  });
});

describe('conversationSearch personal companion chats', () => {
  it('finds every owner task locally and remotely while retaining deletion boundaries', async () => {
    const db = createSearchDb();
    const client = makeSearchDbClient(db);
    setCurrentDbClient(client, 'test-user');
    mocks.searchChatHistoryHybrid.mockResolvedValue({
      hits: [], sessions: {}, vectorUsed: false, vectorSkipReason: null,
      nextOffset: null, hasMore: false, poolSize: 0, poolCapped: false,
    });
    try {
      db.exec("INSERT INTO bot_profiles VALUES ('bot', 'Melody', 'active', 5)");
      for (const [id, source, role, status] of [
        ['main', 'bot', 'canonical', 'active'],
        ['old', 'bot', 'history', 'archived'],
        ['imported', 'feishu', 'history', 'archived'],
        ['group', 'bot', 'group', 'active'],
        ['channel', 'desktop', 'channel', 'active'],
        ['feishu-channel', 'bot', 'channel', 'active'],
        ['old-channel', 'feishu', 'channel', 'archived'],
        ['deleted-channel', 'bot', 'channel', 'deleted'],
        ['deleted', 'bot', 'history', 'deleted'],
        ['task', 'desktop', 'delegation', 'active'],
        ['review', 'review', null, 'active'],
      ]) {
        insertSearchSession(db, id!, 10, null);
        db.prepare('UPDATE sessions SET source = ?, status = ? WHERE id = ?').run(source, status, id);
        if (role) db.prepare('INSERT INTO bot_session_links (session_id, bot_id, role) VALUES (?, ?, ?)').run(id, 'bot', role);
      }
      const result = await searchConversations({ query: 'needle', semanticMode: 'keyword' });
      const localIds = ['channel', 'feishu-channel', 'group', 'imported', 'main', 'old', 'old-channel', 'review', 'task'];
      expect(result.results.map(item => item.session.id).sort()).toEqual(localIds);
      expect(result.results.find(item => item.session.id === 'old')?.session.companion).toEqual({
        id: 'bot', name: 'Melody', role: 'history', readOnly: true,
      });
      expect(result.results.find(item => item.session.id === 'main')?.session.companion?.readOnly).toBe(false);
      expect(result.results.find(item => item.session.id === 'feishu-channel')?.session.companion).toEqual({
        id: 'bot', name: 'Melody', role: 'channel', readOnly: true,
      });
      expect(result.results.find(item => item.session.id === 'task')?.session.companion).toBeUndefined();
      expect(mocks.searchChatHistoryHybrid.mock.calls[0][0].sessionIds.sort()).toEqual(localIds);
      expect(mocks.searchChatHistoryHybrid.mock.calls[0][0].sessionSources).toBeNull();
      const archived = await searchConversations({ query: 'needle', filters: { status: 'archived' } });
      expect(archived.results.map(item => item.session.id).sort()).toEqual(['imported', 'old', 'old-channel']);
      const remote = await searchConversations({ query: 'needle' }, { remoteVisibleOnly: true });
      expect(remote.results.map(item => item.session.id).sort()).toEqual(localIds);
      db.exec("UPDATE bot_profiles SET hidden_at = NULL");
      const visibleRemote = await searchConversations({ query: 'needle', filters: { status: 'archived' } }, { remoteVisibleOnly: true });
      expect(visibleRemote.results.map(item => item.session.id).sort()).toEqual(['imported', 'old', 'old-channel']);

      db.exec("UPDATE sessions SET working_dir = '/buddy', project_dir = '/buddy' WHERE id = 'main'");
      db.exec("UPDATE sessions SET working_dir = '/group-repo', project_dir = '/group-repo', workspace_kind = 'dialogue' WHERE id = 'group'");
      db.prepare('INSERT INTO project_aliases VALUES (?, ?, ?)').run('local:/group-repo', 'Group Melody', 10);
      for (const remoteVisibleOnly of [false, true]) {
        const scoped = await searchConversations({ query: 'needle', filters: { workingDirs: ['/group-repo'] } }, { remoteVisibleOnly });
        expect(scoped.results.map(item => item.session.id).sort()).toEqual(['group']);
        expect(scoped.results.find(item => item.session.id === 'group')?.session).toMatchObject({
          workingDir: '/group-repo', projectDir: '/group-repo',
        });
      }
      const alias = await searchConversations({ query: 'Melody' }, { remoteVisibleOnly: true });
      expect(alias.results.map(item => item.session.id).sort()).toEqual(['group']);
      db.exec("UPDATE bot_session_links SET route_key = 'group:qa:personal-digest' WHERE session_id = 'group'");
      const privateScoped = await searchConversations({ query: 'needle', filters: { workingDirs: ['/group-repo'] } });
      expect(privateScoped.results.map(item => item.session.id).sort()).toEqual(['group']);
      db.exec("UPDATE bot_session_links SET route_key = NULL WHERE session_id = 'group'");

      db.prepare('INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run('channel-message', 'channel-client', 'feishu-channel', 'assistant', 'contentneedle', 10);
      mocks.searchChatHistoryHybrid.mockResolvedValue({
        hits: [{ messageId: 'channel-message', sessionId: 'feishu-channel', role: 'assistant',
          createdAt: 10, score: 1, ftsRank: 1, vectorRank: null,
          context: [{ isHit: true, content: 'contentneedle' }] }],
        sessions: {}, vectorUsed: false, vectorSkipReason: null,
        nextOffset: null, hasMore: false, poolSize: 1, poolCapped: false,
      });
      const content = await searchConversations({ query: 'contentneedle', semanticMode: 'keyword' });
      expect(content.results).toHaveLength(1);
      expect(content.results[0]).toMatchObject({
        matchKind: 'content',
        session: { id: 'feishu-channel', companion: { role: 'channel', readOnly: true } },
        contentHit: { messageId: 'channel-message', messageClientId: 'channel-client' },
      });
      const remoteContent = await searchConversations({ query: 'contentneedle' }, { remoteVisibleOnly: true });
      expect(remoteContent.results).toEqual(content.results);
      db.exec("UPDATE bot_profiles SET status = 'deleting'");
      const deleting = await searchConversations({ query: 'needle' });
      expect(deleting.results.some(item => ['channel', 'feishu-channel', 'old-channel'].includes(item.session.id))).toBe(false);
    } finally {
      clearCurrentDbClient(client);
      db.close();
    }
  });
});

it('projects forwarded search hits only with their persisted session origin', async () => {
  const db = createSearchDb();
  const client = makeSearchDbClient(db);
  setCurrentDbClient(client, 'test-user');
  const content = '[来源] 用户原话由宿主从已接收的输入原样保留。\n用户原话："只检查"\nagent补充："第一段\\n\\n第二段 needle，保留 `\\\\n`"';
  const ids = ['forwarded', 'human', 'malformed-meta'];
  try {
    for (const id of ids) {
      insertSearchSession(db, id, 10, null);
      db.prepare('INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, id, id, 'user', content, id === 'forwarded' ? JSON.stringify({ origin: { kind: 'session' } }) : id === 'human' ? null : '{invalid', 10);
    }
    mocks.searchChatHistoryHybrid.mockResolvedValue({
      hits: ids.map(id => ({ messageId: id, sessionId: id, role: 'user', createdAt: 10,
        score: 1, ftsRank: 1, vectorRank: null, context: [{ isHit: true, content }] })),
      sessions: {}, vectorUsed: false, vectorSkipReason: null, nextOffset: null,
      hasMore: false, poolSize: 3, poolCapped: false,
    });
    const result = await searchConversations({ query: 'needle', semanticMode: 'keyword' });
    const forwarded = result.results.find(item => item.session.id === 'forwarded')!.contentHit!;
    expect(forwarded.preview).toContain('第一段 第二段 needle，保留 `\\n`');
    expect(forwarded.snippet).toBe(forwarded.preview);
    expect(forwarded.ftsRank).toBe(1);
    for (const id of ['human', 'malformed-meta']) {
      expect(result.results.find(item => item.session.id === id)!.contentHit!.preview)
        .toBe(content.replace(/\s+/g, ' '));
    }
    expect(db.prepare('SELECT content FROM messages WHERE id = ?').get('forwarded')).toEqual({ content });
    expect(mocks.searchChatHistoryHybrid.mock.calls[0][0].query).toBe('needle');
  } finally {
    clearCurrentDbClient(client);
    db.close();
  }
});

it('returns each search hit with its own ordered task tags', async () => {
  const db = createSearchDb();
  const client = makeSearchDbClient(db);
  setCurrentDbClient(client, 'test-user');
  mocks.searchChatHistoryHybrid.mockResolvedValue({
    hits: [], sessions: {}, vectorUsed: false, vectorSkipReason: null,
    nextOffset: null, hasMore: false, poolSize: 0, poolCapped: false,
  });
  try {
    for (const id of ['a', 'b', 'untagged']) insertSearchSession(db, id, 1000, null);
    db.exec(`INSERT INTO task_tags (id,name,color,sort_order,name_customized) VALUES
      ('red','Important','red',1,1), ('blue','Later','blue',0,1);
      INSERT INTO session_task_tags VALUES ('a','red'),('a','blue'),('b','red');`);
    const response = await searchConversations({ query: 'needle', semanticMode: 'keyword' });
    const tags = Object.fromEntries(response.results.map(item => [item.session.id, item.session.tags]));
    expect(tags.a).toMatchObject([
      { id: 'blue', name: 'Later', color: 'blue', nameCustomized: true },
      { id: 'red', name: 'Important', color: 'red', nameCustomized: true },
    ]);
    expect(tags.b).toMatchObject([{ id: 'red' }]);
    expect(tags.untagged).toEqual([]);
  } finally {
    clearCurrentDbClient(client);
    db.close();
  }
});

it('merges cloud companion hits into searchConversations and searchCompanionHistory while deduplicating local and removed rows', async () => {
  const db = createSearchDb();
  const client = makeSearchDbClient(db);
  setCurrentDbClient(client, 'test-user');
  mocks.searchChatHistoryHybrid.mockResolvedValue({
    hits: [],
    vectorUsed: false,
    vectorSkipReason: 'disabled',
    nextOffset: null,
    hasMore: false,
    poolSize: 0,
    poolCapped: false,
  });
  try {
    insertSearchSession(db, 'bot-main', 5_000, null);
    db.exec(`
      CREATE VIRTUAL TABLE messages_fts USING fts5(message_id UNINDEXED, content);
      UPDATE sessions SET title = 'Mia', cleared_at = 200 WHERE id = 'bot-main';
      INSERT INTO bot_profiles (id, display_name, status) VALUES ('bot-mia', 'Mia', 'active');
      INSERT INTO bot_session_links (session_id, bot_id, role) VALUES ('bot-main', 'bot-mia', 'canonical');
      INSERT INTO messages (id, client_id, session_id, role, content, created_at, rewind_at) VALUES
        ('loc-1', 'cloud-history:c-dup', 'bot-main', 'user', 'espresso duplicate', 1000, NULL),
        ('loc-2', 'local-2', 'bot-main', 'assistant', 'espresso rewound', 2000, 2500);
    `);
    const cloudHits = [
      { teammateId: 'bot-mia', messageId: 'c-cleared', role: 'user' as const, text: 'espresso before clear', createdAt: 100 },
      { teammateId: 'bot-mia', messageId: 'c-dup', role: 'user' as const, text: 'espresso duplicate', createdAt: 1000 },
      { teammateId: 'bot-mia', messageId: 'c-rewound', role: 'assistant' as const, text: 'espresso rewound', createdAt: 2000 },
      { teammateId: 'bot-mia', messageId: 'c-archive', role: 'assistant' as const, text: 'espresso from cloud archive', createdAt: 3000 },
    ];

    const globalResult = await searchConversations(
      { query: 'espresso', semanticMode: 'keyword' },
      { readClient: () => client, searchCloudCompanions: async () => cloudHits },
    );
    expect(globalResult.results).toHaveLength(1);
    expect(globalResult.results[0]?.session.id).toBe('bot-main');
    expect(globalResult.results[0]?.contentHits.map(hit => [hit.messageId, hit.role])).toEqual([
      ['cloud:c-archive', 'assistant'],
    ]);

    const explicitResult = await searchConversations(
      { query: '"cloud archive"', semanticMode: 'keyword' },
      { readClient: () => client, searchCloudCompanions: async () => cloudHits },
    );
    expect(explicitResult.results).toHaveLength(1);
    expect(explicitResult.results[0]?.contentHits.map(hit => hit.messageId)).toEqual(['cloud:c-archive']);

    const botHistoryResult = await searchCompanionHistory(
      { client, assertCurrent: () => undefined },
      'bot-mia',
      'espresso',
      10,
      { searchCloudCompanions: async () => cloudHits },
    );
    expect(botHistoryResult.results).toHaveLength(1);
    expect(botHistoryResult.results[0]?.contentHits.map(hit => hit.messageId)).toEqual(['cloud:c-archive']);

    const failOpenResult = await searchCompanionHistory(
      { client, assertCurrent: () => undefined },
      'bot-mia',
      'espresso',
      10,
      { searchCloudCompanions: async () => { throw new Error('CLOUD_OFFLINE'); } },
    );
    expect(failOpenResult.results).toEqual([]);
  } finally {
    clearCurrentDbClient(client);
    db.close();
  }
});

it.each(['paused', 'error'] as const)('merges cloud companion hits for %s companions whose sessions remain searchable', async (status) => {
  const db = createSearchDb();
  const client = makeSearchDbClient(db);
  setCurrentDbClient(client, 'test-user');
  mocks.searchChatHistoryHybrid.mockResolvedValue({
    hits: [],
    vectorUsed: false,
    vectorSkipReason: 'disabled',
    nextOffset: null,
    hasMore: false,
    poolSize: 0,
    poolCapped: false,
  });
  try {
    insertSearchSession(db, 'bot-main', 5_000, null);
    db.exec(`
      UPDATE sessions SET title = 'Mia' WHERE id = 'bot-main';
      INSERT INTO bot_profiles (id, display_name, status) VALUES ('bot-mia', 'Mia', '${status}');
      INSERT INTO bot_session_links (session_id, bot_id, role) VALUES ('bot-main', 'bot-mia', 'canonical');
    `);
    const cloudHits = [
      { teammateId: 'bot-mia', messageId: 'c-old', role: 'assistant' as const, text: 'espresso from cloud archive', createdAt: 1000 },
    ];
    const globalResult = await searchConversations(
      { query: 'espresso', semanticMode: 'keyword' },
      { readClient: () => client, searchCloudCompanions: async () => cloudHits },
    );
    expect(globalResult.results.map(item => [item.session.id, item.contentHits.map(hit => hit.messageId)])).toEqual([
      ['bot-main', ['cloud:c-old']],
    ]);
    const botHistoryResult = await searchCompanionHistory(
      { client, assertCurrent: () => undefined },
      'bot-mia',
      'espresso',
      10,
      { searchCloudCompanions: async () => cloudHits },
    );
    expect(botHistoryResult.results.map(item => [item.session.id, item.contentHits.map(hit => hit.messageId)])).toEqual([
      ['bot-main', ['cloud:c-old']],
    ]);
  } finally {
    clearCurrentDbClient(client);
    db.close();
  }
});

it('removes a bound remote Worker before applying the search result limit', async () => {
  const db = createSearchDb();
  setCurrentDbClient(makeSearchDbClient(db), 'test-user');
  mocks.searchChatHistoryHybrid.mockResolvedValue({ hits: [], vectorUsed: false, vectorSkipReason: null });
  const remoteLead = { leadDeviceId: 'lead-device', leadSessionId: 'lead', workerLabel: 'developer' };
  try {
    db.prepare('INSERT INTO sessions (id, title, status, created_at, updated_at, orca_remote_lead) VALUES (?, ?, ?, ?, ?, ?)')
      .run('entity', 'needle', 'active', 2, 2, JSON.stringify(remoteLead));
    db.prepare('INSERT INTO sessions (id, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('ordinary', 'needle', 'active', 1, 1);
    const request = { query: 'needle', limit: 1, sortBy: 'activityDesc' as const };
    const search = async (status: 'active' | 'all') =>
      (await searchConversations({ ...request, filters: { status } })).results.map(item => item.session.id);
    expect(await search('all')).toEqual(['ordinary']);
    db.prepare('UPDATE sessions SET orca_remote_lead = ? WHERE id = ?')
      .run(JSON.stringify({ ...remoteLead, releasedAt: 3, runtimeClosed: true }), 'entity');
    expect(await search('active')).toEqual(['ordinary']);
    expect(await search('all')).toEqual(['entity']);
    db.prepare('UPDATE sessions SET orca_remote_lead = NULL WHERE id = ?').run('entity');
    expect(await search('active')).toEqual(['entity']);
  } finally {
    db.close();
  }
});

it('matches quoted CJK+Latin prefixes, cloud-history split Chinese without global explosion, and Greek final sigma', async () => {
  const db = createSearchDb();
  const client = makeSearchDbClient(db);
  setCurrentDbClient(client, 'test-user');
  db.exec("CREATE VIRTUAL TABLE messages_fts USING fts5(message_id UNINDEXED, content, tokenize='porter unicode61')");
  db.exec(`
    CREATE UNIQUE INDEX uniq_messages_session_client ON messages(session_id,client_id);
    CREATE TABLE messages_fts_rows(fts_rowid INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, message_id TEXT NOT NULL);
    CREATE UNIQUE INDEX messages_fts_rows_message_id_idx ON messages_fts_rows(message_id);
  `);
  const addMsg = (id: string, sessionId: string, content: string, createdAt: number, clientId = id) => {
    db.prepare('INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES(?,?,?,?,?,?,?)')
      .run(id, clientId, sessionId, 'assistant', content, createdAt, null);
    const { lastInsertRowid } = db.prepare('INSERT INTO messages_fts(message_id,content) VALUES(?,?)').run(id, cjkSeg(content));
    db.prepare('INSERT INTO messages_fts_rows VALUES(?,?)').run(lastInsertRowid, id);
  };
  try {
    insertSearchSession(db, 'mixed-prefix', 5000, null);
    insertSearchSession(db, 'cloud-zh', 4000, null);
    insertSearchSession(db, 'cloud-zh-miss', 4100, null);
    insertSearchSession(db, 'zh-noise', 3000, null);
    insertSearchSession(db, 'greek-title', 2000, null);
    db.prepare('UPDATE sessions SET title = ? WHERE id = ?').run('ΟΣΑ 方案', 'greek-title');

    addMsg('m-mixed', 'mixed-prefix', '检查登录error日志与登录123状态', 5000);
    addMsg(
      'm-cloud-zh',
      'cloud-zh',
      JSON.stringify([
        { type: 'text', text: '排查登' },
        { type: 'text', text: '录失败和登' },
        { type: 'text', text: '录error' },
      ]),
      4000,
      'cloud-history:m-cloud-zh',
    );
    addMsg(
      'm-cloud-zh-miss',
      'cloud-zh-miss',
      JSON.stringify([{ type: 'text', text: '登' }, { type: 'text', text: '陆后录入' }]),
      4100,
      'cloud-history:m-cloud-zh-miss',
    );
    for (let i = 0; i < 1001; i++) {
      addMsg(`zh-noise-${i}`, 'zh-noise', `登陆后录入记录 ${i}`, 1000 + i);
    }

    const mixedErr = await searchConversations({ query: '"登录err"' });
    expect(mixedErr.results.map((item) => item.session.id).sort()).toEqual(['cloud-zh', 'mixed-prefix']);

    const mixedNum = await searchConversations({ query: '"登录12"' });
    expect(mixedNum.results.map((item) => item.session.id)).toEqual(['mixed-prefix']);

    const querySpy = vi.spyOn(client, 'query');
    const cloudZhQuoted = await searchConversations({ query: '"登录失败"' });
    expect(cloudZhQuoted.results.map((item) => item.session.id)).toEqual(['cloud-zh']);
    const cloudQueries = querySpy.mock.calls.filter(([sql]) =>
      sql.includes('messages_fts MATCH') && sql.includes('m.client_id >='));
    querySpy.mockRestore();
    expect(cloudQueries).toHaveLength(1);
    const [cloudSql, cloudParams = []] = cloudQueries[0]!;
    expect(db.prepare(`EXPLAIN QUERY PLAN ${cloudSql}`).all(...cloudParams)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        detail: expect.stringMatching(/^SEARCH candidate USING .*uniq_messages_session_client \(session_id=\? AND client_id>\? AND client_id<\?\)/),
      }),
    ]));
    const everyMatchSql = cloudSql.replace(/ AND \+rowid IN \([^)]*\)/, '');
    expect(everyMatchSql).not.toContain('candidate');
    const cloudRows = db.prepare(cloudSql).all(...cloudParams);
    expect(cloudRows.length).toBeGreaterThan(0);
    expect(cloudRows).toEqual(db.prepare(everyMatchSql).all(...cloudParams));

    const cloudZhAll = await searchConversations({ query: '+ 登录失败' });
    expect(cloudZhAll.results.map((item) => item.session.id)).toEqual(['cloud-zh']);

    const nonAdjacent = await searchConversations({ query: '"登录"' });
    expect(nonAdjacent.results.map((item) => item.session.id).sort()).toEqual(['cloud-zh', 'mixed-prefix']);
    expect(nonAdjacent.poolCapped).toBe(false);

    mocks.searchChatHistoryHybrid.mockResolvedValue({
      hits: [],
      vectorUsed: false,
      vectorSkipReason: null,
      poolCapped: false,
      nextOffset: null,
    });
    const greekTitleHit = await searchConversations({ query: 'ΟΣ', semanticMode: 'keyword' });
    expect(greekTitleHit.results.map((item) => item.session.id)).toContain('greek-title');

    db.prepare('UPDATE sessions SET working_dir = ?, project_dir = ?, workspace_kind = ? WHERE id = ?')
      .run('/greek-proj', '/greek-proj', 'project', 'zh-noise');
    db.prepare('INSERT INTO project_aliases(project_key, alias, updated_at) VALUES(?, ?, ?)')
      .run('local:/greek-proj', 'ΟΔΟΣ', 9000);
    const greekAliasHit = await searchConversations(
      { query: 'οδοσ', semanticMode: 'keyword' },
      { remoteVisibleOnly: true },
    );
    expect(greekAliasHit.results.map((item) => item.session.id)).toContain('zh-noise');
  } finally {
    clearCurrentDbClient(client);
    db.close();
  }
});

it('matches cloud-history multi-block replies whose Latin text is split across blocks in explicit search', async () => {
  const db = createSearchDb();
  const client = makeSearchDbClient(db);
  setCurrentDbClient(client, 'test-user');
  db.exec("CREATE VIRTUAL TABLE messages_fts USING fts5(message_id UNINDEXED, content, tokenize='porter unicode61')");
  db.exec('CREATE VIEW messages_fts_rows AS SELECT rowid AS fts_rowid, message_id FROM messages_fts');
  const addMsg = (id: string, sessionId: string, content: string, createdAt: number, clientId = id) => {
    db.prepare('INSERT INTO messages(id,client_id,session_id,role,content,created_at,rewind_at) VALUES(?,?,?,?,?,?,?)')
      .run(id, clientId, sessionId, 'assistant', content, createdAt, null);
    db.prepare('INSERT INTO messages_fts(message_id,content) VALUES(?,?)').run(id, cjkSeg(content));
  };
  try {
    insertSearchSession(db, 'cloud-en', 4000, null);
    insertSearchSession(db, 'cloud-mixed-split', 3900, null);
    insertSearchSession(db, 'cloud-miss', 3800, null);
    addMsg(
      'm-cloud-en',
      'cloud-en',
      JSON.stringify([{ type: 'text', text: 'run bui' }, { type: 'text', text: 'ld step' }]),
      4000,
      'cloud-history:m-cloud-en',
    );
    addMsg(
      'm-cloud-mixed',
      'cloud-mixed-split',
      JSON.stringify([
        { type: 'text', text: '登' },
        { type: 'text', text: '录er' },
        { type: 'text', text: 'ror occurred' },
      ]),
      3900,
      'cloud-history:m-cloud-mixed',
    );
    addMsg(
      'm-cloud-miss',
      'cloud-miss',
      JSON.stringify([{ type: 'text', text: 'run bui' }, { type: 'text', text: 'lt step' }]),
      3800,
      'cloud-history:m-cloud-miss',
    );

    const quoted = await searchConversations({ query: '"build"' });
    expect(quoted.results.map((item) => item.session.id)).toEqual(['cloud-en']);

    const allTokens = await searchConversations({ query: '+ build' });
    expect(allTokens.results.map((item) => item.session.id)).toEqual(['cloud-en']);

    const mixed = await searchConversations({ query: '"登录err"' });
    expect(mixed.results.map((item) => item.session.id)).toEqual(['cloud-mixed-split']);
  } finally {
    clearCurrentDbClient(client);
    db.close();
  }
});

it('attaches importSource from session_imports while excluding shared imports', async () => {
  const db = createSearchDb();
  const client = makeSearchDbClient(db);
  setCurrentDbClient(client, 'test-user');
  mocks.searchChatHistoryHybrid.mockResolvedValue({ hits: [], vectorUsed: false, vectorSkipReason: null });
  db.exec(`
    CREATE TABLE session_imports (
      session_id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      source_session_id TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'native',
      status TEXT NOT NULL DEFAULT 'ready',
      imported_at INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL DEFAULT 1
    );
  `);
  try {
    insertSearchSession(db, 's-cursor', 4000, null);
    insertSearchSession(db, 's-acp', 3900, null);
    insertSearchSession(db, 's-shared', 3800, null);
    insertSearchSession(db, 's-native', 3700, null);
    db.prepare(
      'INSERT INTO session_imports (session_id, source, source_session_id) VALUES (?, ?, ?)',
    ).run('s-cursor', 'cursor', 'ext-1');
    db.prepare(
      'INSERT INTO session_imports (session_id, source, source_session_id) VALUES (?, ?, ?)',
    ).run('s-acp', 'my-acp-provider', 'ext-2');
    db.prepare(
      'INSERT INTO session_imports (session_id, source, source_session_id) VALUES (?, ?, ?)',
    ).run('s-shared', 'shared', 'share-1');

    const { results } = await searchConversations({ query: 'needle', semanticMode: 'keyword' });
    const byId = new Map(results.map((item) => [item.session.id, item.session.importSource]));
    expect(byId.get('s-cursor')).toBe('cursor');
    expect(byId.get('s-acp')).toBe('my-acp-provider');
    expect(byId.get('s-shared')).toBeUndefined();
    expect(byId.get('s-native')).toBeUndefined();
  } finally {
    clearCurrentDbClient(client);
    db.close();
  }
});
