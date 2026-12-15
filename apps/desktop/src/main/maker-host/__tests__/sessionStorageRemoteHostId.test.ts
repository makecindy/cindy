import { describe, it, expect, vi, beforeEach } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core';

import { sessions } from '../../localDb/schema.js';

function toDbColumns(patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    const column = (sessions as unknown as Record<string, { name?: string }>)[key];
    out[column?.name ?? key] = value;
  }
  return out;
}

const h = vi.hoisted(() => {
  const rows = new Map<string, Record<string, unknown>>();
  return {
    rows,
    captured: null as Record<string, unknown> | null,
  };
});

function compileCondition(condition: SQL): Array<{ column: string; value: unknown }> {
  const predicates: Array<{ column: string; value: unknown }> = [];
  const visit = (node: unknown): void => {
    if (node == null) return;
    const chunk = node as { queryChunks?: unknown[]; name?: unknown; value?: unknown; constructor?: { name?: string } };
    const className = chunk.constructor?.name ?? '';
    if (className === 'SQLiteText' || className === 'SQLiteInteger' || className === 'SQLiteBoolean') {
      return;
    }
    if (Array.isArray(chunk.queryChunks)) {
      const columnNode = chunk.queryChunks.find(
        (c) => (c as { constructor?: { name?: string } })?.constructor?.name?.startsWith('SQLite'),
      );
      const paramNode = chunk.queryChunks.find(
        (c) => (c as { constructor?: { name?: string } })?.constructor?.name === 'Param',
      );
      if (columnNode && paramNode) {
        predicates.push({
          column: String((columnNode as { name: string }).name),
          value: (paramNode as { value: unknown }).value,
        });
        return;
      }
      for (const child of chunk.queryChunks) visit(child);
    }
  };
  visit(condition);
  return predicates;
}

function conditionMatches(row: Record<string, unknown>, condition: SQL): boolean {
  return compileCondition(condition).every((p) => row[p.column] === p.value);
}

vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => ({
    drizzle: {
      insert: () => ({
        values: (row: Record<string, unknown>) => {
          h.captured = row;
          if (typeof row.id === 'string') h.rows.set(row.id, { ...row });
          return Promise.resolve();
        },
      }),
      update: () => ({
        set: (patch: Record<string, unknown>) => ({
          where: (condition: SQL) => ({
            run: async () => {
              const dbPatch = toDbColumns(patch);
              let changes = 0;
              for (const [id, row] of h.rows) {
                if (conditionMatches(row, condition)) {
                  h.rows.set(id, { ...row, ...dbPatch });
                  changes += 1;
                }
              }
              return { changes };
            },
          }),
        }),
      }),
    },
  }),
}));

import { DesktopSessionStorage } from '../session-storage';

describe('DesktopSessionStorage.create remoteHostId 规范化', () => {
  beforeEach(() => {
    h.captured = null;
    h.rows.clear();
  });

  const base = {
    id: 's1',
    title: 'New Maker',
    workDir: '/repo',
    model: 'gpt-5.5',
    agentKind: 'codex' as const,
  };

  it('空白 host 落 null(本地语义)', async () => {
    const storage = new DesktopSessionStorage();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await storage.create({ ...base, remoteHostId: '   ' } as any);
    expect(h.captured?.remoteHostId).toBeNull();
  });

  it('空串 host 落 null', async () => {
    const storage = new DesktopSessionStorage();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await storage.create({ ...base, remoteHostId: '' } as any);
    expect(h.captured?.remoteHostId).toBeNull();
  });

  it('有效 host trim 后保留', async () => {
    const storage = new DesktopSessionStorage();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await storage.create({ ...base, remoteHostId: ' host-a ' } as any);
    expect(h.captured?.remoteHostId).toBe('host-a');
  });

  it('未传 host 落 null', async () => {
    const storage = new DesktopSessionStorage();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await storage.create({ ...base } as any);
    expect(h.captured?.remoteHostId).toBeNull();
  });
});

describe('DesktopSessionStorage.create provider identity', () => {
  it.each(['xd', null, undefined])('inserts provider %s with the task', async providerId => {
    const storage = new DesktopSessionStorage();
    await storage.create({ id: 'provider-create', title: 'New task', workDir: '/repo',
      agentKind: 'codex', model: 'gpt-6-sol', providerId });
    expect(h.captured?.providerId).toBe(providerId ?? null);
  });
});

describe('DesktopSessionStorage.create initial plan mode', () => {
  beforeEach(() => {
    h.captured = null;
    h.rows.clear();
  });

  it.each([true, false, undefined])('persists %s in the task insert', async (planMode) => {
    const storage = new DesktopSessionStorage();
    await storage.create({
      id: 'plan-session', title: 'Plan', workDir: '/repo', model: 'm', agentKind: 'codex', planMode,
    });
    expect(h.rows.size).toBe(1);
    expect(h.rows.get('plan-session')).toMatchObject({ planModeEnabled: planMode ?? false });
  });
});

