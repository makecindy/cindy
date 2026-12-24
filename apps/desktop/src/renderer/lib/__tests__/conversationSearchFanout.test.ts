import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Session } from '@/lib/ccAgent.types';
import {
  conversationSearchResultKey,
  emptyConversationSearchResponse,
  filterResultsByRequestFilters,
  filterResultsByWorkingDirs,
  remoteIndexedSearchIgnoredWorkingDirs,
  mergeConversationSearchFanout,
  remoteResultsFromFanoutPages,
  requestForOrigin,
  resolveConversationSearchOrigins,
  searchCachedSessionsByTitle,
  searchDevicesFromSwitcher,
  shouldReleaseConversationSearchLock,
  stampRemoteSearchResponse,
} from '@/lib/conversationSearchFanout';
import { searchConversations, searchConversationsAcrossOrigins } from '@/lib/conversationSearchService';
import type {
  ConversationSearchRequest,
  ConversationSearchResponse,
  ConversationSearchResultItem,
} from '../../../shared/conversationSearch';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { MACHINE_ALL, MACHINE_LOCAL } from '@/features/device-link/selectedMachineStore';

function session(partial: Partial<Session> & Pick<Session, 'id' | 'title'>): Session {
  return {
    workingDir: '/repo',
    workspaceKind: 'project',
    model: 'x',
    effort: 'medium',
    permissionMode: 'default',
    sdkSessionId: null,
    totalTokenUsage: 0,
    totalCostUsd: 0,
    contextTokens: 0,
    contextWindow: 0,
    fastMode: false,
    clearedAt: null,
    pinnedAt: null,
    userSendAt: '2026-08-19T00:00:00.000Z',
    status: 'active',
    agentKind: 'cc',
    extraDirs: [],
    createdAt: '2026-08-19T00:00:00.000Z',
    updatedAt: '2026-08-19T00:00:00.000Z',
    userId: 'u',
    ...partial,
  } as Session;
}

it('matches quoted phrases and conjunctions in cached titles', () => {
  const sessions = [session({ id: 'exact', title: 'login error cache' }), session({ id: 'gap', title: 'login other error' })];
  for (const query of ['"login error"', 'login + cache']) {
    const page = searchCachedSessionsByTitle(sessions, { query });
    expect(page.results.map((item) => item.session.id)).toEqual(['exact']);
    expect(page.poolCapped).toBe(true);
  }
});

function result(
  id: string,
  rankScore: number,
  extras: Partial<ConversationSearchResultItem['session']> = {},
): ConversationSearchResultItem {
  return {
    session: {
      id,
      title: id,
      workingDir: '/repo',
      workspaceKind: 'project',
      agentKind: 'cc',
      status: 'active',
      userSendAt: '2026-08-19T00:00:00.000Z',
      updatedAt: '2026-08-19T00:00:00.000Z',
      createdAt: '2026-08-19T00:00:00.000Z',
      _count: { messages: 1 },
      ...extras,
    },
    matchKind: 'title',
    titleMatchIndices: [0],
    titleScore: 1,
    contentHit: null,
    contentHits: [],
    rankScore,
  };
}

function response(results: ConversationSearchResultItem[]): ConversationSearchResponse {
  return {
    query: 'needle',
    results,
    vectorUsed: false,
    vectorSkipReason: null,
    poolCapped: false,
  };
}

const devices = [
  { deviceId: 'dev-a', deviceName: 'Studio', connected: true },
  { deviceId: 'dev-b', deviceName: 'Laptop', connected: false },
];

it.each(['indexed', 'offline', 'legacy'] as const)('finds archived Worker history through %s remote search', async (mode) => {
  const cached = [
    session({ id: 'archived-worker', title: 'needle', status: 'archived', orcaRole: 'worker' }),
    session({ id: 'live-worker', title: 'needle', status: 'active', orcaRole: 'worker' }),
    session({ id: 'ordinary', title: 'needle', status: 'archived' }),
  ];
  const archivedHit = {
    ...result('archived-worker', 10, { title: 'needle', status: 'archived', orcaRole: 'worker' }),
    matchKind: 'content' as const,
  };
  const invokeRemote = vi.fn(async (_device: string, channel: string) => {
    if (channel === 'local-db:conversations:search') {
      if (mode === 'legacy') throw new Error('CHANNEL_NOT_ALLOWED');
      return response([archivedHit, result('live-worker', 9, { orcaRole: 'worker' }), result('ordinary', 8, { status: 'archived' })]);
    }
    return cached;
  });
  const page = await searchConversationsAcrossOrigins({ query: 'needle', filters: { status: 'all' } }, {
    origins: [{ kind: 'remote', deviceId: 'dev-a', deviceName: 'Studio', connected: mode !== 'offline', sessionIds: null }],
    searchLocal: vi.fn(), invokeRemote, listCachedRemoteSessions: () => cached,
  });
  expect(page.results.map(item => item.session.id).sort()).toEqual(['archived-worker', 'ordinary']);
  const worker = page.results.find(item => item.session.id === 'archived-worker');
  expect(worker?.session.deviceLinkDeviceId).toBe('dev-a');
  expect(worker?.matchKind).toBe(mode === 'indexed' ? 'content' : 'title');
  if (mode === 'offline') expect(invokeRemote).not.toHaveBeenCalled();
  if (mode === 'legacy') expect(invokeRemote).toHaveBeenCalledWith('dev-a', 'local-db:sessions:list', expect.any(Array));
});

