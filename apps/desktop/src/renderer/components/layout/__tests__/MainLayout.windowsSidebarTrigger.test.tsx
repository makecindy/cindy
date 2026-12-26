// @vitest-environment jsdom
import { useEffect } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, MemoryRouter, Route, RouterProvider, Routes, useLocation, useNavigate, useOutletContext } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createDefaultLayout, type Layout } from '../../../../shared/layoutTree';
import type { SidebarTabWindowOpenRequest } from '../../../../shared/sidebarTabWindow';

const noopUnsubscribe = () => () => {};
const emptyArray: never[] = [];

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));

vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: React.PropsWithChildren) => children,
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
vi.mock('@/cindy-brain/GhostMediaLightboxHost', () => ({ GhostMediaLightboxHost: () => null }));
vi.mock('@/cindy-brain/PluginUiContributions', () => ({
  usePluginUiWindowCandidates: () => ({ settings: emptyArray, sidebarSections: emptyArray, titlebarEntries: emptyArray }),
  PluginUiSlotControls: () => null,
}));
vi.mock('@/cindy-brain/useInstalledGhosts', () => ({
  readInstalledGhostsSnapshot: () => emptyArray,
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
vi.mock('@/features/right-sidebar/RightSidebarShell', () => ({ RightSidebarShell: () => null }));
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
vi.mock('@/hooks/useAppShortcut', () => ({
  useAppShortcut: () => {},
  useAppShortcutDisplay: () => undefined,
}));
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
import { useActiveMainView } from '@/hooks/useActiveMainView';
import { MainViewHistoryProvider } from '@/contexts/MainViewHistoryContext';
import { MainLayout } from '../MainLayout';
import {
  consumeAutomaticSessionRouteRestore,
  consumePendingProjectFocus,
  consumeSessionLinkActivation,
  consumeSidebarSessionNavigation,
  getPendingProjectFocus,
  markAutomaticSessionRouteRestore,
  markSessionLinkActivation,
  markSidebarSessionNavigation,
} from '@/state/pendingProjectFocus';
import { InvisibleWindowDragStrip } from '../windowDrag';
import { _resetRsbWindowStateForTests } from '@/lib/rightSidebarWindowState';
import { __resetRsbFractionMigrationForTests } from '@/hooks/useRightSidebarResize';
import { _resetStore, ensureHydrated, patchTabState } from '@/features/right-sidebar/store';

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
    if (deviceLinkDeviceId) {
      setRightSidebarWorkdir('/workspace/demo', null, deviceLinkDeviceId);
    }
    return () => {
      setRightSidebarAvailable(false);
    };
  }, [deviceLinkDeviceId, sessionId, setRightSidebarAvailable, setRightSidebarSessionId, setRightSidebarWorkdir]);

  return (
    <div data-testid="draft-new-chat-shell" className="relative flex h-full w-full flex-col">
      <InvisibleWindowDragStrip />
      <main data-testid="create-agent-main">New chat content</main>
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
    getDeviceId: vi.fn(async () => 'local-device-id'),
    getFullscreenState: vi.fn(async () => false),
    getCrashDiagnosis: vi.fn(async () => null),
    onFullscreenChange: vi.fn(noopUnsubscribe),
    onNotificationFocusSession: vi.fn(noopUnsubscribe),
    onDeepLinkNavigate: vi.fn(noopUnsubscribe),
    takePendingDeepLink: vi.fn(async () => null),
    onApplicationMenuCommand: vi.fn(noopUnsubscribe),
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
      setContext: vi.fn(async () => {}),
      open: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    },
    sidebarTabWindow: {
      open: vi.fn(async (_request: SidebarTabWindowOpenRequest) => {}),
      getState: vi.fn(async () => ({})),
      onStateChanged: vi.fn(noopUnsubscribe),
      onCommand: vi.fn(noopUnsubscribe),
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
  const view = render(
    <MemoryRouter initialEntries={['/cc-agent/new']}>
      <Routes>
        <Route element={<MainLayout />}>
          <Route
            path="/cc-agent/new"
            element={<DraftNewChatScene deviceLinkDeviceId={opts.deviceLinkDeviceId} sessionId={opts.sessionId} />}
          />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
  const trigger = await screen.findByTestId('right-sidebar-fixed-trigger');
  return { view, trigger, api };
}

afterEach(() => {
  cleanup();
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

describe('MainLayout session locate on route restoration', () => {
  type LayoutNavigate = (url: string, options?: { state?: unknown; replace?: boolean }) => void;
  function mountLayout(path: string) {
    installElectronApi('darwin');
    let navigateTo: LayoutNavigate | null = null;
    let restoreTaskView: (() => void) | null = null;
    const NavigatorProbe = () => {
      const navigate = useNavigate();
      const location = useLocation();
      const { navigateToView } = useActiveMainView();
      useEffect(() => {
        navigateTo = navigate;
        restoreTaskView = () => navigateToView('cc-agent');
      }, [navigate, navigateToView]);
      return <output data-testid="probe-location">{location.pathname}{location.search}</output>;
    };
    render(
      <MainViewHistoryProvider>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route element={<MainLayout />}>
              <Route path="*" element={<NavigatorProbe />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </MainViewHistoryProvider>,
    );
    return {
      visit: (url: string, options?: { state?: unknown; replace?: boolean }) => act(async () => {
        expect(navigateTo).not.toBeNull();
        navigateTo?.(url, options);
      }),
      restoreTaskView: () => act(async () => {
        expect(restoreTaskView).not.toBeNull();
        restoreTaskView?.();
      }),
    };
  }

  afterEach(() => {
    consumePendingProjectFocus();
    consumeAutomaticSessionRouteRestore('__reset__');
    consumeSessionLinkActivation('__reset__');
    consumeSidebarSessionNavigation('__reset__');
  });

  it('does not locate when the renderer reloads directly on an ordinary task', () => {
    mountLayout('/cc-agent/reloaded-task');
    expect(getPendingProjectFocus()).toBeNull();
  });

  it('does not locate when the cc-agent index restores the last task', async () => {
    const { visit } = mountLayout('/cc-agent');
    markAutomaticSessionRouteRestore('/cc-agent/restored-task');
    await visit('/cc-agent/restored-task');
    expect(getPendingProjectFocus()).toBeNull();
  });

  it('does not locate when leaving the cc-agent index without an explicit entry', async () => {
    const { visit } = mountLayout('/cc-agent');
    await visit('/cc-agent/restored-task');
    expect(getPendingProjectFocus()).toBeNull();
  });

  it('still locates an explicit navigation to an ordinary session route', async () => {
    const { visit } = mountLayout('/settings');
    await visit('/cc-agent/opened-task');
    expect(getPendingProjectFocus()).toMatchObject({ workingDir: '', sessionId: 'opened-task' });
  });

  it('does not locate when the sidebar restores the last task view from another route', async () => {
    const { visit, restoreTaskView } = mountLayout('/cc-agent/prior-task');
    expect(screen.getByTestId('probe-location').textContent).toBe('/cc-agent/prior-task');
    await visit('/plugins');
    expect(screen.getByTestId('probe-location').textContent).toBe('/plugins');
    await restoreTaskView();
    expect(screen.getByTestId('probe-location').textContent).toBe('/cc-agent/prior-task');
    expect(getPendingProjectFocus()).toBeNull();
  });

  it('does not locate a task switched from the sidebar', async () => {
    const { visit } = mountLayout('/cc-agent/current-task');
    markSidebarSessionNavigation('/cc-agent/switched-task');
    await visit('/cc-agent/switched-task');
    expect(getPendingProjectFocus()).toBeNull();
  });

  it('still locates an explicit navigation to an ordinary session route after an unrelated commit', async () => {
    const { visit } = mountLayout('/cc-agent/current-task');
    markSidebarSessionNavigation('/cc-agent/switched-task');
    await visit('/cc-agent/switched-task');
    await visit('/cc-agent/external-task');
    expect(getPendingProjectFocus()).toMatchObject({ workingDir: '', sessionId: 'external-task' });
  });

  it('still locates an ordinary session opened from a notification', async () => {
    mountLayout('/cc-agent/reloaded-task');
    expect(getPendingProjectFocus()).toBeNull();
    window.electronAPI.localDb = {
      sessions: { get: vi.fn(async () => null) },
    } as unknown as Window['electronAPI']['localDb'];
    const focusSession = vi.mocked(window.electronAPI.onNotificationFocusSession).mock.calls[0]?.[0];
    expect(typeof focusSession).toBe('function');
    await act(async () => {
      focusSession?.('notified-task');
    });
    await waitFor(() => {
      expect(getPendingProjectFocus()).toMatchObject({ workingDir: '', sessionId: 'notified-task' });
    });
  });

  it('locates a same-task message link that only changes navigation state', async () => {
    const { visit } = mountLayout('/cc-agent/same-task');
    expect(getPendingProjectFocus()).toBeNull();
    markSessionLinkActivation('/cc-agent/same-task');
    await visit('/cc-agent/same-task', {
      state: {
        searchJump: {
          kind: 'conversation-search',
          sessionId: 'same-task',
          messageId: 'm1',
          messageIdKind: 'clientId',
          messageClientId: 'm1',
        },
      },
    });
    expect(getPendingProjectFocus()).toMatchObject({ workingDir: '', sessionId: 'same-task' });
  });

  it('does not locate same-path commits that only restore or canonicalize state', async () => {
    const { visit } = mountLayout('/cc-agent/same-task');
    expect(getPendingProjectFocus()).toBeNull();
    await visit('/cc-agent/same-task', {
      state: {
        searchJump: {
          kind: 'conversation-search',
          sessionId: 'same-task',
          messageId: 'm1',
          messageIdKind: 'clientId',
          messageClientId: 'm1',
        },
      },
    });
    expect(getPendingProjectFocus()).toBeNull();
  });
});
