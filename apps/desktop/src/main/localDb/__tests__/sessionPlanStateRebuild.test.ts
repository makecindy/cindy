import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { messages, sessions } from '../schema';
import type { DbClient } from '../client/DbClient';

const mockState = vi.hoisted(() => ({
  dbClient: null as DbClient | null,
}));

vi.mock('../client/current', () => ({
  getDbClient: () => {
    if (!mockState.dbClient) throw new Error('DB not initialized');
    return mockState.dbClient;
  },
}));

vi.mock('../client/current.js', () => ({
  getDbClient: () => {
    if (!mockState.dbClient) throw new Error('DB not initialized');
    return mockState.dbClient;
  },
}));

import { rebuildSessionPlanStateFromLedger } from '../codexPlanState';

// 测试价值:canonical 计划快照(sessions.codex_plan_json)是 messages 里计划 tool_use
// 行的派生物,删除/rewind 挖掉这些行后必须随账本重算,否则已删的未完成计划会在下一轮
// 对账里复活、或历史里仍有效的计划失去提醒(Greptile P1)。覆盖:回退到更早计划、全部
// 挖掉后清空、/clear 边界、子代理行跳过、codex update_plan 同构写入。内存 SQLite,
// 零真实库访问。
describe('rebuildSessionPlanStateFromLedger', () => {
  let sqlite: Database.Database;
  let drizzleDb: DbClient['drizzle'];

  beforeEach(() => {
    sqlite = new Database(':memory:');
    for (const table of [sessions, messages]) {
      sqlite.exec(
        `CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table))
          .map((column) => `"${column.name}" ${column.getSQLType()}`)
          .join(',')})`,
      );
    }
    drizzleDb = drizzle(sqlite) as unknown as DbClient['drizzle'];
    mockState.dbClient = { drizzle: drizzleDb } as unknown as DbClient;
  });

  afterEach(() => {
    mockState.dbClient = null;
    sqlite.close();
  });

  function insertSession(id: string, clearedAt: number | null = null) {
    sqlite
      .prepare(
        `INSERT INTO sessions (id, title, workspace_kind, permission_mode, plan_mode_enabled, status, source, cleared_at, created_at, updated_at)
         VALUES (?, 't', 'project', 'auto', 0, 'active', 'desktop', ?, 1, 1)`,
      )
      .run(id, clearedAt);
  }

  let seq = 0;
  function insertPlanRow(input: {
    sessionId: string;
    toolUseId: string;
    toolName: 'TodoWrite' | 'update_plan';
    steps: Array<{ step: string; status: string }>;
    createdAt: number;
    subagent?: boolean;
    rewindAt?: number | null;
  }) {
    seq += 1;
    const payload = input.toolName === 'TodoWrite'
      ? { toolName: 'TodoWrite', toolUseId: input.toolUseId, input: { todos: input.steps.map((s) => ({ content: s.step, status: s.status })) } }
      : { toolName: 'update_plan', toolUseId: input.toolUseId, input: { plan: input.steps } };
    sqlite
      .prepare(
        `INSERT INTO messages (id, client_id, session_id, role, content, tool_use_id, agent_meta, created_at, rewind_at)
         VALUES (?, ?, ?, 'tool_use', ?, ?, ?, ?, ?)`,
      )
      .run(
        `m-${seq}`,
        `c-${seq}`,
        input.sessionId,
        JSON.stringify(payload),
        input.toolUseId,
        input.subagent ? JSON.stringify({ parentUuid: 'parent-assistant-uuid' }) : null,
        input.createdAt,
        input.rewindAt ?? null,
      );
  }

  function snapshotOf(sessionId: string): { turnId: string; plan: Array<{ step: string; status: string }> } | null {
    const raw = sqlite
      .prepare('SELECT codex_plan_json AS v FROM sessions WHERE id = ?')
      .get(sessionId) as { v: string | null } | undefined;
    return raw?.v ? (JSON.parse(raw.v) as { turnId: string; plan: Array<{ step: string; status: string }> }) : null;
  }

  function rewindByToolUseId(toolUseId: string, at: number) {
    sqlite.prepare('UPDATE messages SET rewind_at = ? WHERE tool_use_id = ?').run(at, toolUseId);
  }

  it('最新计划行被 rewind 后回退到历史里仍有效的计划', async () => {
    insertSession('s1');
    insertPlanRow({ sessionId: 's1', toolUseId: 'todo-1', toolName: 'TodoWrite', steps: [{ step: '第一版', status: 'in_progress' }], createdAt: 100 });
    insertPlanRow({ sessionId: 's1', toolUseId: 'todo-2', toolName: 'TodoWrite', steps: [{ step: '第二版', status: 'pending' }], createdAt: 200 });
    await rebuildSessionPlanStateFromLedger('s1');
    expect(snapshotOf('s1')?.turnId).toBe('todo-2');
    rewindByToolUseId('todo-2', 300);
    await rebuildSessionPlanStateFromLedger('s1');
    expect(snapshotOf('s1')?.turnId).toBe('todo-1');
    expect(snapshotOf('s1')?.plan).toEqual([{ step: '第一版', status: 'in_progress' }]);
  });

  it('全部计划行被挖掉后清空快照', async () => {
    insertSession('s2');
    insertPlanRow({ sessionId: 's2', toolUseId: 'todo-1', toolName: 'TodoWrite', steps: [{ step: '唯一计划', status: 'in_progress' }], createdAt: 100 });
    await rebuildSessionPlanStateFromLedger('s2');
    expect(snapshotOf('s2')?.turnId).toBe('todo-1');
    rewindByToolUseId('todo-1', 200);
    await rebuildSessionPlanStateFromLedger('s2');
    expect(snapshotOf('s2')).toBeNull();
  });

  it('/clear 边界之前的计划行不再进快照', async () => {
    insertSession('s3', 150);
    insertPlanRow({ sessionId: 's3', toolUseId: 'todo-1', toolName: 'TodoWrite', steps: [{ step: '清空前', status: 'in_progress' }], createdAt: 100 });
    await rebuildSessionPlanStateFromLedger('s3');
    expect(snapshotOf('s3')).toBeNull();
  });

  it('子代理行被跳过,主线程计划照常回退', async () => {
    insertSession('s4');
    insertPlanRow({ sessionId: 's4', toolUseId: 'todo-main', toolName: 'TodoWrite', steps: [{ step: '主线程', status: 'in_progress' }], createdAt: 100 });
    insertPlanRow({ sessionId: 's4', toolUseId: 'todo-sub', toolName: 'TodoWrite', steps: [{ step: '子代理', status: 'in_progress' }], createdAt: 200, subagent: true });
    await rebuildSessionPlanStateFromLedger('s4');
    expect(snapshotOf('s4')?.turnId).toBe('todo-main');
    expect(snapshotOf('s4')?.plan).toEqual([{ step: '主线程', status: 'in_progress' }]);
  });

  it('codex update_plan 行与 TodoWrite 同构写入,turnId 取 plan: 前缀后的部分', async () => {
    insertSession('s5');
    insertPlanRow({ sessionId: 's5', toolUseId: 'plan:turn-9', toolName: 'update_plan', steps: [{ step: 'Codex 步骤', status: 'pending' }], createdAt: 100 });
    await rebuildSessionPlanStateFromLedger('s5');
    expect(snapshotOf('s5')?.turnId).toBe('turn-9');
    expect(snapshotOf('s5')?.plan).toEqual([{ step: 'Codex 步骤', status: 'pending' }]);
  });
});
