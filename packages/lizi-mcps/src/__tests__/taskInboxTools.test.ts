import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import { createXdtHelperMcpServer } from '../lizi_xdtHelperMcpServer.js';
import {
  LIST_TASKS_MAX_BYTES,
  boundTaskListItems,
  registerListTasksTool,
  type HistoryTaskListResult,
} from '../xdt-helper/list_tasks.js';
import { registerCompleteSessionsTool, type CompleteSessionsResult } from '../xdt-helper/complete_sessions.js';
import { registerOpenSessionTool } from '../xdt-helper/open_session.js';
import { historyPayload } from '../xdt-helper/_history_devices.js';
import type { XdtHelperHistoryDeps } from '../xdt-helper/_history_types.js';
import type { LiziMcpSessionContext } from '../types.js';

const DEFAULT_CTX = {
  sessionId: 'caller-1',
  agentKind: 'claude-code' as const,
  workingDir: '/repo',
};

function parse(res: { content: Array<{ type: string; text?: string }> }): Record<string, any> {
  return JSON.parse(res.content[0]?.text ?? '{}') as Record<string, any>;
}

function makeTaskListResult(overrides: Partial<HistoryTaskListResult> = {}): HistoryTaskListResult {
  return {
    view: 'inbox',
    totalMatching: 1,
    counts: { inbox: 1, working: 1, needsAttention: 1, snoozed: 0 },
    tasks: [
      {
        id: 't1',
        title: 'Fix inbox tool',
        kind: 'task',
        project: 'cindy',
        section: 'inbox',
        phase: 'waiting_interaction',
        attention: true,
        waiting: true,
        lastActivityAt: '2026-12-11T03:00:00.000Z',
      },
    ],
    ...overrides,
  };
}

