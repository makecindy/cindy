import { CHROME_ACTIONS_MAC_RIGHT_EDGE } from './chromeActionsGeometry';
import { useRightSidebarMaximizeEscape } from './useRightSidebarMaximizeEscape';
import { useRememberedPluginMaximize } from './useRememberedPluginMaximize';
import { toast } from '@/lib/toast';
import { openSettingsNavigation } from '@/lib/settingsNavigation';
import { clearOrgImConnectIntent, requestOrgImConnect } from '@/components/settings/orgImConnectIntent';
import { useFirstRunGuide } from '@/features/first-run-guide/firstRunGuideStore';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushCurrent } from '@/contexts/dataOwnerGeneration';
import { PerformanceTrace, openPerformanceTrace } from '@/components/performance-trace/PerformanceTrace';
import { readInstalledGhostsSnapshot } from '@/cindy-brain/useInstalledGhosts';
import { usePluginUiWindowCandidates, PluginUiSlotControls } from '@/cindy-brain/PluginUiContributions';
import { installedGhostStoragePart, resolvePluginInstanceQuery } from '../../../shared/pluginIdentity';
import { pluginEngineSettingsPath } from '../../../shared/pluginEngines';
import { isTabGroupId } from '../../../shared/layoutTree';
import { drainPendingDeepLinks } from '@/lib/pendingDeepLinks';
import { ChatInviteHost, reportMalformedChatInvite, requestChatInvite, requestPublicGroup } from '@/features/bots/ChatInviteHost';
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useStableCallback } from '@/hooks/useStableCallback';
import { buildSharedTaskInvitationLink, isSharedTaskPeer } from '@cindy/device-link';
import { matchPath, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { setPendingGiftCardCode } from '@/features/billing/giftCardIntent';
import { useRememberMainEntry } from './MainEntryRedirect';
import { useTranslation } from 'react-i18next';
import { RendererOomRecoveryNotice } from './RendererOomRecoveryNotice';

import { BrowserWebviewPool } from '@/components/layout/BrowserWebviewPool';
import { ChromeActions } from '@/components/layout/ChromeActions';
import { shouldReserveLeftChromeActions } from '@/components/layout/chromeActionsLayout';
import { ContentHeaderSlot } from '@/components/layout/ContentHeader';
import { rightSidebarOwnsRailChromeActions as resolveRightSidebarRailChromeActionsOwner } from '@/components/layout/railChromeActions';
import { FadeSwitcher } from '@/components/layout/FadeSwitcher';
import { RightSidebar, type RightSidebarHandle } from '@/components/layout/RightSidebar';
import { RightSidebarToggleWithOrcaAttention } from '@/components/layout/RightSidebarToggleWithOrcaAttention';
import { Sidebar } from '@/components/sidebar/Sidebar';
import { companionChatTarget } from '@/features/bots/companionChatTarget';
import {
  isBotGroupSidebarSessionId,
  topicKeyForTab,
} from '@/features/bots/botGroupSidebarSession';
import { supersedeDmThreadOpen } from '@/features/right-sidebar/lib/dmThreadOpenIntent';
import {
  RightSidebarHostProvider,
  type RightSidebarHostBridge,
} from '@/features/right-sidebar/lib/rightSidebarHostContext';
import { getSplitSessionIds, useSplitGroup } from '@/features/cc-agent/splitGroupStore';
import { LayoutRoot } from '@/layout/LayoutRoot';
import { PanelDragController } from '@/layout/PanelDragController';
import { GhostMediaLightboxHost } from '@/cindy-brain/GhostMediaLightboxHost';
import {
  migrateLegacySidebarCollapsed,
  readPanelCollapsed,
  writePanelCollapsed,
} from '@/layout/collapsePrefs';
import { resolveRightTabsWidthScope } from '@/layout/rightTabsWidthPrefs';
import { BuiltinPanelBridgeProvider } from '@/panels/BuiltinPanelBridge';
import { WindowControls } from '@/components/title-bar/WindowControls';
import { FeishuConflictDialogHost } from '@/components/feishuBot/FeishuConflictDialogHost';
import { LegalTermsUpdateGate } from '@/components/auth/LegalTermsUpdateGate';
import { useLegalTermsGateBlocking } from '@/components/auth/legalTermsGateState';
import { GlobalDropImportListener } from '@/components/layout/GlobalDropImportListener';
import {
  DeviceConnectionIndicator,
  NewDeviceArrivalNotice,
} from '@/features/remote-device/DeviceConnectionIndicator';
import {
  openDeviceStatusModal,
  useDeviceStatusModalState,
} from '@/features/remote-device/deviceStatusModalStore';
import { useUpdateQueue } from '@/features/remote-connection-v2/updateAll/updateQueueStore';
import { DeviceIdentityConflictNotice } from '@/features/device-link/DeviceIdentityConflict';
import { TaskRemoteDesktopButton } from '@/features/remote-desktop/TaskRemoteDesktopButton';
import { TaskShortcutButton } from '@/cindy-brain/TaskShortcutButton';
import { useLocalTaskShortcuts } from '@/cindy-brain/useLocalTaskShortcuts';
import { useRemoteTaskShortcuts } from '@/cindy-brain/useRemoteTaskShortcuts';
import {
  TASK_LIVE_SCREEN_LIMIT,
  TaskLiveScreenButtons,
  useAutoOpenTaskLiveScreens,
} from '@/features/remote-desktop/TaskLiveScreenButtons';
import { useTaskLiveScreens } from '@/features/remote-desktop/useTaskLiveScreens';
import { installLiveScreenRelay } from '@/features/remote-desktop/liveScreenRelay';
import { AgentNetCredentialsBanner } from '@/components/layout/AgentNetCredentialsBanner';
import { AgentPowerNoticeBanner } from '@/components/layout/AgentPowerNoticeBanner';
import { CredentialStoreBanner } from '@/components/layout/CredentialStoreBanner';
import { useDeviceLinkRemoteProjects } from '@/features/device-link/useDeviceLinkRemoteProjects';
import { useAgentIslandRemoteSessionsSync } from '@/features/device-link/agentIslandRemoteSessions';
import { pluginScheduleNavigationState } from '@/features/scheduler/lib/pluginScheduleCreateIntent';
import { ScheduleSessionIndexOwner } from '@/features/scheduler/components/ScheduleSessionIndexOwner';
import { usePendingAlertAttention } from '@/hooks/usePendingAlertAttention';
import { SessionNotificationProvider } from '@/features/cc-agent/SessionNotificationProvider';
import { OwnedSharedTasksProvider } from '@/features/device-link/OwnedSharedTasksProvider';
import { useSharedTaskTasks } from '@/features/device-link/useSharedTaskTasks';
import { FeatureSidebarSlotProvider } from '@/features/feature-context';
import { useAppShortcut } from '@/hooks/useAppShortcut';
import {
  dispatchDesktopShortcutCommand,
  dispatchForwardedAppShortcut,
  subscribeDesktopShortcutCommand,
} from '@/lib/desktopShortcutCommands';
import { dispatchInputDeviceAction } from '@/lib/inputDeviceActions';
import type { CommandPaletteMode } from '@/components/shortcuts/CommandPaletteDialog';
import { useTaskListModeSwitch } from '@/features/cc-agent/sidebar/TaskInboxIntro';
import { isAppInteractionLocked } from '@/lib/appInteractionLock';
import { useCloseShortcutShellOwner } from '@/hooks/useCloseWindowShortcut';
import {
  addOrFocusSingletonTab,
  closeTab,
  ensureHydrated,
  getBucket,
  getTabSnapshot,
  importReturnedTabState,
  removeTabLocally,
  importTabSnapshot,
  refreshSessionFromDb,
  resetCachesForHostTransition,
  setActiveTab,
  settleTabStateWrites,
} from '@/features/right-sidebar/store';
import { isTabKindDetachable } from '@/features/right-sidebar/registry';
import { browserWebviewPool } from '@/features/right-sidebar/lib/browserWebviewPool';
import {
  closeDisplayedSidebarTab,
  type DisplayedSidebarTab,
} from '@/features/right-sidebar/lib/closeDisplayedSidebarTab';
import { releaseBrowserTabHost, trackTabHandoff } from '@/features/right-sidebar/lib/tabHosting';
import {
  findGlobalTab,
  rememberPluginWindowPlacement,
  requestRevealSessionTab,
  setActiveGlobalTabId,
  setActiveSidebarSessionId,
  type PluginViewTabState,
} from '@/features/right-sidebar/globalTabs';
import { TabGroupHostProvider, type TabGroupHostValue } from '@/features/right-sidebar/tabGroupHost';
import { useTabGroupPanes } from '@/features/right-sidebar/tabGroupPanes';
import { TabDragController } from '@/features/right-sidebar/TabDragController';
import {
  markAllPtyDetached,
  markPtyDetached,
  xtermEntries,
} from '@/features/right-sidebar/plugins/terminal/lib/xtermEntries';
import {
  bootstrapRsbWindowState,
  getRsbWindowUiState,
  subscribeRsbWindowUiState,
  useRightSidebarWindowState,
} from '@/lib/rightSidebarWindowState';
import {
  detachedHostAfterOpen,
  didUserCloseDetachedSidebarWindow,
  nextDetachedHostAfterFocus,
  sessionIdForDetachedSidebarClose,
} from '@/lib/rsbWindowTransitions';
import { routeSidebarCommand } from '@/features/right-sidebar/lib/detachedSidebarRouting';
import { openTerminalFromShortcut } from '@/features/right-sidebar/lib/openTerminalShortcut';
import { executeSidebarCommand } from '@/features/right-sidebar/lib/executeSidebarCommand';
import { settleSidebarCommand } from '@/features/right-sidebar/lib/sidebarTabLimit';
import { openUrlInSidebarBrowser, updatePluginPreviewBrowserTab } from '@/features/right-sidebar/lib/openInSidebarBrowser';
import { useSidebarResize } from '@/hooks/useSidebarResize';
import { useSidebarCardMode } from '@/hooks/useSidebarCardMode';
import { useSidebarPeek } from '@/hooks/useSidebarPeek';
import { useMacFullscreen } from '@/hooks/useMacFullscreen';
import { useRetainedRightSidebarMount } from '@/hooks/useRetainedRightSidebarMount';
import { useRightSidebarResize } from '@/hooks/useRightSidebarResize';
import {
  consumePendingSecondaryWindowRightSidebarClaim,
  getBootDeviceId,
  isSecondaryWindow,
  useIsSecondaryWindowWaitingForAssignment,
} from '@/lib/secondaryWindow';
import {
  applySecondaryWindowRightSidebarHandoff,
  yieldRightSidebarToSecondaryWindow,
} from '@/layout/secondaryWindowRightSidebarHandoff';
import {
  GlobalVoiceCallHost,
  RemoteVoiceCallSurface,
  VoiceCallFloatingSlot,
} from '@/features/bots/voice/GlobalVoiceCall';
import { useUpdateNotice } from '@/hooks/useUpdateNotice';
import { syncNotificationsEnabledToMain } from '@/hooks/useNotificationSettings';
import {
  isAgentIslandSupported,
  toggleAgentIslandSoundEnabled,
} from '@/hooks/useAgentIslandSettings';
import { requestNewWorkerFromShortcut } from '@/features/cc-agent/lib/newWorkerShortcut';
import { useSessionBrowseHistory } from '@/features/cc-agent/useSessionBrowseHistory';
import { useHorizontalSwipeNavigation } from '@/hooks/useHorizontalSwipeNavigation';
import { SwipeNavigationIndicator } from './SwipeNavigationIndicator';
import { useAuth } from '@/contexts/AuthContext';
import { useTaskArchiveProtection } from '@/hooks/useTaskArchiveProtection';
import { useCorruptionRestoredToast } from '@/hooks/useCorruptionRestoredToast';
import { useSchemaDriftWarningToast } from '@/hooks/useSchemaDriftWarningToast';
import { useVoiceInputShortcutRecoveryToast } from '@/hooks/useVoiceInputShortcutRecoveryToast';
import { usePluginRemovalNoticeToast } from '@/hooks/usePluginRemovalNoticeToast';
import { requestProjectFocus } from '@/state/pendingProjectFocus';
import { openNewTaskInProject } from '@/features/cc-agent/lib/newTaskEntry';
import { applyAskDeepLink } from '@/features/cc-agent/lib/askDeepLink';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { cn } from '@/lib/utils';
import { FloatingUpdateBanner } from '@/components/sidebar/UpdateBanner';
import { checkForUpdateWithToast } from '@/lib/checkForUpdateWithToast';
import { createLogger } from '@/lib/logger';
import { subscribeWorkLouderCodexAction } from '@/lib/workLouderCodexActions';
import { cleanupLegacyGlobalKeys } from '@/lib/sessionLayoutPrefs';
import {
  onRequestRightSidebarVisibility,
  requestRightSidebarVisibility,
  shouldAnimateSidebarVisibilityRequest,
} from '@/features/right-sidebar/lib/sidebarCommands';
import { requestSessionSwitch } from '@/features/cc-agent/lib/sessionSwitchCommands';
import { makeFolderPickerNewMakerRouteState } from '@/features/cc-agent/lib/newMakerRouteState';
import { makeGenericNewMakerRouteState } from '@/features/cc-agent/lib/genericNewMakerRouteState';
import { resolveSessionRoute, standardSessionRoute } from '@/lib/orcaSessionIdentity';
import { CompanionShortcutBindings } from '@/features/bots/CompanionShortcutBindings';
import { canonicalBotSessionId, ensureBotProfilesLoaded, getBotProfiles, useBotProfiles } from '@/features/bots/botStore';
import { getCompanionCloudSnapshot, useCompanionCloud } from '@/features/bots/companionCloudStore';
import { cloudRemoteBots } from '@/features/bots/companionCloudPresentation';
import { companionWallpaperKeyFromLocation } from '@/features/bots/companionWallpaperKey';
import { useSetRouteCompanionWallpaper } from '@/hooks/useWallpaperSettings';
import { botRouteForOwnedSession, createSessionEntryNavigator, findBotProfileForSession, remoteBotRouteForSession, resolveBotRouteForSessionEntry } from '@/features/bots/botSessionOwners';
import { createPassiveRevealMarker } from '@/layout/passiveRevealMarker';
import { createUserRevealMarker } from '@/layout/userRevealMarker';
import { rightSidebarExpansionReady, rightSidebarRetractOnUnready } from '@/layout/rightSidebarReadiness';
import { isTaskSessionHandoffRoute, isTaskSessionRoute, isTasklessPageRoute, keepsRevealMarkerOnEmptySession, navigatesToBackgroundSession, passiveRevealOnBackgroundOpen, rewritesRevealSource } from '@/layout/sidebarPresentation';
import { readRemoteBots } from '@/features/bots/useRemoteBots';
import { useSessionEntryLocationCommits } from '@/features/bots/useSessionEntryLocationCommits';
import { islandEntryRouteState, requestIslandEntryAlertDisposal } from '@/features/bots/islandEntryAlert';
import { requestProviderShareJoin } from '@/features/provider-share/joinIntent';
import { notifyDeviceSharesChanged } from '@/features/device-link/useDeviceShares';
import { ProviderShareGlobalHost } from '@/features/provider-share/ProviderShareGlobalHost';
import { RelayShareGlobalHost } from '@/features/relay-share/RelayShareGlobalHost';
import { applyScreenshotComposeRequest } from '@/features/region-screenshot/screenshotTaskHandoff';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import {
  isAgentIslandVisibleSessionOwnedByWorkdirBrowseRoute,
  isAgentIslandVisibleSessionOwnedByBotRoute,
  resolveAgentIslandVisibleSessionsFromPath,
  resolveAgentIslandVisibleSessionIdFromPath,
} from '@/lib/agentIslandVisibleSessionRoute';

const FirstRunGuide = lazy(() =>
  import('@/features/first-run-guide/FirstRunGuide').then((module) => ({
    default: module.FirstRunGuide,
  })),
);
const JoinSharedTaskDialog = lazy(() =>
  import('@/features/device-link/JoinSharedTaskDialog').then((module) => ({
    default: module.JoinSharedTaskDialog,
  })),
);
const UpdateNoticeDialog = lazy(() =>
  import('@/components/UpdateNoticeDialog').then((module) => ({
    default: module.UpdateNoticeDialog,
  })),
);
const StartupRecoveryDialogs = lazy(() =>
  import('@/components/log-support/StartupRecoveryDialogs').then((module) => ({
    default: module.StartupRecoveryDialogs,
  })),
);
const SessionShareImportWizard = lazy(() =>
  import('@/components/settings/SessionShareImportWizard').then((module) => ({
    default: module.SessionShareImportWizard,
  })),
);
const DeviceStatusModal = lazy(() =>
  import('@/features/remote-device/DeviceStatusModal').then((module) => ({
    default: module.DeviceStatusModal,
  })),
);
const UpdateQueueMount = lazy(() =>
  import('@/features/remote-connection-v2/updateAll/UpdateQueueMount').then((module) => ({
    default: module.UpdateQueueMount,
  })),
);
const CommandPaletteDialog = lazy(() =>
  import('@/components/shortcuts/CommandPaletteDialog').then((module) => ({
    default: module.CommandPaletteDialog,
  })),
);
const ShortcutCheatSheetDialog = lazy(() =>
  import('@/components/shortcuts/ShortcutCheatSheetDialog').then((module) => ({
    default: module.ShortcutCheatSheetDialog,
  })),
);

function FirstRunGuideHost() {
  const { open } = useFirstRunGuide();
  if (!open || isSecondaryWindow()) return null;
  return (
    <Suspense fallback={null}>
      <FirstRunGuide />
    </Suspense>
  );
}

function DeviceStatusModalHost({ onOpenReleaseNotes }: { onOpenReleaseNotes: (version: string) => void }) {
  const { open } = useDeviceStatusModalState();
  if (!open) return null;
  return (
    <Suspense fallback={null}>
      <DeviceStatusModal onOpenReleaseNotes={onOpenReleaseNotes} />
    </Suspense>
  );
}

function DeviceUpdateQueueHost() {
  const queue = useUpdateQueue();
  if (!queue) return null;
  return (
    <Suspense fallback={null}>
      <UpdateQueueMount />
    </Suspense>
  );
}

const SIDEBAR_RAIL_KEY = 'sidebar-rail';

const RSB_TERRITORY_SELECTOR = '[data-panel-drag-root="right-tabs"], [data-rsb-territory]';

function isCanonicalPartnerSession(sessionId: string | null): boolean {
  if (!sessionId) return false;
  const localBot = findBotProfileForSession(getBotProfiles(), sessionId);
  if (localBot && canonicalBotSessionId(localBot) === sessionId) return true;
  return readRemoteBots().some((bot) => bot.sessionId === sessionId);
}

function readCollapsedFor(sessionId: string | null, partnerScope?: boolean): boolean {
  if (!sessionId) return true;
  return readPanelCollapsed(
    'right-tabs',
    { sessionId, partnerScope: partnerScope ?? isCanonicalPartnerSession(sessionId) },
    true,
  );
}

function writeCollapsedFor(
  sessionId: string | null,
  collapsed: boolean,
  partnerScope?: boolean,
): void {
  if (!sessionId) return;
  writePanelCollapsed(
    'right-tabs',
    { sessionId, partnerScope: partnerScope ?? isCanonicalPartnerSession(sessionId) },
    collapsed,
  );
}

interface RightSidebarSessionDeclarationOptions {
  initialCollapsed?: boolean;
  writeInitialCollapsedRecord?: boolean;
  subagentsAvailable?: boolean;
  partnerScope?: boolean;
}

const applicationMenuLog = createLogger('ApplicationMenu');
const log = createLogger('MainLayout');

function getInitialCollapsed(): boolean {
  if (isSecondaryWindow()) return true;
  const migrated = migrateLegacySidebarCollapsed();
  return migrated ?? readPanelCollapsed('session-list', {}, false);
}

function getInitialRailMode(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_RAIL_KEY) === 'true';
  } catch {
    return false;
  }
}

