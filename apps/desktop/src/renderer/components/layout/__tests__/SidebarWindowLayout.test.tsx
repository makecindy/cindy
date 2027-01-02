// @vitest-environment jsdom
import { useEffect } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({
  merge: vi.fn(async () => {}),
  taskEnabled: false,
  fallbackTabs: null as string[] | null,
  activeGlobal: null as string | null,
  closeShortcut: undefined as (() => boolean) | undefined,
  created: undefined as ((id: string) => void) | undefined,
  selection: undefined as ((id: string | null) => void) | undefined,
  visibility: undefined as ((value: { visible: boolean }) => void) | undefined,
  onShellUnmount: undefined as (() => void) | undefined,
  syncActiveTurnsFromMain: vi.fn(),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/features/right-sidebar/RightSidebarShell', () => ({ RightSidebarShell: (props: { onActiveTabChange?: typeof h.selection; onTabCreated?: typeof h.created; topbarTrailing?: React.ReactNode }) => {
  h.selection = props.onActiveTabChange;
  h.created = props.onTabCreated;
  useEffect(() => () => { h.onShellUnmount?.(); }, []);
  return <><div>Plugin page</div>{props.topbarTrailing}</>;
} }));
vi.mock('@/features/right-sidebar/globalTabs', () => ({
  getGlobalTabs: () => h.fallbackTabs?.map(id => ({
    id, kind: 'plugin-view', state: { instanceId: 'board', resourceViewId: 'board' },
  })) ?? [
    { id: 'legacy-panel', kind: 'plugin-view', state: { instanceId: 'legacy', view: 'panel' } },
    { id: 'legacy-main', kind: 'plugin-view', state: { instanceId: 'legacy', view: 'main' } },
    { id: 'g_plugin_view_board', kind: 'plugin-view', state: { instanceId: 'board', resourceViewId: 'board' } },
  ],
  useGlobalTabs: () => [
    { id: 'legacy-panel', kind: 'plugin-view', state: { instanceId: 'legacy', view: 'panel' } },
  ],
  findGlobalTab: () => undefined,
  getActiveGlobalTabId: () => h.activeGlobal,
  isGlobalTabId: (id: string) => id === 'g_plugin_view_board',
  isSidebarSessionActive: () => true,
  setActiveGlobalTabId: (id: string | null) => { h.activeGlobal = id; },
  removeGlobalTab: (id: string) => {
    h.activeGlobal = null;
    if (h.fallbackTabs) h.fallbackTabs = h.fallbackTabs.filter(tab => tab !== id);
  },
  requestRevealSessionTab: vi.fn(),
  setActiveSidebarSessionId: vi.fn(),
}));
vi.mock('@/cindy-brain/useInstalledGhosts', () => ({
  readInstalledGhostsSnapshot: () => [{
    enabled: h.taskEnabled, manifest: { id: 'disabled', name: 'Task', taskView: { html: 'task.html' } },
  }, {
    enabled: true, approval: { state: 'approved' },
    manifest: { id: 'board', name: 'Board', mcpApps: {
      ui: { resources: [{ uri: 'ui://board', file: 'board.html' }], tools: {} },
      host: { views: [{ id: 'board', title: 'Board', resourceUri: 'ui://board', scope: 'global' }] },
    } },
  }],
}));
vi.mock('@/features/device-link/useDeviceLinkRemoteProjects', () => ({ useDeviceLinkRemoteProjects() {} }));
vi.mock('@/cindy-brain/ghostPanels', () => ({ ensureGhostPanelsRegistered() {}, useGhostPanelsSync() {} }));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    initGlobalListeners() {},
    syncActiveTurnsFromMain: h.syncActiveTurnsFromMain,
  },
}));
vi.mock('@/hooks/useAppShortcut', () => ({
  useAppShortcut(id: string, callback: () => boolean) {
    if (id === 'close-tab-or-window') h.closeShortcut = callback;
  },
}));
vi.mock('@/hooks/useCloseWindowShortcut', () => ({ useCloseShortcutShellOwner() {} }));
vi.mock('@/hooks/useLocale', () => ({ useLocale: () => ({ setDisplayLocale() {} }) }));
vi.mock('@/components/ui/toast', () => ({ ToastContainer: () => null }));
vi.mock('@/components/title-bar/WindowControls', () => ({ WindowControls: ({ onClose }: { onClose: () => void }) => <button onClick={onClose}>Close popup</button> }));
vi.mock('@/cindy-brain/GhostMediaLightboxHost', () => ({ GhostMediaLightboxHost: () => null }));
vi.mock('@/features/right-sidebar/lib/executeSidebarCommand', () => ({ executeSidebarCommand: vi.fn() }));
vi.mock('@/features/right-sidebar/lib/mergeSidebarWindowBack', () => ({ mergeSidebarWindowBack: h.merge }));
import { SidebarTabWindowLayout } from '../SidebarTabWindowLayout';
import { SidebarWindowLayout } from '../SidebarWindowLayout';
import { addTab, ensureHydrated, getBucket, importTabSnapshot, patchTabState } from '@/features/right-sidebar/store';
import * as sidebarStore from '@/features/right-sidebar/store';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  clearAllBrowserTabNavigations, consumeBrowserTabNavigation, queueBrowserTabNavigation, settleBrowserTabNavigation,
} from '@/features/right-sidebar/lib/browserTabNavigation';
import { browserWebviewPool } from '@/features/right-sidebar/lib/browserWebviewPool';
import type { SidebarTabWindowAssignmentPayload } from '../../../../shared/sidebarTabWindow';
import type { SecondaryWindowYieldRightSidebarPayload } from '../../../../shared/secondaryWindow';

