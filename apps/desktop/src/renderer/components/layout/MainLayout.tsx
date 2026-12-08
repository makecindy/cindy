import { useRightSidebarMaximizeEscape } from './useRightSidebarMaximizeEscape';
import { useRememberedPluginMaximize } from './useRememberedPluginMaximize';
import { toast } from '@/lib/toast';
import { openSettingsNavigation } from '@/lib/settingsNavigation';
import { FirstRunGuide } from '@/features/first-run-guide/FirstRunGuide';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { PerformanceTrace, openPerformanceTrace } from '@/components/performance-trace/PerformanceTrace';
import { readInstalledGhostsSnapshot } from '@/cindy-brain/useInstalledGhosts';
import { usePluginUiWindowCandidates, PluginUiSlotControls } from '@/cindy-brain/PluginUiContributions';
import { installedGhostStoragePart, resolvePluginInstanceQuery } from '../../../shared/pluginIdentity';
import { pluginEngineSettingsPath } from '../../../shared/pluginEngines';
import { drainPendingDeepLinks } from '@/lib/pendingDeepLinks';
import { ChatInviteHost, reportMalformedChatInvite, requestChatInvite, requestPublicGroup } from '@/features/bots/ChatInviteHost';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useStableCallback } from '@/hooks/useStableCallback';
import { buildSharedTaskInvitationLink, isSharedTaskPeer } from '@cindy/device-link';
import { JoinSharedTaskDialog } from '@/features/device-link/JoinSharedTaskDialog';
import { matchPath, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { setPendingGiftCardCode } from '@/features/billing/giftCardIntent';
import { useRememberMainEntry } from './MainEntryRedirect';
import { useTranslation } from 'react-i18next';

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
import { BuiltinPanelBridgeProvider } from '@/panels/BuiltinPanelBridge';
import { WindowControls } from '@/components/title-bar/WindowControls';
import { UpdateNoticeDialog } from '@/components/UpdateNoticeDialog';
import { FeishuConflictDialogHost } from '@/components/feishuBot/FeishuConflictDialogHost';
import { LegalTermsUpdateGate } from '@/components/auth/LegalTermsUpdateGate';
import { useLegalTermsGateBlocking } from '@/components/auth/legalTermsGateState';
import { StartupRecoveryDialogs } from '@/components/log-support/StartupRecoveryDialogs';
import { GlobalDropImportListener } from '@/components/layout/GlobalDropImportListener';
import { SessionShareImportWizard } from '@/components/settings/SessionShareImportWizard';
import {
  DeviceConnectionIndicator,
  NewDeviceArrivalNotice,
} from '@/features/remote-device/DeviceConnectionIndicator';
import { DeviceStatusModal } from '@/features/remote-device/DeviceStatusModal';
import { openDeviceStatusModal } from '@/features/remote-device/deviceStatusModalStore';
import { DeviceIdentityConflictNotice } from '@/features/device-link/DeviceIdentityConflict';
import { TaskRemoteDesktopButton } from '@/features/remote-desktop/TaskRemoteDesktopButton';
import {
  TASK_LIVE_SCREEN_LIMIT,
  TaskLiveScreenButtons,
  useAutoOpenTaskLiveScreens,
} from '@/features/remote-desktop/TaskLiveScreenButtons';
import { useTaskLiveScreens } from '@/features/remote-desktop/useTaskLiveScreens';
import { installLiveScreenRelay } from '@/features/remote-desktop/liveScreenRelay';
import { CredentialStoreBanner } from '@/components/layout/CredentialStoreBanner';
import { useDeviceLinkRemoteProjects } from '@/features/device-link/useDeviceLinkRemoteProjects';
import { useAgentIslandRemoteSessionsSync } from '@/features/device-link/agentIslandRemoteSessions';
import { pluginScheduleNavigationState } from '@/features/scheduler/lib/pluginScheduleCreateIntent';
import { ScheduleSessionIndexOwner } from '@/features/scheduler/components/ScheduleSessionIndexOwner';
import { usePendingAlertAttention } from '@/hooks/usePendingAlertAttention';
import { FeatureSidebarSlotProvider } from '@/features/feature-context';
import { useAppShortcut } from '@/hooks/useAppShortcut';
import {
  dispatchDesktopShortcutCommand,
  dispatchForwardedAppShortcut,
  subscribeDesktopShortcutCommand,
} from '@/lib/desktopShortcutCommands';
import { dispatchInputDeviceAction } from '@/lib/inputDeviceActions';
import {
  CommandPaletteDialog,
  type CommandPaletteMode,
} from '@/components/shortcuts/CommandPaletteDialog';
import { ShortcutCheatSheetDialog } from '@/components/shortcuts/ShortcutCheatSheetDialog';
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
} from '@/features/right-sidebar/store';
import { browserWebviewPool } from '@/features/right-sidebar/lib/browserWebviewPool';
import {
  findGlobalTab,
  rememberPluginWindowPlacement,
  setActiveGlobalTabId,
  type PluginViewTabState,
} from '@/features/right-sidebar/globalTabs';
import { TabGroupHostProvider, type TabGroupHostValue } from '@/features/right-sidebar/tabGroupHost';
import { useTabGroupPanes } from '@/features/right-sidebar/tabGroupPanes';
import { TabDragController } from '@/features/right-sidebar/TabDragController';
import {
  markAllPtyDetached,
  markPtyDetached,
} from '@/features/right-sidebar/plugins/terminal/lib/xtermEntries';
import {
  bootstrapRsbWindowState,
  getRsbWindowUiState,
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
import { openUrlInSidebarBrowser } from '@/features/right-sidebar/lib/openInSidebarBrowser';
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
import { patchDraft } from '@/state/newMakerDraft';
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
import { useCompanionCloud } from '@/features/bots/companionCloudStore';
import { companionWallpaperKeyFromLocation } from '@/features/bots/companionWallpaperKey';
import { useSetRouteCompanionWallpaper } from '@/hooks/useWallpaperSettings';
import { botRouteForOwnedSession, createSessionEntryNavigator, findBotProfileForSession, remoteBotRouteForSession, resolveBotRouteForSessionEntry } from '@/features/bots/botSessionOwners';
import { createPassiveRevealMarker } from '@/layout/passiveRevealMarker';
import { createUserRevealMarker } from '@/layout/userRevealMarker';
import { rightSidebarExpansionReady, rightSidebarRetractOnUnready } from '@/layout/rightSidebarReadiness';
import { isTaskSessionHandoffRoute, isTaskSessionRoute, isTasklessPageRoute, keepsRevealMarkerOnEmptySession, passiveRevealOnBackgroundOpen, rewritesRevealSource } from '@/layout/sidebarPresentation';
import { readRemoteBots } from '@/features/bots/useRemoteBots';
import { useSessionEntryLocationCommits } from '@/features/bots/useSessionEntryLocationCommits';
import { islandEntryRouteState, requestIslandEntryAlertDisposal } from '@/features/bots/islandEntryAlert';
import { requestProviderShareJoin } from '@/features/provider-share/joinIntent';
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

const SIDEBAR_RAIL_KEY = 'sidebar-rail';

const RSB_TERRITORY_SELECTOR = '[data-panel-drag-root="right-tabs"], [data-rsb-territory]';

function readCollapsedFor(sessionId: string | null): boolean {
  if (!sessionId) return true;
  return readPanelCollapsed('right-tabs', { sessionId }, true);
}

function writeCollapsedFor(sessionId: string | null, collapsed: boolean): void {
  if (!sessionId) return;
  writePanelCollapsed('right-tabs', { sessionId }, collapsed);
}

interface RightSidebarSessionDeclarationOptions {
  initialCollapsed?: boolean;
  writeInitialCollapsedRecord?: boolean;
  subagentsAvailable?: boolean;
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
      style={{ width: animatedWidth }}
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

export function MainLayout() {
  useRememberMainEntry();
  useActiveCompanionWallpaper();
  const isWaitingForSpareAssignment = useIsSecondaryWindowWaitingForAssignment();
  const splitGroup = useSplitGroup();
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
  // 只有用户亲手开/关右栏才改主窗口矩形；切任务按各会话记忆恢复开合时保持窗口不动
  // (见 layout/sidebarPresentation.ts)。每次写折叠态时同步标记来源。
  const [rightTabsUserToggle, setRightTabsUserToggle] = useState(false);
  // 当前会话的记忆开合是否已读入：未读入前不观察开合变化，否则启动恢复开栏会被
  // 当成切任务恢复，窗口停在独立宽度里。
  const [rightTabsRestored, setRightTabsRestored] = useState(false);
  // 这次展开是视图自己强制的（首帧展示 Orca workers 等程序动作，不是启动恢复也不是
  // 用户开栏）：面板照常展开，但不占用窗口宽度。
  const [rightTabsPassiveReveal, setRightTabsPassiveReveal] = useState(false);
  // 「侧边栏在新窗口中显示」偏好 + 子窗口开闭(main 权威,广播镜像)。
  // 副窗(会话多开窗)不参与 detach:内嵌行为保持不变,只有主窗联动子窗口
  // (main 侧 SET_CONTEXT 也只信主窗 sender,双保险)。
  const rsbWindow = useRightSidebarWindowState();
  const rsbDetached = !isSecondaryWindow() && rsbWindow.loaded && rsbWindow.detached;
  const [rightSidebarAvailable, setRightSidebarAvailable] = useState(false);
  const [rightSidebarSessionId, setRightSidebarSessionId] = useState<string | null>(null);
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
  // 面板此刻是否真的挂在屏幕上。路由离开（/plugins 等接管）后折叠位仍是上次的值，
  // 只看它会把「程序把面板放出来」误判成幂等的重复 open。
  const isRightSidebarPaneShownRef = useRef(false);
  const rsbDetachedRef = useRef(rsbDetached);
  rsbDetachedRef.current = rsbDetached;
  // 跨任务的用户开栏手势：导航到目标任务后，那一次记忆恢复仍算用户触发。
  const userReveal = useMemo(() => createUserRevealMarker(), []);
  // 跨任务的程序开栏：自动化在后台任务上把右栏放出来，第一次落地到那个任务时按被动
  // 展示处理，不把窗口拉宽（原因同 userReveal，只是方向相反）。
  const programReveal = useMemo(() => createPassiveRevealMarker(), []);
  // 「在新窗口打开」交接过来、等首次落地再展开的任务：同样是程序动作，不拉宽窗口。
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
        // 另一个窗口交接过来的展开是程序动作：展开面板，但不把主窗口拉宽。
        setRightTabsUserToggle(userReveal.consume(sessionId));
        setRightTabsPassiveReveal(true);
        setIsRightSidebarCollapsed(false);
        writeCollapsedFor(sessionId, false);
        setRightTabsRestored(true);
      } else {
        const nextCollapsed = hasInitialCollapsed
          ? opts.initialCollapsed === true
          : readCollapsedFor(sessionId);
        // 来源必须和可见性在同一次更新里提交：LayoutRoot 的子级 layout effect 先跑，
        // 等父级 effect 再改来源时它已经按上一个任务的来源动过窗口了。consume 只认落地
        // 到目标任务，同任务的普通重声明（如 subagentsAvailable 解析完）不会吃掉手势。
        setRightTabsUserToggle(userReveal.consume(sessionId));
        // 标记永远消费掉：这次落地拿它定来源，之后就按普通的记忆恢复走。
        const programOpened = programReveal.consume(sessionId);
        setRightTabsPassiveReveal(
          nextCollapsed === false && (programOpened || hasInitialCollapsed),
        );
        setIsRightSidebarCollapsed(nextCollapsed);
        setRightTabsRestored(true);
        if (hasInitialCollapsed && opts.writeInitialCollapsedRecord === true) {
          writeCollapsedFor(sessionId, nextCollapsed);
        }
      }
      // 「在新窗口打开」首次落地 canonical session 时一次性认领该任务的右侧栏：
      // 通知老窗口关闭同任务的右侧栏并回收非持久化 tab 快照 / detached 展开态。
      if (isSecondaryWindow() && consumePendingSecondaryWindowRightSidebarClaim()) {
        const claim = window.electronAPI?.maker?.claimSecondaryWindowRightSidebar;
        if (claim) {
          void claim(sessionId)
            .then((result) => {
              applySecondaryWindowRightSidebarHandoff(sessionId, result, {
                currentSessionId: rightSidebarSessionIdRef.current,
                importTabSnapshot,
                revealCurrentSessionSidebar: (targetSessionId) => {
                  // 旧窗口交接过来的展开同样是程序动作：展开面板，但不把主窗口拉宽。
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
      detachedHostSessionIdRef.current = nextDetachedHostAfterFocus(
        detachedHostSessionIdRef.current,
        sessionId,
      );
      latestRightSidebarDeclarationRef.current = sessionId ? { sessionId, opts } : null;
      setRightSidebarSessionId(sessionId);
      setRightSidebarSubagentsAvailable(sessionId ? opts.subagentsAvailable : undefined);
      if (!sessionId || !rsbWindow.loaded || rsbDetached) return;
      applyDeclaredRightSidebarState(sessionId, opts);
    },
  );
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
  const remoteTaskEntriesWidth = remoteDesktopDeviceId
    ? (1 + Math.min(taskLiveScreenEntries.length, TASK_LIVE_SCREEN_LIMIT)) * 32
    : 0;
  const rowRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const sidebarBlockRef = useRef<HTMLDivElement>(null);
  const { width: rightSidebarWidth, resizeEdge: rightResizeEdge } = useRightSidebarResize();
  const rightSidebarSide: 'left' | 'right' = rightResizeEdge === 'left' ? 'right' : 'left';

  const isMac = window.electronAPI?.platform === 'darwin';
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
        ? Promise.resolve(standardSessionRoute(sessionId))
        : deviceId
        ? Promise.resolve(remoteBotRouteForSession(readRemoteBots().filter(bot => bot.deviceId === deviceId), sessionId)?.route
          ?? `/cc-agent/${encodeURIComponent(sessionId)}`)
        : resolveSessionRoute(sessionId, remoteSession);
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
    readKnownBotRoute: (sessionId) => botRouteForOwnedSession(getBotProfiles(), sessionId)
      ?? remoteBotRouteForSession(readRemoteBots(), sessionId),
    resolveBotRoute: (sessionId) => resolveBotRouteForSessionEntry(sessionId, {
      readProfiles: getBotProfiles,
      loadProfiles: ensureBotProfilesLoaded,
    }),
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
        | { type: 'plugin'; pluginId: string }
        | { type: 'local-plugin-share'; snapshotId: string }
        | { type: 'installed-plugin'; ghostId?: string }
        | { type: 'gift-card'; code: string }
        | { type: 'settings-navigation'; target: import('@cindy/maker-shared/settings-navigation').SettingsNavigationTarget }
        | { type: 'plugin-engine-settings'; engineKey: string }
        | { type: 'device-management' }
        | { type: 'settings'; tab: 'voice-input' | 'providers' | 'billing' | 'remote-control' | 'builtin-tools' | 'im-bot' | 'model-groups'; focusDeviceId?: string; connect?: string; intent?: 'topup'; imGroup?: 'cindy' | 'personal' },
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
        patchDraft({ workingDir: payload.workingDir, extraDirs: [], writableDirs: [] });
        navigate('/cc-agent/new');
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
        void openSettingsNavigation(payload.target, navigate).catch(() => toast.error(t('settings.navigation.unavailable')));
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
        const device = payload.tab === 'remote-control' && payload.focusDeviceId
          ? '&section=devices&device=' + encodeURIComponent(payload.focusDeviceId)
          : '';
        navigate(`/settings?tab=${payload.tab}${connect}${intent}${imGroup}${device}`);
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
      if (payload.type !== 'provider-import' && payload.type !== 'shared-task-join' && payload.type !== 'provider-share-join' && payload.type !== 'plugin' && payload.type !== 'local-plugin-share') {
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

  const handleOpenRightSidebar = useStableCallback(() => {
    if (!rsbWindow.loaded) return;
    if (rsbDetached) {
      writeCollapsedFor(rightSidebarSessionId, false);
      void window.electronAPI.rightSidebarWindow
        .open()
        .catch((err) => log.warn('show detached right sidebar failed', err));
      return;
    }
    if (!isRightSidebarCollapsed) return;
    rightSidebarRef.current?.requestAnimateNextChange();
    writeCollapsedFor(rightSidebarSessionId, false);
    setRightTabsUserToggle(true);
    setRightTabsPassiveReveal(false);
    setIsRightSidebarCollapsed(false);
  });

  const handleCloseRightSidebar = useStableCallback(() => {
    if (rsbDetached || isRightSidebarCollapsed) return;
    onUserCollapseRightSidebar();
    rightSidebarRef.current?.requestAnimateNextChange();
    writeCollapsedFor(rightSidebarSessionId, true);
    setRightTabsUserToggle(true);
    setRightTabsPassiveReveal(false);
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
    // 关掉最后一个页签只是间接收起(也可能由新任务的空页签桶触发),不改窗口矩形。
    setRightTabsUserToggle(false);
    setIsRightSidebarCollapsed(true);
    // 无任务语境的全局页签桶(如 /plugins)没有存档可写,收起本身照常走:同一帧里
    // 全局具名页变成不可用会让面板失去就绪,不先收起就会把窗口按「离开就绪区间」收窄。
    const sessionId = rightSidebarSessionIdRef.current;
    if (sessionId != null) writeCollapsedFor(sessionId, true);
  });

  useEffect(() => {
    if (isSecondaryWindow()) return;
    return window.electronAPI.rightSidebarWindow.onTabHandoff((handoff) => {
      for (const snapshot of handoff.snapshots) importTabSnapshot(snapshot);
    });
  }, []);

  useLayoutEffect(() => {
    if (!rightSidebarSessionId) {
      // 离开聊天视图（设置页接管等）时那次导航已经没有落点：标记必须在这里作废，
      // 否则它会被以后某次普通切到目标任务当成用户开栏，把窗口拉宽。
      // 但切任务的任务路由加载空档里上一个任务已卸载、下一个还没 declare，这里会短暂
      // 为 null；URL 已经落在任务路由上时手势仍有落点，不能作废。
      if (!keepsRevealMarkerOnEmptySession(location.pathname, location.search)) userReveal.cancel();
      return;
    }
    // 这个 effect 只在落地任务真的变了时跑（同任务重声明不改值）。还等着别的任务说明
    // 这次手势被顶掉了，作废掉，别留给以后。
    const revealTarget = userReveal.target();
    if (revealTarget && revealTarget !== rightSidebarSessionId) userReveal.cancel();
    if (!rsbWindow.loaded || rsbDetached) return;
    // 来源已经在 declare 里随可见性一起提交，这里只恢复该任务记住的开合。
    const declared =
      latestRightSidebarDeclarationRef.current?.sessionId === rightSidebarSessionId
        ? latestRightSidebarDeclarationRef.current.opts
        : {};
    applyDeclaredRightSidebarState(rightSidebarSessionId, declared);
    setRightTabsRestored(true);
  }, [applyDeclaredRightSidebarState, location.pathname, rightSidebarSessionId, rsbDetached, rsbWindow.loaded, userReveal]);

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
        writeCollapsedFor(targetSessionId, targetCollapsed);
        if (visibility === 'open') {
          detachedHostSessionIdRef.current = detachedHostAfterOpen({
            currentSessionId,
            targetSessionId,
            previousHostSessionId: detachedHostSessionIdRef.current,
          });
          void window.electronAPI.rightSidebarWindow
            .open({
              userInitiated: opts.userInitiated !== false,
              sessionId: targetSessionId,
            })
            .catch(() => undefined);
        } else if (targetSessionId === currentSessionId) {
          void window.electronAPI.rightSidebarWindow.close().catch(() => undefined);
        }
        return;
      }
      if (targetSessionId === currentSessionId) {
        // 前台路径:走 UI + 持久化；全局具名页没有任务时只更新本窗口折叠态。
        const userInitiated = opts.userInitiated !== false;
        // 程序动作（插件 / agent / MCP App）在面板已经开着时再来一次幂等 open，不改写
        // 来源：这一帧面板本来就没占窗口宽度这件事不属于它，改掉会让下一次设置页往返
        // 把开着的面板当成程序强制展示、不再拉宽窗口。
        if (rewritesRevealSource({
          visibility,
          userInitiated,
          // 面板没在场（路由退出后还没重新挂上、或正被强制折叠）时，这次 open 就是在把
          // 它放出来：不是幂等请求，来源必须跟着这次请求走，否则全局面板就绪后会被当成
          // 用户开栏把窗口拉宽。
          collapsed: isRightSidebarCollapsedRef.current || !isRightSidebarPaneShownRef.current,
        })) {
          setRightTabsUserToggle(userInitiated);
          // 程序动作(插件 / agent / MCP App)把面板放出来时不占窗口宽度。这一帧可能正好
          // 是全局具名页第一次可用:面板第一次就绪且已展开,得按被动展示处理,否则会在
          // 没有任务语境的页面上把窗口拉宽。
          if (visibility === 'open') setRightTabsPassiveReveal(!userInitiated);
        }
        // 无论 prev 是否已等于 targetCollapsed，都落盘当前会话的展开/折叠偏好，
        // 避免切走再切回时读不到本次打开记录而退回默认折叠。
        writeCollapsedFor(targetSessionId, targetCollapsed);
        setIsRightSidebarCollapsed((prev) => {
          if (prev === targetCollapsed) return prev;
          if (shouldAnimateSidebarVisibilityRequest(opts)) {
            rightSidebarRef.current?.requestAnimateNextChange();
          }
          return targetCollapsed;
        });
      } else if (targetSessionId) {
        // 后台路径:写入目标 session 存档。用户手势跨任务 open 才切主窗;
        // agent / 插件自动化(userInitiated:false)只落档,不抢当前输入焦点。
        // 旧档必须在写之前读：写完之后再读只会读到刚写下的「已展开」。
        const wasCollapsed = readCollapsedFor(targetSessionId);
        writeCollapsedFor(targetSessionId, targetCollapsed);
        if (visibility === 'open' && opts.userInitiated !== false) {
          // 用户手势：落地后照常占窗口宽度。
          programReveal.drop(targetSessionId);
          userReveal.mark(targetSessionId);
          navigateToSessionRef.current?.(targetSessionId);
        } else if (
          passiveRevealOnBackgroundOpen({
            visibility,
            userInitiated: opts.userInitiated !== false,
            wasCollapsed,
          })
        ) {
          // 程序动作：只在落档里把面板打开，落地时按被动展示，不占窗口宽度。已经开着的
          // 幂等请求不记：那格记忆本来就属于之前的开栏，落地时该按它自己的来源恢复
          // （用户开着的那次是占过宽度的，设置页往返要把它宽回来）。
          programReveal.mark(targetSessionId);
        } else if (visibility === 'close') {
          // 同一个任务被程序收起：这次后台开栏不再成立。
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
  // 左 / 上 / 下边页签组:按「组里有没有可见页签」注册 / 注销 pane,并保证树里有它。
  const { namedGlobalPage: globalRightViewAvailable, lastNamedGlobalPageClosed } = useTabGroupPanes({
    sessionId: rightSidebarSessionId,
    enabled: rsbWindow.loaded && !rsbDetached && !isSettingsRoute,
    onChatRoute: rightSidebarAvailable,
    remoteHostId: rightSidebarWorkdirInfo.remoteHostId,
    deviceLinkDeviceId: rightSidebarWorkdirInfo.deviceLinkDeviceId,
    subagentsAvailable: rightSidebarSubagentsAvailable,
  });
  const rightSidebarPaneAvailable = rightSidebarAvailable || globalRightViewAvailable;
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
      if (command.type !== 'open-plugin-view' && command.sessionId !== rightSidebarSessionIdRef.current) return;
      void executeSidebarCommand(command, {
        sessionId: rightSidebarSessionIdRef.current,
        deviceLinkDeviceId: rightSidebarWorkdirInfoRef.current.deviceLinkDeviceId,
      }).catch((err) => {
        applicationMenuLog.warn('execute attached sidebar command failed', err);
      });
    });
  }, []);

  const prevRsbDetachedRef = useRef(rsbDetached);
  useEffect(() => {
    const prev = prevRsbDetachedRef.current;
    prevRsbDetachedRef.current = rsbDetached;
    if (prev === rsbDetached) return;
    if (rsbDetached) {
      setIsRightSidebarMaximized(false);
      browserWebviewPool.releaseAll();
      markAllPtyDetached();
      resetCachesForHostTransition();
    } else {
      markAllPtyDetached();
      resetCachesForHostTransition();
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
    }
  }, [rsbDetached]);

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
    const api = window.electronAPI.sidebarTabWindow;
    if (!api?.open) return;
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
      const instanceId = (globalTab.state as PluginViewTabState | null)?.instanceId;
      void api
        .open({ tabId, sessionId: null, context, handoff: null, ...target })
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
    if (!tab) return;
    const topicKey = topicKeyForTab(tab, sessionId);
    void api
      .open({
        tabId,
        sessionId,
        context,
        handoff: getTabSnapshot(sessionId),
        ...(topicKey ? { topicKey } : {}),
        ...target,
      })
      .then(() => {
        if (tab.kind === 'web-browser') browserWebviewPool.release(tabId);
        if (tab.kind === 'terminal') markPtyDetached(tabId);
      })
      .catch((err) => {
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
    return api.onTabReturned(({ sessionId, tabId, snapshot, reason }) => {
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
          // 崩溃回收只是恢复面板，不是用户手势：不改窗口。
          setRightTabsUserToggle(reason === 'merge');
          setIsRightSidebarCollapsed(false);
        }
        return;
      }
      markPtyDetached(tabId);
      const refreshed = snapshot
        ? Promise.resolve(importReturnedTabState(snapshot))
        : refreshSessionFromDb(sessionId, { forceTabIds: [tabId] });
      void refreshed
        .catch((err) => {
          applicationMenuLog.warn('refresh returned sidebar tab failed', { sessionId, tabId, err });
        })
        .then(() => {
          if (rightSidebarSessionIdRef.current !== sessionId) return;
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
    void openTerminalFromShortcut({
      signal: abortController.signal,
      isCurrentSession: () => rightSidebarSessionIdRef.current === sessionId,
      routeCommand: () => routeSidebarCommand({ type: 'open-terminal', sessionId }),
      openAttachedTerminal: async () => {
        await ensureHydrated(sessionId);
        if (rightSidebarSessionIdRef.current !== sessionId) return;
        requestRightSidebarVisibility('open', { sessionId });
        await addOrFocusSingletonTab(sessionId, 'terminal');
      },
    })
      .then((result) => {
        if (result === 'exhausted') {
          applicationMenuLog.warn('open terminal via shortcut exhausted detached routing retries');
        }
      })
      .catch((err) => {
        applicationMenuLog.warn('open terminal via shortcut failed', err);
      })
      .finally(() => {
        if (openTerminalShortcutAbortRef.current === abortController) {
          openTerminalShortcutAbortRef.current = null;
        }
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

  const lastInteractionInRsbRef = useRef(false);
  useEffect(() => {
    const handler = (e: Event) => {
      const target = e.target instanceof Element ? e.target : null;
      lastInteractionInRsbRef.current = Boolean(target?.closest(RSB_TERRITORY_SELECTOR));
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
    const userInRsb =
      activeEl && activeEl !== document.body
        ? Boolean(activeEl.closest(RSB_TERRITORY_SELECTOR))
        : lastInteractionInRsbRef.current;
    if (sessionId && !rsbDetached && !isRightSidebarCollapsed && userInRsb) {
      const bucket = getBucket(sessionId);
      if (bucket.activeTabId) {
        void closeTab(sessionId, bucket.activeTabId).catch((err) => {
          applicationMenuLog.warn('close sidebar tab via shortcut failed', err);
        });
        return true;
      }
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
  const rightSidebarActiveTabRef = useRef<{ sessionId: string | null; tabId: string | null }>(null);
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
      <FirstRunGuide />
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
              forceMountFeatureContent={location.pathname === '/cc-agent/new'}
              onDragStart={handleDragStart}
              onResetWidth={resetWidth}
              onOpenUpdateNotice={openNotice}
              onOpenVersionNotice={openVersionNotice}
              onOpenStorage={() => navigate('/settings?tab=storage')}
              peekState={sidebarPeek.isPeekVisible ? sidebarPeek.peekState : null}
              peekDrawerProps={sidebarPeek.drawerProps}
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
                  'relative flex flex-1 flex-col overflow-hidden bg-content-area',
                  isSettingsRoute ? 'min-w-0' : 'min-w-[var(--layout-chat-min,min(400px,100%))]',
                  isRightSidebarMaximized && 'hidden',
                )}
                style={{
                  ['--content-top-left-actions-inset' as string]:
                    !isMac && rightSidebarSide === 'left'
                      ? `${(showWindowsRightSidebarTrigger ? 32 : 0) + remoteTaskEntriesWidth}px`
                      : '0px',
                  ['--content-top-right-actions-inset' as string]:
                    !isMac && rightSidebarSide === 'right'
                      ? `${(showWindowsRightSidebarTrigger ? 32 : 0) + remoteTaskEntriesWidth}px`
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
                    (isMac && remoteDesktopDeviceId) ||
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
                  {!isSecondaryWindow() && <div ref={setPerformanceTraceStatusHost} className="shrink-0" />}
                  {!isMac && (showWindowsRightSidebarTrigger || remoteDesktopDeviceId) && (
                    <div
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
                  <RightSidebarHostProvider value={rightSidebarHostBridge}>
                    <FadeSwitcher key={contentFeatureKey}>
                      <Outlet context={outletContext} />
                    </FadeSwitcher>
                  </RightSidebarHostProvider>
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
              // 关掉最后一个页签这类自动收起不还宽度；路由接管、分离到独立窗口、离开
              // 聊天视图才把宽度还给窗口（docs/dev-rules/desktop-development.md）。
              // 关掉最后一个全局具名页只是间接收起（面板要等 RightSidebarShell 的被动副作用
              // 才收），那次渲染的就绪先消失不能按「离开就绪区间」处理，否则用户亲手拉宽的
              // 窗口会被收回去（docs/dev-rules/desktop-development.md）。
              rightTabsRetractOnUnready={rightSidebarRetractOnUnready({
                settingsRoute: isSettingsRoute,
                detached: rsbDetached,
                collapsed: isRightSidebarCollapsed,
                lastNamedGlobalPageClosed,
                // 网关路由（orca / 伙伴历史）下一帧就是任务，别在中间帧把窗口收窄；
                // 群聊要看 query，私聊形态不声明右栏宿主，按普通页面收窄。
                taskSessionRoute: isTaskSessionRoute(location.pathname, location.search)
                  || isTaskSessionHandoffRoute(location.pathname, location.search),
              })}
              rightTabsTasklessRoute={isTasklessPageRoute(location.pathname, location.search)}
              rightTabsCollapsed={
                !rightSidebarMounted || isRightSidebarCollapsed || rightSidebarForceCollapsed
              }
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
      <VoiceCallFloatingSlot />
      {releaseNotes && (
        <UpdateNoticeDialog
          open={noticeOpen && !legalTermsGateBlocking}
          mode={noticeMode}
          releaseNotes={releaseNotes}
          allVersions={noticeAllVersions}
          loadVersion={noticeLoadVersion}
          onDismiss={dismissNotice}
        />
      )}
      {!isSecondaryWindow() && (
        <StartupRecoveryDialogs suspended={Boolean(releaseNotes && noticeOpen) || legalTermsGateBlocking} />
      )}
      <FeishuConflictDialogHost />
      <ProviderShareGlobalHost manualOnly={isSecondaryWindow()} />
      <RelayShareGlobalHost manualOnly={isSecondaryWindow()} />
      {!isSecondaryWindow() && <ChatInviteHost />}
      {isSecondaryWindow() ? <RemoteVoiceCallSurface /> : <GlobalVoiceCallHost />}
      {sharedTaskInvitation && !legalTermsGateBlocking && <JoinSharedTaskDialog key={sharedTaskInvitation.id} open initialInvitation={sharedTaskInvitation.link}
        onOpenChange={(open) => { if (!open) setSharedTaskInvitation(null); }} />}
      <GlobalDropImportListener onOpenShareImport={openShareImport} />
      {shareImportRequest && !legalTermsGateBlocking && (
        <SessionShareImportWizard
          key={shareImportRequest.id}
          open
          initialFilePath={shareImportRequest.filePath}
          onOpenChange={handleShareImportOpenChange}
        />
      )}
      <BrowserWebviewPool />
      <DeviceStatusModal />
      <NewDeviceArrivalNotice sidebarVisible={!isSettingsRoute && !isSidebarCollapsed && !isRailMode} />
      <DeviceIdentityConflictNotice />
      <LegalTermsUpdateGate />
      <CommandPaletteDialog
        open={commandPaletteState.open && !legalTermsGateBlocking}
        mode={commandPaletteState.mode}
        activeSessionId={taskRightSidebarSessionId}
        onClose={() => setCommandPaletteState((prev) => ({ ...prev, open: false }))}
      />
      <ShortcutCheatSheetDialog
        open={shortcutCheatSheetOpen && !legalTermsGateBlocking}
        onClose={() => setShortcutCheatSheetOpen(false)}
      />
      {taskInboxIntro}
    </FeatureSidebarSlotProvider>
  );
}
