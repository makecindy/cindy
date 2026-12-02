import { describe, expect, it, vi } from 'vitest';
import {
  cachedHomeSearchOrigins,
  cachedSessionForSearchResult,
  conversationSearchActiveFilterCount,
  conversationSearchAllowsLocalWrites,
  conversationSearchOriginsFromDeviceModels,
  conversationSearchSessionCacheKey,
  createHomeSearchSessionFilter,
  isConversationSearchChannelNotAllowed,
  listConversationSearchProjects,
  nextConversationSearchProjectSelection,
  reconcileConversationSearchProjectSelection,
  scopedConversationSearchOrigins,
  searchCachedDeviceSessions,
  searchConversationsAcrossDevices,
  sessionBelongsToDevice,
  shouldReplaceListWithSearchResults,
  toSearchListItem,
  type ConversationSearchDeviceOrigin,
  type ConversationSearchInvoke,
} from '@/session/conversationSearch';
import type { ConversationSearchRequest, ConversationSearchResponse } from '@cindy/maker-shared/conversation-search';
import { buildMobileHomePresentation } from '@/session/mobileHome';
import type { RemoteSession } from '@/session/types';

function session(partial: Partial<RemoteSession> & Pick<RemoteSession, 'id' | 'title'>): RemoteSession {
  return {
    userId: 'u',
    workingDir: '/repo',
    workspaceKind: 'project',
    model: 'x',
    effort: 'medium',
    permissionMode: 'default',
    fastMode: false,
    userSendAt: '2026-08-19T00:00:00.000Z',
    status: 'active',
    agentKind: 'cc',
    createdAt: '2026-08-19T00:00:00.000Z',
    updatedAt: '2026-08-19T00:00:00.000Z',
    deviceLinkDeviceId: 'dev-a',
    deviceLinkDeviceName: 'Studio',
    ...partial,
  };
}

// Unit: an offline title must honor explicit syntax, rather than requiring
// literal quotes or a plus sign in the cached title.
it('honors exact phrases and all keywords in cached titles', () => {
  const sessions = [session({ id: 'exact', title: 'login error cache' }), session({ id: 'gap', title: 'login other error' })];
  const origin = { deviceId: 'dev-a', deviceName: 'Studio', reachable: false };
  for (const query of ['"login error"', 'login + cache']) {
    expect(searchCachedDeviceSessions(origin, { query }, sessions).results.map((item) => item.session.id)).toEqual(['exact']);
  }
});

function indexedPage(ids: string[]): ConversationSearchResponse {
  return {
    query: 'needle',
    results: ids.map((id, index) => ({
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
      },
      matchKind: 'title' as const,
      titleMatchIndices: [0],
      titleScore: 1,
      contentHit: null,
      contentHits: [],
      rankScore: 10 - index,
    })),
    vectorUsed: false,
    vectorSkipReason: null,
    poolCapped: false,
  };
}

// #6916 / #7026: exercise fan-out with an uncached host alias hit plus cached
// fallback, and keep two same-path devices/project filters isolated (unit).
it('finds a renamed project without mixing devices and honors project filters', async () => {
  const sessions = [session({ id: 'a', title: 'Task A' }),
    session({ id: 'b', title: 'Task B', deviceLinkDeviceId: 'dev-b' })];
  const aliases = new Map([['device:dev-a:/repo', 'Customer Portal']]);
  const deps = { invoke: vi.fn(async (deviceId: string) => {
    const page = indexedPage(deviceId === 'dev-a' ? ['uncached'] : []);
    if (page.results[0]) {
      page.results[0].titleMatchIndices = [];
      page.results[0].titleScore = 0;
      page.results[0].rankScore = 2_000_000;
    }
    return page;
  }) as ConversationSearchInvoke,
    getCachedSessions: () => sessions, projectAliases: aliases };
  const origins = [{ deviceId: 'dev-a', deviceName: 'A', reachable: true },
    { deviceId: 'dev-b', deviceName: 'B', reachable: true }];
  const result = await searchConversationsAcrossDevices(origins, { query: 'customer' }, deps);
  expect(result.results.map((item) => item.session.id)).toEqual(['uncached', 'a']);
  const filtered = await searchConversationsAcrossDevices(origins, {
    query: 'customer', filters: { workingDirs: ['/another-project'] },
  }, deps);
  expect(filtered.results).toEqual([]);
  expect(listConversationSearchProjects(sessions, undefined, aliases).map((p) => p.title)).toEqual(['Customer Portal', 'repo']);
});