describe('list_tasks tool', () => {
  function setup(ctx: LiziMcpSessionContext = DEFAULT_CTX) {
    const registry = new XdtHelperToolRegistry();
    const listTasks = vi.fn(async () => ({ ok: true as const, result: makeTaskListResult() }));
    const remoteQuery = vi.fn(async () => ({
      ok: true,
      ...makeTaskListResult({
        tasks: [
          {
            id: 'r1',
            title: 'Remote inbox task',
            kind: 'task',
            section: 'inbox',
            phase: 'error',
            attention: true,
            errored: true,
          },
        ],
        queryMatched: false,
        recentInView: [
          {
            id: 'r2',
            title: 'Remote recent',
            kind: 'task',
            section: 'inbox',
            phase: 'idle',
            attention: false,
          },
        ],
      }),
    }));
    const listDevices = vi.fn(async () => [
      { deviceId: 'local', deviceName: 'This Mac', local: true, available: true },
      { deviceId: 'studio', deviceName: 'Mac Studio', local: false, available: true },
    ]);
    const history: XdtHelperHistoryDeps = {
      listWorkdirs: vi.fn(),
      listSessions: vi.fn(),
      getMessages: vi.fn(),
      searchChatHistory: vi.fn(),
      listTasks,
      sessionUrl: (id) => `cindy://session/${id}`,
      remote: { listDevices, query: remoteQuery, captureAccess: () => () => {}, getLocalDeviceId: () => 'this-mac' },
    };
    registerListTasksTool(registry, { history, getSessionContext: () => ctx });
    return { registry, history, listTasks, remoteQuery };
  }

  it('budgets the full local result and qualified device pages without skipping tasks', async () => {
    const s = setup();
    const tasks = Array.from({ length: 100 }, (_, i) => ({
      id: `t-${i}`,
      title: '任务'.repeat(50),
      kind: 'task' as const,
      section: 'inbox' as const,
      phase: 'idle',
      attention: false,
    }));
    const result = makeTaskListResult({ tasks, totalMatching: tasks.length });
    s.listTasks.mockResolvedValueOnce({ ok: true, result });
    s.remoteQuery.mockResolvedValueOnce({ ok: true, ...result });
    const local = parse(await s.registry.call('list_tasks', { limit: 100 }));
    const remote = parse(await s.registry.call('list_tasks', { device: 'studio', limit: 100 }));
    for (const page of [local, remote.groups[0]]) {
      expect(Buffer.byteLength(JSON.stringify(page), 'utf8')).toBeLessThanOrEqual(LIST_TASKS_MAX_BYTES);
      expect(page.tasks.length).toBeGreaterThan(0);
      expect(page).toMatchObject({ totalMatching: 100, hasMore: true, truncated: true });
      expect(JSON.parse(Buffer.from(page.nextCursor, 'base64url').toString('utf8'))).toEqual({ o: page.tasks.length });
    }
  });

  it('includes search suggestions in the byte budget without adding a pagination cursor', async () => {
    const s = setup();
    const recentInView = Array.from({ length: 5 }, (_, i) => ({
      id: `recent-${i}`,
      title: 'Recent task',
      project: '项目'.repeat(1000),
      kind: 'task' as const,
      section: 'inbox' as const,
      phase: 'idle',
      attention: false,
    }));
    s.listTasks.mockResolvedValueOnce({ ok: true, result: makeTaskListResult({
      tasks: [], totalMatching: 0, queryMatched: false, recentInView,
    }) });
    const page = parse(await s.registry.call('list_tasks', { query: 'missing' }));
    expect(Buffer.byteLength(JSON.stringify(page), 'utf8')).toBeLessThanOrEqual(LIST_TASKS_MAX_BYTES);
    expect(page).toMatchObject({ tasks: [], queryMatched: false, truncated: true });
    expect(page.recentInView).toHaveLength(2);
    expect(page.nextCursor).toBeUndefined();
  });

  it('forwards view, teammate_id, query, limit and attaches sessionUrl locally', async () => {
    const s = setup();
    s.listTasks.mockResolvedValueOnce({
      ok: true,
      result: makeTaskListResult({
        view: 'inbox',
        queryMatched: false,
        recentInView: [
          {
            id: 't-recent',
            title: 'Recent inbox item',
            kind: 'task',
            section: 'inbox',
            phase: 'idle',
            attention: false,
          },
        ],
      }),
    });
    const res = historyPayload(
      await s.registry.call('list_tasks', {
        view: 'inbox',
        teammate_id: 'bot-1',
        query: 'deploy',
        limit: 15,
      }),
    ) as Record<string, any>;

    expect(s.listTasks).toHaveBeenCalledWith({
      sessionIds: null,
      callerSessionId: 'caller-1',
      view: 'inbox',
      teammateId: 'bot-1',
      query: 'deploy',
      limit: 15,
    });
    expect(res.ok).toBe(true);
    expect(res.tasks[0]).toMatchObject({ id: 't1', sessionUrl: 'cindy://session/t1' });
    expect(res.recentInView[0]).toMatchObject({ id: 't-recent', sessionUrl: 'cindy://session/t-recent' });
  });

  it('qualifies remote task ids and sessionUrls across devices and handles REMOTE_UNSUPPORTED', async () => {
    const s = setup();
    const multi = historyPayload(
      await s.registry.call('list_tasks', { device: 'all', view: 'inbox' }),
    ) as Record<string, any>;
    expect(multi.ok).toBe(true);
    expect(multi.groups[0].tasks[0]).toMatchObject({ id: 't1', sessionUrl: 'cindy://session/t1' });
    expect(multi.groups[1].tasks[0]).toMatchObject({ id: 'studio::r1', sessionUrl: 'cindy://session/studio::r1' });
    expect(multi.groups[1].recentInView[0]).toMatchObject({
      id: 'studio::r2',
      sessionUrl: 'cindy://session/studio::r2',
    });

    s.remoteQuery.mockResolvedValueOnce({
      ok: false,
      errorCode: 'REMOTE_UNSUPPORTED',
      message: 'old version',
    } as any);
    const degraded = historyPayload(
      await s.registry.call('list_tasks', { device: 'all', view: 'inbox' }),
    ) as Record<string, any>;
    expect(degraded.ok).toBe(true);
    expect(degraded.groups).toHaveLength(2);
    expect(degraded.groups[0]).toMatchObject({ deviceId: 'local', ok: true });
    expect(degraded.groups[1]).toMatchObject({ deviceId: 'studio', ok: false, errorCode: 'REMOTE_UNSUPPORTED' });
  });

  it('enforces restricted caller scope locally and denies cross-device queries', async () => {
    const s = setup({ ...DEFAULT_CTX, sessionId: 'bot-caller' });
    s.history.resolveSessionScope = vi.fn(async () => ({ ok: true as const, sessionIds: ['allowed-1'] }));
    const localRes = historyPayload(await s.registry.call('list_tasks', { view: 'inbox' })) as Record<string, any>;
    expect(localRes.ok).toBe(true);
    expect(s.listTasks).toHaveBeenCalledWith(expect.objectContaining({ sessionIds: ['allowed-1'] }));

    const remoteRes = historyPayload(await s.registry.call('list_tasks', { device: 'all' })) as Record<string, any>;
    expect(remoteRes.ok).toBe(false);
    expect(remoteRes.errorCode).toBe('HISTORY_SCOPE_DENIED');

    s.history.resolveCallerTaskOwner = vi.fn(async () => ({
      ok: true as const,
      botId: 'bot-a',
      isCindy: false,
      targetIsCindy: false,
    }));
    const crossBot = historyPayload(await s.registry.call('list_tasks', { teammate_id: 'bot-b' })) as Record<string, any>;
    expect(crossBot).toMatchObject({ ok: false, errorCode: 'HISTORY_SCOPE_DENIED' });
  });

  it('qualifies implicit origins for remote devices and sends resolved filters without scope', async () => {
    const s = setup();
    await s.registry.call('list_tasks', { scope: 'mine', device: 'all' });
    expect(s.listTasks).toHaveBeenLastCalledWith(expect.objectContaining({ originSessionId: 'caller-1' }));
    expect(s.remoteQuery).toHaveBeenLastCalledWith('studio', 'list_tasks', {
      device: 'local', view: 'all', limit: 30, origin_session_id: 'this-mac::caller-1',
    });

    await s.registry.call('list_tasks', { scope: 'mine', device: 'studio', teammate_id: 'local-teammate' });
    expect(s.remoteQuery).toHaveBeenLastCalledWith('studio', 'list_tasks', {
      device: 'local', view: 'all', limit: 30, teammate_id: 'local-teammate',
    });

    await s.registry.call('list_tasks', { scope: 'all', device: 'studio', origin_session_id: 'other::source' });
    expect(s.remoteQuery).toHaveBeenLastCalledWith('studio', 'list_tasks', {
      device: 'local', view: 'all', limit: 30, origin_session_id: 'other::source',
    });
  });

  it('resolves scope=mine for bot callers locally and across devices, validates args, and bounds payload bytes', async () => {
    const s = setup({ ...DEFAULT_CTX, sessionId: 'cindy-main' });
    s.history.resolveCallerTaskOwner = vi.fn(async () => ({
      ok: true as const,
      botId: 'bot-cindy',
      isCindy: true,
    }));

    const mineLocal = historyPayload(
      await s.registry.call('list_tasks', {
        scope: 'mine',
        view: 'archived',
        phase: 'waiting-permission',
        idle_at_least_minutes: 60,
        active_within_minutes: 1440,
      }),
    ) as Record<string, any>;
    expect(mineLocal).toMatchObject({ ok: true, scope: 'mine', teammate_id: 'bot-cindy' });
    expect(s.listTasks).toHaveBeenCalledWith(expect.objectContaining({
      teammateId: 'bot-cindy',
      includeCindyPeers: true,
      view: 'archived',
      phase: 'waiting-permission',
      idleAtLeastMinutes: 60,
      activeWithinMinutes: 1440,
    }));

    const mineRemote = historyPayload(
      await s.registry.call('list_tasks', { device: 'all', scope: 'mine', view: 'inbox' }),
    ) as Record<string, any>;
    expect(mineRemote.ok).toBe(true);
    expect(s.remoteQuery).toHaveBeenCalledWith(
      'studio',
      'list_tasks',
      expect.objectContaining({
        device: 'local',
        teammate_id: 'bot-cindy',
        include_cindy_peers: true,
      }),
    );

    expect(historyPayload(await s.registry.call('list_tasks', { scope: 'all', teammate_id: 'bot-1' }))).toMatchObject({
      ok: false,
      errorCode: 'INVALID_ARGS',
    });
    expect(historyPayload(await s.registry.call('list_tasks', { cursor: 'bad-cursor' }))).toMatchObject({
      ok: false,
      errorCode: 'INVALID_ARGS',
    });

    const plugin = setup({
      agentKind: 'claude-code',
      workingDir: '',
      hostCaller: { kind: 'plugin', pluginId: 'p1', dataOwnerId: 'o1', ownerGeneration: 1 },
    });
    expect(historyPayload(await plugin.registry.call('list_tasks', { scope: 'mine' }))).toMatchObject({
      ok: false,
      errorCode: 'UNSUPPORTED_CAPABILITY',
    });

    const largeItems = Array.from({ length: 240 }, (_, idx) => ({
      id: `task-${idx}`,
      title: 'T'.repeat(100),
      kind: 'task',
      section: 'inbox',
      phase: 'idle',
      attention: false,
      action: 'A'.repeat(100),
      preview: 'P'.repeat(120),
      sessionUrl: `cindy://session/task-${idx}?device=${'d'.repeat(64)}`,
    }));
    const bounded = boundTaskListItems(largeItems);
    expect(new TextEncoder().encode(JSON.stringify(bounded.items)).length).toBeLessThanOrEqual(LIST_TASKS_MAX_BYTES);
    expect(bounded.truncated).toBe(true);
    expect(bounded.items.length).toBeLessThan(largeItems.length);
    expect(bounded.items[0]?.preview).toBeUndefined();
    expect(bounded.items[0]?.action).toBeUndefined();
  });
});

