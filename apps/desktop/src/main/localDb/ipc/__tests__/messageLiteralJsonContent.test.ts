import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { messages, sessions } from '../../schema';
import { tx as runInprocTx } from '../../worker/opHandlers/tx';

const h = vi.hoisted(() => ({
  db: null as ReturnType<typeof drizzle> | null,
  sqlite: null as Database.Database | null,
  client: null as any,
}));

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../../session-import/legacy', () => ({
  adoptLegacySessionBeforeOpen: vi.fn(async () => undefined),
}));
vi.mock('../../../embedders/chat-history-embedder', () => ({
  onMessageCreated: vi.fn(async () => undefined),
}));
vi.mock('../../../git-context/prRefsStore', () => ({
  recomputePrRefsForSession: vi.fn(async () => undefined),
  recordPrRefsForMessage: vi.fn(async () => undefined),
}));
vi.mock('../../../cindy-media/chatAttachments', () => ({
  commitMessageMediaRefs: vi.fn(async () => null),
  collectCindyMediaHashes: vi.fn(() => []),
}));
vi.mock('../../../cindy-media/ledger', () => ({
  removeRefs: vi.fn(async () => undefined),
  removeSessionAttachmentRefIfUnreferencedByLiveMessage: vi.fn(async () => undefined),
}));
vi.mock('../../../device-link/invoke-context', () => ({
  isDeviceLinkInvoke: vi.fn(() => false),
}));
vi.mock('../../../device-link/broadcast-tap', () => ({
  captureDataOwnerBroadcastScope: vi.fn(() => null),
  getSafeDataOwnerPushStamp: vi.fn(() => undefined),
  isDataOwnerBroadcastScopeCurrent: vi.fn(() => true),
  tapWindowBroadcast: vi.fn(),
}));
vi.mock('../subagentRuns.js', () => ({ broadcastSubagentRunsInvalidated: vi.fn() }));
vi.mock('../../client/current', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../client/current')>();
  return {
    ...actual,
    getDbClient: () => h.client,
  };
});

import { mapServerMessages } from '../../../../renderer/lib/makerChatStore';
import { stringifyUserContent } from '../../../../renderer/lib/imageRef';
import { buildPersistedUserContent } from '../../../im/messagePersistenceCore';
import { cjkSeg } from '../../cjkSeg';
import {
  normalizeConversationContentPreview,
  visibleMessageText,
  visibleMessageTextForConversationSearch,
} from '../../conversationSearch.pure';
import { extractMessagePreview, finalizePlainPreview } from '../../mapper';
import { listMessagesForAgentHandoff, readReplayHistoryPage } from '../../agentHandoffHistory';
import { buildHandoffText } from '../../../maker-ipc/agentHandoff';
import { LIST_PREVIEW_EXTRACT_SQL } from '../../sessionListProjection.sql';
import { editAccountMessage } from '../accountRecordActionsCore';
import { createMessage, readMessagesList, updateMessageContent } from '../messages';