describe('DesktopSessionStorage.create workspaceKind', () => {
  beforeEach(() => {
    h.captured = null;
    h.rows.clear();
  });

  const base = {
    id: 'dialogue-session',
    title: 'New Maker',
    workDir: '/userData/dialogues/2026-06-29/dialogue-session',
    model: 'gpt-5.4',
    agentKind: 'codex' as const,
  };

  it('保留显式 dialogue 分类,即使会话有真实 workingDir', async () => {
    const storage = new DesktopSessionStorage();
    await storage.create({ ...base, workspaceKind: 'dialogue' });
    expect(h.captured?.workspaceKind).toBe('dialogue');
    expect(h.captured?.workingDir).toBe('/userData/dialogues/2026-06-29/dialogue-session');
  });

  it('未传 workspaceKind 仍按历史默认 project 落库', async () => {
    const storage = new DesktopSessionStorage();
    await storage.create(base);
    expect(h.captured?.workspaceKind).toBe('project');
  });

  it('非法 workspaceKind 不会原样落库', async () => {
    const storage = new DesktopSessionStorage();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await storage.create({ ...base, workspaceKind: 'scratch' } as any);
    expect(h.captured?.workspaceKind).toBe('project');
  });
});

describe('DesktopSessionStorage.create Review purpose', () => {
  beforeEach(() => {
    h.captured = null;
    h.rows.clear();
  });

  it('persists Review source in the same insert that creates the session', async () => {
    const storage = new DesktopSessionStorage();
    await storage.create({
      id: 'review-session',
      title: 'Review',
      workDir: '/repo',
      model: 'gpt-5.5',
      agentKind: 'codex',
      reviewMode: true,
    });
    expect(h.captured?.source).toBe('review');
  });
});

describe('DesktopSessionStorage.create workingDir 规范化', () => {
  beforeEach(() => {
    h.captured = null;
    h.rows.clear();
  });

  it.each([undefined, 'ssh-host'])('stores the exact Worker directory identity (remote=%s)', async (remoteHostId) => {
    const storage = new DesktopSessionStorage();
    const created = await storage.create({
      id: 'worker-space', title: 'Worker', workDir: '/repo ',
      model: 'gpt-5.4', agentKind: 'codex', remoteHostId,
    });
    expect(h.captured?.workingDir).toBe('/repo ');
    expect(created.workDir).toBe('/repo ');
  });

  it('Windows 反斜杠路径入库前归一为 storage spelling', async () => {
    const storage = new DesktopSessionStorage();
    const created = await storage.create({
      id: 'windows-path-session',
      title: 'New Maker',
      workDir: 'D:\\repo\\project\\',
      model: 'gpt-5.4',
      agentKind: 'codex',
    });
    expect(h.captured?.workingDir).toBe('D:/repo/project');
    expect(created.workDir).toBe('D:/repo/project');
  });
});

describe('DesktopSessionStorage.compareAndClearSdkSessionId', () => {
  function seedSession(id: string, sdkSessionId: string | null): void {
    h.rows.set(id, {
      id,
      title: 't',
      work_dir: '/repo',
      working_dir: '/repo',
      model: 'm',
      agent_kind: 'codex',
      effort: 'high',
      permission_mode: 'ask',
      status: 'active',
      total_token_usage: 0,
      total_cost_usd: 0,
      total_cost_is_approximate: 0,
      context_tokens: 0,
      context_window: 0,
      sdk_session_id: sdkSessionId,
    });
  }

  beforeEach(() => {
    h.captured = null;
    h.rows.clear();
  });

  it('CAS hit: 行内 sdk_session_id 与 expected 相等 → 清空 + changes=1 → true', async () => {
    seedSession('session-1', 'sdk-old');
    const storage = new DesktopSessionStorage();
    await expect(storage.compareAndClearSdkSessionId('session-1', 'sdk-old')).resolves.toBe(true);
    expect(h.rows.get('session-1')?.sdk_session_id).toBeNull();
  });

  it('CAS miss: 行内 sdk_session_id 已是并发新 ID → 未命中 changes=0 → false,新 ID 保留', async () => {
    seedSession('session-1', 'sdk-b');
    const storage = new DesktopSessionStorage();
    await expect(storage.compareAndClearSdkSessionId('session-1', 'sdk-a')).resolves.toBe(false);
    expect(h.rows.get('session-1')?.sdk_session_id).toBe('sdk-b');
  });

  it('未知 id → 未命中 → false', async () => {
    const storage = new DesktopSessionStorage();
    await expect(storage.compareAndClearSdkSessionId('missing', 'sdk-a')).resolves.toBe(false);
  });

  it('并发序列(CAS 契约核心):hit 后并发写回新 ID,旧 expected 的第二次 CAS 自然 miss', async () => {
    seedSession('s1', 'sdk-a');
    const storage = new DesktopSessionStorage();

    await expect(storage.compareAndClearSdkSessionId('s1', 'sdk-a')).resolves.toBe(true);
    expect(h.rows.get('s1')?.sdk_session_id).toBeNull();

    h.rows.set('s1', { ...h.rows.get('s1'), sdk_session_id: 'sdk-b' });

    await expect(storage.compareAndClearSdkSessionId('s1', 'sdk-a')).resolves.toBe(false);
    expect(h.rows.get('s1')?.sdk_session_id).toBe('sdk-b');
  });

  it('谓词评估器 sanity:两个 eq 子条件都必须满足(and 语义)', async () => {
    seedSession('s1', 'sdk-a');
    const storage = new DesktopSessionStorage();
    await expect(storage.compareAndClearSdkSessionId('s1', 'sdk-nope')).resolves.toBe(false);
    expect(h.rows.get('s1')?.sdk_session_id).toBe('sdk-a');
  });
});
