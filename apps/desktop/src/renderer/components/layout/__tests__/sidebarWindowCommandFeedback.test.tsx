// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastContainer } from '@/components/ui/toast';
import { Tooltip } from '@/components/ui/tooltip';
import { _resetStore, getBucket } from '@/features/right-sidebar/store';
import { i18n, i18nReady } from '@/i18n';
import { LOCAL_FILE_ORIGIN } from '@/lib/sessionFileOrigin';
import { getToastSnapshot, toast } from '@/lib/toast';
import { openBackgroundTasksTab } from '@/features/right-sidebar/lib/openBackgroundTasksTab';
import { openPluginTaskTab } from '@/features/right-sidebar/lib/openPluginTaskTab';
import { openSubagentsTab } from '@/features/right-sidebar/lib/openSubagentsTab';
import { createIpcError } from '../../../../shared/ipc-errors';
import type { RsbWindowCommand } from '../../../../shared/rightSidebarWindow';
import { ChatSessionFileProvider } from '../../chat/ChatSessionFileContext';
import { FileSidebarAction } from '../../chat/FileSidebarAction';
import { UserAttachmentChip } from '../../chat/UserAttachmentChip';
import { SidebarWindowLayout } from '../SidebarWindowLayout';

vi.mock('@/features/right-sidebar/RightSidebarShell', () => ({ RightSidebarShell: () => null }));
vi.mock('@/features/device-link/useDeviceLinkRemoteProjects', () => ({ useDeviceLinkRemoteProjects() {} }));
vi.mock('@/cindy-brain/ghostPanels', () => ({ ensureGhostPanelsRegistered() {}, useGhostPanelsSync() {} }));
vi.mock('@/cindy-brain/PluginUiContributions', () => ({
  readPluginUiEntries: () => [],
  PluginUiSlotControls: () => null,
}));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    initGlobalListeners() {},
    syncActiveTurnsFromMain() {},
  },
}));
vi.mock('@/hooks/useAppShortcut', () => ({ useAppShortcut() {} }));
vi.mock('@/hooks/useCloseWindowShortcut', () => ({ useCloseShortcutShellOwner() {} }));
vi.mock('@/hooks/useLocale', () => ({ useLocale: () => ({ setDisplayLocale() {} }) }));
vi.mock('@/components/title-bar/WindowControls', () => ({ WindowControls: () => null }));
vi.mock('@/cindy-brain/GhostMediaLightboxHost', () => ({ GhostMediaLightboxHost: () => null }));
vi.mock('@/features/right-sidebar/globalTabs', () => ({
  getGlobalTabs: () => [],
  setActiveSidebarSessionId: vi.fn(),
  requestRevealSessionTab: vi.fn(),
}));
vi.mock('@/features/right-sidebar/lib/openPluginTaskTab', () => ({ openPluginTaskTab: vi.fn(async () => undefined) }));
vi.mock('@/features/right-sidebar/lib/openPluginUiView', () => ({ openPluginUiView: vi.fn(async () => undefined) }));
vi.mock('@/features/right-sidebar/lib/mailPreview', () => ({
  openMailPreview: vi.fn(async () => undefined),
  openMailCard: vi.fn(async () => undefined),
}));
vi.mock('@/features/right-sidebar/lib/openMediaPreview', () => ({ openMediaPreview: vi.fn(async () => true) }));
vi.mock('@/features/right-sidebar/plugins/orca-workers/actions', () => ({
  ensureOrcaWorkersTab: vi.fn(async () => undefined),
  closeOrcaWorkersTabAfterTeamEnd: vi.fn(async () => undefined),
}));
vi.mock('@/features/right-sidebar/lib/openBackgroundTasksTab', () => ({ openBackgroundTasksTab: vi.fn(async () => undefined) }));
vi.mock('@/features/right-sidebar/lib/openSubagentsTab', () => ({ openSubagentsTab: vi.fn(async () => undefined) }));
vi.mock('@/features/right-sidebar/lib/openTurnReview', () => ({ openTurnReview: vi.fn(async () => undefined) }));
vi.mock('@/features/right-sidebar/lib/openInSidebarBrowser', () => ({
  openPluginPreviewInSidebar: vi.fn(async () => 'opened'),
  openUrlInSidebarBrowser: vi.fn(async () => undefined),
}));

