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
// chat-data-localization F1 V0.4 / M-FE6
import { useCorruptionRestoredToast } from '@/hooks/useCorruptionRestoredToast';
// #37 schema-drift release-side toast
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

/**
 * RSB 交互领地:aside 本体(data-panel-drag-root="right-tabs")+ portal 到 body 的
 * RSB 浮层(data-rsb-territory,如 TabStrip「+」菜单)。浮层 DOM 挂在 body 尾,
 * 但交互语义仍属右栏 —— ⌘W 归属的两层判定(activeElement / 最近 pointer 交互)
 * 都用本 selector。浮层不能复用 data-panel-drag-root:PanelDragController 会把
 * 该标记内的长按识别成拖面板手势。
 */
const RSB_TERRITORY_SELECTOR = '[data-panel-drag-root="right-tabs"], [data-rsb-territory]';

/**
 * 右栏折叠态:per-session 记忆(切 A → B 不串扰,新 session 默认 collapsed=true
 * 不主动占地)。B2a 起读写统一走 collapsePrefs(按注册表 collapseMemory 声明分发),
 * 存储位置与键不变,这两个包装只固化 right-tabs 的默认值与空 sessionId 短路。
 */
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
  // 「在新窗口打开」的副窗口默认折叠侧栏 —— 多开盯多个会话时,每个窗口都铺一条
  // 会话列表很占地方。只在初始化时判断、不写回存档,故不影响主窗偏好。
  if (isSecondaryWindow()) return true;
  // B2a:左栏折叠(global 作用域)持久化真身在布局树;旧 localStorage 键首启一次性
  // 迁入(迁移值同步用于首帧,无跳变)。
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
  // 初始时 rightSidebarSessionId 还是 null(尚未进入聊天会话),默认 collapsed=true。
  // 真正的"按 session 读"在 useEffect 监听 rightSidebarSessionId 变化时执行。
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

/**
 * SidebarPinSpacer —— peek 抽屉固定展开(pinning)期的流内占位。
 * 抽屉在 pinning 期保持 fixed 冻结不动,本组件在流内跑 0→width 的宽度动画
 * (与 ChromeActions 的 left 平移同时长同缓动)把主区平滑推开;pinning 结束
 * 后卸载,aside 同帧摘掉 fixed 落回流内。双 rAF 确保 0 宽先提交一帧再翻到
 * 目标宽,transition 可靠触发。
 */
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

/** 仅主窗挂载：灵动岛与桌面通知只认主窗上报的远程任务及侧栏可见性，副窗不白跑全量会话查询。 */
function PrimaryWindowAgentIslandRemoteSync() {
  useAgentIslandRemoteSessionsSync();
  return null;
}

/** 仅主窗挂载：数据库恢复与语音快捷键恢复失败等进程级一次性提示，避免隐藏预热副窗抢先消费。 */
function PrimaryWindowStartupToasts() {
  // chat-data-localization V0.4 / M-FE6：corruption 恢复后一次性 toast
  useCorruptionRestoredToast();
  // #37：release 端未知 schema drift 一次性 toast(提示用户升级或联系支持)
  useSchemaDriftWarningToast();
  // 语音快捷键在设置页之外自动恢复失败 —— 那时设置页的 toast 不在,只能由常挂载的这里提示。
  useVoiceInputShortcutRecoveryToast();
  return null;
}

/** 仅主窗挂载：把当前活跃会话上下文与伙伴归属同步给 main 的 detached 右侧栏子窗口。 */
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

/** 未处理报错红点同步：副窗首次展示左侧栏时才启动，避免首帧全表扫描。 */
function PendingAlertAttentionSync() {
  usePendingAlertAttention();
  return null;
}