afterEach(cleanup);
it.each([true, false])('keeps the detached window open through the displayed fallback (pin=%s)', async (pin) => {
  const sessionId = 'detached-close-' + pin;
  const key = 'right-sidebar-pins-v1:' + sessionId;
  const subscribe = () => () => {};
  const closeWindow = vi.fn(async () => {});
  window.electronAPI = { platform: 'darwin', rightSidebarWindow: {
    getContext: async () => ({ available: true, sessionId }), onContextChanged: subscribe, onTabHandoff: subscribe,
    rendererReady: async () => {}, presentationReady: async () => {}, onCommand: subscribe,
    onVisibilityChanged: (listener: typeof h.visibility) => { h.visibility = listener; return () => {}; },
    close: closeWindow,
  } } as unknown as Window['electronAPI'];
  if (pin) localStorage.setItem(key, '["browser"]');
  else h.fallbackTabs = ['alpha', 'beta'];
  importTabSnapshot({
    sessionId, persistable: false, activeTabId: 'files',
    tabs: [
      ...(pin ? [{ id: 'browser', kind: 'web-browser' as const, state: null }] : []),
      { id: 'files', kind: 'file-browser', state: null },
    ],
  });
  const pressClose = () => act(async () => { expect(h.closeShortcut?.()).toBe(true); });
  try {
    await act(async () => { render(<SidebarWindowLayout />); });
    await act(async () => { h.visibility?.({ visible: true }); });
    if (!pin) {
      for (const id of ['files', 'beta', 'alpha']) {
        act(() => h.selection?.(id));
        await pressClose();
        expect(closeWindow).not.toHaveBeenCalled();
        expect(h.activeGlobal).toBe(id === 'files' ? 'beta' : null);
      }
      expect(h.fallbackTabs).toEqual([]);
      act(() => h.selection?.(null));
      await pressClose();
      expect(closeWindow).toHaveBeenCalledOnce();
      return;
    }
    await pressClose();
    expect(h.activeGlobal).toBe('g_plugin_view_board');
    expect(getBucket(sessionId).activeTabId).toBeNull();
    await pressClose();
    expect(h.activeGlobal).toBeNull();
    act(() => h.selection?.('browser'));
    await pressClose();
    expect(closeWindow).not.toHaveBeenCalled();
    expect(getBucket(sessionId).tabs.map((tab) => tab.id)).toEqual(['browser']);
    localStorage.removeItem(key);
    await pressClose();
    expect(getBucket(sessionId).tabs).toHaveLength(0);
    expect(closeWindow).not.toHaveBeenCalled();
    await pressClose();
    expect(closeWindow).toHaveBeenCalledTimes(1);
  } finally {
    h.activeGlobal = null;
    h.fallbackTabs = null;
    localStorage.removeItem(key);
  }
});

it('shows a global page without a task and retains the hidden-window placeholder', async () => {
  const subscribe = () => () => {};
  window.electronAPI = { platform: 'darwin', rightSidebarWindow: {
    getContext: async () => null, onContextChanged: subscribe, onTabHandoff: subscribe,
    rendererReady: async () => {}, presentationReady: async () => {}, onCommand: subscribe,
    onVisibilityChanged: (listener: typeof h.visibility) => { h.visibility = listener; return () => {}; },
  } } as unknown as Window['electronAPI'];
  render(<SidebarWindowLayout />);
  await act(async () => { h.visibility?.({ visible: true }); });
  expect(screen.queryByText('rightSidebar.window.followPlaceholder')).not.toBeNull();
  for (const id of ['legacy-main', 'legacy-panel']) {
    await act(async () => { h.selection?.(id); });
    expect(screen.queryByText('rightSidebar.window.followPlaceholder')).not.toBeNull();
  }
  await act(async () => { h.selection?.('g_plugin_view_board'); });
  expect(screen.queryByText('rightSidebar.window.followPlaceholder')).toBeNull();
  await act(async () => { h.visibility?.({ visible: false }); });
  expect(screen.queryByText('rightSidebar.window.followPlaceholder')).not.toBeNull();
  await act(async () => { h.visibility?.({ visible: true }); });
  expect(screen.queryByText('rightSidebar.window.followPlaceholder')).toBeNull();
  await act(async () => { h.selection?.(null); });
  expect(screen.queryByText('rightSidebar.window.followPlaceholder')).not.toBeNull();
});

