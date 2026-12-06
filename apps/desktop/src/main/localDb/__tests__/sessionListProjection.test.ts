import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { describe, expect, it } from 'vitest';
import { REMOTE_EXEC_BACKGROUND_WAKEUP_CLIENT_ID_PREFIX, UI_ACTION_TRIGGER_PREFIX } from '@cindy/maker-shared/synthetic-trigger';

import { extractMessagePreview, finalizePlainPreview, sessionToCamel } from '../mapper';
import type { SessionRowWithCount } from '../mapper';
import { sessions } from '../schema';
import { IM_SESSION_CHANNEL_SQL, LAST_USER_TURN_FROM_AUTOMATION_SQL } from '../sessionQueries';
import {
  LATEST_VISIBLE_PREVIEW_FILTER_SQL,
  LIST_PREVIEW_EXTRACT_SQL,
  SESSION_LIST_PROJECTION_BACKFILL_SQL,
} from '../sessionListProjection.sql';

function openPreviewDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      cleared_at INTEGER,
      list_preview TEXT,
      list_preview_role TEXT,
      list_message_count INTEGER
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      agent_meta TEXT,
      rewind_at INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX idx_messages_session_created ON messages (session_id, created_at);
  `);
  return db;
}

const extractSql = `SELECT ${LIST_PREVIEW_EXTRACT_SQL} AS preview, m.role AS role
  FROM messages m
  JOIN sessions ON sessions.id = m.session_id
  WHERE m.session_id = ?
    AND ${LATEST_VISIBLE_PREVIEW_FILTER_SQL}
    AND (sessions.cleared_at IS NULL OR m.created_at > sessions.cleared_at)
  ORDER BY m.created_at DESC, m.rowid DESC
  LIMIT 1`;

describe('session list SQL preview extract', () => {
  it.each(['```\n# foo\n```', '`---`', '\\*literal\\*'])(
    'keeps raw Markdown through cache backfill: %s',
    (markdown) => {
      const db = openPreviewDb();
      try {
        db.prepare('INSERT INTO sessions (id) VALUES (?)').run('s1');
        db.prepare(
          'INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)',
        ).run('m1', 's1', 'assistant', JSON.stringify(markdown), 1);
        const cold = db.prepare(extractSql).get('s1') as { preview: string; role: string };
        const display = finalizePlainPreview(cold.preview, cold.role);
        db.prepare(SESSION_LIST_PROJECTION_BACKFILL_SQL).run(
          JSON.stringify([{ id: 's1', preview: display }]),
        );
        const warm = db
          .prepare(
            'SELECT list_preview AS preview, list_preview_role AS role FROM sessions WHERE id = ?',
          )
          .get('s1') as { preview: string; role: string };
        expect(warm.preview).toBe(markdown);
        expect(finalizePlainPreview(warm.preview, warm.role)).toBe(display);
        db.prepare(
          'UPDATE sessions SET list_preview = NULL, list_preview_role = NULL WHERE id = ?',
        ).run('s1');
        db.prepare(SESSION_LIST_PROJECTION_BACKFILL_SQL).run(JSON.stringify([{ id: 's1' }]));
        const refreshed = db
          .prepare('SELECT list_preview FROM sessions WHERE id = ?')
          .get('s1') as { list_preview: string };
        expect(refreshed.list_preview).toBe(markdown);
      } finally {
        db.close();
      }
    },
  );

  it('extracts user .text and assistant JSON strings without slicing JSON', () => {
    const db = openPreviewDb();
    db.prepare('INSERT INTO sessions (id, cleared_at) VALUES (?, NULL)').run('s1');
    db.prepare(
      `INSERT INTO messages (id, session_id, role, content, agent_meta, rewind_at, created_at)
       VALUES (?, ?, ?, ?, NULL, NULL, ?)`,
    ).run('m1', 's1', 'user', JSON.stringify({ text: 'hello from user', images: [] }), 1);
    db.prepare(
      `INSERT INTO messages (id, session_id, role, content, agent_meta, rewind_at, created_at)
       VALUES (?, ?, ?, ?, NULL, NULL, ?)`,
    ).run('m2', 's1', 'assistant', JSON.stringify('assistant markdown'), 2);

    const row = db.prepare(extractSql).get('s1') as { preview: string; role: string };
    expect(row.role).toBe('assistant');
    expect(row.preview).toBe('assistant markdown');
    expect(finalizePlainPreview(row.preview, row.role)).toBe('assistant markdown');
    db.close();
  });

  it('skips autoResume user rows and tool_result blobs', () => {
    const db = openPreviewDb();
    db.prepare('INSERT INTO sessions (id, cleared_at) VALUES (?, NULL)').run('s1');
    db.prepare(
      `INSERT INTO messages (id, session_id, role, content, agent_meta, rewind_at, created_at)
       VALUES (?, ?, ?, ?, NULL, NULL, ?)`,
    ).run('m-user', 's1', 'user', JSON.stringify({ text: 'real question' }), 1);
    db.prepare(
      `INSERT INTO messages (id, session_id, role, content, agent_meta, rewind_at, created_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?)`,
    ).run(
      'm-resume',
      's1',
      'user',
      JSON.stringify({ text: '继续' }),
      JSON.stringify({ autoResume: true }),
      3,
    );
    db.prepare(
      `INSERT INTO messages (id, session_id, role, content, agent_meta, rewind_at, created_at)
       VALUES (?, ?, ?, ?, NULL, NULL, ?)`,
    ).run('m-tool', 's1', 'tool_result', JSON.stringify({ text: 'x'.repeat(5000) }), 4);

    const row = db.prepare(extractSql).get('s1') as { preview: string; role: string };
    expect(row.role).toBe('user');
    expect(row.preview).toBe('real question');
    db.close();
  });

  // Regression: the empty import end marker hid the imported task's last reply.
  it.each(['""', ''])('skips empty assistant rows when choosing the preview (content=%j)', (content) => {
    const db = openPreviewDb();
    db.prepare('INSERT INTO sessions (id, cleared_at) VALUES (?, NULL)').run('s1');
    const insert = db.prepare(
      `INSERT INTO messages (id, session_id, role, content, agent_meta, created_at) VALUES (?, 's1', ?, ?, ?, ?)`,
    );
    insert.run('reply', 'assistant', JSON.stringify('last real reply'), null, 1);
    insert.run('marker', 'assistant', content, JSON.stringify({ sessionImport: { phase: 'end' } }), 2);

    expect(db.prepare(extractSql).get('s1')).toEqual({ preview: 'last real reply', role: 'assistant' });
    db.close();
  });

  it('fallback message count is the exact row total', () => {
    const db = openPreviewDb();
    db.prepare('INSERT INTO sessions (id, cleared_at) VALUES (?, NULL)').run('s1');
    const insert = db.prepare(
      `INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, 's1', 'tool_result', '[]', 1)`,
    );
    const tx = db.transaction(() => {
      for (let i = 0; i < 15; i += 1) insert.run(`m${i}`);
    });
    tx();
    const count = db
      .prepare(`SELECT count(*) AS n FROM messages m WHERE m.session_id = ?`)
      .get('s1') as { n: number };
    expect(count.n).toBe(15);
    db.close();
  });
});