/**
 * device-link 跨设备远程控制：主窗常驻；副窗按需首次启用（远程任务 / 新建页 / 展开或 peek 左侧栏）
 * 后持续驻留，不随左侧栏再次折叠而卸载，避免触发远端 sessions unsubscribe。
 */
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
  // rail 模式（64px 竖排文字列）——只能通过**拖动边框拉到最窄**进入/退出
  //（redesign 决策：左上角 toggle / ⌘B 维持原版"完全隐藏"语义，两者独立）。
  const [isRailMode, setIsRailMode] = useState(getInitialRailMode);
  const handleRailModeChange = useStableCallback((on: boolean) => {
    setIsRailMode(on);
    try {
      localStorage.setItem(SIDEBAR_RAIL_KEY, String(on));
    } catch {
      // storage not available — silently ignore
    }
  });
  // 仅卡片版(瀑布流多列)给侧栏拖拽挂「2 列最佳最小宽」磁吸停靠点;list(单列满宽)
  // 与 text 不分栏,无需吸附。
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
  // 右侧边栏(第三块布局,与左栏对称)：折叠态 + 宽度各自持久化。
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
  // 右栏是否「在场」：由当前路由视图自己声明（白名单/声明式，取代旧的「所有非设置页
  // 默认有、逐界面特判关闭」黑名单）。只有全屏聊天视图（CCAgentSessionView 的路由主
  // 实例）会经 Outlet context 的 setRightSidebarAvailable 置 true，卸载时置 false。
  // 据此决定是否渲染右栏面板：离开聊天视图 → 面板卸载，不会卡在展开态且无入口关闭。
  const [rightSidebarAvailable, setRightSidebarAvailable] = useState(false);
  // 当前 cc-agent session id —— 由 CCAgentSessionView 的路由主实例(ownsRoute=true)经 outlet context
  // 推上来,Shell 据此从 module-level store 拉对应桶的 tab 列表持久化数据。null = 不在聊天会话内。
  const [rightSidebarSessionId, setRightSidebarSessionId] = useState<string | null>(null);
  const [rightSidebarSubagentsAvailable, setRightSidebarSubagentsAvailable] = useState<
    boolean | undefined
  >(undefined);
  const rightSidebarSessionIdRef = useRef(rightSidebarSessionId);
  rightSidebarSessionIdRef.current = rightSidebarSessionId;
  // 群聊复用 RightSidebar 的虚拟桶（bot-group:<id>），不是真实任务 UUID；任务专用入口只读 taskRightSidebarSessionId。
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
  // 当前 cc-agent session 的 workingDir + remote 归属 —— 同 sessionId 由 CCAgentSessionView
  // 主实例推上来,给 RightSidebar plugin(file-browser)做 useFileTree / useFileContent 入参。
  // workdir 空串 = 尚未解析(刚切入会话),plugin 据此渲染"未关联 workdir"占位而不是炸。
  // remoteHostId 非空 = SSH remote 会话:workdir 是远端绝对路径,文件操作由 main 路由到
  // 远端 file-service(plugin 关闭 watch / 系统打开等本地-only 能力)。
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
      // 同值 bailout(返回 prev 引用):恢复"字符串 state 同值不重渲染"的旧语义。
      // Outlet context 对象每次渲染都是新身份,OrcaWorkflowRoute 等消费方的
      // effect 以 outletContext 为 dep——如果同值 declare 也换新对象,会形成
      // declare → 重渲染 → 新 context → effect 重跑 → declare 的死循环
      // (真机实测 Maximum update depth exceeded)。
      setRightSidebarWorkdirInfo((prev) =>
        prev.workdir === workdir &&
        prev.remoteHostId === remoteHostId &&
        prev.deviceLinkDeviceId === deviceLinkDeviceId
          ? prev
          : { workdir, remoteHostId, deviceLinkDeviceId },
      ),
  );
  // 当前任务所在的同账号另一台电脑:右栏开关旁给远程桌面入口(mac 顶栏右端 / Windows
  // 内容区右上 chip 栈)。共享任务的对方电脑不是自己的电脑,不能远程。
  const remoteDesktopDeviceId =
    rightSidebarWorkdirInfo.deviceLinkDeviceId &&
    !isSharedTaskPeer(rightSidebarWorkdirInfo.deviceLinkDeviceId)
      ? rightSidebarWorkdirInfo.deviceLinkDeviceId
      : null;
  // 那台电脑的插件为当前任务开着的设备（例如模拟器）：画面和操作都在该插件自己的任务页里，
  // 所以本机装着同一个插件时，设备出现就在右侧栏自动打开它的任务页（与任务在本机时同一个
  // 页面）；没装时提示去安装。远程桌面入口旁另给一个找回入口。旧版电脑或读不到时都没有。
  // 主窗口替插件页面持有到那台电脑的画面连接并转交画面；自己不画任何东西。
  useEffect(() => installLiveScreenRelay(), []);
  const taskLiveScreens = useTaskLiveScreens(remoteDesktopDeviceId, rightSidebarSessionId);
  const liveScreenEntries = useAutoOpenTaskLiveScreens(
    remoteDesktopDeviceId ? rightSidebarSessionId : null,
    taskLiveScreens,
  );
  const taskLiveScreenEntries =
    remoteDesktopDeviceId && rightSidebarSessionId ? liveScreenEntries : [];
  // Windows chip 栈按入口个数让位：远程桌面 1 个 + 设备画面若干，每个 28px + 4px 间距。
  const remoteTaskEntriesWidth = remoteDesktopDeviceId
    ? (1 + Math.min(taskLiveScreenEntries.length, TASK_LIVE_SCREEN_LIMIT)) * 32
    : 0;
  const rowRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  // B1a(去方位化):左侧占位块(pinning spacer + Sidebar)的 wrapper。
  // row/sidebar refs 仅供面板拖放命中区测量，不再驱动 live-resize React state。
  const sidebarBlockRef = useRef<HTMLDivElement>(null);
  // B1b-1:宽度全局一份、持久化在布局树里(不再 per-session),hook 不再收 sessionId。
  // 拖宽把手已统一为引擎分割线(LayoutRoot RootDivider),hook 只剩宽度兜底 +
  // 所在侧推导(rightSidebarSide 供折叠 toggle 落角)。
  // 像素宽主权在 LayoutRoot → PaneWidthContext；这里仅保留引擎缺席时的稳定
  // fallback + 面板所在侧推导，不再让 MainLayout 订阅连续窗口宽度。
  const { width: rightSidebarWidth, resizeEdge: rightResizeEdge } = useRightSidebarResize();
  // B2b:工具面板当前贴哪条边(把手在面板朝聊天区那侧,取反即面板所在侧)。
  // 经 Outlet context 下发给聊天视图 —— 折叠态的展开入口要留守面板消失的那一侧。
  const rightSidebarSide: 'left' | 'right' = rightResizeEdge === 'left' ? 'right' : 'left';

  // 左栏拖宽期间 webview 指针穿透(body.resizing-pane)由 useHorizontalResize 自己挂。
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
  // 协议更新确认挡着时,所有会自动弹出的全局弹窗(更新说明、启动恢复、飞书冲突、分享审批、
  // 中转审批、聊天邀请、共享任务、会话导入)都先不显示:Radix 模态会抢焦点并禁用页面其余部分的
  // 指针事件,却画在协议遮罩下面。各自的状态保留,用户同意后再弹出。
  const legalTermsGateBlocking = useLegalTermsGateBlocking();
  const navigate = useNavigate();
  const location = useLocation();
  const { t } = useTranslation();

  useEffect(() => {
    syncNotificationsEnabledToMain();
  }, []);

  // Task and companion focus changes share a split tree. Remounting the
  // outlet here would lose pending pane closes and in-progress chat input.
  // Bare `/bots` is only an index hand-off into a companion chat under the
  // same CCAgentFeatureLayout, so keeping it on `'cc-agent'` avoids an extra
  // FadeSwitcher unmount/remount before the target chat mounts.
  const contentFeatureKey =
    location.pathname === '/bots' || companionChatTarget(location.pathname, location.search)
      ? 'cc-agent'
      : location.pathname.split('/')[1] || 'root';
  const isSettingsRoute =
    location.pathname === '/settings'
    || location.pathname === '/cloud-settings'
    || location.pathname === '/device-settings';

  // 任务浏览栈与它的快捷键监听挂在常驻壳层:设置页会整个卸载左上按钮簇
  // (下面的 `!isSettingsRoute && <ChromeActions>`)，快捷键不能跟着一起消失——
  // hook 的语义包含「从设置等栈外页后退回最近任务」。浏览栈按数据所有者
  // (账号 + 恢复代次)隔离：切号时不能把上一个账号的任务带过来。
  const { dataOwnerId, dataOwnerRecoveryEpoch, dataOwnerGeneration, mode: authMode, user: authUser } = useAuth();
  // 礼品卡链接到达时的身份。只在确定不是个人身份（未登录 Cindy 账号，或当前是组织身份）时拦下；
  // 账号资料还没加载出来时照常放行，由计费页自己的可见性判断兜底。用 ref 读最新值，
  // 不让链接处理器随身份变化重建。
  const canRedeemGiftCardRef = useRef(true);
  canRedeemGiftCardRef.current = authMode === 'cloud' && authUser?.membershipKind !== 'org';
  const browseHistory = useSessionBrowseHistory({
    ownerKey: `${dataOwnerId ?? 'signed-out'}:${dataOwnerRecoveryEpoch}`,
  });
  const swipeIndicator = useHorizontalSwipeNavigation(browseHistory);

  // 完全隐藏态 hover 临时浮出(peek)状态机 —— hover 折叠按钮抽屉滑出预览,
  // 点击/⌘B 固定展开(pin)。rail 态(isCollapsed=false)不触发。见 useSidebarPeek。
  const sidebarPeek = useSidebarPeek({
    isCollapsed: isSidebarCollapsed,
    enabled: !isSettingsRoute,
  });
  // ChromeActions 固定在窗口左上。rail 态下它跨到内容区，必须由当前最左且可见
  // 的面板顶栏挖 no-drag 命中区：默认是 chat-main；工具面板换到左侧时则交给
  // RightSidebar 的 unified topbar。peek 抽屉会强制退出 rail，不能沿用 rail 命中区。
  const hasRailChromeActions =
    !isSettingsRoute &&
    isMac &&
    !isFullscreen &&
    isRailMode &&
    !isSidebarCollapsed &&
    !sidebarPeek.isPeekVisible;
  // peek 中固定展开(pinning)时若持久化的 rail 模式还开着:退出 rail —— 用户
  // 刚在全宽抽屉里预览并选择固定,落到 78px 窄轨会与所见不符且造成宽度跳变。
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
    // The task view confirms metadata and rendered history before acknowledging a single task.
    if (typeof visibleSessions === 'string') return;
    void window.electronAPI.agentIsland?.setVisibleSession?.(
      visibleSessions,
    );
  });

  useEffect(() => {
    syncAgentIslandVisibleSession();
  }, [location.pathname, visibleSessions, syncAgentIslandVisibleSession]);

  // 会话切换上报(订阅槽① did-session-switched 数据源):路由变化即报当前
  // 台前会话,平台无关、无 agent-island 门控(它是 mac-only + 焦点门,借用会
  // 让 Windows / 后台窗口漏报)。去重与投递资格全在 main,这里只做纯上报。
  // 伙伴会话路由由校验过归属的伙伴页面自己上报(useBotPluginFocusedSession)。
  useEffect(() => {
    if (isWaitingForSpareAssignment) return;
    if (isAgentIslandVisibleSessionOwnedByBotRoute(location.pathname)) return;
    window.electronAPI?.ghosts?.noteSessionFocused?.(
      resolveAgentIslandVisibleSessionIdFromPath(location.pathname),
    );
  }, [isWaitingForSpareAssignment, location.pathname]);

  // 一次性清理旧版无 suffix 的全局 RSB 布局 key(`right-sidebar-fraction` /
  // `rightSidebar.fileBrowser.treeWidth`)。Per-session 改造后这两个 key 已废弃,清掉
  // 避免 DevTools 看 localStorage 时迷惑。removeItem 幂等,无需 once 标记。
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

  // 辅助模型全部不可用时提示一次（任务命名、摘要、插件任务等都依赖它）。
  // 冷启动市场对账可能早于 Renderer 挂载；Main pending + 常驻 consume 保证清理不静默。
  usePluginRemovalNoticeToast();
  // device-link 跨设备远程控制:主窗常驻；副窗在待命 spare 或打开本地任务且左栏折叠时
  // 不挂载，等首次打开远程任务、进入新建页、或展开/peek 左侧栏后再按需挂载(挂载后不再卸载)。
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

  // Keep the listener after the first reveal so a hidden sidebar still sees
  // acknowledgements from other windows without polling the interrupted ledger.
  const pendingAlertsStarted = useRef(false);
  if (!isSecondaryWindow() || !isSidebarCollapsed || sidebarPeek.isPeekVisible) {
    pendingAlertsStarted.current = true;
  }

  // 系统通知点击回调：主进程把窗口拉到前台后广播 sessionId，这里跳路由。
  // 挂在 MainLayout 而不是 App 顶层——这里在 ProtectedRoute + LocalDbGate 之内，
  // 用户必然已登录、可以安全 navigate 到 /cc-agent。
  //
  // 用 ref 转当前 route 给闭包读，避免每次路由变化都重订阅 IPC；同时做 dedupe
  // 防止 HMR listener 累积或 Electron click 异常多次触发时反复 navigate。
  const currentPathRef = useRef(`${location.pathname}${location.search}`);
  currentPathRef.current = `${location.pathname}${location.search}`;
  const navigateToOrdinarySession = useStableCallback(
    (sessionId: string, messageClientId?: string, isLatest: () => boolean = () => true, deviceId?: string) => {
      // 已知镜像可提前解析 Orca 角色；明确指定电脑时，先由任务入口恢复并校验
      // 来源，避免读到本机同 ID。Worker 后续转到 Lead 时保留 device 和 searchJump。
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
          // 带消息锚点:即使已在目标路由也要 navigate——新的 location.state 才能
          // 触发 CCAgentSessionView 的 searchJump 消费 effect(定位 + 高亮)。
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
  // One navigator for the layout's lifetime: its sequence must span re-renders so a
  // late lookup for an earlier notification cannot override a newer click.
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
      // 只读历史由自己的归属门禁在显示后处置被点的卡:点击编号随路由状态交过去,已在该页也要重新交一次。
      if (islandEntryId) {
        sessionEntryDepsRef.current.navigate(route, {
          replace: currentPathRef.current === route,
          state: islandEntryRouteState(islandEntryId),
        });
      } else if (currentPathRef.current !== route) {
        sessionEntryDepsRef.current.navigate(route);
      }
    },
    // 群专线没有可处置报错的横幅:目标地址提交后请 main
    // 处置这次点击的那张卡(main 只认最近一次点击与当时的卡片身份,见 BotSessionEntryTarget)。
    consumeAlert: requestIslandEntryAlertDisposal,
    openOrdinary: (sessionId, messageClientId, isLatest, deviceId) =>
      sessionEntryDepsRef.current.navigateToOrdinarySession(sessionId, messageClientId, isLatest, deviceId),
  }));
  navigateToSessionRef.current = navigateToSession;
  // 已提交的地址交给入口导航器:灵动岛卡片的处置等到目标地址真正提交后才发。
  useSessionEntryLocationCommits(navigateToSession);
  useEffect(() => {
    const unsubscribe = window.electronAPI.onNotificationFocusSession((sessionId) => {
      if (typeof sessionId !== 'string' || !sessionId) return;
      navigateToSession(sessionId);
    });
    return unsubscribe;
  }, [navigateToSession]);

  // 插件请求新建自动化(agent 槽的 schedule 加档):main 的 scheduleSlot 已做资格审 /
  // 净化截断 / 频率钳制 / 限速,这里只负责把用户带到自动化页并把预填内容交过去。
  // 挂在 MainLayout 的理由同上面那条:它在 ProtectedRoute + LocalDbGate 之内,用户
  // 必然已登录、可以安全 navigate;而插件请求可能在任何路由下到达(用户当时正在
  // 插件面板里),SchedulerPage 那时还没挂载,接不到这条推送。
  //
  // main 侧**只投一个主壳窗**(见 cindy-brain 的 isMainShellWindowUrl):独立的插件
  // 面板窗 / 右侧栏窗与 MainLayout 平级、没有本订阅,所以别在那两个轻壳里再加一份
  // 处理——它们收不到,加了也是死代码。同一窗口内仍需去重(下游 SchedulerPage 的
  // handledScheduleCreateRequestRef):navigate 带的 state 可能被 effect 重复消费。
  //
  // ⚠️ 这里**只导航**。任务落库只发生在用户于面板上点保存之后 —— 插件全程没有
  // 直接建任务的通道(scheduleSlot 的 deps 里压根没有 schedule storage)。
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

  // cindy://(+ 历史 xdt-maker://)深度链接 + --open-folder 右键菜单订阅 —— main 端解析后推 payload,
  // 这里按 type 分发。
  // session:     canonicalize 后 navigate 到对应路由(与 onNotificationFocusSession 同语义)
  // project:     fire pendingProjectFocus 信号给 sidebar (CCAgentSidebarUpper) 去做
  //              "展开 + 滚动" 和 "找不到时 toast"。需要保证消费 effect 所在的
  //              ExpandedView 已挂载 —— 在 /cc-agent/files/<id> (CCAgentSidebarUpper
  //              切到 WorkdirBrowseSidebar) 或 /settings 等路由下,ExpandedView 是
  //              unmounted 的,信号会沉淀直到下次 mount。所以这两种情况强制 navigate
  //              回 /cc-agent index, 触发 CCAgentIndexRedirect → ExpandedView mount
  //              → effect 跑 → expand + scroll。
  // new-session: 右键 "通过 Cindy 打开" 入口。把 workingDir 写进 newMakerDraft
  //              (并清空 extraDirs,旧目录的附加只读引用对新目录无意义),然后
  //              navigate('/cc-agent/new')。NewMakerDraftRoute 订阅 store 自动反映。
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
        // 礼品卡仅限个人用户领取，兑换入口所在的计费页也只对个人身份显示。组织身份或
        // 未登录时不跳转（否则会落到「通用」页、什么都不发生），提示后丢弃兑换码。
        if (!canRedeemGiftCardRef.current) {
          toast.error(t('billing.giftCard.errors.personalRequired'));
          return;
        }
        // 兑换码不进路由 URL：暂存在内存，计费页消费意图时取走。
        setPendingGiftCardCode(payload.code);
        navigate('/settings?tab=billing&intent=redeem-gift-card');
        return;
      }
      if (payload.type === 'installed-plugin') {
        // The link carries the plugin's own id; the plugin page selects by instance key
        // (`_root__my-browser`), so resolve it against what is installed.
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
        // The menu bar / tray devices page: the same dialog as the sidebar's Manage devices. It only
        // exists for a cloud account; otherwise the remote-control settings are the closest page.
        if (authMode === 'cloud') openDeviceStatusModal({ tab: 'devices' });
        else navigate('/settings?tab=remote-control');
        return;
      }
      if (payload.type === 'plugin-engine-settings') {
        // 插件设置页请宿主打开自己引擎的供应商页；ProvidersSection 消费一次性参数并选中它。
        navigate(pluginEngineSettingsPath(payload.engineKey));
        return;
      }
      if (payload.type === 'settings') {
        // connect 透传给 ProvidersSection 已有的 ?connect=<providerId> 消费逻辑
        // (可指向内置 provider 或 preset;providers 就绪后一次性消费、消费即从
        // URL 摘除),与「连接供应商」引导卡的 navigate 形态保持一致。
        const connect =
          payload.tab === 'providers' && payload.connect
            ? `&connect=${encodeURIComponent(payload.connect)}`
            : '';
        const intent = payload.tab === 'billing' && payload.intent === 'topup' ? '&intent=topup' : '';
        // imGroup 交给 SettingsView 已有的 ?imGroup= 分区定位。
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

  // The invitation host owns its target outside the account-scoped router. A
  // response arriving during login/owner unmount is retained for the next host.
  const pullChatInvitations = useStableCallback(() => drainPendingDeepLinks(
    () => window.electronAPI.takePendingDeepLink(), handleDeepLinkPayload,
  ));

  useEffect(() => {
    const unsubscribe = window.electronAPI.onDeepLinkNavigate((payload) => {
      // Main queues every invitation (public addresses included); take it from there so a closed dialog never returns.
      if (payload.type === 'chat-invite' || payload.type === 'chat-invite-malformed' || payload.type === 'public-group') {
        void pullChatInvitations();
        return;
      }
      // 礼品卡意图同样由 Main 保留到登录之后，和下面几类一样从暂存槽原子取出。
      if (payload.type === 'gift-card') {
        void pullChatInvitations();
        return;
      }
      if (payload.type !== 'provider-import' && payload.type !== 'shared-task-join' && payload.type !== 'provider-share-join' && payload.type !== 'plugin' && payload.type !== 'local-plugin-share') {
        handleDeepLinkPayload(payload);
        return;
      }
      // Main retains these intents through login. Both this wake-up and the mount pull
      // use the same atomic take, so either ordering navigates only once.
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

  // 全局截图「问 Cindy / 添加到输入框 / 翻译 / 解释 / 提取文字」: 挂载时与每次唤醒时各取一次,
  // main 侧 take 是原子的(且只认主窗 sender), 副窗无需额外发 IPC。
  // 「添加到输入框」按取到时的路由决定目标任务, 路由用 ref 读, 换页不重复取。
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
      // global 作用域 → 写布局树(沿用旧行为:副窗口 toggle 同样写全局存档)。
      writePanelCollapsed('session-list', {}, next);
      return next;
    });
  });

  // RightSidebar 的命令式句柄。toggle 按钮 onClick 时主动调 requestAnimateNextChange()
  // 告诉 RightSidebar "这次 prop 变化走 200ms 动画"。其它任何 isCollapsed 变化路径
  // (sessionId 切换 / 草稿切换 / init)都不调,RightSidebar 默认走"直接同步"无动画。
  const rightSidebarRef = useRef<RightSidebarHandle>(null);

  const handleOpenRightSidebar = useStableCallback(() => {
    if (!rsbWindow.loaded) return;
    // 主窗口固定入口只负责显示 / 聚焦，不承担关闭语义。
    if (rsbDetached) {
      writeCollapsedFor(rightSidebarSessionId, false);
      void window.electronAPI.rightSidebarWindow
        .open()
        .catch((err) => log.warn('show detached right sidebar failed', err));
      return;
    }
    if (!isRightSidebarCollapsed) return;
    // 打开时沿用上次记住的比例（useRightSidebarResize 持久化的 fraction）：展开后
    // 右栏 = fraction × 可用宽、中间 flex-1 吸收剩余，窗口缩放时两栏按比例同步变化。
    // 持久化按 rightSidebarSessionId 分桶 —— 各 session 独立记忆开关状态(切 session 不串扰)。
    // 显式 prime RightSidebar 走动画。
    rightSidebarRef.current?.requestAnimateNextChange();
    writeCollapsedFor(rightSidebarSessionId, false);
    setRightTabsUserToggle(true);
    setRightTabsPassiveReveal(false);
    setIsRightSidebarCollapsed(false);
  });

  // 面板自身的关闭按钮继续只负责收起内嵌面板。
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

  // 关掉右侧栏最后一个 tab 时自动收起(由 RightSidebarShell 在 tab 数 >0→0 时回调)。
  // detached 子窗口形态不在此处理(那时主窗根本不渲染内嵌 Shell,也收不到此回调)。
  // 走 requestAnimateNextChange 让收起有 200ms 动画,与用户手动折叠观感一致(规则 7)。
  // sessionId 用 ref 取最新值,避免回调闭包捕获旧 session。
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

  // 分离侧栏合并回主窗时，main 先转发不可持久化 session 的 tab 快照，
  // 再广播 detached=false 让这里重挂内嵌 Shell。快照必须在 cache invalidation
  // 之前接收；store 会把它保留到本次 hydrate，避免远程/草稿会话回到空栏。
  useEffect(() => {
    if (isSecondaryWindow()) return;
    return window.electronAPI.rightSidebarWindow.onTabHandoff((handoff) => {
      for (const snapshot of handoff.snapshots) importTabSnapshot(snapshot);
    });
  }, []);

  // sessionId 切换或 rsbWindow.loaded/rsbDetached 就绪时按新 session 的声明/存档同步折叠态。
  // 无需 prime 动画 —— RightSidebar 默认直接同步,切 session "瞬间生效"(用户体感:不应看着一栏慢慢展开/收起)。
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

  // 监听"右侧栏可见性"信号 —— Phase 5 RsbWebviewBackend 触发(rsbBrowserBridge
  // .handleTabOpRequest):open/focus → 'open',close 最后一个 tab → 'close'。
  // 全部走纯代码确定性,不让模型推理。
  //
  // Cross-session 呼起必须跟发起方 session,不能只认当前焦点:
  //   1) agent 在 session A 调 open → 触发 visibility 'open' + sessionId=A
  //   2) 用户此时看着 session B(远程连接、副窗、切走等)
  //   旧实现只给 B 弹栏 / 或把异会话请求丢掉,A 的浏览器永远看不见。
  //   现在: detached 把子窗口钉到 A;内嵌则写入 A 的存档并 navigate 到 A。
  //   信号未带 sessionId(直接 UI button)仍走当前 session。
  useEffect(() => {
    return onRequestRightSidebarVisibility((visibility, opts) => {
      const currentSessionId = rightSidebarSessionIdRef.current;
      const targetSessionId = opts.sessionId ?? currentSessionId;
      const targetCollapsed = visibility === 'close';
      const windowState = getRsbWindowUiState();
      if (!windowState.loaded) return;
      const detachedNow = !isSecondaryWindow() && windowState.detached;
      // detached 模式:可见性 = 子窗口开闭。呼起必须跟发起方 session,不能只认
      // 主窗当前焦点 —— 远程连接 / 后台 session 的 agent 开页否则会丢在焦点桶里。
      // (agent tab-op 在 detached 时 dispatch 到子窗口 renderer,其内的
      // SidebarWindowLayout 也订阅了本通道;这里主要覆盖主窗内直接调用方。)
      if (detachedNow) {
        if (!targetSessionId) return;
        writeCollapsedFor(targetSessionId, targetCollapsed);
        if (visibility === 'open') {
          detachedHostSessionIdRef.current = detachedHostAfterOpen({
            currentSessionId,
            targetSessionId,
            previousHostSessionId: detachedHostSessionIdRef.current,
          });
          // userInitiated 透传:插件 preview / agent 自动化(false)只把内容送进
          // 子窗口,不 show+focus 抢用户前台;用户手势(缺省 true)行为不变。
          // sessionId 让 controller 把子窗口钉在发起方 session 上。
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

  // detached 子窗口的所有真实关窗入口最终都会广播 open:true→false。只要偏好仍是
  // detached，就把**实际宿主 session**记为用户显式收起；合并回主窗会先变
  // detached=false，不命中本分支，继续由 attach 路径写“开”。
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

  // RSB Maximize(Phase 6):侧栏接管整个内容区。
  // - true:`<main>` 加 hidden(display:none),RSB 走 flex-1 占满整个非左栏区
  // - 全局 Esc 拦截退出 maximize(只在 maximize 态绑监听,避免抢占其它 Esc 行为)
  // - 折叠 RSB 时自动退出(否则 maximize 状态下点折叠会导致主区 hidden + RSB 也 0 宽 → 全黑)
  // - Review 折叠后重开同一页签时恢复最大化，仅在当前窗口记忆。
  // - 不持久化:刷新 / 切 session 默认非 maximize,跟"临时聚焦视图"语义一致;
  //   例外是插件页签:用户亲手最大化过的插件,其页签再成为当前页签时自动最大化
  //   (useRememberedPluginMaximize,记忆存在插件放置记忆里)
  const [isRightSidebarMaximized, setIsRightSidebarMaximized] = useState(false);
  // 左 / 上 / 下边页签组:按「组里有没有可见页签」注册 / 注销 pane,并保证树里有它。
  const { namedGlobalPage: globalRightViewAvailable, lastNamedGlobalPageClosed } = useTabGroupPanes({
    sessionId: rightSidebarSessionId,
    enabled: rsbWindow.loaded && !rsbDetached && !isSettingsRoute,
    // 离开聊天页(如 /plugins)时在聊天页出现过的组停放而不卸载,webview 不重载(#8081)。
    onChatRoute: rightSidebarAvailable,
    remoteHostId: rightSidebarWorkdirInfo.remoteHostId,
    deviceLinkDeviceId: rightSidebarWorkdirInfo.deviceLinkDeviceId,
    subagentsAvailable: rightSidebarSubagentsAvailable,
  });
  const rightSidebarPaneAvailable = rightSidebarAvailable || globalRightViewAvailable;
  // Windows/Linux 与 macOS 使用同一在场条件，按钮占位也由它推导。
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
  // 全局具名页可以从 /plugins 等非任务路由打开；其余页签仍按原规则保留并强制折叠。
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
  // 折叠 RSB / session 切换 / 主路由切走聊天视图 → 自动退出 maximize。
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

  // ── 「在新窗口打开」任务右侧栏归属移交 ───────────────────────────────────
  // 老窗口(主窗或旧副窗)正开着目标任务的右侧栏时:关闭老窗口右侧栏并释放独占资源
  // (webview / terminal PTY),同时保留任务的展开偏好并可选转交非持久化 tab 快照。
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

  // 新窗口接收老窗口延迟送达的右侧栏交接(例如 Orca Worker → Lead / 伙伴私聊等间接路由)。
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

  // ── 侧边栏子窗口(detached)联动 ─────────────────────────────────────────
  // 1) 上下文上推已抽至 <PrimaryWindowRightSidebarContextSync /> 仅在主窗挂载。
  // detached-closed 的 allowOpen=false intent 由 main 暂存；偏好切回 attached 时，
  // main 通过同一 command channel 把 ownership 交回当前主 renderer。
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

  // 2) detach / attach 转换清理:
  //    - 内嵌 → 弹出:主窗内嵌 Shell 即将卸载 —— 退出 maximize、清本 renderer 的
  //      webview 池(否则僵尸 webview 留在停车区,且 main TabRegistry 指向旧窗口)、
  //      失效 store 缓存(子窗口接管后本窗缓存必然过期)。
  //    - 弹出 → 收回:重挂内嵌 Shell 前失效缓存(子窗口里新增/改过的 tab 重新拉),
  //      并展开当前会话(用户点了"合并回主窗口",预期立即看到内嵌侧栏)。
  const prevRsbDetachedRef = useRef(rsbDetached);
  useEffect(() => {
    const prev = prevRsbDetachedRef.current;
    prevRsbDetachedRef.current = rsbDetached;
    if (prev === rsbDetached) return;
    if (rsbDetached) {
      setIsRightSidebarMaximized(false);
      browserWebviewPool.releaseAll();
      // 终端 entry 的 ptyAttached 是 per-renderer 标记:宿主迁移后本窗的标记必然
      // 过期(PTY sink 会被对方窗口 re-attach 抢走),两个方向都要复位,否则
      // "弹出 → 合并回主窗"往返后 guard 跳过 re-attach,终端失活。
      markAllPtyDetached();
      resetCachesForHostTransition();
    } else {
      markAllPtyDetached();
      resetCachesForHostTransition();
      const sessionId = rightSidebarSessionIdRef.current;
      if (sessionId) {
        // The attached shell can mount before this parent transition effect.
        // Its initial hydrate then belongs to the cache generation that the
        // reset above invalidates. Start a fresh hydrate after the reset so a
        // persisted Windows session cannot remain on EMPTY_BUCKET forever.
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

  // 3) 启动期只从 main 拉取当前进程状态。分离状态不跨客户端重启恢复；main 在
  //    controller 创建前已重置 detached / lastOpen，并清理旧版本遗留的偏好文件。
  const rsbWindowBootstrappedRef = useRef(false);
  useEffect(() => {
    if (rsbWindowBootstrappedRef.current) return;
    rsbWindowBootstrappedRef.current = true;
    if (isSecondaryWindow()) return;
    void bootstrapRsbWindowState();
  }, []);

  // 4) 「在独立窗口中打开」页签(Shell 顶栏按钮作用于当前页签 / 页签右键菜单):
  //    只把这一个页签弹出到自己的窗口,侧边栏继续留在主窗显示其余页签。
  //    弹出前释放本窗对该页签的独占资源:浏览器 webview 归还池(弹出窗口会重新
  //    物化并向 main 重新登记),终端标记 PTY 未附着(弹出窗口 re-attach 抢走 sink,
  //    交回后本窗必须再 attach 一次)。不可持久化会话附整桶内存快照。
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
    // 全局页签(插件视图)不属于任何任务:无桶快照,也没有任务级资源要释放。
    const globalTab = findGlobalTab(tabId);
    if (globalTab) {
      // 插件视图弹过窗口:记住,下次从左侧栏入口点开直接进窗口(开成功后才记,开失败不留错误记忆)。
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
    // 窗口真的建出来之后才释放主窗里的浏览器 webview / 标记终端已分离:
    // 开窗失败(main 抛错)时页面状态原样留在侧栏,不被销毁重载。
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

  // 边页签组(左 / 上 / 下)的宿主上下文:与右侧栏拿到的会话上下文同一份。
  const tabGroupHost = useMemo<TabGroupHostValue>(
    () => ({
      sessionId: rightSidebarSessionId,
      workdir: rightSidebarWorkdirInfo.workdir,
      remoteHostId: rightSidebarWorkdirInfo.remoteHostId,
      deviceLinkDeviceId: rightSidebarWorkdirInfo.deviceLinkDeviceId,
      subagentsAvailable: rightSidebarSubagentsAvailable,
      isMac,
      onDetachTab: isSecondaryWindow() ? undefined : handleDetachRightSidebarTab,
      // 左栏完全收起 / rail 态时,窗口左上的红绿灯 / ChromeActions 会压到最左面板顶栏。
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

  // 5) 页签从弹出窗口回到侧边栏(合并 / 关窗 / 崩溃):刷新它的数据副本并选中。
  //    可持久化会话按 SQLite 强制刷新该页签(弹出期间的改动都在 DB);不可持久化
  //    会话用交回的内存态覆盖。终端同样要重新 attach PTY。侧边栏若因「最后一个页签
  //    被弹出」而收起,接回时展开。
  useEffect(() => {
    if (isSecondaryWindow()) return;
    const api = window.electronAPI.sidebarTabWindow;
    if (!api?.onTabReturned) return;
    return api.onTabReturned(({ sessionId, tabId, snapshot, reason }) => {
      // 页签在弹出窗口里被关掉:不是交回。丢掉本窗口缓存里的副本,免得窗口归属一清它又出现。
      if (reason === 'closed') {
        if (sessionId !== null) removeTabLocally(sessionId, tabId);
        return;
      }
      // 全局页签回来:数据一直在全局存储里,只需选中它并确保侧栏展开。
      if (sessionId === null) {
        const globalTab = findGlobalTab(tabId);
        if (globalTab) {
          setActiveGlobalTabId(tabId);
          // 用户主动合并回来 = 不再记「在独立窗口里」;崩溃回来保留记忆。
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
          // 菜单点击走这里。⌘B 按键由 MainLayout 内的 keydown 监听独立处理
          // (跳过非 Tiptap 的 contenteditable 以保留富文本编辑器的 Bold 能力),
          // 不依赖菜单 accelerator。
          handleToggleSidebar();
          break;
      }
    });
  }, [isMac, navigate, openNotice, t, handleNewMakerShortcut, handleToggleSidebar]);

  // ⌘B / Ctrl+B 切换侧边栏折叠 (组合键定义在 shared/appShortcuts registry,
  // 用户可改绑)。capture 阶段处理, 但需要为真正用到 Bold 的 contenteditable
  // 编辑器让路 —— 非 Tiptap 的 contenteditable 可能注册了 Bold mark,
  // 偷掉 ⌘B 会让 Mac / Windows 都失去加粗能力。
  //
  // ChatInput 的 Tiptap composer (.ProseMirror) 没注册 Bold mark, 让路给它只会
  // 让用户感知"启动后 ⌘B 不生效"(启动时 composer 立即自动 focus), 所以这里
  // 显式只跳过非 Tiptap 的 contenteditable: ProseMirror 节点仍 preventDefault,
  // 其它 contenteditable 编辑器走自己的 Bold 处理。
  useAppShortcut('toggle-sidebar', (e) => {
    const target = e.target as HTMLElement | null;
    const editable = target?.closest?.('[contenteditable="true"]') as HTMLElement | null;
    // 仅放行非 Tiptap 的 contenteditable, Tiptap 的 ProseMirror
    // 没 Bold 能力, 继续拦截以保证 sidebar 切换可用。
    if (editable && !editable.classList.contains('ProseMirror')) return false;
    handleToggleSidebar();
    return true;
  });

  // 打开命令行 (默认 ⌃`): 会话页有右侧栏时, 已有终端 tab 则聚焦、否则新建;
  // 右侧栏折叠态先展开。非会话路由 (右侧栏不存在) 不消费, 按键保持原生行为。
  //
  // 必须先 ensureHydrated 再 add/focus: rightSidebarAvailable 只代表
  // RightSidebar 已条件渲染, bucket 的 hydrate 是 RightSidebarShell effect 里
  // 异步触发的; 进会话后立刻按快捷键时若跳过 hydration, addTab 会以空 bucket
  // 乐观写入并标记 hydrated, 吞掉已持久化的 tabs 甚至重复新建终端。
  // await 之后校验会话未切换 (ref 取最新值), 避免把 tab 建到旧 session。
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

  // <webview> guest 内触发的全局快捷键经 main webview-security 转发到 host 渲染进程，
  // 在此处统一喂给 useAppShortcut 的 forwarded 总线，避免在浏览器标签内快捷键失效。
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

  // 命令面板选中项目回车：和项目深度链接一样回到任务视图再定位，另外把收起 / 窄窗模式的
  // 侧边栏展开，用户才看得到定位结果。
  const handleRevealProject = useStableCallback((projectKey: string): boolean => {
    const path = currentPathRef.current;
    const inExpandedView = path.startsWith('/cc-agent') && !path.startsWith('/cc-agent/files/');
    // 设置页由 ensureExpandedSidebar 自己导航回任务视图，这里不重复导航。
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
          // Goes through the same handler as the UI button so the detached
          // (separate window) preference keeps its open/close semantics.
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

  // ⌘W / Ctrl+W ('close-tab-or-window', 不可改绑): 用户"在右侧栏内"且有激活
  // tab → 只关那个 tab (与点 tab 上的 × 同路径, terminal 走 onBeforeClose
  // dispose PTY); 否则 mac 走 windowCloseSelf 关(隐藏)本窗口, 与原生菜单 role
  // close 行为一致; win/linux 不消费 (Ctrl+W 此前无任何绑定, 且主窗关闭 =
  // 退出 app, 不能挂在 Ctrl+W 上)。
  //
  // "在右侧栏内"的判定分两层: activeElement 有效 (非 body) 时以键盘焦点为准
  // (有意为之: 焦点在 composer 等输入框里时 ⌘W 关窗符合 mac 惯例, 不被面板的
  // 历史交互抢走); 右侧栏里大量区域不可聚焦 (review diff 正文 / 面板空白处),
  // 点击后焦点被 blur 回 body, 此时回落到最近一次 pointerdown / wheel 交互是否
  // 落在 RSB 领地 (RSB_TERRITORY_SELECTOR: aside 本体或 RSB 的 body portal 浮层)
  // 内 —— 否则用户明明在面板里
  // 操作, ⌘W 却把整个窗口收起来 (Codex review P2, wheel 补充同轮 P2)。副作用上
  // 这也让"连续 ⌘W 逐个关 tab"可用: 关 tab 后焦点落回 body, 交互标记仍在面板内。
  // detached / 折叠态下两层判定都不可能命中内嵌 aside, 直接走窗口分支;
  // webview guest 内的 ⌘W 由 main 端 webview-security 拦截转发 'close-tab',
  // 不经过本监听。
  const lastInteractionInRsbRef = useRef(false);
  useEffect(() => {
    const handler = (e: Event) => {
      const target = e.target instanceof Element ? e.target : null;
      lastInteractionInRsbRef.current = Boolean(target?.closest(RSB_TERRITORY_SELECTOR));
    };
    window.addEventListener('pointerdown', handler, true);
    // wheel 必须 passive —— 只记录区域, 不 preventDefault, 不能拖累滚动性能。
    window.addEventListener('wheel', handler, { capture: true, passive: true });
    return () => {
      window.removeEventListener('pointerdown', handler, true);
      window.removeEventListener('wheel', handler, { capture: true } as EventListenerOptions);
    };
  }, []);
  // 声明壳层所有权 —— App 根的 useCloseWindowFallbackShortcut 在本布局挂载期间
  // 让路, ⌘W 由下面的焦点分派消费点接管。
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

  // 页面缩放 (Windows / Linux only —— registry 的 platforms 限定, macOS 由系统
  // 菜单 role 承担, 这里的监听在 mac 上拿不到组合永不命中)。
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

  // Session/tool-pane declarations update Shell state during navigation. Keep
  // unrelated updates from invalidating the entire routed conversation again.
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
    // Shell wraps its entire subtree (Sidebar + <Outlet /> inside <main>) in
    // the feature-sidebar slot provider. Any Feature Layout rendered through
    // <Outlet /> can inject its own sidebar upper content via
    // useRegisterSidebarUpper, and the Sidebar Shell reads it via
    // useFeatureSidebarUpper. See apps/desktop/src/renderer/features/feature-context.tsx.
    //
    // Codex 风格布局（原"顶栏 + 下方左右分栏"翻转为"左右分栏 + 右栏自带顶栏"）：
    //   - Sidebar 通顶到窗口顶部，顶行承载 mac 红绿灯让位 / Tabbar / MenuButton /
    //     折叠按钮（见 Sidebar.tsx）。
    //   - 右侧 <main> 第一行是 ContentHeader Shell：窗口拖拽区 + Windows 窗口
    //     控制按钮 + 折叠态快捷按钮回流；中部由路由视图注入（会话标题等）。
    //   - 设置页：Sidebar 隐藏不变，ContentHeader 退化为"隐形 chrome"（无折叠
    //     按钮，仅拖拽区 + Windows 窗口控制 + mac 红绿灯让位）。
    // sidebar-card-mode: rail 态(拖到最窄 64px)在 slot provider 上与 collapsed 同义
    // (都表达"窄布局"),Sidebar 另收 isRail 区分"完全隐藏 vs 窄轨"。
    // peek 可见期强制展开语义:抽屉里要呈现完整展开列表(ExpandedView)。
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
        {/* 左侧占位块 wrapper(B1a):透传容器,包住 pinning spacer + Sidebar,
            作为可用宽度测量的唯一观测目标(见 paneWidths 的测量 Provider)。
            flex + shrink-0 与 aside 原有的 flex child 行为一致,不改变布局;
            peek 期 aside 变 fixed 出流,wrapper 宽度自然等于流内 spacer 宽。 */}
        {!isSettingsRoute && (
          <div ref={sidebarBlockRef} className="flex shrink-0" data-plugin-ui-element="sidebar">
            {/* pinning 冻结期的流内占位:抽屉保持 fixed 不动,由本 spacer 跑 0→W 的
                200ms 宽度动画把主区推开;动画结束(peekState 回 idle)后同一帧内
                spacer 卸载、aside 摘掉 fixed 落回流内 —— 两者矩形一致,交换无跳变。 */}
            {sidebarPeek.peekState === 'pinning' && <SidebarPinSpacer width={sidebarWidth} />}
            <Sidebar
              pluginSections={pluginSidebarSections}
              pluginSessionId={taskRightSidebarSessionId}
              isCollapsed={isSidebarCollapsed}
              // peek 抽屉恒以展开态呈现(预览完整列表),rail 视觉在 peek 期强制关闭。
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
        {/* 浮动 chrome 按钮簇（折叠 + 菜单）：absolute 浮在 Sidebar / Header
            之上，钉死窗口左上角红绿灯旁,不随侧栏折叠/展开/peek 移动
            （见 ChromeActions.tsx）。设置页隐藏（侧栏本身不显示，无折叠语义）。 */}
        {!isSettingsRoute && (
          <ChromeActions
            isSidebarCollapsed={isSidebarCollapsed}
            onToggleSidebar={handleToggleSidebar}
            browseHistory={browseHistory}
            peekTriggerProps={sidebarPeek.triggerProps}
          />
        )}
        <SwipeNavigationIndicator state={swipeIndicator} scope="window" />
        {/* 布局树引擎:聊天主区与工具面板的**顺序与在场**改由
            布局树(userData/layout.v1.json)驱动,渲染链 LayoutRoot → 面板注册表
            (renderer/panels)。两大块 JSX 原样保留在 bridge 里 —— 构造与状态
            所有权仍在 MainLayout(绞杀式重构 Step A:只换骨架不动组件;尺寸/
            折叠仍由既有 props 驱动,树上 fraction 暂不参与渲染)。LayoutRoot 的
            root split 在专属内容区 flex 容器内扁平化；稳态窗口 resize 的 pane 宽度
            由 CSS 百分比相对剩余内容宽直接响应，不再把连续窗口宽度发布进 React)。 */}
        <BuiltinPanelBridgeProvider
          value={{
            // 会话列表是树外全高固定柱,由上方 <Sidebar/> 直接渲染,此槽 Step A 不消费。
            sessionList: null,
            chatMain: (
              <main
                ref={mainRef}
                // PanelDragController(拖面板换位,B3 转正)手势根:聊天区的标题条
                // 手势面是 ContentHeader(Windows),窗体长按亦可。
                data-panel-drag-root="chat-main"
                className={cn(
                  'relative flex flex-1 flex-col overflow-hidden bg-content-area',
                  // 宽窗保持 400px 聊天最小宽以挤压侧栏，窄窗(<400px 或多面板)由 LayoutRoot 的 --layout-chat-min 按余量让步，避免挤没兄弟或裁切。
                  isSettingsRoute ? 'min-w-0' : 'min-w-[var(--layout-chat-min,min(400px,100%))]',
                  // RSB Maximize(Phase 6):主区彻底 display:none,把整个非左栏空间让给 RSB。
                  isRightSidebarMaximized && 'hidden',
                )}
                // Windows 浮动入口每个占 28px + 4px 间距；分屏工具条使用同一占位，
                // 避免远程桌面 / 面板入口盖住关闭分屏等操作。mac 与左侧入口无需右端让位。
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
                {/* showCollapsedActions: 完全隐藏(isSidebarCollapsed)**和** rail 态(isRailMode)
                    都要为浮动 ChromeActions 簇预留占位(CHROME_ACTIONS_GEOMETRY.clusterWidth + 8)
                    —— rail 下侧栏仅 64px,chrome 簇贴在 rail 右缘(见上方 sidebarWidth),
                    不留占位会压住会话标题左侧。 */}
                {/* rail 态在 sidebarVisible 口径里视同"不可见"(codex review): 否则 mac 无
                    headerContent 路由下 ContentHeader 会因 sidebarVisible=true 提前 return null,
                    我们为 rail 浮动 chrome 预留的 spacer 不渲染、按钮悬空。 */}
                <ContentHeaderSlot
                  sidebarVisible={!isSettingsRoute && !isSidebarCollapsed && !isRailMode}
                  showCollapsedActions={!isSettingsRoute && (isSidebarCollapsed || isRailMode)}
                  isSidebarRail={hasRailChromeActions && !rightSidebarOwnsRailChromeActions}
                  // 展开态侧栏可拖到 180(比按钮簇右缘 202 窄):那一段的按钮悬在 header
                  // 拖拽区上,由 ContentHeader 按侧栏宽补挖 no-drag。
                  sidebarWidth={sidebarWidth}
                  // M2(2026-07-09 口径修订):mac 右上浮层随面板在场常驻(折叠
                  // toggle 永远钉窗口右上角),ContentHeader 右端占位不再分侧别。
                  rightSidebarAvailable={rightSidebarAvailable}
                  // mac:远程桌面入口落在顶栏右端,紧挨窗口右上角的右栏开关(右栏展开时
                  // 仍在聊天区顶栏右端)。Windows 走下方内容区 chip 栈。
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
                  {/* key 取 feature 段（pathname 第一段）而非完整 pathname：
                    跨 Feature 切换（/issues → /cc-agent）触发 FadeSwitcher 重挂跑淡入动画；
                    同一 Feature 内的 detail 切换（/issues/aaa → /issues/bbb）保持同 key，
                    不重挂主区域子树，避免详情页 unmount + 220ms opacity
                    重跑导致的"刷新一帧"闪烁。
                    ContentHeader 在 FadeSwitcher 之外 —— header chrome 不参与路由切换
                    动画，只有注入的中部内容随路由变化。 */}
                  {/* 持久凭证库故障全局警示条(#1687):ContentHeader 之下、路由内容之上,
                      shrink-0 在 main 的 flex 列里独占一行把内容推下(不遮盖)。放在
                      FadeSwitcher 之外 —— 它是全局状态提示,不参与路由切换动画。 */}
                  <CredentialStoreBanner />
                  {!isSecondaryWindow() && <div ref={setPerformanceTraceStatusHost} className="shrink-0" />}
                  {/* Windows 的显示侧栏和远程桌面入口始终留在聊天区同一角。 */}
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
                {/* 开关属于聊天区；窗口向右扩宽时留在原地，再次点击收起侧栏。 */}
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
            // 右侧边栏 —— 工具面板。首次在场沿用原语义:路由声明 rightSidebarAvailable
            // (仅全屏聊天视图在场),此后保持挂载(不可用时强制折叠);detached(在新窗口显示)时内嵌不渲染
            // (webview 池 / 终端等资源不能双实例,内容由子窗口 renderer 独占)。
            rightTabs:
              rightSidebarMounted ? (
                <RightSidebar
                  ref={rightSidebarRef}
                  // 路由不声明右栏时仅派生强制折叠，不写入 isRightSidebarCollapsed，
                  // 也不落按会话记忆的折叠偏好。
                  isCollapsed={isRightSidebarCollapsed || rightSidebarForceCollapsed}
                  // width 只在非 maximize 受控,且只是兜底 —— RSB 优先消费
                  // 引擎 PaneWidthContext 的实时值;maximize 时 RightSidebar 内部走
                  // flex-1 自己撑满(2026-07-01 bug 修)。拖宽把手 = 引擎分割线。
                  width={rightSidebarWidth}
                  isMac={isMac}
                  // 关闭按钮属于工具面板；显示入口始终留在聊天区。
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
                  // 面板自属的分离、最大化和关闭按钮随面板停靠位置移动。
                  panelSide={rightSidebarSide}
                  onAllTabsClosed={handleRightSidebarEmptied}
                  onActiveTabChange={handleRightSidebarActiveTabChange}
                />
              ) : null,
          }}
        >
          {/* 面板稳态宽度由 LayoutRoot 输出 CSS 百分比/clamp，BrowserWindow live resize
              不再逐像素回灌 React；设置页接管时非 chat 面板统一歇业。 */}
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
        {/* 拖面板换位(B3 转正;M3 起 mac 同步开闸——mac 顶栏全部保留窗口拖拽,
            手势天然只剩长按窗体)。总开关只管全局语境(内容区路由在场、非
            maximize 撑满态);"哪些面板当下可换位"不在这里猜 —— N 面板
            通用,控制器起拖时按布局树现场收集落点,折叠/隐藏(无身体)的面板
            被 isDroppableRect 过滤,一个落点都没有就不浮起。曾经的
            !isRightSidebarCollapsed 写死条件是 B3 双面板时代遗产:右栏一折叠
            连意识面板的换位也被整体关掉(2026-07-08 Lizi 实测发现)。 */}
        <PanelDragController
          rowRef={rowRef}
          sidebarBlockRef={sidebarBlockRef}
          enabled={rightSidebarAvailable && !isRightSidebarMaximized}
        />
        {/* 页签拖到别的组 / 聊天区边缘(页签条内部的重排仍归 SortableList)。 */}
        <TabDragController
          sessionId={rightSidebarSessionId}
          enabled={rightSidebarAvailable && !isRightSidebarMaximized && !isSettingsRoute}
          onPopOut={
            isSecondaryWindow()
              ? undefined
              : (tabId, point) => handleDetachRightSidebarTab(tabId, undefined, point)
          }
        />
        {/* 意识面板「点图看大图」承接端:main 拦下面板 /preview/ 导航过闸后
            推送到本窗口,这里弹标准 ImageLightbox(整窗一份,纯监听无 UI)。
            sessionId = 当前聊天会话 → lightbox 里「发送到对话」可用。 */}
        <GhostMediaLightboxHost sessionId={taskRightSidebarSessionId ?? undefined} />
        {/* Windows 顶层浮层 chrome：窗口控制按钮(min/max/close)，所有路由常驻
            （含设置页），永远钉在窗口角，开/关右栏都不动 —— 解决「右栏作为 <main>
            sibling 会把窗口按钮挤左」的问题。no-drag（按钮可点），周围窗口拖拽区由
            ContentHeader / 左栏顶行提供。
            mac 不渲染本块（用系统红绿灯）。Windows 固定侧栏入口保留在内容区
            右上角（系统按钮下一行），与截图中的原位置一致。 */}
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
      {/* 手动检查的结果在设置页、隐藏侧栏和窄轨模式也必须可见；复用原横幅及重启确认。 */}
      <FloatingUpdateBanner
        enabled={isSettingsRoute || isSidebarCollapsed || isRailMode}
        ownsPrerequisiteDialogs={isSettingsRoute}
        onOpenVersionNotice={openVersionNotice}
      />
      {/* 语音悬浮条挂在窗口级浮层，不参与 <main> 文档流，进入设置或切路由不引起布局下移。 */}
      <VoiceCallFloatingSlot />
      {/* Update notice dialog -- mounted inside FeatureSidebarSlotProvider (ThemeProvider scope) */}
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
      {/* 重启提示按更新说明、中断任务恢复、意外退出诊断的顺序出现。 */}
      {!isSecondaryWindow() && (
        <StartupRecoveryDialogs suspended={Boolean(releaseNotes && noticeOpen) || legalTermsGateBlocking} />
      )}
      {/* FeiShu Bot conflict dialog -- subscribes to main process push and surfaces a global modal */}
      <FeishuConflictDialogHost />
      {/* 副窗支持管理页手动审批；自动提醒与受邀申请仍只由主窗口处理。 */}
      <ProviderShareGlobalHost manualOnly={isSecondaryWindow()} />
      {/* 中转加入申请:同样主窗口自动弹,副窗口只显示中转页手动打开的那条。 */}
      <RelayShareGlobalHost manualOnly={isSecondaryWindow()} />
      {!isSecondaryWindow() && <ChatInviteHost />}
      {/* 通话属于应用而不是任务页:切任务、换页面都不卸载;副窗只显示并转发操作。 */}
      {isSecondaryWindow() ? <RemoteVoiceCallSurface /> : <GlobalVoiceCallHost />}
      {sharedTaskInvitation && !legalTermsGateBlocking && <JoinSharedTaskDialog key={sharedTaskInvitation.id} open initialInvitation={sharedTaskInvitation.link}
        onOpenChange={(open) => { if (!open) setSharedTaskInvitation(null); }} />}
      {/* 窗口级拖拽兜底:拖 .cshare 进窗口空白处 → 会话导入向导 */}
      <GlobalDropImportListener onOpenShareImport={openShareImport} />
      {shareImportRequest && !legalTermsGateBlocking && (
        <SessionShareImportWizard
          key={shareImportRequest.id}
          open
          initialFilePath={shareImportRequest.filePath}
          onOpenChange={handleShareImportOpenChange}
        />
      )}
      {/* RSB Phase 4:web-browser plugin 的 webview 池占位组件。pool 本身是模块
          单例 + vanilla DOM,这里只挂一个空 React 节点,Phase 6 maximize 时
          会在这里加 layout 控制。 */}
      <BrowserWebviewPool />
      {/* 统一设备状态与管理弹窗 + 新设备首次连入一次性提醒（取代旧的输入框宽胶囊 ControlledBanner）。 */}
      <DeviceStatusModal />
      <NewDeviceArrivalNotice sidebarVisible={!isSettingsRoute && !isSidebarCollapsed && !isRailMode} />
      {/* 另一台电脑在用本机设备身份时提醒一次，带用户去「我的设备」处理。 */}
      <DeviceIdentityConflictNotice />
      {/* 协议更新确认:同意过旧版协议的个人账号须先确认新版才能继续使用(各窗口都挡)。 */}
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