it.each(['offline', 'legacy'] as const)('preserves original title offsets in %s search', async mode => {
  const sessions = [
    session({ id: 'release', title: '📌 发布 🚀' }),
    session({ id: 'unrelated', title: '🙂 周报 🪀' }),
    session({ id: 'city', title: 'İstanbul' }),
  ];
  const invokeRemote = vi.fn(async (_device: string, channel: string) => {
    if (channel === 'local-db:conversations:search') throw new Error('CHANNEL_NOT_ALLOWED');
    return sessions;
  });
  for (const [query, id, indices] of [['🚀', 'release', [6, 7]], ['bul', 'city', [5, 6, 7]]] as const) {
    const page = await searchConversationsAcrossOrigins({ query }, {
      origins: [{ kind: 'remote', deviceId: 'dev-a', deviceName: 'Studio', connected: mode === 'legacy', sessionIds: null }],
      searchLocal: vi.fn(), invokeRemote, listCachedRemoteSessions: () => mode === 'offline' ? sessions : [],
    });
    expect(page.results.map(item => [item.session.id, item.titleMatchIndices])).toEqual([[id, indices]]);
  }
  expect(invokeRemote).toHaveBeenCalledTimes(mode === 'offline' ? 0 : 4);
});

it('applies pinned project membership before limiting offline mirror results', async () => {
  const cached = [
    session({ id: 'dialogue', title: 'needle', workspaceKind: 'dialogue' }),
    session({ id: 'project', title: 'needle', workspaceKind: 'project' }),
  ];
  const invokeRemote = vi.fn();
  const page = await searchConversationsAcrossOrigins({ query: 'needle', limit: 1 }, {
    origins: [{ kind: 'remote', deviceId: 'dev-b', deviceName: 'Laptop', connected: false,
      sessionIds: null, workingDirs: ['/repo'], projectTasksOnly: true }],
    searchLocal: vi.fn(), invokeRemote, listCachedRemoteSessions: () => cached,
  });
  expect(page.results.map(item => item.session.id)).toEqual(['project']);
  expect(invokeRemote).not.toHaveBeenCalled();
});

it('reports a bounded online pin page as incomplete after project membership filtering', async () => {
  const dialogues = Array.from({ length: 50 }, (_, index) =>
    result(`dialogue-${index}`, 100 - index, { workspaceKind: 'dialogue' }),
  );
  const invokeRemote = vi.fn().mockResolvedValue(response(dialogues));
  const page = await searchConversationsAcrossOrigins({ query: 'needle', limit: 24 }, {
    origins: [{ kind: 'remote', deviceId: 'dev-a', deviceName: 'Studio', connected: true,
      sessionIds: null, workingDirs: ['/repo'], projectTasksOnly: true }],
    searchLocal: vi.fn(), invokeRemote, listCachedRemoteSessions: () => [],
  });
  expect(page.results).toEqual([]);
  expect(page.poolCapped).toBe(true);
  expect(invokeRemote).toHaveBeenCalledTimes(1);
  expect(invokeRemote).toHaveBeenCalledWith('dev-a', 'local-db:conversations:search', [
    expect.objectContaining({ filters: expect.objectContaining({ workingDirs: ['/repo'], projectTasksOnly: true }) }),
  ]);
});

