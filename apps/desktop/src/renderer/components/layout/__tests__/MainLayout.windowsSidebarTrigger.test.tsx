// @vitest-environment jsdom
import { Fragment as ReactFragment, StrictMode, cloneElement, forwardRef, useEffect } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, MemoryRouter, Route, RouterProvider, Routes, useNavigate, useOutletContext } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createDefaultLayout, type Layout } from '../../../../shared/layoutTree';
import type { InstalledGhost } from '../../../../shared/ghost';
import { installedGhostStoragePart } from '../../../../shared/pluginIdentity';
import type { SidebarTabWindowOpenRequest } from '../../../../shared/sidebarTabWindow';
import type { TerminalExitEvent } from '../../../../shared/terminal-bridge';

const noopUnsubscribe = () => () => {};
const emptyArray: never[] = [];
const sharedTasks = vi.hoisted(() => ({ enabled: false }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

vi.mock('@/components/ui/tooltip', () => ({
  Tip: forwardRef<HTMLElement, { children: React.ReactElement; text?: string; side?: string }>(
    ({ children, text: _text, side: _side, ...props }, ref) => cloneElement(children, { ...props, ref } as React.Attributes),
  ),
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(async () => false) }),
}));

vi.mock('@/components/sidebar/Sidebar', () => ({ Sidebar: () => null }));
vi.mock('@/components/layout/ChromeActions', async importOriginal => {
  const actual = await importOriginal<typeof import('@/components/layout/ChromeActions')>();
  return { ...actual, ChromeActions: (props: React.ComponentProps<typeof actual.ChromeActions>) =>
    sharedTasks.enabled ? <actual.ChromeActions {...props} /> : null };
});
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
vi.mock('@/cindy-brain/GhostMediaLightboxHost', () => ({ GhostMediaLightboxHost: () => null }));
vi.mock('@/cindy-brain/PluginUiContributions', () => ({
  usePluginUiWindowCandidates: () => ({ settings: emptyArray, sidebarSections: emptyArray, titlebarEntries: emptyArray }),
  PluginUiSlotControls: () => null,
}));
vi.mock('@/cindy-brain/useInstalledGhosts', () => ({
  readInstalledGhostsSnapshot: () => terminalHarness.ghosts,
  useInstalledGhosts: () => terminalHarness.ghosts,
}));
vi.mock('@/layout/PanelDragController', () => ({ PanelDragController: () => null }));
vi.mock('@/features/right-sidebar/TabDragController', () => ({
  TabDragController: ({ sessionId, onPopOut }: {
    sessionId: string | null;
    onPopOut?: (tabId: string, point: { x: number; y: number }) => void;
  }) => sessionId === 'popout-task'
    ? <button type="button" onClick={() => onPopOut?.('preview-tab', { x: 30, y: 40 })}>Pop out preview</button>
    : null,
}));
const terminalHarness = vi.hoisted(() => ({ enabled: false, focus: vi.fn(), ghosts: [] as InstalledGhost[] }));
vi.mock('@/features/right-sidebar/RightSidebarShell', async (original) => {
  const actual = await original<typeof import('@/features/right-sidebar/RightSidebarShell')>();
  return { ...actual, RightSidebarShell: (props: React.ComponentProps<typeof actual.RightSidebarShell>) =>
    terminalHarness.enabled ? <actual.RightSidebarShell {...props} /> : null };
});
vi.mock('@/features/right-sidebar/tabGroupPanes', () => ({ useTabGroupPanes: () => false }));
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
vi.mock('@/features/remote-device/deviceStatusModalStore', () => ({
  openDeviceStatusModal: vi.fn(),
  useDeviceStatusModalState: () => ({ open: false, deviceId: null }),
}));
vi.mock('@/features/device-link/DeviceIdentityConflict', () => ({ DeviceIdentityConflictNotice: () => null }));
vi.mock('@/features/device-link/useDeviceLinkRemoteProjects', () => ({ useDeviceLinkRemoteProjects: () => {} }));
vi.mock('@/features/device-link/agentIslandRemoteSessions', () => ({ useAgentIslandRemoteSessionsSync: () => {} }));
vi.mock('@/cindy-brain/useRemoteTaskShortcuts', () => ({
  useRemoteTaskShortcuts: (deviceId: string | null, sessionId: string | null) =>
    deviceId === 'remote-device-1' && sessionId === 'preview-task' ? {
      items: [{ deviceId, sessionId, pluginId: 'studio', revision: '1', callId: 'card', actionId: 'play', label: 'Play · Orbit', icon: 'gamepad' }],
      isCurrent: () => true,
      refresh: vi.fn(),
    } : undefined,
}));
vi.mock('@/cindy-brain/useLocalTaskShortcuts', () => ({
  useLocalTaskShortcuts: (sessionId: string | null) => sessionId === 'local-task' ? {
    items: [{ deviceId: null, sessionId, pluginId: 'studio', callId: 'card', actionId: 'play', label: 'Play · Orbit', icon: 'gamepad' }],
    isCurrent: () => true,
  } : undefined,
}));
vi.mock('@/features/remote-desktop/TaskRemoteDesktopButton', () => ({
  TaskRemoteDesktopButton: ({ deviceId }: { deviceId: string }) => (
    <button type="button" data-testid="mock-remote-desktop-button" data-device-id={deviceId}>
      Remote Desktop
    </button>
  ),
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
vi.mock('@/hooks/useCCSessions', async importOriginal => ({
  ...await importOriginal<typeof import('@/hooks/useCCSessions')>(),
  useCCSessionsAllStatuses: () => [{ id: 'task', title: 'Background task', source: 'desktop' }],
}));
vi.mock('@/hooks/useCloseWindowShortcut', () => ({ useCloseShortcutShellOwner: () => {} }));
vi.mock('@/hooks/useAppShortcut', async (original) => {
  const actual = await original<typeof import('@/hooks/useAppShortcut')>();
  return {
    useAppShortcut: (id: Parameters<typeof actual.useAppShortcut>[0], callback: Parameters<typeof actual.useAppShortcut>[1], options?: Parameters<typeof actual.useAppShortcut>[2]) =>
      actual.useAppShortcut(id, (event) => terminalHarness.enabled && id === 'open-terminal' ? callback(event) : false, options),
    useAppShortcutDisplay: () => undefined,
  };
});
vi.mock('@/hooks/useHorizontalSwipeNavigation', () => ({
  useHorizontalSwipeNavigation: () => null,
}));
vi.mock('@/hooks/useWallpaperSettings', () => ({
  useSetRouteCompanionWallpaper: () => {},
}));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({
    isAuthenticated: sharedTasks.enabled,
    dataOwnerId: 'test-owner',
    dataOwnerRecoveryEpoch: 0,
    dataOwnerGeneration: 1,
    mode: 'local',
    user: null,
  }),
}));
vi.mock('@/layout/LayoutRoot', async () => {
  const { useBuiltinPanelBridge } = await import('@/panels/BuiltinPanelBridge');
  return {
    LayoutRoot: () => {
      const bridge = useBuiltinPanelBridge();
      return (
        <>
          {bridge?.chatMain}
          {bridge?.rightTabs}
        </>
      );
    },
  };
});

