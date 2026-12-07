import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Pi 计划对账兜底的数据源(Codex #15830 P2):长会话里建单行可能落在任意深度的
 * 历史中,findLatestTodoWriteRowForReconcile 必须直接命中最新一条 TodoWrite 行,
 * 而不是依赖固定行数窗口(窗口截断 = 未完成计划被静默遗忘)。生产入口是真实
 * SQLite 上的 drizzle 查询,这里用内存库同口径验证选择、rewind 与 /clear 边界。
 * Tier: unit (in-memory SQLite, same as agentInputQueueSnapshotsPersistence).
 */
const mocks = vi.hoisted(() => ({ getDbClient: vi.fn() }));

vi.mock('../client/current', () => ({
  getDbClient: mocks.getDbClient,
  getCurrentDbClientSnapshot: () => ({ client: mocks.getDbClient(), userId: 'test', clientEpoch: 1 }),
}));

import { findLatestTodoWriteRowForReconcile } from '../agentHandoffHistory.js';

const h = vi.hoisted(() => ({ db: null as Database.Database | null }));

function todoWriteRow(input: {
  clientId: string;
  createdAt: number;
  todos?: Array<{ content: string; status: string }>;
  toolName?: string;
  rewindAt?: number | null;
}) {
  const payload = {
    toolUseId: `call_${input.clientId}`,
    toolName: input.toolName ?? 'TodoWrite',
    input: { todos: input.todos ?? [{ content: 'Step', status: 'pending' }] },
  };
  h.db!
    .prepare(
      `INSERT INTO messages (session_id, client_id, role, content, created_at, rewind_at)
       VALUES ('s1', ?, 'tool_use', ?, ?, ?)`,
    )
    .run(input.clientId, JSON.stringify(payload), input.createdAt, input.rewindAt ?? null);
}

beforeEach(() => {
  const db = new Database(':memory:');
  db.exec(`
    PRAGMA temp_store = MEMORY;
    CREATE TABLE sessions (id TEXT PRIMARY KEY, cleared_at INTEGER);
    CREATE TABLE messages (
      session_id TEXT NOT NULL,
      client_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      rewind_at INTEGER
    );
    INSERT INTO sessions (id, cleared_at) VALUES ('s1', NULL);
  `);
  h.db = db;
  mocks.getDbClient.mockReturnValue({ drizzle: drizzle(db) });
});

afterEach(() => {
  h.db?.close();
  h.db = null;
  mocks.getDbClient.mockReset();
});

describe('findLatestTodoWriteRowForReconcile', () => {
  it('returns the newest TodoWrite row regardless of how much history follows it', async () => {
    todoWriteRow({
      clientId: 'todo-old',
      createdAt: 1_000,
      todos: [{ content: 'Old step', status: 'pending' }],
    });
    // 建单行之后写入大量后续历史(工具行、普通行),模拟长会话:窗口扫描会
    // 把 old 截掉,直查必须仍然命中最新一条 TodoWrite。
    for (let index = 0; index < 40; index += 1) {
      h.db!
        .prepare(
          `INSERT INTO messages (session_id, client_id, role, content, created_at, rewind_at)
           VALUES ('s1', ?, 'tool_use', ?, ?, NULL)`,
        )
        .run(`filler-${index}`, JSON.stringify({ toolName: 'bash', input: {} }), 2_000 + index);
    }
    todoWriteRow({
      clientId: 'todo-new',
      createdAt: 3_000,
      todos: [
        { content: 'Done step', status: 'completed' },
        { content: 'Open step', status: 'in_progress' },
      ],
    });
    h.db!
      .prepare(
        `INSERT INTO messages (session_id, client_id, role, content, created_at, rewind_at)
         VALUES ('s1', 'after', 'user', '{"text":"later"}', 4_000, NULL)`,
      )
      .run();

    const row = await findLatestTodoWriteRowForReconcile('s1');
    expect(row).not.toBeNull();
    expect(row?.clientId).toBe('todo-new');
    expect((row?.content as { toolName?: string }).toolName).toBe('TodoWrite');
    expect((row?.content as { input?: { todos?: unknown[] } }).input?.todos).toHaveLength(2);
  });

  it('skips rewound TodoWrite rows and falls back to the newest live one', async () => {
    todoWriteRow({
      clientId: 'todo-live',
      createdAt: 1_000,
      todos: [{ content: 'Live step', status: 'pending' }],
    });
    todoWriteRow({ clientId: 'todo-rewound', createdAt: 2_000, rewindAt: 2_500 });

    const row = await findLatestTodoWriteRowForReconcile('s1');
    expect(row?.clientId).toBe('todo-live');
  });

  it('forgets plans written before the /clear boundary', async () => {
    todoWriteRow({ clientId: 'todo-before-clear', createdAt: 1_000 });
    h.db!.prepare(`UPDATE sessions SET cleared_at = 1_500 WHERE id = 's1'`).run();
    todoWriteRow({
      clientId: 'todo-after-clear',
      createdAt: 2_000,
      todos: [{ content: 'Fresh step', status: 'pending' }],
    });

    const row = await findLatestTodoWriteRowForReconcile('s1');
    expect(row?.clientId).toBe('todo-after-clear');
  });

  it('returns null for sessions without any TodoWrite row (codex-style plans)', () => {
    todoWriteRow({
      clientId: 'codex-plan',
      createdAt: 1_000,
      toolName: 'update_plan',
    });
    expect(findLatestTodoWriteRowForReconcile('s1')).resolves.toBeNull();
  });

  it('returns null for malformed payload rows and unknown sessions', async () => {
    h.db!
      .prepare(
        `INSERT INTO messages (session_id, client_id, role, content, created_at, rewind_at)
         VALUES ('s1', 'broken', 'tool_use', 'not-json{', 1_000, NULL)`,
      )
      .run();
    expect(await findLatestTodoWriteRowForReconcile('s1')).toBeNull();
    expect(await findLatestTodoWriteRowForReconcile('missing')).toBeNull();
  });
});
