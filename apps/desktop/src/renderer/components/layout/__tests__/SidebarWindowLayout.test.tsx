// @vitest-environment jsdom
import { useEffect } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({
  created: undefined as ((id: string) => void) | undefined,
  selection: undefined as ((id: string | null) => void) | undefined,
  visibility: undefined as ((value: { visible: boolean }) => void) | undefined,
  onShellUnmount: undefined as (() => void) | undefined,
  syncActiveTurnsFromMain: vi.fn(),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/features/right-sidebar/RightSidebarShell', () => ({ RightSidebarShell: (props: { onActiveTabChange?: typeof h.selection; onTabCreated?: typeof h.created }) => {
  h.selection = props.onActiveTabChange;
  h.created = props.onTabCreated;
  useEffect(() => () => { h.onShellUnmount?.(); }, []);
  return <div>Plugin page</div>;
} }));
vi.mock('@/features/right-sidebar/globalTabs', () => ({
  captureSidebarSelection: () => () => true,
  getGlobalTabs: () => [
    { id: 'legacy-panel', kind: 'plugin-view', state: { instanceId: 'legacy', view: 'panel' } },
    { id: 'legacy-main', kind: 'plugin-view', state: { instanceId: 'legacy', view: 'main' } },
    { id: 'g_plugin_view_board', kind: 'plugin-view', state: { instanceId: 'board', resourceViewId: 'board' } },
  ],
  useGlobalTabs: () => [
    { id: 'legacy-panel', kind: 'plugin-view', state: { instanceId: 'legacy', view: 'panel' } },
  ],
  findGlobalTab: () => undefined,
  isGlobalTabId: () => false,
  removeGlobalTab: vi.fn(),
  requestRevealSessionTab: vi.fn(),
  setActiveSidebarSessionId: vi.fn(),
}));
vi.mock('@/features/device-link/useDeviceLinkRemoteProjects', () => ({ useDeviceLinkRemoteProjects() {} }));
vi.mock('@/cindy-brain/ghostPanels', () => ({ ensureGhostPanelsRegistered() {}, useGhostPanelsSync() {} }));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    initGlobalListeners() {},
    syncActiveTurnsFromMain: h.syncActiveTurnsFromMain,
  },
}));
vi.mock('@/hooks/useAppShortcut', () => ({ useAppShortcut() {} }));
vi.mock('@/hooks/useCloseWindowShortcut', () => ({ useCloseShortcutShellOwner() {} }));
vi.mock('@/hooks/useLocale', () => ({ useLocale: () => ({ setDisplayLocale() {} }) }));
vi.mock('@/components/ui/toast', () => ({ ToastContainer: () => null }));
vi.mock('@/components/title-bar/WindowControls', () => ({ WindowControls: () => null }));
vi.mock('@/cindy-brain/GhostMediaLightboxHost', () => ({ GhostMediaLightboxHost: () => null }));
vi.mock('@/features/right-sidebar/lib/executeSidebarCommand', () => ({ executeSidebarCommand: vi.fn() }));
import { SidebarTabWindowLayout } from '../SidebarTabWindowLayout';
import { executeSidebarCommand } from '@/features/right-sidebar/lib/executeSidebarCommand';
import { setActiveSidebarSessionId } from '@/features/right-sidebar/globalTabs';
import type { RsbWindowCommand } from '../../../../shared/rightSidebarWindow';
import { SidebarWindowLayout } from '../SidebarWindowLayout';
import { addTab, ensureHydrated, getBucket, importTabSnapshot, patchTabState } from '@/features/right-sidebar/store';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  clearAllBrowserTabNavigations, consumeBrowserTabNavigation, queueBrowserTabNavigation, settleBrowserTabNavigation,
} from '@/features/right-sidebar/lib/browserTabNavigation';
import { browserWebviewPool } from '@/features/right-sidebar/lib/browserWebviewPool';
import type { SidebarTabWindowAssignmentPayload } from '../../../../shared/sidebarTabWindow';
import type { SecondaryWindowYieldRightSidebarPayload } from '../../../../shared/secondaryWindow';

afterEach(cleanup);

async function showWithPendingContext() {
  const subscribe = () => () => {};
  const context = { sessionId: 'host', available: true, workdir: null, remoteHostId: null };
  let change!: (next: Omit<typeof context, 'workdir'> & { workdir: string | null }) => void;
  const pending = Promise.withResolvers<typeof context>();
  let command!: (value: RsbWindowCommand) => void;
  const getContext = vi.fn(async () => context);
  window.electronAPI = { platform: 'darwin', rightSidebarWindow: {
    getContext, onContextChanged(listener: typeof change) { change = listener; return subscribe(); }, onTabHandoff: subscribe,
    rendererReady: async () => {}, presentationReady: async () => {},
    onCommand(listener: typeof command) { command = listener; return subscribe(); },
    onVisibilityChanged(listener: typeof h.visibility) { h.visibility = listener; return subscribe(); },
  } } as unknown as Window['electronAPI'];
  const execute = vi.mocked(executeSidebarCommand);
  const restore = vi.mocked(setActiveSidebarSessionId);
  execute.mockResolvedValue(undefined);
  await act(async () => { render(<SidebarWindowLayout />); });
  await act(async () => { h.visibility?.({ visible: true }); });
  await act(async () => { h.visibility?.({ visible: false }); });
  getContext.mockReturnValueOnce(pending.promise);
  execute.mockClear();
  restore.mockClear();
  return { command, context, pending, restore, execute, change };
}