import { makerChatStore, type SessionStatusInfo } from '@/lib/makerChatStore';
import { MainLayout } from '../MainLayout';
import { dispatchInputDeviceAction } from '@/lib/inputDeviceActions';
import '@/features/right-sidebar/plugins/terminal';
import { __resetGlobalTabsForTest, addGlobalPluginTab, getActiveGlobalTabId, requestRevealSessionTab, setActiveGlobalTabId, subscribeRevealSessionTab } from '@/features/right-sidebar/globalTabs';
import { getGroupActiveTabId, setGroupActiveTabId, setTabGroup } from '@/features/right-sidebar/tabGroups';
import { xtermEntries } from '@/features/right-sidebar/plugins/terminal/lib/xtermEntries';

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    element?: HTMLElement;
    textarea?: HTMLTextAreaElement;
    cols = 80;
    rows = 24;
    constructor(public options: Record<string, unknown>) {}
    loadAddon() {}
    attachCustomKeyEventHandler() {}
    open(slot: HTMLElement) {
      this.element = document.createElement('div');
      this.textarea = document.createElement('textarea');
      this.textarea.setAttribute('aria-label', 'terminal input');
      this.element.append(this.textarea);
      slot.append(this.element);
    }
    focus() { terminalHarness.focus(); this.textarea?.focus(); }
    onData() { return { dispose() {} }; }
    write(_text: string, done?: () => void) { done?.(); }
    buffer = { active: { viewportY: 0 } };
    dispose() { this.element?.remove(); }
  },
}));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} } }));
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: class {} }));
vi.mock('@xterm/addon-serialize', () => ({ SerializeAddon: class { serialize() { return ''; } } }));
import { InvisibleWindowDragStrip } from '../windowDrag';
import { _resetRsbWindowStateForTests } from '@/lib/rightSidebarWindowState';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { __resetRsbFractionMigrationForTests } from '@/hooks/useRightSidebarResize';
import { getPendingTabHandoff } from '@/features/right-sidebar/lib/tabHosting';
import * as rightSidebarStore from '@/features/right-sidebar/store';
import { _resetStore, addOrFocusSingletonTab, ensureHydrated, getBucket, patchTabState } from '@/features/right-sidebar/store';
import { toast } from '@/lib/toast';
import type { RsbWindowCommand } from '../../../../shared/rightSidebarWindow';

interface OutletContextShape {
  setRightSidebarSessionId: (id: string | null) => void;
  setRightSidebarAvailable: (available: boolean) => void;
  setRightSidebarWorkdir: (
    workdir: string,
    remoteHostId?: string | null,
    deviceLinkDeviceId?: string | null,
  ) => void;
}

function DraftNewChatScene({ deviceLinkDeviceId, sessionId }: { deviceLinkDeviceId?: string; sessionId?: string }) {
  const { setRightSidebarAvailable, setRightSidebarWorkdir, setRightSidebarSessionId } =
    useOutletContext<OutletContextShape>();

  useEffect(() => {
    setRightSidebarAvailable(true);
    if (sessionId) setRightSidebarSessionId(sessionId);
    if (deviceLinkDeviceId || terminalHarness.enabled) {
      setRightSidebarWorkdir('/workspace/demo', null, deviceLinkDeviceId ?? null);
    }
    return () => {
      setRightSidebarAvailable(false);
    };
  }, [deviceLinkDeviceId, sessionId, setRightSidebarAvailable, setRightSidebarSessionId, setRightSidebarWorkdir]);

  return (
    <div data-testid="draft-new-chat-shell" className="relative flex h-full w-full flex-col">
      <InvisibleWindowDragStrip />
      <main data-testid="create-agent-main">New chat content</main>
      {terminalHarness.enabled && <><textarea aria-label="chat draft" /><button type="button">Other control</button></>}
    </div>
  );
}

function getAppRegion(element: Element): string {
  const style = (element as HTMLElement).style as CSSStyleDeclaration & {
    WebkitAppRegion?: string;
  };
  return (style.WebkitAppRegion ?? '').trim();
}

function collectDragRegionsIn(root: Element): HTMLElement[] {
  return Array.from(root.querySelectorAll('*')).filter(
    (el): el is HTMLElement => getAppRegion(el) === 'drag',
  );
}

function findContentHeaderHeightAncestor(element: HTMLElement): HTMLElement | null {
  let cursor: HTMLElement | null = element.parentElement;
  while (cursor) {
    if (cursor.style.getPropertyValue('--content-header-h').trim() !== '') {
      return cursor;
    }
    cursor = cursor.parentElement;
  }
  return null;
}

function createLeftDockedRightSidebarLayout(): Layout {
  const layout = createDefaultLayout();
  if (layout.content.type === 'split') {
    const [first, second] = layout.content.children;
    if (first && second) {
      return {
        ...layout,
        content: {
          ...layout.content,
          children: [second, first],
        },
      };
    }
  }
  return layout;
}

