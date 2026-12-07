import { HomeReadingRow } from './HomeReadingRow';
import { getColdStartScope, putColdStartValue } from './mobileColdStartCache';
import { homeDeviceRosterPublisher, type HomeDeviceRosterState } from './homeDeviceRosterPublisher';
import { buildRecentWorkspaceOptions } from './newSession';
import { WallpaperBackdrop } from '@/theme/WallpaperBackdrop';
import { useWallpaper, WallpaperContext, wallpaperRaisedFill, type WallpaperScope } from '@/theme/wallpaper';
import { useOrcaQuestionRows } from './orcaQuestionRows';
import { ProjectPickerIcon } from './ProjectPickerIcon';
import { ProjectSettingsSheet } from './ProjectSettingsSheet';
import { matchesPluginSessionSource, type PluginSessionFilter } from '@cindy/maker-shared/mcp-apps';
import { useProjectArchiveAction } from './useProjectArchiveAction';
import { useStableHomeSections, type HomeDisplayOrder } from './homeStableOrder';
import { playHaptic } from '@/platform/haptics';
import { TaskSnoozeSheet } from './TaskSnoozeSheet';
import { TaskInboxClearedState, randomClearedMood } from './TaskInboxClearedState';
import { taskSnoozeUntil } from '@cindy/maker-shared/live-task-priority';
import { buildInboxHomeSections } from './homeSections';
import { taskListSessionTarget } from './sessionDrawerNavigation';
import {
  collectVisibleHomeSessionItems,
  type SidebarSessionRemovalBridge,
} from './sessionRemovalNavigation';
import type { ViewInstance } from 'react-native';
import { useTaskListNavigation } from './useTaskListNavigation';
import { useCloudCompanionHome } from '@/chat/useCloudCompanion';
import { cloudCompanionRows } from '@/chat/cloudCompanion';
import { normalizeTaskTeammateSelection, taskTeammateId, taskTeammateKey, taskTeammateOptions } from './teammateTaskSource';
import { readTeammateTasks } from './readTeammateTasks';
import { deviceDisplayName } from '@/device-link/deviceName';
import { MountOnFirstOpen } from './MountOnFirstOpen';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { TaskTagDots } from '@/session/TaskTags';
import { ResidentHomeList, useResidentHomeList } from './ResidentHomeList';
import { HomeNewTaskButton } from './HomeNewTaskButton';
import { SwipeableProjectHeader } from './SwipeableProjectHeader';
import { SwipeableSectionHeader } from './SwipeableSectionHeader';
import { configureReorderDragPan, createDragOrHoldOptionsController } from './dragOrHoldOptions';
import { HomeSectionOptionsSheet, type HomeSectionOptionItem, type HomeSectionOptionsGroup } from './HomeSectionOptionsSheet';
import { PinnedOptionsSheet } from './PinnedOptionsSheet';
import { useRetainedHomeState, getHomeViewSession } from './homeViewSession';
import { rememberRecentTask } from './recentTasks';
import { homeListStyles, MobilePluginSessionCatalog, SESSION_ROW_LONG_PRESS_MS, SessionStatusMark, SessionStatusPulse, useMobilePluginSessionIdentity } from '@/session/HomeListVisuals';
import { AnimationVisibilityProvider } from '@/hooks/useLoopingAnimation';
import { useOptionalHeaderHeight } from '@/session/useOptionalHeaderHeight';
import { rememberComposerEntry } from './composerMorph';
import type { ComposerMorphOrigin } from './composerGeometry';
import { RemoteTaskSuggestions } from '@/session/RemoteTaskSuggestions';
import { isTaskSuggestionsSyncPending, useRemoteTaskSuggestionsPresentation } from '@/session/useRemoteTaskSuggestionsPresentation';
import { countHomeSuggestionSessions, remoteTaskSuggestionsMode, type RemoteTaskSuggestionId } from '@/session/remoteTaskSuggestionsModel';
import { cacheRemoteResourceHome, readRemoteResourceSnapshot } from '@/device-link/remoteResourceCache';
import { canBrowseMobileHomeDevice } from '@/session/mobileHome';
import { useFocusEffect, useIsFocused, useRouter } from 'expo-router';
import { useHandheldVoiceKey } from '@/handheld/handheldMode';
import { createContext, useContext, Fragment, memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import {
  ActivityIndicator,
  Alert,
  Animated,
  AppState,
  Platform,
  Modal,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Pressable,
  ScrollView,
  SectionList,
  StyleSheet,
  View,
  useWindowDimensions,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from 'react-native';
import { Text } from '@/components/AppText';
import { DeviceLinkError, isSharedTaskPeer, SHARED_TASK_HOST_CHANNEL, type DeviceView, type PresenceSnapshot, type SharedTaskHostState } from '@cindy/device-link';
import { useSharedTasks } from '@/device-link/useSharedTasks';
import { indexOwnedSharedHomeSessions, splitSharedHomeGroup, type SharedHomeRole } from '@/session/sharedHomeGroup';
import {
  Archive,
  ArchiveRestore,
  Bell,
  BellOff,
  Check,
  ChevronDown,
  ChevronRight,
  CornerDownRight,
  Crown,
  Ellipsis,
  Folder,
  FolderOpen,
  FileText,
  Hammer,
  List,
  Menu,
  MessageCircle,
  Monitor,
  MonitorOff,
  MessagesSquare,
  Lock,
  Pin,
  RefreshCw,
  Search,
  Settings,
  SquarePen,
  Timer,
  UsersRound,
  X,
} from 'lucide-react-native';
import { Gesture, GestureDetector } from '@/platform/gestureHandler';
import Reanimated, { measure, runOnJS, useAnimatedReaction, useAnimatedRef, useAnimatedStyle, useSharedValue, type AnimatedRef, type SharedValue } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { useAuth } from '@/auth/AuthContext';
import { dismissStackToRoot } from '@/utils/navigationReset';
import { HomeTeammatesSection, useHomeTeammatesSectionContext } from './HomeTeammatesSection';
import {
  createMobileTeammateKeyResolver,
  groupHomeTeammateTasks,
  omitClaimedTeammateTasks,
} from './teammateWorkspaceTasks';
import { HomeRosterProvider } from './HomeRosterContext';
import { createDisclosureListCell, DisclosureGroupView, DisclosureItem, ListDisclosureScope, useDisclosurePrepare, useListDisclosureTransition } from './listDisclosureTransition';
import { DisclosureChevron, StatusSwap } from './listMotion';
import { useHomeMenuFadeTiming } from '@/session/homeMenuFadeTiming';
import {
  MainWindowActionButton,
  MainWindowActionGroup,
  MainWindowEmptyState,
  StatusDot,
} from '@/components/MobilePrimitives';
import { RemoteAccessGuide } from '@/components/RemoteAccessGuide';
import { DrawerUsage } from '@/widgets/UsageDashboard';
import { useMobileVoiceFloatingTopInset } from '@/voice-call/mobileVoiceCallStore';
import { HomeChromeDrawer } from '@/session/HomeChromeDrawer';
import { HomeConnectionAvatar } from '@/components/HomeConnectionAvatar';
import {
  resolveHomeAvatarConnection,
  resolveHomeAvatarNoticeState,
  type AvatarConnection,
} from './homeAvatarConnection';
import { TEAMMATE_COLLECTION_ID } from '@/session/useTeammateRoster';
import { AccountSwitcherSheet } from '@/session/AccountSwitcherSheet';
import { HomeChromeFrost } from '@/session/HomeChromeFrost';
import { HomeGlassMenuPanel, HomeMenuScrim } from '@/session/HomeGlassMenuPanel';
import { HomeHeaderGlassButton } from '@/session/HomeHeaderGlassButton';
import { useAdaptiveWindow } from '@/platform/AdaptiveWindowContext';
import { sessionPaneLayout } from './sessionPaneLayout';
import { sharedStatusRowTrailingReserve } from '@/platform/windowGeometry';
import { useBalancedTitle } from '@/platform/chrome/balancedTitle';
import { HomeSearchBar } from '@/session/HomeSearchBar';
import { HomeProjectMachineLabel, isHomeProjectMachineLabelVisible } from '@/session/HomeProjectMachineLabel';
import { buildHomeProjectMachineIdentities, type HomeProjectMachineIdentity } from '@/session/homeProjectMachineIdentity';
import { LinkedMobileDeviceIcon } from '@/device-link/MobileDeviceIcon';
import {
  recordMobileDeviceIconMetadata,
} from '@/device-link/mobileDeviceIconStore';
import { resolveMobileRowIdentity } from './mobileRowIdentity';
import { DeviceSectionContextHeader } from './DeviceSectionContextHeader';
import {
  HomeNativeStackHeader,
  usesNativeStackHeader,
} from '@/platform/chrome';
import {
  buildHomeDisplayPullDownActions,
  homeDisplayActionPatch,
  type HomeDisplayMenuState,
  type HomeDisplayPatch,
  homeScopeCollections,
  openHomeRemoteCollection,
} from '@/session/homeChromeMenus';
import { useConversationSearchFilterMenu } from '@/session/useConversationSearchFilterMenu';
import { HomeDisplayMenu } from '@/session/HomeDisplayMenu';
import type { NativePullDownAction } from '@/platform/chrome/NativePullDownMenu';
import {
  activeContentFilterCount,
  activeNarrowFilterCount,
  DEFAULT_HOME_TASK_INFO_FIELDS,
  isPluginHarnessKey,
  sessionHarnessKey,
  type HomeContentFilters,
  type HomePinnedView,
  type HomePinnedSort,
  DEFAULT_HOME_FILTERS,
  type HomeModeDisplayPreferences,
  type HomeProjectFilter,
  type HomeTeammateFilter,
} from '@/session/homeDisplaySettings';
import { applyHomeContentFilters, filterSharedHomeRows } from '@/session/homeContentFilters';
import { publishHomeTaskFilterMetadata } from '@/session/homeTaskFilterMetadata';
import {
  HomeRowDisplayContext,
  HomeSessionInfoMeta,
  useHomeRowDisplay,
  type HomeRowDisplay,
} from '@/session/HomeSessionInfoMeta';
import { buildMainWindowLayout } from '@/components/mainWindowLayout';
import { useScreenEdgePadding } from '@/components/screenEdgeInsets';
import { isAccessRevokedError } from '@/device-link/accessRevoked';
import { useDeviceLink } from '@/device-link/DeviceLinkContext';
import { createMobileMakerTransport } from '@/device-link/mobileMakerTransport';
import {
  hasActiveControlledReader,
  hasActiveDeviceReader,
  isPluginEngineSessionKind,
  prefetchControlledPluginEngineIcons,
  prefetchPluginEngineIcons,
  retainActiveControlledPluginEngineReader,
  retainActivePluginEngineReader,
  resolveCachedPluginEngine,
  usePluginEngineCacheVersion,
  usePluginEnginesInvalidationSignature,
} from './pluginEngines';
import {
  discoverRemoteHomeCollections,
  remoteResourceDiscoveryKey,
  remoteResourceDiscoveryTargets,
  type RemoteHomeCollection,
} from '@/device-link/remoteResources';
import {
  createEmptyDeviceIdentityCache,
  loadDeviceIdentityCache,
  reconcileDeviceIdentities,
  saveDeviceIdentityCache,
} from '@/device-link/deviceIdentityStore';
import { observeDirectoryBudgetExpiry, scheduleDirectoryBudgetRetirement, toDeviceListItems } from '@/device-link/devices';
import {
  collectFreshPresenceDeviceIds,
  createPresenceFreshnessTracker,
  deviceMirrorCleanupDisposition,
  markPresenceFresh,
  mergeDeviceViewsForStaleDirectory,
  mergeDeviceViewsWithFreshPresence,
  patchDeviceViewsWithPresence,
} from '@/device-link/presenceDevices';
import {
  connectionHealthCopy,
  describeRemoteError,
  formatRemoteError,
} from '@/device-link/remoteStatus';
import { useLocalNetworkStatus } from '@/device-link/localNetworkStatus';
import { withTransientRemoteRetry } from '@/device-link/remoteRetry';
import { ConnectionRecoveryProgress, ConnectionRejoinButton } from '@/components/ConnectionBanner';
import { useMobileDeviceRejoin } from '@/device-link/deviceRejoin';
import { ConnectionNoticeOverlay, useDelayedConnectionNotice } from '@/components/ConnectionNoticeOverlay';
import { isBlockingConnectionIssue, isOptimisticConnectionError, resolveConnectionBannerVisibility, resolveConnectionBannerSyncActionVisibility, resolveHomeConnectionFeedback, resolveHomeDeviceDisconnected, type HomeConnectionError, type HomeDeviceFailure } from '@/components/connectionBannerVisibility';
import { QuietSyncIndicator } from '@/components/QuietSyncIndicator';
import { runIndependentSnapshotReads } from '@/device-link/sessionSnapshotSingleFlight';
import { revokedDevicesStore, useRevokedDevices } from '@/device-link/revokedDevicesStore';
import { useUnresponsiveDevices } from '@/device-link/unresponsiveDevicesStore';
import {
  applyRemoteScheduleTimingsToIndex,
  remoteScheduleEventStore,
  useRemoteScheduleMirrorInvalidations,
} from '@/scheduler/remoteScheduleEvents';
import { ConversationSearchFilterSheet } from '@/session/ConversationSearchFilterSheet';
import {
  conversationSearchAllowsLocalWrites,
  conversationSearchOriginsFromDeviceModels,
  listConversationSearchProjects,
  shouldReplaceListWithSearchResults,
} from '@/session/conversationSearch';
import { useConversationSearch } from '@/session/useConversationSearch';
import { hydrateRemoteProjectAliases, refreshRemoteProjectAliases, remoteProjectAliasesSnapshot, useRemoteProjectAliases } from '@/session/remoteProjectAliases';
import {
  HOST_PROJECT_SETTINGS_VERSION_NOTIFICATIONS_MUTED,
  PROJECT_ALIASES_GET_CHANNEL,
  PROJECT_SETTINGS_SET_CHANNEL,
  resolveProjectNotificationsMuted,
} from '@cindy/maker-shared/project-alias-sync';
import {
  buildMobileHomePresentation,
  excludeOrcaWorkerSessions,
  mobileHomeSessionItems,
  type MobileHomeDeviceFilterItem,
  type MobileHomeProjectGroup,
} from '@/session/mobileHome';
import {
  advanceCurrentViewedPriorityHold,
  advanceViewedPriorityHold,
  collectHomePriorityContext,
  collectInboxHomePriorityContext,
  holdViewedPriorityRank,
  homeViewedPriorityHold,
  type HomeListSortBy,
  type HomeStatusFilter,
} from '@/session/homeListPriority';
import {
  buildHomeProjectChildOffsets,
  resolveHomeProjectChildAnchor,
  resolveHomeProjectChildWindow,
  shouldWindowHomeProjectChildren,
} from '@/session/homeProjectChildWindow';
import {
  projectDropIndexFromY,
  reorderVisibleProjectByDropIndex,
  resolveVirtualizedDropIndex,
  snapshotManualProjectOrder,
  type HomeProjectOrder,
} from '@/session/homeProjectOrder';
import {
  applyHostProjectOrder,
  controllerKeysFromHost,
  fetchHostProjectOrder,
  rememberRemoteProjectOrderStamp,
  subscribeRemoteProjectOrderChanged,
  startHostProjectOrderLoad,
} from '@/session/remoteProjectOrder';
import {
  getActiveOrcaWorkersForLead,
  indexActiveOrcaWorkersByLead,
  orcaLeadSessionKey,
} from '@cindy/maker-shared/orca-team';
import {
  createProjectOrderFetchFence,
  isHostProjectOrderReachable,
  projectOrderWriteLedger,
  resolveDisplayedProjectOrder,
  resolveProjectOrderWriteScope,
  UNAVAILABLE_PROJECT_ORDER_SNAPSHOT,
  type SyncedProjectOrderSnapshot,
} from '@cindy/maker-shared/project-order-sync';
import {
  buildHomeSections,
  movePinnedItem,
  orderedPinnedItems,
  reorderPinnedItemByDropIndex,
  homeRowsShareRenderData,
  homeRowBefore,
  isFolderHomeRow,
  type HomeRow,
  type HomeSection,
} from '@/session/homeSections';
import {
  readHomeCollapsePreferences,
  readHomeViewPreferences,
  saveHomeCollapsePreferences,
  saveHomeViewPreferences as persistHomeViewPreferences,
  type HomeCollapsePreferences,
  type HomeTeammatesViewMode,
  type HomeViewPreferencePatch,
  type HomeViewPreferences,
} from '@/session/homeViewPreferenceStore';
import { homeNavigationOwner, useHomeMode } from '@/session/useHomeMode';
import {
  getCachedHomeListState,
  rememberHomeDisplayOrder,
  scheduleHomeListSnapshotPersist,
} from '@/session/mobileHomeListCache';
import { startBoundedStartupRead } from '@/session/mobileHomeStartup';
import {
  createHomeHydrateRerunTracker,
  diffHomeDeviceSyncScope,
  HomeDeviceSyncLimiter,
  readHomeSessionList,
  resolveHomeDeviceSyncIds,
  runHomeDeviceSyncBatch,
} from '@/session/homeDeviceSync';
import { createHomeListFreshness, planHomeListFocusReturn } from '@/session/homeListFreshness';
import { serializeNewSessionDeviceOptions } from '@/session/newSession';
import {
  buildRemoteSessionCardPreview,
  getRemoteSessionPreviewCollapse,
  toRemoteSessionListItem,
  type RemoteAutomationSessionGroup,
  type RemoteSessionListItem,
  type RemoteSessionLiveActivity,
  type RemoteSessionScheduleInfo,
  type RemoteSessionStatusFilter,
} from '@/session/sessionList';
import {
  RemoteSessionStoreSubscriptionGate,
  remoteSessionStore,
  useRemoteHomeStatusVersion,
  useRemoteMessageVersion,
  useRemoteSessionMessagePreview,
  useRemoteHomeSessions,
  useSessionRunning,
} from '@/session/remoteSessionStore';
import { mapContentEqual } from '@/utils/valueEquality';
import { homeRowPropsEqual } from './homeRowPropsEqual';
import { useStableValue } from '@/utils/useStableValue';
import { useMinuteNow } from '@/utils/useMinuteNow';
import { automationGroupPreview } from '@/session/automationGroupPreview';
import {
  clearConfirmedScheduleRunReads,
  getScheduleIndexInvalidationVersion,
  invalidateOfflineScheduleIndexFailureFor,
  invalidateRunningSessionScheduleEntries,
  invalidateScheduleIndexForDevice,
  loadDeviceSessionScheduleIndex,
  replaceSessionScheduleIndexEntries,
} from '@/session/scheduleIndex';
import { createScheduleIndexDeferRegistry } from '@/session/scheduleIndexDefer';
import {
  latestMobileSessionRow,
  resolveMobileCollapsedGroupStatus,
  resolveMobileSessionRowRightSlots,
  resolveMobileSessionRowStatus,
} from '@/session/sessionRightStatus';
import { SessionRightSpinner } from '@/session/SessionRightSpinner';
import { AutomationTimerIcon } from '@/session/AutomationTimerIcon';
import { RenameSessionModal } from '@/session/RenameSessionModal';
import { SessionOptionsPresenter } from '@/session/SessionOptionsExpoSheet';
import { SwipeableSessionRow, type SessionSwipeControls } from '@/session/SwipeableSessionRow';
import { TaskCreatorMark, TaskFollowMark, taskFollowerNames, useTaskFollowers } from '@/session/TaskFollowMark';
import { createSwipeRowRegistry, sessionOptionsInboxMode, type SessionOptionsContext } from '@/session/swipeRowRegistry';
import {
  clearMobileOfflineInboxIntentsForDevice,
  getMobileOfflineInboxIntent,
  getMobileOfflineInboxIntentsForDevice,
  hydrateMobileOfflineInboxIntents,
  isOfflineInboxTransientError,
  removeMobileOfflineInboxIntent,
  replayMobileOfflineInboxIntentsForDevice,
  subscribeMobileOfflineInboxIntents,
} from '@/session/offlineInboxIntents';
import { normalizeScheduleList } from '@/scheduler/scheduleModel';
import { isWorktreeChannelNotAllowedError } from '@/session/newSessionWorktree';
import { markSessionScheduleRunsRead } from '@/session/scheduleRunRead';
import { sessionMayHaveScheduleRuns } from '@/session/scheduleIndex';
import type { OfflineInboxReplayRejectReason } from '@cindy/maker-shared/offline-inbox-intent';
import { useSessionListActions } from '@/session/useSessionListActions';
import { useModalFadeLifecycle } from '@/session/useModalFadeLifecycle';
import type { RemoteSession } from '@/session/types';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, iconSize, iconStroke, lineHeight, motionDuration, navigationChrome, radius, spacing, typeScale } from '@/theme/tokens';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { HomePullRefreshControl } from './HomePullRefreshControl';

const LIST_LIMIT = 200;
// Keep the device-link channel responsive while All Sessions hydrates several
// computers. This does not change the 200-row server limit; it only bounds the
// number of device snapshots processed at once.
const HOME_DEVICE_HYDRATE_CONCURRENCY = 2;
const EMPTY_DEVICES: DeviceView[] = [];
// 项目组与自动化组展开后的子列表共用同一个预览限量(设备详情页也 import 复用,避免两处漂移)。
export const PROJECT_PREVIEW_LIMIT = 5;
const PROJECT_CHILD_WINDOW_THRESHOLD = 20;
const PROJECT_CHILD_WINDOW_SIZE = 15;
const PROJECT_CHILD_WINDOW_OVERSCAN = 4;
const PROJECT_CHILD_WINDOW_SHIFT = 4;
const HOME_LIST_INITIAL_RENDER_COUNT = 12;
// 首页列表的 cell:分组展开 / 收起与行的归档、置顶移位共用同一套过渡。
const HomeListCell = createDisclosureListCell();
const HOME_LIST_RENDER_BATCH_SIZE = 12;
const HOME_LIST_WINDOW_SIZE = 5;
const HOME_PROJECT_HEADER_HEIGHT = 56;
const HOME_AUTOMATION_VIEW_ALL_ROW_HEIGHT = 54;
const HOME_SESSION_ROW_HEIGHT = 70;
const HOME_SESSION_SINGLE_LINE_ROW_HEIGHT = 52;
// 自动化组行标题后展开箭头的点击区边长(移动端点击目标 ≥44×44)。
const GROUP_CHEVRON_HIT_SIZE = 44;
// 与 HomeListVisuals sessionTitleRow 的固定高度一致。
const SESSION_TITLE_ROW_HEIGHT = 26;
const CINDY_LIST_GUTTER = 20;
const CINDY_LIST_FAB_BOTTOM = 45;
const HOME_HEADER_MIN_HEIGHT = 48;
/**
 * 新建钮不在系统栏时的列表底部滚动余量:给右下浮动新建钮让出最后一行。
 * 新建钮坐在输入框静止底线上(安全区 + 8,55 圆钮,顶边约安全区 + 63),
 * 沿用历史取值 83,最后一行与圆钮之间留约 20pt。
 */
const LEGACY_HOME_LIST_BOTTOM_RESERVE = 83;
/** 「查看全部」对齐会话标题（行内边距 + 图标位 + 间距）。 */
const HOME_VIEW_ALL_INSET = 48;
/** 连接提示条同步按钮的视觉尺寸;命中区用 hitSlop 补到 navigationChrome.target(44)。 */
const CONNECTION_ICON_BUTTON_SIZE = 28;
const AnimatedPressable = Animated.createAnimatedComponent(Pressable);

function showsHomeSessionScheduleIcon(item: RemoteSessionListItem, showAutomation: boolean): boolean {
  return showAutomation && (!!item.scheduleInfo || item.session.source === 'scheduler');
}

function estimateHomeSessionRowHeight(item: RemoteSessionListItem, textMode: boolean, showAutomation: boolean): number {
  // 文字形态整行单行(预览与次级标记并到标题行),与 HomeSessionRow 同口径。
  if (textMode) return HOME_SESSION_SINGLE_LINE_ROW_HEIGHT;
  const running = remoteSessionStore.isSessionRunning(item.session.id)
    || item.scheduleInfo?.running === true
    || item.liveActivity?.phase === 'running';
  const hasPreview = item.automationGroup != null
    || showsHomeSessionScheduleIcon(item, showAutomation)
    || !!buildRemoteSessionCardPreview(item, { running })?.trim();
  return hasPreview ? HOME_SESSION_ROW_HEIGHT : HOME_SESSION_SINGLE_LINE_ROW_HEIGHT;
}

function estimateHomeProjectChildHeight(
  item: RemoteSessionListItem,
  expandedAutomationGroups: ReadonlySet<string>,
  textMode: boolean,
  showAutomation: boolean,
): number {
  const rowHeight = estimateHomeSessionRowHeight(item, textMode, showAutomation);
  const group = item.automationGroup;
  if (!group || !expandedAutomationGroups.has(group.key)) return rowHeight;
  const { visibleItems, hiddenCount } = getRemoteSessionPreviewCollapse(group.items, {
    limit: PROJECT_PREVIEW_LIMIT,
    isSessionRunning: (sessionId) => remoteSessionStore.isSessionRunning(sessionId),
  });
  const childrenHeight = visibleItems.reduce(
    (height, child) => height + estimateHomeSessionRowHeight(child, textMode, showAutomation),
    0,
  );
  return rowHeight
    + childrenHeight
    + (hiddenCount > 0 ? HOME_AUTOMATION_VIEW_ALL_ROW_HEIGHT : 0);
}

type RemoteListStatusFilter = Extract<RemoteSessionStatusFilter, 'active' | 'archived' | 'all'>;
type HomeDeviceConnectionState = 'idle' | 'syncing' | 'failed';
const EMPTY_INBOX_COLLAPSED: ReadonlySet<string> = new Set();

type ProjectHeaderLayout = { height: number; key: string; y: number };

type ProjectDragSession = {
  count: number;
  height: number;
  hoverIndex: number;
  key: string;
  layouts: ProjectHeaderLayout[];
  visibleKeys: string[];
  originY: number;
  rootY: number;
  title: string;
  width: number;
  x: number;
};

type PinnedDragSession = {
  height: number;
  hoverIndex: number;
  key: string;
  layouts: ProjectHeaderLayout[];
  visibleItems: readonly RemoteSessionListItem[];
  visibleKeys: string[];
  originY: number;
  rootY: number;
  title: string;
  width: number;
  x: number;
};
type HydrateDeviceSessionsResult = {
  failure: HomeDeviceFailure | null;
  needsRerun?: boolean;
  offline: boolean;
  superseded: boolean;
};

type HomeHydrateInFlightEntry = {
  accountGeneration: number;
  device: DeviceView;
  homeSyncGeneration: number;
  promise: Promise<HydrateDeviceSessionsResult>;
  rerunRequested: boolean;
};

type HydrateDeviceSessions = (
  device: DeviceView,
  expectedAccountGeneration?: number,
  options?: { trailingIfInFlight?: boolean; mutationRerun?: boolean },
) => Promise<HydrateDeviceSessionsResult>;

class HomeSyncScopeSupersededError extends Error {
  constructor() {
    super('Home sync scope superseded');
    this.name = 'HomeSyncScopeSupersededError';
  }
}

export interface MobileHomeProps {
  active?: boolean;
  /** The same Home surface, constrained by its host rather than the screen width. */
  width?: number;
  currentSessionId?: string;
  newSessionInSystemBar?: boolean;
  /** Temporary drawers put New task in their own header instead of floating over the short list. */
  newSessionInHeader?: boolean;
  onSelectSession?: (item: RemoteSessionListItem) => void;
  runNavigation?: (action: () => void) => void;
  newSessionActionRef?: MutableRefObject<(() => void) | null>;
  sessionRemovalBridgeRef?: MutableRefObject<SidebarSessionRemovalBridge>;
}
const ActiveHomeSession = createContext<string | undefined>(undefined);
/** Nested automation rows share their owning list's scroll invalidation. */
export const HomeListViewportContext = createContext<{
  scrollY: SharedValue<number>;
  viewportHeight: number;
} | null>(null);

/**
 * 「最近活跃」筛选用的粗粒度时钟:只在该筛选开启且首页可见时每 5 分钟前进一次
 * (筛选按天截断,分钟级精度没有意义,也避免每分钟重建整张列表);开启或回到首页时立即对时。
 * 关闭时返回 0,调用方在重新计算时取当下时间,且不会因时钟单独触发重算。
 */
const HOME_FILTER_CLOCK_MS = 5 * 60 * 1000;
function useHomeFilterClock(enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), HOME_FILTER_CLOCK_MS);
    return () => clearInterval(timer);
  }, [enabled]);
  return enabled ? now : 0;
}

export function MobileHome(props: MobileHomeProps) {
  const screenFocused = useIsFocused();
  const { accountGeneration } = useAuth();
  return <AnimationVisibilityProvider visible={screenFocused && props.active !== false}>
    <RemoteSessionStoreSubscriptionGate enabled={screenFocused}>
      <ActiveHomeSession.Provider value={props.currentSessionId}>
        <HomeRosterProvider key={accountGeneration}>
          <HomeScreenContent {...props} />
        </HomeRosterProvider>
      </ActiveHomeSession.Provider>
    </RemoteSessionStoreSubscriptionGate>
  </AnimationVisibilityProvider>;
}

function HomeScreenContent({ active = true, width, newSessionInSystemBar = false, newSessionInHeader = false, currentSessionId, onSelectSession, runNavigation, newSessionActionRef, sessionRemovalBridgeRef }: MobileHomeProps) {
  const ownedSharedTasks = useSharedTasks();
  // The retained page and its visible sidebar must never release each other's subscriptions.
  const HOME_LIST_SUBSCRIPTION_OWNER = `device-list:${useId()}`;
  const embedded = width !== undefined;
  const listWallpaper = useWallpaper(embedded ? 'effective' : 'app');
  const homeGeometry = useAdaptiveWindow();
  const residentList = useResidentHomeList(embedded);
  // Captured here: Android draws the list above the route, outside its roster and navigation context.
  const teammatesSectionContext = useHomeTeammatesSectionContext();
  // Bumped by a manual home refresh so the teammate section also re-reads its cloud companions.
  const [teammatesRefreshKey, setTeammatesRefreshKey] = useState(0);
  const activeHomeSession = useContext(ActiveHomeSession);
  const rememberTask = rememberRecentTask;
  const viewSession = getHomeViewSession();
  const [restoredView] = useState(() => viewSession.has('preferencesHydrated'));
  const routeFocused = useIsFocused();
  // The task mirror also feeds navigation while the teammate pane is visible.
  // Only read/sync work stays active; native headers and list presentation remain pane-scoped.
  const screenFocused = routeFocused;
  const network = useLocalNetworkStatus();
  const screenFocusedRef = useRef(screenFocused);
  screenFocusedRef.current = screenFocused;
  const styles = useHomeStyles(embedded ? 'effective' : 'app');
  const { colors, mode } = useTheme();
  const { t, i18n: i18nInstance } = useTranslation();
  // 项目筛选按账号身份存取(项目 key 跨账号无效);其余视图偏好仍按设备共用。
  const { user: preferenceUser } = useAuth();
  const preferenceOwner = homeNavigationOwner(preferenceUser);
  const preferenceOwnerRef = useRef(preferenceOwner);
  preferenceOwnerRef.current = preferenceOwner;
  const saveHomeViewPreferences = useCallback((
    patch: Omit<HomeViewPreferencePatch, 'projectFilter' | 'teammateFilter' | 'pluginFilter'> & {
      projectFilter?: HomeProjectFilter; teammateFilter?: HomeTeammateFilter; pluginFilter?: PluginSessionFilter;
    },
    filterMode: 'tasks' | 'inbox' = 'tasks',
  ) => {
    const owner = getMobileAuthOwner();
    const { projectFilter, teammateFilter, pluginFilter, ...rest } = patch;
    const stored: HomeViewPreferencePatch = { ...rest,
      ...(projectFilter === undefined ? {} : { projectFilter: { owner: preferenceOwnerRef.current, value: projectFilter } }),
      ...(teammateFilter === undefined ? {} : { teammateFilter: { owner: preferenceOwnerRef.current, value: teammateFilter } }),
      ...(pluginFilter === undefined ? {} : { pluginFilter: { owner: preferenceOwnerRef.current, value: pluginFilter } }),
    };
    return persistHomeViewPreferences(stored, filterMode).catch(() => {
      if (isMobileAuthOwnerCurrent(owner)) {
        Alert.alert(t('devices.list.alert.actionFailed'), t('models.unified.saveFailed'));
      }
    });
  }, [t]);
  // 分组收起/展开按账号落盘;写失败只意味着下次启动显示旧状态,不打断操作。
  // 「已手动操作」按字段记在视图会话上,常驻首页与侧栏两个实例共用:迟到的恢复只跳过
  // 用户动过的那一类分组,其余分组照常恢复。
  const saveHomeCollapse = useCallback((patch: HomeCollapsePreferences) => {
    viewSession.write('collapseTouchedFields', [
      ...new Set([...viewSession.read<string[]>('collapseTouchedFields', []), ...Object.keys(patch)]),
    ]);
    void saveHomeCollapsePreferences(preferenceOwnerRef.current, patch).catch(() => undefined);
  }, [viewSession]);
  const [sharedCollapsed, setSharedCollapsed] = useRetainedHomeState(viewSession, 'sharedCollapsed', false,
    (next) => saveHomeCollapse({ sharedCollapsed: next }));
  // 所有前进导航(进会话 / 新建 / 设置 / 组页面)统一走守卫 push:列表卡顿时的
  // 连点会各自触发一次裸 push,把同一页压进栈 N 层(返回也要 N 次)。
  const sidebarNavigation = embedded || sessionPaneLayout(homeGeometry).persistent;
  const guardedPush = useTaskListNavigation({ sidebar: sidebarNavigation, runNavigation });
  const navigationHost = useRef({ onSelectSession });
  navigationHost.current = { onSelectSession };
  const router = useRouter();
  const { width: windowWidth, height: screenHeight } = useWindowDimensions();
  const screenWidth = width ?? windowWidth;
  const auth = useAuth();
  const { accountGeneration, deviceId: selfDeviceId, user } = auth;
  // 首页列表持久缓存按账号键控(401 掉线换号不串数据);首页仅登录后可达,user 理应非空。
  const homeCacheUserId = user?.id ?? '';
  const {
    availabilityVersion,
    connectionEpoch,
    connectionIssue,
    getConnectionState,
    getDeviceConnections,
    getPresenceAvailability,
    invoke,
    lastPresenceBatch,
    lastPresenceSnapshot,
    presenceVersion,
    recoveringDeviceIds,
    readDeviceList,
    rosterVersion = 0,
    status,
    subscribe,
    unsubscribe,
  } = useDeviceLink();
  const availabilityPresenceVersion = availabilityVersion ?? presenceVersion;
  const revokedDevices = useRevokedDevices();
  const sessions = useRemoteHomeSessions();
  const projectAliases = useRemoteProjectAliases();
  const syncInFlightRef = useRef<Promise<void> | null>(null);
  const syncQueuedRef = useRef<{ visible?: boolean } | null>(null);
  const loadHomeRef = useRef<(options?: { visible?: boolean }) => Promise<void>>(async () => undefined);
  const homeLiveActivityIndexRef = useRef(new Map<string, RemoteSessionLiveActivity>());
  const devicesRef = useRef<DeviceView[]>([]);
  const directoryBudgetRef = useRef<{
    token: number;
    owner: number;
    timer: ReturnType<typeof setTimeout> | null;
    expired: boolean;
    retired: boolean;
    retireScheduled: boolean;
    wallUntil?: number;
    monoUntil?: number;
  }>({ token: 0, owner: accountGeneration, timer: null, expired: false, retired: false, retireScheduled: false });
  const rosterVersionRef = useRef(rosterVersion);
  rosterVersionRef.current = rosterVersion;
  // HomeScreen stays mounted while switching saved accounts. Keep an owner generation beside every
  // local projection so requests started by the previous account cannot repopulate the new screen.
  const homeAccountGenerationRef = useRef(accountGeneration);
  homeAccountGenerationRef.current = accountGeneration;
  // schedule-index hydration 延后任务登记表(按设备 id 索引):为同一设备注册新延后任务前取消上一轮
  // pending 的,避免 800ms 窗口内多次 hydrate 时较早回调用旧快照覆盖新状态(并发覆盖竞态);卸载时 cancelAll。
  const scheduleIndexDeferRegistryRef = useRef(createScheduleIndexDeferRegistry());
  const scheduleEventVersionsRef = useRef(new Map<string, number>());
  // Home 只拥有当前显示范围内的 `sessions` topic。target 包含已领取但仍在共享
  // 六路队列中等待的设备；owned 只包含已经真正调用 subscribe 的设备。两者必须
  // 分开，否则切换范围会为尚未订阅的排队设备发出一批无意义 unsubscribe。
  const homeSyncTargetDeviceIdsRef = useRef(new Set<string>());
  const homeListOwnedDeviceIdsRef = useRef(new Set<string>());
  // Per-device generation fences A → B → A scope switches. Membership alone is not
  // sufficient: an old A request may settle after A has been reacquired and must not
  // overwrite the newer snapshot or release the newer owner's subscription.
  const homeSyncGenerationByDeviceRef = useRef(new Map<string, number>());
  const offlineReplayReadyDevicesRef = useRef(
    new Map<string, { accountGeneration: number; homeSyncGeneration: number }>(),
  );
  // Reconnect rehydrate, presence recovery and Home refresh can all request the same device
  // at once. Share one authoritative list pull per device + scope generation.
  const homeHydrateInFlightByDeviceRef = useRef(new Map<string, HomeHydrateInFlightEntry>());
  const homeHydrateRerunTrackerRef = useRef(createHomeHydrateRerunTracker());
  // Home 被其它页面盖住时继续持有 `sessions` 订阅、接收增量补丁；回到首页只重拉
  // 「可能漏了推送」的设备（判据见 homeListFreshness），不再每次整份重拉所有电脑。
  const homeListFreshnessRef = useRef(createHomeListFreshness());
  // 最近一次离开首页的时刻；null = 当前在首页（或尚未离开过）。
  const homeBlurredAtRef = useRef<number | null>(null);
  // 待完成的整轮重拉（含设备清单），由 startSilentHomeSync 统一登记。值是请求序号，只有在它
  // 之后开始的 loadHome 整轮成功提交才清除；失败、失焦退出或被跳过时保留，下次回首页仍整轮重拉。
  const homeFullReloadOnFocusRef = useRef<number | null>(null);
  const homeFullReloadSeqRef = useRef(0);
  const requestHomeFullReload = useCallback(() => {
    homeFullReloadOnFocusRef.current = ++homeFullReloadSeqRef.current;
  }, []);
  // 自动化角标待补刷的设备：首页被盖住时收到事件、或刷新被失焦跳过／结果被丢弃。值是登记
  // 序号，只有同一序号的刷新成功应用后才清除；回首页只刷新这些设备。
  const homeScheduleIndexDirtyRef = useRef(new Map<string, number>());
  const homeScheduleIndexDirtySeqRef = useRef(0);
  const markHomeScheduleIndexDirty = useCallback((deviceId: string) => {
    const seq = ++homeScheduleIndexDirtySeqRef.current;
    homeScheduleIndexDirtyRef.current.set(deviceId, seq);
    return seq;
  }, []);
  const homeSyncRowsRef = useRef<ReturnType<typeof toDeviceListItems<DeviceView>>>([]);
  const hydrateDeviceSessionsRef = useRef<HydrateDeviceSessions>(async () => ({
    failure: null,
    offline: false,
    superseded: true,
  }));
  const homeDeviceSyncLimiterRef = useRef(new HomeDeviceSyncLimiter());
  const deviceIdentityCacheRef = useRef(createEmptyDeviceIdentityCache());
  // A timed-out SecureStore read may still complete. Do not persist an empty/rebuilt
  // cache until that read settles and its stored identities have been reapplied.
  const deviceIdentityCachePersistReadyRef = useRef(false);
  const deviceIdentityCachePersistPendingRef = useRef(false);
  // presence 补丁新鲜度:loadHome 用它判断哪些设备在 REST 快照发起后又收到过 presence-changed,
  // 避免用过期快照把它们改回离线(否则出现「会话都同步出来了、新建对话按钮却灰着」的卡死态)。
  const presenceFreshnessRef = useRef(createPresenceFreshnessTracker());
  // 最近一次已登记 freshness 的快照对象:presence effect 因其它依赖变化重跑时,旧快照不能再算「新」。
  const lastPresenceSnapshotProcessedRef = useRef<PresenceSnapshot | null>(null);
  const lastPresenceBatchProcessedRef = useRef<readonly PresenceSnapshot[] | null>(null);
  // loadHome 完成时刻的 ref 镜像:首页列表缓存的种入回调用它判断「fresh 是否已先到」,
  // 避免极端竞态下(AsyncStorage 比整轮 loadHome 还慢)用缓存复活已被 removeDevice 清掉的 shard。
  const lastSyncedAtRef = useRef<number | null>(null);
  const [devices, setDevices] = useState<DeviceView[]>([]);
  const [directoryAuthoritative, setDirectoryAuthoritative] = useState(false);
  const [deviceRosterState, setDeviceRosterState] = useState<HomeDeviceRosterState>('none');
  const deviceRosterStateRef = useRef<HomeDeviceRosterState>('none');
  deviceRosterStateRef.current = deviceRosterState;
  const [deviceIdentityCacheReady, setDeviceIdentityCacheReady] = useState(false);
  // 首页列表缓存(设备+会话快照)是否已尝试种入:首次 loadHome 等它先落地,保证「先画缓存、
  // fresh 回来再覆盖」的顺序确定性(规则 7),缓存为空时该状态同样置 true、行为与现状一致。
  const [homeListCacheHydrated, setHomeListCacheHydrated] = useState(false);
  // 首次网络同步必须等设备筛选偏好恢复，否则单机用户会先按默认“全部”拉一轮所有电脑。
  const [homeViewPreferencesHydrated, setHomeViewPreferencesHydrated] = useState(restoredView);
  const [refreshing, setRefreshing] = useState(false);
  const [homeAppActive, setHomeAppActive] = useState(AppState.currentState === 'active');
  const [homeAppBackgrounded, setHomeAppBackgrounded] = useState(AppState.currentState === 'background');
  const displayOrderScopeRef = useRef('');
  const [displayOrderSeed, setDisplayOrderSeed] = useState<HomeDisplayOrder | null>(null);
  const [displayOrderRevision, setDisplayOrderRevision] = useRetainedHomeState(viewSession, 'displayOrderRevision', 0);
  const resetDisplayOrder = useCallback(() => setDisplayOrderRevision(value => value + 1), [setDisplayOrderRevision]);
  const [error, setError] = useState<HomeConnectionError>(null);
  const [homeDirectoryRetryAttempt, setHomeDirectoryRetryAttempt] = useState(0);
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  const clearDirectoryBudget = useCallback(() => {
    const budget = directoryBudgetRef.current;
    if (budget.timer !== null) clearTimeout(budget.timer);
    budget.timer = null;
    budget.token += 1;
    budget.expired = false;
    budget.retired = false;
    budget.retireScheduled = false;
    budget.wallUntil = undefined;
    budget.monoUntil = undefined;
  }, []);
  const retireDirectoryBudget = useCallback((token: number, owner: number) => {
    const budget = directoryBudgetRef.current;
    if (budget.token !== token || homeAccountGenerationRef.current !== owner) return;
    if (budget.retired) return;
    budget.retired = true;
    budget.expired = true;
    budget.timer = null;
    // Expiry is unknown, not a confirmed removal. Hide the mounted rows and let
    // the normal read path revalidate; do not run ghost/mirror cleanup here.
    devicesRef.current = [];
    setDevices([]);
    setDirectoryAuthoritative(false);
    if (homeDeviceRosterPublisher.shouldClearRoster(
      owner,
      HOME_LIST_SUBSCRIPTION_OWNER,
      deviceRosterStateRef.current,
      screenFocusedRef.current,
    )) {
      homeDeviceRosterPublisher.claim(owner, HOME_LIST_SUBSCRIPTION_OWNER);
      deviceRosterStateRef.current = 'cleared';
      setDeviceRosterState('cleared');
    } else {
      deviceRosterStateRef.current = 'none';
      setDeviceRosterState('none');
    }
    lastSyncedAtRef.current = null;
    setLastSyncedAt(null);
    setRefreshing(true);
    void loadHomeRef.current({ visible: true });
  }, [HOME_LIST_SUBSCRIPTION_OWNER]);
  const armDirectoryBudget = useCallback((requestedAt: { wall: number; mono: number }, remainingMs: number,
    authoritative: boolean) => {
    const wasExpired = directoryBudgetRef.current.expired;
    clearDirectoryBudget();
    const budget = directoryBudgetRef.current;
    budget.owner = accountGeneration;
    budget.wallUntil = requestedAt.wall + remainingMs;
    budget.monoUntil = requestedAt.mono + remainingMs;
    const { token, owner } = budget;
    const remaining = Math.min(budget.wallUntil - Date.now(), budget.monoUntil - performance.now());
    // A stale fallback cannot revive an already-expired source; an explicit
    // zero is expired on arrival, never a legacy "no stamp" row.
    if (!(remainingMs > 0) || remaining <= 0 || (!authoritative && wasExpired)) {
      budget.expired = true;
      budget.timer = setTimeout(() => retireDirectoryBudget(token, owner), 0);
      return budget.token;
    }
    budget.timer = setTimeout(() => retireDirectoryBudget(token, owner), remaining);
    return budget.token;
  }, [accountGeneration, clearDirectoryBudget, retireDirectoryBudget]);
  useEffect(() => () => clearDirectoryBudget(), [clearDirectoryBudget]);
  const [selectedDeviceId, setSelectedDeviceId] = useRetainedHomeState<string | null>(viewSession, 'selectedDeviceId', null);
  const [remoteHomeCollections, setRemoteHomeCollections] = useState<RemoteHomeCollection[]>([]);
  const [resourceCacheAccount, setResourceCacheAccount] = useState<number | null>(null);
  const remoteHomeCollectionsRef = useRef<RemoteHomeCollection[]>([]);
  remoteHomeCollectionsRef.current = remoteHomeCollections;
  const selectedDeviceIdRef = useRef<string | null>(selectedDeviceId);
  // Hidden task pane synchronizes every host for its destination badge, independent of UI filters.
  selectedDeviceIdRef.current = active ? selectedDeviceId : null;
  const [searchOpen, setSearchOpen] = useRetainedHomeState(viewSession, 'searchOpen', false);
  const [searchFilterOpen, setSearchFilterOpen] = useState(false);
  // 恢复偏好时暂存的设备名:设备列表尚未同步回来前表头用它兜底,避免显示成占位文案。
  const [restoredDeviceName, setRestoredDeviceName] = useRetainedHomeState<string | null>(viewSession, 'restoredDeviceName', null);
  // 用户已手动切换过筛选/分组后,迟到的偏好恢复不再覆盖用户操作。
  const viewPrefsTouchedRef = useRef(false);
  const leftHomeForSessionRef = useRef(false);
  // 恢复自偏好的设备选择还没做过首次同步后的可用性校验(一次性,校验后或用户手动选择后清掉)。
  const restoredSelectionUnvalidatedRef = useRef(false);
  const [deviceMenuOpen, setDeviceMenuOpen] = useState(false);
  const [chromeMenuOpen, setChromeMenuOpen] = useState(false);
  const [accountSwitcherOpen, setAccountSwitcherOpen] = useState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  // 菜单关闭动画完成(Modal 卸载)后要执行的动作。iOS 上两个兄弟 Modal 重叠时,第二个 Modal
  // 是叠在菜单 Modal 的 VC 上 present 的,菜单淡出后卸载会把它连带 dismiss 掉——所以从菜单里
  // 打开账号切换 / 撤销授权弹窗必须等菜单完全卸载(onClosed)后再挂载,不能同一帧直接 set。
  const pendingMenuActionRef = useRef<(() => void) | null>(null);
  const pendingAccountSwitcherActionRef = useRef<(() => void) | null>(null);
  // 分组展开 / 收起与行的归档、置顶移位统一走 disclosure.run:先挂上布局动画再改状态。
  const disclosure = useListDisclosureTransition();
  const runDisclosure = disclosure.run;
  const prepareListDisclosure = disclosure.prepare;
  const animateListChange = useCallback((apply: () => void) => runDisclosure(apply, { nested: true }), [runDisclosure]);
  // Read by inbox Done, which runs after render; the index and mode are declared further below.
  const scheduleIndexRef = useRef<ReadonlyMap<string, RemoteSessionScheduleInfo>>(new Map());
  const taskListModeRef = useRef<'tasks' | 'inbox'>('tasks');
  const unresponsiveDevicesRef = useRef<ReadonlySet<string>>(new Set());
  const orcaLeadFollowingKeysRef = useRef<ReadonlySet<string>>(new Set());
  const {
    snoozeSessionTarget, confirmSnooze, closeSnooze, handleSnoozeClosed,
    actionSheetSession,
    actionSheetContext,
    allowMenuAiRename, allowMenuFork, aiRenameBusy, generateAiRename,
    archiveSession,
    closeRenameSession,
    confirmRenameSession,
    handleSessionSheetAction,
    handleSessionSheetClosed,
    renameSessionDraft,
    renameSessionTarget,
    sessionSwipeControls,
    setActionSheetSession,
    setRenameSessionDraft,
    showSessionOptions,
    swipeRegistry,
    toggleSessionPinned,
  } = useSessionListActions({
    animateListChange,
    forkNavigation: screenFocused && active ? {
      scope: JSON.stringify([selectedDeviceId, currentSessionId]),
      open: child => openSession(toRemoteSessionListItem(child), true),
    } : undefined,
    hasActiveAutomation: (session) =>
      scheduleIndexRef.current.get(session.id)?.hasActiveFollowUp === true
      || orcaLeadFollowingKeysRef.current.has(orcaLeadSessionKey(session.id, session.deviceLinkDeviceId))
      || (!!session.canonicalDeviceId
        && orcaLeadFollowingKeysRef.current.has(orcaLeadSessionKey(session.id, session.canonicalDeviceId))),
    isInboxMode: () => taskListModeRef.current === 'inbox',
    userId: homeCacheUserId,
    isDeviceOffline: (deviceId) =>
      getPresenceAvailability(deviceId) === false || unresponsiveDevicesRef.current.has(deviceId),
    prepareSessionRemovalAdvance: (session, options) =>
      sessionRemovalBridgeRef?.current.prepareAdvance?.({
        sessionId: session.id,
        deviceId: session.source === 'plugin-page'
          ? (session.deviceLinkDeviceId ?? session.canonicalDeviceId)
          : (session.canonicalDeviceId ?? session.deviceLinkDeviceId),
        source: session.source,
      }, options) ?? null,
    onMarkedRead: (sessionId, runIds) => {
      setScheduleIndex((prev) => clearConfirmedScheduleRunReads(prev, sessionId, runIds));
    },
  });
  // 实测 header 高度(onLayout),用于下拉菜单定位;字体放大等导致 header 超过 HOME_HEADER_MIN_HEIGHT 时不再错位。
  const [headerHeight, setHeaderHeight] = useState<number | null>(null);
  const [headerFrosted, setHeaderFrosted] = useState(false);
  const [inboxCollapsed, setInboxCollapsed] = useRetainedHomeState<ReadonlySet<string>>(viewSession, 'inboxCollapsed', () => new Set(['inbox-working', 'inbox-snoozed', 'inbox-archived']));
  const [inboxNow, setInboxNow] = useState(Date.now);
  const [groupDevice, setGroupDevice] = useRetainedHomeState(viewSession, 'groupDevice', true);
  const [pinnedView, setPinnedView] = useRetainedHomeState<HomePinnedView>(viewSession, 'pinnedView', 'list');
  const [pinnedSort, setPinnedSort] = useRetainedHomeState<HomePinnedSort>(viewSession, 'pinnedSort', 'manual');
  const [pinnedOrder, setPinnedOrder] = useRetainedHomeState<string[]>(viewSession, 'pinnedOrder', []);
  const [groupByProject, setGroupByProject] = useRetainedHomeState(viewSession, 'groupByProject', true);
  const [groupDialogue, setGroupDialogue] = useRetainedHomeState(viewSession, 'groupDialogue', true);
  const [groupAutomation, setGroupAutomation] = useRetainedHomeState(viewSession, 'groupAutomation', true);
  const [groupIm, setGroupIm] = useRetainedHomeState(viewSession, 'groupIm', true);
  const [sortBy, setSortBy] = useRetainedHomeState<HomeListSortBy>(viewSession, 'sortBy', 'recency');
  const [projectOrder, setProjectOrder] = useRetainedHomeState<HomeProjectOrder>(viewSession, 'projectOrder', 'activity');
  const [manualProjectOrder, setManualProjectOrder] = useRetainedHomeState<string[]>(viewSession, 'manualProjectOrder', []);
  const [taskListMode, setTaskListMode] = useRetainedHomeState<'tasks' | 'inbox'>(viewSession, 'taskListMode', 'tasks');
  taskListModeRef.current = taskListMode;
  const [taskFilters, setTaskFilters] = useRetainedHomeState<Partial<HomeModeDisplayPreferences>>(viewSession, 'taskFilters', {});
  const [inboxFilters, setInboxFilters] = useRetainedHomeState<Partial<HomeModeDisplayPreferences>>(viewSession, 'inboxFilters', {});
  const { projectFilter, teammateFilter, pluginFilter, vendorFilter, lastActivityFilter, hideAutomations = false, hideIm = false, hideTaskCreated = false,
    viewMode = 'list', taskInfoFields = DEFAULT_HOME_TASK_INFO_FIELDS } =
    { ...DEFAULT_HOME_FILTERS, ...(taskListMode === 'inbox' ? inboxFilters : taskFilters) };
  const { teammatesViewMode, setTeammatesViewMode, showCollapsedTeammateAvatars, setShowCollapsedTeammateAvatars } = useHomeMode(taskListMode);
  const [hostProjectOrders, setHostProjectOrders] = useState<ReadonlyMap<string, SyncedProjectOrderSnapshot>>(() => new Map());
  const reloadHostProjectOrderRef = useRef<(() => Promise<void>) | null>(null);
  const projectOrderFetchFenceRef = useRef(createProjectOrderFetchFence());
  const visualProjectKeysRef = useRef<string[]>([]);
  const homeRootRef = useRef<ViewInstance>(null);
  const projectHeaderRefs = useRef(new Map<string, ViewInstance>());
  const projectOptionOpenersRef = useRef(new Map<string, () => void>());
  const projectDragRef = useRef<ProjectDragSession | null>(null);
  const projectDragEpochRef = useRef(0);
  const projectDragHoldControllerRef = useRef(createDragOrHoldOptionsController());
  const [projectDrag, setProjectDrag] = useState<ProjectDragSession | null>(null);
  const projectDragY = useSharedValue(0);
  const pinnedRowRefs = useRef(new Map<string, ViewInstance>());
  const pinnedDragRef = useRef<PinnedDragSession | null>(null);
  const pinnedDragEpochRef = useRef(0);
  const pinnedDragHoldControllerRef = useRef(createDragOrHoldOptionsController());
  const [pinnedDrag, setPinnedDrag] = useState<PinnedDragSession | null>(null);
  const pinnedDragY = useSharedValue(0);
  useEffect(() => {
    return () => {
      projectDragHoldControllerRef.current.cancel();
      pinnedDragHoldControllerRef.current.cancel();
    };
  }, []);
  const [pinnedOptionsOpen, setPinnedOptionsOpen] = useState(false);
  const [projectOptionsTarget, setProjectOptionsTarget] = useState<{
    title: string;
    onNewTask(): void;
    onOpenProject(): void;
    onSearchProject(): void;
    onSettings?: () => void;
    muteAction?: {
      muted: boolean;
      deviceId: string;
      hostKey: string;
    };
    archiveAction?: 'archive' | 'unarchive';
    onArchiveProject?: () => void;
  } | null>(null);
  const projectArchiveAction = useProjectArchiveAction();
  const pendingProjectOptionActionRef = useRef<(() => void) | null>(null);
  const [deviceOptionsTarget, setDeviceOptionsTarget] = useState<{
    deviceId: string;
    title: string;
  } | null>(null);
  const pendingDeviceOptionActionRef = useRef<(() => void) | null>(null);
  const initialScrollOffset = useRef(viewSession.read<number>('scrollOffset', 0));
  const scrollRestored = useRef(initialScrollOffset.current === 0);
  const homeListRef = useRef<SectionList<HomeRow, HomeSection>>(null);
  const attachHomeList = useCallback((list: SectionList<HomeRow, HomeSection> | null) => {
    homeListRef.current = list;
    // A route handoff changes refs, not the native scroll view. Never restore
    // this owner's cached offset over the live resident list's position.
    if (list && residentList.enabled && residentList.mounted?.current) scrollRestored.current = true;
  }, [residentList.enabled, residentList.mounted]);
  const listContentHeight = useRef(0);
  const listViewportHeight = useRef(0);
  const homeScrollY = useSharedValue(initialScrollOffset.current);
  const childViewport = useMemo(() => ({ scrollY: homeScrollY, viewportHeight: screenHeight }), [homeScrollY, screenHeight]);
  const [dialogueShowAll, setDialogueShowAll] = useRetainedHomeState(viewSession, 'dialogueShowAll', false);
  const [priorityHoldEpoch, setPriorityHoldEpoch] = useState(0);
  // deviceId of the revoked-access device whose explanation tip is open (null = closed).
  const [revokedTipDeviceId, setRevokedTipDeviceId] = useState<string | null>(null);
  // 重试申请访问的 in-flight 设备集合(状态供 UI,ref 供并发去重)。用 Set 而非单值:
  // 引导页可对多台被撤销设备并发重试,单值会被后完成的请求提前清掉、还允许重复触发。
  const [retryingDeviceIds, setRetryingDeviceIds] = useState<ReadonlySet<string>>(new Set());
  const retryingDeviceIdsRef = useRef<Set<string>>(new Set());
  const [statusFilter, setStatusFilter] = useRetainedHomeState<HomeStatusFilter>(viewSession, 'statusFilter', 'active');
  const requestedListFilter: RemoteListStatusFilter = active
    ? taskListMode === 'inbox' ? 'all' : remoteListStatusFilter(statusFilter)
    : 'active';
  const homeListFilterRef = useRef(requestedListFilter);
  const homeListFilterChanged = homeListFilterRef.current !== requestedListFilter;
  const [collapsedProjectKeys, setCollapsedProjectKeys] = useRetainedHomeState<string[]>(viewSession, 'collapsedProjectKeys', [],
    (next) => saveHomeCollapse({ collapsedProjectKeys: next }));
  const [pinnedCollapsed, setPinnedCollapsed] = useRetainedHomeState(viewSession, 'pinnedCollapsed', false,
    (next) => saveHomeCollapse({ pinnedCollapsed: next }));
  // 已展开的自动化组 key(页面级 state:SectionList 虚拟化回收行组件时展开态不丢)。
  const [expandedAutomationGroups, setExpandedAutomationGroups] = useRetainedHomeState<string[]>(viewSession, 'expandedAutomationGroups', [],
    (next) => saveHomeCollapse({ expandedAutomationGroups: next }));
  const [rawDeviceConnectionStates, setDeviceConnectionStates] = useState<Record<string, HomeDeviceConnectionState>>({});
  // 熔断 open(电脑端未响应)的设备复用既有 failed 渲染路径(红圈),不新增视觉:
  // 内部态映射覆盖在 hydrate 状态之上,熔断关闭后自动回落到原状态。
  const unresponsiveDevices = useUnresponsiveDevices();
  unresponsiveDevicesRef.current = unresponsiveDevices;
  const deviceConnectionStates = useMemo<Record<string, HomeDeviceConnectionState>>(() => {
    if (unresponsiveDevices.size === 0) return rawDeviceConnectionStates;
    const merged: Record<string, HomeDeviceConnectionState> = { ...rawDeviceConnectionStates };
    for (const deviceId of unresponsiveDevices) merged[deviceId] = 'failed';
    return merged;
  }, [rawDeviceConnectionStates, unresponsiveDevices]);
  const [scheduleIndex, setScheduleIndex] = useState<Map<string, RemoteSessionScheduleInfo>>(() => new Map());
  scheduleIndexRef.current = scheduleIndex;
  const filterOwner = useMemo(() => getMobileAuthOwner(), [accountGeneration]);
  const ownedSharedSessions = useMemo(() => indexOwnedSharedHomeSessions(ownedSharedTasks), [ownedSharedTasks]);
  useLayoutEffect(() => {
    if (Platform.OS !== 'ios' || filterOwner.accountId !== user?.id) return;
    publishHomeTaskFilterMetadata(filterOwner, HOME_LIST_SUBSCRIPTION_OWNER, screenFocused && active, {
      ownedSharedSessions,
    });
  }, [filterOwner, user?.id, HOME_LIST_SUBSCRIPTION_OWNER, screenFocused, active, ownedSharedSessions]);
  const scheduleMirrorInvalidations = useRemoteScheduleMirrorInvalidations();

  // Clear the entire account-owned Home projection before paint. The generation ref is already
  // updated during render, so every older async continuation is fenced even before this reset runs.
  useLayoutEffect(() => {
    syncInFlightRef.current = null;
    syncQueuedRef.current = null;
    devicesRef.current = [];
    homeSyncTargetDeviceIdsRef.current.clear();
    homeListOwnedDeviceIdsRef.current.clear();
    homeSyncGenerationByDeviceRef.current.clear();
    offlineReplayReadyDevicesRef.current.clear();
    homeHydrateInFlightByDeviceRef.current.clear();
    homeHydrateRerunTrackerRef.current.cancelAll();
    homeListFreshnessRef.current.clear();
    homeBlurredAtRef.current = null;
    homeFullReloadOnFocusRef.current = null;
    homeScheduleIndexDirtyRef.current.clear();
    scheduleIndexDeferRegistryRef.current.cancelAll();
    scheduleEventVersionsRef.current.clear();
    presenceFreshnessRef.current = createPresenceFreshnessTracker();
    lastPresenceSnapshotProcessedRef.current = null;
    lastPresenceBatchProcessedRef.current = null;
    lastSyncedAtRef.current = null;
    restoredSelectionUnvalidatedRef.current = false;
    retryingDeviceIdsRef.current.clear();
    projectOrderFetchFenceRef.current = createProjectOrderFetchFence();
    projectDragHoldControllerRef.current.cancel();
    projectDragEpochRef.current += 1;
    projectDragRef.current = null;
    pinnedDragHoldControllerRef.current.cancel();
    pinnedDragEpochRef.current += 1;
    pinnedDragRef.current = null;

    homeDeviceRosterPublisher.resetForAccount(accountGeneration);
    deviceRosterStateRef.current = 'none';
    setDevices([]);
    setDirectoryAuthoritative(false);
    setDeviceRosterState('none');
    setHomeListCacheHydrated(false);
    setDisplayOrderSeed(null);
    setRefreshing(false);
    setError(null);
    setHomeDirectoryRetryAttempt(0);
    setLastSyncedAt(null);
    setDeviceConnectionStates({});
    setScheduleIndex(new Map());
    setHostProjectOrders(new Map());
    setRevokedTipDeviceId(null);
    setRetryingDeviceIds(new Set());
    setProjectDrag(null);
    setPinnedDrag(null);
    setPinnedOptionsOpen(false);
    setProjectOptionsTarget(null);
    setDeviceOptionsTarget(null);
  }, [accountGeneration]);

  const updateDeviceConnectionState = useCallback((deviceId: string, state: HomeDeviceConnectionState) => {
    setDeviceConnectionStates((current) => updateHomeDeviceConnectionState(current, deviceId, state));
  }, []);

  const isCurrentHomeSyncTarget = useCallback((deviceId: string, generation?: number) => {
    const selected = selectedDeviceIdRef.current;
    return (
      screenFocusedRef.current && (!selected || selected === deviceId)
      && homeSyncTargetDeviceIdsRef.current.has(deviceId)
      && (
        generation === undefined
        || homeSyncGenerationByDeviceRef.current.get(deviceId) === generation
      )
    );
  }, []);

  const advanceHomeSyncGeneration = useCallback((deviceId: string) => {
    const next = (homeSyncGenerationByDeviceRef.current.get(deviceId) ?? 0) + 1;
    homeSyncGenerationByDeviceRef.current.set(deviceId, next);
    offlineReplayReadyDevicesRef.current.delete(deviceId);
    return next;
  }, []);

  const releaseHomeListOwner = useCallback((deviceId: string) => {
    if (!homeListOwnedDeviceIdsRef.current.delete(deviceId)) return;
    updateDeviceConnectionState(deviceId, 'idle');
    // unsubscribe 会同步先撤销 registry owner，再等待远端 ACK；即使弱网下 ACK 失败，
    // 下一次重连也不会恢复这台已不可见设备。缓存刻意不删，切回来先画旧快照。
    void unsubscribe(HOME_LIST_SUBSCRIPTION_OWNER, deviceId, ['sessions']).catch(() => undefined);
  }, [HOME_LIST_SUBSCRIPTION_OWNER, unsubscribe, updateDeviceConnectionState]);

  const reconcileHomeDeviceSyncScope = useCallback((desiredDeviceIds: readonly string[]) => {
    const diff = diffHomeDeviceSyncScope(homeSyncTargetDeviceIdsRef.current, desiredDeviceIds);
    homeSyncTargetDeviceIdsRef.current = new Set(desiredDeviceIds);

    for (const deviceId of diff.release) {
      advanceHomeSyncGeneration(deviceId);
      homeHydrateRerunTrackerRef.current.cancel(deviceId);
      homeListFreshnessRef.current.invalidate(deviceId);
      releaseHomeListOwner(deviceId);
    }
    for (const deviceId of diff.acquire) {
      advanceHomeSyncGeneration(deviceId);
    }
    return diff;
  }, [advanceHomeSyncGeneration, releaseHomeListOwner]);

  useLayoutEffect(() => {
    // Neither the previous computer's error nor the previous filter's error
    // describes the new list scope. Clear it before painting its loading state.
    setError(null);
    if (homeListFilterRef.current === requestedListFilter) return;
    homeListFilterRef.current = requestedListFilter;
    // A new filter is a new list scope even on the same computer. Reuse the
    // existing generation fence so an old active/archive response cannot settle it.
    for (const deviceId of homeSyncTargetDeviceIdsRef.current) {
      advanceHomeSyncGeneration(deviceId);
      homeListFreshnessRef.current.invalidate(deviceId);
    }
    setDeviceConnectionStates((current) => {
      const next = { ...current };
      for (const deviceId of homeSyncTargetDeviceIdsRef.current) next[deviceId] = 'syncing';
      return next;
    });
  }, [advanceHomeSyncGeneration, requestedListFilter, selectedDeviceId]);

  useEffect(() => () => {
    const owned = [...homeListOwnedDeviceIdsRef.current];
    homeListOwnedDeviceIdsRef.current.clear();
    homeSyncTargetDeviceIdsRef.current.clear();
    for (const deviceId of owned) advanceHomeSyncGeneration(deviceId);
    for (const deviceId of owned) {
      void unsubscribe(HOME_LIST_SUBSCRIPTION_OWNER, deviceId, ['sessions']).catch(() => undefined);
    }
  }, [HOME_LIST_SUBSCRIPTION_OWNER, advanceHomeSyncGeneration, unsubscribe]);

  const reconcileDeviceViews = useCallback((nextRawDevices: readonly DeviceView[]) => {
    const result = reconcileDeviceIdentities(nextRawDevices, deviceIdentityCacheRef.current);
    deviceIdentityCacheRef.current = result.cache;
    if (result.cacheChanged) {
      if (deviceIdentityCachePersistReadyRef.current) void saveDeviceIdentityCache(result.cache);
      else deviceIdentityCachePersistPendingRef.current = true;
    }
    return result;
  }, []);

  // 批量软失效:同一波(REST 快照整批 offline)只让两个 store 各 notify 一次。
  // 逐台通知时设备数超过 React 嵌套更新上限即致命退出(2026-09-10 Android)。
  const softInvalidateDeviceMirrors = useCallback((deviceIds: readonly string[]) => {
    const idSet = new Set(deviceIds);
    if (idSet.size === 0) return;
    const sessionIds = remoteSessionStore.getSessions()
      .filter((session) => !!session.deviceLinkDeviceId && idSet.has(session.deviceLinkDeviceId))
      .map((session) => session.id);
    for (const deviceId of idSet) invalidateScheduleIndexForDevice(deviceId);
    remoteScheduleEventStore.invalidateDeviceMirrors([...idSet]);
    remoteSessionStore.markDevicesOffline([...idSet]);
    setScheduleIndex((current) => invalidateRunningSessionScheduleEntries(current, sessionIds));
  }, []);

  const softInvalidateDeviceMirror = useCallback((deviceId: string) => {
    softInvalidateDeviceMirrors([deviceId]);
  }, [softInvalidateDeviceMirrors]);

  const markDeviceOffline = useCallback((deviceId: string) => {
    // 普通离线是可恢复的传输状态:保留 session/messages,只清 live 投影并失效
    // message marker。恢复后会话立即显示 last-known 内容,后台 reopen 再补最新窗口。
    offlineReplayReadyDevicesRef.current.delete(deviceId);
    homeListFreshnessRef.current.invalidate(deviceId);
    softInvalidateDeviceMirror(deviceId);
    setDevices((current) => {
      const next = reconcileDeviceViews(markDeviceViewsOffline(current, new Set([deviceId]))).devices;
      devicesRef.current = next;
      return next;
    });
  }, [reconcileDeviceViews, softInvalidateDeviceMirror]);

  const triggerOfflineInboxReplayForDevice = useCallback((
    deviceId: string,
    expectedAccountGeneration: number,
    expectedHomeSyncGeneration: number,
  ) => {
    if (getMobileOfflineInboxIntentsForDevice(deviceId).length === 0) return;
    let scheduleLookupPromise:
      | Promise<{ ok: true; activeSessionIds: Set<string> } | { ok: false; transient: boolean }>
      | null = null;
    const loadActiveScheduleTargets = () => {
      if (scheduleLookupPromise) return scheduleLookupPromise;
      scheduleLookupPromise = (async (): Promise<
        { ok: true; activeSessionIds: Set<string> } | { ok: false; transient: boolean }
      > => {
        try {
          const raw = await invoke<unknown>(deviceId, 'maker:schedule:list', [
            null,
            { sessionBindings: true },
          ]);
          const hasValidShape =
            Array.isArray(raw) ||
            (Boolean(raw) && typeof raw === 'object' && Array.isArray((raw as { schedules?: unknown }).schedules));
          if (!hasValidShape) return { ok: false, transient: false };
          const schedules = normalizeScheduleList(raw);
          const ids = new Set<string>();
          for (const schedule of schedules) {
            if (schedule.status === 'active' && schedule.targetSessionId) {
              ids.add(schedule.targetSessionId);
            }
          }
          return { ok: true, activeSessionIds: ids };
        } catch (err) {
          if (isWorktreeChannelNotAllowedError(err)) {
            return { ok: true, activeSessionIds: new Set<string>() };
          }
          return { ok: false, transient: isOfflineInboxTransientError(err) };
        }
      })();
      return scheduleLookupPromise;
    };

    void replayMobileOfflineInboxIntentsForDevice({
      userId: homeCacheUserId,
      deviceId,
      getIntents: getMobileOfflineInboxIntentsForDevice,
      getCurrentIntent: getMobileOfflineInboxIntent,
      removeIntent: removeMobileOfflineInboxIntent,
      isStillCurrent: () =>
        homeAccountGenerationRef.current === expectedAccountGeneration &&
        isCurrentHomeSyncTarget(deviceId, expectedHomeSyncGeneration),
      getCachedFreshSession: (_deviceId, sessionId) =>
        remoteSessionStore
          .getSessions()
          .find((session) => session.id === sessionId && session.deviceLinkDeviceId === deviceId),
      fetchFreshSession: async (targetDeviceId, sessionId) => {
        const fetched = await invoke<RemoteSession | null>(
          targetDeviceId,
          'local-db:sessions:get',
          [sessionId],
        );
        return fetched && typeof fetched.id === 'string' ? fetched : null;
      },
      isRunning: (sessionId) =>
        remoteSessionStore.getSessionRunStatus(sessionId).isRunning
        || remoteSessionStore.getSessionLiveActivity(sessionId)?.phase === 'running',
      checkActiveBoundAutomation: async (_targetDeviceId, session) => {
        const result = await loadActiveScheduleTargets();
        if (!result.ok) return result.transient ? 'transient' : 'unknown';
        return result.activeSessionIds.has(session.id) ? 'active' : 'none';
      },
      checkActiveOwnedSharedTask: async (targetDeviceId, sessionId) => {
        try {
          const result = await invoke<SharedTaskHostState | null | undefined>(
            targetDeviceId,
            SHARED_TASK_HOST_CHANNEL,
            [{ action: 'state', sessionId }],
          );
          return result?.detail?.status === 'active' ? 'active' : 'inactive';
        } catch (err) {
          if (isWorktreeChannelNotAllowedError(err)) return 'inactive';
          return isOfflineInboxTransientError(err) ? 'transient' : 'unknown';
        }
      },
      preflightWorktree: async (targetDeviceId, sessionId) => {
        try {
          const preview = await invoke<{ hasWorktree?: unknown; dirty?: unknown; state?: unknown } | null | undefined>(
            targetDeviceId,
            'worktree:removal-preview',
            [sessionId],
          );
          if (!preview || typeof preview !== 'object') return 'unknown';
          if (preview.hasWorktree === false) return 'clean';
          if (preview.hasWorktree !== true || typeof preview.dirty !== 'boolean') return 'unknown';
          if (preview.state === 'timed-out' || preview.state === 'check-failed') return 'unknown';
          if (preview.state === 'clean') return preview.dirty === false ? 'clean' : 'unknown';
          if (preview.state === 'dirty' || preview.state === 'git-operation') return 'dirty';
          if (preview.state !== undefined) return 'unknown';
          return preview.dirty ? 'dirty' : 'clean';
        } catch (err) {
          if (isWorktreeChannelNotAllowedError(err)) return 'unknown';
          return isOfflineInboxTransientError(err) ? 'transient' : 'unknown';
        }
      },
      patchMeta: (targetDeviceId, sessionId, patch) =>
        invoke<RemoteSession>(targetDeviceId, 'local-db:sessions:patch-meta', [sessionId, patch]),
      applyPatchedSession: (targetDeviceId, sessionId, patch) => {
        remoteSessionStore.applySessionPatch(targetDeviceId, sessionId, patch);
      },
      markAutomationTaskRead: async (targetDeviceId, session) => {
        const maker = createMobileMakerTransport({ deviceId: targetDeviceId, invoke });
        if (sessionMayHaveScheduleRuns(targetDeviceId, session.id, session.source)) {
          await markSessionScheduleRunsRead(maker, session.id, targetDeviceId, () => true);
        }
        await maker.clearSessionAttention(session.id, 'explicit').catch((err: unknown) => {
          if (!isWorktreeChannelNotAllowedError(err)) throw err;
        });
      },
      notifyRejected: (intent, reason: OfflineInboxReplayRejectReason) => {
        if (reason === 'complete-failed') {
          Alert.alert(t('devices.list.alert.actionFailed'));
          return;
        }
        const title = intent.sessionTitle || t('session.menu.unnamedTitle');
        const key =
          reason === 'dirty-worktree'
            ? 'devices.list.menu.inbox.offlineCompleteRejectedDirty'
            : reason === 'new-activity'
              ? 'devices.list.menu.inbox.offlineCompleteRejectedNewActivity'
              : reason === 'running'
                ? 'devices.list.menu.inbox.offlineCompleteRejectedRunning'
                : reason === 'attached'
                  ? 'devices.list.menu.inbox.offlineCompleteRejectedAttached'
                  : 'devices.list.menu.inbox.offlineCompleteRejectedPreflight';
        Alert.alert(t('devices.list.alert.actionFailed'), t(key, { title }));
      },
      notifySnoozeFailed: () => {
        Alert.alert(t('devices.list.alert.actionFailed'), t('devices.list.menu.inbox.snoozeFailed'));
      },
    });
  }, [homeCacheUserId, invoke, isCurrentHomeSyncTarget, t]);

  const refreshDeviceScheduleIndex = useCallback((
    deviceId: string,
    sessionIds: readonly string[],
    options?: { accountGeneration?: number; homeSyncGeneration?: number },
  ) => {
    const expectedAccountGeneration = options?.accountGeneration ?? accountGeneration;
    if (homeAccountGenerationRef.current !== expectedAccountGeneration) return;
    if (!homeSyncTargetDeviceIdsRef.current.has(deviceId)) return;
    // 先登记待补刷，成功应用后才清除：失焦跳过、在途结果被丢弃都留给回首页补刷。
    const pendingSeq = markHomeScheduleIndexDirty(deviceId);
    if (!screenFocusedRef.current || AppState.currentState !== 'active') return;
    const expectedHomeSyncGeneration = options?.homeSyncGeneration
      ?? homeSyncGenerationByDeviceRef.current.get(deviceId);
    if (
      expectedHomeSyncGeneration === undefined
      || !isCurrentHomeSyncTarget(deviceId, expectedHomeSyncGeneration)
    ) return;
    // 节流(单飞 + 30s TTL):focus / hydrate / schedule 推送三个触发源高频交叠,每次都全量
    // 重放 1+N×listRuns 会拥塞 device-link 管道、拖慢会话打开的关键读(见 scheduleIndex 注释)。
    // Authoritative events invalidate the shared cache before notifying screens.
    const invalidationVersion = getScheduleIndexInvalidationVersion(deviceId);
    void homeDeviceSyncLimiterRef.current.run(async () => {
      if (
        !screenFocusedRef.current || AppState.currentState !== 'active'
        || homeAccountGenerationRef.current !== expectedAccountGeneration
        || !isCurrentHomeSyncTarget(deviceId, expectedHomeSyncGeneration)
      ) return null;
      return loadDeviceSessionScheduleIndex(deviceId, invoke,
        () => screenFocusedRef.current && AppState.currentState === 'active'
          && homeAccountGenerationRef.current === expectedAccountGeneration
          && isCurrentHomeSyncTarget(deviceId, expectedHomeSyncGeneration));
    })
      .then((nextIndex) => {
        if (!nextIndex) return;
        if (homeAccountGenerationRef.current !== expectedAccountGeneration) return;
        if (!isCurrentHomeSyncTarget(deviceId, expectedHomeSyncGeneration)) return;
        if (getScheduleIndexInvalidationVersion(deviceId) !== invalidationVersion) return;
        // A patchable skipped event does not invalidate this read. Keep its
        // newer timing even if the host read the index before the skip.
        const timings = remoteScheduleEventStore.getSnapshot(deviceId).scheduleTimings;
        setScheduleIndex((current) => replaceSessionScheduleIndexEntries(
          current,
          sessionIds,
          applyRemoteScheduleTimingsToIndex(nextIndex, timings),
        ));
        if (homeScheduleIndexDirtyRef.current.get(deviceId) === pendingSeq) {
          homeScheduleIndexDirtyRef.current.delete(deviceId);
        }
      })
      .catch(() => {
        // 网络失败时保留旧数据,不清零已有徽标——数据清零只应由明确的"已读"事件触发。
      });
  }, [accountGeneration, invoke, isCurrentHomeSyncTarget, markHomeScheduleIndexDirty]);

  const hydrateDeviceSessionsOnce = useCallback((
    device: DeviceView,
    expectedAccountGeneration: number,
    expectedHomeSyncGeneration: number,
  ): Promise<HydrateDeviceSessionsResult> => homeDeviceSyncLimiterRef.current.run(async () => {
    if (
      homeAccountGenerationRef.current !== expectedAccountGeneration
      || !isCurrentHomeSyncTarget(device.deviceId, expectedHomeSyncGeneration)
    ) {
      return { failure: null, offline: false, superseded: true };
    }
    updateDeviceConnectionState(device.deviceId, 'syncing');
    const freshnessToken = homeListFreshnessRef.current.capture(device.deviceId);
    try {
      const cacheScopeAtStart = getColdStartScope();
      const assertCurrentScope = () => {
        if (
          homeAccountGenerationRef.current !== expectedAccountGeneration
          || !isCurrentHomeSyncTarget(device.deviceId, expectedHomeSyncGeneration)
        ) throw new HomeSyncScopeSupersededError();
      };
      await withTransientRemoteRetry(async () => {
        assertCurrentScope();
        homeListOwnedDeviceIdsRef.current.add(device.deviceId);
        await subscribe(HOME_LIST_SUBSCRIPTION_OWNER, device.deviceId, ['sessions']);
        assertCurrentScope();
      });
      // A slow activity snapshot must not replay an already successful whole list.
      // Each read captures its own authority fence again on every retry.
      const [[list, sessionListMutationEpoch], [activeSessions, activeSessionSnapshotEpoch]] =
        await runIndependentSnapshotReads([
          async () => {
            assertCurrentScope();
            const epoch = remoteSessionStore.captureDeviceSessionListMutationEpoch(device.deviceId);
            const list = await readHomeSessionList(requestedListFilter, status => {
              assertCurrentScope();
              return invoke<RemoteSession[]>(device.deviceId, 'local-db:sessions:list', [
                LIST_LIMIT,
                status,
                { includePinned: true, fresh: true },
              ]);
            });
            assertCurrentScope();
            const enriched = await readTeammateTasks({ invoke, deviceId: device.deviceId, deviceName: device.name,
              scope: JSON.stringify([expectedAccountGeneration, expectedHomeSyncGeneration, device.deviceId]),
              sessions: Array.isArray(list) ? list : [], previous: remoteSessionStore.getHomeSessions(),
              status: requestedListFilter, limit: LIST_LIMIT,
              publishInitial: rows => {
                assertCurrentScope();
                if (remoteSessionStore.isDeviceSessionListMutationEpochCurrent(device.deviceId, epoch)) {
                  remoteSessionStore.setDeviceSessions(device.deviceId, device.name, rows);
                }
              },
              current: () => homeAccountGenerationRef.current === expectedAccountGeneration
                && isCurrentHomeSyncTarget(device.deviceId, expectedHomeSyncGeneration),
            });
            assertCurrentScope();
            return [enriched, epoch] as const;
          },
          async () => {
            assertCurrentScope();
            const epoch = remoteSessionStore.captureActiveSessionSnapshotEpoch();
            // Old hosts ignore this optional projection and still return the full snapshot.
            const active = await invoke<unknown>(device.deviceId, 'maker:list-active', [
              { summary: true, snapshotVersion: 2 },
            ]).catch((err) => {
              if (isOptionalActiveSessionSnapshotError(err)) return null;
              throw err;
            });
            return [active, epoch] as const;
          },
        ] as const, withTransientRemoteRetry);
      if (
        homeAccountGenerationRef.current !== expectedAccountGeneration
        || !isCurrentHomeSyncTarget(device.deviceId, expectedHomeSyncGeneration)
      ) {
        return { failure: null, offline: false, superseded: true };
      }
      if (!remoteSessionStore.isDeviceSessionListMutationEpochCurrent(
        device.deviceId,
        sessionListMutationEpoch,
      )) {
        // A list-level push landed after this snapshot started. Keep the live mutation and
        // run one trailing authoritative pull; applying this older whole-list response would
        // roll back sessions:patched or hide a just-created task.
        return {
          failure: null,
          needsRerun: true,
          offline: false,
          superseded: true,
        };
      }
      const nextSessions = Array.isArray(list) ? list : [];
      if (requestedListFilter !== 'archived' && cacheScopeAtStart === getColdStartScope()) {
        putColdStartValue('directories', device.deviceId, buildRecentWorkspaceOptions(nextSessions, device.deviceId, 6, remoteProjectAliasesSnapshot()));
      }
      remoteSessionStore.batch(() => {
        remoteSessionStore.setDeviceSessions(
          device.deviceId,
          device.name,
          nextSessions,
        );
        if (activeSessions !== null) {
          remoteSessionStore.setActiveSessionSnapshots(
            device.deviceId,
            activeSessions,
            activeSessionSnapshotEpoch,
          );
        }
      });
      // schedule-index(1+N 个 listRuns)是次要徽标数据,延后发,避开"开 app→立刻点会话"时和会话关键读
      // 抢同一条 WS 管道(见 scheduleIndexDefer / issue #324)。home 自动化分组与名称已由 fallbackScheduleInfo
      // 兜底,徽标晚半拍出现即可。
      // 按设备 id 登记:同设备上一轮还没执行的延后任务会被先取消,避免较早回调用旧 nextSessions 覆盖新状态。
      // 延后刷新若因首页失焦被跳过，回首页时补刷（列表已标新鲜，不会再触发 hydrate）。
      markHomeScheduleIndexDirty(device.deviceId);
      scheduleIndexDeferRegistryRef.current.schedule(device.deviceId, () => {
        void (async () => {
          while (syncInFlightRef.current) await syncInFlightRef.current;
          if (
            homeAccountGenerationRef.current !== expectedAccountGeneration
            || !isCurrentHomeSyncTarget(device.deviceId, expectedHomeSyncGeneration)
          ) return;
          refreshDeviceScheduleIndex(device.deviceId, nextSessions.map((session) => session.id), {
            accountGeneration: expectedAccountGeneration,
            homeSyncGeneration: expectedHomeSyncGeneration,
          });
        })();
      });
      // 列表被 LIST_LIMIT 截断时，补丁可能改变前 N 条的成员（如归档后第 N+1 条该补进、
      // 窗口外任务因活动排进来），本地无法补全：记下 mutation epoch，回首页时有变就重拉。
      homeListFreshnessRef.current.markFresh(
        device.deviceId,
        freshnessToken,
        nextSessions.length >= LIST_LIMIT
          ? remoteSessionStore.captureDeviceSessionListMutationEpoch(device.deviceId)
          : null,
      );
      updateDeviceConnectionState(device.deviceId, 'idle');
      offlineReplayReadyDevicesRef.current.set(device.deviceId, {
        accountGeneration: expectedAccountGeneration,
        homeSyncGeneration: expectedHomeSyncGeneration,
      });
      triggerOfflineInboxReplayForDevice(
        device.deviceId,
        expectedAccountGeneration,
        expectedHomeSyncGeneration,
      );
      // hydrate 成功后去抖回写首页列表缓存(collect 在定时器触发时才读 store,拿届时最新快照;
      // 多设备并发 hydrate 只落盘一次)。不在 store 每次变更时写盘。缓存按账号键控。
      scheduleHomeListSnapshotPersist(homeCacheUserId, () => remoteSessionStore.getSessions());
      return { failure: null, offline: false, superseded: false };
    } catch (err) {
      if (
        err instanceof HomeSyncScopeSupersededError
        || homeAccountGenerationRef.current !== expectedAccountGeneration
        || !isCurrentHomeSyncTarget(device.deviceId, expectedHomeSyncGeneration)
      ) {
        return { failure: null, offline: false, superseded: true };
      }
      const offline = isDeviceOfflineError(err);
      homeListFreshnessRef.current.invalidate(device.deviceId);
      if (offline) markDeviceOffline(device.deviceId);
      updateDeviceConnectionState(device.deviceId, 'failed');
      return {
        failure: { deviceId: device.deviceId, deviceName: device.name, error: formatRemoteError(err) },
        offline,
        superseded: false,
      };
    }
  }, 'foreground'), [HOME_LIST_SUBSCRIPTION_OWNER, homeCacheUserId, invoke, isCurrentHomeSyncTarget, markDeviceOffline, markHomeScheduleIndexDirty, refreshDeviceScheduleIndex, requestedListFilter, subscribe, triggerOfflineInboxReplayForDevice, updateDeviceConnectionState]);

  const hydrateDeviceSessions = useCallback((
    device: DeviceView,
    expectedAccountGeneration = accountGeneration,
    options: { trailingIfInFlight?: boolean; mutationRerun?: boolean } = {},
  ): Promise<HydrateDeviceSessionsResult> => {
    const expectedHomeSyncGeneration = homeSyncGenerationByDeviceRef.current.get(device.deviceId);
    if (
      expectedHomeSyncGeneration === undefined
      || homeListFilterRef.current !== requestedListFilter
      || homeAccountGenerationRef.current !== expectedAccountGeneration
      || !isCurrentHomeSyncTarget(device.deviceId, expectedHomeSyncGeneration)
    ) {
      return Promise.resolve({ failure: null, offline: false, superseded: true });
    }

    if (!options.mutationRerun) {
      homeHydrateRerunTrackerRef.current.onExternalStart(device.deviceId);
    }

    const existing = homeHydrateInFlightByDeviceRef.current.get(device.deviceId);
    if (
      existing
      && existing.accountGeneration === expectedAccountGeneration
      && existing.homeSyncGeneration === expectedHomeSyncGeneration
    ) {
      existing.device = device;
      if (options.trailingIfInFlight) existing.rerunRequested = true;
      return existing.promise;
    }

    // Mark the hand-off before entering the limiter: reseed can queue behind another peer.
    updateDeviceConnectionState(device.deviceId, 'syncing');
    const promise = hydrateDeviceSessionsOnce(
      device,
      expectedAccountGeneration,
      expectedHomeSyncGeneration,
    );
    const entry: HomeHydrateInFlightEntry = {
      accountGeneration: expectedAccountGeneration,
      device,
      homeSyncGeneration: expectedHomeSyncGeneration,
      promise,
      rerunRequested: false,
    };
    homeHydrateInFlightByDeviceRef.current.set(device.deviceId, entry);
    const settle = (needsRerun: boolean) => {
      if (homeHydrateInFlightByDeviceRef.current.get(device.deviceId) !== entry) return;
      homeHydrateInFlightByDeviceRef.current.delete(device.deviceId);
      if (
        !needsRerun
        && !entry.rerunRequested
      ) {
        homeHydrateRerunTrackerRef.current.onSettled(device.deviceId);
        return;
      }
      if (
        homeAccountGenerationRef.current !== entry.accountGeneration
        || !isCurrentHomeSyncTarget(device.deviceId, entry.homeSyncGeneration)
      ) {
        homeHydrateRerunTrackerRef.current.cancel(device.deviceId);
        return;
      }
      if (entry.rerunRequested) {
        void hydrateDeviceSessionsRef.current(entry.device, entry.accountGeneration);
        return;
      }
      // A live streaming push bumped the mutation epoch mid-read. Back off and cap
      // consecutive mutation reruns so frequent token/patch pushes cannot livelock Home.
      const scheduled = homeHydrateRerunTrackerRef.current.scheduleMutationRerun(
        device.deviceId,
        () => {
          if (
            homeAccountGenerationRef.current !== entry.accountGeneration
            || !isCurrentHomeSyncTarget(device.deviceId, entry.homeSyncGeneration)
          ) return;
          void hydrateDeviceSessionsRef.current(entry.device, entry.accountGeneration, {
            mutationRerun: true,
          });
        },
      );
      if (!scheduled) {
        homeListFreshnessRef.current.invalidate(device.deviceId);
        updateDeviceConnectionState(device.deviceId, 'idle');
      }
    };
    void promise.then(
      (result) => settle(result.needsRerun === true),
      () => settle(false),
    );
    return promise;
  }, [accountGeneration, hydrateDeviceSessionsOnce, isCurrentHomeSyncTarget, requestedListFilter, updateDeviceConnectionState]);
  hydrateDeviceSessionsRef.current = hydrateDeviceSessions;

  const probeRevokedDeviceAccess = useCallback(async (
    deviceId: string,
    expectedAccountGeneration = accountGeneration,
  ): Promise<boolean> => {
    if (homeAccountGenerationRef.current !== expectedAccountGeneration) return false;
    try {
      // sessions:list limit=1 是既有的最小被控端响应性探测；不要为了探测给不可见设备
      // 持有 `sessions` topic，也不要把这一行写回完整列表缓存。
      await withTransientRemoteRetry(() => invoke<unknown[]>(deviceId, 'local-db:sessions:list', [
        1,
        'active',
        { includePinned: true, fresh: true },
      ]), { maxAttempts: 3 });
      return homeAccountGenerationRef.current === expectedAccountGeneration;
    } catch {
      return false;
    }
  }, [accountGeneration, invoke]);

  const loadHome = useCallback(async (options: { visible?: boolean } = {}) => {
    const rosterVersionAtStart = rosterVersionRef.current;
    const accountGenerationAtStart = accountGeneration;
    if (homeAccountGenerationRef.current !== accountGenerationAtStart) return;
    if (!deviceIdentityCacheReady) return;
    const visible = options.visible === true;
    if (visible) setRefreshing(true);
    if (syncInFlightRef.current) {
      syncQueuedRef.current = options;
      return syncInFlightRef.current.finally(() => {
        if (visible && homeAccountGenerationRef.current === accountGenerationAtStart) {
          setRefreshing(false);
        }
      });
    }

    const fullReloadRequestAtStart = homeFullReloadOnFocusRef.current;
    const rawTask = (async () => {
      setError(null);
      // 记录 REST 请求发起时的 presence 纪元:在请求飞行期间收到过 presence 补丁的设备,
      // 以 devicesRef 里的实时状态为准,不被"请求发起时刻"的过期 REST 快照改回离线。
      // 典型场景:开 App 时桌面端正好重连——REST 快照还是 offline,presence-changed(online)
      // 已把设备补成在线并 hydrate 出会话;若整体覆盖,presence 不会再广播事件来纠正,
      // 首页会卡死在「会话都在、设备全不可用(新建对话按钮灰)」直到手动下拉刷新。
      const presenceEpochAtFetchStart = presenceFreshnessRef.current.epoch;
      const mergeFreshPresence = (list: readonly DeviceView[]) => mergeDeviceViewsWithFreshPresence(
        list,
        devicesRef.current,
        collectFreshPresenceDeviceIds(presenceFreshnessRef.current, presenceEpochAtFetchStart),
      );
      // 设备清单 REST 是整轮同步的闸门:它一次失败整个 loadHome 就失败,而每设备的
      // WS hydrate 已有瞬时重试——闸门自己也必须重试,否则一次弱网抖动就把首页
      // 卡在「同步失败」等手动下拉。maxAttempts 收敛到 3:它前置于全部 hydrate,
      // 不值得为它烧满 6 次退避。
      const directoryRequestedAt = { wall: Date.now(), mono: performance.now() };
      const res = await withTransientRemoteRetry(
        () => {
          if (homeAccountGenerationRef.current !== accountGenerationAtStart) {
            throw new Error('Home account generation superseded');
          }
          // Provider connection recovery may already own an older roster request. Home's
          // presence fence is captured above, so joining that earlier request could let its
          // stale empty snapshot erase a desktop presence delta that will not be replayed.
          return readDeviceList({ fresh: true });
        },
        { maxAttempts: 3 },
      ).catch((failure) => {
        if (homeAccountGenerationRef.current === accountGenerationAtStart && rosterVersionRef.current === rosterVersionAtStart) {
          const retryable = isOptimisticConnectionError(formatRemoteError(failure));
          setHomeDirectoryRetryAttempt((attempt) => retryable ? attempt + 1 : 0);
        }
        throw failure;
      });
      if (homeAccountGenerationRef.current !== accountGenerationAtStart) return;
      if (rosterVersionRef.current !== rosterVersionAtStart) return;
      setHomeDirectoryRetryAttempt(0);
      if (!screenFocusedRef.current) return;
      const now = Date.now();
      const staleDirectory = res.stale === true;
      const directoryComplete = !staleDirectory && res.partial !== true;
      let budgetToken = 0;
      if (res.displayBudget) {
        budgetToken = armDirectoryBudget(directoryRequestedAt, res.displayBudget.remainingMs, res.stale !== true);
      }
      else clearDirectoryBudget();
      const budgetAllowsDisplay = budgetToken === 0
        || (directoryBudgetRef.current.token === budgetToken && !directoryBudgetRef.current.expired);
      if (!budgetAllowsDisplay) {
        // The source budget ended before this response could become visible.
        // Do not run absence/mirror cleanup from an expired directory; the
        // expiry timer will trigger a live re-read.
        devicesRef.current = [];
        setDevices([]);
        setDirectoryAuthoritative(false);
        if (homeDeviceRosterPublisher.shouldClearRoster(
          accountGenerationAtStart,
          HOME_LIST_SUBSCRIPTION_OWNER,
          deviceRosterStateRef.current,
          screenFocusedRef.current,
        )) {
          homeDeviceRosterPublisher.claim(accountGenerationAtStart, HOME_LIST_SUBSCRIPTION_OWNER);
          deviceRosterStateRef.current = 'cleared';
          setDeviceRosterState('cleared');
        } else {
          deviceRosterStateRef.current = 'none';
          setDeviceRosterState('none');
        }
        setRefreshing(true);
        return;
      }
      const listedDevices = reconcileDeviceViews(res.devices).devices;
      const serverDevices = staleDirectory
        ? mergeDeviceViewsForStaleDirectory(listedDevices, devicesRef.current)
        : mergeFreshPresence(listedDevices);
      const deviceRows = toDeviceListItems(serverDevices, now, revokedDevices);
      const availableRows = deviceRows.filter((item) => item.canOpen);
      const syncDeviceIds = resolveHomeDeviceSyncIds(
        availableRows.map((item) => ({ canOpen: true, deviceId: item.device.deviceId })),
        selectedDeviceIdRef.current,
      );
      const syncDeviceIdSet = new Set(syncDeviceIds);
      const syncRows = availableRows.filter((item) => syncDeviceIdSet.has(item.device.deviceId));
      const selectedDeviceIdAtSyncStart = selectedDeviceIdRef.current;
      reconcileHomeDeviceSyncScope(syncDeviceIds);
      // 设备清单 / presence 不等列表 fan-out：先发布全量设备状态，再用最多 6 个 worker
      // 补当前显示范围。scope effect 看到的 owner 已在上面领取，不会重复派发。
      devicesRef.current = serverDevices;
      const nextRosterState: HomeDeviceRosterState = directoryComplete ? 'complete' : 'partial';
      homeDeviceRosterPublisher.claim(accountGenerationAtStart, HOME_LIST_SUBSCRIPTION_OWNER);
      deviceRosterStateRef.current = nextRosterState;
      setDevices(serverDevices);
      setDirectoryAuthoritative(directoryComplete && res.accountDirectory === true);
      setDeviceRosterState(nextRosterState);
      setDeviceConnectionStates((current) => pruneHomeDeviceConnectionStates(
        current,
        new Set(availableRows.map((item) => item.device.deviceId)),
      ));
      // 单次 REST 快照里的 offline 只是可恢复状态,不能硬删刚同步的会话/消息;
      // 显式关闭远控或撤权才是权限终态,继续清敏感镜像。
      // soft 处先收拢成一批再失效:整批 offline 时逐台通知会击穿 React 嵌套上限。
      const softInvalidateIds: string[] = [];
      for (const item of deviceRows) {
        const disposition = deviceMirrorCleanupDisposition(item.state);
        if (disposition === 'soft') softInvalidateIds.push(item.device.deviceId);
        if (disposition === 'hard') {
          invalidateScheduleIndexForDevice(item.device.deviceId);
          remoteScheduleEventStore.clearDevice(item.device.deviceId);
          remoteScheduleEventStore.clearDeviceMirrorInvalidation(item.device.deviceId);
          remoteSessionStore.removeDevice(item.device.deviceId);
          void clearMobileOfflineInboxIntentsForDevice(homeCacheUserId, item.device.deviceId);
        }
      }
      if (softInvalidateIds.length > 0) softInvalidateDeviceMirrors(softInvalidateIds);
      // 整表对账:REST 全量清单对“设备是否仍绑定”是权威。冷启动从缓存种入、
      // 随后被解绑(完全不在清单里)的设备不会出现在状态分类里,按差集硬清 shard;
      // 这与短暂 offline 不同,否则幽灵项会被快照回写无限续存。
      if (directoryComplete) {
        const knownDeviceIds = new Set(deviceRows.map((item) => item.device.deviceId));
        const ghostDeviceIds = new Set<string>();
        for (const session of remoteSessionStore.getSessions()) {
          const shardId = session.deviceLinkDeviceId;
          if (shardId && !isSharedTaskPeer(shardId) && !knownDeviceIds.has(shardId)) ghostDeviceIds.add(shardId);
        }
        for (const deviceId of ghostDeviceIds) {
          invalidateScheduleIndexForDevice(deviceId);
          remoteScheduleEventStore.clearDevice(deviceId);
          remoteScheduleEventStore.clearDeviceMirrorInvalidation(deviceId);
          remoteSessionStore.removeDevice(deviceId);
          void clearMobileOfflineInboxIntentsForDevice(homeCacheUserId, deviceId);
        }
      }

      const failures: HomeDeviceFailure[] = [];
      const offlineDeviceIds = new Set<string>();
      const hydrateResults = await runHomeDeviceSyncBatch(syncRows, async (item) => {
        const result = await hydrateDeviceSessions(item.device, accountGenerationAtStart);
        return { deviceId: item.device.deviceId, result };
      }, HOME_DEVICE_HYDRATE_CONCURRENCY);
      for (const { deviceId, result } of hydrateResults) {
        if (result.superseded || homeAccountGenerationRef.current !== accountGenerationAtStart) continue;
        if (result.failure) failures.push(result.failure);
        if (result.offline) {
          offlineDeviceIds.add(deviceId);
        } else if (!result.failure) {
          // REST + hydrate success is authoritative reachability evidence even when relay
          // presence was not replayed on this connection. Retire any prior offline marker
          // so unrelated device invalidations cannot re-clear this device's running badges.
          remoteScheduleEventStore.clearDeviceMirrorInvalidation(deviceId);
          invalidateOfflineScheduleIndexFailureFor(deviceId);
        }
      }
      if (homeAccountGenerationRef.current !== accountGenerationAtStart
        || rosterVersionRef.current !== rosterVersionAtStart) return;

      // 收尾再合并一次:hydrate 阶段(可能持续数秒)里新到的 presence 补丁同样不能被覆盖掉。
      const nextDevices = reconcileDeviceViews(
        mergeFreshPresence(markDeviceViewsOffline(serverDevices, offlineDeviceIds)),
      ).devices;
      const finalBudgetAllowsDisplay = budgetToken === 0
        || (directoryBudgetRef.current.token === budgetToken && !directoryBudgetRef.current.expired);
      if (finalBudgetAllowsDisplay) {
        devicesRef.current = nextDevices;
        if (screenFocusedRef.current) {
          homeDeviceRosterPublisher.claim(accountGenerationAtStart, HOME_LIST_SUBSCRIPTION_OWNER);
        }
        setDevices(nextDevices);
        if (!staleDirectory) {
          lastSyncedAtRef.current = now;
          setLastSyncedAt(now);
          if (homeFullReloadOnFocusRef.current === fullReloadRequestAtStart) homeFullReloadOnFocusRef.current = null;
        }
      } else {
        devicesRef.current = [];
        setDevices([]);
        setDirectoryAuthoritative(false);
        if (homeDeviceRosterPublisher.shouldClearRoster(
          accountGenerationAtStart,
          HOME_LIST_SUBSCRIPTION_OWNER,
          deviceRosterStateRef.current,
          screenFocusedRef.current,
        )) {
          homeDeviceRosterPublisher.claim(accountGenerationAtStart, HOME_LIST_SUBSCRIPTION_OWNER);
          deviceRosterStateRef.current = 'cleared';
          setDeviceRosterState('cleared');
        } else {
          deviceRosterStateRef.current = 'none';
          setDeviceRosterState('none');
        }
      }
      if (selectedDeviceIdRef.current === selectedDeviceIdAtSyncStart) {
        setError(failures.length > 0 ? failures : null);
      }
      // loadHome 整轮成功后也回写一次:覆盖「设备全部下线 / 会话清空」的收敛场景——
      // 此时没有任何 hydrate 成功,只有这里能把缓存里的陈旧设备清掉。
      scheduleHomeListSnapshotPersist(homeCacheUserId, () => remoteSessionStore.getSessions());
    })();

    const task = rawTask
      .catch((err) => {
        if (homeAccountGenerationRef.current !== accountGenerationAtStart) return;
        setError(formatRemoteError(err));
      })
      .finally(() => {
        if (syncInFlightRef.current !== task) return;
        syncInFlightRef.current = null;
        const queued = syncQueuedRef.current;
        if (queued) {
          syncQueuedRef.current = null;
          void loadHomeRef.current(queued);
        }
      });

    syncInFlightRef.current = task;
    return task.finally(() => {
      if (visible && homeAccountGenerationRef.current === accountGenerationAtStart) setRefreshing(false);
    });
  }, [HOME_LIST_SUBSCRIPTION_OWNER, accountGeneration, armDirectoryBudget, clearDirectoryBudget, readDeviceList, deviceIdentityCacheReady,
    homeCacheUserId, hydrateDeviceSessions, reconcileDeviceViews, reconcileHomeDeviceSyncScope,
    revokedDevices, softInvalidateDeviceMirror]);
  // A manual refresh also recovers the teammate section: roster, group chats and cloud companions.
  const homeRoster = teammatesSectionContext.shared;
  const refreshHome = useCallback(() => {
    const owner = accountGeneration;
    const scope = displayOrderScopeRef.current;
    const completion = loadHome({ visible: true }).then(async () => {
      // A refresh queued behind startup must wait for that queued batch too.
      while (syncInFlightRef.current) await syncInFlightRef.current;
      if (homeAccountGenerationRef.current !== owner || displayOrderScopeRef.current !== scope) return;
      // A settled startup load cannot satisfy a manual refresh. Join a live
      // load for the current scope or start a fresh one after the list batch.
      await reloadHostProjectOrderRef.current?.();
      if (homeAccountGenerationRef.current === owner && displayOrderScopeRef.current === scope) resetDisplayOrder();
    });
    if (homeRoster) {
      void homeRoster.roster.refresh();
      if (homeRoster.groups.supported) void homeRoster.groups.refresh();
      setTeammatesRefreshKey(key => key + 1);
    }
    return completion;
  }, [accountGeneration, homeRoster, loadHome, resetDisplayOrder]);
  loadHomeRef.current = loadHome;

  // 冷启动先画缓存:上次 loadHome 成功的设备+会话快照种入 store,先把列表画出来(消除首屏强制
  // spinner);loadHome 返回后由 setDeviceSessions / removeDevice 正常覆盖收敛。缓存为空时列表
  // 保持空、现有 spinner 行为不变。缓存画出的设备只标记「同步中」既有中间态(设备菜单脉冲点),
  // 不进入 devices state——它们不是 live 设备,新建对话的可用性判定仍以 live 数据为准。
  useEffect(() => {
    const expectedAccountGeneration = accountGeneration;
    // 缓存按账号键控:userId 未就绪(理论上首页必已登录,防御性兜底)时不读,直接放行首帧。
    if (!homeCacheUserId) {
      setHomeListCacheHydrated(true);
      return;
    }
    let cancelled = false;
    const replayReadyDevices = () => {
      if (cancelled || homeAccountGenerationRef.current !== expectedAccountGeneration) return;
      for (const [deviceId, ready] of offlineReplayReadyDevicesRef.current) {
        if (ready.accountGeneration !== expectedAccountGeneration) continue;
        if (getMobileOfflineInboxIntentsForDevice(deviceId).length === 0) continue;
        triggerOfflineInboxReplayForDevice(
          deviceId,
          ready.accountGeneration,
          ready.homeSyncGeneration,
        );
      }
    };
    const offOfflineIntents = subscribeMobileOfflineInboxIntents(replayReadyDevices);
    void hydrateMobileOfflineInboxIntents(homeCacheUserId).then(replayReadyDevices);
    const read = startBoundedStartupRead(
      getCachedHomeListState(homeCacheUserId),
      { devices: [], displayOrder: null },
    );
    const applySnapshot = async (snapshot: Awaited<ReturnType<typeof getCachedHomeListState>>) => {
      await syncInFlightRef.current;
      if (
        cancelled
        || homeAccountGenerationRef.current !== expectedAccountGeneration
        || lastSyncedAtRef.current !== null
      ) return;
      setDisplayOrderSeed(snapshot.displayOrder);
      for (const device of snapshot.devices) {
        if (device.projectAliases) hydrateRemoteProjectAliases(homeCacheUserId, device.deviceId, device.projectAliases);
        remoteSessionStore.hydrateDeviceSessionsIfEmpty(device.deviceId, device.deviceName, device.sessions);
      }
    };
    void read.initial
      .then(async (initial) => {
        await applySnapshot(initial.value);
        if (initial.timedOut) void read.completion.then((late) => {
          if (late.ok) void applySnapshot(late.value);
        });
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled && homeAccountGenerationRef.current === expectedAccountGeneration) {
          setHomeListCacheHydrated(true);
        }
      });
    return () => {
      cancelled = true;
      offOfflineIntents();
    };
  }, [accountGeneration, homeCacheUserId, triggerOfflineInboxReplayForDevice, updateDeviceConnectionState]);

  useEffect(() => {
    let cancelled = false;
    const read = startBoundedStartupRead(
      loadDeviceIdentityCache(),
      createEmptyDeviceIdentityCache(),
    );
    void read.initial
      .then(async (initial) => {
        if (cancelled) return;
        deviceIdentityCacheRef.current = initial.value;
        deviceIdentityCachePersistReadyRef.current = !initial.timedOut;
        setDeviceIdentityCacheReady(true);
        if (!initial.timedOut) return;

        const late = await read.completion;
        if (cancelled) return;
        if (late.ok) {
          deviceIdentityCacheRef.current = late.value;
          deviceIdentityCachePersistReadyRef.current = true;
          const reconciled = reconcileDeviceViews(devicesRef.current);
          devicesRef.current = reconciled.devices;
          if (reconciled.viewsChanged) setDevices(reconciled.devices);
          return;
        }

        deviceIdentityCachePersistReadyRef.current = true;
        if (deviceIdentityCachePersistPendingRef.current) void saveDeviceIdentityCache(deviceIdentityCacheRef.current);
      });
    return () => {
      cancelled = true;
    };
  }, [reconcileDeviceViews]);

  // 冷启动恢复上次的首页视图偏好(设备范围 + 显示菜单);用户已手动操作过则不覆盖。
  useEffect(() => {
    const expectedAccountGeneration = homeAccountGenerationRef.current;
    let cancelled = false;
    const read = startBoundedStartupRead<HomeViewPreferences | null>(
      readHomeViewPreferences(preferenceOwnerRef.current),
      null,
    );
    // 分组收起记录单独读取:与显示偏好互不牵连,任何一边读失败都不影响另一边恢复。
    const collapseRead = startBoundedStartupRead<HomeCollapsePreferences | null>(
      readHomeCollapsePreferences(preferenceOwnerRef.current),
      null,
    );
    const applyCollapse = (collapse: HomeCollapsePreferences | null) => {
      if (!collapse || restoredView) return;
      if (cancelled || homeAccountGenerationRef.current !== expectedAccountGeneration) return;
      const touched = viewSession.read<string[]>('collapseTouchedFields', []);
      // 直接写入视图会话:恢复出来的值不需要再落盘一次;用户已动过的分组保持其选择。
      for (const key of ['pinnedCollapsed', 'sharedCollapsed', 'collapsedProjectKeys', 'expandedAutomationGroups'] as const) {
        if (collapse[key] !== undefined && !touched.includes(key)) viewSession.write(key, collapse[key]);
      }
    };
    const applyPreferences = (preferences: HomeViewPreferences | null) => {
      if (!preferences || restoredView) return;
      if (cancelled || homeAccountGenerationRef.current !== expectedAccountGeneration) return;
      // A late read still restores the other mode and any display preference the user hasn't changed.
      const { projectFilter, teammateFilter, pluginFilter, vendorFilter, lastActivityFilter, hideAutomations, hideIm, hideTaskCreated } = preferences;
      setTaskFilters(current => ({ projectFilter, teammateFilter, pluginFilter, vendorFilter, lastActivityFilter, hideAutomations, hideIm, hideTaskCreated,
        viewMode: preferences.viewMode, taskInfoFields: preferences.taskInfoFields, ...current }));
      setInboxFilters(current => ({ ...preferences.inboxFilters, ...current }));
      if (viewPrefsTouchedRef.current) return;
      setGroupByProject(preferences.groupByProject);
      setGroupDevice(preferences.groupDevice);
      setPinnedView(preferences.pinnedView);
      setPinnedSort(preferences.pinnedSort);
      setPinnedOrder(preferences.pinnedOrder);
      setGroupDialogue(preferences.groupDialogue);
      setGroupAutomation(preferences.groupAutomation);
      setGroupIm(preferences.groupIm);
      setSortBy(preferences.sortBy);
      setStatusFilter(preferences.statusFilter);
      setProjectOrder(preferences.projectOrder);
      setManualProjectOrder(preferences.manualProjectOrder);
      setTaskListMode(preferences.taskListMode ?? 'tasks');
      if (preferences.selectedDevice) {
        setSelectedDeviceId(preferences.selectedDevice.deviceId);
        setRestoredDeviceName(preferences.selectedDevice.name);
        restoredSelectionUnvalidatedRef.current = true;
      }
    };
    void collapseRead.initial.then((initial) => {
      applyCollapse(initial.value);
      // 超时只是不再等待,迟到的值仍会补上用户没动过的分组。
      if (initial.timedOut) void collapseRead.completion.then((late) => { if (late.ok) applyCollapse(late.value); });
    });
    void read.initial
      .then((initial) => {
        applyPreferences(initial.value);
        if (initial.timedOut) {
          // Native storage can occasionally settle after the startup budget. Let Home start
          // with its safe defaults, then narrow the live scope if the untouched preference
          // eventually arrives; a permanently stuck read can no longer block networking.
          void read.completion.then((late) => {
            if (late.ok) applyPreferences(late.value);
          });
        }
      })
      .finally(() => {
        // The preference values are generation-fenced above, but this startup gate belongs to
        // the mounted Home screen rather than to one account. If the user switches accounts while
        // the bounded read is settling, the old values must stay ignored while the new account is
        // still allowed to start networking with safe defaults.
        if (!cancelled) { viewSession.write('preferencesHydrated', true); setHomeViewPreferencesHydrated(true); }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // 卸载时取消所有延后中的 schedule-index hydration 与 mutation-rerun 定时器,避免回调在卸载后更新状态。
  useEffect(() => {
    const registry = scheduleIndexDeferRegistryRef.current;
    const rerunTracker = homeHydrateRerunTrackerRef.current;
    return () => {
      registry.cancelAll();
      rerunTracker.cancelAll();
    };
  }, []);

  useEffect(() => {
    if (scheduleMirrorInvalidations.size === 0) return;
    const invalidatedDeviceIds = new Set(scheduleMirrorInvalidations.keys());
    const sessionIds = remoteSessionStore.getSessions()
      .filter((session) => !!session.deviceLinkDeviceId && invalidatedDeviceIds.has(session.deviceLinkDeviceId))
      .map((session) => session.id);
    setScheduleIndex((current) => invalidateRunningSessionScheduleEntries(current, sessionIds));
  }, [scheduleMirrorInvalidations]);

  useEffect(() => remoteScheduleEventStore.subscribe(() => {
    const deviceIds = new Set<string>();
    for (const device of devicesRef.current) deviceIds.add(device.deviceId);
    for (const session of remoteSessionStore.getSessions()) {
      if (session.deviceLinkDeviceId) deviceIds.add(session.deviceLinkDeviceId);
    }

    for (const deviceId of deviceIds) {
      if (!homeSyncTargetDeviceIdsRef.current.has(deviceId)) continue;
      const snapshot = remoteScheduleEventStore.getSnapshot(deviceId);
      const version = snapshot.version;
      if (version === 0) {
        scheduleEventVersionsRef.current.delete(deviceId);
        continue;
      }
      if (version === (scheduleEventVersionsRef.current.get(deviceId) ?? 0)) continue;
      scheduleEventVersionsRef.current.set(deviceId, version);
      const projection = snapshot.lastProjection;
      const sessionIds = remoteSessionStore.getSessions()
        .filter((session) => session.deviceLinkDeviceId === deviceId)
        .map((session) => session.id);
      if (snapshot.scheduleTimings.size > 0 && sessionIds.length > 0) {
        const deviceSessionSet = new Set(sessionIds);
        setScheduleIndex((current) => applyRemoteScheduleTimingsToIndex(
          current,
          snapshot.scheduleTimings,
          deviceSessionSet,
        ));
      }
      if (projection?.refresh.sessionIndex !== true && projection?.runPatch.status !== 'running') continue;
      // scheduler 触发的新一次运行不会广播 local-db:sessions:created(桌面 runner 只发
      // schedule 事件),新 run 的会话不会自己进列表。事件带的 sessionId 不在本地列表时,
      // 先触发该设备重拉会话列表 —— hydrate 完成后其内部的 defer 会用新列表刷新 schedule
      // 索引(此处用旧列表刷,新会话的 running/未读条目会被 replaceSessionScheduleIndexEntries
      // 按 sessionIds 白名单丢弃,手机将一直看不到"任务正在运行")。
      const boundSessionId = projection.runPatch.sessionId;
      // An overflow summary may have dropped bindings for sessions missing
      // from Home, even when its last retained binding is already known.
      const scheduleOverflow = projection.event.type === 'unknown' && projection.event.rawType === 'resync';
      if (scheduleOverflow || (boundSessionId && !sessionIds.includes(boundSessionId))) {
        remoteSessionStore.requestReseed(deviceId);
        continue;
      }
      // 首页被盖住时刷新会被门禁跳过；记下这台，回首页再刷，不在返回时兜底全量刷新。
      if (!screenFocusedRef.current) {
        markHomeScheduleIndexDirty(deviceId);
        continue;
      }
      refreshDeviceScheduleIndex(deviceId, sessionIds);
    }
  }), [refreshDeviceScheduleIndex]);

  // 刷新首页的自动化角标(scheduleIndex)。整轮返回(首次、后台、重连、离开太久)兜底刷新
  // 所有设备:那些情况下自动化事件可能漏收。普通返回只刷新离开期间收到过事件的设备——
  // 事件走首页常驻的 `sessions` 订阅,离开期间照常到达(见 homeScheduleIndexDirtyRef)。
  const refreshHomeScheduleIndexes = useCallback((onlyDeviceIds?: ReadonlySet<string>) => {
    for (const device of devicesRef.current) {
      if (!homeSyncTargetDeviceIdsRef.current.has(device.deviceId)) continue;
      if (onlyDeviceIds && !onlyDeviceIds.has(device.deviceId)) continue;
      const sessionIds = remoteSessionStore.getSessions()
        .filter((session) => session.deviceLinkDeviceId === device.deviceId)
        .map((session) => session.id);
      if (sessionIds.length === 0) continue;
      refreshDeviceScheduleIndex(device.deviceId, sessionIds);
    }
  }, [refreshDeviceScheduleIndex]);

  // 初次加载 + 每次重连(connectionEpoch 变化)都全量刷新。presence 只在状态"变化"时广播、
  // 服务端没有面向新连接的全量重放,后台期间(client.stop)漏掉的上/下线事件只能靠重连时
  // 重拉 REST 快照兜底,否则设备可用性会一直停留在断线前的旧状态。loadHome 内部有
  // syncInFlight 去重,冷启动时与上线瞬间的两次触发只会实际执行一次。
  // 首次触发同时等首页列表缓存种入完成(homeListCacheHydrated,AsyncStorage 读一个小 key,毫秒级):
  // 保证缓存先画、fresh 后覆盖的顺序确定,避免 loadHome 清理下线设备后缓存又把 stale shard 种回去。
  // 所有整轮同步触发（首次、回前台、重连、需整轮的回首页、依赖变化）都经过这里：先登记整轮
  // 重拉请求，再尝试执行。请求只由在它之后开始的 loadHome 整轮成功提交清除；失焦、缓存未就绪、
  // 设备清单失败或中途失焦退出都会保留它，下次回首页仍整轮重拉。
  const startSilentHomeSync = useCallback(() => {
    requestHomeFullReload();
    if (!screenFocusedRef.current) return;
    if (!deviceIdentityCacheReady || !homeListCacheHydrated || !homeViewPreferencesHydrated) return;
    void loadHome({ visible: false });
  }, [deviceIdentityCacheReady, homeListCacheHydrated, homeViewPreferencesHydrated, loadHome, requestHomeFullReload]);

  const shouldRetryHomeDirectory = screenFocused && active && homeAppActive && status === 'online'
    && network !== 'unavailable' && !isBlockingConnectionIssue(connectionIssue)
    && homeDirectoryRetryAttempt > 0;
  useEffect(() => {
    if (!shouldRetryHomeDirectory) return;
    const retry = setTimeout(() => {
      if (!screenFocusedRef.current || AppState.currentState !== 'active' || syncInFlightRef.current) return;
      startSilentHomeSync();
    }, 15_000 * 2 ** Math.min(homeDirectoryRetryAttempt - 1, 2));
    return () => clearTimeout(retry);
  }, [homeDirectoryRetryAttempt, shouldRetryHomeDirectory, startSilentHomeSync]);

  useEffect(() => {
    if (!screenFocused) homeBlurredAtRef.current = Date.now();
  }, [screenFocused]);

  // 从任务 / 设置等页面返回首页：离开期间订阅一直在、补丁一直在收，只补拉判定为可能漏了
  // 推送的设备。离开太久或尚未完成首轮同步时退回整轮 loadHome。
  const refillStaleHomeDevices = useCallback((deviceIds: readonly string[]) => {
    if (deviceIds.length === 0) return;
    const expectedAccountGeneration = accountGeneration;
    const selectedDeviceIdAtStart = selectedDeviceIdRef.current;
    const stale = new Set(deviceIds);
    const rows = homeSyncRowsRef.current.filter((item) => stale.has(item.device.deviceId));
    void runHomeDeviceSyncBatch(rows, async (item) => (
      hydrateDeviceSessions(item.device, expectedAccountGeneration)
    )).then((results) => {
      if (
        homeAccountGenerationRef.current !== expectedAccountGeneration
        || selectedDeviceIdRef.current !== selectedDeviceIdAtStart
      ) return;
      const failures = results
        .filter((result) => !result.superseded && result.failure)
        .map((result) => result.failure as HomeDeviceFailure);
      if (failures.length > 0) setError(failures);
      else if (results.some((result) => !result.superseded)) setError(null);
    });
  }, [accountGeneration, hydrateDeviceSessions]);

  // Android can recreate the activity or resume the JS runtime without a fresh React
  // mount. Foreground is therefore an authoritative trigger alongside the initial mount
  // and reconnect; loadHome single-flights these overlapping cold-start calls.
  useFocusEffect(
    useCallback(() => {
      // The focus event can fire before useIsFocused re-renders this screen. Navigation has
      // already confirmed focus, so open the scope gate now instead of skipping this return.
      screenFocusedRef.current = true;
      const blurredAt = homeBlurredAtRef.current;
      const forceFull = homeFullReloadOnFocusRef.current !== null;
      homeBlurredAtRef.current = null;
      const canReuseRoster = homeDeviceRosterPublisher.reclaimOnFocus(
        accountGeneration,
        HOME_LIST_SUBSCRIPTION_OWNER,
        deviceRosterStateRef.current,
        devicesRef.current,
        remoteSessionStore.getDeviceIdentity(),
      );
      const plan = planHomeListFocusReturn({
        forceFull: forceFull || !canReuseRoster,
        blurredAt,
        lastSyncedAt: lastSyncedAtRef.current,
        now: Date.now(),
        deviceIds: homeSyncRowsRef.current.map((item) => item.device.deviceId),
        freshness: homeListFreshnessRef.current,
        listMutationEpoch: (deviceId) => remoteSessionStore.captureDeviceSessionListMutationEpoch(deviceId),
      });
      const scheduleDirty = new Set(homeScheduleIndexDirtyRef.current.keys());
      if (plan.kind === 'refill') {
        refillStaleHomeDevices(plan.deviceIds);
        if (scheduleDirty.size > 0) refreshHomeScheduleIndexes(scheduleDirty);
        return;
      }
      refreshHomeScheduleIndexes();
      startSilentHomeSync();
    }, [refillStaleHomeDevices, refreshHomeScheduleIndexes, startSilentHomeSync, accountGeneration, HOME_LIST_SUBSCRIPTION_OWNER]),
  );

  // Close the focus ref synchronously on navigation blur (before React re-renders
  // useIsFocused) so in-flight sync commits and schedule pushes stop immediately.
  useFocusEffect(
    useCallback(() => () => {
      screenFocusedRef.current = false;
    }, []),
  );

  // A late roster denial clears only the account device projection; provider/group
  // catalogs and healthy direct links are separate authorities. The sync effect
  // below deliberately does not depend on rosterVersion: a retry from the denial
  // itself would recreate the 403 -> notification -> read feedback loop. Reconnect,
  // foreground and manual refresh remain the legitimate triggers.
  useEffect(() => {
    if (rosterVersion === 0) return;
    setHomeDirectoryRetryAttempt(0);
    devicesRef.current = [];
    setDevices([]);
    setDirectoryAuthoritative(false);
    const ownerGeneration = homeAccountGenerationRef.current;
    if (homeDeviceRosterPublisher.shouldClearRoster(
      ownerGeneration,
      HOME_LIST_SUBSCRIPTION_OWNER,
      deviceRosterStateRef.current,
      screenFocusedRef.current,
    )) {
      homeDeviceRosterPublisher.claim(ownerGeneration, HOME_LIST_SUBSCRIPTION_OWNER);
      deviceRosterStateRef.current = 'cleared';
      setDeviceRosterState('cleared');
    } else {
      deviceRosterStateRef.current = 'none';
      setDeviceRosterState('none');
    }
    setDeviceConnectionStates({});
  }, [HOME_LIST_SUBSCRIPTION_OWNER, rosterVersion]);

  useEffect(() => {
    startSilentHomeSync();
    const subscription = AppState.addEventListener('change', (nextState) => {
      setHomeAppActive(nextState === 'active');
      setHomeAppBackgrounded(nextState === 'background');
      // 退后台后连接会在宽限期后停掉，期间的推送无从补齐：回前台一律按需重拉。
      if (nextState === 'background') homeListFreshnessRef.current.invalidateAll();
      if (nextState === 'active') startSilentHomeSync();
    });
    return () => subscription.remove();
  }, [connectionEpoch, startSilentHomeSync]);

  // 把当前权威设备列表注入 remoteSessionStore,让 store 给所有 useRemoteSessions 消费者(首页项目卡、
  // 设备详情页)统一算展示用 canonicalDeviceId:re-link 后残留的 stale shard 会话按设备名唯一匹配认领回
  // 当前设备,首页归并进哪张卡、详情页就能看到同样这批会话(消除「卡片 N 条、点进去 N-1 条」)。
  useEffect(() => {
    const policy = homeDeviceRosterPublisher.canPublish(
      accountGeneration,
      HOME_LIST_SUBSCRIPTION_OWNER,
      deviceRosterState,
      devices.length,
    );
    if (policy.publishIdentity) {
      remoteSessionStore.setDeviceIdentity(devices.map((device) => ({ deviceId: device.deviceId, name: device.name })));
    }
    if (policy.publishDirectory) {
      remoteSessionStore.setDeviceDirectory(
        devices.map((device) => ({
          deviceId: device.deviceId,
          name: device.name,
          online: device.online,
          isSelf: device.isSelf,
        })),
        directoryAuthoritative,
      );
    }
  }, [HOME_LIST_SUBSCRIPTION_OWNER, accountGeneration, deviceRosterState, devices, directoryAuthoritative, screenFocused]);

  useEffect(() => {
    if (!deviceIdentityCacheReady || !lastPresenceSnapshot) return;
    // Pre-warmed unfocused Home instances (e.g. hidden task drawer) that have never loaded
    // a device roster must not synthesize a single-device list or write identity cache from
    // ambient presence snapshots; they fetch the authoritative roster on first focus.
    if (!screenFocusedRef.current && deviceRosterStateRef.current === 'none') return;
    const snapshots = lastPresenceBatch?.length ? lastPresenceBatch : [lastPresenceSnapshot];
    const isFreshBatch = lastPresenceBatch?.length
      ? lastPresenceBatchProcessedRef.current !== lastPresenceBatch
      : lastPresenceSnapshotProcessedRef.current !== lastPresenceSnapshot;
    if (isFreshBatch) {
      lastPresenceBatchProcessedRef.current = lastPresenceBatch?.length ? lastPresenceBatch : null;
      lastPresenceSnapshotProcessedRef.current = lastPresenceSnapshot;
      markPresenceFresh(presenceFreshnessRef.current, lastPresenceSnapshot.deviceId);
      for (const snap of snapshots) {
        if (snap.deviceId !== lastPresenceSnapshot.deviceId) {
          markPresenceFresh(presenceFreshnessRef.current, snap.deviceId);
        }
      }
    }
    let nextDevices: readonly DeviceView[] = devicesRef.current;
    let anyChanged = false;
    const becameControllableDevices: DeviceView[] = [];
    for (const snap of snapshots) {
      const result = patchDeviceViewsWithPresence(
        nextDevices,
        snap,
        selfDeviceId,
      );
      nextDevices = result.devices;
      if (result.changed) anyChanged = true;
      if (result.device && result.becameControllable) {
        becameControllableDevices.push(result.device);
      }
    }
    const reconciled = reconcileDeviceViews(nextDevices);
    devicesRef.current = reconciled.devices;
    if (anyChanged || reconciled.viewsChanged) setDevices(reconciled.devices);
    for (const candidate of becameControllableDevices) {
      const hydratedDevice =
        reconciled.devices.find((device) => device.deviceId === candidate.deviceId) ?? candidate;
      if (!isCurrentHomeSyncTarget(hydratedDevice.deviceId)) continue;
      void hydrateDeviceSessions(hydratedDevice).then((hydrateResult) => {
        if (hydrateResult.superseded) return;
        if (hydrateResult.failure) setError(hydrateResult.failure);
        else setError(null);
      });
    }
  }, [deviceIdentityCacheReady, hydrateDeviceSessions, isCurrentHomeSyncTarget, lastPresenceBatch, lastPresenceSnapshot, reconcileDeviceViews, selfDeviceId]);

  // Auto-heal revoked access: a host only signals a re-grant by accepting a fresh request, so on
  // every (re)connect silently re-probe each revoked device. The one-row invoke clears the
  // in-memory revoked mark on success (withAccessRevokedHandling) without retaining a hidden
  // list subscription. Scope reconciliation then hydrates it only when it is actually visible.
  useEffect(() => {
    if (status !== 'online') return;
    // Skip duplicate reconnect probes from uninitialized hidden drawer Home instances.
    if (!screenFocusedRef.current && deviceRosterStateRef.current === 'none') return;
    const revoked = revokedDevicesStore.getSnapshot();
    if (revoked.size === 0) return;
    void runHomeDeviceSyncBatch([...revoked], (deviceId) => (
      homeDeviceSyncLimiterRef.current.run(() => probeRevokedDeviceAccess(deviceId))
    ));
  }, [connectionEpoch, probeRevokedDeviceAccess, status]);

  // Close the revoked tip automatically once access is restored (auto-heal or manual retry).
  useEffect(() => {
    if (revokedTipDeviceId && !revokedDevices.has(revokedTipDeviceId)) setRevokedTipDeviceId(null);
  }, [revokedDevices, revokedTipDeviceId]);

  const retryRevokedDevice = useCallback(async (deviceId: string) => {
    const expectedAccountGeneration = accountGeneration;
    const device = devicesRef.current.find((item) => item.deviceId === deviceId);
    if (!device) return;
    // 同设备重试仍在飞行中时直接忽略,防止连点/引导页重复触发叠加请求。
    if (retryingDeviceIdsRef.current.has(deviceId)) return;
    retryingDeviceIdsRef.current.add(deviceId);
    setRetryingDeviceIds(new Set(retryingDeviceIdsRef.current));
    try {
      await homeDeviceSyncLimiterRef.current.run(
        () => probeRevokedDeviceAccess(device.deviceId, expectedAccountGeneration),
        'foreground',
      );
    } finally {
      if (homeAccountGenerationRef.current !== expectedAccountGeneration) return;
      // Retry state is scoped per device; only clear this request to avoid clearing another in-flight retry.
      retryingDeviceIdsRef.current.delete(deviceId);
      setRetryingDeviceIds(new Set(retryingDeviceIdsRef.current));
    }
    // probe invoke clears the revoked mark on success; the tip-close effect handles dismissal.
  }, [accountGeneration, probeRevokedDeviceAccess]);

  // 菜单 Modal 完全关闭(淡出结束 + 卸载)后,执行延后的弹窗动作。
  const handleDeviceMenuClosed = useCallback(() => {
    const action = pendingMenuActionRef.current;
    if (!action) return;
    pendingMenuActionRef.current = null;
    action();
  }, []);

  const handleChromeMenuClosed = useCallback(() => {
    const action = pendingMenuActionRef.current;
    if (!action) return;
    pendingMenuActionRef.current = null;
    action();
  }, []);

  // 菜单展开时清掉上一轮残留的延后动作(例如淡出中途被重新展开,onClosed 未触发的情况)。
  const openDeviceMenu = useCallback(() => {
    pendingMenuActionRef.current = null;
    setChromeMenuOpen(false);
    setDeviceMenuOpen(true);
  }, []);

  const openChromeMenu = useCallback(() => {
    if (chromeMenuOpen) return;
    playHaptic('commit');
    pendingMenuActionRef.current = null;
    setDeviceMenuOpen(false);
    setChromeMenuOpen(true);
  }, [chromeMenuOpen]);

  const onListScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    homeScrollY.value = event.nativeEvent.contentOffset.y;
    if (scrollRestored.current) viewSession.write('scrollOffset', homeScrollY.value);
    const next = event.nativeEvent.contentOffset.y > 8;
    setHeaderFrosted((current) => (current === next ? current : next));
  }, [homeScrollY, viewSession]);

  const directoryBudget = directoryBudgetRef.current;
  const directoryBudgetObservedExpired = observeDirectoryBudgetExpiry(
    directoryBudget, Date.now(), performance.now(),
  );
  if (directoryBudgetObservedExpired) scheduleDirectoryBudgetRetirement(directoryBudget, retireDirectoryBudget);
  const visibleDevices = directoryBudgetObservedExpired ? EMPTY_DEVICES : devices;
  useEffect(() => {
    if (visibleDevices.length > 0) recordMobileDeviceIconMetadata(visibleDevices);
  }, [visibleDevices]);
  const deviceRows = useMemo(
    () => toDeviceListItems(visibleDevices, Date.now(), revokedDevices),
    [visibleDevices, i18nInstance.resolvedLanguage, revokedDevices],
  );
  // 不随首页失焦清空：被任务页等盖住时保留订阅与镜像，增量补丁照常到达；
  // 不可见 / 不可用的设备仍由 resolveHomeDeviceSyncIds 排除并 release。
  const homeSyncDeviceIds = useMemo(() => resolveHomeDeviceSyncIds(
    deviceRows.map((item) => ({
      canOpen: item.canOpen,
      deviceId: item.device.deviceId,
    })),
    active ? selectedDeviceId : null,
  ), [deviceRows, selectedDeviceId, active]);
  const homeSyncDeviceIdSet = useMemo(() => new Set(homeSyncDeviceIds), [homeSyncDeviceIds]);
  const homeSyncRows = useMemo(
    () => deviceRows.filter((item) => homeSyncDeviceIdSet.has(item.device.deviceId)),
    [deviceRows, homeSyncDeviceIdSet],
  );
  homeSyncRowsRef.current = homeSyncRows;

  useEffect(() => {
    const expectedAccountGeneration = accountGeneration;
    const selectedDeviceIdAtStart = selectedDeviceIdRef.current;
    const diff = reconcileHomeDeviceSyncScope(homeSyncDeviceIds);
    if (diff.acquire.length === 0) return;
    const acquireIds = new Set(diff.acquire);
    const rows = homeSyncRows.filter((item) => acquireIds.has(item.device.deviceId));
    void runHomeDeviceSyncBatch(rows, async (item) => (
      hydrateDeviceSessions(item.device, expectedAccountGeneration)
    )).then((results) => {
      if (
        homeAccountGenerationRef.current !== expectedAccountGeneration
        || selectedDeviceIdRef.current !== selectedDeviceIdAtStart
      ) return;
      const failures = results
        .filter((result) => !result.superseded && result.failure)
        .map((result) => result.failure as HomeDeviceFailure);
      if (failures.length > 0) setError(failures);
      else if (results.some((result) => !result.superseded)) setError(null);
    });
  }, [accountGeneration, homeSyncDeviceIds, homeSyncRows, hydrateDeviceSessions, reconcileHomeDeviceSyncScope, selectedDeviceId]);

  useEffect(() => {
    const unregisters = homeSyncRows.map((item) =>
      remoteSessionStore.registerReseedHandler(item.device.deviceId, () => {
        // 首页被盖住时 hydrate 会被 scope 门禁跳过；先记下失效，回到首页再补拉这台。
        homeListFreshnessRef.current.invalidate(item.device.deviceId);
        void hydrateDeviceSessions(item.device, accountGeneration, {
          trailingIfInFlight: true,
        }).then((hydrateResult) => {
          if (hydrateResult.superseded) return;
          if (hydrateResult.failure) setError(hydrateResult.failure);
          else setError(null);
        });
      }),
    );
    return () => {
      for (const unregister of unregisters) unregister();
    };
  }, [accountGeneration, homeSyncRows, hydrateDeviceSessions]);

  const deviceModels = useMemo(() => deviceRows.map((item) => ({
    canOpen: item.canOpen,
    deviceId: item.device.deviceId,
    name: item.device.name,
    state: item.state,
    statusDetail: item.statusDetail,
    statusLabel: item.statusLabel,
  })), [deviceRows]);
  useEffect(() => {
    let cancelled = false;
    remoteHomeCollectionsRef.current = [];
    setRemoteHomeCollections([]);
    setResourceCacheAccount(null);
    void readRemoteResourceSnapshot(homeCacheUserId).then((snapshot) => {
      if (cancelled) return;
      remoteHomeCollectionsRef.current = snapshot.home;
      setRemoteHomeCollections(snapshot.home);
      setResourceCacheAccount(accountGeneration);
    });
    return () => { cancelled = true; };
  }, [accountGeneration, homeCacheUserId]);
  // Busy state and last-seen time arrive with every presence message and do not change
  // which computers are asked; rerun discovery only for what it actually reads.
  const discoveryDevicesRef = useRef(deviceModels);
  discoveryDevicesRef.current = deviceModels;
  const discoveryDevicesKey = remoteResourceDiscoveryKey(deviceModels);
  const hasSyncedOnce = lastSyncedAt !== null;
  useEffect(() => {
    const discoveryDevices = discoveryDevicesRef.current;
    if (resourceCacheAccount !== accountGeneration || !homeListCacheHydrated || (discoveryDevices.length === 0 && !hasSyncedOnce)) return;
    if (!screenFocused || !active) return;
    const targets = remoteResourceDiscoveryTargets(discoveryDevices, remoteHomeCollectionsRef.current);
    if (targets.length === 0) {
      remoteHomeCollectionsRef.current = [];
      setRemoteHomeCollections([]);
      return;
    }
    let controller: AbortController | undefined;
    const discover = () => {
      if (AppState.currentState !== 'active' || (controller && !controller.signal.aborted)) return;
      const current = new AbortController();
      controller = current;
      const isCurrent = () => !current.signal.aborted && homeAccountGenerationRef.current === accountGeneration;
      const publish = (collections: RemoteHomeCollection[]) => {
        if (!isCurrent()) return;
        remoteHomeCollectionsRef.current = collections;
        setRemoteHomeCollections(collections);
        void cacheRemoteResourceHome(homeCacheUserId, collections);
      };
      void discoverRemoteHomeCollections(
        (deviceId, channel, args) => invoke(deviceId, channel, args, {
          background: true,
          preSend: () => {
            if (!isCurrent() || !screenFocusedRef.current || AppState.currentState !== 'active'
              || !discoveryDevicesRef.current.some((device) => device.deviceId === deviceId && device.canOpen))
              throw new Error('Remote discovery superseded');
          },
        }),
        targets,
        i18nInstance.language,
        remoteHomeCollectionsRef.current,
        publish,
        current.signal,
      ).catch(() => {
        // Optional discovery keeps the same-account snapshot on failure; healthy
        // hosts publish immediately while only failed hosts consume the retry budget.
      });
    };
    discover();
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') discover();
      else controller?.abort();
    });
    return () => {
      controller?.abort();
      subscription.remove();
    };
  }, [
    screenFocused,
    active,
    accountGeneration,
    connectionEpoch,
    resourceCacheAccount,
    hasSyncedOnce,
    homeListCacheHydrated,
    homeCacheUserId,
    discoveryDevicesKey,
    i18nInstance.language,
    invoke,
  ]);
  useEffect(() => {
    const policy = homeDeviceRosterPublisher.canPublish(
      accountGeneration,
      HOME_LIST_SUBSCRIPTION_OWNER,
      deviceRosterState,
      devices.length,
    );
    if (!policy.publishSearchModels) return;
    remoteSessionStore.setConversationSearchDeviceModels(deviceModels.map((item) => ({
      canOpen: item.canOpen,
      deviceId: item.deviceId,
      name: item.name,
      state: item.state,
    })));
  }, [HOME_LIST_SUBSCRIPTION_OWNER, accountGeneration, deviceModels, deviceRosterState, devices.length, screenFocused]);
  const searchOrigins = useMemo(() => conversationSearchOriginsFromDeviceModels(
    deviceModels,
    {
      selectedDeviceId,
      unresponsiveDeviceIds: unresponsiveDevices,
    },
  ), [deviceModels, selectedDeviceId, unresponsiveDevices]);
  const searchProjects = useMemo(
    () => listConversationSearchProjects(
      excludeOrcaWorkerSessions(sessions),
      new Set(searchOrigins.map((origin) => origin.deviceId)),
      projectAliases,
    ),
    [searchOrigins, sessions, projectAliases],
  );
  const indexedSearch = useConversationSearch({
    enabled: true,
    retainedState: viewSession,
    origins: searchOrigins,
    projects: deviceIdentityCacheReady ? searchProjects : undefined,
    projectAliases,
    pluginSources: pluginFilter,
  });
  const searchQuery = indexedSearch.query;
  const normalizedSearchQuery = searchQuery.trim();
  const messageSearchVersion = useRemoteMessageVersion(normalizedSearchQuery.length > 0);
  const homeStatusVersion = useRemoteHomeStatusVersion();
  const searchFilterA11y = t('devices.list.search.filterAria', {
    agent: t(`devices.list.search.filter.agent.${indexedSearch.agentFilter}`),
    lastActivity: t(`devices.list.search.filter.lastActivity.${indexedSearch.lastActivityFilter}`),
    projects: indexedSearch.projectSelection === 'all'
      ? t('devices.list.search.filter.allProjects')
      : t('devices.list.search.filter.selectedProjects', { count: indexedSearch.projectSelection.length }),
    sort: t(`devices.list.search.filter.sort.${indexedSearch.sortBy}`),
    status: t(`devices.list.search.filter.status.${indexedSearch.statusFilter}`),
  });
  const searchFilterMenu = useConversationSearchFilterMenu({
    activeCount: indexedSearch.activeFilterCount,
    agentKind: indexedSearch.agentFilter,
    lastActivity: indexedSearch.lastActivityFilter,
    lockedProjects: false,
    onAgentKindChange: indexedSearch.setAgentFilter,
    onLastActivityChange: indexedSearch.setLastActivityFilter,
    onProjectsChange: indexedSearch.setProjectSelection,
    onReset: indexedSearch.resetFilters,
    onSortChange: indexedSearch.setSortBy,
    onStatusChange: indexedSearch.setStatusFilter,
    projectSelection: indexedSearch.projectSelection,
    projects: searchProjects,
    sortBy: indexedSearch.sortBy,
    status: indexedSearch.statusFilter,
  });
  // Directory refreshes can reorder the same computers. Ordering reads depend only on
  // membership and connection generation, not on row identity or display order.
  const projectOrderDeviceIds = useStableValue([...homeSyncDeviceIds].sort(),
    (a, b) => a.length === b.length && a.every((id, index) => id === b[index]));
  useEffect(() => {
    const expectedAccountGeneration = accountGeneration;
    const ids = projectOrderDeviceIds;
    if (ids.length === 0) return undefined;
    let cancelled = false;
    const fence = createProjectOrderFetchFence();
    projectOrderFetchFenceRef.current = fence;
    const startLoad = (force = false) => {
      if (load) return load.completion;
      let pendingIds = ids;
      const loadAttempt = async () => {
        // Project ordering is secondary Home metadata. Let the bounded sessions-list batch
        // finish first so cold start/reconnect does not create a second overlapping six-device
        // fan-out. A queued refresh is included as well; live pushes remain fenced below.
        while (syncInFlightRef.current) {
          await syncInFlightRef.current;
          if (cancelled || homeAccountGenerationRef.current !== expectedAccountGeneration) return false;
        }
        const tokens = new Map(pendingIds.map((deviceId) => [deviceId, fence.begin(deviceId)]));
        const entries = await runHomeDeviceSyncBatch(pendingIds, async (deviceId) => {
          const result = await homeDeviceSyncLimiterRef.current.run(async () => {
            if (
              cancelled
              || homeAccountGenerationRef.current !== expectedAccountGeneration
              || !homeSyncTargetDeviceIdsRef.current.has(deviceId)
            ) return { kind: 'transient' } as const;
            return fetchHostProjectOrder(invoke, deviceId, expectedAccountGeneration, connectionEpoch, { force });
          });
          return [deviceId, result] as const;
        });
        if (cancelled || homeAccountGenerationRef.current !== expectedAccountGeneration) return false;
        for (const [deviceId, result] of entries) {
          if (!fence.shouldApplyFetch(deviceId, tokens.get(deviceId) ?? 0)) continue;
          if (result.kind === 'ok') rememberRemoteProjectOrderStamp(deviceId, result.snapshot.ownerStamp);
        }
        setHostProjectOrders((current) => {
          const next = new Map(current);
          for (const [deviceId, result] of entries) {
            if (!fence.shouldApplyFetch(deviceId, tokens.get(deviceId) ?? 0)) continue;
            if (result.kind === 'ok') next.set(deviceId, result.snapshot);
            else if (result.kind === 'unavailable') next.set(deviceId, UNAVAILABLE_PROJECT_ORDER_SNAPSHOT);
          }
          return next;
        });
        pendingIds = entries.filter(([, result]) => result.kind === 'transient').map(([id]) => id);
        return pendingIds.length > 0;
      };
      const started = startHostProjectOrderLoad(loadAttempt);
      load = started;
      const settled = () => {
        if (load === started) load = null;
      };
      void started.completion.then(settled, settled);
      return started.completion;
    };
    let load: ReturnType<typeof startHostProjectOrderLoad> | null = null;
    const reload = () => startLoad(true);
    reloadHostProjectOrderRef.current = reload;
    void startLoad();
    const unsubscribe = subscribeRemoteProjectOrderChanged((deviceId, snapshot) => {
      if (
        cancelled
        || homeAccountGenerationRef.current !== expectedAccountGeneration
        || !ids.includes(deviceId)
      ) return;
      fence.noteLiveUpdate(deviceId);
      setHostProjectOrders((current) => {
        const next = new Map(current);
        next.set(deviceId, snapshot);
        return next;
      });
    });
    return () => {
      cancelled = true;
      load?.cancel();
      if (reloadHostProjectOrderRef.current === reload) reloadHostProjectOrderRef.current = null;
      unsubscribe();
    };
  }, [accountGeneration, connectionEpoch, projectOrderDeviceIds, invoke]);
  const revokedTipDeviceName = useMemo(
    () => revokedTipDeviceId
      ? deviceModels.find((item) => item.deviceId === revokedTipDeviceId)?.name ?? t('devices.list.thisComputer')
      : null,
    [deviceModels, revokedTipDeviceId, t],
  );
  // 消息预览仅在搜索时构建全局索引；普通首页由行级 selector 消费。pending/live/running
  // 共用低频 homeStatusVersion，普通文本 token 不再重建这些 Map 或 home → sections 链。
  const messagePreviewIndexRaw = useMemo(() => {
    // 普通首页的预览由可见行按 session 订阅。只有搜索需要跨全部任务建立消息索引。
    if (!normalizedSearchQuery) return new Map<string, string>();
    return remoteSessionStore.getSessionListMessagePreviewIndex(sessions);
  }, [messageSearchVersion, normalizedSearchQuery, sessions]);
  const messagePreviewIndex = useStableValue(messagePreviewIndexRaw, mapContentEqual);
  const { pendingInteractionIndex, visibleWorkerIds, workerTargets } = useOrcaQuestionRows(sessions, homeStatusVersion);
  const orcaLeadFollowingKeysRaw = useMemo(() => {
    const keys = new Set<string>();
    const workerIndex = indexActiveOrcaWorkersByLead(sessions);
    for (const session of sessions) {
      if (session.status !== 'active' || session.orcaRole !== 'lead') continue;
      const workers = getActiveOrcaWorkersForLead(workerIndex, session);
      if (workers.some((worker) => scheduleIndex.get(worker.sessionId)?.hasActiveFollowUp === true)) {
        keys.add(orcaLeadSessionKey(session.id, session.deviceLinkDeviceId));
        if (session.canonicalDeviceId && session.canonicalDeviceId !== session.deviceLinkDeviceId) {
          keys.add(orcaLeadSessionKey(session.id, session.canonicalDeviceId));
        }
      }
    }
    return keys;
  }, [sessions, scheduleIndex]);
  const orcaLeadFollowingKeys = useStableValue(
    orcaLeadFollowingKeysRaw,
    (a, b) => a.size === b.size && [...a].every((key) => b.has(key)),
  );
  orcaLeadFollowingKeysRef.current = orcaLeadFollowingKeys;
  const liveActivityIndexRaw = useMemo(() => {
    const next = new Map<string, RemoteSessionLiveActivity>();
    for (const session of sessions) {
      const liveActivity = remoteSessionStore.getSessionLiveActivity(session.id);
      if (liveActivity) next.set(session.id, liveActivity);
    }
    const previous = homeLiveActivityIndexRef.current;
    if (previous.size === next.size) {
      let unchanged = true;
      for (const [sessionId, value] of next) {
        if (previous.get(sessionId) !== value) {
          unchanged = false;
          break;
        }
      }
      if (unchanged) return previous;
    }
    homeLiveActivityIndexRef.current = next;
    return next;
  }, [homeStatusVersion, sessions]);
  const liveActivityIndex = useStableValue(liveActivityIndexRaw, mapContentEqual);
  // 已知归属的问题在 Lead 行提示，缺少归属时保留提问的 Worker。
  const homeSessions = useMemo(() => excludeOrcaWorkerSessions(sessions, visibleWorkerIds), [sessions, visibleWorkerIds]);
  const pluginIconTargets = useMemo(() => {
    const locals = new Set<string>();
    const remotes = new Map<string, { deviceId: string; agentDeviceId: string }>();
    for (const session of homeSessions) {
      const deviceId = session.deviceLinkDeviceId;
      if (deviceId && session.status === 'active' && isPluginEngineSessionKind(session.agentKind)
        && homeSyncDeviceIdSet.has(deviceId)) {
        if (session.agentDeviceId && session.agentDeviceId !== deviceId) {
          remotes.set(`${deviceId}\n${session.agentDeviceId}`, { deviceId, agentDeviceId: session.agentDeviceId });
        } else {
          locals.add(deviceId);
        }
      }
    }
    return {
      locals: [...locals].sort(),
      remotes: [...remotes.values()].sort((a, b) =>
        a.deviceId.localeCompare(b.deviceId) || a.agentDeviceId.localeCompare(b.agentDeviceId)),
    };
  }, [homeSessions, homeSyncDeviceIdSet]);
  const stablePluginIconTargets = useStableValue(pluginIconTargets, (before, after) =>
    before.locals.length === after.locals.length
    && before.locals.every((id, index) => id === after.locals[index])
    && before.remotes.length === after.remotes.length
    && before.remotes.every((item, index) =>
      item.deviceId === after.remotes[index]?.deviceId
      && item.agentDeviceId === after.remotes[index]?.agentDeviceId));
  const pluginIconRemoteHostIds = useMemo(
    () => [...new Set(stablePluginIconTargets.remotes.map((target) => target.deviceId))],
    [stablePluginIconTargets.remotes],
  );
  const pluginInvalidationSignature = usePluginEnginesInvalidationSignature(
    stablePluginIconTargets.locals,
    pluginIconRemoteHostIds,
  );
  const homeIconsVisible = screenFocused && active && homeAppActive && status === 'online';
  useEffect(() => {
    if (!homeIconsVisible) return;
    const releases = [
      ...stablePluginIconTargets.locals.map((deviceId) => retainActivePluginEngineReader(deviceId)),
      ...pluginIconRemoteHostIds.map((hostId) => retainActiveControlledPluginEngineReader(hostId)),
    ];
    return () => {
      for (const release of releases) release();
    };
  }, [homeIconsVisible, stablePluginIconTargets.locals, pluginIconRemoteHostIds]);
  const pluginInvalidationSignatureRef = useRef(pluginInvalidationSignature);
  pluginInvalidationSignatureRef.current = pluginInvalidationSignature;
  const lastPluginInvalidationSignatureRef = useRef(pluginInvalidationSignature);
  const runHomePluginIconPrefetch = useCallback((onlyStale: boolean) => {
    const owner = getMobileAuthOwner();
    let cancelled = false;
    void runHomeDeviceSyncBatch(stablePluginIconTargets.locals, async (deviceId) => {
      if (cancelled || !isMobileAuthOwnerCurrent(owner)) return;
      await prefetchPluginEngineIcons(deviceId, createMobileMakerTransport({ deviceId, invoke }), {
        isActive: () => hasActiveDeviceReader(deviceId),
        onlyStale,
      });
    });
    void runHomeDeviceSyncBatch(stablePluginIconTargets.remotes, async (target) => {
      if (cancelled || !isMobileAuthOwnerCurrent(owner)) return;
      await prefetchControlledPluginEngineIcons(target.deviceId, target.agentDeviceId, invoke, {
        isActive: () => hasActiveControlledReader(target.deviceId),
        onlyStale,
      });
    });
    return () => { cancelled = true; };
  }, [stablePluginIconTargets, invoke]);
  useEffect(() => {
    if (!homeIconsVisible) return;
    lastPluginInvalidationSignatureRef.current = pluginInvalidationSignatureRef.current;
    return runHomePluginIconPrefetch(false);
  }, [homeIconsVisible, runHomePluginIconPrefetch, accountGeneration, connectionEpoch]);
  useEffect(() => {
    if (!homeIconsVisible) return;
    if (pluginInvalidationSignature === lastPluginInvalidationSignatureRef.current) return;
    lastPluginInvalidationSignatureRef.current = pluginInvalidationSignature;
    // Push-driven invalidations only re-read targets whose generation is actually stale so
    // unrelated empty/legacy catalogues are not polled on every peer update.
    return runHomePluginIconPrefetch(true);
  }, [homeIconsVisible, runHomePluginIconPrefetch, pluginInvalidationSignature]);
  const home = useMemo(
    () => buildMobileHomePresentation({
      projectAliases,
      devices: deviceModels,
      liveActivityIndex,
      messagePreviewIndex,
      pendingInteractionIndex,
      scheduleIndex,
      searchQuery,
      selectedDeviceId,
      sessions: homeSessions,
      statusFilter,
      // 未起名会话的显示文案:共享层不兜中文串,由这里给已解析的 i18n 值。
      unnamedLabel: t('session.menu.unnamedTitle'),
    }),
    [deviceModels, liveActivityIndex, messagePreviewIndex, pendingInteractionIndex, scheduleIndex, searchQuery, selectedDeviceId, homeSessions, statusFilter, t, projectAliases],
  );
  // The inbox projection is only displayed in inbox mode; every activity push rebuilds both
  // projections otherwise. `home` stays: filters, empty states and device actions read it.
  const inboxHome = useMemo(
    () => taskListMode === 'inbox' ? buildMobileHomePresentation({
      inboxMode: true,
      projectAliases, devices: deviceModels, liveActivityIndex, messagePreviewIndex,
      pendingInteractionIndex, scheduleIndex, searchQuery, selectedDeviceId,
      sessions: homeSessions, statusFilter: 'all', unnamedLabel: t('session.menu.unnamedTitle'),
    }) : null,
    [deviceModels, liveActivityIndex, messagePreviewIndex, pendingInteractionIndex, scheduleIndex,
      searchQuery, selectedDeviceId, homeSessions, t, projectAliases, taskListMode],
  );
  // 「筛选 › 项目」的候选:设备范围内的项目全集,不受搜索与任务状态影响——否则已选中的项目
  // 会因搜索没命中或当前状态下没有任务而从菜单里消失,用户无法单独取消它。
  // 候选列表只消费项目归属、会话计数与 harness 集合，不依赖 scheduleIndex；省略它可避免每次
  // schedule 推送都重复跑一整遍全量排序与分组。
  const projectFilterUniverse = useMemo(
    () => buildMobileHomePresentation({
      inboxMode: taskListMode === 'inbox',
      projectAliases,
      devices: deviceModels,
      selectedDeviceId,
      sessions: homeSessions,
      statusFilter: 'all',
      unnamedLabel: t('session.menu.unnamedTitle'),
    }),
    [deviceModels, selectedDeviceId, homeSessions, t, projectAliases, taskListMode],
  );
  const hasDeviceGroups = home.deviceFilters.some(device => device.deviceId && canBrowseMobileHomeDevice(device));
  const groupByDevice = taskListMode === 'tasks' && groupDevice && hasDeviceGroups;
  const projectMachineIdentities = useMemo(
    () => buildHomeProjectMachineIdentities(home, {
      getPresenceAvailability, unresponsiveDevices, revokedDevices,
    }, groupByDevice),
    // Presence is read through a stable getter; availability version / connection epoch must
    // refresh icons without rebuilding on relay/direct route-only presenceVersion ticks.
    [home, groupByDevice, getPresenceAvailability, availabilityPresenceVersion, connectionEpoch, unresponsiveDevices, revokedDevices],
  );
  const disconnectedDeviceIds = useMemo(() => {
    const ids = new Set<string>();
    for (const device of visibleDevices) {
      const id = device.deviceId;
      if (revokedDevices.has(id)) {
        ids.add(id);
        continue;
      }
      if (network !== 'unavailable' && status === 'online' && getPresenceAvailability(id) === false) {
        ids.add(id);
      }
    }
    return ids;
  }, [visibleDevices, network, status, getPresenceAvailability, availabilityPresenceVersion, connectionEpoch, revokedDevices]);
  const runningSessionIdsRaw = useMemo(() => {
    const ids = new Set<string>();
    for (const session of homeSessions) {
      if (remoteSessionStore.isSessionRunning(session.id)) ids.add(session.id);
      if (liveActivityIndex.get(session.id)?.phase === 'running') ids.add(session.id);
      if (scheduleIndex.get(session.id)?.running) ids.add(session.id);
    }
    return ids;
  }, [homeSessions, homeStatusVersion, liveActivityIndex, scheduleIndex]);
  const runningSessionIds = useStableValue(
    runningSessionIdsRaw,
    (a, b) => a.size === b.size && [...a].every((id) => b.has(id)),
  );
  const homePriorityItems = useMemo(
    () => mobileHomeSessionItems(taskListMode === 'inbox' && inboxHome ? inboxHome : home),
    [home, inboxHome, taskListMode],
  );
  const priorityContext = useMemo(
    () => (taskListMode === 'inbox' ? collectInboxHomePriorityContext : collectHomePriorityContext)(
      homePriorityItems, runningSessionIds, homeViewedPriorityHold),
    [homePriorityItems, priorityHoldEpoch, runningSessionIds, taskListMode],
  );
  const priorityContextRef = useRef(priorityContext);
  priorityContextRef.current = priorityContext;
  const sortPriorityContext = sortBy === 'priority' ? priorityContext : undefined;
  useEffect(() => {
    if (!leftHomeForSessionRef.current) return;
    // 首页留在导航栈中时仍会收到详情页任务的运行 / 等待状态更新。同步推进 hold,
    // 避免新一轮跑完后旧 unread / waiting 档位重新生效,直到返回首页才跳位。
    if (!advanceCurrentViewedPriorityHold(homeViewedPriorityHold, priorityContext, Date.now())) {
      return;
    }
    setPriorityHoldEpoch((epoch) => epoch + 1);
  }, [priorityContext]);
  const selectedHostOrder = selectedDeviceId ? hostProjectOrders.get(selectedDeviceId) : undefined;
  const hostManualProjectOrder = useMemo(
    () => selectedDeviceId && selectedHostOrder
      ? controllerKeysFromHost(selectedDeviceId, selectedHostOrder)
      : [],
    [selectedDeviceId, selectedHostOrder],
  );
  // The resolver copies the order array. Resolve only when its inputs change:
  // a new array here invalidates every section even on a menu/focus update.
  const displayed = useMemo(
    () => resolveDisplayedProjectOrder(
      resolveProjectOrderWriteScope(selectedDeviceId ? [selectedDeviceId] : 'all', 'local'),
      selectedHostOrder,
      { manualProjectOrder, projectOrder },
      hostManualProjectOrder,
    ),
    [selectedDeviceId, selectedHostOrder, manualProjectOrder, projectOrder, hostManualProjectOrder],
  );
  const displayedProjectOrder = displayed.projectOrder;
  const displayedManualProjectOrder = displayed.manualProjectOrder;
  const displayedHome = taskListMode === 'inbox' && inboxHome ? inboxHome : home;
  const displayedStatus = taskListMode === 'inbox' ? 'all' : statusFilter;
  const sharedGroup = useMemo(() => splitSharedHomeGroup(displayedHome, ownedSharedTasks, {
    sessions: homeSessions, searchQuery, statusFilter: displayedStatus,
  }), [displayedHome, ownedSharedTasks, homeSessions, searchQuery, displayedStatus]);
  const cloudTeammates = useCloudCompanionHome(false);
  const cloudTeammateIds = useMemo(() => new Set(cloudTeammates.actors.filter(actor => actor.kind === 'bot').map(actor => actor.externalId)), [cloudTeammates.actors]);
  const cindyTeammateIds = useMemo(() => new Set(cloudTeammates.cindyIds), [cloudTeammates.cindyIds]);
  const effectiveTeammateFilter = useMemo(() => normalizeTaskTeammateSelection(teammateFilter, cloudTeammateIds, cindyTeammateIds), [teammateFilter, cloudTeammateIds, cindyTeammateIds]);
  const visibleTeammateRows = useMemo(
    () =>
      cloudCompanionRows(
        teammatesSectionContext.shared?.roster.items ?? [],
        cloudTeammates.actors,
        cloudTeammates.deviceNames,
      ),
    [teammatesSectionContext.shared?.roster.items, cloudTeammates.actors, cloudTeammates.deviceNames],
  );
  const teammateOptions = useMemo(() => taskTeammateOptions(
    visibleTeammateRows,
    cloudTeammateIds, i18nInstance.language, cindyTeammateIds,
  ), [visibleTeammateRows, cloudTeammateIds, i18nInstance.language, cindyTeammateIds]);
  const onlineDeviceIds = useMemo(() => {
    const ids = new Set<string>();
    for (const device of deviceModels) {
      if (device.state !== 'offline') ids.add(device.deviceId);
    }
    return ids;
  }, [deviceModels]);
  const teammateTaskGrouping = useMemo(
    () => {
      void homeStatusVersion;
      return groupHomeTeammateTasks({
        sessions: homeSessions,
        teammates: visibleTeammateRows,
        cloudIds: cloudTeammateIds,
        cindyIds: cindyTeammateIds,
        signals: {
          runningSessionIds,
          getLiveActivity: (sessionId, deviceId) =>
            liveActivityIndex.get(sessionId) ??
            remoteSessionStore.getSessionLiveActivity(sessionId, deviceId),
          hasPendingInteraction: (sessionId) =>
            (pendingInteractionIndex.get(sessionId) ?? 0) > 0 ||
            remoteSessionStore.getPendingInteractions(sessionId).length > 0,
          isDeviceOnline: (deviceId) => onlineDeviceIds.size === 0 || onlineDeviceIds.has(deviceId),
          isFollowing: (session) =>
            scheduleIndex.get(session.id)?.hasActiveFollowUp === true ||
            orcaLeadFollowingKeys.has(`${session.deviceLinkDeviceId ?? ''}:${session.id}`),
        },
        nowMs: inboxNow,
      });
    },
    [
      homeSessions,
      visibleTeammateRows,
      cloudTeammateIds,
      cindyTeammateIds,
      runningSessionIds,
      liveActivityIndex,
      pendingInteractionIndex,
      onlineDeviceIds,
      scheduleIndex,
      orcaLeadFollowingKeys,
      homeStatusVersion,
      inboxNow,
    ],
  );
  const teammateKeyResolver = useMemo(
    () =>
      createMobileTeammateKeyResolver({
        teammates: visibleTeammateRows,
        cloudIds: cloudTeammateIds,
        cindyIds: cindyTeammateIds,
      }),
    [visibleTeammateRows, cloudTeammateIds, cindyTeammateIds],
  );
  const contentFilters = useMemo<HomeContentFilters>(() => ({
    hideAutomations,
    hideIm,
    hideTaskCreated,
    lastActivity: lastActivityFilter,
    projects: projectFilter,
    plugins: pluginFilter,
    teammates: effectiveTeammateFilter,
    teammateKey: item => {
      const session = item.session as RemoteSession;
      const resolved = teammateKeyResolver.resolveKey(session);
      if (resolved) return resolved;
      const id = taskTeammateId(session);
      if (!id) return undefined;
      const ownerDeviceId = session.createdBySession?.deviceId ?? session.deviceLinkDeviceId ?? '';
      return taskTeammateKey(id, ownerDeviceId, cloudTeammateIds, cindyTeammateIds);
    },
    vendor: vendorFilter,
  }), [hideAutomations, hideIm, hideTaskCreated, lastActivityFilter, projectFilter, pluginFilter, effectiveTeammateFilter, teammateKeyResolver, cloudTeammateIds, cindyTeammateIds, vendorFilter]);
  // 「最近活跃」按当前时间截断:列表没有新数据时也要让越过截止线的任务按时移出。
  const filterTick = useHomeFilterClock(lastActivityFilter !== 'all' && screenFocused);
  const filteredSharedRows = useMemo(
    () => filterSharedHomeRows(sharedGroup.rows, contentFilters, filterTick || Date.now()),
    [contentFilters, filterTick, sharedGroup.rows],
  );
  const sharedRows = shouldReplaceListWithSearchResults(searchQuery, indexedSearch.status) ? [] : filteredSharedRows;
  const contentFilterCount = activeContentFilterCount(contentFilters);
  const filteredHome = useMemo(
    () => applyHomeContentFilters(sharedGroup.home, contentFilters, filterTick || Date.now()),
    [contentFilters, filterTick, sharedGroup.home],
  );
  const teammatesSectionVisible = indexedSearch.activeFilterCount === 0 && displayedStatus !== 'archived';
  // Deduplicate active partner tasks from the lower regular task list while the top「伙伴」section
  // is showing them in full (unfiltered, non-search, non-archived). Never deduplicate Inbox view so
  // waiting partner tasks remain actionable there and never trigger a false "Inbox all clear".
  const dedupeTeammateTasksInHome =
    taskListMode !== 'inbox' &&
    teammatesSectionVisible &&
    !searchQuery.trim() &&
    contentFilterCount === 0 &&
    effectiveTeammateFilter === 'all' &&
    visibleTeammateRows.length > 0;
  const [nestedTaskKeys, setNestedTaskKeys] = useState<ReadonlySet<string>>(() => new Set());
  const updateNestedTaskKeys = useCallback((next: ReadonlySet<string>) => {
    setNestedTaskKeys((prev) => {
      if (prev.size === next.size) {
        let same = true;
        for (const key of next) {
          if (!prev.has(key)) {
            same = false;
            break;
          }
        }
        if (same) return prev;
      }
      return next;
    });
  }, []);
  const homeForTaskList = useMemo(
    () =>
      dedupeTeammateTasksInHome
        ? omitClaimedTeammateTasks(filteredHome, nestedTaskKeys)
        : filteredHome,
    [dedupeTeammateTasksInHome, filteredHome, nestedTaskKeys],
  );
  useEffect(() => {
    if (!screenFocused) return;
    const now = Date.now();
    const next = Math.min(...homeSessions.map(taskSnoozeUntil).filter(at => at > inboxNow));
    const timer = Number.isFinite(next) ? setTimeout(() => setInboxNow(Date.now()), Math.min(2_147_483_647, Math.max(1, next - now))) : undefined;
    return () => clearTimeout(timer);
  }, [homeSessions, screenFocused, inboxNow]);
  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') setInboxNow(Date.now());
    });
    return () => subscription.remove();
  }, []);
  const inboxCompletePreviewIds = remoteSessionStore.getInboxCompletePreviewIds();
  const inboxSectionsRaw = useMemo(
    () => (taskListMode === 'inbox'
      ? buildInboxHomeSections(
          filteredHome,
          EMPTY_INBOX_COLLAPSED,
          priorityContext,
          inboxNow,
          orcaLeadFollowingKeys,
          projectAliases,
          inboxCompletePreviewIds,
        )
      : null),
    [taskListMode, filteredHome, priorityContext, inboxNow, orcaLeadFollowingKeys, projectAliases, inboxCompletePreviewIds],
  );
  const inboxPendingCount = inboxSectionsRaw?.find(section => section.key === 'inbox-inbox')?.data.length ?? 0;
  const sortedHomeSections = useMemo(
    () => {
      const regular = buildHomeSections(homeForTaskList, groupByProject, pinnedCollapsed, {
        groupDevice: groupByDevice,
        pinnedSort,
        pinnedOrder,
        automationTitle: t('devices.list.menu.automationFolder'),
        imTitle: t('devices.list.menu.imFolder'),
        dialogueTitle: t('devices.list.menu.dialogueFolder'),
        groupAutomation,
        groupIm,
        groupDialogue,
        manualProjectOrder: displayedManualProjectOrder,
        priorityContext: sortPriorityContext,
        projectOrder: displayedProjectOrder,
        sortBy,
      });
      return inboxSectionsRaw
        ? [
            ...regular.filter(section => section.key === 'pinned'),
            ...inboxSectionsRaw.map(section => inboxCollapsed.has(section.key) ? { ...section, data: [] } : section),
          ]
        : regular;
    },
    [inboxSectionsRaw, inboxCollapsed, displayedManualProjectOrder, displayedProjectOrder,
      homeForTaskList, groupByDevice, pinnedSort, pinnedOrder, groupAutomation, groupIm, groupByProject, groupDialogue, pinnedCollapsed,
      sortPriorityContext, sortBy, t],
  );
  const collapsedDeviceStatusBySection = useMemo(() => {
    const map = new Map<string, ReturnType<typeof resolveMobileCollapsedGroupStatus>>();
    if (collapsedProjectKeys.length === 0) return map;
    const collapsedSet = new Set(collapsedProjectKeys);
    for (const section of sortedHomeSections) {
      if (!section.key.startsWith('device:') || !collapsedSet.has(section.key)) continue;
      const items: RemoteSessionListItem[] = [];
      for (const row of section.data) {
        if (isFolderHomeRow(row)) items.push(...row.project.sessions);
        else items.push(row.item);
      }
      const status = resolveMobileCollapsedGroupStatus(items, (sessionId) => runningSessionIds.has(sessionId));
      if (status.running || status.dot) map.set(section.key, status);
    }
    return map;
  }, [sortedHomeSections, collapsedProjectKeys, runningSessionIds]);
  // Sorting metadata may arrive after rows. Only user actions or a new visit release
  // the displayed order; live activity, priority and host-order pushes update content.
  const displayOrderScope = JSON.stringify([preferenceOwner, selectedDeviceId, taskListMode, groupDevice, groupByProject, groupDialogue, groupAutomation, groupIm,
    sortBy, statusFilter, projectFilter, teammateFilter, vendorFilter, lastActivityFilter, hideAutomations, hideIm, hideTaskCreated, searchQuery]);
  displayOrderScopeRef.current = displayOrderScope;
  useEffect(() => {
    if (homeListCacheHydrated && homeCacheUserId && remoteSessionStore.getSessions().length) {
      scheduleHomeListSnapshotPersist(homeCacheUserId, () => remoteSessionStore.getSessions());
    }
  }, [homeListCacheHydrated, homeCacheUserId, projectAliases]);
  const commitDisplayOrder = useCallback((order: HomeDisplayOrder) => {
    rememberHomeDisplayOrder(homeCacheUserId, order);
    scheduleHomeListSnapshotPersist(homeCacheUserId, () => remoteSessionStore.getSessions());
  }, [homeCacheUserId]);
  const homeSections = useStableHomeSections({
    sections: sortedHomeSections,
    collapsedGroups: collapsedProjectKeys,
    scope: displayOrderScope,
    revision: displayOrderRevision,
    ready: homeListCacheHydrated && homeViewPreferencesHydrated && deviceIdentityCacheReady,
    settled: lastSyncedAt !== null,
    visible: screenFocused && active && homeAppActive,
    session: viewSession,
    seed: displayOrderSeed,
    onCommit: commitDisplayOrder,
  });
  const searchResults = indexedSearch.results;
  const sections = useMemo<HomeSection[]>(() => {
    if (!shouldReplaceListWithSearchResults(searchQuery, indexedSearch.status)) return homeSections;
    // SectionList counts section headers/footers even with no rows, suppressing
    // ListEmptyComponent. Leave the list truly empty while searching or on no hits.
    if (searchResults.length === 0) return [];
    return [{
      data: searchResults.map((item) => ({
        item,
        key: `search:${(item.session as { deviceLinkDeviceId?: string | null }).deviceLinkDeviceId ?? 'local'}:${item.session.id}`,
        kind: 'session' as const,
        source: 'search' as const,
        sourceLabel: selectedDeviceId
          ? undefined
          : ((item.session as { deviceLinkDeviceName?: string | null }).deviceLinkDeviceName ?? undefined),
      })),
      key: 'search',
      title: null,
    }];
  }, [homeSections, searchResults, indexedSearch.status, searchQuery, selectedDeviceId]);
  if (displayedProjectOrder !== 'custom') {
    visualProjectKeysRef.current = sections.flatMap((section) => section.data)
      .filter((row): row is Extract<HomeRow, { kind: 'project' }> => row.kind === 'project')
      .map((row) => row.project.key);
  }
  const visibleProjectKeys = useMemo(
    () => sections.flatMap((section) => section.data)
      .filter((row): row is Extract<HomeRow, { kind: 'project' }> => row.kind === 'project')
      .map((row) => row.project.key),
    [sections],
  );

  useFocusEffect(
    useCallback(() => {
      if (!leftHomeForSessionRef.current) return;
      leftHomeForSessionRef.current = false;
      advanceViewedPriorityHold(homeViewedPriorityHold, undefined, priorityContext, Date.now());
      setPriorityHoldEpoch((epoch) => epoch + 1);
    }, [priorityContext]),
  );
  const windowLayout = buildMainWindowLayout({
    actionCount: 1,
    kind: 'list',
    metricCount: 3,
    screenWidth,
  });
  const homeRecoveringDeviceIds = new Set(homeSyncDeviceIds.filter((id) => unresponsiveDevices.has(id)
    || recoveringDeviceIds.has(id) || rawDeviceConnectionStates[id] === 'syncing'));
  const homeDeviceUnresponsive = homeSyncDeviceIds.some((id) => unresponsiveDevices.has(id));
  const { error: connectionError, deviceRecovery: homeDeviceRecovery } = resolveHomeConnectionFeedback(error, homeRecoveringDeviceIds, describeRemoteError);
  const initialHomeSettled = deviceIdentityCacheReady && lastSyncedAt !== null;
  const restoreListPosition = useCallback(() => {
    if (scrollRestored.current || !homeListCacheHydrated || !listViewportHeight.current) return;
    if (listContentHeight.current < initialScrollOffset.current + listViewportHeight.current && !initialHomeSettled) return;
    const responder = homeListRef.current?.getScrollResponder();
    if (!responder) return;
    responder.scrollTo({ y: initialScrollOffset.current, animated: false });
    scrollRestored.current = true;
  }, [homeListCacheHydrated, initialHomeSettled]);
  // Hydration can settle without another content-size event (for example a warm cache).
  useEffect(() => { restoreListPosition(); }, [restoreListPosition, sections]);
  // Empty is a result of the current scope, not a synonym for "no cached rows".
  // Include the render before effects acquire a newly selected computer/filter.
  const homeListScopePending = homeListFilterChanged || isTaskSuggestionsSyncPending(
    homeSyncDeviceIds, homeListOwnedDeviceIdsRef.current, rawDeviceConnectionStates,
  );
  const initialHomeLoading = (!initialHomeSettled || homeListScopePending || indexedSearch.status === 'searching') && !connectionError;
  const initialHomeError = !!connectionError;
  // 首次同步完成后校验恢复/当前选中的设备,不成立时回退「所有对话」并同步持久化:
  // - 设备已不存在(解绑):home.selectedDeviceId 是归一化后的口径,查不到会变 null,
  //   若不回退,表头显示旧设备名而列表实际展示全部会话,两者口径不一致。
  // - 恢复自偏好的设备仍在列表但已不可用(canOpen=false,含 access_revoked / 远程控制关闭):
  //   loadHome 已移除其会话、pickPrimaryDevice 也返回 null,继续停留会卡在空列表 +
  //   新建按钮置灰。只对恢复的选择做一次性校验,不改变用户会话内手动选择后设备
  //   转为离线的既有行为(手动选择时设备必然可用)。
  useEffect(() => {
    if (!initialHomeSettled || !selectedDeviceId) return;
    const missing = home.selectedDeviceId === null;
    let restoredUnavailable = false;
    if (!missing && restoredSelectionUnvalidatedRef.current) {
      const filter = home.deviceFilters.find((item) => item.deviceId === selectedDeviceId);
      restoredUnavailable = !!filter && !canBrowseMobileHomeDevice(filter);
      restoredSelectionUnvalidatedRef.current = false;
    }
    if (!missing && !restoredUnavailable) return;
    setSelectedDeviceId(null);
    setRestoredDeviceName(null);
    void saveHomeViewPreferences({ selectedDevice: null });
  }, [home.deviceFilters, home.selectedDeviceId, initialHomeSettled, selectedDeviceId]);
  // 只有阻塞类连接 issue(登录失效/设备移出/版本不匹配/连接上限)展示浮窗；
  // 手机自身断网、connecting/stopped 普通断线与 unstable/replaced 保持乐观静默。
  const activeConnectionIssue = status !== 'online' && isBlockingConnectionIssue(connectionIssue)
    ? connectionIssue
    : null;
  const networkUnavailable = network === 'unavailable';
  const rawAvatarConnection = useMemo(() => resolveHomeAvatarConnection(
    networkUnavailable, status, connectionIssue?.kind, deviceRows, getPresenceAvailability, getConnectionState,
  ), [networkUnavailable, status, connectionIssue?.kind, deviceRows, getPresenceAvailability, getConnectionState, presenceVersion, connectionEpoch]);
  const avatarNotice = resolveHomeAvatarNoticeState(
    rawAvatarConnection, networkUnavailable, connectionIssue?.kind, homeAppBackgrounded,
  );
  const showAvatarDisconnected = useDelayedConnectionNotice(avatarNotice.active, avatarNotice.immediate);
  const avatarConnection: AvatarConnection = showAvatarDisconnected ? rawAvatarConnection : 'connected';
  const avatarRetryOnline = rawAvatarConnection === 'connected';
  const avatarValue = t(`deviceLink.avatarConnection.${avatarConnection}`);
  const avatarName = user?.name.trim() || user?.email;
  const avatarImage = user?.avatar;
  const homeMenuAvatarSize = Platform.OS === 'ios' ? 'regular' : 'compact';
  const menuAvatar = useMemo(() => homeCacheUserId ? {
    artwork: <HomeConnectionAvatar size={homeMenuAvatarSize} surface={Platform.OS === 'ios' ? 'glass' : 'plain'}
      imageUrl={avatarImage} name={avatarName} connection={avatarConnection} retryOnline={avatarRetryOnline} visible={!chromeMenuOpen} />,
    value: avatarValue,
  } : undefined, [homeCacheUserId, homeMenuAvatarSize, avatarImage, avatarName, avatarConnection, avatarRetryOnline, chromeMenuOpen, avatarValue]);
  // This phone was removed on the official network: the row offers 「重新加入」 instead of a resync.
  const homeRejoin = useMobileDeviceRejoin(networkUnavailable ? null : activeConnectionIssue);
  // Cached rows and failed hydration are not proof that a computer is offline.
  // Use this relay generation's authoritative presence; unknown or phone-side outage stays neutral.
  const selectedDeviceDisconnected = !networkUnavailable && status === 'online'
    && resolveHomeDeviceDisconnected(home.deviceFilters.map((device) => ({
      deviceId: device.deviceId,
      sessionCount: device.sessionCount,
      available: device.deviceId === null || getPresenceAvailability(device.deviceId) !== false,
    })), selectedDeviceId, false);
  const healthCopy = connectionHealthCopy({
    network, status, issue: activeConnectionIssue,
    deviceDisconnected: selectedDeviceDisconnected,
    deviceUnresponsive: homeDeviceRecovery && homeDeviceUnresponsive,
  });
  const showConnectionRow = !networkUnavailable && (selectedDeviceDisconnected || resolveConnectionBannerVisibility({
    offline: status !== 'online',
    connecting: status === 'connecting',
    offlineLongEnough: true,
    hasError: !!connectionError,
    hasIssue: activeConnectionIssue !== null,
    hasUnstableIssue: false,
    deviceUnresponsive: homeDeviceUnresponsive,
  }));
  const showConnectionNotice = useDelayedConnectionNotice(showConnectionRow);
  const quietSyncing = !networkUnavailable && !showConnectionRow
    && (refreshing || homeRecoveringDeviceIds.size > 0 || status === 'connecting');
  const showHomeSyncAction = !networkUnavailable && !selectedDeviceDisconnected && resolveConnectionBannerSyncActionVisibility({
    online: status === 'online',
    hasActiveIssue: activeConnectionIssue !== null,
    deviceUnresponsive: homeDeviceRecovery,
    hasRequestError: connectionError !== null,
    requestErrorAutoRecovering: false,
  });
  const showHomeRecoveryProgress = !networkUnavailable && !selectedDeviceDisconnected && !activeConnectionIssue
    && (status === 'connecting' || homeDeviceRecovery);
  const connectionTone = networkUnavailable || activeConnectionIssue
    ? 'off'
    : selectedDeviceDisconnected ? 'off' : homeDeviceRecovery ? 'busy' : connectionError ? 'muted' : status === 'online' ? 'ready' : status === 'connecting' ? 'busy' : 'off';
  const connectionTitle = healthCopy?.title ?? (homeDeviceRecovery ? t('deviceLink.recovery.syncing')
    : connectionError ? t('devices.list.syncFailed') : homeConnectionTitle(status, t));
  const connectionCopy = healthCopy?.hint ?? (homeDeviceRecovery ? t('deviceLink.recovery.syncingHint') : connectionError);
  const emptyStateTitle = initialHomeError ? t('devices.list.syncFailed') : home.emptyTitle;
  const emptyStateCopy = initialHomeError ? (connectionError ?? t('devices.list.requestFailed')) : home.emptyCopy;
  // 无可控制电脑的引导态(landing)可见性,与 ListEmptyComponent 的分支同口径。
  // 引导态下首页没有可筛选的对话:表头「所有对话 ▾」退化为纯品牌标题、新建 FAB 隐藏,
  // 避免在产品说明页上摆一堆无意义的入口。
  const homeListItemCount = sharedRows.length + sections.reduce((count, section) => count + section.data.length, 0);
  const hasDeviceSections = sections.some(section => section.key.startsWith('device:'));
  const showRemoteGuide = homeListItemCount === 0 && !hasDeviceSections
    && !initialHomeLoading
    && !initialHomeError
    && home.pinned.length === 0
    && home.emptyKind === 'noDevice'
    && home.emptyNoDevice !== null;
  const retryRevokedGuideDevices = useCallback(() => {
    const revoked = home.emptyNoDevice?.reason === 'accessRevoked' ? home.emptyNoDevice.devices : [];
    for (const device of revoked) void retryRevokedDevice(device.deviceId);
  }, [home.emptyNoDevice, retryRevokedDevice]);
  const hasOpenableLiveDevice = deviceModels.some((item) => item.canOpen);
  // 首次 loadHome 落地前(含失败态)FAB 只认 live 设备:缓存画出的会话会让 primaryDevice 合成出
  // 「可用」项,但缓存设备不能当 live 设备直接开新会话——列表先画出来,新建入口等 live 数据。
  const newSessionDisabled = !home.primaryDevice || (!initialHomeSettled && !hasOpenableLiveDevice);
  const taskSuggestionsDeviceId = selectedDeviceId ?? home.primaryDevice?.deviceId ?? undefined;
  const taskSuggestionsSyncing = isTaskSuggestionsSyncPending(
    homeSyncDeviceIds, homeListOwnedDeviceIdsRef.current, rawDeviceConnectionStates,
  );
  const taskSuggestionsCandidateMode = remoteTaskSuggestionsMode({
    sessionCount: countHomeSuggestionSessions(displayedHome,
      shouldReplaceListWithSearchResults(searchQuery, indexedSearch.status) ? searchResults : undefined),
    totalSessionCount: displayedHome.overview.all,
    hasSearchOrFilter: !!searchQuery.trim() || indexedSearch.activeFilterCount > 0 || (taskListMode === 'tasks' && statusFilter !== 'active')
      || contentFilterCount > 0,
    // Cached/offline lists and in-flight searches must not look ready to start work.
    ready: status === 'online' && !activeConnectionIssue && !initialHomeLoading && !initialHomeError && !connectionError
      && indexedSearch.status !== 'searching' && !newSessionDisabled
      && deviceModels.some((device) => device.canOpen
        && !recoveringDeviceIds.has(device.deviceId)
        && !unresponsiveDevices.has(device.deviceId)
        && rawDeviceConnectionStates[device.deviceId] !== 'failed'
        && device.deviceId === taskSuggestionsDeviceId),
  });
  const newSessionDeviceOptions = useMemo(
    () => deviceModels
      .filter((item) => item.canOpen)
      .map((item) => ({ deviceId: item.deviceId, name: item.name })),
    [deviceModels],
  );
  const { mode: taskSuggestionsMode, pending: taskSuggestionsPending } = useRemoteTaskSuggestionsPresentation({
    scope: JSON.stringify([accountGeneration, selectedDeviceId, taskSuggestionsDeviceId, [...homeSyncDeviceIds].sort()]),
    candidateMode: taskSuggestionsCandidateMode,
    syncing: taskSuggestionsSyncing,
  });
  // 无可控电脑时不提供入口;完整空态已有主按钮,避免重复显示新建 CTA。
  const newSessionEntryVisible = !showRemoteGuide && !taskSuggestionsPending && taskSuggestionsMode !== 'empty';
  // 临时任务列表抽屉的新建放在顶栏,不浮动遮挡短列表。
  const headerNewSession = newSessionInHeader && newSessionEntryVisible;
  const selectedDeviceLabel = useMemo(() => {
    if (!selectedDeviceId) return t('devices.list.allConversations');
    // 设备列表尚未同步回来时,用偏好里存的设备名兜底,避免冷启动表头闪占位文案。
    return home.deviceFilters.find((item) => item.deviceId === selectedDeviceId)?.label
      ?? restoredDeviceName
      ?? t('devices.list.thisComputer');
  }, [home.deviceFilters, restoredDeviceName, selectedDeviceId, t]);
  // 设备名放得下时居中在顶栏中线;放不下时贴住右侧按钮,向左侧富余空间伸展后才截断。
  const homeTitle = useBalancedTitle();
  // Embedded drawers never show the remote-desktop action.
  const showHeaderRemoteDesktop = Boolean(selectedDeviceId) && !embedded;
  const reportHomeTitleSlot = homeTitle.reportSlot;
  const [homeHeaderWidth, setHomeHeaderWidth] = useState(0);
  const [homeTitleSlotFrame, setHomeTitleSlotFrame] = useState<{ x: number; width: number } | null>(null);
  useEffect(() => {
    if (!homeHeaderWidth || !homeTitleSlotFrame) return;
    reportHomeTitleSlot({
      center: homeHeaderWidth / 2,
      end: homeTitleSlotFrame.x + homeTitleSlotFrame.width - spacing.sm,
      start: homeTitleSlotFrame.x + spacing.sm,
    });
  }, [homeHeaderWidth, homeTitleSlotFrame, reportHomeTitleSlot]);

  const openSession = useCallback((item: RemoteSessionListItem, fromFork = false) => {
    // 有行处于滑开状态时,点击(本行或他行)只负责收起,不进会话(iOS 列表滑动操作惯例)。
    if (swipeRegistry.closeOpenRow() && !fromFork) return;
    holdViewedPriorityRank(homeViewedPriorityHold, item.session.id, priorityContextRef.current);
    advanceViewedPriorityHold(homeViewedPriorityHold, item.session.id, priorityContextRef.current, Date.now());
    leftHomeForSessionRef.current = true;
    setPriorityHoldEpoch((epoch) => epoch + 1);
    const worker = workerTargets.current.get(item.session.id);
    if (worker && !('searchFocusClientId' in item) && !('searchLocallyCached' in item)) {
      item = { ...item, session: worker };
    }
    if (navigationHost.current.onSelectSession) {
      navigationHost.current.onSelectSession(item);
      return;
    }
    const target = taskListSessionTarget(item, id => remoteSessionStore.getSessionDeviceId(id));
    if (!target) {
      setError(t('devices.list.error.sessionDeviceNotFound'));
      return;
    }
    const href = { pathname: '/sessions/[sessionId]', params: { ...target } } as const;
    rememberTask(href);
    guardedPush(href);
  }, [guardedPush, rememberTask, swipeRegistry, t, workerTargets]);

  const homePriorityItemsRef = useRef(homePriorityItems);
  homePriorityItemsRef.current = homePriorityItems;
  const openTeammateTask = useCallback((session: RemoteSession) => {
    const matched = homePriorityItemsRef.current.find(
      (item) =>
        item.session.id === session.id &&
        (item.session.deviceLinkDeviceId ?? '') === (session.deviceLinkDeviceId ?? ''),
    );
    if (matched) {
      openSession(matched);
      return;
    }
    const deviceId =
      session.deviceLinkDeviceId ?? remoteSessionStore.getSessionDeviceId(session.id);
    if (!deviceId) {
      setError(t('devices.list.error.sessionDeviceNotFound'));
      return;
    }
    const resolvedName =
      session.deviceLinkDeviceName?.trim() ||
      deviceModels.find((device) => device.deviceId === deviceId)?.name ||
      '';
    const hydrated: RemoteSession = {
      ...session,
      deviceLinkDeviceId: deviceId,
      deviceLinkDeviceName: resolvedName,
    };
    openSession(toRemoteSessionListItem(hydrated));
  }, [deviceModels, openSession, t]);

  // Every visible row receives this callback, and the list presentation is rebuilt on each
  // task update. Read the latest target on tap so updates do not re-render every row.
  const newSessionTargetRef = useRef({ primaryDevice: home.primaryDevice, newSessionDeviceOptions, selectedDeviceId });
  newSessionTargetRef.current = { primaryDevice: home.primaryDevice, newSessionDeviceOptions, selectedDeviceId };
  const openNewSession = useCallback((project?: MobileHomeProjectGroup, suggestion?: RemoteTaskSuggestionId, explicitDeviceId?: string, origin?: ComposerMorphOrigin) => {
    const { primaryDevice, newSessionDeviceOptions, selectedDeviceId } = newSessionTargetRef.current;
    const deviceId = project?.deviceId ?? explicitDeviceId ?? primaryDevice?.deviceId;
    const deviceName = deviceDisplayName(deviceId ?? '', project?.deviceName ?? newSessionDeviceOptions.find((device) => device.deviceId === deviceId)?.name ?? primaryDevice?.label);
    if (!deviceId) {
      setError(t('devices.list.error.noDevice'));
      return;
    }
    guardedPush({
      pathname: '/sessions/new',
      params: {
        deviceId,
        deviceName,
        deviceOptions: serializeNewSessionDeviceOptions(newSessionDeviceOptions),
        ...(origin ? { composerMorph: rememberComposerEntry(origin) } : {}),
        ...(suggestion ? { suggestion } : {}),
        ...(project?.workingDir ? { workingDir: project.workingDir } : {}),
        // 列表正筛选某台电脑时,新建默认跟随这台电脑(显式指定,盖过"上次选择"的
        // 记忆);推荐入口固定使用已通过就绪检查的电脑,普通新建仍可恢复记忆设备。
        ...(selectedDeviceId || explicitDeviceId ? { deviceExplicit: '1' } : {}),
      },
    });
  }, [guardedPush, t]);

  useEffect(() => {
    if (!newSessionActionRef) return;
    const action = () => openNewSession();
    newSessionActionRef.current = action;
    return () => { if (newSessionActionRef.current === action) newSessionActionRef.current = null; };
  }, [newSessionActionRef, openNewSession]);

  const visibleListSnapshotInputRef = useRef({
    sections,
    sharedRows,
    sharedCollapsed,
    collapsedProjectKeys,
    expandedAutomationGroups,
    dialogueShowAll,
  });
  visibleListSnapshotInputRef.current = {
    sections,
    sharedRows,
    sharedCollapsed,
    collapsedProjectKeys,
    expandedAutomationGroups,
    dialogueShowAll,
  };
  useLayoutEffect(() => {
    const bridge = sessionRemovalBridgeRef?.current;
    if (!bridge) return;
    const readSnapshot: NonNullable<typeof bridge.readSnapshot> = (options) => collectVisibleHomeSessionItems({
      ...visibleListSnapshotInputRef.current,
      projectPreviewLimit: PROJECT_PREVIEW_LIMIT,
      isSessionRunning: (sessionId) => remoteSessionStore.isSessionRunning(sessionId),
      ...options,
    });
    const prepareNextSelection = (item: RemoteSessionListItem): RemoteSessionListItem => {
      swipeRegistry.closeOpenRow();
      holdViewedPriorityRank(homeViewedPriorityHold, item.session.id, priorityContextRef.current);
      advanceViewedPriorityHold(homeViewedPriorityHold, item.session.id, priorityContextRef.current, Date.now());
      leftHomeForSessionRef.current = true;
      setPriorityHoldEpoch((epoch) => epoch + 1);
      const worker = workerTargets.current.get(item.session.id);
      if (worker && !('searchFocusClientId' in item) && !('searchLocallyCached' in item)) {
        return { ...item, session: worker };
      }
      return item;
    };
    bridge.readSnapshot = readSnapshot;
    bridge.prepareNextSelection = prepareNextSelection;
    return () => {
      if (bridge.readSnapshot === readSnapshot) bridge.readSnapshot = null;
      if (bridge.prepareNextSelection === prepareNextSelection) bridge.prepareNextSelection = null;
    };
  }, [sessionRemovalBridgeRef, swipeRegistry, workerTargets]);

  // 掌机模式:首页长按语音键直接开新任务并开始说话(新建页聚焦后接手这次按住)。
  useHandheldVoiceKey({
    start: () => openNewSession(),
    end: () => undefined,
  }, active && !embedded);

  const openSuggestedSession = useCallback((suggestion?: RemoteTaskSuggestionId) => {
    openNewSession(undefined, suggestion, taskSuggestionsDeviceId);
  }, [openNewSession, taskSuggestionsDeviceId]);

  const logoutMountedRef = useRef(true);
  useEffect(() => () => { logoutMountedRef.current = false; }, []);

  const logout = useCallback(async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      await auth.logout();
      if (!logoutMountedRef.current) return;
      // Same landing as settings and the partner entries, without relying on the outer auth redirect.
      dismissStackToRoot(router);
      router.replace('/login');
    } catch (error) {
      if (logoutMountedRef.current) {
        Alert.alert(t('devices.list.alert.actionFailed'), formatRemoteError(error));
      }
    } finally {
      if (logoutMountedRef.current) setLoggingOut(false);
    }
  }, [auth, loggingOut, router, t]);

  const toggleProject = useCallback((key: string) => {
    if (swipeRegistry.closeOpenRow()) return;
    runDisclosure(() => setCollapsedProjectKeys((current) =>
      current.includes(key) ? current.filter((item) => item !== key) : [...current, key]));
  }, [runDisclosure, swipeRegistry]);

  const showAllDialogueSessions = useCallback(() => {
    runDisclosure(() => setDialogueShowAll(true));
  }, [runDisclosure]);

  const applyDisplayView = useCallback((patch: HomeDisplayPatch & { manualProjectOrder?: string[] }) => {
    const expectedAccountGeneration = accountGeneration;
    viewPrefsTouchedRef.current = true;
    resetDisplayOrder();
    let nextPatch = patch;
    if (
      !selectedDeviceId
      && patch.projectOrder === 'custom'
      && projectOrder !== 'custom'
      && manualProjectOrder.length === 0
    ) {
      nextPatch = {
        ...patch,
        manualProjectOrder: snapshotManualProjectOrder(
          visualProjectKeysRef.current,
          home.projects.filter((project) => project.kind !== 'cindy-make').map((project) => project.key),
        ),
      };
    }
    if (nextPatch.groupDevice !== undefined) setGroupDevice(nextPatch.groupDevice);
    if (nextPatch.groupByProject !== undefined) setGroupByProject(nextPatch.groupByProject);
    if (nextPatch.groupDialogue !== undefined) setGroupDialogue(nextPatch.groupDialogue);
    if (nextPatch.groupAutomation !== undefined) setGroupAutomation(nextPatch.groupAutomation);
    if (nextPatch.groupIm !== undefined) setGroupIm(nextPatch.groupIm);
    if (nextPatch.sortBy !== undefined) setSortBy(nextPatch.sortBy);
    if (nextPatch.statusFilter !== undefined) setStatusFilter(nextPatch.statusFilter);
    const modePatch: Partial<HomeModeDisplayPreferences> = {};
    if (nextPatch.projectFilter !== undefined) modePatch.projectFilter = nextPatch.projectFilter;
    if (nextPatch.teammateFilter !== undefined) modePatch.teammateFilter = nextPatch.teammateFilter;
    if (nextPatch.pluginFilter !== undefined) modePatch.pluginFilter = nextPatch.pluginFilter;
    if (nextPatch.vendorFilter !== undefined) modePatch.vendorFilter = nextPatch.vendorFilter;
    if (nextPatch.lastActivityFilter !== undefined) modePatch.lastActivityFilter = nextPatch.lastActivityFilter;
    if (nextPatch.hideAutomations !== undefined) modePatch.hideAutomations = nextPatch.hideAutomations;
    if (nextPatch.hideIm !== undefined) modePatch.hideIm = nextPatch.hideIm;
    if (nextPatch.hideTaskCreated !== undefined) modePatch.hideTaskCreated = nextPatch.hideTaskCreated;
    if (nextPatch.viewMode !== undefined) modePatch.viewMode = nextPatch.viewMode;
    if (nextPatch.taskInfoFields !== undefined) modePatch.taskInfoFields = nextPatch.taskInfoFields;
    if (Object.keys(modePatch).length > 0) {
      const setPreferences = taskListMode === 'inbox' ? setInboxFilters : setTaskFilters;
      const applyModePatch = () => setPreferences(current => ({ ...current, ...modePatch }));
      // 显示密度切换(列表 / 单行)只改行高:走列表过渡,行高平滑收放,不整屏跳变。
      if (modePatch.viewMode !== undefined) animateListChange(applyModePatch);
      else applyModePatch();
    }
    if (nextPatch.taskListMode !== undefined) {
      setTaskListMode(nextPatch.taskListMode);
      homeListRef.current?.getScrollResponder()?.scrollTo({ y: 0, animated: false });
    }
    if (selectedDeviceId && nextPatch.projectOrder) {
      if (!isHostProjectOrderReachable(hostProjectOrders.get(selectedDeviceId))) {
        if (nextPatch.projectOrder !== undefined) setProjectOrder(nextPatch.projectOrder);
        if (nextPatch.manualProjectOrder !== undefined) setManualProjectOrder(nextPatch.manualProjectOrder);
        void saveHomeViewPreferences(nextPatch, taskListMode);
        return;
      }
      void applyHostProjectOrder(invoke, selectedDeviceId, {
        manualProjectOrder: nextPatch.projectOrder === 'custom'
          ? snapshotManualProjectOrder(
            visualProjectKeysRef.current,
            home.projects.filter((project) => project.kind !== 'cindy-make').map((project) => project.key),
          )
          : hostManualProjectOrder,
        knownHostKeys: hostProjectOrders.get(selectedDeviceId)?.manualProjectOrder,
        ownerStamp: hostProjectOrders.get(selectedDeviceId)?.ownerStamp,
        projectOrder: nextPatch.projectOrder,
      }).then((result) => {
        if (homeAccountGenerationRef.current !== expectedAccountGeneration) return;
        if (result.kind === 'unavailable') {
          resetDisplayOrder();
          projectOrderFetchFenceRef.current.noteLiveUpdate(selectedDeviceId);
          setHostProjectOrders((current) => {
            const next = new Map(current);
            next.set(selectedDeviceId, UNAVAILABLE_PROJECT_ORDER_SNAPSHOT);
            return next;
          });
          if (nextPatch.projectOrder !== undefined) setProjectOrder(nextPatch.projectOrder);
          if (nextPatch.manualProjectOrder !== undefined) {
            setManualProjectOrder(nextPatch.manualProjectOrder);
          }
          void saveHomeViewPreferences(nextPatch, taskListMode);
          return;
        }
        if (result.kind !== 'ok') return;
        resetDisplayOrder();
        projectOrderFetchFenceRef.current.noteLiveUpdate(selectedDeviceId);
        setHostProjectOrders((current) => {
          const next = new Map(current);
          next.set(selectedDeviceId, result.snapshot);
          return next;
        });
      });
      const { projectOrder: _hostOrder, manualProjectOrder: _hostKeys, ...viewerPatch } = nextPatch;
      if (Object.keys(viewerPatch).length > 0) void saveHomeViewPreferences(viewerPatch, taskListMode);
      return;
    }
    if (nextPatch.projectOrder !== undefined) setProjectOrder(nextPatch.projectOrder);
    if (nextPatch.manualProjectOrder !== undefined) setManualProjectOrder(nextPatch.manualProjectOrder);
    void saveHomeViewPreferences(nextPatch, taskListMode);
  }, [accountGeneration, animateListChange, home.projects, hostManualProjectOrder, hostProjectOrders, invoke, manualProjectOrder.length, projectOrder, selectedDeviceId, resetDisplayOrder, saveHomeViewPreferences, taskListMode, setTaskFilters, setInboxFilters]);

  const beginProjectDrag = useCallback((input: {
    absoluteY: number;
    count: number;
    key: string;
    title: string;
  }) => {
    swipeRegistry.closeOpenRow();
    playHaptic('selection');
    const expectedAccountGeneration = accountGeneration;
    const epoch = projectDragEpochRef.current + 1;
    projectDragEpochRef.current = epoch;
    const openOptions = projectOptionOpenersRef.current.get(input.key);
    projectDragHoldControllerRef.current.start({
      startY: input.absoluteY,
      onCancelDrag: () => {
        if (projectDragEpochRef.current !== epoch) return;
        projectDragEpochRef.current += 1;
        projectDragRef.current = null;
        setProjectDrag(null);
      },
      onHoldOptions: openOptions ? () => {
        if (homeAccountGenerationRef.current !== expectedAccountGeneration) return;
        playHaptic('selection');
        openOptions();
      } : undefined,
    });
    const deviceSection = sections.find(section => section.key.startsWith('device:')
      && section.data.some(row => row.key === input.key));
    const keys = deviceSection
      ? deviceSection.data.filter(row => row.kind === 'project').map(row => row.key)
      : visibleProjectKeys;
    const layouts: ProjectHeaderLayout[] = [];
    let pending = keys.length;
    const finish = () => {
      if (
        homeAccountGenerationRef.current !== expectedAccountGeneration
        || projectDragEpochRef.current !== epoch
        || layouts.length === 0
      ) return;
      layouts.sort((a, b) => a.y - b.y);
      const self = layouts.find((item) => item.key === input.key);
      if (!self) return;
      const session: ProjectDragSession = {
        count: input.count,
        height: self.height,
        hoverIndex: projectDropIndexFromY(layouts.filter((item) => item.key !== input.key), input.absoluteY),
        key: input.key,
        layouts,
        visibleKeys: keys,
        originY: self.y,
        rootY: 0,
        title: input.title,
        width: 0,
        x: 0,
      };
      const header = projectHeaderRefs.current.get(input.key);
      header?.measureInWindow((x, _y, width) => {
        homeRootRef.current?.measureInWindow((_rootX, rootY) => {
          if (
            homeAccountGenerationRef.current !== expectedAccountGeneration
            || projectDragEpochRef.current !== epoch
          ) return;
          session.x = x;
          session.width = width;
          session.rootY = rootY;
          projectDragRef.current = session;
          projectDragY.value = self.y - rootY;
          setProjectDrag(session);
        });
      });
    };
    if (pending === 0) return;
    for (const key of keys) {
      const node = projectHeaderRefs.current.get(key);
      if (!node) {
        pending -= 1;
        if (pending === 0) finish();
        continue;
      }
      node.measureInWindow((_x, y, _width, height) => {
        layouts.push({ height, key, y });
        pending -= 1;
        if (pending === 0) finish();
      });
    }
  }, [accountGeneration, projectDragY, sections, visibleProjectKeys, swipeRegistry]);

  const moveProjectDrag = useCallback((absoluteY: number) => {
    projectDragHoldControllerRef.current.move(absoluteY);
    const session = projectDragRef.current;
    if (!session) return;
    // 跟手:幽灵行顶边 = 手指 Y - 半行高,避免跳到触点下方。
    projectDragY.value = absoluteY - session.height / 2 - session.rootY;
    const hoverIndex = projectDropIndexFromY(
      session.layouts.filter((item) => item.key !== session.key),
      absoluteY,
    );
    if (hoverIndex === session.hoverIndex) return;
    const next = { ...session, hoverIndex };
    projectDragRef.current = next;
    setProjectDrag(next);
  }, [projectDragY]);

  const endProjectDrag = useCallback(() => {
    const { moved } = projectDragHoldControllerRef.current.finish();
    const expectedAccountGeneration = accountGeneration;
    projectDragEpochRef.current += 1;
    const session = projectDragRef.current;
    projectDragRef.current = null;
    setProjectDrag(null);
    if (!session || !moved) return;
    const scope = resolveProjectOrderWriteScope(selectedDeviceId ? [selectedDeviceId] : 'all', 'local');
    const ledger = projectOrderWriteLedger(
      scope,
      selectedDeviceId ? hostProjectOrders.get(selectedDeviceId) : undefined,
    );
    const persistViewer = (next: string[]) => {
      if (homeAccountGenerationRef.current !== expectedAccountGeneration) return;
      viewPrefsTouchedRef.current = true;
      resetDisplayOrder();
      setProjectOrder('custom');
      setManualProjectOrder(next);
      void saveHomeViewPreferences({ projectOrder: 'custom', manualProjectOrder: next });
    };
    const mountedKeysByY = session.layouts.map((item) => item.key);
    if (ledger === 'host' && selectedDeviceId) {
      // 可见集取当前实际渲染的项目(已应用筛选),只保留该电脑可写主机账本的项目;
      // 主机完整账本只作为 currentFullOrder,被筛掉的项目保持原槽位。
      const hostWritable = new Set(home.projects
        .filter((item) => item.kind !== 'cindy-make' && item.deviceId === selectedDeviceId)
        .map((item) => item.key));
      const visibleKeys = visibleProjectKeys.filter((key) => hostWritable.has(key));
      // 虚拟化下 session.hoverIndex 只在已挂载子集从 0 计,先翻译成完整可见列表的插入位;
      // 翻译不出(源行未测到 / 已挂载子集为空)则中止,不写主机账本。
      const dropIndex = resolveVirtualizedDropIndex(
        visibleKeys,
        mountedKeysByY,
        session.key,
        session.hoverIndex,
      );
      if (dropIndex === null) return;
      const currentKeys = controllerKeysFromHost(
        selectedDeviceId,
        hostProjectOrders.get(selectedDeviceId) ?? UNAVAILABLE_PROJECT_ORDER_SNAPSHOT,
      );
      const next = reorderVisibleProjectByDropIndex(
        currentKeys.length > 0 ? currentKeys : visibleKeys,
        visibleKeys,
        session.key,
        dropIndex,
      );
      if (!next) return;
      void applyHostProjectOrder(invoke, selectedDeviceId, {
        knownHostKeys: hostProjectOrders.get(selectedDeviceId)?.manualProjectOrder,
        manualProjectOrder: next,
        ownerStamp: hostProjectOrders.get(selectedDeviceId)?.ownerStamp,
        projectOrder: 'custom',
      }).then((result) => {
        if (homeAccountGenerationRef.current !== expectedAccountGeneration) return;
        if (result.kind === 'unavailable') {
          projectOrderFetchFenceRef.current.noteLiveUpdate(selectedDeviceId);
          setHostProjectOrders((current) => {
            const nextOrders = new Map(current);
            nextOrders.set(selectedDeviceId, UNAVAILABLE_PROJECT_ORDER_SNAPSHOT);
            return nextOrders;
          });
          persistViewer(next);
          return;
        }
        if (result.kind !== 'ok') return;
        resetDisplayOrder();
        projectOrderFetchFenceRef.current.noteLiveUpdate(selectedDeviceId);
        setHostProjectOrders((current) => {
          const nextOrders = new Map(current);
          nextOrders.set(selectedDeviceId, result.snapshot);
          return nextOrders;
        });
      });
      return;
    }
    const dropIndex = resolveVirtualizedDropIndex(
      session.visibleKeys,
      mountedKeysByY,
      session.key,
      session.hoverIndex,
    );
    if (dropIndex === null) return;
    const next = reorderVisibleProjectByDropIndex(
      manualProjectOrder,
      session.visibleKeys,
      session.key,
      dropIndex,
    );
    if (!next) return;
    persistViewer(next);
  }, [accountGeneration, home.projects, hostProjectOrders, invoke, manualProjectOrder, selectedDeviceId, visibleProjectKeys, resetDisplayOrder]);

  const visiblePins = useMemo(
    () => orderedPinnedItems(filteredHome.pinned, pinnedSort, pinnedOrder),
    [filteredHome.pinned, pinnedSort, pinnedOrder],
  );
  const pinnedDragEnabled = pinnedSort === 'manual' && visiblePins.length > 1;
  const openPinnedOptions = useCallback(() => {
    swipeRegistry.closeOpenRow();
    setPinnedOptionsOpen(true);
  }, [swipeRegistry]);
  const projectBulkArchiveMode: 'archive' | 'unarchive' =
    statusFilter === 'archived' ? 'unarchive' : 'archive';
  const handleArchiveProject = useCallback((project: MobileHomeProjectGroup) => {
    if (!project.deviceId || !project.workingDir) return;
    void projectArchiveAction.run({
      deviceId: project.deviceId,
      deviceName: project.deviceName,
      directory: project.workingDir,
      projectTitle: project.title,
      action: projectBulkArchiveMode,
    });
  }, [projectArchiveAction, projectBulkArchiveMode]);
  const openProjectOptions = useCallback((target: {
    title: string;
    onNewTask(): void;
    onOpenProject(): void;
    onSearchProject(): void;
    onSettings?: () => void;
    muteAction?: {
      muted: boolean;
      deviceId: string;
      hostKey: string;
    };
    archiveAction?: 'archive' | 'unarchive';
    onArchiveProject?: () => void;
  }) => {
    swipeRegistry.closeOpenRow();
    setProjectOptionsTarget(target);
  }, [swipeRegistry]);
  const toggleProjectMuteFromOptions = useCallback(async (input: {
    deviceId: string;
    hostKey: string;
    nextMuted: boolean;
  }) => {
    const owner = getMobileAuthOwner();
    const snapshot = remoteProjectAliasesSnapshot().get(input.deviceId);
    if (!snapshot?.ownerStamp) {
      Alert.alert(t('settings.projectInfo.muteFailed'));
      return;
    }
    try {
      await invoke(input.deviceId, PROJECT_SETTINGS_SET_CHANNEL, [
        {
          projectKey: input.hostKey,
          field: 'notificationsMuted',
          value: input.nextMuted,
          ...snapshot.ownerStamp,
        },
      ]);
      if (!isMobileAuthOwnerCurrent(owner)) return;
      await refreshRemoteProjectAliases(
        input.deviceId,
        () => invoke(input.deviceId, PROJECT_ALIASES_GET_CHANNEL, []),
        () => isMobileAuthOwnerCurrent(owner),
        true,
      );
    } catch {
      if (isMobileAuthOwnerCurrent(owner)) {
        Alert.alert(t('settings.projectInfo.muteFailed'));
      }
    }
  }, [invoke, t]);
  const closeProjectOptions = useCallback(() => {
    setProjectOptionsTarget(null);
  }, []);
  const handleProjectOptionsClosed = useCallback(() => {
    const action = pendingProjectOptionActionRef.current;
    pendingProjectOptionActionRef.current = null;
    action?.();
  }, []);
  const runAfterProjectOptionsClose = useCallback((action: () => void) => {
    pendingProjectOptionActionRef.current = action;
    setProjectOptionsTarget(null);
  }, []);
  const openDeviceSectionOptions = useCallback((deviceId: string, title: string) => {
    swipeRegistry.closeOpenRow();
    setDeviceOptionsTarget({ deviceId, title });
  }, [swipeRegistry]);
  const closeDeviceSectionOptions = useCallback(() => {
    setDeviceOptionsTarget(null);
  }, []);
  const handleDeviceOptionsClosed = useCallback(() => {
    const action = pendingDeviceOptionActionRef.current;
    pendingDeviceOptionActionRef.current = null;
    action?.();
  }, []);
  const runAfterDeviceOptionsClose = useCallback((action: () => void) => {
    pendingDeviceOptionActionRef.current = action;
    setDeviceOptionsTarget(null);
  }, []);
  const handleChangeShowCollapsedTeammateAvatars = useCallback((value: boolean) => {
    void setShowCollapsedTeammateAvatars(value);
  }, [setShowCollapsedTeammateAvatars]);
  const handleChangeTeammatesViewMode = useCallback((mode: HomeTeammatesViewMode) => {
    void setTeammatesViewMode(mode);
  }, [setTeammatesViewMode]);
  const changePinnedView = useCallback((mode: HomePinnedView) => {
    viewPrefsTouchedRef.current = true;
    setPinnedView(mode);
    void saveHomeViewPreferences({ pinnedView: mode });
  }, [saveHomeViewPreferences, setPinnedView]);
  const changePinnedSort = useCallback((sort: HomePinnedSort) => {
    viewPrefsTouchedRef.current = true;
    setPinnedSort(sort);
    void saveHomeViewPreferences({ pinnedSort: sort });
  }, [saveHomeViewPreferences, setPinnedSort]);

  const beginPinnedDrag = useCallback((input: {
    absoluteY: number;
    key: string;
    title: string;
    onHoldOptions?: () => void;
  }) => {
    swipeRegistry.closeOpenRow();
    playHaptic('selection');
    const expectedAccountGeneration = accountGeneration;
    const epoch = pinnedDragEpochRef.current + 1;
    pinnedDragEpochRef.current = epoch;
    pinnedDragHoldControllerRef.current.start({
      startY: input.absoluteY,
      onCancelDrag: () => {
        if (pinnedDragEpochRef.current !== epoch) return;
        pinnedDragEpochRef.current += 1;
        pinnedDragRef.current = null;
        setPinnedDrag(null);
      },
      onHoldOptions: input.onHoldOptions ? () => {
        if (homeAccountGenerationRef.current !== expectedAccountGeneration) return;
        playHaptic('selection');
        input.onHoldOptions?.();
      } : undefined,
    });
    const keys = visiblePins.map((item) => item.session.id);
    const layouts: ProjectHeaderLayout[] = [];
    let pending = keys.length;
    const finish = () => {
      if (
        homeAccountGenerationRef.current !== expectedAccountGeneration
        || pinnedDragEpochRef.current !== epoch
        || layouts.length === 0
      ) return;
      layouts.sort((a, b) => a.y - b.y);
      const self = layouts.find((item) => item.key === input.key);
      if (!self) return;
      const session: PinnedDragSession = {
        height: self.height,
        hoverIndex: projectDropIndexFromY(layouts.filter((item) => item.key !== input.key), input.absoluteY),
        key: input.key,
        layouts,
        visibleItems: visiblePins,
        visibleKeys: keys,
        originY: self.y,
        rootY: 0,
        title: input.title,
        width: 0,
        x: 0,
      };
      const row = pinnedRowRefs.current.get(input.key);
      row?.measureInWindow((x, _y, width) => {
        homeRootRef.current?.measureInWindow((_rootX, rootY) => {
          if (
            homeAccountGenerationRef.current !== expectedAccountGeneration
            || pinnedDragEpochRef.current !== epoch
          ) return;
          session.x = x;
          session.width = width;
          session.rootY = rootY;
          pinnedDragRef.current = session;
          pinnedDragY.value = self.y - rootY;
          setPinnedDrag(session);
        });
      });
    };
    if (pending === 0) return;
    for (const key of keys) {
      const node = pinnedRowRefs.current.get(key);
      if (!node) {
        pending -= 1;
        if (pending === 0) finish();
        continue;
      }
      node.measureInWindow((_x, y, _width, height) => {
        layouts.push({ height, key, y });
        pending -= 1;
        if (pending === 0) finish();
      });
    }
  }, [accountGeneration, pinnedDragY, swipeRegistry, visiblePins]);

  const movePinnedDrag = useCallback((absoluteY: number) => {
    pinnedDragHoldControllerRef.current.move(absoluteY);
    const session = pinnedDragRef.current;
    if (!session) return;
    pinnedDragY.value = absoluteY - session.height / 2 - session.rootY;
    const hoverIndex = projectDropIndexFromY(
      session.layouts.filter((item) => item.key !== session.key),
      absoluteY,
    );
    if (hoverIndex === session.hoverIndex) return;
    const next = { ...session, hoverIndex };
    pinnedDragRef.current = next;
    setPinnedDrag(next);
  }, [pinnedDragY]);

  const endPinnedDrag = useCallback(() => {
    const { moved } = pinnedDragHoldControllerRef.current.finish();
    const expectedAccountGeneration = accountGeneration;
    pinnedDragEpochRef.current += 1;
    const session = pinnedDragRef.current;
    pinnedDragRef.current = null;
    setPinnedDrag(null);
    if (!session || !moved || homeAccountGenerationRef.current !== expectedAccountGeneration) return;
    const mountedKeysByY = session.layouts.map((item) => item.key);
    const dropIndex = resolveVirtualizedDropIndex(
      session.visibleKeys,
      mountedKeysByY,
      session.key,
      session.hoverIndex,
    );
    if (dropIndex === null) return;
    const next = reorderPinnedItemByDropIndex(
      pinnedOrder,
      session.visibleItems,
      session.key,
      dropIndex,
    );
    if (!next) return;
    viewPrefsTouchedRef.current = true;
    setPinnedOrder(next);
    void saveHomeViewPreferences({ pinnedOrder: { owner: preferenceOwner, keys: next } });
  }, [accountGeneration, pinnedOrder, preferenceOwner, saveHomeViewPreferences, setPinnedOrder]);
  const movePinnedTask = useCallback((id: string, direction: -1 | 1) => {
    const next = movePinnedItem(pinnedOrder, visiblePins, id, direction);
    if (!next) return;
    viewPrefsTouchedRef.current = true;
    setPinnedOrder(next);
    void saveHomeViewPreferences({ pinnedOrder: { owner: preferenceOwner, keys: next } });
  }, [pinnedOrder, preferenceOwner, saveHomeViewPreferences, setPinnedOrder, visiblePins]);
  useEffect(() => {
    if (!groupDialogue) setDialogueShowAll(false);
  }, [groupDialogue]);

  // 自动化组展开/收起,与项目组共用同一条折叠动画,保持视觉连续性。
  const toggleAutomationGroup = useCallback((key: string) => {
    // 自动化组可能嵌在项目块里:块内其它行也要让位。
    runDisclosure(() => setExpandedAutomationGroups((current) =>
      current.includes(key) ? current.filter((item) => item !== key) : [...current, key]), { nested: true });
  }, [runDisclosure]);

  // 自动化组「查看全部 N 次运行」:与项目组「查看全部」一致,进入该任务的专属列表页
  // (设备详情页的自动化任务作用域模式),不在列表里原地铺开。
  const openAutomationGroup = useCallback((group: RemoteAutomationSessionGroup, options?: { allProjects?: boolean }) => {
    const session = group.items[0]?.session as RemoteSession | undefined;
    if (!session) return;
    // 设备解析与 openSession 同口径:可达优先(canonicalDeviceId),回退物理 id / store 索引。
    const deviceId = session.canonicalDeviceId ?? session.deviceLinkDeviceId ?? remoteSessionStore.getSessionDeviceId(session.id);
    if (!deviceId) {
      setError(t('devices.list.error.taskDeviceNotFound'));
      return;
    }
    // 项目组内的组行(有 workingDir)带上项目维度:baseKey 不含项目 scope,同一任务跨
    // 项目时目标页只该显示本项目的 run(与组行标称的 N 一致)。dialogue 组无目录,不带;
    // 总「自动化」目录已跨项目合并,也不带,否则看不到其它目录的运行。
    const workingDir = options?.allProjects ? undefined : session.workingDir?.trim();
    guardedPush({
      pathname: '/devices/[deviceId]',
      params: {
        deviceId,
        name: deviceDisplayName(deviceId, session.deviceLinkDeviceName),
        automationGroupKey: group.baseKey,
        automationName: group.title,
        ...(workingDir ? { automationWorkingDir: workingDir } : {}),
        // 快照兜底:目标页 scheduleIndex 尚未加载完成时,先按这批 id 立即显示组内运行,
        // index 就绪后再与组键匹配结果取并集(能捕获新产生的 run)。
        automationSessionIds: JSON.stringify(group.sessionIds),
      },
    });
  }, [guardedPush, t]);

  // 置顶组与项目组一致:点表头收起/展开,共用同一条收起动画。
  const togglePinned = useCallback(() => {
    if (swipeRegistry.closeOpenRow()) return;
    runDisclosure(() => setPinnedCollapsed((collapsed) => !collapsed));
  }, [runDisclosure, swipeRegistry]);

  const openProjectSessions = useCallback((project: MobileHomeProjectGroup, search = false) => {
    if (!project.deviceId || !project.workingDir) return;
    swipeRegistry.closeOpenRow();
    guardedPush({
      pathname: '/devices/[deviceId]',
      // 带上 workingDir + 项目名,让目标页只显示「这个项目」的会话(名副其实地"查看全部 N 条")。
      // statusFilter 跟首页当前筛选走,归档/全部入口不能掉回默认 active。
      params: {
        deviceId: project.deviceId,
        name: project.deviceName,
        statusFilter,
        ...(search ? { search: '1' } : {}),
        workingDir: project.workingDir,
        projectName: project.title,
      },
    });
  }, [guardedPush, statusFilter, swipeRegistry]);

  // renderItem 提取为稳定引用:打开「选项」sheet 等与列表数据无关的页面状态变更不再改变
  // renderItem 身份,SectionList 可见行不随之全量重渲染(review P2:每行 Swipeable 动画树
  // 较重)。行内滑动回调全部走「稳定引用 + session 入参」,不为每行现造闭包。
  // 每行输出整体交给 per-item memo 的 HomeListRow(风暴修复第二刀,见其注释):这里只
  // 计算邻接派生位(分割线唯一化 / 置顶尾行 / 折叠位)并以标量 props 传入,保证单行
  // 数据变化只重建该行的包装树。
  const renderHomeRow = useCallback(({ item, index, section }: {
    item: HomeRow;
    index: number;
    section: HomeSection;
  }) => {
    const rowDeviceId = !isFolderHomeRow(item)
      ? ((item.item.session as RemoteSession).canonicalDeviceId ?? item.item.session.deviceLinkDeviceId ?? null)
      : item.project.deviceId ?? null;
    const hideRemoteIcon = section.key.startsWith('device:') || selectedDeviceId !== null;
    const remoteDisconnected = Boolean(rowDeviceId && disconnectedDeviceIds.has(rowDeviceId));
    return (
    <HomeListRow
      inboxMode={taskListMode === 'inbox'}
      inboxActions={section.key.startsWith('inbox-') && section.key !== 'inbox-working'}
      workingSection={section.key === 'inbox-working'}
      expandedAutomationGroups={expandedAutomationGroups}
      hideRemoteIcon={hideRemoteIcon}
      isLastPinnedRow={section.key === 'pinned' && index === section.data.length - 1 && sections.length > 1}
      item={item}
      machineIdentity={isFolderHomeRow(item) ? projectMachineIdentities.get(item.project.key) : undefined}
      nextIsBlock={isBlockHomeRow(section.data[index + 1])}
      remoteDisconnected={remoteDisconnected}
      onArchive={archiveSession}
      onOpenAutomationGroup={openAutomationGroup}
      onOpenProjectSessions={openProjectSessions}
      onNewProjectTask={openNewSession}
      projectArchiveMode={projectBulkArchiveMode}
      onArchiveProject={handleArchiveProject}
      onShowProjectOptions={openProjectOptions}
      onOpenSession={openSession}
      onShowOptions={showSessionOptions}
      onToggleAutomationGroup={toggleAutomationGroup}
      onProjectDragEnd={displayedProjectOrder === 'custom' ? endProjectDrag : undefined}
      onProjectDragMove={displayedProjectOrder === 'custom' ? moveProjectDrag : undefined}
      onProjectDragStart={displayedProjectOrder === 'custom' ? beginProjectDrag : undefined}
      onPinnedDragEnd={pinnedDragEnabled ? endPinnedDrag : undefined}
      onPinnedDragMove={pinnedDragEnabled ? movePinnedDrag : undefined}
      onPinnedDragStart={pinnedDragEnabled ? beginPinnedDrag : undefined}
      canMovePinnedUp={pinnedDragEnabled && section.key === 'pinned' && index > 0}
      canMovePinnedDown={pinnedDragEnabled && section.key === 'pinned' && index < section.data.length - 1}
      onMovePinned={pinnedDragEnabled ? movePinnedTask : undefined}
      onShowAllDialogue={showAllDialogueSessions}
      onToggleProject={toggleProject}
      pinnedDragging={pinnedDrag?.key === (item.kind === 'session' && item.source === 'pinned' ? item.item.session.id : '')}
      pinnedRowRefs={pinnedRowRefs}
      projectDragging={projectDrag?.key === (item.kind === 'project' ? item.project.key : '')}
      projectHeaderRefs={projectHeaderRefs}
      projectOptionOpenersRef={projectOptionOpenersRef}
      homeScrollY={homeScrollY}
      viewportHeight={screenHeight}
      onTogglePin={toggleSessionPinned}
      prevIsBlock={isBlockHomeRow(homeRowBefore(sections, section.key, index))}
      projectCollapsed={isFolderHomeRow(item) && collapsedProjectKeys.includes(item.project.key)}
      registry={swipeRegistry}
      showAllDialogue={dialogueShowAll}
      swipe={sessionSwipeControls}
    />
    );
  }, [
    archiveSession,
    collapsedProjectKeys,
    dialogueShowAll,
    disconnectedDeviceIds,
    selectedDeviceId,
    beginProjectDrag,
    endProjectDrag,
    moveProjectDrag,
    projectDrag,
    beginPinnedDrag,
    endPinnedDrag,
    movePinnedDrag,
    movePinnedTask,
    pinnedDrag,
    pinnedDragEnabled,
    displayedProjectOrder,
    showAllDialogueSessions,
    visibleProjectKeys,
    expandedAutomationGroups,
    openAutomationGroup,
    openProjectSessions,
    openNewSession,
    openProjectOptions,
    openSession,
    pinnedCollapsed,
    sections,
    sessionSwipeControls,
    showSessionOptions,
    swipeRegistry,
    taskListMode,
    toggleAutomationGroup,
    toggleProject,
    toggleSessionPinned,
    homeScrollY,
    screenHeight,
    projectMachineIdentities,
  ]);

  // 底部边到边:列表填满到物理屏底(内容滚到 home indicator 下方),用 inset 兜底而非靠 SafeAreaView 留白带。
  const insets = useSafeAreaInsets();
  // top/left/right 三边不用原生 SafeAreaView 而是手动 padding:原生实现旋转时有概率
  // 漏更新,横屏 insets 残留到竖屏导致整页错位几秒(残留判定与取舍见 screenEdgeInsets.ts)。
  const edgePadding = useScreenEdgePadding({
    insets,
    windowHeight: screenHeight,
    windowWidth: screenWidth,
  });

  // 只服务系统下拉(iOS UIMenu / Android PopupMenu):点选即收起,没有自绘菜单的
  // onClosed 可等,撤权提示直接挂;自绘回退菜单走 DeviceMenuModal 的 onSelect。
  const selectHomeScope = useCallback((item: MobileHomeDeviceFilterItem) => {
    if (item.deviceId && item.state === 'access_revoked') {
      setRevokedTipDeviceId(item.deviceId);
      return;
    }
    viewPrefsTouchedRef.current = true;
    restoredSelectionUnvalidatedRef.current = false;
    setSelectedDeviceId(item.deviceId);
    setRestoredDeviceName(null);
    setDeviceMenuOpen(false);
    void saveHomeViewPreferences({
      selectedDevice: item.deviceId ? { deviceId: item.deviceId, name: item.label } : null,
    });
  }, []);

  const openRemoteCollection = useCallback((collection: RemoteHomeCollection) => {
    openHomeRemoteCollection(collection, guardedPush);
  }, [guardedPush]);
  const scopeCollections = useMemo(
    () => homeScopeCollections(remoteHomeCollections, TEAMMATE_COLLECTION_ID),
    [remoteHomeCollections],
  );
  const displayMenuState = useMemo<HomeDisplayMenuState>(() => ({
    taskListMode,
    hideAutomations,
    hideIm,
    hideTaskCreated,
    groupDevice,
    hasDeviceGroups,
    groupAutomation,
    groupIm,
    groupByProject,
    groupDialogue,
    lastActivityFilter,
    projectFilter,
    pluginFilter,
    teammateFilter: effectiveTeammateFilter,
    projectOrder: displayedProjectOrder,
    sortBy,
    statusFilter,
    taskInfoFields,
    vendorFilter,
    viewMode,
  }), [taskListMode, groupDevice, hasDeviceGroups, hideAutomations, hideIm, hideTaskCreated, displayedProjectOrder, groupAutomation, groupIm, groupByProject, groupDialogue, lastActivityFilter, projectFilter, pluginFilter, effectiveTeammateFilter, sortBy, statusFilter, taskInfoFields, vendorFilter, viewMode]);
  const archivedReminder = taskListMode === 'tasks' && statusFilter === 'archived';
  const displayA11y = archivedReminder
    ? t('devices.list.a11y.openDisplaySettingsWithStatus', { status: t('devices.list.search.filter.status.archived') })
    : t('devices.list.a11y.openDisplaySettings');
  const pluginSourceOptions = useMemo(() => [...new Map(homeSessions.flatMap(session =>
    session.source === 'plugin-page' && session.pluginSession ? [[session.pluginSession.instanceId, session.pluginSession] as const] : [],
  )).values()], [homeSessions]);
  const pluginEngineCacheVersion = usePluginEngineCacheVersion();
  const pluginHarnessOptions = useMemo(() => {
    void pluginEngineCacheVersion;
    const titles = new Map<string, string | undefined>();
    const visit = (item: RemoteSessionListItem) => {
      for (const { session } of item.automationGroup?.items ?? [item]) {
        const key = sessionHarnessKey(session);
        if (!isPluginHarnessKey(key) || titles.get(key)) continue;
        const remote = session as RemoteSession;
        const engine = resolveCachedPluginEngine(remote.deviceLinkDeviceId, remote.providerId, remote.agentDeviceId);
        titles.set(key, engine?.name);
      }
    };
    for (const project of projectFilterUniverse.projects) {
      for (const item of project.sessions) visit(item);
    }
    for (const item of projectFilterUniverse.chats) visit(item);
    for (const item of projectFilterUniverse.pinned) visit(item);
    const fallback = t('devices.list.menu.filterVendor.acp');
    return [...titles].map(([key, title]) => ({ key, title: title || fallback }))
      .sort((left, right) => left.title.localeCompare(right.title) || left.key.localeCompare(right.key));
  }, [pluginEngineCacheVersion, projectFilterUniverse, t]);
  const homeDisplayPullDownActions = useMemo(
    () => buildHomeDisplayPullDownActions({
      // 与项目候选的 sessionCount 同口径:自动化组行按组内运行数计。
      dialogueCount: projectFilterUniverse.chats.reduce((sum, item) => sum + (item.automationGroup?.sessionCount ?? 1), 0),
      // 候选用设备范围内的完整项目集(不受搜索 / 状态影响);看所有电脑时用设备名区分同名项目。
      projects: projectFilterUniverse.projects.map((project) => ({
        count: project.sessionCount,
        key: project.key,
        subtitle: selectedDeviceId ? undefined : project.deviceName || undefined,
        title: project.title,
      })),
      teammates: teammateOptions,
      plugins: pluginSourceOptions,
      pluginHarnesses: pluginHarnessOptions,
      state: displayMenuState,
      t,
    }),
    [displayMenuState, teammateOptions, pluginSourceOptions, pluginHarnessOptions, projectFilterUniverse.chats, projectFilterUniverse.projects, selectedDeviceId, t],
  );
  const handleDisplayAction = useCallback((id: string) => {
    const patch = homeDisplayActionPatch(id, displayMenuState);
    if (!patch) return;
    applyDisplayView(patch);
  }, [applyDisplayView, displayMenuState]);
  // iOS 系统顶栏的菜单项是顶栏选项的一部分,任何变化都会重建顶栏并关掉展开中的菜单。
  // 菜单内容按结构比较、回调走 ref 保持同一引用:后台同步刷新任务列表时,菜单没实质变化
  // 就不重建顶栏;只有用户自己的勾选会更新它。
  const stableDisplayActions = useStableValue(homeDisplayPullDownActions, pullDownActionsEqual);
  const handleDisplayActionRef = useRef(handleDisplayAction);
  handleDisplayActionRef.current = handleDisplayAction;
  const stableDisplayAction = useCallback((id: string) => handleDisplayActionRef.current(id), []);
  const rowDisplay = useMemo<HomeRowDisplay>(
    () => ({ taskInfoFields, viewMode, pinnedView }),
    [taskInfoFields, viewMode, pinnedView],
  );
  const openSelectedRemoteDesktop = useCallback(() => {
    if (!selectedDeviceId) return;
    const device = home.deviceFilters.find((item) => item.deviceId === selectedDeviceId);
    guardedPush({
      pathname: '/devices/desktop/[deviceId]',
      params: { deviceId: selectedDeviceId, deviceName: device?.label ?? selectedDeviceLabel },
    });
  }, [guardedPush, home.deviceFilters, selectedDeviceId, selectedDeviceLabel]);

  const nativeHomeHeader = !embedded && usesNativeStackHeader();
  const keepMenuTopLeft = nativeHomeHeader && homeGeometry.barEdge !== 'none';
  const nativeHeaderHeight = useOptionalHeaderHeight();
  const homeStatusRowReserve = sharedStatusRowTrailingReserve(homeGeometry, nativeHeaderHeight);
  const floatingVoiceTopInset = useMobileVoiceFloatingTopInset();
  const baseChromeHeight = nativeHomeHeader
    ? nativeHeaderHeight + (headerHeight ?? 0)
    : (headerHeight ?? (embedded ? spacing.lg : edgePadding.paddingTop)
      + Math.max(HOME_HEADER_MIN_HEIGHT, navigationChrome.target + spacing.md));
  const chromeHeight = baseChromeHeight + (embedded ? 0 : floatingVoiceTopInset);
  const inboxNarrowFiltered = activeNarrowFilterCount(contentFilters) > 0 || Boolean(searchQuery.trim());
  const lastInboxPendingCountRef = useRef(inboxPendingCount);
  const entryPlayed = useRef(false);
  const [inboxClearedMood, setInboxClearedMood] = useState(randomClearedMood);
  useLayoutEffect(() => {
    if (inboxPendingCount > 0 && lastInboxPendingCountRef.current === 0) {
      // Pre-roll the next cleared mood while the empty state is unmounted so clearing
      // optimistically never swaps moods mid-transition once the RPC settles.
      entryPlayed.current = false;
      setInboxClearedMood(previous => randomClearedMood(Math.random, previous));
    }
    lastInboxPendingCountRef.current = inboxPendingCount;
  }, [inboxPendingCount]);
  const pluginCatalogTargetsRaw = useMemo(() => [...new Map(homeSessions.flatMap(session => {
    const deviceId = session.deviceLinkDeviceId;
    return session.source === 'plugin-page' && deviceId && !isSharedTaskPeer(deviceId) &&
      (!selectedDeviceId || selectedDeviceId === deviceId)
      ? [[deviceId, { deviceId, deviceName: deviceDisplayName(deviceId, session.deviceLinkDeviceName) }] as const] : [];
  })).values()].sort((a, b) => a.deviceId.localeCompare(b.deviceId)), [homeSessions, selectedDeviceId]);
  const pluginCatalogTargets = useStableValue(
    pluginCatalogTargetsRaw,
    (before, after) => before.length === after.length
      && before.every((item, index) => item.deviceId === after[index]?.deviceId
        && item.deviceName === after[index]?.deviceName),
  );
  const homeListContent = (
    <HomeRowDisplayContext.Provider value={rowDisplay}>
    <HomeListViewportContext.Provider value={childViewport}>
    <ListDisclosureScope controller={disclosure.controller}>
      <SectionList
        ref={attachHomeList}
        CellRendererComponent={HomeListCell}
        onLayout={(event) => {
          listViewportHeight.current = event.nativeEvent.layout.height;
          restoreListPosition();
        }}
        onContentSizeChange={(_, height) => {
          listContentHeight.current = height;
          restoreListPosition();
        }}
        sections={sections}
        ListHeaderComponent={<>
        <HomeTeammatesSection
          viewMode={teammatesViewMode}
          onChangeViewMode={handleChangeTeammatesViewMode}
          showCollapsedAvatars={showCollapsedTeammateAvatars}
          onChangeShowCollapsedAvatars={handleChangeShowCollapsedTeammateAvatars}
          context={teammatesSectionContext}
          active={active}
          refreshKey={teammatesRefreshKey}
          push={guardedPush}
          swipeRegistry={swipeRegistry}
          // Independent of the computer-connection guide: server group chats and cloud companions need no computer.
          visible={teammatesSectionVisible}
          query={searchQuery}
          // Shared group and project blocks draw their own full-width top line.
          showFooter={sharedRows.length === 0 && !isBlockHomeRow(sections[0]?.data[0])}
          runDisclosure={runDisclosure}
          prepareDisclosure={prepareListDisclosure}
          activeTasksByTeammate={teammateTaskGrouping.byTeammateKey}
          cloudTeammateIds={cloudTeammateIds}
          cindyTeammateIds={cindyTeammateIds}
          onOpenTask={openTeammateTask}
          onNestedTaskKeys={updateNestedTaskKeys}
        />
        {sharedRows.length > 0 ? <DisclosureItem clip style={styles.projectGroup} testID="home.sharedGroup">
          <HomeReadingRow
            accessibilityRole="button"
            accessibilityLabel={t('sharedTask.title')}
            accessibilityState={{ expanded: !sharedCollapsed }}
            onPress={() => {
              if (swipeRegistry.closeOpenRow()) return;
              runDisclosure(() => setSharedCollapsed(value => !value));
            }}
            onPressIn={prepareListDisclosure}
            rowStyle={styles.projectRow}
            style={({ pressed }) => pressed && styles.pressed}
            testID="home.sharedHeader"
          >
            <DisclosureChevron open={!sharedCollapsed} color={colors.textSecondary} size={iconSize.xl} />
            <Text style={styles.projectTitle} numberOfLines={1}>{t('sharedTask.title')}</Text>
            <Text style={styles.projectCount} numberOfLines={1}>{sharedRows.length}</Text>
          </HomeReadingRow>
          {sharedCollapsed ? null : <DisclosureItem exit>{sharedRows.map((row, index) => {
            if (row.item) {
              const content = <HomeSessionRow
                key={row.key}
                hideDivider={index === sharedRows.length - 1}
                item={row.item}
                sharedRole={row.role}
                expandedAutomationGroups={expandedAutomationGroups}
                onToggleAutomationGroup={toggleAutomationGroup}
                onOpenSession={openSession}
                onOpenAutomationGroup={openAutomationGroup}
                swipe={sessionSwipeControls}
                testID="home.sharedSessionRow"
              />;
              if (row.item.automationGroup || !conversationSearchAllowsLocalWrites(row.item)) return content;
              return <SwipeableSessionRow key={row.key} session={row.item.session as RemoteSession}
                onMarkRead={sessionSwipeControls.onMarkRead} registry={swipeRegistry} onArchive={archiveSession} onShowOptions={showSessionOptions} onTogglePin={toggleSessionPinned}
                testID="home.sharedSessionRow.swipe">{content}</SwipeableSessionRow>;
            }
            return <HomeReadingRow
            key={row.key}
            accessibilityRole="button"
            accessibilityLabel={row.task.title + ', ' + t('sharedTask.roleHost')}
            onPress={() => guardedPush({ pathname: '/shared-session', params: { sharedTaskId: row.task.sharedTaskId } })}
            rowStyle={styles.sessionListRow}
            style={({ pressed }) => [styles.sessionListRowSingleLine, pressed && styles.pressed]}
            testID="home.sharedOwnerRow"
          >
            <View style={[styles.sessionIconCell, styles.sessionIconCellSingleLine]}>
              <FileText color={colors.textSecondary} size={iconSize.action} strokeWidth={iconStroke.thin} />
            </View>
            <View style={[styles.sharedRoleSlot, styles.sharedRoleSlotSingleLine]} testID={`home.sharedRoleSlot.owned.${row.task.sessionId}`}>
              <Crown
                accessible={false}
                color={colors.warningFg}
                size={iconSize.md}
                strokeWidth={iconStroke.thin}
              />
            </View>
            <View style={[styles.sessionListContent, index === sharedRows.length - 1 && styles.sessionListContentNoDivider]}>
              <View style={styles.sessionTitleRow}>
                <Text style={[styles.sessionTitle, styles.sessionTitleFill]} numberOfLines={1} ellipsizeMode="tail">{row.task.title}</Text>
              </View>
            </View>
          </HomeReadingRow>; })}</DisclosureItem>}
        </DisclosureItem> : null}
        </>}
        style={styles.homeList}
        keyExtractor={(item) => item.key}
        // A grouped row contains its preview children. Twelve such rows can
        // mount dozens of offscreen tasks in one JS turn on Android.
        initialNumToRender={Platform.OS === 'android' && groupByProject ? 4 : HOME_LIST_INITIAL_RENDER_COUNT}
        maxToRenderPerBatch={Platform.OS === 'android' && groupByProject ? 2 : HOME_LIST_RENDER_BATCH_SIZE}
        updateCellsBatchingPeriod={32}
        windowSize={HOME_LIST_WINDOW_SIZE}
        refreshControl={
          <HomePullRefreshControl
            progressViewOffset={residentList.enabled ? 0 : chromeHeight}
            onRefresh={refreshHome}
            tintColor={colors.textSecondary}
          />
        }
        scrollEnabled={projectDrag === null && pinnedDrag === null}
        stickySectionHeadersEnabled={false}
        contentContainerStyle={[
          styles.listContent,
          {
            paddingBottom: (newSessionInSystemBar || newSessionInHeader ? spacing.sm : LEGACY_HOME_LIST_BOTTOM_RESERVE) + insets.bottom,
            paddingTop: residentList.enabled ? 0 : chromeHeight,
          },
        ]}
        onScroll={onListScroll}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        scrollEventThrottle={16}
        onScrollBeginDrag={() => {
          scrollRestored.current = true;
          // 列表开始滚动即收起已滑开的行(iOS 惯例,避免打开态跟着列表滚)。
          swipeRegistry.closeOpenRow();
          if (!searchQuery.trim()) setSearchOpen(false);
        }}
        testID="devices.list"
        renderSectionHeader={({ section }) => {
          if (section.key.startsWith('device:')) {
            if (!section.title) return null;
            const deviceId = section.key.slice('device:'.length);
            const deviceTitle = section.title;
            const closed = collapsedProjectKeys.includes(section.key);
            const isDeviceOffline = Boolean(deviceId && disconnectedDeviceIds.has(deviceId));
            const collapsedStatus = closed ? collapsedDeviceStatusBySection.get(section.key) ?? null : null;
            const collapsedStatusA11y = [
              collapsedStatus?.running ? t('devices.list.a11y.running') : null,
              collapsedStatus?.dot === 'error'
                ? t('devices.list.a11y.taskError')
                : collapsedStatus?.dot === 'awaiting'
                  ? t('devices.list.a11y.awaitingYou')
                  : collapsedStatus?.dot === 'done'
                    ? t('devices.list.a11y.doneUnread')
                    : null,
            ].filter(Boolean).join(', ');
            const deviceIconColor = collapsedStatus?.running
              ? colors.statusAccent
              : isDeviceOffline
                ? colors.textTertiary
                : colors.textSecondary;
            const header = (
              <HomeReadingRow
                accessibilityActions={deviceId ? [{ name: 'options', label: t('session.row.moreOptions') }] : undefined}
                onAccessibilityAction={deviceId ? (event) => {
                  if (event.nativeEvent.actionName === 'options') openDeviceSectionOptions(deviceId, deviceTitle);
                } : undefined}
                accessibilityRole="button"
                accessibilityState={{ expanded: !closed }}
                accessibilityValue={collapsedStatusA11y ? { text: collapsedStatusA11y } : undefined}
                delayLongPress={SESSION_ROW_LONG_PRESS_MS}
                hitSlop={{ top: 4, bottom: 4 }}
                onLongPress={deviceId ? () => openDeviceSectionOptions(deviceId, deviceTitle) : undefined}
                onPress={() => toggleProject(section.key)}
                onPressIn={prepareListDisclosure}
                rowStyle={styles.deviceSectionHeader}
                style={({ pressed }) => [
                  isDeviceOffline && styles.deviceSectionOffline,
                  pressed && styles.pressed,
                ]}
                testID={deviceId ? `home.deviceHeader.${deviceId}` : undefined}
              >
                {/* 箭头与设备图标各占一个与项目行同宽的图标列:小一号的字形居中落在同一条
                    竖线上,设备名与下方项目名左对齐,段头和内容读起来是同一张网格。 */}
                <View style={styles.deviceSectionGlyphCell}>
                  <DisclosureChevron open={!closed} color={colors.textTertiary} size={iconSize.sm} />
                </View>
                {deviceId ? (
                  <View style={styles.deviceSectionGlyphCell}>
                    <SessionStatusPulse running={!!collapsedStatus?.running}>
                      <LinkedMobileDeviceIcon
                        deviceId={deviceId}
                        size={iconSize.md}
                        color={deviceIconColor}
                      />
                    </SessionStatusPulse>
                  </View>
                ) : null}
                <Text style={styles.deviceSectionTitle} numberOfLines={1}>{deviceTitle}</Text>
                {isDeviceOffline ? (
                  <Text style={styles.deviceSectionOfflineBadge} numberOfLines={1}>
                    {t('devices.presentation.deviceList.status.offline')}
                  </Text>
                ) : null}
                <StatusSwap
                  statusKey={collapsedStatus?.dot ?? (collapsedStatus?.running ? 'running' : null)}
                  style={styles.sessionRightStatusCell}
                >
                  {collapsedStatus?.dot ? (
                    <View
                      style={[styles.sessionRightDot, {
                        backgroundColor: collapsedStatus.dot === 'error'
                          ? colors.statusError
                          : collapsedStatus.dot === 'awaiting'
                            ? colors.statusAwaiting
                            : colors.statusDone,
                      }]}
                      testID={`home.deviceCollapsedStatus.${collapsedStatus.dot}.${deviceId}`}
                    />
                  ) : (
                    <SessionRightSpinner testID={`home.deviceCollapsedStatus.running.${deviceId}`} />
                  )}
                </StatusSwap>
              </HomeReadingRow>
            );
            if (!deviceId) return header;
            return (
              <SwipeableSectionHeader
                rowKey={section.key}
                registry={swipeRegistry}
                onOptions={() => openDeviceSectionOptions(deviceId, deviceTitle)}
                testID={`home.deviceHeader.swipe.${deviceId}`}
                actionTestID={`home.deviceSettings.${deviceId}`}
              >
                {header}
              </SwipeableSectionHeader>
            );
          }
          if (section.key.startsWith('inbox-')) {
            const closed = inboxCollapsed.has(section.key);
            return <HomeReadingRow
              testID={`home.${section.key}`}
              accessibilityRole="button"
              accessibilityState={{ expanded: !closed }}
              onPress={() => {
                if (swipeRegistry.closeOpenRow()) return;
                animateListChange(() => setInboxCollapsed(previous => {
                  const next = new Set(previous); if (next.has(section.key)) next.delete(section.key); else next.add(section.key); return next;
                }));
              }}
              rowStyle={styles.projectRow}
              style={({ pressed }) => pressed && styles.pressed}>
              <DisclosureChevron open={!closed} color={colors.textSecondary} size={iconSize.xl} />
              <Text style={styles.projectTitle}>{section.title}</Text>
              <Text style={styles.projectCount}>{section.count}</Text>
            </HomeReadingRow>;
          }
          if (section.key !== 'pinned' || !section.title) return null;
          return (
            <SwipeableSectionHeader
              rowKey="pinned:header"
              registry={swipeRegistry}
              onOptions={openPinnedOptions}
              testID="home.pinnedHeader.swipe"
              actionTestID="home.pinnedSettings"
            >
              <HomeReadingRow
                accessibilityActions={[{ name: 'options', label: t('session.row.moreOptions') }]}
                onAccessibilityAction={(event) => {
                  if (event.nativeEvent.actionName === 'options') openPinnedOptions();
                }}
                accessibilityLabel={t('devices.list.a11y.pinnedConversations', { count: filteredHome.pinned.length })}
                accessibilityRole="button"
                accessibilityState={{ expanded: !pinnedCollapsed }}
                delayLongPress={SESSION_ROW_LONG_PRESS_MS}
                onLongPress={openPinnedOptions}
                onPress={togglePinned}
                onPressIn={prepareListDisclosure}
                rowStyle={styles.projectRow}
                style={({ pressed }) => pressed && styles.pressed}
                testID="home.pinnedHeader"
              >
                <DisclosureChevron open={!pinnedCollapsed} color={colors.textSecondary} size={iconSize.xl} />
                <Text style={styles.projectTitle} numberOfLines={1}>{section.title}</Text>
                <Text style={styles.projectCount} numberOfLines={1}>{filteredHome.pinned.length}</Text>
              </HomeReadingRow>
            </SwipeableSectionHeader>
          );
        }}
        renderSectionFooter={({ section }) => {
          if (section.key === 'inbox-inbox' && !inboxCollapsed.has('inbox-inbox') && section.count === 0 && !initialHomeLoading) {
            return inboxNarrowFiltered ? (
              <View style={styles.inboxEmptyFilterRow} testID="home.inboxFilterEmpty">
                <Text style={styles.inboxEmptyFilterText}>{t('devices.presentation.sessionList.context.noResults')}</Text>
              </View>
            ) : (
              <TaskInboxClearedState key={inboxClearedMood} moodId={inboxClearedMood} entryPlayed={entryPlayed} />
            );
          }
          return section.key === 'pinned' && sections.length > 1
            // 置顶区底部一根全宽线,把置顶对话与下面的其他对话分开(仅当下方还有其他分区时才画;
            // 下方首行是块时不画 —— 块自己的全宽顶线就是这根分割线)。
            && !isBlockHomeRow(sections[1]?.data[0]) ? (
              <View style={styles.pinnedFooter} testID="home.pinnedFooter" />
            ) : null;
        }}
        ListEmptyComponent={
          (sharedRows.length > 0 ? null : initialHomeLoading || taskSuggestionsPending ? (
            <HomeInitialLoadingState
              style={{
                marginTop: spacing.xxl,
                minHeight: windowLayout.emptyMinHeight,
                padding: windowLayout.emptyPadding,
              }}
            />
          ) : !shouldReplaceListWithSearchResults(searchQuery, indexedSearch.status) && (filteredHome.pinned.length > 0 || hasDeviceSections || (dedupeTeammateTasksInHome && nestedTaskKeys.size > 0)) ? (
            // 仅剩置顶且被收起时 item 数为 0,但用户并非"无对话",不显示空状态插画。
            // 搜索列表的空态只认搜索结果,不能被普通列表里的置顶任务遮掉。
            null
          ) : showRemoteGuide && home.emptyNoDevice ? (
            // 无可控制电脑是「首次使用 / 产品模式说明」级空态:按 reason 渲染远程访问引导
            // (首跑三步 / 离线设备卡 / 精确开关 / 重试访问 + 云端 Cindy 预告),而非一句话空态。
            <RemoteAccessGuide
              context={home.emptyNoDevice}
              copy={emptyStateCopy}
              onRecheck={() => void loadHome({ visible: true })}
              onRetryAccess={retryRevokedGuideDevices}
              rechecking={refreshing}
              retrying={retryingDeviceIds.size > 0}
              style={{
                marginTop: spacing.xxl,
                minHeight: windowLayout.emptyMinHeight,
                padding: windowLayout.emptyPadding,
              }}
              testID="home.remoteAccessGuide"
              title={emptyStateTitle}
            />
          ) : contentFilterCount > 0 && !initialHomeError ? (
            // 显示菜单里的筛选把任务全部筛掉了:说清是筛选导致,而不是「还没有任务」。
            <MainWindowEmptyState
              centered
              copy={t('devices.list.menu.filterEmptyCopy')}
              style={{
                marginTop: spacing.xxl,
                minHeight: windowLayout.emptyMinHeight,
                padding: windowLayout.emptyPadding,
              }}
              testID="home.filterEmpty"
              title={t('devices.presentation.sessionList.context.noResults')}
            />
          ) : taskSuggestionsMode === 'empty' ? (
            <RemoteTaskSuggestions mode="empty" onNewSession={() => openSuggestedSession()}
              onSelect={openSuggestedSession} />
          ) : (
            <MainWindowEmptyState
              centered
              copy={emptyStateCopy}
              style={{
                marginTop: spacing.xxl,
                minHeight: windowLayout.emptyMinHeight,
                padding: windowLayout.emptyPadding,
              }}
              testID={initialHomeError ? 'home.syncError' : 'home.empty'}
              title={emptyStateTitle}
            />
          )) ?? undefined
        }
        ListFooterComponent={(taskSuggestionsMode === 'footer' ? (
          <RemoteTaskSuggestions mode="footer" onNewSession={() => openSuggestedSession()}
            onSelect={openSuggestedSession} />
        ) : null) ?? undefined}
        renderItem={renderHomeRow}
      />
    </ListDisclosureScope>
    </HomeListViewportContext.Provider>
    </HomeRowDisplayContext.Provider>
  );
  const homeListNode = (
    <WallpaperContext.Provider value={listWallpaper}>
      <MobilePluginSessionCatalog targets={pluginCatalogTargets}>{homeListContent}</MobilePluginSessionCatalog>
    </WallpaperContext.Provider>
  );
  const homeListOverlays = (<>


      {projectDrag ? (
        <ProjectDragOverlay
          count={projectDrag.count}
          height={projectDrag.height}
          insertY={(() => {
            const line = projectDragInsertY(projectDrag);
            return line === null ? null : line - projectDrag.rootY;
          })()}
          title={projectDrag.title}
          width={projectDrag.width}
          x={projectDrag.x}
          y={projectDragY}
        />
      ) : null}

      {pinnedDrag ? (
        <PinnedDragOverlay
          height={pinnedDrag.height}
          insertY={(() => {
            const line = projectDragInsertY(pinnedDrag);
            return line === null ? null : line - pinnedDrag.rootY;
          })()}
          title={pinnedDrag.title}
          width={pinnedDrag.width}
          x={pinnedDrag.x}
          y={pinnedDragY}
        />
      ) : null}

      {newSessionInSystemBar || newSessionInHeader || !newSessionEntryVisible ? null : (
        // iOS: the circle stretches into the new task's composer pill (origin → morph handoff).
        <HomeNewTaskButton bottomInset={insets.bottom} disabled={newSessionDisabled} morph
          onPress={(origin) => openNewSession(undefined, undefined, undefined, origin)} />
      )}

  </>);
  return (
    <View
      ref={homeRootRef}
      style={[styles.safeArea, { paddingLeft: embedded ? 0 : edgePadding.paddingLeft, paddingRight: embedded ? 0 : edgePadding.paddingRight }]}
      testID="devices.screen"
    >
      {!embedded && <WallpaperBackdrop scope="app" />}
      {nativeHomeHeader && active ? (
        <HomeNativeStackHeader
          keepMenuTopLeft={keepMenuTopLeft}
          statusRowReserve={homeStatusRowReserve}
          syncing={quietSyncing}
          displayA11y={displayA11y}
          displayActions={stableDisplayActions}
          menuA11y={t('devices.list.a11y.openMenu')}
          menuAvatar={menuAvatar}
          onDisplayAction={stableDisplayAction}
          onOpenDeviceMenu={openDeviceMenu}
          onOpenMenu={openChromeMenu}
          onOpenRemoteDesktop={selectedDeviceId ? openSelectedRemoteDesktop : undefined}
          remoteDesktopA11y={t('remoteDesktop.title')}
          showRemoteGuide={showRemoteGuide}
          title={selectedDeviceLabel}
          titleA11y={t('devices.list.a11y.selectScope')}
        />
      ) : null}
      <View
        onLayout={(e) => setHeaderHeight(e.nativeEvent.layout.height)}
        style={[styles.homeChrome, {
          // Absolute positioning ignores the root's padding. Keep the search and
          // connection controls inside the same safe edges as the task list.
          left: embedded ? 0 : edgePadding.paddingLeft,
          right: embedded ? 0 : edgePadding.paddingRight,
        }, nativeHomeHeader && { top: nativeHeaderHeight }, headerFrosted && !nativeHomeHeader && styles.homeChromeFrosted]}
      >
        <HomeChromeFrost disabled={nativeHomeHeader} visible={headerFrosted} scope={embedded ? 'effective' : 'app'}>
        <View style={{ paddingTop: nativeHomeHeader ? 0 : embedded ? spacing.lg : edgePadding.paddingTop }}>
        {nativeHomeHeader ? null : (
        <View onLayout={(e) => setHomeHeaderWidth(e.nativeEvent.layout.width)} style={styles.homeHeader}>
        <View style={styles.headerLeadingActions}>
        {/* 临时任务列表抽屉同样放系统菜单:关闭走遮罩、左滑和系统返回。 */}
        <HomeHeaderGlassButton
          accessibilityLabel={t('devices.list.a11y.openMenu')}
          accessibilityValue={menuAvatar?.value}
          artworkSize={menuAvatar ? (Platform.OS === 'ios' ? navigationChrome.target : iconSize.display) : iconSize.action}
          onPress={openChromeMenu}
          testID="home.chromeMenu"
        >
          {menuAvatar?.artwork ?? <Menu color={colors.textPrimary} size={iconSize.action} strokeWidth={iconStroke.regular} />}
        </HomeHeaderGlassButton>
        </View>
        {showRemoteGuide ? (
          // 引导态没有可筛选的范围:正中只留品牌标题。
          <View style={styles.headerTitleWrap} testID="devices.title">
            <Text style={styles.headerTitle} numberOfLines={1}>Cindy</Text>
          </View>
        ) : (
          <View
            onLayout={(e) => {
              const { x, width } = e.nativeEvent.layout;
              setHomeTitleSlotFrame(prev => prev && prev.x === x && prev.width === width ? prev : { x, width });
            }}
            style={styles.headerTitleSlot}
          >
            <Pressable
              accessibilityLabel={t('devices.list.a11y.selectScope')}
              accessibilityRole="button"
              onPress={openDeviceMenu}
              style={({ pressed }) => [styles.headerTitleWrap, homeTitle.shift != null && styles.headerTitleWrapTrailing, pressed && styles.pressed]}
              testID="devices.title"
            >
              <View
                onLayout={homeTitle.onContentLayout}
                style={[styles.headerTitleCluster, homeTitle.shift != null && { transform: [{ translateX: homeTitle.shift }] }]}
              >
                <Text style={styles.headerTitle} numberOfLines={1}>{selectedDeviceLabel}</Text>
                <ChevronDown color={colors.textSecondary} size={iconSize.xs} strokeWidth={iconStroke.medium} />
                <QuietSyncIndicator active={quietSyncing} />
              </View>
            </Pressable>
          </View>
        )}
        {showRemoteGuide ? (
          <View style={styles.headerActions} />
        ) : (
          <View style={[styles.headerActions, (showHeaderRemoteDesktop || headerNewSession) && styles.headerActionsWide]}>
            {headerNewSession ? (
              <HomeHeaderGlassButton accessibilityLabel={t('devices.list.a11y.newRemoteConversation')} disabled={newSessionDisabled}
                onPress={() => openNewSession()} testID="home.headerNewSessionButton">
                <SquarePen color={colors.textPrimary} size={iconSize.action} strokeWidth={iconStroke.regular} />
              </HomeHeaderGlassButton>
            ) : null}
            {showHeaderRemoteDesktop ? (
              <HomeHeaderGlassButton accessibilityLabel={t('remoteDesktop.title')} onPress={openSelectedRemoteDesktop} testID="home.remoteDesktopButton">
                <Monitor color={colors.textPrimary} size={iconSize.action} strokeWidth={iconStroke.regular} />
              </HomeHeaderGlassButton>
            ) : null}
            {/* 侧栏本地菜单完整保留分组和多层筛选;系统顶栏继续使用自己的原生菜单。 */}
            <HomeDisplayMenu actions={stableDisplayActions} onAction={stableDisplayAction} accessibilityLabel={displayA11y}>
              <Ellipsis color={colors.textPrimary} size={iconSize.action} strokeWidth={iconStroke.regular} />
            </HomeDisplayMenu>
          </View>
        )}
        </View>
        )}

        {searchOpen || !!searchQuery.trim() ? (
          <HomeSearchBar
            autoFocus={searchOpen && !searchQuery}
            filterA11y={searchFilterA11y}
            filterActions={searchFilterMenu.filterActions}
            filterActive={indexedSearch.activeFilterCount > 0}
            searching={indexedSearch.status === 'searching'}
            poolCapped={indexedSearch.poolCapped}
            onChangeQuery={indexedSearch.setQuery}
            onFilterAction={searchFilterMenu.onFilterAction}
            onOpenFilter={() => setSearchFilterOpen(true)}
            query={searchQuery}
          />
        ) : null}

        </View>
        </HomeChromeFrost>
        {showConnectionNotice ? (
        <ConnectionNoticeOverlay>
        <View
          style={[styles.connectionRow, (connectionError || activeConnectionIssue) && styles.connectionRowError]}
          testID="connection.banner"
        >
          <StatusDot tone={connectionTone} pulsing={!networkUnavailable && !activeConnectionIssue && status === 'connecting'} />
          <Text ellipsizeMode="tail" numberOfLines={1} style={styles.connectionText} testID="connection.title">
            {connectionCopy ? `${connectionTitle} · ${connectionCopy}` : connectionTitle}
          </Text>
          {homeRejoin.visible ? (
            <ConnectionRejoinButton busy={homeRejoin.busy} onPress={homeRejoin.run} />
          ) : showHomeSyncAction ? <Pressable
            accessibilityLabel={refreshing ? t('devices.list.a11y.syncing') : t('devices.list.a11y.sync')}
            accessibilityRole="button"
            accessibilityState={{ busy: refreshing || undefined, disabled: refreshing }}
            disabled={refreshing}
            // 视觉 28pt,hitSlop 把命中区补到 44pt(§5 触控目标)。
            hitSlop={(navigationChrome.target - CONNECTION_ICON_BUTTON_SIZE) / 2}
            onPress={refreshHome}
            style={({ pressed }) => [
              styles.connectionIconButton,
              pressed && styles.pressed,
              refreshing && styles.disabled,
            ]}
            testID="connection.syncButton"
          >
            <RefreshCw color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
          </Pressable> : showHomeRecoveryProgress ? (
            <ConnectionRecoveryProgress />
          ) : null}
        </View>
        </ConnectionNoticeOverlay>
        ) : null}
      </View>

      {residentList.enabled ? (
        <ResidentHomeList focused={screenFocused && active} top={chromeHeight}
          left={embedded ? 0 : edgePadding.paddingLeft} right={embedded ? 0 : edgePadding.paddingRight}>
          <ActiveHomeSession.Provider value={activeHomeSession}>
              <View pointerEvents="box-none" style={{ flex: 1, paddingLeft: embedded ? 0 : edgePadding.paddingLeft, paddingRight: embedded ? 0 : edgePadding.paddingRight }}>
                {homeListNode}
              </View>
              <View pointerEvents="box-none" style={[StyleSheet.absoluteFill, { top: -chromeHeight }]}>
                {homeListOverlays}
              </View>
          </ActiveHomeSession.Provider>
        </ResidentHomeList>
      ) : <>{homeListNode}{homeListOverlays}</>}

      <MountOnFirstOpen open={revokedTipDeviceName != null}>{() => <RevokedAccessTip
        deviceName={revokedTipDeviceName}
        retrying={revokedTipDeviceId !== null && retryingDeviceIds.has(revokedTipDeviceId)}
        onClose={() => setRevokedTipDeviceId(null)}
        onRetry={() => {
          if (revokedTipDeviceId) void retryRevokedDevice(revokedTipDeviceId);
        }}
      />}</MountOnFirstOpen>
      <MountOnFirstOpen open={deviceMenuOpen}>{() => <DeviceMenuModal
        collections={scopeCollections}
        disconnectedDeviceIds={disconnectedDeviceIds}
        filters={home.deviceFilters}
        onClose={() => setDeviceMenuOpen(false)}
        onClosed={handleDeviceMenuClosed}
        onManageDevices={() => {
          setDeviceMenuOpen(false);
          guardedPush('/devices/manage');
        }}
        onSelectCollection={(collection) => {
          setDeviceMenuOpen(false);
          openRemoteCollection(collection);
        }}
        onSelect={(item) => {
          if (item.deviceId && item.state === 'access_revoked') {
            // 撤销授权提示同样是兄弟 Modal,必须等菜单卸载后再挂(见 pendingMenuActionRef 注释)。
            const deviceId = item.deviceId;
            pendingMenuActionRef.current = () => setRevokedTipDeviceId(deviceId);
            setDeviceMenuOpen(false);
            return;
          }
          viewPrefsTouchedRef.current = true;
          restoredSelectionUnvalidatedRef.current = false;
          setSelectedDeviceId(item.deviceId);
          setRestoredDeviceName(null);
          setDeviceMenuOpen(false);
          void saveHomeViewPreferences({
            selectedDevice: item.deviceId ? { deviceId: item.deviceId, name: item.label } : null,
          });
        }}
        topOffset={chromeHeight}
        visible={deviceMenuOpen}
      />}</MountOnFirstOpen>
      <MountOnFirstOpen open={chromeMenuOpen}>{() => <HomeChromeDrawer
        accountAvatar={user && <View accessible accessibilityRole="image"
          accessibilityLabel={t('deviceLink.avatarConnection.label')} accessibilityValue={{ text: avatarValue }}>
          <HomeConnectionAvatar size="regular" imageUrl={avatarImage} name={avatarName}
            connection={avatarConnection} retryOnline={avatarRetryOnline} visible={chromeMenuOpen} />
        </View>}
        footer={chromeMenuOpen ? <DrawerUsage
          onOpen={() => {
            pendingMenuActionRef.current = null;
            setChromeMenuOpen(false);
            guardedPush('/usage');
          }}
        /> : null}
        loggingOut={loggingOut}
        onClose={() => {
          pendingMenuActionRef.current = null;
          setChromeMenuOpen(false);
        }}
        onClosed={handleChromeMenuClosed}
        onOpenSearch={() => {
          // 搜索框 autoFocus 要等菜单窗口完全卸载(onClosed)后再挂载:Android 的
          // Dialog 还在退场时底层 Activity 没有窗口焦点,首次聚焦和软键盘请求会丢。
          pendingMenuActionRef.current = () => setSearchOpen(true);
          setChromeMenuOpen(false);
        }}
        onOpenAccounts={() => {
          pendingMenuActionRef.current = () => setAccountSwitcherOpen(true);
          setChromeMenuOpen(false);
        }}
        onOpenAutomations={() => {
          pendingMenuActionRef.current = null;
          setChromeMenuOpen(false);
          guardedPush('/automations');
        }}
        onOpenPlugins={() => {
          pendingMenuActionRef.current = null;
          setChromeMenuOpen(false);
          guardedPush('/plugins');
        }}
        onOpenDevices={() => {
          pendingMenuActionRef.current = null;
          setChromeMenuOpen(false);
          guardedPush('/devices/manage');
        }}
        onOpenSettings={() => {
          // 页面转场与抽屉退场同步开始;搜索和账号浮层仍等待 onClosed。
          pendingMenuActionRef.current = null;
          setChromeMenuOpen(false);
          guardedPush('/settings');
        }}
        // 抽屉内部先确认(confirmLogout)再调 onLogout,这里不重复确认。
        hasRunningTasks={runningSessionIds.size > 0}
        onLogout={() => void logout()}
        open={chromeMenuOpen}
        user={user}
      />}</MountOnFirstOpen>
      <MountOnFirstOpen open={accountSwitcherOpen}>{() => <AccountSwitcherSheet
        hasRunningTasks={runningSessionIds.size > 0}
        onAddAccount={() => {
          pendingAccountSwitcherActionRef.current = () => {
            void auth.beginAddAccount();
            guardedPush('/add-account');
          };
          setAccountSwitcherOpen(false);
        }}
        onClose={() => setAccountSwitcherOpen(false)}
        onClosed={() => {
          const action = pendingAccountSwitcherActionRef.current;
          pendingAccountSwitcherActionRef.current = null;
          action?.();
        }}
        visible={accountSwitcherOpen}
      />}</MountOnFirstOpen>
      <MountOnFirstOpen open={searchFilterOpen}>{() => <ConversationSearchFilterSheet
        activeCount={indexedSearch.activeFilterCount}
        agentKind={indexedSearch.agentFilter}
        lastActivity={indexedSearch.lastActivityFilter}
        lockedProjects={false}
        onAgentKindChange={indexedSearch.setAgentFilter}
        onClose={() => setSearchFilterOpen(false)}
        onLastActivityChange={indexedSearch.setLastActivityFilter}
        onProjectsChange={indexedSearch.setProjectSelection}
        onReset={indexedSearch.resetFilters}
        onSortChange={indexedSearch.setSortBy}
        onStatusChange={indexedSearch.setStatusFilter}
        projectSelection={indexedSearch.projectSelection}
        projects={searchProjects}
        sortBy={indexedSearch.sortBy}
        status={indexedSearch.statusFilter}
        topOffset={chromeHeight}
        visible={searchFilterOpen}
      />}</MountOnFirstOpen>
      <MountOnFirstOpen open={pinnedOptionsOpen}>{() => <PinnedOptionsSheet
        visible={pinnedOptionsOpen}
        pinnedView={pinnedView}
        pinnedSort={pinnedSort}
        onChangeView={changePinnedView}
        onChangeSort={changePinnedSort}
        onClose={() => setPinnedOptionsOpen(false)}
      />}</MountOnFirstOpen>
      <MountOnFirstOpen open={projectOptionsTarget !== null}>{() => {
        const target = projectOptionsTarget;
        const muteAction = target?.muteAction;
        const sections: HomeSectionOptionsGroup[] = target ? [
          {
            id: 'actions',
            items: [
              {
                id: 'newTask',
                title: t('devices.list.projectActions.newTask'),
                sfSymbol: 'square.and.pencil',
                icon: SquarePen,
                testID: 'home.projectOptions.newTask',
                onPress: () => runAfterProjectOptionsClose(target.onNewTask),
              },
              {
                id: 'allTasks',
                title: t('devices.list.projectActions.allTasks'),
                sfSymbol: 'list.bullet',
                icon: List,
                testID: 'home.projectOptions.allTasks',
                onPress: () => runAfterProjectOptionsClose(target.onOpenProject),
              },
              {
                id: 'search',
                title: t('devices.list.projectActions.search'),
                sfSymbol: 'magnifyingglass',
                icon: Search,
                testID: 'home.projectOptions.search',
                onPress: () => runAfterProjectOptionsClose(target.onSearchProject),
              },
              ...(target.onSettings ? [{
                id: 'settings',
                title: t('settings.projectInfo.title'),
                sfSymbol: 'gearshape',
                icon: Settings,
                testID: 'home.projectOptions.settings',
                onPress: () => runAfterProjectOptionsClose(target.onSettings!),
              }] : []),
              ...(muteAction ? [{
                id: 'toggleMute',
                title: t(muteAction.muted ? 'settings.projectInfo.unmuteNotifications' : 'settings.projectInfo.muteNotifications'),
                sfSymbol: muteAction.muted ? 'bell' : 'bell.slash',
                icon: muteAction.muted ? Bell : BellOff,
                testID: 'home.projectOptions.toggleMute',
                onPress: () => runAfterProjectOptionsClose(() => {
                  void toggleProjectMuteFromOptions({ ...muteAction, nextMuted: !muteAction.muted });
                }),
              }] : []),
            ],
          },
          ...(target.onArchiveProject ? [{
            id: 'manage',
            items: [{
              id: 'archiveProject',
              title: t(
                target.archiveAction === 'unarchive'
                  ? 'devices.list.projectActions.unarchiveAll'
                  : 'devices.list.projectActions.archiveAll',
              ),
              sfSymbol: target.archiveAction === 'unarchive' ? 'tray.and.arrow.up' : 'archivebox',
              icon: target.archiveAction === 'unarchive' ? ArchiveRestore : Archive,
              testID: 'home.projectOptions.archiveAll',
              onPress: () => runAfterProjectOptionsClose(target.onArchiveProject!),
            }],
          }] : []),
        ] : [];
        return (
          <HomeSectionOptionsSheet
            visible={target !== null}
            title={target?.title ?? ''}
            sections={sections}
            testID="home.projectOptionsSheet"
            onClose={closeProjectOptions}
            onClosed={handleProjectOptionsClosed}
          />
        );
      }}</MountOnFirstOpen>
      <MountOnFirstOpen open={deviceOptionsTarget !== null}>{() => {
        const target = deviceOptionsTarget;
        const deviceFilter = target
          ? home.deviceFilters.find((item) => item.deviceId === target.deviceId) ?? null
          : null;
        const targetDeviceView = target
          ? visibleDevices.find((device) => device.deviceId === target.deviceId) ?? null
          : null;
        const targetOnline = Boolean(target && !disconnectedDeviceIds.has(target.deviceId));
        const targetConnection = target && targetOnline
          ? getDeviceConnections([target.deviceId]).get(target.deviceId)
          : undefined;
        const canCreateOnDevice = target
          ? newSessionDeviceOptions.some((device) => device.deviceId === target.deviceId)
          : false;
        const items: HomeSectionOptionItem[] = target ? [
          ...(canCreateOnDevice ? [{
            id: 'newTask',
            title: t('devices.list.projectActions.newTask'),
            sfSymbol: 'square.and.pencil',
            icon: SquarePen,
            testID: 'home.deviceOptions.newTask',
            onPress: () => runAfterDeviceOptionsClose(() => openNewSession(undefined, undefined, target.deviceId)),
          }] : []),
          ...(deviceFilter && canBrowseMobileHomeDevice(deviceFilter) ? [{
            id: 'showTasks',
            title: t('devices.list.menu.showDeviceTasks'),
            sfSymbol: 'list.bullet',
            icon: List,
            testID: 'home.deviceOptions.showTasks',
            onPress: () => runAfterDeviceOptionsClose(() => selectHomeScope(deviceFilter)),
          }] : []),
          {
            id: 'remoteDesktop',
            title: t('remoteDesktop.title'),
            sfSymbol: 'desktopcomputer',
            icon: Monitor,
            testID: 'home.deviceOptions.remoteDesktop',
            onPress: () => runAfterDeviceOptionsClose(() => guardedPush({
              pathname: '/devices/desktop/[deviceId]',
              params: { deviceId: target.deviceId, deviceName: target.title },
            })),
          },
          {
            id: 'deviceDetails',
            title: t('devices.management.details'),
            sfSymbol: 'info.circle',
            icon: Settings,
            testID: 'home.deviceOptions.details',
            onPress: () => runAfterDeviceOptionsClose(() => guardedPush({
              pathname: '/devices/manage/[deviceId]',
              params: { deviceId: target.deviceId },
            })),
          },
        ] : [];
        return (
          <HomeSectionOptionsSheet
            visible={target !== null}
            title={target?.title ?? ''}
            header={target ? (
              <DeviceSectionContextHeader
                deviceId={target.deviceId}
                deviceName={target.title}
                device={targetDeviceView}
                online={targetOnline}
                connection={targetConnection}
                compact={Platform.OS === 'ios'}
              />
            ) : undefined}
            sections={items.length > 0 ? [{ id: 'actions', items }] : []}
            testID="home.deviceOptionsSheet"
            onClose={closeDeviceSectionOptions}
            onClosed={handleDeviceOptionsClosed}
          />
        );
      }}</MountOnFirstOpen>
      <MountOnFirstOpen open={actionSheetSession !== null}>{() => <SessionOptionsPresenter
        allowAiRename={allowMenuAiRename}
        allowFork={allowMenuFork}
        inboxMode={sessionOptionsInboxMode(taskListMode === 'inbox', actionSheetContext)}
        session={actionSheetSession}
        onAction={handleSessionSheetAction}
        onClose={() => setActionSheetSession(null)}
        onClosed={handleSessionSheetClosed}
        pinnedAt={actionSheetSession?.pinnedAt}
        status={actionSheetSession?.status}
        visible={actionSheetSession !== null}
      />}</MountOnFirstOpen>
      <MountOnFirstOpen open={snoozeSessionTarget !== null}>{() => <TaskSnoozeSheet visible={snoozeSessionTarget !== null}
        onClose={closeSnooze} onClosed={handleSnoozeClosed} onConfirm={confirmSnooze} />}</MountOnFirstOpen>
      <MountOnFirstOpen open={renameSessionTarget !== null}>{() => <RenameSessionModal
        draft={renameSessionDraft}
        generating={aiRenameBusy}
        onGenerate={generateAiRename}
        onCancel={closeRenameSession}
        onChangeDraft={setRenameSessionDraft}
        onConfirm={confirmRenameSession}
        // 乐观提交:确认即关弹窗,不存在挂起中的保存态。
        saving={false}
        visible={renameSessionTarget !== null}
      />}</MountOnFirstOpen>
    </View>
  );
}

function HomeInitialLoadingState({ style }: { style?: StyleProp<ViewStyle> }) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  return (
    <View style={[styles.initialLoadingState, style]} testID="home.loading">
      <ActivityIndicator color={colors.textSecondary} size="small" />
      <Text style={styles.initialLoadingText}>{t('devices.list.loading')}</Text>
    </View>
  );
}

function DeviceMenuModal({
  collections,
  disconnectedDeviceIds,
  filters,
  onClose,
  onClosed,
  onManageDevices,
  onSelect,
  onSelectCollection,
  topOffset,
  visible,
}: {
  collections: readonly RemoteHomeCollection[];
  disconnectedDeviceIds: ReadonlySet<string>;
  filters: readonly MobileHomeDeviceFilterItem[];
  onClose(): void;
  /** 淡出动画完成、Modal 真正卸载后触发;父级用它把「打开第二个 Modal」延后到菜单卸载之后。 */
  onClosed?(): void;
  onManageDevices(): void;
  onSelect(item: MobileHomeDeviceFilterItem): void;
  onSelectCollection(item: RemoteHomeCollection): void;
  topOffset: number;
  visible: boolean;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const { height: screenHeight } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  // 范围菜单只列设备;设置入口已挪到左上角 / 右上角。
  const scopeScrollMaxHeight = Math.max(160, screenHeight - topOffset - insets.bottom - 24);
  // §14.4 轻浮层:fast 入场 / instant 退场纯透明度过渡(减弱动态效果直接显示),关闭淡出后再卸载 Modal。
  const menuFadeTiming = useHomeMenuFadeTiming();
  // mounted/progress/进场时机(onShow)/onClosed 延迟触发(等 Modal 真正卸载的 commit
  // 完成,避免 iOS present-during-dismiss 吞掉第二个弹窗)统一走 useModalFadeLifecycle。
  const { mounted, progress, onShowStartIn } = useModalFadeLifecycle(visible, {
    ...menuFadeTiming,
    onClosed,
  });
  const allFilter = filters.find((item) => item.deviceId === null) ?? null;
  // 离线电脑保留缓存入口；关远控和撤权不由缓存恢复访问权限。
  // 范围菜单统一使用设备详情页的图标，按全部、集合、设备排列。
  // 不画在线点 / 同步脉冲 / 失败圈,连接状态交给顶栏同步指示与连接条。
  const deviceFilters = filters.filter((item) => item.deviceId !== null && canBrowseMobileHomeDevice(item));
  return (
    <HomeMenuScrim
      backdropTestID="home.deviceMenu.backdrop"
      onClose={onClose}
      onShow={onShowStartIn}
      progress={progress}
      topOffset={topOffset}
      visible={mounted}
    >
        <HomeGlassMenuPanel style={styles.deviceMenuPanelCenter} testID="home.deviceMenu">
          <ScrollView
            style={[styles.deviceMenuScroll, { maxHeight: scopeScrollMaxHeight }]}
            showsVerticalScrollIndicator
          >
            {allFilter ? (
              <DeviceMenuItem
                label={t('devices.list.allConversations')}
                onPress={() => onSelect(allFilter)}
                selected={allFilter.selected}
                testID="home.deviceChip.all"
              />
            ) : null}
            {collections.map((collection) => (
              <DeviceMenuItem
                leadingIcon={collection.iconName === 'users'
                  ? <UsersRound color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
                  : undefined}
                key={`collection:${collection.id}`}
                label={collection.title}
                onPress={() => onSelectCollection(collection)}
                selected={false}
                testID={`home.remoteCollection.${collection.id}`}
              />
            ))}
            {deviceFilters.map((item) => {
              const offline = Boolean(item.deviceId && disconnectedDeviceIds.has(item.deviceId));
              return (
                <DeviceMenuItem
                  dimmed={!canBrowseMobileHomeDevice(item)}
                  key={item.id}
                  label={item.label}
                  leadingIcon={item.deviceId ? (
                    <LinkedMobileDeviceIcon
                      deviceId={item.deviceId}
                      size={iconSize.md}
                      color={offline ? colors.textTertiary : colors.textSecondary}
                    />
                  ) : undefined}
                  onPress={() => onSelect(item)}
                  selected={item.selected}
                  subtitle={offline ? t('devices.presentation.deviceList.status.offline') : undefined}
                  testID={item.deviceId ? `home.deviceChip.${sanitizeDeviceChipTestId(item.deviceId)}` : undefined}
                />
              );
            })}
            <View style={styles.deviceMenuDivider} />
            <DeviceMenuItem
              leadingIcon={<Settings color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />}
              label={t('devices.list.menu.manageDevices')}
              onPress={onManageDevices}
              selected={false}
              testID="home.deviceMenu.manageDevices"
            />
          </ScrollView>
        </HomeGlassMenuPanel>
    </HomeMenuScrim>
  );
}

function DeviceMenuItem({
  dimmed = false,
  label,
  leadingIcon,
  onPress,
  selected,
  subtitle,
  testID,
}: {
  dimmed?: boolean;
  label: string;
  leadingIcon?: ReactNode;
  onPress(): void;
  selected: boolean;
  subtitle?: string;
  testID?: string;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const rowDisabled = dimmed;
  return (
    <Pressable
      accessibilityLabel={subtitle ? `${label}, ${subtitle}` : label}
      accessibilityRole="button"
      accessibilityState={{ disabled: rowDisabled, selected: selected || undefined }}
      disabled={rowDisabled}
      onPress={() => {
        if (rowDisabled) return;
        onPress();
      }}
      style={({ pressed }) => [
        styles.deviceMenuItem,
        pressed && styles.pressed,
        dimmed && styles.disabled,
      ]}
      testID={testID}
    >
      <View style={styles.deviceMenuCheckSlot}>
        {selected ? (
          <Check color={colors.textPrimary} size={iconSize.md} strokeWidth={iconStroke.medium} />
        ) : leadingIcon}
      </View>
      <View style={styles.deviceMenuItemContent}>
        <Text numberOfLines={2} style={styles.deviceMenuItemText}>{label}</Text>
        {subtitle ? (
          <Text numberOfLines={1} style={styles.deviceMenuItemSubtitle}>{subtitle}</Text>
        ) : null}
      </View>
    </Pressable>
  );
}

function RevokedAccessTip({
  deviceName,
  onClose,
  onRetry,
  retrying,
}: {
  deviceName: string | null;
  onClose(): void;
  onRetry(): void;
  retrying: boolean;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  return (
    // 说明型提示:只有右上角 × 与「重试访问」;按 DESIGN.md 关闭规则点背景不关闭,
    // 只能用 × 或系统返回。重试在父级持有状态,关闭提示不会中断进行中的重试。
    <Modal animationType="fade" transparent visible={deviceName != null} onRequestClose={onClose}>
      <View style={styles.revokedTipBackdrop} testID="home.revokedTip.backdrop">
        <View style={styles.revokedTipCard}>
          <View style={styles.revokedTipHeader}>
            <View style={styles.revokedTipIcon}>
              <Lock color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.regular} />
            </View>
            <Pressable
              accessibilityLabel={t('devices.list.a11y.close')}
              accessibilityRole="button"
              hitSlop={8}
              onPress={onClose}
              style={({ pressed }) => [styles.revokedTipClose, pressed && styles.pressed]}
            >
              <X color={colors.textSecondary} size={iconSize.lg} strokeWidth={iconStroke.regular} />
            </Pressable>
          </View>
          <Text style={styles.revokedTipTitle}>{t('devices.list.revoked.title')}</Text>
          <Text style={styles.revokedTipBody}>
            {t('devices.list.revoked.body', { deviceName: deviceName ?? t('devices.list.thisComputer') })}
          </Text>
          <MainWindowActionButton
            action={{
              busy: retrying,
              label: t('devices.list.revoked.retry'),
              onPress: onRetry,
              testID: 'home.revokedTip.retry',
              tone: 'primary',
            }}
            style={styles.revokedTipRetry}
          />
        </View>
      </View>
    </Modal>
  );
}

function sanitizeDeviceChipTestId(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]/g, '_');
}

function projectDragInsertY(drag: {
  hoverIndex: number;
  key: string;
  layouts: ProjectHeaderLayout[];
}): number | null {
  const sourceIndex = drag.layouts.findIndex((item) => item.key === drag.key);
  if (sourceIndex < 0 || drag.hoverIndex === sourceIndex) return null;
  const target = drag.layouts[drag.hoverIndex];
  if (!target) return null;
  return drag.hoverIndex > sourceIndex ? target.y + target.height : target.y;
}

function PinnedDragOverlay({
  height,
  insertY,
  title,
  width,
  x,
  y,
}: {
  height: number;
  insertY: number | null;
  title: string;
  width: number;
  x: number;
  y: SharedValue<number>;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const ghostStyle = useAnimatedStyle(() => ({
    height,
    left: x,
    top: y.value,
    width,
  }));
  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill} testID="home.pinnedDragOverlay">
      {insertY === null ? null : <View style={[styles.projectDragInsertLine, { top: insertY }]} />}
      <Reanimated.View style={[styles.projectDragGhost, ghostStyle]}>
        <Pin color={colors.textSecondary} size={iconSize.action} strokeWidth={iconStroke.thin} />
        <Text numberOfLines={1} style={styles.projectTitle}>{title}</Text>
      </Reanimated.View>
    </View>
  );
}

function ProjectDragOverlay({
  count,
  height,
  insertY,
  title,
  width,
  x,
  y,
}: {
  count: number;
  height: number;
  insertY: number | null;
  title: string;
  width: number;
  x: number;
  y: SharedValue<number>;
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const ghostStyle = useAnimatedStyle(() => ({
    height,
    left: x,
    top: y.value,
    width,
  }));
  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill} testID="home.projectDragOverlay">
      {insertY === null ? null : <View style={[styles.projectDragInsertLine, { top: insertY }]} />}
      <Reanimated.View style={[styles.projectDragGhost, ghostStyle]}>
        <Folder color={colors.textSecondary} size={iconSize.xl} strokeWidth={iconStroke.thin} />
        <Text numberOfLines={1} style={styles.projectTitle}>{title}</Text>
        <Text numberOfLines={1} style={styles.projectCount}>{count}</Text>
      </Reanimated.View>
    </View>
  );
}

function HomeProjectWindowAnchorTracker({
  childOffsets,
  deferOffscreen = false,
  onAnchorChange,
  projectHeaderHeight,
  projectLayoutRevision,
  projectRef,
  scrollY,
  viewportHeight,
}: {
  childOffsets: readonly number[];
  deferOffscreen?: boolean;
  onAnchorChange(anchor: number): void;
  projectHeaderHeight: SharedValue<number>;
  projectLayoutRevision: SharedValue<number>;
  projectRef: AnimatedRef<ViewInstance>;
  scrollY: SharedValue<number>;
  viewportHeight: number;
}) {
  useAnimatedReaction(
    () => {
      // Both layout and scrolling invalidate the measurement. Read pageY on
      // the UI thread, in screen coordinates; never combine an asynchronous
      // measureInWindow result with a newer scroll offset.
      const revision = projectLayoutRevision.value;
      const offset = scrollY.value;
      if (revision === 0 || !Number.isFinite(offset)) return null;
      const layout = measure(projectRef);
      if (!layout || !Number.isFinite(layout.pageY)) return null;
      return resolveHomeProjectChildAnchor({
        childOffsets,
        preloadDistance: deferOffscreen ? viewportHeight : 0,
        projectHeaderHeight: projectHeaderHeight.value,
        projectTop: layout.pageY,
        shift: PROJECT_CHILD_WINDOW_SHIFT,
        viewportHeight,
        viewportTop: 0,
      });
    },
    (next, previous) => {
      // Project blocks retain their window until the outer list recycles them.
      // Nested groups instead release rows beyond the preload band, avoiding
      // one full native window per expanded group. Failed measurement retains
      // either window; it is not proof that the group has left the screen.
      if (next === null || (next < 0 && !deferOffscreen) || next === previous) return;
      runOnJS(onAnchorChange)(next);
    },
    [childOffsets, deferOffscreen, onAnchorChange, projectHeaderHeight, projectLayoutRevision, projectRef, scrollY, viewportHeight],
  );
  return null;
}

function ProjectRow({
  collapsed,
  dragging = false,
  expandedAutomationGroups,
  headerRefs,
  hideRemoteIcon = false,
  optionOpenersRef,
  kind = 'project',
  machineIdentity,
  remoteDisconnected = false,
  onDragEnd,
  onDragMove,
  onDragStart,
  onOpenAutomationGroup,
  onOpenProject,
  onNewTask,
  onSearchProject,
  onArchiveProject,
  projectArchiveMode = 'archive',
  onShowOptions,
  onOpenSession,
  onToggle,
  onToggleAutomationGroup,
  project,
  homeScrollY,
  viewportHeight,
  showAll = false,
  suppressTopBorder = false,
  swipe,
}: {
  collapsed: boolean;
  dragging?: boolean;
  expandedAutomationGroups: readonly string[];
  headerRefs?: MutableRefObject<Map<string, ViewInstance>>;
  hideRemoteIcon?: boolean;
  optionOpenersRef?: MutableRefObject<Map<string, () => void>>;
  kind?: 'project' | 'dialogue' | 'cindy-make' | 'automation' | 'im';
  machineIdentity?: HomeProjectMachineIdentity;
  remoteDisconnected?: boolean;
  onDragEnd?: () => void;
  onDragMove?: (absoluteY: number) => void;
  onDragStart?: (input: { absoluteY: number; count: number; key: string; title: string }) => void;
  onOpenAutomationGroup(group: RemoteAutomationSessionGroup, options?: { allProjects?: boolean }): void;
  onOpenProject(): void;
  onNewTask(): void;
  onSearchProject(): void;
  onArchiveProject?: () => void;
  projectArchiveMode?: 'archive' | 'unarchive';
  onShowOptions?: (target: {
    title: string;
    onNewTask(): void;
    onOpenProject(): void;
    onSearchProject(): void;
    onSettings?: () => void;
    muteAction?: {
      muted: boolean;
      deviceId: string;
      hostKey: string;
    };
    archiveAction?: 'archive' | 'unarchive';
    onArchiveProject?: () => void;
  }) => void;
  onOpenSession(item: RemoteSessionListItem): void;
  onToggle(): void;
  onToggleAutomationGroup(key: string): void;
  project: MobileHomeProjectGroup;
  homeScrollY?: SharedValue<number>;
  viewportHeight: number;
  /** 对话组「查看全部」在原地展开,不跳设备详情。 */
  showAll?: boolean;
  /** 前一行也是块(项目组 / 自动化组)时不画顶线:前块底线已是这根分割线。 */
  suppressTopBorder?: boolean;
  /** 项目标题与子任务共用同一滑动互斥注册表。 */
  swipe?: SessionSwipeControls;
}) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const hostKeys = new Set(project.sessions.map(item => item.session.remoteHostId
    ? `remote:${encodeURIComponent(item.session.remoteHostId)}:${project.workingDir}` : `local:${project.workingDir}`));
  const hostKey = hostKeys.size === 1 ? Array.from(hostKeys)[0]! : null;
  const projectAliases = useRemoteProjectAliases();
  const projectSnapshot = project.deviceId ? projectAliases.get(project.deviceId) : undefined;
  const projectMuted = kind === 'project' && resolveProjectNotificationsMuted(projectSnapshot, hostKey);
  const canToggleProjectMute =
    kind === 'project' &&
    !!hostKey &&
    !!project.deviceId &&
    !!projectSnapshot?.ownerStamp &&
    (projectSnapshot.settingsVersion ?? 0) >= HOST_PROJECT_SETTINGS_VERSION_NOTIFICATIONS_MUTED;
  const styles = useHomeStyles();
  const { colors } = useTheme();
  const { t } = useTranslation();
  // 折叠豁免要命令式读会话运行态,而派生链稳定化后本组件不再逐 emit 重渲染(cell 经
  // PureComponent bail)——以低频首页状态版本兜底感知运行态变化,与 AutomationGroup-
  // Children 同款(否则折叠线以下转入 running 的会话不会被豁免展开,review P1)。
  const homeStatusVersion = useRemoteHomeStatusVersion();
  const openRowAutomationGroup = useCallback(
    (group: RemoteAutomationSessionGroup) => onOpenAutomationGroup(group, kind === 'automation' ? { allProjects: true } : undefined),
    [kind, onOpenAutomationGroup],
  );
  // 与桌面侧栏项目组同一套折叠策略:前 N 条之外豁免最近 24h 活动 / 需关注 / 运行中的条目
  // (豁免语义见共享层 getRemoteSessionPreviewCollapse 注释)。
  // 自动化折叠后 sessions 是"行"(组行代表多条会话):按钮显隐看隐藏行数(hiddenCount),
  // 文案仍用 sessionCount(总会话数),两者语义不同不能混用。
  const { visibleItems: visibleSessions, hiddenCount: hiddenRowCount } = getRemoteSessionPreviewCollapse(
    project.sessions,
    {
      limit: showAll ? project.sessions.length : PROJECT_PREVIEW_LIMIT,
      isSessionRunning: (sessionId) => remoteSessionStore.isSessionRunning(sessionId),
    },
  );
  // 与桌面侧栏收起项目同一规则:仅收起时汇总组内全部任务——任一在跑则组头图标橙色呼吸,
  // 右槽只放一颗点(出错红 > 等你回复蓝 > 完成未读绿);展开后由子行各自显示,组头不重复。
  // 运行态命令式读取,依赖 homeStatusVersion 兜底感知变化(理由同上方折叠豁免)。
  const collapsedStatus = useMemo(() => {
    const raw = collapsed
      ? resolveMobileCollapsedGroupStatus(project.sessions, (sessionId) => remoteSessionStore.isSessionRunning(sessionId))
      : null;
    return raw && projectMuted && raw.dot === 'done' ? { ...raw, dot: null } : raw;
  }, [collapsed, homeStatusVersion, project.sessions, projectMuted]);
  const groupIconColor = collapsedStatus?.running ? colors.statusAccent : colors.textSecondary;
  // 组头按钮是单个无障碍元素(子节点标签不会被读出),汇总状态挂在按钮自身的 value 上。
  const collapsedStatusA11y = [
    collapsedStatus?.running ? t('devices.list.a11y.running') : null,
    collapsedStatus?.dot === 'error'
      ? t('devices.list.a11y.taskError')
      : collapsedStatus?.dot === 'awaiting'
        ? t('devices.list.a11y.awaitingYou')
        : collapsedStatus?.dot === 'done'
          ? t('devices.list.a11y.doneUnread')
          : null,
  ].filter(Boolean).join(', ');
  const projectHeaderHeight = useSharedValue(HOME_PROJECT_HEADER_HEIGHT);
  const { viewMode, taskInfoFields } = useHomeRowDisplay();
  const textMode = viewMode === 'text';
  const showAutomation = taskInfoFields.includes('automation');
  const projectRef = useAnimatedRef<ViewInstance>();
  const prepareDisclosure = useDisclosurePrepare();
  const [windowAnchor, setWindowAnchor] = useState(0);
  const projectLayoutRevision = useSharedValue(0);
  const estimatedChildHeights = useMemo(() => {
    const expandedKeys = new Set(expandedAutomationGroups);
    return visibleSessions.map((item) => estimateHomeProjectChildHeight(item, expandedKeys, textMode, showAutomation));
  }, [expandedAutomationGroups, homeStatusVersion, showAutomation, textMode, visibleSessions]);
  const estimatedChildOffsets = useMemo(
    () => buildHomeProjectChildOffsets(estimatedChildHeights),
    [estimatedChildHeights],
  );
  // Render a bounded child window immediately, including before native layout
  // is ready. A full-height placeholder here becomes visible when scrolling
  // into a project before its measurement reaches JS. The outer SectionList
  // still bounds mounted groups, and ordinary five-row previews are unchanged.
  const windowingEnabled = shouldWindowHomeProjectChildren({
    collapsed,
    itemCount: visibleSessions.length,
    scrollTrackingAvailable: !!homeScrollY,
    threshold: PROJECT_CHILD_WINDOW_THRESHOLD,
  });
  const scrollY = homeScrollY;
  const childWindow = windowingEnabled
    ? resolveHomeProjectChildWindow({
        anchor: windowAnchor,
        childOffsets: estimatedChildOffsets,
        overscan: PROJECT_CHILD_WINDOW_OVERSCAN,
        windowSize: PROJECT_CHILD_WINDOW_SIZE,
      })
    : {
        end: visibleSessions.length,
        leadingSpacerHeight: 0,
        start: 0,
        trailingSpacerHeight: 0,
      };
  const windowStart = childWindow.start;
  const windowEnd = childWindow.end;
  const renderedSessions = windowingEnabled ? visibleSessions.slice(windowStart, windowEnd) : visibleSessions;
  const leadingSpacerHeight = childWindow.leadingSpacerHeight;
  const trailingSpacerHeight = childWindow.trailingSpacerHeight;
  const groupTestID = kind === 'dialogue' ? 'home.dialogueGroup'
    : kind === 'automation' ? 'home.automationGroup'
    : kind === 'im' ? 'home.imGroup' : 'home.projectGroup';
  const rowTestID = kind === 'dialogue' ? 'home.dialogueRow'
    : kind === 'automation' ? 'home.automationRow'
    : kind === 'im' ? 'home.imRow' : 'home.projectRow';
  const childTestID = kind === 'dialogue' ? 'home.chatRow'
    : kind === 'automation' ? 'home.automationSessionRow'
    : kind === 'im' ? 'home.imSessionRow' : 'home.projectSessionRow';
  const displayTitle = machineIdentity && !machineIdentity.hideLabel
    ? `${project.title} (${machineIdentity.displayLabel})`
    : project.title;
  const reorderable = kind === 'project' && !!onDragStart && !!onDragMove && !!onDragEnd;
  const actionable = kind === 'project' && !!project.deviceId && !!project.workingDir && !!swipe;
  const openOptions = useCallback(() => {
    if (!actionable || !onShowOptions) return;
    onShowOptions({
      title: project.title,
      onNewTask,
      onOpenProject,
      onSearchProject,
      onSettings: hostKey && project.deviceId ? () => setSettingsOpen(true) : undefined,
      ...(canToggleProjectMute && hostKey && project.deviceId
        ? { muteAction: { muted: projectMuted, deviceId: project.deviceId, hostKey } }
        : {}),
      archiveAction: projectArchiveMode,
      onArchiveProject:
        hostKey && !hostKey.startsWith('remote:') && project.deviceId && onArchiveProject
          ? onArchiveProject
          : undefined,
    });
  }, [
    actionable,
    canToggleProjectMute,
    hostKey,
    onArchiveProject,
    onNewTask,
    onOpenProject,
    onSearchProject,
    onShowOptions,
    project.deviceId,
    project.title,
    projectArchiveMode,
    projectMuted,
  ]);
  useEffect(() => {
    if (!optionOpenersRef || kind !== 'project' || !actionable || !onShowOptions) return;
    const map = optionOpenersRef.current;
    map.set(project.key, openOptions);
    return () => {
      if (map.get(project.key) === openOptions) map.delete(project.key);
    };
  }, [actionable, kind, onShowOptions, openOptions, optionOpenersRef, project.key]);
  const dragGesture = useMemo(() => {
    if (!onDragStart || !onDragMove || !onDragEnd || kind !== 'project') return null;
    const start = onDragStart;
    const move = onDragMove;
    const finish = onDragEnd;
    // Worklets serialize captured objects recursively. Capture the two scalar
    // fields here so registering a drag never copies all project task data.
    const { key: projectKey, sessionCount } = project;
    // Hold 550ms lifts the project for dragging; continuing to hold still without moving opens options.
    const pan = Gesture.Pan()
      .onStart((event) => {
        runOnJS(start)({
          absoluteY: event.absoluteY,
          count: sessionCount,
          key: projectKey,
          title: displayTitle,
        });
      })
      .onUpdate((event) => {
        runOnJS(move)(event.absoluteY);
      })
      .onFinalize(() => {
        runOnJS(finish)();
      });
    return configureReorderDragPan(pan);
  }, [displayTitle, kind, onDragEnd, onDragMove, onDragStart, project.key, project.sessionCount]);
  const hasProjectTrailingDecor = projectMuted || isHomeProjectMachineLabelVisible(machineIdentity);
  const header = (
    <HomeReadingRow
      accessibilityHint={reorderable ? t('devices.list.menu.projectOrderManualTip') : undefined}
      accessibilityLabel={kind === 'dialogue'
        ? t('devices.list.a11y.dialogue')
        : kind === 'automation'
          ? t('devices.list.a11y.automation')
          : kind === 'im'
            ? t('devices.list.a11y.im')
            : t('devices.list.a11y.project', { title: displayTitle })}
      accessibilityRole="button"
      accessibilityActions={actionable ? [
        { name: 'newTask', label: t('devices.list.projectActions.newTask') },
        { name: 'allTasks', label: t('devices.list.projectActions.allTasks') },
        { name: 'search', label: t('devices.list.projectActions.search') },
        ...(hostKey ? [{name:'settings', label:t('settings.projectInfo.title')}] : []),
      ] : undefined}
      onAccessibilityAction={actionable ? (event) => {
        swipe?.registry.closeOpenRow();
        switch (event.nativeEvent.actionName) {
          case 'newTask': onNewTask(); break;
          case 'allTasks': onOpenProject(); break;
          case 'search': onSearchProject(); break;
          case 'settings': if (hostKey) setSettingsOpen(true); break;
        }
      } : undefined}
      accessibilityState={{ expanded: !collapsed }}
      accessibilityValue={collapsedStatusA11y ? { text: collapsedStatusA11y } : undefined}
      delayLongPress={SESSION_ROW_LONG_PRESS_MS}
      onLongPress={actionable && !reorderable && !dragging && onShowOptions ? openOptions : undefined}
      onLayout={(event) => {
        const height = event.nativeEvent.layout.height;
        if (Number.isFinite(height) && height > 0) projectHeaderHeight.value = height;
      }}
      onPress={dragging ? undefined : onToggle}
      onPressIn={dragging ? undefined : () => prepareDisclosure()}
      ref={(node) => {
        if (!headerRefs || kind !== 'project') return;
        if (node) headerRefs.current.set(project.key, node);
        else headerRefs.current.delete(project.key);
      }}
      rowStyle={styles.projectRow}
      style={({ pressed }) => [
        pressed && !dragging && styles.pressed,
        dragging && styles.projectRowDragging,
      ]}
      testID={rowTestID}
    >
      <DisclosureChevron open={!collapsed} color={colors.textSecondary} size={iconSize.xl} />
      <SessionStatusPulse running={!!collapsedStatus?.running}>
        {kind === 'dialogue' ? (
          <MessagesSquare color={groupIconColor} size={iconSize.xl} strokeWidth={iconStroke.thin} />
        ) : kind === 'cindy-make' ? (
          <Hammer color={groupIconColor} size={iconSize.xl} strokeWidth={iconStroke.thin} />
        ) : kind === 'automation' ? (
          <Timer color={groupIconColor} size={iconSize.xl} strokeWidth={iconStroke.thin} />
        ) : kind === 'im' ? (
          <MessageCircle color={groupIconColor} size={iconSize.xl} strokeWidth={iconStroke.thin} />
        ) : collapsed ? (
          <Folder color={groupIconColor} size={iconSize.xl} strokeWidth={iconStroke.thin} />
        ) : (
          <FolderOpen color={colors.textSecondary} size={iconSize.xl} strokeWidth={iconStroke.thin} />
        )}
      </SessionStatusPulse>
      <View style={styles.projectLabel}>
        <Text
          style={[styles.projectTitle, hasProjectTrailingDecor && styles.projectFolderTitle]}
          numberOfLines={1}
        >
          {project.title}
        </Text>
        {projectMuted ? (
          <BellOff
            color={colors.textTertiary}
            size={iconSize.sm}
            strokeWidth={iconStroke.regular}
          />
        ) : null}
        {machineIdentity ? <HomeProjectMachineLabel identity={machineIdentity} /> : null}
      </View>
      <Text style={styles.projectCount} numberOfLines={1}>{project.sessionCount}</Text>
      {/* 与任务行右槽同一 18×18 槽、同一右边缘,点色与任务行同表。 */}
      <StatusSwap statusKey={collapsedStatus?.dot ?? null} style={styles.sessionRightStatusCell}>
        {collapsedStatus?.dot ? (
          <View
            style={[styles.sessionRightDot, {
              backgroundColor: collapsedStatus.dot === 'error'
                ? colors.statusError
                : collapsedStatus.dot === 'awaiting'
                  ? colors.statusAwaiting
                  : colors.statusDone,
            }]}
            testID={`home.projectCollapsedStatus.${collapsedStatus.dot}.${project.key}`}
          />
        ) : null}
      </StatusSwap>
    </HomeReadingRow>
  );
  return (
    <DisclosureGroupView
      collapsable={false}
      onLayout={() => {
        if (!windowingEnabled) return;
        projectLayoutRevision.value += 1;
      }}
      ref={projectRef}
      style={[styles.projectGroup, suppressTopBorder && styles.projectGroupNoTop]}
      testID={groupTestID}
    >
      {settingsOpen && hostKey && project.deviceId && <ProjectSettingsSheet deviceId={project.deviceId} projectKey={hostKey}
        title={project.title} deviceName={project.deviceName} directory={project.workingDir} archiveAction={projectArchiveMode} visible={settingsOpen} onClose={() => setSettingsOpen(false)} />}
      {windowingEnabled && scrollY ? (
        <HomeProjectWindowAnchorTracker
          childOffsets={estimatedChildOffsets}
          onAnchorChange={setWindowAnchor}
          projectHeaderHeight={projectHeaderHeight}
          projectLayoutRevision={projectLayoutRevision}
          projectRef={projectRef}
          scrollY={scrollY}
          viewportHeight={viewportHeight}
        />
      ) : null}
      {actionable && swipe ? (
        <SwipeableProjectHeader projectKey={project.key} registry={swipe.registry}
          onNewTask={onNewTask} onOpenTasks={onOpenProject} onSearch={onSearchProject}
          onSettings={hostKey && project.deviceId ? () => setSettingsOpen(true) : undefined}>
          {dragGesture ? <GestureDetector gesture={dragGesture}>{header}</GestureDetector> : header}
        </SwipeableProjectHeader>
      ) : dragGesture ? <GestureDetector gesture={dragGesture}>{header}</GestureDetector> : header}

      {collapsed ? null : (
        <DisclosureItem exit style={styles.projectChildren} testID="home.projectChildren">
          {leadingSpacerHeight > 0 ? <View pointerEvents="none" style={{ height: leadingSpacerHeight }} /> : null}
          {renderedSessions.map((item, renderedIndex) => {
            const index = windowStart + renderedIndex;
            const itemKey = item.automationGroup?.key ?? item.session.id;
            const swipeable = !!swipe
              && !item.automationGroup
              && conversationSearchAllowsLocalWrites(item);
            // Window shifts used to key rows by session id, so crossing one
            // four-row boundary destroyed and recreated four complete native
            // swipe trees in the same frame. Keep a stable pool of render
            // slots while windowing; the row receives new data without paying
            // the native mount/unmount cost. Preserve identity keys outside the
            // windowed path, and remount a slot when its outer shell changes.
            const reactKey = windowingEnabled
              ? `${project.key}:window:${renderedIndex}:${swipeable ? 'swipe' : 'plain'}`
              : itemKey;
            const row = (
              <HomeSessionRow
                expandedAutomationGroups={expandedAutomationGroups}
                // 项目块内最后一个元素不画自己的缩进线:项目块底部的全宽线就是分割线。
                hideDivider={hiddenRowCount === 0 && index === visibleSessions.length - 1}
                hideRemoteIcon={hideRemoteIcon}
                item={item}
                onOpenAutomationGroup={openRowAutomationGroup}
                onOpenSession={onOpenSession}
                onToggleAutomationGroup={onToggleAutomationGroup}
                remoteDisconnected={remoteDisconnected}
                swipe={swipe}
                testID={childTestID}
              />
            );
            // 与顶层同一条规则:普通会话子行挂滑动,自动化组行不挂(组行语义含混,
            // 其展开子行由 AutomationGroupChildren 内的透传包裹)。
            // 行外包一层 DisclosureItem:块内的自动化组展开 / 收起、行被归档或置顶移走时,
            // 下面的行平滑让位,被移走的行最后淡掉。
            if (!swipeable) {
              return <DisclosureItem key={reactKey} exit nested>{row}</DisclosureItem>;
            }
            return (
              <DisclosureItem key={reactKey} exit nested>
                <SwipeableSessionRow
                  onArchive={swipe.onArchive}
                  onShowOptions={swipe.onShowOptions}
                  onTogglePin={swipe.onTogglePin}
                  onMarkRead={swipe.onMarkRead}
                  registry={swipe.registry}
                  session={item.session as RemoteSession}
                  testID={`${childTestID}.swipe`}
                >
                  {row}
                </SwipeableSessionRow>
              </DisclosureItem>
            );
          })}
          {trailingSpacerHeight > 0 ? <View pointerEvents="none" style={{ height: trailingSpacerHeight }} /> : null}
          {hiddenRowCount > 0 ? (
            <DisclosureItem nested>
            <HomeReadingRow
              accessibilityLabel={t('devices.list.viewAllConversations', { count: project.sessionCount })}
              accessibilityRole="button"
              disabled={kind !== 'dialogue' && !project.deviceId}
              onPress={onOpenProject}
              rowStyle={styles.viewAllRow}
              style={({ pressed }) => [
                pressed && styles.pressed,
                kind !== 'dialogue' && !project.deviceId && styles.disabled,
              ]}
              testID={kind === 'dialogue' ? 'home.dialogueViewAll' : 'home.projectViewAll'}
            >
              <Text style={styles.projectViewAllText} numberOfLines={1}>
                {t('devices.list.viewAllConversations', { count: project.sessionCount })}
              </Text>
              <ChevronRight color={colors.textTertiary} size={iconSize.action} strokeWidth={iconStroke.regular} />
            </HomeReadingRow>
            </DisclosureItem>
          ) : null}
        </DisclosureItem>
      )}
    </DisclosureGroupView>
  );
}

/**
 * 首页 renderItem 输出的 per-item memo 单元(2026-07-18 风暴修复第二刀)。
 * 内核行(HomeSessionRow)memo 后,每次 sections 真实变化(流式期间预览更新等)仍会
 * 整列表重渲染全部 cell 的 Swipeable / 手势包装树(trace:47 次壳层重渲染 × ~105 cell,
 * 每次 ~500ms)。把整个 renderItem 输出按 item 级 memo,包装树只在自己 item 的数据
 * 变化时更新。数据仍按内容比较，操作回调和宿主状态按引用比较：常驻列表
 * 从首页移到任务侧栏时，必须把点击、滑动和项目操作交给当前宿主。
 * 更新 props 不会重建列表或行实例。
 */
const HomeListRow = memo(HomeListRowInner, homeListRowPropsEqual);

function homeListRowPropsEqual(
  previous: Readonly<Record<string, unknown>>,
  next: Readonly<Record<string, unknown>>,
): boolean {
  const previousItem = previous.item as HomeRow;
  const nextItem = next.item as HomeRow;
  if (!homeRowsShareRenderData(previousItem, nextItem)) {
    return homeRowPropsEqual(previous, next);
  }
  // Preserve action identity checks for every other prop. Point
  // the previous row at the already-proven-equivalent next item so the
  // generic comparator takes its Object.is path instead of JSON.stringify.
  return homeRowPropsEqual({ ...previous, item: nextItem }, next);
}

function HomeListRowInner({
  expandedAutomationGroups,
  hideRemoteIcon = false,
  isLastPinnedRow,
  item,
  inboxMode,
  inboxActions,
  workingSection = false,
  machineIdentity,
  nextIsBlock,
  remoteDisconnected = false,
  onArchive,
  onOpenAutomationGroup,
  onOpenProjectSessions,
  onNewProjectTask,
  projectArchiveMode,
  onArchiveProject,
  onShowProjectOptions,
  onOpenSession,
  onProjectDragEnd,
  onProjectDragMove,
  onProjectDragStart,
  onPinnedDragEnd,
  onPinnedDragMove,
  onPinnedDragStart,
  canMovePinnedUp,
  canMovePinnedDown,
  onMovePinned,
  onShowAllDialogue,
  onShowOptions,
  onToggleAutomationGroup,
  onToggleProject,
  onTogglePin,
  prevIsBlock,
  projectCollapsed,
  pinnedDragging,
  pinnedRowRefs,
  projectDragging,
  projectHeaderRefs,
  projectOptionOpenersRef,
  homeScrollY,
  viewportHeight,
  registry,
  showAllDialogue,
  swipe,
}: {
  inboxMode: boolean;
  inboxActions: boolean;
  workingSection?: boolean;
  expandedAutomationGroups: readonly string[];
  hideRemoteIcon?: boolean;
  /** 置顶段的末行与下一段共用分隔线。 */
  isLastPinnedRow: boolean;
  item: HomeRow;
  machineIdentity?: HomeProjectMachineIdentity;
  nextIsBlock: boolean;
  remoteDisconnected?: boolean;
  onArchive(session: RemoteSession): void;
  onOpenAutomationGroup(group: RemoteAutomationSessionGroup, options?: { allProjects?: boolean }): void;
  onOpenProjectSessions(project: MobileHomeProjectGroup, search?: boolean): void;
  onNewProjectTask(project: MobileHomeProjectGroup): void;
  projectArchiveMode: 'archive' | 'unarchive';
  onArchiveProject(project: MobileHomeProjectGroup): void;
  onShowProjectOptions(target: {
    title: string;
    onNewTask(): void;
    onOpenProject(): void;
    onSearchProject(): void;
    onSettings?: () => void;
    archiveAction?: 'archive' | 'unarchive';
    onArchiveProject?: () => void;
  }): void;
  onOpenSession(item: RemoteSessionListItem): void;
  onProjectDragEnd?: () => void;
  onProjectDragMove?: (absoluteY: number) => void;
  onProjectDragStart?: (input: { absoluteY: number; count: number; key: string; title: string }) => void;
  onPinnedDragEnd?: () => void;
  onPinnedDragMove?: (absoluteY: number) => void;
  onPinnedDragStart?: (input: { absoluteY: number; key: string; title: string; onHoldOptions?: () => void }) => void;
  canMovePinnedUp?: boolean;
  canMovePinnedDown?: boolean;
  onMovePinned?: (id: string, direction: -1 | 1) => void;
  onShowAllDialogue(): void;
  onShowOptions(session: RemoteSession, context?: SessionOptionsContext): void;
  onToggleAutomationGroup(key: string): void;
  onToggleProject(key: string): void;
  onTogglePin(session: RemoteSession): void;
  prevIsBlock: boolean;
  projectCollapsed: boolean;
  pinnedDragging: boolean;
  pinnedRowRefs: MutableRefObject<Map<string, ViewInstance>>;
  projectDragging: boolean;
  projectHeaderRefs: MutableRefObject<Map<string, ViewInstance>>;
  projectOptionOpenersRef: MutableRefObject<Map<string, () => void>>;
  homeScrollY?: SharedValue<number>;
  viewportHeight: number;
  registry: ReturnType<typeof createSwipeRowRegistry>;
  showAllDialogue: boolean;
  swipe: SessionSwipeControls;
}) {
  const { pinnedView } = useHomeRowDisplay();
  const { t } = useTranslation();
  const pinnedSessionItem = !isFolderHomeRow(item) && item.source === 'pinned' && !item.item.automationGroup
    ? item.item
    : null;
  const pinnedSessionId = pinnedSessionItem?.session.id ?? null;
  const handlePinnedDragStart = useCallback((absoluteY: number) => {
    if (!pinnedSessionItem || !onPinnedDragStart) return;
    onPinnedDragStart({
      absoluteY,
      key: pinnedSessionItem.session.id,
      title: pinnedSessionItem.title,
      onHoldOptions: () => {
        swipe.registry.closeOpenRow();
        swipe.onShowOptions(latestMobileSessionRow(pinnedSessionItem).session as RemoteSession, { pinnedSection: true });
      },
    });
  }, [onPinnedDragStart, pinnedSessionItem, swipe]);
  const pinnedDragGesture = useMemo(() => {
    if (!pinnedSessionId || !onPinnedDragStart || !onPinnedDragMove || !onPinnedDragEnd) return null;
    const move = onPinnedDragMove;
    const finish = onPinnedDragEnd;
    // Match project drag-to-reorder: hold lifts for dragging; holding still opens task options.
    const pan = Gesture.Pan()
      .onStart((event) => {
        runOnJS(handlePinnedDragStart)(event.absoluteY);
      })
      .onUpdate((event) => {
        runOnJS(move)(event.absoluteY);
      })
      .onFinalize(() => {
        runOnJS(finish)();
      });
    return configureReorderDragPan(pan);
  }, [handlePinnedDragStart, onPinnedDragEnd, onPinnedDragMove, onPinnedDragStart, pinnedSessionId]);
  const attachPinnedRowRef = useCallback((node: ViewInstance | null) => {
    if (!pinnedSessionId) return;
    if (node) pinnedRowRefs.current.set(pinnedSessionId, node);
    else pinnedRowRefs.current.delete(pinnedSessionId);
  }, [pinnedRowRefs, pinnedSessionId]);
  if (isFolderHomeRow(item)) {
    return (
      <ProjectRow
        collapsed={projectCollapsed}
        dragging={projectDragging}
        expandedAutomationGroups={expandedAutomationGroups}
        headerRefs={projectHeaderRefs}
        hideRemoteIcon={hideRemoteIcon}
        optionOpenersRef={projectOptionOpenersRef}
        kind={item.kind}
        machineIdentity={machineIdentity}
        remoteDisconnected={remoteDisconnected}
        onDragEnd={item.kind === 'project' ? onProjectDragEnd : undefined}
        onDragMove={item.kind === 'project' ? onProjectDragMove : undefined}
        onDragStart={item.kind === 'project' ? onProjectDragStart : undefined}
        onOpenAutomationGroup={onOpenAutomationGroup}
        onOpenProject={item.kind === 'dialogue' ? onShowAllDialogue : () => onOpenProjectSessions(item.project)}
        onNewTask={() => onNewProjectTask(item.project)}
        onSearchProject={() => onOpenProjectSessions(item.project, true)}
        projectArchiveMode={projectArchiveMode}
        onArchiveProject={item.kind === 'project' ? () => onArchiveProject(item.project) : undefined}
        onShowOptions={onShowProjectOptions}
        onOpenSession={onOpenSession}
        onToggle={() => onToggleProject(item.project.key)}
        onToggleAutomationGroup={onToggleAutomationGroup}
        project={item.project}
        homeScrollY={homeScrollY}
        viewportHeight={viewportHeight}
        // Cindy Make and Automations span separate workdirs; all tasks stay in the folder
        // (runs of one automation are already one row).
        showAll={item.kind === 'cindy-make' || item.kind === 'automation' || item.kind === 'im'
          || (item.kind === 'dialogue' && showAllDialogue)}
        suppressTopBorder={prevIsBlock}
        swipe={swipe}
      />
    );
  }
  const row = (
    <HomeSessionRow
      accessibilityHint={pinnedDragGesture ? t('devices.list.menu.pinnedOrderManualTip') : undefined}
      asBlock
      canMoveDown={Boolean(pinnedDragGesture && canMovePinnedDown)}
      canMoveUp={Boolean(pinnedDragGesture && canMovePinnedUp)}
      disableLongPressOptions={Boolean(pinnedDragGesture)}
      dragging={pinnedDragging}
      inboxMode={inboxMode}
      workingSection={workingSection}
      expandedAutomationGroups={expandedAutomationGroups}
      hideDivider={nextIsBlock || isLastPinnedRow}
      hideRemoteIcon={hideRemoteIcon}
      item={item.item}
      onMoveDirection={pinnedDragGesture ? onMovePinned : undefined}
      onOpenAutomationGroup={onOpenAutomationGroup}
      onOpenSession={onOpenSession}
      onToggleAutomationGroup={onToggleAutomationGroup}
      pinnedView={item.source === 'pinned' ? pinnedView : undefined}
      projectLabel={!item.sourceLabel ? item.projectLabel : undefined}
      remoteDisconnected={remoteDisconnected}
      rowRef={pinnedSessionId ? attachPinnedRowRef : undefined}
      sourceLabel={item.sourceLabel}
      suppressBlockTopBorder={prevIsBlock}
      swipe={swipe}
      testID={item.source === 'search' ? 'home.searchSessionRow' : homeSessionRowTestId(item.source)}
    />
  );
  const draggableRow = pinnedDragGesture
    ? <GestureDetector gesture={pinnedDragGesture}><View collapsable={false}>{row}</View></GestureDetector>
    : row;
  // 普通会话行(含置顶区)在这里挂滑动操作;自动化组行不挂 —— 组行代表多次运行,
  // 「置顶/归档这一组」语义含混,但其展开的子行经 swipe 透传同样可滑。
  // 项目组子行 / 自动化子行的滑动在各自渲染路径内包裹;选择态不传 swipe。
  if (item.item.automationGroup || !conversationSearchAllowsLocalWrites(item.item)) return draggableRow;
  return (
    <SwipeableSessionRow
      inboxMode={inboxActions}
      hideRightActions={workingSection}
      pinnedSection={item.source === 'pinned'}
      onSnooze={swipe.onSnooze}
      onComplete={swipe.onComplete}
      onArchive={onArchive}
      onShowOptions={onShowOptions}
      onTogglePin={onTogglePin}
      onMarkRead={swipe.onMarkRead}
      registry={registry}
      session={item.item.session as RemoteSession}
      testID={`${item.source === 'search' ? 'home.searchSessionRow' : homeSessionRowTestId(item.source)}.swipe`}
    >
      {draggableRow}
    </SwipeableSessionRow>
  );
}

// 导出给项目作用域的设备详情页(app/devices/[deviceId].tsx)复用,保证两处会话行视觉一致。
// memo 化(2026-07-18 重渲染风暴):行是列表里最重的单元(Svg 状态标 + Swipeable +
// 手势树,dev 实测单行 ~13ms),父层每次重渲染 105 个挂载行全量重画是风暴的主放大器。
// 数据按内容比较；操作回调也参与比较，避免常驻行沿用已失焦首页的导航闭包。
// 行内运行态仍经 useSessionRunning 订阅。
export const HomeSessionRow = memo(HomeSessionRowInner, homeRowPropsEqual);

function HomeSessionRowInner({
  accessibilityHint,
  inboxMode = false,
  workingSection = false,
  asBlock = false,
  automationChildTestID,
  automationChildrenTestID,
  canMoveDown = false,
  canMoveUp = false,
  disableLongPressOptions = false,
  dragging = false,
  expandedAutomationGroups,
  groupRowTestID,
  hideDivider = false,
  hideRemoteIcon = false,
  item,
  onLongPress,
  onMoveDirection,
  onOpenAutomationGroup,
  onOpenSession,
  onPressSelection,
  onToggleAutomationGroup,
  remoteDisconnected = false,
  rowRef,
  selected = false,
  selectionMarkTestID,
  selectionMode = false,
  sharedRole,
  projectLabel,
  sourceLabel: extraLabel,
  pinnedView,
  suppressBlockTopBorder = false,
  swipe,
  testID,
  titleTestIDPrefix = 'home.sessionRowTitle',
}: {
  accessibilityHint?: string;
  /**
   * 自动化组行以「块」呈现:上下各一根全宽分割线,与项目组同款,把任务块和普通对话区分开。
   * 仅顶层列表传 true;项目内已有项目块包裹其运行记录。
   */
  asBlock?: boolean;
  inboxMode?: boolean;
  workingSection?: boolean;
  automationChildTestID?: string;
  automationChildrenTestID?: string;
  canMoveDown?: boolean;
  canMoveUp?: boolean;
  /** 置顶任务处于长按拖动排序模式时,抑制 400ms 长按弹选项,避免抢占拖动手势。 */
  disableLongPressOptions?: boolean;
  dragging?: boolean;
  /** 已展开的自动化组 key 列表(页面级 state,列表虚拟化回收行组件也不丢展开态)。 */
  expandedAutomationGroups?: readonly string[];
  groupRowTestID?: string;
  /**
   * 隐藏本行自己的缩进分割线。用于紧邻「块」(项目组 / 自动化组)上边界的行,以及块内最后
   * 一个元素 —— 块的全宽 border 已经画了线,行内缩进线再画会两根 hairline 叠成一根粗线。
   */
  hideDivider?: boolean;
  /** 按设备分组或单设备范围内隐藏行尾远程设备图标（设备段头/顶栏已表明归属）。 */
  hideRemoteIcon?: boolean;
  item: RemoteSessionListItem;
  onLongPress?: () => void;
  onMoveDirection?: (sessionId: string, direction: -1 | 1) => void;
  /** 组展开后子运行超过限量时,点「查看全部 N 次运行」进入该任务的专属列表页(与项目组一致)。 */
  onOpenAutomationGroup?: (group: RemoteAutomationSessionGroup) => void;
  onOpenSession(item: RemoteSessionListItem): void;
  onPressSelection?: () => void;
  /** 提供时,自动化组行点击 = 展开/收起(与设备详情页完整模式的组行约定一致);子行点开各自会话。 */
  onToggleAutomationGroup?: (key: string) => void;
  /** 所属远程设备当前是否断连 / 不可用。 */
  remoteDisconnected?: boolean;
  rowRef?: (node: ViewInstance | null) => void;
  selected?: boolean;
  selectionMarkTestID?: string;
  selectionMode?: boolean;
  /** Shared-group identity mark. Only owners show a crown; joined tasks match ordinary rows. */
  sharedRole?: SharedHomeRole;
  projectLabel?: string;
  /** Device or snooze information alongside the title. */
  sourceLabel?: string;
  pinnedView?: HomePinnedView;
  /** 块模式下,前一行也是块时不画自己的顶线(前块的底线已经是这根线)。 */
  suppressBlockTopBorder?: boolean;
  /** 提供时透传给展开的自动化组子行(子行挂与顶层同款滑动操作);组行自身不消费。 */
  swipe?: SessionSwipeControls;
  testID: string;
  titleTestIDPrefix?: string;
}) {
  const activeSessionId = useContext(ActiveHomeSession);
  const active = item.session.id === activeSessionId || !!(activeSessionId && item.automationGroup?.sessionIds.includes(activeSessionId));
  const prepareDisclosure = useDisclosurePrepare();
  const styles = useHomeStyles();
  const { colors, mode } = useTheme();
  const { selected: wallpaper, appearance: paperAppearance } = useWallpaper();
  const { t, i18n } = useTranslation();
  // 运行态走订阅而非命令式读取:行已 memo 化,父层不再逐 emit 重渲染,命令式读取会 stale。
  const latestItem = latestMobileSessionRow(item);
  // 伙伴开的或接手的任务:标题后带第一位伙伴的头像(与桌面侧栏「在跟进」同口径)。
  const followers = useTaskFollowers(latestItem.session);
  const taskTeammate = (latestItem.session as RemoteSession).taskTeammate;
  const { taskInfoFields, viewMode } = useHomeRowDisplay();
  const sourcePlugin = useMobilePluginSessionIdentity(latestItem.session.pluginSession, latestItem.session.deviceLinkDeviceId);
  const pluginName = latestItem.session.source === 'plugin-page' ? sourcePlugin?.name ?? latestItem.session.pluginSession?.name : undefined;
  const projectDeviceId = (latestItem.session as RemoteSession).canonicalDeviceId
    ?? (latestItem.session as RemoteSession).deviceLinkDeviceId;
  const rowIdentity = resolveMobileRowIdentity({
    session: latestItem.session,
    taskInfoFields,
    inboxMode,
    projectLabel,
    extraSourceLabel: extraLabel,
    hideRemoteIcon,
    remoteDisconnected,
  });
  const sourceLabel = [pluginName, extraLabel ?? (rowIdentity.showInlineProjectName ? projectLabel : undefined)]
    .filter(Boolean)
    .join(' · ');
  const sessionIsRunning = useSessionRunning(latestItem.session.id);
  // 已加载消息的预览按 session 订阅。普通流式 token 只让对应的可见行更新，首页根层、
  // sections 和其它任务行都保持原引用。
  const loadedMessagePreview = useRemoteSessionMessagePreview(item.session.id);
  const running = sessionIsRunning || !!latestItem.scheduleInfo?.running
    || (latestItem.session.source === 'plugin-page' && latestItem.liveActivity?.phase === 'running');
  // attention 合并 main 的 #368:liveActivity.attention 也点亮关注态(组行直开 primary 的判定沿用)。
  const attention = item.pendingInteractionCount > 0
    || (item.scheduleInfo?.unreadCount ?? 0) > 0
    || item.liveActivity?.attention === true;
  // 右侧状态槽:与桌面侧栏同一套五档优先级与色表
  // (error 红 > awaiting TapTap 蓝 > running spinner > 完成未读绿 > 时间)。
  // 双行列表 / 置顶卡片下沉到第二行预览右下角、不遮挡标题行任务信息(对齐桌面 SessionCard);
  // 单行模式无第二行,留在标题行尾替代任务信息(对齐桌面 SessionItem)。
  const group = onToggleAutomationGroup ? item.automationGroup : undefined;
  const groupExpanded = !!group && !!expandedAutomationGroups?.includes(group.key);
  const groupChevronVisible = !!group && !selectionMode;
  const { status: rightStatus, target: statusTarget } = resolveMobileSessionRowStatus(item, sessionIsRunning, groupExpanded);
  const showDraftIndicator = readBooleanField(item.session, 'hasDraft')
    || readBooleanField(item.session, 'hasPausedQueue')
    || readBooleanField(item.session, 'composerDraft');
  const showScheduleIcon = showsHomeSessionScheduleIcon(item, rowIdentity.showAutomation);
  // 对齐桌面多绑定语义:只有同一会话的所有 schedule 都 paused / expired，
  // 才在 Timer 固定槽位叠 Pause 角标；任一 active 绑定仍保留普通 Timer。
  const scheduleStopped = item.scheduleInfo?.allSchedulesStopped === true;
  const showOrcaRemoteOrigin = Boolean(item.session.orcaRemoteLead);
  const showDerivedTaskIcon = Boolean(item.session.createdBySession)
    && rowIdentity.showTaskOriginMark
    && !(rowIdentity.showTeammate && !group && taskTeammate && item.session.createdBySession?.botId);
  // 显示形态(显示菜单「文字 / 列表」):文字形态不画预览行,次级标记并到标题行尾。
  const textMode = (pinnedView ?? viewMode) === 'text';
  // 自动化组行:同一任务的多次运行折叠而成(共享层 groupAutomationListItems 产出)。
  // 没接展开回调的调用点退化为普通行为(点击打开 primary 会话)。
  // 块模式:组行 + 展开的子行整体包在一个上下全宽线的块里;组行自身不再画缩进分割线
  // (收起时块底线紧贴行底,展开时组头与子行之间保持连续无线,均与项目组语义一致)。
  const blockMode = asBlock && !!group;
  // 预览走共享 buildRemoteSessionCardPreview(已并入 #368 的 liveActivity),运行中会显示实时活动;
  // 组行的预览位改为任务态摘要(需关注数 / 执行中 / 已停止 / 下次运行倒计时 / 共 N 次运行),
  // 由 AutomationGroupPreviewText 叶子组件渲染。
  const preview = group
    ? null
    : buildRemoteSessionCardPreview(
        loadedMessagePreview === undefined || loadedMessagePreview === item.messagePreview
          ? item
          : { ...item, messagePreview: loadedMessagePreview },
        { running, pinnedCard: pinnedView === 'card' },
      );
  // 零消息会话没有摘要。此时不要保留双行列表的空白第二行；仅开启自动化图标的定时任务
  // 仍占用右下状态槽，因此继续使用双行布局。置顶区已分组表达置顶，行内不再重复画图钉。
  const showPreviewLine = !textMode && (!!group || !!preview?.trim() || showScheduleIcon);
  const { showTitleMeta, statusRow } = resolveMobileSessionRowRightSlots(rightStatus, showPreviewLine);
  // 统一 18×18 定位槽(对齐桌面 size-4 槽的做法):点(10)与 spinner(15)
  // 尺寸不同,裸放会导致两者横/纵中心不一致,先居中到同一槽再谈对齐。
  // 槽在各自归属行常驻挂载:状态切换(开始运行、转圈 → 完成点等)时新指示轻微缩放淡入。
  const rightStatusIndicator = (
    <StatusSwap
      statusKey={rightStatus === 'time' ? null : rightStatus}
      style={[
        styles.sessionRightStatusCell,
        statusRow === 'preview' && pinnedView === 'card' && styles.pinnedCardTrailing,
      ]}
    >
      {rightStatus === 'time' ? null : rightStatus === 'running' ? (
        // 与桌面右槽完全同款:lucide Loader2/LoaderCircle 圆弧 + 1s 匀速旋转
        // (对齐 Tailwind animate-spin),中性色 —— running 的橙色语义由行首
        // vendor icon 呼吸表达。
        <SessionRightSpinner testID={`home.sessionRightStatus.running.${item.session.id}`} />
      ) : (
        <View
          accessibilityLabel={rightStatus === 'error' ? t('devices.list.a11y.taskError') : rightStatus === 'awaiting' ? t('devices.list.a11y.awaitingYou') : t('devices.list.a11y.doneUnread')}
          accessibilityRole="image"
          style={[styles.sessionRightDot, {
            backgroundColor: rightStatus === 'error'
              ? colors.statusError
              : rightStatus === 'awaiting'
                ? colors.statusAwaiting
                : colors.statusDone,
          }]}
          testID={`home.sessionRightStatus.${rightStatus}.${item.session.id}`}
        />
      )}
    </StatusSwap>
  );
  const canOpenOptions = !selectionMode && !group && !!swipe && conversationSearchAllowsLocalWrites(item);
  const accessibilityActions = [
    ...(canMoveUp && onMoveDirection ? [{ name: 'moveUp', label: t('message.queue.moveUp') }] : []),
    ...(canMoveDown && onMoveDirection ? [{ name: 'moveDown', label: t('message.queue.moveDown') }] : []),
    ...(disableLongPressOptions && canOpenOptions ? [{ name: 'options', label: t('session.row.moreOptions') }] : []),
  ];
  // 组行点击语义对齐桌面版侧边栏:收起且有需关注内容(未读运行 / 待处理)时,点行直接打开
  // 该看的那条会话(共享层 primary:运行中 > 有未读 > 最新);想展开点行首箭头(独立热区)。
  // 无需关注内容或已展开时,点行仍是展开 / 收起。
  const openGroupPrimary = () => {
    if (!group) return;
    const primary = statusTarget;
    if (primary) onOpenSession(primary);
  };
  const groupRowOpensPrimary = !!group && (attention || rightStatus === 'error') && !groupExpanded;
  const accessibilityTitle = [item.title, pluginName, sharedRole === 'owned' ? t('sharedTask.roleHost') : undefined]
    .filter(Boolean).join(', ');
  const attributedTo = !group && taskTeammate
    ? ', ' + t((latestItem.session as RemoteSession).companion ? 'devices.list.a11y.ownedBy' : 'devices.list.a11y.createdBy', { name: taskTeammate.name }) : '';
  const followedBy = !attributedTo && !group && followers.length
    ? t('devices.list.a11y.followedBy', { names: taskFollowerNames(followers, i18n.language) })
    : '';
  const accessibilityLabel = group
    ? groupRowOpensPrimary
      ? t('devices.list.a11y.openAutomationLatest', { title: accessibilityTitle })
      : t('devices.list.a11y.automationTask', { title: accessibilityTitle })
    : t('devices.list.a11y.openConversation', { title: accessibilityTitle }) + attributedTo + followedBy;
  const handlePress = selectionMode && onPressSelection
    ? onPressSelection
    : group
      ? groupRowOpensPrimary ? openGroupPrimary : () => onToggleAutomationGroup?.(group.key)
      : () => onOpenSession(item);
  return (
    <HomeSessionRowShell
      group={!!group}
      style={blockMode
        ? [
          styles.automationGroupBlock,
          suppressBlockTopBorder && styles.automationGroupBlockNoTop,
        ]
        : undefined}
    >
      <HomeReadingRow
        ref={rowRef}
        accessibilityActions={accessibilityActions.length > 0 ? accessibilityActions : undefined}
        onAccessibilityAction={accessibilityActions.length > 0 ? (event) => {
          switch (event.nativeEvent.actionName) {
            case 'moveUp':
              onMoveDirection?.(item.session.id, -1);
              break;
            case 'moveDown':
              onMoveDirection?.(item.session.id, 1);
              break;
            case 'options':
              if (swipe) {
                swipe.registry.closeOpenRow();
                const session = latestMobileSessionRow(item).session as RemoteSession;
                if (pinnedView) swipe.onShowOptions(session, { pinnedSection: true });
                else if (workingSection) swipe.onShowOptions(session, { workingSection: true });
                else swipe.onShowOptions(session);
              }
              break;
          }
        } : undefined}
        accessibilityHint={accessibilityHint}
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        accessibilityState={group ? { expanded: groupExpanded, selected: selected || active } : { selected: selected || active }}
        delayLongPress={SESSION_ROW_LONG_PRESS_MS}
        onLongPress={
          disableLongPressOptions ? undefined : canOpenOptions && swipe && conversationSearchAllowsLocalWrites(item)
            ? () => {
                swipe.registry.closeOpenRow();
                const session = latestMobileSessionRow(item).session as RemoteSession;
                if (pinnedView) swipe.onShowOptions(session, { pinnedSection: true });
                else if (workingSection) swipe.onShowOptions(session, { workingSection: true });
                else swipe.onShowOptions(session);
              }
            : onLongPress}
        onPress={dragging ? undefined : handlePress}
        onPressIn={dragging ? undefined : group && !groupRowOpensPrimary && !selectionMode ? () => prepareDisclosure(true) : undefined}
        rowStyle={styles.sessionListRow}
        style={({ pressed }) => [
          pinnedView === 'card' && styles.pinnedCard,
          active && { backgroundColor: wallpaper === 'none' ? colors.surfaceChip : wallpaperRaisedFill(colors.surfaceChip, mode, paperAppearance) },
          !showPreviewLine && styles.sessionListRowSingleLine,
          pressed && !dragging && styles.pressed,
          dragging && styles.projectRowDragging,
        ]}
        testID={group ? (groupRowTestID ?? `${testID}.automationGroup`) : testID}
      >
        {selectionMode ? (
          <View style={[styles.selectionMark, selected && styles.selectionMarkSelected]} testID={selectionMarkTestID}>
            {selected ? <Text style={styles.selectionMarkText}>✓</Text> : null}
          </View>
        ) : null}
        <SessionStatusMark
          singleLine={!showPreviewLine}
          hideIdentity={!rowIdentity.showHarness}
          suppressArchivedIcon={inboxMode}
          identityIcon={rowIdentity.showLeftProjectIcon && rowIdentity.projectDir && projectDeviceId ? (
            <ProjectPickerIcon deviceId={projectDeviceId} workingDir={rowIdentity.projectDir}
              remoteHostId={latestItem.session.remoteHostId} size={iconSize.xl} />
          ) : undefined}
          identityIconKind={rowIdentity.showLeftDialogueIcon
            ? 'dialogue'
            : rowIdentity.showLeftProjectIcon
              ? 'project'
              : undefined}
          item={item}
          running={running}
          showDraftIndicator={showDraftIndicator}
        />
        {sharedRole === 'owned' ? (
          <View
            style={[styles.sharedRoleSlot, !showPreviewLine && styles.sharedRoleSlotSingleLine]}
            testID={`home.sharedRoleSlot.owned.${item.session.id}`}
          >
            <Crown
              accessible={false}
              color={colors.warningFg}
              size={iconSize.md}
              strokeWidth={iconStroke.thin}
            />
          </View>
        ) : null}
        <View style={[
          styles.sessionListContent,
          (pinnedView === 'card' || hideDivider || blockMode || (!!group && groupExpanded)) && styles.sessionListContentNoDivider,
        ]}>
          <View style={[styles.sessionTitleRow, groupChevronVisible && styles.sessionTitleRowGroupHit]}>
            <View style={[styles.sessionTitleCluster, groupChevronVisible && styles.sessionTitleClusterGroupHit]}>
              <Text
                style={[styles.sessionTitle, !groupChevronVisible && !item.session.tags?.length && styles.sessionTitleFill]}
                ellipsizeMode="tail"
                numberOfLines={1}
                testID={titleTestIDPrefix === 'deviceDetail.sessionRowTitle'
                  ? `deviceDetail.sessionRowTitle.${item.session.id}`
                  : `home.sessionRowTitle.${item.session.id}`}
              >
                {item.title}
              </Text>
              <TaskTagDots tags={item.session.tags} surfaceColor={colors.surface} />
            </View>
            {group && groupChevronVisible ? (
              // 展开箭头紧跟标题，组行和运行记录共用普通会话的图标列。
              // 独立热区:即使组行点击直开会话(有需关注内容时),点箭头仍然是展开 / 收起。
              // 热区 44×44 由箭头自身尺寸承担,不靠 hitSlop(会被父容器边界截掉)。箭头不放进
              // 标题组:标题组里的标签色球不收缩(最多 32 个),会把组内箭头挤出边界被截掉;
              // 作为标题行的不收缩子项,标题组先收缩,箭头始终完整。纵向见 sessionTitleRowGroupHit。
              <Pressable
                accessibilityLabel={groupExpanded ? t('devices.list.a11y.collapse', { title: item.title }) : t('devices.list.a11y.expand', { title: item.title })}
                accessibilityRole="button"
                onPress={(event) => {
                  // 防御性阻断:避免 chevron 点击同时触发父行 onPress(有需关注内容时父行
                  // 是"直开 primary 会话",双触发会边展开边跳页)。与设备菜单重命名按钮同款处理。
                  event.stopPropagation();
                  onToggleAutomationGroup?.(group.key);
                }}
                onPressIn={() => prepareDisclosure(true)}
                style={styles.sessionGroupChevronCell}
                testID={`${testID}.automationGroupChevron`}
              >
                <DisclosureChevron open={groupExpanded} color={colors.textSecondary} size={iconSize.lg} />
              </Pressable>
            ) : null}
            {groupChevronVisible ? <View style={styles.sessionTitleSpacer} /> : null}
            {rowIdentity.showRemoteIcon && projectDeviceId ? (
              <View
                accessibilityLabel={rowIdentity.isRemoteUnavailable
                  ? t('devices.presentation.deviceList.status.offline')
                  : undefined}
                accessibilityRole="image"
                testID={`home.sessionRemoteDeviceIcon.${item.session.id}`}
              >
                {rowIdentity.isRemoteUnavailable ? (
                  <MonitorOff color={colors.warningFg} size={iconSize.md} strokeWidth={iconStroke.thin} />
                ) : (
                  <LinkedMobileDeviceIcon
                    deviceId={projectDeviceId}
                    size={iconSize.md}
                    color={colors.textTertiary}
                  />
                )}
              </View>
            ) : null}
            {rowIdentity.showInlineProjectIcon && rowIdentity.projectDir && projectDeviceId ? (
              <ProjectPickerIcon deviceId={projectDeviceId} workingDir={rowIdentity.projectDir} title={projectLabel}
                remoteHostId={latestItem.session.remoteHostId} size={iconSize.md} />
            ) : null}
            {sourceLabel ? (
              <Text
                ellipsizeMode="tail"
                numberOfLines={1}
                style={styles.sessionSourceLabel}
                testID={`home.sessionSourceLabel.${item.session.id}`}
              >
                {sourceLabel}
              </Text>
            ) : null}
            {!showPreviewLine && (showScheduleIcon || showOrcaRemoteOrigin || showDerivedTaskIcon) ? (
              <View style={styles.sessionInlineIcons}>
                {showScheduleIcon ? (
                  <AutomationTimerIcon
                    paused={scheduleStopped}
                    size={iconSize.md}
                    testID={`home.sessionAutomationTimer.${item.session.id}`}
                  />
                ) : null}
                {showOrcaRemoteOrigin && item.session.orcaRemoteLead ? (
                  <View
                    accessibilityLabel={t('devices.list.a11y.orcaRemoteLead', {
                      device: item.session.orcaRemoteLead.leadDeviceName || t('devices.list.a11y.unknownDevice'),
                    })}
                    accessibilityRole="image"
                    testID={`home.sessionOriginOrcaRemote.${item.session.id}`}
                  >
                    <UsersRound color={colors.textTertiary} size={iconSize.md} strokeWidth={iconStroke.thin} />
                  </View>
                ) : showDerivedTaskIcon && item.session.createdBySession ? (
                  <View
                    accessibilityLabel={item.session.createdBySession.title?.trim()
                      ? t('devices.list.a11y.createdByTaskNamed', { title: item.session.createdBySession.title.trim() })
                      : t('devices.list.a11y.createdByTask')}
                    accessibilityRole="image"
                    testID={`home.sessionOriginTask.${item.session.id}`}
                  >
                    <CornerDownRight color={colors.textTertiary} size={iconSize.md} strokeWidth={iconStroke.thin} />
                  </View>
                ) : null}
              </View>
            ) : null}
            {rowIdentity.showTeammate && !group && taskTeammate ? (
              <TaskCreatorMark teammate={taskTeammate} deviceId={item.session.deviceLinkDeviceId ?? ''}
                testID={`home.sessionCreatorMark.${item.session.id}`} />
            ) : rowIdentity.showTeammate && !group && followers[0] ? (
              <TaskFollowMark follower={followers[0]} testID={`home.sessionFollowMark.${item.session.id}`} />
            ) : null}
            {showTitleMeta ? (
              // 任务信息(显示菜单勾选):时间 / PR / Token / 费用,按勾选顺序。
              // 双行列表 / 置顶卡片把状态指示器下沉到第二行右下角,第一行常显任务信息(对齐桌面 SessionCard);
              // 单行模式无第二行,由状态点 / spinner 优先占这一格(对齐桌面 SessionItem)。
              <HomeSessionInfoMeta item={item} textStyle={styles.sessionTime} />
            ) : null}
            {statusRow === 'title' ? rightStatusIndicator : null}
          </View>
          {showPreviewLine ? (
            // 组行的标题行向下撑进预览行 7pt 给箭头热区;预览行只有文字和图标,不接触摸,
            // 让重叠处的点击落到箭头,其余位置照常落到整行。
            <View pointerEvents={groupChevronVisible ? 'none' : 'auto'} style={[styles.sessionPreviewRow, pinnedView === 'card' && styles.pinnedCardPreview]}>
              {group ? (
                <AutomationGroupPreviewText
                  item={item}
                  sessionCount={group.sessionCount}
                  style={styles.sessionPreview}
                  testID={`home.sessionRowPreview.${item.session.id}`}
                />
              ) : (
                <Text
                  ellipsizeMode="tail"
                  numberOfLines={pinnedView === 'card' ? 2 : 1}
                  style={styles.sessionPreview}
                  testID={`home.sessionRowPreview.${item.session.id}`}
                >
                  {preview}
                </Text>
              )}
              {showScheduleIcon || showOrcaRemoteOrigin || showDerivedTaskIcon ? (
                // 组行与单次自动化会话行同款标记:Timer 放右下(时间下方的尾部图标位),
                // 行首保留正常的会话状态图标(项目微标 / 运行态)。
                <View style={[styles.sessionTrailingIcons, pinnedView === 'card' && styles.pinnedCardTrailing]}>
                  {showScheduleIcon ? (
                    <AutomationTimerIcon
                      paused={scheduleStopped}
                      size={iconSize.lg}
                      testID={`home.sessionAutomationTimer.${item.session.id}`}
                    />
                  ) : null}
                  {showOrcaRemoteOrigin && item.session.orcaRemoteLead ? (
                    <View
                      accessibilityLabel={t('devices.list.a11y.orcaRemoteLead', {
                        device: item.session.orcaRemoteLead.leadDeviceName || t('devices.list.a11y.unknownDevice'),
                      })}
                      accessibilityRole="image"
                      testID={`home.sessionOriginOrcaRemote.${item.session.id}`}
                    >
                      <UsersRound color={colors.textTertiary} size={iconSize.lg} strokeWidth={iconStroke.thin} />
                    </View>
                  ) : showDerivedTaskIcon && item.session.createdBySession ? (
                    <View
                      accessibilityLabel={item.session.createdBySession.title?.trim()
                        ? t('devices.list.a11y.createdByTaskNamed', { title: item.session.createdBySession.title.trim() })
                        : t('devices.list.a11y.createdByTask')}
                      accessibilityRole="image"
                      testID={`home.sessionOriginTask.${item.session.id}`}
                    >
                      <CornerDownRight color={colors.textTertiary} size={iconSize.lg} strokeWidth={iconStroke.thin} />
                    </View>
                  ) : null}
                </View>
              ) : null}
              {statusRow === 'preview' ? rightStatusIndicator : null}
            </View>
          ) : null}
        </View>
      </HomeReadingRow>
      {group && groupExpanded && !selectionMode ? (
        <DisclosureItem exit>
          <AutomationGroupChildren
            childTestID={automationChildTestID}
            childrenTestID={automationChildrenTestID}
            group={group}
            hideRemoteIcon={hideRemoteIcon}
            inBlock={blockMode}
            remoteDisconnected={remoteDisconnected}
            suppressTrailingDivider={hideDivider}
            onOpenGroup={onOpenAutomationGroup}
            onOpenSession={onOpenSession}
            swipe={swipe}
            testID={testID}
            titleTestIDPrefix={titleTestIDPrefix}
          />
        </DisclosureItem>
      ) : null}
    </HomeSessionRowShell>
  );
}

/** 只有自动化组行会在自身内部展开子行,才需要挂过渡的外层;普通行保持原来的 View。 */
function HomeSessionRowShell({ children, group, style }: { children: ReactNode; group: boolean; style?: StyleProp<ViewStyle> }) {
  return group
    ? <DisclosureItem clip style={style}>{children}</DisclosureItem>
    : <View style={style}>{children}</View>;
}

/**
 * 自动化组展开后的子运行列表:与项目组同一交互模式 —— 默认只显示前 N 条
 * (限量与 PROJECT_PREVIEW_LIMIT 一致,24h 活动 / 需关注 / 运行中的条目豁免不折叠),
 * 有隐藏行时显示「查看全部 N 次运行」,点击进入该任务的专属列表页
 * (设备详情页的自动化任务作用域模式)。
 */
function AutomationGroupChildren({
  childTestID,
  childrenTestID,
  group,
  hideRemoteIcon = false,
  inBlock = false,
  remoteDisconnected = false,
  // 宿主行已被上层声明"尾线由外层块提供"(如项目块内最后一个元素)时,
  // 展开子列表的尾缘线(末条运行 / 查看全部行)一并抑制,避免与块收尾线叠双(PR-266 greptile P2)。
  suppressTrailingDivider = false,
  onOpenGroup,
  onOpenSession,
  swipe,
  testID,
  titleTestIDPrefix,
}: {
  childTestID?: string;
  childrenTestID?: string;
  group: RemoteAutomationSessionGroup;
  hideRemoteIcon?: boolean;
  remoteDisconnected?: boolean;
  suppressTrailingDivider?: boolean;
  /** 组行处于块模式(上下全宽线):块内最后一个元素不画自己的缩进线,避免与块底线叠成粗线。 */
  inBlock?: boolean;
  onOpenGroup?: (group: RemoteAutomationSessionGroup) => void;
  onOpenSession(item: RemoteSessionListItem): void;
  /** 提供时每条子运行挂与顶层普通会话行同款的左右滑操作。 */
  swipe?: SessionSwipeControls;
  testID: string;
  titleTestIDPrefix?: string;
}) {
  const styles = useHomeStyles();
  const { colors } = useTheme();
  const { t } = useTranslation();
  // 折叠豁免要命令式读子会话运行态,而父行(HomeSessionRow)已 memo 化、不再逐 emit
  // 重渲染——只订阅首页状态版本感知运行态变化,普通文本 token 不再惊动整组。
  useRemoteHomeStatusVersion();
  // 与项目组同一套折叠豁免(24h 活动 / 需关注 / 运行中),见共享层注释。
  const { visibleItems, hiddenCount } = getRemoteSessionPreviewCollapse(group.items, {
    limit: PROJECT_PREVIEW_LIMIT,
    isSessionRunning: (sessionId) => remoteSessionStore.isSessionRunning(sessionId),
  });
  const hasViewAllRow = hiddenCount > 0 && !!onOpenGroup;
  const viewport = useContext(HomeListViewportContext);
  const childrenRef = useAnimatedRef<ViewInstance>();
  const layoutRevision = useSharedValue(0);
  const headerHeight = useSharedValue(0);
  // A project can retain many expanded automation groups. Preload nearby runs
  // after layout instead of multiplying every project slot by a child window.
  const [windowAnchor, setWindowAnchor] = useState(-1);
  const { viewMode, taskInfoFields } = useHomeRowDisplay();
  const textMode = viewMode === 'text';
  const showAutomation = taskInfoFields.includes('automation');
  const childOffsets = buildHomeProjectChildOffsets(visibleItems.map((child) => estimateHomeSessionRowHeight(child, textMode, showAutomation)));
  const windowingEnabled = shouldWindowHomeProjectChildren({
    collapsed: false, itemCount: visibleItems.length,
    scrollTrackingAvailable: viewport !== null, threshold: PROJECT_CHILD_WINDOW_THRESHOLD,
  });
  const range = windowingEnabled
    ? windowAnchor >= 0
      ? resolveHomeProjectChildWindow({ anchor: windowAnchor, childOffsets,
        overscan: PROJECT_CHILD_WINDOW_OVERSCAN, windowSize: PROJECT_CHILD_WINDOW_SIZE })
      : { start: 0, end: 0, leadingSpacerHeight: 0, trailingSpacerHeight: childOffsets.at(-1) ?? 0 }
    : { start: 0, end: visibleItems.length, leadingSpacerHeight: 0, trailingSpacerHeight: 0 };
  return (
    <Reanimated.View ref={childrenRef} collapsable={false}
      onLayout={() => { if (windowingEnabled) layoutRevision.value += 1; }}
      style={styles.automationGroupChildren} testID={childrenTestID ?? `${testID}.automationGroupChildren`}>
      {windowingEnabled && viewport ? <HomeProjectWindowAnchorTracker
        deferOffscreen
        childOffsets={childOffsets} onAnchorChange={setWindowAnchor}
        projectHeaderHeight={headerHeight} projectLayoutRevision={layoutRevision}
        projectRef={childrenRef} scrollY={viewport.scrollY} viewportHeight={viewport.viewportHeight}
      /> : null}
      {range.leadingSpacerHeight > 0 ? <View pointerEvents="none" style={{ height: range.leadingSpacerHeight }} /> : null}
      {visibleItems.slice(range.start, range.end).map((child, renderedIndex) => {
        const index = range.start + renderedIndex;
        const key = windowingEnabled ? `${group.key}:window:${renderedIndex}` : child.session.id;
        const row = (
          <HomeSessionRow
            hideDivider={(inBlock || suppressTrailingDivider) && !hasViewAllRow && index === visibleItems.length - 1}
            hideRemoteIcon={hideRemoteIcon}
            item={child}
            onOpenSession={onOpenSession}
            remoteDisconnected={remoteDisconnected}
            testID={childTestID ?? `${testID}.automationChild`}
            titleTestIDPrefix={titleTestIDPrefix}
          />
        );
        if (!swipe) return <Fragment key={key}>{row}</Fragment>;
        return (
          <SwipeableSessionRow
            key={key}
            onArchive={swipe.onArchive}
            onShowOptions={swipe.onShowOptions}
            onTogglePin={swipe.onTogglePin}
            onMarkRead={swipe.onMarkRead}
            registry={swipe.registry}
            session={child.session as RemoteSession}
            testID={`${testID}.automationChild.swipe`}
          >
            {row}
          </SwipeableSessionRow>
        );
      })}
      {range.trailingSpacerHeight > 0 ? <View pointerEvents="none" style={{ height: range.trailingSpacerHeight }} /> : null}
      {hasViewAllRow ? (
        <HomeReadingRow
          accessibilityLabel={t('devices.list.viewAllRuns', { count: group.sessionCount })}
          accessibilityRole="button"
          onPress={() => onOpenGroup?.(group)}
          rowStyle={styles.viewAllRow}
          style={({ pressed }) => [
            !inBlock && !suppressTrailingDivider && styles.automationViewAllRowDivider,
            pressed && styles.pressed,
          ]}
          testID={`${testID}.automationViewAll`}
        >
          <Text style={styles.projectViewAllText} numberOfLines={1}>
            {t('devices.list.viewAllRuns', { count: group.sessionCount })}
          </Text>
          <ChevronRight color={colors.textTertiary} size={iconSize.action} strokeWidth={iconStroke.regular} />
        </HomeReadingRow>
      ) : null}
    </Reanimated.View>
  );
}

/**
 * 自动化组行预览位(文案规则见 automationGroupPreview)。与 SessionRelativeTime 同理下沉为
 * 叶子组件订阅分钟心跳:倒计时每分钟前进,行主体不跟着重渲染。now 取渲染时刻,
 * 心跳只负责触发,避免模块级快照在无订阅期间过期。
 */
function AutomationGroupPreviewText({ item, sessionCount, style, testID }: {
  item: RemoteSessionListItem;
  sessionCount: number;
  style: StyleProp<TextStyle>;
  testID: string;
}) {
  const { t } = useTranslation();
  useMinuteNow();
  return (
    <Text ellipsizeMode="tail" numberOfLines={1} style={style} testID={testID}>
      {automationGroupPreview(item, sessionCount, t, Date.now())}
    </Text>
  );
}

// 状态提醒点位于行右侧(双行在预览行右下角、单行在标题行尾替代任务信息,与桌面一致),
// 行首图标只保留项目/引擎标识 + running 呼吸 + 草稿铅笔,不再叠角标点。

function pullDownActionsEqual(a: readonly NativePullDownAction[], b: readonly NativePullDownAction[]): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

/** 该首页行是否以「块」呈现(上下全宽线):项目组,或自动化组行(顶层 asBlock)。 */
function isBlockHomeRow(row: HomeRow | undefined): boolean {
  if (!row) return false;
  return isFolderHomeRow(row) || (row.kind === 'session' && !!row.item.automationGroup);
}

function homeSessionRowTestId(source: 'chat' | 'pinned' | 'project'): string {
  if (source === 'pinned') return 'home.pinnedRow';
  if (source === 'project') return 'home.projectSessionRow';
  return 'home.chatRow';
}

function remoteListStatusFilter(filter: RemoteSessionStatusFilter): RemoteListStatusFilter {
  if (filter === 'archived') return 'archived';
  if (filter === 'all' || filter === 'waiting' || filter === 'automation') return 'all';
  return 'active';
}

function isDeviceOfflineError(error: unknown): boolean {
  if (error instanceof DeviceLinkError) return error.code === 'DEVICE_OFFLINE';
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return (error as { code?: unknown }).code === 'DEVICE_OFFLINE';
  }
  return error instanceof Error && error.message.includes('[DEVICE_OFFLINE]');
}

function isOptionalActiveSessionSnapshotError(error: unknown): boolean {
  if (isAccessRevokedError(error) || isDeviceOfflineError(error)) return false;
  const text = formatRemoteError(error);
  if (text.includes('REMOTE_DISABLED')) return false;
  return true;
}

function markDeviceViewsOffline(
  devices: readonly DeviceView[],
  offlineDeviceIds: ReadonlySet<string>,
): DeviceView[] {
  if (offlineDeviceIds.size === 0) return [...devices];
  return devices.map((device) => {
    if (!offlineDeviceIds.has(device.deviceId)) return device;
    return {
      ...device,
      busy: false,
      online: false,
      remoteControlEnabled: false,
    };
  });
}

function readBooleanField(value: unknown, key: string): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value) && (value as Record<string, unknown>)[key] === true;
}

function homeConnectionTitle(status: 'online' | 'connecting' | 'stopped', t: TFunction): string {
  if (status === 'connecting') return t('devices.list.connection.connecting');
  if (status === 'stopped') return t('devices.list.connection.disconnected');
  return '';
}

function updateHomeDeviceConnectionState(
  current: Record<string, HomeDeviceConnectionState>,
  deviceId: string,
  state: HomeDeviceConnectionState,
): Record<string, HomeDeviceConnectionState> {
  if (state === 'idle') {
    if (!(deviceId in current)) return current;
    const { [deviceId]: _removed, ...next } = current;
    return next;
  }
  if (current[deviceId] === state) return current;
  return { ...current, [deviceId]: state };
}

function pruneHomeDeviceConnectionStates(
  current: Record<string, HomeDeviceConnectionState>,
  availableDeviceIds: ReadonlySet<string>,
): Record<string, HomeDeviceConnectionState> {
  let changed = false;
  const next: Record<string, HomeDeviceConnectionState> = {};
  for (const [deviceId, state] of Object.entries(current)) {
    if (!availableDeviceIds.has(deviceId)) {
      changed = true;
      continue;
    }
    next[deviceId] = state;
  }
  return changed ? next : current;
}

function useHomeStyles(scope?: WallpaperScope) {
  const { selected } = useWallpaper(scope);
  return useThemedStyles(selected === 'none' ? makeStyles : makeWallpaperStyles);
}

const makeWallpaperStyles = (colors: ThemeColors) => makeStyles(colors, 'transparent');
const makeStyles = (colors: ThemeColors, listSurface: string = colors.surface) => StyleSheet.create({
  ...homeListStyles(colors, listSurface),
  safeArea: { flex: 1, backgroundColor: listSurface },
  pressed: mobileInteractionStyles.pressed,
  disabled: { opacity: 0.45 },
  homeChrome: {
    left: 0,
    overflow: 'hidden',
    position: 'absolute',
    right: 0,
    top: 0,
    zIndex: 10,
  },
  homeChromeFrosted: {
    borderBottomColor: colors.chatHeaderDivider,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  homeHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
    minHeight: HOME_HEADER_MIN_HEIGHT,
    paddingBottom: spacing.md,
    paddingHorizontal: spacing.lg,
  },
  headerLeadingActions: {
    // Only the menu button lives here. The title centers itself on the header
    // midline and may use the spare room on this side when the name is long.
    alignItems: 'flex-start',
    flexShrink: 0,
    height: navigationChrome.target,
    justifyContent: 'center',
    width: navigationChrome.target,
  },
  // Sized to the buttons actually shown, so the guide's brand title stays
  // centered and a long device name is not cut short by an empty slot.
  headerActions: {
    alignItems: 'center',
    flexDirection: 'row',
    flexShrink: 0,
    gap: spacing.xs,
    justifyContent: 'flex-end',
    width: navigationChrome.target,
  },
  headerActionsWide: {
    width: navigationChrome.target * 2 + spacing.xs,
  },
  // 菜单外层替标题占住顶栏中间的剩余宽度,长设备名在这里截断而不是挤开右侧按钮。
  headerTitleSlot: {
    flex: 1,
    minWidth: 0,
  },
  headerTitleWrap: {
    alignItems: 'center',
    flex: 1,
    justifyContent: 'center',
    minHeight: 44,
    minWidth: 0,
    paddingHorizontal: spacing.sm,
  },
  headerTitleWrapTrailing: {
    alignItems: 'flex-end',
  },
  headerTitleCluster: {
    alignItems: 'center',
    flexDirection: 'row',
    flexShrink: 1,
    gap: 6,
    maxWidth: '100%',
    minWidth: 0,
  },
  headerTitle: {
    color: colors.textPrimary,
    flexShrink: 1,
    fontSize: typeScale.title,
    fontWeight: fontWeight.semibold,
    lineHeight: lineHeight.title,
  },
  deviceMenuPanelCenter: {
    alignSelf: 'center',
  },
  connectionRow: {
    alignSelf: 'flex-start',
    maxWidth: '100%',
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radius.container,
    alignItems: 'center',
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 42,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.xs,
  },
  connectionRowError: {
    backgroundColor: colors.surface,
  },
  connectionText: {
    color: colors.textSecondary,
    flexShrink: 1,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.regular,
    minWidth: 0,
  },
  connectionIconButton: {
    alignItems: 'center',
    borderRadius: radius.pill,
    height: CONNECTION_ICON_BUTTON_SIZE,
    justifyContent: 'center',
    width: CONNECTION_ICON_BUTTON_SIZE,
  },
  deviceMenuBackdrop: {
    backgroundColor: colors.overlay,
    flex: 1,
    paddingHorizontal: spacing.lg,
  },
  deviceMenuPanel: {
    // 左锚定窄卡(对齐设计稿「选择器菜单」):贴着头部选择器下方展开,不再横向铺满。
    alignSelf: 'flex-start',
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: 360,
    minWidth: 264,
    padding: spacing.sm,
  },
  deviceMenuScroll: {
    // 仅作为 scope 列表的可滚动容器,flexGrow:0 让短列表时收缩到内容高度(maxHeight 在行内设)。
    flexGrow: 0,
  },
  deviceMenuCheckSlot: {
    alignItems: 'center',
    width: iconSize.md,
  },
  deviceMenuItem: {
    alignItems: 'center',
    borderRadius: radius.container,
    flexDirection: 'row',
    gap: spacing.md,
    minHeight: 48,
    paddingHorizontal: spacing.md,
  },
  deviceMenuDivider: {
    backgroundColor: colors.border,
    height: StyleSheet.hairlineWidth,
    marginVertical: spacing.xs,
  },
  deviceMenuItemContent: {
    flex: 1,
    minWidth: 0,
  },
  deviceMenuItemText: {
    color: colors.textPrimary,
    fontSize: typeScale.body,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.body,
  },
  deviceMenuItemSubtitle: {
    color: colors.textTertiary,
    fontSize: typeScale.caption,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.caption,
  },
  deviceSectionHeader: {
    alignItems: 'center',
    backgroundColor: listSurface,
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 36,
    paddingLeft: spacing.md,
    paddingRight: spacing.lg,
    paddingVertical: spacing.xs,
  },
  deviceSectionOffline: {
    opacity: 0.55,
  },
  deviceSectionGlyphCell: {
    alignItems: 'center',
    flexShrink: 0,
    justifyContent: 'center',
    width: iconSize.xl,
  },
  deviceSectionTitle: {
    color: colors.textSecondary,
    flex: 1,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.caption,
    minWidth: 0,
  },
  deviceSectionOfflineBadge: {
    color: colors.textTertiary,
    flexShrink: 0,
    fontSize: typeScale.caption,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.caption,
  },
  revokedTipBackdrop: {
    alignItems: 'center',
    backgroundColor: colors.overlay,
    flex: 1,
    justifyContent: 'center',
    paddingHorizontal: spacing.xl,
  },
  revokedTipCard: {
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    gap: spacing.sm,
    maxWidth: 360,
    padding: spacing.lg,
    width: '100%',
  },
  revokedTipHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  revokedTipIcon: {
    alignItems: 'center',
    backgroundColor: colors.surfaceChip,
    borderRadius: radius.pill,
    height: 36,
    justifyContent: 'center',
    width: 36,
  },
  revokedTipClose: {
    alignItems: 'center',
    height: 32,
    justifyContent: 'center',
    width: 32,
  },
  revokedTipTitle: {
    color: colors.textPrimary,
    fontSize: typeScale.title,
    fontWeight: fontWeight.semibold,
    lineHeight: lineHeight.title,
  },
  revokedTipBody: {
    color: colors.textSecondary,
    fontSize: typeScale.body,
    lineHeight: lineHeight.body,
  },
  revokedTipRetry: {
    marginTop: spacing.sm,
  },
  homeList: {
    backgroundColor: listSurface,
    flex: 1,
  },
  listContent: {
    backgroundColor: listSurface,
    flexGrow: 1,
    paddingBottom: LEGACY_HOME_LIST_BOTTOM_RESERVE,
    paddingTop: 0,
  },
  // 置顶区收尾线:回 XD-Maker 原版 hairline(换肤卡片化曾置 0,通栏回退一并恢复)。
  pinnedCardPreview: { height: 2 * lineHeight.subtitle },
  pinnedCardTrailing: { alignSelf: 'flex-end', minHeight: lineHeight.bodySmall },
  pinnedCard: {
    height: 'auto',
    marginHorizontal: spacing.md,
    marginVertical: spacing.xs,
    backgroundColor: colors.surfaceElevated,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    borderRadius: radius.container,
  },
  pinnedFooter: { backgroundColor: colors.border, height: StyleSheet.hairlineWidth },
  inboxEmptyFilterRow: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  inboxEmptyFilterText: {
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    color: colors.textTertiary,
  },
  initialLoadingState: {
    alignItems: 'center',
    gap: spacing.sm,
    justifyContent: 'center',
  },
  initialLoadingText: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.caption,
  },
  projectGroup: {
    backgroundColor: listSurface,
    // 全宽分割线挂在项目组的顶部与底部:把整个项目块与上方/下方的普通对话分开,
    // 而非分隔项目头与其下属会话(项目头 → 内容之间保持连续无线)。
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderRadius: 0, // 显式方角覆盖,非漂移
    borderTopColor: colors.border,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderWidth: 0,
  },
  projectGroupNoTop: {
    // 前一行也是块时不画顶线,避免两根 hairline 叠成一根粗线。
    borderTopWidth: 0,
  },

  projectRowDragging: {
    opacity: 0.28,
  },
  projectDragGhost: {
    alignItems: 'center',
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    gap: spacing.sm,
    paddingLeft: spacing.md,
    paddingRight: spacing.lg,
    position: 'absolute',
  },
  projectDragInsertLine: {
    backgroundColor: colors.textPrimary,
    height: StyleSheet.hairlineWidth * 2,
    left: spacing.lg,
    position: 'absolute',
    right: spacing.lg,
  },
  projectChildren: {
    backgroundColor: listSurface,
  },
  viewAllRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: HOME_AUTOMATION_VIEW_ALL_ROW_HEIGHT,
    paddingLeft: HOME_VIEW_ALL_INSET,
    paddingRight: spacing.lg,
  },
  projectViewAllText: {
    color: colors.textSecondary,
    flex: 1,
    fontSize: typeScale.body,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.body,
  },

  automationGroupBlock: {
    // 自动化组(组行 + 展开的子行)整体成块:上下各一根全宽分割线,与项目组(projectGroup)
    // 同款,把任务块和普通对话在视觉上区分开。
    backgroundColor: listSurface,
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  automationGroupBlockNoTop: {
    // 前一行也是块时不画顶线:前块的底线就是这根分割线,再画会叠成一根粗线。
    borderTopWidth: 0,
  },
  automationGroupChildren: {
    backgroundColor: listSurface,
  },
  automationViewAllRowDivider: {
    // 仅非块模式(项目组内部的自动化组)画自己的下线;块模式下块底线负责,不再叠一根。
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },

  sessionGroupChevronCell: {
    // 自动化组行标题后的展开箭头:标题行的不收缩子项,长标题 / 多标签时标题组先收缩;
    // 自身即 44×44 点击区(图标居中),负左外边距吃掉部分行内间距,让图标视觉上贴近标题。
    alignItems: 'center',
    flexShrink: 0,
    height: GROUP_CHEVRON_HIT_SIZE,
    justifyContent: 'center',
    marginLeft: -12,
    width: GROUP_CHEVRON_HIT_SIZE,
  },
  sessionTitleRowGroupHit: {
    // 组行标题行撑到 44 给箭头热区,上下负外边距抵消,行内布局仍按 sessionTitleRow 高度排。
    height: GROUP_CHEVRON_HIT_SIZE,
    marginVertical: -(GROUP_CHEVRON_HIT_SIZE - SESSION_TITLE_ROW_HEIGHT) / 2,
  },
  sessionTitleClusterGroupHit: {
    // 组行标题组按内容宽度、可收缩,让箭头紧跟其后;右侧余量交给 sessionTitleSpacer。
    flex: 0,
    flexShrink: 1,
  },
  sessionTitleSpacer: {
    flex: 1,
  },

  // 右侧状态槽:18×18 定位槽把点与 spinner 居中到同一锚点;
  // 双行列表 / 置顶卡片落在预览行右下角,单行模式留在标题行尾替代任务信息。
  // 点 10px(桌面 size-2=8px,手机屏幕密度高、观看距离远,放大一档保证可辨识,
  // 2026-07 产品模拟器实测拍板)。
  sessionRightStatusCell: {
    alignItems: 'center',
    flexShrink: 0,
    height: 18,
    justifyContent: 'center',
    width: 18,
  },
  sessionRightDot: {
    borderRadius: radius.pill, // 10x10 圆点:pill 钳制为半径 5,与原字面量视觉一致
    flexShrink: 0,
    height: 10,
    width: 10,
  },

  sessionSourceLabel: {
    color: colors.textTertiary,
    flexShrink: 1,
    fontSize: typeScale.caption,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.body,
    maxWidth: '42%',
    minWidth: 0,
  },

  sharedRoleSlot: {
    alignItems: 'center',
    justifyContent: 'flex-start',
    paddingTop: 19,
    width: iconSize.action,
  },
  sharedRoleSlotSingleLine: {
    justifyContent: 'center',
    paddingTop: 0,
  },
  selectionMark: {
    alignItems: 'center',
    alignSelf: 'center',
    borderColor: colors.borderStrong,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    height: 22,
    justifyContent: 'center',
    width: 22,
  },
  selectionMarkSelected: {
    backgroundColor: colors.surfaceChip,
    borderColor: colors.textPrimary,
  },
  selectionMarkText: {
    color: colors.textPrimary,
    fontSize: typeScale.caption,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.caption,
  },
});
