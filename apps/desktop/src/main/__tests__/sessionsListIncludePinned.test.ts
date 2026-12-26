import { beforeEach, describe, expect, it, vi } from 'vitest';

import { resetSessionListSingleFlightForTests } from '../localDb/ipc/sessionListSingleFlight.js';

const h = vi.hoisted(() => {
  const queryResults: unknown[][] = [];
  const queryHold = {
    pending: null as Promise<void> | null,
    remaining: 0,
  };
  const flags = { applyProjection: false };

  const projectRow = (projection: Record<string, unknown>, row: unknown) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(projection)) {
      if (key in row) out[key] = (row as Record<string, unknown>)[key];
    }
    return out;
  };

  const makeSelectChain = (projection?: Record<string, unknown>) => {
    const chain: Record<string, unknown> = {};
    const self = () => chain;
    chain.from = self;
    chain.leftJoin = self;
    chain.innerJoin = self;
    chain.where = self;
    chain.groupBy = self;
    chain.orderBy = self;
    chain.limit = self;
    chain.then = (
      resolve: (value: unknown[]) => void,
      reject: (reason?: unknown) => void,
    ) => {
      let rows = queryResults.shift() ?? [];
      if (flags.applyProjection && projection && typeof projection === 'object' && !Array.isArray(projection)) {
        rows = rows.map((row) => projectRow(projection, row));
      }
      const finish = () => Promise.resolve(rows).then(resolve, reject);
      if (queryHold.remaining > 0 && queryHold.pending) {
        queryHold.remaining -= 1;
        return queryHold.pending.then(finish);
      }
      return finish();
    };
    return chain;
  };

  const withFn = vi.fn(() => ({ select: () => makeSelectChain() }));

  return {
    ipcHandle: vi.fn(),
    assertTrustedAppRendererEvent: vi.fn(),
    logDebug: vi.fn(),
    logInfo: vi.fn(),
    queryResults,
    queryHold,
    flags,
    listQuery: withFn,
    fakeDb: {
      select: vi.fn((projection?: unknown) => makeSelectChain(
        projection && typeof projection === 'object' ? projection as Record<string, unknown> : undefined,
      )),
      $with: () => ({ as: () => ({ id: {} }) }),
      with: withFn,
    },
  };
});

vi.mock('electron', () => ({
  app: { once: vi.fn() },
  ipcMain: { handle: h.ipcHandle },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../logger', () => ({
  createLogger: () => ({ debug: h.logDebug, info: h.logInfo, warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../localDb/client/current', () => ({
  getDbClient: () => ({ drizzle: h.fakeDb }),
  getCurrentDbClientUserId: () => 'test-user',
}));
vi.mock('../localDb/dialogueWorkspace', () => ({ ensureDialogueWorkspaceDir: vi.fn() }));
vi.mock('../git-context/prRefsStore', () => ({ recomputePrRefsForSession: vi.fn() }));
vi.mock('../localDb/ipc/recentWorkdirs', () => ({ upsertRecentWorkdir: vi.fn() }));
vi.mock('../device-link/broadcast-tap', () => ({
  getSafeDataOwnerPushStamp: vi.fn(() => undefined),
  tapWindowBroadcast: vi.fn(),
}));
vi.mock('../agent-island/service.js', () => ({
  getAgentIslandService: () => ({ handleSessionMetadataPatch: vi.fn() }),
}));
vi.mock('../imageCacheStore.desktop', () => ({ removeSession: vi.fn() }));
vi.mock('../messagePersistBroadcaster.desktop', () => ({ noteSessionClearBoundary: vi.fn() }));
vi.mock('../sessionTaskSummary.js', () => ({ backfillPinnedSessionSummaries: vi.fn() }));
vi.mock('../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: h.assertTrustedAppRendererEvent,
}));

import { registerSessionIpc } from '../localDb/ipc/sessions.js';

beforeEach(() => {
  vi.clearAllMocks();
  h.queryResults.length = 0;
  h.queryHold.pending = null;
  h.queryHold.remaining = 0;
  h.flags.applyProjection = false;
  resetSessionListSingleFlightForTests();
});

function sessionRow(id: string, patch: Record<string, unknown> = {}) {
  return {
    id,
    title: id,
    workingDir: '/repo',
    workspaceKind: 'project',
    model: 'sonnet',
    effort: null,
    permissionMode: null,
    providerId: null,
    status: 'active',
    sdkSessionId: null,
    totalTokenUsage: 0,
    totalCostUsd: 0,
    contextTokens: 0,
    contextWindow: 0,
    contextWindowRuntime: null as number | null,
    fastMode: 0,
    clearedAt: null,
    pinnedAt: null,
    userSendAt: null,
    agentKind: 'cc',
    source: 'desktop',
    orcaRole: null,
    parentSessionId: null,
    forkedAtMessageId: null,
    worktreePath: null,
    usedProjectContext: 0,
    extraDirs: null,
    remoteHostId: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    summary: null,
    ...patch,
  };
}