function installElectronApi(platform: 'win32' | 'darwin', layout: Layout = createDefaultLayout()) {
  let currentLayout = layout;
  const stub = {
    platform,
    terminal: {
      create: vi.fn(async () => ({ shellId: 'zsh', shellDisplayName: 'zsh', pid: 1 })),
      resize: vi.fn(async () => {}),
      write: vi.fn(async () => {}),
      onData: vi.fn(noopUnsubscribe),
      onExit: vi.fn((_listener: (event: TerminalExitEvent) => void) => noopUnsubscribe()),
    },
    getDeviceId: vi.fn(async () => 'local-device-id'),
    getFullscreenState: vi.fn(async () => false),
    getCrashDiagnosis: vi.fn(async () => null),
    onFullscreenChange: vi.fn(noopUnsubscribe),
    onNotificationFocusSession: vi.fn(noopUnsubscribe),
    onDeepLinkNavigate: vi.fn(noopUnsubscribe),
    takePendingDeepLink: vi.fn(async () => null),
    onApplicationMenuCommand: vi.fn(noopUnsubscribe),
    onRsbBrowserCommand: vi.fn(noopUnsubscribe),
    layout: {
      getStateSync: () => ({ layout: currentLayout }),
      onChanged: vi.fn(noopUnsubscribe),
      set: vi.fn(async (next: Layout) => {
        currentLayout = next;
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
      onTabReturned: vi.fn((_listener: (payload: { sessionId: string | null; tabId: string; snapshot: unknown; reason: string }) => void) => noopUnsubscribe()),
    },
    ghosts: {
      listSync: () => ({ ghosts: emptyArray }),
      onChanged: vi.fn(noopUnsubscribe),
      onRetirementOpen: vi.fn(noopUnsubscribe),
      onScheduleDraft: vi.fn(noopUnsubscribe),
      noteSessionFocused: vi.fn(),
      setupStatus: vi.fn(async () => null),
    },
    agentIsland: {
      setVisibleSession: vi.fn(async () => {}),
    },
  };
  vi.stubGlobal('electronAPI', stub);
  return stub;
}

async function mountDraftRoute(opts: {
  platform: 'win32' | 'darwin';
  layout?: Layout;
  deviceLinkDeviceId?: string;
  sessionId?: string;
}) {
  const api = installElectronApi(opts.platform, opts.layout);
  const Wrapper = terminalHarness.enabled ? StrictMode : ReactFragment;
  const route = (sessionId = opts.sessionId) => (
    <Wrapper><MemoryRouter initialEntries={['/cc-agent/new']}>
      <Routes>
        <Route element={<MainLayout />}>
          <Route
            path="/cc-agent/new"
            element={<DraftNewChatScene deviceLinkDeviceId={opts.deviceLinkDeviceId} sessionId={sessionId} />}
          />
        </Route>
      </Routes>
    </MemoryRouter></Wrapper>
  );
  const view = render(route());
  const trigger = await screen.findByTestId('right-sidebar-fixed-trigger');
  return { view, trigger, api, switchTask: (id: string) => view.rerender(route(id)) };
}

afterEach(() => {
  cleanup();
  if (terminalHarness.enabled) Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo');
  terminalHarness.enabled = false;
  terminalHarness.ghosts = [];
  __resetGlobalTabsForTest();
  xtermEntries.clear();
  vi.restoreAllMocks();
  _resetStore();
  _resetRsbWindowStateForTests();
  __resetRsbFractionMigrationForTests();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it.each(['saved', 'rejected'] as const)('opens a persisted preview only after its queued URL update is %s', async (result) => {
  const { api } = await mountDraftRoute({ platform: 'win32', sessionId: 'popout-task' });
  const sessionId = 'popout-task';
  const initialUrl = 'http://localhost:8792/initial';
  const nextUrl = 'http://localhost:8792/updated';
  let savedUrl = initialUrl;
  let unblock!: () => void;
  const barrier = new Promise<void>((resolve) => { unblock = resolve; });
  window.electronAPI.localDb = {
    rightSidebarTabs: {
      list: async () => ({
        tabs: [{ id: 'preview-tab', kind: 'web-browser', state: { url: savedUrl } }],
        activeTabId: 'preview-tab',
      }),
      upsert: async ({ id, state }: { id: string; state: { url: string } }) => {
        await barrier;
        if (id !== 'preview-tab') return;
        if (result === 'rejected') throw new Error('preview write rejected');
        savedUrl = state.url;
      },
    },
  } as unknown as Window['electronAPI']['localDb'];
  await act(() => ensureHydrated(sessionId));
  const observedUrls: string[] = [];
  api.sidebarTabWindow.open.mockImplementation(async () => { observedUrls.push(savedUrl); });
  const settled = Promise.allSettled([patchTabState(sessionId, 'preview-tab', () => ({ url: nextUrl }))]);

  fireEvent.click(screen.getByRole('button', { name: 'Pop out preview' }));
  expect(api.sidebarTabWindow.open).not.toHaveBeenCalled();
  await act(async () => {
    unblock();
    await settled;
  });

  await waitFor(() => expect(api.sidebarTabWindow.open).toHaveBeenCalledWith(expect.objectContaining({
    sessionId,
    tabId: 'preview-tab',
    handoff: null,
  })));
  expect(observedUrls).toEqual([result === 'saved' ? nextUrl : initialUrl]);
});

describe('MainLayout Windows new-chat right-sidebar fixed trigger DOM order', () => {
  it('places the Windows fixed trigger after route InvisibleWindowDragStrip and toggles the right sidebar', async () => {
    const { trigger } = await mountDraftRoute({ platform: 'win32' });
    const chatMain = document.querySelector('[data-panel-drag-root="chat-main"]') as HTMLElement;
    const draftShell = screen.getByTestId('draft-new-chat-shell');
    const dragRegionsInMain = collectDragRegionsIn(chatMain);
    const routeDragStrip = collectDragRegionsIn(draftShell)[0];

    expect(routeDragStrip).toBeDefined();
    expect(routeDragStrip.style.height).toBe('50px');
    expect(routeDragStrip.style.pointerEvents).toBe('none');
    expect(routeDragStrip.className).toContain('z-raised');
    expect(dragRegionsInMain.length).toBeGreaterThanOrEqual(2);

    expect(getAppRegion(trigger)).toBe('no-drag');
    expect(trigger.className).toContain('z-float');
    expect(trigger.className).toContain('right-2');
    expect(trigger.style.top).toBe('calc(var(--content-header-h) + 0.25rem)');

    const headerHeightScope = findContentHeaderHeightAncestor(trigger);
    expect(headerHeightScope).not.toBeNull();
    expect(headerHeightScope?.style.getPropertyValue('--content-header-h').trim()).toBe('46px');

    expect(
      Boolean(routeDragStrip.compareDocumentPosition(trigger) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);

    const dragRegionsFollowingTrigger = dragRegionsInMain.filter((region) =>
      Boolean(trigger.compareDocumentPosition(region) & Node.DOCUMENT_POSITION_FOLLOWING),
    );
    expect(dragRegionsFollowingTrigger).toEqual([]);

    const toggleButton = trigger.querySelector('button') as HTMLButtonElement;
    expect(toggleButton).not.toBeNull();
    expect(toggleButton.className).toContain('pointer-events-auto');
    expect(toggleButton.getAttribute('aria-expanded')).toBe('false');

    const rightSidebarAside = document.querySelector(
      '[data-panel-drag-root="right-tabs"]',
    ) as HTMLElement;
    expect(rightSidebarAside.getAttribute('aria-hidden')).toBe('true');

    await act(async () => {
      fireEvent.click(toggleButton);
    });
    await waitFor(() => {
      expect(toggleButton.getAttribute('aria-expanded')).toBe('true');
      expect(rightSidebarAside.getAttribute('aria-hidden')).toBeNull();
    });

    await act(async () => {
      fireEvent.click(toggleButton);
    });
    await waitFor(() => {
      expect(toggleButton.getAttribute('aria-expanded')).toBe('false');
      expect(rightSidebarAside.getAttribute('aria-hidden')).toBe('true');
    });
  });

  it.each(['darwin', 'win32'] as const)('keeps a remote shortcut next to the desktop button on %s', async platform => {
    const { trigger } = await mountDraftRoute({ platform, deviceLinkDeviceId: 'remote-device-1', sessionId: 'preview-task' });
    const shortcut = await screen.findByRole('button', { name: 'Play · Orbit' });
    const desktop = screen.getByTestId('mock-remote-desktop-button');
    expect(shortcut.nextElementSibling).toBe(desktop);
    expect(getAppRegion(shortcut)).toBe('no-drag');
    if (platform === 'darwin') {
      expect(shortcut.closest('header')).not.toBeNull();
    } else {
      expect(trigger.contains(shortcut)).toBe(true);
      const main = shortcut.closest<HTMLElement>('[data-panel-drag-root="chat-main"]');
      expect(main?.style.getPropertyValue('--content-top-right-actions-inset')).toBe('96px');
    }
  });

  it.each(['darwin', 'win32'] as const)('shows the shortcut for a task on this computer without remote controls on %s', async platform => {
    const { trigger } = await mountDraftRoute({ platform, sessionId: 'local-task' });
    const shortcut = await screen.findByRole('button', { name: 'Play · Orbit' });
    expect(screen.queryByTestId('mock-remote-desktop-button')).toBeNull();
    expect(getAppRegion(shortcut)).toBe('no-drag');
    if (platform === 'darwin') {
      expect(shortcut.closest('header')).not.toBeNull();
    } else {
      expect(trigger.contains(shortcut)).toBe(true);
      expect(trigger.querySelectorAll('button').length).toBe(2);
      const main = shortcut.closest<HTMLElement>('[data-panel-drag-root="chat-main"]');
      expect(main?.style.getPropertyValue('--content-top-right-actions-inset')).toBe('64px');
    }
  });

  it.each(['remote-device-1', sharedTaskHostPeer('shared', 'host')])('never offers local cards for a task opened from %s', async deviceLinkDeviceId => {
    await mountDraftRoute({ platform: 'darwin', deviceLinkDeviceId, sessionId: 'local-task' });
    await act(async () => {});
    expect(screen.queryByRole('button', { name: 'Play · Orbit' })).toBeNull();
  });

  it('keeps companion Windows remote-desktop controls inside the same post-route no-drag container', async () => {
    const { trigger } = await mountDraftRoute({
      platform: 'win32',
      deviceLinkDeviceId: 'remote-device-1',
    });
    const chatMain = document.querySelector('[data-panel-drag-root="chat-main"]') as HTMLElement;
    const draftShell = screen.getByTestId('draft-new-chat-shell');
    const routeDragStrip = collectDragRegionsIn(draftShell)[0];

    expect(routeDragStrip).toBeDefined();
    expect(trigger.querySelector('[data-testid="mock-remote-desktop-button"]')).not.toBeNull();
    expect(trigger.querySelectorAll('button').length).toBe(2);
    expect(getAppRegion(trigger)).toBe('no-drag');
    expect(
      Boolean(routeDragStrip.compareDocumentPosition(trigger) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);

    const dragRegionsFollowingTrigger = collectDragRegionsIn(chatMain).filter((region) =>
      Boolean(trigger.compareDocumentPosition(region) & Node.DOCUMENT_POSITION_FOLLOWING),
    );
    expect(dragRegionsFollowingTrigger).toEqual([]);
  });

  it('keeps left-docked Windows trigger after route drag strip with left-2 placement', async () => {
    const { trigger } = await mountDraftRoute({
      platform: 'win32',
      layout: createLeftDockedRightSidebarLayout(),
    });
    const chatMain = document.querySelector('[data-panel-drag-root="chat-main"]') as HTMLElement;
    const draftShell = screen.getByTestId('draft-new-chat-shell');
    const routeDragStrip = collectDragRegionsIn(draftShell)[0];

    expect(routeDragStrip).toBeDefined();
    expect(trigger.className).toContain('left-2');
    expect(trigger.className).toContain('flex-row-reverse');
    expect(trigger.style.top).toBe('calc(var(--content-header-h) + 0.25rem)');
    expect(
      Boolean(routeDragStrip.compareDocumentPosition(trigger) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
    expect(
      collectDragRegionsIn(chatMain).filter((region) =>
        Boolean(trigger.compareDocumentPosition(region) & Node.DOCUMENT_POSITION_FOLLOWING),
      ),
    ).toEqual([]);
  });

  it('preserves macOS fixed trigger DOM order after route drag strip and toggle parity', async () => {
    const { trigger } = await mountDraftRoute({ platform: 'darwin' });
    const chatMain = document.querySelector('[data-panel-drag-root="chat-main"]') as HTMLElement;
    const draftShell = screen.getByTestId('draft-new-chat-shell');
    const routeDragStrip = collectDragRegionsIn(draftShell)[0];

    expect(routeDragStrip).toBeDefined();
    expect(getAppRegion(trigger)).toBe('no-drag');
    expect(trigger.className).toContain('z-float');
    expect(trigger.className).toContain('top-0');
    expect(trigger.className).toContain('right-0');
    expect(
      Boolean(routeDragStrip.compareDocumentPosition(trigger) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);

    const dragRegionsFollowingTrigger = collectDragRegionsIn(chatMain).filter((region) =>
      Boolean(trigger.compareDocumentPosition(region) & Node.DOCUMENT_POSITION_FOLLOWING),
    );
    expect(dragRegionsFollowingTrigger).toEqual([]);

    const toggleButton = trigger.querySelector('button') as HTMLButtonElement;
    expect(toggleButton).not.toBeNull();
    expect(toggleButton.getAttribute('aria-expanded')).toBe('false');

    await act(async () => {
      fireEvent.click(toggleButton);
    });
    await waitFor(() => {
      expect(toggleButton.getAttribute('aria-expanded')).toBe('true');
    });

    await act(async () => {
      fireEvent.click(toggleButton);
    });
    await waitFor(() => {
      expect(toggleButton.getAttribute('aria-expanded')).toBe('false');
    });
  });
});

describe('MainLayout session notifications across settings routes', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function openLayout(path = '/cc-agent/new') {
    vi.useFakeTimers();
    const focused = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    const show = vi.fn(async () => {});
    Object.assign(installElectronApi('darwin'), {
      notificationShowSessionEvent: show,
      notificationMarkSessionAttention: vi.fn(async () => {}),
    });

    const listeners = new Set<() => void>();
    let snapshot = new Map<string, SessionStatusInfo>();
    vi.spyOn(makerChatStore, 'getRunningSnapshot').mockImplementation(() => snapshot);
    vi.spyOn(makerChatStore, 'subscribeAll').mockImplementation(listener => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    });
    const router = createMemoryRouter([{
      element: <MainLayout />,
      children: [{ path: '*', element: <div /> }],
    }], { initialEntries: [path] });
    const view = render(<RouterProvider router={router} />);
    return {
      focused, show, view,
      visit: (url: string) => act(async () => { await router.navigate(url); }),
      advance: (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); }),
      update: (isRunning: boolean, extra: Partial<SessionStatusInfo> = {}) => act(async () => {
        snapshot = new Map([['task', {
          isRunning, hasError: false, hasPendingPermission: false, hasPendingAskUser: false,
          hasPendingPlanReview: false, hasPendingPluginSetup: false, ...extra,
        }]]);
        for (const listener of listeners) listener();
      }),
    };
  }

  it.each(['/settings', '/cloud-settings', '/device-settings'])(
    'delivers one completion while the sidebar is absent on %s',
    async path => {
      const { update, advance, show, visit } = openLayout(path);
      await update(true);
      await update(false);
      await advance(499);
      expect(show).not.toHaveBeenCalled();
      await advance(1);
      expect(show).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: 'task', title: 'Background task', kind: 'done',
        channels: { desktop: true, mobile: true, feishu: true },
      }));
      await visit('/cc-agent/new');
      await advance(500);
      expect(show).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['running', 'debouncing'])('preserves a %s turn on the way into settings', async phase => {
    const { update, advance, show, visit } = openLayout();
    await update(true);
    if (phase === 'running') await visit('/settings');
    await update(false);
    await advance(250);
    if (phase === 'debouncing') await visit('/settings');
    await advance(250);
    expect(show).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'task', kind: 'done' }));
  });

  it('keeps suppressing foreground, resumed and unmounted completions', async () => {
    const { update, advance, show, view, focused } = openLayout('/settings');
    focused.mockReturnValue(true);
    await update(true);
    await update(false);
    await advance(500);
    focused.mockReturnValue(false);
    await update(true);
    await update(false);
    await advance(499);
    await update(true);
    await advance(500);
    await update(false);
    view.unmount();
    await advance(500);
    expect(show).not.toHaveBeenCalled();
  });

  it('leaves notifications to the primary window when an unfocused task window receives events', async () => {
    const initialUrl = window.location.href;
    try {
      window.history.replaceState(null, '', '?secondaryWindow=1&bootSession=other');
      const { update, advance, show, visit } = openLayout('/cc-agent/other');
      await update(true);
      await update(false);
      await advance(500);
      await visit('/settings');
      await update(true, { hasPendingAskUser: true, pendingRequestKeys: ['ask:secondary'] });
      await update(false, { hasError: true });
      await advance(500);
      expect(show).not.toHaveBeenCalled();
    } finally {
      window.history.replaceState(null, '', initialUrl);
    }
  });

  it('delivers pending requests and errors once across sidebar remounts', async () => {
    const { update, show, visit } = openLayout('/settings');
    await update(true, { hasPendingAskUser: true, pendingRequestKeys: ['ask:one'] });
    await visit('/cc-agent/new');
    await visit('/settings');
    expect(show).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ kind: 'needs-reply' }));
    await update(false, { hasError: true });
    await visit('/cc-agent/new');
    expect(show).toHaveBeenCalledTimes(2);
    expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'error' }));
  });
});

