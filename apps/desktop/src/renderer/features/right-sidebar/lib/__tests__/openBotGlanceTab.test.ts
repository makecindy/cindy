// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  buckets: new Map<string, {
    hydrated: boolean;
    tabs: Array<{ id: string; kind: string; state: unknown }>;
    activeTabId: string | null;
  }>(),
  setActiveGlobalTabId: vi.fn(),
  requestRightSidebarVisibility: vi.fn(),
}));

function getOrCreateBucket(sessionId: string) {
  let bucket = mocks.buckets.get(sessionId);
  if (!bucket) {
    bucket = { hydrated: true, tabs: [], activeTabId: null };
    mocks.buckets.set(sessionId, bucket);
  }
  return bucket;
}

vi.mock('../../store', () => ({
  ensureHydrated: vi.fn(async (sessionId: string) => {
    const bucket = getOrCreateBucket(sessionId);
    bucket.hydrated = true;
  }),
  getBucket: vi.fn((sessionId: string) => getOrCreateBucket(sessionId)),
  addOrFocusSingletonTab: vi.fn(async (sessionId: string, kind: string, initialState: unknown) => {
    const bucket = getOrCreateBucket(sessionId);
    const existing = bucket.tabs.find((tab) => tab.kind === kind);
    if (existing) {
      bucket.activeTabId = existing.id;
      return existing;
    }
    const created = { id: `${kind}-${sessionId}`, kind, state: initialState };
    bucket.tabs.push(created);
    bucket.activeTabId = created.id;
    return created;
  }),
  patchTabState: vi.fn(async (sessionId: string, tabId: string, updater: (current: unknown) => unknown) => {
    const bucket = getOrCreateBucket(sessionId);
    const tab = bucket.tabs.find((item) => item.id === tabId);
    if (tab) {
      tab.state = updater(tab.state);
    }
  }),
  closeTab: vi.fn(async (sessionId: string, tabId: string) => {
    const bucket = getOrCreateBucket(sessionId);
    const idx = bucket.tabs.findIndex((item) => item.id === tabId);
    if (idx < 0) return;
    bucket.tabs = bucket.tabs.filter((item) => item.id !== tabId);
    if (bucket.activeTabId === tabId) {
      bucket.activeTabId = bucket.tabs[idx]?.id ?? bucket.tabs[idx - 1]?.id ?? null;
    }
  }),
  setActiveTab: vi.fn(async (sessionId: string, tabId: string | null) => {
    const bucket = getOrCreateBucket(sessionId);
    bucket.activeTabId = tabId;
  }),
  subscribe: vi.fn(() => () => undefined),
}));

vi.mock('../../globalTabs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../globalTabs')>();
  return {
    ...actual,
    setActiveGlobalTabId: (...args: unknown[]) => mocks.setActiveGlobalTabId(...args),
  };
});

vi.mock('../sidebarCommands', () => ({
  requestRightSidebarVisibility: (...args: unknown[]) => mocks.requestRightSidebarVisibility(...args),
}));

import {
  ensureBotGlanceOverviewTab,
  openBotGlanceTab,
  resetBotGlanceToOverview,
  toggleBotGlanceTab,
} from '../openBotGlanceTab';
import * as rightSidebarStore from '../../store';
import {
  __resetGlobalTabsForTest,
  addGlobalPluginTab,
  getActiveGlobalTabId,
  setActiveSidebarSessionId,
} from '../../globalTabs';
import {
  __resetTabGroupsForTest,
  DEFAULT_TAB_GROUP,
  getGroupActiveTabId,
  getTabGroup,
  setTabGroup,
} from '../../tabGroups';
import {
  __resetSidebarTabWindowsStateForTest,
  __setSidebarTabWindowsStateForTest,
} from '@/lib/sidebarTabWindowState';

const bot = { id: 'bot-1', name: 'Filo' };