// Old group/topic sessions must remain searchable under their Buddy when the host
// is offline; existing fallback coverage only used execution directories. Unit tier.
it('keeps old group tasks in the Buddy project during cached search', () => {
  const task = session({ id: 'group', title: 'Group needle', source: 'bot',
    workingDir: '/group-repo', projectDir: '/group-repo', workspaceKind: 'dialogue',
    companion: { id: 'buddy', role: 'group', taskProjectDir: '/home/bots/buddy/workspace' } });
  const origin = { deviceId: 'dev-a', deviceName: 'Studio', reachable: false };
  const page = searchCachedDeviceSessions(origin, { query: 'needle', filters: { workingDirs: ['/home/bots/buddy/workspace'] } }, [task]);
  expect(page.results.map(item => item.session.id)).toEqual(['group']);
  expect(page.results[0]?.session.workingDir).toBe('/group-repo');
  expect(listConversationSearchProjects([task])[0]?.workingDir).toBe('/home/bots/buddy/workspace');
  expect(searchCachedDeviceSessions(origin, { query: 'needle', filters: { workingDirs: ['/group-repo'] } }, [task]).results).toEqual([]);
});

const studio: ConversationSearchDeviceOrigin = {
  deviceId: 'dev-a',
  deviceName: 'Studio',
  reachable: true,
};

// #4605: the grouped Home projection must apply search filters before any
// text exists. Indexed/cached search tests alone cannot catch this unit regression.
it('keeps only the matching sessions in grouped Home with an empty search field', () => {
  const sessions = [
    session({ id: 'match', title: 'Needle task', agentKind: 'codex' }),
    session({ id: 'engine', title: 'Needle other engine' }),
    session({ id: 'project', title: 'Needle other project', agentKind: 'codex', workingDir: '/other' }),
    session({ id: 'status', title: 'Needle archived', agentKind: 'codex', status: 'archived' }),
    session({ id: 'scope', title: 'Needle other device', agentKind: 'codex', deviceLinkDeviceId: 'dev-b' }),
  ];
  const origin = { deviceId: 'dev-a', deviceName: 'Studio', reachable: false, workingDirs: ['/repo'] };
  const filters = { agentKind: 'codex', status: 'active' } as const;
  const options = { sessions, statusFilter: 'all', searchQuery: '' } as const;
  const result = buildMobileHomePresentation({
    ...options,
    sessionFilter: createHomeSearchSessionFilter([origin], filters, Date.now(), { owned: [], projects: ['dev-a:/repo'] }),
  });
  expect(result.projects.map((project) => project.sessions.map((item) => item.session.id))).toEqual([['match']]);
  expect(searchCachedDeviceSessions(origin, {
    query: 'needle', filters: { ...filters, workingDirs: origin.workingDirs },
  }, sessions).results.map((item) => item.session.id)).toEqual(['match']);
  expect(buildMobileHomePresentation(options).overview.all).toBe(sessions.length);
});

// #4605 review / unit: Home may show account-scoped cached sessions before the
// device directory has returned. Existing origin tests start with a device list.
// Minimal failure: a cached matching row, no live origin, and an active filter.
it('filters visible cached Home sessions while the device directory is pending', () => {
  const now = Date.UTC(2026, 11, 2);
  const recent = new Date(now - 2 * 86_400_000).toISOString();
  const old = new Date(now - 10 * 86_400_000).toISOString();
  const sessions = [
    session({ id: 'match', title: 'match', agentKind: 'codex', updatedAt: recent, userSendAt: recent }),
    session({ id: 'engine', title: 'engine', agentKind: 'cc', updatedAt: recent, userSendAt: recent }),
    session({ id: 'archived', title: 'archived', agentKind: 'codex', status: 'archived', updatedAt: recent, userSendAt: recent }),
    session({ id: 'old', title: 'old', agentKind: 'codex', updatedAt: old, userSendAt: old }),
  ];
  const result = buildMobileHomePresentation({
    sessions,
    selectedDeviceId: 'dev-a',
    searchQuery: '',
    statusFilter: 'all',
    sessionFilter: createHomeSearchSessionFilter([], { agentKind: 'codex', status: 'active', lastActivity: '3d' }, now, {
      projects: 'all',
      cachedOrigins: [{ deviceId: 'dev-a', deviceName: 'Studio', reachable: false }],
    }),
  });
  expect(result.projects.flatMap(project => project.sessions.map(item => item.session.id))).toEqual(['match']);
});