function getInitialRightCollapsed(): boolean {
  return true;
}

function getShortcutTargetElement(target: EventTarget | null): Element | null {
  if (target instanceof Element) return target;
  if (target instanceof Node) return target.parentElement;
  return null;
}

function isZoomShortcutBlockedTarget(target: EventTarget | null): boolean {
  const element = getShortcutTargetElement(target);
  if (!element) return false;
  if (
    element instanceof HTMLInputElement ||
    element instanceof HTMLTextAreaElement ||
    element instanceof HTMLSelectElement
  ) {
    return true;
  }
  return Boolean(
    element.closest(
      '[contenteditable="true"], .ProseMirror, .cm-editor, .cm-content, .cm-scroller, [role="textbox"]',
    ),
  );
}

function SidebarPinSpacer({ width }: { width: number }) {
  const [animatedWidth, setAnimatedWidth] = useState(0);
  useEffect(() => {
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => setAnimatedWidth(width));
    });
    return () => {
      cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
    };
  }, [width]);
  return (
    <div
      aria-hidden
      className="h-full shrink-0 transition-[width] duration-[var(--motion-base)] ease-[var(--motion-ease-move)] motion-reduce:duration-0"
      style={{ width: animatedWidth, maxWidth: 'var(--docked-sidebar-max-width)' }}
    />
  );
}

function useActiveCompanionWallpaper(): void {
  const { pathname, search } = useLocation();
  const cloud = useCompanionCloud();
  const key = useMemo(
    () => companionWallpaperKeyFromLocation({ pathname, search }, cloud),
    [pathname, search, cloud],
  );
  useSetRouteCompanionWallpaper(key);
}

function PrimaryWindowAgentIslandRemoteSync() {
  useAgentIslandRemoteSessionsSync();
  return null;
}

function PrimaryWindowStartupToasts() {
  useCorruptionRestoredToast();
  useSchemaDriftWarningToast();
  useVoiceInputShortcutRecoveryToast();
  return null;
}

function PrimaryWindowRightSidebarContextSync({
  sessionId,
  workdir,
  remoteHostId,
  deviceLinkDeviceId,
  subagentsAvailable,
  available,
}: {
  sessionId: string | null;
  workdir: string;
  remoteHostId: string | null;
  deviceLinkDeviceId?: string | null;
  subagentsAvailable?: boolean;
  available: boolean;
}) {
  const sidebarBotProfiles = useBotProfiles();
  const sidebarBot = sessionId
    ? findBotProfileForSession(sidebarBotProfiles, sessionId)
    : undefined;
  const sidebarBotOwner =
    sidebarBot && sessionId
      ? { botId: sidebarBot.id, canonical: canonicalBotSessionId(sidebarBot) === sessionId }
      : null;

  useEffect(() => {
    window.electronAPI.rightSidebarWindow?.setContext({
      sessionId,
      workdir: workdir || null,
      remoteHostId,
      deviceLinkDeviceId,
      subagentsAvailable,
      botOwner: sidebarBotOwner,
      available,
    });
  }, [
    sessionId,
    workdir,
    remoteHostId,
    deviceLinkDeviceId,
    subagentsAvailable,
    sidebarBot?.id,
    sidebarBotOwner?.canonical,
    available,
  ]);
  return null;
}

function PendingAlertAttentionSync() {
  usePendingAlertAttention();
  return null;
}

function DeviceLinkRemoteProjectsOwner({
  periodicReconcileActive,
}: {
  periodicReconcileActive: boolean;
}) {
  useDeviceLinkRemoteProjects(periodicReconcileActive);
  return null;
}

function SharedTaskTasksOwner() {
  useSharedTaskTasks();
  return null;
}

export function MainLayout() {
  return (
    <OwnedSharedTasksProvider>
      <SharedTaskTasksOwner />
      <SessionNotificationProvider>
        <MainLayoutContent />
      </SessionNotificationProvider>
    </OwnedSharedTasksProvider>
  );
}