describe('openBotGlanceTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.buckets.clear();
    __resetGlobalTabsForTest();
    __resetSidebarTabWindowsStateForTest();
    __resetTabGroupsForTest();
  });

  it.each([true, false])('targets only the destination selection for a partner open (explicit=%s)', async userInitiated => {
    const { setActiveGlobalTabId } = await vi.importActual<typeof import('../../globalTabs')>('../../globalTabs');
    const activate = (id: string) => setActiveSidebarSessionId(id, { restoreSelection: true });
    const previous = addGlobalPluginTab('calendar')!;
    const destination = addGlobalPluginTab('mail')!;
    activate('partner-b');
    setActiveGlobalTabId(destination.id);
    activate('partner-a');
    setActiveGlobalTabId(previous.id);
    const open = openBotGlanceTab({ sessionId: 'partner-b', bot, selectedTaskId: 'task-b', userInitiated });
    expect(getActiveGlobalTabId()).toBe(previous.id);
    activate('partner-b');
    await open;
    expect(getActiveGlobalTabId()).toBe(userInitiated ? null : destination.id);
    expect(getOrCreateBucket('partner-b').tabs[0]?.state).toMatchObject({ selectedTaskId: 'task-b' });
    activate('partner-a');
    expect(getActiveGlobalTabId()).toBe(previous.id);
  });

  it.each([true, false])('only a targeted partner open supersedes a homepage selection (explicit=%s)', async userInitiated => {
    const { setActiveGlobalTabId } = await vi.importActual<typeof import('../../globalTabs')>('../../globalTabs');
    const activate = (id: string | null) => setActiveSidebarSessionId(id, { restoreSelection: true });
    const previous = addGlobalPluginTab('notes')!;
    const home = addGlobalPluginTab('home')!;
    activate('other');
    setActiveGlobalTabId(previous.id);
    activate(null);
    setActiveGlobalTabId(home.id);
    await openBotGlanceTab({ sessionId: 'target', bot, selectedTaskId: 'nested', userInitiated });
    activate('target');
    expect(getActiveGlobalTabId()).toBe(userInitiated ? null : home.id);
    expect(getOrCreateBucket('target').tabs[0]?.state).toMatchObject({ selectedTaskId: 'nested' });
    activate('other');
    expect(getActiveGlobalTabId()).toBe(previous.id);
  });

  it('keeps the latest partner visible when the previous overview finishes loading', async () => {
    getOrCreateBucket('partner-a').hydrated = false;
    const loading = Promise.withResolvers<void>();
    vi.mocked(rightSidebarStore.ensureHydrated).mockReturnValueOnce(loading.promise);

    const overview = openBotGlanceTab({ sessionId: 'partner-a', bot, selectedTaskId: null });
    await openBotGlanceTab({
      sessionId: 'partner-b',
      bot: { id: 'bot-2', name: 'Mira' },
      selectedTaskId: 'task-b',
    });
    loading.resolve();
    await overview;

    expect(mocks.requestRightSidebarVisibility.mock.calls.map(([, options]) => options.sessionId))
      .toEqual(['partner-a', 'partner-b']);
    expect(getOrCreateBucket('partner-a').tabs[0]?.state).toMatchObject({ botId: bot.id, selectedTaskId: null });
    expect(getOrCreateBucket('partner-b').tabs[0]?.state).toMatchObject({ botId: 'bot-2', selectedTaskId: 'task-b' });
  });

  it('opens an existing glance tab in the right group when View All is clicked', async () => {
    mocks.buckets.set('partner-moved', {
      hydrated: true,
      activeTabId: 'bot-glance-moved',
      tabs: [
        { id: 'bot-glance-moved', kind: 'bot-glance', state: { botId: bot.id, selectedTaskId: 'old-task' } },
        { id: 'terminal-right', kind: 'terminal', state: {} },
      ],
    });
    setTabGroup('bot-glance-moved', 'left');

    await openBotGlanceTab({ sessionId: 'partner-moved', bot, selectedTaskId: null });

    expect(getTabGroup('bot-glance-moved')).toBe(DEFAULT_TAB_GROUP);
    expect(getGroupActiveTabId(DEFAULT_TAB_GROUP, 'partner-moved')).toBe('bot-glance-moved');
    expect(mocks.buckets.get('partner-moved')?.tabs[0]?.state).toMatchObject({ selectedTaskId: null });
    expect(rightSidebarStore.addOrFocusSingletonTab).not.toHaveBeenCalled();
  });

  it('replaces a popped-out glance tab in the right sidebar when View All is clicked', async () => {
    mocks.buckets.set('partner-popped-click', {
      hydrated: true,
      activeTabId: 'bot-glance-popped',
      tabs: [{ id: 'bot-glance-popped', kind: 'bot-glance', state: { botId: bot.id } }],
    });
    __setSidebarTabWindowsStateForTest({
      'bot-glance-popped': { open: true, windowId: 'win-popped', sessionId: 'partner-popped-click' },
    });

    const tabId = await openBotGlanceTab({ sessionId: 'partner-popped-click', bot, selectedTaskId: null });

    expect(rightSidebarStore.closeTab).toHaveBeenCalledWith('partner-popped-click', 'bot-glance-popped');
    expect(tabId).toBe('bot-glance-partner-popped-click');
    expect(getTabGroup(tabId)).toBe(DEFAULT_TAB_GROUP);
    expect(mocks.buckets.get('partner-popped-click')?.tabs).toHaveLength(1);
  });

  it('resets selectedTaskId to overview without opening a collapsed sidebar', async () => {
    mocks.buckets.set('partner-1', {
      hydrated: true,
      activeTabId: 'bot-glance-partner-1',
      tabs: [
        {
          id: 'bot-glance-partner-1',
          kind: 'bot-glance',
          state: {
            botId: 'bot-1',
            botName: 'Filo',
            activeSubTab: 'overview',
            selectedTaskId: 'task-42',
            selectedTaskDeviceId: 'dev-1',
          },
        },
      ],
    });

    await resetBotGlanceToOverview('partner-1');

    const tab = mocks.buckets.get('partner-1')?.tabs[0];
    expect(tab?.state).toMatchObject({
      activeSubTab: 'overview',
      selectedTaskId: null,
      selectedTaskDeviceId: null,
    });
    expect(mocks.requestRightSidebarVisibility).not.toHaveBeenCalled();
  });

  it.each(['channels', 'memory'] as const)(
    'resets %s sub-tab back to overview even when no task is selected',
    async (activeSubTab) => {
      mocks.buckets.set('partner-subtab', {
        hydrated: true,
        activeTabId: 'bot-glance-partner-subtab',
        tabs: [
          {
            id: 'bot-glance-partner-subtab',
            kind: 'bot-glance',
            state: {
              botId: 'bot-1',
              botName: 'Filo',
              activeSubTab,
              selectedTaskId: null,
              selectedTaskDeviceId: null,
            },
          },
        ],
      });

      await resetBotGlanceToOverview('partner-subtab');

      expect(mocks.buckets.get('partner-subtab')?.tabs[0]?.state).toMatchObject({
        activeSubTab: 'overview',
        selectedTaskId: null,
        selectedTaskDeviceId: null,
      });
      expect(mocks.requestRightSidebarVisibility).not.toHaveBeenCalled();

      vi.mocked(rightSidebarStore.patchTabState).mockClear();
      await resetBotGlanceToOverview('partner-subtab');
      expect(rightSidebarStore.patchTabState).not.toHaveBeenCalled();
    },
  );

  it.each(['partner', 'toggle', 'another task'] as const)(
    'keeps the latest selection when clicking %s during explicit tab creation',
    async (action) => {
      const sessionId = 'partner-creating';
      const createIpc = Promise.withResolvers<void>();
      vi.mocked(rightSidebarStore.addOrFocusSingletonTab).mockImplementationOnce(
        async (id, kind, state) => {
          const bucket = getOrCreateBucket(id);
          const tab = { id: 'glance', kind, state };
          bucket.tabs.push(tab);
          bucket.activeTabId = tab.id;
          await createIpc.promise;
          return tab;
        },
      );

      const opening = openBotGlanceTab({
        sessionId, bot, selectedTaskId: 'first', selectedTaskDeviceId: 'remote',
      });
      if (action === 'partner') {
        await resetBotGlanceToOverview(sessionId);
      } else if (action === 'toggle') {
        await toggleBotGlanceTab({ sessionId, bot, rightSidebarCollapsed: false });
      } else {
        await openBotGlanceTab({ sessionId, bot, selectedTaskId: 'second' });
      }
      createIpc.resolve();
      await opening;

      expect(getOrCreateBucket(sessionId).tabs[0]?.state).toMatchObject({
        activeSubTab: 'overview',
        selectedTaskId: action === 'another task' ? 'second' : null,
        selectedTaskDeviceId: null,
      });
    },
  );

  it('preserves task selection made while ensureBotGlanceOverviewTab awaits tab creation IPC', async () => {
    mocks.buckets.set('partner-race', { hydrated: true, tabs: [], activeTabId: null });
    const createIpc = Promise.withResolvers<void>();
    vi.mocked(rightSidebarStore.addOrFocusSingletonTab).mockImplementationOnce(
      async (sessionId: string, kind: string, initialState: unknown) => {
        const bucket = getOrCreateBucket(sessionId);
        const created = { id: `${kind}-${sessionId}`, kind, state: initialState };
        bucket.tabs.push(created);
        bucket.activeTabId = created.id;
        await createIpc.promise;
        return created as never;
      },
    );

    const ensurePromise = ensureBotGlanceOverviewTab({
      sessionId: 'partner-race',
      bot,
    });

    await openBotGlanceTab({
      sessionId: 'partner-race',
      bot,
      selectedTaskId: 'task-race-99',
      selectedTaskDeviceId: 'dev-race',
    });

    createIpc.resolve();
    const createdId = await ensurePromise;

    expect(createdId).toBe('bot-glance-partner-race');
    expect(mocks.buckets.get('partner-race')?.tabs[0]?.state).toMatchObject({
      activeSubTab: 'overview',
      selectedTaskId: 'task-race-99',
      selectedTaskDeviceId: 'dev-race',
    });
  });

  it('creates an overview glance tab when switching to an empty partner bucket without requesting visibility', async () => {
    mocks.buckets.set('partner-empty', { hydrated: false, tabs: [], activeTabId: null });

    const createdId = await ensureBotGlanceOverviewTab({
      sessionId: 'partner-empty',
      bot,
    });

    expect(createdId).toBe('bot-glance-partner-empty');
    expect(mocks.buckets.get('partner-empty')?.tabs[0]?.state).toMatchObject({
      botId: 'bot-1',
      activeSubTab: 'overview',
      selectedTaskId: null,
    });
    expect(mocks.setActiveGlobalTabId).not.toHaveBeenCalled();
    expect(mocks.requestRightSidebarVisibility).not.toHaveBeenCalled();
  });

  it('leaves cloudHome unset on automatic overview creation so the live snapshot can resolve it', async () => {
    mocks.buckets.set('partner-cloud', { hydrated: true, tabs: [], activeTabId: null });

    const createdId = await ensureBotGlanceOverviewTab({
      sessionId: 'partner-cloud',
      bot,
    });

    expect(createdId).toBe('bot-glance-partner-cloud');
    expect(mocks.buckets.get('partner-cloud')?.tabs[0]?.state).not.toHaveProperty('cloudHome');
  });

  it('preserves existing tabs when ensureBotGlanceOverviewTab runs for a partner with tabs', async () => {
    mocks.buckets.set('partner-busy', {
      hydrated: true,
      activeTabId: 'bot-glance-partner-busy',
      tabs: [
        {
          id: 'bot-glance-partner-busy',
          kind: 'bot-glance',
          state: { botId: 'bot-1', activeSubTab: 'overview', selectedTaskId: 'task-9' },
        },
      ],
    });

    const createdId = await ensureBotGlanceOverviewTab({
      sessionId: 'partner-busy',
      bot,
    });

    expect(createdId).toBeNull();
    expect(mocks.buckets.get('partner-busy')?.tabs[0]?.state).toMatchObject({
      selectedTaskId: 'task-9',
    });
  });

  it('seeds an overview tab when all saved partner tabs are popped out or unavailable', async () => {
    mocks.buckets.set('partner-popped', {
      hydrated: true,
      activeTabId: 'term-popped',
      tabs: [{ id: 'term-popped', kind: 'terminal', state: {} }],
    });
    __setSidebarTabWindowsStateForTest({
      'term-popped': { open: true, windowId: 'win-1', sessionId: 'partner-popped' },
    });

    const poppedCreated = await ensureBotGlanceOverviewTab({
      sessionId: 'partner-popped',
      bot,
    });
    expect(poppedCreated).toBe('bot-glance-partner-popped');
    expect(
      mocks.buckets.get('partner-popped')?.tabs.some((tab) => tab.kind === 'bot-glance'),
    ).toBe(true);

    mocks.buckets.set('partner-unavailable', {
      hydrated: true,
      activeTabId: 'subagents-only',
      tabs: [
        { id: 'subagents-only', kind: 'subagents', state: {} },
        { id: 'missing-plugin', kind: 'plugin-task', state: { instanceId: 'gone-plugin' } },
      ],
    });

    const unavailableCreated = await ensureBotGlanceOverviewTab({
      sessionId: 'partner-unavailable',
      bot,
      availabilityInput: {
        remoteHostId: null,
        deviceLinkDeviceId: null,
        subagentsAvailable: false,
      },
    });
    expect(unavailableCreated).toBe('bot-glance-partner-unavailable');
    expect(
      mocks.buckets.get('partner-unavailable')?.tabs.some((tab) => tab.kind === 'bot-glance'),
    ).toBe(true);
  });

  it('moves an existing bot-glance tab back to the default right group when right has no renderable tabs', async () => {
    mocks.buckets.set('partner-left-group', {
      hydrated: true,
      activeTabId: 'term-popped',
      tabs: [
        {
          id: 'bot-glance-left',
          kind: 'bot-glance',
          state: { botId: 'bot-1', activeSubTab: 'overview', selectedTaskId: null },
        },
        { id: 'term-popped', kind: 'terminal', state: {} },
      ],
    });
    setTabGroup('bot-glance-left', 'left');
    __setSidebarTabWindowsStateForTest({
      'term-popped': { open: true, windowId: 'win-1', sessionId: 'partner-left-group' },
    });

    const restoredId = await ensureBotGlanceOverviewTab({
      sessionId: 'partner-left-group',
      bot,
    });

    expect(restoredId).toBe('bot-glance-left');
    expect(getTabGroup('bot-glance-left')).toBe(DEFAULT_TAB_GROUP);
    expect(getGroupActiveTabId(DEFAULT_TAB_GROUP, 'partner-left-group')).toBe('bot-glance-left');
    expect(rightSidebarStore.setActiveTab).toHaveBeenCalledWith(
      'partner-left-group',
      'bot-glance-left',
    );
    expect(rightSidebarStore.addOrFocusSingletonTab).not.toHaveBeenCalled();
    expect(mocks.setActiveGlobalTabId).not.toHaveBeenCalled();
    expect(mocks.requestRightSidebarVisibility).not.toHaveBeenCalled();

    mocks.buckets.set('partner-has-right-tab', {
      hydrated: true,
      activeTabId: 'term-right',
      tabs: [
        {
          id: 'bot-glance-stay-left',
          kind: 'bot-glance',
          state: { botId: 'bot-1', activeSubTab: 'overview', selectedTaskId: null },
        },
        { id: 'term-right', kind: 'terminal', state: {} },
      ],
    });
    setTabGroup('bot-glance-stay-left', 'left');

    const untouched = await ensureBotGlanceOverviewTab({
      sessionId: 'partner-has-right-tab',
      bot,
    });
    expect(untouched).toBeNull();
    expect(getTabGroup('bot-glance-stay-left')).toBe('left');
  });

  it('replaces a popped-out bot-glance tab in the right sidebar without focusing the standalone window', async () => {
    mocks.buckets.set('partner-popped-glance', {
      hydrated: true,
      activeTabId: 'term-popped',
      tabs: [
        {
          id: 'bot-glance-popped-old',
          kind: 'bot-glance',
          state: { botId: 'bot-1', activeSubTab: 'overview', selectedTaskId: 'stale-task' },
        },
        { id: 'term-popped', kind: 'terminal', state: {} },
      ],
    });
    __setSidebarTabWindowsStateForTest({
      'bot-glance-popped-old': {
        open: true,
        windowId: 'win-glance',
        sessionId: 'partner-popped-glance',
      },
      'term-popped': {
        open: true,
        windowId: 'win-term',
        sessionId: 'partner-popped-glance',
      },
    });

    const createdId = await ensureBotGlanceOverviewTab({
      sessionId: 'partner-popped-glance',
      bot,
    });

    expect(rightSidebarStore.closeTab).toHaveBeenCalledWith(
      'partner-popped-glance',
      'bot-glance-popped-old',
    );
    expect(rightSidebarStore.setActiveTab).not.toHaveBeenCalledWith(
      'partner-popped-glance',
      'bot-glance-popped-old',
    );
    expect(createdId).toBe('bot-glance-partner-popped-glance');
    const glanceTabs = mocks.buckets
      .get('partner-popped-glance')
      ?.tabs.filter((tab) => tab.kind === 'bot-glance');
    expect(glanceTabs).toHaveLength(1);
    expect(glanceTabs?.[0]?.id).toBe('bot-glance-partner-popped-glance');
    expect(getTabGroup('bot-glance-partner-popped-glance')).toBe(DEFAULT_TAB_GROUP);
    expect(mocks.setActiveGlobalTabId).not.toHaveBeenCalled();
    expect(mocks.requestRightSidebarVisibility).not.toHaveBeenCalled();
  });

  it('does not focus a popped-out bot-glance tab if closing it is vetoed', async () => {
    mocks.buckets.set('partner-popped-vetoed', {
      hydrated: true,
      activeTabId: null,
      tabs: [
        {
          id: 'bot-glance-vetoed',
          kind: 'bot-glance',
          state: { botId: 'bot-1', activeSubTab: 'overview', selectedTaskId: null },
        },
      ],
    });
    __setSidebarTabWindowsStateForTest({
      'bot-glance-vetoed': {
        open: true,
        windowId: 'win-vetoed',
        sessionId: 'partner-popped-vetoed',
      },
    });
    vi.mocked(rightSidebarStore.closeTab).mockResolvedValueOnce(undefined);

    const result = await ensureBotGlanceOverviewTab({
      sessionId: 'partner-popped-vetoed',
      bot,
    });

    expect(result).toBeNull();
    expect(rightSidebarStore.setActiveTab).not.toHaveBeenCalled();
    expect(rightSidebarStore.addOrFocusSingletonTab).not.toHaveBeenCalled();
  });

  it('passes partnerScope on open and close visibility requests and opens overview from collapsed toggle', async () => {
    mocks.buckets.set('partner-2', {
      hydrated: true,
      activeTabId: 'bot-glance-partner-2',
      tabs: [
        {
          id: 'bot-glance-partner-2',
          kind: 'bot-glance',
          state: { botId: 'bot-1', activeSubTab: 'overview', selectedTaskId: 'stale-task' },
        },
      ],
    });

    await toggleBotGlanceTab({
      sessionId: 'partner-2',
      bot,
      rightSidebarCollapsed: true,
    });

    expect(mocks.buckets.get('partner-2')?.tabs[0]?.state).toMatchObject({
      activeSubTab: 'overview',
      selectedTaskId: null,
    });
    expect(mocks.requestRightSidebarVisibility).toHaveBeenCalledWith('open', {
      sessionId: 'partner-2',
      userInitiated: true,
      partnerScope: true,
    });

    mocks.requestRightSidebarVisibility.mockClear();
    await toggleBotGlanceTab({
      sessionId: 'partner-2',
      bot,
      rightSidebarCollapsed: false,
    });
    expect(mocks.requestRightSidebarVisibility).toHaveBeenCalledWith('close', {
      sessionId: 'partner-2',
      userInitiated: true,
      partnerScope: true,
    });

    mocks.requestRightSidebarVisibility.mockClear();
    await openBotGlanceTab({
      sessionId: 'partner-2',
      bot,
      selectedTaskId: 'task-7',
    });
    expect(mocks.requestRightSidebarVisibility).toHaveBeenCalledWith('open', {
      sessionId: 'partner-2',
      userInitiated: true,
      partnerScope: true,
    });
  });
});
