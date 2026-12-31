import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { describe, expect, it } from 'vitest';

import { extractMessagePreview, finalizePlainPreview, sessionToCamel } from '../mapper';
import type { SessionRowWithCount } from '../mapper';
import { sessions } from '../schema';
import { IM_SESSION_CHANNEL_SQL } from '../sessionQueries';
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

  it('skips rewound rows when choosing the preview', () => {
    const db = openPreviewDb();
    try {
      db.prepare('INSERT INTO sessions (id) VALUES (?)').run('s1');
      const insert = db.prepare(
        `INSERT INTO messages (id, session_id, role, content, rewind_at, created_at) VALUES (?, 's1', ?, ?, ?, ?)`,
      );
      insert.run('kept', 'user', JSON.stringify({ text: 'kept question' }), null, 1);
      insert.run('rewound', 'assistant', JSON.stringify('rewound reply'), 5, 2);

      expect(db.prepare(extractSql).get('s1')).toEqual({ preview: 'kept question', role: 'user' });
    } finally {
      db.close();
    }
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
    expect(session).toHaveProperty('lastUserTurnFromAutomation', false);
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

  it('refreshes an emptied preview without recounting the history and counts only when the count was dropped', () => {
    const db = openPreviewDb();
    db.prepare(
      `INSERT INTO sessions (id, list_preview, list_preview_role, list_message_count)
       VALUES ('edited', NULL, NULL, 5), ('dropped', NULL, NULL, NULL)`,
    ).run();
    const insert = db.prepare(
      'INSERT INTO messages (id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)',
    );
    insert.run('e1', 'edited', 'user', JSON.stringify({ text: 'question' }), 1);
    insert.run('e2', 'edited', 'assistant', JSON.stringify('answer'), 2);
    insert.run('d1', 'dropped', 'user', JSON.stringify({ text: 'question' }), 1);
    insert.run('d2', 'dropped', 'message_tombstone', 'null', 2);
    insert.run('d3', 'dropped', 'assistant', JSON.stringify('answer'), 3);

    db.prepare(SESSION_LIST_PROJECTION_BACKFILL_SQL).run(
      JSON.stringify([{ id: 'edited' }, { id: 'dropped' }]),
    );

    expect(
      db.prepare('SELECT id, list_preview, list_message_count FROM sessions ORDER BY id').all(),
    ).toEqual([
      { id: 'dropped', list_preview: 'answer', list_message_count: 3 },
      { id: 'edited', list_preview: 'answer', list_message_count: 5 },
    ]);
    db.close();
  });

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

      insertSession.run('plugin-wechat', 'plugin');
      insertReceipt.run('plugin-wechat', 'create', JSON.stringify({ imProject: 'chat' }));
      insertMsg.run(
        'm1', 'plugin-wechat', 'user', '"hi"',
        JSON.stringify({ sourcePlugin: { pluginId: 'cindy-wechat-groups', relay: { platform: 'wechat' } } }),
        10,
      );

      insertSession.run('plugin-improject-only', 'plugin');
      insertReceipt.run('plugin-improject-only', 'create', JSON.stringify({ imProject: '/repo' }));

      insertSession.run('plugin-ordinary', 'plugin');
      insertReceipt.run('plugin-ordinary', 'create', JSON.stringify({ title: 'Code review' }));
      insertMsg.run('m2', 'plugin-ordinary', 'user', '"review"', JSON.stringify({ sourcePlugin: { pluginId: 'reviewer' } }), 10);

      insertSession.run('official-slack', 'desktop');
      insertMsg.run('m3', 'official-slack', 'user', '"check PR"', JSON.stringify({ hookSource: { im: 'slack' } }), 10);

      insertSession.run('desktop-takeover', 'desktop');
      insertMsg.run('m4', 'desktop-takeover', 'user', '"start on desktop"', null, 10);
      insertMsg.run('m5', 'desktop-takeover', 'user', '"continue in slack"', JSON.stringify({ hookSource: { im: 'slack' } }), 20);

      insertSession.run('desktop-corrupt', 'desktop');
      insertMsg.run('m6', 'desktop-corrupt', 'user', '"oops"', '{not-json', 10);

      insertSession.run('builtin-x', 'x');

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
});

describe('session list preview with a runtime notice', () => {
  const notice = 'cindy_helper is enabled but unavailable in this task.';
  const marked = JSON.stringify({ runtimeNotice: 'codex-helper-unavailable' });
  type Row = [role: string, content: string, agentMeta?: string];

  function preview(rows: Row[]) {
    const db = openPreviewDb();
    try {
      db.prepare('INSERT INTO sessions (id) VALUES (?)').run('s1');
      const insert = db.prepare(
        'INSERT INTO messages (id, session_id, role, content, agent_meta, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      );
      rows.forEach(([role, content, agentMeta], index) =>
        insert.run(`m${index}`, 's1', role, JSON.stringify(content), agentMeta ?? null, index + 1));
      db.prepare(SESSION_LIST_PROJECTION_BACKFILL_SQL).run(JSON.stringify([{ id: 's1' }]));
      return (db.prepare('SELECT list_preview AS preview FROM sessions').get() as { preview: string | null }).preview;
    } finally {
      db.close();
    }
  }

  it.each([
    ['after a real answer', [['user', 'q'], ['assistant', 'real'], ['assistant', notice, marked]], 'real'],
    ['before the first input is dispatched', [['user', 'q'], ['assistant', notice, marked]], 'q'],
    ['with no other message', [['assistant', notice, marked]], null],
    ['before a later answer', [['assistant', notice, marked], ['assistant', 'next']], 'next'],
    ['for a real answer with identical text', [['user', 'q'], ['assistant', notice]], notice],
    ['for an unrelated marker value', [['assistant', notice, '{"runtimeNotice":"other"}']], notice],
    ['for a row with invalid metadata', [['assistant', 'kept', '{']], 'kept'],
  ] as Array<[string, Row[], string | null]>)('keeps the real conversation %s', (_name, rows, expected) => {
    expect(preview(rows)).toBe(expected);
  });
});