describe('complete_sessions tool', () => {
  function setup(ctx: LiziMcpSessionContext = DEFAULT_CTX) {
    const registry = new XdtHelperToolRegistry();
    const completeSessions = vi.fn(async ({ sessionIds }: { sessionIds: string[] }): Promise<CompleteSessionsResult> => ({
      ok: true as const,
      changed: sessionIds.map((id, i) =>
        i === 0
          ? { sessionId: id, title: 'Pinned', workingDir: '/repo', mode: 'handled' as const, inboxHandledAt: '2026-12-11T03:10:00.000Z' }
          : { sessionId: id, title: 'Ordinary', workingDir: '/repo', mode: 'archived' as const },
      ),
    }));
    registerCompleteSessionsTool(registry, { getSessionContext: () => ctx, completeSessions });
    return { registry, completeSessions };
  }

  it('completes local batches returning handled and archived modes, normalizing local:: prefix', async () => {
    const s = setup();
    const res = parse(await s.registry.call('complete_sessions', { session_ids: ['local::s1', 's2', 's1'] }));
    expect(s.completeSessions).toHaveBeenCalledWith({
      deviceId: null,
      sessionIds: ['s1', 's2'],
      callerSessionId: 'caller-1',
    });
    expect(res).toMatchObject({
      ok: true,
      count: 2,
      changed: [
        { session_id: 's1', mode: 'handled', inbox_handled_at: '2026-12-11T03:10:00.000Z' },
        { session_id: 's2', mode: 'archived' },
      ],
    });
  });

  it('qualifies remote batches and rejects mixed devices or malformed IDs', async () => {
    const s = setup();
    const mixed = parse(await s.registry.call('complete_sessions', { session_ids: ['s1', 'studio::s2'] }));
    expect(mixed.errorCode).toBe('INVALID_ARGS');
    const nested = parse(await s.registry.call('complete_sessions', { session_ids: ['studio::a::b'] }));
    expect(nested.errorCode).toBe('INVALID_ARGS');

    const remote = parse(await s.registry.call('complete_sessions', { session_ids: ['studio::r1', 'studio::r2'] }));
    expect(s.completeSessions).toHaveBeenCalledWith({
      deviceId: 'studio',
      sessionIds: ['r1', 'r2'],
      callerSessionId: 'caller-1',
    });
    expect(remote.changed.map((c: any) => c.session_id)).toEqual(['studio::r1', 'studio::r2']);
  });

  it('keeps the batch receipt when the local database is not ready', async () => {
    const s = setup();
    s.completeSessions.mockResolvedValueOnce({
      ok: false, errorCode: 'HOST_NOT_READY', message: 'localDb not ready',
      changed: [], failedSessionId: 's1', remainingSessionIds: ['s2'],
    });
    const res = parse(await s.registry.call('complete_sessions', { session_ids: ['local::s1', 's2'] }));
    expect(res).toMatchObject({
      ok: false,
      errorCode: 'HOST_NOT_READY',
      data: {
        hint: expect.stringContaining('请稍等几秒后重试'),
        partial: false,
        changed: [],
        failed_session_id: 's1',
        remaining_session_ids: ['s2'],
      },
    });
  });

  it('reports partial failure and REMOTE_RESULT_UNKNOWN without dropping changed items', async () => {
    const s = setup();
    s.completeSessions.mockResolvedValueOnce({
      ok: false,
      errorCode: 'PRECONDITION_FAILED',
      message: 'Inbox activity changed before completion',
      changed: [{ sessionId: 'r1', title: 'Done', workingDir: null, mode: 'handled', inboxHandledAt: '2026-12-11T03:10:00.000Z' }],
      failedSessionId: 'r2',
      remainingSessionIds: ['r3'],
    });
    const res = parse(await s.registry.call('complete_sessions', { session_ids: ['studio::r1', 'studio::r2', 'studio::r3'] }));
    expect(res).toMatchObject({
      ok: false,
      errorCode: 'PRECONDITION_FAILED',
      data: {
        partial: true,
        changed: [{ session_id: 'studio::r1', mode: 'handled' }],
        failed_session_id: 'studio::r2',
        remaining_session_ids: ['studio::r3'],
      },
    });
  });
});