it('answers a task-window yield with the detached renderer’s own tab snapshot', async () => {
  const subscribe = () => () => {};
  const snapshot = {
    sessionId: 'remote-detached',
    tabs: [{ id: 'remote-tab', kind: 'web-browser', state: { url: 'https://example.com' } }],
    activeTabId: 'remote-tab',
    persistable: false as const,
  };
  importTabSnapshot(snapshot);
  let requestYield: ((payload: SecondaryWindowYieldRightSidebarPayload) => void) | undefined;
  const handoffToSecondaryWindow = vi.fn(async () => true);
  window.electronAPI = {
    platform: 'darwin',
    rightSidebarWindow: {
      getContext: async () => null,
      onContextChanged: subscribe,
      onTabHandoff: subscribe,
      onYieldToSecondaryWindow: (listener: typeof requestYield) => {
        requestYield = listener;
        return () => {};
      },
      handoffToSecondaryWindow,
      rendererReady: async () => {},
      presentationReady: async () => {},
      onCommand: subscribe,
      onVisibilityChanged: subscribe,
    },
  } as unknown as Window['electronAPI'];

  await act(async () => { render(<SidebarWindowLayout />); });
  requestYield?.({ sessionId: snapshot.sessionId, targetWindowId: 12 });

  expect(handoffToSecondaryWindow).toHaveBeenCalledExactlyOnceWith({
    sessionId: snapshot.sessionId,
    targetWindowId: 12,
    reveal: true,
    snapshot,
  });
});

it.each(['native', 'titlebar', 'shortcut', 'unpinned', 'mixed'])('returns hidden pop-out tabs without deleting them: %s', async (entry) => {
  const sessionId = 'disabled-' + entry;
  const tabId = 'task-' + entry;
  const key = 'right-sidebar-pins-v1:' + sessionId;
  const pins = JSON.stringify(entry === 'unpinned' ? [] : [tabId, 'visible']);
  const tabs = [
    { id: tabId, kind: 'plugin-task', state: { instanceId: 'disabled' } },
    ...(entry === 'mixed' ? [{ id: 'visible', kind: 'web-browser', state: null }] : []),
  ];
  let nativeClose!: () => void;
  const subscribe = () => () => {};
  window.electronAPI = {
    platform: 'win32',
    sidebarTabWindow: {
      getState: async () => ({}), onStateChanged: subscribe, closeForTab: async () => {},
      getAssignment: async () => ({
        windowId: 'popup', sessionId, tabs: tabs.map(tab => ({ sessionId, tabId: tab.id })),
        context: { workdir: null, remoteHostId: null, deviceLinkDeviceId: null },
        handoff: { sessionId, tabs, activeTabId: tabId, persistable: false },
      }),
      onAssigned: subscribe, rendererReady: async () => {}, presentationReady: async () => {},
      onCloseRequested: (listener: () => void) => { nativeClose = listener; return () => {}; },
      onTeardown: subscribe, onVisibilityChanged: subscribe, onLocaleChanged: subscribe,
    },
  } as unknown as Window['electronAPI'];
  localStorage.setItem(key, pins);
  h.merge.mockClear();
  try {
    await act(async () => { render(<SidebarTabWindowLayout />); });
    await act(async () => {
      if (entry === 'titlebar') screen.getByText('Close popup').click();
      else if (entry === 'shortcut') expect(h.closeShortcut?.()).toBe(true);
      else nativeClose();
    });
    expect(h.merge).toHaveBeenCalledTimes(1);
    expect(h.merge.mock.calls[0].slice(0, 2)).toEqual([sessionId, tabId]);
    expect(getBucket(sessionId).tabs).toMatchObject(tabs);
    expect(localStorage.getItem(key)).toBe(pins);
    if (entry === 'native') {
      h.taskEnabled = true;
      await act(async () => { nativeClose(); });
      expect(h.merge).toHaveBeenCalledTimes(1);
      expect(getBucket(sessionId).tabs).toMatchObject(tabs);
    }
  } finally {
    h.taskEnabled = false;
    localStorage.removeItem(key);
  }
});

it('protects a pinned tab in its own window until it is unpinned', async () => {
  const sessionId = 'popout-session';
  const tabId = 'popout-tab';
  const key = 'right-sidebar-pins-v1:' + sessionId;
  const close = vi.spyOn(sidebarStore, 'closeTab').mockResolvedValue(undefined);
  const subscribe = () => () => {};
  window.electronAPI = {
    platform: 'darwin',
    sidebarTabWindow: {
      getState: async () => ({}),
      onStateChanged: subscribe,
      getAssignment: async () => ({
        windowId: 'w-pinned',
        sessionId,
        tabs: [{ sessionId, tabId }],
        context: { workdir: null, remoteHostId: null, deviceLinkDeviceId: null },
        handoff: {
          sessionId,
          tabs: [{ id: tabId, kind: 'web-browser', state: null }],
          activeTabId: tabId,
          persistable: false,
        },
      }),
      onAssigned: subscribe,
      rendererReady: async () => {},
      presentationReady: async () => {},
      onCloseRequested: subscribe,
      onTeardown: subscribe,
      onVisibilityChanged: subscribe,
      onLocaleChanged: subscribe,
    },
  } as unknown as Window['electronAPI'];
  try {
    await act(async () => { render(<SidebarTabWindowLayout />); });
    expect(screen.getByText('Plugin page')).toBeTruthy();
    act(() => h.selection?.(tabId));
    localStorage.setItem(key, JSON.stringify([tabId]));
    expect(h.closeShortcut?.()).toBe(true);
    expect(close).not.toHaveBeenCalled();
    localStorage.removeItem(key);
    await act(async () => { expect(h.closeShortcut?.()).toBe(true); });
    expect(close).toHaveBeenCalledExactlyOnceWith(sessionId, tabId);
  } finally {
    localStorage.removeItem(key);
    close.mockRestore();
  }
});