// #4605 review / unit: local cache fallback must preserve device and project
// scope and must not turn known revoked/disabled peers into search origins.
it('scopes pending cached devices without reviving known hard-cleared devices', () => {
  const sessions = [
    session({ id: 'a', title: 'A', agentKind: 'codex' }),
    session({ id: 'other-project', title: 'Other project', agentKind: 'codex', workingDir: '/other' }),
    session({ id: 'b', title: 'B', agentKind: 'codex', deviceLinkDeviceId: 'dev-b' }),
    session({ id: 'disabled', title: 'Disabled', agentKind: 'codex', deviceLinkDeviceId: 'disabled' }),
    session({ id: 'revoked', title: 'Revoked', agentKind: 'codex', deviceLinkDeviceId: 'revoked' }),
    session({ id: 'marked', title: 'Marked', agentKind: 'codex', deviceLinkDeviceId: 'marked' }),
    session({ id: 'offline', title: 'Offline', agentKind: 'codex', deviceLinkDeviceId: 'offline' }),
  ];
  const devices = [
    { deviceId: 'disabled', name: 'Disabled', canOpen: false, state: 'remote_disabled' as const },
    { deviceId: 'revoked', name: 'Revoked', canOpen: false, state: 'access_revoked' as const },
    { deviceId: 'offline', name: 'Offline', canOpen: false, state: 'offline' as const },
  ];
  const cacheOptions = { directoryPending: true, revokedDeviceIds: new Set(['marked']) };
  const cached = cachedHomeSearchOrigins(sessions, devices, cacheOptions);
  expect(cached.map(origin => origin.deviceId).sort()).toEqual(['dev-a', 'dev-b']);
  expect(cachedHomeSearchOrigins(sessions, devices, { ...cacheOptions, selectedDeviceId: 'dev-a' })
    .map(origin => origin.deviceId)).toEqual(['dev-a']);
  expect(cachedHomeSearchOrigins(sessions, devices, { ...cacheOptions, directoryPending: false })).toEqual([]);

  const liveOrigins = conversationSearchOriginsFromDeviceModels(devices);
  expect(liveOrigins.map(origin => origin.deviceId)).toEqual(['offline']);
  const projects = listConversationSearchProjects(sessions, new Set([...liveOrigins, ...cached].map(origin => origin.deviceId)));
  const selection = ['dev-a:/repo'];
  const filtered = createHomeSearchSessionFilter(scopedConversationSearchOrigins(liveOrigins, selection, projects),
    { agentKind: 'codex', status: 'active' }, Date.now(), {
      projects: selection, cachedOrigins: scopedConversationSearchOrigins(cached, selection, projects),
    });
  const home = buildMobileHomePresentation({ sessions, searchQuery: '', statusFilter: 'all', sessionFilter: filtered });
  expect(home.projects.flatMap(project => project.sessions.map(item => item.session.id))).toEqual(['a']);
});