describe('resolveConversationSearchOrigins', () => {
  it('searches local plus every known device when the machine filter is all', () => {
    expect(
      resolveConversationSearchOrigins({
        machineSelection: MACHINE_ALL,
        sessionIds: null,
        devices,
        getSessionDeviceId: () => undefined,
      }),
    ).toEqual([
      { kind: 'local', sessionIds: null },
      {
        kind: 'remote',
        deviceId: 'dev-a',
        deviceName: 'Studio',
        connected: true,
        sessionIds: null,
      },
      {
        kind: 'remote',
        deviceId: 'dev-b',
        deviceName: 'Laptop',
        connected: false,
        sessionIds: null,
      },
    ]);
  });

  it('keeps a single-machine filter on that device only', () => {
    expect(
      resolveConversationSearchOrigins({
        machineSelection: ['dev-a'],
        sessionIds: null,
        devices,
        getSessionDeviceId: () => undefined,
      }),
    ).toEqual([
      {
        kind: 'remote',
        deviceId: 'dev-a',
        deviceName: 'Studio',
        connected: true,
        sessionIds: null,
      },
    ]);
  });

  it('partitions an explicit project session set by origin', () => {
    expect(
      resolveConversationSearchOrigins({
        machineSelection: [MACHINE_LOCAL],
        sessionIds: ['local-1', 'remote-1', 'remote-2'],
        devices,
        getSessionDeviceId: (id) => (id.startsWith('remote') ? 'dev-a' : undefined),
      }),
    ).toEqual([
      { kind: 'local', sessionIds: ['local-1'] },
      {
        kind: 'remote',
        deviceId: 'dev-a',
        deviceName: 'Studio',
        connected: true,
        sessionIds: ['remote-1', 'remote-2'],
      },
    ]);
  });

  it('returns no origins for an empty explicit session set', () => {
    expect(
      resolveConversationSearchOrigins({
        machineSelection: MACHINE_ALL,
        sessionIds: [],
        devices,
        getSessionDeviceId: () => undefined,
      }),
    ).toEqual([]);
  });

  it('scopes a remote project by workingDir instead of mirrored session ids', () => {
    expect(
      resolveConversationSearchOrigins({
        machineSelection: [MACHINE_LOCAL],
        sessionIds: ['mirrored-only'],
        projectTargets: [{ deviceId: 'dev-a', workingDir: '/repo-remote' }],
        devices,
        getSessionDeviceId: () => 'dev-a',
      }),
    ).toEqual([
      {
        kind: 'remote',
        deviceId: 'dev-a',
        deviceName: 'Studio',
        connected: true,
        sessionIds: null,
        workingDirs: ['/repo-remote'],
      },
    ]);
  });

  it('keeps local/SSH session ids when mixed with a device-link project target', () => {
    expect(
      resolveConversationSearchOrigins({
        machineSelection: MACHINE_ALL,
        sessionIds: ['ssh-hit'],
        projectTargets: [{ deviceId: 'dev-a', workingDir: '/workspace/repo' }],
        devices,
        getSessionDeviceId: () => undefined,
      }),
    ).toEqual([
      {
        kind: 'remote',
        deviceId: 'dev-a',
        deviceName: 'Studio',
        connected: true,
        sessionIds: null,
        workingDirs: ['/workspace/repo'],
      },
      { kind: 'local', sessionIds: ['ssh-hit'] },
    ]);
  });

  it('does not fall back to local when only a connecting device is selected', () => {
    const connecting = searchDevicesFromSwitcher([
      { deviceId: 'dev-connecting', name: 'New Box', status: 'connecting' },
    ]);
    expect(
      resolveConversationSearchOrigins({
        machineSelection: ['dev-connecting'],
        sessionIds: null,
        devices: connecting,
        getSessionDeviceId: () => undefined,
      }),
    ).toEqual([
      {
        kind: 'remote',
        deviceId: 'dev-connecting',
        deviceName: 'New Box',
        connected: true,
        sessionIds: null,
      },
    ]);
  });
});

describe('shouldReleaseConversationSearchLock', () => {
  it('releases a lock when the project leaves the current machine scope', () => {
    expect(
      shouldReleaseConversationSearchLock({
        lockedProjectKey: 'device:dev-a:/repo',
        visibleProjects: [{ projectKey: 'local:/other' }],
        localPlatform: 'darwin',
      }),
    ).toBe(true);
  });

  it('keeps a lock while the project catalogue has not loaded', () => {
    expect(
      shouldReleaseConversationSearchLock({
        lockedProjectKey: 'device:dev-a:/repo',
        visibleProjects: [],
        localPlatform: 'darwin',
        machineSelection: ['dev-a'],
      }),
    ).toBe(false);
  });

  it('releases a lock when switching to a settled empty machine that does not own it', () => {
    expect(
      shouldReleaseConversationSearchLock({
        lockedProjectKey: 'device:dev-a:/repo',
        visibleProjects: [],
        localPlatform: 'darwin',
        machineSelection: ['dev-b'],
      }),
    ).toBe(true);
  });

  it('keeps a lock while the project is still visible', () => {
    expect(
      shouldReleaseConversationSearchLock({
        lockedProjectKey: 'device:dev-a:/repo',
        visibleProjects: [{ projectKey: 'device:dev-a:/repo' }],
        localPlatform: 'darwin',
      }),
    ).toBe(false);
  });
});

describe('merge and stamp', () => {
  it('excludes hidden Make tasks from indexed and reused remote results before limiting', () => {
    const page = response([
      result('make', 100, { source: 'cindy-make', deviceLinkDeviceId: 'dev-a' }),
      result('merge', 99, { source: 'cindy-make-merge', deviceLinkDeviceId: 'dev-a' }),
      result('ordinary', 1, { source: 'desktop', deviceLinkDeviceId: 'dev-a' }),
    ]);
    expect(mergeConversationSearchFanout([page], 1).results.map(item => item.session.id)).toEqual(['ordinary']);
    expect(remoteResultsFromFanoutPages([page]).map(item => item.session.id)).toEqual(['ordinary']);
    expect(filterResultsByRequestFilters(page, {}).results.map(item => item.session.id)).toEqual(['ordinary']);
  });
  it('keeps same-id hits from different devices and stamps origin', () => {
    const remote = stampRemoteSearchResponse(response([result('same', 10)]), {
      deviceId: 'dev-a',
      deviceName: 'Studio',
    });
    const merged = mergeConversationSearchFanout([response([result('same', 3)]), remote], 24);
    expect(merged.results.map((item) => conversationSearchResultKey(item)).sort()).toEqual([
      'dev-a:same',
      'local:same',
    ]);
    expect(
      merged.results.find((item) => item.session.deviceLinkDeviceId === 'dev-a')?.session
        .deviceLinkDeviceName,
    ).toBe('Studio');
  });
});