function listRow(id: string, patch: Record<string, unknown> = {}) {
  return {
    session: sessionRow(id, patch),
    messageCount: 0,
    latestMessageExtract: null,
    latestMessageRole: null,
  };
}

function sessionsListHandler(readLogScope?: () => string | null) {
  registerSessionIpc(readLogScope);
  const call = h.ipcHandle.mock.calls.find(([channel]) => channel === 'local-db:sessions:list');
  if (!call) throw new Error('local-db:sessions:list handler not registered');
  return call[1] as (
    event: unknown,
    limit?: unknown,
    status?: unknown,
    options?: unknown,
  ) => Promise<Array<{ id: string }>>;
}

function resolveReferencesHandler() {
  registerSessionIpc();
  const call = h.ipcHandle.mock.calls.find(
    ([channel]) => channel === 'local-db:sessions:resolve-references',
  );
  if (!call) throw new Error('local-db:sessions:resolve-references handler not registered');
  return call[1] as (
    event: unknown,
    sessionIds: unknown,
  ) => Promise<Array<{ sessionId: string; state: string; status?: string }>>;
}

describe('local-db:sessions:list includePinned', () => {
  it('preserves applied usage-history windows when stripping agent identity from the response', async () => {
    const resolveContextWindow = vi.fn((row: { agentKind?: string | null }) =>
      row.agentKind === 'codex' ? 272_000 : null,
    );
    registerSessionIpc(undefined, { resolveContextWindow });
    const handler = h.ipcHandle.mock.calls.find(([name]) => name === 'local-db:sessions:list')![1];
    h.queryResults.push([
      sessionRow('codex', { agentKind: 'codex', contextWindow: 1_050_000, contextWindowRuntime: 1_050_000, contextTokens: 140_500 }),
      sessionRow('pi', { agentKind: 'pi', contextWindow: 872_000, contextTokens: 140_500 }),
    ]);
    const result = await handler({}, 20, 'all', { usageHistory: true });
    expect(result[0]).toMatchObject({ contextWindow: 1_050_000, contextTokens: 140_500 });
    expect(result[1]).toMatchObject({ contextWindow: 872_000, contextTokens: 140_500 });
    expect(result[0]).not.toHaveProperty('agentKind');
    expect(result[1]).not.toHaveProperty('agentKind');
  });

  it.each(['local-db:sessions:get', 'local-db:sessions:list'])(
    '%s corrects legacy history but preserves proven runtime windows without writing it',
    async (channel) => {
      const resolveContextWindow = vi.fn(() => 272_000);
      registerSessionIpc(undefined, { resolveContextWindow });
      const handler = h.ipcHandle.mock.calls.find(([name]) => name === channel)![1];
      const saved = listRow('old-astra', {
        agentKind: 'codex', model: 'gpt-6-astra', providerId: 'openai',
        contextTokens: 140_500, contextWindow: 1_050_000,
      });
      h.queryResults.push([saved]);
      const result = channel.endsWith(':get')
        ? await handler({}, 'old-astra')
        : (await handler({}, 20, 'active'))[0];
      expect(result).toMatchObject({ contextTokens: 140_500, contextWindow: 272_000 });
      expect(resolveContextWindow).toHaveBeenCalledWith(expect.objectContaining({
        agentKind: 'codex', model: 'gpt-6-astra', providerId: 'openai',
      }));
      expect(saved.session.contextWindow).toBe(1_050_000);
      expect(result).not.toHaveProperty('contextWindowRuntime');
      saved.session.contextWindow = 1_000;
      saved.session.contextWindowRuntime = 1_000;
      h.queryResults.push([saved]);
      const runtime = channel.endsWith(':get')
        ? await handler({}, 'old-astra')
        : (await handler({}, 20, 'active'))[0];
      expect(runtime).toMatchObject({ contextTokens: 140_500, contextWindow: 1_000 });
      expect(runtime).not.toHaveProperty('contextWindowRuntime');
    },
  );

  it('returns recent active rows plus missing active pinned rows without duplicates', async () => {
    const handler = sessionsListHandler();
    h.queryResults.push(
      [listRow('recent'), listRow('pinned-in-window', { pinnedAt: 1 })],
      [listRow('pinned-in-window', { pinnedAt: 1 }), listRow('old-pinned', { pinnedAt: 2 })],
    );

    const result = await handler({}, 2, 'active', { includePinned: true });

    expect(result.map((s) => s.id)).toEqual(['recent', 'pinned-in-window', 'old-pinned']);
    expect(h.listQuery).toHaveBeenCalledTimes(2);
    expect(h.queryResults).toHaveLength(0);
  });

  it('keeps the normal list path to one query when includePinned is not requested', async () => {
    const handler = sessionsListHandler();
    h.queryResults.push([listRow('recent')], [listRow('old-pinned', { pinnedAt: 2 })]);

    const result = await handler({}, 2, 'active');

    expect(result.map((s) => s.id)).toEqual(['recent']);
    expect(h.listQuery).toHaveBeenCalledTimes(1);
    expect(h.queryResults).toHaveLength(1);
  });

  it('returns the full sessions set for the usage-history query without message projections', async () => {
    const handler = sessionsListHandler();
    h.queryResults.push([
      sessionRow('recent', { totalTokenUsage: 20 }),
      sessionRow('old', { totalTokenUsage: 200 }),
    ]);

    const result = await handler({}, 20, 'all', { usageHistory: true });

    expect(result.map((s) => s.id)).toEqual(['recent', 'old']);
    expect(result[0]).toEqual({
      id: 'recent',
      title: 'recent',
      model: 'sonnet',
      providerId: null,
      totalTokenUsage: 20,
      contextTokens: 0,
      contextWindow: 0,
      userSendAt: null,
      updatedAt: new Date(1_700_000_000_000).toISOString(),
    });
    expect(result[0]).not.toHaveProperty('workingDir');
    const selectCalls = h.fakeDb.select.mock.calls as unknown as Array<unknown[]>;
    const projection = selectCalls[0]?.[0] as Record<string, unknown> | undefined;
    expect(Object.keys(projection ?? {})).toEqual([
      'id',
      'title',
      'model',
      'providerId',
      'totalTokenUsage',
      'contextTokens',
      'contextWindow',
      'contextWindowRuntime',
      'agentKind',
      'agentDeviceId',
      'remoteHostId',
      'userSendAt',
      'updatedAt',
    ]);
    expect(h.fakeDb.select).toHaveBeenCalledTimes(1);
    expect(h.listQuery).not.toHaveBeenCalled();
    expect(h.queryResults).toHaveLength(0);
    expect(h.assertTrustedAppRendererEvent).toHaveBeenCalledWith({});
  });

  it('does not fill usage-history windows of other-computer routes from the local catalog', async () => {
    h.flags.applyProjection = true;
    const resolveContextWindow = vi.fn(() => 272_000);
    registerSessionIpc(undefined, { resolveContextWindow });
    const handler = h.ipcHandle.mock.calls.find(([name]) => name === 'local-db:sessions:list')![1] as (
      event: unknown,
      limit?: unknown,
      status?: unknown,
      options?: unknown,
    ) => Promise<Array<{ id: string; contextWindow: number }>>;
    h.queryResults.push([
      sessionRow('remote', { agentDeviceId: 'device-b', contextWindow: 0 }),
      sessionRow('shared', { agentDeviceId: 'share:team', contextWindow: 0 }),
      sessionRow('ssh', { remoteHostId: 'ssh-host', contextWindow: 0 }),
    ]);

    const result = await handler({}, 20, 'all', { usageHistory: true });

    expect(result.map((row) => row.contextWindow)).toEqual([0, 0, 272_000]);
    expect(resolveContextWindow).toHaveBeenCalledTimes(1);
    expect(resolveContextWindow).toHaveBeenCalledWith(expect.objectContaining({ remoteHostId: 'ssh-host' }));
  });

  it('rejects an untrusted renderer before running the unbounded usage-history query', async () => {
    const handler = sessionsListHandler();
    h.assertTrustedAppRendererEvent.mockImplementationOnce(() => {
      throw new Error('[PERMISSION_DENIED]');
    });

    await expect(handler({}, 20, 'all', { usageHistory: true })).rejects.toThrow(
      '[PERMISSION_DENIED]',
    );
    expect(h.fakeDb.select).not.toHaveBeenCalled();
  });

  it('also includes pinned rows for the all-status bucket used by mobile detail filters', async () => {
    const handler = sessionsListHandler();
    h.queryResults.push(
      [listRow('recent-active')],
      [listRow('old-active-pinned', { pinnedAt: 1 }), listRow('old-archived-pinned', {
        pinnedAt: 2,
        status: 'archived',
      })],
    );

    const result = await handler({}, 1, 'all', { includePinned: true });

    expect(result.map((s) => s.id)).toEqual([
      'recent-active',
      'old-active-pinned',
      'old-archived-pinned',
    ]);
    expect(h.listQuery).toHaveBeenCalledTimes(2);
    expect(h.queryResults).toHaveLength(0);
  });

  it('logs the first list at info level for each DbClient owner', async () => {
    let owner = 'session-list-log-owner-a';
    const handler = sessionsListHandler(() => owner);
    const now = vi.spyOn(performance, 'now').mockReturnValue(100);
    h.queryResults.push(
      [listRow('owner-a-first')],
      [listRow('owner-a-again')],
      [listRow('owner-b-first')],
    );

    try {
      await handler({}, 20, 'active');
      await handler({}, 20, 'active');
      owner = 'session-list-log-owner-b';
      await handler({}, 20, 'active');
    } finally {
      now.mockRestore();
    }

    expect(h.logInfo).toHaveBeenCalledTimes(2);
    expect(h.logDebug).toHaveBeenCalledTimes(1);
  });

  it('reports separate queryElapsedMs and mapElapsedMs in localDb.sessions.list.done telemetry', async () => {
    let clockMs = 1_000;
    const now = vi.spyOn(performance, 'now').mockImplementation(() => clockMs);
    let release!: () => void;
    h.queryHold.pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.queryHold.remaining = 1;
    h.queryResults.push([listRow('slow-map-row', { agentKind: 'cc', model: 'sonnet' })]);
    registerSessionIpc(() => 'session-list-timing-owner', {
      resolveContextWindow: () => {
        clockMs += 70;
        return null;
      },
    });
    const handler = h.ipcHandle.mock.calls.find(([channel]) => channel === 'local-db:sessions:list')![1] as (
      event: unknown,
      limit?: unknown,
      status?: unknown,
    ) => Promise<unknown[]>;

    try {
      const pending = handler({}, 20, 'active');
      await vi.waitFor(() => expect(h.listQuery).toHaveBeenCalledTimes(1));
      clockMs += 30;
      release();
      await pending;
    } finally {
      now.mockRestore();
    }

    const raw = h.logInfo.mock.calls[0]?.[0] as string;
    const payload = JSON.parse(raw) as {
      event: string;
      queryElapsedMs: number;
      mapElapsedMs: number;
      elapsedMs: number;
    };
    expect(payload).toMatchObject({
      event: 'localDb.sessions.list.done',
      queryElapsedMs: 30,
      mapElapsedMs: 70,
      elapsedMs: 100,
    });
  });

  it('does not let a fresh list join an in-flight matching query', async () => {
    const handler = sessionsListHandler();
    let release!: () => void;
    h.queryHold.pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.queryHold.remaining = 1;
    h.queryResults.push([listRow('stale')], [listRow('fresh')]);

    const stale = handler({}, 20, 'active');
    await vi.waitFor(() => expect(h.listQuery).toHaveBeenCalledTimes(1));

    const joined = handler({}, 20, 'active');
    const fresh = handler({}, 20, 'active', { fresh: true });
    await vi.waitFor(() => expect(h.listQuery).toHaveBeenCalledTimes(2));

    release();
    await expect(Promise.all([stale, joined])).resolves.toEqual([
      [expect.objectContaining({ id: 'stale' })],
      [expect.objectContaining({ id: 'stale' })],
    ]);
    await expect(fresh).resolves.toEqual([expect.objectContaining({ id: 'fresh' })]);
    expect(h.listQuery).toHaveBeenCalledTimes(2);
    expect(h.queryResults).toHaveLength(0);
  });
});