it('restores a visible new host before team selection and ignores late commands from the previous host', async () => {
  const { command, context, pending, restore, execute, change } = await showWithPendingContext();
  await act(async () => { h.visibility?.({ visible: true }); pending.resolve(context); });
  const next = { ...context, sessionId: 'next' };
  const team = { type: 'ensure-orca-workers-tab', sessionId: 'next', focusTab: true } as const;
  const stale = { ...team, sessionId: 'host' };
  restore.mockClear();
  await act(async () => {
    change(next);
    command(stale);
    command(team);
    expect(execute).not.toHaveBeenCalled();
  });
  expect(restore).toHaveBeenCalledWith('next', { restoreSelection: true });
  expect(restore.mock.invocationCallOrder[0]).toBeLessThan(execute.mock.invocationCallOrder[0]);
  expect(execute.mock.calls.map(([cmd]) => cmd)).toEqual([team]);
  await act(async () => {
    change({ ...next, workdir: '/other' });
    command(stale);
    command(team);
    expect(execute.mock.calls.map(([cmd]) => cmd)).toEqual([team, team]);
  });
});

it('drops a queued team reveal after a visible host round trip', async () => {
  const { command, context, pending, execute, change } = await showWithPendingContext();
  await act(async () => { h.visibility?.({ visible: true }); pending.resolve(context); });
  await act(async () => {
    change({ ...context, sessionId: 'next' });
    command({ type: 'ensure-orca-workers-tab', sessionId: 'next', focusTab: true });
    change(context);
    change({ ...context, sessionId: 'next' });
  });
  expect(execute).not.toHaveBeenCalled();
});

it.each(['show', 'hide', 'unmount'])('restores before opening a named view and discards stale commands on %s', async action => {
  const { command, context, pending, restore, execute } = await showWithPendingContext();
  const view = { type: 'open-plugin-view', instanceId: 'planner', resourceViewId: 'board' } as const;
  await act(async () => { h.visibility?.({ visible: true }); command(view); });
  expect(execute).not.toHaveBeenCalled();
  if (action === 'unmount') {
    cleanup();
    await act(async () => { pending.resolve(context); command(view); });
    expect(execute).not.toHaveBeenCalled();
    return;
  }
  const hide = action === 'hide';
  if (hide) await act(async () => { h.visibility?.({ visible: false }); });
  await act(async () => { pending.resolve(context); });
  if (hide) await act(async () => { h.visibility?.({ visible: true }); });
  expect(restore).toHaveBeenCalledWith('host', { restoreSelection: true });
  expect(execute).toHaveBeenCalledTimes(hide ? 0 : 1);
  if (!hide) {
    expect(execute.mock.calls[0][0]).toEqual(view);
    expect(restore.mock.invocationCallOrder.at(-1)!).toBeLessThan(execute.mock.invocationCallOrder[0]);
  }
  await act(async () => { command(view); });
  expect(execute).toHaveBeenCalledTimes(hide ? 1 : 2);
});
it.each(['show', 'hide', 'unmount', 'changed host', 'new revision', 'team ended'])('orders explicit team commands after selection restoration on %s', async action => {
  const { command, context, pending, restore, execute } = await showWithPendingContext();
  const team = { type: 'ensure-orca-workers-tab', sessionId: 'host', focusTab: true } as const;
  const passive = { ...team, focusTab: false };
  const terminal = { type: 'open-terminal', sessionId: 'host' } as const;
  await act(async () => {
    h.visibility?.({ visible: true });
    command(passive);
    command(team);
    command(terminal);
  });
  expect(execute.mock.calls.map(([cmd]) => cmd)).toEqual([passive]);
  execute.mockClear();
  if (action === 'team ended') {
    const close = { type: 'close-orca-workers-tab', sessionId: 'host' } as const;
    await act(async () => { command(close); pending.resolve(context); });
    expect(execute.mock.calls.map(([cmd]) => cmd)).toEqual([close, terminal]);
    return;
  }
  if (action === 'unmount') cleanup();
  if (action === 'hide') await act(async () => { h.visibility?.({ visible: false }); });
  if (action === 'new revision') await act(async () => { h.visibility?.({ visible: true }); });
  await act(async () => { pending.resolve(action === 'changed host' ? { ...context, sessionId: 'other' } : context); });
  if (action === 'hide') await act(async () => { h.visibility?.({ visible: true }); });
  if (action !== 'show') {
    expect(execute).not.toHaveBeenCalled();
    return;
  }
  expect(restore).toHaveBeenCalledWith('host', { restoreSelection: true });
  expect(execute.mock.calls.map(([cmd]) => cmd)).toEqual([team, terminal]);
  expect(restore.mock.invocationCallOrder.at(-1)!).toBeLessThan(execute.mock.invocationCallOrder[0]);
  await act(async () => { command(team); });
  expect(execute).toHaveBeenCalledTimes(3);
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

it('waits for host selection restore before executing reveal-session-tab in SidebarWindowLayout', async () => {
  const { command, context, pending, restore, execute, change } = await showWithPendingContext();
  const next = { ...context, sessionId: 'bot-b' };
  const revealCmd = { type: 'reveal-session-tab', sessionId: 'bot-b', tabId: 'dm-1' } as const;

  await act(async () => {
    h.visibility?.({ visible: true });
    command(revealCmd);
  });
  expect(execute).not.toHaveBeenCalled();

  await act(async () => {
    change(next);
    pending.resolve(next);
  });
  expect(restore).toHaveBeenLastCalledWith('bot-b', { restoreSelection: true });
  expect(execute).toHaveBeenCalledWith(revealCmd, undefined, expect.any(Function));
  expect(restore.mock.invocationCallOrder.at(-1)!).toBeLessThan(execute.mock.invocationCallOrder[0]);
});
