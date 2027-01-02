// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HomeViewSession } from '@/session/homeViewSession';
import { dispatchConversationSearchFilterAction, SEARCH_FILTER_PROJECT_ITEM_PREFIX } from '@/session/conversationSearchFilterMenu';
import { taskListSessionTarget } from '@/session/sessionDrawerNavigation';
import { useConversationSearch } from '@/session/useConversationSearch';
import {
  conversationSearchOriginsFromDeviceModels,
  searchConversationsAcrossDevices,
  shouldReplaceListWithSearchResults,
  type ConversationSearchDeviceOrigin,
} from '@/session/conversationSearch';
import type { ConversationSearchRequest, ConversationSearchResponse } from '@cindy/maker-shared/conversation-search';

vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({ invoke }),
}));
vi.mock('@/session/remoteSessionStore', () => ({
  remoteSessionStore: { getSessions: () => [], getDeviceSessions: () => [] },
}));
vi.mock('@/session/conversationSearch', async (original) => ({
  ...(await original<typeof import('@/session/conversationSearch')>()),
  searchConversationsAcrossDevices: vi.fn(),
}));
const invoke = vi.fn();
const { searchConversationsAcrossDevices: realSearch } = await vi.importActual<typeof import('@/session/conversationSearch')>(
  '@/session/conversationSearch',
);
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let search: ReturnType<typeof useConversationSearch>;
function Probe({ count = 1, reachable = true, retainedState, origins, pluginSources, lockedWorkingDirs }: {
  lockedWorkingDirs?: string[];
  pluginSources?: import('@cindy/maker-shared/mcp-apps').PluginSessionFilter;
  count?: number; reachable?: boolean; retainedState?: HomeViewSession;
  origins?: ConversationSearchDeviceOrigin[];
}) {
  search = useConversationSearch({
    enabled: true,
    pluginSources,
    retainedState,
    lockedWorkingDirs,
    origins: origins ?? [{ deviceId: 'mac', deviceName: 'Mac', reachable }],
    projects: [
      {
        deviceId: 'mac',
        deviceName: 'Mac',
        key: 'mac:/repo',
        title: 'Repo',
        workingDir: '/repo',
        count,
      },
    ],
  });
  return createElement(
    'div',
    null,
    shouldReplaceListWithSearchResults(search.query, search.status) ? 'indexed' : 'fallback',
  );
}
const page: ConversationSearchResponse = {
  query: 'needle',
  vectorUsed: false,
  vectorSkipReason: null,
  poolCapped: false,
  results: [
    {
      session: {
        id: 'body-match',
        title: 'Unrelated title',
        agentKind: 'cc',
        status: 'active',
        workingDir: '/repo',
        deviceLinkDeviceId: 'mac',
        workspaceKind: 'project',
        userSendAt: null,
        deviceLinkDeviceName: 'Mac',
        createdAt: '2026-09-01',
        updatedAt: '2026-09-01',
        _count: { messages: 1 },
      },
      matchKind: 'title',
      titleMatchIndices: [],
      titleScore: 1,
      contentHit: null,
      contentHits: [],
      rankScore: 1,
    },
  ],
};
beforeEach(() => {
  vi.useFakeTimers();
  invoke.mockReset();
  vi.mocked(searchConversationsAcrossDevices).mockReset().mockResolvedValue(page);
  root = createRoot(document.createElement('div'));
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});
async function render(count = 1, reachable = true) {
  await act(async () => root.render(createElement(Probe, { count, reachable })));
}
async function start() {
  await render();
  act(() => search.setQuery('needle'));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(250);
  });
}
it('propagates a changed source before the executing device ranks and limits matches', async () => {
  vi.mocked(searchConversationsAcrossDevices).mockImplementation(realSearch);
  const match = page.results[0]!;
  const rows = [
    ...Array.from({ length: 24 }, (_, index) => ({
      ...match, rankScore: 100 - index, session: { ...match.session, id: 'ordinary-' + index, source: 'desktop' },
    })),
    { ...match, session: { ...match.session, id: 'page', source: 'plugin-page', pluginSession: { instanceId: 'editor', name: 'Editor' } } },
  ];
  invoke.mockImplementation(async (_device, _channel, args: [ConversationSearchRequest]) => {
    const request = args[0];
    const source = request.filters?.pluginSource;
    const results = source === 'ordinary' ? rows.filter(row => row.session.source !== 'plugin-page')
      : Array.isArray(source) ? rows.filter(row => row.session.source === 'plugin-page') : rows;
    return { ...page, results: results.slice(0, request.limit ?? 24) };
  });
  await start();
  expect(search.results).toHaveLength(24);
  await act(async () => root.render(createElement(Probe, {
    pluginSources: [{ instanceId: 'editor', name: 'Editor' }],
  })));
  await act(() => vi.advanceTimersByTimeAsync(250));
  expect(search.results.map(result => result.session.id)).toEqual(['page']);
  expect(search.results[0]?.session.pluginSession).toEqual({ instanceId: 'editor', name: 'Editor' });
  expect(search.results[0]?.subtitle).toContain('Editor');
  expect(invoke.mock.calls.at(-1)?.[2][0].filters.pluginSource).toEqual(['editor']);
});