it('records unpinned tabs closed via the detached window shortcut and protects pinned ones', async () => {
  const sessionId = 'shortcut-record-session';
  const tabId = 'shortcut-record-tab';
  const key = `right-sidebar-pins-v1:${sessionId}`;
  const close = vi.spyOn(sidebarStore, 'closeTab').mockResolvedValue(undefined);
  window.electronAPI = {
    platform: 'darwin',
    rightSidebarWindow: {
      getContext: vi.fn(async () => ({
        sessionId, workdir: '/repo', remoteHostId: null, available: true,
      })),
      onContextChanged: vi.fn(() => () => {}),
      onVisibilityChanged: vi.fn((cb: typeof h.visibility) => { h.visibility = cb; return () => {}; }),
      onCommand: vi.fn(() => () => {}),
      onTabHandoff: vi.fn(() => () => {}),
      rendererReady: vi.fn(async () => {}),
      presentationReady: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    },
  } as unknown as Window['electronAPI'];
  importTabSnapshot({
    sessionId, persistable: false, activeTabId: tabId,
    tabs: [{ id: tabId, kind: 'file-browser', state: null }],
  });
  try {
    await act(async () => { render(<SidebarWindowLayout />); });
    await act(async () => { h.visibility?.({ visible: true }); });
    act(() => h.selection?.(tabId));
    localStorage.setItem(key, JSON.stringify([tabId]));
    expect(h.closeShortcut?.()).toBe(true);
    expect(close).not.toHaveBeenCalled();
    localStorage.removeItem(key);
    await act(async () => { expect(h.closeShortcut?.()).toBe(true); });
    expect(close).toHaveBeenCalledExactlyOnceWith(sessionId, tabId, { recordClosed: true });
  } finally {
    localStorage.removeItem(key);
    close.mockRestore();
  }
});

it('unmounts SidebarTabWindowLayout shell before replying teardown-done', async () => {
  const order: string[] = [];
  h.onShellUnmount = () => order.push('shell-unmounted');
  let triggerTeardown: (() => void) | undefined;
  const subscribe = () => () => {};
  const teardownDone = vi.fn(async () => {
    order.push('teardown-done');
  });
  window.electronAPI = {
    platform: 'darwin',
    sidebarTabWindow: {
      getState: async () => ({}),
      onStateChanged: subscribe,
      focus: async () => {},
      closeForTab: async () => {},
      getAssignment: async () => ({
        windowId: 'w1',
        sessionId: null,
        tabs: [{ tabId: 'legacy-panel', sessionId: null }],
        context: { workdir: null, remoteHostId: null, deviceLinkDeviceId: null },
        handoff: null,
      }),
      onAssigned: subscribe,
      rendererReady: async () => {},
      presentationReady: async () => {},
      mergeBack: async () => {},
      adoptTab: async () => true,
      onCloseRequested: subscribe,
      onTeardown: (cb: () => void) => {
        triggerTeardown = cb;
        return () => {};
      },
      teardownDone,
      onVisibilityChanged: subscribe,
      onLocaleChanged: subscribe,
    },
  } as unknown as Window['electronAPI'];

  try {
    await act(async () => {
      render(<SidebarTabWindowLayout />);
    });
    expect(screen.queryByText('Plugin page')).not.toBeNull();
    expect(teardownDone).not.toHaveBeenCalled();

    await act(async () => {
      triggerTeardown?.();
    });
    expect(screen.queryByText('Plugin page')).toBeNull();
    expect(teardownDone).toHaveBeenCalledOnce();
    expect(order).toEqual(['shell-unmounted', 'teardown-done']);
  } finally {
    h.onShellUnmount = undefined;
  }
});

it('applies the latest popup selection once when the subagent tab arrives late', async () => {
  const sessionId = 'late-popup';
  const tabId = 'late-subagents';
  const assignment = (selectedRunId: string) => ({
    windowId: 'popup', sessionId, tabs: [{ sessionId, tabId }], handoff: null,
    revealTabId: tabId, revealStatePatch: { selectedRunId, selectedProvider: 'acp' },
  });
  let assign!: (payload: ReturnType<typeof assignment>) => void;
  const subscribe = () => () => {};
  window.electronAPI = {
    platform: 'darwin',
    sidebarTabWindow: {
      getAssignment: async () => assignment('first'),
      onAssigned: (listener: typeof assign) => { assign = listener; return () => {}; },
      onStateChanged: subscribe, onVisibilityChanged: subscribe, onLocaleChanged: subscribe,
      onCloseRequested: subscribe, onTeardown: subscribe,
      rendererReady: async () => {}, presentationReady: async () => {},
    },
  } as unknown as Window['electronAPI'];
  await act(async () => { render(<SidebarTabWindowLayout />); });
  await act(async () => { assign(assignment('second')); });
  await act(async () => {
    importTabSnapshot({
      sessionId, activeTabId: tabId, persistable: false,
      tabs: [{ id: tabId, kind: 'subagents', state: { selectedRunId: 'old' } }],
    });
  });
  expect(getBucket(sessionId).tabs[0].state).toMatchObject({ selectedRunId: 'second', selectedProvider: 'acp' });
  await act(async () => { await patchTabState(sessionId, tabId, () => ({ selectedRunId: 'manual' })); });
  expect(getBucket(sessionId).tabs[0].state).toMatchObject({ selectedRunId: 'manual' });
});

