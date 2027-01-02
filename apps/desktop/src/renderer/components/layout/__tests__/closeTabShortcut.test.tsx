// @vitest-environment jsdom
import { useEffect, type PropsWithChildren } from 'react';
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate, useOutletContext } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DesktopInstalledGhost } from '../../../../shared/ghost';
import { createDefaultLayout, ensureTabGroupPane, tabGroupPanelKind } from '../../../../shared/layoutTree';
import { installedGhostStoragePart } from '../../../../shared/pluginIdentity';
import type { SidebarTabWindowOpenRequest } from '../../../../shared/sidebarTabWindow';

const noopUnsubscribe = () => () => {};
const emptyArray: never[] = [];

const boardGhost: DesktopInstalledGhost = {
  dir: '/plugins/board',
  enabled: true,
  approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
  manifest: {
    schemaVersion: 2,
    id: 'board',
    name: 'Board',
    version: '1.0.0',
    kind: 'chip',
    entry: 'index.js',
    panel: { html: 'panel.html', title: 'Board' },
  },
};
const boardInstanceId = installedGhostStoragePart(boardGhost);

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: PropsWithChildren) => children,
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(async () => false) }),
}));

vi.mock('@/components/sidebar/Sidebar', () => ({ Sidebar: () => null }));
vi.mock('@/components/layout/ChromeActions', () => ({ ChromeActions: () => null }));
vi.mock('@/components/layout/BrowserWebviewPool', () => ({ BrowserWebviewPool: () => null }));
vi.mock('@/components/layout/GlobalDropImportListener', () => ({ GlobalDropImportListener: () => null }));
vi.mock('@/components/layout/CredentialStoreBanner', () => ({ CredentialStoreBanner: () => null }));
vi.mock('@/components/layout/AgentNetCredentialsBanner', () => ({ AgentNetCredentialsBanner: () => null }));
vi.mock('@/components/layout/SwipeNavigationIndicator', () => ({ SwipeNavigationIndicator: () => null }));
vi.mock('@/components/title-bar/WindowControls', () => ({ WindowControls: () => null }));
vi.mock('@/components/feishuBot/FeishuConflictDialogHost', () => ({ FeishuConflictDialogHost: () => null }));
vi.mock('@/components/auth/LegalTermsUpdateGate', () => ({ LegalTermsUpdateGate: () => null }));
vi.mock('@/components/auth/legalTermsGateState', () => ({ useLegalTermsGateBlocking: () => false }));
vi.mock('@/components/performance-trace/PerformanceTrace', () => ({
  PerformanceTrace: () => null,
  openPerformanceTrace: vi.fn(),
}));
vi.mock('@/components/sidebar/UpdateBanner', () => ({ FloatingUpdateBanner: () => null }));
vi.mock('@/components/ui/toast', () => ({ ToastContainer: () => null }));
vi.mock('@/cindy-brain/GhostMediaLightboxHost', () => ({ GhostMediaLightboxHost: () => null }));
vi.mock('@/cindy-brain/ghostPanels', () => ({
  ensureGhostPanelsRegistered: () => {},
  useGhostPanelsSync: () => {},
}));
vi.mock('@/cindy-brain/PluginUiContributions', () => ({
  usePluginUiWindowCandidates: () => ({ settings: emptyArray, sidebarSections: emptyArray, titlebarEntries: emptyArray }),
  readPluginUiEntries: () => emptyArray,
  PluginUiSlotControls: () => null,
}));
vi.mock('@/layout/PanelDragController', () => ({ PanelDragController: () => null }));
vi.mock('@/features/right-sidebar/TabDragController', () => ({ TabDragController: () => null }));
vi.mock('@/features/right-sidebar/plugins/terminal/TerminalTabBody', () => ({
  TerminalTabBody: () => <div className="xterm"><textarea aria-label="Terminal input" /></div>,
}));
vi.mock('@/features/right-sidebar/plugins/review/ReviewTabBody', () => ({
  ReviewTabBody: () => <div>Review Body</div>,
}));
vi.mock('@/features/right-sidebar/plugins/plugin-view/PluginViewTabBody', () => ({
  PluginViewTabBody: () => <div>Plugin Body</div>,
}));
vi.mock('@/features/right-sidebar/plugins/orca-workers/OrcaWorkersAttentionIcon', () => ({
  getOrcaWorkersAttentionLabelKey: () => 'orca.attention',
  useOrcaWorkersUrgentAttentionTone: () => null,
}));
vi.mock('@/features/bots/ChatInviteHost', () => ({
  ChatInviteHost: () => null,
  reportMalformedChatInvite: vi.fn(),
  requestChatInvite: vi.fn(),
  requestPublicGroup: vi.fn(),
}));
vi.mock('@/features/bots/CompanionShortcutBindings', () => ({ CompanionShortcutBindings: () => null }));
vi.mock('@/features/bots/voice/GlobalVoiceCall', () => ({
  GlobalVoiceCallHost: () => null,
  RemoteVoiceCallSurface: () => null,
  VoiceCallFloatingSlot: () => null,
}));
vi.mock('@/features/bots/botStore', () => ({
  canonicalBotSessionId: (id: string) => id,
  ensureBotProfilesLoaded: vi.fn(async () => {}),
  getBotProfiles: () => emptyArray,
  useBotProfiles: () => emptyArray,
}));
vi.mock('@/features/bots/companionCloudStore', () => ({
  getCompanionCloudSnapshot: () => ({ bots: emptyArray }),
  useCompanionCloud: () => ({ bots: emptyArray }),
}));
vi.mock('@/features/bots/useSessionEntryLocationCommits', () => ({
  useSessionEntryLocationCommits: () => {},
}));
vi.mock('@/features/remote-device/DeviceConnectionIndicator', () => ({
  DeviceConnectionIndicator: () => null,
  NewDeviceArrivalNotice: () => null,
}));
vi.mock('@/features/device-link/useDeviceLinkRemoteProjects', () => ({
  useDeviceLinkRemoteProjects: () => {},
}));
vi.mock('@/features/remote-desktop/TaskRemoteDesktopButton', () => ({
  TaskRemoteDesktopButton: () => null,
}));
vi.mock('@/features/remote-desktop/TaskLiveScreenButtons', () => ({
  TASK_LIVE_SCREEN_LIMIT: 4,
  TaskLiveScreenButtons: () => null,
  useAutoOpenTaskLiveScreens: () => emptyArray,
}));
vi.mock('@/features/remote-desktop/useTaskLiveScreens', () => ({
  useTaskLiveScreens: () => emptyArray,
}));
vi.mock('@/features/remote-desktop/liveScreenRelay', () => ({
  installLiveScreenRelay: () => () => {},
}));
vi.mock('@/features/scheduler/components/ScheduleSessionIndexOwner', () => ({ ScheduleSessionIndexOwner: () => null }));
vi.mock('@/features/provider-share/ProviderShareGlobalHost', () => ({ ProviderShareGlobalHost: () => null }));
vi.mock('@/features/relay-share/RelayShareGlobalHost', () => ({ RelayShareGlobalHost: () => null }));
vi.mock('@/features/first-run-guide/firstRunGuideStore', () => ({
  useFirstRunGuide: () => ({ open: false }),
}));
vi.mock('@/features/cc-agent/useSessionBrowseHistory', () => ({
  useSessionBrowseHistory: () => ({
    canGoBack: false,
    canGoForward: false,
    goBack: vi.fn(),
    goForward: vi.fn(),
  }),
}));
vi.mock('@/features/cc-agent/splitGroupStore', () => ({
  getSplitSessionIds: () => emptyArray,
  useSplitGroup: () => ({ root: null }),
}));
vi.mock('@/hooks/useUpdateNotice', () => ({
  useUpdateNotice: () => ({
    open: false,
    mode: 'auto',
    releaseNotes: null,
    allVersions: emptyArray,
    loadVersion: vi.fn(),
    dismiss: vi.fn(),
    onOpen: vi.fn(),
    onOpenVersion: vi.fn(),
  }),
}));
vi.mock('@/hooks/usePendingAlertAttention', () => ({
  usePendingAlertAttention: () => {},
  noteSessionTurnStartedForAlerts: vi.fn(),
  refreshPendingAlerts: vi.fn(async () => {}),
}));
vi.mock('@/hooks/useTaskArchiveProtection', () => ({ useTaskArchiveProtection: () => {} }));
vi.mock('@/hooks/useCorruptionRestoredToast', () => ({ useCorruptionRestoredToast: () => {} }));
vi.mock('@/hooks/useSchemaDriftWarningToast', () => ({ useSchemaDriftWarningToast: () => {} }));
vi.mock('@/hooks/useVoiceInputShortcutRecoveryToast', () => ({ useVoiceInputShortcutRecoveryToast: () => {} }));
vi.mock('@/hooks/usePluginRemovalNoticeToast', () => ({ usePluginRemovalNoticeToast: () => {} }));
vi.mock('@/hooks/useNotificationSettings', () => ({
  syncNotificationsEnabledToMain: () => {},
  getNotificationsEnabled: () => true,
}));
vi.mock('@/hooks/useFeishuNotificationSettings', () => ({ getFeishuNotificationsEnabled: () => true }));
vi.mock('@/hooks/useCCSessions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useCCSessions')>()),
  useCCSessionsAllStatuses: () => [{ id: 'task-a', title: 'Task A', source: 'desktop' }],
}));
vi.mock('@/hooks/useLocale', () => ({ useLocale: () => ({ setDisplayLocale: () => {} }) }));
vi.mock('@/hooks/useHorizontalSwipeNavigation', () => ({
  useHorizontalSwipeNavigation: () => null,
}));
vi.mock('@/hooks/useWallpaperSettings', () => ({
  useSetRouteCompanionWallpaper: () => {},
}));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({
    dataOwnerId: 'test-owner',
    dataOwnerRecoveryEpoch: 0,
    dataOwnerGeneration: 1,
    mode: 'local',
    user: null,
  }),
}));