describe('searchConversationsAcrossDevices', () => {
  // Test value (unit): the production fan-out must publish completed devices while
  // another device is pending. Existing tests await only the final page and miss
  // the all-devices barrier. Two deferred hosts, overlapping IDs, a result limit,
  // and both reply orders expose premature completion or arrival-dependent merging.
  // Standalone Vitest runtime: 1.49s (2026-11-04).
  it.each(['dev-a', 'dev-b'])('publishes %s first and merges late results with stable deduplication', async (firstDevice) => {
    const replies = new Map<string, (page: ConversationSearchResponse) => void>();
    const progress: ConversationSearchResponse[] = [];
    let firstProgress!: () => void;
    const firstPublished = new Promise<void>((resolve) => { firstProgress = resolve; });
    let settled = false;
    const pending = searchConversationsAcrossDevices([
      studio, { deviceId: 'dev-b', deviceName: 'Laptop', reachable: true },
    ], { query: 'needle', limit: 2 }, {
      invoke: vi.fn((deviceId: string) => new Promise<ConversationSearchResponse>((resolve) => {
        replies.set(deviceId, resolve);
      })) as ConversationSearchInvoke,
      getCachedSessions: () => [],
      onProgress: (page) => { progress.push(page); firstProgress(); },
    }).then((page) => { settled = true; return page; });
    const response = indexedPage(['overlap', 'overlap', 'lower']);
    replies.get(firstDevice)!(response);
    await firstPublished;
    expect(settled).toBe(false);
    expect(progress[0].results.map((item) => `${item.session.deviceLinkDeviceId}:${item.session.id}`))
      .toEqual([`${firstDevice}:overlap`, `${firstDevice}:lower`]);
    replies.get(firstDevice === 'dev-a' ? 'dev-b' : 'dev-a')!(response);
    const final = await pending;
    expect(final.results.map((item) => `${item.session.deviceLinkDeviceId}:${item.session.id}`))
      .toEqual(['dev-a:overlap', 'dev-b:overlap']);
    expect(progress.at(-1)).toEqual(final);
  });

  // A failed slow host must add its filtered cache without retracting an earlier
  // offline result. The old final-only tests do not observe this intermediate page.
  it('publishes offline cache immediately and merges filtered error fallback later', async () => {
    let rejectSlow!: (error: Error) => void;
    let firstProgress!: (page: ConversationSearchResponse) => void;
    const firstPublished = new Promise<ConversationSearchResponse>((resolve) => { firstProgress = resolve; });
    const invoke = vi.fn(() => new Promise<ConversationSearchResponse>((_resolve, reject) => { rejectSlow = reject; }));
    const pending = searchConversationsAcrossDevices([
      { ...studio, reachable: false }, { deviceId: 'dev-b', deviceName: 'Laptop', reachable: true },
    ], { query: 'needle', filters: { status: 'active', workingDirs: ['/repo'] } }, {
      invoke: invoke as ConversationSearchInvoke,
      getCachedSessions: () => [
        session({ id: 'offline', title: 'Needle' }),
        session({ id: 'failed', title: 'Needle', deviceLinkDeviceId: 'dev-b' }),
        session({ id: 'archived', title: 'Needle', deviceLinkDeviceId: 'dev-b', status: 'archived' }),
        session({ id: 'outside', title: 'Needle', deviceLinkDeviceId: 'dev-b', workingDir: '/elsewhere' }),
      ],
      onProgress: firstProgress,
    });
    expect((await firstPublished).results.map((item) => item.session.id)).toEqual(['offline']);
    expect(invoke).toHaveBeenCalledTimes(1);
    rejectSlow(new Error('[TIMEOUT] slow host'));
    expect((await pending).results.map((item) => item.session.id)).toEqual(['offline', 'failed']);
  });

  // #7026: the alias fallback could outrank an indexed body hit and erase its
  // message client id. Existing alias coverage had no overlapping body result.
  // Unit: one host body hit below 1,000,000 plus a cached alias hit is sufficient;
  // exercise search and list projection so opening still targets that message.
  it('preserves indexed message locations when supplementing cached alias hits', async () => {
    const indexed = indexedPage(['top', 'overlap']);
    const bodyHit = {
      messageId: 'message', messageClientId: 'message-client', role: 'assistant' as const,
      createdAt: '2026-08-19T00:00:00.000Z', snippet: 'Customer details',
      preview: 'Customer details', score: 0.016, ftsRank: 1, vectorRank: null,
    };
    indexed.results[0].rankScore = 1_000_000.2;
    Object.assign(indexed.results[1], {
      matchKind: 'content', titleScore: null, titleMatchIndices: [],
      contentHit: bodyHit, contentHits: [bodyHit], rankScore: 999_999.16,
    });
    const cached = [
      session({ id: 'overlap', title: 'Cached task' }),
      session({ id: 'alias-only', title: 'Another task' }),
      session({ id: 'overlap', title: 'Other computer', deviceLinkDeviceId: 'dev-b' }),
    ];
    const result = await searchConversationsAcrossDevices([
      studio, { deviceId: 'dev-b', deviceName: 'Laptop', reachable: false },
    ], { query: 'customer' }, {
      invoke: vi.fn(async () => indexed) as ConversationSearchInvoke,
      getCachedSessions: () => cached,
      projectAliases: new Map([
        ['device:dev-a:/repo', 'Customer Portal'], ['device:dev-b:/repo', 'Customer Portal'],
      ]),
    });
    const hit = result.results.find(item => item.session.id === 'overlap' && item.session.deviceLinkDeviceId === 'dev-a')!;
    expect(hit.contentHit).toEqual(bodyHit);
    expect(hit.contentHits).toEqual([bodyHit]);
    expect(hit.rankScore).toBe(999_999.16);
    expect(toSearchListItem(hit, Date.parse('2026-08-19T00:00:00.000Z'), undefined, cached[0]).searchFocusClientId)
      .toBe('message-client');
    expect(result.results.map(item => `${item.session.deviceLinkDeviceId}:${item.session.id}`).sort())
      .toEqual(['dev-a:alias-only', 'dev-a:overlap', 'dev-a:top', 'dev-b:overlap']);
  });

  it.each([1, 3, 24, 40])('finds ordinary hits behind %i Make hits on a bounded legacy host', async (hiddenCount) => {
    const indexed = indexedPage([
      ...Array.from({ length: hiddenCount }, (_entry, index) => 'make-' + index),
      'ordinary-0', 'ordinary-1', 'ordinary-2', 'ordinary-3',
    ]);
    for (const [index, item] of indexed.results.slice(0, hiddenCount).entries()) {
      item.session.source = index % 2 === 0 ? 'cindy-make' : 'cindy-make-merge';
    }
    const invoke = vi.fn(async (_deviceId: string, _channel: string, args: unknown[]) => {
      const remoteRequest = args[0] as ConversationSearchRequest;
      return { ...indexed, results: indexed.results.slice(0, Math.min(remoteRequest.limit ?? 20, 50)) };
    });
    const page = await searchConversationsAcrossDevices([studio], { query: 'needle', limit: 3 }, {
      invoke: invoke as ConversationSearchInvoke,
      getCachedSessions: () => [],
    });

    expect(page.results.map((item) => item.session.id)).toEqual(['ordinary-0', 'ordinary-1', 'ordinary-2']);
    expect(page.results.every((item) => item.session.deviceLinkDeviceId === 'dev-a')).toBe(true);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('dev-a', 'local-db:conversations:search', [
      expect.objectContaining({ limit: 50, semanticMode: 'keyword' }),
    ]);
  });

  it('excludes Make hits returned by an older desktop before the result limit', async () => {
    const indexed = indexedPage(['make', 'merge', 'ordinary']);
    indexed.results[0].session.source = 'cindy-make';
    indexed.results[1].session.source = 'cindy-make-merge';
    const page = await searchConversationsAcrossDevices([studio], { query: 'needle', limit: 1 }, {
      invoke: vi.fn(async () => indexed) as ConversationSearchInvoke, getCachedSessions: () => [],
    });
    expect(page.results.map(item => item.session.id)).toEqual(['ordinary']);
  });
  it('stamps indexed hits and keeps one device failure from wiping the rest', async () => {
    const invoke = vi.fn(async (deviceId: string, channel: string) => {
      if (channel !== 'local-db:conversations:search') throw new Error(`unexpected ${channel}`);
      if (deviceId === 'dev-a') return indexedPage(['hit-a']);
      throw new Error('[TIMEOUT] boom');
    }) as ConversationSearchInvoke;
    const page = await searchConversationsAcrossDevices(
      [
        studio,
        { deviceId: 'dev-b', deviceName: 'Laptop', reachable: true },
      ],
      { query: 'needle' },
      {
        invoke,
        getCachedSessions: () => [
          session({ id: 'cached-b', title: 'Needle laptop', deviceLinkDeviceId: 'dev-b' }),
        ],
      },
    );
    expect(page.results.map((item) => item.session.id).sort()).toEqual(['cached-b', 'hit-a']);
    expect(page.results.find((item) => item.session.id === 'hit-a')?.session.deviceLinkDeviceName).toBe('Studio');
  });

  it('falls back to cached title search when the channel is not allowed', async () => {
    const invoke = vi.fn(async () => {
      throw Object.assign(new Error("[CHANNEL_NOT_ALLOWED] channel 'local-db:conversations:search'"), {
        code: 'DEVICE_LINK_CHANNEL_NOT_ALLOWED',
      });
    }) as ConversationSearchInvoke;
    const page = await searchConversationsAcrossDevices(
      [studio],
      { query: 'planning' },
      {
        invoke,
        getCachedSessions: () => [
          session({ id: 'hit', title: 'Remote planning' }),
          session({ id: 'worker', title: 'Planning worker', orcaRole: 'worker' }),
          session({ id: 'other', title: 'Unrelated' }),
        ],
      },
    );
    expect(page.results.map((item) => item.session.id)).toEqual(['hit', 'worker']);
  });

  it('does not invoke a device that is offline or unresponsive', async () => {
    const invoke = vi.fn();
    const page = await searchConversationsAcrossDevices(
      [{ deviceId: 'dev-a', deviceName: 'Studio', reachable: false }],
      { query: 'planning' },
      {
        invoke: invoke as ConversationSearchInvoke,
        getCachedSessions: () => [session({ id: 'hit', title: 'Remote planning' })],
        isDeviceUnresponsive: () => false,
      },
    );
    expect(invoke).not.toHaveBeenCalled();
    expect(page.results.map((item) => item.session.id)).toEqual(['hit']);
  });

  it('falls back when an old host ignores workingDirs', async () => {
    const invoke = vi.fn(async () => ({
      ...indexedPage(['other']),
      results: indexedPage(['other']).results.map((item) => ({
        ...item,
        session: { ...item.session, workingDir: '/other' },
      })),
    })) as ConversationSearchInvoke;
    const page = await searchConversationsAcrossDevices(
      [studio],
      { query: 'planning', filters: { workingDirs: ['/repo'] } },
      {
        invoke,
        getCachedSessions: () => [
          session({ id: 'in-project', title: 'Planning in repo', workingDir: '/tmp/checkout', projectDir: '/repo' }),
          session({ id: 'out', title: 'Planning elsewhere', workingDir: '/other' }),
        ],
      },
    );
    expect(page.results.map((item) => item.session.id)).toEqual(['in-project']);
  });

  it('forwards keyword search filters and sort to the remote channel', async () => {
    const invoke = vi.fn(async () => indexedPage(['hit-a'])) as ConversationSearchInvoke;
    await searchConversationsAcrossDevices(
      [studio],
      {
        query: 'needle',
        sortBy: 'activityDesc',
        filters: { agentKind: 'cc', lastActivity: '7d', status: 'archived' },
      },
      {
        invoke,
        getCachedSessions: () => [],
      },
    );
    expect(invoke).toHaveBeenCalledWith(
      'dev-a',
      'local-db:conversations:search',
      [expect.objectContaining({
        semanticMode: 'keyword',
        sortBy: 'activityDesc',
        filters: expect.objectContaining({
          agentKind: 'cc',
          lastActivity: '7d',
          status: 'archived',
        }),
      })],
    );
  });

  it('forwards agentKind=pi to the host', async () => {
    const invoke = vi.fn(async () => indexedPage(['pi-hit'])) as ConversationSearchInvoke;
    await searchConversationsAcrossDevices(
      [studio],
      { query: 'needle', filters: { agentKind: 'pi' } },
      {
        invoke,
        getCachedSessions: () => [],
      },
    );
    expect(invoke).toHaveBeenCalledWith(
      'dev-a',
      'local-db:conversations:search',
      [expect.objectContaining({
        filters: expect.objectContaining({ agentKind: 'pi' }),
      })],
    );
  });
});

