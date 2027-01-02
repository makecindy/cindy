import { setSearchDraft, setSearchMatchAll } from '@/features/cc-agent/sidebar/conversationSearchDraft';
// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SEARCH_SORT_BY_KEY, __resetSearchSortByStoreForTests } from '../conversationSearchPrefs';
import { SearchFilterMenu, useConversationSearch } from '../ConversationSearchBox';
import { searchConversations } from '@/lib/conversationSearchService';
import type { ProjectNode as ProjectNodeData } from '../../lib/projectGrouping';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, args?: Record<string, unknown>) =>
      args && Object.keys(args).length > 0 ? `${key}:${JSON.stringify(args)}` : key,
  }),
}));

vi.mock('@/lib/conversationSearchService', () => ({
  searchConversations: vi.fn(async () => ({ results: [] })),
}));

vi.mock('@/lib/orcaSessionIdentity', () => ({
  resolveSessionRoute: vi.fn(async () => '/'),
}));

beforeEach(() => {
  setSearchDraft('');
  setSearchMatchAll(false);
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { platform: 'linux' },
  });
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'electronAPI');
  localStorage.clear();
  __resetSearchSortByStoreForTests();
  vi.useRealTimers();
  vi.clearAllMocks();
});

function renderSearch() {
  return renderHook(() =>
    useConversationSearch({
      enabled: false,
      navigate: vi.fn() as never,
      allKnownProjects: [],
    }),
  );
}

describe('useConversationSearch sort persistence', () => {
  it('defaults to relevance when nothing was persisted', () => {
    const { result } = renderSearch();
    expect(result.current.sortBy).toBe('relevance');
  });

  it('restores the sort persisted by a previous session', () => {
    localStorage.setItem(SEARCH_SORT_BY_KEY, 'activityAsc');
    const { result } = renderSearch();
    expect(result.current.sortBy).toBe('activityAsc');
  });

  it('persists the sort the user picks', () => {
    const { result } = renderSearch();
    act(() => result.current.setSortBy('activityDesc'));
    expect(result.current.sortBy).toBe('activityDesc');
    expect(localStorage.getItem(SEARCH_SORT_BY_KEY)).toBe('activityDesc');

    cleanup();
    __resetSearchSortByStoreForTests();
    expect(renderSearch().result.current.sortBy).toBe('activityDesc');
  });

  it('keeps both mounted search instances (rail + inline) on the same sort', () => {
    const rail = renderSearch();
    const inline = renderSearch();
    expect(rail.result.current.sortBy).toBe('relevance');
    expect(inline.result.current.sortBy).toBe('relevance');

    act(() => rail.result.current.setSortBy('activityAsc'));
    expect(rail.result.current.sortBy).toBe('activityAsc');
    expect(inline.result.current.sortBy).toBe('activityAsc');

    act(() => inline.result.current.setSortBy('activityDesc'));
    expect(rail.result.current.sortBy).toBe('activityDesc');
    expect(inline.result.current.sortBy).toBe('activityDesc');
  });

  it('follows the sort another window wrote (storage event)', () => {
    const { result } = renderSearch();
    expect(result.current.sortBy).toBe('relevance');
    act(() => {
      localStorage.setItem(SEARCH_SORT_BY_KEY, 'activityAsc');
      window.dispatchEvent(
        new StorageEvent('storage', { key: SEARCH_SORT_BY_KEY, newValue: 'activityAsc' }),
      );
    });
    expect(result.current.sortBy).toBe('activityAsc');
  });

  it('ignores a storage event that carries an illegal value', () => {
    localStorage.setItem(SEARCH_SORT_BY_KEY, 'activityDesc');
    const { result } = renderSearch();
    expect(result.current.sortBy).toBe('activityDesc');
    act(() => {
      window.dispatchEvent(
        new StorageEvent('storage', { key: SEARCH_SORT_BY_KEY, newValue: 'bogus' }),
      );
    });
    expect(result.current.sortBy).toBe('relevance');
  });
});