describe('searchCachedSessionsByTitle', () => {
  it('summarizes only the requested page after ranking and before applying the display order', () => {
    const projected: string[] = [];
    const rows = Array.from({ length: 60 }, (_, i) => {
      const row = session({
        id: String(i),
        title: i === 59 ? 'unrelated needle' : 'needle',
        updatedAt: new Date(Date.UTC(2026, 8, i + 1)).toISOString(),
      });
      Object.defineProperty(row, 'tags', { get: () => { projected.push(row.id); return []; } });
      return row;
    });
    const page = searchCachedSessionsByTitle(rows, { query: 'needle', limit: 2, sortBy: 'activityAsc' });
    expect(page.results.map(item => item.session.id)).toEqual(['57', '58']);
    expect(page.results[0]?.rankScore).toBeLessThan(page.results[1]!.rankScore);
    expect(projected.sort()).toEqual(['57', '58']);
  });

  it('reuses activity dates within a search but refreshes them when the same rows change', () => {
    const rows = Array.from({ length: 60 }, (_, i) => session({
      id: String(i),
      title: 'needle',
      updatedAt: new Date(Date.UTC(2026, 8, (i * 7) % 60 + 1)).toISOString(),
    }));
    const parse = vi.spyOn(Date, 'parse');
    try {
      const page = searchCachedSessionsByTitle(rows, { query: '"needle"', limit: 1 });
      expect(page.results[0]?.session.id).toBe('17');
      expect(parse.mock.calls.length).toBeLessThanOrEqual(rows.length * 2);
    } finally {
      parse.mockRestore();
    }
    rows[0]!.userSendAt = '2027-01-01T00:00:00.000Z';
    expect(searchCachedSessionsByTitle(rows, { query: '"needle"', limit: 1 }).results[0]?.session.id).toBe('0');
  });

  it('excludes both Make sources from cached titles even if explicitly requested', () => {
    const rows = [
      session({ id: 'make', title: 'needle', source: 'cindy-make' }),
      session({ id: 'merge', title: 'needle', source: 'cindy-make-merge' }),
      session({ id: 'ordinary', title: 'Needle notes', source: 'desktop' }),
    ];
    expect(searchCachedSessionsByTitle(rows, { query: 'needle', limit: 1 }).results.map(item => item.session.id)).toEqual(['ordinary']);
    expect(searchCachedSessionsByTitle(rows, { query: 'needle', filters: { sessionIds: ['make', 'merge'] } }).results).toEqual([]);
  });
  it('excludes active and archived companions before ranking and limiting title matches', () => {
    const rows = [
      session({ id: 'bot-active', title: 'needle', source: 'bot' }),
      session({ id: 'bot-archived', title: 'needle', source: 'bot', status: 'archived' }),
      session({ id: 'ordinary', title: 'Needle planning', source: 'desktop' }),
      session({ id: 'legacy', title: 'Needle notes' }),
    ];
    const page = searchCachedSessionsByTitle(rows, { query: 'needle', limit: 2 });
    expect(page.results.map((item) => item.session.id).sort()).toEqual(['legacy', 'ordinary']);
    expect(
      searchCachedSessionsByTitle(rows, {
        query: 'needle',
        filters: { sessionIds: ['bot-active', 'bot-archived'] },
      }).results,
    ).toEqual([]);
  });

  it('matches visible titles and skips workers', () => {
    const request: ConversationSearchRequest = { query: 'remote', limit: 10 };
    const page = searchCachedSessionsByTitle(
      [
        session({ id: 'hit', title: 'Remote planning', deviceLinkDeviceId: 'dev-a' }),
        session({
          id: 'worker',
          title: 'Remote worker',
          orcaRole: 'worker',
          deviceLinkDeviceId: 'dev-a',
        }),
        session({ id: 'miss', title: 'Local notes' }),
      ],
      request,
    );
    expect(page.results.map((item) => item.session.id)).toEqual(['hit']);
    expect(page.results[0]?.matchKind).toBe('title');
  });
});