describe('searchCachedDeviceSessions', () => {
  it('excludes Make titles and previews from the cache', () => {
    const page = searchCachedDeviceSessions(studio, { query: 'needle', limit: 1 }, [
      session({ id: 'make', title: 'needle', source: 'cindy-make' }),
      session({ id: 'merge', title: 'Other', preview: 'needle', source: 'cindy-make-merge' }),
      session({ id: 'ordinary', title: 'Needle notes', source: 'desktop' }),
    ]);
    expect(page.results.map(item => item.session.id)).toEqual(['ordinary']);
  });
  it('matches the current device only', () => {
    const page = searchCachedDeviceSessions(
      studio,
      { query: 'planning' },
      [
        session({ id: 'hit', title: 'Remote planning' }),
        session({ id: 'other-device', title: 'Remote planning', deviceLinkDeviceId: 'dev-b' }),
      ],
    );
    expect(page.results.map((item) => item.session.id)).toEqual(['hit']);
  });

  it('matches visible title or cached preview, not list metadata', () => {
    const page = searchCachedDeviceSessions(
      studio,
      { query: 'codex' },
      [
        session({ id: 'agent-only', title: 'Unrelated planning', agentKind: 'codex' }),
        session({ id: 'path-only', title: 'Unrelated planning', workingDir: '/Users/dash/codex' }),
        session({ id: 'title-hit', title: 'Try Codex later' }),
        session({
          id: 'preview-hit',
          title: 'Unrelated planning',
          preview: 'switch the task to Codex',
        }),
      ],
    );
    expect(page.results.map((item) => [item.session.id, item.matchKind])).toEqual([
      ['title-hit', 'title'],
      ['preview-hit', 'content'],
    ]);
  });
});