describe('mobile search keeps the previous page while typing', () => {
  const ids = () => search.results.map((result) => result.session.id);
  const settleDebounce = () => act(async () => { await vi.advanceTimersByTimeAsync(250); });
  function hits(...keys: string[]): ConversationSearchResponse {
    const match = page.results[0]!;
    return { ...page, results: keys.map((key) => ({ ...match, session: { ...match.session, id: key } })) };
  }
  function deferSearch() {
    const replies: { query: string; resolve: (value: ConversationSearchResponse) => void; reject: (reason?: unknown) => void }[] = [];
    vi.mocked(searchConversationsAcrossDevices).mockImplementation((_origins, request) => new Promise<ConversationSearchResponse>((resolve, reject) => {
      replies.push({ query: request.query, resolve, reject });
    }));
    return replies;
  }
  async function typeAndAnswer(query: string, ...keys: string[]) {
    const replies = deferSearch();
    await render();
    act(() => search.setQuery(query));
    await settleDebounce();
    await act(async () => replies[0]!.resolve(hits(...keys)));
    expect(search.status).toBe('ready');
    expect(ids()).toEqual(keys);
    return replies;
  }

  it('keeps the previous page visible while a longer query is searching and swaps in the new page', async () => {
    const replies = await typeAndAnswer('ab', 'ab');
    act(() => search.setQuery('abc'));
    expect(search.status).toBe('searching');
    expect(ids()).toEqual(['ab']);
    expect(shouldReplaceListWithSearchResults(search.query, search.status)).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(249); });
    expect(replies).toHaveLength(1);
    expect(ids()).toEqual(['ab']);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(replies.map((reply) => reply.query)).toEqual(['ab', 'abc']);
    expect(ids()).toEqual(['ab']);
    expect(search.status).toBe('searching');
    await act(async () => replies[1]!.resolve(hits('abc')));
    expect(ids()).toEqual(['abc']);
    expect(search.status).toBe('ready');
  });

  it('replaces the retained page on every incremental publish without mixing rows of two queries', async () => {
    vi.mocked(searchConversationsAcrossDevices).mockImplementation(realSearch);
    const replies = new Map<string, (value: ConversationSearchResponse) => void>();
    invoke.mockImplementation((deviceId: string, _channel: string, args: unknown[]) => new Promise<ConversationSearchResponse>((resolve) => {
      replies.set(`${(args[0] as ConversationSearchRequest).query}:${deviceId}`, resolve);
    }));
    await act(async () => root.render(<Probe origins={[
      { deviceId: 'mac', deviceName: 'Mac', reachable: true },
      { deviceId: 'slow', deviceName: 'Slow', reachable: true },
    ]} />));
    const answer = (key: string, ...keys: string[]) => act(async () => replies.get(key)!(hits(...keys)));
    act(() => search.setQuery('ab'));
    await settleDebounce();
    await answer('ab:mac', 'ab-mac');
    await answer('ab:slow', 'ab-slow');
    expect(ids()).toEqual(['ab-mac', 'ab-slow']);
    expect(search.status).toBe('ready');

    act(() => search.setQuery('abc'));
    expect(ids()).toEqual(['ab-mac', 'ab-slow']);
    expect(search.status).toBe('searching');
    await settleDebounce();
    expect(ids()).toEqual(['ab-mac', 'ab-slow']);
    await answer('abc:mac', 'abc-mac');
    expect(ids()).toEqual(['abc-mac']);
    expect(search.status).toBe('searching');
    await answer('abc:slow', 'abc-slow');
    expect(ids()).toEqual(['abc-mac', 'abc-slow']);
    expect(search.status).toBe('ready');
  });

  it('keeps the page of the current text when the typed query is replaced back and drops the replaced reply', async () => {
    const replies = await typeAndAnswer('ab', 'ab');
    act(() => search.setQuery('abc'));
    await settleDebounce();
    expect(replies.map((reply) => reply.query)).toEqual(['ab', 'abc']);
    expect(ids()).toEqual(['ab']);
    act(() => search.setQuery('ab'));
    expect(ids()).toEqual(['ab']);
    expect(search.status).toBe('searching');
    await act(async () => replies[1]!.resolve(hits('abc')));
    expect(ids()).toEqual(['ab']);
    expect(search.status).toBe('searching');
    await settleDebounce();
    expect(replies.map((reply) => reply.query)).toEqual(['ab', 'abc', 'ab']);
    expect(ids()).toEqual(['ab']);
    await act(async () => replies[2]!.resolve(hits('ab')));
    expect(ids()).toEqual(['ab']);
    expect(search.status).toBe('ready');
  });

  it.each(['has no matches', 'fails'] as const)('clears the previous page when the new query %s', async (outcome) => {
    const replies = await typeAndAnswer('ab', 'ab');
    act(() => search.setQuery('abc'));
    expect(ids()).toEqual(['ab']);
    await settleDebounce();
    await act(async () => {
      if (outcome === 'fails') replies[1]!.reject(new Error('search failed'));
      else replies[1]!.resolve(hits());
    });
    expect(ids()).toEqual([]);
    expect(search.status).toBe('ready');
  });

  it('treats a whitespace-only query as emptied and starts the next query from an empty page', async () => {
    vi.mocked(searchConversationsAcrossDevices).mockResolvedValue(page);
    await start();
    expect(ids()).toEqual(['body-match']);
    act(() => search.setQuery(' \t '));
    expect(search.status).toBe('idle');
    expect(ids()).toEqual([]);
    act(() => search.setQuery('needle again'));
    expect(search.status).toBe('searching');
    expect(ids()).toEqual([]);
    await settleDebounce();
    expect(ids()).toEqual(['body-match']);
  });
});