it('applies a preview assignment to the hosted browser tab and queues a same-URL reload', async () => {
  const sessionId = 'preview-session';
  const tabId = 'preview-tab';
  const ownerStamp = { dataOwnerId: 'preview-owner', ownerGeneration: 7 };
  const pluginPreview = { instanceId: '_root__taptap-play', slot: 'studio', reload: true as const, ownerStamp };
  const url = 'http://localhost:8792/wall';
  const assignment: SidebarTabWindowAssignmentPayload = {
    windowId: 'popup', sessionId, tabs: [{ sessionId, tabId }],
    context: { workdir: null, remoteHostId: null },
    handoff: { sessionId, activeTabId: tabId, persistable: false, tabs: [{
      id: tabId, kind: 'web-browser', state: {
        url: 'http://localhost:8792/single',
        pluginPreview: { instanceId: pluginPreview.instanceId, dataOwnerId: ownerStamp.dataOwnerId },
      },
    }] },
    revealTabId: tabId, revealStatePatch: { pluginPreviewNavigation: { sessionId, url, pluginPreview } },
  };
  let assign!: (payload: SidebarTabWindowAssignmentPayload) => void;
  const subscribe = () => () => {};
  window.electronAPI = {
    platform: 'darwin',
    sidebarTabWindow: {
      getAssignment: async () => assignment,
      onAssigned: (listener: typeof assign) => { assign = listener; return () => {}; },
      onStateChanged: subscribe, onVisibilityChanged: subscribe, onLocaleChanged: subscribe,
      onCloseRequested: subscribe, onTeardown: subscribe,
      rendererReady: async () => {}, presentationReady: async () => {},
    },
  } as unknown as Window['electronAPI'];
  setDataOwnerGeneration(ownerStamp.dataOwnerId, ownerStamp.ownerGeneration);
  try {
    await act(async () => { render(<SidebarTabWindowLayout />); });
    expect(getBucket(sessionId).tabs[0].state).toMatchObject({ url, pluginPreview: { slot: 'studio' } });
    expect(consumeBrowserTabNavigation(tabId)).toMatchObject({ url, reloadIfSame: true });
    await act(async () => { assign({ ...assignment, handoff: null }); });
    expect(consumeBrowserTabNavigation(tabId)).toMatchObject({ url, reloadIfSame: true });
  } finally {
    clearAllBrowserTabNavigations();
    setDataOwnerGeneration(null, 0);
  }
});

it('keeps live edits across a sibling transfer and repeated focus', async () => {
  const sessionId = 'live-transfer-session';
  const tabId = 'live-transfer-tab';
  const otherId = 'live-transfer-sibling';
  const original = 'http://localhost:8792/original';
  const latest = 'http://localhost:8792/latest';
  const tabs = [{ sessionId, tabId }, { sessionId, tabId: otherId }];
  const assignment = {
    windowId: 'popup', sessionId, tabs,
    context: { workdir: null, remoteHostId: null },
    handoff: { sessionId, activeTabId: otherId, persistable: false, tabs: [
      { id: tabId, kind: 'web-browser', state: { url: original } },
      { id: otherId, kind: 'web-browser', state: { url: original } },
    ] },
  } satisfies SidebarTabWindowAssignmentPayload;
  let assign!: (payload: SidebarTabWindowAssignmentPayload) => void;
  const subscribe = () => () => {};
  window.electronAPI = {
    platform: 'darwin',
    sidebarTabWindow: {
      getAssignment: async () => ({
        ...assignment,
        tabs: [tabs[0]],
        handoff: { ...assignment.handoff, tabs: assignment.handoff.tabs.slice(0, 1) },
      }),
      onAssigned: (listener: typeof assign) => { assign = listener; return () => {}; },
      onStateChanged: subscribe, onVisibilityChanged: subscribe, onLocaleChanged: subscribe,
      onCloseRequested: subscribe, onTeardown: subscribe,
      rendererReady: async () => {}, presentationReady: async () => {},
    },
  } as unknown as Window['electronAPI'];

  await act(async () => { render(<SidebarTabWindowLayout />); });
  await act(async () => { await patchTabState(sessionId, tabId, () => ({ url: latest })); });
  await act(async () => { assign(assignment); });
  await act(async () => { assign({ ...assignment, revealTabId: otherId }); });
  expect(getBucket(sessionId).tabs).toMatchObject([
    { id: tabId, state: { url: latest } },
    { id: otherId, state: { url: original } },
  ]);
});

