import { describe, expect, it, vi } from 'vitest';

import { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import {
  DISPATCHED_TASKS_MAX_BYTES,
  registerListDispatchedTasksTool,
  type DispatchedTaskHostRow,
} from '../xdt-helper/list_dispatched_tasks.js';
import type { XdtHelperHistoryDeps } from '../xdt-helper/_history_types.js';
import type { LiziMcpSessionContext } from '../types.js';

function parse(result: { content: Array<{ type: string; text?: string }> }) {
  const block = result.content[0];
  if (block?.type !== 'text' || typeof block.text !== 'string') throw new Error('text expected');
  return { text: block.text, json: JSON.parse(block.text) as Record<string, unknown> };
}

const row = (i: number, extra: Partial<DispatchedTaskHostRow> = {}): DispatchedTaskHostRow => ({
  session_id: `s-${i}`,
  title: `派出的任务 ${i}`,
  archived: false,
  phase: i === 0 ? 'errored' : 'finished',
  idle_minutes: i,
  pr: i === 0 ? 'PR cindy#12' : null,
  last_line: { role: i % 2 ? 'assistant' : 'user', text: '已经修好并推送，等 CI。'.repeat(40) },
  ...extra,
});

function setup(
  history: Partial<XdtHelperHistoryDeps>,
  ctx: LiziMcpSessionContext | null = { sessionId: 'lead', agentKind: 'claude-code', workingDir: '/w' },
) {
  const reg = new XdtHelperToolRegistry();
  registerListDispatchedTasksTool(reg, {
    history: history as XdtHelperHistoryDeps,
    getSessionContext: () => ctx ?? undefined,
  });
  return reg;
}

describe('list_dispatched_tasks', () => {
  it('lists the caller’s tasks with clipped, attributed last lines inside the size cap', async () => {
    const rows = Array.from({ length: 31 }, (_, i) => row(i, i === 2 ? { shared: true } : {}));
    const listDispatchedTasks = vi.fn(async () => ({ ok: true as const, rows, total: 40 }));
    const reg = setup({ listDispatchedTasks, sessionUrl: (id) => `cindy://session/${id}` });
    const { text, json } = parse(await reg.call('list_dispatched_tasks', { active_within_minutes: 60 }));
    expect(listDispatchedTasks).toHaveBeenCalledWith({
      callerSessionId: 'lead',
      sessionIds: null,
      includeArchived: false,
      activeWithinMinutes: 60,
    });
    expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(DISPATCHED_TASKS_MAX_BYTES + 512);
    const tasks = json.tasks as Array<Record<string, unknown>>;
    expect(tasks[0]).toMatchObject({ session_id: 's-0', phase: 'errored', pr: 'PR cindy#12' });
    expect(String(tasks[0]!.last_line)).toMatch(/^来信：/);
    expect(String(tasks[1]!.last_line)).toMatch(/^任务：/);
    for (const task of tasks) {
      if (task.last_line) expect(Array.from(String(task.last_line)).length).toBeLessThanOrEqual(103);
    }
    expect(tasks.find((task) => task.session_id === 's-2')).not.toHaveProperty('last_line');
    expect(json).toMatchObject({ total: 40, truncated: true });
    expect(String(json.hint)).toContain('active_within_minutes');
  });

  it('pushes restricted caller scope to host and short-circuits empty scopes', async () => {
    const listDispatchedTasks = vi.fn(async () => ({ ok: true as const, rows: [row(1)], total: 1 }));
    const reg = setup({
      listDispatchedTasks,
      resolveSessionScope: async () => ({ ok: true as const, sessionIds: ['s-1'] }),
    });
    const { json } = parse(await reg.call('list_dispatched_tasks', {}));
    expect(listDispatchedTasks).toHaveBeenCalledWith({
      callerSessionId: 'lead',
      sessionIds: ['s-1'],
      includeArchived: false,
      activeWithinMinutes: null,
    });
    expect((json.tasks as Array<{ session_id: string }>).map((task) => task.session_id)).toEqual(['s-1']);
    expect(json.total).toBe(1);
    expect(json).not.toHaveProperty('truncated');

    const emptyHost = vi.fn();
    const emptyReg = setup({
      listDispatchedTasks: emptyHost,
      resolveSessionScope: async () => ({ ok: true as const, sessionIds: [] }),
    });
    const emptyRes = parse(await emptyReg.call('list_dispatched_tasks', {})).json;
    expect(emptyHost).not.toHaveBeenCalled();
    expect(emptyRes).toMatchObject({ total: 0, tasks: [] });
    expect(emptyRes).not.toHaveProperty('truncated');
  });

  it('refuses calls made outside a task and rejects plugin callers with UNSUPPORTED_CAPABILITY', async () => {
    const listDispatchedTasks = vi.fn();
    const noCtx = setup({ listDispatchedTasks }, null);
    expect(parse(await noCtx.call('list_dispatched_tasks', {})).json).toMatchObject({ ok: false, errorCode: 'NO_SESSION_CONTEXT' });

    const plugin = setup({ listDispatchedTasks }, {
      agentKind: 'claude-code',
      workingDir: '',
      hostCaller: { kind: 'plugin', pluginId: 'demo', dataOwnerId: 'owner', ownerGeneration: 1 },
    });
    expect(parse(await plugin.call('list_dispatched_tasks', {})).json).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
    expect(listDispatchedTasks).not.toHaveBeenCalled();
  });
});