describe('ordinary search against a retained remote companion mirror', () => {
  afterEach(() => {
    remoteProjectsStore.clear();
    vi.unstubAllGlobals();
  });

  it.each(['offline', 'disconnect', 'timeout', 'legacy-list', 'legacy-cache'] as const)(
    'hides companion titles on %s fallback while preserving their model metadata',
    async (mode) => {
      const deviceId = 'companion-search-host';
      const bot = session({
        id: 'bot-active',
        title: 'needle',
        source: 'bot',
        model: 'gpt-6-astra',
        agentKind: 'codex',
      });
      const archivedBot = { ...bot, id: 'bot-archived', status: 'archived' as const };
      const ordinary = session({ id: 'ordinary', title: 'Needle planning', source: 'desktop' });
      remoteProjectsStore.pinSessionOrigin(deviceId, bot.id);
      remoteProjectsStore.mergeDeviceSessions(deviceId, 'MacBook', [bot, ordinary]);
      remoteProjectsStore.mergeDeviceSessions(deviceId, 'MacBook', [archivedBot], 'archived');
      remoteProjectsStore.setDeviceSessions(deviceId, 'MacBook', [ordinary]);
      remoteProjectsStore.markDeviceDisconnected(deviceId);
      const snapshot = remoteProjectsStore.getDeviceSessions(deviceId);
      const invoke = vi.fn(async (_device, channel) => {
        if (mode === 'disconnect') throw new Error('[DEVICE_LINK_NOT_CONNECTED] closed');
        if (mode === 'timeout') throw new Error('[DEVICE_LINK_TIMEOUT] unavailable');
        if (channel === 'local-db:conversations:search')
          throw new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] unsupported');
        if (mode === 'legacy-list') return [bot, archivedBot, ordinary];
        throw new Error('[DEVICE_LINK_TIMEOUT] list unavailable');
      });
      vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke } } });
      const page = await searchConversations(
        { query: 'needle', limit: 1 },
        {
          origins: [
            {
              kind: 'remote',
              deviceId,
              deviceName: 'MacBook',
              connected: mode !== 'offline',
              sessionIds: null,
            },
          ],
        },
      );
      expect(page.results.map((item) => item.session.id)).toEqual(['ordinary']);
      expect(page.remoteResults?.map((item) => item.session.id)).toEqual(['ordinary']);
      expect(page.results[0]?.session.deviceLinkDeviceId).toBe(deviceId);
      expect(invoke).toHaveBeenCalledTimes(
        mode === 'offline' ? 0 : mode.startsWith('legacy') ? 2 : 1,
      );
      expect(remoteProjectsStore.getDeviceSessions(deviceId)).toBe(snapshot);
      expect(snapshot.filter((row) => row.source === 'bot')).toEqual(
        expect.arrayContaining(
          [bot, archivedBot].map((row) =>
            expect.objectContaining({
              id: row.id,
              status: row.status,
              model: 'gpt-6-astra',
              agentKind: 'codex',
              deviceLinkDeviceId: deviceId,
            }),
          ),
        ),
      );
    },
  );
});

