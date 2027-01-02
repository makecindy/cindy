// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';

const bucket = vi.hoisted(() => vi.fn(() => ({
  tabs: [{ id: 'review-1', kind: 'review' }],
  activeTabId: 'review-1',
})));

const installedGhosts = vi.hoisted(() => vi.fn(() => [
  {
    manifest: { id: 'alpha', name: 'Alpha', panel: { html: 'p.html', title: 'Alpha Panel' } },
    enabled: true,
  },
]));
const globalTabsMock = vi.hoisted(() => vi.fn(() => [
  { id: 'global-1', kind: 'plugin-view', state: { instanceId: 'alpha' } },
]));
const poppedOutMock = vi.hoisted(() => vi.fn(() => false));

vi.mock('@/cindy-brain/useInstalledGhosts', () => ({
  readInstalledGhostsSnapshot: installedGhosts,
}));
vi.mock('@/lib/sidebarTabWindowState', () => ({
  isTabPoppedOut: poppedOutMock,
}));
vi.mock('../../globalTabs', () => ({
  captureSidebarSelection: vi.fn(() => () => true),
  getActiveGlobalTabId: vi.fn(() => null),
  getGlobalTabs: globalTabsMock,
  isGlobalTabCapableGhost: vi.fn((ghost: { enabled?: boolean }) => ghost.enabled !== false),
  requestRevealSessionTab: vi.fn(),
}));
vi.mock('../detachedSidebarRouting', () => ({ routeSidebarCommand: vi.fn(async () => 'attached') }));
vi.mock('../sidebarCommands', () => ({ requestRightSidebarVisibility: vi.fn() }));
vi.mock('../../store', () => ({
  patchTabState: vi.fn(async () => undefined),
  ensureHydrated: vi.fn(async () => undefined),
  refreshSessionFromDb: vi.fn(async () => undefined),
  setActiveTab: vi.fn(async () => undefined),
  addOrFocusSingletonTab: vi.fn(async (_sessionId: string, kind: string) => ({
    id: `${kind}-1`,
    kind,
    state: null,
  })),
  closeTab: vi.fn(async () => undefined),
  getBucket: bucket,
}));
vi.mock('../openInSidebarBrowser', () => ({
  openPluginPreviewInSidebar: vi.fn(async () => 'opened'),
  openUrlInSidebarBrowser: vi.fn(async () => undefined),
}));
vi.mock('../openPluginTaskTab', () => ({
  openPluginTaskTab: vi.fn(async () => undefined),
}));
vi.mock('../openPluginUiView', () => ({ openPluginUiView: vi.fn(async () => undefined) }));
vi.mock('../openInSidebarFileBrowser', () => ({
  openDirInSidebarFileBrowser: vi.fn(async () => undefined),
  openExternalFileInSidebarFileBrowser: vi.fn(async () => undefined),
  openFileInSidebarFileBrowser: vi.fn(async () => undefined),
}));
vi.mock('../openBackgroundTasksTab', () => ({
  openBackgroundTasksTab: vi.fn(async () => undefined),
}));
vi.mock('../openSubagentsTab', () => ({
  openSubagentsTab: vi.fn(async () => undefined),
}));
vi.mock('../openMediaPreview', () => ({ openMediaPreview: vi.fn(async () => true) }));
vi.mock('../../plugins/orca-workers/actions', () => ({
  ensureOrcaWorkersTab: vi.fn(async () => undefined),
  closeOrcaWorkersTabAfterTeamEnd: vi.fn(async () => undefined),
}));

import { captureSidebarSelection, getActiveGlobalTabId, requestRevealSessionTab } from '../../globalTabs';
import { addOrFocusSingletonTab, closeTab, ensureHydrated, getBucket } from '../../store';
import {
  closeOrcaWorkersTabAfterTeamEnd,
  ensureOrcaWorkersTab,
} from '../../plugins/orca-workers/actions';
import { executeSidebarCommand } from '../executeSidebarCommand';
import { openPluginTaskTab } from '../openPluginTaskTab';
import { openPluginUiView } from '../openPluginUiView';
import {
  openDirInSidebarFileBrowser,
  openExternalFileInSidebarFileBrowser,
  openFileInSidebarFileBrowser,
} from '../openInSidebarFileBrowser';
import { openPluginPreviewInSidebar, openUrlInSidebarBrowser } from '../openInSidebarBrowser';
import { openBackgroundTasksTab } from '../openBackgroundTasksTab';
import { openSubagentsTab } from '../openSubagentsTab';
import { openMediaPreview } from '../openMediaPreview';

