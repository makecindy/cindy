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

import { readCodexPlanState, rebuildSessionPlanStateFromLedger } from '../codexPlanState';
import { resolveSessionPlanReconcileDecision } from '../../maker-ipc/planReconcile';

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

  function insertSession(id: string, clearedAt: number | null = null, agentKind: string | null = null) {
    sqlite
      .prepare(
        `INSERT INTO sessions (id, title, workspace_kind, permission_mode, plan_mode_enabled, status, source, cleared_at, created_at, updated_at, agent_kind)
         VALUES (?, 't', 'project', 'auto', 0, 'active', 'desktop', ?, 1, 1, ?)`,
      )
      .run(id, clearedAt, agentKind);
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
    agentKind?: string | null;
  }) {
    seq += 1;
    const payload = input.toolName === 'TodoWrite'
      ? { toolName: 'TodoWrite', toolUseId: input.toolUseId, input: { todos: input.steps.map((s) => ({ content: s.step, status: s.status })) } }
      : { toolName: 'update_plan', toolUseId: input.toolUseId, input: { plan: input.steps } };
    sqlite
      .prepare(
        `INSERT INTO messages (id, client_id, session_id, role, content, tool_use_id, agent_meta, created_at, rewind_at, agent_kind)
         VALUES (?, ?, ?, 'tool_use', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `m-${seq}`,
        `c-${seq}`,
        input.sessionId,
        JSON.stringify(payload),
        input.toolUseId,
        input.subagent ? JSON.stringify({ parentUuid: 'toolu_parent_' + seq }) : null,
        input.createdAt,
        input.rewindAt ?? null,
        input.agentKind ?? null,
      );
  }

  type Snapshot = { turnId: string; plan: Array<{ step: string; status: string }>; state: string; consumed?: boolean; engine?: string };

  function snapshotOf(sessionId: string): Snapshot | null {
    const raw = sqlite
      .prepare('SELECT codex_plan_json AS v FROM sessions WHERE id = ?')
      .get(sessionId) as { v: string | null } | undefined;
    return raw?.v ? (JSON.parse(raw.v) as Snapshot) : null;
  }

  function insertPlainRow(input: { sessionId: string; role: 'assistant' | 'error'; createdAt: number }) {
    seq += 1;
    sqlite
      .prepare(
        `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
         VALUES (?, ?, ?, ?, '{}', ?)`,
      )
      .run(`m-${seq}`, `c-${seq}`, input.sessionId, input.role, input.createdAt);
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
    insertSession('s2', null, 'pi');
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

  it('计划行后仅有 error 行:全部完成也恢复 interrupted(Greptile P1:失败轮的收口提醒不丢)', async () => {
    const sessionId = 's-error-tail';
    insertSession(sessionId);
    insertPlanRow({
      sessionId,
      toolUseId: 'todo-done',
      toolName: 'TodoWrite',
      steps: [
        { step: '打包', status: 'completed' },
        { step: '验证', status: 'completed' },
      ],
      createdAt: 1_000,
    });
    insertPlainRow({ sessionId, role: 'error', createdAt: 1_100 });
    await rebuildSessionPlanStateFromLedger(sessionId);
    const snapshot = snapshotOf(sessionId);
    expect(snapshot?.state).toBe('interrupted');
    expect(snapshot?.plan.every((entry) => entry.status === 'completed')).toBe(true);
  });

  it('计划行后有普通后续行且无 error:恢复 sealed', async () => {
    const sessionId = 's-sealed-tail';
    insertSession(sessionId);
    insertPlanRow({
      sessionId,
      toolUseId: 'todo-2',
      toolName: 'TodoWrite',
      steps: [{ step: '编译', status: 'completed' }],
      createdAt: 1_000,
    });
    insertPlainRow({ sessionId, role: 'assistant', createdAt: 1_100 });
    await rebuildSessionPlanStateFromLedger(sessionId);
    expect(snapshotOf(sessionId)?.state).toBe('sealed');
  });

  it('计划行后有普通后续行但仍有未完成步骤:保持 active,下一轮对账继续提醒', async () => {
    const sessionId = 's-open-tail';
    insertSession(sessionId);
    insertPlanRow({
      sessionId,
      toolUseId: 'todo-open',
      toolName: 'TodoWrite',
      steps: [{ step: '收尾', status: 'pending' }],
      createdAt: 1_000,
    });
    insertPlainRow({ sessionId, role: 'assistant', createdAt: 1_100 });
    await rebuildSessionPlanStateFromLedger(sessionId);
    expect(snapshotOf(sessionId)?.state).toBe('active');
  });

  it('计划行是最后存活行(轮尾被挖):按 interrupted 兜底,宁可多提醒', async () => {
    const sessionId = 's-no-tail';
    insertSession(sessionId);
    insertPlanRow({
      sessionId,
      toolUseId: 'todo-3',
      toolName: 'TodoWrite',
      steps: [{ step: '收尾', status: 'pending' }],
      createdAt: 1_000,
    });
    await rebuildSessionPlanStateFromLedger(sessionId);
    expect(snapshotOf(sessionId)?.state).toBe('interrupted');
  });

  it('codex update_plan 行与 TodoWrite 同构写入,turnId 取 plan: 前缀后的部分', async () => {
    insertSession('s5');
    insertPlanRow({ sessionId: 's5', toolUseId: 'plan:turn-9', toolName: 'update_plan', steps: [{ step: 'Codex 步骤', status: 'pending' }], createdAt: 100 });
    await rebuildSessionPlanStateFromLedger('s5');
    expect(snapshotOf('s5')?.turnId).toBe('turn-9');
    expect(snapshotOf('s5')?.plan).toEqual([{ step: 'Codex 步骤', status: 'pending' }]);
  });

  it('大量子代理行不会把顶层计划挡在分页窗口外(Acy6N)', async () => {
    const sessionId = 's-paging';
    insertSession(sessionId);
    insertPlanRow({
      sessionId,
      toolUseId: 'todo-top',
      toolName: 'TodoWrite',
      steps: [{ step: '顶层计划', status: 'pending' }],
      createdAt: 1_000,
    });
    for (let index = 0; index < 210; index += 1) {
      insertPlanRow({
        sessionId,
        toolUseId: `todo-child-${index}`,
        toolName: 'TodoWrite',
        steps: [{ step: `子代理 ${index}`, status: 'in_progress' }],
        createdAt: 2_000 + index,
        subagent: true,
      });
    }
    await rebuildSessionPlanStateFromLedger(sessionId);
    expect(snapshotOf(sessionId)?.turnId).toBe('todo-top');
    expect(snapshotOf(sessionId)?.plan).toEqual([{ step: '顶层计划', status: 'pending' }]);
  });

  it('尾部 200 行外的 terminal error 仍被翻页找到:全完成计划恢复 interrupted 而非 sealed(dlBY)', async () => {
    const sessionId = 's-deep-error';
    insertSession(sessionId);
    insertPlanRow({
      sessionId,
      toolUseId: 'todo-done',
      toolName: 'TodoWrite',
      steps: [{ step: '全部完成', status: 'completed' }],
      createdAt: 1_000,
    });
    for (let index = 0; index < 250; index += 1) {
      seq += 1;
      sqlite
        .prepare(
          `INSERT INTO messages (id, client_id, session_id, role, content, tool_use_id, agent_meta, created_at, rewind_at)
           VALUES (?, ?, ?, 'assistant', '{}', NULL, NULL, ?, NULL)`,
        )
        .run(`m-assist-${index}`, `c-assist-${index}`, sessionId, 2_000 + index);
    }
    seq += 1;
    sqlite
      .prepare(
        `INSERT INTO messages (id, client_id, session_id, role, content, tool_use_id, agent_meta, created_at, rewind_at)
         VALUES (?, ?, ?, 'error', '{}', NULL, NULL, ?, NULL)`,
      )
      .run('m-err-deep', 'c-err-deep', sessionId, 3_000);

    await rebuildSessionPlanStateFromLedger(sessionId);
    const snapshot = snapshotOf(sessionId);
    expect(snapshot?.turnId).toBe('todo-done');
    expect(snapshot?.state).toBe('interrupted');
  });

  it('尾部 2,000 行翻页窗口外的 terminal error 仍被判到:EXISTS 全尾扫描取代分页上限(JbwS)', async () => {
    const sessionId = 's-deeper-error';
    insertSession(sessionId);
    insertPlanRow({
      sessionId,
      toolUseId: 'todo-deeper',
      toolName: 'TodoWrite',
      steps: [{ step: '全部完成', status: 'completed' }],
      createdAt: 1_000,
    });
    for (let index = 0; index < 2_100; index += 1) {
      insertPlainRow({ sessionId, role: 'assistant', createdAt: 2_000 + index });
    }
    insertPlainRow({ sessionId, role: 'error', createdAt: 5_000 });

    await rebuildSessionPlanStateFromLedger(sessionId);
    const snapshot = snapshotOf(sessionId);
    expect(snapshot?.turnId).toBe('todo-deeper');
    expect(snapshot?.state).toBe('interrupted');
  });

  it('已消费的 sealed 快照不被重建复活,新计划照常覆盖', async () => {
    insertSession('s1', null, 'pi');
    insertPlanRow({ sessionId: 's1', toolUseId: 'todo-1', toolName: 'TodoWrite', steps: [{ step: '已完成项', status: 'completed' }], createdAt: 100 });
    await rebuildSessionPlanStateFromLedger('s1');
    sqlite
      .prepare("UPDATE sessions SET codex_plan_json = ? WHERE id = 's1'")
      .run(JSON.stringify({ turnId: 'todo-1', plan: [], state: 'sealed', consumed: true }));
    await rebuildSessionPlanStateFromLedger('s1');
    const consumed = snapshotOf('s1');
    expect(consumed?.consumed).toBe(true);
    expect(consumed?.plan).toEqual([]);
    insertPlanRow({ sessionId: 's1', toolUseId: 'todo-2', toolName: 'TodoWrite', steps: [{ step: '新任务', status: 'pending' }], createdAt: 200 });
    await rebuildSessionPlanStateFromLedger('s1');
    expect(snapshotOf('s1')?.turnId).toBe('todo-2');
    expect(snapshotOf('s1')?.consumed).toBeUndefined();
  });

  it('读取入口透传 consumed:完成守卫不再逐轮重复注入', async () => {
    insertSession('sc', null, 'pi');
    sqlite
      .prepare("UPDATE sessions SET codex_plan_json = ? WHERE id = 'sc'")
      .run(JSON.stringify({ turnId: 'todo-1', plan: [{ step: '已完成', status: 'completed' }], state: 'sealed', consumed: true }));
    const read = await readCodexPlanState('sc');
    expect(read?.consumed).toBe(true);
    expect(read?.state).toBe('sealed');
    expect(await resolveSessionPlanReconcileDecision('sc')).toBeNull();
  });
  it('pages the ledger fallback so a plan row beyond the first window is still found', async () => {
    insertSession('page');
    for (let i = 0; i < 1200; i += 1) {
      insertPlainRow({ sessionId: 'page', role: 'assistant', createdAt: 1000 + i });
    }
    insertPlanRow({
      sessionId: 'page',
      toolUseId: 'plan-deep',
      toolName: 'update_plan',
      steps: [{ step: '深尾未完成', status: 'in_progress' }],
      createdAt: 10,
    });
    const decision = await resolveSessionPlanReconcileDecision('page');
    expect(decision?.note).toContain('深尾未完成');
  });

  it('引擎切换后旧引擎写入的快照不参与新引擎对账', async () => {
    insertSession('switched', null, 'pi');
    sqlite
      .prepare("UPDATE sessions SET codex_plan_json = ? WHERE id = 'switched'")
      .run(
        JSON.stringify({
          turnId: 'plan:acp-origin',
          plan: [{ step: 'ACP 未完成步骤', status: 'in_progress' }],
          state: 'active',
          engine: 'acp',
        }),
      );

    expect(await resolveSessionPlanReconcileDecision('switched')).toBeNull();
  });

  it('同一引擎写入的快照照常参与对账', async () => {
    insertSession('same', null, 'acp');
    sqlite
      .prepare("UPDATE sessions SET codex_plan_json = ? WHERE id = 'same'")
      .run(
        JSON.stringify({
          turnId: 'plan:acp-own',
          plan: [{ step: 'ACP 待收尾步骤', status: 'in_progress' }],
          state: 'active',
          engine: 'acp',
        }),
      );

    const decision = await resolveSessionPlanReconcileDecision('same');
    expect(decision?.note).toContain('ACP 待收尾步骤');
  });

  it('重建按选中计划行的引擎标记,不被旧快照引擎覆盖(mV4t)', async () => {
    insertSession('rebuild-engine', null, 'pi');
    sqlite
      .prepare("UPDATE sessions SET codex_plan_json = ? WHERE id = 'rebuild-engine'")
      .run(
        JSON.stringify({
          turnId: 'stale-acp',
          plan: [{ step: '旧 ACP 计划', status: 'in_progress' }],
          state: 'active',
          engine: 'acp',
        }),
      );
    insertPlanRow({
      sessionId: 'rebuild-engine',
      toolUseId: 'todo-pi',
      toolName: 'TodoWrite',
      steps: [{ step: 'Pi 新计划', status: 'in_progress' }],
      createdAt: 100,
      agentKind: 'pi',
    });

    await rebuildSessionPlanStateFromLedger('rebuild-engine');

    expect(snapshotOf('rebuild-engine')?.engine).toBe('pi');
    expect(snapshotOf('rebuild-engine')?.turnId).toBe('todo-pi');
  });

  it('Pi 会话不读未标记引擎的旧快照(tQ7b)', async () => {
    insertSession('legacy-pi', null, 'pi');
    sqlite
      .prepare("UPDATE sessions SET codex_plan_json = ? WHERE id = 'legacy-pi'")
      .run(
        JSON.stringify({
          turnId: 'plan:legacy',
          plan: [{ step: '升级前的旧步骤', status: 'in_progress' }],
          state: 'active',
        }),
      );

    expect(await resolveSessionPlanReconcileDecision('legacy-pi')).toBeNull();
  });

  it('Codex 会话继续兼容未标记引擎的旧快照(iK3n)', async () => {
    insertSession('legacy-codex', null, 'codex');
    sqlite
      .prepare("UPDATE sessions SET codex_plan_json = ? WHERE id = 'legacy-codex'")
      .run(
        JSON.stringify({
          turnId: 'plan:legacy-codex',
          plan: [{ step: '升级前的 codex 步骤', status: 'in_progress' }],
          state: 'active',
        }),
      );

    const decision = await resolveSessionPlanReconcileDecision('legacy-codex');
    expect(decision?.note).toContain('升级前的 codex 步骤');
  });
});