describe('searchConversationsAcrossOrigins', () => {
  const request: ConversationSearchRequest = {
    query: 'needle',
    limit: 10,
    sortBy: 'relevance',
    semanticMode: 'hybrid',
  };

  it.each([1, 3, 24, 40])('finds ordinary hits behind %i Make hits on a bounded legacy host', async (hiddenCount) => {
    const candidates = [
      ...Array.from({ length: hiddenCount }, (_entry, index) => result('make-' + index, 100 - index, {
        source: index % 2 === 0 ? 'cindy-make' : 'cindy-make-merge',
      })),
      ...Array.from({ length: 4 }, (_entry, index) => result('ordinary-' + index, 4 - index, { source: 'desktop' })),
    ];
    const invokeRemote = vi.fn(async (_deviceId: string, _channel: string, args: unknown[]) => {
      const remoteRequest = args[0] as ConversationSearchRequest;
      return response(candidates.slice(0, Math.min(remoteRequest.limit ?? 20, 50)));
    });
    const searchLocal = vi.fn(async () => response([]));
    const page = await searchConversationsAcrossOrigins({ ...request, limit: 3 }, {
      origins: [
        { kind: 'local', sessionIds: null },
        { kind: 'remote', deviceId: 'dev-a', deviceName: 'Studio', connected: true, sessionIds: null },
      ],
      searchLocal,
      invokeRemote,
      listCachedRemoteSessions: () => [],
    });

    expect(page.results.map((item) => item.session.id)).toEqual(['ordinary-0', 'ordinary-1', 'ordinary-2']);
    expect(page.remoteResults?.map((item) => item.session.id)).toEqual([
      'ordinary-0', 'ordinary-1', 'ordinary-2', 'ordinary-3',
    ]);
    expect(invokeRemote).toHaveBeenCalledExactlyOnceWith('dev-a', 'local-db:conversations:search', [
      expect.objectContaining({ limit: 50, semanticMode: 'keyword' }),
    ]);
    expect(searchLocal).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ limit: 3, semanticMode: 'hybrid' }));
  });

  it('fans out, forces keyword on remotes, and survives a failed device', async () => {
    const invokeRemote = vi.fn(async (deviceId: string) => {
      if (deviceId === 'dev-b') throw new Error('[DEVICE_LINK_NOT_CONNECTED] closed');
      return response([result('remote-hit', 50)]);
    });
    const page = await searchConversationsAcrossOrigins(request, {
      origins: [
        { kind: 'local', sessionIds: null },
        {
          kind: 'remote',
          deviceId: 'dev-a',
          deviceName: 'Studio',
          connected: true,
          sessionIds: null,
        },
        {
          kind: 'remote',
          deviceId: 'dev-b',
          deviceName: 'Laptop',
          connected: true,
          sessionIds: null,
        },
      ],
      searchLocal: async () => response([result('local-hit', 20)]),
      invokeRemote,
      listCachedRemoteSessions: (deviceId) => [
        session({
          id: 'cached-hit',
          title: 'Needle on laptop',
          deviceLinkDeviceId: deviceId,
          deviceLinkDeviceName: 'Laptop',
        }),
      ],
    });

    expect(invokeRemote).toHaveBeenCalledWith('dev-a', 'local-db:conversations:search', [
      expect.objectContaining({ semanticMode: 'keyword' }),
    ]);
    expect(page.results.map((item) => item.session.id).sort()).toEqual([
      'cached-hit',
      'local-hit',
      'remote-hit',
    ]);
  });

  it('falls back to sessions:list when the search channel is missing', async () => {
    const invokeRemote = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === 'local-db:conversations:search') {
        throw new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] not allowlisted');
      }
      return [session({ id: 'legacy', title: 'Needle legacy', deviceLinkDeviceId: 'dev-a' })];
    });
    const page = await searchConversationsAcrossOrigins(request, {
      origins: [
        {
          kind: 'remote',
          deviceId: 'dev-a',
          deviceName: 'Studio',
          connected: true,
          sessionIds: null,
        },
      ],
      searchLocal: async () => emptyConversationSearchResponse('needle'),
      invokeRemote,
      listCachedRemoteSessions: () => [],
    });
    expect(invokeRemote).toHaveBeenNthCalledWith(2, 'dev-a', 'local-db:sessions:list', [
      100,
      'all',
    ]);
    expect(page.results.map((item) => item.session.id)).toEqual(['legacy']);
  });

  it('falls back to sessions:list when the indexed page ignored workingDirs', async () => {
    const invokeRemote = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === 'local-db:conversations:search') {
        return response([result('other-project', 50, { workingDir: '/other' })]);
      }
      return [session({ id: 'legacy', title: 'Needle legacy', workingDir: '/repo-remote' })];
    });
    const page = await searchConversationsAcrossOrigins(request, {
      origins: [
        {
          kind: 'remote',
          deviceId: 'dev-a',
          deviceName: 'Studio',
          connected: true,
          sessionIds: null,
          workingDirs: ['/repo-remote'],
        },
      ],
      searchLocal: async () => emptyConversationSearchResponse('needle'),
      invokeRemote,
      listCachedRemoteSessions: () => [],
    });
    expect(invokeRemote).toHaveBeenCalledWith('dev-a', 'local-db:sessions:list', [100, 'all']);
    expect(page.results.map((item) => item.session.id)).toEqual(['legacy']);
  });

  it('skips remote invokes when hybrid reuses the first remote page', async () => {
    const invokeRemote = vi.fn();
    const page = await searchConversationsAcrossOrigins(
      { ...request, semanticMode: 'hybrid' },
      {
        origins: [
          { kind: 'local', sessionIds: null },
          {
            kind: 'remote',
            deviceId: 'dev-a',
            deviceName: 'Studio',
            connected: true,
            sessionIds: null,
          },
        ],
        reuseRemoteResults: [result('remote-hit', 50, { deviceLinkDeviceId: 'dev-a' })],
        searchLocal: async () => response([result('local-hit', 20)]),
        invokeRemote,
        listCachedRemoteSessions: () => [],
      },
    );
    expect(invokeRemote).not.toHaveBeenCalled();
    expect(page.results.map((item) => item.session.id).sort()).toEqual([
      'local-hit',
      'remote-hit',
    ]);
  });

  it('keeps remote hits for hybrid reuse after the merged page is truncated', async () => {
    const locals = Array.from({ length: 24 }, (_, index) => result(`local-${index}`, 100 - index));
    const page = await searchConversationsAcrossOrigins(
      { ...request, limit: 24 },
      {
        origins: [
          { kind: 'local', sessionIds: null },
          {
            kind: 'remote',
            deviceId: 'dev-a',
            deviceName: 'Studio',
            connected: true,
            sessionIds: null,
          },
        ],
        searchLocal: async () => response(locals),
        invokeRemote: async () => response([
          result('remote-squeezed', 1, { deviceLinkDeviceId: 'dev-a' }),
        ]),
        listCachedRemoteSessions: () => [],
      },
    );
    expect(page.results.map((item) => item.session.id)).not.toContain('remote-squeezed');
    expect(page.remoteResults?.map((item) => item.session.id)).toEqual(['remote-squeezed']);
    expect(
      remoteResultsFromFanoutPages([
        response(locals),
        response([result('remote-squeezed', 1, { deviceLinkDeviceId: 'dev-a' })]),
      ]).map((item) => item.session.id),
    ).toEqual(['remote-squeezed']);
  });

  it('rejects a failed local hybrid instead of publishing an empty reuse page', async () => {
    await expect(
      searchConversationsAcrossOrigins(
        { ...request, semanticMode: 'hybrid' },
        {
          origins: [{ kind: 'local', sessionIds: null }],
          reuseRemoteResults: [],
          searchLocal: async () => {
            throw new Error('hybrid down');
          },
          invokeRemote: vi.fn(),
          listCachedRemoteSessions: () => [],
        },
      ),
    ).rejects.toMatchObject({ code: 'UNKNOWN' });
  });

  it('returns an empty page when there are no origins', async () => {
    const page = await searchConversationsAcrossOrigins(request, {
      origins: [],
      searchLocal: async () => response([result('local-hit', 1)]),
      invokeRemote: vi.fn(),
      listCachedRemoteSessions: () => [],
    });
    expect(page.results).toEqual([]);
  });
});