function setupDb() {
  const sqlite = new Database(':memory:');
  sqlite.function('cjk_seg', { deterministic: true }, (value: unknown) => cjkSeg(value));
  sqlite.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT 'New Maker',
      title_source TEXT,
      working_dir TEXT,
      project_dir TEXT,
      workspace_kind TEXT NOT NULL DEFAULT 'project',
      model TEXT NOT NULL DEFAULT 'claude-sonnet-4-6',
      effort TEXT NOT NULL DEFAULT 'high',
      permission_mode TEXT NOT NULL DEFAULT 'ask',
      status TEXT NOT NULL DEFAULT 'active',
      sdk_session_id TEXT,
      total_token_usage INTEGER NOT NULL DEFAULT 0,
      total_cost_usd REAL NOT NULL DEFAULT 0,
      total_cost_usd_is_approximate INTEGER NOT NULL DEFAULT 0,
      total_cost_amount REAL NOT NULL DEFAULT 0,
      total_cost_currency TEXT,
      total_cost_is_approximate INTEGER NOT NULL DEFAULT 0,
      context_tokens INTEGER NOT NULL DEFAULT 0,
      context_window INTEGER NOT NULL DEFAULT 0,
      fast_mode INTEGER NOT NULL DEFAULT 0,
      plan_mode_enabled INTEGER NOT NULL DEFAULT 0,
      cleared_at INTEGER,
      pinned_at INTEGER,
      snoozed_until INTEGER,
      snoozed_at INTEGER,
      archived_at INTEGER,
      inbox_handled_at INTEGER,
      hidden_at INTEGER,
      notifications_muted INTEGER NOT NULL DEFAULT 0,
      user_send_at INTEGER,
      last_activity_at INTEGER,
      agent_kind TEXT NOT NULL DEFAULT 'cc',
      source TEXT NOT NULL DEFAULT 'desktop',
      side_chat_promoted INTEGER NOT NULL DEFAULT 0,
      orca_role TEXT,
      parent_session_id TEXT,
      forked_at_message_id TEXT,
      worktree_path TEXT,
      used_project_context INTEGER NOT NULL DEFAULT 0,
      extra_dirs TEXT NOT NULL DEFAULT '[]',
      writable_dirs TEXT NOT NULL DEFAULT '[]',
      remote_host_id TEXT,
      agent_device_id TEXT,
      orca_remote_lead TEXT,
      created_by_session TEXT,
      active_turn_started_at INTEGER,
      last_turn_ended_at INTEGER,
      last_turn_inbox_policy TEXT,
      provider_id TEXT,
      scheduled_model_baseline TEXT,
      pending_model_choice TEXT,
      list_preview TEXT,
      list_preview_role TEXT,
      list_message_count INTEGER,
      summary TEXT,
      im_channel TEXT,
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
    CREATE UNIQUE INDEX messages_session_client_id_idx ON messages (session_id, client_id);
    CREATE TABLE messages_fts_rows (
      fts_rowid INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id TEXT NOT NULL UNIQUE
    );
    CREATE VIRTUAL TABLE messages_fts USING fts5(
      message_id UNINDEXED,
      session_id UNINDEXED,
      role UNINDEXED,
      content
    );
    CREATE TEMP TRIGGER messages_fts_insert_cjk AFTER INSERT ON messages
    WHEN new.role NOT IN ('tool_result', 'tool_use', 'thinking')
    BEGIN
      INSERT OR IGNORE INTO messages_fts_rows(message_id) VALUES (new.id);
      INSERT OR REPLACE INTO messages_fts(rowid, message_id, session_id, role, content)
      SELECT fts_rowid, new.id, new.session_id, new.role, cjk_seg(new.content)
      FROM messages_fts_rows WHERE message_id = new.id;
    END;
    INSERT INTO sessions (id, created_at, updated_at) VALUES ('s1', 1, 1);
  `);

  const db = drizzle(sqlite, { schema: { sessions, messages } });
  h.sqlite = sqlite;
  h.db = db;
  h.client = {
    drizzle: db,
    tx: vi.fn(async (name: string, args: unknown) => runInprocTx(sqlite, { name, args })),
    exec: vi.fn(async (sql: string, params: unknown[] = []) => h.sqlite!.prepare(sql).run(...params)),
    query: vi.fn(async (sql: string, params: unknown[] = []) => h.sqlite!.prepare(sql).all(...params)),
    queryOne: vi.fn(async (sql: string, params: unknown[] = []) => h.sqlite!.prepare(sql).get(...params)),
  };
}

function sqlListPreview(clientId: string): string | null {
  const row = h.sqlite!
    .prepare(`SELECT (${LIST_PREVIEW_EXTRACT_SQL}) AS extract, m.role AS role FROM messages m WHERE m.client_id = ?`)
    .get(clientId) as { extract: string | null; role: string } | undefined;
  return row ? finalizePlainPreview(row.extract, row.role) : null;
}

function rawRow(clientId: string): { content: string; role: string } {
  return h.sqlite!
    .prepare('SELECT content, role FROM messages WHERE client_id = ?')
    .get(clientId) as { content: string; role: string };
}

const MULTILINE_JSON = '{\n  "orderId": "1234567890123456789",\n  "items": [\n    1,\n    2\n  ]\n}';
const JSON_WITH_TEXT_KEY = '{"text":"你好","id":7}';
const LITERAL_CASES = [
  '1234567890123456789',
  '1.10',
  '"hello"',
  MULTILINE_JSON,
  JSON_WITH_TEXT_KEY,
  'true',
  'null',
  '1e3',
  '[1, 2, 3]',
] as const;

describe('literal JSON and numeric message content round-trip', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupDb();
  });

  afterEach(() => {
    h.sqlite?.close();
  });

  it.each(LITERAL_CASES)('preserves assistant literal text %j across write, readback, render, and preview', async (text) => {
    const created = await createMessage('s1', {
      clientId: 'a-1',
      role: 'assistant',
      content: text,
      createdAt: 10,
    });
    expect(created.content).toBe(text);

    const rows = await readMessagesList('s1', {}, true);
    const read = rows.find((row) => row.clientId === 'a-1');
    expect(read?.content).toBe(text);

    const rendered = mapServerMessages(rows).find((row) => row.clientId === 'a-1');
    expect(rendered?.content).toBe(text);

    const stored = rawRow('a-1');
    const expectedPreview = finalizePlainPreview(text, 'assistant');
    expect(expectedPreview).toBeTruthy();
    expect(extractMessagePreview(stored.content, stored.role)).toBe(expectedPreview);
    expect(sqlListPreview('a-1')).toBe(expectedPreview);
  });

  it.each([JSON_WITH_TEXT_KEY, '1234567890123456789', '1.10', '"hello"', MULTILINE_JSON])(
    'preserves user and IM plain-text message %j across write, readback, render, and preview',
    async (text) => {
      await createMessage('s1', {
        clientId: 'u-direct',
        role: 'user',
        content: text,
        createdAt: 10,
      });
      await createMessage('s1', {
        clientId: 'u-im',
        role: 'user',
        content: buildPersistedUserContent(text, []),
        createdAt: 20,
      });

      const rows = await readMessagesList('s1', {}, true);
      const rendered = mapServerMessages(rows);
      const expectedPreview = finalizePlainPreview(text, 'user');
      expect(expectedPreview).toBeTruthy();

      for (const clientId of ['u-direct', 'u-im']) {
        expect(rendered.find((row) => row.clientId === clientId)?.content).toBe(text);
        const stored = rawRow(clientId);
        expect(extractMessagePreview(stored.content, stored.role)).toBe(expectedPreview);
        expect(sqlListPreview(clientId)).toBe(expectedPreview);
      }
    },
  );

  it('preserves literal JSON and numbers when updating existing assistant and user messages', async () => {
    await createMessage('s1', { clientId: 'a-edit', role: 'assistant', content: 'draft', createdAt: 10 });
    await createMessage('s1', { clientId: 'u-edit', role: 'user', content: 'draft', createdAt: 20 });

    for (const next of ['1234567890123456789', '1.10', '"hello"', MULTILINE_JSON, JSON_WITH_TEXT_KEY]) {
      const updatedAssistant = await updateMessageContent('s1', 'a-edit', next);
      expect(updatedAssistant?.content).toBe(next);
      const updatedUser = await updateMessageContent('s1', 'u-edit', next);
      expect(updatedUser).not.toBeNull();

      const rows = await readMessagesList('s1', {}, true);
      const rendered = mapServerMessages(rows);
      expect(rendered.find((row) => row.clientId === 'a-edit')?.content).toBe(next);
      expect(rendered.find((row) => row.clientId === 'u-edit')?.content).toBe(next);
      expect(extractMessagePreview(rawRow('a-edit').content, 'assistant')).toBe(
        finalizePlainPreview(next, 'assistant'),
      );
      expect(extractMessagePreview(rawRow('u-edit').content, 'user')).toBe(
        finalizePlainPreview(next, 'user'),
      );
    }

    const editedRow = editAccountMessage(h.sqlite!, 's1', 'a-edit', '1234567890123456789', () => {});
    expect(extractMessagePreview(editedRow.content, 'assistant')).toBe('1234567890123456789');
    const rowsAfterAccountEdit = await readMessagesList('s1', {}, true);
    expect(mapServerMessages(rowsAfterAccountEdit).find((row) => row.clientId === 'a-edit')?.content).toBe(
      '1234567890123456789',
    );
  });

  it('recovers legacy already-stored assistant and user JSON/number rows losslessly', async () => {
    const legacyRows: Array<{ clientId: string; role: 'assistant' | 'user'; raw: string }> = [
      { clientId: 'leg-a-bigint', role: 'assistant', raw: '1234567890123456789' },
      { clientId: 'leg-a-dec', role: 'assistant', raw: '1.10' },
      { clientId: 'leg-a-bool', role: 'assistant', raw: 'true' },
      { clientId: 'leg-a-null', role: 'assistant', raw: 'null' },
      { clientId: 'leg-a-json', role: 'assistant', raw: MULTILINE_JSON },
      { clientId: 'leg-a-textobj', role: 'assistant', raw: JSON_WITH_TEXT_KEY },
      { clientId: 'leg-u-bigint', role: 'user', raw: '1234567890123456789' },
      { clientId: 'leg-u-dec', role: 'user', raw: '1.10' },
      { clientId: 'leg-u-textobj', role: 'user', raw: JSON_WITH_TEXT_KEY },
    ];
    for (const [index, entry] of legacyRows.entries()) {
      h.sqlite!
        .prepare(
          'INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(`m-${index}`, entry.clientId, 's1', entry.role, entry.raw, 100 + index);
    }

    const rows = await readMessagesList('s1', {}, true);
    const rendered = mapServerMessages(rows);
    for (const entry of legacyRows) {
      expect(rendered.find((row) => row.clientId === entry.clientId)?.content).toBe(entry.raw);
      const expectedPreview = finalizePlainPreview(entry.raw, entry.role);
      expect(extractMessagePreview(entry.raw, entry.role)).toBe(expectedPreview);
      expect(sqlListPreview(entry.clientId)).toBe(expectedPreview);
    }
  });

  it('keeps FTS indexing and visible search text working for literal JSON and numbers', async () => {
    await createMessage('s1', {
      clientId: 'fts-a',
      role: 'assistant',
      content: JSON_WITH_TEXT_KEY,
      createdAt: 10,
    });
    await createMessage('s1', {
      clientId: 'fts-u',
      role: 'user',
      content: '1234567890123456789',
      createdAt: 20,
    });

    const ftsHits = h.sqlite!
      .prepare('SELECT message_id FROM messages_fts WHERE messages_fts MATCH ?')
      .all('1234567890123456789') as Array<{ message_id: string }>;
    expect(ftsHits).toHaveLength(1);

    const cjkHits = h.sqlite!
      .prepare('SELECT message_id FROM messages_fts WHERE messages_fts MATCH ?')
      .all('"你 好"') as Array<{ message_id: string }>;
    expect(cjkHits).toHaveLength(1);

    const rows = await readMessagesList('s1', {}, true);
    const aRead = rows.find((row) => row.clientId === 'fts-a')!;
    const aRaw = rawRow('fts-a');
    expect(visibleMessageText('assistant', aRaw.content)).toBe(JSON_WITH_TEXT_KEY);
    expect(visibleMessageTextForConversationSearch('assistant', aRead.content, null, { alreadyProjected: true })).toBe(
      JSON_WITH_TEXT_KEY,
    );
    expect(
      normalizeConversationContentPreview('assistant', aRead.content, 'id', 180, null).keywordMatchedVisibleText,
    ).toBe(true);
  });

  it('keeps ordinary text and structured messages (attachments, cards, tool_result, agent_switch) intact', async () => {
    const validImage = {
      url: 'xdt-image://s1/pic.png',
      mimeType: 'image/png',
      originalName: 'pic.png',
    };
    const validFile = { name: 'notes.txt', path: '/work/notes.txt' };

    await createMessage('s1', { clientId: 'plain-u', role: 'user', content: '普通用户消息', createdAt: 1 });
    await createMessage('s1', { clientId: 'plain-a', role: 'assistant', content: '普通回复', createdAt: 2 });
    await createMessage('s1', {
      clientId: 'att-obj',
      role: 'user',
      content: { text: '带附件对象', images: [validImage], files: [validFile] },
      createdAt: 3,
    });
    await createMessage('s1', {
      clientId: 'att-legacy',
      role: 'user',
      content: { text: '带附件列表', attachments: [{ filename: 'report.pdf' }] },
      createdAt: 4,
    });
    await createMessage('s1', {
      clientId: 'att-str',
      role: 'user',
      content: stringifyUserContent('带附件信封', [validImage], [validFile]),
      createdAt: 5,
    });
    await createMessage('s1', {
      clientId: 'card-make',
      role: 'assistant',
      content: { __cindyMakeCard: { type: 'cindy-make', data: { step: 1 } } },
      createdAt: 6,
    });
    await createMessage('s1', {
      clientId: 'card-mcp',
      role: 'assistant',
      content: {
        mcpApp: {
          version: 1,
          serverId: 'server-1',
          serverRevision: 'rev-1',
          resourceUri: 'ui://app/form',
          tool: { name: 'form', title: 'Draft', inputSchema: { type: 'object' } },
          arguments: {},
          result: { content: [{ type: 'text', text: 'Saved' }] },
        },
      },
      agentMeta: { mcpApp: true },
      createdAt: 7,
    });
    await createMessage('s1', {
      clientId: 'tr-1',
      role: 'tool_result',
      toolUseId: 'tu-1',
      content: { ok: true, count: 2 },
      createdAt: 8,
    });
    await createMessage('s1', {
      clientId: 'sw-1',
      role: 'agent_switch',
      content: { fromAgentKind: 'cc', toAgentKind: 'codex', handoff: 'summary' },
      createdAt: 9,
    });

    const rows = await readMessagesList('s1', {}, true);
    const rendered = mapServerMessages(rows);

    expect(rendered.find((r) => r.clientId === 'plain-u')?.content).toBe('普通用户消息');
    expect(rendered.find((r) => r.clientId === 'plain-a')?.content).toBe('普通回复');
    expect(rendered.find((r) => r.clientId === 'att-obj')).toMatchObject({
      content: '带附件对象',
      images: [validImage],
      files: [validFile],
    });
    expect(rendered.find((r) => r.clientId === 'att-legacy')?.content).toBe('带附件列表');
    expect(extractMessagePreview(rawRow('att-legacy').content, 'user')).toBe('带附件列表');
    expect(sqlListPreview('att-legacy')).toBe('带附件列表');
    expect(rendered.find((r) => r.clientId === 'att-str')).toMatchObject({
      content: '带附件信封',
      images: [validImage],
      files: [validFile],
    });
    expect(extractMessagePreview(rawRow('att-str').content, 'user')).toBe('带附件信封');
    expect(sqlListPreview('att-str')).toBe('带附件信封');
    expect(rendered.find((r) => r.clientId === 'card-make')).toMatchObject({
      systemCardType: 'cindy-make',
      systemCardData: { step: 1 },
    });
    expect(rendered.find((r) => r.clientId === 'card-mcp')).toMatchObject({
      systemCardType: 'mcp-app',
      systemCardData: expect.objectContaining({ title: 'Draft', fallbackText: 'Saved' }),
    });
    expect(rows.find((r) => r.clientId === 'tr-1')?.content).toEqual({ ok: true, count: 2 });
    expect(rendered.find((r) => r.clientId === 'sw-1')).toMatchObject({
      systemCardType: 'agent-switch',
      systemCardData: expect.objectContaining({ fromAgentKind: 'cc', toAgentKind: 'codex' }),
    });
  });

  it('preserves ghostAgent, Orca, attachment-only, and single-block structured envelopes without rewrapping', async () => {
    const ghostEnvelope = {
      text: 'Card says: go',
      ghostAgent: {
        schemaVersion: 1,
        ghostId: 'plugin-a',
        ghostVersion: '1.0.0',
        mode: 'new',
        trigger: 'user-action',
        promptTemplate: '{{user_message}}',
        userMessage: 'go',
        eventJson: '{}',
      },
    };
    const orcaEnvelope = { orcaSource: 'lead' as const, content: 'Review changes' };
    const filesOnlyEnvelope = { files: [{ name: 'notes.txt', path: '/work/notes.txt' }] };
    const imagesOnlyEnvelope = { images: [{ url: 'xdt-image://s1/shot.png', mimeType: 'image/png', originalName: 'shot.png' }] };

    await createMessage('s1', { clientId: 'ghost-1', role: 'user', content: JSON.stringify(ghostEnvelope), createdAt: 1 });
    await createMessage('s1', { clientId: 'orca-1', role: 'user', content: JSON.stringify(orcaEnvelope), createdAt: 2 });
    await createMessage('s1', { clientId: 'files-1', role: 'user', content: JSON.stringify(filesOnlyEnvelope), createdAt: 3 });
    await createMessage('s1', { clientId: 'images-1', role: 'user', content: JSON.stringify(imagesOnlyEnvelope), createdAt: 4 });

    expect(JSON.parse(rawRow('ghost-1').content)).toEqual(ghostEnvelope);
    expect(JSON.parse(rawRow('orca-1').content)).toEqual(orcaEnvelope);
    expect(JSON.parse(rawRow('files-1').content)).toEqual(filesOnlyEnvelope);
    expect(JSON.parse(rawRow('images-1').content)).toEqual(imagesOnlyEnvelope);

    const rows = await readMessagesList('s1', {}, true);
    expect(rows.find((r) => r.clientId === 'ghost-1')?.content).toEqual(ghostEnvelope);
    expect(rows.find((r) => r.clientId === 'orca-1')?.content).toEqual(orcaEnvelope);
    expect(rows.find((r) => r.clientId === 'files-1')?.content).toEqual(filesOnlyEnvelope);
    expect(rows.find((r) => r.clientId === 'images-1')?.content).toEqual(imagesOnlyEnvelope);

    const rendered = mapServerMessages(rows);
    expect(rendered.find((r) => r.clientId === 'ghost-1')?.content).toBe('Card says: go');
    expect(extractMessagePreview(rawRow('ghost-1').content, 'user')).toBe('Card says: go');
    expect(sqlListPreview('ghost-1')).toBe('Card says: go');
    expect(extractMessagePreview(rawRow('orca-1').content, 'user')).toBeNull();
    expect(sqlListPreview('orca-1')).toBeNull();
    expect(visibleMessageText('user', rawRow('ghost-1').content)).toBe('Card says: go');
    expect(visibleMessageText('user', rawRow('orca-1').content)).toBe('Review changes');
    expect(visibleMessageText('user', JSON.stringify({ type: 'text', text: '/learn release steps' }))).toBe(
      '/learn release steps',
    );
    expect(visibleMessageText('assistant', JSON.stringify({ text: 'done: tests pass' }))).toBe('done: tests pass');

    await createMessage('s1', {
      clientId: 'lit-single-text',
      role: 'assistant',
      content: JSON.stringify({ text: 'done: tests pass' }),
      createdAt: 5,
    });
    const litRows = await readMessagesList('s1', {}, true);
    const litProjected = litRows.find((r) => r.clientId === 'lit-single-text')!;
    expect(litProjected.content).toBe('{"text":"done: tests pass"}');
    expect(visibleMessageText('assistant', rawRow('lit-single-text').content)).toBe('{"text":"done: tests pass"}');
    expect(visibleMessageText('assistant', litProjected.content, { alreadyProjected: true })).toBe(
      '{"text":"done: tests pass"}',
    );
  });

  it('keeps multiline plain IM text raw so SQLite FTS token boundaries are preserved', async () => {
    const multiline = 'first line\nregressionneedle';
    await createMessage('s1', {
      clientId: 'im-multiline',
      role: 'user',
      content: buildPersistedUserContent(multiline, []),
      createdAt: 10,
    });

    expect(rawRow('im-multiline').content).toBe(multiline);
    const hits = h.sqlite!
      .prepare('SELECT message_id FROM messages_fts WHERE messages_fts MATCH ?')
      .all('regressionneedle') as Array<{ message_id: string }>;
    expect(hits).toHaveLength(1);
  });

  it('decodes scalar JSON user turns and preserves legacy quoted rows in handoff and replay history', async () => {
    h.sqlite!
      .prepare(
        'INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        'legacy-goal-1',
        'legacy-goal-1',
        's1',
        'user',
        '"legacy quoted objective"',
        JSON.stringify({ goalObjective: { mode: 'goal' } }),
        5,
      );

    const inputs = ['1.10', '1234567890123456789', '"hello"', JSON_WITH_TEXT_KEY];
    for (const [index, text] of inputs.entries()) {
      await createMessage('s1', {
        clientId: `handoff-u-${index}`,
        role: 'user',
        content: text,
        agentMeta: { delivery: 'turn', autoReviewUserText: text },
        createdAt: 10 + index,
      });
    }

    const handoffRows = await listMessagesForAgentHandoff('s1', null, undefined, 'replay');
    expect(handoffRows.map((row) => row.content)).toEqual([
      '"legacy quoted objective"',
      { text: '1.10' },
      { text: '1234567890123456789' },
      { text: '"hello"' },
      { text: JSON_WITH_TEXT_KEY },
    ]);

    const replayPage = await readReplayHistoryPage('s1');
    expect(replayPage.messages.map((row) => row.clientId)).toEqual([
      'legacy-goal-1',
      'handoff-u-0',
      'handoff-u-1',
      'handoff-u-2',
      'handoff-u-3',
    ]);

    const handoffText = buildHandoffText(handoffRows, {
      fromLabel: 'CC',
      toLabel: 'Codex',
      sessionId: 's1',
      reason: 'agent-switch',
    });
    expect(handoffText).toContain('[User]\n"legacy quoted objective"');
    expect(handoffText).toContain('[User]\n1.10');
    expect(handoffText).toContain('[User]\n1234567890123456789');
    expect(handoffText).toContain('[User]\n"hello"');
    expect(handoffText).toContain(`[User]\n${JSON_WITH_TEXT_KEY}`);
    expect(handoffText).not.toContain('\\"hello\\"');
  });
});