it('keeps the live edit before adoption echoes and imports a later external transfer of the same id', async () => {
  const sessionId = 'adopt-session';
  const original = { url: 'http://localhost:8792/original' };
  const latest = { url: 'http://localhost:8792/latest' };
  const external = { url: 'http://localhost:8792/external' };
  const first = { id: 'a', kind: 'web-browser', state: original };
  const created = { id: 'c', kind: 'web-browser', state: original };
  const payload = (items: typeof first[]): SidebarTabWindowAssignmentPayload => ({
    windowId: 'popup', sessionId, context: { workdir: null, remoteHostId: null },
    tabs: items.map(item => ({ sessionId, tabId: item.id })),
    handoff: { sessionId, activeTabId: items[0].id, persistable: false, tabs: items },
  });
  let assign!: (payload: SidebarTabWindowAssignmentPayload) => void;
  const adoptTab = vi.fn(async () => true);
  const subscribe = () => () => {};
  let initial = payload([first]);
  window.electronAPI = {
    platform: 'darwin',
    sidebarTabWindow: {
      getAssignment: async () => initial, adoptTab,
      onAssigned: (listener: typeof assign) => { assign = listener; return () => {}; },
      onStateChanged: subscribe, onVisibilityChanged: subscribe, onLocaleChanged: subscribe,
      onCloseRequested: subscribe, onTeardown: subscribe,
      rendererReady: async () => {}, presentationReady: async () => {},
    },
  } as unknown as Window['electronAPI'];
  const state = () => getBucket(sessionId).tabs.find(item => item.id === created.id)?.state;
  await act(async () => { render(<SidebarTabWindowLayout />); });
  await act(async () => {
    await addTab(sessionId, 'web-browser', original, { memoryOnlyTabId: created.id });
    h.created!(created.id);
    await patchTabState(sessionId, created.id, () => latest);
  });
  expect(adoptTab).toHaveBeenCalledWith(expect.objectContaining({ snapshot: { sessionId, tab: created } }));
  expect(state()).toEqual(latest);
  initial = payload([first, created]);
  await act(async () => { assign(initial); });
  expect(state()).toEqual(latest);
  await act(async () => { assign(payload([first])); });
  await act(async () => { assign(payload([first, { ...created, state: external }])); });
  expect(state()).toEqual(external);
  cleanup();
  await act(async () => { render(<SidebarTabWindowLayout />); });
  expect(state()).toEqual(original);
});

it('drops work from the old host when a preview leaves and rejoins a multi-tab popout', async () => {
  const sessionId = 'preview-transfer-session';
  const tabId = 'preview-transfer-tab';
  const otherId = 'preview-transfer-sibling';
  const original = 'http://localhost:8792/original';
  const latest = 'http://localhost:8792/latest';
  const tabs = [{ sessionId, tabId }, { sessionId, tabId: otherId }];
  const assignment: SidebarTabWindowAssignmentPayload = {
    windowId: 'popup', sessionId, tabs,
    context: { workdir: null, remoteHostId: null },
    handoff: { sessionId, activeTabId: otherId, persistable: false, tabs: [
      { id: tabId, kind: 'web-browser', state: { url: original } },
      { id: otherId, kind: 'web-browser', state: { url: original } },
    ] },
  };
  let assign!: (payload: SidebarTabWindowAssignmentPayload) => void;
  const subscribe = () => () => {};
  window.electronAPI = {
    platform: 'darwin',
    sidebarTabWindow: {
      getAssignment: async () => assignment,
      onAssigned: (listener: typeof assign) => { assign = listener; return () => {}; },
      onStateChanged: subscribe, onVisibilityChanged: subscribe, onLocaleChanged: subscribe,
      onCloseRequested: subscribe, onTeardown: subscribe,
      rendererReady: async () => {}, presentationReady: async () => {},
    },
  } as unknown as Window['electronAPI'];
  const release = vi.spyOn(browserWebviewPool, 'release');
  try {
    await act(async () => { render(<SidebarTabWindowLayout />); });
    release.mockClear();
    const departed = queueBrowserTabNavigation(tabId, original, { deferred: true });
    queueBrowserTabNavigation(otherId, original, { reloadIfSame: true });
    await act(async () => { assign({ ...assignment, tabs: [tabs[1]], handoff: null }); });
    expect(release).toHaveBeenCalledExactlyOnceWith(tabId);

    await act(async () => {
      settleBrowserTabNavigation(tabId, departed, true);
      assign({
        ...assignment,
        handoff: {
          sessionId, activeTabId: tabId, persistable: false,
          tabs: [{ id: tabId, kind: 'web-browser', state: { url: latest } }],
        },
      });
    });
    expect(consumeBrowserTabNavigation(tabId)).toBeUndefined();
    expect(consumeBrowserTabNavigation(otherId)).toMatchObject({ url: original, reloadIfSame: true });
    expect(getBucket(sessionId).tabs.find((tab) => tab.id === tabId)?.state).toEqual({ url: latest });
  } finally {
    release.mockRestore();
    clearAllBrowserTabNavigations();
  }
});