describe('open_session tool', () => {
  function setup(options: { ctx?: LiziMcpSessionContext; scope?: string[] | null } = {}) {
    const registry = new XdtHelperToolRegistry();
    const openSession = vi.fn(async ({ sessionId }: { sessionId: string }) => ({
      ok: true as const,
      sessionId,
      title: 'Target Task',
    }));
    const history: Pick<XdtHelperHistoryDeps, 'resolveSessionScope' | 'sessionUrl'> = {
      sessionUrl: (id) => `cindy://session/${id}`,
      ...(options.scope !== undefined
        ? { resolveSessionScope: vi.fn(async () => ({ ok: true as const, sessionIds: options.scope! })) }
        : {}),
    };
    registerOpenSessionTool(registry, {
      getSessionContext: () => options.ctx ?? DEFAULT_CTX,
      history,
      openSession,
    });
    return { registry, openSession };
  }

  it('opens local and remote sessions with sessionUrl', async () => {
    const s = setup({ scope: null });
    const local = parse(await s.registry.call('open_session', { session_id: 'local::t1' }));
    expect(s.openSession).toHaveBeenCalledWith({ sessionId: 't1', deviceId: null, callerSessionId: 'caller-1' });
    expect(local).toMatchObject({ ok: true, opened: true, session_id: 't1', title: 'Target Task', sessionUrl: 'cindy://session/t1' });

    const remote = parse(await s.registry.call('open_session', { session_id: 'studio::r1' }));
    expect(s.openSession).toHaveBeenCalledWith({ sessionId: 'r1', deviceId: 'studio', callerSessionId: 'caller-1' });
    expect(remote).toMatchObject({
      ok: true,
      opened: true,
      session_id: 'studio::r1',
      sessionUrl: 'cindy://session/studio::r1',
    });
  });

  it('enforces restricted caller scope on open_session', async () => {
    const s = setup({ scope: ['allowed-1'] });
    expect(parse(await s.registry.call('open_session', { session_id: 'other-1' })).errorCode).toBe('HISTORY_SCOPE_DENIED');
    expect(parse(await s.registry.call('open_session', { session_id: 'studio::allowed-1' })).errorCode).toBe('HISTORY_SCOPE_DENIED');
    expect(parse(await s.registry.call('open_session', { session_id: 'allowed-1' })).ok).toBe(true);
    expect(s.openSession).toHaveBeenCalledTimes(1);
  });
});