describe('executeSidebarCommand', () => {
  const getContext = vi.fn();
  beforeEach(() => {
    vi.clearAllMocks();
    bucket.mockReset();
    installedGhosts.mockReturnValue([
      {
        manifest: { id: 'alpha', name: 'Alpha', panel: { html: 'p.html', title: 'Alpha Panel' } },
        enabled: true,
      },
    ]);
    globalTabsMock.mockReturnValue([
      { id: 'global-1', kind: 'plugin-view', state: { instanceId: 'alpha' } },
    ]);
    poppedOutMock.mockReturnValue(false);
    getContext.mockResolvedValue({ available: true, sessionId: 's1', deviceLinkDeviceId: null });
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { rightSidebarWindow: { getContext } } });
  });

  const review = {
    type: 'open-turn-review' as const, sessionId: 'worker', hostSessionId: 'lead', changeSetIds: ['change'], requestNonce: 1,
  };

  it('reveals the change card review in the host session over its restored global page', async () => {
    await executeSidebarCommand(review, undefined, id => id === 'lead');
    expect(addOrFocusSingletonTab).toHaveBeenCalledWith('lead', 'review', null);
    expect(requestRevealSessionTab).toHaveBeenCalledExactlyOnceWith('lead', 'review-1');
  });

  it('passes target guard into openBackgroundTasksTab without duplicating reveal', async () => {
    let selectionCurrent = true;
    vi.mocked(captureSidebarSelection).mockReturnValueOnce(() => selectionCurrent);
    await executeSidebarCommand({ type: 'open-background-tasks-tab', sessionId: 's1' }, undefined, id => id === 's1');
    const opts = vi.mocked(openBackgroundTasksTab).mock.calls[0]?.[1] as { isTargetCurrent?: (sessionId: string) => boolean };
    expect(requestRevealSessionTab).not.toHaveBeenCalled();
    expect(opts.isTargetCurrent?.('s1')).toBe(true);
    selectionCurrent = false;
    expect(opts.isTargetCurrent?.('s1')).toBe(false);
  });

  it('does not reveal after the user changes selection or the host goes away', async () => {
    let current = true;
    vi.mocked(captureSidebarSelection).mockReturnValueOnce(() => current);
    const pending = executeSidebarCommand(review);
    current = false;
    await pending;
    await executeSidebarCommand(review, undefined, () => false);
    expect(requestRevealSessionTab).not.toHaveBeenCalled();
  });

  it('opens the global named resource in the actual sidebar renderer', async () => {
    await executeSidebarCommand({ type: 'open-plugin-view', instanceId: 'sim', resourceViewId: 'board', resourceInput: { selected: 'one' } });
    expect(openPluginUiView).toHaveBeenCalledWith('sim', 'board', null, { selected: 'one' });
    expect(ensureHydrated).not.toHaveBeenCalled();
  });

  it('hands the selected frame to the detached sidebar without routing it back', async () => {
    const preview = { kind: 'video' as const, name: 'clip.mp4', src: 'cindy-media://blobs/clip.mp4', time: 2.5 };
    await executeSidebarCommand({ type: 'open-media-preview', sessionId: 's1', preview });
    expect(openMediaPreview).toHaveBeenCalledExactlyOnceWith('s1', preview, true);
  });

  it.each([true, false, undefined])('preserves plugin task intent, defaulting old commands to passive: %s', async (userInitiated) => {
    await executeSidebarCommand({ type: 'open-plugin-task', sessionId: 's1', instanceId: 'sim', userInitiated });
    expect(openPluginTaskTab).toHaveBeenCalledWith('s1', 'sim', { userInitiated: userInitiated === true });
  });
  it('passes the original usage event into task-tab acceptance', async () => {
    const usageActivation = { eventId: '78b1bb39-21ef-46fd-b525-5c38ab3ea4dc', instanceId: 'sim',
      kind: 'task-view' as const, source: 'user' as const, revision: 'd11380ed-5774-459d-b93e-b7ab6779c18f',
      owner: { dataOwnerId: 'owner', ownerGeneration: 1 } };
    await executeSidebarCommand({ type: 'open-plugin-task', sessionId: 's1', instanceId: 'sim', userInitiated: true, usageActivation });
    expect(openPluginTaskTab).toHaveBeenCalledExactlyOnceWith('s1', 'sim', { userInitiated: true, usageActivation });
  });

  it('passes plugin preview reuse through the detached command executor', async () => {
    const pluginPreview = { instanceId: 'sim', ownerStamp: { dataOwnerId: 'owner', ownerGeneration: 1 }, reuseExisting: true as const };
    await executeSidebarCommand({ type: 'open-web-browser', sessionId: 's1', url: 'https://example.com/', pluginPreview });
    expect(openPluginPreviewInSidebar).toHaveBeenCalledWith('s1', 'https://example.com/', pluginPreview, {
      forwarded: true,
      isRevealCurrent: expect.any(Function),
    });
  });

  it('keeps the detached receiver context live through remote preview delivery', async () => {
    const pluginPreview = { instanceId: 'sim', ownerStamp: { dataOwnerId: 'owner', ownerGeneration: 1 }, remoteCard: 'relay' as const };
    let activeSession = 's1';
    const deliver = vi.mocked(openPluginPreviewInSidebar);
    await executeSidebarCommand({ type: 'open-web-browser', sessionId: 's1', url: 'http://127.0.0.1:5555/relay/', pluginPreview },
      undefined, (sessionId) => sessionId === activeSession);
    const delivery = deliver.mock.calls[0][3];
    expect(delivery?.forwarded).toBe(true);
    expect(delivery?.isCurrent?.()).toBe(true);
    expect(delivery?.isRevealCurrent?.()).toBe(true);
    activeSession = 's2';
    expect(delivery?.isCurrent?.()).toBe(false);
    expect(delivery?.isRevealCurrent?.()).toBe(false);
  });

  it('dispatches every command kind to the current renderer host implementation', async () => {
    const searchJump = {
      kind: 'conversation-search' as const,
      sessionId: 'worker-1',
      messageId: 'message-1',
      messageClientId: 'message-1',
    };
    await executeSidebarCommand({ type: 'open-terminal', sessionId: 's1' });
    await executeSidebarCommand({
      type: 'open-web-browser',
      sessionId: 's1',
      url: 'https://example.com/',
    });
    await executeSidebarCommand({
      type: 'open-file-browser',
      sessionId: 's1',
      relPath: 'src',
      targetKind: 'directory',
    });
    await executeSidebarCommand({
      type: 'open-file-browser',
      sessionId: 's1',
      relPath: 'src/App.tsx',
      targetKind: 'file',
    });
    await executeSidebarCommand({
      type: 'open-file-browser',
      sessionId: 's1',
      absPath: 'C:\\tmp\\note.md',
      targetKind: 'external-file',
    });
    await executeSidebarCommand({
      type: 'ensure-orca-workers-tab',
      sessionId: 's1',
      focusWorkerSessionId: 'worker-1',
      searchJump,
      focusTab: false,
    });
    await executeSidebarCommand({ type: 'close-orca-workers-tab', sessionId: 's1' });
    await executeSidebarCommand({
      type: 'open-subagents-tab',
      sessionId: 's1',
      focusRunId: 'shared-native-id',
      focusProvider: 'codex',
      focusTab: true,
      revealSidebar: true,
    });

    expect(ensureHydrated).toHaveBeenCalledWith('s1');
    expect(addOrFocusSingletonTab).toHaveBeenCalledWith('s1', 'terminal');
    expect(requestRevealSessionTab).toHaveBeenCalledWith('s1', 'terminal-1');
    expect(openUrlInSidebarBrowser).toHaveBeenCalledWith('s1', 'https://example.com/', {
      isRevealCurrent: expect.any(Function),
    });
    expect(openDirInSidebarFileBrowser).toHaveBeenCalledWith('s1', 'src');
    expect(openFileInSidebarFileBrowser).toHaveBeenCalledWith('s1', 'src/App.tsx');
    expect(openExternalFileInSidebarFileBrowser).toHaveBeenCalledWith('s1', 'C:\\tmp\\note.md');
    expect(ensureOrcaWorkersTab).toHaveBeenCalledWith('s1', {
      focusWorkerSessionId: 'worker-1',
      searchJump,
      focusTab: false,
    });
    expect(closeOrcaWorkersTabAfterTeamEnd).toHaveBeenCalledWith('s1');
    expect(openSubagentsTab).toHaveBeenCalledWith('s1', {
      focusRunId: 'shared-native-id',
      focusProvider: 'codex',
      focusTab: true,
      revealSidebar: true,
      userInitiated: false,
    });
  });

  it('reveals Review over the restored global selection in its group', async () => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    vi.mocked(getActiveGlobalTabId).mockReturnValueOnce('global-1');
    await executeSidebarCommand({ type: 'toggle-review-tab', sessionId: 's1' });
    expect(closeTab).not.toHaveBeenCalled();
    expect(requestRevealSessionTab).toHaveBeenCalledWith('s1', 'review-1');
  });

  it('closes Review when the same-group global plugin is disabled or popped out', async () => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    installedGhosts.mockReturnValue([
      {
        manifest: { id: 'alpha', name: 'Alpha', panel: { html: 'p.html', title: 'Alpha Panel' } },
        enabled: false,
      },
    ]);
    vi.mocked(getActiveGlobalTabId).mockReturnValueOnce('global-1');
    await executeSidebarCommand({ type: 'toggle-review-tab', sessionId: 's1' });
    expect(closeTab).toHaveBeenCalledWith('s1', 'review-1');

    vi.clearAllMocks();
    installedGhosts.mockReturnValue([
      {
        manifest: { id: 'alpha', name: 'Alpha', panel: { html: 'p.html', title: 'Alpha Panel' } },
        enabled: true,
      },
    ]);
    poppedOutMock.mockReturnValue(true);
    vi.mocked(getActiveGlobalTabId).mockReturnValueOnce('global-1');
    await executeSidebarCommand({ type: 'toggle-review-tab', sessionId: 's1' });
    expect(closeTab).toHaveBeenCalledWith('s1', 'review-1');
  });

  it('honors a newer selection while the terminal opens in the same session', async () => {
    let current = true;
    vi.mocked(captureSidebarSelection).mockReturnValueOnce(() => current);
    vi.mocked(addOrFocusSingletonTab).mockImplementationOnce(async () => {
      current = false;
      return { id: 'terminal-1', kind: 'terminal', state: null };
    });
    await executeSidebarCommand({ type: 'open-terminal', sessionId: 's1' }, undefined, () => true);
    expect(addOrFocusSingletonTab).toHaveBeenCalledWith('s1', 'terminal');
    expect(requestRevealSessionTab).not.toHaveBeenCalled();
  });

  it('keeps Review when the detached host is still hidden', async () => {
    getContext.mockResolvedValue({ available: true, sessionId: 's1', deviceLinkDeviceId: 'paired-device' });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    await executeSidebarCommand({ type: 'toggle-review-tab', sessionId: 's1' });
    expect(getBucket).toHaveBeenCalledWith('s1');
    expect(closeTab).not.toHaveBeenCalled();
    expect(addOrFocusSingletonTab).toHaveBeenCalledWith('s1', 'review', null);
  });

  it('ignores a forwarded Review toggle before task ownership is known', async () => {
    getContext.mockResolvedValue({ available: true, sessionId: 's1', deviceLinkDeviceId: undefined });
    await executeSidebarCommand({ type: 'toggle-review-tab', sessionId: 's1' });
    expect(ensureHydrated).not.toHaveBeenCalled();
    expect(closeTab).not.toHaveBeenCalled();
    expect(addOrFocusSingletonTab).not.toHaveBeenCalled();
  });

  it('hides Review only after the detached host is already visible', async () => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    await executeSidebarCommand({ type: 'toggle-review-tab', sessionId: 's1' });
    expect(closeTab).toHaveBeenCalledWith('s1', 'review-1');
    expect(addOrFocusSingletonTab).not.toHaveBeenCalled();
  });

  it('skips revealing a terminal after the detached receiver switches away', async () => {
    let current = true;
    vi.mocked(addOrFocusSingletonTab).mockImplementationOnce(async () => {
      current = false;
      return { id: 'terminal-1', kind: 'terminal', state: null };
    });
    await executeSidebarCommand({ type: 'open-terminal', sessionId: 's1' }, undefined, () => current);
    expect(requestRevealSessionTab).not.toHaveBeenCalled();
  });

  it('forwards optional bash focus hints on open-background-tasks-tab and leaves legacy calls unchanged', async () => {
    await executeSidebarCommand({
      type: 'open-background-tasks-tab',
      sessionId: 's1',
      focusTaskId: 'wf-1',
    });
    expect(openBackgroundTasksTab).toHaveBeenLastCalledWith('s1', {
      focusTaskId: 'wf-1',
      isTargetCurrent: expect.any(Function),
    });

    await executeSidebarCommand({
      type: 'open-background-tasks-tab',
      sessionId: 's1',
      focusTaskId: 'bash-1',
      focusTaskKind: 'bash',
      focusTaskTitle: 'Build',
      focusTaskCommand: 'pnpm build',
    });
    expect(openBackgroundTasksTab).toHaveBeenLastCalledWith('s1', {
      focusTaskId: 'bash-1',
      focusTaskKind: 'bash',
      focusTaskTitle: 'Build',
      focusTaskCommand: 'pnpm build',
      isTargetCurrent: expect.any(Function),
    });
  });

  it('refreshes from db when missing and reveals target tab on reveal-session-tab', async () => {
    const { refreshSessionFromDb, setActiveTab } = await import('../../store');
    let tabs = [{ id: 'review-1', kind: 'review' }];
    bucket.mockImplementation(() => ({ tabs, activeTabId: 'review-1' }));
    vi.mocked(refreshSessionFromDb).mockImplementationOnce(async () => {
      tabs = [...tabs, { id: 'dm-1', kind: 'dm-thread' }];
    });

    await executeSidebarCommand({ type: 'reveal-session-tab', sessionId: 'bot-b', tabId: 'dm-1' });
    expect(refreshSessionFromDb).toHaveBeenCalledWith('bot-b');
    expect(setActiveTab).toHaveBeenCalledWith('bot-b', 'dm-1');
    expect(requestRevealSessionTab).toHaveBeenCalledWith('bot-b', 'dm-1');
  });

  it('skips revealing on reveal-session-tab when selection changes while awaiting refresh', async () => {
    const { refreshSessionFromDb, setActiveTab } = await import('../../store');
    let current = true;
    vi.mocked(captureSidebarSelection).mockReturnValueOnce(() => current);
    let tabs = [{ id: 'review-1', kind: 'review' }];
    bucket.mockImplementation(() => ({ tabs, activeTabId: 'review-1' }));
    let finishRefresh!: () => void;
    vi.mocked(refreshSessionFromDb).mockImplementationOnce(() => new Promise<void>((resolve) => {
      finishRefresh = () => {
        tabs = [...tabs, { id: 'dm-1', kind: 'dm-thread' }];
        resolve();
      };
    }));

    const commandPromise = executeSidebarCommand(
      { type: 'reveal-session-tab', sessionId: 'bot-b', tabId: 'dm-1' },
      undefined,
      () => true,
    );
    await vi.waitFor(() => expect(refreshSessionFromDb).toHaveBeenCalledWith('bot-b'));
    current = false;
    finishRefresh();
    await commandPromise;
    expect(setActiveTab).not.toHaveBeenCalled();
    expect(requestRevealSessionTab).not.toHaveBeenCalled();
  });
});