it('applies a forwarded preview after the moved-in tab has read its newer saved URL', async () => {
  const sessionId = 'persisted-preview-session';
  const tabId = 'persisted-preview';
  const siblingId = 'persisted-sibling';
  const cached = 'http://localhost:8792/cached';
  const saved = 'http://localhost:8792/saved';
  const ownerStamp = { dataOwnerId: 'preview-owner', ownerGeneration: 8 };
  const pluginPreview = { instanceId: '_root__taptap-play', slot: 'studio', ownerStamp };
  const rows = (url: string) => ({
    activeTabId: siblingId,
    tabs: [
      { id: tabId, kind: 'web-browser', state: {
        url, pluginPreview: { instanceId: pluginPreview.instanceId, slot: pluginPreview.slot, dataOwnerId: ownerStamp.dataOwnerId },
      } },
      { id: siblingId, kind: 'web-browser', state: { url: 'about:blank' } },
    ],
  });
  const tabs = [{ sessionId, tabId }, { sessionId, tabId: siblingId }];
  const assignment: SidebarTabWindowAssignmentPayload = {
    windowId: 'popup', sessionId, tabs, handoff: null,
    context: { workdir: null, remoteHostId: null },
  };
  let assign!: (payload: SidebarTabWindowAssignmentPayload) => void;
  let finishRefresh!: (value: ReturnType<typeof rows>) => void;
  const pending = new Promise<ReturnType<typeof rows>>((resolve) => { finishRefresh = resolve; });
  const list = vi.fn().mockResolvedValueOnce(rows(cached)).mockReturnValueOnce(pending);
  const upsert = vi.fn(async () => {});
  const subscribe = () => () => {};
  window.electronAPI = {
    platform: 'darwin',
    localDb: { rightSidebarTabs: { list, upsert } },
    sidebarTabWindow: {
      getAssignment: async () => assignment,
      onAssigned: (listener: typeof assign) => { assign = listener; return () => {}; },
      onStateChanged: subscribe, onVisibilityChanged: subscribe, onLocaleChanged: subscribe,
      onCloseRequested: subscribe, onTeardown: subscribe,
      rendererReady: async () => {}, presentationReady: async () => {},
    },
  } as unknown as Window['electronAPI'];
  setDataOwnerGeneration(ownerStamp.dataOwnerId, ownerStamp.ownerGeneration);
  try {
    await ensureHydrated(sessionId);
    await act(async () => { render(<SidebarTabWindowLayout />); });
    await act(async () => {
      assign({ ...assignment, tabs: [tabs[1]] });
      assign(assignment);
      assign({
        ...assignment, revealTabId: tabId,
        revealStatePatch: { pluginPreviewNavigation: { sessionId, url: cached, pluginPreview } },
      });
    });
    expect(list).toHaveBeenCalledTimes(2);
    expect(upsert).not.toHaveBeenCalled();
    expect(consumeBrowserTabNavigation(tabId)).toBeUndefined();

    await act(async () => { finishRefresh(rows(saved)); });
    expect(upsert).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      id: tabId, sessionId, state: expect.objectContaining({ url: cached }),
    }));
    expect(consumeBrowserTabNavigation(tabId)).toMatchObject({ url: cached, reloadIfSame: false });
    expect(getBucket(sessionId).tabs.find((tab) => tab.id === tabId)?.state).toMatchObject({ url: cached });
  } finally {
    clearAllBrowserTabNavigations();
    setDataOwnerGeneration(null, 0);
  }
});

it('syncs active turns on mount and hide-to-show transitions in SidebarWindowLayout without double-syncing initial show', async () => {
  h.syncActiveTurnsFromMain.mockClear();
  let onVisibility: ((payload: { visible: boolean }) => void) | undefined;
  const subscribe = () => () => {};
  window.electronAPI = {
    platform: 'darwin',
    rightSidebarWindow: {
      getContext: async () => null,
      onContextChanged: subscribe,
      onTabHandoff: subscribe,
      rendererReady: async () => {},
      presentationReady: async () => {},
      onCommand: subscribe,
      onVisibilityChanged: (listener: typeof onVisibility) => {
        onVisibility = listener;
        return () => {};
      },
    },
  } as unknown as Window['electronAPI'];

  await act(async () => { render(<SidebarWindowLayout />); });
  expect(h.syncActiveTurnsFromMain).toHaveBeenCalledTimes(1);

  await act(async () => { onVisibility?.({ visible: true }); });
  expect(h.syncActiveTurnsFromMain).toHaveBeenCalledTimes(1);

  await act(async () => { onVisibility?.({ visible: false }); });
  expect(h.syncActiveTurnsFromMain).toHaveBeenCalledTimes(1);

  await act(async () => { onVisibility?.({ visible: true }); });
  expect(h.syncActiveTurnsFromMain).toHaveBeenCalledTimes(2);
});

