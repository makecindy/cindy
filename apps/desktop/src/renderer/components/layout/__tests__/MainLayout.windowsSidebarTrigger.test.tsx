// @vitest-environment jsdom
import { useEffect } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useOutletContext } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createDefaultLayout, type Layout } from '../../../../shared/layoutTree';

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
vi.mock('@/features/right-sidebar/TabDragController', () => ({ TabDragController: () => null }));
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
vi.mock('@/hooks/usePendingAlertAttention', () => ({ usePendingAlertAttention: () => {} }));
vi.mock('@/hooks/useTaskArchiveProtection', () => ({ useTaskArchiveProtection: () => {} }));
vi.mock('@/hooks/useCorruptionRestoredToast', () => ({ useCorruptionRestoredToast: () => {} }));
vi.mock('@/hooks/useSchemaDriftWarningToast', () => ({ useSchemaDriftWarningToast: () => {} }));
vi.mock('@/hooks/useVoiceInputShortcutRecoveryToast', () => ({ useVoiceInputShortcutRecoveryToast: () => {} }));
vi.mock('@/hooks/usePluginRemovalNoticeToast', () => ({ usePluginRemovalNoticeToast: () => {} }));
vi.mock('@/hooks/useNotificationSettings', () => ({ syncNotificationsEnabledToMain: () => {} }));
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

import { MainLayout } from '../MainLayout';
import { InvisibleWindowDragStrip } from '../windowDrag';
import { _resetRsbWindowStateForTests } from '@/lib/rightSidebarWindowState';
import { __resetRsbFractionMigrationForTests } from '@/hooks/useRightSidebarResize';

interface OutletContextShape {
  setRightSidebarAvailable: (available: boolean) => void;
  setRightSidebarWorkdir: (
    workdir: string,
    remoteHostId?: string | null,
    deviceLinkDeviceId?: string | null,
  ) => void;
}

function DraftNewChatScene({ deviceLinkDeviceId }: { deviceLinkDeviceId?: string }) {
  const { setRightSidebarAvailable, setRightSidebarWorkdir } =
    useOutletContext<OutletContextShape>();

  useEffect(() => {
    setRightSidebarAvailable(true);
    if (deviceLinkDeviceId) {
      setRightSidebarWorkdir('/workspace/demo', null, deviceLinkDeviceId);
    }
    return () => {
      setRightSidebarAvailable(false);
    };
  }, [deviceLinkDeviceId, setRightSidebarAvailable, setRightSidebarWorkdir]);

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
}) {
  installElectronApi(opts.platform, opts.layout);
  const view = render(
    <MemoryRouter initialEntries={['/cc-agent/new']}>
      <Routes>
        <Route element={<MainLayout />}>
          <Route
            path="/cc-agent/new"
            element={<DraftNewChatScene deviceLinkDeviceId={opts.deviceLinkDeviceId} />}
          />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
  const trigger = await screen.findByTestId('right-sidebar-fixed-trigger');
  return { view, trigger };
}

afterEach(() => {
  cleanup();
  _resetRsbWindowStateForTests();
  __resetRsbFractionMigrationForTests();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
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