describe('local-db:sessions:resolve-references', () => {
  it('classifies live, archived, deleted, and missing ids in caller order', async () => {
    const handler = resolveReferencesHandler();
    h.queryResults.push([
      { id: 'active', status: 'active', title: 'Active', agentKind: 'cc' },
      { id: 'archived', status: 'archived', title: 'Archived', agentKind: 'codex' },
      { id: 'deleted', status: 'deleted', title: 'Deleted', agentKind: 'cc' },
    ]);

    const result = await handler({}, ['active', 'missing', 'deleted', 'archived', 'active']);

    expect(result).toEqual([
      expect.objectContaining({ sessionId: 'active', state: 'available', status: 'active' }),
      { sessionId: 'missing', state: 'missing' },
      expect.objectContaining({ sessionId: 'deleted', state: 'deleted', status: 'deleted' }),
      expect.objectContaining({ sessionId: 'archived', state: 'available', status: 'archived' }),
    ]);
    expect(h.fakeDb.select).toHaveBeenCalledTimes(1);
  });

  it('rejects unbounded or malformed input before querying SQLite', async () => {
    const handler = resolveReferencesHandler();

    await expect(handler({}, 'session')).rejects.toThrow('[INVALID_PARAMS]');
    await expect(handler({}, Array.from({ length: 201 }, (_, i) => `s-${i}`))).rejects.toThrow(
      '[INVALID_PARAMS]',
    );
    expect(h.fakeDb.select).not.toHaveBeenCalled();
  });
});