describe('requestForOrigin', () => {
  it('does not send a mixed session id set to a remote origin', () => {
    const next = requestForOrigin(
      { query: 'x', semanticMode: 'hybrid', filters: { sessionIds: ['a', 'b'] } },
      {
        kind: 'remote',
        deviceId: 'dev-a',
        deviceName: 'Studio',
        connected: true,
        sessionIds: ['b'],
      },
    );
    expect(next.semanticMode).toBe('keyword');
    expect(next.filters?.sessionIds).toEqual(['b']);
  });

  it('sends workingDirs so the host can search outside the controller mirror', () => {
    const next = requestForOrigin(
      { query: 'x', semanticMode: 'keyword' },
      {
        kind: 'remote',
        deviceId: 'dev-a',
        deviceName: 'Studio',
        connected: true,
        sessionIds: null,
        workingDirs: ['/repo-remote'],
      },
    );
    expect(next.filters?.sessionIds).toBeNull();
    expect(next.filters?.workingDirs).toEqual(['/repo-remote']);
  });
});

describe('filterResultsByWorkingDirs', () => {
  it('uses explicit membership for indexed search without changing cwd', () => {
    const page = response([result('checkout', 1, { projectDir: '/project', workingDir: '/tmp/checkout' })]);
    expect(filterResultsByWorkingDirs(page, ['/project']).results).toHaveLength(1);
    expect(filterResultsByWorkingDirs(page, ['/tmp/checkout']).results).toHaveLength(0);
    expect(remoteIndexedSearchIgnoredWorkingDirs(page, ['/project'])).toBe(false);
    const buddy = response([result('group', 1, { taskProjectDir: '/buddy', projectDir: '/group-repo', workingDir: '/group-repo' })]);
    expect(filterResultsByWorkingDirs(buddy, ['/buddy']).results).toHaveLength(1);
    expect(filterResultsByWorkingDirs(buddy, ['/group-repo']).results).toHaveLength(0);
    expect(remoteIndexedSearchIgnoredWorkingDirs(buddy, ['/buddy'])).toBe(false);
  });
  it('drops remote hits that belong to another project', () => {
    const page = filterResultsByWorkingDirs(
      response([
        result('keep', 1, { workingDir: '/repo-remote' }),
        result('drop', 1, { workingDir: '/other' }),
      ]),
      ['/repo-remote'],
    );
    expect(page.results.map((item) => item.session.id)).toEqual(['keep']);
  });
});

describe('filterResultsByRequestFilters', () => {
  it('drops remote hits that ignore status, agent, or activity filters', () => {
    const recent = new Date().toISOString();
    const page = filterResultsByRequestFilters(
      response([
        result('keep', 1, {
          agentKind: 'codex',
          status: 'archived',
          userSendAt: recent,
        }),
        result('wrong-agent', 1, {
          agentKind: 'cc',
          status: 'archived',
          userSendAt: recent,
        }),
        result('wrong-status', 1, {
          agentKind: 'codex',
          status: 'active',
          userSendAt: recent,
        }),
        result('too-old', 1, {
          agentKind: 'codex',
          status: 'archived',
          userSendAt: '2020-01-01T00:00:00.000Z',
          updatedAt: '2020-01-01T00:00:00.000Z',
        }),
      ]),
      {
        filters: {
          status: 'archived',
          agentKind: 'codex',
          lastActivity: '7d',
        },
      },
    );
    expect(page.results.map((item) => item.session.id)).toEqual(['keep']);
  });

  it('matches Windows drive and UNC case variants without folding POSIX paths', () => {
    const windowsPage = response([
      result('drive', 1, { workingDir: 'C:/work/repo' }),
      result('unc', 1, { workingDir: '//SERVER/Share/Work/Repo' }),
      result('other', 1, { workingDir: 'C:/work/other' }),
    ]);
    const windowsRequest = {
      filters: { workingDirs: ['c:\\Work\\Repo', '\\\\server\\share\\work\\repo'] },
    };
    expect(
      filterResultsByRequestFilters(windowsPage, windowsRequest).results.map(
        (item) => item.session.id,
      ),
    ).toEqual(['drive', 'unc']);
    expect(
      remoteIndexedSearchIgnoredWorkingDirs(
        response(windowsPage.results.slice(0, 2)),
        windowsRequest.filters.workingDirs,
      ),
    ).toBe(false);

    const posixPage = response([
      result('posix-lower', 1, { workingDir: '/work/repo' }),
      result('posix-upper', 1, { workingDir: '/Work/Repo' }),
    ]);
    const posixRequest = { filters: { workingDirs: ['/work/repo'] } };
    expect(
      filterResultsByRequestFilters(posixPage, posixRequest).results.map(
        (item) => item.session.id,
      ),
    ).toEqual(['posix-lower']);
    expect(remoteIndexedSearchIgnoredWorkingDirs(posixPage, ['/work/repo'])).toBe(true);
  });

  it('keeps a remote hit when updatedAt is recent but userSendAt is old', () => {
    const page = filterResultsByRequestFilters(
      response([
        result('keep', 1, {
          userSendAt: '2020-01-01T00:00:00.000Z',
          updatedAt: new Date().toISOString(),
        }),
      ]),
      { filters: { lastActivity: '7d' } },
    );
    expect(page.results.map((item) => item.session.id)).toEqual(['keep']);
  });
});