describe('helpers', () => {
  it('shows project aliases in search filters without changing their stable keys or mixing SSH identities', () => {
    const local = session({ id: 'local', title: 'Local', workingDir: '/tmp/checkout', projectDir: '/repo/app' });
    const projectAliases = new Map([['dev-a', {
      platform: 'darwin',
      aliases: [{ projectKey: 'local:/repo/app', alias: '黑盒自动化' }],
    }]]);
    expect(listConversationSearchProjects([local], undefined, projectAliases)).toMatchObject([
      { key: 'dev-a:/repo/app', title: '黑盒自动化', workingDir: '/repo/app' },
    ]);
    expect(listConversationSearchProjects([
      local,
      session({ id: 'ssh', title: 'Remote', workingDir: '/repo/app', remoteHostId: 'ssh-a' }),
    ], undefined, projectAliases)).toMatchObject([{ key: 'dev-a:/repo/app', title: 'app', count: 2 }]);
    expect(listConversationSearchProjects([local], undefined, new Map([['dev-a', {
      platform: 'darwin', aliases: [],
    }]]))).toMatchObject([{ title: 'app' }]);
  });

  it('classifies CHANNEL_NOT_ALLOWED wrappers', () => {
    expect(isConversationSearchChannelNotAllowed({
      code: 'DEVICE_LINK_CHANNEL_NOT_ALLOWED',
      message: 'nope',
    })).toBe(true);
    expect(isConversationSearchChannelNotAllowed(new Error('TIMEOUT'))).toBe(false);
  });

  it('prefers canonical device id when matching cache rows', () => {
    expect(sessionBelongsToDevice({
      canonicalDeviceId: 'dev-a',
      deviceLinkDeviceId: 'legacy',
    }, 'dev-a')).toBe(true);
  });

  it('lists unique projects and toggles multi-select back to all', () => {
    const projects = listConversationSearchProjects([
      session({ id: 'a', title: 'A', workingDir: '/Users/dash/repo' }),
      session({ id: 'b', title: 'B', workingDir: '/Users/dash/repo/' }),
      session({ id: 'c', title: 'C', workingDir: '/Users/dash/other' }),
      session({ id: 'd', title: 'Chat', workspaceKind: 'dialogue', workingDir: null }),
      session({ id: 'w', title: 'Worker', orcaRole: 'worker', workingDir: '/Users/dash/hidden' }),
    ]);
    expect(projects.map((project) => project.key)).toEqual([
      'dev-a:/Users/dash/other',
      'dev-a:/Users/dash/repo',
    ]);
    expect(projects.find((project) => project.title === 'repo')?.count).toBe(2);
    const mixed = listConversationSearchProjects([
      session({ id: 'a', title: 'A', workingDir: '/Users/dash/repo' }),
      session({
        id: 'b',
        title: 'B',
        workingDir: '/Users/dash/repo',
        deviceLinkDeviceId: 'dev-b',
        deviceLinkDeviceName: 'Laptop',
      }),
    ]);
    expect(mixed.map((project) => project.key)).toEqual([
      'dev-a:/Users/dash/repo',
      'dev-b:/Users/dash/repo',
    ]);
    const scoped = scopedConversationSearchOrigins(
      [
        studio,
        { deviceId: 'dev-b', deviceName: 'Laptop', reachable: true },
      ],
      ['dev-b:/Users/dash/repo'],
      mixed,
    );
    expect(scoped).toEqual([{
      deviceId: 'dev-b',
      deviceName: 'Laptop',
      reachable: true,
      workingDirs: ['/Users/dash/repo'],
    }]);
    expect(nextConversationSearchProjectSelection('all', 'dev-a:/Users/dash/repo')).toEqual(['dev-a:/Users/dash/repo']);
    expect(nextConversationSearchProjectSelection(['dev-a:/Users/dash/repo'], 'dev-a:/Users/dash/repo')).toBe('all');
    expect(reconcileConversationSearchProjectSelection(['gone'], ['dev-a:/Users/dash/repo'])).toBe('all');
  });

  it('counts search filters like desktop: sort is ignored, locked projects are ignored', () => {
    expect(conversationSearchActiveFilterCount({
      agentKind: 'all',
      lastActivity: 'all',
      projectSelection: 'all',
      status: 'all',
    })).toBe(0);
    expect(conversationSearchActiveFilterCount({
      agentKind: 'cc',
      lastActivity: '7d',
      projectSelection: ['/repo'],
      status: 'active',
    })).toBe(4);
    expect(conversationSearchActiveFilterCount({
      lockedWorkingDirs: ['/repo'],
      projectSelection: ['/repo'],
      status: 'all',
    })).toBe(0);
  });

  it('keeps offline devices in the all-tasks search origins and drops hard-cleared peers', () => {
    const origins = conversationSearchOriginsFromDeviceModels([
      { canOpen: true, deviceId: 'dev-a', name: 'Studio', state: 'ready' },
      { canOpen: false, deviceId: 'dev-b', name: 'Laptop', state: 'offline' },
      { canOpen: false, deviceId: 'dev-c', name: 'Revoked', state: 'access_revoked' },
      { canOpen: false, deviceId: 'dev-d', name: 'Closed', state: 'remote_disabled' },
    ], {
      unresponsiveDeviceIds: new Set(['dev-a']),
    });
    expect(origins).toEqual([
      { deviceId: 'dev-a', deviceName: 'Studio', reachable: false },
      { deviceId: 'dev-b', deviceName: 'Laptop', reachable: false },
    ]);
  });

  it('keeps a selected offline device as an unreachable origin', () => {
    expect(conversationSearchOriginsFromDeviceModels([
      { canOpen: true, deviceId: 'dev-a', name: 'Studio', state: 'ready' },
      { canOpen: false, deviceId: 'dev-b', name: 'Laptop', state: 'offline' },
    ], {
      selectedDeviceId: 'dev-b',
    })).toEqual([
      { deviceId: 'dev-b', deviceName: 'Laptop', reachable: false },
    ]);
  });

  it('keeps an empty indexed search visible so filters are not silently dropped', () => {
    expect(shouldReplaceListWithSearchResults('pi', 'ready')).toBe(true);
    expect(shouldReplaceListWithSearchResults('pi', 'searching')).toBe(true);
    expect(shouldReplaceListWithSearchResults('', 'ready')).toBe(false);
  });

  it('adapts a search hit into a list item', () => {
    const page = searchCachedDeviceSessions(
      studio,
      { query: 'planning' },
      [session({ id: 'hit', title: 'Remote planning' })],
    );
    const item = toSearchListItem(page.results[0], Date.parse('2026-08-19T00:00:00.000Z'), '未命名任务');
    expect(item.session.id).toBe('hit');
    expect(item.title).toBe('Remote planning');
    expect(item.searchLocallyCached).toBe(false);
    expect(conversationSearchAllowsLocalWrites(item)).toBe(false);
  });

  it('only attaches a cached session from the same device', () => {
    const hit = searchCachedDeviceSessions(
      studio,
      { query: 'planning' },
      [session({ id: 'shared', title: 'Remote planning' })],
    ).results[0];
    const cachedByKey = new Map([
      [conversationSearchSessionCacheKey(session({
        id: 'shared',
        title: 'Laptop planning',
        deviceLinkDeviceId: 'dev-b',
        canonicalDeviceId: 'dev-b',
      })), session({
        id: 'shared',
        title: 'Laptop planning',
        deviceLinkDeviceId: 'dev-b',
        canonicalDeviceId: 'dev-b',
      })],
      [conversationSearchSessionCacheKey(session({
        id: 'shared',
        title: 'Studio planning',
        canonicalDeviceId: 'dev-a',
      })), session({
        id: 'shared',
        title: 'Studio planning',
        canonicalDeviceId: 'dev-a',
      })],
    ]);
    expect(cachedSessionForSearchResult(hit, cachedByKey)?.deviceLinkDeviceId ?? cachedSessionForSearchResult(hit, cachedByKey)?.canonicalDeviceId).toBe('dev-a');
    const item = toSearchListItem(hit, Date.parse('2026-08-19T00:00:00.000Z'), '未命名任务', cachedSessionForSearchResult(hit, cachedByKey));
    expect(item.searchLocallyCached).toBe(true);
    expect((item.session as RemoteSession).deviceLinkDeviceId).toBe('dev-a');
    expect(conversationSearchAllowsLocalWrites(item)).toBe(false);
    expect(conversationSearchAllowsLocalWrites({ session: { id: 'plain' } })).toBe(true);
  });
});