const sessionId = 'pdf-task';
const workingDir = 'C:\\repo';
const targetPath = 'reference\\report.pdf';
const filePath = `${workingDir}\\${targetPath}`;

function limitTabs() {
  return [
    { id: 'pdf-a', kind: 'file-browser', state: { selectedFilePath: 'drafts/report.pdf' } },
    ...Array.from({ length: 18 }, (_, index) => ({
      id: `other-${index}`,
      kind: 'file-browser',
      state: { selectedFilePath: `other-${index}.pdf` },
    })),
    { id: 'follow-up', kind: 'side-chat', state: { sessionId: 'child' } },
  ];
}

function installSenderApi(sendCommand: (request: { command: RsbWindowCommand }) => Promise<'routed' | 'queued'>) {
  vi.stubGlobal('electronAPI', {
    platform: 'win32',
    rightSidebarWindow: { sendCommand },
    fileBrowser: {
      listDir: async () => [],
      readFile: () => new Promise(() => {}),
      startWatch: async () => ({ ok: true }),
      stopWatch: async () => ({ ok: true }),
      onEvent: () => () => {},
    },
    search: { onEvent: () => () => {} },
  });
}

function renderChatFile() {
  render(
    <Tooltip.Provider>
      <ChatSessionFileProvider value={{ sessionId, workingDir, origin: LOCAL_FILE_ORIGIN }}>
        <UserAttachmentChip file={{ name: 'report.pdf', path: filePath }} onOpenTextPreview={vi.fn()} />
        <FileSidebarAction filePath={filePath} name="report.pdf" localPath={filePath} onOpened={vi.fn()} />
      </ChatSessionFileProvider>
      <ToastContainer />
    </Tooltip.Provider>,
  );
}

function installDetachedWindowApi(tabs: ReturnType<typeof limitTabs>) {
  const captured: { command?: (cmd: RsbWindowCommand) => void } = {};
  const upsert = vi.fn(async () => ({ ok: true }));
  const setActive = vi.fn(async () => ({ ok: true }));
  vi.stubGlobal('electronAPI', {
    platform: 'win32',
    rightSidebarWindow: {
      getContext: async () => ({ available: true, sessionId, workdir: workingDir, remoteHostId: null }),
      onContextChanged: () => () => {},
      onTabHandoff: () => () => {},
      onYieldToSecondaryWindow: () => () => {},
      rendererReady: async () => {},
      presentationReady: async () => {},
      onVisibilityChanged: () => () => {},
      onCommand: (listener: (cmd: RsbWindowCommand) => void) => {
        captured.command = listener;
        return () => {};
      },
      onLocaleChanged: () => () => {},
      close: async () => {},
    },
    localDb: {
      rightSidebarTabs: {
        list: async () => ({ tabs, activeTabId: 'follow-up' }),
        upsert,
        setActive,
      },
    },
  });
  return { captured, upsert, setActive };
}