describe('remoteIndexedSearchIgnoredWorkingDirs', () => {
  it('detects an old host that searched globally and filled the page from other projects', () => {
    expect(
      remoteIndexedSearchIgnoredWorkingDirs(
        response([
          result('other', 1, { workingDir: '/other' }),
          result('keep', 1, { workingDir: '/repo-remote' }),
        ]),
        ['/repo-remote'],
      ),
    ).toBe(true);
  });

  it('does not treat an in-project page as unsupported', () => {
    expect(
      remoteIndexedSearchIgnoredWorkingDirs(
        response([result('keep', 1, { workingDir: '/repo-remote' })]),
        ['/repo-remote'],
      ),
    ).toBe(false);
  });
});

it('keeps task labels in cached title search results', () => {
  const tags = [{ id: 'red', name: 'Important', color: 'red' as const, favoriteOrder: null, revision: 1 }];
  const page = searchCachedSessionsByTitle([session({ id: 'tagged', title: 'needle', tags })], { query: 'needle' });
  expect(page.results[0]?.session.tags).toEqual(tags);
});

it('keeps archived Orca workers searchable while excluding active Orca workers', () => {
  const activeWorker = session({ id: 'worker-active', title: 'needle worker', orcaRole: 'worker', status: 'active' });
  const archivedWorker = session({ id: 'worker-archived', title: 'needle worker', orcaRole: 'worker', status: 'archived' });
  const lead = session({ id: 'lead-1', title: 'needle lead', orcaRole: 'lead', status: 'active' });

  const cachedPage = searchCachedSessionsByTitle([activeWorker, archivedWorker, lead], { query: 'needle' });
  expect(cachedPage.results.map((item) => item.session.id).sort()).toEqual(['lead-1', 'worker-archived']);

  const filteredPage = filterResultsByRequestFilters(
    response([
      result('worker-active', 10, { orcaRole: 'worker', status: 'active' }),
      result('worker-archived', 9, { orcaRole: 'worker', status: 'archived' }),
      result('lead-1', 8, { orcaRole: 'lead', status: 'active' }),
    ]),
    { filters: { status: 'all' } },
  );
  expect(filteredPage.results.map((item) => item.session.id)).toEqual(['worker-archived', 'lead-1']);
});

it('checks legacy indexed hits against the exact known device before applying the merged limit', async () => {
  const bound = session({
    id: 'same', title: 'Needle Worker', orcaRole: null,
    orcaRemoteLead: {
      leadDeviceId: 'lead-device', leadDeviceName: 'Lead', leadSessionId: 'lead',
      leadTitle: 'Lead task', workerLabel: 'developer',
    },
  });
  const page = await searchConversationsAcrossOrigins({ query: 'needle', limit: 1 }, {
    origins: ['exec', 'other'].map(deviceId => ({
      kind: 'remote', deviceId, deviceName: deviceId, connected: true, sessionIds: null,
    })),
    searchLocal: async () => emptyConversationSearchResponse('needle'),
    invokeRemote: async deviceId => response([result('same', deviceId === 'exec' ? 100 : 50)]),
    listCachedRemoteSessions: () => [],
    listKnownRemoteSessions: deviceId => deviceId === 'exec' ? [bound] : [],
  });
  expect(page.results.map(conversationSearchResultKey)).toEqual(['other:same']);
});

it('keeps the indexed archived status when a legacy remote result shares cached Worker identity', async () => {
  const binding = { leadDeviceId: 'lead-device', leadDeviceName: 'Lead', leadSessionId: 'lead',
    leadTitle: 'Lead task', workerLabel: 'developer' };
  const worker = session({ id: 'worker', title: 'Needle worker', orcaRole: null, status: 'active', orcaRemoteLead: binding });
  const search = (includeArchived: boolean, connected: boolean) => searchConversationsAcrossOrigins(
    { query: 'needle', includeArchived },
    {
      origins: [{ kind: 'remote', deviceId: 'exec', deviceName: 'Executor', connected, sessionIds: null }],
      searchLocal: async () => emptyConversationSearchResponse('needle'),
      invokeRemote: async () => response([result('worker', 100, { status: 'archived' }), result('ordinary', 50)]),
      listCachedRemoteSessions: () => [
        { ...worker, title: 'Needle released', orcaRemoteLead: { ...binding, releasedAt: 1 } },
        session({ id: 'stale-archive', title: 'Needle archived', status: 'archived' }),
        session({ id: 'ordinary', title: 'Needle ordinary', status: 'active' }),
      ],
      listKnownRemoteSessions: () => [worker],
    },
  );
  expect((await search(true, true)).results.map(item => item.session.status)).toEqual(['archived', 'active']);
  for (const connected of [true, false]) {
    expect((await search(false, connected)).results.map(item => item.session.id)).toEqual(['ordinary']);
  }
});