import { __resetInstalledGhostsStoreForTest } from '@/cindy-brain/useInstalledGhosts';
import { __resetRsbFractionMigrationForTests } from '@/hooks/useRightSidebarResize';
import { makerChatStore } from '@/lib/makerChatStore';
import { _resetRsbWindowStateForTests } from '@/lib/rightSidebarWindowState';
import {
  __resetGlobalTabsForTest,
  addGlobalPluginTab,
  getGlobalTabs,
  setActiveGlobalTabId,
} from '@/features/right-sidebar/globalTabs';
import { requestRightSidebarVisibility } from '@/features/right-sidebar/lib/sidebarCommands';
import {
  _resetStore,
  addTab,
  ensureHydrated,
  getBucket,
  setActiveTab,
} from '@/features/right-sidebar/store';
import { __resetTabGroupsForTest, setTabGroup } from '@/features/right-sidebar/tabGroups';
import { tabGroupPanelComponent } from '@/features/right-sidebar/TabGroupPanel';
import { registerPanelKind } from '@/panels/registry';
import { MainLayout } from '../MainLayout';
import { SidebarWindowLayout } from '../SidebarWindowLayout';

interface OutletContextShape {
  setRightSidebarSessionId: (id: string | null) => void;
  setRightSidebarAvailable: (available: boolean) => void;
  setRightSidebarWorkdir: (
    workdir: string,
    remoteHostId?: string | null,
    deviceLinkDeviceId?: string | null,
  ) => void;
}