describe('sessionToCamel list preview cache', () => {
  it('uses listPreview as-is and does not parse it as JSON', () => {
    const session = sessionToCamel({
      id: 's-1',
      title: 't',
      workingDir: null,
      workspaceKind: 'project',
      model: 'm',
      effort: 'high',
      permissionMode: 'ask',
      providerId: null,
      status: 'active',
      sdkSessionId: null,
      totalTokenUsage: 0,
      totalCostUsd: 0,
      totalCostAmount: 0,
      totalCostCurrency: null,
      totalCostIsApproximate: false,
      contextTokens: 0,
      contextWindow: 0,
      fastMode: false,
      planModeEnabled: false,
      clearedAt: null,
      pinnedAt: null,
      userSendAt: null,
      agentKind: 'cc',
      source: 'desktop',
      orcaRole: null,
      parentSessionId: null,
      forkedAtMessageId: null,
      worktreePath: null,
      usedProjectContext: false,
      extraDirs: '[]',
      remoteHostId: null,
      activeTurnStartedAt: null,
      lastTurnEndedAt: null,
      listPreview: 'cached preview',
      listPreviewRole: 'assistant',
      listMessageCount: 4,
      summary: null,
      createdAt: 1,
      updatedAt: 1,
      messageCount: 4,
      latestMessageExtract: 'should not win',
      latestMessageContent: JSON.stringify({ text: 'should not parse' }),
      latestMessageRole: 'user',
    } as SessionRowWithCount);
    expect(session.preview).toBe('cached preview');
    expect(session._count?.messages).toBe(4);
  });

  it('sanitizes cached listPreview the same way as SQL extracts', () => {
    const session = sessionToCamel({
      id: 's-1',
      title: 't',
      workingDir: null,
      workspaceKind: 'project',
      model: 'm',
      effort: 'high',
      permissionMode: 'ask',
      providerId: null,
      status: 'active',
      sdkSessionId: null,
      totalTokenUsage: 0,
      totalCostUsd: 0,
      totalCostAmount: 0,
      totalCostCurrency: null,
      totalCostIsApproximate: false,
      contextTokens: 0,
      contextWindow: 0,
      fastMode: false,
      planModeEnabled: false,
      clearedAt: null,
      pinnedAt: null,
      userSendAt: null,
      agentKind: 'cc',
      source: 'desktop',
      orcaRole: null,
      parentSessionId: null,
      forkedAtMessageId: null,
      worktreePath: null,
      usedProjectContext: false,
      extraDirs: '[]',
      remoteHostId: null,
      activeTurnStartedAt: null,
      lastTurnEndedAt: null,
      listPreview: '[UI_ACTION_TRIGGER] continue',
      listPreviewRole: 'user',
      listMessageCount: 4,
      summary: null,
      createdAt: 1,
      updatedAt: 1,
      messageCount: 4,
    } as SessionRowWithCount);
    expect(session.preview).toBeNull();
  });

  it('finalizes SQL extracts without JSON.parse of a truncated object', () => {
    expect(extractMessagePreview(JSON.stringify({ text: 'hello world' }), 'user')).toBe(
      'hello world',
    );
    expect(finalizePlainPreview('hello world', 'user')).toBe('hello world');
  });
});