describe('MainLayout shared task reads across settings routes', () => {
  const task = { sharedTaskId: 'share', sessionId: 'shared-session', ownerAccountId: 'host', hostDeviceId: 'host-device', title: 'Shared task', revision: 1 };
  const peer = sharedTaskHostPeer(task.sharedTaskId, task.hostDeviceId);

  afterEach(() => {
    cleanup();
    sharedTasks.enabled = false;
    vi.useRealTimers();
  });

  async function openLayout() {
    vi.useFakeTimers();
    sharedTasks.enabled = true;
    setDataOwnerGeneration('test-owner');
    let offline = false;
    let hostSession: ((state: { deviceId: string; connected: boolean }) => void) | undefined;
    const lists = vi.fn();
    const openLink = vi.fn(async (_peer: string) => { if (offline) throw new Error('[DEVICE_LINK_DEVICE_OFFLINE] DEVICE_OFFLINE'); });
    const read = vi.fn(async (_peer: string, _channel: string, _args: unknown[]) => {
      if (offline) throw new Error('[DEVICE_LINK_DEVICE_OFFLINE] DEVICE_OFFLINE');
      return { id: task.sessionId, source: 'desktop' };
    });
    const deviceLink = {
      openLink, invoke: read,
      closeLink: vi.fn(async () => {}), subscribe: vi.fn(async () => {}), unsubscribe: vi.fn(async () => {}),
      listDevices: vi.fn(async () => []), getStatus: vi.fn(async () => ({ status: 'online' })),
      onStatusChanged: noopUnsubscribe, onPresenceChanged: noopUnsubscribe,
      onPeerLinkReset: noopUnsubscribe, onPeerLinkReopened: noopUnsubscribe,
      onSharedTaskHostSession: (listener: typeof hostSession) => { hostSession = listener; return () => { hostSession = undefined; }; },
    };
    Object.assign(installElectronApi('darwin'), {
      deviceLink,
      sharedTask: { account: vi.fn(async ({ action }: { action: string }) => {
        if (action !== 'list') return [];
        lists();
        return [task];
      }) },
    });
    let navigate!: ReturnType<typeof useNavigate>;
    function Page() { navigate = useNavigate(); return null; }
    render(
      <MemoryRouter initialEntries={['/cc-agent/new']}>
        <Routes><Route element={<MainLayout />}><Route path="*" element={<Page />} /></Route></Routes>
      </MemoryRouter>,
    );
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    await advance(0);
    return {
      lists, openLink, read, advance,
      requests: () => openLink.mock.calls.length + read.mock.calls.length,
      visit: (url: string) => act(async () => { navigate(url); await vi.advanceTimersByTimeAsync(0); }),
      setHost: (connected: boolean) => act(async () => {
        offline = !connected;
        hostSession?.({ deviceId: peer, connected });
        await vi.advanceTimersByTimeAsync(0);
      }),
    };
  }

  it('keeps backing off an offline host after a visit to settings', async () => {
    const { lists, openLink, read, requests, advance, visit, setHost } = await openLayout();
    expect([lists, openLink, read].map(call => call.mock.calls.length)).toEqual([1, 1, 1]);
    await setHost(false);
    await advance(10 * 60_000);
    expect(read).toHaveBeenCalledTimes(5);
    const before = requests();
    await visit('/settings');
    await advance(1_000);
    await visit('/cc-agent/new');
    await advance(10 * 60_000);
    expect(requests() - before).toBe(2);
    expect(openLink).toHaveBeenCalledTimes(1);
  });

  it('shows a host that came back during settings without waiting for the backoff', async () => {
    const { advance, visit, setHost } = await openLayout();
    await setHost(false);
    await advance(10 * 60_000);
    await visit('/settings');
    await setHost(true);
    await visit('/cc-agent/new');
    expect(remoteProjectsStore.getMergedRemoteSessions()).toEqual([
      expect.objectContaining({ id: task.sessionId, deviceLinkConnectionStatus: 'connected' }),
    ]);
  });
});