// Search projection + routing: old coverage had only ordinary tasks. Unit tier.
it('preserves companion identity and the selected archived transcript', () => {
  const hit = searchCachedDeviceSessions(studio, { query: 'planning' }, [session({ id: 'old', title: 'Remote planning' })]).results[0];
  hit.session.companion = { id: 'bot', name: 'Melody', role: 'history', readOnly: true };
  const item = toSearchListItem(hit, Date.now());
  expect(item.title).toBe('Melody · Remote planning');
});

// Unit regression: indexed hits outside the home cache lost their labels; cached
// hits also need fresh labels (including removal), with old-host fallback intact.
it('preserves task tags through indexed and cached search projections', () => {
  const tags = [{ id: 'red', name: 'Important', color: 'red' as const, favoriteOrder: null, revision: 1 }];
  const item = indexedPage(['a']).results[0]!;
  item.session.tags = tags;
  expect(toSearchListItem(item, Date.now()).session.tags).toEqual(tags);
  const cached = session({ id: 'a', title: 'needle', tags });
  item.session.tags = [];
  expect(toSearchListItem(item, Date.now(), undefined, cached).session.tags).toEqual([]);
  delete item.session.tags;
  expect(toSearchListItem(item, Date.now(), undefined, cached).session.tags).toEqual(tags);
  const page = searchCachedDeviceSessions(studio, { query: 'needle' }, [cached]);
  expect(page.results[0]?.session.tags).toEqual(tags);
});
