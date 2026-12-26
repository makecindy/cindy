// @vitest-environment jsdom
import { useEffect } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({
  closeShortcut: undefined as (() => boolean) | undefined,
  selection: undefined as ((id: string | null) => void) | undefined,
  visibility: undefined as ((value: { visible: boolean }) => void) | undefined,
  onShellUnmount: undefined as (() => void) | undefined,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/features/right-sidebar/RightSidebarShell', () => ({ RightSidebarShell: (props: { onActiveTabChange?: typeof h.selection }) => {
  h.selection = props.onActiveTabChange;
  useEffect(() => () => { h.onShellUnmount?.(); }, []);
  return <div>Plugin page</div>;
} }));
vi.mock('@/features/right-sidebar/globalTabs', () => ({
  getGlobalTabs: () => [
    { id: 'legacy-panel', kind: 'plugin-view', state: { instanceId: 'legacy', view: 'panel' } },
    { id: 'legacy-main', kind: 'plugin-view', state: { instanceId: 'legacy', view: 'main' } },
    { id: 'g_plugin_view_board', kind: 'plugin-view', state: { instanceId: 'board', resourceViewId: 'board' } },
  ],
  useGlobalTabs: () => [
    { id: 'legacy-panel', kind: 'plugin-view', state: { instanceId: 'legacy', view: 'panel' } },
  ],
  findGlobalTab: () => undefined,
  getActiveGlobalTabId: () => null,
  isGlobalTabDisplayedHere: () => false,
  isGlobalTabId: () => false,
  removeGlobalTab: vi.fn(),
  requestRevealSessionTab: vi.fn(),
  setActiveSidebarSessionId: vi.fn(),
}));
vi.mock('@/features/device-link/useDeviceLinkRemoteProjects', () => ({ useDeviceLinkRemoteProjects() {} }));
vi.mock('@/cindy-brain/ghostPanels', () => ({ ensureGhostPanelsRegistered() {}, useGhostPanelsSync() {} }));
vi.mock('@/lib/makerChatStore', () => ({ makerChatStore: { initGlobalListeners() {} } }));
vi.mock('@/hooks/useAppShortcut', () => ({
  useAppShortcut(id: string, callback: () => boolean) {
    if (id === 'close-tab-or-window') h.closeShortcut = callback;
  },
}));
vi.mock('@/hooks/useCloseWindowShortcut', () => ({ useCloseShortcutShellOwner() {} }));
vi.mock('@/hooks/useLocale', () => ({ useLocale: () => ({ setDisplayLocale() {} }) }));
vi.mock('@/components/ui/toast', () => ({ ToastContainer: () => null }));
vi.mock('@/components/title-bar/WindowControls', () => ({ WindowControls: () => null }));
vi.mock('@/cindy-brain/GhostMediaLightboxHost', () => ({ GhostMediaLightboxHost: () => null }));
vi.mock('@/features/right-sidebar/lib/executeSidebarCommand', () => ({ executeSidebarCommand: vi.fn() }));
import { SidebarTabWindowLayout } from '../SidebarTabWindowLayout';
import { SidebarWindowLayout } from '../SidebarWindowLayout';
import { ensureHydrated, getBucket, importTabSnapshot, patchTabState } from '@/features/right-sidebar/store';
import * as sidebarStore from '@/features/right-sidebar/store';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  clearAllBrowserTabNavigations, consumeBrowserTabNavigation, queueBrowserTabNavigation, settleBrowserTabNavigation,
} from '@/features/right-sidebar/lib/browserTabNavigation';
import { browserWebviewPool } from '@/features/right-sidebar/lib/browserWebviewPool';
import type { SidebarTabWindowAssignmentPayload } from '../../../../shared/sidebarTabWindow';
import type { SecondaryWindowYieldRightSidebarPayload } from '../../../../shared/secondaryWindow';

afterEach(cleanup);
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