function MainLayoutContent() {
  useRememberMainEntry();
  useActiveCompanionWallpaper();
  const isWaitingForSpareAssignment = useIsSecondaryWindowWaitingForAssignment();
  const splitGroup = useSplitGroup();
  const { confirm: confirmDialog } = useConfirmDialog();
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(getInitialCollapsed);
  const [performanceTraceStatusHost, setPerformanceTraceStatusHost] = useState<HTMLDivElement | null>(null);
  const [sharedTaskInvitation, setSharedTaskInvitation] = useState<{ link: string; id: number } | null>(null);
  const invitationSequence = useRef(0);
  const [shareImportRequest, setShareImportRequest] = useState<{
    id: number;
    filePath: string;
  } | null>(null);
  const shareImportRequestSeqRef = useRef(0);
  const openShareImport = useStableCallback((filePath: string) => {
    shareImportRequestSeqRef.current += 1;
    setShareImportRequest({ id: shareImportRequestSeqRef.current, filePath });
  });
  const handleShareImportOpenChange = useStableCallback((open: boolean) => {
    if (!open) setShareImportRequest(null);
  });
  const [isRailMode, setIsRailMode] = useState(getInitialRailMode);
  const handleRailModeChange = useStableCallback((on: boolean) => {
    setIsRailMode(on);
    try {
      localStorage.setItem(SIDEBAR_RAIL_KEY, String(on));
    } catch {
    }
  });
  const { mode } = useSidebarCardMode();
  const {
    width: sidebarWidth,
    isDragging,
    handleDragStart,
    resetWidth,
  } = useSidebarResize(
    {
      railMode: isRailMode,
      onRailModeChange: handleRailModeChange,
    },
    mode === 'card',
  );
  const [isRightSidebarCollapsed, setIsRightSidebarCollapsed] = useState(getInitialRightCollapsed);
  const [rightTabsUserToggle, setRightTabsUserToggle] = useState(false);
  const [rightTabsRestored, setRightTabsRestored] = useState(false);
  const [rightTabsPassiveReveal, setRightTabsPassiveReveal] = useState(false);
  const rsbWindow = useRightSidebarWindowState();
  const rsbDetached = !isSecondaryWindow() && rsbWindow.loaded && rsbWindow.detached;
  const [rightSidebarAvailable, setRightSidebarAvailable] = useState(false);
  const [companionVerificationPending, setCompanionVerificationPending] = useState(false);
  const [rightSidebarSessionId, setRightSidebarSessionId] = useState<string | null>(null);
  const [rightSidebarPartnerScope, setRightSidebarPartnerScope] = useState<boolean | undefined>(
    undefined,
  );
  const [rightSidebarSubagentsAvailable, setRightSidebarSubagentsAvailable] = useState<
    boolean | undefined
  >(undefined);
  const rightSidebarSessionIdRef = useRef(rightSidebarSessionId);
  rightSidebarSessionIdRef.current = rightSidebarSessionId;
  const taskRightSidebarSessionId = isBotGroupSidebarSessionId(rightSidebarSessionId)
    ? null
    : rightSidebarSessionId;
  const detachedHostSessionIdRef = useRef<string | null>(null);
  const isRightSidebarCollapsedRef = useRef(isRightSidebarCollapsed);
  isRightSidebarCollapsedRef.current = isRightSidebarCollapsed;
  const isRightSidebarPaneShownRef = useRef(false);
  const rsbDetachedRef = useRef(rsbDetached);
  rsbDetachedRef.current = rsbDetached;
  const userReveal = useMemo(() => createUserRevealMarker(), []);
  const programReveal = useMemo(() => createPassiveRevealMarker(), []);
  const pendingRevealSessionIdsRef = useRef(new Set<string>());
  const latestRightSidebarDeclarationRef = useRef<{
    sessionId: string;
    opts: RightSidebarSessionDeclarationOptions;
  } | null>(null);
  const navigateToSessionRef = useRef<(sessionId: string) => void>(() => undefined);
  const applyDeclaredRightSidebarState = useStableCallback(
    (sessionId: string, opts: RightSidebarSessionDeclarationOptions) => {
      const pendingReveal = pendingRevealSessionIdsRef.current.delete(sessionId);
      const hasInitialCollapsed = typeof opts.initialCollapsed === 'boolean';
      if (pendingReveal) {
        setRightTabsUserToggle(userReveal.consume(sessionId));
        setRightTabsPassiveReveal(true);
        setIsRightSidebarCollapsed(false);
        writeCollapsedFor(sessionId, false, opts.partnerScope);
        setRightTabsRestored(true);
      } else {
        const nextCollapsed = hasInitialCollapsed
          ? opts.initialCollapsed === true
          : readCollapsedFor(sessionId, opts.partnerScope);
        setRightTabsUserToggle(userReveal.consume(sessionId));
        const programOpened = programReveal.consume(sessionId);
        setRightTabsPassiveReveal(
          nextCollapsed === false && (programOpened || hasInitialCollapsed),
        );
        setIsRightSidebarCollapsed(nextCollapsed);
        setRightTabsRestored(true);
        if (hasInitialCollapsed && opts.writeInitialCollapsedRecord === true) {
          writeCollapsedFor(sessionId, nextCollapsed, opts.partnerScope);
        }
      }
      if (isSecondaryWindow() && consumePendingSecondaryWindowRightSidebarClaim()) {
        const claim = window.electronAPI?.maker?.claimSecondaryWindowRightSidebar;
        if (claim) {
          void claim(sessionId)
            .then((result) => {
              applySecondaryWindowRightSidebarHandoff(sessionId, result, {
                currentSessionId: rightSidebarSessionIdRef.current,
                importTabSnapshot,
                revealCurrentSessionSidebar: (targetSessionId) => {
                  setRightTabsUserToggle(false);
                  setRightTabsPassiveReveal(true);
                  writeCollapsedFor(targetSessionId, false);
                  setIsRightSidebarCollapsed(false);
                  setRightTabsRestored(true);
                },
                rememberPendingReveal: (targetSessionId) => {
                  pendingRevealSessionIdsRef.current.add(targetSessionId);
                },
              });
            })
            .catch((err) => {
              log.warn('claim secondary window right sidebar failed', { sessionId, err });
            });
        }
      }
    },
  );
  const declareRightSidebarSessionId = useStableCallback(
    (sessionId: string | null, opts: RightSidebarSessionDeclarationOptions = {}) => {
      rightSidebarSessionIdRef.current = sessionId;
      setActiveSidebarSessionId(sessionId);
      detachedHostSessionIdRef.current = nextDetachedHostAfterFocus(
        detachedHostSessionIdRef.current,
        sessionId,
      );
      latestRightSidebarDeclarationRef.current = sessionId ? { sessionId, opts } : null;
      setRightSidebarSessionId(sessionId);
      setRightSidebarPartnerScope(sessionId ? opts.partnerScope : undefined);
      setRightSidebarSubagentsAvailable(sessionId ? opts.subagentsAvailable : undefined);
      if (!sessionId || !rsbWindow.loaded || rsbDetached) return;
      applyDeclaredRightSidebarState(sessionId, opts);
    },
  );
  useLayoutEffect(() => {
    setActiveSidebarSessionId(rightSidebarSessionIdRef.current);
    return () => setActiveSidebarSessionId(undefined);
  }, []);
  const [rightSidebarWorkdirInfo, setRightSidebarWorkdirInfo] = useState<{
    workdir: string;
    remoteHostId: string | null;
    deviceLinkDeviceId?: string | null;
  }>({ workdir: '', remoteHostId: null, deviceLinkDeviceId: undefined });
  const rightSidebarWorkdirInfoRef = useRef(rightSidebarWorkdirInfo);
  rightSidebarWorkdirInfoRef.current = rightSidebarWorkdirInfo;
  const rightSidebarSubagentsAvailableRef = useRef(rightSidebarSubagentsAvailable);
  rightSidebarSubagentsAvailableRef.current = rightSidebarSubagentsAvailable;
  const setRightSidebarWorkdir = useStableCallback(
    (workdir: string, remoteHostId: string | null = null, deviceLinkDeviceId?: string | null) =>
      setRightSidebarWorkdirInfo((prev) =>
        prev.workdir === workdir &&
        prev.remoteHostId === remoteHostId &&
        prev.deviceLinkDeviceId === deviceLinkDeviceId
          ? prev
          : { workdir, remoteHostId, deviceLinkDeviceId },
      ),
  );
  const remoteDesktopDeviceId =
    rightSidebarWorkdirInfo.deviceLinkDeviceId &&
    !isSharedTaskPeer(rightSidebarWorkdirInfo.deviceLinkDeviceId)
      ? rightSidebarWorkdirInfo.deviceLinkDeviceId
      : null;
  useEffect(() => installLiveScreenRelay(), []);
  const taskLiveScreens = useTaskLiveScreens(remoteDesktopDeviceId, rightSidebarSessionId);
  const liveScreenEntries = useAutoOpenTaskLiveScreens(
    remoteDesktopDeviceId ? rightSidebarSessionId : null,
    taskLiveScreens,
  );
  const taskLiveScreenEntries =
    remoteDesktopDeviceId && rightSidebarSessionId ? liveScreenEntries : [];
  const isMac = window.electronAPI?.platform === 'darwin';
  const remoteShortcuts = useRemoteTaskShortcuts(remoteDesktopDeviceId, taskRightSidebarSessionId);
  const localShortcuts = useLocalTaskShortcuts(
    rightSidebarWorkdirInfo.deviceLinkDeviceId ? null : taskRightSidebarSessionId,
  );
  const taskShortcuts = remoteShortcuts ?? localShortcuts;
  const taskShortcutButton = taskShortcuts && (
    <TaskShortcutButton
      key={JSON.stringify([remoteDesktopDeviceId, taskRightSidebarSessionId])}
      shortcuts={taskShortcuts}
      className={isMac ? (remoteDesktopDeviceId || rightSidebarAvailable ? 'mr-1' : 'mr-2') : undefined}
    />
  );
  const taskEntriesWidth =
    ((taskShortcuts ? 1 : 0) +
      (remoteDesktopDeviceId ? 1 + Math.min(taskLiveScreenEntries.length, TASK_LIVE_SCREEN_LIMIT) : 0)) * 32;
  const rowRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const sidebarBlockRef = useRef<HTMLDivElement>(null);
  const { width: rightSidebarWidth, resizeEdge: rightResizeEdge } = useRightSidebarResize();
  const rightSidebarSide: 'left' | 'right' = rightResizeEdge === 'left' ? 'right' : 'left';

  const { isFullscreen } = useMacFullscreen();
  const {
    open: noticeOpen,
    mode: noticeMode,
    releaseNotes,
    allVersions: noticeAllVersions,
    loadVersion: noticeLoadVersion,
    dismiss: dismissNotice,
    onOpen: openNotice,
    onOpenVersion: openVersionNotice,
  } = useUpdateNotice({ disableAutoFetch: isSecondaryWindow() });
  const legalTermsGateBlocking = useLegalTermsGateBlocking();
  const navigate = useNavigate();
  const location = useLocation();
  const { t } = useTranslation();

  useEffect(() => {
    syncNotificationsEnabledToMain();
  }, []);

  const contentFeatureKey =
    location.pathname === '/bots' || companionChatTarget(location.pathname, location.search)
      ? 'cc-agent'
      : location.pathname.split('/')[1] || 'root';
  const isSettingsRoute =
    location.pathname === '/settings'
    || location.pathname === '/cloud-settings'
    || location.pathname === '/device-settings';

  const { dataOwnerId, dataOwnerRecoveryEpoch, dataOwnerGeneration, mode: authMode, user: authUser } = useAuth();
  const canRedeemGiftCardRef = useRef(true);
  canRedeemGiftCardRef.current = authMode === 'cloud' && authUser?.membershipKind !== 'org';
  const browseHistory = useSessionBrowseHistory({
    ownerKey: `${dataOwnerId ?? 'signed-out'}:${dataOwnerRecoveryEpoch}`,
  });
  const swipeIndicator = useHorizontalSwipeNavigation(browseHistory);

  const sidebarPeek = useSidebarPeek({
    isCollapsed: isSidebarCollapsed,
    enabled: !isSettingsRoute,
  });
  const hasRailChromeActions =
    !isSettingsRoute &&
    isMac &&
    !isFullscreen &&
    isRailMode &&
    !isSidebarCollapsed &&
    !sidebarPeek.isPeekVisible;
  useEffect(() => {
    if (sidebarPeek.peekState === 'pinning' && isRailMode) {
      handleRailModeChange(false);
    }
  }, [sidebarPeek.peekState, isRailMode, handleRailModeChange]);

  const visibleSessions = useMemo(
    () => resolveAgentIslandVisibleSessionsFromPath(
      location.pathname,
      getSplitSessionIds(splitGroup.root),
    ),
    [location.pathname, splitGroup.root],
  );

  useTaskArchiveProtection(dataOwnerId, dataOwnerGeneration, visibleSessions);
  const syncAgentIslandVisibleSession = useStableCallback(() => {
    if (!isAgentIslandSupported()) return;
    if (!document.hasFocus()) return;
    if (isAgentIslandVisibleSessionOwnedByWorkdirBrowseRoute(location.pathname)) return;
    if (isAgentIslandVisibleSessionOwnedByBotRoute(location.pathname)) return;
    if (typeof visibleSessions === 'string') return;
    void window.electronAPI.agentIsland?.setVisibleSession?.(
      visibleSessions,
    );
  });

  useEffect(() => {
    syncAgentIslandVisibleSession();
  }, [location.pathname, visibleSessions, syncAgentIslandVisibleSession]);

  useEffect(() => {
    if (isWaitingForSpareAssignment) return;
    if (isAgentIslandVisibleSessionOwnedByBotRoute(location.pathname)) return;
    window.electronAPI?.ghosts?.noteSessionFocused?.(
      resolveAgentIslandVisibleSessionIdFromPath(location.pathname),
    );
  }, [isWaitingForSpareAssignment, location.pathname]);

  useEffect(() => {
    cleanupLegacyGlobalKeys();
  }, []);

  useEffect(() => {
    window.addEventListener('focus', syncAgentIslandVisibleSession);
    return () => window.removeEventListener('focus', syncAgentIslandVisibleSession);
  }, [syncAgentIslandVisibleSession]);

  useEffect(
    () => () => {
      if (!isAgentIslandSupported()) return;
      void window.electronAPI.agentIsland?.setVisibleSession?.(null);
    },
    [],
  );

  usePluginRemovalNoticeToast();
  const deviceLinkRemoteEnabled =
    !isSecondaryWindow() ||
    (!isWaitingForSpareAssignment &&
      (Boolean(getBootDeviceId()) ||
        Boolean(rightSidebarWorkdirInfo.deviceLinkDeviceId) ||
        location.search.includes('device=') ||
        location.pathname.startsWith('/bots/remote/') ||
        location.pathname === '/cc-agent/new' ||
        !isSidebarCollapsed ||
        sidebarPeek.isPeekVisible));
  const hasMountedDeviceLinkRemoteRef = useRef(deviceLinkRemoteEnabled);
  if (deviceLinkRemoteEnabled) {
    hasMountedDeviceLinkRemoteRef.current = true;
  }
  const deviceLinkRemoteMounted = hasMountedDeviceLinkRemoteRef.current;

  const pendingAlertsStarted = useRef(false);
  if (!isSecondaryWindow() || !isSidebarCollapsed || sidebarPeek.isPeekVisible) {
    pendingAlertsStarted.current = true;
  }

  const currentPathRef = useRef(`${location.pathname}${location.search}`);
  currentPathRef.current = `${location.pathname}${location.search}`;
  const navigateToOrdinarySession = useStableCallback(
    (sessionId: string, messageClientId?: string, isLatest: () => boolean = () => true, deviceId?: string) => {
      const remoteSession =
        remoteProjectsStore.getVisibleMergedRemoteSessions().find((s) =>
          s.id === sessionId && (!deviceId || s.deviceLinkDeviceId === deviceId)) ?? null;
      const route = deviceId === 'local'
        ? resolveBotRouteForSessionEntry(sessionId, { readProfiles: getBotProfiles, loadProfiles: ensureBotProfilesLoaded })
          .then(entry => entry?.dmThread ? entry.route : standardSessionRoute(sessionId))
        : deviceId
        ? Promise.resolve(remoteBotRouteForSession(readRemoteBots().filter(bot => bot.deviceId === deviceId), sessionId, true)?.route
          ?? `/cc-agent/${encodeURIComponent(sessionId)}`)
        : resolveSessionRoute(sessionId, remoteSession, { messageClientId });
      void route.then((target) => {
        if (!isLatest()) return;
        if (deviceId && target !== '/cc-agent') {
          const url = new URL(target, 'https://cindy.invalid');
          url.searchParams.set('device', deviceId);
          target = `${url.pathname}${url.search}`;
        }
        if (messageClientId) {
          navigate(target, {
            state: {
              searchJump: {
                kind: 'conversation-search',
                sessionId,
                messageId: messageClientId,
                messageIdKind: 'clientId',
                messageClientId,
              },
            },
          });
        } else if (currentPathRef.current !== target) {
          navigate(target);
        }

      });
    },
  );
  const sessionEntryDepsRef = useRef({ navigate, navigateToOrdinarySession });
  sessionEntryDepsRef.current = { navigate, navigateToOrdinarySession };
  const [navigateToSession] = useState(() => createSessionEntryNavigator({
    captureOwner: () => {
      const owner = getDataOwnerGeneration();
      return () => isDataOwnerGenerationCurrent(owner);
    },
    isRemoteDevice: async (deviceId) => deviceId !== await window.electronAPI.getDeviceId(),
    readKnownBotRoute: (sessionId, messageClientId) => botRouteForOwnedSession(getBotProfiles(), sessionId, messageClientId)
      ?? remoteBotRouteForSession(cloudRemoteBots(getCompanionCloudSnapshot(), readRemoteBots()), sessionId, true),
    resolveBotRoute: (sessionId, messageClientId) => resolveBotRouteForSessionEntry(sessionId, {
      readProfiles: getBotProfiles,
      loadProfiles: ensureBotProfilesLoaded,
    }, messageClientId),
    openBotRoute: (route, islandEntryId, messageClientId, sessionId) => {
      if (messageClientId && sessionId) {
        sessionEntryDepsRef.current.navigate(route, { state: {
          ...(islandEntryId ? islandEntryRouteState(islandEntryId) : {}),
          searchJump: { kind: 'conversation-search', sessionId, messageId: messageClientId, messageIdKind: 'clientId', messageClientId },
        } });
        return;
      }
      if (islandEntryId) {
        sessionEntryDepsRef.current.navigate(route, {
          replace: currentPathRef.current === route,
          state: islandEntryRouteState(islandEntryId),
        });
      } else if (currentPathRef.current !== route) {
        sessionEntryDepsRef.current.navigate(route);
      }
    },
    consumeAlert: requestIslandEntryAlertDisposal,
    openOrdinary: (sessionId, messageClientId, isLatest, deviceId) =>
      sessionEntryDepsRef.current.navigateToOrdinarySession(sessionId, messageClientId, isLatest, deviceId),
  }));
  navigateToSessionRef.current = navigateToSession;
  useSessionEntryLocationCommits(navigateToSession);
  useEffect(() => {
    const unsubscribe = window.electronAPI.onNotificationFocusSession((sessionId) => {
      if (typeof sessionId !== 'string' || !sessionId) return;
      navigateToSession(sessionId);
    });
    return unsubscribe;
  }, [navigateToSession]);

  useEffect(() => {
    const unsubscribe = window.electronAPI.ghosts?.onScheduleDraft?.((payload) => {
      if (!payload || typeof payload !== 'object') return;
      const { requestId, ghostId, ghostName, name, prompt, intervalMs, primaryHostKey, preRunPlugin } = payload;
      if (
        typeof requestId !== 'string' ||
        !requestId ||
        typeof ghostId !== 'string' ||
        !ghostId ||
        typeof ghostName !== 'string' ||
        !ghostName ||
        typeof name !== 'string' ||
        !name ||
        typeof prompt !== 'string' ||
        !prompt
      ) {
        return;
      }
      navigate('/cc-agent/scheduled', {
        state: pluginScheduleNavigationState({
          kind: 'plugin-schedule-draft',
          ...(typeof primaryHostKey === 'string' ? { primaryHostKey } : {}),
          requestId,
          ghostId,
          ghostName,
          name,
          prompt,
          ...(preRunPlugin ? { preRunPlugin } : {}),
          ...(typeof intervalMs === 'number' && Number.isFinite(intervalMs) && intervalMs > 0
            ? { intervalMs }
            : {}),
        }),
      });
    });
    return unsubscribe;
  }, [navigate]);

  const handleDeepLinkPayload = useStableCallback(
    (
      payload:
        | { type: 'session'; id: string; deviceId?: string; messageClientId?: string; islandEntryId?: string }
        | { type: 'chat-message'; groupId: string; messageId: string; threadRootId?: string; conversationKind?: 'direct' }
        | { type: 'project'; workingDir: string }
        | { type: 'new-session'; workingDir: string }
        | { type: 'share-import'; filePath: string }
        | { type: 'provider-import'; importId: string }
        | { type: 'shared-task-join'; invitation: string; server: string; link?: string }
        | { type: 'chat-invite'; token: string }
        | { type: 'chat-invite-malformed' }
        | { type: 'public-group'; address: string }
        | { type: 'provider-share-join'; link: string }
        | { type: 'device-share-join'; link: string }
        | { type: 'plugin'; pluginId: string }
        | { type: 'local-plugin-share'; snapshotId: string }
        | { type: 'installed-plugin'; ghostId?: string }
        | { type: 'ask'; plugin?: string; namespace?: string | null; prompt?: string }
        | { type: 'gift-card'; code: string }
        | { type: 'settings-navigation'; target: import('@cindy/maker-shared/settings-navigation').SettingsNavigationTarget; orgImConnect?: 'wecom' | 'dingtalk'; ownerStamp?: import('../../../shared/dataOwnerPush').DataOwnerPushStamp }
        | { type: 'plugin-engine-settings'; engineKey: string }
        | { type: 'device-management' }
        | { type: 'settings'; tab: 'voice-input' | 'providers' | 'billing' | 'remote-control' | 'builtin-tools' | 'im-bot' | 'model-groups'; focusDeviceId?: string; connect?: string; intent?: 'topup'; imGroup?: 'cindy' | 'personal'; imApp?: 'wechat' | 'feishu' | 'telegram' | 'slack' | 'discord' | 'wecom' | 'dingtalk' | 'x' },
    ) => {
      if (payload.type === 'chat-message') {
        const search = new URLSearchParams({ messageId: payload.messageId });
        if (payload.threadRootId) search.set('threadRootId', payload.threadRootId);
        if (payload.conversationKind === 'direct') search.set('conversationKind', 'direct');
        navigate(`/bots/groups/${encodeURIComponent(payload.groupId)}?${search}`);
        return;
      }
      if (payload.type === 'chat-invite') {
        requestChatInvite(payload.token);
        return;
      }
      if (payload.type === 'chat-invite-malformed') {
        reportMalformedChatInvite();
        return;
      }
      if (payload.type === 'public-group') {
        requestPublicGroup(payload.address);
        return;
      }
      if (payload.type === 'device-share-join') {
        const owner = getDataOwnerGeneration();
        void confirmDialog({
          title: t('deviceShare.join'),
          description: t('deviceShare.joinHint'),
          confirmText: t('deviceShare.accept'),
          autoFocusConfirm: false,
        }).then(async accepted => {
          if (!accepted || !isDataOwnerGenerationCurrent(owner)) return;
          await window.electronAPI.deviceShare.join(payload.link);
          if (!isDataOwnerGenerationCurrent(owner)) return;
          notifyDeviceSharesChanged();
          navigate('/settings?tab=remote-control');
        }).catch(() => {
          if (isDataOwnerGenerationCurrent(owner)) toast.error(t('deviceShare.unavailable'));
        });
        return;
      }
      if (payload.type === 'provider-share-join') {
        requestProviderShareJoin(payload.link);
        return;
      }
      if (payload.type === 'shared-task-join') {
        setSharedTaskInvitation({ link: payload.link ?? buildSharedTaskInvitationLink(payload.invitation, payload.server), id: ++invitationSequence.current });
        return;
      }
      if (payload.type === 'local-plugin-share') {
        navigate(`/plugins?share=${encodeURIComponent(payload.snapshotId)}`);
        return;
      }
      if (payload.type === 'plugin') {
        navigate(`/plugins?market=${encodeURIComponent(payload.pluginId)}`, {
          state: { pluginInstallEntry: { pluginId: payload.pluginId, source: 'market_share', dataOwnerId, dataOwnerGeneration } },
        });
        return;
      }
      if (payload.type === 'gift-card') {
        if (!canRedeemGiftCardRef.current) {
          toast.error(t('billing.giftCard.errors.personalRequired'));
          return;
        }
        setPendingGiftCardCode(payload.code);
        navigate('/settings?tab=billing&intent=redeem-gift-card');
        return;
      }
      if (payload.type === 'installed-plugin') {
        const resolved = payload.ghostId
          ? resolvePluginInstanceQuery(readInstalledGhostsSnapshot(), payload.ghostId)
          : null;
        navigate(
          resolved?.status === 'unique'
            ? `/plugins?ghost=${encodeURIComponent(installedGhostStoragePart(resolved.ghost))}`
            : '/plugins',
        );
        return;
      }
      if (payload.type === 'ask') {
        void applyAskDeepLink(payload, {
          getInstalledGhosts: readInstalledGhostsSnapshot,
          getSetupStatus: (instanceId) => window.electronAPI.ghosts.setupStatus(instanceId),
          navigate,
          notifyError: (message) => toast.error(message),
          confirmReplaceDraft: (options) =>
            confirmDialog({
              title: options.title,
              description: options.description,
              confirmText: options.confirmText,
              cancelText: options.cancelText,
            }),
          t: (key, params) => t(key, params),
        });
        return;
      }
      if (payload.type === 'session') {
        navigateToSession(payload.id, payload.messageClientId, payload.islandEntryId, payload.deviceId);
        return;
      }
      if (payload.type === 'project') {
        requestProjectFocus(payload.workingDir);
        const path = currentPathRef.current;
        const inExpandedView = path.startsWith('/cc-agent') && !path.startsWith('/cc-agent/files/');
        if (!inExpandedView) {
          navigate('/cc-agent');
        }
        return;
      }
      if (payload.type === 'new-session') {
        openNewTaskInProject(navigate, { deviceId: null, workingDir: payload.workingDir });
        return;
      }
      if (payload.type === 'share-import') {
        openShareImport(payload.filePath);
        return;
      }
      if (payload.type === 'provider-import') {
        navigate(`/settings?tab=providers&import=${encodeURIComponent(payload.importId)}`);
        return;
      }
      if (payload.type === 'settings-navigation') {
        if (!isDataOwnerPushCurrent(payload.ownerStamp)) return;
        const owner = getDataOwnerGeneration();
        const requestedAt = Date.now();
        const orgImConnect =
          payload.orgImConnect === 'wecom' || payload.orgImConnect === 'dingtalk'
            ? payload.orgImConnect
            : null;
        let intentRequested = false;
        void openSettingsNavigation(payload.target, (route) => {
          if (getDataOwnerGeneration() !== owner) return;
          if (orgImConnect) {
            requestOrgImConnect(orgImConnect, requestedAt, owner);
            intentRequested = true;
          }
          navigate(route);
        }).catch(() => {
          if (orgImConnect && intentRequested) clearOrgImConnectIntent(orgImConnect, owner);
          if (getDataOwnerGeneration() !== owner) return;
          toast.error(t('settings.navigation.unavailable'));
        });
        return;
      }
      if (payload.type === 'device-management') {
        if (authMode === 'cloud') openDeviceStatusModal({ tab: 'devices' });
        else navigate('/settings?tab=remote-control');
        return;
      }
      if (payload.type === 'plugin-engine-settings') {
        navigate(pluginEngineSettingsPath(payload.engineKey));
        return;
      }
      if (payload.type === 'settings') {
        const connect =
          payload.tab === 'providers' && payload.connect
            ? `&connect=${encodeURIComponent(payload.connect)}`
            : '';
        const intent = payload.tab === 'billing' && payload.intent === 'topup' ? '&intent=topup' : '';
        const imGroup = payload.tab === 'im-bot' && payload.imGroup ? `&imGroup=${payload.imGroup}` : '';
        const imApp = payload.tab === 'im-bot' && payload.imApp ? `&imApp=${payload.imApp}` : '';
        const device = payload.tab === 'remote-control' && payload.focusDeviceId
          ? '&section=devices&device=' + encodeURIComponent(payload.focusDeviceId)
          : '';
        navigate(`/settings?tab=${payload.tab}${connect}${intent}${imGroup}${imApp}${device}`);
      }
    },
  );
  useEffect(
    () =>
      window.electronAPI.ghosts.onRetirementOpen((id) => {
        navigate(`/plugins?retired=${encodeURIComponent(id)}`);
      }),
    [navigate],
  );

  const pullChatInvitations = useStableCallback(() => drainPendingDeepLinks(
    () => window.electronAPI.takePendingDeepLink(), handleDeepLinkPayload,
  ));

  useEffect(() => {
    const unsubscribe = window.electronAPI.onDeepLinkNavigate((payload) => {
      if (payload.type === 'chat-invite' || payload.type === 'chat-invite-malformed' || payload.type === 'public-group') {
        void pullChatInvitations();
        return;
      }
      if (payload.type === 'gift-card') {
        void pullChatInvitations();
        return;
      }
      if (payload.type === 'ask') {
        void pullChatInvitations();
        return;
      }
      if (payload.type !== 'provider-import' && payload.type !== 'shared-task-join' && payload.type !== 'provider-share-join' && payload.type !== 'device-share-join' && payload.type !== 'plugin' && payload.type !== 'local-plugin-share') {
        handleDeepLinkPayload(payload);
        return;
      }
      void pullChatInvitations();
    });
    return unsubscribe;
  }, [handleDeepLinkPayload, pullChatInvitations]);

  const pendingDeepLinkPulledRef = useRef(false);
  useEffect(() => {
    if (isSecondaryWindow() || pendingDeepLinkPulledRef.current) return;
    pendingDeepLinkPulledRef.current = true;
    void pullChatInvitations();
  }, [handleDeepLinkPayload, pullChatInvitations]);

  const composePathnameRef = useRef(location.pathname);
  composePathnameRef.current = location.pathname;
  useEffect(() => {
    if (isSecondaryWindow()) return;
    const compose = window.electronAPI.regionScreenshotCompose;
    if (!compose) return;
    const pull = () => {
      void compose
        .take()
        .then((request) => {
          if (request) applyScreenshotComposeRequest(request, navigate, composePathnameRef.current);
        })
        .catch(() => undefined);
    };
    pull();
    return compose.onWake(pull);
  }, [navigate]);

  const handleToggleSidebar = useStableCallback(() => {
    setIsSidebarCollapsed((prev) => {
      const next = !prev;
      writePanelCollapsed('session-list', {}, next);
      return next;
    });
  });

  const rightSidebarRef = useRef<RightSidebarHandle>(null);

  const declaredPartnerScopeFor = useStableCallback((sessionId: string | null): boolean | undefined =>
    sessionId && latestRightSidebarDeclarationRef.current?.sessionId === sessionId
      ? latestRightSidebarDeclarationRef.current.opts.partnerScope
      : undefined,
  );

  const handleOpenRightSidebar = useStableCallback(() => {
    if (!rsbWindow.loaded) return;
    if (rsbDetached) {
      writeCollapsedFor(
        rightSidebarSessionId,
        false,
        declaredPartnerScopeFor(rightSidebarSessionId),
      );
      void window.electronAPI.rightSidebarWindow
        .open()
        .catch((err) => log.warn('show detached right sidebar failed', err));
      return;
    }
    if (!isRightSidebarCollapsed) return;
    rightSidebarRef.current?.requestAnimateNextChange();
    writeCollapsedFor(
      rightSidebarSessionId,
      false,
      declaredPartnerScopeFor(rightSidebarSessionId),
    );
    setRightTabsUserToggle(true);
    setRightTabsPassiveReveal(false);
    setIsRightSidebarCollapsed(false);
  });

  const handleCloseRightSidebar = useStableCallback(() => {
    if (rsbDetached || isRightSidebarCollapsed) return;
    supersedeDmThreadOpen();
    onUserCollapseRightSidebar();
    rightSidebarRef.current?.requestAnimateNextChange();
    writeCollapsedFor(
      rightSidebarSessionId,
      true,
      declaredPartnerScopeFor(rightSidebarSessionId),
    );
    setRightTabsUserToggle(true);
    setRightTabsPassiveReveal(false);
    setIsRightSidebarCollapsed(true);
  });

  const handleAutoCollapseRightSidebar = useStableCallback(() => {
    if (rsbDetached || isRightSidebarCollapsed || isRightSidebarMaximized) return;
    rightSidebarRef.current?.requestAnimateNextChange();
    setIsRightSidebarCollapsed(true);
  });

  const handleToggleRightSidebar = useStableCallback(() => {
    if (!rsbWindow.loaded) return;
    if (rsbDetached) {
      if (rsbWindow.open) {
        void window.electronAPI.rightSidebarWindow
          .close()
          .catch((err) => log.warn('hide detached right sidebar failed', err));
        return;
      }
      handleOpenRightSidebar();
      return;
    }
    if (isRightSidebarCollapsed) {
      handleOpenRightSidebar();
      return;
    }
    handleCloseRightSidebar();
  });

  const handleRightSidebarEmptied = useStableCallback(() => {
    if (rsbDetached) return;
    rightSidebarRef.current?.requestAnimateNextChange();
    setRightTabsUserToggle(false);
    setIsRightSidebarCollapsed(true);
    const sessionId = rightSidebarSessionIdRef.current;
    if (sessionId != null) writeCollapsedFor(sessionId, true, declaredPartnerScopeFor(sessionId));
  });

  useEffect(() => {
    if (isSecondaryWindow()) return;
    return window.electronAPI.rightSidebarWindow.onTabHandoff((handoff) => {
      for (const snapshot of handoff.snapshots) importTabSnapshot(snapshot);
    });
  }, []);

  useLayoutEffect(() => {
    if (!rightSidebarSessionId) {
      if (!keepsRevealMarkerOnEmptySession(location.pathname, location.search)) userReveal.cancel();
      return;
    }
    const revealTarget = userReveal.target();
    if (revealTarget && revealTarget !== rightSidebarSessionId) userReveal.cancel();
  }, [location.pathname, location.search, rightSidebarSessionId, userReveal]);

  useLayoutEffect(() => {
    if (!rightSidebarSessionId || !rsbWindow.loaded || rsbDetached) return;
    const declared =
      latestRightSidebarDeclarationRef.current?.sessionId === rightSidebarSessionId
        ? latestRightSidebarDeclarationRef.current.opts
        : {};
    applyDeclaredRightSidebarState(rightSidebarSessionId, declared);
    setRightTabsRestored(true);
  }, [applyDeclaredRightSidebarState, rightSidebarSessionId, rsbDetached, rsbWindow.loaded]);

  useEffect(() => {
    return onRequestRightSidebarVisibility((visibility, opts) => {
      const currentSessionId = rightSidebarSessionIdRef.current;
      const targetSessionId = opts.sessionId ?? currentSessionId;
      const targetCollapsed = visibility === 'close';
      const windowState = getRsbWindowUiState();
      if (!windowState.loaded) return;
      const detachedNow = !isSecondaryWindow() && windowState.detached;
      if (detachedNow) {
        if (!targetSessionId) return;
        writeCollapsedFor(targetSessionId, targetCollapsed, opts.partnerScope);
        if (visibility === 'open') {
          detachedHostSessionIdRef.current = detachedHostAfterOpen({
            currentSessionId,
            targetSessionId,
            previousHostSessionId: detachedHostSessionIdRef.current,
          });
          void window.electronAPI.rightSidebarWindow
            .open({
              userInitiated: opts.userInitiated !== false,
              ...(opts.navigate === true ? { navigate: true } : {}),
              sessionId: targetSessionId,
            })
            .catch(() => undefined);
        } else if (targetSessionId === currentSessionId) {
          void window.electronAPI.rightSidebarWindow.close().catch(() => undefined);
        }
        return;
      }
      if (targetSessionId === currentSessionId) {
        const userInitiated = opts.userInitiated !== false;
        if (rewritesRevealSource({
          visibility,
          userInitiated,
          collapsed: isRightSidebarCollapsedRef.current || !isRightSidebarPaneShownRef.current,
        })) {
          setRightTabsUserToggle(userInitiated);
          if (visibility === 'open') setRightTabsPassiveReveal(!userInitiated);
        }
        writeCollapsedFor(targetSessionId, targetCollapsed, opts.partnerScope);
        setIsRightSidebarCollapsed((prev) => {
          if (prev === targetCollapsed) return prev;
          if (shouldAnimateSidebarVisibilityRequest(opts)) {
            rightSidebarRef.current?.requestAnimateNextChange();
          }
          return targetCollapsed;
        });
      } else if (targetSessionId) {
        const wasCollapsed = readCollapsedFor(targetSessionId, opts.partnerScope);
        writeCollapsedFor(targetSessionId, targetCollapsed, opts.partnerScope);
        if (navigatesToBackgroundSession({
          visibility,
          userInitiated: opts.userInitiated !== false,
          navigate: opts.navigate,
        })) {
          programReveal.drop(targetSessionId);
          if (opts.userInitiated !== false) userReveal.mark(targetSessionId);
          else programReveal.mark(targetSessionId);
          navigateToSessionRef.current?.(targetSessionId);
        } else if (
          passiveRevealOnBackgroundOpen({
            visibility,
            userInitiated: opts.userInitiated !== false,
            wasCollapsed,
          })
        ) {
          programReveal.mark(targetSessionId);
        } else if (visibility === 'close') {
          programReveal.drop(targetSessionId);
        }
      }
    });
  }, []);

  const prevRsbWindowStateRef = useRef(rsbWindow);
  useEffect(() => {
    const prev = prevRsbWindowStateRef.current;
    prevRsbWindowStateRef.current = rsbWindow;
    if (!didUserCloseDetachedSidebarWindow(prev, rsbWindow, !isSecondaryWindow())) return;
    const sessionId = sessionIdForDetachedSidebarClose(
      rsbWindow.hostSessionId ?? detachedHostSessionIdRef.current,
      rightSidebarSessionIdRef.current,
    );
    if (sessionId) writeCollapsedFor(sessionId, true);
  }, [rsbWindow]);

  const [isRightSidebarMaximized, setIsRightSidebarMaximized] = useState(false);
  const { namedGlobalPage: globalRightViewAvailable, lastNamedGlobalPageClosed } = useTabGroupPanes({
    sessionId: rightSidebarSessionId,
    enabled: rsbWindow.loaded && !rsbDetached && !isSettingsRoute,
    onChatRoute: rightSidebarAvailable,
    companionVerificationPending,
    remoteHostId: rightSidebarWorkdirInfo.remoteHostId,
    deviceLinkDeviceId: rightSidebarWorkdirInfo.deviceLinkDeviceId,
    subagentsAvailable: rightSidebarSubagentsAvailable,
  });
  const rightSidebarPaneAvailable = rightSidebarAvailable || globalRightViewAvailable;
  const liveRightTabsWidthScope = resolveRightTabsWidthScope({
    isGroupSession: isBotGroupSidebarSessionId(rightSidebarSessionId),
    isPartnerSession:
      rightSidebarPartnerScope ?? isCanonicalPartnerSession(rightSidebarSessionId),
  });
  const retainedRightTabsWidthScopeRef = useRef(liveRightTabsWidthScope);
  if (rightSidebarSessionId !== null) {
    retainedRightTabsWidthScopeRef.current = liveRightTabsWidthScope;
  }
  const rightTabsWidthScope =
    companionVerificationPending && rightSidebarSessionId === null && rightSidebarPaneAvailable
      ? retainedRightTabsWidthScopeRef.current
      : liveRightTabsWidthScope;
  const showWindowsRightSidebarTrigger = rightSidebarPaneAvailable && rsbWindow.loaded;
  const rightSidebarOwnsRailChromeActions = resolveRightSidebarRailChromeActionsOwner({
    hasRailChromeActions,
    rightSidebarSide,
    rightSidebarAvailable: rightSidebarPaneAvailable,
    rightSidebarLoaded: rsbWindow.loaded,
    isRightSidebarCollapsed,
    isRightSidebarMaximized,
    rsbDetached,
  });
  const { mounted: rightSidebarMounted, forceCollapsed: rightSidebarForceCollapsed } =
    useRetainedRightSidebarMount({
      available: rightSidebarPaneAvailable,
      loaded: rsbWindow.loaded,
      detached: rsbDetached,
    });
  isRightSidebarPaneShownRef.current = rightSidebarMounted && !rightSidebarForceCollapsed;
  const {
    onActiveTabChange: rememberRightSidebarActiveTab,
    onUserCollapse: onUserCollapseRightSidebar,
    toggleMaximize: handleMaximizeRightSidebar,
    exitMaximize: exitRightSidebarMaximize,
  } = useRememberedPluginMaximize({
    sessionId: rightSidebarSessionId,
    maximized: isRightSidebarMaximized,
    setMaximized: setIsRightSidebarMaximized,
    sidebarPresent:
      rightSidebarMounted &&
      rightSidebarPaneAvailable &&
      !rightSidebarForceCollapsed &&
      !rsbDetached,
    collapsed: isRightSidebarCollapsed,
  });
  useRightSidebarMaximizeEscape(isRightSidebarMaximized, exitRightSidebarMaximize);
  useEffect(() => {
    if (isRightSidebarCollapsed && isRightSidebarMaximized) {
      setIsRightSidebarMaximized(false);
    }
  }, [isRightSidebarCollapsed, isRightSidebarMaximized]);
  useEffect(() => {
    if (!rightSidebarPaneAvailable && isRightSidebarMaximized) {
      setIsRightSidebarMaximized(false);
    }
  }, [rightSidebarPaneAvailable, isRightSidebarMaximized]);

  useEffect(() => {
    const onYield = window.electronAPI?.maker?.onSecondaryWindowYieldRightSidebar;
    if (!onYield) return;
    return onYield((payload) => {
      yieldRightSidebarToSecondaryWindow(payload, {
        currentSessionId: rightSidebarSessionIdRef.current,
        isCollapsed: isRightSidebarCollapsedRef.current,
        isDetached: rsbDetachedRef.current,
        getTabSnapshot,
        getSessionTabs: (sessionId) => getBucket(sessionId).tabs,
        releaseBrowserWebview: (tabId) => browserWebviewPool.release(tabId),
        markTerminalPtyDetached: markPtyDetached,
        ensurePersistedExpanded: (sessionId) => writeCollapsedFor(sessionId, false),
        exitMaximize: () => setIsRightSidebarMaximized(false),
        releaseUserToggle: () => setRightTabsUserToggle(false),
        collapseSidebarVisually: () => {
          setIsRightSidebarCollapsed(true);
        },
        sendHandoff: (handoff) => {
          void window.electronAPI?.maker
            ?.handoffSecondaryWindowRightSidebar?.(handoff)
            .catch((err) => {
              log.warn('handoff right sidebar to secondary window failed', {
                sessionId: handoff.sessionId,
                err,
              });
            });
        },
      });
    });
  }, []);

  useEffect(() => {
    if (!isSecondaryWindow()) return;
    const onHandoff = window.electronAPI?.maker?.onSecondaryWindowRightSidebarHandoff;
    if (!onHandoff) return;
    return onHandoff((payload) => {
      applySecondaryWindowRightSidebarHandoff(
        payload.sessionId,
        {
          reveal: payload.reveal,
          snapshot: payload.snapshot ?? null,
        },
        {
          currentSessionId: rightSidebarSessionIdRef.current,
          importTabSnapshot,
          revealCurrentSessionSidebar: (targetSessionId) => {
            writeCollapsedFor(targetSessionId, false);
            setIsRightSidebarCollapsed(false);
          },
          rememberPendingReveal: (targetSessionId) => {
            pendingRevealSessionIdsRef.current.add(targetSessionId);
          },
        },
      );
    });
  }, []);

  useEffect(() => {
    if (isSecondaryWindow()) return;
    return window.electronAPI.rightSidebarWindow.onCommand((command) => {
      const pluginPreview = command.type === 'open-web-browser' && command.pluginPreview;
      if (!pluginPreview && command.type !== 'open-plugin-view' && command.sessionId !== rightSidebarSessionIdRef.current) return;
      void settleSidebarCommand(command, executeSidebarCommand(command, {
        sessionId: rightSidebarSessionIdRef.current,
        deviceLinkDeviceId: rightSidebarWorkdirInfoRef.current.deviceLinkDeviceId,
      }, (sessionId) => rightSidebarSessionIdRef.current === sessionId)).catch((err) => {
        applicationMenuLog.warn('execute attached sidebar command failed', err);
      });
    });
  }, []);

  const prevRsbDetachedRef = useRef(rsbDetached);
  useLayoutEffect(() => {
    if (isSecondaryWindow()) return;
    const syncHost = () => {
      const { detached } = getRsbWindowUiState();
      if (prevRsbDetachedRef.current === detached) return;
      prevRsbDetachedRef.current = detached;
      markAllPtyDetached();
      resetCachesForHostTransition();
      if (detached) {
        setIsRightSidebarMaximized(false);
        browserWebviewPool.releaseAll();
        return;
      }
      const sessionId = rightSidebarSessionIdRef.current;
      if (sessionId) {
        void ensureHydrated(sessionId).catch((err) => {
          applicationMenuLog.warn('rehydrate right sidebar after host transition failed', {
            sessionId,
            err,
          });
        });
        writeCollapsedFor(sessionId, false);
        setRightTabsUserToggle(true);
        setIsRightSidebarCollapsed(false);
      }
    };
    syncHost();
    return subscribeRsbWindowUiState(syncHost);
  }, []);

  const rsbWindowBootstrappedRef = useRef(false);
  useEffect(() => {
    if (rsbWindowBootstrappedRef.current) return;
    rsbWindowBootstrappedRef.current = true;
    if (isSecondaryWindow()) return;
    void bootstrapRsbWindowState();
  }, []);

  const handleDetachRightSidebarTab = useStableCallback((
    tabId: string,
    targetWindowId?: string,
    position?: { x: number; y: number },
  ) => {
    if (isSecondaryWindow()) return;
    const openWindow = window.electronAPI.sidebarTabWindow?.open;
    if (!openWindow) return;
    const target = {
      ...(targetWindowId ? { targetWindowId } : {}),
      ...(position ? { position } : {}),
    };
    const info = rightSidebarWorkdirInfoRef.current;
    const context = {
      workdir: info.workdir || null,
      remoteHostId: info.remoteHostId,
      deviceLinkDeviceId: info.deviceLinkDeviceId,
      subagentsAvailable: rightSidebarSubagentsAvailableRef.current,
    };
    const globalTab = findGlobalTab(tabId);
    if (globalTab) {
      if (!isTabKindDetachable(globalTab.kind)) return;
      const instanceId = (globalTab.state as PluginViewTabState | null)?.instanceId;
      void openWindow({ tabId, sessionId: null, context, handoff: null, ...target })
        .then(() => {
          if (instanceId) rememberPluginWindowPlacement(instanceId, true);
        })
        .catch((err) => {
          applicationMenuLog.warn('pop out global sidebar tab failed', { tabId, err });
        });
      return;
    }
    const sessionId = rightSidebarSessionIdRef.current;
    if (!sessionId) return;
    const tab = getBucket(sessionId).tabs.find((candidate) => candidate.id === tabId);
    if (!tab || !isTabKindDetachable(tab.kind)) return;
    const owner = getDataOwnerGeneration();
    const popout = async () => {
      if (tab.kind === 'web-browser') {
        await settleTabStateWrites(sessionId, tabId);
        if (!isDataOwnerGenerationCurrent(owner) || !getBucket(sessionId).tabs.some((item) => item.id === tabId)) return;
      }
      const topicKey = topicKeyForTab(tab, sessionId);
      await openWindow({
        tabId,
        sessionId,
        context,
        handoff: getTabSnapshot(sessionId),
        ...(topicKey ? { topicKey } : {}),
        ...target,
      });
      if (tab.kind === 'web-browser') releaseBrowserTabHost(tabId);
      if (tab.kind === 'terminal') markPtyDetached(tabId);
    };
    const opened = tab.kind === 'web-browser' ? trackTabHandoff(tabId, popout) : popout();
    void opened.catch((err) => {
      applicationMenuLog.warn('pop out sidebar tab failed', { sessionId, tabId, err });
    });
  });

  const tabGroupHost = useMemo<TabGroupHostValue>(
    () => ({
      sessionId: rightSidebarSessionId,
      workdir: rightSidebarWorkdirInfo.workdir,
      remoteHostId: rightSidebarWorkdirInfo.remoteHostId,
      deviceLinkDeviceId: rightSidebarWorkdirInfo.deviceLinkDeviceId,
      subagentsAvailable: rightSidebarSubagentsAvailable,
      isMac,
      onDetachTab: isSecondaryWindow() ? undefined : handleDetachRightSidebarTab,
      setCompanionVerificationPending,
      sidebarCollapsed: isSidebarCollapsed,
      hasRailChromeActions,
    }),
    [
      handleDetachRightSidebarTab,
      hasRailChromeActions,
      isMac,
      isSidebarCollapsed,
      rightSidebarSessionId,
      rightSidebarSubagentsAvailable,
      rightSidebarWorkdirInfo,
    ],
  );

  useEffect(() => {
    if (isSecondaryWindow()) return;
    const api = window.electronAPI.sidebarTabWindow;
    if (!api?.onTabReturned) return;
    return api.onTabReturned(({ sessionId, tabId, snapshot, reason, preview }) => {
      if (reason === 'closed') {
        if (sessionId !== null) removeTabLocally(sessionId, tabId);
        return;
      }
      if (sessionId === null) {
        const globalTab = findGlobalTab(tabId);
        if (globalTab) {
          setActiveGlobalTabId(tabId);
          const instanceId = (globalTab.state as PluginViewTabState | null)?.instanceId;
          if (instanceId && reason === 'merge') rememberPluginWindowPlacement(instanceId, false);
        }
        if (isRightSidebarCollapsedRef.current && !rsbDetachedRef.current) {
          writeCollapsedFor(rightSidebarSessionIdRef.current, false);
          setRightTabsUserToggle(reason === 'merge');
          setIsRightSidebarCollapsed(false);
        }
        return;
      }
      markPtyDetached(tabId);
      const owner = getDataOwnerGeneration();
      const refreshed = trackTabHandoff(tabId, async () => {
        if (!isDataOwnerGenerationCurrent(owner)) return;
        if (snapshot) {
          importReturnedTabState(snapshot);
        } else {
          await refreshSessionFromDb(sessionId, { forceTabIds: [tabId] });
        }
        if (!preview || preview.sessionId !== sessionId) return;
        if (getRsbWindowUiState().detached && (await routeSidebarCommand({
          type: 'open-web-browser', sessionId, url: preview.url, pluginPreview: preview.pluginPreview,
        }, { userInitiated: false })) !== 'attached') return;
        await ensureHydrated(sessionId);
        await updatePluginPreviewBrowserTab(tabId, preview, () => !getRsbWindowUiState().detached);
      });
      void refreshed
        .catch((err) => {
          applicationMenuLog.warn('refresh returned sidebar tab failed', { sessionId, tabId, err });
        })
        .then(() => {
          if (!isDataOwnerGenerationCurrent(owner) || rightSidebarSessionIdRef.current !== sessionId) return;
          void setActiveTab(sessionId, tabId).catch((err) => {
            applicationMenuLog.warn('activate returned sidebar tab failed', {
              sessionId,
              tabId,
              err,
            });
          });
          if (isRightSidebarCollapsedRef.current && !rsbDetachedRef.current) {
            writeCollapsedFor(sessionId, false);
            setRightTabsUserToggle(reason === 'merge');
            setIsRightSidebarCollapsed(false);
          }
        });
    });
  }, []);

  const handlePageZoomIn = useStableCallback(() => {
    void window.electronAPI.pageZoomIn();
  });

  const handlePageZoomOut = useStableCallback(() => {
    void window.electronAPI.pageZoomOut();
  });

  const handlePageZoomReset = useStableCallback(() => {
    void window.electronAPI.pageZoomReset();
  });

  const newMakerShortcutInFlightRef = useRef(false);
  const handleNewMakerShortcut = useStableCallback(() => {
    if (newMakerShortcutInFlightRef.current) return;
    newMakerShortcutInFlightRef.current = true;
    void requestNewWorkerFromShortcut()
      .then((handled) => {
        if (handled) {
          applicationMenuLog.info('new-maker shortcut handled by visible collaboration panel');
          return;
        }
        applicationMenuLog.info('new-maker shortcut invoked, navigating to /cc-agent/new');
        navigate('/cc-agent/new', {
          state: makeGenericNewMakerRouteState(currentPathRef.current.split('?')[0]),
        });
      })
      .catch((err: unknown) => {
        applicationMenuLog.warn('new-maker shortcut routing failed', err);
      })
      .finally(() => {
        newMakerShortcutInFlightRef.current = false;
      });
  });

  useEffect(() => {
    return window.electronAPI.onApplicationMenuCommand((command) => {
      if (isAppInteractionLocked()) return;
      switch (command) {
        case 'open-about':
          navigate('/settings?tab=about');
          break;
        case 'open-settings':
          if (currentPathRef.current !== '/settings') {
            navigate('/settings');
          }
          break;
        case 'open-agent-island-settings':
          if (isMac) {
            navigate('/settings?tab=agent-island');
          }
          break;
        case 'check-for-updates':
          void checkForUpdateWithToast(t);
          break;
        case 'open-release-notes':
          openNotice();
          break;
        case 'open-help':
          applicationMenuLog.info('Help clicked');
          navigate('/settings?tab=help&openPanel=help');
          break;
        case 'open-issues':
          navigate('/issues');
          break;
        case 'open-performance-trace':
          openPerformanceTrace();
          break;
        case 'new-maker':
          applicationMenuLog.info('new-maker invoked, navigating to /cc-agent/new');
          navigate('/cc-agent/new', {
            state: makeGenericNewMakerRouteState(currentPathRef.current.split('?')[0]),
          });
          break;
        case 'new-maker-shortcut':
          handleNewMakerShortcut();
          break;
        case 'toggle-agent-island-sound':
          toggleAgentIslandSoundEnabled();
          break;
        case 'toggle-sidebar':
          handleToggleSidebar();
          break;
      }
    });
  }, [isMac, navigate, openNotice, t, handleNewMakerShortcut, handleToggleSidebar]);

  useAppShortcut('toggle-sidebar', (e) => {
    const target = e.target as HTMLElement | null;
    const editable = target?.closest?.('[contenteditable="true"]') as HTMLElement | null;
    if (editable && !editable.classList.contains('ProseMirror')) return false;
    handleToggleSidebar();
    return true;
  });

  const openTerminalShortcutAbortRef = useRef<AbortController | null>(null);
  const terminalFocusGenerationRef = useRef(0);
  useLayoutEffect(
    () => () => {
      openTerminalShortcutAbortRef.current?.abort();
      openTerminalShortcutAbortRef.current = null;
    },
    [rightSidebarSessionId],
  );

  const openTerminalForCurrentTask = useStableCallback((): boolean => {
    const sessionId = taskRightSidebarSessionId;
    if (!rightSidebarAvailable || !sessionId) return false;
    openTerminalShortcutAbortRef.current?.abort();
    const abortController = new AbortController();
    openTerminalShortcutAbortRef.current = abortController;
    const focusGeneration = terminalFocusGenerationRef.current;
    const focused = document.activeElement;
    const canRefocus = () => terminalFocusGenerationRef.current === focusGeneration && document.activeElement === focused;
    const isCurrentSession = () => rightSidebarSessionIdRef.current === sessionId;
    void openTerminalFromShortcut({
      signal: abortController.signal,
      isCurrentSession,
      routeCommand: () => routeSidebarCommand({ type: 'open-terminal', sessionId }),
      openAttachedTerminal: async () => {
        await ensureHydrated(sessionId);
        if (rightSidebarSessionIdRef.current !== sessionId) return;
        const refocus = !isRightSidebarCollapsedRef.current && getBucket(sessionId).tabs.some((tab) => tab.kind === 'terminal');
        requestRightSidebarVisibility('open', { sessionId });
        const tab = await addOrFocusSingletonTab(sessionId, 'terminal');
        if (!refocus || abortController.signal.aborted || !isCurrentSession() || rightSidebarWorkdirInfo.remoteHostId || rightSidebarWorkdirInfo.deviceLinkDeviceId) return;
        if (!canRefocus()) return;
        requestRevealSessionTab(sessionId, tab.id);
        const frame = requestAnimationFrame(() => {
          if (abortController.signal.aborted || !isCurrentSession() || !canRefocus()) return;
          const terminal = xtermEntries.get(tab.id)?.terminal;
          const slot = terminal?.element?.parentElement;
          if (slot?.isConnected && slot.dataset.terminalShortcut === tab.id && slot.clientWidth && slot.clientHeight) terminal?.focus();
        });
        abortController.signal.addEventListener('abort', () => cancelAnimationFrame(frame), { once: true });
      },
    })
      .then((result) => {
        if (result === 'exhausted') {
          applicationMenuLog.warn('open terminal via shortcut exhausted detached routing retries');
        }
      })
      .catch((err) => {
        applicationMenuLog.warn('open terminal via shortcut failed', err);
      });
    return true;
  });

  useAppShortcut('open-terminal', openTerminalForCurrentTask, { allowInTerminal: true });

  useEffect(() => {
    return window.electronAPI?.onRsbBrowserCommand?.((payload) => {
      if (payload.command === 'app-shortcut' && payload.shortcutId) {
        dispatchForwardedAppShortcut(payload.shortcutId);
      }
    });
  }, []);

  const [commandPaletteState, setCommandPaletteState] = useState<{
    open: boolean;
    mode: CommandPaletteMode;
  }>({ open: false, mode: 'all' });
  const [shortcutCheatSheetOpen, setShortcutCheatSheetOpen] = useState(false);
  const {
    mode: taskListMode,
    switchMode: switchTaskListMode,
    intro: taskInboxIntro,
  } = useTaskListModeSwitch();

  const ensureExpandedSidebar = useStableCallback((): boolean => {
    let changed = false;
    if (isSettingsRoute) {
      navigate('/cc-agent');
      changed = true;
    }
    if (isSidebarCollapsed) {
      setIsSidebarCollapsed(false);
      writePanelCollapsed('session-list', {}, false);
      changed = true;
    }
    if (isRailMode) {
      resetWidth();
      changed = true;
    }
    return changed;
  });

  const handleOpenSidebarSearch = useStableCallback((): boolean => {
    const expanded = ensureExpandedSidebar();
    if (!expanded && dispatchDesktopShortcutCommand({ type: 'search-tasks' })) {
      return true;
    }
    window.setTimeout(() => {
      dispatchDesktopShortcutCommand({ type: 'search-tasks' });
    }, 0);
    return true;
  });

  const handleRevealProject = useStableCallback((projectKey: string): boolean => {
    const path = currentPathRef.current;
    const inExpandedView = path.startsWith('/cc-agent') && !path.startsWith('/cc-agent/files/');
    if (!inExpandedView && !isSettingsRoute) navigate('/cc-agent');
    ensureExpandedSidebar();
    requestProjectFocus(projectKey);
    return true;
  });

  const handleToggleInboxMode = useStableCallback((): boolean => {
    ensureExpandedSidebar();
    switchTaskListMode(taskListMode === 'inbox' ? 'tasks' : 'inbox');
    return true;
  });

  const handleToggleFileBrowser = useStableCallback((): boolean => {
    const [pathname, rawSearch = ''] = currentPathRef.current.split('?');
    const filesMatch = matchPath('/cc-agent/files/:sessionId', pathname);
    if (filesMatch?.params.sessionId) {
      const searchSuffix = rawSearch ? `?${rawSearch}` : '';
      navigate(`/cc-agent/${encodeURIComponent(filesMatch.params.sessionId)}${searchSuffix}`);
      return true;
    }
    const sessionId = rightSidebarSessionIdRef.current;
    const workdirInfo = rightSidebarWorkdirInfoRef.current;
    if (!sessionId || !workdirInfo.workdir) return false;
    const query = workdirInfo.deviceLinkDeviceId
      ? `?device=${encodeURIComponent(workdirInfo.deviceLinkDeviceId)}`
      : '';
    navigate(`/cc-agent/files/${encodeURIComponent(sessionId)}${query}`);
    return true;
  });

  useAppShortcut('command-palette', () => {
    setShortcutCheatSheetOpen(false);
    setCommandPaletteState((prev) =>
      prev.open && prev.mode === 'all' ? { open: false, mode: 'all' } : { open: true, mode: 'all' },
    );
    return true;
  });
  useAppShortcut('command-palette-commands', () => {
    setShortcutCheatSheetOpen(false);
    setCommandPaletteState((prev) =>
      prev.open && prev.mode === 'commands'
        ? { open: false, mode: 'commands' }
        : { open: true, mode: 'commands' },
    );
    return true;
  });
  useAppShortcut(
    'shortcut-cheatsheet',
    () => {
      setCommandPaletteState((prev) => (prev.open ? { ...prev, open: false } : prev));
      setShortcutCheatSheetOpen((prev) => !prev);
      return true;
    },
    { yieldToCodeMirror: true },
  );
  useAppShortcut('search-tasks', handleOpenSidebarSearch);
  useAppShortcut('toggle-inbox', handleToggleInboxMode);
  useAppShortcut(
    'session-prev',
    () => {
      requestSessionSwitch('previous');
      return true;
    },
    { yieldToCodeMirror: true },
  );
  useAppShortcut(
    'session-next',
    () => {
      requestSessionSwitch('next');
      return true;
    },
    { yieldToCodeMirror: true },
  );
  useAppShortcut('session-next-attention', () =>
    dispatchDesktopShortcutCommand({ type: 'session-next-attention' }),
  );
  useAppShortcut('archive-or-complete-task', () =>
    dispatchDesktopShortcutCommand({ type: 'archive-or-complete-task' }),
  );
  useAppShortcut('snooze-task', () => dispatchDesktopShortcutCommand({ type: 'snooze-task' }));
  useAppShortcut('edit-task-tags', () =>
    dispatchDesktopShortcutCommand({ type: 'edit-task-tags' }),
  );
  useAppShortcut('delete-task', () => dispatchDesktopShortcutCommand({ type: 'delete-task' }));
  useAppShortcut('rename-task', () => dispatchDesktopShortcutCommand({ type: 'rename-task' }));
  useAppShortcut('toggle-task-mute', () =>
    dispatchDesktopShortcutCommand({ type: 'toggle-task-mute' }),
  );
  useAppShortcut('open-task-new-window', () =>
    dispatchDesktopShortcutCommand({ type: 'open-task-new-window' }),
  );
  useAppShortcut('toggle-task-pin', () => {
    if (!rightSidebarSessionIdRef.current) return false;
    dispatchInputDeviceAction({ type: 'command', commandId: 'toggleTaskPin' });
    return true;
  });
  useAppShortcut('fork-task', () => {
    if (!rightSidebarSessionIdRef.current) return false;
    dispatchInputDeviceAction({ type: 'command', commandId: 'forkTask' });
    return true;
  });
  useAppShortcut('copy-conversation-markdown', () => {
    if (!rightSidebarSessionIdRef.current) return false;
    dispatchInputDeviceAction({ type: 'command', commandId: 'copyConversationMarkdown' });
    return true;
  });
  useAppShortcut('focus-composer', () => {
    dispatchInputDeviceAction({ type: 'command', commandId: 'composer.focus' });
    return true;
  });
  useAppShortcut('open-model-picker', () =>
    dispatchDesktopShortcutCommand({ type: 'open-model-picker' }),
  );
  useAppShortcut('toggle-plan-mode', () => {
    dispatchInputDeviceAction({ type: 'command', commandId: 'composer.togglePlanMode' });
    return true;
  });
  useAppShortcut('toggle-fast-mode', () => {
    dispatchInputDeviceAction({ type: 'command', commandId: 'composer.toggleFastMode' });
    return true;
  });
  useAppShortcut('increase-reasoning-effort', () => {
    dispatchInputDeviceAction({ type: 'command', commandId: 'composer.increaseReasoningEffort' });
    return true;
  });
  useAppShortcut('decrease-reasoning-effort', () => {
    dispatchInputDeviceAction({ type: 'command', commandId: 'composer.decreaseReasoningEffort' });
    return true;
  });
  useAppShortcut('toggle-right-sidebar', () => {
    if (!rightSidebarAvailable) return false;
    handleToggleRightSidebar();
    return true;
  });
  useAppShortcut(
    'toggle-review-tab',
    () => {
      if (!rightSidebarAvailable) return false;
      dispatchInputDeviceAction({ type: 'command', commandId: 'toggleReviewTab' });
      return true;
    },
    { yieldToCodeMirror: true },
  );
  useAppShortcut('open-file-browser', handleToggleFileBrowser);
  useAppShortcut('open-browser-tab', () => {
    if (!rightSidebarAvailable) return false;
    dispatchInputDeviceAction({ type: 'command', commandId: 'openBrowserTab' });
    return true;
  });
  useAppShortcut('switch-split-pane', () =>
    dispatchDesktopShortcutCommand({ type: 'switch-split-pane' }),
  );

  useEffect(() => {
    return subscribeDesktopShortcutCommand((command) => {
      switch (command.type) {
        case 'open-command-palette':
          setShortcutCheatSheetOpen(false);
          setCommandPaletteState({ open: true, mode: command.mode });
          return true;
        case 'open-shortcut-cheatsheet':
          setCommandPaletteState((prev) => (prev.open ? { ...prev, open: false } : prev));
          setShortcutCheatSheetOpen(true);
          return true;
        case 'toggle-inbox':
          return handleToggleInboxMode();
        case 'open-file-browser':
          return handleToggleFileBrowser();
        case 'search-tasks':
          if (isSettingsRoute || isSidebarCollapsed || isRailMode) {
            return handleOpenSidebarSearch();
          }
          return false;
        case 'reveal-project':
          return handleRevealProject(command.projectKey);
        default:
          return false;
      }
    });
  }, [
    handleOpenSidebarSearch,
    handleRevealProject,
    handleToggleFileBrowser,
    handleToggleInboxMode,
    isRailMode,
    isSettingsRoute,
    isSidebarCollapsed,
  ]);

  useEffect(() => {
    return subscribeWorkLouderCodexAction((action) => {
      if (isAppInteractionLocked()) return true;
      if (action.type === 'keyboard') {
        const target =
          document.activeElement instanceof HTMLElement ? document.activeElement : document.body;
        target.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: action.key,
            bubbles: true,
            cancelable: true,
          }),
        );
        return true;
      }
      if (action.type !== 'command') return false;
      switch (action.commandId) {
        case 'newTask':
          navigate('/cc-agent/new', {
            state: makeGenericNewMakerRouteState(currentPathRef.current.split('?')[0]),
          });
          return true;
        case 'settings':
          navigate('/settings?tab=shortcuts');
          return true;
        case 'manageTasks':
          navigate('/cc-agent/scheduled');
          return true;
        case 'openSkills':
          navigate('/skillhub/local');
          return true;
        case 'feedback':
          navigate('/issues');
          return true;
        case 'openFolder':
          navigate('/cc-agent/new', { state: makeFolderPickerNewMakerRouteState() });
          return true;
        case 'navigateBack':
          navigate(-1);
          return true;
        case 'navigateForward':
          navigate(1);
          return true;
        case 'toggleFullscreen':
          void window.electronAPI?.toggleFullscreen?.();
          return true;
        case 'toggleSidebar':
          handleToggleSidebar();
          return true;
        case 'toggleRightSidebar':
          handleToggleRightSidebar();
          return true;
        case 'session.selectPrevious':
          requestSessionSwitch('previous');
          return true;
        case 'session.selectNext':
          requestSessionSwitch('next');
          return true;
        case 'toggleTerminal':
          return openTerminalForCurrentTask();
        case 'openBrowserTab': {
          const sessionId = rightSidebarSessionIdRef.current;
          if (!sessionId) return false;
          void openUrlInSidebarBrowser(sessionId, 'about:blank').catch((error) =>
            applicationMenuLog.warn('Codex Micro browser action failed', error),
          );
          return true;
        }
        case 'toggleReviewTab': {
          const sessionId = rightSidebarSessionIdRef.current;
          if (
            !sessionId ||
            isBotGroupSidebarSessionId(sessionId) ||
            rightSidebarWorkdirInfoRef.current.deviceLinkDeviceId === undefined
          ) {
            return false;
          }
          void (async () => {
            const routed = await routeSidebarCommand({ type: 'toggle-review-tab', sessionId });
            if (routed !== 'attached') return;
            if (rightSidebarSessionIdRef.current !== sessionId) return;
            await ensureHydrated(sessionId);
            if (rightSidebarSessionIdRef.current !== sessionId) return;
            const bucket = getBucket(sessionId);
            const reviewTab = bucket.tabs.find((tab) => tab.kind === 'review');
            const reviewIsActive =
              !isRightSidebarCollapsedRef.current &&
              reviewTab != null &&
              bucket.activeTabId === reviewTab.id;
            if (reviewIsActive && reviewTab) {
              await closeTab(sessionId, reviewTab.id);
              return;
            }
            requestRightSidebarVisibility('open', { sessionId });
            await addOrFocusSingletonTab(sessionId, 'review', null);
          })().catch((error) => applicationMenuLog.warn('Codex Micro review action failed', error));
          return true;
        }
        default:
          return false;
      }
    });
  }, [handleToggleRightSidebar, handleToggleSidebar, navigate, openTerminalForCurrentTask]);

  const rightSidebarActiveTabRef = useRef<DisplayedSidebarTab | null>(null);
  const lastInteractionInRsbRef = useRef(false);
  const lastInteractionGroupRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const handler = (e: Event) => {
      if (e.type === 'pointerdown') terminalFocusGenerationRef.current += 1;
      const target = e.target instanceof Element ? e.target : null;
      lastInteractionInRsbRef.current = Boolean(target?.closest(RSB_TERRITORY_SELECTOR));
      lastInteractionGroupRef.current = target?.closest<HTMLElement>('[data-tab-group]') ?? null;
    };
    window.addEventListener('pointerdown', handler, true);
    window.addEventListener('wheel', handler, { capture: true, passive: true });
    return () => {
      window.removeEventListener('pointerdown', handler, true);
      window.removeEventListener('wheel', handler, { capture: true } as EventListenerOptions);
    };
  }, []);
  useCloseShortcutShellOwner();
  useAppShortcut('close-tab-or-window', () => {
    const sessionId = rightSidebarSessionId;
    const activeEl = document.activeElement;
    const focusIsOnElement = activeEl && activeEl !== document.body;
    const group = focusIsOnElement
      ? activeEl.closest<HTMLElement>('[data-tab-group]')
      : lastInteractionGroupRef.current;
    const focusedGroup = group?.isConnected && !group.closest('[inert]') ? group : null;
    const groupId = focusedGroup?.dataset.tabGroup;
    const onCloseError = (err: unknown) => {
      applicationMenuLog.warn('close sidebar tab via shortcut failed', err);
    };
    if (focusedGroup && isTabGroupId(groupId)) {
      const tabId = focusedGroup.querySelector<HTMLElement>('[data-displayed-sidebar-tab]')
        ?.dataset.displayedSidebarTab ?? null;
      if (closeDisplayedSidebarTab({ sessionId, tabId }, sessionId, onCloseError, groupId)) return true;
    }
    const userInRsb =
      focusIsOnElement
        ? Boolean(activeEl.closest(RSB_TERRITORY_SELECTOR))
        : lastInteractionInRsbRef.current;
    if (
      rightSidebarMounted &&
      !rsbDetached &&
      !isRightSidebarCollapsed &&
      !rightSidebarForceCollapsed &&
      userInRsb &&
      closeDisplayedSidebarTab(rightSidebarActiveTabRef.current, sessionId, onCloseError)
    ) {
      return true;
    }
    if (!isMac) return false;
    window.electronAPI.windowCloseSelf();
    return true;
  });

  const zoomGuard = (e: KeyboardEvent): boolean => !isZoomShortcutBlockedTarget(e.target);
  useAppShortcut(
    'zoom-in',
    (e) => {
      if (!zoomGuard(e)) return false;
      handlePageZoomIn();
      return true;
    },
    { stopImmediate: true },
  );
  useAppShortcut(
    'zoom-out',
    (e) => {
      if (!zoomGuard(e)) return false;
      handlePageZoomOut();
      return true;
    },
    { stopImmediate: true },
  );
  useAppShortcut(
    'zoom-reset',
    (e) => {
      if (!zoomGuard(e)) return false;
      handlePageZoomReset();
      return true;
    },
    { stopImmediate: true },
  );

  const { settings: pluginSettings, sidebarSections: pluginSidebarSections,
    titlebarEntries: pluginTitlebarEntries, onGhostsChanged: handleInstalledGhostsChange } = usePluginUiWindowCandidates();
  const rightSidebarCollapsedListenersRef = useRef(new Set<() => void>());
  const rightSidebarActiveTabListeners = useRef(new Set<() => void>());
  const handleRightSidebarActiveTabChange = useStableCallback((tabId: string | null) => {
    const sessionId = rightSidebarSessionId;
    const previous = rightSidebarActiveTabRef.current;
    if (previous?.sessionId !== sessionId || previous.tabId !== tabId) {
      rightSidebarActiveTabRef.current = { sessionId, tabId };
      for (const listener of rightSidebarActiveTabListeners.current) listener();
    }
    rememberRightSidebarActiveTab(tabId);
  });
  const rightSidebarVisuallyCollapsed = rsbDetached || isRightSidebarCollapsed;
  useLayoutEffect(() => {
    for (const listener of rightSidebarCollapsedListenersRef.current) listener();
  }, [rightSidebarVisuallyCollapsed]);
  const rightSidebarHostBridge = useMemo<RightSidebarHostBridge>(
    () => ({
      isCollapsed: () => rsbDetachedRef.current || isRightSidebarCollapsedRef.current,
      isDetached: () => rsbDetachedRef.current,
      subscribeCollapsed: (listener) => {
        rightSidebarCollapsedListenersRef.current.add(listener);
        return () => {
          rightSidebarCollapsedListenersRef.current.delete(listener);
        };
      },
      getVisibleTabId: (sessionId) => {
        const active = rightSidebarActiveTabRef.current;
        return active?.sessionId === sessionId ? active.tabId : null;
      },
      subscribeVisibleTab: (listener) => {
        rightSidebarActiveTabListeners.current.add(listener);
        return () => { rightSidebarActiveTabListeners.current.delete(listener); };
      },
      getTabAvailabilityInput: (sessionId) => {
        if (rightSidebarSessionIdRef.current !== sessionId) return null;
        const workdir = rightSidebarWorkdirInfoRef.current;
        return {
          remoteHostId: workdir.remoteHostId,
          deviceLinkDeviceId: workdir.deviceLinkDeviceId,
          subagentsAvailable: rightSidebarSubagentsAvailableRef.current,
        };
      },
      setAvailable: setRightSidebarAvailable,
      setSessionId: declareRightSidebarSessionId,
      setWorkdir: setRightSidebarWorkdir,
    }),
    [declareRightSidebarSessionId, setRightSidebarWorkdir],
  );

  const outletContext = useMemo(() => ({
    sidebarWidth,
    pluginSettings,
    rightSidebarCollapsed: rsbDetached || isRightSidebarCollapsed,
    onToggleRightSidebar: handleOpenRightSidebar,
    rightSidebarSide,
    setRightSidebarAvailable,
    setRightSidebarSessionId: declareRightSidebarSessionId,
    setRightSidebarWorkdir,
  }), [
    sidebarWidth, pluginSettings, rsbDetached, isRightSidebarCollapsed, handleOpenRightSidebar,
    rightSidebarSide, declareRightSidebarSessionId, setRightSidebarWorkdir,
  ]);

  return (
    <FeatureSidebarSlotProvider
      isCollapsed={sidebarPeek.isPeekVisible ? false : isSidebarCollapsed || isRailMode}
    >
      <CompanionShortcutBindings />
      <FirstRunGuideHost />
      {!isSecondaryWindow() && <PrimaryWindowAgentIslandRemoteSync />}
      {!isSecondaryWindow() && <PrimaryWindowStartupToasts />}
      {!isSecondaryWindow() && (
        <PrimaryWindowRightSidebarContextSync
          sessionId={rightSidebarSessionId}
          workdir={rightSidebarWorkdirInfo.workdir}
          remoteHostId={rightSidebarWorkdirInfo.remoteHostId}
          deviceLinkDeviceId={rightSidebarWorkdirInfo.deviceLinkDeviceId}
          subagentsAvailable={rightSidebarSubagentsAvailable}
          available={rightSidebarAvailable}
        />
      )}
      {deviceLinkRemoteMounted && (
        <DeviceLinkRemoteProjectsOwner periodicReconcileActive={deviceLinkRemoteEnabled} />
      )}
      {pendingAlertsStarted.current && <PendingAlertAttentionSync />}
      {!isWaitingForSpareAssignment && <ScheduleSessionIndexOwner />}
      {!isSecondaryWindow() && <PerformanceTrace statusContainer={performanceTraceStatusHost} />}
      <div
        ref={rowRef}
        data-plugin-ui-element="workspace"
        style={isMac && !isSettingsRoute ? {
          '--docked-sidebar-max-width': 'max(40vw, calc(100vw - 320px))',
          '--docked-sidebar-chrome-overlap': !isFullscreen && !isSidebarCollapsed && !isRailMode
            ? `max(0px, calc(${CHROME_ACTIONS_MAC_RIGHT_EDGE}px - min(${sidebarWidth}px, var(--docked-sidebar-max-width))))`
            : '0px',
        } as React.CSSProperties : undefined}
        className={cn(
          'relative flex h-screen bg-content-area text-foreground',
          isDragging && 'select-none cursor-col-resize',
        )}
      >
        {!isSettingsRoute && (
          <div ref={sidebarBlockRef} className="flex shrink-0" data-plugin-ui-element="sidebar">
            {sidebarPeek.peekState === 'pinning' && <SidebarPinSpacer width={sidebarWidth} />}
            <Sidebar
              pluginSections={pluginSidebarSections}
              pluginSessionId={taskRightSidebarSessionId}
              isCollapsed={isSidebarCollapsed}
              isRail={sidebarPeek.isPeekVisible ? false : isRailMode}
              width={sidebarWidth}
              isDragging={isDragging}
              onDragStart={handleDragStart}
              onResetWidth={resetWidth}
              onOpenUpdateNotice={openNotice}
              onOpenVersionNotice={openVersionNotice}
              onOpenStorage={() => navigate('/settings?tab=storage')}
              peekState={sidebarPeek.isPeekVisible ? sidebarPeek.peekState : null}
              peekDrawerProps={sidebarPeek.drawerProps}
              contentErrorResetKey={location.pathname}
            />
          </div>
        )}
        {!isSettingsRoute && (
          <ChromeActions
            isSidebarCollapsed={isSidebarCollapsed}
            onToggleSidebar={handleToggleSidebar}
            browseHistory={browseHistory}
            peekTriggerProps={sidebarPeek.triggerProps}
          />
        )}
        <SwipeNavigationIndicator state={swipeIndicator} scope="window" />
        <BuiltinPanelBridgeProvider
          value={{
            sessionList: null,
            chatMain: (
              <main
                ref={mainRef}
                data-panel-drag-root="chat-main"
                className={cn(
                  'group/chat-main relative flex flex-1 flex-col overflow-hidden bg-content-area',
                  isSettingsRoute ? 'min-w-0' : 'min-w-[var(--layout-chat-min,min(400px,100%))]',
                  isRightSidebarMaximized && 'hidden',
                )}
                style={{
                  ['--content-top-left-actions-inset' as string]:
                    !isMac && rightSidebarSide === 'left'
                      ? `${(showWindowsRightSidebarTrigger ? 32 : 0) + taskEntriesWidth}px`
                      : '0px',
                  ['--content-top-right-actions-inset' as string]:
                    !isMac && rightSidebarSide === 'right'
                      ? `${(showWindowsRightSidebarTrigger ? 32 : 0) + taskEntriesWidth}px`
                      : '0px',
                }}
              >
                <ContentHeaderSlot
                  sidebarVisible={!isSettingsRoute && !isSidebarCollapsed && !isRailMode}
                  showCollapsedActions={!isSettingsRoute && (isSidebarCollapsed || isRailMode)}
                  isSidebarRail={hasRailChromeActions && !rightSidebarOwnsRailChromeActions}
                  sidebarWidth={sidebarWidth}
                  rightSidebarAvailable={rightSidebarAvailable}
                  trailing={
                    pluginTitlebarEntries.length > 0 ||
                    (isMac && (remoteDesktopDeviceId || taskShortcutButton)) ||
                    (!isSettingsRoute && isSidebarCollapsed) ? (
                      <>
                        {pluginTitlebarEntries.length > 0 && (
                          <PluginUiSlotControls
                            entries={pluginTitlebarEntries}
                            sessionId={taskRightSidebarSessionId}
                            appearance="titlebar"
                          />
                        )}
                        {!isSettingsRoute && isSidebarCollapsed && (
                          <DeviceConnectionIndicator variant="header" className="mr-1" />
                        )}
                        {isMac && taskShortcutButton}
                        {isMac && remoteDesktopDeviceId && (
                          <>
                            {rightSidebarSessionId && (
                              <TaskLiveScreenButtons
                                sessionId={rightSidebarSessionId}
                                entries={taskLiveScreenEntries}
                                className="mr-1"
                              />
                            )}
                            <TaskRemoteDesktopButton
                              key={remoteDesktopDeviceId}
                              deviceId={remoteDesktopDeviceId}
                              className={rightSidebarAvailable ? 'mr-1' : 'mr-2'}
                            />
                          </>
                        )}
                      </>
                    ) : undefined
                  }
                >
                  <CredentialStoreBanner />
                  <AgentNetCredentialsBanner />
                  <AgentPowerNoticeBanner />
                  {!isSecondaryWindow() && <div ref={setPerformanceTraceStatusHost} className="shrink-0" />}
                  <RightSidebarHostProvider value={rightSidebarHostBridge}>
                    <FadeSwitcher key={contentFeatureKey}>
                      <Outlet context={outletContext} />
                    </FadeSwitcher>
                  </RightSidebarHostProvider>
                  {!isMac && (showWindowsRightSidebarTrigger || remoteDesktopDeviceId || taskShortcutButton) && (
                    <div
                      data-task-corner-actions=""
                      data-testid="right-sidebar-fixed-trigger"
                      className={cn(
                        'pointer-events-none absolute z-float flex items-center gap-1',
                        rightSidebarSide === 'left' ? 'left-2 flex-row-reverse' : 'right-2',
                      )}
                      style={
                        {
                          top: 'calc(var(--content-header-h) + 0.25rem)',
                          WebkitAppRegion: 'no-drag',
                        } as React.CSSProperties
                      }
                    >
                      {taskShortcutButton}
                      {remoteDesktopDeviceId && (
                        <>
                          {rightSidebarSessionId && (
                            <TaskLiveScreenButtons
                              sessionId={rightSidebarSessionId}
                              entries={taskLiveScreenEntries}
                            />
                          )}
                          <TaskRemoteDesktopButton
                            key={remoteDesktopDeviceId}
                            deviceId={remoteDesktopDeviceId}
                          />
                        </>
                      )}
                      {showWindowsRightSidebarTrigger && (
                        <RightSidebarToggleWithOrcaAttention
                          action="toggle"
                          collapsed={rsbDetached ? !rsbWindow.open : isRightSidebarCollapsed}
                          onToggle={handleToggleRightSidebar}
                          sessionId={rightSidebarSessionId}
                          side={rightSidebarSide}
                        />
                      )}
                    </div>
                  )}
                </ContentHeaderSlot>
                {isMac && rightSidebarPaneAvailable && rsbWindow.loaded && (
                  <div
                    data-testid="right-sidebar-fixed-trigger"
                    className="absolute right-0 top-0 z-float flex h-[46px] items-center pr-2"
                    style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
                  >
                    <RightSidebarToggleWithOrcaAttention
                      action="toggle"
                      collapsed={rsbDetached ? !rsbWindow.open : isRightSidebarCollapsed}
                      onToggle={handleToggleRightSidebar}
                      sessionId={rightSidebarSessionId}
                      side={rightSidebarSide}
                    />
                  </div>
                )}
              </main>
            ),
            rightTabs:
              rightSidebarMounted ? (
                <RightSidebar
                  ref={rightSidebarRef}
                  isCollapsed={isRightSidebarCollapsed || rightSidebarForceCollapsed}
                  width={rightSidebarWidth}
                  isMac={isMac}
                  onCloseSidebar={handleCloseRightSidebar}
                  onMaximize={handleMaximizeRightSidebar}
                  isMaximized={isRightSidebarMaximized}
                  reserveLeftChromeActions={shouldReserveLeftChromeActions({
                    isSidebarCollapsed,
                    rightSidebarSide,
                    isRightSidebarMaximized,
                  })}
                  railChromeActionsHitHole={rightSidebarOwnsRailChromeActions}
                  sessionId={rightSidebarSessionId}
                  workdir={rightSidebarWorkdirInfo.workdir}
                  remoteHostId={rightSidebarWorkdirInfo.remoteHostId}
                  deviceLinkDeviceId={rightSidebarWorkdirInfo.deviceLinkDeviceId}
                  subagentsAvailable={rightSidebarSubagentsAvailable}
                  onDetachTab={isSecondaryWindow() ? undefined : handleDetachRightSidebarTab}
                  panelSide={rightSidebarSide}
                  onAllTabsClosed={handleRightSidebarEmptied}
                  onActiveTabChange={handleRightSidebarActiveTabChange}
                />
              ) : null,
          }}
        >
          <TabGroupHostProvider value={tabGroupHost}>
            <LayoutRoot
              onInstalledGhostsChange={handleInstalledGhostsChange}
              suppressNonChatPanels={isSettingsRoute}
              sidebarExpansionReady={rightSidebarExpansionReady({
                windowLoaded: rsbWindow.loaded,
                detached: rsbDetached,
                taskSidebarAvailable: rightSidebarAvailable,
                tabsRestored: rightTabsRestored,
                globalViewAvailable: globalRightViewAvailable,
              })}
              rightTabsUserToggle={rightTabsUserToggle}
              rightTabsPassiveReveal={rightTabsPassiveReveal}
              rightTabsSessionKey={rightSidebarSessionId ?? ''}
              rightTabsRetractOnUnready={rightSidebarRetractOnUnready({
                settingsRoute: isSettingsRoute,
                detached: rsbDetached,
                collapsed: isRightSidebarCollapsed,
                lastNamedGlobalPageClosed,
                taskSessionRoute: isTaskSessionRoute(location.pathname, location.search)
                  || isTaskSessionHandoffRoute(location.pathname, location.search),
              })}
              rightTabsTasklessRoute={isTasklessPageRoute(location.pathname, location.search)}
              rightTabsCollapsed={
                !rightSidebarMounted || isRightSidebarCollapsed || rightSidebarForceCollapsed
              }
              rightTabsMaximized={rightSidebarMounted && isRightSidebarMaximized}
              rightTabsWidthScope={rightTabsWidthScope}
              onRightTabsAutoCollapse={handleAutoCollapseRightSidebar}
            />
          </TabGroupHostProvider>
        </BuiltinPanelBridgeProvider>
        <PanelDragController
          rowRef={rowRef}
          sidebarBlockRef={sidebarBlockRef}
          enabled={rightSidebarAvailable && !isRightSidebarMaximized}
        />
        <TabDragController
          sessionId={rightSidebarSessionId}
          enabled={rightSidebarAvailable && !isRightSidebarMaximized && !isSettingsRoute}
          onPopOut={
            isSecondaryWindow()
              ? undefined
              : (tabId, point) => handleDetachRightSidebarTab(tabId, undefined, point)
          }
        />
        <GhostMediaLightboxHost sessionId={taskRightSidebarSessionId ?? undefined} />
        {!isMac && (
          <div
            className="absolute right-0 top-0 z-float flex h-[46px] items-center pr-2"
            data-plugin-ui-element="windowControls"
            style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
          >
            <WindowControls />
          </div>
        )}

      </div>
      <FloatingUpdateBanner
        enabled={isSettingsRoute || isSidebarCollapsed || isRailMode}
        ownsPrerequisiteDialogs={isSettingsRoute}
        onOpenVersionNotice={openVersionNotice}
      />
      {!isSecondaryWindow() && <RendererOomRecoveryNotice />}
      <VoiceCallFloatingSlot />
      {releaseNotes && (
        <Suspense fallback={null}>
          <UpdateNoticeDialog
            open={noticeOpen && !legalTermsGateBlocking}
            mode={noticeMode}
            releaseNotes={releaseNotes}
            allVersions={noticeAllVersions}
            loadVersion={noticeLoadVersion}
            onDismiss={dismissNotice}
          />
        </Suspense>
      )}
      {!isSecondaryWindow() && (
        <Suspense fallback={null}>
          <StartupRecoveryDialogs suspended={Boolean(releaseNotes && noticeOpen) || legalTermsGateBlocking} />
        </Suspense>
      )}
      <FeishuConflictDialogHost />
      <ProviderShareGlobalHost manualOnly={isSecondaryWindow()} />
      <RelayShareGlobalHost manualOnly={isSecondaryWindow()} />
      {!isSecondaryWindow() && <ChatInviteHost />}
      {isSecondaryWindow() ? <RemoteVoiceCallSurface /> : <GlobalVoiceCallHost />}
      {sharedTaskInvitation && !legalTermsGateBlocking && (
        <Suspense fallback={null}>
          <JoinSharedTaskDialog
            key={sharedTaskInvitation.id}
            open
            initialInvitation={sharedTaskInvitation.link}
            onOpenChange={(open) => { if (!open) setSharedTaskInvitation(null); }}
          />
        </Suspense>
      )}
      <GlobalDropImportListener onOpenShareImport={openShareImport} />
      {shareImportRequest && !legalTermsGateBlocking && (
        <Suspense fallback={null}>
          <SessionShareImportWizard
            key={shareImportRequest.id}
            open
            initialFilePath={shareImportRequest.filePath}
            onOpenChange={handleShareImportOpenChange}
          />
        </Suspense>
      )}
      <BrowserWebviewPool />
      <DeviceStatusModalHost onOpenReleaseNotes={openVersionNotice} />
      <DeviceUpdateQueueHost />
      <NewDeviceArrivalNotice sidebarVisible={!isSettingsRoute && !isSidebarCollapsed && !isRailMode} />
      <DeviceIdentityConflictNotice />
      <LegalTermsUpdateGate />
      {commandPaletteState.open && !legalTermsGateBlocking && (
        <Suspense fallback={null}>
          <CommandPaletteDialog
            open
            mode={commandPaletteState.mode}
            activeSessionId={taskRightSidebarSessionId}
            onClose={() => setCommandPaletteState((prev) => ({ ...prev, open: false }))}
          />
        </Suspense>
      )}
      {shortcutCheatSheetOpen && !legalTermsGateBlocking && (
        <Suspense fallback={null}>
          <ShortcutCheatSheetDialog
            open
            onClose={() => setShortcutCheatSheetOpen(false)}
          />
        </Suspense>
      )}
      {taskInboxIntro}
    </FeatureSidebarSlotProvider>
  );
}