function TaskScene({ sessionId }: { sessionId: string }) {
  const { setRightSidebarAvailable, setRightSidebarSessionId, setRightSidebarWorkdir } =
    useOutletContext<OutletContextShape>();

  useEffect(() => {
    setRightSidebarAvailable(true);
    setRightSidebarSessionId(sessionId);
    setRightSidebarWorkdir('/workspace/demo', null, null);
    return () => { setRightSidebarAvailable(false); setRightSidebarSessionId(null); };
  }, [sessionId, setRightSidebarAvailable, setRightSidebarSessionId, setRightSidebarWorkdir]);

  return <div><textarea aria-label="Chat input" />Task content</div>;
}

let goToPath: (to: string) => void = () => {};
function Nav() {
  const navigate = useNavigate();
  goToPath = (to) => { void navigate(to); };
  return null;
}

const scrollToDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo');

function installDomStubs() {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() });
}

function installMainElectronApi(initialLayout = createDefaultLayout()) {
  const windowCloseSelf = vi.fn();
  const terminalDispose = vi.fn(async (_tabId: string) => {});
  let currentLayout = initialLayout;
  const layoutListeners = new Set<(payload: { layout: typeof currentLayout }) => void>();
  vi.stubGlobal('electronAPI', {
    platform: 'darwin',
    windowCloseSelf,
    getDeviceId: vi.fn(async () => 'local-device-id'),
    getFullscreenState: vi.fn(async () => false),
    getCrashDiagnosis: vi.fn(async () => null),
    onFullscreenChange: vi.fn(noopUnsubscribe),
    onNotificationFocusSession: vi.fn(noopUnsubscribe),
    onDeepLinkNavigate: vi.fn(noopUnsubscribe),
    takePendingDeepLink: vi.fn(async () => null),
    onApplicationMenuCommand: vi.fn(noopUnsubscribe),
    onRsbBrowserCommand: vi.fn(noopUnsubscribe),
    terminal: { dispose: terminalDispose },
    layout: {
      getStateSync: () => ({ layout: currentLayout }),
      onChanged: (cb: (payload: { layout: typeof currentLayout }) => void) => {
        layoutListeners.add(cb);
        return () => { layoutListeners.delete(cb); };
      },
      set: vi.fn(async (next: typeof currentLayout) => {
        currentLayout = next;
        layoutListeners.forEach((cb) => cb({ layout: next }));
      }),
    },
    rightSidebarWindow: {
      getState: vi.fn(async () => ({ detached: false, lastOpen: false, open: false })),
      onStateChanged: vi.fn(noopUnsubscribe),
      onTabHandoff: vi.fn(noopUnsubscribe),
      onCommand: vi.fn(noopUnsubscribe),
      sendCommand: vi.fn(async () => 'attached'),
      setContext: vi.fn(async () => {}),
      open: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    },
    sidebarTabWindow: {
      open: vi.fn(async (_request: SidebarTabWindowOpenRequest) => {}),
      getState: vi.fn(async () => ({})),
      onStateChanged: vi.fn(noopUnsubscribe),
      onCommand: vi.fn(noopUnsubscribe),
      closeForTab: vi.fn(async () => {}),
    },
    ghosts: {
      listSync: () => ({ ghosts: [boardGhost] }),
      onChanged: vi.fn(noopUnsubscribe),
      onRetirementOpen: vi.fn(noopUnsubscribe),
      onScheduleDraft: vi.fn(noopUnsubscribe),
      noteSessionFocused: vi.fn(),
      setupStatus: vi.fn(async () => null),
    },
    agentIsland: {
      setVisibleSession: vi.fn(async () => {}),
    },
  } as unknown as Window['electronAPI']);
  return { windowCloseSelf, terminalDispose };
}