describe('detached sidebar window command feedback', () => {
  let originalLanguage: string;

  beforeEach(async () => {
    await i18nReady;
    originalLanguage = i18n.language;
    await i18n.changeLanguage('zh-CN');
  });

  afterEach(async () => {
    cleanup();
    window.history.replaceState(null, '', '/');
    toast.dismissAll();
    await waitFor(() => expect(getToastSnapshot()).toHaveLength(0));
    _resetStore();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await i18n.changeLanguage(originalLanguage);
  });

  it('shows the tab limit alert in the detached sidebar window when opening a project PDF cannot add a tab', async () => {
    window.history.replaceState(null, '', '/?sidebarWindow=1');
    const tabs = limitTabs();
    const { captured, upsert } = installDetachedWindowApi(tabs);
    render(<SidebarWindowLayout />);
    await waitFor(() => expect(captured.command).toBeTypeOf('function'));

    await act(async () => {
      captured.command!({
        type: 'open-file-browser',
        sessionId,
        relPath: targetPath,
        targetKind: 'file',
      });
    });

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/标签.*上限/);
    expect(alert.textContent).toMatch(/关闭/);
    expect(getBucket(sessionId).tabs).toEqual(tabs);
    expect(getBucket(sessionId).activeTabId).toBe('follow-up');
    expect(upsert).not.toHaveBeenCalled();
  });

  it('shows the tab limit alert for other user-initiated commands routed to the detached window', async () => {
    vi.mocked(openBackgroundTasksTab).mockRejectedValueOnce(
      createIpcError('RIGHT_SIDEBAR_TOO_MANY_TABS', 'session pdf-task already has 20 tabs'),
    );
    window.history.replaceState(null, '', '/?sidebarWindow=1');
    const { captured } = installDetachedWindowApi(limitTabs());
    render(<SidebarWindowLayout />);
    await waitFor(() => expect(captured.command).toBeTypeOf('function'));

    await act(async () => {
      captured.command!({ type: 'open-background-tasks-tab', sessionId });
    });

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/标签.*上限/);
    expect(alert.textContent).toMatch(/关闭/);
  });

  it('shows the tab limit alert for an explicit detached plugin-task navigation', async () => {
    vi.mocked(openPluginTaskTab).mockRejectedValueOnce(
      createIpcError('RIGHT_SIDEBAR_TOO_MANY_TABS', 'session pdf-task already has 20 tabs'),
    );
    window.history.replaceState(null, '', '/?sidebarWindow=1');
    const { captured } = installDetachedWindowApi(limitTabs());
    render(<SidebarWindowLayout />);
    await waitFor(() => expect(captured.command).toBeTypeOf('function'));

    await act(async () => {
      captured.command!({ type: 'open-plugin-task', sessionId, instanceId: 'sim', userInitiated: false, navigate: true });
    });

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/标签.*上限/);
    expect(alert.textContent).toMatch(/关闭/);
    expect(captured.command).toBeTypeOf('function');
  });

  it('keeps background sidebar commands silent when they hit the tab limit', async () => {
    vi.mocked(openSubagentsTab).mockRejectedValueOnce(
      createIpcError('RIGHT_SIDEBAR_TOO_MANY_TABS', 'session pdf-task already has 20 tabs'),
    );
    window.history.replaceState(null, '', '/?sidebarWindow=1');
    const { captured } = installDetachedWindowApi(limitTabs());
    render(<SidebarWindowLayout />);
    await waitFor(() => expect(captured.command).toBeTypeOf('function'));

    await act(async () => {
      captured.command!({
        type: 'open-subagents-tab',
        sessionId,
        focusTab: false,
        revealSidebar: false,
      });
    });

    await waitFor(() => expect(openSubagentsTab).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(getToastSnapshot()).toHaveLength(0);
  });

  it.each([
    ['the chat attachment menu', 'routed'],
    ['the chat attachment menu', 'queued'],
    ['the chat preview sidebar button', 'routed'],
    ['the chat preview sidebar button', 'queued'],
  ] as const)(
    'shows the tab limit alert in the detached window when %s routes the project PDF as %s',
    async (entry, routeResult) => {
      const commands: RsbWindowCommand[] = [];
      installSenderApi(async (request) => {
        commands.push(request.command);
        return routeResult;
      });
      renderChatFile();
      if (entry === 'the chat attachment menu') {
        fireEvent.contextMenu(screen.getByRole('button', { name: 'report.pdf' }));
        fireEvent.click(await screen.findByRole('menuitem', { name: '在文件列表中定位' }));
      } else {
        fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.markdownRenderer.openInSidebarBrowser') }));
      }
      await waitFor(() => expect(commands).toHaveLength(1));
      expect(commands[0]).toMatchObject({
        type: 'open-file-browser',
        sessionId,
        relPath: 'reference/report.pdf',
        targetKind: 'file',
      });
      expect(screen.queryByRole('alert')).toBeNull();

      cleanup();
      _resetStore();
      window.history.replaceState(null, '', '/?sidebarWindow=1');
      const tabs = limitTabs();
      const { captured } = installDetachedWindowApi(tabs);
      render(<SidebarWindowLayout />);
      await waitFor(() => expect(captured.command).toBeTypeOf('function'));

      await act(async () => {
        captured.command!(commands[0]);
      });

      const alert = await screen.findByRole('alert');
      expect(alert.textContent).toMatch(/标签.*上限/);
      expect(alert.textContent).toMatch(/关闭/);
      expect(getBucket(sessionId).tabs).toEqual(tabs);
      expect(getBucket(sessionId).activeTabId).toBe('follow-up');
    },
  );
});