it('surfaces the tab limit when a returned sidebar command cannot add a file tab in the main window', async () => {
  const sessionId = 'limit-task';
  const { api } = await mountDraftRoute({ platform: 'win32', sessionId });
  const tabs = [
    { id: 'tab-a', kind: 'file-browser', state: { selectedFilePath: 'drafts/report.pdf' } },
    ...Array.from({ length: 18 }, (_, index) => ({
      id: `other-${index}`,
      kind: 'file-browser',
      state: { selectedFilePath: `other-${index}.pdf` },
    })),
    { id: 'follow-up', kind: 'side-chat', state: { sessionId: 'child' } },
  ];
  window.electronAPI.localDb = {
    rightSidebarTabs: {
      list: async () => ({ tabs, activeTabId: 'follow-up' }),
      upsert: vi.fn(async () => ({ ok: true })),
      setActive: vi.fn(async () => ({ ok: true })),
    },
  } as unknown as Window['electronAPI']['localDb'];
  await act(() => ensureHydrated(sessionId));
  const onCommandCalls = api.rightSidebarWindow.onCommand.mock.calls as unknown as Array<
    [(command: RsbWindowCommand) => void]
  >;
  const listener = onCommandCalls[0]?.[0];
  expect(listener).toBeTypeOf('function');
  const errorSpy = vi.spyOn(toast, 'error');
  await act(async () => {
    listener({
      type: 'open-file-browser',
      sessionId,
      relPath: 'reference/report.pdf',
      targetKind: 'file',
    });
  });
  await waitFor(() => expect(errorSpy).toHaveBeenCalledTimes(1));
  expect(String(errorSpy.mock.calls[0][0])).toMatch(/RIGHT_SIDEBAR_TOO_MANY_TABS|tab limit|标签/);
  expect(getBucket(sessionId).tabs).toEqual(tabs);
  expect(getBucket(sessionId).activeTabId).toBe('follow-up');
});

async function mountTerminalShortcut(opts?: { deviceLinkDeviceId?: string }) {
  terminalHarness.enabled = true;
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('requestIdleCallback', (callback: IdleRequestCallback) => setTimeout(() => callback({ didTimeout: false, timeRemaining: () => 50 }), 0));
  vi.stubGlobal('cancelIdleCallback', (id: number) => clearTimeout(id));
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
  const sessionId = 'terminal-shortcut-task';
  const mounted = await mountDraftRoute({ platform: 'darwin', sessionId, deviceLinkDeviceId: opts?.deviceLinkDeviceId });
  const chat = screen.getByRole('textbox', { name: 'chat draft' });
  const shortcut = () => fireEvent.keyDown(document.activeElement!, { key: '`', code: 'Backquote', ctrlKey: true });
  chat.focus();
  return { ...mounted, chat, shortcut, sessionId };
}

it('refocuses the existing terminal once under StrictMode', async () => {
  const { api, chat, shortcut, sessionId } = await mountTerminalShortcut();
  await act(async () => { shortcut(); });
  const terminal = await screen.findByRole('textbox', { name: 'terminal input' });
  await waitFor(() => expect(document.activeElement).toBe(terminal));

  chat.focus();
  terminalHarness.focus.mockClear();
  await act(async () => { shortcut(); });
  await waitFor(() => expect(document.activeElement).toBe(terminal));
  expect(terminalHarness.focus).toHaveBeenCalledOnce();
  expect(api.terminal.create).toHaveBeenCalledOnce();
  expect(getBucket(sessionId).tabs.filter((tab) => tab.kind === 'terminal')).toHaveLength(1);
  expect(api.terminal.write).not.toHaveBeenCalled();
});

async function coverTerminalWithPinnedTab() {
  const ghost: InstalledGhost = {
    dir: '/fixture/pinned', enabled: true, approval: { state: 'legacy-unapproved' },
    manifest: { schemaVersion: 2, id: 'terminal-pinned', name: 'Pinned panel', version: '1.0.0', kind: 'chip', entry: 'index.js', mainView: { html: 'index.html' } },
  };
  terminalHarness.ghosts = [ghost];
  let pinnedId = '';
  await act(async () => {
    pinnedId = addGlobalPluginTab(installedGhostStoragePart(ghost), { groupId: 'right', ghost })!.id;
    setActiveGlobalTabId(pinnedId);
  });
  expect(getActiveGlobalTabId()).toBe(pinnedId);
  return pinnedId;
}

it('reveals the terminal in its own group before the shortcut frame checks visibility', async () => {
  const { chat, shortcut, sessionId } = await mountTerminalShortcut();
  await act(async () => { shortcut(); });
  const terminal = await screen.findByRole('textbox', { name: 'terminal input' });
  await waitFor(() => expect(document.activeElement).toBe(terminal));
  const terminalId = getBucket(sessionId).activeTabId!;
  const pinnedId = await coverTerminalWithPinnedTab();
  await act(async () => { setGroupActiveTabId('left', sessionId, 'other-group-tab'); });
  const isFocusable = () => xtermEntries.get(terminalId)?.terminal.element?.parentElement?.dataset.terminalShortcut === terminalId;
  expect(isFocusable()).toBe(false);
  const visibleAtReveal = vi.fn(() => isFocusable());
  const unsubscribe = subscribeRevealSessionTab(visibleAtReveal);
  try {
    chat.focus();
    await act(async () => { shortcut(); });
    expect(visibleAtReveal).toHaveBeenCalledExactlyOnceWith(sessionId, terminalId);
    expect(visibleAtReveal).toHaveReturnedWith(false);
    await waitFor(() => expect(document.activeElement).toBe(terminal));
    expect(getActiveGlobalTabId()).toBeNull();
    expect(getGroupActiveTabId('right', sessionId)).toBe(terminalId);
    expect(getGroupActiveTabId('left', sessionId)).toBe('other-group-tab');
  } finally {
    unsubscribe();
  }
});