function activePillIn(root: ParentNode): HTMLElement | null {
  const pills = Array.from(root.querySelectorAll<HTMLElement>('[data-tab-pill]'));
  return pills.find((pill) => pill.classList.contains('font-medium')) ?? null;
}

function pressCloseShortcut(target: Element) {
  fireEvent.keyDown(target, {
    key: 'w',
    code: 'KeyW',
    metaKey: true,
    bubbles: true,
    cancelable: true,
  });
}

async function waitForDisplayedTab(root: ParentNode, tabId: string): Promise<HTMLElement> {
  return waitFor(() => {
    const pill = activePillIn(root);
    expect(pill?.dataset.tabPill).toBe(tabId);
    return pill!;
  });
}

afterEach(() => {
  cleanup();
  _resetStore();
  __resetGlobalTabsForTest();
  __resetTabGroupsForTest();
  __resetInstalledGhostsStoreForTest();
  _resetRsbWindowStateForTests();
  __resetRsbFractionMigrationForTests();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  if (scrollToDescriptor) {
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', scrollToDescriptor);
  } else {
    Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo');
  }
});

describe('MainLayout close-tab-or-window shortcut', () => {
  async function mountMainLayout(
    sessionId = 'task-a',
    openRight = true,
    initialLayout?: ReturnType<typeof createDefaultLayout>,
  ) {
    installDomStubs();
    const spies = installMainElectronApi(initialLayout);
    const view = render(
      <MemoryRouter initialEntries={['/cc-agent/new']}>
        <Routes>
          <Route element={<MainLayout />}>
            <Route path="/cc-agent/new" element={<><Nav /><TaskScene sessionId={sessionId} /></>} />
            <Route path="/cc-agent/scheduled" element={<><Nav />Automations page</>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    await waitFor(() => {
      expect(document.querySelector('[data-panel-drag-root="right-tabs"]')).not.toBeNull();
    });
    await act(async () => {
      requestRightSidebarVisibility(openRight ? 'open' : 'close', { sessionId });
    });
    const panel = document.querySelector<HTMLElement>('[data-panel-drag-root="right-tabs"]')!;
    return { view, panel, ...spies };
  }

  describe('focused split tab group', () => {
    const sessionId = 'task-a';

    async function pressAndWait(target: Element) {
      await act(async () => {
        pressCloseShortcut(target);
      });
    }

    async function mountTwoTerminals(openRight = true) {
      await ensureHydrated(sessionId);
      const leftTab = await addTab(sessionId, 'terminal', { title: 'Left' }, { groupId: 'left' });
      const rightTab = await addTab(sessionId, 'terminal', { title: 'Right' });
      const app = await mountMainLayout(sessionId, openRight);
      const left = app.view.container.querySelector<HTMLElement>('[data-tab-group="left"]')!;
      const input = await within(left).findByRole('textbox', { name: 'Terminal input' });
      expect(getBucket(sessionId).activeTabId).toBe(rightTab.id);
      return { ...app, leftTab, rightTab, input };
    }

    it.each([true, false])('closes the focused left tab, right sidebar open=%s', async (open) => {
      const app = await mountTwoTerminals(open);
      fireEvent.pointerDown(app.input);
      app.input.focus();

      await pressAndWait(app.input);

      expect(app.windowCloseSelf).not.toHaveBeenCalled();
      expect(app.terminalDispose).toHaveBeenCalledExactlyOnceWith(app.leftTab.id);
      await waitFor(() =>
        expect(getBucket(sessionId).tabs.map((tab) => tab.id)).toEqual([app.rightTab.id]),
      );
    });

    it('closes the left tab after a click on its non-focusable content', async () => {
      const app = await mountTwoTerminals();
      fireEvent.pointerDown(app.input.parentElement!);
      expect(document.activeElement).toBe(document.body);

      await pressAndWait(document.body);

      expect(app.windowCloseSelf).not.toHaveBeenCalled();
      expect(app.terminalDispose).toHaveBeenCalledExactlyOnceWith(app.leftTab.id);
    });

    it('closes the window after a left click then chat input focus', async () => {
      const app = await mountTwoTerminals();
      fireEvent.pointerDown(app.input.parentElement!);
      const chat = app.view.getByRole('textbox', { name: 'Chat input' });
      chat.focus();
      await pressAndWait(chat);
      expect(app.windowCloseSelf).toHaveBeenCalledOnce(); expect(app.terminalDispose).not.toHaveBeenCalled();
      expect(getBucket(sessionId).tabs.map((tab) => tab.id)).toEqual([app.leftTab.id, app.rightTab.id]);
    });

    it('closes the window after the clicked left group is removed', async () => {
      const app = await mountTwoTerminals();
      fireEvent.pointerDown(app.input.parentElement!);
      app.input.closest('[data-tab-group]')!.remove();
      await pressAndWait(document.body);
      expect(app.windowCloseSelf).toHaveBeenCalledOnce(); expect(app.terminalDispose).not.toHaveBeenCalled();
      expect(getBucket(sessionId).tabs.map((tab) => tab.id)).toEqual([app.leftTab.id, app.rightTab.id]);
    });

    it('forgets the left group after a click on non-focusable chat content', async () => {
      const app = await mountTwoTerminals();
      fireEvent.pointerDown(app.input.parentElement!);
      fireEvent.pointerDown(app.view.getByText('Task content'));

      await pressAndWait(document.body);

      expect(app.windowCloseSelf).toHaveBeenCalledOnce();
      expect(app.terminalDispose).not.toHaveBeenCalled();
    });

    it('closes the window from an empty group, not a tab of another group', async () => {
      await ensureHydrated(sessionId);
      const rightTab = await addTab(sessionId, 'terminal', { title: 'Right' });
      const initialLayout = ensureTabGroupPane(createDefaultLayout(), 'left').layout;
      const app = await mountMainLayout(sessionId, true, initialLayout);
      await act(async () => {
        registerPanelKind({
          kind: tabGroupPanelKind('left'),
          Component: tabGroupPanelComponent('left'),
          collapseMemory: 'none',
        });
      });
      const left = await waitFor(() => {
        const group = app.view.container.querySelector<HTMLElement>('[data-tab-group="left"]');
        expect(group).not.toBeNull();
        return group!;
      });
      const add = await within(left).findByRole('button', { name: 'rightSidebar.tabs.addAria' });
      fireEvent.pointerDown(add);
      add.focus();
      expect(document.activeElement).toBe(add);

      await pressAndWait(add);

      expect(app.windowCloseSelf).toHaveBeenCalledOnce();
      expect(app.terminalDispose).not.toHaveBeenCalled();
      expect(getBucket(sessionId).tabs.map((tab) => tab.id)).toEqual([rightTab.id]);
    });
  });

  describe('parked split tab group', () => {
    const sessionId = 'task-a';

    async function setupParkedLeftPlugin() {
      await ensureHydrated(sessionId);
      const pin = addGlobalPluginTab(boardInstanceId, { ghost: boardGhost, groupId: 'left' })!;
      setActiveGlobalTabId(pin.id);
      const app = await mountMainLayout(sessionId);
      const group = () => document.querySelector<HTMLElement>('[data-tab-group="left"]')!;
      await waitFor(() => expect(group()?.textContent).toContain('Plugin Body'));
      const element = group();
      fireEvent.pointerDown(within(element).getByText('Plugin Body'));
      return { ...app, pin, element };
    }

    async function goTo(path: string) {
      await act(async () => { goToPath(path); });
    }

    async function pressOnBody() {
      act(() => { (document.activeElement as HTMLElement | null)?.blur?.(); });
      await act(async () => { pressCloseShortcut(document.body); });
    }

    it('keeps the pinned tab and closes the window when a parked group was clicked', async () => {
      const app = await setupParkedLeftPlugin();
      await goTo('/cc-agent/scheduled');
      await waitFor(() => expect(app.element.closest('[inert]')).not.toBeNull());
      expect(document.body.textContent).toContain('Automations page');

      await pressOnBody();

      expect(app.windowCloseSelf).toHaveBeenCalledOnce();
      expect(app.terminalDispose).not.toHaveBeenCalled();
      expect(getGlobalTabs().some((tab) => tab.id === app.pin.id)).toBe(true);
    });

    it('closes the original tab after a parked group comes back', async () => {
      const app = await setupParkedLeftPlugin();
      await goTo('/cc-agent/scheduled');
      await waitFor(() => expect(app.element.closest('[inert]')).not.toBeNull());
      await goTo('/cc-agent/new');
      await waitFor(() => expect(app.element.closest('[inert]')).toBeNull());
      expect(document.querySelector('[data-tab-group="left"]')).toBe(app.element);

      await pressOnBody();

      expect(app.windowCloseSelf).not.toHaveBeenCalled();
      await waitFor(() => expect(getGlobalTabs().some((tab) => tab.id === app.pin.id)).toBe(false));
    });
  });

  it('closes only the displayed plugin tab and keeps the background terminal alive', async () => {
    const sessionId = 'task-a';
    await ensureHydrated(sessionId);
    const terminalTab = await addTab(sessionId, 'terminal', { title: 'Term' });
    const pluginTab = addGlobalPluginTab(boardInstanceId, { ghost: boardGhost, groupId: 'right' })!;
    setActiveGlobalTabId(pluginTab.id);

    const { panel, windowCloseSelf, terminalDispose } = await mountMainLayout(sessionId);
    const pill = await waitForDisplayedTab(panel, pluginTab.id);
    const focusTarget = pill.querySelector('button') ?? pill;
    focusTarget.focus();

    await act(async () => {
      pressCloseShortcut(focusTarget);
    });

    await waitFor(() => {
      expect(getGlobalTabs().some((tab) => tab.id === pluginTab.id)).toBe(false);
    });
    expect(getBucket(sessionId).tabs.map((tab) => tab.id)).toEqual([terminalTab.id]);
    expect(terminalDispose).not.toHaveBeenCalled();
    expect(windowCloseSelf).not.toHaveBeenCalled();
  });

  it('closes only the displayed review tab when the session active terminal is in the left group', async () => {
    const sessionId = 'task-a';
    await ensureHydrated(sessionId);
    const terminalTab = await addTab(sessionId, 'terminal', { title: 'Term' });
    const reviewTab = await addTab(sessionId, 'review', null);
    await setActiveTab(sessionId, terminalTab.id);
    setTabGroup(terminalTab.id, 'left');

    const { panel, windowCloseSelf, terminalDispose } = await mountMainLayout(sessionId);
    const pill = await waitForDisplayedTab(panel, reviewTab.id);
    const focusTarget = pill.querySelector('button') ?? pill;
    focusTarget.focus();

    await act(async () => {
      pressCloseShortcut(focusTarget);
    });

    await waitFor(() => {
      expect(getBucket(sessionId).tabs.map((tab) => tab.id)).toEqual([terminalTab.id]);
    });
    expect(terminalDispose).not.toHaveBeenCalled();
    expect(windowCloseSelf).not.toHaveBeenCalled();
  });

  it('closes the plugin tab without closing the main window when no session tabs exist', async () => {
    const sessionId = 'task-a';
    await ensureHydrated(sessionId);
    const pluginTab = addGlobalPluginTab(boardInstanceId, { ghost: boardGhost, groupId: 'right' })!;
    setActiveGlobalTabId(pluginTab.id);

    const { panel, windowCloseSelf } = await mountMainLayout(sessionId);
    const pill = await waitForDisplayedTab(panel, pluginTab.id);
    const focusTarget = pill.querySelector('button') ?? pill;
    focusTarget.focus();

    await act(async () => {
      pressCloseShortcut(focusTarget);
    });

    await waitFor(() => {
      expect(getGlobalTabs().some((tab) => tab.id === pluginTab.id)).toBe(false);
    });
    expect(windowCloseSelf).not.toHaveBeenCalled();
  });

  it('closes the displayed terminal tab and disposes it when viewing the terminal', async () => {
    const sessionId = 'task-a';
    await ensureHydrated(sessionId);
    const terminalTab = await addTab(sessionId, 'terminal', { title: 'Term' });

    const { panel, windowCloseSelf, terminalDispose } = await mountMainLayout(sessionId);
    const pill = await waitForDisplayedTab(panel, terminalTab.id);
    const focusTarget = pill.querySelector('button') ?? pill;
    focusTarget.focus();

    await act(async () => {
      pressCloseShortcut(focusTarget);
    });

    await waitFor(() => {
      expect(getBucket(sessionId).tabs).toEqual([]);
    });
    expect(terminalDispose).toHaveBeenCalledExactlyOnceWith(terminalTab.id);
    expect(windowCloseSelf).not.toHaveBeenCalled();
  });

  it('closes the displayed plugin tab after switching to another task', async () => {
    await ensureHydrated('task-a');
    await ensureHydrated('task-b');
    await addTab('task-a', 'terminal', { title: 'Term A' });
    const termB = await addTab('task-b', 'terminal', { title: 'Term B' });
    const pluginTab = addGlobalPluginTab(boardInstanceId, { ghost: boardGhost, groupId: 'right' })!;
    setActiveGlobalTabId(pluginTab.id);

    installDomStubs();
    const { windowCloseSelf, terminalDispose } = installMainElectronApi();
    const view = render(
      <MemoryRouter initialEntries={['/cc-agent/a']}>
        <Routes>
          <Route element={<MainLayout />}>
            <Route path="/cc-agent/a" element={<TaskScene sessionId="task-a" />} />
            <Route path="/cc-agent/b" element={<TaskScene sessionId="task-b" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    await waitFor(() => {
      expect(document.querySelector('[data-panel-drag-root="right-tabs"]')).not.toBeNull();
    });
    await act(async () => {
      requestRightSidebarVisibility('open', { sessionId: 'task-a' });
    });
    const panel = document.querySelector<HTMLElement>('[data-panel-drag-root="right-tabs"]')!;
    await waitForDisplayedTab(panel, pluginTab.id);

    view.rerender(
      <MemoryRouter initialEntries={['/cc-agent/a']}>
        <Routes>
          <Route element={<MainLayout />}>
            <Route path="/cc-agent/a" element={<TaskScene sessionId="task-b" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    await act(async () => {
      requestRightSidebarVisibility('open', { sessionId: 'task-b' });
    });
    const pill = await waitForDisplayedTab(panel, pluginTab.id);
    const focusTarget = pill.querySelector('button') ?? pill;
    focusTarget.focus();

    await act(async () => {
      pressCloseShortcut(focusTarget);
    });

    await waitFor(() => {
      expect(getGlobalTabs().some((tab) => tab.id === pluginTab.id)).toBe(false);
    });
    expect(getBucket('task-b').tabs.map((tab) => tab.id)).toEqual([termB.id]);
    expect(terminalDispose).not.toHaveBeenCalled();
    expect(windowCloseSelf).not.toHaveBeenCalled();
  });
});

describe('SidebarWindowLayout close-tab-or-window shortcut', () => {
  async function mountSidebarWindow(sessionId: string | null) {
    installDomStubs();
    vi.spyOn(makerChatStore, 'initGlobalListeners').mockImplementation(() => {});
    const terminalDispose = vi.fn(async (_tabId: string) => {});
    const closeWindow = vi.fn(async () => {});
    let onVisibilityChanged: ((payload: { visible: boolean }) => void) | undefined;

    vi.stubGlobal('electronAPI', {
      platform: 'darwin',
      getFullscreenState: vi.fn(async () => false),
      onFullscreenChange: vi.fn(noopUnsubscribe),
      onRsbBrowserCommand: vi.fn(noopUnsubscribe),
      terminal: { dispose: terminalDispose },
      ghosts: {
        listSync: () => ({ ghosts: [boardGhost] }),
        onChanged: vi.fn(noopUnsubscribe),
      },
      sidebarTabWindow: {
        getState: vi.fn(async () => ({})),
        onStateChanged: vi.fn(noopUnsubscribe),
        closeForTab: vi.fn(async () => {}),
      },
      rightSidebarWindow: {
        getContext: vi.fn(async () =>
          sessionId
            ? {
                sessionId,
                workdir: '/workspace/demo',
                remoteHostId: null,
                deviceLinkDeviceId: null,
                available: true,
              }
            : null,
        ),
        onContextChanged: vi.fn(noopUnsubscribe),
        onTabHandoff: vi.fn(noopUnsubscribe),
        rendererReady: vi.fn(async () => {}),
        presentationReady: vi.fn(async () => {}),
        onCommand: vi.fn(noopUnsubscribe),
        close: closeWindow,
        onVisibilityChanged: (listener: (payload: { visible: boolean }) => void) => {
          onVisibilityChanged = listener;
          return () => {};
        },
      },
    } as unknown as Window['electronAPI']);

    const view = render(<SidebarWindowLayout />);
    await act(async () => {
      onVisibilityChanged?.({ visible: true });
    });
    return { view, terminalDispose, closeWindow };
  }

  it('closes only the displayed plugin tab and keeps the background terminal alive', async () => {
    const sessionId = 'task-b';
    await ensureHydrated(sessionId);
    const terminalTab = await addTab(sessionId, 'terminal', { title: 'Term' });
    const pluginTab = addGlobalPluginTab(boardInstanceId, { ghost: boardGhost, groupId: 'right' })!;
    setActiveGlobalTabId(pluginTab.id);

    const { view, terminalDispose, closeWindow } = await mountSidebarWindow(sessionId);
    const pill = await waitForDisplayedTab(view.container, pluginTab.id);
    const focusTarget = pill.querySelector('button') ?? pill;
    focusTarget.focus();

    await act(async () => {
      pressCloseShortcut(focusTarget);
    });

    await waitFor(() => {
      expect(getGlobalTabs().some((tab) => tab.id === pluginTab.id)).toBe(false);
    });
    expect(getBucket(sessionId).tabs.map((tab) => tab.id)).toEqual([terminalTab.id]);
    expect(terminalDispose).not.toHaveBeenCalled();
    expect(closeWindow).not.toHaveBeenCalled();
  });

  it('closes only the plugin tab without closing the detached sidebar window when no session tabs exist', async () => {
    const sessionId = 'task-b';
    await ensureHydrated(sessionId);
    const pluginTab = addGlobalPluginTab(boardInstanceId, { ghost: boardGhost, groupId: 'right' })!;
    setActiveGlobalTabId(pluginTab.id);

    const { view, closeWindow } = await mountSidebarWindow(sessionId);
    const pill = await waitForDisplayedTab(view.container, pluginTab.id);
    const focusTarget = pill.querySelector('button') ?? pill;
    focusTarget.focus();

    await act(async () => {
      pressCloseShortcut(focusTarget);
    });

    await waitFor(() => {
      expect(getGlobalTabs().some((tab) => tab.id === pluginTab.id)).toBe(false);
    });
    expect(closeWindow).not.toHaveBeenCalled();
  });

  it('closes only the displayed review tab when the session active terminal is in the left group', async () => {
    const sessionId = 'task-b';
    await ensureHydrated(sessionId);
    const terminalTab = await addTab(sessionId, 'terminal', { title: 'Term' });
    const reviewTab = await addTab(sessionId, 'review', null);
    await setActiveTab(sessionId, terminalTab.id);
    setTabGroup(terminalTab.id, 'left');

    const { view, terminalDispose, closeWindow } = await mountSidebarWindow(sessionId);
    const pill = await waitForDisplayedTab(view.container, reviewTab.id);
    const focusTarget = pill.querySelector('button') ?? pill;
    focusTarget.focus();

    await act(async () => {
      pressCloseShortcut(focusTarget);
    });

    await waitFor(() => {
      expect(getBucket(sessionId).tabs.map((tab) => tab.id)).toEqual([terminalTab.id]);
    });
    expect(terminalDispose).not.toHaveBeenCalled();
    expect(closeWindow).not.toHaveBeenCalled();
  });

  it('closes the displayed terminal tab and disposes it when viewing the terminal', async () => {
    const sessionId = 'task-b';
    await ensureHydrated(sessionId);
    const terminalTab = await addTab(sessionId, 'terminal', { title: 'Term' });

    const { view, terminalDispose, closeWindow } = await mountSidebarWindow(sessionId);
    const pill = await waitForDisplayedTab(view.container, terminalTab.id);
    const focusTarget = pill.querySelector('button') ?? pill;
    focusTarget.focus();

    await act(async () => {
      pressCloseShortcut(focusTarget);
    });

    await waitFor(() => {
      expect(getBucket(sessionId).tabs).toEqual([]);
    });
    expect(terminalDispose).toHaveBeenCalledExactlyOnceWith(terminalTab.id);
    expect(closeWindow).not.toHaveBeenCalled();
  });

  it('closes the detached sidebar window instead of a hidden plugin tab when the follow placeholder covers the shell', async () => {
    const pluginTab = addGlobalPluginTab(boardInstanceId, { ghost: boardGhost, groupId: 'right' })!;
    setActiveGlobalTabId(pluginTab.id);

    const { view, closeWindow } = await mountSidebarWindow(null);
    await waitFor(() => {
      expect(view.queryByText('rightSidebar.window.followPlaceholder')).not.toBeNull();
    });

    await act(async () => {
      pressCloseShortcut(view.container);
    });

    await waitFor(() => {
      expect(closeWindow).toHaveBeenCalledTimes(1);
    });
    expect(getGlobalTabs().map((tab) => tab.id)).toEqual([pluginTab.id]);
  });
});