describe('session list projection backfill SQL', () => {
  it('recomputes NULL columns from messages and ignores stale payload values', () => {
    const db = openPreviewDb();
    db.prepare(
      `INSERT INTO sessions (id, cleared_at, list_preview, list_preview_role, list_message_count)
       VALUES (?, NULL, NULL, NULL, NULL), (?, NULL, 'keep me', 'user', NULL), (?, NULL, NULL, NULL, 7)`,
    ).run('s1', 's2', 's3');
    db.prepare(
      `INSERT INTO messages (id, session_id, role, content, created_at)
       VALUES (?, 's1', 'assistant', ?, 2), (?, 's1', 'user', ?, 1), (?, 's2', 'assistant', ?, 1)`,
    ).run(
      'm1',
      JSON.stringify('hello'),
      'm0',
      JSON.stringify({ text: 'older' }),
      'm2',
      JSON.stringify('stale'),
    );

    db.prepare(SESSION_LIST_PROJECTION_BACKFILL_SQL).run(
      JSON.stringify([
        { id: 's1', preview: 'stale payload', role: 'user', count: 99, hasPreview: 1, hasCount: 1 },
        {
          id: 's2',
          preview: 'overwrite?',
          role: 'assistant',
          count: 9,
          hasPreview: 1,
          hasCount: 1,
        },
        { id: 's3', preview: 'new preview', role: 'user', count: 99, hasPreview: 1, hasCount: 1 },
      ]),
    );

    expect(
      db
        .prepare(
          'SELECT id, list_preview, list_preview_role, list_message_count FROM sessions ORDER BY id',
        )
        .all(),
    ).toEqual([
      { id: 's1', list_preview: 'hello', list_preview_role: 'assistant', list_message_count: 2 },
      { id: 's2', list_preview: 'keep me', list_preview_role: 'user', list_message_count: 1 },
      { id: 's3', list_preview: null, list_preview_role: null, list_message_count: 7 },
    ]);
    db.close();
  });

  // Existing imported tasks hold the '' written by earlier backfills; no later message repairs them.
  it('replaces a stored empty preview and never stores an empty one again', () => {
    const db = openPreviewDb();
    db.prepare(
      `INSERT INTO sessions (id, list_preview, list_preview_role, list_message_count)
       VALUES ('imported', '', 'assistant', 2), ('image-only', NULL, NULL, 1)`,
    ).run();
    const insert = db.prepare(
      'INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)',
    );
    insert.run('question', 'imported', 'user', JSON.stringify({ text: 'last question' }), 1);
    insert.run('marker', 'imported', 'assistant', '""', 2);
    insert.run('image', 'image-only', 'user', JSON.stringify({ text: '', images: [{}] }), 1);

    db.prepare(SESSION_LIST_PROJECTION_BACKFILL_SQL).run(
      JSON.stringify([{ id: 'imported' }, { id: 'image-only' }]),
    );

    expect(
      db.prepare('SELECT id, list_preview, list_preview_role FROM sessions ORDER BY id').all(),
    ).toEqual([
      { id: 'image-only', list_preview: null, list_preview_role: 'user' },
      { id: 'imported', list_preview: 'last question', list_preview_role: 'user' },
    ]);
    db.close();
  });

  it('does not write a pre-clear preview when cleared_at moved after list computed', () => {
    const db = openPreviewDb();
    db.prepare(
      `INSERT INTO sessions (id, cleared_at, list_preview, list_preview_role, list_message_count)
       VALUES (?, 50, NULL, NULL, NULL)`,
    ).run('s1');
    db.prepare(
      `INSERT INTO messages (id, session_id, role, content, created_at)
       VALUES (?, 's1', 'assistant', ?, 10), (?, 's1', 'user', ?, 80)`,
    ).run('old', JSON.stringify('hidden'), 'fresh', JSON.stringify({ text: 'after clear' }));

    db.prepare(SESSION_LIST_PROJECTION_BACKFILL_SQL).run(
      JSON.stringify([{ id: 's1', preview: 'hidden', role: 'assistant', count: 2 }]),
    );
    expect(
      db
        .prepare(
          'SELECT list_preview, list_preview_role, list_message_count FROM sessions WHERE id = ?',
        )
        .get('s1'),
    ).toEqual({
      list_preview: 'after clear',
      list_preview_role: 'user',
      list_message_count: 2,
    });
    db.close();
  });

  it('uses cached list_message_count instead of recounting', () => {
    const db = openPreviewDb();
    db.prepare(
      'INSERT INTO sessions (id, list_preview, list_preview_role, list_message_count) VALUES (?, NULL, NULL, 2)',
    ).run('s1');
    const insert = db.prepare(
      `INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, 's1', 'user', '"hi"', 1)`,
    );
    for (let i = 0; i < 5; i += 1) insert.run(`m${i}`);
    const row = db
      .prepare(
        `SELECT CASE
           WHEN list_message_count IS NOT NULL THEN list_message_count
           ELSE (
             SELECT count(*) FROM messages m WHERE m.session_id = sessions.id
           )
         END AS n FROM sessions WHERE id = ?`,
      )
      .get('s1') as { n: number };
    expect(row.n).toBe(2);
    db.close();
  });

  // Unit (in-memory SQLite): IM_SESSION_CHANNEL_SQL projects IM plugins (relay.platform / imProject) and
  // official Slack (desktop + first user message hookSource.im) without misclassifying desktop takeovers,
  // ordinary plugins, or corrupt agent_meta rows.
  it('projects IM channel for plugin IM tasks and official Slack while keeping desktop takeovers non-IM', () => {
    const sqlite = new Database(':memory:');
    try {
      sqlite.exec(`
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          source TEXT NOT NULL DEFAULT 'desktop',
          im_channel TEXT
        );
        CREATE TABLE messages (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          role TEXT NOT NULL,
          content TEXT NOT NULL,
          agent_meta TEXT,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE plugin_task_requests (
          id TEXT PRIMARY KEY,
          operation TEXT NOT NULL,
          payload TEXT NOT NULL
        );
      `);
      const insertSession = sqlite.prepare('INSERT INTO sessions (id, source) VALUES (?, ?)');
      const insertMsg = sqlite.prepare(
        'INSERT INTO messages (id, session_id, role, content, agent_meta, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      );
      const insertReceipt = sqlite.prepare(
        'INSERT INTO plugin_task_requests (id, operation, payload) VALUES (?, ?, ?)',
      );

      // 1. IM plugin task with relay.platform on first user message
      insertSession.run('plugin-wechat', 'plugin');
      insertReceipt.run('plugin-wechat', 'create', JSON.stringify({ imProject: 'chat' }));
      insertMsg.run(
        'm1', 'plugin-wechat', 'user', '"hi"',
        JSON.stringify({ sourcePlugin: { pluginId: 'cindy-wechat-groups', relay: { platform: 'wechat' } } }),
        10,
      );

      // 2. IM plugin task with imProject only (before first message arrives)
      insertSession.run('plugin-improject-only', 'plugin');
      insertReceipt.run('plugin-improject-only', 'create', JSON.stringify({ imProject: '/repo' }));

      // 3. Ordinary non-IM plugin task
      insertSession.run('plugin-ordinary', 'plugin');
      insertReceipt.run('plugin-ordinary', 'create', JSON.stringify({ title: 'Code review' }));
      insertMsg.run('m2', 'plugin-ordinary', 'user', '"review"', JSON.stringify({ sourcePlugin: { pluginId: 'reviewer' } }), 10);

      // 4. Official Slack hook task (source stays 'desktop', first user message has hookSource.im='slack')
      insertSession.run('official-slack', 'desktop');
      insertMsg.run('m3', 'official-slack', 'user', '"check PR"', JSON.stringify({ hookSource: { im: 'slack' } }), 10);

      // 5. Ordinary desktop task later taken over by Slack (first user message is desktop, second is hookSource)
      insertSession.run('desktop-takeover', 'desktop');
      insertMsg.run('m4', 'desktop-takeover', 'user', '"start on desktop"', null, 10);
      insertMsg.run('m5', 'desktop-takeover', 'user', '"continue in slack"', JSON.stringify({ hookSource: { im: 'slack' } }), 20);

      // 6. Corrupt agent_meta JSON must not throw
      insertSession.run('desktop-corrupt', 'desktop');
      insertMsg.run('m6', 'desktop-corrupt', 'user', '"oops"', '{not-json', 10);

      // 7. Built-in IM source (short-circuits SQL; mapper resolves from source)
      insertSession.run('builtin-x', 'x');

      // 8. Persisted sessions.im_channel survives even after all messages are purged (e.g. DB slimming)
      sqlite
        .prepare('INSERT INTO sessions (id, source, im_channel) VALUES (?, ?, ?)')
        .run('slack-slimmed', 'desktop', 'slack');
      sqlite
        .prepare('INSERT INTO sessions (id, source, im_channel) VALUES (?, ?, ?)')
        .run('plugin-slimmed', 'plugin', 'wechat');

      const db = drizzle(sqlite);
      const rows = db
        .select({ id: sessions.id, source: sessions.source, imChannel: IM_SESSION_CHANNEL_SQL })
        .from(sessions)
        .all();
      const byId = new Map(rows.map((r) => [r.id, r.imChannel]));

      expect(byId.get('plugin-wechat')).toBe('wechat');
      expect(byId.get('plugin-improject-only')).toBe('im');
      expect(byId.get('plugin-ordinary')).toBeNull();
      expect(byId.get('official-slack')).toBe('slack');
      expect(byId.get('desktop-takeover')).toBeNull();
      expect(byId.get('desktop-corrupt')).toBeNull();
      expect(byId.get('builtin-x')).toBeNull();
      expect(byId.get('slack-slimmed')).toBe('slack');
      expect(byId.get('plugin-slimmed')).toBe('wechat');
    } finally {
      sqlite.close();
    }
  });

  // Unit: LAST_USER_TURN_FROM_AUTOMATION_SQL matches the latest visible non-autoResume user turn,
  // distinguishing real scheduler messages from human turns, official IM hooks, rewound rows, and cleared history.
  it('projects lastUserTurnFromAutomation accurately across scheduler, human, hook, continuations, rewind, and clear', () => {
    const sqlite = new Database(':memory:');
    try {
      sqlite.exec(`
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          source TEXT NOT NULL DEFAULT 'desktop',
          cleared_at INTEGER
        );
        CREATE TABLE messages (
          id TEXT PRIMARY KEY,
          client_id TEXT,
          session_id TEXT NOT NULL,
          role TEXT NOT NULL,
          content TEXT NOT NULL,
          agent_meta TEXT,
          rewind_at INTEGER,
          created_at INTEGER NOT NULL
        );
      `);
      const insertSession = sqlite.prepare('INSERT INTO sessions (id, source, cleared_at) VALUES (?, ?, ?)');
      const insertMsg = sqlite.prepare(
        'INSERT INTO messages (id, session_id, role, content, agent_meta, rewind_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );

      // 1. Scheduler-owned session short-circuits to 1 even without messages
      insertSession.run('sched-source', 'scheduler', null);

      // 2. Desktop PR follow-up task whose latest user message is from a schedule (followed by assistant reply)
      insertSession.run('pr-followup', 'desktop', null);
      insertMsg.run('m1', 'pr-followup', 'user', '"fix bug"', JSON.stringify({ origin: { kind: 'session', senderSessionId: 'p1' } }), null, 10);
      insertMsg.run('m2', 'pr-followup', 'user', '"check PR"', JSON.stringify({ origin: { kind: 'scheduler', scheduleId: 'sched-15717', scheduleName: 'PR #15717' } }), null, 20);
      insertMsg.run('m3', 'pr-followup', 'assistant', '"all checks passed"', null, null, 25);

      // 3. Desktop task where human replied after a scheduler turn -> flips back to 0
      insertSession.run('human-replied', 'desktop', null);
      insertMsg.run('m4', 'human-replied', 'user', '"check PR"', JSON.stringify({ origin: { kind: 'scheduler', scheduleId: 'sched-1' } }), null, 10);
      insertMsg.run('m5', 'human-replied', 'user', '"merge it"', null, null, 20);

      // 4. autoResume user row after a scheduler turn is ignored -> stays 1
      insertSession.run('auto-resumed', 'desktop', null);
      insertMsg.run('m6', 'auto-resumed', 'user', '"check PR"', JSON.stringify({ origin: { kind: 'scheduler', scheduleId: 'sched-2' } }), null, 10);
      insertMsg.run('m7', 'auto-resumed', 'user', '"continue"', JSON.stringify({ autoResume: true }), null, 20);

      // 5. Official Slack hook reusing origin.kind='scheduler' with hook: prefix -> NOT automation (0)
      insertSession.run('official-slack-hook', 'desktop', null);
      insertMsg.run('m8', 'official-slack-hook', 'user', '"hi from slack"', JSON.stringify({ origin: { kind: 'scheduler', scheduleId: 'hook:slack:team1' }, hookSource: { im: 'slack' } }), null, 10);

      insertSession.run('hook-prefix-only', 'desktop', null);
      insertMsg.run('prefix', 'hook-prefix-only', 'user', '"hook"', JSON.stringify({ origin: { kind: 'scheduler', scheduleId: 'hook:telegram:1' } }), null, 10);
      insertSession.run('hook-meta-only', 'desktop', null);
      insertMsg.run('hook-meta', 'hook-meta-only', 'user', '"hook"', JSON.stringify({ origin: { kind: 'scheduler' }, hookSource: { im: 'slack' } }), null, 10);
      insertSession.run('scheduler-without-id', 'desktop', null);
      insertMsg.run('no-id', 'scheduler-without-id', 'user', '"cron"', JSON.stringify({ origin: { kind: 'scheduler' } }), null, 10);

      // 6. Rewound scheduler message falls back to prior human message -> 0
      insertSession.run('rewound-sched', 'desktop', null);
      insertMsg.run('m9', 'rewound-sched', 'user', '"human"', null, null, 10);
      insertMsg.run('m10', 'rewound-sched', 'user', '"cron"', JSON.stringify({ origin: { kind: 'scheduler', scheduleId: 'sched-3' } }), 30, 20);

      // 7. Cleared session ignores pre-clear scheduler message -> 0
      insertSession.run('cleared-sched', 'desktop', 50);
      insertMsg.run('m11', 'cleared-sched', 'user', '"old cron"', JSON.stringify({ origin: { kind: 'scheduler', scheduleId: 'sched-4' } }), null, 20);

      // A scheduler prompt can use the same hidden envelope as host status
      // messages. Each persisted status ID must preserve the original source.
      const continuationIds = [
        `${REMOTE_EXEC_BACKGROUND_WAKEUP_CLIENT_ID_PREFIX}fixture`,
        'input-handoff-result:fixture',
        'bot-authorization-resume:fixture:retry:prior-row',
      ];
      const setClientId = sqlite.prepare('UPDATE messages SET client_id = ? WHERE id = ?');
      for (const clientId of continuationIds) {
        insertSession.run(clientId, 'desktop', null);
        insertMsg.run(`scheduled:${clientId}`, clientId, 'user', JSON.stringify({
          text: `${UI_ACTION_TRIGGER_PREFIX}scheduled input`,
        }), JSON.stringify({ origin: { kind: 'scheduler', scheduleId: 'real-schedule' } }), null, 10);
        insertMsg.run(`status:${clientId}`, clientId, 'user',
          JSON.stringify({ text: `${UI_ACTION_TRIGGER_PREFIX}host status update` }), null, null, 20);
        setClientId.run(clientId, `status:${clientId}`);
      }

      // A subsequent manual turn supersedes the scheduler even if it also
      // receives a background completion notification.
      insertMsg.run('second-wake', 'human-replied', 'user', '"background command finished"', null, null, 30);
      sqlite.prepare("UPDATE messages SET client_id = ? WHERE id = 'second-wake'")
        .run(`${REMOTE_EXEC_BACKGROUND_WAKEUP_CLIENT_ID_PREFIX}fixture-2`);

      const db = drizzle(sqlite);
      const rows = db
        .select({ id: sessions.id, flag: LAST_USER_TURN_FROM_AUTOMATION_SQL })
        .from(sessions)
        .all();
      const byId = new Map(rows.map((r) => [r.id, Boolean(r.flag)]));

      expect(byId.get('sched-source')).toBe(true);
      expect(byId.get('pr-followup')).toBe(true);
      expect(byId.get('human-replied')).toBe(false);
      expect(byId.get('auto-resumed')).toBe(true);
      for (const clientId of continuationIds) {
        expect(byId.get(clientId), clientId).toBe(true);
      }
      expect(byId.get('official-slack-hook')).toBe(false);
      expect(byId.get('hook-prefix-only')).toBe(false);
      expect(byId.get('hook-meta-only')).toBe(false);
      expect(byId.get('scheduler-without-id')).toBe(true);
      expect(byId.get('rewound-sched')).toBe(false);
      expect(byId.get('cleared-sched')).toBe(false);
    } finally {
      sqlite.close();
    }
  });
});