it.each(['waiting for the route', 'retrying a busy route'])(
  'keeps the pin and user focus when clicking elsewhere while %s',
  async mode => {
    const { api, chat, shortcut, sessionId } = await mountTerminalShortcut();
    await act(async () => { shortcut(); });
    const terminal = await screen.findByRole('textbox', { name: 'terminal input' });
    await waitFor(() => expect(document.activeElement).toBe(terminal));
    const terminalId = getBucket(sessionId).activeTabId!;
    const pinnedId = await coverTerminalWithPinnedTab();
    chat.focus();
    terminalHarness.focus.mockClear();
    api.rightSidebarWindow.sendCommand.mockClear();
    const route = Promise.withResolvers<string>();
    if (mode === 'retrying a busy route') api.rightSidebarWindow.sendCommand.mockResolvedValueOnce('busy');
    api.rightSidebarWindow.sendCommand.mockReturnValueOnce(route.promise);

    await act(async () => { shortcut(); });
    expect(api.rightSidebarWindow.sendCommand).toHaveBeenCalledOnce();
    const other = screen.getByRole('button', { name: 'Other control' });
    fireEvent.pointerDown(other);
    other.focus();
    fireEvent.click(other);
    expect(document.activeElement).toBe(other);
    await act(async () => { route.resolve('attached'); });
    await waitFor(() => expect(api.rightSidebarWindow.sendCommand).toHaveBeenCalledTimes(mode === 'retrying a busy route' ? 2 : 1));
    for (let frame = 0; frame < 3; frame++) {
      await act(async () => { await new Promise<void>((resolve) => requestAnimationFrame(() => resolve())); });
    }

    expect(getActiveGlobalTabId()).toBe(pinnedId);
    expect(document.activeElement).toBe(other);
    expect(terminalHarness.focus).not.toHaveBeenCalled();
    expect(api.terminal.create).toHaveBeenCalledOnce();
    expect(getBucket(sessionId).tabs.filter(tab => tab.kind === 'terminal').map(tab => tab.id)).toEqual([terminalId]);
  },
);

it('ignores generic reveal notifications and retains the restart control after exit', async () => {
  const { api, chat, shortcut, sessionId } = await mountTerminalShortcut();
  await act(async () => { shortcut(); });
  const terminal = await screen.findByRole('textbox', { name: 'terminal input' });
  await waitFor(() => expect(document.activeElement).toBe(terminal));
  const terminalId = getBucket(sessionId).activeTabId!;
  chat.focus();
  await act(async () => { requestRevealSessionTab(sessionId, terminalId); });
  expect(document.activeElement).toBe(chat);
  expect(api.terminal.onExit).toHaveBeenCalled();

  await act(async () => {
    for (const [onExit] of api.terminal.onExit.mock.calls) {
      onExit({ id: terminalId, exit: { code: 1, signal: null } });
    }
  });
  const restart = await screen.findByRole('button', { name: 'rightSidebar.terminal.restart' });
  expect(restart).toBeTruthy();
  terminalHarness.focus.mockClear();
  await act(async () => { shortcut(); });
  await act(async () => { await new Promise<void>((resolve) => requestAnimationFrame(() => resolve())); });
  expect(document.activeElement).toBe(chat);
  expect(terminalHarness.focus).not.toHaveBeenCalled();
});

it('cancels late focus after a click, a task switch or a newer shortcut and leaves detached routing to its window', async () => {
  const { api, chat, shortcut, sessionId, switchTask, view } = await mountTerminalShortcut();
  await act(async () => { shortcut(); });
  const terminal = await screen.findByRole('textbox', { name: 'terminal input' });
  await waitFor(() => expect(document.activeElement).toBe(terminal));
  const frame = async () => { await act(async () => { await new Promise<void>((resolve) => requestAnimationFrame(() => resolve())); }); };
  chat.focus();
  terminalHarness.focus.mockClear();
  const first = Promise.withResolvers<string>();
  api.rightSidebarWindow.sendCommand.mockReturnValueOnce(first.promise);
  await act(async () => { shortcut(); });
  const other = screen.getByRole('button', { name: 'Other control' });
  fireEvent.pointerDown(other);
  other.focus();
  await act(async () => { first.resolve('attached'); });
  await frame();
  expect(document.activeElement).toBe(other);
  expect(terminalHarness.focus).not.toHaveBeenCalled();

  const old = Promise.withResolvers<string>();
  api.rightSidebarWindow.sendCommand.mockReturnValueOnce(old.promise);
  chat.focus();
  await act(async () => { shortcut(); });
  await act(async () => { shortcut(); });
  await frame();
  expect(terminalHarness.focus).toHaveBeenCalledOnce();
  await act(async () => { old.resolve('attached'); });
  await frame();
  expect(terminalHarness.focus).toHaveBeenCalledOnce();

  const waiting = Promise.withResolvers<string>();
  api.rightSidebarWindow.sendCommand.mockReturnValueOnce(waiting.promise);
  chat.focus();
  await act(async () => { shortcut(); });
  await act(async () => { switchTask('another-task'); });
  await act(async () => { waiting.resolve('attached'); });
  await frame();
  expect(terminalHarness.focus).toHaveBeenCalledOnce();
  expect(getBucket(sessionId).tabs.filter((tab) => tab.kind === 'terminal')).toHaveLength(1);
  expect(getBucket('another-task').tabs).toHaveLength(0);

  api.rightSidebarWindow.sendCommand.mockResolvedValueOnce('routed');
  await act(async () => { shortcut(); });
  await frame();
  expect(api.rightSidebarWindow.sendCommand).toHaveBeenLastCalledWith({ command: { type: 'open-terminal', sessionId: 'another-task' }, allowOpen: true, userInitiated: true });
  expect(getBucket('another-task').tabs).toHaveLength(0);
  expect(api.rightSidebarWindow.open).not.toHaveBeenCalled();
  view.unmount();
  await frame();
  expect(terminalHarness.focus).toHaveBeenCalledOnce();
});

it('reopens a collapsed terminal once and invalidates pending focus on pointer interaction or unmount', async () => {
  const { api, trigger, chat, shortcut, view } = await mountTerminalShortcut();
  await act(async () => { shortcut(); });
  const terminal = await screen.findByRole('textbox', { name: 'terminal input' });
  await waitFor(() => expect(document.activeElement).toBe(terminal));
  fireEvent.click(trigger.querySelector('button')!);
  await waitFor(() => expect(trigger.querySelector('button')?.getAttribute('aria-expanded')).toBe('false'));
  chat.focus();
  terminalHarness.focus.mockClear();
  await act(async () => { shortcut(); });
  await waitFor(() => expect(trigger.querySelector('button')?.getAttribute('aria-expanded')).toBe('true'));
  await act(async () => { await new Promise<void>((resolve) => requestAnimationFrame(() => resolve())); });
  expect(document.activeElement).toBe(chat);
  expect(terminalHarness.focus).not.toHaveBeenCalled();
  expect(api.terminal.create).toHaveBeenCalledOnce();

  const frames = new Map<number, FrameRequestCallback>();
  let id = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++id, callback);
    return id;
  });
  vi.stubGlobal('cancelAnimationFrame', (frame: number) => frames.delete(frame));
  chat.focus();
  terminalHarness.focus.mockClear();
  await act(async () => { shortcut(); });
  const pending = id;
  expect(frames.has(pending)).toBe(true);
  const other = screen.getByRole('button', { name: 'Other control' });
  fireEvent.pointerDown(other);
  other.focus();
  await act(async () => { frames.get(pending)?.(performance.now()); });
  frames.delete(pending);
  expect(document.activeElement).toBe(other);

  chat.focus();
  await act(async () => { shortcut(); });
  expect(frames.has(id)).toBe(true);
  view.unmount();
  expect(frames.has(id)).toBe(false);
  expect(terminalHarness.focus).not.toHaveBeenCalled();
});

