import { DimmingReadingRow, HomeReadingRow } from './HomeReadingRow';
import { getColdStartScope, putColdStartValue } from './mobileColdStartCache';
import { homeDeviceRosterPublisher, type HomeDeviceRosterState } from './homeDeviceRosterPublisher';
import { buildRecentWorkspaceOptions } from './newSession';
import { WallpaperBackdrop } from '@/theme/WallpaperBackdrop';
import { useWallpaper, WallpaperContext, wallpaperRaisedFill, wallpaperReadingSurface, withReadingWallpaper, type WallpaperScope } from '@/theme/wallpaper';
import { useOrcaQuestionRows } from './useOrcaQuestionRows';
import { ProjectPickerIcon } from './ProjectPickerIcon';
import { ProjectSettingsSheet } from './ProjectSettingsSheet';
import { matchesPluginSessionSource, type PluginSessionFilter } from '@cindy/maker-shared/mcp-apps';
import { mobileAgentNetRequiresEncryption } from '@/device-link/agentNetPreferences';
import { useProjectArchiveAction } from './useProjectArchiveAction';
import { useStableHomeSections, type HomeDisplayOrder } from './homeStableOrder';
import { getEffectiveAppState, getSceneAppState, subscribeAppForegroundState, subscribeSceneAppState } from '@/platform/appForegroundState';
import { playHaptic } from '@/platform/haptics';
import { TaskSnoozeSheet } from './TaskSnoozeSheet';
import { useHomePopupState } from './homePopupState';
import { TaskInboxClearedState, randomClearedMood } from './TaskInboxClearedState';
import { taskInboxWakeAt } from '@cindy/maker-shared/live-task-priority';
import { buildInboxHomeSections } from './homeSections';
import { startSessionOpen } from '@/debug/sessionOpen';
import { recordHomeRowRender } from '@/debug/jankMetrics';
import { taskListSessionTarget } from './sessionDrawerNavigation';
import {
  collectVisibleHomeSessionItems,
  type SidebarSessionRemovalBridge,
} from './sessionRemovalNavigation';
import type { ViewInstance } from 'react-native';
import { useTaskListNavigation } from './useTaskListNavigation';
import { useCloudCompanionHome } from '@/chat/useCloudCompanion';
import { cloudCompanionRows } from '@/chat/cloudCompanion';
import { normalizeTaskTeammateSelection, taskCreatorTeammateKey, taskTeammateOptions } from './teammateTaskSource';
import { buildInitialTeammateTaskSessions, readTeammateTasks } from './readTeammateTasks';
import { EarlierTasksFooter } from './EarlierTasksFooter';
import { firstRemoteTaskPage, type RemoteTaskPages } from './remoteTaskPages';
import { deviceDisplayName } from '@/device-link/deviceName';
import { MountOnFirstOpen } from './MountOnFirstOpen';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { getActiveSelfHostedRelay, getSelfHostedRelayRouteGeneration, subscribeSelfHostedRelayRoute } from '@/device-link/selfHostedRelayRouting';
import { TaskTagDots } from '@/session/TaskTags';
import { ResidentHomeList, useResidentHomeList } from './ResidentHomeList';
import { HomeNewTaskButton } from './HomeNewTaskButton';
import { SwipeableProjectHeader } from './SwipeableProjectHeader';
import { SwipeableSectionHeader } from './SwipeableSectionHeader';
import { configureReorderDragPan, createDragOrHoldOptionsController } from './dragOrHoldOptions';
import { HomeSectionOptionsSheet, type HomeSectionOptionItem, type HomeSectionOptionsGroup } from './HomeSectionOptionsSheet';
import { PinnedOptionsSheet } from './PinnedOptionsSheet';
import { useRetainedHomeState, getHomeViewSession } from './homeViewSession';
import { collectHomeListSnapshot, HOME_SCHEDULE_INDEX_KEY } from './homeListSnapshot';
import { projectOrcaLeadInboxSignals } from './offlineInboxSignals';
import { rememberRecentTask } from './recentTasks';
import { homeListStyles, MobilePluginSessionCatalog, SESSION_ROW_LONG_PRESS_MS, SessionStatusMark, SessionStatusPulse, useMobilePluginSessionIdentity } from '@/session/HomeListVisuals';
import { homeSessionRowMetrics, type HomeSessionRowMetrics } from '@/session/homeSessionRowMetrics';
import { AnimationVisibilityProvider } from '@/hooks/useLoopingAnimation';
import { useOptionalHeaderHeight } from '@/session/useOptionalHeaderHeight';
import { rememberComposerEntry } from './composerMorph';
import type { ComposerMorphOrigin } from './composerGeometry';
import { RemoteTaskSuggestions } from '@/session/RemoteTaskSuggestions';
import { isTaskSuggestionsSyncPending, useRemoteTaskSuggestionsPresentation } from '@/session/useRemoteTaskSuggestionsPresentation';
import { useAwaitingFirstListSync } from '@/session/useAwaitingFirstListSync';
import { inboxFooterKind, resolveHomeFooterHints, showsTaskSuggestionsFooter } from '@/session/homeFooterHints';
import { countHomeSuggestionSessions, remoteTaskSuggestionsMode, type RemoteTaskSuggestionId } from '@/session/remoteTaskSuggestionsModel';
import { cacheRemoteResourceHome, readRemoteResourceSnapshot } from '@/device-link/remoteResourceCache';
import { canBrowseMobileHomeDevice } from '@/session/mobileHome';
import { Stack, useFocusEffect, useIsFocused, useRouter } from 'expo-router';
import { HEADER_HIDDEN_OPTIONS } from '@/platform/stackScreenOptions';
import { useHandheldVoiceKey } from '@/handheld/handheldMode';
import { createContext, useContext, Fragment, memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type MutableRefObject, type ReactNode } from 'react';
import {
  ActivityIndicator,
  Alert,
  Animated,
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
import { OwnedSharedTasksContext } from './ownedSharedTasks';
import { splitSharedHomeGroup, type SharedHomeRole, type SharedHomeRow } from '@/session/sharedHomeGroup';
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
  MessagesSquare,
  Lock,
  Pin,
  PinOff,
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
import { useSidebarSessionId } from './sidebarSessionSelection';
import {
  HomeActiveSelectionProvider,
  isSessionRowActive,
  resolveSidebarActiveFill,
  useHighlightedHomeSessionId,
  useHomeActiveSelectionValue,
  type HomeActiveSelection,
} from './HomeActiveSelectionContext';
import { PendingOpenFill } from './PendingOpenFill';
import { cancelWaitingOpen, usePendingOpen, useShownSelection } from './pendingOpen';
import { isTaskListSession } from '@cindy/maker-shared/session-identity';
import {
  collectMobileGroupAssistantSessions,
  createMobileTeammateKeyResolver,
  collectMobileOrcaLeadFollowingKeys,
  groupAssistantSessionKeysOf,
  groupHomeTeammateTasks,
  mobileSessionIdentityKey,
  useStableTeammateTaskGrouping,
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
import { RecapTicket } from '@/recap/RecapTicket';
import { DrawerUsage } from '@/widgets/UsageDashboard';
import { useMobileVoiceFloatingTopInset } from '@/voice-call/mobileVoiceCallStore';
import { HomeDrawerEdgeContext } from './homeDrawerEdge';
import { useHomeDrawerPull } from './useHomeDrawerPull';
import { HomeChromeDrawer } from '@/session/HomeChromeDrawer';
import { promptTestFlightUpdate } from '@/update/useTestFlightUpdatePrompt';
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
import { floatingTopRow, sharedStatusRowTrailingReserve } from '@/platform/windowGeometry';
import { useBalancedTitle } from '@/platform/chrome/balancedTitle';
import { HomeSearchBar } from '@/session/HomeSearchBar';
import { HomeProjectMachineLabel, isHomeProjectMachineLabelVisible } from '@/session/HomeProjectMachineLabel';
import { HomeRemoteDeviceIcon } from '@/session/HomeRemoteDeviceIcon';
import { buildHomeProjectMachineIdentities, isHomeDeviceDisconnected, type HomeProjectMachineIdentity } from '@/session/homeProjectMachineIdentity';
import { LinkedMobileDeviceIcon } from '@/device-link/MobileDeviceIcon';
import {
  recordMobileDeviceIconMetadata,
} from '@/device-link/mobileDeviceIconStore';
import { resolveMobileRowIdentity } from './mobileRowIdentity';
import { DeviceSectionContextHeader } from './DeviceSectionContextHeader';
import { useSlowDeviceIds } from '@/device-link/useSlowDeviceIds';
import {
  HomeNativeStackHeader,
  usesNativeStackHeader,
} from '@/platform/chrome';
import {
  buildHomeDisplayPullDownActions,
  homeDisplayActionPatch,
  type HomeDisplayMenuState,
  type HomeDisplayPatch,
  homeFooterHintActionPatch,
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
import {
  applyHomeContentFilters,
  createOrcaLeadHomeVisibilityPredicate,
  filterSharedHomeRows,
} from '@/session/homeContentFilters';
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
import {
  useDeviceLinkConnectionReader,
  useDeviceLinkHomeState,
  useDeviceLinkPresenceBatchEffect,
} from '@/device-link/deviceLinkStateStore';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { refreshSharedTaskList } from '@/device-link/sharedTaskMembershipSignal';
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
  planRemoteHomeCollectionDiscovery,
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
import { AgentNetRefusalBanner } from '@/device-link/AgentNetRefusalBanner';
import { useMobileDeviceRejoin } from '@/device-link/deviceRejoin';
import { ConnectionNoticeOverlay, useDelayedConnectionNotice } from '@/components/ConnectionNoticeOverlay';
import { isBlockingConnectionIssue, isOptimisticConnectionError, resolveConnectionBannerVisibility, resolveConnectionBannerSyncActionVisibility, resolveHomeAppNotRunningDeviceId, resolveHomeConnectionFeedback, resolveHomeDeviceDisconnected, type HomeConnectionError, type HomeDeviceFailure } from '@/components/connectionBannerVisibility';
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
import { hydrateRemoteProjectAliases, refreshRemoteProjectAliases, remoteProjectAliasesSnapshot, useRemoteDeviceProjectAliasSnapshot, useRemoteProjectAliases } from '@/session/remoteProjectAliases';
import { setRemoteProjectNotificationsMuted } from '@/session/remoteProjectNotificationMute';
import { ProjectImportBanner } from '@/session/ProjectImportBanner';
import {
  refreshMobileProjectImports,
  subscribeMobileProjectImportCompletion,
} from '@/session/projectImportStore';
import {
  HOST_PROJECT_SETTINGS_VERSION_ASYNC_IMPORT,
  HOST_PROJECT_SETTINGS_VERSION_NOTIFICATIONS_MUTED,
  PROJECT_ALIASES_GET_CHANNEL,
  resolveProjectNotificationsMuted,
} from '@cindy/maker-shared/project-alias-sync';
import {
  buildMobileHomeFilterIndex,
  buildMobileHomePresentation,
  pinnedMobileProjects,
  excludeOrcaWorkerSessions,
  mobileHomeSessionItems,
  resolveMobileHomePrimaryDevice,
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
  applyHostPinnedOrder,
  controllerPinnedEntriesFromHost,
  fetchHostPinnedOrder,
  rememberRemotePinnedOrderStamp,
  startHostPinnedOrderLoad,
  subscribeRemotePinnedOrderChanged,
} from '@/session/remotePinnedOrder';
import {
  orcaLeadSessionKey,
} from '@cindy/maker-shared/orca-team';
import { collectOrcaLeadsWithRunningWorkers, createOrcaWorkerRunningReader } from '@/session/orcaLeadRunning';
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
  createPinnedOrderFetchFence,
  isHostPinnedOrderReachable,
  mergeMultiHostPinnedOrders,
  persistedPinnedOrderBase,
  pinnedEntryFromProjectKey,
  pinnedProjectKeyFromEntry,
  remapControllerPinnedOrderToHost,
  UNAVAILABLE_PINNED_ORDER_SNAPSHOT,
  type SyncedPinnedOrderSnapshot,
} from '@cindy/maker-shared/pinned-order-sync';
import {
  buildHomeSections,
  buildPinnedHomeSections,
  movePinnedEntry,
  orderedPinnedEntries,
  reorderPinnedEntryByDropIndex,
  homeRowsShareRenderData,
  homeRowBefore,
  isFolderHomeRow,
  type HomePinnedEntry,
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
import { useHomeDeviceSelectionCleanup, useHomeDeviceSelectionSync } from '@/session/useHomeDeviceSelectionSync';
import { homeNavigationOwner, useHomeMode } from '@/session/useHomeMode';
import {
  getCachedHomeListState,
  getHomeDeviceDirectoryScopeKey,
  getHomeDeviceDeletions,
  reconcileHomeDeviceDeletions,
  rememberHomeDisplayOrder,
  scheduleHomeListSnapshotPersist,
  subscribeHomeDeviceDeletions,
} from '@/session/mobileHomeListCache';
import { startBoundedStartupRead } from '@/session/mobileHomeStartup';
import {
  createHomeHydrateRerunTracker,
  diffHomeDeviceSyncScope,
  HomeDeviceSyncLimiter,
  isHomeDeviceSyncFailed,
  readHomeSessionList,
  resolveHomeDeviceSyncIds,
  runHomeDeviceSyncBatch,
  type HomeDeviceConnectionState,
} from '@/session/homeDeviceSync';
import { useHomeDeviceConnectionUpdates } from '@/session/useHomeDeviceConnectionUpdates';
import { isPeerAppNotRunningError } from '@cindy/maker-shared/device-link-contract';
import { releaseYieldingHome, useYieldToOpeningBody } from '@/session/homeYield';
import { createHomeListFreshness, planHomeListFocusReturn } from '@/session/homeListFreshness';
import { serializeNewSessionDeviceOptions } from '@/session/newSession';
import {
  buildRemoteSessionCardPreview,
  getRemoteSessionPreviewCollapse,
  inboxAutoRuns,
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
  useRemoteRunningStepVersion,
  useRemoteSessionRunningStep,
  useRemoteMessageVersion,
  useRemoteSessionMessagePreview,
  useRemoteHomeSessions,
  useSessionRunningOrStarting,
} from '@/session/remoteSessionStore';
import { mapContentEqual } from '@/utils/valueEquality';
import { useHomeDeviceModels } from './homeDeviceModels';
import { homeRowPropsEqual } from './homeRowPropsEqual';
import { useStableValue } from '@/utils/useStableValue';
import { useVisibleMemo } from '@/utils/useVisibleMemo';
import { useMinuteNow } from '@/utils/useMinuteNow';
import { automationGroupPreview } from '@/session/automationGroupPreview';
import {
  clearConfirmedScheduleRunReads,
  invalidateOfflineScheduleIndexFailureFor,
  invalidateRunningSessionScheduleEntries,
  invalidateScheduleIndexForDevice,
  isCurrentSessionScheduleIndex,
  archivedPageNeedsScheduleHistory,
  loadDeviceSessionScheduleIndex,
  replaceSessionScheduleIndexEntries,
  restoreSessionScheduleIndexEntries,
  scheduleIndexSessionIdsForDevice,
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
import {
  clearMobilePendingRemoteReadsForDevice,
  filterMobileScheduleIndexWithOptimisticReads,
  getAllOptimisticallyReadMobileRunIds,
  getMobileRemoteReadReplayVersion,
  reconcileMobileScheduleUnreadRuns,
  subscribeMobileRemoteReadReplay,
  subscribeMobileReplayedScheduleReads,
} from '@/session/remoteReadReplay';
import { useOfflineInboxReplayNotice } from './useOfflineInboxReplayNotice';
import { useSessionListActions } from '@/session/useSessionListActions';
import { useModalFadeLifecycle } from '@/session/useModalFadeLifecycle';
import type { RemoteSession } from '@/session/types';
import { useTheme, type ThemeColors } from '@/theme';
import { useReadingMultiplier } from '@/theme/ReadingScaleContext';
import { readingLayout, useReadingThemedStyles, type ReadingLayout } from '@/theme/useReadingStyles';
import { fontWeight, iconSize, iconStroke, lineHeight, motionDuration, navigationChrome, radius, spacing, typeScale } from '@/theme/tokens';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { useStableCallback } from '@/hooks/useStableCallback';
import { useNavigationReady } from '@/utils/useGuardedPush';
import { HomePullRefreshControl } from './HomePullRefreshControl';

const HOME_SEARCH_PULL_DISTANCE = 48;
const LIST_LIMIT = 200;
const HOME_DEVICE_HYDRATE_CONCURRENCY = 2;
const EMPTY_DEVICES: DeviceView[] = [];
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
export const PROJECT_PREVIEW_LIMIT = 5;
const PROJECT_CHILD_WINDOW_THRESHOLD = 20;
const PROJECT_CHILD_WINDOW_SIZE = 15;
const PROJECT_CHILD_WINDOW_OVERSCAN = 4;
const PROJECT_CHILD_WINDOW_SHIFT = 4;
const HOME_LIST_INITIAL_RENDER_COUNT = 12;
const HomeListCell = createDisclosureListCell();
const HOME_LIST_RENDER_BATCH_SIZE = 12;
const HOME_LIST_WINDOW_SIZE = 5;
const HOME_PROJECT_HEADER_HEIGHT = 56;
const HOME_AUTOMATION_VIEW_ALL_ROW_HEIGHT = 54;
const GROUP_CHEVRON_HIT_SIZE = 44;
const CINDY_LIST_GUTTER = 20;
const CINDY_LIST_FAB_BOTTOM = 45;
const HOME_HEADER_MIN_HEIGHT = 48;
const LEGACY_HOME_LIST_BOTTOM_RESERVE = 83;
const HOME_VIEW_ALL_INSET = 48;
const CONNECTION_ICON_BUTTON_SIZE = 28;
const AnimatedPressable = Animated.createAnimatedComponent(Pressable);

function showsHomeSessionScheduleIcon(item: RemoteSessionListItem, showAutomation: boolean): boolean {
  return showAutomation && (!!item.scheduleInfo || item.session.source === 'scheduler');
}

function useHomeSessionRowMetrics(): HomeSessionRowMetrics {
  const multiplier = useReadingMultiplier();
  return useMemo(() => homeSessionRowMetrics(readingLayout(multiplier)), [multiplier]);
}

function estimateHomeSessionRowHeight(
  item: RemoteSessionListItem,
  textMode: boolean,
  showAutomation: boolean,
  rows: HomeSessionRowMetrics,
): number {
  if (textMode) return rows.singleLineHeight;
  const running = remoteSessionStore.isSessionRunning(item.session.id)
    || item.scheduleInfo?.running === true
    || item.liveActivity?.phase === 'running';
  const hasPreview = item.automationGroup != null
    || showsHomeSessionScheduleIcon(item, showAutomation)
    || !!buildRemoteSessionCardPreview(item, { running })?.trim();
  return hasPreview ? rows.height : rows.singleLineHeight;
}

function resolveHomeAutomationPreview(group: RemoteAutomationSessionGroup, activeSessionId?: string) {
  const preview = getRemoteSessionPreviewCollapse(group.items, {
    limit: PROJECT_PREVIEW_LIMIT,
    isSessionRunning: (sessionId) => remoteSessionStore.isSessionRunning(sessionId),
  });
  if (!activeSessionId || preview.hiddenCount === 0 || preview.visibleItems.some((item) => item.session.id === activeSessionId)) {
    return preview;
  }
  const hiddenActiveRun = group.items.find((item) => item.session.id === activeSessionId);
  if (!hiddenActiveRun) return preview;
  const includedRuns = new Set([...preview.visibleItems, hiddenActiveRun]);
  return { ...preview, visibleItems: group.items.filter((item) => includedRuns.has(item)), hiddenCount: preview.hiddenCount - 1 };
}

function estimateHomeProjectChildHeight(
  item: RemoteSessionListItem,
  expandedAutomationGroups: ReadonlySet<string>,
  textMode: boolean,
  showAutomation: boolean,
  rows: HomeSessionRowMetrics,
  activeAutomationSessionId?: string,
): number {
  const rowHeight = estimateHomeSessionRowHeight(item, textMode, showAutomation, rows);
  const group = item.automationGroup;
  if (!group || !expandedAutomationGroups.has(group.key)) return rowHeight;
  const { visibleItems, hiddenCount } = resolveHomeAutomationPreview(group, activeAutomationSessionId);
  const childrenHeight = visibleItems.reduce(
    (height, child) => height + estimateHomeSessionRowHeight(child, textMode, showAutomation, rows),
    0,
  );
  return rowHeight
    + childrenHeight
    + (hiddenCount > 0 ? HOME_AUTOMATION_VIEW_ALL_ROW_HEIGHT : 0);
}

type RemoteListStatusFilter = Extract<RemoteSessionStatusFilter, 'active' | 'archived' | 'all'>;
type HomeSyncRequest = { visible?: boolean; merged?: boolean; afterStale?: boolean };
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
  visibleEntries: readonly HomePinnedEntry[];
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
  relayRouteGeneration: number;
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
  width?: number;
  currentSessionId?: string;
  highlightSidebarSelection?: boolean;
  yieldsToBody?: boolean;
  currentDeviceId?: string;
  currentBotId?: string;
  currentGroupId?: string;
  newSessionInSystemBar?: boolean;
  newSessionInHeader?: boolean;
  onSelectSession?: (item: RemoteSessionListItem) => boolean | void;
  runNavigation?: (action: () => boolean | void) => boolean | void;
  newSessionActionRef?: MutableRefObject<(() => void) | null>;
  sessionRemovalBridgeRef?: MutableRefObject<SidebarSessionRemovalBridge>;
}
const OrcaLeadRunningSessions = createContext<ReadonlySet<string>>(new Set());
export const HomeListViewportContext = createContext<{
  scrollY: SharedValue<number>;
  viewportHeight: number;
} | null>(null);

const HOME_FILTER_CLOCK_MS = 5 * 60 * 1000;
const PRIORITY_HOLD_AFTER_OPENING_MS = 600;
const NO_DEVICE_IDS: ReadonlySet<string> = new Set();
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
  const persistentColumn = sessionPaneLayout(useAdaptiveWindow()).persistent && props.width !== undefined;
  const yielding = useYieldToOpeningBody(Platform.OS === 'android' && persistentColumn && props.yieldsToBody === true);
  return <AnimationVisibilityProvider visible={screenFocused && props.active !== false}>
    <RemoteSessionStoreSubscriptionGate enabled={screenFocused && !yielding}>
        <HomeRosterProvider key={accountGeneration}>
          <HomeScreenContent {...props} yielding={yielding} />
        </HomeRosterProvider>
    </RemoteSessionStoreSubscriptionGate>
  </AnimationVisibilityProvider>;
}

function HomeScreenContent({ active = true, width, newSessionInSystemBar = false, newSessionInHeader = false, currentSessionId, currentDeviceId, currentBotId, currentGroupId, highlightSidebarSelection, onSelectSession, runNavigation, newSessionActionRef, sessionRemovalBridgeRef, yielding }: MobileHomeProps & { yielding: boolean }) {
  const { tasks: ownedSharedTasks, sessions: ownedSharedSessions } = useContext(OwnedSharedTasksContext);
  const HOME_LIST_SUBSCRIPTION_OWNER = `device-list:${useId()}`;
  const embedded = width !== undefined;
  const selectedWallpaper = useWallpaper(embedded ? 'effective' : 'app');
  const homeGeometry = useAdaptiveWindow();
  const residentList = useResidentHomeList(embedded);
  const teammatesSectionContext = useHomeTeammatesSectionContext();
  const [teammatesRefreshKey, setTeammatesRefreshKey] = useState(0);
  const rememberTask = rememberRecentTask;
  const viewSession = getHomeViewSession();
  const [restoredView] = useState(() => viewSession.has('preferencesHydrated'));
  const routeFocused = useIsFocused();
  const screenFocused = routeFocused;
  const network = useLocalNetworkStatus();
  const screenFocusedRef = useRef(screenFocused);
  screenFocusedRef.current = screenFocused;
  const styles = useHomeStyles(embedded ? 'effective' : 'app');
  const { colors, mode } = useTheme();
  const listWallpaper = useMemo(() => withReadingWallpaper(selectedWallpaper, mode), [selectedWallpaper, mode]);
  const paneReadingSurface = embedded && wallpaperReadingSurface(selectedWallpaper.selected, colors.surface, mode, selectedWallpaper.appearance);
  const { t, i18n: i18nInstance } = useTranslation();
  const { user: preferenceUser } = useAuth();
  const preferenceOwner = homeNavigationOwner(preferenceUser);
  const preferenceOwnerRef = useRef(preferenceOwner);
  preferenceOwnerRef.current = preferenceOwner;
  const saveHomeViewPreferences = useCallback((
    patch: Omit<HomeViewPreferencePatch, 'projectFilter' | 'teammateFilter' | 'pluginFilter' | 'selectedDeviceOwner' | 'selectedDeviceDirectory'> & {
      projectFilter?: HomeProjectFilter; teammateFilter?: HomeTeammateFilter; pluginFilter?: PluginSessionFilter;
    },
    filterMode: 'tasks' | 'inbox' = 'tasks',
  ) => {
    const owner = getMobileAuthOwner();
    const { projectFilter, teammateFilter, pluginFilter, ...rest } = patch;
    const stored: HomeViewPreferencePatch = { ...rest,
      ...(rest.selectedDevice === undefined ? {} : {
        selectedDeviceOwner: owner.accountKey,
        selectedDeviceDirectory: getHomeDeviceDirectoryScopeKey(owner.accountKey),
      }),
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
  const saveHomeCollapse = useCallback((patch: HomeCollapsePreferences) => {
    viewSession.write('collapseTouchedFields', [
      ...new Set([...viewSession.read<string[]>('collapseTouchedFields', []), ...Object.keys(patch)]),
    ]);
    void saveHomeCollapsePreferences(preferenceOwnerRef.current, patch).catch(() => undefined);
  }, [viewSession]);
  const [sharedCollapsed, setSharedCollapsed] = useRetainedHomeState(viewSession, 'sharedCollapsed', false,
    (next) => saveHomeCollapse({ sharedCollapsed: next }));
  const sidebarNavigation = embedded || sessionPaneLayout(homeGeometry).persistent;
  const guardedPush = useTaskListNavigation({ sidebar: sidebarNavigation, runNavigation });
  const navigationReady = useNavigationReady();
  const beginPendingOpen = usePendingOpen();
  const navigationHost = useRef({ onSelectSession, currentSessionId });
  navigationHost.current = { onSelectSession, currentSessionId };
  const router = useRouter();
  const { width: windowWidth, height: screenHeight } = useWindowDimensions();
  const screenWidth = width ?? windowWidth;
  const auth = useAuth();
  const { accountGeneration, deviceId: selfDeviceId, user } = auth;
  const homeCacheUserId = user?.id ?? '';
  const homeAuthOwner = useMemo(() => getMobileAuthOwner(), [accountGeneration]);
  const homeRelayRouteGeneration = useSyncExternalStore(
    subscribeSelfHostedRelayRoute,
    getSelfHostedRelayRouteGeneration,
  );
  const homeDeviceDirectoryScopeKey = getHomeDeviceDirectoryScopeKey(homeAuthOwner.accountKey);
  const homeDeviceDeletions = useSyncExternalStore(
    subscribeHomeDeviceDeletions,
    () => getHomeDeviceDeletions(homeDeviceDirectoryScopeKey),
  );
  const {
    getDeviceConnections,
    getPresenceAvailability,
    isDeviceConnectionSlow,
    getSubscriptionIdentity,
    invoke,
    readDeviceList,
    subscribe,
    unsubscribe,
  } = useDeviceLinkActions();
  const {
    availabilityVersion,
    connectionEpoch,
    connectionIssue,
    recoveringDeviceIds,
    rosterVersion,
    status,
  } = useDeviceLinkHomeState();
  const getConnectionState = useDeviceLinkConnectionReader();
  const availabilityPresenceVersion = availabilityVersion;
  const revokedDevices = useRevokedDevices();
  const sessions = useRemoteHomeSessions();
  const projectAliases = useRemoteProjectAliases();
  const syncInFlightRef = useRef<Promise<void> | null>(null);
  const syncQueuedRef = useRef<HomeSyncRequest | null>(null);
  const homeCacheDirectoryRef = useRef<ReadonlySet<string> | 'waiting' | null>('waiting');
  const pendingHomeCacheRestoreRef = useRef<(() => void) | null>(null);
  const loadHomeRef = useRef<(options?: HomeSyncRequest) => Promise<void>>(async () => undefined);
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
  const homeAccountGenerationRef = useRef(accountGeneration);
  homeAccountGenerationRef.current = accountGeneration;
  const scheduleIndexDeferRegistryRef = useRef(createScheduleIndexDeferRegistry());
  const scheduleEventVersionsRef = useRef(new Map<string, number>());
  const homeSyncTargetDeviceIdsRef = useRef(new Set<string>());
  const homeListOwnedDeviceIdsRef = useRef(new Set<string>());
  const homeSyncGenerationByDeviceRef = useRef(new Map<string, number>());
  const offlineReplayReadyDevicesRef = useRef(
    new Map<string, { accountGeneration: number; homeSyncGeneration: number }>(),
  );
  const homeHydrateInFlightByDeviceRef = useRef(new Map<string, HomeHydrateInFlightEntry>());
  const homeHydrateRerunTrackerRef = useRef(createHomeHydrateRerunTracker());
  const homeListFreshnessRef = useRef(createHomeListFreshness());
  const homeBlurredAtRef = useRef<number | null>(null);
  const homeFullReloadOnFocusRef = useRef<number | null>(null);
  const homeFullReloadSeqRef = useRef(0);
  const requestHomeFullReload = useCallback(() => {
    homeFullReloadOnFocusRef.current = ++homeFullReloadSeqRef.current;
  }, []);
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
  const deviceIdentityCachePersistReadyRef = useRef(false);
  const deviceIdentityCachePersistPendingRef = useRef(false);
  const presenceFreshnessRef = useRef(createPresenceFreshnessTracker());
  const lastPresenceSnapshotProcessedRef = useRef<PresenceSnapshot | null>(null);
  const lastPresenceBatchProcessedRef = useRef<readonly PresenceSnapshot[] | null>(null);
  const lastSyncedAtRef = useRef<number | null>(null);
  const [devices, setDevices] = useState<DeviceView[]>([]);
  const listedHomeDevices = useMemo(() => homeDeviceDeletions.size
    ? devices.filter(({ deviceId }) => !homeDeviceDeletions.has(deviceId))
    : devices, [devices, homeDeviceDeletions]);
  const [directoryAuthoritative, setDirectoryAuthoritative] = useState(false);
  const [deviceRosterState, setDeviceRosterState] = useState<HomeDeviceRosterState>('none');
  const deviceRosterStateRef = useRef<HomeDeviceRosterState>('none');
  deviceRosterStateRef.current = deviceRosterState;
  const [deviceIdentityCacheReady, setDeviceIdentityCacheReady] = useState(false);
  const [homeListCacheHydrated, setHomeListCacheHydrated] = useState(false);
  const [homeViewPreferencesHydrated, setHomeViewPreferencesHydrated] = useState(restoredView);
  const [refreshing, setRefreshing] = useState(false);
  const [homeAppActive, setHomeAppActive] = useState(() => getEffectiveAppState() === 'active');
  const [homeAppBackgrounded, setHomeAppBackgrounded] = useState(() => getEffectiveAppState() === 'background');
  const displayOrderScopeRef = useRef('');
  const [displayOrderSeed, setDisplayOrderSeed] = useState<HomeDisplayOrder | null>(null);
  const [displayOrderRevision, setDisplayOrderRevision] = useRetainedHomeState(viewSession, 'displayOrderRevision', 0);
  const resetDisplayOrder = useCallback(() => setDisplayOrderRevision(value => value + 1), [setDisplayOrderRevision]);
  const [error, setError] = useState<HomeConnectionError>(null);
  const [homeDirectoryRetryAttempt, setHomeDirectoryRetryAttempt] = useState(0);
  const [completeRosterRoute, setCompleteRosterRoute] = useState<number | null>(null);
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
    if (!(remainingMs > 0) || remaining <= 0 || (!authoritative && wasExpired)) {
      budget.expired = true;
      budget.timer = setTimeout(() => retireDirectoryBudget(token, owner), 0);
      return budget.token;
    }
    budget.timer = setTimeout(() => retireDirectoryBudget(token, owner), remaining);
    return budget.token;
  }, [accountGeneration, clearDirectoryBudget, retireDirectoryBudget]);
  useEffect(() => () => clearDirectoryBudget(), [clearDirectoryBudget]);
  const restoredSelectionUnvalidatedRef = useRef(false);
  const selection = useHomeDeviceSelectionSync({
    viewSession,
    preferenceOwnerRef,
    homeAuthOwner,
    homeCacheUserId,
    homeAccountGenerationRef,
    homeRelayRouteGeneration,
    homeDeviceDirectoryScopeKey,
    homeViewPreferencesHydrated,
    homeDeviceDeletions,
    restoredSelectionUnvalidatedRef,
  });
  const { selectedDeviceId, restoredDeviceName, selectedDeviceWriteSeqRef, selectDevice, applyInitialSelectedDevice } = selection;
  const [remoteHomeCollections, setRemoteHomeCollections] = useState<RemoteHomeCollection[]>([]);
  const [resourceCacheAccount, setResourceCacheAccount] = useState<number | null>(null);
  const remoteHomeCollectionsRef = useRef<RemoteHomeCollection[]>([]);
  remoteHomeCollectionsRef.current = remoteHomeCollections;
  const selectedDeviceIdRef = useRef<string | null>(selectedDeviceId);
  selectedDeviceIdRef.current = active ? selectedDeviceId : null;
  const [searchOpen, setSearchOpen] = useRetainedHomeState(viewSession, 'searchOpen', false);
  const [searchFilterOpen, setSearchFilterOpen] = useHomePopupState(false);
  const viewPrefsTouchedRef = useRef(false);
  const leftHomeForSessionRef = useRef(false);
  const [deviceMenuOpen, setDeviceMenuOpen] = useHomePopupState(false);
  const [chromeMenuOpen, setChromeMenuOpen] = useHomePopupState(false);
  const [accountSwitcherOpen, setAccountSwitcherOpen] = useHomePopupState(false);
  const [loggingOut, setLoggingOut] = useState(false);
  const pendingMenuActionRef = useRef<(() => void) | null>(null);
  const pendingAccountSwitcherActionRef = useRef<(() => void) | null>(null);
  const disclosure = useListDisclosureTransition();
  const runDisclosure = disclosure.run;
  const prepareListDisclosure = disclosure.prepare;
  const animateListChange = useCallback((apply: () => void) => runDisclosure(apply, { nested: true }), [runDisclosure]);
  const [replayNoticeSceneActive, setReplayNoticeSceneActive] = useState(() => getSceneAppState() === 'active');
  useEffect(() => {
    const subscription = subscribeSceneAppState(state => setReplayNoticeSceneActive(state === 'active'));
    setReplayNoticeSceneActive(getSceneAppState() === 'active');
    return () => subscription.remove();
  }, []);
  const replayNoticeVisible = active && screenFocused && replayNoticeSceneActive;
  const { report: reportReplayNotice, message: replayNotice } = useOfflineInboxReplayNotice(replayNoticeVisible);
  const scheduleIndexRef = useRef<ReadonlyMap<string, RemoteSessionScheduleInfo>>(new Map());
  const taskListModeRef = useRef<'tasks' | 'inbox'>('tasks');
  const unresponsiveDevicesRef = useRef<ReadonlySet<string>>(new Set());
  const orcaLeadFollowingKeysRef = useRef<ReadonlySet<string>>(new Set());
  const onSessionPinChangedRef = useRef<((session: RemoteSession, pinned: boolean) => void) | null>(null);
  const {
    snoozeSessionTarget, confirmSnooze, closeSnooze, handleSnoozeClosed,
    actionSheetSession,
    actionSheetContext,
    allowMenuAiRename, allowMenuFork, allowMenuMarkUnread, aiRenameBusy, generateAiRename,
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
    onInboxActivityChanged: session => reportReplayNotice({
      deviceId: session.canonicalDeviceId ?? session.deviceLinkDeviceId ?? '',
      sessionId: session.id,
      sessionTitle: session.title,
    }, 'new-activity'),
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
      remoteSessionStore.flushHomeList();
      setScheduleIndex((prev) => clearConfirmedScheduleRunReads(prev, sessionId, runIds));
    },
    onSessionPinChanged: (session, pinned) => {
      onSessionPinChangedRef.current?.(session, pinned);
    },
    getCachedUnreadRunIds: (sessionId) => scheduleIndexRef.current.get(sessionId)?.unreadRunIds ?? [],
  });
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
  const { projectFilter, teammateFilter, pluginFilter, vendorFilter, lastActivityFilter, hideAutomations = false, hideIm = false, hideTaskCreated = false, hideGroupChat = false,
    viewMode = 'list', taskInfoFields = DEFAULT_HOME_TASK_INFO_FIELDS } =
    { ...DEFAULT_HOME_FILTERS, ...(taskListMode === 'inbox' ? inboxFilters : taskFilters) };
  const { teammatesViewMode, setTeammatesViewMode, showCollapsedTeammateAvatars, setShowCollapsedTeammateAvatars,
    owner: footerHintOwner, hydrated: footerHintsHydrated, footerHintsReady, taskSuggestionFooterDismissed, inboxClearedHintHidden, setFooterHints } = useHomeMode(taskListMode);
  const footerHints = useMemo(() => resolveHomeFooterHints({
    platform: Platform.OS, owner: footerHintOwner, hydrated: footerHintsHydrated, ready: footerHintsReady,
    preferences: { taskSuggestionFooterDismissed, inboxClearedHintHidden },
  }), [footerHintOwner, footerHintsHydrated, footerHintsReady, inboxClearedHintHidden, taskSuggestionFooterDismissed]);
  const [hostProjectOrders, setHostProjectOrders] = useState<ReadonlyMap<string, SyncedProjectOrderSnapshot>>(() => new Map());
  const reloadHostProjectOrderRef = useRef<(() => Promise<void>) | null>(null);
  const projectOrderFetchFenceRef = useRef(createProjectOrderFetchFence());
  const [hostPinnedOrders, setHostPinnedOrders] = useState<ReadonlyMap<string, SyncedPinnedOrderSnapshot>>(() => new Map());
  const pinnedOrderFetchFenceRef = useRef(createPinnedOrderFetchFence());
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
  const [pinnedOptionsOpen, setPinnedOptionsOpen] = useHomePopupState(false);
  const [projectOptionsTarget, setProjectOptionsTarget] = useHomePopupState<{
    title: string;
    onNewTask(): void;
    onOpenProject(): void;
    onSearchProject(): void;
    onSettings?: () => void;
    pinAction?: {
      pinned: boolean;
      deviceId: string;
      hostEntryId: string;
    };
    muteAction?: {
      muted: boolean;
      deviceId: string;
      hostKey: string;
    };
    archiveAction?: 'archive' | 'unarchive';
    onArchiveProject?: () => void;
  } | null>(null);
  const { run: runProjectArchive } = useProjectArchiveAction();
  const pendingProjectOptionActionRef = useRef<(() => void) | null>(null);
  const [deviceOptionsTarget, setDeviceOptionsTarget] = useHomePopupState<{
    deviceId: string;
    title: string;
  } | null>(null);
  const pendingDeviceOptionActionRef = useRef<(() => void) | null>(null);
  const initialScrollOffset = useRef(viewSession.read<number>('scrollOffset', 0));
  const scrollRestored = useRef(initialScrollOffset.current === 0);
  const homeListRef = useRef<SectionList<HomeRow, HomeSection>>(null);
  const attachHomeList = useCallback((list: SectionList<HomeRow, HomeSection> | null) => {
    homeListRef.current = list;
    if (list && residentList.enabled && residentList.mounted?.current) scrollRestored.current = true;
  }, [residentList.enabled, residentList.mounted]);
  const listContentHeight = useRef(0);
  const listViewportHeight = useRef(0);
  const homeScrollY = useSharedValue(initialScrollOffset.current);
  const childViewport = useMemo(() => ({ scrollY: homeScrollY, viewportHeight: screenHeight }), [homeScrollY, screenHeight]);
  const [dialogueShowAll, setDialogueShowAll] = useRetainedHomeState(viewSession, 'dialogueShowAll', false);
  const [priorityHoldEpoch, setPriorityHoldEpoch] = useState(0);
  const priorityHoldTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const applyPriorityHoldAfterOpening = useCallback(() => {
    clearTimeout(priorityHoldTimerRef.current);
    priorityHoldTimerRef.current = setTimeout(
      () => setPriorityHoldEpoch((epoch) => epoch + 1), PRIORITY_HOLD_AFTER_OPENING_MS,
    );
  }, []);
  useEffect(() => () => clearTimeout(priorityHoldTimerRef.current), []);
  const [revokedTipDeviceId, setRevokedTipDeviceId] = useHomePopupState<string | null>(null);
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
  const [expandedAutomationGroups, setExpandedAutomationGroups] = useRetainedHomeState<string[]>(viewSession, 'expandedAutomationGroups', [],
    (next) => saveHomeCollapse({ expandedAutomationGroups: next }));
  const [rawDeviceConnectionStates, setDeviceConnectionStates] = useState<Record<string, HomeDeviceConnectionState>>({});
  const unresponsiveDevices = useUnresponsiveDevices();
  unresponsiveDevicesRef.current = unresponsiveDevices;
  const deviceConnectionStates = useMemo<Record<string, HomeDeviceConnectionState>>(() => {
    if (unresponsiveDevices.size === 0) return rawDeviceConnectionStates;
    const merged: Record<string, HomeDeviceConnectionState> = { ...rawDeviceConnectionStates };
    for (const deviceId of unresponsiveDevices) merged[deviceId] = 'failed';
    return merged;
  }, [rawDeviceConnectionStates, unresponsiveDevices]);
  const [scheduleIndex, setScheduleIndex] = useRetainedHomeState<Map<string, RemoteSessionScheduleInfo>>(viewSession, HOME_SCHEDULE_INDEX_KEY, () => new Map());
  scheduleIndexRef.current = scheduleIndex;
  const setScheduleIndexInBackground = useCallback((update: (current: Map<string, RemoteSessionScheduleInfo>) => Map<string, RemoteSessionScheduleInfo>) => {
    const generation = homeAccountGenerationRef.current;
    remoteSessionStore.updateWithHomeList(() => {
      if (homeAccountGenerationRef.current === generation) setScheduleIndex(update);
    });
  }, []);
  const scheduleMirrorInvalidations = useRemoteScheduleMirrorInvalidations();

  useLayoutEffect(() => {
    syncInFlightRef.current = null;
    syncQueuedRef.current = null;
    homeCacheDirectoryRef.current = 'waiting';
    pendingHomeCacheRestoreRef.current = null;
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
    setHostProjectOrders(new Map());
    setRevokedTipDeviceId(null);
    setRetryingDeviceIds(new Set());
    setProjectDrag(null);
    setPinnedDrag(null);
    setPinnedOptionsOpen(false);
    setProjectOptionsTarget(null);
    setDeviceOptionsTarget(null);
  }, [accountGeneration]);

  const updateDeviceConnectionState = useHomeDeviceConnectionUpdates(setDeviceConnectionStates, homeSyncTargetDeviceIdsRef);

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
    setError(null);
    if (homeListFilterRef.current === requestedListFilter) return;
    homeListFilterRef.current = requestedListFilter;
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

  const softInvalidateDeviceMirrors = useCallback((deviceIds: readonly string[]) => {
    const idSet = new Set(deviceIds);
    if (idSet.size === 0) return;
    const sessionIds = remoteSessionStore.getSessions()
      .filter((session) => !!session.deviceLinkDeviceId && idSet.has(session.deviceLinkDeviceId))
      .map((session) => session.id);
    for (const deviceId of idSet) invalidateScheduleIndexForDevice(deviceId);
    remoteScheduleEventStore.invalidateDeviceMirrors([...idSet]);
    remoteSessionStore.markDevicesOffline([...idSet]);
    setScheduleIndexInBackground((current) => invalidateRunningSessionScheduleEntries(current, sessionIds));
  }, []);

  const softInvalidateDeviceMirror = useCallback((deviceId: string) => {
    softInvalidateDeviceMirrors([deviceId]);
  }, [softInvalidateDeviceMirrors]);

  const markDeviceOffline = useCallback((deviceId: string) => {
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
      markAutomationTaskRead: async (targetDeviceId, session, expectedCompletionToken) => {
        const maker = createMobileMakerTransport({ deviceId: targetDeviceId, invoke });
        const archived = session.status === 'archived';
        if (sessionMayHaveScheduleRuns(targetDeviceId, session.id, session.source, archived)) {
          await markSessionScheduleRunsRead(maker, session.id, targetDeviceId, () => true, { archived });
        }
        await (expectedCompletionToken
          ? maker.clearSessionAttention(session.id, 'explicit', expectedCompletionToken)
          : maker.clearSessionAttention(session.id, 'explicit')
        ).catch((err: unknown) => {
          if (!isWorktreeChannelNotAllowedError(err)) throw err;
        });
      },
      notifyRejected: reportReplayNotice,
      notifySnoozeFailed: intent => reportReplayNotice(intent, 'snooze-failed'),
      requestReseed: targetDeviceId => remoteSessionStore.requestReseed(targetDeviceId),
    });
  }, [homeCacheUserId, invoke, isCurrentHomeSyncTarget, reportReplayNotice]);

  const refreshDeviceScheduleIndex = useCallback((
    deviceId: string,
    sessionIds: readonly string[],
    options?: { accountGeneration?: number; homeSyncGeneration?: number },
  ) => {
    const expectedAccountGeneration = options?.accountGeneration ?? accountGeneration;
    if (homeAccountGenerationRef.current !== expectedAccountGeneration) return;
    if (!homeSyncTargetDeviceIdsRef.current.has(deviceId)) return;
    const pendingSeq = markHomeScheduleIndexDirty(deviceId);
    if (!screenFocusedRef.current || getEffectiveAppState() !== 'active') return;
    const includeHistory = requestedListFilter === 'archived'
      && archivedPageNeedsScheduleHistory(deviceId, sessionIds, remoteSessionStore.getHomeSessions());
    const expectedHomeSyncGeneration = options?.homeSyncGeneration
      ?? homeSyncGenerationByDeviceRef.current.get(deviceId);
    if (
      expectedHomeSyncGeneration === undefined
      || !isCurrentHomeSyncTarget(deviceId, expectedHomeSyncGeneration)
    ) return;
    void homeDeviceSyncLimiterRef.current.run(async () => {
      if (
        !screenFocusedRef.current || getEffectiveAppState() !== 'active'
        || homeAccountGenerationRef.current !== expectedAccountGeneration
        || !isCurrentHomeSyncTarget(deviceId, expectedHomeSyncGeneration)
      ) return null;
      return loadDeviceSessionScheduleIndex(deviceId, invoke,
        () => screenFocusedRef.current && getEffectiveAppState() === 'active'
          && homeAccountGenerationRef.current === expectedAccountGeneration
          && isCurrentHomeSyncTarget(deviceId, expectedHomeSyncGeneration), includeHistory);
    })
      .then((nextIndex) => {
        if (!nextIndex) return;
        if (homeAccountGenerationRef.current !== expectedAccountGeneration) return;
        if (!isCurrentHomeSyncTarget(deviceId, expectedHomeSyncGeneration)) return;
        if (!isCurrentSessionScheduleIndex(deviceId, nextIndex, includeHistory)) return;
        const timings = remoteScheduleEventStore.getSnapshot(deviceId).scheduleTimings;
        reconcileMobileScheduleUnreadRuns(deviceId, nextIndex);
        setScheduleIndexInBackground((current) => replaceSessionScheduleIndexEntries(
          current,
          sessionIds,
          applyRemoteScheduleTimingsToIndex(nextIndex, timings),
        ));
        scheduleHomeListSnapshotPersist(homeCacheUserId, collectHomeListSnapshot, undefined, homeDeviceDirectoryScopeKey);
        if (homeScheduleIndexDirtyRef.current.get(deviceId) === pendingSeq) {
          homeScheduleIndexDirtyRef.current.delete(deviceId);
        }
      })
      .catch(() => {
      });
  }, [accountGeneration, homeCacheUserId, invoke, isCurrentHomeSyncTarget, markHomeScheduleIndexDirty, requestedListFilter]);

  const hydrateDeviceSessionsOnce = useCallback((
    device: DeviceView,
    expectedAccountGeneration: number,
    expectedHomeSyncGeneration: number,
    expectedRelayRouteGeneration: number,
  ): Promise<HydrateDeviceSessionsResult> => homeDeviceSyncLimiterRef.current.run(async () => {
    if (
      homeAccountGenerationRef.current !== expectedAccountGeneration
      || getSelfHostedRelayRouteGeneration() !== expectedRelayRouteGeneration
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
          || getSelfHostedRelayRouteGeneration() !== expectedRelayRouteGeneration
          || !isCurrentHomeSyncTarget(device.deviceId, expectedHomeSyncGeneration)
        ) throw new HomeSyncScopeSupersededError();
      };
      await withTransientRemoteRetry(async () => {
        assertCurrentScope();
        homeListOwnedDeviceIdsRef.current.add(device.deviceId);
        await subscribe(HOME_LIST_SUBSCRIPTION_OWNER, device.deviceId, ['sessions']);
        assertCurrentScope();
      });
      const [[list, sessionListMutationEpoch, listSubscription, pages], [activeSessions, activeSessionSnapshotEpoch]] =
        await runIndependentSnapshotReads([
          async () => {
            assertCurrentScope();
            const epoch = remoteSessionStore.captureDeviceSessionListMutationEpoch(device.deviceId);
            const listSubscription = getSubscriptionIdentity?.(device.deviceId, ['sessions']);
            const pages: RemoteTaskPages = { filter: requestedListFilter, cursors: [], legacy: false };
            const list = await readHomeSessionList(requestedListFilter, async status => {
              assertCurrentScope();
              const result = await invoke<unknown>(device.deviceId, 'local-db:sessions:list', [
                LIST_LIMIT,
                status,
                { includePinned: true, fresh: true, taskPage: true },
              ]);
              return firstRemoteTaskPage(result, status, pages, LIST_LIMIT);
            });
            assertCurrentScope();
            return [list, epoch, listSubscription, pages] as const;
          },
          async () => {
            assertCurrentScope();
            const epoch = remoteSessionStore.captureActiveSessionSnapshotEpoch();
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
        || getSelfHostedRelayRouteGeneration() !== expectedRelayRouteGeneration
        || !isCurrentHomeSyncTarget(device.deviceId, expectedHomeSyncGeneration)
      ) {
        return { failure: null, offline: false, superseded: true };
      }
      if (
        listSubscription !== getSubscriptionIdentity?.(device.deviceId, ['sessions'])
        || !remoteSessionStore.isDeviceSessionListMutationEpochCurrent(device.deviceId, sessionListMutationEpoch)
      ) {
        return {
          failure: null,
          needsRerun: true,
          offline: false,
          superseded: true,
        };
      }
      const rawList = list;
      const previousHomeSessions = remoteSessionStore.getHomeSessions();
      const { sessions: nextSessions, carriedTeammateIds } = buildInitialTeammateTaskSessions({
        deviceId: device.deviceId,
        sessions: rawList,
        previous: previousHomeSessions,
        status: requestedListFilter,
      });
      if (requestedListFilter !== 'archived' && cacheScopeAtStart === getColdStartScope()) {
        putColdStartValue('directories', device.deviceId, buildRecentWorkspaceOptions(nextSessions, device.deviceId, 6, remoteProjectAliasesSnapshot()));
      }
      remoteSessionStore.updateInBackground(() => remoteSessionStore.batch(() => {
        remoteSessionStore.setDeviceSessions(
          device.deviceId,
          device.name,
          nextSessions,
          { status: requestedListFilter, subscription: listSubscription },
          pages,
        );
        if (activeSessions !== null) {
          remoteSessionStore.setActiveSessionSnapshots(
            device.deviceId,
            activeSessions,
            activeSessionSnapshotEpoch,
          );
        }
      }));
      markHomeScheduleIndexDirty(device.deviceId);
      scheduleIndexDeferRegistryRef.current.schedule(device.deviceId, () => {
        void (async () => {
          while (syncInFlightRef.current) await syncInFlightRef.current;
          if (
            homeAccountGenerationRef.current !== expectedAccountGeneration
            || getSelfHostedRelayRouteGeneration() !== expectedRelayRouteGeneration
            || !isCurrentHomeSyncTarget(device.deviceId, expectedHomeSyncGeneration)
          ) return;
          refreshDeviceScheduleIndex(device.deviceId, nextSessions.map((session) => session.id), {
            accountGeneration: expectedAccountGeneration,
            homeSyncGeneration: expectedHomeSyncGeneration,
          });
        })();
      });
      const enrichmentMembershipEpoch = remoteSessionStore.captureDeviceSessionListMembershipEpoch(device.deviceId);
      const enrichmentMutationEpoch = remoteSessionStore.captureDeviceSessionListMutationEpoch(device.deviceId);
      homeListFreshnessRef.current.markFresh(
        device.deviceId,
        freshnessToken,
        nextSessions.length >= LIST_LIMIT ? enrichmentMembershipEpoch : null,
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
      scheduleHomeListSnapshotPersist(homeCacheUserId, collectHomeListSnapshot, undefined, homeDeviceDirectoryScopeKey);
      const enriched = await readTeammateTasks({
        invoke,
        deviceId: device.deviceId,
        deviceName: device.name,
        scope: JSON.stringify([expectedAccountGeneration, expectedHomeSyncGeneration, device.deviceId]),
        sessions: rawList,
        previous: previousHomeSessions,
        status: requestedListFilter,
        limit: LIST_LIMIT,
        current: () => homeAccountGenerationRef.current === expectedAccountGeneration
          && getSelfHostedRelayRouteGeneration() === expectedRelayRouteGeneration
          && isCurrentHomeSyncTarget(device.deviceId, expectedHomeSyncGeneration),
      });
      if (
        homeAccountGenerationRef.current !== expectedAccountGeneration
        || getSelfHostedRelayRouteGeneration() !== expectedRelayRouteGeneration
        || !isCurrentHomeSyncTarget(device.deviceId, expectedHomeSyncGeneration)
      ) {
        return { failure: null, offline: false, superseded: true };
      }
      if (remoteSessionStore.updateInBackground(() => remoteSessionStore.applyDeviceTeammateTaskEnrichment(
        device.deviceId,
        device.name,
        enriched,
        carriedTeammateIds,
        enrichmentMembershipEpoch,
        enrichmentMutationEpoch,
      ))) {
        scheduleHomeListSnapshotPersist(homeCacheUserId, collectHomeListSnapshot, undefined, homeDeviceDirectoryScopeKey);
      }
      return { failure: null, offline: false, superseded: false };
    } catch (err) {
      if (
        err instanceof HomeSyncScopeSupersededError
        || homeAccountGenerationRef.current !== expectedAccountGeneration
        || getSelfHostedRelayRouteGeneration() !== expectedRelayRouteGeneration
        || !isCurrentHomeSyncTarget(device.deviceId, expectedHomeSyncGeneration)
      ) {
        return { failure: null, offline: false, superseded: true };
      }
      const offline = isDeviceOfflineError(err);
      homeListFreshnessRef.current.invalidate(device.deviceId);
      if (offline) markDeviceOffline(device.deviceId);
      updateDeviceConnectionState(device.deviceId, isPeerAppNotRunningError(err) ? 'appNotRunning' : 'failed');
      return {
        failure: { deviceId: device.deviceId, deviceName: device.name, error: formatRemoteError(err) },
        offline,
        superseded: false,
      };
    }
  }, 'foreground'), [HOME_LIST_SUBSCRIPTION_OWNER, getSubscriptionIdentity, homeCacheUserId, homeDeviceDirectoryScopeKey, homeRelayRouteGeneration, invoke, isCurrentHomeSyncTarget, markDeviceOffline, markHomeScheduleIndexDirty, refreshDeviceScheduleIndex, requestedListFilter, subscribe, triggerOfflineInboxReplayForDevice, updateDeviceConnectionState]);

  const hydrateDeviceSessions = useCallback((
    device: DeviceView,
    expectedAccountGeneration = accountGeneration,
    options: { trailingIfInFlight?: boolean; mutationRerun?: boolean } = {},
  ): Promise<HydrateDeviceSessionsResult> => {
    const expectedHomeSyncGeneration = homeSyncGenerationByDeviceRef.current.get(device.deviceId);
    const expectedRelayRouteGeneration = homeRelayRouteGeneration;
    if (
      expectedHomeSyncGeneration === undefined
      || homeListFilterRef.current !== requestedListFilter
      || homeAccountGenerationRef.current !== expectedAccountGeneration
      || getSelfHostedRelayRouteGeneration() !== expectedRelayRouteGeneration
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
      && existing.relayRouteGeneration === expectedRelayRouteGeneration
    ) {
      existing.device = device;
      if (options.trailingIfInFlight) existing.rerunRequested = true;
      return existing.promise;
    }

    updateDeviceConnectionState(device.deviceId, 'syncing');
    const promise = hydrateDeviceSessionsOnce(
      device,
      expectedAccountGeneration,
      expectedHomeSyncGeneration,
      expectedRelayRouteGeneration,
    );
    const entry: HomeHydrateInFlightEntry = {
      accountGeneration: expectedAccountGeneration,
      device,
      homeSyncGeneration: expectedHomeSyncGeneration,
      relayRouteGeneration: expectedRelayRouteGeneration,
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
        || getSelfHostedRelayRouteGeneration() !== entry.relayRouteGeneration
        || !isCurrentHomeSyncTarget(device.deviceId, entry.homeSyncGeneration)
      ) {
        homeHydrateRerunTrackerRef.current.cancel(device.deviceId);
        return;
      }
      if (entry.rerunRequested) {
        void hydrateDeviceSessionsRef.current(entry.device, entry.accountGeneration);
        return;
      }
      const scheduled = homeHydrateRerunTrackerRef.current.scheduleMutationRerun(
        device.deviceId,
        () => {
          if (
            homeAccountGenerationRef.current !== entry.accountGeneration
            || getSelfHostedRelayRouteGeneration() !== entry.relayRouteGeneration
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
  }, [accountGeneration, homeRelayRouteGeneration, hydrateDeviceSessionsOnce, isCurrentHomeSyncTarget, requestedListFilter, updateDeviceConnectionState]);
  hydrateDeviceSessionsRef.current = hydrateDeviceSessions;

  const probeRevokedDeviceAccess = useCallback(async (
    deviceId: string,
    expectedAccountGeneration = accountGeneration,
  ): Promise<boolean> => {
    if (homeAccountGenerationRef.current !== expectedAccountGeneration) return false;
    try {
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

  const loadHome = useCallback(async (options: HomeSyncRequest = {}) => {
    const rosterVersionAtStart = rosterVersionRef.current;
    const accountGenerationAtStart = accountGeneration;
    const relayRouteGenerationAtStart = homeRelayRouteGeneration;
    const deletionScopeKey = homeDeviceDirectoryScopeKey;
    if (homeAccountGenerationRef.current !== accountGenerationAtStart) return;
    if (!deviceIdentityCacheReady) return;
    const visible = options.visible === true;
    if (visible) setRefreshing(true);
    if (syncInFlightRef.current) {
      syncQueuedRef.current = { ...options, merged: false };
      return syncInFlightRef.current.finally(() => {
        if (visible && homeAccountGenerationRef.current === accountGenerationAtStart) {
          setRefreshing(false);
        }
      });
    }

    const fullReloadRequestAtStart = homeFullReloadOnFocusRef.current;
    homeCacheDirectoryRef.current = null;
    const rawTask = (async () => {
      setError(null);
      const presenceEpochAtFetchStart = presenceFreshnessRef.current.epoch;
      const mergeFreshPresence = (list: readonly DeviceView[]) => mergeDeviceViewsWithFreshPresence(
        list,
        devicesRef.current,
        collectFreshPresenceDeviceIds(presenceFreshnessRef.current, presenceEpochAtFetchStart),
      );
      const directoryRequestedAt = { wall: Date.now(), mono: performance.now() };
      const deletionsAtRequestStart = getHomeDeviceDeletions(deletionScopeKey);
      const res = await withTransientRemoteRetry(
        () => {
          if (homeAccountGenerationRef.current !== accountGenerationAtStart) {
            throw new Error('Home account generation superseded');
          }
          return readDeviceList({ fresh: true });
        },
        { maxAttempts: 3 },
      ).catch((failure) => {
        if (homeAccountGenerationRef.current === accountGenerationAtStart
          && relayRouteGenerationAtStart === getSelfHostedRelayRouteGeneration()
          && rosterVersionRef.current === rosterVersionAtStart) {
          const retryable = isOptimisticConnectionError(formatRemoteError(failure));
          setHomeDirectoryRetryAttempt((attempt) => retryable ? attempt + 1 : 0);
        }
        throw failure;
      });
      if (homeAccountGenerationRef.current !== accountGenerationAtStart
        || relayRouteGenerationAtStart !== getSelfHostedRelayRouteGeneration()) return;
      if (rosterVersionRef.current !== rosterVersionAtStart) return;
      setHomeDirectoryRetryAttempt(0);
      if (!screenFocusedRef.current) return;
      const now = Date.now();
      const staleDirectory = res.stale === true;
      if (staleDirectory && options.merged) {
        syncQueuedRef.current ??= { visible: false, afterStale: true };
      }
      const directoryComplete = !staleDirectory && res.partial !== true;
      let budgetToken = 0;
      if (res.displayBudget) {
        budgetToken = armDirectoryBudget(directoryRequestedAt, res.displayBudget.remainingMs, res.stale !== true);
      }
      else clearDirectoryBudget();
      const budgetAllowsDisplay = budgetToken === 0
        || (directoryBudgetRef.current.token === budgetToken && !directoryBudgetRef.current.expired);
      if (!budgetAllowsDisplay) {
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
      if (directoryComplete && (res.accountDirectory === true
        || (getActiveSelfHostedRelay() !== null && res.encryptedOnly !== true && !mobileAgentNetRequiresEncryption()))) {
        reconcileHomeDeviceDeletions(deletionScopeKey, res.devices, deletionsAtRequestStart);
      }
      const keepDevice = ({ deviceId }: DeviceView) => !getHomeDeviceDeletions(deletionScopeKey).has(deviceId);
      const listedDevices = reconcileDeviceViews(res.devices.filter(keepDevice)).devices;
      const serverDevices = (staleDirectory
        ? mergeDeviceViewsForStaleDirectory(listedDevices, devicesRef.current)
        : mergeFreshPresence(listedDevices)).filter(keepDevice);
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
      devicesRef.current = serverDevices;
      const nextRosterState: HomeDeviceRosterState = directoryComplete ? 'complete' : 'partial';
      homeDeviceRosterPublisher.claim(accountGenerationAtStart, HOME_LIST_SUBSCRIPTION_OWNER);
      deviceRosterStateRef.current = nextRosterState;
      setCompleteRosterRoute(directoryComplete ? relayRouteGenerationAtStart : null);
      setDevices(serverDevices);
      setDirectoryAuthoritative(directoryComplete && res.accountDirectory === true);
      setDeviceRosterState(nextRosterState);
      setDeviceConnectionStates((current) => pruneHomeDeviceConnectionStates(
        current,
        new Set(availableRows.map((item) => item.device.deviceId)),
      ));
      const softInvalidateIds: string[] = [];
      for (const item of deviceRows) {
        const disposition = deviceMirrorCleanupDisposition(item.state);
        if (disposition === 'soft') softInvalidateIds.push(item.device.deviceId);
        if (disposition === 'hard') {
          invalidateScheduleIndexForDevice(item.device.deviceId);
          remoteScheduleEventStore.clearDevice(item.device.deviceId);
          remoteScheduleEventStore.clearDeviceMirrorInvalidation(item.device.deviceId);
          remoteSessionStore.removeDevice(item.device.deviceId);
          clearMobilePendingRemoteReadsForDevice(item.device.deviceId);
          void clearMobileOfflineInboxIntentsForDevice(homeCacheUserId, item.device.deviceId);
        }
      }
      if (softInvalidateIds.length > 0) softInvalidateDeviceMirrors(softInvalidateIds);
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
          clearMobilePendingRemoteReadsForDevice(deviceId);
          void clearMobileOfflineInboxIntentsForDevice(homeCacheUserId, deviceId);
        }
      }

      const failures: HomeDeviceFailure[] = [];
      const offlineDeviceIds = new Set<string>();
      const hydrateResults = await runHomeDeviceSyncBatch(syncRows, async (item) => {
        const result = await hydrateDeviceSessions(item.device, accountGenerationAtStart);
        return { deviceId: item.device.deviceId, result };
      }, HOME_DEVICE_HYDRATE_CONCURRENCY);
      if (relayRouteGenerationAtStart !== getSelfHostedRelayRouteGeneration()) return;
      for (const { deviceId, result } of hydrateResults) {
        if (result.superseded || homeAccountGenerationRef.current !== accountGenerationAtStart) continue;
        if (result.failure) failures.push(result.failure);
        if (result.offline) {
          offlineDeviceIds.add(deviceId);
        } else if (!result.failure) {
          remoteScheduleEventStore.clearDeviceMirrorInvalidation(deviceId);
          invalidateOfflineScheduleIndexFailureFor(deviceId);
        }
      }
      if (homeAccountGenerationRef.current !== accountGenerationAtStart
        || relayRouteGenerationAtStart !== getSelfHostedRelayRouteGeneration()
        || rosterVersionRef.current !== rosterVersionAtStart) return;

      const nextDevices = reconcileDeviceViews(
        mergeFreshPresence(markDeviceViewsOffline(serverDevices, offlineDeviceIds)).filter(keepDevice),
      ).devices;
      const finalBudgetAllowsDisplay = budgetToken === 0
        || (directoryBudgetRef.current.token === budgetToken && !directoryBudgetRef.current.expired);
      if (finalBudgetAllowsDisplay) {
        devicesRef.current = nextDevices;
        if (screenFocusedRef.current) {
          homeDeviceRosterPublisher.claim(accountGenerationAtStart, HOME_LIST_SUBSCRIPTION_OWNER);
        }
        setDevices(nextDevices);
        if (directoryComplete && res.accountDirectory === true) {
          homeCacheDirectoryRef.current = new Set(listedDevices.map(device => device.deviceId));
        }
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
      scheduleHomeListSnapshotPersist(homeCacheUserId, collectHomeListSnapshot, undefined, deletionScopeKey);
    })();

    const task = rawTask
      .catch((err) => {
        if (homeAccountGenerationRef.current !== accountGenerationAtStart
          || relayRouteGenerationAtStart !== getSelfHostedRelayRouteGeneration()) return;
        setError(formatRemoteError(err));
      })
      .finally(() => {
        if (syncInFlightRef.current !== task) return;
        syncInFlightRef.current = null;
        const queued = syncQueuedRef.current;
        if (queued) {
          syncQueuedRef.current = null;
          const left = !screenFocusedRef.current || homeAccountGenerationRef.current !== accountGenerationAtStart;
          if (!queued.afterStale || !left) void loadHomeRef.current(queued);
        }
        if (!syncInFlightRef.current) {
          const restore = pendingHomeCacheRestoreRef.current;
          pendingHomeCacheRestoreRef.current = null;
          restore?.();
        }
      });

    syncInFlightRef.current = task;
    return task.finally(() => {
      if (visible && homeAccountGenerationRef.current === accountGenerationAtStart) setRefreshing(false);
    });
  }, [HOME_LIST_SUBSCRIPTION_OWNER, accountGeneration, armDirectoryBudget, clearDirectoryBudget, readDeviceList, deviceIdentityCacheReady,
    homeCacheUserId, homeDeviceDirectoryScopeKey, homeRelayRouteGeneration, hydrateDeviceSessions, reconcileDeviceViews, reconcileHomeDeviceSyncScope,
    revokedDevices, softInvalidateDeviceMirror]);
  const [homeCollectionsRefreshNonce, setHomeCollectionsRefreshNonce] = useState(0);
  const validatedHomeCollectionsRef = useRef<{ key: string; at: Map<string, number> }>({
    key: '',
    at: new Map(),
  });
  const homeRoster = teammatesSectionContext.shared;
  const refreshHome = useCallback(() => {
    const owner = accountGeneration;
    const scope = displayOrderScopeRef.current;
    validatedHomeCollectionsRef.current = { key: '', at: new Map() };
    setHomeCollectionsRefreshNonce((nonce) => nonce + 1);
    refreshSharedTaskList();
    const completion = loadHome({ visible: true }).then(async () => {
      while (syncInFlightRef.current) await syncInFlightRef.current;
      if (homeAccountGenerationRef.current !== owner || displayOrderScopeRef.current !== scope) return;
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

  useEffect(() => {
    const expectedAccountGeneration = accountGeneration;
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
    const owner = getMobileAuthOwner();
    const route = getSelfHostedRelayRouteGeneration();
    const roster = rosterVersionRef.current;
    const sameScope = () => homeAccountGenerationRef.current === expectedAccountGeneration
      && isMobileAuthOwnerCurrent(owner) && route === getSelfHostedRelayRouteGeneration()
      && roster === rosterVersionRef.current;
    const read = startBoundedStartupRead(
      getCachedHomeListState(homeCacheUserId, homeDeviceDirectoryScopeKey),
      { devices: [], displayOrder: null },
    );
    const applySnapshot = (snapshot: Awaited<ReturnType<typeof getCachedHomeListState>>, late: boolean) => {
      if (cancelled || !sameScope()) return;
      const directory = homeCacheDirectoryRef.current;
      const allowed = new Map<string, string>();
      if (late) {
        if (syncInFlightRef.current || directory === 'waiting') {
          pendingHomeCacheRestoreRef.current = () => applySnapshot(snapshot, true);
          return;
        }
        if (!directory || deviceRosterStateRef.current !== 'complete'
          || !homeDeviceRosterPublisher.canPublish(expectedAccountGeneration, HOME_LIST_SUBSCRIPTION_OWNER,
            deviceRosterStateRef.current, devicesRef.current.length).publishIdentity
          || observeDirectoryBudgetExpiry(directoryBudgetRef.current)) return;
        for (const item of toDeviceListItems(devicesRef.current, Date.now(), revokedDevicesStore.getSnapshot())) {
          if (directory.has(item.device.deviceId) && (item.canOpen || deviceMirrorCleanupDisposition(item.state) === 'soft')) {
            allowed.set(item.device.deviceId, item.device.name);
          }
        }
      } else {
        setDisplayOrderSeed(snapshot.displayOrder);
      }
      let restored = false;
      for (const device of snapshot.devices) {
        const name = late ? allowed.get(device.deviceId) : device.deviceName;
        if (name === undefined) continue;
        const added = remoteSessionStore.hydrateDeviceSessionsIfEmpty(
          device.deviceId,
          name,
          device.sessions,
          new Map(Object.entries(device.inboxSignals ?? {})),
        );
        if (added) setScheduleIndex((current) => restoreSessionScheduleIndexEntries(current, device.scheduleIndex));
        if (late && !added) continue;
        if (device.projectAliases) hydrateRemoteProjectAliases(homeCacheUserId, device.deviceId, device.projectAliases);
        restored ||= added;
      }
      if (late && restored) {
        scheduleHomeListSnapshotPersist(homeCacheUserId, collectHomeListSnapshot, undefined, homeDeviceDirectoryScopeKey);
      }
    };
    void read.initial
      .then((initial) => {
        if (!initial.timedOut) {
          applySnapshot(initial.value, homeCacheDirectoryRef.current !== 'waiting');
          return;
        }
        void read.completion.then((late) => {
          if (late.ok) applySnapshot(late.value, true);
        }).catch(() => undefined);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled && homeAccountGenerationRef.current === expectedAccountGeneration) {
          setHomeListCacheHydrated(true);
        }
      });
    return () => {
      cancelled = true;
      pendingHomeCacheRestoreRef.current = null;
      offOfflineIntents();
    };
  }, [HOME_LIST_SUBSCRIPTION_OWNER, accountGeneration, homeCacheUserId, homeDeviceDirectoryScopeKey, homeRelayRouteGeneration, triggerOfflineInboxReplayForDevice, updateDeviceConnectionState]);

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

  useEffect(() => {
    const expectedAccountGeneration = homeAccountGenerationRef.current;
    let cancelled = false;
    const read = startBoundedStartupRead<HomeViewPreferences | null>(
      readHomeViewPreferences(preferenceOwnerRef.current, homeAuthOwner.accountKey),
      null,
    );
    const expectedSelection = {
      relayRouteGeneration: getSelfHostedRelayRouteGeneration(),
      directoryScopeKey: homeDeviceDirectoryScopeKey,
      writeSeq: selectedDeviceWriteSeqRef.current,
    };
    const collapseRead = startBoundedStartupRead<HomeCollapsePreferences | null>(
      readHomeCollapsePreferences(preferenceOwnerRef.current),
      null,
    );
    const applyCollapse = (collapse: HomeCollapsePreferences | null) => {
      if (!collapse || restoredView) return;
      if (cancelled || homeAccountGenerationRef.current !== expectedAccountGeneration) return;
      const touched = viewSession.read<string[]>('collapseTouchedFields', []);
      for (const key of ['pinnedCollapsed', 'sharedCollapsed', 'collapsedProjectKeys', 'expandedAutomationGroups'] as const) {
        if (collapse[key] !== undefined && !touched.includes(key)) viewSession.write(key, collapse[key]);
      }
    };
    const applyPreferences = (preferences: HomeViewPreferences | null) => {
      if (!preferences || restoredView) return;
      if (cancelled || homeAccountGenerationRef.current !== expectedAccountGeneration) return;
      const { projectFilter, teammateFilter, pluginFilter, vendorFilter, lastActivityFilter, hideAutomations, hideIm, hideTaskCreated, hideGroupChat } = preferences;
      setTaskFilters(current => ({ projectFilter, teammateFilter, pluginFilter, vendorFilter, lastActivityFilter, hideAutomations, hideIm, hideTaskCreated, hideGroupChat,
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
      applyInitialSelectedDevice(preferences.selectedDevice, expectedSelection);
    };
    void collapseRead.initial.then((initial) => {
      applyCollapse(initial.value);
      if (initial.timedOut) void collapseRead.completion.then((late) => { if (late.ok) applyCollapse(late.value); });
    });
    void read.initial
      .then((initial) => {
        applyPreferences(initial.value);
        if (initial.timedOut) {
          void read.completion.then((late) => {
            if (late.ok) applyPreferences(late.value);
          });
        }
      })
      .finally(() => {
        if (!cancelled) { viewSession.write('preferencesHydrated', true); setHomeViewPreferencesHydrated(true); }
      });
    return () => {
      cancelled = true;
    };
  }, []);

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
    setScheduleIndexInBackground((current) => invalidateRunningSessionScheduleEntries(current, sessionIds));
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
      const sessionIds = scheduleIndexSessionIdsForDevice(remoteSessionStore.getSessions(), deviceId);
      if (snapshot.scheduleTimings.size > 0 && sessionIds.length > 0) {
        const deviceSessionSet = new Set(sessionIds);
        setScheduleIndexInBackground((current) => applyRemoteScheduleTimingsToIndex(
          current,
          snapshot.scheduleTimings,
          deviceSessionSet,
        ));
      }
      if (projection?.refresh.sessionIndex !== true && projection?.runPatch.status !== 'running') continue;
      const boundSessionId = projection.runPatch.sessionId;
      const scheduleOverflow = projection.event.type === 'unknown' && projection.event.rawType === 'resync';
      if (scheduleOverflow || (boundSessionId && !sessionIds.includes(boundSessionId))) {
        remoteSessionStore.requestReseed(deviceId);
        continue;
      }
      if (!screenFocusedRef.current) {
        markHomeScheduleIndexDirty(deviceId);
        continue;
      }
      refreshDeviceScheduleIndex(deviceId, sessionIds);
    }
  }), [refreshDeviceScheduleIndex]);

  useEffect(() => subscribeMobileReplayedScheduleReads(deviceId => {
    const sessionIds = scheduleIndexSessionIdsForDevice(remoteSessionStore.getSessions(), deviceId);
    if (sessionIds.length === 0) return;
    refreshDeviceScheduleIndex(deviceId, sessionIds);
  }), [refreshDeviceScheduleIndex]);

  const refreshHomeScheduleIndexes = useCallback((onlyDeviceIds?: ReadonlySet<string>) => {
    for (const device of devicesRef.current) {
      if (!homeSyncTargetDeviceIdsRef.current.has(device.deviceId)) continue;
      if (onlyDeviceIds && !onlyDeviceIds.has(device.deviceId)) continue;
      const sessionIds = scheduleIndexSessionIdsForDevice(remoteSessionStore.getSessions(), device.deviceId);
      if (sessionIds.length === 0) continue;
      refreshDeviceScheduleIndex(device.deviceId, sessionIds);
    }
  }, [refreshDeviceScheduleIndex]);

  const silentHomeSyncThisTickRef = useRef<{ loadHome: typeof loadHome; request: HomeSyncRequest } | null>(null);
  const startSilentHomeSync = useCallback(() => {
    const thisTick = silentHomeSyncThisTickRef.current;
    if (thisTick?.loadHome === loadHome) {
      thisTick.request.merged = true;
      return;
    }
    requestHomeFullReload();
    if (!screenFocusedRef.current) return;
    if (!deviceIdentityCacheReady || !homeListCacheHydrated || !homeViewPreferencesHydrated || yielding) return;
    const request: HomeSyncRequest = { visible: false };
    silentHomeSyncThisTickRef.current = { loadHome, request };
    queueMicrotask(() => { silentHomeSyncThisTickRef.current = null; });
    void loadHome(request);
  }, [deviceIdentityCacheReady, homeListCacheHydrated, homeViewPreferencesHydrated, loadHome, requestHomeFullReload, yielding]);

  const shouldRetryHomeDirectory = screenFocused && active && homeAppActive && status === 'online'
    && network !== 'unavailable' && !isBlockingConnectionIssue(connectionIssue)
    && homeDirectoryRetryAttempt > 0;
  useEffect(() => {
    if (!shouldRetryHomeDirectory) return;
    const retry = setTimeout(() => {
      if (!screenFocusedRef.current || getEffectiveAppState() !== 'active' || syncInFlightRef.current) return;
      startSilentHomeSync();
    }, 15_000 * 2 ** Math.min(homeDirectoryRetryAttempt - 1, 2));
    return () => clearTimeout(retry);
  }, [homeDirectoryRetryAttempt, shouldRetryHomeDirectory, startSilentHomeSync]);

  useEffect(() => {
    if (!screenFocused) homeBlurredAtRef.current = Date.now();
  }, [screenFocused]);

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

  useFocusEffect(
    useCallback(() => {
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
        deviceIds: homeSyncRowsRef.current.map((item) => item.device.deviceId)
          .filter((deviceId) => !getHomeDeviceDeletions(homeDeviceDirectoryScopeKey).has(deviceId)),
        freshness: homeListFreshnessRef.current,
        listMutationEpoch: (deviceId) => remoteSessionStore.captureDeviceSessionListMembershipEpoch(deviceId),
      });
      const scheduleDirty = new Set(homeScheduleIndexDirtyRef.current.keys());
      if (plan.kind === 'refill') {
        refillStaleHomeDevices(plan.deviceIds);
        if (scheduleDirty.size > 0) refreshHomeScheduleIndexes(scheduleDirty);
        return;
      }
      refreshHomeScheduleIndexes();
      startSilentHomeSync();
    }, [refillStaleHomeDevices, refreshHomeScheduleIndexes, startSilentHomeSync, accountGeneration, HOME_LIST_SUBSCRIPTION_OWNER, homeCacheUserId, homeDeviceDirectoryScopeKey]),
  );

  useFocusEffect(
    useCallback(() => () => {
      screenFocusedRef.current = false;
    }, []),
  );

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
    const state = getEffectiveAppState();
    setHomeAppActive(state === 'active');
    setHomeAppBackgrounded(state === 'background');
    startSilentHomeSync();
    const subscription = subscribeAppForegroundState((nextState) => {
      setHomeAppActive(nextState === 'active');
      setHomeAppBackgrounded(nextState === 'background');
      if (nextState === 'background') cancelWaitingOpen();
      if (nextState === 'background') homeListFreshnessRef.current.invalidateAll();
      if (nextState === 'background') validatedHomeCollectionsRef.current = { key: '', at: new Map() };
      if (nextState === 'active') remoteSessionStore.settleHomeListAfterResume();
      if (nextState === 'active') startSilentHomeSync();
    });
    return () => subscription.remove();
  }, [connectionEpoch, startSilentHomeSync]);

  const directoryBudget = directoryBudgetRef.current;
  const directoryBudgetObservedExpired = observeDirectoryBudgetExpiry(
    directoryBudget, Date.now(), performance.now(),
  );
  if (directoryBudgetObservedExpired) scheduleDirectoryBudgetRetirement(directoryBudget, retireDirectoryBudget);
  const visibleDevices = directoryBudgetObservedExpired ? EMPTY_DEVICES : listedHomeDevices;
  useEffect(() => {
    if (visibleDevices.length > 0) recordMobileDeviceIconMetadata(visibleDevices);
  }, [visibleDevices]);
  const deviceRows = useMemo(
    () => toDeviceListItems(visibleDevices, Date.now(), revokedDevices),
    [visibleDevices, i18nInstance.resolvedLanguage, revokedDevices],
  );
  const deviceModels = useHomeDeviceModels(deviceRows);
  useEffect(() => {
    const policy = homeDeviceRosterPublisher.canPublish(
      accountGeneration,
      HOME_LIST_SUBSCRIPTION_OWNER,
      deviceRosterState,
      listedHomeDevices.length,
    );
    remoteSessionStore.updateInBackground(() => remoteSessionStore.batch(() => {
      if (policy.publishIdentity) {
        remoteSessionStore.setDeviceIdentity(listedHomeDevices.map((device) => ({ deviceId: device.deviceId, name: device.name })));
      }
      if (policy.publishDirectory) {
        remoteSessionStore.setDeviceDirectory(
          listedHomeDevices.map((device) => ({
            deviceId: device.deviceId,
            name: device.name,
            online: device.online,
            isSelf: device.isSelf,
          })),
          directoryAuthoritative,
          { complete: deviceRosterState === 'complete' && !directoryBudgetObservedExpired },
        );
      }
      if (policy.publishSearchModels) remoteSessionStore.setConversationSearchDeviceModels(deviceModels);
    }));
  }, [HOME_LIST_SUBSCRIPTION_OWNER, accountGeneration, deviceModels, deviceRosterState, listedHomeDevices,
    directoryAuthoritative, directoryBudgetObservedExpired, screenFocused]);

  useDeviceLinkPresenceBatchEffect(
    deviceIdentityCacheReady,
    (lastPresenceSnapshot, lastPresenceBatch) => {
      if (!lastPresenceSnapshot) return;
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
        if (getHomeDeviceDeletions(homeDeviceDirectoryScopeKey).has(snap.deviceId)) continue;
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
    },
  );

  useEffect(() => {
    if (status !== 'online') return;
    if (!screenFocusedRef.current && deviceRosterStateRef.current === 'none') return;
    const revoked = revokedDevicesStore.getSnapshot();
    if (revoked.size === 0) return;
    void runHomeDeviceSyncBatch([...revoked], (deviceId) => (
      homeDeviceSyncLimiterRef.current.run(() => probeRevokedDeviceAccess(deviceId))
    ));
  }, [connectionEpoch, probeRevokedDeviceAccess, status]);

  useEffect(() => {
    if (revokedTipDeviceId && !revokedDevices.has(revokedTipDeviceId)) setRevokedTipDeviceId(null);
  }, [revokedDevices, revokedTipDeviceId]);

  const retryRevokedDevice = useCallback(async (deviceId: string) => {
    const expectedAccountGeneration = accountGeneration;
    const device = devicesRef.current.find((item) => item.deviceId === deviceId);
    if (!device) return;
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
      retryingDeviceIdsRef.current.delete(deviceId);
      setRetryingDeviceIds(new Set(retryingDeviceIdsRef.current));
    }
  }, [accountGeneration, probeRevokedDeviceAccess]);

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
    if (scrollRestored.current) viewSession.write('scrollOffset', Math.max(0, event.nativeEvent.contentOffset.y));
    const next = event.nativeEvent.contentOffset.y > 8;
    setHeaderFrosted((current) => (current === next ? current : next));
  }, [homeScrollY, viewSession]);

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
  const homeDeviceNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const device of visibleDevices) {
      map.set(device.deviceId, deviceDisplayName(device.deviceId, device.name));
    }
    return map;
  }, [visibleDevices]);
  const asyncImportDeviceIdsKey = useMemo(() => {
    if (status !== 'online') return '';
    return homeSyncDeviceIds
      .filter((id) => (projectAliases.get(id)?.settingsVersion ?? 0) >= HOST_PROJECT_SETTINGS_VERSION_ASYNC_IMPORT)
      .sort()
      .join(',');
  }, [homeSyncDeviceIds, projectAliases, status]);
  useEffect(() => {
    if (!asyncImportDeviceIdsKey) return;
    for (const id of asyncImportDeviceIdsKey.split(',')) {
      if (id) void refreshMobileProjectImports(id, invoke);
    }
  }, [asyncImportDeviceIdsKey, connectionEpoch, invoke]);
  useEffect(() => subscribeMobileProjectImportCompletion((event) => {
    const owner = getMobileAuthOwner();
    void refreshRemoteProjectAliases(
      event.deviceId,
      () => invoke(event.deviceId, PROJECT_ALIASES_GET_CHANNEL, [], { background: true }),
      () => isMobileAuthOwnerCurrent(owner),
      true,
    );
  }), [invoke]);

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
  const discoveryDevicesRef = useRef(deviceModels);
  discoveryDevicesRef.current = deviceModels;
  const discoveryDevicesKey = remoteResourceDiscoveryKey(deviceModels);
  const hasSyncedOnce = lastSyncedAt !== null;
  useEffect(() => {
    const discoveryDevices = discoveryDevicesRef.current;
    if (resourceCacheAccount !== accountGeneration || !homeListCacheHydrated || (discoveryDevices.length === 0 && !hasSyncedOnce)) return;
    if (!screenFocused || !active) return;
    const discoveryScopeKey = JSON.stringify([
      accountGeneration,
      connectionEpoch,
      discoveryDevicesKey,
      i18nInstance.language,
      homeCollectionsRefreshNonce,
    ]);
    if (validatedHomeCollectionsRef.current.key !== discoveryScopeKey) {
      validatedHomeCollectionsRef.current = { key: discoveryScopeKey, at: new Map() };
    }
    let controller: AbortController | undefined;
    const discover = () => {
      if (getEffectiveAppState() !== 'active' || (controller && !controller.signal.aborted)) return;
      if (validatedHomeCollectionsRef.current.key !== discoveryScopeKey) {
        validatedHomeCollectionsRef.current = { key: discoveryScopeKey, at: new Map() };
      }
      const previous = remoteHomeCollectionsRef.current;
      const targets = planRemoteHomeCollectionDiscovery(
        remoteResourceDiscoveryTargets(discoveryDevices, previous),
        previous,
        validatedHomeCollectionsRef.current.at,
        Date.now(),
      );
      if (targets === null) return;
      const current = new AbortController();
      controller = current;
      const isCurrent = () => !current.signal.aborted && homeAccountGenerationRef.current === accountGeneration;
      const publish = (
        collections: RemoteHomeCollection[],
        reply: { target: { deviceId: string } } | null,
      ) => {
        if (!isCurrent()) return;
        if (reply && validatedHomeCollectionsRef.current.key === discoveryScopeKey) {
          validatedHomeCollectionsRef.current.at.set(reply.target.deviceId, Date.now());
        }
        remoteHomeCollectionsRef.current = collections;
        setRemoteHomeCollections(collections);
        void cacheRemoteResourceHome(homeCacheUserId, collections);
      };
      void discoverRemoteHomeCollections(
        (deviceId, channel, args) => invoke(deviceId, channel, args, {
          background: true,
          preSend: () => {
            if (!isCurrent() || !screenFocusedRef.current || getEffectiveAppState() !== 'active'
              || !discoveryDevicesRef.current.some((device) => device.deviceId === deviceId && device.canOpen))
              throw new Error('Remote discovery superseded');
          },
        }),
        targets,
        i18nInstance.language,
        previous,
        publish,
        current.signal,
      ).catch(() => {
      });
    };
    discover();
    const subscription = subscribeAppForegroundState((state) => {
      if (state === 'active') discover();
      else {
        validatedHomeCollectionsRef.current = { key: '', at: new Map() };
        controller?.abort();
      }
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
    homeCollectionsRefreshNonce,
    discoveryDevicesKey,
    i18nInstance.language,
    invoke,
  ]);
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
  const searchVisible = searchOpen || !!searchQuery.trim();
  const openSearch = useCallback(() => setSearchOpen(true), [setSearchOpen]);
  const sidebarSessionId = useSidebarSessionId(currentSessionId ?? '', currentDeviceId ?? '',
    highlightSidebarSelection === true, shouldReplaceListWithSearchResults(searchQuery, indexedSearch.status));
  const activeSelection = useMemo<HomeActiveSelection>(() => ({
    highlightSidebarSelection,
    sessionId: sidebarSessionId || undefined,
    deviceId: currentDeviceId || undefined,
    botId: currentBotId || undefined,
    groupId: currentGroupId || undefined,
  }), [sidebarSessionId, currentDeviceId, currentBotId, currentGroupId, highlightSidebarSelection]);
  const normalizedSearchQuery = searchQuery.trim();
  const messageSearchVersion = useRemoteMessageVersion(normalizedSearchQuery.length > 0);
  const runningStepSearchVersion = useRemoteRunningStepVersion(normalizedSearchQuery.length > 0);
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
  useEffect(() => {
    const expectedAccountGeneration = accountGeneration;
    const ids = projectOrderDeviceIds;
    if (ids.length === 0) return undefined;
    let cancelled = false;
    const fence = createPinnedOrderFetchFence();
    pinnedOrderFetchFenceRef.current = fence;
    let pendingIds = ids;
    const loadAttempt = async () => {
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
          return fetchHostPinnedOrder(invoke, deviceId, expectedAccountGeneration, connectionEpoch);
        });
        return [deviceId, result] as const;
      });
      if (cancelled || homeAccountGenerationRef.current !== expectedAccountGeneration) return false;
      for (const [deviceId, result] of entries) {
        if (!fence.shouldApplyFetch(deviceId, tokens.get(deviceId) ?? 0)) continue;
        if (result.kind === 'ok') rememberRemotePinnedOrderStamp(deviceId, result.snapshot.ownerStamp);
      }
      setHostPinnedOrders((current) => {
        const next = new Map(current);
        for (const [deviceId, result] of entries) {
          if (!fence.shouldApplyFetch(deviceId, tokens.get(deviceId) ?? 0)) continue;
          if (result.kind === 'ok') next.set(deviceId, result.snapshot);
          else if (result.kind === 'unavailable') next.set(deviceId, UNAVAILABLE_PINNED_ORDER_SNAPSHOT);
        }
        return next;
      });
      pendingIds = entries.filter(([, result]) => result.kind === 'transient').map(([id]) => id);
      return pendingIds.length > 0;
    };
    const load = startHostPinnedOrderLoad(loadAttempt);
    const unsubscribe = subscribeRemotePinnedOrderChanged((deviceId, snapshot) => {
      if (
        cancelled
        || homeAccountGenerationRef.current !== expectedAccountGeneration
        || !ids.includes(deviceId)
      ) return;
      fence.noteLiveUpdate(deviceId);
      setHostPinnedOrders((current) => {
        const next = new Map(current);
        next.set(deviceId, snapshot);
        return next;
      });
    });
    return () => {
      cancelled = true;
      load.cancel();
      unsubscribe();
    };
  }, [accountGeneration, connectionEpoch, projectOrderDeviceIds, invoke]);
  const revokedTipDeviceName = useMemo(
    () => revokedTipDeviceId
      ? deviceModels.find((item) => item.deviceId === revokedTipDeviceId)?.name ?? t('devices.list.thisComputer')
      : null,
    [deviceModels, revokedTipDeviceId, t],
  );
  const messagePreviewIndexRaw = useMemo(() => {
    if (!normalizedSearchQuery) return new Map<string, string>();
    return remoteSessionStore.getSessionListMessagePreviewIndex(sessions);
  }, [messageSearchVersion, normalizedSearchQuery, sessions]);
  const messagePreviewIndex = useStableValue(messagePreviewIndexRaw, mapContentEqual);
  const liveActivityIndexRaw = useMemo(() => {
    const next = new Map<string, RemoteSessionLiveActivity>();
    for (const session of sessions) {
      const liveActivity = remoteSessionStore.isSessionStarting(session.id)
        ? null : remoteSessionStore.getSessionLiveActivity(session.id);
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
  }, [homeStatusVersion, runningStepSearchVersion, sessions]);
  const liveActivityIndex = useStableValue(liveActivityIndexRaw, mapContentEqual);
  const remoteReadReplayVersion = useSyncExternalStore(
    subscribeMobileRemoteReadReplay,
    getMobileRemoteReadReplayVersion,
  );
  const effectiveScheduleIndex = useMemo(() => {
    void remoteReadReplayVersion;
    return filterMobileScheduleIndexWithOptimisticReads(
      scheduleIndex,
      getAllOptimisticallyReadMobileRunIds(),
    );
  }, [scheduleIndex, remoteReadReplayVersion]);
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
        cloudTeammates.retiredBotIds,
      ),
    [teammatesSectionContext.shared?.roster.items, cloudTeammates.actors, cloudTeammates.deviceNames, cloudTeammates.retiredBotIds],
  );
  const visibleGroupRows = teammatesSectionContext.shared?.groups.items ?? [];
  const teammateKeyResolver = useMemo(
    () =>
      createMobileTeammateKeyResolver({
        teammates: visibleTeammateRows,
        cloudIds: cloudTeammateIds,
        cindyIds: cindyTeammateIds,
      }),
    [visibleTeammateRows, cloudTeammateIds, cindyTeammateIds],
  );
  const homeTeammateKey = useMemo(
    () => createHomeTeammateKey(teammateKeyResolver, cloudTeammateIds, cindyTeammateIds),
    [teammateKeyResolver, cloudTeammateIds, cindyTeammateIds],
  );
  const filterTick = useHomeFilterClock(lastActivityFilter !== 'all' && screenFocused);
  const leadGroupAssistantSessionKeys = useMemo<ReadonlySet<string>>(() => {
    if (effectiveTeammateFilter !== 'none' && !hideGroupChat) return EMPTY_STRING_SET;
    const eligible = sessions.filter((session) =>
      session.status !== 'deleted'
      && isTaskListSession(session)
      && !teammateKeyResolver.mainSessionKeys.has(mobileSessionIdentityKey(session)),
    );
    return collectMobileGroupAssistantSessions(
      eligible,
      visibleGroupRows,
      teammateKeyResolver.isExplicitPartnerSession,
    ).claimedByGroup;
  }, [effectiveTeammateFilter, hideGroupChat, sessions, teammateKeyResolver, visibleGroupRows]);
  const isOrcaLeadVisible = useMemo(() => createOrcaLeadHomeVisibilityPredicate({
    selectedDeviceId,
    filters: {
      hideAutomations,
      hideIm,
      hideTaskCreated,
      hideGroupChat,
      lastActivity: lastActivityFilter,
      projects: projectFilter,
      plugins: pluginFilter,
      teammates: effectiveTeammateFilter,
      vendor: vendorFilter,
    },
    nowMs: filterTick || Date.now(),
    ownedSharedSessions,
    teammateKey: homeTeammateKey,
    isGroupAssistantSession: (row) => leadGroupAssistantSessionKeys.has(mobileSessionIdentityKey(row)),
    readLiveActivity: (row) => liveActivityIndex.get(row.id) ?? remoteSessionStore.getSessionLiveActivity(row.id, row.deviceLinkDeviceId),
    readPendingInteractionCount: (row) => remoteSessionStore.getPendingInteractions(row.id, row.deviceLinkDeviceId).length,
    readScheduleInfo: (row) => effectiveScheduleIndex.get(row.id),
  }), [
    selectedDeviceId,
    hideAutomations,
    hideIm,
    hideTaskCreated,
    hideGroupChat,
    lastActivityFilter,
    projectFilter,
    pluginFilter,
    effectiveTeammateFilter,
    vendorFilter,
    filterTick,
    ownedSharedSessions,
    homeTeammateKey,
    leadGroupAssistantSessionKeys,
    liveActivityIndex,
    effectiveScheduleIndex,
  ]);
  const { pendingInteractionIndex, visibleWorkerIds, workerTargets } =
    useOrcaQuestionRows(sessions, homeStatusVersion, isOrcaLeadVisible);
  const homeAutoRuns = useCallback(
    (session: RemoteSession) => inboxAutoRuns(scheduleIndex.get(session.id)),
    [scheduleIndex],
  );
  const heldInboxSignals = remoteSessionStore.getOfflineInboxSignals();
  const offlineInboxSignals = useMemo(
    () => projectOrcaLeadInboxSignals(sessions, heldInboxSignals),
    [heldInboxSignals, sessions],
  );
  const orcaLeadFollowingKeysRaw = useMemo(
    () => collectMobileOrcaLeadFollowingKeys(
      sessions,
      id => scheduleIndex.get(id)?.hasActiveFollowUp === true,
      id => offlineInboxSignals.get(id)?.following === true,
    ),
    [offlineInboxSignals, sessions, scheduleIndex],
  );
  const orcaLeadFollowingKeys = useStableValue(
    orcaLeadFollowingKeysRaw,
    (a, b) => a.size === b.size && [...a].every((key) => b.has(key)),
  );
  orcaLeadFollowingKeysRef.current = orcaLeadFollowingKeys;
  const homeSessions = useMemo(() => excludeOrcaWorkerSessions(
    homeDeviceDeletions.size
      ? sessions.filter((session) => !homeDeviceDeletions.has(session.deviceLinkDeviceId ?? ''))
      : sessions,
    visibleWorkerIds,
  ), [homeDeviceDeletions, sessions, visibleWorkerIds]);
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
    return runHomePluginIconPrefetch(true);
  }, [homeIconsVisible, runHomePluginIconPrefetch, pluginInvalidationSignature]);
  const inboxMode = taskListMode === 'inbox';
  const listVisible = screenFocused && active;
  const displayedStatus = inboxMode ? 'all' : statusFilter;
  const listDeviceModels = useVisibleMemo(listVisible, () => deviceModels, [deviceModels]);
  const listScheduleIndex = useVisibleMemo(listVisible, () => effectiveScheduleIndex, [effectiveScheduleIndex]);
  const homeOptions = useMemo(
    () => ({
      projectAliases,
      devices: listDeviceModels,
      liveActivityIndex,
      messagePreviewIndex,
      pendingInteractionIndex,
      scheduleIndex: listScheduleIndex,
      searchQuery,
      selectedDeviceId,
      sessions: homeSessions,
      unnamedLabel: t('session.menu.unnamedTitle'),
    }),
    [listDeviceModels, liveActivityIndex, messagePreviewIndex, pendingInteractionIndex, listScheduleIndex, searchQuery, selectedDeviceId, homeSessions, t, projectAliases],
  );
  const home = useMemo(
    () => buildMobileHomePresentation({ ...homeOptions, inboxMode, statusFilter: displayedStatus }),
    [homeOptions, inboxMode, displayedStatus],
  );
  const taskModeProjects = () => (inboxMode
    ? buildMobileHomePresentation({ ...homeOptions, statusFilter }) : home
  ).projects.filter((project) => project.kind !== 'cindy-make');
  const projectFilterUniverse = useMemo(
    () => buildMobileHomeFilterIndex({
      inboxMode: taskListMode === 'inbox',
      projectAliases,
      devices: listDeviceModels,
      selectedDeviceId,
      sessions: homeSessions,
    }),
    [listDeviceModels, selectedDeviceId, homeSessions, t, projectAliases, taskListMode],
  );
  const hasDeviceGroups = home.deviceFilters.some(device => device.deviceId && canBrowseMobileHomeDevice(device));
  const groupByDevice = taskListMode === 'tasks' && groupDevice && hasDeviceGroups;
  const projectMachineIdentities = useMemo(
    () => buildHomeProjectMachineIdentities(home, {
      network, status, getPresenceAvailability, revokedDevices,
    }, groupByDevice),
    [home, groupByDevice, network, status, getPresenceAvailability, availabilityPresenceVersion, connectionEpoch, revokedDevices],
  );
  const disconnectedDeviceIds = useMemo(() => {
    const connection = { network, status, getPresenceAvailability, revokedDevices };
    const ids = new Set<string>();
    for (const { deviceId } of visibleDevices) {
      if (isHomeDeviceDisconnected(deviceId, connection)) ids.add(deviceId);
    }
    return ids;
  }, [visibleDevices, network, status, getPresenceAvailability, availabilityPresenceVersion, connectionEpoch, revokedDevices]);
  const visibleDeviceIds = useMemo(() => visibleDevices.map(({ deviceId }) => deviceId), [visibleDevices]);
  const unreachedDeviceIds = useSlowDeviceIds(visibleDeviceIds, isDeviceConnectionSlow);
  const slowDeviceIds = network === 'unavailable' || status !== 'online' ? NO_DEVICE_IDS : unreachedDeviceIds;
  const orcaLeadRunningIdsRaw = useMemo(
    () => collectOrcaLeadsWithRunningWorkers(sessions, createOrcaWorkerRunningReader(
      remoteSessionStore,
      (sessionId) => scheduleIndex.get(sessionId)?.running === true,
    )),
    [sessions, homeStatusVersion, scheduleIndex],
  );
  const orcaLeadRunningIds = useStableValue(
    orcaLeadRunningIdsRaw,
    (a, b) => a.size === b.size && [...a].every((id) => b.has(id)),
  );
  const runningSessionIdsRaw = useMemo(() => {
    const ids = new Set<string>();
    for (const session of homeSessions) {
      if (remoteSessionStore.isSessionRunningOrStarting(session.id)) ids.add(session.id);
      if (liveActivityIndex.get(session.id)?.phase === 'running') ids.add(session.id);
      if (scheduleIndex.get(session.id)?.running) ids.add(session.id);
    }
    return ids;
  }, [homeSessions, homeStatusVersion, liveActivityIndex, scheduleIndex]);
  const hasOwnRunningTasks = runningSessionIdsRaw.size > 0;
  const displayRunningSessionIdsRaw = useMemo(() => {
    if (orcaLeadRunningIds.size === 0) return runningSessionIdsRaw;
    const ids = new Set(runningSessionIdsRaw);
    for (const session of homeSessions) {
      if (orcaLeadRunningIds.has(session.id)) ids.add(session.id);
    }
    return ids;
  }, [homeSessions, orcaLeadRunningIds, runningSessionIdsRaw]);
  const runningSessionIds = useStableValue(
    displayRunningSessionIdsRaw,
    (a, b) => a.size === b.size && [...a].every((id) => b.has(id)),
  );
  const homePriorityItems = useMemo(
    () => mobileHomeSessionItems(home),
    [home],
  );
  const priorityContext = useVisibleMemo(
    listVisible,
    () => (taskListMode === 'inbox' ? collectInboxHomePriorityContext : collectHomePriorityContext)(
      homePriorityItems, runningSessionIds, homeViewedPriorityHold, offlineInboxSignals),
    [homePriorityItems, offlineInboxSignals, priorityHoldEpoch, runningSessionIds, taskListMode],
  );
  const priorityContextRef = useRef(priorityContext);
  priorityContextRef.current = priorityContext;
  const sortPriorityContext = sortBy === 'priority' ? priorityContext : undefined;
  useEffect(() => {
    if (!leftHomeForSessionRef.current) return;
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
  const sharedGroup = useMemo(() => splitSharedHomeGroup(home, ownedSharedTasks, {
    sessions: homeSessions, searchQuery, statusFilter: displayedStatus,
  }), [home, ownedSharedTasks, homeSessions, searchQuery, displayedStatus]);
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
  const teammateTaskGroupingRaw = useVisibleMemo(
    listVisible,
    () => {
      void homeStatusVersion;
      return groupHomeTeammateTasks({
        sessions: homeSessions,
        teammates: visibleTeammateRows,
        groups: visibleGroupRows,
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
          isFollowing: (session) => scheduleIndex.get(session.id)?.hasActiveFollowUp === true,
          getAutoRuns: homeAutoRuns,
          inboxContext: { projectAliases, orcaLeadFollowingKeys },
        },
        nowMs: inboxNow,
      });
    },
    [
      homeSessions,
      visibleTeammateRows,
      visibleGroupRows,
      cloudTeammateIds,
      cindyTeammateIds,
      runningSessionIds,
      liveActivityIndex,
      pendingInteractionIndex,
      onlineDeviceIds,
      scheduleIndex,
      homeAutoRuns,
      orcaLeadFollowingKeys,
      projectAliases,
      homeStatusVersion,
      inboxNow,
    ],
  );
  const teammateTaskGrouping = useStableTeammateTaskGrouping(teammateTaskGroupingRaw);
  const groupAssistantSessionKeysRaw = useMemo(() => groupAssistantSessionKeysOf({
    sessions: homeSessions,
    teammates: visibleTeammateRows,
    groups: visibleGroupRows,
    cloudIds: cloudTeammateIds,
    cindyIds: cindyTeammateIds,
  }), [homeSessions, visibleTeammateRows, visibleGroupRows, cloudTeammateIds, cindyTeammateIds]);
  const groupAssistantSessionKeys = useStableValue(groupAssistantSessionKeysRaw,
    (before, after) => before.size === after.size && [...before].every(key => after.has(key)));
  const isHomeGroupAssistant = useCallback((session: RemoteSession) =>
    groupAssistantSessionKeys.has(mobileSessionIdentityKey(session)), [groupAssistantSessionKeys]);
  const filterOwner = useMemo(() => getMobileAuthOwner(), [accountGeneration]);
  useLayoutEffect(() => {
    if (filterOwner.accountId !== user?.id) return;
    publishHomeTaskFilterMetadata(filterOwner, HOME_LIST_SUBSCRIPTION_OWNER, screenFocused && active, {
      ownedSharedSessions,
      teammateKey: homeTeammateKey,
      isGroupAssistant: isHomeGroupAssistant,
      scheduleIndex: effectiveScheduleIndex,
      autoRuns: homeAutoRuns,
    });
  }, [filterOwner, user?.id, HOME_LIST_SUBSCRIPTION_OWNER, screenFocused, active, ownedSharedSessions, homeTeammateKey, isHomeGroupAssistant, effectiveScheduleIndex, homeAutoRuns]);
  const contentFilters = useMemo<HomeContentFilters>(() => ({
    hideAutomations,
    hideIm,
    hideTaskCreated,
    hideGroupChat,
    lastActivity: lastActivityFilter,
    projects: projectFilter,
    plugins: pluginFilter,
    teammates: effectiveTeammateFilter,
    teammateKey: readItemSession(homeTeammateKey),
    isGroupAssistantSession: readItemSession(isHomeGroupAssistant),
    wasWaitingBeforeOffline: sessionId => offlineInboxSignals.get(sessionId)?.waiting === true,
    vendor: vendorFilter,
  }), [hideAutomations, hideIm, hideTaskCreated, hideGroupChat, lastActivityFilter, projectFilter, pluginFilter, effectiveTeammateFilter, homeTeammateKey, isHomeGroupAssistant, offlineInboxSignals, vendorFilter]);
  const filteredSharedRows = useMemo(
    () => filterSharedHomeRows(sharedGroup.rows, contentFilters, filterTick || Date.now()),
    [contentFilters, filterTick, sharedGroup.rows],
  );
  const sharedRows = shouldReplaceListWithSearchResults(searchQuery, indexedSearch.status)
    ? EMPTY_SHARED_ROWS
    : filteredSharedRows;
  const contentFilterCount = activeContentFilterCount(contentFilters);
  const filteredHome = useVisibleMemo(
    listVisible,
    () => applyHomeContentFilters(sharedGroup.home, contentFilters, filterTick || Date.now()),
    [contentFilters, filterTick, sharedGroup.home],
  );
  const teammatesSectionVisible = displayedStatus !== 'archived'
    && (indexedSearch.activeFilterCount === 0 || !shouldReplaceListWithSearchResults(searchQuery, indexedSearch.status));
  const hideTeammatesEmptyState =
    teammatesSectionVisible &&
    !searchQuery.trim() &&
    contentFilterCount === 0 &&
    effectiveTeammateFilter === 'all' &&
    (visibleTeammateRows.length > 0 || visibleGroupRows.length > 0);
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
  const homeForTaskList = filteredHome;
  useEffect(() => {
    if (!screenFocused) return;
    const now = Date.now();
    const next = Math.min(...homeSessions.map(session => taskInboxWakeAt(session, homeAutoRuns(session), inboxNow)));
    const timer = Number.isFinite(next) ? setTimeout(() => setInboxNow(Date.now()), Math.min(2_147_483_647, Math.max(1, next - now))) : undefined;
    return () => clearTimeout(timer);
  }, [homeSessions, screenFocused, inboxNow, homeAutoRuns]);
  useEffect(() => {
    const subscription = subscribeAppForegroundState(state => {
      if (state === 'active') remoteSessionStore.updateWithHomeList(() => setInboxNow(Date.now()));
    });
    return () => subscription.remove();
  }, []);
  const inboxCompletePreviewIds = remoteSessionStore.getInboxCompletePreviewIds();
  const inboxSectionsRaw = useVisibleMemo(
    listVisible,
    () => (taskListMode === 'inbox'
      ? buildInboxHomeSections(
          homeForTaskList,
          EMPTY_INBOX_COLLAPSED,
          priorityContext,
          inboxNow,
          orcaLeadFollowingKeys,
          projectAliases,
          inboxCompletePreviewIds,
        )
      : null),
    [taskListMode, homeForTaskList, priorityContext, inboxNow, orcaLeadFollowingKeys, projectAliases, inboxCompletePreviewIds],
  );
  const syncedPinnedOrder = useMemo(() => {
    const activeIds = selectedDeviceId ? [selectedDeviceId] : projectOrderDeviceIds;
    const remoteOrdersByDevice = new Map<string, readonly string[]>();
    const reachableRemoteDeviceIds: string[] = [];
    for (const deviceId of activeIds) {
      const snapshot = hostPinnedOrders.get(deviceId);
      if (!snapshot || !snapshot.available) continue;
      reachableRemoteDeviceIds.push(deviceId);
      remoteOrdersByDevice.set(deviceId, controllerPinnedEntriesFromHost(deviceId, snapshot));
    }
    if (reachableRemoteDeviceIds.length === 0) return [];
    const localPlain = pinnedOrder.map((entry) => {
      const sep = entry.indexOf('\0');
      return sep >= 0 ? entry.slice(0, sep) : entry;
    });
    return mergeMultiHostPinnedOrders({
      localOrder: localPlain,
      remoteOrdersByDevice,
      reachableRemoteDeviceIds,
      includeLocalEntries: false,
      selectedRemoteDeviceIds: activeIds,
    });
  }, [selectedDeviceId, projectOrderDeviceIds, hostPinnedOrders, pinnedOrder]);
  const pinnedProjectKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const entry of syncedPinnedOrder) {
      const projectKey = pinnedProjectKeyFromEntry(entry);
      if (projectKey) keys.add(projectKey);
    }
    return keys;
  }, [syncedPinnedOrder]);
  const pinnedProjectsForHome = useMemo(
    () => pinnedMobileProjects(homeForTaskList, pinnedProjectKeys, homeOptions),
    [homeForTaskList, pinnedProjectKeys, homeOptions],
  );
  const inboxPendingCount = inboxSectionsRaw?.find(section => section.key === 'inbox-inbox')?.data.length ?? 0;
  const sortedHomeSections = useVisibleMemo(
    listVisible,
    () => {
      if (inboxSectionsRaw) {
        return [
          ...buildPinnedHomeSections(homeForTaskList.pinned, pinnedCollapsed, {
            pinnedSort,
            pinnedOrder,
            pinnedProjects: pinnedProjectsForHome,
            syncedPinnedOrder,
            sortBy,
            priorityContext: sortPriorityContext,
          }),
          ...inboxSectionsRaw.map(section => inboxCollapsed.has(section.key) ? { ...section, data: [] } : section),
        ];
      }
      return buildHomeSections(homeForTaskList, groupByProject, pinnedCollapsed, {
        groupDevice: groupByDevice,
        pinnedSort,
        pinnedOrder,
        pinnedProjectKeys,
        pinnedProjects: pinnedProjectsForHome,
        syncedPinnedOrder,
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
    },
    [inboxSectionsRaw, inboxCollapsed, displayedManualProjectOrder, displayedProjectOrder,
      homeForTaskList, groupByDevice, pinnedSort, pinnedOrder, pinnedProjectKeys, pinnedProjectsForHome, syncedPinnedOrder,
      groupAutomation, groupIm, groupByProject, groupDialogue, pinnedCollapsed,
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
  const displayOrderScope = JSON.stringify([preferenceOwner, selectedDeviceId, taskListMode, groupDevice, groupByProject, groupDialogue, groupAutomation, groupIm,
    sortBy, statusFilter, projectFilter, teammateFilter, vendorFilter, lastActivityFilter, hideAutomations, hideIm, hideTaskCreated, hideGroupChat, searchQuery]);
  displayOrderScopeRef.current = displayOrderScope;
  useEffect(() => {
    if (homeListCacheHydrated && homeCacheUserId && remoteSessionStore.getSessions().length) {
      scheduleHomeListSnapshotPersist(homeCacheUserId, collectHomeListSnapshot, undefined, homeDeviceDirectoryScopeKey);
    }
  }, [homeListCacheHydrated, homeCacheUserId, homeDeviceDirectoryScopeKey, projectAliases]);
  const commitDisplayOrder = useCallback((order: HomeDisplayOrder) => {
    rememberHomeDisplayOrder(homeCacheUserId, order, homeDeviceDirectoryScopeKey);
    scheduleHomeListSnapshotPersist(homeCacheUserId, collectHomeListSnapshot, undefined, homeDeviceDirectoryScopeKey);
  }, [homeCacheUserId, homeDeviceDirectoryScopeKey]);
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
  const visibleProjectKeys = useMemo(
    () => sections.flatMap((section) => section.data)
      .filter((row): row is Extract<HomeRow, { kind: 'project' }> => row.kind === 'project')
      .map((row) => row.project.key),
    [sections],
  );
  if (displayedProjectOrder !== 'custom') visualProjectKeysRef.current = visibleProjectKeys;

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
  const { error: homeError, deviceRecovery: homeErrorRecovery } = resolveHomeConnectionFeedback(error, homeRecoveringDeviceIds, describeRemoteError);
  const appNotRunningDeviceId = resolveHomeAppNotRunningDeviceId(homeSyncDeviceIds, rawDeviceConnectionStates, unresponsiveDevices);
  const homeDeviceRecovery = homeErrorRecovery && appNotRunningDeviceId === null;
  const appNotRunningName = appNotRunningDeviceId && !selectedDeviceId ? homeDeviceNameMap.get(appNotRunningDeviceId) : null;
  const appNotRunningCopy = appNotRunningDeviceId
    ? `${t('deviceLink.remoteError.appNotRunning')}${appNotRunningName ? ` · ${appNotRunningName}` : ''}` : null;
  const connectionError = homeError ?? appNotRunningCopy;
  const initialHomeSettled = deviceIdentityCacheReady && lastSyncedAt !== null;
  const restoreListPosition = useCallback(() => {
    if (scrollRestored.current || !homeListCacheHydrated || !listViewportHeight.current) return;
    if (listContentHeight.current < initialScrollOffset.current + listViewportHeight.current && !initialHomeSettled) return;
    const responder = homeListRef.current?.getScrollResponder();
    if (!responder) return;
    responder.scrollTo({ y: initialScrollOffset.current, animated: false });
    scrollRestored.current = true;
  }, [homeListCacheHydrated, initialHomeSettled]);
  useEffect(() => { restoreListPosition(); }, [restoreListPosition, sections]);
  const homeListScopePending = homeListFilterChanged || isTaskSuggestionsSyncPending(
    homeSyncDeviceIds, homeListOwnedDeviceIdsRef.current, rawDeviceConnectionStates,
  );
  const initialHomeLoading = (!initialHomeSettled || homeListScopePending || indexedSearch.status === 'searching') && !connectionError;
  const initialHomeError = !!connectionError;
  const awaitingFirstListSync = useAwaitingFirstListSync({
    scope: JSON.stringify([accountGeneration, selectedDeviceId, requestedListFilter]),
    scopeChanging: homeListFilterChanged,
    deviceIds: homeSyncDeviceIds,
    ownedDeviceIds: homeListOwnedDeviceIdsRef.current,
    connectionStates: rawDeviceConnectionStates,
  });
  const inboxFooterLoading = (!initialHomeSettled || awaitingFirstListSync || indexedSearch.status === 'searching') && !connectionError;
  useHomeDeviceSelectionCleanup({
    selection, viewSession, homeAuthOwner, homeCacheUserId, homeDeviceDirectoryScopeKey,
    home, initialHomeSettled, listVisible, restoredSelectionUnvalidatedRef,
    completeRosterRoute: deviceRosterState === 'complete' && !directoryBudgetObservedExpired ? completeRosterRoute : null,
  });
  const activeConnectionIssue = status !== 'online' && isBlockingConnectionIssue(connectionIssue)
    ? connectionIssue
    : null;
  const networkUnavailable = network === 'unavailable';
  const rawAvatarConnection = useMemo(() => resolveHomeAvatarConnection(
    networkUnavailable, status, connectionIssue?.kind, deviceRows, getPresenceAvailability, getConnectionState,
  ), [networkUnavailable, status, connectionIssue?.kind, deviceRows, getPresenceAvailability, getConnectionState, availabilityVersion, connectionEpoch]);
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
  const homeRejoin = useMobileDeviceRejoin(networkUnavailable ? null : activeConnectionIssue);
  const selectedDeviceDisconnected = !networkUnavailable && status === 'online'
    && resolveHomeDeviceDisconnected(home.deviceFilters.map((device) => ({
      deviceId: device.deviceId,
      sessionCount: device.sessionCount,
      available: device.deviceId === null || getPresenceAvailability(device.deviceId) !== false,
    })), selectedDeviceId, false);
  const connectionSlow = !selectedDeviceDisconnected && slowDeviceIds.size > 0
    && (selectedDeviceId ? slowDeviceIds.has(selectedDeviceId)
      : !deviceRows.some(({ canOpen, device }) => canOpen && !slowDeviceIds.has(device.deviceId)));
  const healthCopy = connectionHealthCopy({
    network, status, issue: activeConnectionIssue,
    deviceDisconnected: selectedDeviceDisconnected,
    deviceSlow: connectionSlow,
    deviceUnresponsive: homeDeviceRecovery && homeDeviceUnresponsive,
  });
  const showConnectionRow = !networkUnavailable && (selectedDeviceDisconnected || connectionSlow || resolveConnectionBannerVisibility({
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
    : selectedDeviceDisconnected ? 'off' : homeDeviceRecovery || connectionSlow ? 'busy' : connectionError ? 'muted' : status === 'online' ? 'ready' : status === 'connecting' ? 'busy' : 'off';
  const connectionTitle = healthCopy?.title ?? (homeDeviceRecovery ? t('deviceLink.recovery.syncing')
    : connectionError ? t('devices.list.syncFailed') : homeConnectionTitle(status, t));
  const connectionCopy = healthCopy?.hint ?? (homeDeviceRecovery ? t('deviceLink.recovery.syncingHint') : connectionError);
  const connectionAppNotRunning = appNotRunningCopy !== null && connectionCopy === appNotRunningCopy;
  const emptyStateTitle = initialHomeError ? t('devices.list.syncFailed') : home.emptyTitle;
  const emptyStateCopy = initialHomeError
    ? (connectionAppNotRunning ? undefined : connectionError ?? t('devices.list.requestFailed')) : home.emptyCopy;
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
  const newSessionDisabled = !home.primaryDevice || (!initialHomeSettled && !hasOpenableLiveDevice);
  const taskSuggestionsDeviceId = selectedDeviceId ?? home.primaryDevice?.deviceId ?? undefined;
  const taskSuggestionsSyncing = isTaskSuggestionsSyncPending(
    homeSyncDeviceIds, homeListOwnedDeviceIdsRef.current, rawDeviceConnectionStates,
  );
  const taskSuggestionsCandidateMode = remoteTaskSuggestionsMode({
    sessionCount: countHomeSuggestionSessions(home,
      shouldReplaceListWithSearchResults(searchQuery, indexedSearch.status) ? searchResults : undefined),
    totalSessionCount: home.overview.all,
    hasSearchOrFilter: !!searchQuery.trim() || indexedSearch.activeFilterCount > 0 || (taskListMode === 'tasks' && statusFilter !== 'active')
      || contentFilterCount > 0,
    ready: status === 'online' && !activeConnectionIssue && !initialHomeLoading && !initialHomeError && !connectionError
      && indexedSearch.status !== 'searching' && !newSessionDisabled
      && deviceModels.some((device) => device.canOpen
        && !recoveringDeviceIds.has(device.deviceId)
        && !unresponsiveDevices.has(device.deviceId)
        && !isHomeDeviceSyncFailed(rawDeviceConnectionStates[device.deviceId])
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
  const newSessionEntryVisible = !showRemoteGuide && !taskSuggestionsPending && taskSuggestionsMode !== 'empty';
  const headerNewSession = newSessionInHeader && newSessionEntryVisible;
  const selectedDeviceLabel = useMemo(() => {
    if (!selectedDeviceId) return t('devices.list.allConversations');
    return home.deviceFilters.find((item) => item.deviceId === selectedDeviceId)?.label
      ?? restoredDeviceName
      ?? t('devices.list.thisComputer');
  }, [home.deviceFilters, restoredDeviceName, selectedDeviceId, t]);
  const homeTitle = useBalancedTitle();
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

  const { canOpenSession } = indexedSearch;
  const openSession = useStableCallback((item: RemoteSessionListItem, fromFork = false) => {
    if (!canOpenSession(item)) return;
    const pressedAt = performance.now();
    if (swipeRegistry.closeOpenRow() && !fromFork) return;
    const row = { kind: 'task', id: item.session.id, deviceId: (item.session as RemoteSession).deviceLinkDeviceId } as const;
    const worker = workerTargets.current.get(item.session.id);
    if (worker && !('searchFocusClientId' in item) && !('searchLocallyCached' in item)) {
      item = { ...item, session: worker };
    }
    const target = taskListSessionTarget(item, id => remoteSessionStore.getSessionDeviceId(id));
    const { onSelectSession, currentSessionId } = navigationHost.current;
    const leaves = target !== null && target.sessionId !== currentSessionId;
    const enter = () => {
      if (leaves && !fromFork && !navigationReady()) return false;
      if (leaves && !target.focusClientId) startSessionOpen(target, pressedAt);
      if (onSelectSession) {
        if (onSelectSession(item) === false) return false;
      } else if (target) {
        const href = { pathname: '/sessions/[sessionId]', params: { ...target } } as const;
        rememberTask(href);
        if (guardedPush(href) === false) return false;
      } else setError(t('devices.list.error.sessionDeviceNotFound'));
      holdViewedPriorityRank(homeViewedPriorityHold, row.id, priorityContextRef.current);
      advanceViewedPriorityHold(homeViewedPriorityHold, row.id, priorityContextRef.current, Date.now());
      leftHomeForSessionRef.current = true;
      applyPriorityHoldAfterOpening();
    };
    if (leaves && !fromFork) {
      if (navigationReady()) beginPendingOpen(row)?.go(enter);
      return;
    }
    if (!fromFork) cancelWaitingOpen();
    enter();
  });

  const homePriorityItemsRef = useRef(homePriorityItems);
  homePriorityItemsRef.current = homePriorityItems;
  const openTeammateTask = useStableCallback((session: RemoteSession) => {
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
  });

  const newSessionTargetRef = useRef({
    primaryDevice: listVisible
      ? home.primaryDevice
      : resolveMobileHomePrimaryDevice(deviceModels, homeSessions, selectedDeviceId),
    newSessionDeviceOptions,
    selectedDeviceId,
  });
  newSessionTargetRef.current = {
    primaryDevice: listVisible
      ? home.primaryDevice
      : resolveMobileHomePrimaryDevice(deviceModels, homeSessions, selectedDeviceId),
    newSessionDeviceOptions,
    selectedDeviceId,
  };
  const openNewSession = useStableCallback((project?: MobileHomeProjectGroup, suggestion?: RemoteTaskSuggestionId, explicitDeviceId?: string, origin?: ComposerMorphOrigin) => {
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
        ...(selectedDeviceId || explicitDeviceId ? { deviceExplicit: '1' } : {}),
      },
    });
  });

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
      applyPriorityHoldAfterOpening();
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
  }, [applyPriorityHoldAfterOpening, sessionRemovalBridgeRef, swipeRegistry, workerTargets]);

  useHandheldVoiceKey({
    start: () => openNewSession(),
    end: () => undefined,
  }, active && !embedded);

  const openSuggestedSession = useStableCallback((suggestion?: RemoteTaskSuggestionId) => {
    openNewSession(undefined, suggestion, taskSuggestionsDeviceId);
  });

  const logoutMountedRef = useRef(true);
  useEffect(() => () => { logoutMountedRef.current = false; }, []);

  const logout = useCallback(async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      await auth.logout();
      if (!logoutMountedRef.current) return;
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

  const applyDisplayView = useStableCallback((patch: HomeDisplayPatch & { manualProjectOrder?: string[] }) => {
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
          taskModeProjects().map((project) => project.key),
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
    if (nextPatch.hideGroupChat !== undefined) modePatch.hideGroupChat = nextPatch.hideGroupChat;
    if (nextPatch.viewMode !== undefined) modePatch.viewMode = nextPatch.viewMode;
    if (nextPatch.taskInfoFields !== undefined) modePatch.taskInfoFields = nextPatch.taskInfoFields;
    if (Object.keys(modePatch).length > 0) {
      const setPreferences = taskListMode === 'inbox' ? setInboxFilters : setTaskFilters;
      const applyModePatch = () => setPreferences(current => ({ ...current, ...modePatch }));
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
            taskModeProjects().map((project) => project.key),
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
  });

  const beginProjectDrag = useStableCallback((input: {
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
  });

  const moveProjectDrag = useCallback((absoluteY: number) => {
    projectDragHoldControllerRef.current.move(absoluteY);
    const session = projectDragRef.current;
    if (!session) return;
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

  const endProjectDrag = useStableCallback(() => {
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
      const hostWritable = new Set(taskModeProjects()
        .filter((item) => item.deviceId === selectedDeviceId)
        .map((item) => item.key));
      const visibleKeys = visibleProjectKeys.filter((key) => hostWritable.has(key));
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
  });

  const visiblePinnedEntries = useMemo(
    () => orderedPinnedEntries(
      filteredHome.pinned,
      pinnedProjectsForHome,
      pinnedSort,
      pinnedOrder,
      syncedPinnedOrder,
      { sortBy, priorityContext: sortPriorityContext },
    ),
    [filteredHome.pinned, pinnedProjectsForHome, pinnedSort, pinnedOrder, syncedPinnedOrder, sortBy, sortPriorityContext],
  );
  const pinnedDragEnabled = pinnedSort === 'manual' && visiblePinnedEntries.length > 1;
  const openPinnedOptions = useCallback(() => {
    swipeRegistry.closeOpenRow();
    setPinnedOptionsOpen(true);
  }, [swipeRegistry]);
  const projectBulkArchiveMode: 'archive' | 'unarchive' =
    statusFilter === 'archived' ? 'unarchive' : 'archive';
  const handleArchiveProject = useCallback((project: MobileHomeProjectGroup) => {
    if (!project.deviceId || !project.workingDir) return;
    void runProjectArchive({
      deviceId: project.deviceId,
      deviceName: project.deviceName,
      directory: project.workingDir,
      projectTitle: project.title,
      action: projectBulkArchiveMode,
    });
  }, [runProjectArchive, projectBulkArchiveMode]);
  const openProjectOptions = useCallback((target: {
    title: string;
    onNewTask(): void;
    onOpenProject(): void;
    onSearchProject(): void;
    onSettings?: () => void;
    pinAction?: {
      pinned: boolean;
      deviceId: string;
      hostEntryId: string;
    };
    muteAction?: {
      muted: boolean;
      deviceId: string;
      hostKey: string;
    };
    archiveAction?: 'archive' | 'unarchive';
    onArchiveProject?: () => void;
  }) => {
    swipeRegistry.closeOpenRow();
    pendingProjectOptionActionRef.current = null;
    setProjectOptionsTarget({ ...target });
  }, [swipeRegistry]);
  const toggleProjectPinFromOptions = useCallback(async (input: {
    pinned: boolean;
    deviceId: string;
    hostEntryId: string;
  }) => {
    const expectedAccountGeneration = accountGeneration;
    const snapshot = hostPinnedOrders.get(input.deviceId);
    if (!snapshot?.ownerStamp) return;
    const result = await applyHostPinnedOrder(invoke, input.deviceId, {
      mutation: {
        kind: input.pinned ? 'remove' : 'promote',
        entryId: input.hostEntryId,
      },
      ownerStamp: snapshot.ownerStamp,
    });
    if (homeAccountGenerationRef.current !== expectedAccountGeneration) return;
    if (result.kind === 'unavailable') {
      pinnedOrderFetchFenceRef.current.noteLiveUpdate(input.deviceId);
      setHostPinnedOrders((current) => {
        const next = new Map(current);
        next.set(input.deviceId, UNAVAILABLE_PINNED_ORDER_SNAPSHOT);
        return next;
      });
      return;
    }
    if (result.kind !== 'ok') return;
    pinnedOrderFetchFenceRef.current.noteLiveUpdate(input.deviceId);
    setHostPinnedOrders((current) => {
      const next = new Map(current);
      next.set(input.deviceId, result.snapshot);
      return next;
    });
  }, [accountGeneration, hostPinnedOrders, invoke]);
  onSessionPinChangedRef.current = (session, pinned) => {
    const deviceId = session.canonicalDeviceId ?? session.deviceLinkDeviceId ?? null;
    if (!deviceId) return;
    const snapshot = hostPinnedOrders.get(deviceId);
    if (!isHostPinnedOrderReachable(snapshot) || !snapshot?.ownerStamp) return;
    const expectedAccountGeneration = accountGeneration;
    void applyHostPinnedOrder(invoke, deviceId, {
      mutation: {
        kind: pinned ? 'promote' : 'remove',
        entryId: session.id,
      },
      ownerStamp: snapshot.ownerStamp,
    }).then((result) => {
      if (homeAccountGenerationRef.current !== expectedAccountGeneration) return;
      if (result.kind === 'unavailable') {
        pinnedOrderFetchFenceRef.current.noteLiveUpdate(deviceId);
        setHostPinnedOrders((current) => {
          const next = new Map(current);
          next.set(deviceId, UNAVAILABLE_PINNED_ORDER_SNAPSHOT);
          return next;
        });
        return;
      }
      if (result.kind !== 'ok') return;
      pinnedOrderFetchFenceRef.current.noteLiveUpdate(deviceId);
      setHostPinnedOrders((current) => {
        const next = new Map(current);
        next.set(deviceId, result.snapshot);
        return next;
      });
    });
  };
  const toggleProjectMuteFromOptions = useCallback(async (input: {
    deviceId: string;
    hostKey: string;
    nextMuted: boolean;
  }) => {
    if (!(await setRemoteProjectNotificationsMuted(invoke, input))) {
      Alert.alert(t('settings.projectInfo.muteFailed'));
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
    pendingDeviceOptionActionRef.current = null;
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

  const beginPinnedDrag = useStableCallback((input: {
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
    const keys = visiblePinnedEntries.map((entry) => entry.id);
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
        visibleEntries: visiblePinnedEntries,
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
  });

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

  const syncReorderedPinnedEntriesToHosts = useCallback((
    beforeEntries: readonly HomePinnedEntry[],
    nextEntryIds: readonly string[],
    expectedAccountGeneration: number,
  ) => {
    const ownedSessionsByDevice = new Map<string, Set<string>>();
    for (const entry of beforeEntries) {
      if (entry.kind !== 'session') continue;
      const session = entry.item.session as RemoteSession;
      const deviceId = session.canonicalDeviceId ?? session.deviceLinkDeviceId ?? null;
      if (!deviceId) continue;
      let set = ownedSessionsByDevice.get(deviceId);
      if (!set) {
        set = new Set();
        ownedSessionsByDevice.set(deviceId, set);
      }
      set.add(entry.id);
    }
    const beforeIds = beforeEntries.map((entry) => entry.id);
    for (const [deviceId, snapshot] of hostPinnedOrders) {
      if (!isHostPinnedOrderReachable(snapshot) || !snapshot.ownerStamp) continue;
      const ownedSessionIds = ownedSessionsByDevice.get(deviceId) ?? new Set<string>();
      const hostBase = persistedPinnedOrderBase(remapControllerPinnedOrderToHost(deviceId, beforeIds, {
        ownedSessionIds,
        knownHostEntries: snapshot.pinnedOrder,
      }), snapshot.pinnedOrder);
      const hostNext = remapControllerPinnedOrderToHost(deviceId, nextEntryIds, {
        ownedSessionIds,
        knownHostEntries: snapshot.pinnedOrder,
      });
      if (
        hostNext.length === 0
        || (hostBase.length === hostNext.length && hostBase.every((entry, idx) => entry === hostNext[idx]))
      ) {
        continue;
      }
      void applyHostPinnedOrder(invoke, deviceId, {
        mutation: {
          kind: 'reorder',
          baseOrder: hostBase,
          order: hostNext,
        },
        ownerStamp: snapshot.ownerStamp,
      }).then((result) => {
        if (homeAccountGenerationRef.current !== expectedAccountGeneration) return;
        if (result.kind === 'unavailable') {
          pinnedOrderFetchFenceRef.current.noteLiveUpdate(deviceId);
          setHostPinnedOrders((current) => {
            const next = new Map(current);
            next.set(deviceId, UNAVAILABLE_PINNED_ORDER_SNAPSHOT);
            return next;
          });
          return;
        }
        if (result.kind !== 'ok') return;
        pinnedOrderFetchFenceRef.current.noteLiveUpdate(deviceId);
        setHostPinnedOrders((current) => {
          const next = new Map(current);
          next.set(deviceId, result.snapshot);
          return next;
        });
      });
    }
  }, [hostPinnedOrders, invoke]);

  const endPinnedDrag = useStableCallback((success: boolean) => {
    const { moved } = pinnedDragHoldControllerRef.current.finish();
    const expectedAccountGeneration = accountGeneration;
    pinnedDragEpochRef.current += 1;
    const session = pinnedDragRef.current;
    pinnedDragRef.current = null;
    setPinnedDrag(null);
    if (!success || !session || !moved || homeAccountGenerationRef.current !== expectedAccountGeneration) return;
    const mountedKeysByY = session.layouts.map((item) => item.key);
    const dropIndex = resolveVirtualizedDropIndex(
      session.visibleKeys,
      mountedKeysByY,
      session.key,
      session.hoverIndex,
    );
    if (dropIndex === null) return;
    const next = reorderPinnedEntryByDropIndex(
      pinnedOrder,
      session.visibleEntries,
      session.key,
      dropIndex,
    );
    if (!next) return;
    viewPrefsTouchedRef.current = true;
    setPinnedOrder(next.localOrder);
    void saveHomeViewPreferences({ pinnedOrder: { owner: preferenceOwner, keys: next.localOrder } });
    syncReorderedPinnedEntriesToHosts(session.visibleEntries, next.entryIds, expectedAccountGeneration);
  });
  const movePinnedTask = useStableCallback((id: string, direction: -1 | 1) => {
    const expectedAccountGeneration = accountGeneration;
    const next = movePinnedEntry(pinnedOrder, visiblePinnedEntries, id, direction);
    if (!next) return;
    viewPrefsTouchedRef.current = true;
    setPinnedOrder(next.localOrder);
    void saveHomeViewPreferences({ pinnedOrder: { owner: preferenceOwner, keys: next.localOrder } });
    syncReorderedPinnedEntriesToHosts(visiblePinnedEntries, next.entryIds, expectedAccountGeneration);
  });
  useEffect(() => {
    if (!groupDialogue) setDialogueShowAll(false);
  }, [groupDialogue]);

  const toggleAutomationGroup = useCallback((key: string) => {
    runDisclosure(() => setExpandedAutomationGroups((current) =>
      current.includes(key) ? current.filter((item) => item !== key) : [...current, key]), { nested: true });
  }, [runDisclosure]);

  const openAutomationGroup = useStableCallback((group: RemoteAutomationSessionGroup, options?: { allProjects?: boolean }) => {
    const session = group.items[0]?.session as RemoteSession | undefined;
    if (!session) return;
    const deviceId = session.canonicalDeviceId ?? session.deviceLinkDeviceId ?? remoteSessionStore.getSessionDeviceId(session.id);
    if (!deviceId) {
      setError(t('devices.list.error.taskDeviceNotFound'));
      return;
    }
    const workingDir = options?.allProjects ? undefined : session.workingDir?.trim();
    guardedPush({
      pathname: '/devices/[deviceId]',
      params: {
        deviceId,
        name: deviceDisplayName(deviceId, session.deviceLinkDeviceName),
        automationGroupKey: group.baseKey,
        automationName: group.title,
        ...(workingDir ? { automationWorkingDir: workingDir } : {}),
        automationSessionIds: JSON.stringify(group.sessionIds),
      },
    });
  });

  const togglePinned = useCallback(() => {
    if (swipeRegistry.closeOpenRow()) return;
    runDisclosure(() => setPinnedCollapsed((collapsed) => !collapsed));
  }, [runDisclosure, swipeRegistry]);

  const openProjectSessions = useStableCallback((project: MobileHomeProjectGroup, search = false) => {
    if (!project.deviceId || !project.workingDir) return;
    swipeRegistry.closeOpenRow();
    guardedPush({
      pathname: '/devices/[deviceId]',
      params: {
        deviceId: project.deviceId,
        name: project.deviceName,
        statusFilter,
        ...(search ? { search: '1' } : {}),
        workingDir: project.workingDir,
        projectName: project.title,
      },
    });
  });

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
    const canToggleProjectPin = Boolean(
      item.kind === 'project'
      && item.project.deviceId
      && isHostPinnedOrderReachable(hostPinnedOrders.get(item.project.deviceId))
      && hostPinnedOrders.get(item.project.deviceId)?.ownerStamp,
    );
    const pinnedRowEntryKey = item.kind === 'session' && item.source === 'pinned'
      ? item.item.session.id
      : item.kind === 'project' && item.pinned
        ? pinnedEntryFromProjectKey(item.project.key)
        : '';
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
      canToggleProjectPin={canToggleProjectPin}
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
      pinnedDragging={pinnedRowEntryKey !== '' && pinnedDrag?.key === pinnedRowEntryKey}
      pinnedRowRefs={pinnedRowRefs}
      projectDragging={projectDrag?.key === (item.kind === 'project' && !item.pinned ? item.project.key : '')}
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
    hostPinnedOrders,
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

  const insets = useSafeAreaInsets();
  const edgePadding = useScreenEdgePadding({
    insets,
    windowHeight: screenHeight,
    windowWidth: screenWidth,
  });

  const selectHomeScope = useCallback((item: MobileHomeDeviceFilterItem) => {
    if (item.deviceId && item.state === 'access_revoked') {
      setRevokedTipDeviceId(item.deviceId);
      return;
    }
    viewPrefsTouchedRef.current = true;
    selectDevice(item.deviceId);
    setDeviceMenuOpen(false);
    void saveHomeViewPreferences({
      selectedDevice: item.deviceId ? { deviceId: item.deviceId, name: item.label } : null,
    });
  }, [selectDevice, saveHomeViewPreferences]);

  const openRemoteCollection = useStableCallback((collection: RemoteHomeCollection) => {
    openHomeRemoteCollection(collection, guardedPush);
  });
  const scopeCollections = useMemo(
    () => homeScopeCollections(remoteHomeCollections, TEAMMATE_COLLECTION_ID),
    [remoteHomeCollections],
  );
  const displayMenuState = useMemo<HomeDisplayMenuState>(() => ({
    ...footerHints.menu,
    taskListMode,
    hideAutomations,
    hideIm,
    hideTaskCreated,
    hideGroupChat,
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
  }), [footerHints.menu, taskListMode, groupDevice, hasDeviceGroups, hideAutomations, hideIm, hideTaskCreated, hideGroupChat, displayedProjectOrder, groupAutomation, groupIm, groupByProject, groupDialogue, lastActivityFilter, projectFilter, pluginFilter, effectiveTeammateFilter, sortBy, statusFilter, taskInfoFields, vendorFilter, viewMode]);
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
    for (const session of projectFilterUniverse.sessions) {
      const key = sessionHarnessKey(session);
      if (!isPluginHarnessKey(key) || titles.get(key)) continue;
      const remote = session as RemoteSession;
      const engine = resolveCachedPluginEngine(remote.deviceLinkDeviceId, remote.providerId, remote.agentDeviceId);
      titles.set(key, engine?.name);
    }
    const fallback = t('devices.list.menu.filterVendor.acp');
    return [...titles].map(([key, title]) => ({ key, title: title || fallback }))
      .sort((left, right) => left.title.localeCompare(right.title) || left.key.localeCompare(right.key));
  }, [pluginEngineCacheVersion, projectFilterUniverse, t]);
  const homeDisplayPullDownActions = useMemo(
    () => buildHomeDisplayPullDownActions({
      dialogueCount: projectFilterUniverse.dialogueCount,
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
    [displayMenuState, teammateOptions, pluginSourceOptions, pluginHarnessOptions, projectFilterUniverse.dialogueCount, projectFilterUniverse.projects, selectedDeviceId, t],
  );
  const handleDisplayAction = useCallback((id: string) => {
    const hintPatch = homeFooterHintActionPatch(id, displayMenuState);
    if (hintPatch) {
      void setFooterHints(hintPatch);
      return;
    }
    const patch = homeDisplayActionPatch(id, displayMenuState);
    if (!patch) return;
    applyDisplayView(patch);
  }, [applyDisplayView, displayMenuState, setFooterHints]);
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

  const nativeHomeHeader = !embedded && usesNativeStackHeader() && !homeGeometry.windowControls;
  const homeRow = homeGeometry.windowControls
    ? floatingTopRow({ ...homeGeometry, width: screenWidth }, navigationChrome.target) : null;
  const homeHeaderPadding = embedded ? Math.max(spacing.lg, (homeRow?.top ?? 0) - insets.top)
    : homeRow?.top ?? edgePadding.paddingTop;
  const keepMenuTopLeft = nativeHomeHeader && homeGeometry.barEdge !== 'none';
  const nativeHeaderHeight = useOptionalHeaderHeight();
  const homeStatusRowReserve = sharedStatusRowTrailingReserve(homeGeometry, nativeHeaderHeight);
  const floatingVoiceTopInset = useMobileVoiceFloatingTopInset();
  const baseChromeHeight = nativeHomeHeader
    ? nativeHeaderHeight + (headerHeight ?? 0)
    : (headerHeight ?? homeHeaderPadding
      + Math.max(HOME_HEADER_MIN_HEIGHT, navigationChrome.target + spacing.md));
  const chromeHeight = baseChromeHeight + (embedded ? 0 : floatingVoiceTopInset);
  const inboxNarrowFiltered = activeNarrowFilterCount(contentFilters) > 0 || Boolean(searchQuery.trim());
  const lastInboxPendingCountRef = useRef(inboxPendingCount);
  const entryPlayed = useRef(false);
  const [inboxClearedMood, setInboxClearedMood] = useState(randomClearedMood);
  useLayoutEffect(() => {
    if (inboxPendingCount > 0 && lastInboxPendingCountRef.current === 0) {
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
  const teammatesShowFooter = sharedRows.length === 0 && !isBlockHomeRow(sections[0]?.data[0]);
  const toggleSharedCollapsed = useCallback(() => {
    if (swipeRegistry.closeOpenRow()) return;
    runDisclosure(() => setSharedCollapsed((value) => !value));
  }, [runDisclosure, setSharedCollapsed, swipeRegistry]);
  const canPullSearch = !searchVisible && !showRemoteGuide && !(initialHomeError && !homeListItemCount);
  const pullToReveal = Platform.OS === 'ios' && canPullSearch;
  const listTopInset = residentList.enabled ? 0 : chromeHeight;
  const scrollTopInset = searchVisible ? 0 : listTopInset;
  const pullCommitted = useSharedValue(false);
  useLayoutEffect(() => {
    if (!pullToReveal) pullCommitted.value = false;
  }, [pullCommitted, pullToReveal]);
  const pullRevealStyle = useAnimatedStyle(() => {
    const distance = Math.max(0, -homeScrollY.value);
    const height = HOME_SEARCH_PULL_DISTANCE + spacing.xs;
    return {
      height: pullCommitted.value ? height : Math.min(height, distance),
      marginTop: -Math.min(height, distance),
    };
  });
  const dismissSearch = useStableCallback(() => setSearchOpen(false));
  const openSearchFilter = useStableCallback(() => setSearchFilterOpen(true));
  const searchBar = useMemo(() => (
    <HomeSearchBar
      autoFocus={searchOpen && !searchQuery.trim()}
      onDismiss={dismissSearch}
      filterA11y={searchFilterA11y}
      filterActions={searchFilterMenu.filterActions}
      filterActive={indexedSearch.activeFilterCount > 0}
      searching={indexedSearch.status === 'searching'}
      poolCapped={indexedSearch.poolCapped}
      onChangeQuery={indexedSearch.setQuery}
      onFilterAction={searchFilterMenu.onFilterAction}
      onOpenFilter={openSearchFilter}
      query={searchQuery}
    />
  ), [searchOpen, searchQuery, dismissSearch, openSearchFilter, searchFilterA11y, searchFilterMenu.filterActions,
    searchFilterMenu.onFilterAction, indexedSearch.activeFilterCount, indexedSearch.status,
    indexedSearch.poolCapped, indexedSearch.setQuery]);
  const listHeaderComponent = useMemo(
    () => (
      <>
      {pullToReveal ? (
        <Reanimated.View style={[styles.pullSearch, pullRevealStyle]} pointerEvents="none"
          accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
          {searchBar}
        </Reanimated.View>
      ) : null}
      <HomeListHeader
        importDeviceId={selectedDeviceId}
        importDeviceNames={homeDeviceNameMap}
        viewMode={teammatesViewMode}
        onChangeViewMode={handleChangeTeammatesViewMode}
        showCollapsedAvatars={showCollapsedTeammateAvatars}
        onChangeShowCollapsedAvatars={handleChangeShowCollapsedTeammateAvatars}
        context={teammatesSectionContext}
        active={active}
        refreshKey={teammatesRefreshKey}
        push={guardedPush}
        swipeRegistry={swipeRegistry}
        visible={teammatesSectionVisible}
        query={searchQuery}
        showFooter={teammatesShowFooter}
        runDisclosure={runDisclosure}
        prepareDisclosure={prepareListDisclosure}
        activeTasksByTeammate={teammateTaskGrouping.byTeammateKey}
        activeTasksByGroup={teammateTaskGrouping.byGroupId}
        cloudTeammateIds={cloudTeammateIds}
        cindyTeammateIds={cindyTeammateIds}
        onOpenTask={openTeammateTask}
        onNestedTaskKeys={updateNestedTaskKeys}
        sharedRows={sharedRows}
        sharedCollapsed={sharedCollapsed}
        onToggleSharedCollapsed={toggleSharedCollapsed}
        expandedAutomationGroups={expandedAutomationGroups}
        onToggleAutomationGroup={toggleAutomationGroup}
        onOpenSession={openSession}
        onOpenAutomationGroup={openAutomationGroup}
        sessionSwipeControls={sessionSwipeControls}
        onArchiveSession={archiveSession}
        onShowSessionOptions={showSessionOptions}
        onToggleSessionPinned={toggleSessionPinned}
        styles={styles}
        colors={colors}
        t={t}
      />
      </>
    ),
    [
      pullToReveal,
      pullRevealStyle,
      searchBar,
      selectedDeviceId,
      homeDeviceNameMap,
      teammatesViewMode,
      handleChangeTeammatesViewMode,
      showCollapsedTeammateAvatars,
      handleChangeShowCollapsedTeammateAvatars,
      teammatesSectionContext,
      active,
      teammatesRefreshKey,
      guardedPush,
      swipeRegistry,
      teammatesSectionVisible,
      searchQuery,
      teammatesShowFooter,
      runDisclosure,
      prepareListDisclosure,
      teammateTaskGrouping.byTeammateKey,
      teammateTaskGrouping.byGroupId,
      cloudTeammateIds,
      cindyTeammateIds,
      openTeammateTask,
      updateNestedTaskKeys,
      sharedRows,
      sharedCollapsed,
      toggleSharedCollapsed,
      expandedAutomationGroups,
      toggleAutomationGroup,
      openSession,
      openAutomationGroup,
      sessionSwipeControls,
      archiveSession,
      showSessionOptions,
      toggleSessionPinned,
      styles,
      colors,
      t,
    ],
  );
  const homeListContent = (
    <HomeRowDisplayContext.Provider value={rowDisplay}>
    <HomeListViewportContext.Provider value={childViewport}>
    <ListDisclosureScope controller={disclosure.controller}>
      {searchVisible ? <View style={{ marginTop: listTopInset }}>{searchBar}</View> : null}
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
        ListHeaderComponent={listHeaderComponent}
        style={styles.homeList}
        keyExtractor={(item) => item.key}
        initialNumToRender={Platform.OS === 'android' && groupByProject ? 4 : HOME_LIST_INITIAL_RENDER_COUNT}
        maxToRenderPerBatch={Platform.OS === 'android' && groupByProject ? 2 : HOME_LIST_RENDER_BATCH_SIZE}
        updateCellsBatchingPeriod={32}
        windowSize={HOME_LIST_WINDOW_SIZE}
        alwaysBounceVertical
        refreshControl={pullToReveal ? undefined : (
          <HomePullRefreshControl
            progressViewOffset={scrollTopInset}
            onOpenSearch={canPullSearch ? openSearch : undefined}
            onRefresh={refreshHome}
            tintColor={colors.textSecondary}
          />
        )}
        scrollEnabled={projectDrag === null && pinnedDrag === null}
        stickySectionHeadersEnabled={false}
        contentContainerStyle={[
          styles.listContent,
          {
            paddingBottom: (newSessionInSystemBar || newSessionInHeader ? spacing.sm : LEGACY_HOME_LIST_BOTTOM_RESERVE) + insets.bottom,
            paddingTop: scrollTopInset,
          },
        ]}
        onScroll={onListScroll}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        scrollEventThrottle={16}
        onScrollBeginDrag={() => {
          scrollRestored.current = true;
          swipeRegistry.closeOpenRow();
        }}
        onScrollEndDrag={(event) => {
          const y = event.nativeEvent.contentOffset.y;
          if (pullToReveal && y <= -HOME_SEARCH_PULL_DISTANCE) {
            pullCommitted.value = true;
            openSearch();
          }
          if (searchOpen && !searchQuery.trim() && y > 8) setSearchOpen(false);
        }}
        testID="devices.list"
        renderSectionHeader={({ section }) => {
          if (section.key.startsWith('device:')) {
            if (!section.title) return null;
            const deviceId = section.key.slice('device:'.length);
            const deviceTitle = section.title;
            const closed = collapsedProjectKeys.includes(section.key);
            const isDeviceOffline = Boolean(deviceId && disconnectedDeviceIds.has(deviceId));
            const isDeviceSlow = !isDeviceOffline && slowDeviceIds.has(deviceId);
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
                ) : isDeviceSlow ? (
                  <Text style={[styles.deviceSectionOfflineBadge, styles.deviceSectionSlowBadge]} numberOfLines={1}
                    testID={`home.deviceSlow.${deviceId}`}>
                    {t('deviceLink.slow.title')}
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
            const projectSummary = closed && (taskInfoFields.includes('project') || taskInfoFields.includes('projectName'))
              ? section.projectSummary : undefined;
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
              <Text style={styles.projectTitle} numberOfLines={projectSummary ? 1 : undefined}>
                {section.title}
                {projectSummary ? <Text style={styles.projectCount}>{` · ${projectSummary}`}</Text> : null}
              </Text>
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
          const inboxFooter = section.key === 'inbox-inbox' ? inboxFooterKind({
            pendingCount: section.count, collapsed: inboxCollapsed.has('inbox-inbox'), loading: inboxFooterLoading,
            narrowFiltered: inboxNarrowFiltered, hints: footerHints,
          }) : null;
          if (inboxFooter) {
            return inboxFooter === 'filterEmpty' ? (
              <View style={styles.inboxEmptyFilterRow} testID="home.inboxFilterEmpty">
                <Text style={styles.inboxEmptyFilterText}>{t('devices.presentation.sessionList.context.noResults')}</Text>
              </View>
            ) : (
              <TaskInboxClearedState key={inboxClearedMood} moodId={inboxClearedMood} entryPlayed={entryPlayed} />
            );
          }
          return section.key === 'pinned' && sections.length > 1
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
          ) : !shouldReplaceListWithSearchResults(searchQuery, indexedSearch.status) && (filteredHome.pinned.length > 0 || hasDeviceSections || (hideTeammatesEmptyState && nestedTaskKeys.size > 0)) ? (
            null
          ) : showRemoteGuide && home.emptyNoDevice ? (
            <RemoteAccessGuide
              context={home.emptyNoDevice}
              copy={emptyStateCopy ?? home.emptyCopy}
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
              copyNumberOfLines={emptyStateCopy === appNotRunningCopy ? 2 : undefined}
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
        ListFooterComponent={<>
          {active && taskListMode === 'tasks' && !searchQuery.trim() && status === 'online' && network !== 'unavailable'
            ? home.deviceFilters.map(item => item.deviceId && (!selectedDeviceId || item.deviceId === selectedDeviceId)
              && canBrowseMobileHomeDevice(item) && !disconnectedDeviceIds.has(item.deviceId) ? (
                <EarlierTasksFooter key={item.deviceId} deviceId={item.deviceId} filter={requestedListFilter}
                  invoke={invoke} label={selectedDeviceId ? undefined : item.label} limit={LIST_LIMIT} />
              ) : null) : null}
          {showsTaskSuggestionsFooter(taskSuggestionsMode, footerHints) ? (
            <RemoteTaskSuggestions mode="footer" onNewSession={() => openSuggestedSession()}
              onSelect={openSuggestedSession} />
          ) : null}
        </>}
        renderItem={renderHomeRow}
      />
    </ListDisclosureScope>
    </HomeListViewportContext.Provider>
    </HomeRowDisplayContext.Provider>
  );
  const drawerPull = useHomeDrawerPull({
    enabled: !sidebarNavigation && active && screenFocused && homeAppActive && !yielding
      && !searchVisible && !chromeMenuOpen && !deviceMenuOpen && !accountSwitcherOpen
      && !projectDrag && !pinnedDrag && !projectOptionsTarget && !deviceOptionsTarget && !pinnedOptionsOpen
      && !actionSheetSession && !renameSessionTarget && !snoozeSessionTarget && !revokedTipDeviceId,
    systemGestureLeft: homeGeometry.systemGestureLeft,
    listLeft: edgePadding.paddingLeft,
    onBegin: () => swipeRegistry.closeOpenRow(),
    onOpen: openChromeMenu,
  });
  const homeListNode = (
    <WallpaperContext.Provider value={listWallpaper}>
      <OrcaLeadRunningSessions.Provider value={orcaLeadRunningIds}>
        <HomeDrawerEdgeContext.Provider value={drawerPull.rowInset}>
          <GestureDetector gesture={drawerPull.gesture}>
            <View collapsable={false} style={{ flex: 1 }}>
              <MobilePluginSessionCatalog targets={pluginCatalogTargets}>{homeListContent}</MobilePluginSessionCatalog>
            </View>
          </GestureDetector>
        </HomeDrawerEdgeContext.Provider>
      </OrcaLeadRunningSessions.Provider>
    </WallpaperContext.Provider>
  );
  const homeListOverlays = (<>
      {replayNotice && replayNoticeVisible ? (
        <View pointerEvents="none" style={[styles.replayNotice, {
          bottom: insets.bottom + (newSessionInSystemBar || newSessionInHeader ? spacing.lg : LEGACY_HOME_LIST_BOTTOM_RESERVE),
        }]}>
          <Text accessibilityLiveRegion="polite" style={styles.replayNoticeText} testID="home.offlineInboxNotice">
            {replayNotice}
          </Text>
        </View>
      ) : null}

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
        <HomeNewTaskButton bottomInset={insets.bottom} disabled={newSessionDisabled} morph
          onPress={(origin) => openNewSession(undefined, undefined, undefined, origin)} />
      )}

  </>);
  return (
    <HomeActiveSelectionProvider value={activeSelection}>
    <View
      ref={homeRootRef}
      onTouchStart={releaseYieldingHome}
      style={[styles.safeArea, { paddingLeft: embedded ? 0 : edgePadding.paddingLeft, paddingRight: embedded ? 0 : edgePadding.paddingRight }]}
      testID="devices.screen"
    >
      {!embedded && <WallpaperBackdrop choice={listWallpaper} />}
      {paneReadingSurface && <View pointerEvents="none" style={[StyleSheet.absoluteFill, paneReadingSurface]} />}
      {!embedded && active && homeGeometry.windowControls ? <Stack.Screen options={HEADER_HIDDEN_OPTIONS} /> : null}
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
          left: embedded ? 0 : edgePadding.paddingLeft,
          right: embedded ? 0 : edgePadding.paddingRight,
        }, nativeHomeHeader && { top: nativeHeaderHeight }, headerFrosted && !nativeHomeHeader && styles.homeChromeFrosted]}
      >
        <HomeChromeFrost disabled={nativeHomeHeader} visible={headerFrosted} scope={embedded ? 'effective' : 'app'}>
        <View style={{ paddingTop: nativeHomeHeader ? 0 : homeHeaderPadding }}>
        {nativeHomeHeader ? null : (
        <View onLayout={(e) => setHomeHeaderWidth(e.nativeEvent.layout.width)} style={[styles.homeHeader,
          homeRow && { paddingLeft: Math.max(spacing.lg, homeRow.left - edgePadding.paddingLeft) }]}>
        <View style={styles.headerLeadingActions}>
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
            <HomeDisplayMenu actions={stableDisplayActions} onAction={stableDisplayAction} accessibilityLabel={displayA11y}>
              <Ellipsis color={colors.textPrimary} size={iconSize.action} strokeWidth={iconStroke.regular} />
            </HomeDisplayMenu>
          </View>
        )}
        </View>
        )}

        </View>
        </HomeChromeFrost>
        {showConnectionNotice ? (
        <ConnectionNoticeOverlay>
        <View
          style={[styles.connectionRow, (connectionError || activeConnectionIssue) && styles.connectionRowError]}
          testID="connection.banner"
        >
          <StatusDot tone={connectionTone} pulsing={!networkUnavailable && !activeConnectionIssue && status === 'connecting'} />
          <Text ellipsizeMode="tail" numberOfLines={connectionAppNotRunning ? 2 : 1} style={styles.connectionText} testID="connection.title">
            {connectionAppNotRunning ? connectionCopy : connectionCopy ? `${connectionTitle} · ${connectionCopy}` : connectionTitle}
          </Text>
          {homeRejoin.visible ? (
            <ConnectionRejoinButton busy={homeRejoin.busy} onPress={homeRejoin.run} />
          ) : showHomeSyncAction ? <Pressable
            accessibilityLabel={refreshing ? t('devices.list.a11y.syncing') : t('devices.list.a11y.sync')}
            accessibilityRole="button"
            accessibilityState={{ busy: refreshing || undefined, disabled: refreshing }}
            disabled={refreshing}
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
        <AgentNetRefusalBanner density="compact" suppressed={showConnectionNotice} />
      </View>

      {residentList.enabled ? (
        <ResidentHomeList focused={screenFocused && active} yielding={yielding} column={embedded} top={chromeHeight}
          left={embedded ? 0 : edgePadding.paddingLeft} right={embedded ? 0 : edgePadding.paddingRight}>
          <HomeActiveSelectionProvider value={activeSelection}>
              <View onTouchStart={releaseYieldingHome} pointerEvents="box-none" style={{ flex: 1, paddingLeft: embedded ? 0 : edgePadding.paddingLeft, paddingRight: embedded ? 0 : edgePadding.paddingRight }}>
                {homeListNode}
              </View>
              <View onTouchStart={releaseYieldingHome} pointerEvents="box-none" style={[StyleSheet.absoluteFill, { top: -chromeHeight }]}>
                {homeListOverlays}
              </View>
          </HomeActiveSelectionProvider>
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
        slowDeviceIds={slowDeviceIds}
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
            const deviceId = item.deviceId;
            pendingMenuActionRef.current = () => setRevokedTipDeviceId(deviceId);
            setDeviceMenuOpen(false);
            return;
          }
          viewPrefsTouchedRef.current = true;
          selectDevice(item.deviceId);
          setDeviceMenuOpen(false);
          void saveHomeViewPreferences({
            selectedDevice: item.deviceId ? { deviceId: item.deviceId, name: item.label } : null,
          });
        }}
        topOffset={chromeHeight}
        visible={deviceMenuOpen}
      />}</MountOnFirstOpen>
      <MountOnFirstOpen open={chromeMenuOpen || drawerPull.pulling}>{() => <HomeChromeDrawer
        pulling={drawerPull.pulling}
        pullProgress={drawerPull.progress}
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
          pendingMenuActionRef.current = openSearch;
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
          pendingMenuActionRef.current = null;
          setChromeMenuOpen(false);
          guardedPush('/settings');
        }}
        onOpenTestFlightUpdate={(target) => {
          pendingMenuActionRef.current = () => promptTestFlightUpdate(target);
          setChromeMenuOpen(false);
        }}
        hasRunningTasks={hasOwnRunningTasks}
        onLogout={() => void logout()}
        open={chromeMenuOpen}
        user={user}
      />}</MountOnFirstOpen>
      <MountOnFirstOpen open={accountSwitcherOpen}>{() => <AccountSwitcherSheet
        hasRunningTasks={hasOwnRunningTasks}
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
        const pinAction = target?.pinAction;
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
              ...(pinAction ? [{
                id: 'togglePin',
                title: t(pinAction.pinned ? 'session.row.unpin' : 'session.row.pin'),
                sfSymbol: pinAction.pinned ? 'pin.slash' : 'pin',
                icon: pinAction.pinned ? PinOff : Pin,
                testID: 'home.projectOptions.togglePin',
                onPress: () => runAfterProjectOptionsClose(() => {
                  void toggleProjectPinFromOptions(pinAction);
                }),
              }] : []),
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
            presentationKey={target}
            closesOnSelect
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
                slow={slowDeviceIds.has(target.deviceId)}
                connection={targetConnection}
                compact={Platform.OS === 'ios'}
              />
            ) : undefined}
            sections={items.length > 0 ? [{ id: 'actions', items }] : []}
            testID="home.deviceOptionsSheet"
            presentationKey={target}
            closesOnSelect
            onClose={closeDeviceSectionOptions}
            onClosed={handleDeviceOptionsClosed}
          />
        );
      }}</MountOnFirstOpen>
      <MountOnFirstOpen open={actionSheetSession !== null}>{() => <SessionOptionsPresenter
        allowAiRename={allowMenuAiRename}
        allowFork={allowMenuFork}
        allowMarkUnread={allowMenuMarkUnread}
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
        saving={false}
        visible={renameSessionTarget !== null}
      />}</MountOnFirstOpen>
    </View>
    </HomeActiveSelectionProvider>
  );
}

function HomeInitialLoadingState({ style }: { style?: StyleProp<ViewStyle> }) {
  const styles = useReadingThemedStyles(makeStyles);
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
  slowDeviceIds,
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
  slowDeviceIds: ReadonlySet<string>;
  filters: readonly MobileHomeDeviceFilterItem[];
  onClose(): void;
  onClosed?(): void;
  onManageDevices(): void;
  onSelect(item: MobileHomeDeviceFilterItem): void;
  onSelectCollection(item: RemoteHomeCollection): void;
  topOffset: number;
  visible: boolean;
}) {
  const styles = useReadingThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  const { height: screenHeight } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const scopeScrollMaxHeight = Math.max(160, screenHeight - topOffset - insets.bottom - 24);
  const menuFadeTiming = useHomeMenuFadeTiming();
  const { mounted, progress, onShowStartIn } = useModalFadeLifecycle(visible, {
    ...menuFadeTiming,
    onClosed,
  });
  const allFilter = filters.find((item) => item.deviceId === null) ?? null;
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
                  subtitle={offline ? t('devices.presentation.deviceList.status.offline')
                    : item.deviceId && slowDeviceIds.has(item.deviceId) ? t('deviceLink.slow.title') : undefined}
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
  const styles = useReadingThemedStyles(makeStyles);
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
  const styles = useReadingThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t } = useTranslation();
  return (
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
  const styles = useReadingThemedStyles(makeStyles);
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
  const styles = useReadingThemedStyles(makeStyles);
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

function useStableNumberArray(values: readonly number[]): readonly number[] {
  const ref = useRef(values);
  const prev = ref.current;
  if (prev.length === values.length) {
    let same = true;
    for (let i = 0; i < values.length; i += 1) {
      if (prev[i] !== values[i]) {
        same = false;
        break;
      }
    }
    if (same) return prev;
  }
  ref.current = values;
  return values;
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
      if (next === null || (next < 0 && !deferOffscreen) || next === previous) return;
      runOnJS(onAnchorChange)(next);
    },
    [childOffsets, deferOffscreen, onAnchorChange, projectHeaderHeight, projectLayoutRevision, projectRef, scrollY, viewportHeight],
  );
  return null;
}

function ProjectRow({
  canToggleProjectPin = false,
  collapsed,
  dragging = false,
  expandedAutomationGroups,
  headerRefKey,
  headerRefs,
  hideRemoteIcon = false,
  isPinnedProject = false,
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
  canToggleProjectPin?: boolean;
  collapsed: boolean;
  dragging?: boolean;
  expandedAutomationGroups: readonly string[];
  headerRefKey?: string;
  headerRefs?: MutableRefObject<Map<string, ViewInstance>>;
  hideRemoteIcon?: boolean;
  isPinnedProject?: boolean;
  optionOpenersRef?: MutableRefObject<Map<string, () => void>>;
  kind?: 'project' | 'dialogue' | 'cindy-make' | 'automation' | 'im';
  machineIdentity?: HomeProjectMachineIdentity;
  remoteDisconnected?: boolean;
  onDragEnd?: (success: boolean) => void;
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
    pinAction?: {
      pinned: boolean;
      deviceId: string;
      hostEntryId: string;
    };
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
  showAll?: boolean;
  suppressTopBorder?: boolean;
  swipe?: SessionSwipeControls;
}) {
  const [settingsOpen, setSettingsOpen] = useHomePopupState(false);
  const hostKeys = new Set(project.sessions.map(item => item.session.remoteHostId
    ? `remote:${encodeURIComponent(item.session.remoteHostId)}:${project.workingDir}` : `local:${project.workingDir}`));
  const hostKey = hostKeys.size === 1 ? Array.from(hostKeys)[0]! : null;
  const projectSnapshot = useRemoteDeviceProjectAliasSnapshot(project.deviceId);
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
  const orcaLeadRunningIds = useContext(OrcaLeadRunningSessions);
  const readProjectStatusKey = () => {
    let runningMask = '';
    for (let i = 0; i < project.sessions.length; i += 1) {
      if (remoteSessionStore.isSessionRunningOrStarting(project.sessions[i]!.session.id)) runningMask += `${i},`;
    }
    if (!collapsed) return runningMask;
    const raw = resolveMobileCollapsedGroupStatus(project.sessions, (sessionId) =>
      remoteSessionStore.isSessionRunningOrStarting(sessionId) || orcaLeadRunningIds.has(sessionId));
    return `${runningMask}|${raw.running ? '1' : '0'}:${raw.dot ?? ''}`;
  };
  const projectStatusKey = useSyncExternalStore(
    remoteSessionStore.subscribeHomeStatus,
    readProjectStatusKey,
    readProjectStatusKey,
  );
  const openRowAutomationGroup = useCallback(
    (group: RemoteAutomationSessionGroup) => onOpenAutomationGroup(group, kind === 'automation' ? { allProjects: true } : undefined),
    [kind, onOpenAutomationGroup],
  );
  const { visibleItems: visibleSessions, hiddenCount: hiddenRowCount } = useMemo(
    () =>
      getRemoteSessionPreviewCollapse(project.sessions, {
        limit: showAll ? project.sessions.length : PROJECT_PREVIEW_LIMIT,
        isSessionRunning: (sessionId) => remoteSessionStore.isSessionRunning(sessionId),
      }),
    [project.sessions, projectStatusKey, showAll],
  );
  const collapsedStatus = useMemo(() => {
    const raw = collapsed
      ? resolveMobileCollapsedGroupStatus(project.sessions, (sessionId) =>
          remoteSessionStore.isSessionRunningOrStarting(sessionId) || orcaLeadRunningIds.has(sessionId))
      : null;
    return raw && projectMuted && raw.dot === 'done' ? { ...raw, dot: null } : raw;
  }, [collapsed, projectStatusKey, orcaLeadRunningIds, project.sessions, projectMuted]);
  const groupIconColor = collapsedStatus?.running ? colors.statusAccent : colors.textSecondary;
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
  const activeAutomationSessionId = useHighlightedHomeSessionId();
  const rowMetrics = useHomeSessionRowMetrics();
  const estimatedChildHeights = useMemo(() => {
    const expandedKeys = new Set(expandedAutomationGroups);
    return visibleSessions.map((item) => estimateHomeProjectChildHeight(item, expandedKeys, textMode, showAutomation, rowMetrics, activeAutomationSessionId));
  }, [activeAutomationSessionId, expandedAutomationGroups, projectStatusKey, rowMetrics, showAutomation, textMode, visibleSessions]);
  const rawEstimatedChildOffsets = useMemo(
    () => buildHomeProjectChildOffsets(estimatedChildHeights),
    [estimatedChildHeights],
  );
  const estimatedChildOffsets = useStableNumberArray(rawEstimatedChildOffsets);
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
      ...(canToggleProjectPin && hostKey && hostKey.startsWith('local:') && project.deviceId
        ? {
            pinAction: {
              pinned: isPinnedProject,
              deviceId: project.deviceId,
              hostEntryId: pinnedEntryFromProjectKey(hostKey),
            },
          }
        : {}),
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
    canToggleProjectPin,
    hostKey,
    isPinnedProject,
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
    const { key: projectKey, sessionCount } = project;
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
      .onFinalize((_event, success) => {
        runOnJS(finish)(success);
      });
    return configureReorderDragPan(pan);
  }, [displayTitle, kind, onDragEnd, onDragMove, onDragStart, project.key, project.sessionCount]);
  const hasProjectTrailingDecor = projectMuted || isHomeProjectMachineLabelVisible(machineIdentity);
  const header = (
    <HomeReadingRow
      accessibilityHint={reorderable
        ? t(isPinnedProject ? 'devices.list.menu.pinnedOrderManualTip' : 'devices.list.menu.projectOrderManualTip')
        : undefined}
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
        const refKey = headerRefKey ?? project.key;
        if (node) headerRefs.current.set(refKey, node);
        else headerRefs.current.delete(refKey);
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
            const reactKey = windowingEnabled
              ? `${project.key}:window:${renderedIndex}:${swipeable ? 'swipe' : 'plain'}`
              : itemKey;
            const row = (
              <HomeSessionRow
                expandedAutomationGroups={expandedAutomationGroups}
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

const MemoProjectRow = memo(ProjectRow, homeRowPropsEqual);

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
  return homeRowPropsEqual({ ...previous, item: nextItem }, next);
}

function HomeListRowInner({
  canToggleProjectPin = false,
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
  canToggleProjectPin?: boolean;
  inboxMode: boolean;
  inboxActions: boolean;
  workingSection?: boolean;
  expandedAutomationGroups: readonly string[];
  hideRemoteIcon?: boolean;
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
    pinAction?: {
      pinned: boolean;
      deviceId: string;
      hostEntryId: string;
    };
    muteAction?: {
      muted: boolean;
      deviceId: string;
      hostKey: string;
    };
    archiveAction?: 'archive' | 'unarchive';
    onArchiveProject?: () => void;
  }): void;
  onOpenSession(item: RemoteSessionListItem): void;
  onProjectDragEnd?: () => void;
  onProjectDragMove?: (absoluteY: number) => void;
  onProjectDragStart?: (input: { absoluteY: number; count: number; key: string; title: string }) => void;
  onPinnedDragEnd?: (success: boolean) => void;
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
    const pan = Gesture.Pan()
      .onStart((event) => {
        runOnJS(handlePinnedDragStart)(event.absoluteY);
      })
      .onUpdate((event) => {
        runOnJS(move)(event.absoluteY);
      })
      .onFinalize((_event, success) => {
        runOnJS(finish)(success);
      });
    return configureReorderDragPan(pan);
  }, [handlePinnedDragStart, onPinnedDragEnd, onPinnedDragMove, onPinnedDragStart, pinnedSessionId]);
  const attachPinnedRowRef = useCallback((node: ViewInstance | null) => {
    if (!pinnedSessionId) return;
    if (node) pinnedRowRefs.current.set(pinnedSessionId, node);
    else pinnedRowRefs.current.delete(pinnedSessionId);
  }, [pinnedRowRefs, pinnedSessionId]);
  const folderItem = isFolderHomeRow(item) ? item : null;
  const folderProject = folderItem?.project ?? null;
  const isPinnedProject = folderItem?.kind === 'project' && Boolean(folderItem.pinned);
  const pinnedProjectEntryId = isPinnedProject && folderProject
    ? pinnedEntryFromProjectKey(folderProject.key)
    : null;
  const handlePinnedProjectDragStart = useCallback(
    (input: { absoluteY: number; count: number; key: string; title: string }) => {
      if (!pinnedProjectEntryId || !onPinnedDragStart || !folderProject) return;
      onPinnedDragStart({
        absoluteY: input.absoluteY,
        key: pinnedProjectEntryId,
        title: input.title,
        onHoldOptions: () => {
          projectOptionOpenersRef.current.get(folderProject.key)?.();
        },
      });
    },
    [folderProject, onPinnedDragStart, pinnedProjectEntryId, projectOptionOpenersRef],
  );
  const handleOpenProjectRow = useCallback(() => {
    if (!folderItem) return;
    if (folderItem.kind === 'dialogue') onShowAllDialogue();
    else onOpenProjectSessions(folderItem.project);
  }, [folderItem, onOpenProjectSessions, onShowAllDialogue]);
  const handleNewProjectRowTask = useCallback(() => {
    if (folderProject) onNewProjectTask(folderProject);
  }, [folderProject, onNewProjectTask]);
  const handleSearchProjectRow = useCallback(() => {
    if (folderProject) onOpenProjectSessions(folderProject, true);
  }, [folderProject, onOpenProjectSessions]);
  const handleArchiveProjectRow = useCallback(() => {
    if (folderProject) onArchiveProject(folderProject);
  }, [folderProject, onArchiveProject]);
  const handleToggleProjectRow = useCallback(() => {
    if (folderProject) onToggleProject(folderProject.key);
  }, [folderProject, onToggleProject]);
  if (isFolderHomeRow(item)) {
    return (
      <MemoProjectRow
        canToggleProjectPin={canToggleProjectPin}
        collapsed={projectCollapsed}
        dragging={isPinnedProject ? pinnedDragging : projectDragging}
        expandedAutomationGroups={expandedAutomationGroups}
        headerRefKey={pinnedProjectEntryId ?? undefined}
        headerRefs={isPinnedProject ? pinnedRowRefs : projectHeaderRefs}
        hideRemoteIcon={hideRemoteIcon}
        isPinnedProject={isPinnedProject}
        optionOpenersRef={projectOptionOpenersRef}
        kind={item.kind}
        machineIdentity={machineIdentity}
        remoteDisconnected={remoteDisconnected}
        onDragEnd={item.kind === 'project' ? (isPinnedProject ? onPinnedDragEnd : onProjectDragEnd) : undefined}
        onDragMove={item.kind === 'project' ? (isPinnedProject ? onPinnedDragMove : onProjectDragMove) : undefined}
        onDragStart={item.kind === 'project'
          ? (isPinnedProject ? (onPinnedDragStart ? handlePinnedProjectDragStart : undefined) : onProjectDragStart)
          : undefined}
        onOpenAutomationGroup={onOpenAutomationGroup}
        onOpenProject={handleOpenProjectRow}
        onNewTask={handleNewProjectRowTask}
        onSearchProject={handleSearchProjectRow}
        projectArchiveMode={projectArchiveMode}
        onArchiveProject={item.kind === 'project' ? handleArchiveProjectRow : undefined}
        onShowOptions={onShowProjectOptions}
        onOpenSession={onOpenSession}
        onToggle={handleToggleProjectRow}
        onToggleAutomationGroup={onToggleAutomationGroup}
        project={item.project}
        homeScrollY={homeScrollY}
        viewportHeight={viewportHeight}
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
  asBlock?: boolean;
  inboxMode?: boolean;
  workingSection?: boolean;
  automationChildTestID?: string;
  automationChildrenTestID?: string;
  canMoveDown?: boolean;
  canMoveUp?: boolean;
  disableLongPressOptions?: boolean;
  dragging?: boolean;
  expandedAutomationGroups?: readonly string[];
  groupRowTestID?: string;
  hideDivider?: boolean;
  hideRemoteIcon?: boolean;
  item: RemoteSessionListItem;
  onLongPress?: () => void;
  onMoveDirection?: (sessionId: string, direction: -1 | 1) => void;
  onOpenAutomationGroup?: (group: RemoteAutomationSessionGroup) => void;
  onOpenSession(item: RemoteSessionListItem): void;
  onPressSelection?: () => void;
  onToggleAutomationGroup?: (key: string) => void;
  remoteDisconnected?: boolean;
  rowRef?: (node: ViewInstance | null) => void;
  selected?: boolean;
  selectionMarkTestID?: string;
  selectionMode?: boolean;
  sharedRole?: SharedHomeRole;
  projectLabel?: string;
  sourceLabel?: string;
  pinnedView?: HomePinnedView;
  suppressBlockTopBorder?: boolean;
  swipe?: SessionSwipeControls;
  testID: string;
  titleTestIDPrefix?: string;
}) {
  recordHomeRowRender();
  const prepareDisclosure = useDisclosurePrepare();
  const styles = useHomeStyles();
  const { colors, mode } = useTheme();
  const wallpaperChoice = useWallpaper();
  const { t, i18n } = useTranslation();
  const latestItem = latestMobileSessionRow(item);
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
    pinnedRow: pinnedView !== undefined,
    projectLabel,
    extraSourceLabel: extraLabel,
    hideRemoteIcon,
    remoteDisconnected,
  });
  const sourceLabel = [pluginName, extraLabel ?? (rowIdentity.showInlineProjectName ? projectLabel : undefined)]
    .filter(Boolean)
    .join(' · ');
  const orcaWorkerRunning = useContext(OrcaLeadRunningSessions).has(latestItem.session.id);
  const sessionIsRunning = useSessionRunningOrStarting(latestItem.session.id) || orcaWorkerRunning;
  const loadedMessagePreview = useRemoteSessionMessagePreview(item.session.id);
  const running = sessionIsRunning || !!latestItem.scheduleInfo?.running
    || (latestItem.session.source === 'plugin-page' && latestItem.liveActivity?.phase === 'running');
  const attention = item.pendingInteractionCount > 0
    || (item.scheduleInfo?.unreadCount ?? 0) > 0
    || item.liveActivity?.attention === true;
  const group = onToggleAutomationGroup ? item.automationGroup : undefined;
  const groupExpanded = !!group && !!expandedAutomationGroups?.includes(group.key);
  const highlightSidebarSelection = useHomeActiveSelectionValue(selection => selection.highlightSidebarSelection === true);
  const { status: rightStatus, target: statusTarget } = resolveMobileSessionRowStatus(item, sessionIsRunning, groupExpanded);
  const opened = (group ? statusTarget : item).session as RemoteSession;
  const opens = { kind: 'task', id: groupExpanded ? '' : opened.id, deviceId: opened.deviceLinkDeviceId } as const;
  const isCurrent = useHomeActiveSelectionValue(selection => isSessionRowActive(selection, {
    sessionId: item.session.id,
    deviceId: (item.session as RemoteSession).deviceLinkDeviceId,
    source: item.session.source,
    automationGroupSessionIds: highlightSidebarSelection ? group?.sessionIds : item.automationGroup?.sessionIds,
    automationGroupExpanded: groupExpanded,
  }));
  const active = useShownSelection(isCurrent, opens, highlightSidebarSelection, groupExpanded ? undefined : group?.sessionIds);
  const groupChevronVisible = !!group && !selectionMode;
  const showDraftIndicator = readBooleanField(item.session, 'hasDraft')
    || readBooleanField(item.session, 'hasPausedQueue')
    || readBooleanField(item.session, 'composerDraft');
  const showScheduleIcon = showsHomeSessionScheduleIcon(item, rowIdentity.showAutomation);
  const scheduleStopped = item.scheduleInfo?.allSchedulesStopped === true;
  const showOrcaRemoteOrigin = Boolean(item.session.orcaRemoteLead);
  const showDerivedTaskIcon = Boolean(item.session.createdBySession)
    && rowIdentity.showTaskOriginMark
    && !(!group && taskTeammate && item.session.createdBySession?.botId);
  const textMode = (pinnedView ?? viewMode) === 'text';
  const runningStep = useRemoteSessionRunningStep(item.session.id, !textMode && !group && pinnedView !== 'card');
  const blockMode = asBlock && !!group;
  const preview = group
    ? null
    : buildRemoteSessionCardPreview(
        loadedMessagePreview === undefined || loadedMessagePreview === item.messagePreview || 'searchFocusClientId' in item
          ? item
          : { ...item, messagePreview: loadedMessagePreview },
        { running, pinnedCard: pinnedView === 'card', runningStep },
      );
  const showPreviewLine = !textMode && (!!group || !!preview?.trim() || showScheduleIcon);
  const { showTitleMeta, statusRow } = resolveMobileSessionRowRightSlots(rightStatus, showPreviewLine);
  const rightStatusIndicator = (
    <StatusSwap
      statusKey={rightStatus === 'time' ? null : rightStatus}
      style={[
        styles.sessionRightStatusCell,
        statusRow === 'preview' && pinnedView === 'card' && styles.pinnedCardTrailing,
      ]}
    >
      {rightStatus === 'time' ? null : rightStatus === 'running' ? (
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
  const openGroupPrimary = () => {
    if (!group) return;
    const primary = statusTarget;
    if (primary) onOpenSession(primary);
  };
  const groupRowOpensPrimary = !!group && !groupExpanded && (
    attention || rightStatus === 'error' || rightStatus === 'awaiting'
  );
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
      <DimmingReadingRow
        ref={rowRef}
        rowKey={group?.key ?? `${item.session.deviceLinkDeviceId ?? ''}:${item.session.id}`}
        hasInnerButton={groupChevronVisible}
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
        accessibilityState={group ? { expanded: groupExpanded, selected: selected || isCurrent } : { selected: selected || isCurrent }}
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
        restOpacity={dragging ? styles.projectRowDragging.opacity : undefined}
        style={[
          pinnedView === 'card' && styles.pinnedCard,
          active && { backgroundColor: highlightSidebarSelection
            ? resolveSidebarActiveFill(colors, mode, wallpaperChoice)
            : wallpaperChoice.selected === 'none' ? colors.surfaceChip : wallpaperRaisedFill(colors.surfaceChip, mode, wallpaperChoice.appearance) },
          !showPreviewLine && styles.sessionListRowSingleLine,
        ]}
        testID={group ? (groupRowTestID ?? `${testID}.automationGroup`) : testID}
      >
        <PendingOpenFill {...opens} becomesCurrent hidden={active}
          style={pinnedView === 'card' && styles.pinnedCardFill} />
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
              <Pressable
                accessibilityLabel={groupExpanded ? t('devices.list.a11y.collapse', { title: item.title }) : t('devices.list.a11y.expand', { title: item.title })}
                accessibilityRole="button"
                onPress={(event) => {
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
              <HomeRemoteDeviceIcon
                accessibilityLabel={rowIdentity.isRemoteUnavailable
                  ? t('devices.presentation.deviceList.status.offline')
                  : undefined}
                deviceId={projectDeviceId}
                offline={rowIdentity.isRemoteUnavailable}
                testID={`home.sessionRemoteDeviceIcon.${item.session.id}`}
              />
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
            {!group && taskTeammate ? (
              <TaskCreatorMark teammate={taskTeammate} deviceId={item.session.deviceLinkDeviceId ?? ''}
                testID={`home.sessionCreatorMark.${item.session.id}`} />
            ) : rowIdentity.showTeammate && !group && followers[0] ? (
              <TaskFollowMark follower={followers[0]} testID={`home.sessionFollowMark.${item.session.id}`} />
            ) : null}
            {showTitleMeta ? (
              <HomeSessionInfoMeta item={item} textStyle={styles.sessionTime} />
            ) : null}
            {statusRow === 'title' ? rightStatusIndicator : null}
          </View>
          {showPreviewLine ? (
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
      </DimmingReadingRow>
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

function HomeSessionRowShell({ children, group, style }: { children: ReactNode; group: boolean; style?: StyleProp<ViewStyle> }) {
  return group
    ? <DisclosureItem clip style={style}>{children}</DisclosureItem>
    : <View style={style}>{children}</View>;
}

function AutomationGroupChildren({
  childTestID,
  childrenTestID,
  group,
  hideRemoteIcon = false,
  inBlock = false,
  remoteDisconnected = false,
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
  inBlock?: boolean;
  onOpenGroup?: (group: RemoteAutomationSessionGroup) => void;
  onOpenSession(item: RemoteSessionListItem): void;
  swipe?: SessionSwipeControls;
  testID: string;
  titleTestIDPrefix?: string;
}) {
  const styles = useHomeStyles();
  const { colors } = useTheme();
  const { t } = useTranslation();
  const homeStatusVersion = useRemoteHomeStatusVersion();
  const activeSelectionId = useHighlightedHomeSessionId();
  const { visibleItems, hiddenCount } = useMemo(
    () => resolveHomeAutomationPreview(group, activeSelectionId),
    [activeSelectionId, group, homeStatusVersion],
  );
  const hasViewAllRow = hiddenCount > 0 && !!onOpenGroup;
  const viewAllLabel = t('devices.list.viewAllRunsEntry');
  const viewport = useContext(HomeListViewportContext);
  const childrenRef = useAnimatedRef<ViewInstance>();
  const layoutRevision = useSharedValue(0);
  const headerHeight = useSharedValue(0);
  const [windowAnchor, setWindowAnchor] = useState(-1);
  const { viewMode, taskInfoFields } = useHomeRowDisplay();
  const textMode = viewMode === 'text';
  const showAutomation = taskInfoFields.includes('automation');
  const rowMetrics = useHomeSessionRowMetrics();
  const rawChildOffsets = useMemo(
    () => buildHomeProjectChildOffsets(visibleItems.map((child) => estimateHomeSessionRowHeight(child, textMode, showAutomation, rowMetrics))),
    [rowMetrics, showAutomation, textMode, visibleItems],
  );
  const childOffsets = useStableNumberArray(rawChildOffsets);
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
          accessibilityLabel={viewAllLabel}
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
            {viewAllLabel}
          </Text>
          <ChevronRight color={colors.textTertiary} size={iconSize.action} strokeWidth={iconStroke.regular} />
        </HomeReadingRow>
      ) : null}
    </Reanimated.View>
  );
}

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

function createHomeTeammateKey(
  resolver: ReturnType<typeof createMobileTeammateKeyResolver>,
  cloudIds: ReadonlySet<string>,
  cindyIds: ReadonlySet<string>,
) {
  return (session: RemoteSession) => resolver.resolveKey(session) ?? taskCreatorTeammateKey(session, cloudIds, cindyIds);
}

function readItemSession<T>(read: (session: RemoteSession) => T) {
  return (item: RemoteSessionListItem) => read(item.session as RemoteSession);
}

function pullDownActionsEqual(a: readonly NativePullDownAction[], b: readonly NativePullDownAction[]): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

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

const EMPTY_SHARED_ROWS: readonly SharedHomeRow[] = [];
const MemoHomeTeammatesSection = memo(HomeTeammatesSection);

interface HomeSharedTasksSectionProps {
  sharedRows: readonly SharedHomeRow[];
  sharedCollapsed: boolean;
  onToggleSharedCollapsed: () => void;
  prepareDisclosure: () => void;
  expandedAutomationGroups: string[];
  onToggleAutomationGroup: (key: string) => void;
  onOpenSession: (item: RemoteSessionListItem, fromFork?: boolean) => void;
  onOpenAutomationGroup: (group: RemoteAutomationSessionGroup, options?: { allProjects?: boolean }) => void;
  sessionSwipeControls: SessionSwipeControls;
  swipeRegistry: ReturnType<typeof createSwipeRowRegistry>;
  onArchiveSession: (session: RemoteSession) => void;
  onShowSessionOptions: (session: RemoteSession) => void;
  onToggleSessionPinned: (session: RemoteSession) => void;
  push: ReturnType<typeof useTaskListNavigation>;
  styles: ReturnType<typeof useHomeStyles>;
  colors: ThemeColors;
  t: TFunction;
}

const HomeSharedTasksSection = memo(function HomeSharedTasksSection({
  sharedRows,
  sharedCollapsed,
  onToggleSharedCollapsed,
  prepareDisclosure,
  expandedAutomationGroups,
  onToggleAutomationGroup,
  onOpenSession,
  onOpenAutomationGroup,
  sessionSwipeControls,
  swipeRegistry,
  onArchiveSession,
  onShowSessionOptions,
  onToggleSessionPinned,
  push,
  styles,
  colors,
  t,
}: HomeSharedTasksSectionProps) {
  if (sharedRows.length === 0) return null;
  return (
    <DisclosureItem clip style={styles.projectGroup} testID="home.sharedGroup">
      <HomeReadingRow
        accessibilityRole="button"
        accessibilityLabel={t('sharedTask.title')}
        accessibilityState={{ expanded: !sharedCollapsed }}
        onPress={onToggleSharedCollapsed}
        onPressIn={prepareDisclosure}
        rowStyle={styles.projectRow}
        style={({ pressed }) => pressed && styles.pressed}
        testID="home.sharedHeader"
      >
        <DisclosureChevron open={!sharedCollapsed} color={colors.textSecondary} size={iconSize.xl} />
        <Text style={styles.projectTitle} numberOfLines={1}>{t('sharedTask.title')}</Text>
        <Text style={styles.projectCount} numberOfLines={1}>{sharedRows.length}</Text>
      </HomeReadingRow>
      {sharedCollapsed ? null : (
        <DisclosureItem exit>
          {sharedRows.map((row, index) => {
            if (row.item) {
              const content = (
                <HomeSessionRow
                  key={row.key}
                  hideDivider={index === sharedRows.length - 1}
                  item={row.item}
                  sharedRole={row.role}
                  expandedAutomationGroups={expandedAutomationGroups}
                  onToggleAutomationGroup={onToggleAutomationGroup}
                  onOpenSession={onOpenSession}
                  onOpenAutomationGroup={onOpenAutomationGroup}
                  swipe={sessionSwipeControls}
                  testID="home.sharedSessionRow"
                />
              );
              if (row.item.automationGroup || !conversationSearchAllowsLocalWrites(row.item)) return content;
              return (
                <SwipeableSessionRow
                  key={row.key}
                  session={row.item.session as RemoteSession}
                  onMarkRead={sessionSwipeControls.onMarkRead}
                  registry={swipeRegistry}
                  onArchive={onArchiveSession}
                  onShowOptions={onShowSessionOptions}
                  onTogglePin={onToggleSessionPinned}
                  testID="home.sharedSessionRow.swipe"
                >
                  {content}
                </SwipeableSessionRow>
              );
            }
            return (
              <DimmingReadingRow
                key={row.key}
                accessibilityRole="button"
                accessibilityLabel={row.task.title + ', ' + t('sharedTask.roleHost')}
                onPress={() => push({ pathname: '/shared-session', params: { sharedTaskId: row.task.sharedTaskId } })}
                rowStyle={styles.sessionListRow}
                style={styles.sessionListRowSingleLine}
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
              </DimmingReadingRow>
            );
          })}
        </DisclosureItem>
      )}
    </DisclosureItem>
  );
});

const HOME_IMPORT_BANNER_STYLE = {
  marginHorizontal: spacing.md,
  marginBottom: spacing.sm,
} as const;

type HomeListHeaderProps = Parameters<typeof HomeTeammatesSection>[0] &
  HomeSharedTasksSectionProps & {
    importDeviceId?: string | null;
    importDeviceNames?: ReadonlyMap<string, string>;
  };

export const HomeListHeader = memo(function HomeListHeader({
  importDeviceId,
  importDeviceNames,
  viewMode,
  onChangeViewMode,
  showCollapsedAvatars,
  onChangeShowCollapsedAvatars,
  context,
  active,
  refreshKey,
  push,
  swipeRegistry,
  visible,
  query,
  showFooter,
  runDisclosure,
  prepareDisclosure,
  activeTasksByTeammate,
  activeTasksByGroup,
  cloudTeammateIds,
  cindyTeammateIds,
  onOpenTask,
  onNestedTaskKeys,
  sharedRows,
  sharedCollapsed,
  onToggleSharedCollapsed,
  expandedAutomationGroups,
  onToggleAutomationGroup,
  onOpenSession,
  onOpenAutomationGroup,
  sessionSwipeControls,
  onArchiveSession,
  onShowSessionOptions,
  onToggleSessionPinned,
  styles,
  colors,
  t,
}: HomeListHeaderProps) {
  return (
    <>
      {active && !query && <RecapTicket gift />}
      <ProjectImportBanner
        deviceId={importDeviceId}
        deviceNames={importDeviceNames}
        style={HOME_IMPORT_BANNER_STYLE}
      />
      <MemoHomeTeammatesSection
        viewMode={viewMode}
        onChangeViewMode={onChangeViewMode}
        showCollapsedAvatars={showCollapsedAvatars}
        onChangeShowCollapsedAvatars={onChangeShowCollapsedAvatars}
        context={context}
        active={active}
        refreshKey={refreshKey}
        push={push}
        swipeRegistry={swipeRegistry}
        visible={visible}
        query={query}
        showFooter={showFooter}
        runDisclosure={runDisclosure}
        prepareDisclosure={prepareDisclosure}
        activeTasksByTeammate={activeTasksByTeammate}
        activeTasksByGroup={activeTasksByGroup}
        cloudTeammateIds={cloudTeammateIds}
        cindyTeammateIds={cindyTeammateIds}
        onOpenTask={onOpenTask}
        onNestedTaskKeys={onNestedTaskKeys}
      />
      <HomeSharedTasksSection
        sharedRows={sharedRows}
        sharedCollapsed={sharedCollapsed}
        onToggleSharedCollapsed={onToggleSharedCollapsed}
        prepareDisclosure={prepareDisclosure}
        expandedAutomationGroups={expandedAutomationGroups}
        onToggleAutomationGroup={onToggleAutomationGroup}
        onOpenSession={onOpenSession}
        onOpenAutomationGroup={onOpenAutomationGroup}
        sessionSwipeControls={sessionSwipeControls}
        swipeRegistry={swipeRegistry}
        onArchiveSession={onArchiveSession}
        onShowSessionOptions={onShowSessionOptions}
        onToggleSessionPinned={onToggleSessionPinned}
        push={push}
        styles={styles}
        colors={colors}
        t={t}
      />
    </>
  );
});

function useHomeStyles(scope?: WallpaperScope) {
  const { selected } = useWallpaper(scope);
  return useReadingThemedStyles(selected === 'none' ? makeStyles : makeWallpaperStyles);
}

const makeWallpaperStyles = (colors: ThemeColors, reading: ReadingLayout) => makeStyles(colors, reading, 'transparent');
const makeStyles = (colors: ThemeColors, reading: ReadingLayout, listSurface: string = colors.surface) => StyleSheet.create({
  ...homeListStyles(colors, reading, listSurface),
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
    alignItems: 'flex-start',
    flexShrink: 0,
    height: navigationChrome.target,
    justifyContent: 'center',
    width: navigationChrome.target,
  },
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
  replayNotice: {
    position: 'absolute',
    alignSelf: 'center',
    maxWidth: '92%',
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderRadius: radius.container,
    borderColor: colors.border,
    borderWidth: StyleSheet.hairlineWidth,
    backgroundColor: colors.surfaceElevated,
  },
  replayNoticeText: {
    color: colors.textPrimary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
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
  deviceSectionSlowBadge: {
    flexShrink: 1,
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
  pullSearch: {
    overflow: 'hidden',
    justifyContent: 'flex-end',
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
  pinnedCardPreview: { height: reading.scale(2 * lineHeight.subtitle) },
  pinnedCardTrailing: { alignSelf: 'flex-end', minHeight: reading.scale(lineHeight.bodySmall) },
  pinnedCard: {
    height: 'auto',
    marginHorizontal: spacing.md,
    marginVertical: spacing.xs,
    backgroundColor: colors.surfaceElevated,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    borderRadius: radius.container,
  },
  pinnedCardFill: { borderRadius: radius.container },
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
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderRadius: 0,
    borderTopColor: colors.border,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderWidth: 0,
  },
  projectGroupNoTop: {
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
    backgroundColor: listSurface,
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  automationGroupBlockNoTop: {
    borderTopWidth: 0,
  },
  automationGroupChildren: {
    backgroundColor: listSurface,
  },
  automationViewAllRowDivider: {
    borderBottomColor: colors.border,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },

  sessionGroupChevronCell: {
    alignItems: 'center',
    flexShrink: 0,
    height: GROUP_CHEVRON_HIT_SIZE,
    justifyContent: 'center',
    marginLeft: -12,
    width: GROUP_CHEVRON_HIT_SIZE,
  },
  sessionTitleRowGroupHit: {
    height: GROUP_CHEVRON_HIT_SIZE,
    marginVertical: -(GROUP_CHEVRON_HIT_SIZE - reading.scale(lineHeight.listTitle)) / 2,
  },
  sessionTitleClusterGroupHit: {
    flex: 0,
    flexShrink: 1,
  },
  sessionTitleSpacer: {
    flex: 1,
  },

  sessionRightStatusCell: {
    alignItems: 'center',
    flexShrink: 0,
    height: 18,
    justifyContent: 'center',
    width: 18,
  },
  sessionRightDot: {
    borderRadius: radius.pill,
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
    paddingTop: 19 + homeSessionRowMetrics(reading).iconTopShift,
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