describe('useConversationSearch visibility scope', () => {
  it('shares menu AND without rewriting input and restores ordinary search on reset', async () => {
    vi.useFakeTimers();
    const { result, unmount } = renderHook(() => useConversationSearch({ enabled: true, navigate: vi.fn() as never, allKnownProjects: [] }));
    const inline = renderSearch();
    act(() => {
      result.current.setQuery('目录太大 清理一下');
      result.current.setMatchAll(true);
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(result.current.query).toBe('目录太大 清理一下');
    expect(inline.result.current.matchAll).toBe(true);
    expect(inline.result.current.query).toBe('目录太大 清理一下');
    expect(searchConversations).toHaveBeenCalledTimes(1);
    expect(searchConversations).toHaveBeenLastCalledWith(expect.objectContaining({ query: '+ 目录太大 清理一下', semanticMode: 'keyword' }), expect.anything());
    unmount();
    const reopened = renderSearch();
    expect(reopened.result.current.matchAll).toBe(true);
    act(() => reopened.result.current.resetFilters());
    expect(inline.result.current.matchAll).toBe(false);
    expect(inline.result.current.query).toBe('目录太大 清理一下');
    expect(inline.result.current.activeFilterCount).toBe(0);
    vi.mocked(searchConversations).mockClear();
    const resumed = renderHook(() => useConversationSearch({ enabled: true, navigate: vi.fn() as never, allKnownProjects: [] }));
    act(() => resumed.result.current.resume());
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(searchConversations).toHaveBeenCalledWith(expect.objectContaining({ query: '目录太大 清理一下', semanticMode: 'hybrid' }), expect.anything());
  });
  it('runs only keyword search for explicit syntax and resets its all-keyword filter', async () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useConversationSearch({ enabled: true, navigate: vi.fn() as never, allKnownProjects: [] }));
    act(() => result.current.setQuery('+ "login error" cache'));
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(searchConversations).toHaveBeenCalledTimes(1);
    expect(searchConversations).toHaveBeenCalledWith(expect.objectContaining({ query: '+ "login error" cache', semanticMode: 'keyword' }), expect.anything());
    expect(result.current.activeFilterCount).toBe(1);
    act(() => result.current.resetFilters());
    expect(result.current.query).toBe('"login error" cache');
    expect(result.current.activeFilterCount).toBe(0);
  });
  it('keeps global search unbounded while scoping an explicit local project by session ids', async () => {
    vi.useFakeTimers();
    const searchMock = vi.mocked(searchConversations);
    const project: ProjectNodeData = {
      projectKey: 'local:/repo',
      scope: 'local',
      workingDir: '/repo',
      remoteHostId: null,
      deviceLinkDeviceId: null,
      deviceLinkDeviceName: null,
      deviceLinkConnectionStatus: null,
      displayName: 'Repo',
      segments: 1,
      sessions: [
        { id: 'loaded' } as ProjectNodeData['sessions'][number],
        { id: 'outside-sidebar-cache' } as ProjectNodeData['sessions'][number],
      ],
      latestActivityAt: '2026-08-02T00:00:00.000Z',
    };
    const { result } = renderHook(() =>
      useConversationSearch({
        enabled: true,
        navigate: vi.fn() as never,
        allKnownProjects: [project],
        allowedSessionIds: ['loaded'],
      }),
    );

    act(() => result.current.setQuery('needle'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(251);
    });
    expect(searchMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        semanticMode: 'keyword',
        filters: expect.objectContaining({ sessionIds: null }),
      }),
      expect.objectContaining({
        origins: [expect.objectContaining({ kind: 'local', sessionIds: null })],
      }),
    );

    searchMock.mockClear();
    act(() => result.current.setProjectSelection([project.projectKey]));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(251);
    });
    expect(searchMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        filters: expect.objectContaining({
          sessionIds: ['loaded', 'outside-sidebar-cache'],
        }),
      }),
      expect.objectContaining({
        origins: [
          expect.objectContaining({
            kind: 'local',
            sessionIds: ['loaded', 'outside-sidebar-cache'],
          }),
        ],
      }),
    );
  });
});

describe('SearchFilterMenu', () => {
  function renderFilterMenu(onSortChange = vi.fn()) {
    return render(
      <SearchFilterMenu
        status="archived"
        agentKind="codex"
        lastActivity="7d"
        matchAll={false}
        onMatchAllChange={vi.fn()}
        projects="all"
        sortBy="activityDesc"
        allKnownProjects={[]}
        activeCount={0}
        lockedProjectKey={null}
        lockedProjectName={null}
        onStatusChange={vi.fn()}
        onAgentKindChange={vi.fn()}
        onLastActivityChange={vi.fn()}
        onProjectsChange={vi.fn()}
        onSortChange={onSortChange}
        onReset={vi.fn()}
        compact
      />,
    );
  }

  it('keeps a single sliders button and reads out the current sort', () => {
    const { container } = renderFilterMenu();
    const buttons = container.querySelectorAll('button');
    expect(buttons.length).toBe(1);
    expect(buttons[0]?.querySelector('.lucide-sliders-horizontal')).not.toBeNull();
    const aria = buttons[0]?.getAttribute('aria-label') ?? '';
    expect(aria).toContain('ccAgent.search.filterAria');
    expect(aria).not.toContain('ccAgent.search.sortAria');
    expect(aria).toContain('ccAgent.search.sort.activityDesc');
  });

  it('reports the current choice of every single-choice submenu', async () => {
    const onSortChange = vi.fn();
    renderFilterMenu(onSortChange);
    fireEvent.keyDown(screen.getByRole('button'), { key: 'Enter' });
    const openSubmenu = async (heading: string) => {
      const name = new RegExp(`^${heading.replaceAll('.', '\\.')}`);
      fireEvent.keyDown(await screen.findByRole('menuitem', { name }), { key: 'ArrowRight' });
      return screen.findByRole('menu', { name });
    };
    const choices = (menu: HTMLElement) =>
      within(menu).getAllByRole('menuitemradio').map((row) => [row.textContent?.split('.').at(-1), row.getAttribute('aria-checked')]);

    expect(choices(await openSubmenu('ccAgent.search.match.label'))).toEqual([['any', 'true'], ['all', 'false']]);
    expect(choices(await openSubmenu('ccAgent.sidebar.filterStatusHeading'))).toEqual([
      ['active', 'false'], ['archived', 'true'], ['all', 'false'],
    ]);
    expect(choices(await openSubmenu('ccAgent.sidebar.filterAgentHeading'))).toEqual([
      ['all', 'false'], ['cc', 'false'], ['codex', 'true'], ['pi', 'false'], ['acp', 'false'],
    ]);
    expect(choices(await openSubmenu('ccAgent.sidebar.filterLastActivityHeading'))).toEqual([
      ['1d', 'false'], ['3d', 'false'], ['7d', 'true'], ['30d', 'false'], ['all', 'false'],
    ]);
    const sort = await openSubmenu('ccAgent.sidebar.filterSortByHeading');
    expect(choices(sort)).toEqual([['relevance', 'false'], ['activityDesc', 'true'], ['activityAsc', 'false']]);
    fireEvent.click(within(sort).getByRole('menuitemradio', { name: 'ccAgent.search.sort.activityAsc' }));
    expect(onSortChange).toHaveBeenCalledWith('activityAsc');
  });
});