it.each(['waiting for the route', 'retrying a busy route'])(
  'still opens one terminal after a pointer interaction while %s',
  async (mode) => {
    const { api, shortcut, sessionId, trigger } = await mountTerminalShortcut();
    const pending = Promise.withResolvers<string>();
    api.rightSidebarWindow.sendCommand.mockReturnValueOnce(mode === 'retrying a busy route' ? Promise.resolve('busy') : pending.promise);
    await act(async () => { shortcut(); });
    const other = screen.getByRole('button', { name: 'Other control' });
    fireEvent.pointerDown(other);
    other.focus();
    await act(async () => { pending.resolve('attached'); });
    await waitFor(() => expect(trigger.querySelector('button')?.getAttribute('aria-expanded')).toBe('true'));
    await waitFor(() => expect(api.terminal.create).toHaveBeenCalledOnce());
    expect(getBucket(sessionId).tabs.filter((tab) => tab.kind === 'terminal')).toHaveLength(1);
    expect(api.rightSidebarWindow.sendCommand).toHaveBeenCalledTimes(mode === 'retrying a busy route' ? 2 : 1);
  },
);

it('focuses a new terminal from the add menu after the menu restores focus to its trigger', async () => {
  const { api, shortcut } = await mountTerminalShortcut();
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 40));
  await act(async () => { shortcut(); });
  const original = await screen.findByRole('textbox', { name: 'terminal input' });
  await waitFor(() => expect(document.activeElement).toBe(original));

  const add = screen.getByRole('button', { name: 'rightSidebar.tabs.addAria' });
  fireEvent.pointerDown(add, { button: 0, ctrlKey: false, pointerType: 'mouse' });
  const item = await screen.findByRole('menuitem', { name: 'rightSidebar.tabs.kinds.terminal' });
  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++frameId, callback);
    return frameId;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));

  await act(async () => {
    item.focus();
    fireEvent.click(item);
  });
  await waitFor(() => expect(api.terminal.create).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(document.activeElement).toBe(add));
  const terminal = screen.getByRole('textbox', { name: 'terminal input' });
  expect(terminal).not.toBe(original);
  await act(async () => {
    for (const [id, callback] of [...frames]) {
      if (frames.delete(id)) callback(performance.now());
    }
  });
  expect(document.activeElement).toBe(terminal);
});

it('reveals a newly created terminal when covered by a same-group global plugin tab', async () => {
  const { chat, shortcut, sessionId } = await mountTerminalShortcut();
  await coverTerminalWithPinnedTab();
  const revealed = vi.fn();
  const unsubscribe = subscribeRevealSessionTab(revealed);
  try {
    chat.focus();
    await act(async () => { shortcut(); });
    await waitFor(() => expect(getBucket(sessionId).tabs.some((tab) => tab.kind === 'terminal')).toBe(true));
    const terminalId = getBucket(sessionId).tabs.find((tab) => tab.kind === 'terminal')!.id;
    await waitFor(() => expect(revealed).toHaveBeenCalledExactlyOnceWith(sessionId, terminalId));
    expect(getActiveGlobalTabId()).toBeNull();
    expect(getGroupActiveTabId('right', sessionId)).toBe(terminalId);
  } finally {
    unsubscribe();
  }
});

it('reveals a collapsed terminal covered by a same-group global plugin tab once', async () => {
  const { api, trigger, chat, shortcut, sessionId } = await mountTerminalShortcut();
  await act(async () => { shortcut(); });
  const terminal = await screen.findByRole('textbox', { name: 'terminal input' });
  await waitFor(() => expect(document.activeElement).toBe(terminal));
  const terminalId = getBucket(sessionId).activeTabId!;
  fireEvent.click(trigger.querySelector('button')!);
  await waitFor(() => expect(trigger.querySelector('button')?.getAttribute('aria-expanded')).toBe('false'));
  await coverTerminalWithPinnedTab();
  const revealed = vi.fn();
  const unsubscribe = subscribeRevealSessionTab(revealed);
  try {
    chat.focus();
    terminalHarness.focus.mockClear();
    await act(async () => { shortcut(); });
    await waitFor(() => expect(trigger.querySelector('button')?.getAttribute('aria-expanded')).toBe('true'));
    await waitFor(() => expect(revealed).toHaveBeenCalledExactlyOnceWith(sessionId, terminalId));
    expect(getActiveGlobalTabId()).toBeNull();
    expect(getGroupActiveTabId('right', sessionId)).toBe(terminalId);
    expect(api.terminal.create).toHaveBeenCalledOnce();
    expect(getBucket(sessionId).tabs.filter((tab) => tab.kind === 'terminal')).toHaveLength(1);
  } finally {
    unsubscribe();
  }
});

it('reveals a terminal on a paired device when covered by a same-group global plugin tab without local focus', async () => {
  const { chat, shortcut, sessionId } = await mountTerminalShortcut({ deviceLinkDeviceId: 'paired-device-1' });
  await coverTerminalWithPinnedTab();
  const revealed = vi.fn();
  const unsubscribe = subscribeRevealSessionTab(revealed);
  try {
    chat.focus();
    terminalHarness.focus.mockClear();
    await act(async () => { shortcut(); });
    await waitFor(() => expect(getBucket(sessionId).tabs.some((tab) => tab.kind === 'terminal')).toBe(true));
    const terminalId = getBucket(sessionId).tabs.find((tab) => tab.kind === 'terminal')!.id;
    await waitFor(() => expect(revealed).toHaveBeenCalledExactlyOnceWith(sessionId, terminalId));
    await act(async () => { await new Promise<void>((resolve) => requestAnimationFrame(() => resolve())); });
    expect(getActiveGlobalTabId()).toBeNull();
    expect(getGroupActiveTabId('right', sessionId)).toBe(terminalId);
    expect(document.activeElement).toBe(chat);
    expect(terminalHarness.focus).not.toHaveBeenCalled();
  } finally {
    unsubscribe();
  }
});

it('preserves a newer global selection made while waiting for the attached terminal route', async () => {
  const { api, chat, shortcut, sessionId } = await mountTerminalShortcut();
  const firstPinnedId = await coverTerminalWithPinnedTab();
  const secondGhost: InstalledGhost = {
    dir: '/fixture/pinned-2', enabled: true, approval: { state: 'legacy-unapproved' },
    manifest: { schemaVersion: 2, id: 'terminal-pinned-2', name: 'Pinned panel 2', version: '1.0.0', kind: 'chip', entry: 'index.js', mainView: { html: 'index.html' } },
  };
  terminalHarness.ghosts = [...terminalHarness.ghosts, secondGhost];
  let secondPinnedId = '';
  await act(async () => {
    secondPinnedId = addGlobalPluginTab(installedGhostStoragePart(secondGhost), { groupId: 'right', ghost: secondGhost })!.id;
    setActiveGlobalTabId(firstPinnedId);
  });
  api.rightSidebarWindow.sendCommand.mockClear();
  const route = Promise.withResolvers<string>();
  api.rightSidebarWindow.sendCommand.mockReturnValueOnce(route.promise);
  const revealed = vi.fn();
  const unsubscribe = subscribeRevealSessionTab(revealed);
  try {
    chat.focus();
    await act(async () => { shortcut(); });
    expect(api.rightSidebarWindow.sendCommand).toHaveBeenCalledOnce();
    await act(async () => { setActiveGlobalTabId(secondPinnedId); });
    expect(document.activeElement).toBe(chat);
    await act(async () => { route.resolve('attached'); });
    await waitFor(() => expect(getBucket(sessionId).tabs.some((tab) => tab.kind === 'terminal')).toBe(true));
    expect(revealed).not.toHaveBeenCalled();
    expect(getActiveGlobalTabId()).toBe(secondPinnedId);
  } finally {
    unsubscribe();
  }
});