describe('catalog & server registration for inbox tools', () => {
  it('discovers inbox tools via list_tools search and omits open_session on headless hosts', async () => {
    const history: XdtHelperHistoryDeps = {
      listWorkdirs: vi.fn(),
      listSessions: vi.fn(),
      listTasks: vi.fn(),
      getMessages: vi.fn(),
      searchChatHistory: vi.fn(),
    };
    const connectServer = async (deps: Parameters<typeof createXdtHelperMcpServer>[0]) => {
      const server = createXdtHelperMcpServer(deps, DEFAULT_CTX);
      const [ct, st] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'task-inbox-test', version: '1' });
      await Promise.all([server.connect(st), client.connect(ct)]);
      return {
        client,
        close: async () => {
          await client.close();
          await server.close();
        },
      };
    };

    const withWindow = await connectServer({
      history,
      completeSessions: vi.fn(),
      openSession: vi.fn(),
    });
    try {
      const byQuery = async (query: string) =>
        parse((await withWindow.client.callTool({ name: 'list_tools', arguments: { query } })) as any);
      expect((await byQuery('待处理')).items.some((c: { key: string }) => c.key === 'tasks.inbox')).toBe(true);
      expect((await byQuery('收件箱')).items.some((c: { key: string }) => c.key === 'tasks.inbox')).toBe(true);
      expect((await byQuery('打开任务')).items.some((c: { key: string }) => c.key === 'tasks.inbox')).toBe(true);

      const inboxDetail = parse(
        (await withWindow.client.callTool({ name: 'list_tools', arguments: { key: 'tasks.inbox' } })) as any,
      );
      expect(inboxDetail.control.operations.map((op: { name: string }) => op.name)).toEqual([
        'list_tasks',
        'complete_sessions',
        'open_session',
      ]);
      expect(inboxDetail.control.missingOperations).toEqual([]);
    } finally {
      await withWindow.close();
    }

    const headless = await connectServer({ history });
    try {
      const headlessInbox = parse(
        (await headless.client.callTool({ name: 'list_tools', arguments: { key: 'tasks.inbox' } })) as any,
      );
      expect(headlessInbox.control.operations.map((op: { name: string }) => op.name)).toEqual(['list_tasks']);
      expect(headlessInbox.control.missingOperations).toEqual(['complete_sessions', 'open_session']);
    } finally {
      await headless.close();
    }
  });
});