describe('mobile search scope refresh', () => {
  it.each(['project menu', 'locked directory'] as const)('keeps only hits and row presses for the same-device project: %s', async mode => {
    vi.mocked(searchConversationsAcrossDevices).mockImplementation(realSearch);
    const replies: ((page: ConversationSearchResponse) => void)[] = [];
    invoke.mockImplementation(() => new Promise<ConversationSearchResponse>(resolve => replies.push(resolve)));
    const debounce = () => act(async () => { await vi.advanceTimersByTimeAsync(250); });
    const a = page.results[0]!;
    const all = { ...page, results: [
      { ...a, session: { ...a.session, id: 'keep', workingDir: '/scratch/subtask', projectDir: '/repo/' } },
      { ...a, session: { ...a.session, id: 'omit', workingDir: '/repo-sibling' } },
    ] };
    await render();
    act(() => search.setQuery('needle'));
    await debounce();
    await act(async () => replies.shift()!(all));
    const [keep, omit] = search.results;
    const canOpen = search.canOpenSession;
    const target = (hit: (typeof search.results)[number]) => canOpen(hit) ? taskListSessionTarget(hit, () => null)?.sessionId : null;
    expect([target(keep!), target(omit!)]).toEqual(['keep', 'omit']);
    act(() => search.setSortBy('activityDesc'));
    await debounce();
    const oldReply = replies.shift()!;
    if (mode === 'project menu') {
      act(() => dispatchConversationSearchFilterAction(SEARCH_FILTER_PROJECT_ITEM_PREFIX + 'mac:/repo', search, {
        onProjectsChange: search.setProjectSelection, onAgentKindChange: search.setAgentFilter,
        onLastActivityChange: search.setLastActivityFilter, onSortChange: search.setSortBy,
        onStatusChange: search.setStatusFilter, onReset: search.resetFilters,
      }));
    } else {
      await act(async () => root.render(<Probe lockedWorkingDirs={['/repo']} />));
    }
    expect(search.status).toBe('searching');
    expect.soft(search.results.map(row => row.session.id)).toEqual(['keep']);
    expect.soft(target(keep!)).toBe('keep');
    expect.soft(target(omit!)).toBeNull();
    await act(async () => oldReply(all));
    expect(search.results.map(row => row.session.id)).toEqual(['keep']);
    await debounce();
    await act(async () => replies.shift()!({ ...all, results: [all.results[0]!] }));
    expect(search.status).toBe('ready');
    expect(target(omit!)).toBeNull();
  });

  it.each(['mac', null])('limits retained hits and presses to the selected device when switching from %s', async (selectedDeviceId) => {
    vi.mocked(searchConversationsAcrossDevices).mockImplementation(realSearch);
    const devices = [
      { deviceId: 'mac', name: 'Mac', canOpen: true, state: 'ready' },
      { deviceId: 'pc', name: 'PC', canOpen: true, state: 'ready' },
    ] as const;
    const select = (deviceId: string | null) => act(async () => root.render(
      <Probe origins={conversationSearchOriginsFromDeviceModels(devices, { selectedDeviceId: deviceId })} />,
    ));
    const replies: ((value: ConversationSearchResponse) => void)[] = [];
    invoke.mockImplementation(() => new Promise<ConversationSearchResponse>((resolve) => replies.push(resolve)));
    const debounce = () => act(async () => { await vi.advanceTimersByTimeAsync(250); });
    const targets = () => search.results.map(item => taskListSessionTarget(item, () => null)?.deviceId);
    await select(selectedDeviceId);
    act(() => search.setQuery('needle'));
    await debounce();
    await act(async () => { for (const resolve of replies.splice(0)) resolve(page); });
    expect(targets()).toEqual(selectedDeviceId ? ['mac'] : ['mac', 'pc']);
    const mac = search.results[0]!;
    const { canOpenSession } = search;
    expect(canOpenSession(mac)).toBe(true);
    act(() => search.setSortBy('activityDesc'));
    await debounce();
    const late = replies.splice(0);
    expect(late).toHaveLength(selectedDeviceId ? 1 : 2);
    await select('pc');
    const retained = selectedDeviceId ? [] : ['pc'];
    expect(targets()).toEqual(retained);
    expect(canOpenSession(mac)).toBe(false);
    expect(search.status).toBe('searching');
    expect(search.query).toBe('needle');
    expect(search.sortBy).toBe('activityDesc');
    await debounce();
    expect(invoke.mock.calls.at(-1)?.[0]).toBe('pc');
    expect(replies).toHaveLength(1);
    await act(async () => { for (const resolve of late) resolve(page); });
    expect(targets()).toEqual(retained);
    expect(canOpenSession(mac)).toBe(false);
    expect(search.status).toBe('searching');
    const hit = {
      messageId: 'message', messageClientId: 'pc-client', role: 'assistant' as const,
      createdAt: '2026-08-19T00:00:00.000Z', snippet: 'needle', preview: 'needle', score: 1, ftsRank: 1, vectorRank: null,
    };
    await act(async () => replies.shift()!({ ...page, results: [{
      ...page.results[0]!, matchKind: 'content', contentHit: hit, contentHits: [hit],
    }] }));
    expect(search.status).toBe('ready');
    expect(targets()).toEqual(['pc']);
    expect(canOpenSession(mac)).toBe(false);
    expect(canOpenSession(search.results[0]!)).toBe(true);
    expect(taskListSessionTarget(search.results[0]!, () => null)).toMatchObject({
      deviceId: 'pc', sessionId: mac.session.id, focusClientId: 'pc-client',
    });
    const pc = search.results[0]!;
    await select('mac');
    expect(targets()).toEqual([]);
    await debounce();
    await act(async () => replies.shift()!({ ...page, results: [] }));
    expect(search.status).toBe('ready');
    expect(targets()).toEqual([]);
    expect(canOpenSession(pc)).toBe(false);
  });

  it('shows the fast device before the slow device and stays loading until both finish', async () => {
    vi.mocked(searchConversationsAcrossDevices).mockImplementation(realSearch);
    const replies = new Map<string, (value: ConversationSearchResponse) => void>();
    invoke.mockImplementation((deviceId: string) => new Promise<ConversationSearchResponse>((resolve) => {
      replies.set(deviceId, resolve);
    }));
    await act(async () => root.render(<Probe origins={[
      { deviceId: 'mac', deviceName: 'Mac', reachable: true },
      { deviceId: 'slow', deviceName: 'Slow', reachable: true },
    ]} />));
    act(() => search.setQuery('needle'));
    expect(search.status).toBe('searching');
    expect(search.results).toEqual([]);
    await act(async () => vi.advanceTimersByTimeAsync(250));
    await act(async () => replies.get('mac')!(page));
    expect(search.status).toBe('searching');
    expect(search.results.map((result) => result.session.deviceLinkDeviceId)).toEqual(['mac']);
    expect(shouldReplaceListWithSearchResults(search.query, search.status)).toBe(true);
    await act(async () => replies.get('slow')!(page));
    expect(search.status).toBe('ready');
    expect(search.results.map((result) => result.session.deviceLinkDeviceId)).toEqual(['mac', 'slow']);
  });

  it('drops old queued sends and late replies when a new query replaces the visible partial page', async () => {
    vi.mocked(searchConversationsAcrossDevices).mockImplementation(realSearch);
    const sent: string[] = [];
    let releaseQueued!: () => void;
    let releaseLate!: (value: ConversationSearchResponse) => void;
    invoke.mockImplementation((deviceId: string, _channel: string, args: unknown[], opts?: { preSend?: () => void }) => {
      const query = (args[0] as ConversationSearchRequest).query;
      if (query === 'needle' && deviceId === 'queued') {
        return new Promise<ConversationSearchResponse>((resolve, reject) => {
          releaseQueued = () => {
            try {
              opts?.preSend?.();
              sent.push(`${query}:${deviceId}`);
              resolve(page);
            } catch (error) { reject(error); }
          };
        });
      }
      opts?.preSend?.();
      sent.push(`${query}:${deviceId}`);
      if (query === 'needle' && deviceId === 'late') {
        return new Promise<ConversationSearchResponse>((resolve) => { releaseLate = resolve; });
      }
      return Promise.resolve({ ...page, results: page.results.map((item) => ({
        ...item, session: { ...item.session, id: query },
      })) });
    });
    await act(async () => root.render(<Probe origins={[
      { deviceId: 'mac', deviceName: 'Mac', reachable: true },
      { deviceId: 'queued', deviceName: 'Queued', reachable: true },
      { deviceId: 'late', deviceName: 'Late', reachable: true },
    ]} />));
    act(() => search.setQuery('needle'));
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(search.results.map((result) => result.session.id)).toEqual(['needle']);
    act(() => search.setQuery('latest'));
    expect(search.results.map((result) => result.session.id)).toEqual(['needle']);
    expect(search.status).toBe('searching');
    await act(async () => { releaseQueued(); releaseLate(page); });
    expect(sent).not.toContain('needle:queued');
    expect(search.results.map((result) => result.session.id)).toEqual(['needle']);
    expect(search.status).toBe('searching');
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(search.status).toBe('ready');
    expect(search.results).toHaveLength(3);
    expect(search.results.every((result) => result.session.id === 'latest')).toBe(true);
  });

  it('keeps the real search query and filters when Home moves between hosts', async () => {
    const retainedState = new HomeViewSession();
    vi.mocked(searchConversationsAcrossDevices).mockResolvedValue(page);
    await act(async () => root.render(<Probe key="page" retainedState={retainedState} />));
    act(() => {
      search.setQuery('needle');
      search.setSortBy('activityDesc');
      search.setStatusFilter('active');
      search.setProjectSelection(['mac:/repo']);
    });
    await act(async () => root.render(<Probe key="sidebar" retainedState={retainedState} />));
    expect(search.query).toBe('needle');
    expect(search.sortBy).toBe('activityDesc');
    expect(search.statusFilter).toBe('active');
    expect(search.projectSelection).toEqual(['mac:/repo']);
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(search.results.map((result) => result.session.id)).toEqual(['body-match']);
  });
  it('keeps the indexed page visible when project counts and object references refresh', async () => {
    await start();
    expect(search.status).toBe('ready');
    await render(2);
    expect(shouldReplaceListWithSearchResults(search.query, search.status)).toBe(true);
    expect(search.results[0]?.session.id).toBe('body-match');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(searchConversationsAcrossDevices).toHaveBeenCalledTimes(1);
  });
  it('does not starve a pending search when equivalent snapshots arrive within the debounce', async () => {
    await render();
    act(() => search.setQuery('needle'));
    for (let count = 2; count <= 5; count++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      await render(count);
    }
    expect(searchConversationsAcrossDevices).toHaveBeenCalledTimes(1);
    expect(search.status).toBe('ready');
  });
  it('still searches again for actual query and connectivity changes', async () => {
    await start();
    await render(1, false);
    expect(search.status).toBe('searching');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    act(() => search.setQuery('different'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(searchConversationsAcrossDevices).toHaveBeenCalledTimes(3);
  });
  it('ignores a late response after the query is cleared', async () => {
    let resolve!: (value: ConversationSearchResponse) => void;
    vi.mocked(searchConversationsAcrossDevices).mockReturnValue(
      new Promise((yes) => {
        resolve = yes;
      }),
    );
    await start();
    act(() => search.setQuery(''));
    await act(async () => resolve(page));
    expect(search.status).toBe('idle');
    expect(search.results).toEqual([]);
  });
});