it('reveals Review covered by a visible same-group global plugin tab before closing it once visible', async () => {
  const { shortcut, sessionId } = await mountTerminalShortcut();
  await act(async () => { shortcut(); });
  await waitFor(() => expect(getBucket(sessionId).tabs.some((tab) => tab.kind === 'terminal')).toBe(true));
  const reviewTab = await act(async () => addOrFocusSingletonTab(sessionId, 'review', null));
  await waitFor(() => expect(getBucket(sessionId).activeTabId).toBe(reviewTab.id));
  await coverTerminalWithPinnedTab();
  const revealed = vi.fn();
  const unsubscribe = subscribeRevealSessionTab(revealed);
  try {
    await act(async () => {
      dispatchInputDeviceAction({ type: 'command', commandId: 'toggleReviewTab' });
    });
    await waitFor(() => expect(revealed).toHaveBeenCalledExactlyOnceWith(sessionId, reviewTab.id));
    expect(getBucket(sessionId).tabs.some((tab) => tab.id === reviewTab.id)).toBe(true);
    expect(getActiveGlobalTabId()).toBeNull();
    expect(getGroupActiveTabId('right', sessionId)).toBe(reviewTab.id);

    await act(async () => {
      dispatchInputDeviceAction({ type: 'command', commandId: 'toggleReviewTab' });
    });
    await waitFor(() => expect(getBucket(sessionId).tabs.some((tab) => tab.kind === 'review')).toBe(false));
  } finally {
    unsubscribe();
  }
});

it('closes Review when the same-group global plugin tab is disabled', async () => {
  const { shortcut, sessionId } = await mountTerminalShortcut();
  await act(async () => { shortcut(); });
  await waitFor(() => expect(getBucket(sessionId).tabs.some((tab) => tab.kind === 'terminal')).toBe(true));
  const reviewTab = await act(async () => addOrFocusSingletonTab(sessionId, 'review', null));
  await waitFor(() => expect(getBucket(sessionId).activeTabId).toBe(reviewTab.id));
  await coverTerminalWithPinnedTab();
  terminalHarness.ghosts = [];
  await act(async () => {
    dispatchInputDeviceAction({ type: 'command', commandId: 'toggleReviewTab' });
  });
  await waitFor(() => expect(getBucket(sessionId).tabs.some((tab) => tab.kind === 'review')).toBe(false));
});

it('preserves a newer global selection made while waiting for the attached toggleReviewTab route', async () => {
  const { api, shortcut, sessionId } = await mountTerminalShortcut();
  await act(async () => { shortcut(); });
  await waitFor(() => expect(getBucket(sessionId).tabs.some((tab) => tab.kind === 'terminal')).toBe(true));
  const reviewTab = await act(async () => addOrFocusSingletonTab(sessionId, 'review', null));
  await waitFor(() => expect(getBucket(sessionId).activeTabId).toBe(reviewTab.id));
  const firstPinnedId = await coverTerminalWithPinnedTab();
  const secondGhost: InstalledGhost = {
    dir: '/fixture/pinned-2', enabled: true, approval: { state: 'legacy-unapproved' },
    manifest: { schemaVersion: 2, id: 'terminal-pinned-2', name: 'Pinned panel 2', version: '1.0.0', kind: 'chip', entry: 'index.js', mainView: { html: 'index.html' } },
  };
  terminalHarness.ghosts = [...terminalHarness.ghosts, secondGhost];
  let secondPinnedId = '';
  await act(async () => {
    secondPinnedId = addGlobalPluginTab(installedGhostStoragePart(secondGhost), { groupId: 'right', ghost: secondGhost })!.id;
    setActiveGlobalTabId(firstPinnedId);
  });
  api.rightSidebarWindow.sendCommand.mockClear();
  const route = Promise.withResolvers<string>();
  api.rightSidebarWindow.sendCommand.mockReturnValueOnce(route.promise);
  const tabDeferred = Promise.withResolvers<typeof reviewTab>();
  const addTabSpy = vi.spyOn(rightSidebarStore, 'addOrFocusSingletonTab').mockReturnValueOnce(tabDeferred.promise);
  const revealed = vi.fn();
  const unsubscribe = subscribeRevealSessionTab(revealed);
  try {
    await act(async () => {
      dispatchInputDeviceAction({ type: 'command', commandId: 'toggleReviewTab' });
    });
    expect(api.rightSidebarWindow.sendCommand).toHaveBeenCalledOnce();
    await act(async () => { route.resolve('attached'); });
    await waitFor(() => expect(addTabSpy).toHaveBeenCalledWith(sessionId, 'review', null));
    await act(async () => { setActiveGlobalTabId(secondPinnedId); });
    await act(async () => {
      tabDeferred.resolve(reviewTab);
      await tabDeferred.promise.then(() => undefined);
    });
    expect(revealed).not.toHaveBeenCalled();
    expect(getBucket(sessionId).tabs.some((tab) => tab.id === reviewTab.id)).toBe(true);
    expect(getActiveGlobalTabId()).toBe(secondPinnedId);
  } finally {
    addTabSpy.mockRestore();
    unsubscribe();
  }
});

it('reveals a merged-back session tab over a restored same-group global plugin tab and skips stale reveals', async () => {
  const { api, shortcut, sessionId } = await mountTerminalShortcut();
  const returnListener = api.sidebarTabWindow.onTabReturned.mock.calls.at(-1)?.[0] as
    | ((payload: { sessionId: string | null; tabId: string; snapshot: unknown; reason: string }) => void)
    | undefined;
  expect(returnListener).toBeTypeOf('function');
  await act(async () => { shortcut(); });
  await waitFor(() => expect(getBucket(sessionId).tabs.some((tab) => tab.kind === 'terminal')).toBe(true));
  const terminalId = getBucket(sessionId).tabs.find((tab) => tab.kind === 'terminal')!.id;
  await coverTerminalWithPinnedTab();
  const revealed = vi.fn();
  const unsubscribe = subscribeRevealSessionTab(revealed);
  try {
    await act(async () => {
      returnListener?.({ sessionId, tabId: terminalId, snapshot: null, reason: 'merge' });
    });
    await waitFor(() => expect(revealed).toHaveBeenCalledExactlyOnceWith(sessionId, terminalId));
    expect(getActiveGlobalTabId()).toBeNull();
    expect(getGroupActiveTabId('right', sessionId)).toBe(terminalId);

    revealed.mockClear();
    const secondGhost: InstalledGhost = {
      dir: '/fixture/pinned-merge-2', enabled: true, approval: { state: 'legacy-unapproved' },
      manifest: { schemaVersion: 2, id: 'terminal-pinned-merge-2', name: 'Pinned merge 2', version: '1.0.0', kind: 'chip', entry: 'index.js', mainView: { html: 'index.html' } },
    };
    terminalHarness.ghosts = [...terminalHarness.ghosts, secondGhost];
    let secondPinnedId = '';
    await act(async () => {
      secondPinnedId = addGlobalPluginTab(installedGhostStoragePart(secondGhost), { groupId: 'right', ghost: secondGhost })!.id;
      setActiveGlobalTabId(secondPinnedId);
    });
    const refreshDeferred = Promise.withResolvers<void>();
    const refreshSpy = vi.spyOn(rightSidebarStore, 'refreshSessionFromDb').mockReturnValueOnce(refreshDeferred.promise);
    await act(async () => {
      returnListener?.({ sessionId, tabId: terminalId, snapshot: null, reason: 'merge' });
    });
    const pendingHandoff = getPendingTabHandoff(terminalId);
    expect(pendingHandoff).toBeDefined();
    await act(async () => {
      setActiveGlobalTabId(secondPinnedId);
      setGroupActiveTabId('left', sessionId, 'other-left');
    });
    await act(async () => {
      setActiveGlobalTabId(null);
      setActiveGlobalTabId(secondPinnedId);
      refreshDeferred.resolve();
      await pendingHandoff!.catch(() => undefined).then(() => undefined);
    });
    expect(refreshSpy).toHaveBeenCalledWith(sessionId, { forceTabIds: [terminalId] });
    expect(revealed).not.toHaveBeenCalled();
    expect(getActiveGlobalTabId()).toBe(secondPinnedId);
    refreshSpy.mockRestore();
  } finally {
    unsubscribe();
  }
});