it('syncs active turns when SidebarTabWindowLayout receives an assignment or returns from hidden, not while idle as a spare', async () => {
  h.syncActiveTurnsFromMain.mockClear();
  let assign: ((payload: SidebarTabWindowAssignmentPayload) => void) | undefined;
  let onVisibility: ((payload: { visible: boolean }) => void) | undefined;
  const subscribe = () => () => {};
  window.electronAPI = {
    platform: 'darwin',
    sidebarTabWindow: {
      getState: async () => ({}),
      onStateChanged: subscribe,
      focus: async () => {},
      closeForTab: async () => {},
      getAssignment: async () => null,
      onAssigned: (listener: typeof assign) => {
        assign = listener;
        return () => {};
      },
      onVisibilityChanged: (listener: typeof onVisibility) => {
        onVisibility = listener;
        return () => {};
      },
      onLocaleChanged: subscribe,
      onCloseRequested: subscribe,
      onTeardown: subscribe,
      rendererReady: async () => {},
      presentationReady: async () => {},
    },
  } as unknown as Window['electronAPI'];

  await act(async () => { render(<SidebarTabWindowLayout />); });
  expect(h.syncActiveTurnsFromMain).not.toHaveBeenCalled();

  await act(async () => {
    assign?.({
      windowId: 'w-spare',
      sessionId: null,
      tabs: [{ tabId: 'legacy-panel', sessionId: null }],
      context: { workdir: null, remoteHostId: null },
      handoff: null,
    });
  });
  expect(h.syncActiveTurnsFromMain).toHaveBeenCalledTimes(1);

  await act(async () => { onVisibility?.({ visible: true }); });
  expect(h.syncActiveTurnsFromMain).toHaveBeenCalledTimes(1);

  await act(async () => { onVisibility?.({ visible: false }); });
  await act(async () => { onVisibility?.({ visible: true }); });
  expect(h.syncActiveTurnsFromMain).toHaveBeenCalledTimes(2);
});

it('re-syncs active turns after initial data owner hydration in SidebarWindowLayout', async () => {
  setDataOwnerGeneration(null, 0);
  h.syncActiveTurnsFromMain.mockClear();
  let onVisibility: ((payload: { visible: boolean }) => void) | undefined;
  const subscribe = () => () => {};
  window.electronAPI = {
    platform: 'darwin',
    rightSidebarWindow: {
      getContext: async () => null,
      onContextChanged: subscribe,
      onTabHandoff: subscribe,
      rendererReady: async () => {},
      presentationReady: async () => {},
      onCommand: subscribe,
      onVisibilityChanged: (listener: typeof onVisibility) => {
        onVisibility = listener;
        return () => {};
      },
    },
  } as unknown as Window['electronAPI'];

  try {
    await act(async () => { render(<SidebarWindowLayout />); });
    expect(h.syncActiveTurnsFromMain).toHaveBeenCalledTimes(1);

    await act(async () => { setDataOwnerGeneration('acct-1', 1); });
    expect(h.syncActiveTurnsFromMain).toHaveBeenCalledTimes(2);

    await act(async () => { onVisibility?.({ visible: true }); });
    expect(h.syncActiveTurnsFromMain).toHaveBeenCalledTimes(2);

    await act(async () => { onVisibility?.({ visible: false }); });
    await act(async () => { setDataOwnerGeneration('acct-2', 2); });
    expect(h.syncActiveTurnsFromMain).toHaveBeenCalledTimes(2);

    await act(async () => { onVisibility?.({ visible: true }); });
    expect(h.syncActiveTurnsFromMain).toHaveBeenCalledTimes(3);
  } finally {
    setDataOwnerGeneration(null, 0);
  }
});

it('re-syncs active turns on data owner hydration only after SidebarTabWindowLayout is assigned', async () => {
  setDataOwnerGeneration(null, 0);
  h.syncActiveTurnsFromMain.mockClear();
  let assign: ((payload: SidebarTabWindowAssignmentPayload) => void) | undefined;
  const subscribe = () => () => {};
  window.electronAPI = {
    platform: 'darwin',
    sidebarTabWindow: {
      getState: async () => ({}),
      onStateChanged: subscribe,
      focus: async () => {},
      closeForTab: async () => {},
      getAssignment: async () => null,
      onAssigned: (listener: typeof assign) => {
        assign = listener;
        return () => {};
      },
      onVisibilityChanged: subscribe,
      onLocaleChanged: subscribe,
      onCloseRequested: subscribe,
      onTeardown: subscribe,
      rendererReady: async () => {},
      presentationReady: async () => {},
    },
  } as unknown as Window['electronAPI'];

  try {
    await act(async () => { render(<SidebarTabWindowLayout />); });
    await act(async () => { setDataOwnerGeneration('acct-spare', 1); });
    expect(h.syncActiveTurnsFromMain).not.toHaveBeenCalled();

    setDataOwnerGeneration(null, 0);
    await act(async () => {
      assign?.({
        windowId: 'w-assigned',
        sessionId: null,
        tabs: [{ tabId: 'legacy-panel', sessionId: null }],
        context: { workdir: null, remoteHostId: null },
        handoff: null,
      });
    });
    expect(h.syncActiveTurnsFromMain).toHaveBeenCalledTimes(1);

    await act(async () => { setDataOwnerGeneration('acct-hydrated', 2); });
    expect(h.syncActiveTurnsFromMain).toHaveBeenCalledTimes(2);
  } finally {
    setDataOwnerGeneration(null, 0);
  }
});
