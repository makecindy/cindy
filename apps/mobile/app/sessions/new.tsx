import { useComposerKeyboardVoice } from '@/session/useComposerKeyboardVoice';
import { ComposerPalettePanel } from '@/session/ComposerPalettePanel';
import { startSlashPaletteLoad } from '@/session/loadSlashPalette';
import { useAtResourcePalette } from '@/session/useAtResourcePalette';
import { getColdStartRevision, getColdStartValue, subscribeColdStart } from '@/session/mobileColdStartCache';
import { useWallpaper } from '@/theme/wallpaper';
import { useWallpaperReadingSurface } from '@/theme/useWallpaperReadingSurface';
import { NewSessionSelector } from '@/session/NewSessionSelector';
import { useOptionalHeaderHeight } from '@/session/useOptionalHeaderHeight';
import { useRemoteProjectAliases as useProjectInfoSnapshots } from '@/session/remoteProjectAliases';
import { ProjectSettingsSheet } from '@/session/ProjectSettingsSheet';
import { ProjectImportBanner } from '@/session/ProjectImportBanner';
import {
  refreshMobileProjectImports,
  subscribeMobileProjectImportCompletion,
} from '@/session/projectImportStore';
import { HOST_PROJECT_SETTINGS_VERSION_ASYNC_IMPORT } from '@cindy/maker-shared/project-alias-sync';
import { ProjectPickerIcon } from '@/session/ProjectPickerIcon';
import { playHaptic } from '@/platform/haptics';
import { getEffectiveAppState, subscribeAppForegroundState } from '@/platform/appForegroundState';
import { TaskArchiveUndoSlot } from '@/session/TaskArchiveUndoNotice';
import { useComposerDragOpen } from '@/session/useComposerDragOpen';
import { ResizableComposerInputRow } from '@/session/ResizableComposerInputRow';
import { Alert, type ViewInstance, type TextInputInstance, type ScrollViewInstance } from 'react-native';
import { useBotGroupRemoteMedia } from "@/session/useBotGroupRemoteMedia";
import { ComposerAttachmentPreview } from "@/session/ComposerAttachmentPreview";
import { PluginUiEnablePrompt } from '@/plugins/PluginUiEnablePrompt';
import { deviceDisplayName, knownMobileDeviceName } from '@/device-link/deviceName';
import {
  reconcileNewSessionCatalogDraft,
  reconcileNewSessionSubmitDraft,
  revalidateNewSessionDraftAfterAuth,
  restoreNewSessionEffortPreference,
  restoreNewSessionFastPreference,
} from '@/session/newSessionRuntimeReconciliation';
import { useNewSessionWorktreeSync } from '@/session/useNewSessionWorktreeSync';
import {
  publishNewSessionVoiceDraft,
  changeNewSessionVoiceText,
  changeNewSessionVoiceSelection,
  finishNewSessionVoiceRecording,
  newSessionVoiceComposerProps,
  type NewSessionVoiceSelectionInput,
} from '@/session/newSessionVoiceInput';
import {
  NEW_SESSION_VOICE_DICTATION_SCOPE,
  applyNewSessionVoiceDictation,
  useNewSessionVoiceDictationStoreMarks,
} from '@/session/useNewSessionVoiceDictation';
import {
  createNewSessionDraftTextStore,
  type NewSessionDraftTextStore,
} from '@/session/newSessionDraftTextStore';
import { durableOutboxUploadUri } from '@/session/durableOutboxFiles';
import { completeCreationAttachments, handoffNewSessionAttachments, creationEditorAttachment, creationEditorAttachments, uploadRetainedAttachment } from '@/session/newSessionAttachmentUploads';
import { outboxUploadAdoptionKey, outboxUploadAdoptionPrefix } from '@/session/inFlightUploadAdoption';
import {
  getSelfHostedRelayRouteGeneration,
  subscribeSelfHostedRelayRoute,
} from '@/device-link/selfHostedRelayRouting';
import { buildOutboxItem, createOutboxClientId, outboxItemAttachments, outboxItemRetrying, outboxItemWithUpload, outboxItemWithUploadFailure } from '@/session/sessionOutbox';
import { persistNewSessionCreationDraft } from '@/session/persistNewSessionCreationDraft';
import { noteLocalSend } from '@/session/localSendMotion';
import { useLocalNetworkStatus } from '@/device-link/localNetworkStatus';
import { useUnresponsiveDevices } from '@/device-link/unresponsiveDevicesStore';
import { useRevokedDevices } from '@/device-link/revokedDevicesStore';
import { incomingShareSlotOrder } from '@/session/mobileLocalAttachmentUpload';
import { outboxCreationRetryIdentity } from '@/session/cancelledCreationDraft';
import { prepareNewSessionCreation, reserveNewSessionCreation, type NewSessionCreationPreparationInput } from '@/session/prepareNewSessionCreation';
import {
  openNewSessionPluginPalette,
  captureNewSessionOwner,
  createInitialNewSessionDraft,
  markNewSessionIncomingShare,
  patchNewSessionDraft,
  restoreNewSessionDraft,
  setNewSessionFirstMessage,
  type NewSessionModelGroupChoice,
  type NewSessionPluginEngineChoice,
} from '@/session/newSessionForm';
import {
  useNewSessionStashedDraft,
  useStableNewSessionDefaultDeviceOptions,
  useNewSessionWorkspacePreferences,
  useNewSessionWorkspaceActions,
  useNewSessionInitialWorkspace,
  useRefreshProjectsWhenPickerOpens,
  useRegisteredProjects,
} from '@/session/useNewSessionWorkspace';
import { useRemoteProjectAliases } from '@/session/useRemoteProjectAliases';
import { useNewSessionIncomingShareDraft } from '@/session/useNewSessionIncomingShareDraft';
import { nextHostModelGroupSyncKey, useNewSessionHostDefaults } from '@/session/useNewSessionHostDefaults';
import { ErrorNotice } from '@/components/ErrorNotice';
import { useNewSessionDefaultSelection } from '@/session/useNewSessionDefaultSelection';
import { parseGoalCommand } from '@cindy/maker-shared/goal-command';
import { mergeMobileGoalCommand, parseMobileDesktopCommand } from '@/session/desktopSlashCommands';
import { modelNeedsReselection } from '@/session/modelReselection';

import { recoverUnownedPrecreatedWorktrees } from '@/session/completePrecreatedWorktreeRecovery';

import {
  mobileDurableOutbox,
  discardOutboxUploads,
  getCurrentMobileOutboxRecords,
  retractSubmittedDialogueCreation,
  type SubmittedDialogueTarget,
} from '@/session/mobileDurableOutbox';
import { seedOutboxSessionHandoff } from '@/session/mobileOutboxSessionAdapter';

import {
  needsHostCreation,
  type DurableCreationModelRouteIntent,
  type DurableCreationWorktreeIntent,
  type DurableOutboxRecord,
} from '@/session/durableOutbox';
import { stripTrailingPathSeparators } from '@cindy/maker-shared/path-text';
import { workspacePathsEqual } from '@/session/workspaceSelection';
import { isSharedTaskPeer } from '@cindy/device-link';
import {
  useRemoteDraftImagePreviews,
  type UseSyncedComposerDraftResult,
} from '@/session/useSyncedComposerDraft';
import { takeRefinementContextTail } from '@cindy/voice-input-core';
import { Stack, useIsFocused, useLocalSearchParams, useNavigation, useRouter } from 'expo-router';
import { NewTaskSelectionSheet } from '@/session/NewTaskSelectionSheet';
import { ProjectListIncompleteNotice } from '@/session/ProjectListIncompleteNotice';
import { isProviderShareAgentDeviceId } from '@/session/providerShareAgentDevice';
import { useModelPickerCapabilities } from '@/session/useModelPickerCapabilities';
import { resolveWorkspacePickerFrame, type WorkspacePickerFrame } from '@/session/workspacePickerPlacement';
import { simpleScreenSafeAreaEdges } from '@/platform/chrome/SimpleStackHeader';
import { NativeChromeBackButton } from '@/platform/chrome/NativeChromeBackButton';
import { SystemNavigationBack, useSystemNavigationBack } from '@/platform/chrome/SystemNavigationBack';
import { NewSessionLayout } from '@/session/NewSessionLayout';
import {
  createdSessionRouteParams,
  releaseCreatedSessionEditorState,
  replaceCreatedSessionRoute,
} from '@/session/sessionDrawerNavigation';
import { useSessionPaneLayout, useSessionSidebarToggleControl } from '@/session/ResidentHomeList';
import { SessionSidebarToggle } from '@/session/SessionSidebarToggle';
import { readComposerEntry, useComposerDock } from '@/session/composerMorph';
import { useComposerPillOpen } from '@/session/useComposerPillOpen';
import { getLocales } from 'expo-localization';
import { VoiceSendPreview } from '@/session/VoiceSendPreview';
import { canHoldToTalk } from '@/session/composerHoldToTalk';
import { createMobileHybridHoldToTalkDriver } from '@/session/mobileHybridHoldToTalk';
import { trackLateVoiceRefinement, type LateVoiceRefinement } from '@/session/lateVoiceRefinement';
import {
  createMobileOnDeviceAsrProvider,
  warmOnDeviceSpeechAssets,
} from '@/session/mobileOnDeviceAsrProvider';
import {
  hydrateMobileSpokenLocale,
  recordObservedSpokenText,
  resolveMobileOnDeviceSpeechLocale,
} from '@/session/mobileSpokenLocaleStore';
import { MinimizedVoiceToolbar, MinimizedVoiceTranscript } from '@/session/MinimizedVoiceComposer';
import type { VoiceDraftSnapshot } from '@/session/voiceDraftText';
import { useVoiceSendBubble } from '@/session/useVoiceSendBubble';
import { buildVoiceSendPreviewItem } from '@/session/voiceSendPreviewItem';
import {
  useComposerHoldToTalk,
  type ComposerHoldToTalkOptions,
  type HoldToTalkHybridDriver,
} from '@/session/useComposerHoldToTalk';
import { useComposerImageExpansion } from '@/session/useComposerImageExpansion';
import { KeyboardSpacer } from '@/session/chatKeyboardFollow';
import { DockKeyboardBottomSpacer } from '@/session/ComposerDockKeyboardFollow';
import { mobileInteractionStyles } from '@/components/mobileInteractionStyles';
import { composerGeometry } from '@/session/composerGeometry';
import Constants from 'expo-constants';
import { MOBILE_VISUAL_MOCK_ENABLED } from '@/config/env';
import { formatMobileBuildLabel, normalizeBuildInfo } from '@/config/buildInfo';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode,
  type RefObject,
  type SetStateAction,
} from 'react';
import {
  ActivityIndicator,
  AppState,
  FlatList,
  Keyboard,
  Linking,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  useWindowDimensions,
  type StyleProp,
  type TextInputContentSizeChangeEvent,
  type ViewStyle,
} from 'react-native';
import { Text } from '@/components/AppText';

import {
  Camera,
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderPlus,
  GitBranch,
  Image,
  Laptop,
  ListTodo,
  MessageCircle,
  Mic,
  Plus,
  RotateCcw,
  Settings,
  Sparkles,
  Target,
  UsersRound,
  X,
} from 'lucide-react-native';
import {
  getRecordingPermissionsAsync,
  requestRecordingPermissionsAsync,
} from 'expo-audio';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { ScreenBackButton } from '@/components/MobilePrimitives';
import { PaperPlaneIcon } from '@/components/PaperPlaneIcon';
import { useDeviceLinkNewSessionState } from '@/device-link/deviceLinkStateStore';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import type {
  MobileAtResourceItem,
  MobileSlashCommand,
  RemoteDirectoryDrive,
  RemoteDirectoryEntry,
} from '@/device-link/mobileMakerTransport';
import { describeNewSessionError, formatRemoteError, humanizeRemoteError, newSessionErrorFromOutbox,
  newSessionErrorFromRoute, newSessionErrorFromSubmit, type NewSessionError } from '@/device-link/remoteStatus';
import { agentAuthGateHint, agentAuthGateVerdict, confirmNewSessionAgentAuth } from '@/session/agentAuthGate';
import { connectedProvidersForAgent, getModel } from '@cindy/model-providers/registry';
import { withTransientRemoteRetry } from '@/device-link/remoteRetry';
import { useMobileMakerTransport } from '@/device-link/useMobileMakerTransport';
import { createMobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { fetchDeviceProvidersFresh, getCachedDeviceProviders, getDeviceProvidersGen, type DeviceProvidersPayload } from '@/device-link/deviceProvidersCache';
import { evictDeviceProviders, useDeviceProviders } from '@/device-link/useDeviceProviders';
import { useDeviceApiKeyStatus, useDeviceModelPricing } from '@/device-link/useDeviceModelMeta';
import {
  buildSessionRuntimeOptions,
  normalizeMobileAgentCapabilities,
  reconcileRuntimeDraftWithCapabilities,
  type MobileAgentCapabilities,
  type MobileModelOption,
  type MobileSessionRuntimeOptions,
} from '@/session/agentCapabilities';
import {
  MOBILE_MAX_ATTACHMENTS,
} from '@/session/attachments';
import { useAuth } from '@/auth/AuthContext';
import { discardMobileUploadedAttachment } from '@/session/mobileAttachmentUpload';
import { clearNewSessionAttachmentsForDeviceChange, discardNewSessionUploadedAttachments } from '@/session/newSessionAttachmentCleanup';
import { useAutoResumeNewSessionDraft, useNewSessionDurableEdit } from '@/session/useNewSessionDraftRecovery';
import { goBackGuarded } from '@/utils/backGuard';
import { useMobileLocalAttachments } from '@/session/useMobileLocalAttachments';
import {
  useIncomingShareBatchForDestination,
} from '@/session/incomingShare';
import { buildComposerPaletteCacheKey } from '@/session/composerPaletteCache';
import {
  buildAgentCapabilitiesCacheKey,
  commitAgentCapabilities,
  evictAgentCapabilitiesForDevice,
  getAgentCapabilitiesGeneration,
  getCachedAgentCapabilities,
  isAgentCapabilitiesFresh,
  isAgentCapabilitiesGenerationCurrent,
  isAgentCapabilitiesSupersededError,
  subscribeAgentCapabilities,
} from '@/session/agentCapabilitiesCache';
import { loadMobileAgentCapabilities } from '@/session/loadMobileAgentCapabilities';
import {
  ContextSheet,
  ContextSheetFooterButton,
  ContextSheetGroup,
  ContextSheetRow,
} from '@/session/ContextSheet';
import { ComposerPluginPalette, ContextSheetPlugins } from '@/session/ContextSheetPlugins';
import { placeComposerPlugin } from '@/session/composerPlugins';
import type { ComposerPlugin } from '@/session/remoteComposerPlugins';
import { textComposerDocument, composerDocumentProjectedText } from '@/session/composerDocument';
import { OrcaWorkerFormView } from '@/session/ContextSheetCollabView';
import { OrcaWorkerDirectoryPicker } from '@/session/OrcaWorkerDirectoryPicker';
import { useOrcaWorkerForm, type OrcaWorkerLeadModelDefault } from '@/session/useSessionOrcaCollab';
import { tryBuildCreationOrcaEnable } from '@/session/orcaEnableOptions';
import {
  buildOrcaEnableOptions,
  describeOrcaError,
  enableOrcaTeam,
  isOrcaCollabEligible,
  orcaCollabEntryHint,
  narrowOrcaWorkerProvider,
  orcaCollabDraftTargetKey,
  readOrcaCollabEntryStatus,
  rememberOrcaStartFailure,
  type OrcaCollabEntryStatus,
  type OrcaWorkerFormValue,
} from '@/session/orcaTeam';
import { buildDraftWorkerInitialTask } from '@cindy/maker-shared/orca-team';
import { ContextSheetMediaAddButton, useContextSheetMediaSelection } from '@/session/ContextSheetMediaSelection';
import { contextSheetMediaUploadCandidates } from '@/session/contextSheetMediaUpload';
import { RecentPhotosStrip } from '@/session/ContextSheetMediaViews';
import { useRecentPhotosPrefetch } from '@/session/useRecentPhotosPrefetch';
import { ContextSheetGoalCreateForm } from '@/session/ContextSheetGoalView';
import type { MobileGoalLimitsInput } from '@cindy/maker-shared/device-link-contract';
import { ComposerAttachmentCollapsedBadge, ComposerAttachmentTray } from '@/session/ComposerAttachmentTray';
import { useComposerPendingImagePreview } from '@/session/useComposerPendingImagePreview';
import { SlowSendNotice } from '@/session/SlowSendNotice';
import { ImageLightbox } from '@/session/ImageLightbox';
import {
  useComposerImageAnnotations,
  type UseComposerImageAnnotationsResult,
} from '@/session/useComposerImageAnnotations';
import { buildMediaPayload } from '@/session/messagePayload';
import type { MobileMessageGalleryImage } from '@/session/messageGallery';
import type { ContextSheetMediaAsset } from '@/session/useContextSheetMediaAssets';
import { canBrowsePhotoLibraryDirectly } from '@/session/photoLibraryPolicy';
import {
  detectComposerTrigger,
  filterAtResources,
  filterSlashCommands,
  insertAtResource,
  insertSlashCommand,
  composerSlashInvocationName,
} from '@/session/composerPalette';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { beginNewSessionBackgroundDelivery } from '@/session/newSessionBackgroundDelivery';
import {
  applyPluginEnginePick,
  applyRemoteAgentPick,
  NEW_SESSION_AGENT_OPTIONS,
  availableNewSessionAgentOptions,
  defaultPermissionModeForNewSessionAgent,
  resolvePermissionModeForNewSessionAgent,
  startNewTaskWithDefaultPermission,
  withStartingPermission,
  buildRemoteCreateSessionOptions,
  buildNewSessionProjectOptions,
  filterRemoteDirectoryEntries,
  isCurrentRemoteBrowseRequest,
  isNewSessionRuntimePending,
  pluginEngineCatalogueReady,
  resolveRecoveredPluginEngineState,
  normalizeRemoteDirectoryDrives,
  shouldRetryRemoteBrowseDrives,
  normalizeCreateSessionResult,
  isNewSessionDraftMissingPayloadOnly,
  mergeLiveNewSessionDeviceOptions,
  parseNewSessionDeviceOptions,
  pickAgentDefaultRuntime,
  pickNewSessionDefaultDevice,
  sessionFromCreateResult,
  compensatePrecreatedWorktree,
  resolveStartedDowngradeOrCommit,
  resolveSubmitGuardCatalog,
  resolveWorkspaceForDeviceSwitch,
  isExpandedModelGroupId,
  sanitizeCustomModelGroupId,
  validateNewSessionDraft,
  type SubmitGuardCatalog,
  type NewSessionAgentKind,
  type NewSessionDraft,
  type NewSessionDeviceOption,
  type NewSessionRemoteAgentPick,
  type NewSessionStoredPreferences,
  type NewSessionWorkspaceKind,
} from '@/session/newSession';
import { DEFAULT_DRAFT_SESSION_TITLE, isDefaultDraftSessionTitle } from '@cindy/maker-shared/session-title';
import { newSessionText } from '@/session/newSessionMessages';

import { i18n } from '@/i18n';
import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
} from '@/auth/authOwnerGeneration';
import { useTranslation } from 'react-i18next';
import {
  createNewSessionId,
  drainStashedNewSessionDraft,
  hasLiveNewSessionCreation,
  holdNewSessionCreationDraft,
  startNewSessionCreation,
  type NewSessionCreationParams,
} from '@/session/newSessionCreation';
import {
  forgetPendingPrecreatedWorktree,
  holdPrecreatedWorktreeRegistration,
  isPrecreatedWorktreeRegistrationInFlight,
  parseDiscardPrecreatedAck,
  registerPendingPrecreatedWorktree,
} from '@/session/precreatedWorktreeRecovery';
import { extractMobileSessionReferences, prepareMobileQueuedSessionReferences } from '@/session/sessionReferences';
import { beginSessionStart, cancelSessionStart, goalStartId } from '@/session/sessionStarting';
import {
  applyNewSessionModelPreferencePatch,
  peekNewSessionPreferences,
  saveNewSessionPreferences,
  type NewSessionPreferencePatch,
} from '@/session/newSessionPreferenceStore';
import {
  remoteSessionStore,
  useRemoteNewMakerWorktreeBranchPreference,
  useRemoteDeviceWorkspaceSessions,
} from '@/session/remoteSessionStore';
import { buildSessionComposerLayout } from '@/session/sessionComposerLayout';
import { keyboardAvoidingBehaviorForPlatform } from '@/session/mobileNativeShellLayout';
import type { RemoteSerializedAttachment, RemoteSession } from '@/session/types';
import { permissionAccentColor, permissionPresentation } from '@/session/permissionPresentation';
import { confirmFullAccessChange } from '@/session/fullAccessConfirmation';
import { MobileVendorIcon } from '@/components/MobileVendorIcon';
import { PlanModeChip } from '@/session/PlanModeChip';
import {
  ComposerToolbarLeftGroup,
  ComposerToolbarSpacer,
  ComposerToolbarVoiceSlot,
  MOBILE_COMPOSER_CONTROL_SIZE,
  MOBILE_COMPOSER_DRAFT_TEXT_STYLE,
  MOBILE_COMPOSER_INPUT_LINE_HEIGHT,
  MOBILE_COMPOSER_INPUT_MAX_HEIGHT,
  MOBILE_COMPOSER_INPUT_SINGLE_LINE_HEIGHT,
  MOBILE_COMPOSER_MIN_TOUCH_TARGET,
  VoiceMicWaveCaret,
  resolveMobileComposerVoiceButtonPlacement,
} from '@/session/MobileComposerInputRow';
import { VoiceRecordingPillContent, useMobileVoiceRecordingTimer } from '@/session/VoiceRecordingPill';
import { VoicePillWidthFrame } from '@/session/voicePillWidthMotion';
import { useMobileVoiceProcessingIndicator } from '@/session/useMobileVoiceProcessingIndicator';
import { useHandheldVoiceKey } from '@/handheld/handheldMode';
import {
  claimShortcutAutoVoice,
  consumeShortcutAutoVoice,
  peekShortcutAutoVoice,
  subscribeShortcutAutoVoice,
} from '@/shortcuts/shortcutIntent';
import { useComposerCardTransition } from '@/session/useComposerCardTransition';
import { ComposerKeyboardAvoidingView } from '@/session/ComposerKeyboardAvoidingView';
import { useComposerResize } from '@/session/useComposerResize';
import { useMobileKeyboardState } from '@/session/useMobileKeyboardState';
import {
  resolveVoiceDraftAtFinish,
  isMobileVoiceMicPermissionError,
  mobileVoiceMicPermissionError,
  mobileVoiceRealtimeAudioUnavailableError,
  type MobileVoiceState,
} from '@/session/mobileVoiceInput';
import {
  resolveComposerVoiceHoldActive,
  shouldArmComposerVoiceHold,
} from '@/session/composerVoiceHold';
import { COMPOSER_TEXT_HORIZONTAL_PADDING } from '@/session/composerTextMetrics';
import {
  COMPOSER_TEXT_GEOMETRIC_PADDING_BOTTOM,
  COMPOSER_TEXT_GEOMETRIC_PADDING_TOP,
  COMPOSER_TEXT_PADDING_BOTTOM,
  COMPOSER_TEXT_PADDING_TOP,
} from '@/session/composerTextPlatformMetrics';
import {
  isMobileRealtimeAudioAvailable,
  shouldShowMobileVoiceUi,
} from '@/session/mobileRealtimeAudio';
import {
  discardPendingPrewarm,
  prewarmMobileVoiceStart,
  takePrewarmedMobileVoiceAsr,
  type PrewarmedMobileVoiceAsr,
} from '@/session/mobileVoicePrewarm';
import {
  resolveMobileVoiceRecordingPermission,
  shouldCancelMobileVoiceForBackground,
  waitForMobileVoiceAppActive,
} from '@/session/mobileVoiceStartup';
import {
  CINDY_MANAGED_REFINER_PROVIDER,
  createMobileCindyVoiceCredential,
  MobileCindyVoiceRunContext,
} from '@/session/mobileCindyVoiceSession';
import {
  currentMobileVoiceUiLanguage,
  resolveMobileVoiceRefinementSourceLanguage,
} from '@/session/mobileVoiceLanguage';
import {
  getMobileVoiceInputHistoryForHost,
  recordMobileVoiceInputHistoryForHost,
  updateMobileVoiceInputHistoryEntryForHost,
} from '@/session/mobileVoiceHistoryStore';
import {
  hydrateMobileVoiceDictionary,
  refreshMobileVoiceDictionary,
} from '@/session/mobileVoiceDictionaryCache';
import {
  applyMobileVoiceInteractionSoundToCredential,
  hydrateMobileVoiceInteractionSounds,
} from '@/session/mobileVoiceInteractionSoundStore';
import {
  playMobileVoiceInputEndCue,
} from '@/session/mobileVoiceCue';
import {
  createMobileVoiceControllerSession,
  replayMobileVoiceAudio,
  type MobileVoiceControllerSession,
} from '@/session/mobileVoiceController';
import { createMobileSpeakerGate, warmMobileSpeakerFilter } from '@/session/mobileSpeakerFilter';
import { useMobileFailedVoiceRetry } from '@/session/useMobileFailedVoiceRetry';
import { useSpeakerFilterNotice } from '@/session/useSpeakerFilterNotice';
import {
  createMobileVoiceDictionaryLearningTracker,
  type MobileVoiceDictionaryLearningTracker,
} from '@/session/mobileVoiceDictionaryLearning';
import {
  buildMobileModelSections,
  flattenProviderSections,
  isFastRestorable,
  isSelectedSourceDisconnected,
  resolveRowSelection,
  unavailableSelectionMessageKey,
  type ProviderModelRow,
} from '@/session/providerModelSections';
import type { MobileModelConfiguration } from '@/session/unifiedMobileModels';
import type { AgentKind } from '@cindy/model-providers/types';
import { ModelPickerSheet } from '@/session/ModelPickerSheet';
import { MountOnFirstOpen } from '@/session/MountOnFirstOpen';
import { getCachedProviderShareCatalogs } from '@/device-link/providerShareCatalogCache';
import {
  applyHostModelGroupResult,
  applyHostModelGroupRoute,
  isHostModelGroupFallbackBlocked,
  bindHostModelGroupSession,
  buildDraftModelGroupQuickEffort,
  buildHostModelGroupRouteNote,
  hostModelGroupRowEffort,
  hostModelGroupUnavailableText,
  resolveHostModelGroup,
  resolveHostModelGroupLocationName,
  useHostModelGroupPickerOptions,
  useHostModelGroupsState,
  watchMissingHostModelGroup,
} from '@/session/hostModelGroups';
import { mobileSourceRouteForModel } from '@/session/sourceRouteProviders';
import {
  findPluginEngine,
  pluginEngineModelName,
  resolveNewSessionPluginEngineSelection,
  pluginEngineModelRows,
  pluginEnginePermissionMode,
  hasSettledControlledPluginEngineCatalogue,
  hasSettledPluginEngineCatalogue,
  resolvePluginEngineEffort,
  usePluginEngines,
  PLUGIN_ENGINE_DEFAULT_MODEL,
  type MobilePluginEngineSelection,
  boundByokPickerEngines,
  isBoundByokRoute,
  isBoundByokSelectionAvailable,
} from '@/session/pluginEngines';
import { useNewSessionRemotePluginEngines } from '@/session/useNewSessionRemotePluginEngines';
import { PluginEngineMark } from '@/session/PluginEngineMark';
import { ComposerModelEffortPill, type ComposerEffortShortcut } from '@/session/ComposerModelEffortPill';
import { remoteAgentModelMemoryFor } from '@/session/remoteAgentModelMemory';
import { useNewSessionModelMemory } from '@/session/useNewSessionModelMemory';
import { MobileChoicePickerList } from '@/session/MobileChoicePickerList';
import { NativePermissionSheet } from '@/session/NativePermissionSheet';
import { SheetModal } from '@/session/SheetModal';
import { SheetSurface } from '@/session/SheetSurface';
import { computeContextSheetSnapHeights, type ContextSheetSnap } from '@/session/contextSheetModel';
import {
  buildWorktreeCreateRequest,
  formatWorktreeCreateFailure,
  isExactRemoteSessionClaimed,
  isValidWorktreeBranchPreferenceSnapshot,
  isWorktreeChannelNotAllowedError,
  parseWorktreeCreateResult,
  initialWorktreeProbeEligibility,
  resolveWorktreeEligibility,
  shouldAcceptWorktreeBranchListResult,
  settleWorktreeEligibilityForDisplay,
  settleWorktreeSourceBranchForDisplay,
  shouldShowWorktreeToggle,
  worktreeEligibilityForTarget,
  worktreeEligibilityFromError,
  canSelectOnDemandWorktree,
  worktreeSourceBranchFromPreference,
  type NewSessionWorktreeEligibility,
  type NewSessionWorktreeProbeSnapshot,
  type NewSessionWorktreeSettledBranchSnapshot,
  type NewSessionWorktreeSettledSnapshot,
} from '@/session/newSessionWorktree';
import { useMobileBranchSync } from '@/session/useMobileBranchSync';
import { useMobileCheckout } from '@/session/useMobileCheckout';
import { useNewSessionWorktreeBranchList, type WorktreeBranchListSnapshot } from '@/session/useNewSessionWorktreeBranchList';
import {
  captureWorktreeRepoCacheScope,
  getCachedWorktreeDetectCwd,
  invalidateWorktreeRepoCache,
  putCachedWorktreeDetectCwd,
} from '@/session/worktreeRepoCache';
import { WorktreeBranchSheet } from '@/session/WorktreeBranchSheet';
import { WorktreeCheckoutConflictSheet } from '@/session/WorktreeCheckoutConflictSheet';
import {
  mergeRecentWorkspaceOptions,
  removeRemoteRecentWorkdir,
} from '@/session/remoteRecentWorkdirs';
import { mobileAgentLabel, mobileAgentVendor } from '@/session/sessionAgentSwitch';
import { MobileModelIconMark } from '@/session/MobileProviderMark';
import { draftModelMemoryFor } from '@/session/draftModelMemory';
import { mergedModelMemory, rememberModelChoice, routeContainsModel, type ModelChoice, type ModelSource } from '@/session/mergedModelMemory';
import { composerModelLabel, effortLabelFromRuntime, rowFastEditable } from '@/session/modelPickerRows';
import { codexEffortDescription } from '@/session/modelQuickConfig';
import { isModelCatalogPending, recordModelDisplayName, useModelDisplayName } from '@/session/modelDisplayNameCache';
import { useRemoteAgentCatalogs, useRemoteAgentCatalogsWithStatus } from '@/session/useRemoteAgentCatalogs';
import { restoredRemoteAgentUnusable as restoredRemoteAgentUnusableCheck } from '@/session/remoteAgentCatalogs';
import { useTheme, useThemedStyles, type ThemeColors } from '@/theme';
import { fontWeight, iconSize, iconStroke, lineHeight, navigationChrome, radius, spacing, typeScale } from '@/theme/tokens';

const COMPOSER_INPUT_MULTILINE_CONTENT_THRESHOLD = 34;
const COMPOSER_RESIZE_CHROME_HEIGHT = 34;
const COMPOSER_CARD_CHROME_HEIGHT = 78;
const COMPOSER_ATTACHMENT_ERROR_MAX_LINES = 2;
const COMPOSER_ATTACHMENT_ERROR_RESERVED_HEIGHT = lineHeight.caption * COMPOSER_ATTACHMENT_ERROR_MAX_LINES + 6;
const NEW_SESSION_SCREEN_TOP_PADDING = Platform.OS === 'android' ? 0 : spacing.xl;
const cachedAvailableAgentKindsByDevice = new Map<string, ReadonlySet<NewSessionAgentKind>>();
subscribeMobileAuthOwner(() => {
  cachedAvailableAgentKindsByDevice.clear();
});
subscribeSelfHostedRelayRoute(() => {
  cachedAvailableAgentKindsByDevice.clear();
});

function availableAgentsCacheKey(deviceId: string): string {
  return `${getMobileAuthOwner().accountKey}\u0000${getSelfHostedRelayRouteGeneration()}\u0000${deviceId}`;
}

function targetAgentHasFast(deviceId: string, agentKind: NewSessionAgentKind): boolean {
  return (
    getCachedAgentCapabilities(buildAgentCapabilitiesCacheKey(deviceId, agentKind))?.hasFastMode === true
  );
}

function flatModelsForUnsupportedHost(
  deviceId: string,
  agentKind: NewSessionAgentKind,
  providersUnsupported: boolean,
): readonly MobileModelOption[] | undefined {
  if (!providersUnsupported || !deviceId) return undefined;
  return getCachedAgentCapabilities(buildAgentCapabilitiesCacheKey(deviceId, agentKind))?.availableModels;
}

interface WorktreeBranchPreferenceWriteTransaction {
  seq: number;
  key: string;
  sourceBranch: string;
  revisionAtStart: number;
  status: 'writing' | 'unknown' | 'committed';
}

interface WorktreeBranchCompatibilitySelection {
  key: string;
  sourceBranch: string;
}

export default function NewRemoteSessionScreen() {
  const creatingRef = useRef(false);
  return (
    <NewSessionLayout creatingRef={creatingRef}><NewRemoteSessionContent creatingRef={creatingRef} /></NewSessionLayout>
  );
}

function NewSessionHeaderOptions({ transparent, surface, tint }: { transparent: boolean; surface: string; tint: string }) {
  const options = useMemo(() => ({ headerShown: true, headerBackVisible: false, headerShadowVisible: false, title: '',
    headerTransparent: transparent, headerStyle: { backgroundColor: transparent ? 'transparent' : surface },
    headerTintColor: tint }), [transparent, surface, tint]);
  return <Stack.Screen options={options} />;
}

function NewRemoteSessionContent({ creatingRef }: { creatingRef: { current: boolean };
}) {
  const styles = useThemedStyles(makeStyles);
  const { colors } = useTheme();
  const { t, i18n: i18nInstance } = useTranslation();
  const paneLayout = useSessionPaneLayout();
  const sidebarToggle = useSessionSidebarToggleControl();
  const wallpaper = useWallpaper();
  const readingSurface = useWallpaperReadingSurface(wallpaper);
  const headerHeight = useOptionalHeaderHeight();
  const wallpaperUnderHeader = Platform.OS === 'ios' && !paneLayout.persistent && wallpaper.selected !== 'none';
  const systemBack = useSystemNavigationBack();
  const paneHeader = Platform.OS === 'ios' && paneLayout.persistent && !systemBack;
  const buildLabel = __DEV__
    ? formatMobileBuildLabel(normalizeBuildInfo({
        source: process.env.EXPO_PUBLIC_XDT_GIT_SOURCE,
        branch: process.env.EXPO_PUBLIC_XDT_GIT_BRANCH,
        commit: process.env.EXPO_PUBLIC_XDT_GIT_COMMIT,
        version: Constants.nativeAppVersion ?? Constants.expoConfig?.version,
        buildNumber: Constants.nativeBuildVersion ?? Constants.expoConfig?.ios?.buildNumber,
        metroHost: (Constants.expoConfig as { hostUri?: string } | null)?.hostUri,
      }))
    : null;
  const params = useLocalSearchParams<{
    deviceId?: string;
    deviceName?: string;
    deviceOptions?: string;
    workingDir?: string;
    deviceExplicit?: string;
    visualFocusComposer?: string;
    composerMorph?: string;
    visualDraft?: string;
    suggestion?: string;
    draft?: string;
    shortcutVoiceId?: string;
    recoverySessionId?: string;
    editSessionId?: string;
    creationError?: string;
  }>();
  const routeDeviceId = String(params.deviceId ?? '');
  const shortcutVoiceId = readRouteString(params.shortcutVoiceId);
  const routeDeviceName = deviceDisplayName(routeDeviceId, typeof params.deviceName === 'string' ? params.deviceName : undefined);
  const initialWorkingDir = readRouteString(params.workingDir);
  const visualFocusComposer = MOBILE_VISUAL_MOCK_ENABLED && readRouteString(params.visualFocusComposer) === '1';
  const [entryMorph] = useState(() => readComposerEntry(readRouteString(params.composerMorph) ?? undefined));
  const navigation = useNavigation();
  useEffect(() => {
    if (!entryMorph) return;
    const restore = () => navigation.setOptions({ animation: 'default' });
    const unsubscribe = navigation.addListener('transitionEnd' as never, restore);
    const fallback = setTimeout(restore, 1600);
    return () => { unsubscribe(); clearTimeout(fallback); };
  }, [entryMorph, navigation]);
  const composerDock = useComposerDock();
  const visualInitialDraft = MOBILE_VISUAL_MOCK_ENABLED ? readRouteString(params.visualDraft) : null;
  const router = useRouter();
  const nativeSelectionSheet = Platform.OS === 'ios' || Platform.OS === 'android';
  const auth = useAuth();
  const outboxOwner = useSyncExternalStore(subscribeMobileAuthOwner, getMobileAuthOwner, getMobileAuthOwner);
  const selfHostedRelayRouteGeneration = useSyncExternalStore(
    subscribeSelfHostedRelayRoute,
    getSelfHostedRelayRouteGeneration,
    getSelfHostedRelayRouteGeneration,
  );
  const [selectedDeviceId, setSelectedDeviceId] = useState(routeDeviceId);
  const [selectedDeviceName, setSelectedDeviceName] = useState(routeDeviceName);
  const {
    getConnectionEpoch,
    getPresenceAvailability,
    invoke,
    openLink,
    holdBackgroundConnection,
    subscribe,
    unsubscribe,
    onAgentsChanged,
  } = useDeviceLinkActions();
  const {
    status: deviceLinkStatus,
    connectionEpoch,
    deviceConnectionEpoch,
    deviceAvailable,
    devicePresenceEpoch: worktreePresenceEpoch,
    rosterVersion,
    presenceSnapshots: livePresenceSnapshots,
  } = useDeviceLinkNewSessionState(selectedDeviceId);
  const revokedDevices = useRevokedDevices();
  const deviceLinkStatusRef = useRef(deviceLinkStatus);
  deviceLinkStatusRef.current = deviceLinkStatus;
  const routeDeviceFallback = useMemo<NewSessionDeviceOption | null>(
    () => routeDeviceId ? { deviceId: routeDeviceId, name: deviceDisplayName(routeDeviceId, routeDeviceName) } : null,
    [routeDeviceId, routeDeviceName],
  );
  const routeDeviceOptions = useMemo(
    () => parseNewSessionDeviceOptions(params.deviceOptions, routeDeviceFallback),
    [params.deviceOptions, routeDeviceFallback],
  );
  const routeDeviceExplicit = !!routeDeviceId
    && (readRouteString(params.deviceExplicit) === '1' || !!initialWorkingDir || routeDeviceOptions.length <= 1);
  const deviceOptions = useMemo(
    () => {
      void rosterVersion;
      return mergeLiveNewSessionDeviceOptions({
        routeOptions: routeDeviceOptions,
        presenceSnapshots: livePresenceSnapshots,
        revokedDeviceIds: revokedDevices,
        selfDeviceId: auth.deviceId,
        pinnedDeviceIds: selectedDeviceId ? [selectedDeviceId] : (routeDeviceId ? [routeDeviceId] : []),
      });
    },
    [
      auth.deviceId,
      livePresenceSnapshots,
      revokedDevices,
      rosterVersion,
      routeDeviceId,
      routeDeviceOptions,
      selectedDeviceId,
    ],
  );
  const initialNewSessionPreferences = useRef<NewSessionStoredPreferences | null | undefined>(undefined);
  if (initialNewSessionPreferences.current === undefined) {
    const cachedPreferences = peekNewSessionPreferences();
    initialNewSessionPreferences.current = cachedPreferences && startNewTaskWithDefaultPermission(cachedPreferences);
  }
  const [newSessionPreferences, setNewSessionPreferences] = useState<NewSessionStoredPreferences | null>(
    () => initialNewSessionPreferences.current ?? null,
  );
  const newSessionPreferencesRef = useRef(newSessionPreferences);
  newSessionPreferencesRef.current = newSessionPreferences;
  const workingDirPreferenceOverridesRef = useRef<Record<string, string>>({});
  const workspaceKindPreferenceOverridesRef = useRef<Record<string, NewSessionWorkspaceKind>>({});
  const permissionPreferenceOverrideRef = useRef<string | null>(null);
  const [newSessionPreferencesLoaded, setNewSessionPreferencesLoaded] = useState(() => newSessionPreferences !== null);
  const [devicePickerOpen, setDevicePickerOpen] = useState(false);
  const defaultDeviceScopeKey = [
    auth.deviceId ?? '',
    routeDeviceId,
    routeDeviceName,
    initialWorkingDir ?? '',
    routeDeviceExplicit ? 'explicit' : 'default',
  ].join('|');
  const defaultDeviceOptions = useStableNewSessionDefaultDeviceOptions({
    routeDeviceOptions,
    deviceOptions,
    newSessionPreferencesLoaded,
    scopeKey: defaultDeviceScopeKey,
  });
  const preferredDefaultDevice = useMemo(
    () => pickNewSessionDefaultDevice({
      deviceOptions: defaultDeviceOptions,
      preferredDeviceId: newSessionPreferences?.device?.deviceId,
      routeDevice: routeDeviceFallback,
      routeDeviceExplicit,
    }),
    [defaultDeviceOptions, newSessionPreferences?.device?.deviceId, routeDeviceExplicit, routeDeviceFallback],
  );
  const selectedDeviceOption = useMemo(
    () => deviceOptions.find((option) => option.deviceId === selectedDeviceId) ?? routeDeviceFallback,
    [deviceOptions, routeDeviceFallback, selectedDeviceId],
  );
  const selectedDeviceLabel = selectedDeviceId ? deviceDisplayName(selectedDeviceId, selectedDeviceOption?.name || selectedDeviceName, deviceOptions) : t('session.new.selectDevice');
  const maker = useMobileMakerTransport(selectedDeviceId);
  const workspaceSessions = useRemoteDeviceWorkspaceSessions(selectedDeviceId);
  const projectAliases = useRemoteProjectAliases([selectedDeviceId]);
  const projectInfoSnapshots = useProjectInfoSnapshots();
  const projectInfo = projectInfoSnapshots.get(selectedDeviceId);
  useSyncExternalStore(subscribeColdStart, getColdStartRevision, getColdStartRevision);
  const cachedWorkspaces = getColdStartValue('directories', selectedDeviceId, { allowRetainedDisplay: true });
  const registeredProjects = useRegisteredProjects(
    selectedDeviceId,
    invoke,
    deviceAvailable,
    deviceConnectionEpoch,
  );
  const projectOptions = useMemo(
    () => buildNewSessionProjectOptions({
      sessions: workspaceSessions,
      deviceId: selectedDeviceId,
      projectAliases,
      registered: registeredProjects.rows,
      cached: cachedWorkspaces ?? undefined,
    }),
    [selectedDeviceId, workspaceSessions, projectAliases, registeredProjects.rows, cachedWorkspaces],
  );
  const recentWorkspaces = useMemo(
    () => mergeRecentWorkspaceOptions({
      sessionWorkspaces: projectOptions,
      hostRecentWorkdirs: registeredProjects.allRows,
      hostAuthoritative: registeredProjects.authoritative,
      deviceId: selectedDeviceId,
      projectAliases: projectInfoSnapshots,
      limit: Number.POSITIVE_INFINITY,
    }),
    [
      projectInfoSnapshots,
      projectOptions,
      registeredProjects.allRows,
      registeredProjects.authoritative,
      selectedDeviceId,
    ],
  );
  const initialWorkspaceCandidates = useMemo(
    () => recentWorkspaces.filter((item) => item.exists !== false),
    [recentWorkspaces],
  );
  const workspaceQuickPicks = useMemo(
    () => initialWorkspaceCandidates.slice(0, 6),
    [initialWorkspaceCandidates],
  );
  const handleRemoveRecentWorkspace = useCallback((path: string) => {
    if (!selectedDeviceId) return;
    const name = recentWorkspaces.find((item) => item.workingDir === path)?.title ?? path;
    Alert.alert(
      t('session.new.removeRecentDirTitle'),
      t('session.new.removeRecentDirConfirm', { name }),
      [
        { text: t('shared.cancel'), style: 'cancel' },
        {
          text: t('session.new.removeRecentDirAction'),
          style: 'destructive',
          onPress: () => {
            void removeRemoteRecentWorkdir(invoke, selectedDeviceId, path).then((res) => {
              if (res.ok) {
                registeredProjects.removeLocalRow(path);
              } else {
                Alert.alert(t('session.new.removeRecentDirFailed'));
              }
            });
          },
        },
      ],
    );
  }, [invoke, recentWorkspaces, registeredProjects, selectedDeviceId, t]);
  const [draft, setDraft] = useState<NewSessionDraft>(() => createInitialNewSessionDraft({
    initialWorkingDir, visualInitialDraft, routeDraft: params.draft, suggestion: params.suggestion, t,
  }));
  const [firstMessageStore] = useState(() => createNewSessionDraftTextStore(draft.firstMessage));
  const firstMessageRef = useRef(draft.firstMessage);
  const [planModeDraftOn, setPlanModeDraftOn] = useState(false);
  const prePlanPermissionModeRef = useRef<string | null>(null);
  const firstMessageSelectionRef = useRef({ start: draft.firstMessage.length, end: draft.firstMessage.length });
  const setFirstMessageSelection = useCallback(
    (selection: { start: number; end: number }) => firstMessageStore.setSelection(selection),
    [firstMessageStore],
  );
  const [creating, setCreating] = useState(false);
  const [createStartedAt, setCreateStartedAt] = useState<number | null>(null);

  const [error, setError] = useState<NewSessionError | null>(() => newSessionErrorFromRoute(params));
  const [capabilitiesState, setCapabilitiesState] = useState<{
    key: string;
    value: MobileAgentCapabilities | null;
  }>(() => {
    const key = selectedDeviceId ? buildAgentCapabilitiesCacheKey(selectedDeviceId, draft.agentKind) : '';
    return {
      key,
      value: key ? getCachedAgentCapabilities(key) : null,
    };
  });
  const activeCapabilitiesKey = selectedDeviceId
    ? buildAgentCapabilitiesCacheKey(selectedDeviceId, draft.agentKind)
    : '';
  const capabilities = capabilitiesState.key === activeCapabilitiesKey
    ? capabilitiesState.value
    : (activeCapabilitiesKey ? getCachedAgentCapabilities(activeCapabilitiesKey) : null);
  const setCapabilities = useCallback(
    (next: MobileAgentCapabilities | null, keyOverride?: string) => {
      setCapabilitiesState({
        key: keyOverride ?? (selectedDeviceIdRef.current ? buildAgentCapabilitiesCacheKey(selectedDeviceIdRef.current, draftAgentKindRef.current) : ''),
        value: next,
      });
    },
    [],
  );
  const draftAgentKindRef = useRef(draft.agentKind);
  draftAgentKindRef.current = draft.agentKind;
  const [capabilitiesLoading, setCapabilitiesLoading] = useState(false);
  const [, setCapabilitiesError] = useState<string | null>(null);
  const [browseOpen, setBrowseOpen] = useState(false);
  const [browsePath, setBrowsePath] = useState('');
  const [browseParent, setBrowseParent] = useState<string | null>(null);
  const [browseEntries, setBrowseEntries] = useState<RemoteDirectoryEntry[]>([]);
  const [browseDrives, setBrowseDrives] = useState<RemoteDirectoryDrive[]>([]);
  const [browseLoading, setBrowseLoading] = useState(false);
  const [browseError, setBrowseError] = useState<string | null>(null);
  const [showHiddenDirectories, setShowHiddenDirectories] = useState(false);
  const [contextSheetOpen, setContextSheetOpen] = useState(false);
  const [contextSheetView, setContextSheetView] = useState<'main' | 'goal' | 'collab'>('main');
  const contextSheetMediaLibraryEnabled = canBrowsePhotoLibraryDirectly(Platform.OS);
  const [collabDraft, setCollabDraft] = useState<OrcaWorkerFormValue | null>(null);
  const [collabEntryStatus, setCollabEntryStatus] = useState<OrcaCollabEntryStatus>('loading');
  const executionMakerForDevice = useCallback(
    (targetDeviceId: string) => createMobileMakerTransport({ deviceId: targetDeviceId, invoke }),
    [invoke],
  );
  const [remoteAgentChoice, setRemoteAgentChoice] = useState<{
    controlledDeviceId: string;
    pick: NewSessionRemoteAgentPick;
    restored?: true;
  } | null>(null);
  const remoteAgentPick = remoteAgentChoice
    && remoteAgentChoice.controlledDeviceId === selectedDeviceId
    && remoteAgentChoice.pick.agentKind === draft.agentKind
    ? remoteAgentChoice.pick
    : null;
  const [pluginEngineChoice, setPluginEngineChoice] = useState<NewSessionPluginEngineChoice>(null);
  const [modelSheetOpen, setModelSheetOpen] = useState(false);
  const pluginScreenFocused = useIsFocused();
  const [pluginAppActive, setPluginAppActive] = useState(() => getEffectiveAppState() === 'active');
  useEffect(() => {
    const subscription = subscribeAppForegroundState((nextState) => {
      setPluginAppActive(nextState === 'active');
    });
    return () => { subscription.remove(); };
  }, []);
  const pluginPushRefreshActive = pluginScreenFocused && pluginAppActive;
  const pluginEngineDraftEligible = !!selectedDeviceId && !isSharedTaskPeer(selectedDeviceId);
  const pluginEngines = usePluginEngines(
    maker,
    selectedDeviceId,
    pluginEngineDraftEligible,
    pluginPushRefreshActive,
    deviceConnectionEpoch,
  );
  const pluginEngineKeepDeviceIds = useMemo(
    () => (
      pluginEngineChoice?.controlledDeviceId === selectedDeviceId && pluginEngineChoice.selection.deviceId
        ? [pluginEngineChoice.selection.deviceId]
        : []
    ),
    [pluginEngineChoice, selectedDeviceId],
  );
  const remotePluginEngines = useNewSessionRemotePluginEngines({
    controlledDeviceId: selectedDeviceId,
    eligible: pluginEngineDraftEligible,
    pickerOpen: modelSheetOpen,
    pushRefreshActive: pluginPushRefreshActive,
    invoke,
    keepDeviceIds: pluginEngineKeepDeviceIds,
    connectionEpoch: deviceConnectionEpoch,
  });
  const deviceProviders = useDeviceProviders(
    selectedDeviceId || undefined,
    modelSheetOpen,
  );
  const boundByokEngines = useMemo(
    () => boundByokPickerEngines(selectedDeviceId, deviceProviders.mobileBoundByok),
    [selectedDeviceId, deviceProviders.mobileBoundByok],
  );
  const allDraftPluginEnginesRaw = useMemo(
    () => [...pluginEngines.engines, ...boundByokEngines, ...remotePluginEngines.engines],
    [pluginEngines.engines, boundByokEngines, remotePluginEngines.engines],
  );
  const activePluginEngineRaw = useMemo(() => {
    if (!pluginEngineChoice || pluginEngineChoice.controlledDeviceId !== selectedDeviceId) return null;
    return resolveNewSessionPluginEngineSelection(
      allDraftPluginEnginesRaw,
      pluginEngineChoice.selection,
      pluginEngineChoice.permissionMode,
    );
  }, [allDraftPluginEnginesRaw, pluginEngineChoice, selectedDeviceId]);
  const boundByokNeedsReselection = !!pluginEngineChoice && pluginEngineChoice.controlledDeviceId === selectedDeviceId
    && isBoundByokRoute(pluginEngineChoice.selection.providerId)
    && !activePluginEngineRaw;
  const pluginEnginePick = useMemo(() => activePluginEngineRaw
    ? {
        providerId: activePluginEngineRaw.providerId,
        model: activePluginEngineRaw.modelId,
        effort: activePluginEngineRaw.effort ?? '',
        permissionMode: activePluginEngineRaw.permissionMode,
        ...(activePluginEngineRaw.engine.deviceId ? { agentDeviceId: activePluginEngineRaw.engine.deviceId } : {}),
      }
    : null, [activePluginEngineRaw]);
  const [modelGroupChoice, setModelGroupChoice] = useState<NewSessionModelGroupChoice>(null);
  const modelGroupChoiceRef = useRef(modelGroupChoice);
  modelGroupChoiceRef.current = modelGroupChoice;
  const [attachedSourceRouteChoice, setAttachedSourceRouteChoice] = useState<{ controlledDeviceId: string; id: string } | null>(null);
  const [pinnedSourceDeviceId, setPinnedSourceDeviceId] = useState<string | null>(null);
  const sourcePinned = !!selectedDeviceId && pinnedSourceDeviceId === selectedDeviceId;
  const { payload: hostModelGroupsPayload, unsupported: hostModelGroupsUnsupported } =
    useHostModelGroupsState(selectedDeviceId, maker, pluginEngineDraftEligible, connectionEpoch);
  const hostModelGroups = hostModelGroupsPayload?.groups ?? null;
  const activeHostModelGroup = useMemo(
    () => (modelGroupChoice && modelGroupChoice.controlledDeviceId === selectedDeviceId
      ? hostModelGroups?.find((group) => group.id === modelGroupChoice.id) ?? null
      : null),
    [modelGroupChoice, hostModelGroups, selectedDeviceId],
  );
  const pendingModelGroupChoice = useMemo(
    () => (modelGroupChoice
      && modelGroupChoice.controlledDeviceId === selectedDeviceId
      && !activeHostModelGroup
      && !hostModelGroupsUnsupported
        ? modelGroupChoice
        : null),
    [modelGroupChoice, selectedDeviceId, activeHostModelGroup, hostModelGroupsUnsupported],
  );
  const effectiveModelGroupId = activeHostModelGroup?.id ?? pendingModelGroupChoice?.id ?? null;
  const effectiveModelGroupName =
    activeHostModelGroup?.name ?? pendingModelGroupChoice?.name ?? pendingModelGroupChoice?.id ?? null;
  const modelGroupDraftEffort = effectiveModelGroupId && modelGroupChoice?.id === effectiveModelGroupId
    ? (modelGroupChoice.effort ?? null)
    : null;
  const recoveredPluginEngineRoute = useMemo(() => {
    if (!pluginEngineChoice || pluginEngineChoice.controlledDeviceId !== selectedDeviceId || effectiveModelGroupId || sourcePinned) return null;
    const selection = pluginEngineChoice.selection;
    return mobileSourceRouteForModel(hostModelGroupsPayload, {
      agent: 'acp',
      providerId: selection.providerId,
      modelId: selection.modelId,
      agentDeviceId: selection.deviceId ?? null,
    }, attachedSourceRouteChoice?.controlledDeviceId === selectedDeviceId ? attachedSourceRouteChoice.id : null);
  }, [pluginEngineChoice, selectedDeviceId, effectiveModelGroupId, sourcePinned, hostModelGroupsPayload, attachedSourceRouteChoice]);
  const recoveredPluginEngineRouteAvailable = Boolean(recoveredPluginEngineRoute);
  const recoveredPluginRouteId = pluginEnginePick || effectiveModelGroupId ? null : recoveredPluginEngineRoute?.id ?? null;
  const recoveredPluginEffort = !pluginEnginePick && recoveredPluginEngineRoute
    ? pluginEngineChoice?.selection.effort || null
    : null;
  const recoveredPluginPermissionMode = !pluginEnginePick && recoveredPluginEngineRoute
    ? pluginEngineChoice?.permissionMode || null
    : null;
  const activeDraftSourceRoute = useMemo(() => {
    if (effectiveModelGroupId || sourcePinned) return null;
    if (!pluginEnginePick && recoveredPluginEngineRoute) return recoveredPluginEngineRoute;
    const builtIn = remoteAgentPick ?? draft;
    const selected = pluginEnginePick ?? builtIn;
    if (!selected.providerId) return null;
    return mobileSourceRouteForModel(hostModelGroupsPayload, {
      agent: pluginEnginePick ? 'acp' : builtIn.agentKind,
      providerId: selected.providerId,
      modelId: selected.model,
      agentDeviceId: pluginEnginePick ? pluginEnginePick.agentDeviceId ?? null : remoteAgentPick?.deviceId ?? null,
    }, attachedSourceRouteChoice?.controlledDeviceId === selectedDeviceId ? attachedSourceRouteChoice.id : null);
  }, [effectiveModelGroupId, sourcePinned, remoteAgentPick, draft.agentKind, draft.providerId, draft.model,
    pluginEnginePick, recoveredPluginEngineRoute, hostModelGroupsPayload, attachedSourceRouteChoice, selectedDeviceId]);
  const activeDraftSourceRouteId = activeDraftSourceRoute?.id ?? null;
  const collabLeadModel = useMemo<OrcaWorkerLeadModelDefault | null>(() => {
    if (effectiveModelGroupId) {
      return {
        agent: draft.agentKind,
        model: draft.model,
        providerId: draft.providerId,
        effort: draft.effort || null,
        fast: draft.fastMode,
        modelGroup: {
          id: effectiveModelGroupId,
          name: effectiveModelGroupName ?? effectiveModelGroupId,
          isSourceRoute: false,
        },
      };
    }
    if (pluginEnginePick) {
      return {
        agent: 'acp',
        model: pluginEnginePick.model,
        providerId: pluginEnginePick.providerId,
        effort: pluginEnginePick.effort || null,
        ...(activeDraftSourceRouteId
          ? { modelGroup: { id: activeDraftSourceRouteId, name: activeDraftSourceRoute?.name, isSourceRoute: true } }
          : {}),
      };
    }
    const source = remoteAgentPick ?? draft;
    if (!source.model) return null;
    return {
      agent: source.agentKind,
      model: source.model,
      providerId: source.providerId,
      effort: source.effort || null,
      fast: source.fastMode,
      ...(activeDraftSourceRouteId
        ? { modelGroup: { id: activeDraftSourceRouteId, name: activeDraftSourceRoute?.name, isSourceRoute: true } }
        : {}),
    };
  }, [activeDraftSourceRoute?.name, activeDraftSourceRouteId, draft, effectiveModelGroupId, effectiveModelGroupName, pluginEnginePick, remoteAgentPick]);
  const workerAgentLocationSupported = !!selectedDeviceId
    && !isSharedTaskPeer(selectedDeviceId)
    && capabilities?.supportsOrcaWorkerAgentDevice === true;
  const collabForm = useOrcaWorkerForm({
    maker,
    executionMakerForDevice,
    executionDevicesEnabled: true,
    prefsScope: outboxOwner.accountKey || null,
    taskHostDeviceId: selectedDeviceId,
    active: contextSheetOpen && contextSheetView === 'collab',
    setSheetOpen: setContextSheetOpen,
    connectionEpoch,
    leadAgentDeviceId: pluginEnginePick?.agentDeviceId ?? remoteAgentPick?.deviceId ?? null,
    leadPermissionMode: pluginEnginePick?.permissionMode ?? draft.permissionMode,
    leadModel: collabLeadModel,
    agentLocationSelectable: workerAgentLocationSupported,
    modelGroupSelectable: !!selectedDeviceId && !isSharedTaskPeer(selectedDeviceId) && capabilities?.supportsOrcaWorkerModelGroup === true,
    leadHasWork: false,
    screenFocused: pluginPushRefreshActive,
  });
  const collabTarget = useMemo(() => ({
    orcaRole: null,
    workspaceKind: draft.workspaceKind,
    workingDir: draft.workingDir || null,
    remoteHostId: null,
  }), [draft.workingDir, draft.workspaceKind]);
  const collabEligible = isOrcaCollabEligible(collabTarget)
    && (!pluginEnginePick?.agentDeviceId || workerAgentLocationSupported)
    && (remoteAgentPick === null || workerAgentLocationSupported);
  const collabTargetKey = orcaCollabDraftTargetKey(selectedDeviceId, draft.workspaceKind, draft.workingDir);
  const collabDraftTargetRef = useRef<string | null>(null);
  useEffect(() => {
    if (collabDraftTargetRef.current !== collabTargetKey) setCollabDraft(null);
  }, [collabTargetKey]);
  useEffect(() => {
    if (!contextSheetOpen || !collabEligible || !selectedDeviceId) return undefined;
    let cancelled = false;
    setCollabEntryStatus('loading');
    void readOrcaCollabEntryStatus(maker, collabTarget, pluginEnginePick ? 'acp' : draft.agentKind)
      .then((status) => { if (!cancelled) setCollabEntryStatus(status); });
    return () => { cancelled = true; };
  }, [collabEligible, collabTarget, connectionEpoch, contextSheetOpen, draft.agentKind, maker, pluginEnginePick, selectedDeviceId]);
  const openCollabDraftForm = useCallback(() => {
    if (collabDraft) {
      collabForm.restore(collabDraft);
    } else {
      collabForm.reset();
    }
    setContextSheetView('collab');
  }, [collabDraft, collabForm]);
  const [goalBusy, setGoalBusy] = useState(false);
  const [goalError, setGoalError] = useState<string | null>(null);
  const [createProjectOpen, setCreateProjectOpen] = useState(false);
  const createProjectPending = useRef(false);
  const pendingImportRef = useRef<{ deviceId: string; importId: string } | null>(null);
  useEffect(() => {
    if (!selectedDeviceId || deviceAvailable === false) return;
    if ((projectInfo?.settingsVersion ?? 0) < HOST_PROJECT_SETTINGS_VERSION_ASYNC_IMPORT) return;
    void refreshMobileProjectImports(selectedDeviceId, invoke);
  }, [deviceAvailable, deviceConnectionEpoch, invoke, projectInfo?.settingsVersion, selectedDeviceId]);
  const [workspacePickerOpen, setWorkspacePickerOpen] = useState(false);
  useRefreshProjectsWhenPickerOpens(workspacePickerOpen, registeredProjects.refreshOnOpen);
  const workspacePickerHostRef = useRef<ViewInstance>(null);
  const workspacePickerAnchorRef = useRef<ViewInstance>(null);
  const [workspacePickerFrame, setWorkspacePickerFrame] = useState<WorkspacePickerFrame | null>(null);
  const measureWorkspacePicker = useCallback(() => {
    if (nativeSelectionSheet || !workspacePickerOpen) return;
    workspacePickerAnchorRef.current?.measureInWindow((x, y, width, height) => {
      workspacePickerHostRef.current?.measureInWindow((hostX, hostY, hostWidth, hostHeight) => {
        setWorkspacePickerFrame(resolveWorkspacePickerFrame(
          { x, y, width, height },
          { x: hostX, y: hostY, width: hostWidth, height: hostHeight },
          spacing.xs,
        ));
      });
    });
  }, [nativeSelectionSheet, workspacePickerOpen]);
  useLayoutEffect(() => {
    if (workspacePickerOpen) measureWorkspacePicker();
    else setWorkspacePickerFrame(null);
  }, [workspacePickerOpen, measureWorkspacePicker]);
  const [permissionSheetOpen, setPermissionSheetOpen] = useState(false);
  const [agentPickerOpen, setAgentPickerOpen] = useState(false);
  const [availableAgentKinds, setAvailableAgentKinds] =
    useState<ReadonlySet<NewSessionAgentKind> | null>(() => (
      selectedDeviceId ? (cachedAvailableAgentKindsByDevice.get(availableAgentsCacheKey(selectedDeviceId)) ?? null) : null
    ));
  const [availableAgentRefreshNonce, setAvailableAgentRefreshNonce] = useState(0);
  const [availableAgentRosterRefreshNonce, setAvailableAgentRosterRefreshNonce] = useState(0);
  const rosterRecoveryIdentityRef = useRef<{
    deviceId: string;
    connectionEpoch: number;
    presenceEpoch: number;
  } | null>(null);
  const [worktreeProbe, setWorktreeProbe] = useState<NewSessionWorktreeProbeSnapshot | null>(null);
  const [worktreeDetectRetryNonce, setWorktreeDetectRetryNonce] = useState(0);
  const [worktreeBranchList, setWorktreeBranchList] =
    useState<WorktreeBranchListSnapshot | null>(null);
  const [worktreeBranchSheetOpen, setWorktreeBranchSheetOpen] = useState(false);
  const [pendingCheckoutHandoff, setPendingCheckoutHandoff] = useState(false);
  const pendingCheckoutBranchRef = useRef<{ branch: string; deviceId: string; baseRepo: string } | null>(null);
  const mainCheckoutBusyRef = useRef(false);
  const [worktreeBranchSheetSnap, setWorktreeBranchSheetSnap] =
    useState<ContextSheetSnap>('half');
  const [worktreeBranchPreferenceSavingKey, setWorktreeBranchPreferenceSavingKey] =
    useState<string | null>(null);
  const [worktreeBranchPreferenceReadyKey, setWorktreeBranchPreferenceReadyKey] =
    useState<string | null>(null);
  const [worktreeBranchPreferencePullRetryNonce, setWorktreeBranchPreferencePullRetryNonce] =
    useState(0);
  const [worktreeBranchPreferenceErrorKey, setWorktreeBranchPreferenceErrorKey] =
    useState<string | null>(null);
  const [worktreeBranchCompatibilitySelection, setWorktreeBranchCompatibilitySelection] =
    useState<WorktreeBranchCompatibilitySelection | null>(null);
  const worktreeDetectSeqRef = useRef(0);
  const worktreeBranchListSeqRef = useRef(0);
  const worktreeBranchPreferencePullSeqRef = useRef(0);
  const worktreeBranchPreferenceWriteSeqRef = useRef(0);
  const worktreeBranchPreferenceWriteTargetRef = useRef<string | null>(null);
  const worktreeBranchPreferenceReadyKeyRef = useRef<string | null>(null);
  const worktreeBranchPreferenceSyncKeyRef = useRef('');
  const worktreeBranchPreferenceAuthorityReadRef = useRef<{
    syncKey: string;
    ignoredSnapshot: unknown;
  } | null>(null);
  const worktreeBranchPreferenceTransactionRef =
    useRef<WorktreeBranchPreferenceWriteTransaction | null>(null);
  const worktreeBranchRenderedRef = useRef({ key: '', sourceBranch: '' });
  const worktreeBranchTargetRef = useRef({ deviceId: '', workingDir: '' });
  const worktreeEligibilityRef = useRef<NewSessionWorktreeEligibility>({ status: 'probing' });
  const worktreeSettledRef = useRef<NewSessionWorktreeSettledSnapshot | null>(null);
  const worktreeSettledBranchRef = useRef<NewSessionWorktreeSettledBranchSnapshot | null>(null);
  const worktreeSourceBranchRef = useRef('HEAD');
  const [attachments, setAttachments] = useState<RemoteSerializedAttachment[]>([]);
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const [mediaAssetAttachments, setMediaAssetAttachments] = useState<Record<string, string>>({});
  const mediaTapAcceptedRef = useRef(false);
  const [attachmentPreviews, setAttachmentPreviews] = useState<Record<string, string>>({});
  const [composerPreviewAttachmentId, setComposerPreviewAttachmentId] = useState<string | null>(null);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const latestUploadError = useRef<string | null>(null);
  const outboxRecoveryRef = useRef<DurableOutboxRecord | null>(null);
  const userTouchedDeviceRef = useRef(false);
  const {
    marks: voiceDictationMarks,
    noteRestoredFirstMessage: noteRestoredVoiceDictation,
  } = useNewSessionVoiceDictationStoreMarks(firstMessageStore);
  const restoreCreationDraft = useCallback((
    saved: NewSessionDraft,
    files: RemoteSerializedAttachment[],
    plan?: { enabled: boolean; restorePermissionMode: string | null },
    controlledDeviceId?: string,
  ) => {
    restoreNewSessionDraft(
      {
        setRemoteAgentChoice,
        setPluginEngineChoice,
        setModelGroupChoice,
        setAttachedSourceRouteChoice,
        setPinnedSourceDeviceId,
        userTouchedWorkspaceRef,
        userTouchedRuntimeRef,
        appliedPermissionMemoryRef,
        runtimeActionSeqRef,
        firstMessageRef,
        firstMessageSelectionRef,
        setFirstMessage: firstMessageStore.setText,
        setFirstMessageSelection,
        attachmentsRef,
        setAttachments,
        setPlanModeDraftOn,
        prePlanPermissionModeRef,
        setDraft,
      },
      saved,
      files,
      plan,
      controlledDeviceId,
    );
    const restoredPermission = saved.pluginEngine?.permissionMode
      ?? (saved.permissionMode === 'plan' ? plan?.restorePermissionMode : saved.permissionMode);
    if (restoredPermission) {
      permissionPreferenceOverrideRef.current = restoredPermission;
      setNewSessionPreferences((prev) => prev ? { ...prev, lastPermissionMode: restoredPermission } : prev);
    }
    noteRestoredVoiceDictation(saved);
  }, [firstMessageStore, noteRestoredVoiceDictation, setFirstMessageSelection]);
  function removeCollabDraft() {
    setCollabDraft(null);
    editRecoveredDraft({ collabDraft: null });
  }
  const leaveForeignOutboxRecovery = useCallback(() => {
    const record = outboxRecoveryRef.current;
    if (!record || record.accountId === getMobileAuthOwner().accountKey) return false;
    router.replace('/devices');
    return true;
  }, [router]);
  const hasRecoveryInput = () => !!(outboxRecoveryRef.current || collabDraft
    || firstMessageRef.current || attachmentsRef.current.length || hasAttachmentInput()
    || incomingShareReceivedRef.current || userTouchedDeviceRef.current
    || userTouchedRuntimeRef.current || userTouchedWorkspaceRef.current);
  const { edit: editRecoveredDraft, flush: flushRecoveredDraft } = useNewSessionDurableEdit({
    sessionId: String(params.recoverySessionId ?? ''), deviceId: routeDeviceId, owner: outboxOwner,
    getToken: auth.getAccessToken,
    hasInput: hasRecoveryInput,
    leaveForeignRecovery: leaveForeignOutboxRecovery,
    onError: (error) => setError(formatRemoteError(error)),
    onEdited: (record) => { outboxRecoveryRef.current = record; },
    onRestore: (record) => {
      outboxRecoveryRef.current = record;
      userTouchedDeviceRef.current = true;
      if (record.creation.collabDraft) {
        collabDraftTargetRef.current = orcaCollabDraftTargetKey(
          record.deviceId,
          record.creation.draft.workspaceKind,
          record.creation.draft.workingDir,
        );
        setCollabDraft(record.creation.collabDraft);
      }
      restoreCreationDraft(record.creation.draft,
        creationEditorAttachments(record),
        { enabled: record.creation.planModeArm, restorePermissionMode: record.creation.restorePermissionMode },
        record.deviceId);
      const previews: Record<string, string> = {};
      for (const upload of record.uploads) {
        const file = creationEditorAttachment(record, upload.slot);
        if (file?.category === 'image') previews[file.id] = durableOutboxUploadUri(record, upload);
      }
      setAttachmentPreviews(previews);
      if (record.creation.notice) setAttachmentError(record.creation.notice);
      const failure = newSessionErrorFromOutbox(record);
      if (failure) setError(failure);
      setSelectedDeviceId(record.deviceId);
      setSelectedDeviceName(record.creation.deviceName);
    },
  });
  useNewSessionStashedDraft({
    sessionId: readRouteString(params.editSessionId) ?? undefined,
    deviceId: routeDeviceId,
    drainStashedNewSessionDraft,
    restoreCreationDraft,
    setAttachmentError,
    userTouchedDeviceRef,
    setSelectedDeviceId,
    setSelectedDeviceName,
    onRestoreCollab: (stashed) => {
      collabDraftTargetRef.current = orcaCollabDraftTargetKey(
        stashed.deviceId!,
        stashed.draft.workspaceKind,
        stashed.draft.workingDir,
      );
      setCollabDraft(stashed.collabDraft);
    },
  });
  const composerAnnotationsRef = useRef<UseComposerImageAnnotationsResult | null>(null);
  const syncedComposerDraftRef = useRef<UseSyncedComposerDraftResult | null>(null);
  const {
    pendingUploads,
    pastePlaceholderCount,
    imageSelectionRevision,
    beginPastePlaceholders,
    failPastePlaceholders,
    addImages: addLocalImageAttachments,
    addDocument: addLocalFileAttachment,
    addPastedImages: addPastedImageAttachments,
    enqueueUploads,
    removePendingUpload,
    retryPendingUpload,
    discardAllPendingUploads,
    waitForPendingUploads,
    beginOutboxAttachmentHandoff, getUploadPreview, waitForPastePlaceholdersSettled,
    getPendingUploadCount,
    hasAttachmentInput,
    watchForNewAttachments,
    getUploadedSource,
    insertUploadedAttachment,
    getUploadedAttachmentId,
    releaseUploadedSources,
  } = useMobileLocalAttachments({
    deviceId: selectedDeviceId || undefined,
    getAccessToken: () => auth.getAccessToken(),
    getAttachmentCount: () => attachmentsRef.current.length,
    onUploaded: (rawAttachment, candidate) => {
      const attachment = composerAnnotationsRef.current
        ?.decorateUploadedAttachment(rawAttachment, candidate) ?? rawAttachment;
      attachmentsRef.current = insertUploadedAttachment(attachmentsRef.current, attachment);
      if (candidate.kind === 'image') {
        setAttachmentPreviews((current) => ({ ...current, [attachment.id]: candidate.uri }));
      }
      if (candidate.sourceId) {
        const sourceId = candidate.sourceId;
        setMediaAssetAttachments((current) => ({ ...current, [sourceId]: attachment.id }));
      }
      setAttachments((current) => insertUploadedAttachment(current, attachment));
      syncedComposerDraftRef.current?.syncUploadedAttachment(attachment);
    },
    onError: message => {
      latestUploadError.current = message;
      setAttachmentError(message);
    },
    onPicked: () => setContextSheetOpen(false),
  });
  useEffect(() => subscribeMobileAuthOwner(() => {
    discardNewSessionUploadedAttachments(attachmentsRef.current, auth.getAccessToken);
    discardAllPendingUploads();
    attachmentsRef.current = [];
    setAttachments([]);
    setAttachmentPreviews({});
    setMediaAssetAttachments({});
    setAttachmentError(null);
  }), [auth.getAccessToken, discardAllPendingUploads]);
  const incomingShareBatch = useIncomingShareBatchForDestination('new');
  const incomingShareReceivedRef = useRef(false);
  markNewSessionIncomingShare(incomingShareBatch, incomingShareReceivedRef);
  const isShareTargetFocused = useIsFocused();
  useAutoResumeNewSessionDraft({
    enabled: isShareTargetFocused && !(params.recoverySessionId || params.editSessionId || params.draft || params.suggestion
      || visualInitialDraft || !newSessionPreferencesLoaded),
    deviceId: selectedDeviceId, workingDir: initialWorkingDir, owner: outboxOwner,
    hasInput: hasRecoveryInput, getToken: auth.getAccessToken,
    onError: error => setError(formatRemoteError(error)),
    onResume: (next) => router.setParams(next),
  });
  const pendingGoalSkillRef = useRef<string | null>(null);
  useEffect(() => {
    pendingGoalSkillRef.current = null;
  }, [selectedDeviceId, draft.agentKind, draft.workspaceKind, draft.workingDir]);
  const [slashCommands, setSlashCommands] = useState<MobileSlashCommand[]>([]);
  const handleSlashCommandsChange = useCallback((next: MobileSlashCommand[]) => {
    setSlashCommands((current) => (current.length === 0 && next.length === 0 ? current : next));
  }, []);
  const [voiceStartPending, setVoiceStartPending] = useState(false);
  const [voiceState, setVoiceStateInternal] = useState<MobileVoiceState>('idle');
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const failedVoiceRetry = useMobileFailedVoiceRetry(selectedDeviceId ?? undefined);
  const voiceRetryRunSeqRef = useRef(0);
  const voiceRetryAbortRef = useRef<AbortController | null>(null);
  const {
    visible: voiceSpeakerFiltered,
    show: showVoiceSpeakerFiltered,
    clear: clearVoiceSpeakerFiltered,
  } = useSpeakerFilterNotice();
  const [composerVoiceHoldArmed, setComposerVoiceHoldArmed] = useState(false);
  const voiceStateTransitionRef = useRef<MobileVoiceState>('idle');
  const setVoiceState = useCallback((next: MobileVoiceState) => {
    if (shouldArmComposerVoiceHold(voiceStateTransitionRef.current, next)) {
      setComposerVoiceHoldArmed(true);
    }
    voiceStateTransitionRef.current = next;
    setVoiceStateInternal(next);
    setVoiceStartPending(false);
  }, []);
  const browseSeqRef = useRef(0);
  const selectedDeviceIdRef = useRef(selectedDeviceId);
  selectedDeviceIdRef.current = selectedDeviceId;
  const capabilitiesSeqRef = useRef(0);
  const initialWorkspaceKeyRef = useRef<string | null>(null);
  const appliedDefaultDeviceKeyRef = useRef<string | null>(null);
  const appliedPermissionMemoryRef = useRef(false);
  const userTouchedWorkspaceRef = useRef(false);
  const firstMessageInputRef = useRef<TextInputInstance>(null);
  const composerPillOpen = useComposerPillOpen(composerDock.enabled, () => firstMessageInputRef.current?.focus());
  const voiceRecordingActiveRef = useRef(false);
  const voicePermissionRequestInFlightRef = useRef(false);
  const voicePermissionRequestSeqRef = useRef(0);
  const voicePermissionRequestAbortRef = useRef<AbortController | null>(null);
  const voiceStartupInFlightRef = useRef(false);
  const voiceStopInFlightRef = useRef(false);
  const voiceSelectionUserOwnedRef = useRef(false);
  const voicePendingSelectionEchoesRef = useRef<Array<{ start: number; end: number }>>([]);
  const voiceStopGestureSelectionGuardRef = useRef(false);
  const voiceStartupSeqRef = useRef(0);
  const voiceControllerSessionRef = useRef<MobileVoiceControllerSession | null>(null);
  const voiceDictionaryLearningTrackerRef = useRef<MobileVoiceDictionaryLearningTracker | null>(null);
  const userTouchedRuntimeRef = useRef(false);
  const [runtimeSettledDeviceId, setRuntimeSettledDeviceId] = useState<string | null>(null);
  const mountedAtRef = useRef(Date.now());
  const runtimeSettledSourceRef = useRef('');
  const settleRuntime = useCallback((source: string, deviceId: string) => {
    runtimeSettledSourceRef.current = source;
    setRuntimeSettledDeviceId(deviceId);
  }, []);
  const explicitProviderModelSelectionRef = useRef<string | null>(null);
  const autoDefaultDeviceRef = useRef<string | null>(null);
  const {
    hostDraftDefaults,
    hostDefaultsSettled,
    hostLiveModelGroup,
    hostRuntimeFor,
    waitHostDraftDefaults,
    requestHostChoiceWrite,
    writeHostModelGroupChoice,
  } = useNewSessionHostDefaults({
    selectedDeviceId, deviceLinkStatus, maker, openLink, outboxOwner, remoteAgentChoice, draft
  });
  const selectedDeviceRef = useRef(selectedDeviceId);
  selectedDeviceRef.current = selectedDeviceId;
  const runtimeActionSeqRef = useRef(0);
  const runtimeOptions = useMemo(
    () => buildSessionRuntimeOptions(draft, capabilities),
    [capabilities, draft.model],
  );
  const deviceModelPricing = useDeviceModelPricing(selectedDeviceId || undefined, modelSheetOpen);
  const deviceApiKeyStatus = useDeviceApiKeyStatus(selectedDeviceId || undefined, modelSheetOpen);
  const collabWorkerDeviceId = collabForm.form.executionDeviceId ?? selectedDeviceId;
  const collabProvidersActive = collabEligible
    && (collabDraft !== null || (contextSheetOpen && contextSheetView === 'collab') || collabForm.modelPicker.open);
  const collabDeviceProviders = useDeviceProviders(collabWorkerDeviceId || undefined, collabForm.modelPicker.open, undefined, undefined, collabProvidersActive);
  const collabModelPricing = useDeviceModelPricing(collabWorkerDeviceId || undefined, collabForm.modelPicker.open);
  const collabApiKeyStatus = useDeviceApiKeyStatus(collabWorkerDeviceId || undefined, collabForm.modelPicker.open);
  const newSessionPickerAgents = useMemo(
    () => availableNewSessionAgentOptions(availableAgentKinds).map((option) => option.kind),
    [availableAgentKinds],
  );
  const closeModelSheet = useCallback(() => {
    runtimeActionSeqRef.current += 1;
    setModelSheetOpen(false);
  }, []);
  const readNewSessionCapabilities = useCallback((agent: AgentKind, catalogDeviceId: string | null) =>
    (catalogDeviceId && !isProviderShareAgentDeviceId(catalogDeviceId)
      ? executionMakerForDevice(catalogDeviceId)
      : maker).getCapabilities(agent), [executionMakerForDevice, maker]);
  const capabilitiesForSelection = useModelPickerCapabilities(modelSheetOpen, selectedDeviceId, readNewSessionCapabilities);
  const loadNewSessionCapabilities = useCallback((agent: AgentKind, isCurrent: () => boolean) => loadMobileAgentCapabilities({
    isCurrent,
    deviceId: selectedDeviceIdRef.current,
    agentKind: agent,
    openLink,
    getCapabilities: (kind) => maker.getCapabilities(kind as AgentKind),
  }), [maker, openLink]);
  const loadCollabCapabilities = useCallback((agent: AgentKind, isCurrent: () => boolean) => loadMobileAgentCapabilities({
    isCurrent,
    deviceId: collabWorkerDeviceId,
    agentKind: agent,
    openLink,
    getCapabilities: (kind) => collabForm.maker.getCapabilities(kind as AgentKind),
  }), [collabForm.maker, collabWorkerDeviceId, openLink]);
  const draftMemory = useMemo(() => draftModelMemoryFor(selectedDeviceId), [selectedDeviceId]);
  const { draftMemoryVersion, remoteMemoryVersion } = useNewSessionModelMemory();
  const rememberedDraftEffortFor = useCallback((
    agentKind: NewSessionAgentKind,
    providerId: string | null,
    model: string,
  ): string | undefined => {
    if (!providerId || !model) return undefined;
    const source = { agent: agentKind, providerId, modelId: model, agentDeviceId: null };
    if (!activeDraftSourceRoute || !routeContainsModel(activeDraftSourceRoute, source)) {
      return draftMemory.getEffort(agentKind, providerId, model);
    }
    return mergedModelMemory((agent) => agent === 'acp' ? null : {
      current: { ...source, agent, agentDeviceId: null },
      route: activeDraftSourceRoute,
    }, (agentDeviceId) => agentDeviceId ? remoteAgentModelMemoryFor(agentDeviceId) : draftMemory).getEffort(agentKind, providerId, model);
  }, [activeDraftSourceRoute, draftMemory]);
  const rememberDraftChoice = useCallback((source: ModelSource, choice: ModelChoice) => {
    rememberModelChoice(
      source,
      activeDraftSourceRoute,
      (agentDeviceId) => (agentDeviceId ? remoteAgentModelMemoryFor(agentDeviceId) : draftMemory),
      choice,
    );
  }, [activeDraftSourceRoute, draftMemory]);
  const modelSections = useMemo(
    () => buildMobileModelSections({
      providers: deviceProviders.providers,
      agentKind: draft.agentKind,
      selectedModelId: draft.model,
      selectedProviderId: draft.providerId,
      visibilityOverrides: deviceProviders.modelVisibilityOverrides,
    }),
    [deviceProviders.providers, deviceProviders.modelVisibilityOverrides, draft.agentKind, draft.model, draft.providerId],
  );
  const modelRows = useMemo(
    () => flattenProviderSections(modelSections.sections),
    [modelSections.sections],
  );
  const modelRowsRef = useRef(modelRows);
  modelRowsRef.current = modelRows;
  const remoteAgentSupported = !!selectedDeviceId
    && !isSharedTaskPeer(selectedDeviceId)
    && deviceProviders.providers.some(
      (provider) => typeof (provider as { remoteInvocationEnabled?: unknown }).remoteInvocationEnabled === 'boolean',
    );
  const remoteAgentKeepDeviceIds = useMemo(
    () => [...new Set([
      remoteAgentPick?.deviceId,
      ...pluginEngineKeepDeviceIds,
    ].filter((id): id is string => !!id))],
    [pluginEngineKeepDeviceIds, remoteAgentPick],
  );
  const { catalogs: remoteAgentCatalogs, settled: remoteAgentCatalogsSettled } = useRemoteAgentCatalogsWithStatus({
    enabled: remoteAgentSupported && (modelSheetOpen || remoteAgentPick !== null || pluginEngineKeepDeviceIds.length > 0),
    controlledDeviceId: selectedDeviceId,
    keepDeviceIds: remoteAgentKeepDeviceIds,
    keepOnly: !modelSheetOpen,
  });
  const allDraftPluginEngines = useMemo(() => {
    if (remotePluginEngines.engines.length === 0) return allDraftPluginEnginesRaw;
    const byDevice = new Map(remoteAgentCatalogs.map((catalog) => [catalog.deviceId, catalog]));
    const keptDevices = new Set(pluginEngineKeepDeviceIds);
    return [
      ...pluginEngines.engines,
      ...boundByokEngines,
      ...remotePluginEngines.engines.flatMap((engine) => {
        const catalog = engine.deviceId ? byDevice.get(engine.deviceId) : undefined;
        if (catalog?.offline && (!engine.deviceId || !keptDevices.has(engine.deviceId))) return [];
        if (!catalog) return [engine];
        return [{
          ...engine,
          deviceName: catalog.name || engine.deviceName,
          ...(catalog.favoriteSource ? { favoriteSource: catalog.favoriteSource } : {}),
        }];
      }),
    ];
  }, [allDraftPluginEnginesRaw, boundByokEngines, pluginEngines.engines, remotePluginEngines.engines, remoteAgentCatalogs, pluginEngineKeepDeviceIds]);
  const activePluginEngine = useMemo(() => {
    if (!activePluginEngineRaw) return null;
    const enriched = findPluginEngine(
      allDraftPluginEngines,
      activePluginEngineRaw.engine.providerId,
      activePluginEngineRaw.engine.deviceId ?? null,
    );
    return enriched ? { ...activePluginEngineRaw, engine: enriched } : activePluginEngineRaw;
  }, [activePluginEngineRaw, allDraftPluginEngines]);
  const pluginEngineRestoreDeviceRef = useRef<string | null>(null);
  useEffect(() => {
    if (!newSessionPreferencesLoaded || !selectedDeviceId || userTouchedRuntimeRef.current) return;
    if (pluginEngineRestoreDeviceRef.current === selectedDeviceId) return;
    pluginEngineRestoreDeviceRef.current = selectedDeviceId;
    const saved = newSessionPreferences?.pluginEngineByDevice?.[selectedDeviceId];
    if (!saved || isSharedTaskPeer(selectedDeviceId)) return;
    setPluginEngineChoice({
      controlledDeviceId: selectedDeviceId,
      selection: saved,
      permissionMode: newSessionPreferences?.lastPermissionMode ?? draft.permissionMode,
      restored: true,
    });
  }, [draft.permissionMode, newSessionPreferences, newSessionPreferencesLoaded, selectedDeviceId]);
  const modelGroupRestoreDeviceRef = useRef<string | null>(null);
  const hostModelGroupSyncKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!newSessionPreferencesLoaded || !selectedDeviceId || userTouchedRuntimeRef.current) return;
    if (modelGroupRestoreDeviceRef.current === selectedDeviceId) return;
    modelGroupRestoreDeviceRef.current = selectedDeviceId;
    const saved = newSessionPreferences?.modelGroupByDevice?.[selectedDeviceId];
    if (!saved || isSharedTaskPeer(selectedDeviceId)) return;
    if (isExpandedModelGroupId(saved.id)) {
      setAttachedSourceRouteChoice({ controlledDeviceId: selectedDeviceId, id: saved.id });
      setPinnedSourceDeviceId(null);
      return;
    }
    const targetAgent = newSessionPreferences?.agentKind ?? draft.agentKind;
    if (
      newSessionPreferences?.pluginEngineByDevice?.[selectedDeviceId]
      || newSessionPreferences?.remoteAgentByDevice?.[selectedDeviceId]?.[targetAgent]
    ) {
      return;
    }
    setModelGroupChoice({
      controlledDeviceId: selectedDeviceId,
      id: saved.id,
      ...(saved.name ? { name: saved.name } : {}),
      restored: true,
    });
  }, [draft.agentKind, newSessionPreferences, newSessionPreferencesLoaded, selectedDeviceId]);
  const workerAgentKeepDeviceIds = useMemo(
    () => [...new Set([remoteAgentPick?.deviceId, collabForm.form.agentDeviceId]
      .filter((id): id is string => !!id))],
    [remoteAgentPick?.deviceId, collabForm.form.agentDeviceId],
  );
  const workerAgentCatalogs = useRemoteAgentCatalogs({
    enabled: remoteAgentSupported && collabForm.agentLocationSelectable && collabForm.modelPicker.open,
    controlledDeviceId: collabWorkerDeviceId,
    keepDeviceIds: workerAgentKeepDeviceIds,
  });
  const remoteAgentCatalog = remoteAgentPick
    ? (remoteAgentCatalogs.find((catalog) => catalog.deviceId === remoteAgentPick.deviceId) ?? null)
    : null;
  const remoteAgentPillProvider = useMemo(() => {
    if (!remoteAgentPick || !remoteAgentCatalog) return null;
    const sourceId = remoteAgentPick.providerId ?? buildMobileModelSections({
      providers: remoteAgentCatalog.providers,
      agentKind: remoteAgentPick.agentKind,
      selectedModelId: remoteAgentPick.model,
      selectedProviderId: null,
      visibilityOverrides: remoteAgentCatalog.modelVisibilityOverrides,
    }).activeSourceId;
    return (
      remoteAgentCatalog.providers.find((provider) => provider.id === sourceId) ?? null
    );
  }, [remoteAgentCatalog, remoteAgentPick]);
  const remoteAgentRestoreKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!newSessionPreferencesLoaded || !selectedDeviceId || userTouchedRuntimeRef.current) return;
    const key = JSON.stringify([selectedDeviceId, draft.agentKind]);
    if (remoteAgentRestoreKeyRef.current === key) return;
    remoteAgentRestoreKeyRef.current = key;
    const saved = newSessionPreferences?.remoteAgentByDevice[selectedDeviceId]?.[draft.agentKind];
    if (!saved || isSharedTaskPeer(selectedDeviceId)) return;
    setRemoteAgentChoice({ controlledDeviceId: selectedDeviceId, pick: saved, restored: true });
  }, [draft.agentKind, newSessionPreferences, newSessionPreferencesLoaded, selectedDeviceId]);
  const restoredRemoteAgentUnusable = !!remoteAgentChoice?.restored && !!remoteAgentPick && (
    (deviceProviders.ready && !remoteAgentSupported)
    || (remoteAgentSupported && restoredRemoteAgentUnusableCheck({
      pick: remoteAgentPick, catalog: remoteAgentCatalog ?? undefined, settled: remoteAgentCatalogsSettled,
    }))
  );
  useEffect(() => {
    if (restoredRemoteAgentUnusable) setRemoteAgentChoice(null);
  }, [restoredRemoteAgentUnusable]);
  const catalogReadyRef = useRef(deviceProviders.ready);
  catalogReadyRef.current = deviceProviders.ready;
  const deviceProvidersRef = useRef(deviceProviders);
  deviceProvidersRef.current = deviceProviders;
  const agentAuthVerdict = useMemo(
    () => remoteAgentPick || activePluginEngine || effectiveModelGroupId ? ("ready" as const)
        : agentAuthGateVerdict({
      providers: deviceProviders.providers,
      loading: deviceProviders.loading,
      error: deviceProviders.error,
      agentKind: draft.agentKind,
    }),
    [deviceProviders.providers, deviceProviders.loading, deviceProviders.error, draft.agentKind, remoteAgentPick,
      activePluginEngine, effectiveModelGroupId],
  );
  const confirmAgentUnauthenticated = useCallback((agentKind: NewSessionAgentKind, deviceId: string) =>
    confirmNewSessionAgentAuth(deviceId, agentKind, () => maker.listProviders()), [maker]);
  const activeSourceIdRef = useRef<string | null>(null);
  activeSourceIdRef.current = modelSections.activeSourceId;
  const activeSourceProvider = useMemo(
    () => modelSections.connected.find((p) => p.id === modelSections.activeSourceId) ?? null,
    [modelSections],
  );
  const draftModelWarning = useMemo(() => {
    if (boundByokNeedsReselection && deviceProviders.ready) return t('session.common.boundByokReselect');
    if (
      !deviceProviders.ready
      || remoteAgentPick
      || pluginEnginePick
      || effectiveModelGroupId
      || activeDraftSourceRouteId
    ) return null;
    if (isSelectedSourceDisconnected({
      providers: deviceProviders.providers,
      providerId: draft.providerId,
      modelId: draft.model,
      agentKind: draft.agentKind,
      loading: deviceProviders.loading,
      error: deviceProviders.error,
    })) {
      return t(unavailableSelectionMessageKey({
        providers: deviceProviders.providers,
        providerId: draft.providerId,
        modelId: draft.model,
        agentKind: draft.agentKind,
        visibility: deviceProviders.modelVisibilityOverrides,
      }));
    }
    if (modelNeedsReselection(
      deviceProviders.modelVisibilityOverrides,
      draft.agentKind,
      draft.model,
      draft.providerId,
    )) {
      return t('models.unified.draftModelUnavailable');
    }
    return null;
  }, [
    boundByokNeedsReselection,
    activeDraftSourceRouteId,
    effectiveModelGroupId,
    deviceProviders.error,
    deviceProviders.loading,
    deviceProviders.modelVisibilityOverrides,
    deviceProviders.providers,
    deviceProviders.ready,
    draft.agentKind,
    draft.model,
    draft.providerId,
    pluginEnginePick,
    remoteAgentPick,
    t,
  ]);
  const triggerFastOn =
    draft.fastMode &&
    rowFastEditable({
      provider: activeSourceProvider ?? undefined,
      modelId: draft.model,
      agentKind: draft.agentKind,
      hasFastModeCap: capabilities?.hasFastMode === true,
    });
  useNewSessionWorkspacePreferences({
    selectedDeviceId,
    deferDefaultDevice: !!incomingShareBatch?.newSessionDevice,
    newSessionPreferences,
    setNewSessionPreferences,
    newSessionPreferencesLoaded,
    setNewSessionPreferencesLoaded,
    workingDirPreferenceOverridesRef,
    workspaceKindPreferenceOverridesRef,
    permissionPreferenceOverrideRef,
    initialWorkingDir,
    userTouchedWorkspaceRef,
    setDraft,
    userTouchedDeviceRef,
    routeDeviceId,
    routeDeviceName,
    routeDeviceExplicit,
    devicePickerOpen,
    appliedDefaultDeviceKeyRef,
    preferredDefaultDevice,
    setSelectedDeviceId,
    setSelectedDeviceName,
  });

  const { startingPermissionPending } = useNewSessionDefaultSelection({
    newSessionPreferences,
    newSessionPreferencesLoaded,
    userTouchedRuntimeRef,
    preferredDefaultDevice,
    selectedDeviceId,
    hostDraftDefaults,
    hostDefaultsSettled,
    hostRuntimeFor,
    deviceProviders,
    deviceProvidersRef,
    catalogReadyRef,
    flatModelsForUnsupportedHost,
    targetAgentHasFast,
    draftMemory,
    getRememberedEffort: rememberedDraftEffortFor,
    autoDefaultDeviceRef,
    setDraft,
    settleRuntime,
    appliedPermissionMemoryRef,
    draft,
    runtimeActionSeqRef,
    selectedDeviceRef,
    capabilities,
    modelRows,
    modelSections,
    prePlanPermissionModeRef,
    carryPermissionToPluginEngine: (mode) => {
      setPluginEngineChoice((current) => (current ? { ...current, permissionMode: mode } : current));
    },
  });

  useEffect(() => {
    if (!deviceProviders.ready) return;
    setDraft((current) => reconcileNewSessionCatalogDraft(current, modelRows, deviceProviders, {
      rowsAgentKind: draft.agentKind,
      explicitModel: explicitProviderModelSelectionRef.current,
      catalogLoading: deviceProviders.loading,
    }));
  }, [deviceProviders.ready, deviceProviders.loading, deviceProviders.providers, deviceProviders.modelVisibilityOverrides, draft.agentKind, modelRows]);
  const draftContent = useMemo(
    () => ({ attachmentCount: attachments.length + pendingUploads.length }),
    [attachments.length, pendingUploads.length],
  );
  const localNetworkStatus = useLocalNetworkStatus();
  const unresponsiveDevices = useUnresponsiveDevices();
  const selectedDeviceOfflineOrUnreachable =
    localNetworkStatus === 'unavailable'
    || deviceLinkStatus !== 'online'
    || (!!selectedDeviceId && getPresenceAvailability(selectedDeviceId) === false)
    || (!!selectedDeviceId && unresponsiveDevices.has(selectedDeviceId));

  useEffect(() => {
    if (
      !newSessionPreferencesLoaded
      || !selectedDeviceId
      || !selectedDeviceOfflineOrUnreachable
      || userTouchedRuntimeRef.current
      || runtimeSettledDeviceId === selectedDeviceId
      || deviceProviders.ready
      || pluginEnginePick
      || remoteAgentPick
    ) return;
    const remembered = newSessionPreferences?.runtimeByDevice?.[selectedDeviceId];
    if (!remembered?.model?.trim()) return;
    setDraft((current) => {
      if (current.model.trim()) return current;
      return {
        ...current,
        agentKind: remembered.agentKind,
        model: remembered.model,
        effort: remembered.effort,
        providerId: remembered.providerId,
        fastMode: remembered.fastMode ?? false,
      };
    });
    settleRuntime('offline-preference', selectedDeviceId);
  }, [
    deviceProviders.ready,
    newSessionPreferences?.runtimeByDevice,
    newSessionPreferencesLoaded,
    pluginEnginePick,
    remoteAgentPick,
    runtimeSettledDeviceId,
    selectedDeviceId,
    selectedDeviceOfflineOrUnreachable,
    settleRuntime,
  ]);

  const runtimePending = !pluginEnginePick && !effectiveModelGroupId && isNewSessionRuntimePending({
    settled: !!selectedDeviceId && runtimeSettledDeviceId === selectedDeviceId,
    userTouched: userTouchedRuntimeRef.current,
    remoteAgentPicked: !!remoteAgentPick,
    selectedDeviceId: selectedDeviceId ?? '',
    catalogReady: deviceProviders.ready,
    catalogFailed: deviceProviders.error !== null,
    modelRowCount: modelRows.length,
  });
  const recoveredPluginEngineCatalogueSettled = pluginEngineCatalogueReady({
    controlledDeviceId: pluginEngineChoice?.controlledDeviceId,
    selectedDeviceId,
    selection: pluginEngineChoice?.selection,
    providerCatalogueReady: deviceProviders.ready,
    catalogueSettled: pluginEngineChoice?.selection.deviceId
      ? hasSettledControlledPluginEngineCatalogue(pluginEngineChoice.controlledDeviceId, pluginEngineChoice.selection.deviceId)
      : hasSettledPluginEngineCatalogue(selectedDeviceId),
  });
  const recoveredPluginEngineState = resolveRecoveredPluginEngineState({
    recoveryPending: pluginEngineChoice
      ? (!recoveredPluginEngineCatalogueSettled || !activePluginEngineRaw)
      : undefined,
    controlledDeviceId: pluginEngineChoice?.controlledDeviceId,
    selectedDeviceId,
    engineAvailable: !!activePluginEngineRaw,
    routeAvailable: recoveredPluginEngineRouteAvailable,
    catalogueSettled: recoveredPluginEngineCatalogueSettled,
  });
  const recoveredPluginEngineOfflineQueueable = selectedDeviceOfflineOrUnreachable && !!activePluginEngineRaw;
  const recoveredPluginEnginePending =
    recoveredPluginEngineState === 'pending' && !recoveredPluginEngineOfflineQueueable;
  const recoveredPluginEngineUnavailable = recoveredPluginEngineState === 'unavailable';
  const creationPending = runtimePending || recoveredPluginEnginePending || recoveredPluginEngineUnavailable || startingPermissionPending;
  const pendingModelLabel = recoveredPluginEngineUnavailable
    ? t('session.new.pluginEngineUnavailable')
    : t('session.new.modelLoading');
  const pendingModelHint = recoveredPluginEngineUnavailable
    ? t('session.new.pluginEngineUnavailableHint')
    : pendingModelLabel;
  const goalPendingHint = recoveredPluginEngineUnavailable
    ? t('session.new.pluginEngineUnavailableGoal')
    : t('session.new.modelLoading');
  const hasResolvedDraftModel = !creationPending && !!draft.model.trim();
  const runtimePendingRef = useRef(runtimePending);
  runtimePendingRef.current = creationPending;
  useEffect(() => {
    if (!runtimeSettledDeviceId) return;
    mobileDebugLog('info', 'new-session', 'runtime settled', {
      source: runtimeSettledSourceRef.current,
      agentKind: draft.agentKind,
      model: draft.model,
      elapsedMs: Date.now() - mountedAtRef.current,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runtimeSettledDeviceId]);
  const catalogModel = activeSourceProvider ? getModel(activeSourceProvider, draft.model, draft.agentKind) : undefined;
  const catalogModelName = useModelDisplayName(
    selectedDeviceId && draft.model.trim()
      ? { deviceId: selectedDeviceId, providerId: draft.providerId, agentKind: draft.agentKind, modelId: draft.model }
      : null,
    catalogModel?.name,
    isModelCatalogPending(deviceProviders),
    activeSourceProvider?.id,
  );
  const runtimeSummary = useMemo(
    () => buildDraftRuntimeSummary(draft, runtimeOptions, catalogModelName),
    [draft, runtimeOptions, catalogModelName, i18nInstance.language],
  );
  const remoteAgentModelName = useModelDisplayName(
    remoteAgentPick?.model
      ? {
          deviceId: remoteAgentPick.deviceId,
          providerId: remoteAgentPick.providerId,
          agentKind: remoteAgentPick.agentKind,
          modelId: remoteAgentPick.model,
        }
      : null,
    remoteAgentPick && remoteAgentPillProvider
      ? getModel(remoteAgentPillProvider, remoteAgentPick.model, remoteAgentPick.agentKind)?.name
      : undefined,
    !remoteAgentCatalog || remoteAgentCatalog.status === 'loading',
    remoteAgentPillProvider?.id,
  ) ?? null;
  const pluginEnginePillSummary = activePluginEngine
    ? [
        activePluginEngine.modelId === PLUGIN_ENGINE_DEFAULT_MODEL
          ? t('models.pluginEngines.defaultModel')
          : composerModelLabel(activePluginEngine.modelId, pluginEngineModelName(activePluginEngine.engine, activePluginEngine.modelId)),
        activePluginEngine.effort
          ? t(`models.options.effortLevels.${activePluginEngine.effort}`, { defaultValue: activePluginEngine.effort })
          : null,
      ].filter(Boolean).join(' · ')
    : null;
  const recoveredPluginEngineBlocking = recoveredPluginEnginePending || recoveredPluginEngineUnavailable;
  const basePillModelSummary = recoveredPluginEngineBlocking
    ? pendingModelLabel
    : pluginEnginePillSummary
      ?? (boundByokNeedsReselection ? pluginEngineChoice?.selection.modelId : null)
      ?? (remoteAgentPick
    ? [
        composerModelLabel(remoteAgentPick.model, remoteAgentModelName),
        effortLabelFromRuntime({ currentModel: null, effortOptions: runtimeOptions.effortOptions }, remoteAgentPick.effort),
      ].filter(Boolean).join(' · ')
    : creationPending
      ? pendingModelLabel
      : draft.model.trim()
        ? runtimeSummary.modelSummary
        : t('session.new.noModelSelected'));
  const draftModelGroupQuickEffort = useMemo(() => {
    if (!activeHostModelGroup) return null;
    return buildDraftModelGroupQuickEffort(activeHostModelGroup, modelGroupDraftEffort, t, (effort) => {
      setModelGroupChoice(current => current?.id === activeHostModelGroup.id && current.controlledDeviceId === selectedDeviceId
        ? { ...current, effort }
        : current);
    });
  }, [activeHostModelGroup, modelGroupDraftEffort, selectedDeviceId, t]);
  const pillModelSummary = activeHostModelGroup && draftModelGroupQuickEffort
    ? `${activeHostModelGroup.name} · ${draftModelGroupQuickEffort.effortLabel}`
    : pendingModelGroupChoice
      ? [
          pendingModelGroupChoice.name || pendingModelGroupChoice.id,
          pendingModelGroupChoice.effort
            ? t(`models.options.effortLevels.${pendingModelGroupChoice.effort}`, { defaultValue: pendingModelGroupChoice.effort })
            : null,
        ].filter(Boolean).join(' · ')
      : basePillModelSummary;
  const pillAccessibilityModel = activePluginEngine
    ? [
        activePluginEngine.engine.name,
        activePluginEngine.engine.deviceId
          ? (activePluginEngine.engine.deviceName ?? activePluginEngine.engine.deviceId)
          : null,
        pillModelSummary,
      ].filter(Boolean).join(' · ')
    : remoteAgentCatalog?.name
    ? [pillModelSummary, remoteAgentCatalog.name].join(', ')
    : pillModelSummary;
  const pluginEnginePermissionOptions = activePluginEngine
    ? activePluginEngine.engine.permissionModes.map((mode) => ({ id: mode.id, label: mode.displayName }))
    : null;
  const builtinDisplayPermissionMode = draft.permissionMode === 'plan'
    ? prePlanPermissionModeRef.current && prePlanPermissionModeRef.current !== 'plan'
        ? prePlanPermissionModeRef.current
      : (runtimeOptions.permissionOptions.find((option) => option.id !== 'plan')?.id ?? 'ask')
    : draft.permissionMode;
  const displayPermissionMode = activePluginEngine ? activePluginEngine.permissionMode : recoveredPluginPermissionMode ?? builtinDisplayPermissionMode;
  const composerPermissionOptions = pluginEnginePermissionOptions ?? runtimeOptions.permissionOptions;
  const displayPermissionLabel = composerPermissionOptions
    .find((option) => option.id === displayPermissionMode)?.label ?? runtimeSummary.permissionLabel;
  const workspaceLabel = useMemo(
    () => draft.workspaceKind === 'dialogue'
      ? t('session.new.workspaceDialogue')
      : draft.workingDir.trim()
        ? formatWorkingDirLabel(draft.workingDir)
        : t('session.new.selectProject'),
    [draft.workspaceKind, draft.workingDir, t],
  );
  const WorkspaceIcon = draft.workspaceKind === 'dialogue' ? MessageCircle : Folder;
  const agentLabel = mobileAgentLabel(draft.agentKind);
  const worktreeConnectionEpoch = deviceConnectionEpoch;
  const worktreeTarget = {
    deviceId: selectedDeviceId ?? '',
    workingDir: draft.workspaceKind === 'project' ? draft.workingDir.trim() : '',
    probeGeneration: `${worktreeConnectionEpoch}\u0000${worktreePresenceEpoch}`,
  };
  worktreeBranchTargetRef.current = worktreeTarget;
  const worktreeEligibility = worktreeEligibilityForTarget(worktreeProbe, worktreeTarget);
  worktreeEligibilityRef.current = worktreeEligibility;
  const worktreeHostSupportsRecoveryKeyDiscard = worktreeProbe
    && worktreeProbe.target.deviceId === worktreeTarget.deviceId
    && worktreeProbe.target.workingDir.trim() === worktreeTarget.workingDir.trim()
    ? worktreeProbe.supportsRecoveryKeyDiscard
    : undefined;
  const worktreeHostSupportsCheckout = Boolean(
    worktreeProbe
    && worktreeProbe.target.deviceId === worktreeTarget.deviceId
    && worktreeProbe.target.workingDir.trim() === worktreeTarget.workingDir.trim()
    && worktreeProbe.supportsCheckout === true,
  );
  const worktreeCanDefer = canSelectOnDemandWorktree(
    worktreeEligibility,
    worktreeProbe?.supportsOnDemand,
    Boolean(pluginEnginePick || remoteAgentPick),
  );
  const worktreeBranchBaseRepo = worktreeEligibility.status === 'eligible'
    ? worktreeEligibility.baseRepo
    : '';
  const worktreeBranchPreferenceKey = selectedDeviceId && worktreeBranchBaseRepo
    ? `${selectedDeviceId}\u0000${worktreeBranchBaseRepo}`
    : '';
  const remoteWorktreeBranchPreference = useRemoteNewMakerWorktreeBranchPreference(
    selectedDeviceId,
    worktreeBranchBaseRepo,
  );
  const authoritativeWorktreeSourceBranch = worktreeSourceBranchFromPreference(
    remoteWorktreeBranchPreference,
    worktreeEligibility,
  );
  const hasExplicitWorktreeBranchSelection = worktreeBranchCompatibilitySelection?.key
    === worktreeBranchPreferenceKey;
  const worktreeSourceBranch = hasExplicitWorktreeBranchSelection
    ? worktreeBranchCompatibilitySelection.sourceBranch
    : authoritativeWorktreeSourceBranch;
  worktreeSourceBranchRef.current = worktreeSourceBranch;
  const worktreeBranchListMatchesTarget = worktreeBranchList != null
    && worktreeBranchList.target.deviceId === worktreeTarget.deviceId
    && worktreeBranchList.target.workingDir.trim() === worktreeTarget.workingDir.trim();
  const worktreeBranchOptions = useMemo(
    () => worktreeBranchListMatchesTarget
      ? worktreeBranchList.branches.map((branch) => ({ id: branch, label: branch }))
      : [],
    [worktreeBranchList, worktreeBranchListMatchesTarget],
  );
  const worktreeSettled = settleWorktreeEligibilityForDisplay(
    worktreeEligibility,
    worktreeTarget,
    worktreeSettledRef.current,
  );
  useLayoutEffect(() => {
    worktreeSettledRef.current = worktreeSettled;
  }, [worktreeSettled]);
  const worktreeBranchPreferenceSyncKey = worktreeBranchPreferenceKey
    ? `${worktreeBranchPreferenceKey}\u0000${worktreeConnectionEpoch}\u0000${worktreePresenceEpoch}`
    : '';
  worktreeBranchPreferenceSyncKeyRef.current = worktreeBranchPreferenceSyncKey;
  const worktreeBranchPreferenceReady = worktreeBranchPreferenceSyncKey.length > 0
    && worktreeBranchPreferenceReadyKey === worktreeBranchPreferenceSyncKey
    && worktreeBranchPreferenceReadyKeyRef.current === worktreeBranchPreferenceSyncKey;
  const worktreeBranchPreferenceError = worktreeBranchPreferenceKey.length > 0
    && worktreeBranchPreferenceErrorKey === worktreeBranchPreferenceKey;
  const worktreeBranchPreferenceSaving = worktreeBranchPreferenceKey.length > 0
    && (
      worktreeBranchPreferenceSavingKey === worktreeBranchPreferenceKey
      || worktreeBranchPreferenceWriteTargetRef.current === worktreeBranchPreferenceKey
    );
  const worktreeSettledBranch = settleWorktreeSourceBranchForDisplay({
    target: worktreeTarget,
    eligibility: worktreeEligibility,
    sourceBranch: worktreeSourceBranch,
    preferenceReady: worktreeBranchPreferenceReady,
    preferenceSaving: worktreeBranchPreferenceSaving,
    hasExplicitSelection: hasExplicitWorktreeBranchSelection,
    hasValidPreferenceSnapshot: worktreeEligibility.status === 'eligible'
      && isValidWorktreeBranchPreferenceSnapshot(
        remoteWorktreeBranchPreference,
        worktreeEligibility.baseRepo,
      ),
    previous: worktreeSettledBranchRef.current,
  });
  useLayoutEffect(() => {
    worktreeSettledBranchRef.current = worktreeSettledBranch;
  }, [worktreeSettledBranch]);
  const displayWorktreeSourceBranch = worktreeSettledBranch?.sourceBranch ?? worktreeSourceBranch;
  const {
    worktreeEnabled,
    worktreeApplicable,
    worktreeToggleDisabled,
    worktreeCreateBlocked,
    worktreeCaptionKey,
    worktreeControlCaptionKey,
    resolveWorktreeCreateErrorKey,
    isWorktreeCreateIntentCurrent,
    toggleWorktree,
    selectWorktreeMode,
    worktreeOnDemand,
    prepareWorktreeCreateIntent,
  } = useNewSessionWorktreeSync({
    selectedDeviceId,
    worktreeModeByProject: newSessionPreferences?.worktreeModeByProject,
    canDeferWorktree: worktreeCanDefer,
    saveProjectWorktreeMode: (key, mode) => {
      setNewSessionPreferences((previous) => previous ? {
        ...previous,
        worktreeModeByProject: { ...previous.worktreeModeByProject, [key]: mode },
      } : previous);
      void saveNewSessionPreferences({ worktreeForProject: { key, mode } });
    },
    connectionEpoch: worktreeConnectionEpoch,
    presenceVersion: worktreePresenceEpoch,
    deviceLinkStatus,
    deviceLinkStatusRef,
    creating,
    creatingRef,
    draft,
    maker,
    openLink,
    worktreeEligibility,
    worktreeHostSupportsRecoveryKeyDiscard,
    worktreeBranchPreferenceSaving,
    worktreeBranchPreferenceReady,
    worktreeBranchPreferenceReadyKeyRef,
    worktreeBranchPreferenceError,
    worktreeBranchPreferenceKey,
    worktreeBranchPreferenceSyncKey,
    worktreeBranchPreferenceSyncKeyRef,
    worktreeBranchPreferenceWriteTargetRef,
    worktreeBranchPreferenceTransactionRef,
    worktreeBranchTargetRef,
    worktreeEligibilityRef,
    worktreeSourceBranchRef,
    allowDeferred: draft.permissionMode !== 'plan' && !outboxRecoveryRef.current,
  });
  const worktreeRowVisible = shouldShowWorktreeToggle({
    workspaceKind: draft.workspaceKind,
    workingDir: draft.workingDir,
    eligibility: worktreeEligibility,
    settled: worktreeSettled?.eligibility ?? null,
    enabled: worktreeEnabled,
  });
  const worktreeChecked = worktreeEnabled;
  const worktreeBranchSheetOpenRef = useRef(worktreeBranchSheetOpen);
  worktreeBranchSheetOpenRef.current = worktreeBranchSheetOpen;
  const loadWorktreeBranchesRef = useRef<(force?: boolean) => void>(() => {});
  const handleCheckoutBranchSwitched = useCallback((branch: string) => {
    const nextBranch = branch.trim();
    if (!nextBranch) return;
    invalidateWorktreeRepoCache(selectedDeviceId, worktreeBranchBaseRepo || null);
    if (worktreeBranchSheetOpenRef.current) {
      loadWorktreeBranchesRef.current(true);
    } else {
      setWorktreeBranchList(null);
    }
    setWorktreeProbe((prev) => {
      if (!prev || prev.eligibility.status !== 'eligible' || prev.eligibility.sourceBranch === nextBranch) {
        return prev;
      }
      const nextEligibility: NewSessionWorktreeEligibility = {
        ...prev.eligibility,
        sourceBranch: nextBranch,
      };
      worktreeEligibilityRef.current = nextEligibility;
      return { ...prev, eligibility: nextEligibility };
    });
  }, [selectedDeviceId, worktreeBranchBaseRepo]);
  const worktreeCheckout = useMobileCheckout({
    invoke,
    deviceId: selectedDeviceId,
    baseRepo: worktreeBranchBaseRepo || null,
    supported: worktreeHostSupportsCheckout && worktreeEligibility.status === 'eligible',
    autoRefresh: false,
    onBranchSwitched: handleCheckoutBranchSwitched,
  });
  const branchSelectsWorktreeSource = worktreeChecked || !worktreeHostSupportsCheckout;
  const mainCheckoutBusy = !worktreeChecked && (worktreeCheckout.busy || pendingCheckoutHandoff);
  mainCheckoutBusyRef.current = mainCheckoutBusy;
  const worktreeToggleEffectiveDisabled = worktreeToggleDisabled || mainCheckoutBusy;
  const actualRepoBranch = worktreeCheckout.status
    ? worktreeCheckout.status.current === worktreeCheckout.status.head
      ? 'HEAD'
      : worktreeCheckout.status.current
    : worktreeEligibility.status === 'eligible'
      ? worktreeEligibility.sourceBranch
      : worktreeSourceBranch;
  const displayedWorktreeBranch = branchSelectsWorktreeSource
    ? displayWorktreeSourceBranch
    : actualRepoBranch;
  const worktreeBranchDisabled = creating
    || worktreeCheckout.busy
    || pendingCheckoutHandoff
    || worktreeBranchPreferenceSaving
    || worktreeEligibility.status !== 'eligible'
    || (branchSelectsWorktreeSource && !worktreeBranchPreferenceReady && !worktreeBranchPreferenceError);
  const worktreeBranchSheetVisible = worktreeBranchSheetOpen
    && worktreeEligibility.status === 'eligible'
    && worktreeBranchListMatchesTarget;
  const syncableWorktreeBranch = displayedWorktreeBranch && displayedWorktreeBranch !== 'HEAD'
    ? displayedWorktreeBranch
    : '';
  const worktreeBranchSync = useMobileBranchSync({
    invoke,
    deviceId: selectedDeviceId,
    baseRepo: worktreeBranchBaseRepo || null,
    branch: syncableWorktreeBranch,
    enabled: worktreeBranchSheetVisible && Boolean(worktreeBranchBaseRepo) && Boolean(syncableWorktreeBranch),
    connectionEpoch: worktreeTarget.probeGeneration,
  });

  const settleRenderedWorktreeBranchTransaction = useCallback((
    key: string,
    sourceBranch: string,
    syncKey: string,
  ) => {
    const transaction = worktreeBranchPreferenceTransactionRef.current;
    if (
      !transaction
      || transaction.status !== 'committed'
      || transaction.key !== key
      || transaction.sourceBranch !== sourceBranch
    ) return false;
    worktreeBranchPreferenceTransactionRef.current = null;
    if (worktreeBranchPreferenceWriteTargetRef.current === transaction.key) {
      worktreeBranchPreferenceWriteTargetRef.current = null;
    }
    setWorktreeBranchPreferenceSavingKey(null);
    setWorktreeBranchPreferenceErrorKey(null);
    worktreeBranchPreferenceReadyKeyRef.current = syncKey;
    setWorktreeBranchPreferenceReadyKey(syncKey);
    return true;
  }, []);

  useLayoutEffect(() => {
    worktreeBranchRenderedRef.current = {
      key: worktreeBranchPreferenceKey,
      sourceBranch: worktreeSourceBranch,
    };
    settleRenderedWorktreeBranchTransaction(
      worktreeBranchPreferenceKey,
      worktreeSourceBranch,
      worktreeBranchPreferenceSyncKey,
    );
  }, [
    settleRenderedWorktreeBranchTransaction,
    worktreeBranchPreferenceKey,
    worktreeBranchPreferenceSyncKey,
    worktreeSourceBranch,
  ]);
  const selectedDraft = useMemo(() => {
    const withPlugin = applyPluginEnginePick(draft, pluginEnginePick);
    if (effectiveModelGroupId) return {
      ...withPlugin,
      modelGroup: {
        id: effectiveModelGroupId,
        ...(effectiveModelGroupName ? { name: effectiveModelGroupName } : {}),
        ...(modelGroupDraftEffort ? { effort: modelGroupDraftEffort } : {}),
      },
    };
    if (!recoveredPluginRouteId) return withPlugin;
    return {
      ...withPlugin,
      modelGroup: {
        id: recoveredPluginRouteId,
        ...(activeDraftSourceRoute?.name ? { name: activeDraftSourceRoute.name } : {}),
      },
    };
  }, [draft, pluginEnginePick, effectiveModelGroupId, effectiveModelGroupName, modelGroupDraftEffort, recoveredPluginRouteId, activeDraftSourceRoute?.name]);
  const voiceStartPendingSeqRef = useRef(0);
  const voiceStartedOnPressInRef = useRef(false);
  const voiceUiAvailable = shouldShowMobileVoiceUi(Platform.OS);
  const voiceIsListening = voiceState === 'listening';
  const voiceIsProcessing = voiceState === 'submitting' || voiceState === 'refining';
  const deviceHasChoices = deviceOptions.length > 1;
  const deviceSelectorDisabled = creating || voiceIsProcessing || !deviceHasChoices;
  const voiceIsBusy = voiceIsListening || voiceIsProcessing;
  const canOpenVoiceSettings = isMobileVoiceMicPermissionError(voiceError);
  const keyboardState = useMobileKeyboardState(pluginScreenFocused);
  const windowDimensions = useWindowDimensions();
  const safeAreaInsets = useSafeAreaInsets();
  const permissionSheetHeights = useMemo(
    () => computeContextSheetSnapHeights({
      safeAreaTopInset: safeAreaInsets.top,
      screenHeight: windowDimensions.height,
    }),
    [safeAreaInsets.top, windowDimensions.height],
  );
  const composerIncomingImageCount = pendingUploads.filter((item) => item.kind === 'image').length + pastePlaceholderCount;
  const composerImageCount = attachments.filter((item) => item.category === 'image').length + composerIncomingImageCount;
  const { active: composerImageHoldActive, collapse: collapseComposerImages } = useComposerImageExpansion(composerImageCount, imageSelectionRevision);
  const composerCardMaxHeight = Math.max(COMPOSER_CARD_CHROME_HEIGHT + MOBILE_COMPOSER_INPUT_SINGLE_LINE_HEIGHT, windowDimensions.height
    - (keyboardState.visible ? keyboardState.height : safeAreaInsets.bottom)
    - safeAreaInsets.top - navigationChrome.target - spacing.xl);
  const visibleBrowseEntries = useMemo(
    () => filterRemoteDirectoryEntries(
      browseEntries.filter((entry) => entry.kind !== 'file'),
      showHiddenDirectories,
    ),
    [browseEntries, showHiddenDirectories],
  );

  const patchDraft = useCallback((patch: Partial<NewSessionDraft>) => {
    patchNewSessionDraft(
      {
        firstMessageRef,
        creatingRef,
        editRecoveredDraft,
        voiceDictionaryLearningTrackerRef,
        setFirstMessage: firstMessageStore.setText,
        syncFirstMessage: (next) => syncedComposerDraftRef.current?.syncText(next),
        setDraft,
      },
      patch,
    );
  }, [editRecoveredDraft, firstMessageStore]);
  const holdToTalkCreatePendingRef = useRef<HoldToTalkPendingCreate | null>(null);
  const openVoiceOverlayRef = useRef<(() => boolean) | null>(null);
  const voiceOverlayAvailableRef = useRef(false);
  const holdToTalkDraftSnapshotRef = useRef<{
    initialDraft: string;
    hasNewAttachments: () => boolean;
    initialSelection: { start: number; end: number };
    insertedRange?: { start: number; end: number; text: string };
  } | null>(null);
  const handleHoldToTalkStart = useCallback(() => {
    failedVoiceRetry.clear();
    clearVoiceSpeakerFiltered();
    setVoiceError(null);
    const initialDraft = firstMessageRef.current;
    const rawSelection = firstMessageSelectionRef.current;
    holdToTalkDraftSnapshotRef.current = {
      initialDraft,
      hasNewAttachments: watchForNewAttachments(() => attachmentsRef.current),
      initialSelection: {
        start: Math.max(0, Math.min(initialDraft.length, rawSelection.start)),
        end: Math.max(0, Math.min(initialDraft.length, rawSelection.end)),
      },
    };
  }, [clearVoiceSpeakerFiltered, failedVoiceRetry, watchForNewAttachments]);
  const handleHoldToTalkAction = useCallback<ComposerHoldToTalkOptions['onAction']>((action) => {
    const snapshot = holdToTalkDraftSnapshotRef.current;
    if (!snapshot) return;
    const merged = resolveVoiceDraftAtFinish(
      snapshot,
      firstMessageRef.current,
      action,
      snapshot.hasNewAttachments(),
    );
    if (!merged.insertion) {
      if (merged.shouldSend) {
        holdToTalkCreatePendingRef.current = { firstMessage: merged.draft, transcript: action.text };
      } else if (action.type === 'edit') {
        if (composerPillOpen.onCollapsedPress) composerPillOpen.onCollapsedPress();
        else requestAnimationFrame(() => firstMessageInputRef.current?.focus());
      }
      return;
    }
    holdToTalkDraftSnapshotRef.current = {
      ...snapshot,
      insertedRange: merged.insertion,
    };
    const end = merged.insertion.end;
    holdToTalkCreatePendingRef.current = merged.shouldSend ? {
      firstMessage: merged.draft,
      transcript: action.text,
      ...(action.type === 'send' && action.lateRefinement ? { lateRefinement: action.lateRefinement } : {}),
    } : null;
    patchDraft({ firstMessage: merged.draft });
    voiceDictationMarks.mark(NEW_SESSION_VOICE_DICTATION_SCOPE);
    firstMessageSelectionRef.current = { start: end, end };
    setFirstMessageSelection({ start: end, end });
    if (action.type !== 'edit') return;
    if (composerPillOpen.onCollapsedPress) composerPillOpen.onCollapsedPress();
    else requestAnimationFrame(() => firstMessageInputRef.current?.focus());
  }, [composerPillOpen.onCollapsedPress, patchDraft, setFirstMessageSelection, voiceDictationMarks]);
  const holdToTalkDriverDepsRef = useRef({
    auth,
    failedVoiceRetry,
    maker,
    openLink,
    patchDraft,
    setFirstMessageSelection,
    showVoiceSpeakerFiltered,
  });
  holdToTalkDriverDepsRef.current = {
    auth,
    failedVoiceRetry,
    maker,
    openLink,
    patchDraft,
    setFirstMessageSelection,
    showVoiceSpeakerFiltered,
  };
  const holdToTalkHybridDriver = useMemo<HoldToTalkHybridDriver | null>(() => {
    if (!selectedDeviceId) return null;
    return createMobileHybridHoldToTalkDriver({
      getDeviceId: () => selectedDeviceId,
      getAccessToken: () => holdToTalkDriverDepsRef.current.auth.getAccessToken(),
      refreshAccessToken: () => holdToTalkDriverDepsRef.current.auth.refreshAccessToken(),
      apiFetch: (path, options) => holdToTalkDriverDepsRef.current.auth.apiFetch(path, options),
      openLink: (targetDeviceId) => holdToTalkDriverDepsRef.current.openLink(targetDeviceId),
      fetchVoiceDictionary: () => holdToTalkDriverDepsRef.current.maker.getVoiceDictionary(),
      buildRefinementContext: () => {
        const snapshot = holdToTalkDraftSnapshotRef.current;
        const currentDraft = snapshot?.initialDraft ?? firstMessageRef.current;
        const currentSelection = snapshot?.initialSelection ?? firstMessageSelectionRef.current;
        const selectionBefore = takeRefinementContextTail(currentDraft.slice(0, currentSelection.start));
        const selectionAfter = currentDraft.slice(currentSelection.end, currentSelection.end + 1200);
        if (!selectionBefore && !selectionAfter) return undefined;
        return { selectionBefore, selectionAfter };
      },
      onSpeakerFiltered: () => {
        holdToTalkDriverDepsRef.current.showVoiceSpeakerFiltered();
      },
      onRetainedFailedAudio: (audio) => {
        holdToTalkDriverDepsRef.current.failedVoiceRetry.retain(audio);
      },
      onBackgroundEditRefined: ({ refinedText }) => {
        const snapshot = holdToTalkDraftSnapshotRef.current;
        const inserted = snapshot?.insertedRange;
        if (!snapshot || !inserted) return;
        const currentDraft = firstMessageRef.current;
        if (currentDraft.slice(inserted.start, inserted.end) !== inserted.text) return;
        const nextDraft = currentDraft.slice(0, inserted.start) + refinedText + currentDraft.slice(inserted.end);
        const nextEnd = inserted.start + refinedText.length;
        holdToTalkDraftSnapshotRef.current = {
          ...snapshot,
          insertedRange: { start: inserted.start, end: nextEnd, text: refinedText },
        };
        holdToTalkDriverDepsRef.current.patchDraft({ firstMessage: nextDraft });
        firstMessageSelectionRef.current = { start: nextEnd, end: nextEnd };
        holdToTalkDriverDepsRef.current.setFirstMessageSelection({ start: nextEnd, end: nextEnd });
      },
      onRefinementApplied: (input) => {
        voiceDictionaryLearningTrackerRef.current?.captureRefinedInsertion(input);
      },
    });
  }, [selectedDeviceId]);
  useEffect(() => () => {
    holdToTalkHybridDriver?.cancel();
  }, [holdToTalkHybridDriver]);

  const openPluginPalette = useCallback(() => {
    openNewSessionPluginPalette({
      firstMessageRef,
      patchDraft,
      firstMessageSelectionRef,
      setFirstMessageSelection,
      focusComposer: () => {
        if (composerPillOpen.onCollapsedPress) composerPillOpen.onCollapsedPress();
        else requestAnimationFrame(() => firstMessageInputRef.current?.focus());
      },
    });
  }, [composerPillOpen.onCollapsedPress, patchDraft, setFirstMessageSelection]);

  const selectComposerPlugin = useCallback((plugin: ComposerPlugin, roster: ComposerPlugin[]) => {
    const document = textComposerDocument(firstMessageRef.current);
    const next = composerDocumentProjectedText(placeComposerPlugin(document, plugin, roster));
    patchDraft({ firstMessage: next });
    const selection = { start: next.length, end: next.length };
    firstMessageSelectionRef.current = selection;
    setFirstMessageSelection(selection);
    requestAnimationFrame(() => {
      firstMessageInputRef.current?.setNativeProps({ selection });
      firstMessageInputRef.current?.focus();
    });
  }, [patchDraft, setFirstMessageSelection]);

  const setFirstMessageDraft = useCallback((next: SetStateAction<string>) => {
    setNewSessionFirstMessage(
      {
        firstMessageRef,
        creatingRef,
        editRecoveredDraft,
        voiceDictionaryLearningTrackerRef,
        setFirstMessage: firstMessageStore.setText,
        syncFirstMessage: (value) => syncedComposerDraftRef.current?.syncText(value),
        setDraft,
      },
      next,
    );
  }, [editRecoveredDraft, firstMessageStore]);

  const cancelVoiceForDeviceSwitch = useCallback(() => {
    voiceRetryRunSeqRef.current += 1;
    voiceRetryAbortRef.current?.abort();
    voiceRetryAbortRef.current = null;
    failedVoiceRetry.clear();
    voicePermissionRequestSeqRef.current += 1;
    voicePermissionRequestAbortRef.current?.abort();
    voicePermissionRequestAbortRef.current = null;
    voicePermissionRequestInFlightRef.current = false;
    voiceStartupSeqRef.current += 1;
    const controller = voiceControllerSessionRef.current;
    voiceControllerSessionRef.current = null;
    voiceStartupInFlightRef.current = false;
    voiceStopInFlightRef.current = false;
    voiceRecordingActiveRef.current = false;
    setComposerVoiceHoldArmed(false);
    setVoiceState('idle');
    setVoiceError(null);
    discardPendingPrewarm();
    if (controller) void controller.cancel().catch(() => undefined);
  }, [failedVoiceRetry, setVoiceState]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      if (nextState !== 'background') return;
      voiceRetryRunSeqRef.current += 1;
      voiceRetryAbortRef.current?.abort();
      voiceRetryAbortRef.current = null;
      if (shouldCancelMobileVoiceForBackground({
        startupInFlight: voiceStartupInFlightRef.current,
        recordingActive: voiceRecordingActiveRef.current,
        hasController: Boolean(voiceControllerSessionRef.current),
      })) {
        cancelVoiceForDeviceSwitch();
      } else {
        discardPendingPrewarm();
      }
    });
    return () => subscription.remove();
  }, [cancelVoiceForDeviceSwitch]);

  const selectDevice = useCallback((option: NewSessionDeviceOption) => {
    if (creating) return;
    if (
      voicePermissionRequestInFlightRef.current
      || voiceStopInFlightRef.current
      || voiceIsProcessing
    ) return;
    if (voiceStartupInFlightRef.current || voiceRecordingActiveRef.current || voiceState === 'listening') {
      cancelVoiceForDeviceSwitch();
    }
    userTouchedDeviceRef.current = true;
    explicitProviderModelSelectionRef.current = null;
    browseSeqRef.current += 1;
    const previousDeviceId = selectedDeviceIdRef.current;
    const deviceChanged = option.deviceId !== previousDeviceId;
    if (deviceChanged) {
      userTouchedRuntimeRef.current = false;
      autoDefaultDeviceRef.current = null;
      pluginEngineRestoreDeviceRef.current = null;
      remoteAgentRestoreKeyRef.current = null;
      modelGroupRestoreDeviceRef.current = null;
      hostModelGroupSyncKeyRef.current = null;
      runtimeActionSeqRef.current += 1;
      setRuntimeSettledDeviceId(null);
      setRemoteAgentChoice(null);
      setPluginEngineChoice(null);
      setModelGroupChoice(null);
      setAttachedSourceRouteChoice(null);
      setPinnedSourceDeviceId(null);
      initialWorkspaceKeyRef.current = null;
      pendingImportRef.current = null;
    }
    selectedDeviceIdRef.current = option.deviceId;
    setSelectedDeviceId(option.deviceId);
    setSelectedDeviceName(deviceDisplayName(option.deviceId, option.name));
    void saveNewSessionPreferences({
      device: {
        deviceId: option.deviceId,
        name: deviceDisplayName(option.deviceId, option.name),
      },
    });
    setDevicePickerOpen(false);
    setError(null);
    const nextCapKey = option.deviceId ? buildAgentCapabilitiesCacheKey(option.deviceId, draft.agentKind) : '';
    setCapabilities(nextCapKey ? getCachedAgentCapabilities(nextCapKey) : null, nextCapKey);
    setBrowseOpen(false);
    setShowHiddenDirectories(false);
    setBrowsePath('');
    setBrowseParent(null);
    setBrowseEntries([]);
    setBrowseDrives([]);
    setBrowseLoading(false);
    setBrowseError(null);
    setContextSheetOpen(false);
    clearNewSessionAttachmentsForDeviceChange({
      previousDeviceId, nextDeviceId: option.deviceId, attachments,
      getToken: () => auth.getAccessToken(), discardAllPendingUploads, releaseUploadedSources,
      setAttachments, setMediaAssetAttachments, setAttachmentPreviews, setAttachmentError,
      forgetAllAnnotations: () => composerAnnotationsRef.current?.forgetAllAttachments(),
    });
    setDraft((current) => {
      const nextWorkspace = deviceChanged
        ? resolveWorkspaceForDeviceSwitch({
            currentWorkspaceKind: current.workspaceKind,
            targetDeviceId: option.deviceId,
            preferences: newSessionPreferencesRef.current,
            workingDirOverrides: workingDirPreferenceOverridesRef.current,
            workspaceKindOverrides: workspaceKindPreferenceOverridesRef.current,
          })
        : null;
      return {
        ...current,
        ...(nextWorkspace ?? {}),
        ...(deviceChanged ? { model: '', providerId: null, effort: '', fastMode: false } : {}),
      };
    });
  }, [attachments, auth, cancelVoiceForDeviceSwitch, creating, discardAllPendingUploads, voiceIsProcessing, voiceState]);

  const handleBack = useCallback(() => {
    goBackGuarded(router, '/devices');
  }, [router]);

  useEffect(() => {
    if (!selectedDeviceId) {
      capabilitiesSeqRef.current += 1;
      setCapabilities(null, '');
      setCapabilitiesLoading(false);
      setCapabilitiesError(null);
      return;
    }
    const seq = ++capabilitiesSeqRef.current;
    let cancelled = false;
    const agentKind = draft.agentKind;
    const capabilitiesCacheKey = buildAgentCapabilitiesCacheKey(selectedDeviceId, agentKind);
    const applyCapabilities = (next: MobileAgentCapabilities | null): void => {
      if (cancelled) return;
      setCapabilities(next, capabilitiesCacheKey);
      setCapabilitiesLoading(false);
      if (!next) return;
      setCapabilitiesError(null);
      setDraft((current) => current.agentKind === agentKind
        ? reconcileRuntimeDraftWithCapabilities(current, next, {
          preserveUnknownModel: explicitProviderModelSelectionRef.current === current.model,
        })
        : current);
    };
    const unsubscribe = subscribeAgentCapabilities(selectedDeviceId, agentKind, applyCapabilities);
    const cachedCapabilities = getCachedAgentCapabilities(capabilitiesCacheKey);
    if (cachedCapabilities) {
      setCapabilities(cachedCapabilities, capabilitiesCacheKey);
      setCapabilitiesLoading(false);
      setDraft((current) => current.agentKind === agentKind
        ? reconcileRuntimeDraftWithCapabilities(current, cachedCapabilities, {
          preserveUnknownModel: explicitProviderModelSelectionRef.current === current.model,
        })
        : current);
      if (availableAgentRefreshNonce === 0 && isAgentCapabilitiesFresh(capabilitiesCacheKey)) {
        setCapabilitiesError(null);
        return () => {
          cancelled = true;
          unsubscribe();
        };
      }
    } else {
      setCapabilities(null, capabilitiesCacheKey);
      setCapabilitiesLoading(true);
    }
    setCapabilitiesError(null);
    let attemptGeneration = getAgentCapabilitiesGeneration(selectedDeviceId);
    let unwrappedError: unknown;
    void withTransientRemoteRetry(async () => {
      unwrappedError = undefined;
      await openLink(selectedDeviceId);
      attemptGeneration = getAgentCapabilitiesGeneration(selectedDeviceId);
      try {
        return await maker.getCapabilities(agentKind);
      } catch (error) {
        if (isAgentCapabilitiesSupersededError(error) && capabilitiesSeqRef.current === seq) {
          unwrappedError = error;
          throw new Error('LINK_NOT_OPEN');
        }
        throw error;
      }
    }, { shouldRetry: () => capabilitiesSeqRef.current === seq })
      .catch((error) => {
        throw unwrappedError ?? error;
      })
      .then((result) => {
        if (capabilitiesSeqRef.current !== seq) return;
        const normalized = normalizeMobileAgentCapabilities(result);
        if (normalized) {
          commitAgentCapabilities(selectedDeviceId, agentKind, attemptGeneration, normalized, result);
          return;
        }
        if (!isAgentCapabilitiesGenerationCurrent(selectedDeviceId, attemptGeneration)) return;
        if (!normalized && getCachedAgentCapabilities(capabilitiesCacheKey)) {
          setCapabilitiesError(t('session.common.capabilitiesUnsupported'));
          return;
        }
        setCapabilities(normalized, capabilitiesCacheKey);
        setCapabilitiesError(normalized ? null : t('session.common.capabilitiesUnsupported'));
      })
      .catch((err) => {
        if (capabilitiesSeqRef.current !== seq) return;
        if (!isAgentCapabilitiesGenerationCurrent(selectedDeviceId, attemptGeneration)) return;
        if (getCachedAgentCapabilities(capabilitiesCacheKey)) {
          setCapabilitiesError(formatRemoteError(err));
          return;
        }
        setCapabilities(null, capabilitiesCacheKey);
        setCapabilitiesError(formatRemoteError(err));
      })
      .finally(() => {
        if (capabilitiesSeqRef.current === seq) setCapabilitiesLoading(false);
      });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [availableAgentRefreshNonce, selectedDeviceId, draft.agentKind, maker, openLink, setCapabilities]);

  useEffect(() => {
    restoreNewSessionFastPreference({
      selectedDeviceId, draft, activeSourceId: activeSourceIdRef.current,
      capabilitiesKnown: getCachedAgentCapabilities(buildAgentCapabilitiesCacheKey(selectedDeviceId, draft.agentKind)) !== null,
      catalogReady: catalogReadyRef.current, modelRows: modelRowsRef.current,
      hasFast: () => targetAgentHasFast(selectedDeviceId, draft.agentKind),
      draftMemory, setDraft,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [capabilities, draft.agentKind, draft.model, draft.providerId, draft.fastMode, selectedDeviceId, draftMemory, modelRows, deviceProviders.ready]);

  useEffect(() => {
    restoreNewSessionEffortPreference({
      selectedDeviceId, draft, activeSourceId: activeSourceIdRef.current,
      modelRows: modelRowsRef.current, availableModels: capabilities?.availableModels, draftMemory,
      getRememberedEffort: rememberedDraftEffortFor,
      userTouched: userTouchedRuntimeRef.current,
      setDraft,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft.agentKind, draft.model, draft.providerId, draft.effort, selectedDeviceId, draftMemory, draftMemoryVersion, remoteMemoryVersion, modelRows, deviceProviders.ready, rememberedDraftEffortFor, capabilities?.availableModels]);

  useEffect(() => {
    if (!selectedDeviceId) {
      setAvailableAgentKinds(null);
      return;
    }
    const cacheKey = availableAgentsCacheKey(selectedDeviceId);
    const cached = cachedAvailableAgentKindsByDevice.get(cacheKey);
    setAvailableAgentKinds(cached ?? null);
    const owner = outboxOwner;
    const relayGeneration = selfHostedRelayRouteGeneration;
    let cancelled = false;
    void withTransientRemoteRetry(async () => {
      await openLink(selectedDeviceId);
      return maker.listAvailableAgents();
    })
      .then((agents) => {
        if (
          cancelled
          || !isMobileAuthOwnerCurrent(owner)
          || getSelfHostedRelayRouteGeneration() !== relayGeneration
        ) return;
        const parsed = new Set(
          (Array.isArray(agents) ? agents : []).filter(
            (a): a is NewSessionAgentKind => a === 'claude-code' || a === 'codex' || a === 'pi',
          ),
        );
        cachedAvailableAgentKindsByDevice.set(cacheKey, parsed);
        setAvailableAgentKinds(parsed);
      })
      .catch(() => {
      });
    return () => {
      cancelled = true;
    };
  }, [selectedDeviceId, maker, openLink, availableAgentRosterRefreshNonce, outboxOwner, selfHostedRelayRouteGeneration]);

  useEffect(() => {
    if (!selectedDeviceId) {
      rosterRecoveryIdentityRef.current = null;
      return;
    }
    const previous = rosterRecoveryIdentityRef.current;
    rosterRecoveryIdentityRef.current = {
      deviceId: selectedDeviceId,
      connectionEpoch,
      presenceEpoch: worktreePresenceEpoch,
    };
    if (!previous || previous.deviceId !== selectedDeviceId) return;
    if (
      previous.connectionEpoch === connectionEpoch
      && previous.presenceEpoch === worktreePresenceEpoch
    ) return;
    cachedAvailableAgentKindsByDevice.delete(availableAgentsCacheKey(selectedDeviceId));
    setAvailableAgentRefreshNonce((value) => value + 1);
    setAvailableAgentRosterRefreshNonce((value) => value + 1);
  }, [connectionEpoch, worktreePresenceEpoch, selectedDeviceId]);

  useEffect(() => {
    if (!selectedDeviceId) return;
    return () => {
      void unsubscribe(`new-session:${selectedDeviceId}`, selectedDeviceId, ['sessions']).catch(() => undefined);
    };
  }, [selectedDeviceId, unsubscribe]);

  useEffect(() => {
    if (!selectedDeviceId) return;
    let cancelled = false;
    void withTransientRemoteRetry(async () => {
      await openLink(selectedDeviceId);
      if (cancelled) return;
      await subscribe(`new-session:${selectedDeviceId}`, selectedDeviceId, ['sessions']);
    }).catch(() => {
    });
    return () => {
      cancelled = true;
    };
  }, [connectionEpoch, openLink, selectedDeviceId, subscribe, worktreePresenceEpoch]);

  useEffect(() => {
    if (!selectedDeviceId) return;
    return onAgentsChanged((deviceId) => {
      if (deviceId !== selectedDeviceId) return;
      cachedAvailableAgentKindsByDevice.delete(availableAgentsCacheKey(deviceId));
      evictAgentCapabilitiesForDevice(deviceId);
      setAvailableAgentRefreshNonce((value) => value + 1);
      setAvailableAgentRosterRefreshNonce((value) => value + 1);
    });
  }, [onAgentsChanged, selectedDeviceId]);

  const loadBrowsePath = useCallback(async (
    targetPath: string,
    driveRetryAttempt = 0,
    reuse?: { seq: number; deviceId: string },
  ) => {
    const deviceId = reuse?.deviceId ?? selectedDeviceId;
    if (!deviceId || selectedDeviceIdRef.current !== deviceId) return;
    const seq = reuse?.seq ?? ++browseSeqRef.current;
    const isCurrent = () => isCurrentRemoteBrowseRequest(
      { seq, deviceId },
      { seq: browseSeqRef.current, deviceId: selectedDeviceIdRef.current },
    );
    if (!reuse) {
      setBrowseLoading(true);
      setBrowseError(null);
    }
    try {
      const result = await withTransientRemoteRetry(async () => {
        await openLink(deviceId);
        return maker.fs.listDir(targetPath.trim() || '~');
      });
      if (!isCurrent()) return;
      setBrowsePath(result.resolvedPath);
      setBrowseParent(result.parent);
      setBrowseEntries(result.entries);
      setBrowseDrives(normalizeRemoteDirectoryDrives(result.drives));
      if (!reuse) setBrowseLoading(false);
      if (shouldRetryRemoteBrowseDrives(result.drivesPending, driveRetryAttempt)) {
        void loadBrowsePath(result.resolvedPath, driveRetryAttempt + 1, { seq, deviceId });
      }
    } catch (err) {
      if (!isCurrent()) return;
      if (reuse) return;
      setBrowseEntries([]);
      setBrowseError(formatRemoteError(err));
      setBrowseLoading(false);
    }
  }, [selectedDeviceId, maker, openLink]);

  const clearPendingImport = useCallback(() => {
    pendingImportRef.current = null;
  }, []);

  const {
    selectWorkingDir,
    rememberWorkingDirForDevice,
    chooseWorkingDir,
    selectDialogueWorkspace,
    selectRecentProject,
    openProjectBrowse,
  } = useNewSessionWorkspaceActions({
    draft,
    selectedDeviceId,
    initialWorkingDir,
    patchDraft,
    setBrowseOpen,
    setBrowseError,
    setShowHiddenDirectories,
    workingDirPreferenceOverridesRef,
    workspaceKindPreferenceOverridesRef,
    setNewSessionPreferences,
    userTouchedWorkspaceRef,
    setWorkspacePickerOpen,
    initialWorkspaceKeyRef,
    loadBrowsePath,
    onUserWorkspaceChange: clearPendingImport,
  });

  useEffect(() => {
    pendingImportRef.current = null;
  }, [selectedDeviceId]);

  useEffect(() => subscribeMobileProjectImportCompletion((event) => {
    const pending = pendingImportRef.current;
    if (pending && pending.deviceId === event.deviceId && pending.importId === event.job.id) {
      pendingImportRef.current = null;
      if (event.deviceId === selectedDeviceId) {
        selectRecentProject(event.createdDirectory);
        registeredProjects.refresh();
      }
      return;
    }
    if (event.deviceId === selectedDeviceId) {
      registeredProjects.refresh();
    }
  }), [registeredProjects, selectRecentProject, selectedDeviceId]);

  const persistModelPreferences = useCallback((patch: NewSessionPreferencePatch) => {
    if (patch.remoteAgentForDevice || patch.pluginEngineForDevice || patch.modelGroupForDevice) {
      setNewSessionPreferences((prev) => (prev ? applyNewSessionModelPreferencePatch(prev, patch) : prev));
    }
    void saveNewSessionPreferences(patch);
  }, []);

  useEffect(() => {
    if (
      !newSessionPreferencesLoaded
      || !selectedDeviceId
      || isSharedTaskPeer(selectedDeviceId)
    ) {
      return;
    }
    if (!hostLiveModelGroup) return;
    const previousKey = hostModelGroupSyncKeyRef.current;
    const syncKey = nextHostModelGroupSyncKey(previousKey, selectedDeviceId, hostLiveModelGroup, userTouchedRuntimeRef.current);
    hostModelGroupSyncKeyRef.current = syncKey;
    if (syncKey === null || syncKey === previousKey || hostLiveModelGroup.locallyApplied) return;
    const liveSelection = hostLiveModelGroup.selection;
    if (liveSelection && isExpandedModelGroupId(liveSelection.id)) {
      setAttachedSourceRouteChoice({ controlledDeviceId: selectedDeviceId, id: liveSelection.id });
      setPinnedSourceDeviceId(null);
      setModelGroupChoice((current) => (
        current && current.controlledDeviceId === selectedDeviceId && (current.restored || hostLiveModelGroup.pushed)
          ? null
          : current
      ));
      const stored = newSessionPreferences?.modelGroupByDevice?.[selectedDeviceId];
      if (!stored || stored.id !== liveSelection.id) {
        persistModelPreferences({
          modelGroupForDevice: {
            deviceId: selectedDeviceId,
            selection: { id: liveSelection.id },
          },
        });
      }
    } else if (liveSelection) {
      setPluginEngineChoice((current) => current?.controlledDeviceId === selectedDeviceId ? null : current);
      setRemoteAgentChoice((current) => current?.controlledDeviceId === selectedDeviceId ? null : current);
      setAttachedSourceRouteChoice(null);
      setPinnedSourceDeviceId(null);
      const matchedGroup = hostModelGroups?.find((group) => group.id === liveSelection.id);
      const savedName = newSessionPreferences?.modelGroupByDevice?.[selectedDeviceId]?.id === liveSelection.id
        ? newSessionPreferences.modelGroupByDevice[selectedDeviceId]?.name
        : undefined;
      const name = matchedGroup?.name ?? savedName;
      setModelGroupChoice((current) => {
        if (
          current
          && current.controlledDeviceId === selectedDeviceId
          && current.id === liveSelection.id
          && (!name || current.name === name)
        ) {
          return current;
        }
        return {
          controlledDeviceId: selectedDeviceId,
          id: liveSelection.id,
          ...(name ? { name } : {}),
          ...(current && current.controlledDeviceId === selectedDeviceId && current.id === liveSelection.id && current.effort
            ? { effort: current.effort }
            : {}),
          restored: true,
        };
      });
      const stored = newSessionPreferences?.modelGroupByDevice?.[selectedDeviceId];
      const savedPlugin = newSessionPreferences?.pluginEngineByDevice?.[selectedDeviceId];
      const savedRemote = newSessionPreferences?.remoteAgentByDevice?.[selectedDeviceId];
      if (!stored || stored.id !== liveSelection.id || (name && stored.name !== name) || savedPlugin || savedRemote) {
        persistModelPreferences({
          ...(savedPlugin ? { pluginEngineForDevice: { deviceId: selectedDeviceId, selection: null } } : {}),
          ...(savedRemote ? { remoteAgentForDevice: { deviceId: selectedDeviceId, agentKind: 'all', pick: null } } : {}),
          modelGroupForDevice: {
            deviceId: selectedDeviceId,
            selection: { id: liveSelection.id, ...(name ? { name } : {}) },
          },
        });
      }
    } else {
      setModelGroupChoice((current) => (
        current && current.controlledDeviceId === selectedDeviceId && (current.restored || hostLiveModelGroup.pushed)
          ? null
          : current
      ));
      if (hostLiveModelGroup.pushed) {
        setAttachedSourceRouteChoice((current) => (
          current && current.controlledDeviceId === selectedDeviceId ? null : current
        ));
      }
      if (newSessionPreferences?.modelGroupByDevice?.[selectedDeviceId]) {
        persistModelPreferences({
          modelGroupForDevice: { deviceId: selectedDeviceId, selection: null },
        });
      }
    }
  }, [
    hostLiveModelGroup,
    hostModelGroups,
    newSessionPreferences,
    newSessionPreferencesLoaded,
    persistModelPreferences,
    selectedDeviceId,
  ]);

  const possiblyMissingModelGroupId = hostModelGroups !== null ? pendingModelGroupChoice?.id : undefined;
  useEffect(() => {
    if (!possiblyMissingModelGroupId || !selectedDeviceId || deviceLinkStatus !== 'online') return;
    const wanted = () => isMobileAuthOwnerCurrent(outboxOwner)
      && selectedDeviceRef.current === selectedDeviceId
      && modelGroupChoiceRef.current?.controlledDeviceId === selectedDeviceId
      && modelGroupChoiceRef.current.id === possiblyMissingModelGroupId;
    return watchMissingHostModelGroup(selectedDeviceId, maker, possiblyMissingModelGroupId, wanted, () => {
      setModelGroupChoice(null);
      if (newSessionPreferencesRef.current?.modelGroupByDevice?.[selectedDeviceId]?.id === possiblyMissingModelGroupId) {
        persistModelPreferences({ modelGroupForDevice: { deviceId: selectedDeviceId, selection: null } });
      }
    });
  }, [possiblyMissingModelGroupId, selectedDeviceId, deviceLinkStatus, outboxOwner, maker, persistModelPreferences]);

  useEffect(() => {
    if (!modelGroupChoice || modelGroupChoice.controlledDeviceId !== selectedDeviceId) return;
    if (hostModelGroupsUnsupported) {
      setModelGroupChoice(null);
      return;
    }
    if (hostModelGroups === null) return;
    const matched = hostModelGroups.find((group) => group.id === modelGroupChoice.id);
    if (!matched) return;
    if (modelGroupChoice.name !== matched.name) {
      setModelGroupChoice((current) => (
        current && current.controlledDeviceId === selectedDeviceId && current.id === matched.id
          ? { ...current, name: matched.name }
          : current
      ));
    }
    const stored = newSessionPreferences?.modelGroupByDevice?.[selectedDeviceId];
    if (stored?.id === matched.id && stored.name !== matched.name) {
      persistModelPreferences({
        modelGroupForDevice: {
          deviceId: selectedDeviceId,
          selection: { id: matched.id, name: matched.name },
        },
      });
    }
  }, [
    hostModelGroups,
    hostModelGroupsUnsupported,
    modelGroupChoice,
    newSessionPreferences,
    persistModelPreferences,
    selectedDeviceId,
  ]);

  const forgetRemoteAgentPick = useCallback((agentKind: NewSessionAgentKind) => {
    if (!selectedDeviceId) return;
    persistModelPreferences({
      remoteAgentForDevice: { deviceId: selectedDeviceId, agentKind, pick: null },
      pluginEngineForDevice: { deviceId: selectedDeviceId, selection: null },
      modelGroupForDevice: { deviceId: selectedDeviceId, selection: null },
    });
  }, [persistModelPreferences, selectedDeviceId]);

  const selectProviderModelRow = useCallback((row: ProviderModelRow) => {
    userTouchedRuntimeRef.current = true;
    runtimeActionSeqRef.current += 1;
    setRemoteAgentChoice(null);
    setPluginEngineChoice(null);
    setModelGroupChoice(null);
    forgetRemoteAgentPick(draft.agentKind);
    setDraft((current) => {
      const next = resolveRowSelection({
        row,
        agentKind: current.agentKind,
        currentModelId: current.model,
        currentProviderId: current.providerId,
        currentEffort: current.effort,
        hasFastModeCap: capabilities?.hasFastMode === true,
        memory: draftMemory,
      });
      explicitProviderModelSelectionRef.current = next.model;
      if (next.effort) draftMemory.setEffort(current.agentKind, next.providerId, next.model, next.effort);
      return {
        ...current,
        model: next.model,
        providerId: next.providerId,
        effort: next.effort,
        fastMode: next.fastMode,
      };
    });
    requestHostChoiceWrite(true);
    setModelSheetOpen(false);
  }, [capabilities, draft.agentKind, draftMemory, forgetRemoteAgentPick, requestHostChoiceWrite]);

  const selectUnifiedModel = useCallback(async (
    config: MobileModelConfiguration,
    source?: { deviceId: string | null },
  ): Promise<boolean> => {
    if (creating || !selectedDeviceId) return false;
    const remoteDeviceId = source?.deviceId ?? null;
    const deviceAtStart = selectedDeviceId;
    const sequence = ++runtimeActionSeqRef.current;
    const targetCapabilities = await capabilitiesForSelection(config.agent, remoteDeviceId);
    if (!targetCapabilities || deviceAtStart !== selectedDeviceRef.current || sequence !== runtimeActionSeqRef.current) return false;
    const latestPreferences = newSessionPreferencesRef.current;
    const preferredPermission =
      latestPreferences?.lastPermissionMode
      ?? displayPermissionMode
      ?? latestPreferences?.permissionModeByAgent[config.agent]
      ?? defaultPermissionModeForNewSessionAgent(config.agent);
    const permission = resolvePermissionModeForNewSessionAgent(
      config.agent,
      preferredPermission,
      targetCapabilities.permissionModes.map((option) => option.id),
    );
    const hasRememberedPermission =
      latestPreferences?.lastPermissionMode !== undefined
      || latestPreferences?.permissionModeByAgent[config.agent] !== undefined
      || activePluginEngine !== null;
    if (permission !== displayPermissionMode && !(await confirmFullAccessChange(displayPermissionMode, permission, {
      restoringRememberedChoice: hasRememberedPermission,
    }))) return false;
    if (deviceAtStart !== selectedDeviceRef.current || sequence !== runtimeActionSeqRef.current) return false;
    userTouchedRuntimeRef.current = true;
    prePlanPermissionModeRef.current = permission;
    setPluginEngineChoice(null);
    setModelGroupChoice(null);
    const fastMode = targetCapabilities.hasFastMode === true && config.fast;
    if (remoteDeviceId) {
      if (!isSharedTaskPeer(deviceAtStart)) writeHostModelGroupChoice(null);
      setRemoteAgentChoice({
        controlledDeviceId: deviceAtStart,
        pick: { deviceId: remoteDeviceId, agentKind: config.agent, model: config.modelId,
          providerId: config.providerId, effort: config.effort, fastMode },
      });
      setDraft((current) => withStartingPermission({ ...current, agentKind: config.agent }, permission));
    } else {
      explicitProviderModelSelectionRef.current = config.modelId;
      setRemoteAgentChoice(null);
      setDraft((current) => withStartingPermission({ ...current, agentKind: config.agent, model: config.modelId,
        providerId: config.providerId, effort: config.effort, fastMode }, permission));
      requestHostChoiceWrite(true);
    }
    persistModelPreferences({
      agentKind: config.agent,
      pluginEngineForDevice: { deviceId: deviceAtStart, selection: null },
      modelGroupForDevice: { deviceId: deviceAtStart, selection: null },
      remoteAgentForDevice: {
        deviceId: deviceAtStart,
        agentKind: config.agent,
        pick: remoteDeviceId
          ? { deviceId: remoteDeviceId, agentKind: config.agent, model: config.modelId,
            providerId: config.providerId, effort: config.effort, fastMode }
          : null,
      },
    });
    return true;
  }, [creating, selectedDeviceId, capabilitiesForSelection, activePluginEngine, displayPermissionMode, persistModelPreferences, requestHostChoiceWrite, writeHostModelGroupChoice]);

  const selectPluginEngineForDraft = useCallback((selection: MobilePluginEngineSelection): boolean => {
    if (creating || !selectedDeviceId) return false;
    if (isBoundByokRoute(selection.providerId) && (selection.deviceId
      || !isBoundByokSelectionAvailable(findPluginEngine(boundByokEngines, selection.providerId), selection.modelId, selection.effort))) return false;
    userTouchedRuntimeRef.current = true;
    runtimeActionSeqRef.current += 1;
    setRemoteAgentChoice(null);
    setModelGroupChoice(null);
    setAttachedSourceRouteChoice(null);
    setPinnedSourceDeviceId(selectedDeviceId);
    if (!isSharedTaskPeer(selectedDeviceId)) writeHostModelGroupChoice(null);
    const carriedPermission = newSessionPreferences?.lastPermissionMode ?? draft.permissionMode;
    const selectionCataloguePending = selection.deviceId
      ? !hasSettledControlledPluginEngineCatalogue(selectedDeviceId, selection.deviceId)
      : !hasSettledPluginEngineCatalogue(selectedDeviceId);
    setPluginEngineChoice((current) => ({
      controlledDeviceId: selectedDeviceId,
      selection,
      ...(selectionCataloguePending ? { recoveryPending: true as const } : {}),
      permissionMode:
        (current?.controlledDeviceId === selectedDeviceId ? current.permissionMode : null)
        ?? carriedPermission,
    }));
    persistModelPreferences({
      pluginEngineForDevice: { deviceId: selectedDeviceId, selection },
      remoteAgentForDevice: { deviceId: selectedDeviceId, agentKind: draft.agentKind, pick: null },
      modelGroupForDevice: { deviceId: selectedDeviceId, selection: null },
    });
    return true;
  }, [boundByokEngines, creating, selectedDeviceId, newSessionPreferences?.lastPermissionMode, draft.agentKind, draft.permissionMode, persistModelPreferences, writeHostModelGroupChoice]);
  const configurePluginEngineForDraft = useCallback((selection: MobilePluginEngineSelection): boolean => {
    if (creating || !selectedDeviceId) return false;
    if (isBoundByokRoute(selection.providerId) && (selection.deviceId
      || !isBoundByokSelectionAvailable(findPluginEngine(boundByokEngines, selection.providerId), selection.modelId, selection.effort))) return false;
    userTouchedRuntimeRef.current = true;
    runtimeActionSeqRef.current += 1;
    const carriedPermission = newSessionPreferences?.lastPermissionMode ?? draft.permissionMode;
    setPluginEngineChoice((current) => ({
      controlledDeviceId: selectedDeviceId,
      selection,
      permissionMode:
        (current?.controlledDeviceId === selectedDeviceId ? current.permissionMode : null)
        ?? carriedPermission,
    }));
    persistModelPreferences({
      pluginEngineForDevice: { deviceId: selectedDeviceId, selection },
    });
    return true;
  }, [boundByokEngines, creating, selectedDeviceId, newSessionPreferences?.lastPermissionMode, draft.permissionMode, persistModelPreferences]);
  const draftPluginEngineOptions = useMemo(() => (
    pluginEngineDraftEligible && allDraftPluginEngines.length
      ? {
          engines: allDraftPluginEngines,
          active: activePluginEngine
            ? {
                providerId: activePluginEngine.providerId,
                modelId: activePluginEngine.modelId,
                ...(activePluginEngine.effort ? { effort: activePluginEngine.effort } : {}),
                ...(activePluginEngine.engine.deviceId ? { deviceId: activePluginEngine.engine.deviceId } : {}),
              }
            : null,
          onSelect: selectPluginEngineForDraft,
          onConfigure: configurePluginEngineForDraft,
          onOpen: pluginEngines.refresh,
        }
      : undefined
  ), [activePluginEngine, allDraftPluginEngines, configurePluginEngineForDraft, pluginEngineDraftEligible, pluginEngines.refresh, selectPluginEngineForDraft]);
  const selectModelGroupForDraft = useCallback((id: string, effort?: string): boolean => {
    if (creating || !selectedDeviceId || isSharedTaskPeer(selectedDeviceId)) return false;
    const normalizedId = sanitizeCustomModelGroupId(id);
    if (!normalizedId) return false;
    const matchedGroup = hostModelGroups?.find((group) => group.id === normalizedId);
    const name = matchedGroup?.name;
    userTouchedRuntimeRef.current = true;
    runtimeActionSeqRef.current += 1;
    persistModelPreferences({
      pluginEngineForDevice: { deviceId: selectedDeviceId, selection: null },
      remoteAgentForDevice: { deviceId: selectedDeviceId, agentKind: 'all', pick: null },
      modelGroupForDevice: {
        deviceId: selectedDeviceId,
        selection: { id: normalizedId, ...(name ? { name } : {}) },
      },
    });
    writeHostModelGroupChoice(normalizedId);
    setRemoteAgentChoice(null);
    setPluginEngineChoice(null);
    setAttachedSourceRouteChoice(null);
    setPinnedSourceDeviceId(null);
    setModelGroupChoice({
      controlledDeviceId: selectedDeviceId,
      id: normalizedId,
      ...(name ? { name } : {}),
      ...(effort ? { effort } : {}),
    });
    return true;
  }, [creating, hostModelGroups, persistModelPreferences, selectedDeviceId, writeHostModelGroupChoice]);
  const draftModelGroupRowEffort = useMemo(
    () => hostModelGroupRowEffort(
      hostModelGroups,
      t('models.modelGroups.picker.draftEffortHint'),
      (id, effort) => selectModelGroupForDraft(id, effort),
    ),
    [hostModelGroups, selectModelGroupForDraft, t],
  );
  const attachSourceRouteForDraft = useCallback((routeId: string | null) => {
    if (!selectedDeviceId) return;
    setAttachedSourceRouteChoice(routeId ? { controlledDeviceId: selectedDeviceId, id: routeId } : null);
    setPinnedSourceDeviceId(routeId ? null : selectedDeviceId);
    if (!isSharedTaskPeer(selectedDeviceId) && routeId && isExpandedModelGroupId(routeId)) {
      persistModelPreferences({
        modelGroupForDevice: {
          deviceId: selectedDeviceId,
          selection: { id: routeId },
        },
      });
      writeHostModelGroupChoice(routeId);
    }
  }, [persistModelPreferences, selectedDeviceId, writeHostModelGroupChoice]);
  const draftModelGroupExtra = useMemo(() => ({
    quickEffort: draftModelGroupQuickEffort,
    rowEffort: draftModelGroupRowEffort,
    sourceRoutesPayload: hostModelGroupsPayload,
    unsupported: hostModelGroupsUnsupported,
    activeRouteId: activeDraftSourceRouteId,
    memberPinned: sourcePinned,
    onAttach: attachSourceRouteForDraft,
  }), [draftModelGroupQuickEffort, draftModelGroupRowEffort, hostModelGroupsPayload, hostModelGroupsUnsupported, activeDraftSourceRouteId, sourcePinned, attachSourceRouteForDraft]);
  const draftModelGroupOptions = useHostModelGroupPickerOptions(
    hostModelGroups, effectiveModelGroupId, selectModelGroupForDraft, t, draftModelGroupExtra,
  );

  const selectFlatModel = useCallback((option: MobileModelOption) => {
    userTouchedRuntimeRef.current = true;
    runtimeActionSeqRef.current += 1;
    setRemoteAgentChoice(null);
    setPluginEngineChoice(null);
    setModelGroupChoice(null);
    setAttachedSourceRouteChoice(null);
    if (selectedDeviceId) setPinnedSourceDeviceId(selectedDeviceId);
    forgetRemoteAgentPick(draft.agentKind);
    explicitProviderModelSelectionRef.current = null;
    setDraft((current) =>
      reconcileRuntimeDraftWithCapabilities({ ...current, model: option.id, providerId: null }, capabilities));
    requestHostChoiceWrite(true);
    setModelSheetOpen(false);
  }, [capabilities, draft.agentKind, forgetRemoteAgentPick, requestHostChoiceWrite, selectedDeviceId]);

  const changeSelectedEffort = useCallback((effort: string) => {
    userTouchedRuntimeRef.current = true;
    if (remoteAgentPick && selectedDeviceId) {
      const nextPick = { ...remoteAgentPick, effort };
      setRemoteAgentChoice({ controlledDeviceId: selectedDeviceId, pick: nextPick });
      if (remoteAgentPick.providerId) {
        rememberDraftChoice({
          agent: remoteAgentPick.agentKind,
          providerId: remoteAgentPick.providerId,
          modelId: remoteAgentPick.model,
          agentDeviceId: remoteAgentPick.deviceId,
        }, { effort });
      }
      persistModelPreferences({
        remoteAgentForDevice: {
          deviceId: selectedDeviceId,
          agentKind: remoteAgentPick.agentKind,
          pick: nextPick,
        },
      });
      return;
    }
    setDraft((current) => {
      const pid = current.providerId ?? activeSourceIdRef.current;
      if (pid) {
        rememberDraftChoice({ agent: current.agentKind, providerId: pid, modelId: current.model, agentDeviceId: null }, { effort });
      }
      return { ...current, effort };
    });
    requestHostChoiceWrite(false);
  }, [persistModelPreferences, rememberDraftChoice, remoteAgentPick, requestHostChoiceWrite, selectedDeviceId]);
  const changeSelectedFastMode = useCallback((enabled: boolean | 'ultrafast') => {
    userTouchedRuntimeRef.current = true;
    if (remoteAgentPick && selectedDeviceId) {
      const nextPick = { ...remoteAgentPick, fastMode: enabled };
      setRemoteAgentChoice({ controlledDeviceId: selectedDeviceId, pick: nextPick });
      if (remoteAgentPick.providerId) {
        rememberDraftChoice({
          agent: remoteAgentPick.agentKind,
          providerId: remoteAgentPick.providerId,
          modelId: remoteAgentPick.model,
          agentDeviceId: remoteAgentPick.deviceId,
        }, { fast: enabled });
      }
      persistModelPreferences({
        remoteAgentForDevice: {
          deviceId: selectedDeviceId,
          agentKind: remoteAgentPick.agentKind,
          pick: nextPick,
        },
      });
      return;
    }
    setDraft((current) => {
      const pid = current.providerId ?? activeSourceIdRef.current;
      if (pid) {
        rememberDraftChoice({ agent: current.agentKind, providerId: pid, modelId: current.model, agentDeviceId: null }, { fast: enabled });
      }
      return { ...current, fastMode: enabled };
    });
    requestHostChoiceWrite(false);
  }, [persistModelPreferences, rememberDraftChoice, remoteAgentPick, requestHostChoiceWrite, selectedDeviceId]);
  const changePluginEngineDraftEffort = useCallback((nextEffort: string) => {
    if (creating || !selectedDeviceId || !activePluginEngine) return;
    const validEffort = resolvePluginEngineEffort(activePluginEngine.engine, activePluginEngine.modelId, nextEffort);
    if (!validEffort) return;
    userTouchedRuntimeRef.current = true;
    const selection: MobilePluginEngineSelection = {
      providerId: activePluginEngine.providerId,
      modelId: activePluginEngine.modelId,
      effort: validEffort,
      ...(activePluginEngine.engine.deviceId ? { deviceId: activePluginEngine.engine.deviceId } : {}),
    };
    setPluginEngineChoice((current) => (current ? { ...current, selection } : current));
    rememberDraftChoice({
      agent: 'acp',
      providerId: activePluginEngine.providerId,
      modelId: activePluginEngine.modelId,
      agentDeviceId: activePluginEngine.engine.deviceId ?? null,
    }, { effort: validEffort });
    persistModelPreferences({
      pluginEngineForDevice: { deviceId: selectedDeviceId, selection },
    });
  }, [activePluginEngine, creating, persistModelPreferences, rememberDraftChoice, selectedDeviceId]);
  const composerEffortShortcut = useMemo<ComposerEffortShortcut | null>(() => {
    if (draftModelWarning) return null;
    if (creationPending) return null;
    const labelOf = (level: string) => t(`models.options.effortLevels.${level}`, { defaultValue: level });
    const speedLabelOf = (value: boolean | 'ultrafast') =>
      value === 'ultrafast'
        ? t('models.options.speed.ultrafast')
        : value
          ? t('models.options.speed.fast')
          : t('models.options.speed.standard');
    if (activeHostModelGroup && draftModelGroupQuickEffort) {
      return {
        kind: 'route',
        label: draftModelGroupQuickEffort.effortLabel,
        efforts: draftModelGroupQuickEffort.efforts,
        effort: draftModelGroupQuickEffort.effort || null,
        recommended: draftModelGroupQuickEffort.recommendedEffort ?? null,
        recommendedLabel: t('models.modelGroups.picker.routeDefault'),
        labelOf,
        onEffortChange: draftModelGroupQuickEffort.onChange,
        hint: draftModelGroupQuickEffort.hint ?? null,
        followOption: draftModelGroupQuickEffort.customOption ?? null,
      };
    }
    if (activePluginEngine) {
      const pluginModel = activePluginEngine.engine.models.find((item) => item.id === activePluginEngine.modelId);
      const efforts = pluginModel?.efforts ?? [];
      if (efforts.length < 2) return null;
      const effort = resolvePluginEngineEffort(activePluginEngine.engine, activePluginEngine.modelId, activePluginEngine.effort)
        ?? efforts[0]
        ?? null;
      return {
        kind: 'engine',
        label: effort ? labelOf(effort) : '',
        efforts,
        effort,
        labelOf,
        onEffortChange: changePluginEngineDraftEffort,
      };
    }
    if (recoveredPluginEngineRoute) return null;
    if (remoteAgentPick) {
      const remoteModel = remoteAgentPillProvider
        ? getModel(remoteAgentPillProvider, remoteAgentPick.model, remoteAgentPick.agentKind)
        : undefined;
      const efforts = remoteModel?.efforts ?? [];
      const canFast = remoteModel?.supportsFastMode === true;
      const canUltrafast = canFast && remoteAgentPick.agentKind === 'codex' && remoteModel?.supportsUltrafastMode === true;
      if (efforts.length < 2 && !canFast) return null;
      const updateRemotePick = (patch: Partial<Pick<typeof remoteAgentPick, 'effort' | 'fastMode'>>) => {
        if (!selectedDeviceId) return;
        userTouchedRuntimeRef.current = true;
        const nextPick = { ...remoteAgentPick, ...patch };
        setRemoteAgentChoice({ controlledDeviceId: selectedDeviceId, pick: nextPick });
        if (remoteAgentPick.providerId) {
          rememberDraftChoice({
            agent: remoteAgentPick.agentKind,
            providerId: remoteAgentPick.providerId,
            modelId: remoteAgentPick.model,
            agentDeviceId: remoteAgentPick.deviceId,
          }, { effort: patch.effort, fast: patch.fastMode });
        }
        persistModelPreferences({
          remoteAgentForDevice: {
            deviceId: selectedDeviceId,
            agentKind: remoteAgentPick.agentKind,
            pick: nextPick,
          },
        });
      };
      const resolvedEffort = efforts.length >= 2 ? (remoteAgentPick.effort || efforts[0] || null) : null;
      return {
        kind: 'model',
        label: resolvedEffort ? labelOf(resolvedEffort) : speedLabelOf(remoteAgentPick.fastMode),
        efforts,
        effort: resolvedEffort,
        labelOf,
        descriptionOf: (level) => codexEffortDescription(t, remoteAgentPick.agentKind, efforts, level, { topTiersOnly: true }),
        onEffortChange: (next) => updateRemotePick({ effort: next }),
        speed: canFast
          ? {
              value: remoteAgentPick.fastMode,
              ultrafast: canUltrafast,
              onChange: (next) => updateRemotePick({ fastMode: next }),
            }
          : null,
      };
    }
    if (!draft.model.trim()) return null;
    const efforts = catalogModel?.efforts?.length
      ? catalogModel.efforts
      : runtimeOptions.effortOptions.map((item) => item.id);
    const canFast = rowFastEditable({
      provider: activeSourceProvider ?? undefined,
      modelId: draft.model,
      agentKind: draft.agentKind,
      hasFastModeCap: capabilities?.hasFastMode === true,
    });
    const canUltrafast = canFast && draft.agentKind === 'codex' && catalogModel?.supportsUltrafastMode === true;
    if (efforts.length < 2 && !canFast) return null;
    const resolvedEffort = efforts.length >= 2 ? (draft.effort || efforts[0] || null) : null;
    return {
      kind: 'model',
      label: resolvedEffort ? labelOf(resolvedEffort) : speedLabelOf(draft.fastMode),
      efforts,
      effort: resolvedEffort,
      labelOf,
      descriptionOf: (level) => codexEffortDescription(t, draft.agentKind, efforts, level, { topTiersOnly: true }),
      onEffortChange: changeSelectedEffort,
      speed: canFast
        ? {
            value: draft.fastMode,
            ultrafast: canUltrafast,
            onChange: changeSelectedFastMode,
          }
        : null,
    };
  }, [
    activeHostModelGroup,
    activePluginEngine,
    recoveredPluginEngineRoute,
    activeSourceProvider,
    capabilities?.hasFastMode,
    catalogModel?.efforts,
    catalogModel?.supportsUltrafastMode,
    catalogModelName,
    changePluginEngineDraftEffort,
    changeSelectedEffort,
    changeSelectedFastMode,
    creationPending,
    persistModelPreferences,
    draft.agentKind,
    draft.effort,
    draft.fastMode,
    draft.model,
    draftModelGroupQuickEffort,
    draftModelWarning,
    rememberDraftChoice,
    remoteAgentModelName,
    remoteAgentPick,
    remoteAgentPillProvider,
    runtimeOptions.effortOptions,
    selectedDeviceId,
    t,
  ]);

  const toggleModelPicker = useCallback(() => {
    setWorkspacePickerOpen(false);
    setAgentPickerOpen(false);
    setPermissionSheetOpen(false);
    setWorktreeBranchSheetOpen(false);
    setModelSheetOpen(true);
  }, []);

  const openPermissionPicker = useCallback(() => {
    setDevicePickerOpen(false);
    setWorkspacePickerOpen(false);
    setAgentPickerOpen(false);
    setModelSheetOpen(false);
    setWorktreeBranchSheetOpen(false);
    setPermissionSheetOpen(true);
  }, []);

  const selectPermissionMode = useCallback((mode: string) => {
    if (activePluginEngine || recoveredPluginEngineRoute) {
      permissionPreferenceOverrideRef.current = mode;
      setPluginEngineChoice((current) => (current ? { ...current, permissionMode: mode } : current));
      const builtinPermission = resolvePermissionModeForNewSessionAgent(draft.agentKind, mode);
      patchDraft({ permissionMode: builtinPermission });
      setNewSessionPreferences((prev) => prev
        ? {
            ...prev,
            lastPermissionMode: mode,
            ...(mode !== 'plan'
              ? { permissionModeByAgent: { ...prev.permissionModeByAgent, [draft.agentKind]: builtinPermission } }
              : {}),
          }
        : prev);
      void saveNewSessionPreferences({
        lastPermissionMode: mode,
        ...(mode !== 'plan'
          ? { permissionModeForAgent: { agentKind: draft.agentKind, mode: builtinPermission } }
          : {}),
      });
      return;
    }
    void (async () => {
      patchDraft({ permissionMode: mode });
      if (mode === 'plan') return;
      permissionPreferenceOverrideRef.current = mode;
      setNewSessionPreferences((prev) => prev
        ? {
            ...prev,
            lastPermissionMode: mode,
            permissionModeByAgent: { ...prev.permissionModeByAgent, [draft.agentKind]: mode },
          }
        : prev);
      void saveNewSessionPreferences({
        lastPermissionMode: mode,
        permissionModeForAgent: { agentKind: draft.agentKind, mode },
      });
    })();
  }, [activePluginEngine, recoveredPluginEngineRoute, draft.agentKind, patchDraft]);

  useEffect(() => {
    const cwd = draft.workspaceKind === 'project' ? draft.workingDir.trim() : '';
    const seq = ++worktreeDetectSeqRef.current;
    const target = {
      deviceId: selectedDeviceId ?? '',
      workingDir: cwd,
      probeGeneration: `${worktreeConnectionEpoch}\u0000${worktreePresenceEpoch}`,
    };
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const initialEligibility: NewSessionWorktreeEligibility = initialWorktreeProbeEligibility({
      hasDevice: Boolean(selectedDeviceId),
      hasWorkingDir: cwd.length > 0,
      online: deviceLinkStatus === 'online',
    });
    const cachedDetect = selectedDeviceId && cwd && deviceLinkStatus === 'online'
      ? getCachedWorktreeDetectCwd(selectedDeviceId, cwd)
      : null;
    if (cachedDetect) {
      const cachedEligibility = resolveWorktreeEligibility(cachedDetect, cwd);
      worktreeEligibilityRef.current = cachedEligibility;
      setWorktreeProbe({
        target,
        eligibility: cachedEligibility,
        supportsRecoveryKeyDiscard: cachedDetect.supportsRecoveryKeyDiscard === true,
        supportsCheckout: cachedDetect.supportsCheckout === true,
        supportsOnDemand: cachedDetect.supportsOnDemand === true,
        recommendOnDemand: cachedDetect.recommendOnDemand === true,
      });
    } else {
      worktreeEligibilityRef.current = initialEligibility;
      setWorktreeProbe({ target, eligibility: initialEligibility });
    }
    if (!selectedDeviceId || !cwd || deviceLinkStatus !== 'online') return undefined;
    const cacheScope = captureWorktreeRepoCacheScope();
    void withTransientRemoteRetry(async () => {
      await openLink(selectedDeviceId);
      return maker.worktree.detectCwd(cwd);
    }, { maxAttempts: 2 })
      .then((result) => {
        putCachedWorktreeDetectCwd(cacheScope, selectedDeviceId, cwd, result);
        if (cancelled || seq !== worktreeDetectSeqRef.current) return;
        const eligibility = resolveWorktreeEligibility(result, cwd);
        worktreeEligibilityRef.current = eligibility;
        setWorktreeProbe({
          target,
          eligibility,
          supportsRecoveryKeyDiscard: result.supportsRecoveryKeyDiscard === true,
          supportsCheckout: result.supportsCheckout === true,
          supportsOnDemand: result.supportsOnDemand === true,
          recommendOnDemand: result.recommendOnDemand === true,
        });
      })
      .catch((err: unknown) => {
        if (cancelled || seq !== worktreeDetectSeqRef.current) return;
        const eligibility = worktreeEligibilityFromError(err);
        worktreeEligibilityRef.current = eligibility;
        setWorktreeProbe({
          target,
          eligibility,
          ...(eligibility.status === 'unsupported'
            ? { supportsRecoveryKeyDiscard: false }
            : {}),
        });
        if (eligibility.status === 'recovering') {
          retryTimer = setTimeout(() => {
            if (!cancelled) setWorktreeDetectRetryNonce((value) => value + 1);
          }, 1_500);
        }
      });
    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [
    worktreeConnectionEpoch,
    deviceLinkStatus,
    worktreePresenceEpoch,
    worktreeDetectRetryNonce,
    selectedDeviceId,
    draft.workspaceKind,
    draft.workingDir,
    maker,
    openLink,
  ]);

  useEffect(() => {
    worktreeBranchListSeqRef.current += 1;
    worktreeBranchPreferencePullSeqRef.current += 1;
    worktreeBranchPreferenceWriteSeqRef.current += 1;
    worktreeBranchPreferenceWriteTargetRef.current = null;
    worktreeBranchPreferenceTransactionRef.current = null;
    worktreeBranchPreferenceAuthorityReadRef.current = null;
    worktreeBranchPreferenceReadyKeyRef.current = null;
    setWorktreeBranchPreferenceReadyKey(null);
    setWorktreeBranchPreferenceSavingKey(null);
    setWorktreeBranchPreferenceErrorKey(null);
    setWorktreeBranchCompatibilitySelection(null);
    pendingCheckoutBranchRef.current = null;
    setPendingCheckoutHandoff(false);
    setWorktreeBranchSheetOpen(false);
    setWorktreeBranchList(null);
  }, [selectedDeviceId, draft.workspaceKind, draft.workingDir]);

  useEffect(() => {
    const seq = ++worktreeBranchPreferencePullSeqRef.current;
    if (
      !selectedDeviceId
      || deviceLinkStatus !== 'online'
      || worktreeEligibility.status !== 'eligible'
      || (!branchSelectsWorktreeSource && !worktreeBranchSheetOpen)
    ) return;
    const target = {
      deviceId: selectedDeviceId,
      workingDir: draft.workspaceKind === 'project' ? draft.workingDir.trim() : '',
    };
    const baseRepo = worktreeEligibility.baseRepo;
    const syncKey = worktreeBranchPreferenceSyncKey;
    const key = worktreeBranchPreferenceKey;
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const currentRead = worktreeBranchPreferenceAuthorityReadRef.current;
    if (currentRead?.syncKey !== syncKey) {
      worktreeBranchPreferenceAuthorityReadRef.current = {
        syncKey,
        ignoredSnapshot: remoteSessionStore.getNewMakerWorktreeBranchPreference(
          selectedDeviceId,
          baseRepo,
        ),
      };
      worktreeBranchPreferenceReadyKeyRef.current = null;
      setWorktreeBranchPreferenceReadyKey(null);
      setWorktreeBranchPreferenceErrorKey(null);
      remoteSessionStore.clearNewMakerWorktreeBranchPreference(selectedDeviceId, baseRepo);
    } else if (worktreeBranchPreferenceReadyKeyRef.current === syncKey) {
      return undefined;
    }
    const markReady = () => {
      worktreeBranchPreferenceReadyKeyRef.current = syncKey;
      setWorktreeBranchPreferenceReadyKey(syncKey);
      setWorktreeBranchPreferenceErrorKey(null);
    };
    const markUnavailable = () => {
      worktreeBranchPreferenceReadyKeyRef.current = null;
      setWorktreeBranchPreferenceReadyKey(null);
      setWorktreeBranchPreferenceErrorKey(key);
    };
    const scheduleRetry = () => {
      if (retryTimer) return;
      retryTimer = setTimeout(() => {
        if (
          !cancelled
          && worktreeBranchPreferenceReadyKeyRef.current !== syncKey
        ) {
          setWorktreeBranchPreferencePullRetryNonce((value) => value + 1);
        }
      }, 1_500);
    };
    void withTransientRemoteRetry(async () => {
      await openLink(selectedDeviceId);
      return maker.getNewMakerWorktreeBranchPref(baseRepo);
    }, { maxAttempts: 2 })
      .then((snapshot) => {
        const latestTarget = worktreeBranchTargetRef.current;
        if (!shouldAcceptWorktreeBranchListResult({
          requestSeq: seq,
          latestSeq: worktreeBranchPreferencePullSeqRef.current,
          requestTarget: target,
          latestTarget,
        })) return;
        if (snapshot === null) {
          const newerPush = remoteSessionStore.getNewMakerWorktreeBranchPreference(
            selectedDeviceId,
            baseRepo,
          );
          if (newerPush !== null) return;
          const transaction = worktreeBranchPreferenceTransactionRef.current;
          if (transaction?.key === key && transaction.status === 'unknown') {
            markUnavailable();
            scheduleRetry();
            return;
          }
          remoteSessionStore.clearNewMakerWorktreeBranchPreference(selectedDeviceId, baseRepo);
          setWorktreeBranchCompatibilitySelection(null);
          markReady();
          return;
        }
        if (!isValidWorktreeBranchPreferenceSnapshot(snapshot, baseRepo)) {
          const newerPush = remoteSessionStore.getNewMakerWorktreeBranchPreference(
            selectedDeviceId,
            baseRepo,
          );
          if (newerPush !== null) return;
          markUnavailable();
          scheduleRetry();
          return;
        }
        setWorktreeBranchCompatibilitySelection(null);
        remoteSessionStore.setNewMakerWorktreeBranchPreference(selectedDeviceId, snapshot);
      })
      .catch((err: unknown) => {
        const latestTarget = worktreeBranchTargetRef.current;
        if (!shouldAcceptWorktreeBranchListResult({
          requestSeq: seq,
          latestSeq: worktreeBranchPreferencePullSeqRef.current,
          requestTarget: target,
          latestTarget,
        })) return;
        if (isWorktreeChannelNotAllowedError(err)) {
          const transaction = worktreeBranchPreferenceTransactionRef.current;
          if (transaction?.key === key && transaction.status === 'unknown') {
            transaction.status = 'committed';
            setWorktreeBranchCompatibilitySelection({
              key,
              sourceBranch: transaction.sourceBranch,
            });
            return;
          }
          markReady();
          return;
        }
        markUnavailable();
        scheduleRetry();
      });
    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [
    worktreeConnectionEpoch,
    deviceLinkStatus,
    worktreePresenceEpoch,
    worktreeBranchPreferencePullRetryNonce,
    selectedDeviceId,
    draft.workspaceKind,
    draft.workingDir,
    maker,
    openLink,
    worktreeEligibility,
    branchSelectsWorktreeSource,
    worktreeBranchSheetOpen,
    worktreeBranchPreferenceKey,
    worktreeBranchPreferenceSyncKey,
  ]);

  useEffect(() => {
    const read = worktreeBranchPreferenceAuthorityReadRef.current;
    if (
      !read
      || !worktreeBranchPreferenceKey
      || !worktreeBranchPreferenceSyncKey
      || read.syncKey !== worktreeBranchPreferenceSyncKey
      || remoteWorktreeBranchPreference === null
      || remoteWorktreeBranchPreference === read.ignoredSnapshot
      || !isValidWorktreeBranchPreferenceSnapshot(
        remoteWorktreeBranchPreference,
        worktreeBranchBaseRepo,
      )
    ) return;
    const transaction = worktreeBranchPreferenceTransactionRef.current;
    if (transaction?.key === worktreeBranchPreferenceKey) {
      if (
        remoteWorktreeBranchPreference.revision <= transaction.revisionAtStart
        || remoteWorktreeBranchPreference.sourceBranch !== transaction.sourceBranch
      ) return;
      transaction.status = 'committed';
      settleRenderedWorktreeBranchTransaction(
        worktreeBranchPreferenceKey,
        remoteWorktreeBranchPreference.sourceBranch,
        worktreeBranchPreferenceSyncKey,
      );
      return;
    }
    setWorktreeBranchCompatibilitySelection(null);
    setWorktreeBranchPreferenceErrorKey(null);
    worktreeBranchPreferenceReadyKeyRef.current = worktreeBranchPreferenceSyncKey;
    setWorktreeBranchPreferenceReadyKey(worktreeBranchPreferenceSyncKey);
  }, [
    remoteWorktreeBranchPreference,
    settleRenderedWorktreeBranchTransaction,
    worktreeBranchBaseRepo,
    worktreeBranchPreferenceKey,
    worktreeBranchPreferenceSyncKey,
  ]);

  const loadWorktreeBranches = useNewSessionWorktreeBranchList({
    selectedDeviceId,
    workingDir: draft.workingDir,
    worktreeEligibility,
    maker,
    openLink,
    worktreeBranchList,
    setWorktreeBranchList,
    worktreeBranchListSeqRef,
    worktreeBranchTargetRef,
  });
  loadWorktreeBranchesRef.current = loadWorktreeBranches;

  const openWorktreeBranchPicker = useCallback(() => {
    if (creatingRef.current || worktreeBranchDisabled) return;
    pendingCheckoutBranchRef.current = null;
    setPendingCheckoutHandoff(false);
    setDevicePickerOpen(false);
    setWorkspacePickerOpen(false);
    setAgentPickerOpen(false);
    setModelSheetOpen(false);
    setPermissionSheetOpen(false);
    setContextSheetOpen(false);
    setBrowseOpen(false);
    setWorktreeBranchSheetSnap('half');
    setWorktreeBranchSheetOpen(true);
    loadWorktreeBranches(false);
    void worktreeBranchSync.refresh();
    if (!worktreeChecked && worktreeHostSupportsCheckout) {
      void worktreeCheckout.refresh();
    }
  }, [
    loadWorktreeBranches,
    worktreeBranchDisabled,
    worktreeBranchSync,
    worktreeChecked,
    worktreeCheckout,
    worktreeHostSupportsCheckout,
  ]);

  const selectWorktreeSourceBranch = useCallback((sourceBranch: string) => {
    if (
      creatingRef.current
      || !selectedDeviceId
      || worktreeEligibility.status !== 'eligible'
    ) return;
    const target = { ...worktreeBranchTargetRef.current };
    const baseRepo = worktreeEligibility.baseRepo;
    const normalizedSourceBranch = sourceBranch.trim();
    if (!normalizedSourceBranch) return;
    const key = `${selectedDeviceId}\u0000${baseRepo}`;
    if (
      worktreeBranchPreferenceSaving
      || worktreeBranchPreferenceWriteTargetRef.current === key
    ) return;
    const writeSeq = worktreeBranchPreferenceWriteSeqRef.current + 1;
    worktreeBranchPreferenceWriteSeqRef.current = writeSeq;
    const revisionAtStart = remoteSessionStore.getNewMakerWorktreeBranchPreference(
      selectedDeviceId,
      baseRepo,
    )?.revision ?? -1;
    const transaction: WorktreeBranchPreferenceWriteTransaction = {
      seq: writeSeq,
      key,
      sourceBranch: normalizedSourceBranch,
      revisionAtStart,
      status: 'writing',
    };
    worktreeBranchPreferenceTransactionRef.current = transaction;
    worktreeBranchPreferenceWriteTargetRef.current = key;
    setWorktreeBranchPreferenceSavingKey(key);
    setWorktreeBranchPreferenceErrorKey(null);
    setWorktreeBranchCompatibilitySelection({ key, sourceBranch: normalizedSourceBranch });
    setWorktreeBranchSheetOpen(false);
    void withTransientRemoteRetry(async () => {
      await openLink(selectedDeviceId);
      return maker.applyNewMakerWorktreeBranchPref(baseRepo, normalizedSourceBranch);
    }, { maxAttempts: 2 })
      .then((snapshot) => {
        if (writeSeq !== worktreeBranchPreferenceWriteSeqRef.current) return;
        const latestTarget = worktreeBranchTargetRef.current;
        if (
          latestTarget.deviceId !== target.deviceId
          || latestTarget.workingDir.trim() !== target.workingDir.trim()
        ) return;
        if (
          !isValidWorktreeBranchPreferenceSnapshot(snapshot, baseRepo)
          || snapshot.sourceBranch !== normalizedSourceBranch
          || snapshot.revision <= revisionAtStart
        ) {
          throw new Error('Invalid worktree branch preference response');
        }
        transaction.status = 'committed';
        remoteSessionStore.setNewMakerWorktreeBranchPreference(selectedDeviceId, snapshot);
        const accepted = remoteSessionStore.getNewMakerWorktreeBranchPreference(
          selectedDeviceId,
          baseRepo,
        );
        if (!accepted || accepted.revision <= revisionAtStart) {
          throw new Error('Worktree branch preference was not accepted');
        }
        transaction.sourceBranch = accepted.sourceBranch;
        const rendered = worktreeBranchRenderedRef.current;
        if (rendered.key === key && rendered.sourceBranch === accepted.sourceBranch) {
          settleRenderedWorktreeBranchTransaction(
            key,
            accepted.sourceBranch,
            worktreeBranchPreferenceSyncKeyRef.current,
          );
        }
      })
      .catch((err: unknown) => {
        if (writeSeq !== worktreeBranchPreferenceWriteSeqRef.current) return;
        const latestTarget = worktreeBranchTargetRef.current;
        if (
          latestTarget.deviceId === target.deviceId
          && latestTarget.workingDir.trim() === target.workingDir.trim()
        ) {
          const current = remoteSessionStore.getNewMakerWorktreeBranchPreference(
            selectedDeviceId,
            baseRepo,
          );
          if (
            isValidWorktreeBranchPreferenceSnapshot(current, baseRepo)
            && current.revision > revisionAtStart
            && current.sourceBranch === normalizedSourceBranch
          ) {
            transaction.status = 'committed';
            transaction.sourceBranch = current.sourceBranch;
            const rendered = worktreeBranchRenderedRef.current;
            if (rendered.key === key && rendered.sourceBranch === current.sourceBranch) {
              settleRenderedWorktreeBranchTransaction(
                key,
                current.sourceBranch,
                worktreeBranchPreferenceSyncKeyRef.current,
              );
            }
            return;
          }
          if (isWorktreeChannelNotAllowedError(err)) {
            transaction.status = 'committed';
            setWorktreeBranchCompatibilitySelection({
              key,
              sourceBranch: normalizedSourceBranch,
            });
            return;
          }
          transaction.status = 'unknown';
          worktreeBranchPreferenceReadyKeyRef.current = null;
          setWorktreeBranchPreferenceReadyKey(null);
          setWorktreeBranchPreferenceErrorKey(key);
          setWorktreeBranchCompatibilitySelection({
            key,
            sourceBranch: normalizedSourceBranch,
          });
          if (worktreeBranchPreferenceWriteTargetRef.current === key) {
            worktreeBranchPreferenceWriteTargetRef.current = null;
          }
          setWorktreeBranchPreferenceSavingKey(null);
          setError(formatRemoteError(err));
          setWorktreeBranchPreferencePullRetryNonce((value) => value + 1);
        }
      });
  }, [
    maker,
    openLink,
    selectedDeviceId,
    settleRenderedWorktreeBranchTransaction,
    worktreeBranchPreferenceSaving,
    worktreeEligibility,
  ]);

  useEffect(() => {
    const tracker = createMobileVoiceDictionaryLearningTracker({
      submit: (request) => maker.recordVoiceDictionaryLearning(request),
    });
    voiceDictionaryLearningTrackerRef.current = tracker;
    return () => {
      tracker.dispose();
      if (voiceDictionaryLearningTrackerRef.current === tracker) {
        voiceDictionaryLearningTrackerRef.current = null;
      }
    };
  }, [maker]);

  const voiceSelectionInput = useMemo(() => ({
    voiceSelectionUserOwnedRef,
    voiceRecordingActiveRef,
    voiceStopInFlightRef,
    voiceStopGestureSelectionGuardRef,
    voicePendingSelectionEchoesRef,
    firstMessageRef,
    firstMessageSelectionRef,
    setFirstMessageSelection,
    setFirstMessageDraft,
  }), [setFirstMessageDraft, setFirstMessageSelection]);

  const startVoiceRecording = useCallback(async (): Promise<boolean> => {
    const requestedAt = Date.now();
    if (
      voicePermissionRequestInFlightRef.current
      || voiceStartupInFlightRef.current
      || voiceStopInFlightRef.current
      || voiceRecordingActiveRef.current
      || voiceState === 'listening'
      || voiceIsProcessing
    ) return false;
    const retryRunSeq = ++voiceRetryRunSeqRef.current;
    failedVoiceRetry.clear();
    setVoiceError(null);
    clearVoiceSpeakerFiltered();
    let permissionRequestSeq: number | null = null;
    let permissionRequestAbortController: AbortController | null = null;
    let startupSeq: number | null = null;
    let claimedPrewarm: PrewarmedMobileVoiceAsr | null = null;
    let createdController: MobileVoiceControllerSession | null = null;
    try {
      if (!selectedDeviceId) {
        setVoiceState('error');
        setVoiceError(t('session.new.voiceSelectDeviceFirst'));
        return false;
      }
      if (!isMobileRealtimeAudioAvailable()) {
        setVoiceState('error');
        setVoiceError(mobileVoiceRealtimeAudioUnavailableError());
        return false;
      }
      permissionRequestSeq = voicePermissionRequestSeqRef.current + 1;
      voicePermissionRequestSeqRef.current = permissionRequestSeq;
      const currentPermissionAbortController = new AbortController();
      permissionRequestAbortController = currentPermissionAbortController;
      voicePermissionRequestAbortRef.current = currentPermissionAbortController;
      voicePermissionRequestInFlightRef.current = true;
      let permissionResult: Awaited<ReturnType<typeof resolveMobileVoiceRecordingPermission>>;
      try {
        permissionResult = await resolveMobileVoiceRecordingPermission({
          getPermission: getRecordingPermissionsAsync,
          requestPermission: requestRecordingPermissionsAsync,
          isRequestCurrent: () => voicePermissionRequestSeqRef.current === permissionRequestSeq,
          isAppActive: () => AppState.currentState === 'active',
          subscribeToAppState: (listener) => {
            const subscription = AppState.addEventListener('change', listener);
            return () => subscription.remove();
          },
          signal: currentPermissionAbortController.signal,
          waitForAppActive: () => waitForMobileVoiceAppActive({
            isAppActive: () => AppState.currentState === 'active',
            subscribe: (listener) => {
              const subscription = AppState.addEventListener('change', listener);
              return () => subscription.remove();
            },
            signal: currentPermissionAbortController.signal,
          }),
        });
      } finally {
        if (voicePermissionRequestSeqRef.current === permissionRequestSeq) {
          voicePermissionRequestInFlightRef.current = false;
        }
        if (voicePermissionRequestAbortRef.current === permissionRequestAbortController) {
          voicePermissionRequestAbortRef.current = null;
        }
      }
      if (permissionResult === 'cancelled') return false;
      if (permissionResult === 'denied') {
        voiceStopInFlightRef.current = false;
        voiceRecordingActiveRef.current = false;
        setVoiceState('error');
        setVoiceError(mobileVoiceMicPermissionError());
        return false;
      }
      if (
        voicePermissionRequestSeqRef.current !== permissionRequestSeq
        || AppState.currentState !== 'active'
      ) return false;
      startupSeq = voiceStartupSeqRef.current + 1;
      voiceStartupSeqRef.current = startupSeq;
      voiceStartupInFlightRef.current = true;
      void openLink(selectedDeviceId).catch(() => undefined);
      const currentDraft = firstMessageRef.current;
      const voiceRun = voiceDictationMarks.beginVoiceRun(NEW_SESSION_VOICE_DICTATION_SCOPE, currentDraft);
      const initialSelection = { ...firstMessageSelectionRef.current };
      void refreshMobileVoiceDictionary(selectedDeviceId, () => maker.getVoiceDictionary());
      void hydrateMobileSpokenLocale();
      await hydrateMobileVoiceInteractionSounds().catch(() => undefined);
      if (voiceStartupSeqRef.current !== startupSeq) return false;
      const prewarmedVoice = await (takePrewarmedMobileVoiceAsr(selectedDeviceId) ?? Promise.resolve(null));
      let localVoiceInputHistory: readonly string[] | undefined;
      void getMobileVoiceInputHistoryForHost(selectedDeviceId, prewarmedVoice?.credential.settings?.voiceInputHistory)
        .then((history) => { localVoiceInputHistory = history; }, () => undefined);
      void hydrateMobileVoiceDictionary(selectedDeviceId).catch(() => undefined);
      claimedPrewarm = prewarmedVoice;
      const rawCredential = prewarmedVoice?.credential
        ?? createMobileCindyVoiceCredential(selectedDeviceId);
      const credential = applyMobileVoiceInteractionSoundToCredential(rawCredential, selectedDeviceId);
      const voiceContext = prewarmedVoice
        ? prewarmedVoice.voiceContext
        : new MobileCindyVoiceRunContext(
          () => auth.getAccessToken(),
          () => auth.refreshAccessToken(),
          auth.apiFetch,
          credential.settings?.language,
          CINDY_MANAGED_REFINER_PROVIDER,
        );
      const deviceLanguageTag = getLocales()[0]?.languageTag;
      const onDeviceSpeechLocale = resolveMobileOnDeviceSpeechLocale({
        appLanguage: i18n.language,
        deviceLanguageTag,
        recentHistory: prewarmedVoice?.credential.settings?.voiceInputHistory,
      });
      warmOnDeviceSpeechAssets(onDeviceSpeechLocale);
      const audioGate = createMobileSpeakerGate(() => {
        if (voiceStartupSeqRef.current === startupSeq) showVoiceSpeakerFiltered();
      });
      if (voiceStartupSeqRef.current !== startupSeq) {
        void prewarmedVoice?.asr.stop().catch(() => undefined);
        return false;
      }
      const selectionBefore = takeRefinementContextTail(currentDraft.slice(0, initialSelection.start));
      const selectionAfter = currentDraft.slice(initialSelection.end, initialSelection.end + 1200);
      voiceStopGestureSelectionGuardRef.current = false;
      voiceSelectionUserOwnedRef.current = false;
      voicePendingSelectionEchoesRef.current = [];
      const controller = createMobileVoiceControllerSession({
        credential,
        audioGate,
        requestedAt,
        ...(prewarmedVoice ? { asr: prewarmedVoice.asr } : {}),
        onDeviceAsr: createMobileOnDeviceAsrProvider({
          locale: onDeviceSpeechLocale,
          sampleRate: credential.asr.pcmSampleRate ?? 16_000,
        }),
        onCloudTranscriptObserved: (text) => {
          recordObservedSpokenText(text, { appLanguage: i18n.language, deviceLanguageTag });
        },
        connectionProvider: (providerId, signal) => voiceContext.createAsrConnection(providerId, signal),
        refinerTargetProvider: (providerId: string, options?: { refreshAccessToken?: boolean }) =>
          voiceContext.createRefinerTarget(providerId, options),
        refineRequestBudget: () => voiceContext.refineRequestBudget(),
        maxSessionMs: () => voiceContext.maxSessionMs(),
        warmRefiner: (input: { system: string; user: unknown; promptCacheKey: string;
        }) =>
          voiceContext.warmRefiner(input),
        initialDraft: currentDraft,
        initialSelection,
        refinementContext: {
          selectionBefore: selectionBefore || undefined,
          selectedText: currentDraft.slice(initialSelection.start, initialSelection.end).slice(0, 1200) || undefined,
          selectionAfter: selectionAfter || undefined,
        },
        localVoiceInputHistory: () => localVoiceInputHistory,
        readCurrentDraft: () => firstMessageRef.current,
        onDraftChanged: (text, selection, replacement) => {
          publishNewSessionVoiceDraft(voiceSelectionInput, text, selection, replacement);
          voiceDictationMarks.noteVoiceDraft(voiceRun, text);
        },
        onStateChanged: (next) => {
          if (voiceStartupSeqRef.current !== startupSeq) return;
          if (next === 'listening') playHaptic('commit');
          setVoiceState(next);
        },
        onError: (message) => {
          if (voiceStartupSeqRef.current !== startupSeq) return;
          setVoiceState('error');
          setVoiceError(message);
        },
        onRetainedFailedAudio: (audio) => {
          if (voiceRetryRunSeqRef.current === retryRunSeq) {
            failedVoiceRetry.retain(audio);
          }
        },
        onReadyForEndCue: credential.settings?.playInteractionSound ? playMobileVoiceInputEndCue : undefined,
        recordHistory: (text) => recordMobileVoiceInputHistoryForHost(selectedDeviceId, text),
        updateHistoryEntry: (entryId, text) => updateMobileVoiceInputHistoryEntryForHost(selectedDeviceId, entryId, text),
        onRefinementApplied: (input) => {
          const uiLanguage = currentMobileVoiceUiLanguage();
          voiceDictionaryLearningTrackerRef.current?.captureRefinedInsertion({
            ...input,
            uiLanguage,
            sourceLanguage: resolveMobileVoiceRefinementSourceLanguage(
              credential.settings?.language,
              uiLanguage,
            ),
          });
        },
      });
      createdController = controller;
      voiceControllerSessionRef.current = controller;
      voiceRecordingActiveRef.current = true;
      await controller.start();
      if (voiceStartupSeqRef.current !== startupSeq) {
        if (voiceControllerSessionRef.current === controller) {
          voiceControllerSessionRef.current = null;
          voiceRecordingActiveRef.current = false;
          voiceStopInFlightRef.current = false;
        }
        await controller.cancel().catch(() => undefined);
        return false;
      }
      voiceStartupInFlightRef.current = false;
      return true;
    } catch (err) {
      void claimedPrewarm?.asr.stop().catch(() => undefined);
      if (
        startupSeq === null
        && permissionRequestSeq !== null
        && voicePermissionRequestSeqRef.current !== permissionRequestSeq
      ) return false;
      if (startupSeq !== null && voiceStartupSeqRef.current !== startupSeq) {
        if (createdController) {
          if (voiceControllerSessionRef.current === createdController) {
            voiceControllerSessionRef.current = null;
            voiceRecordingActiveRef.current = false;
          }
          await createdController.cancel().catch(() => undefined);
        }
        return false;
      }
      const controller = voiceControllerSessionRef.current;
      voiceControllerSessionRef.current = null;
      await controller?.cancel().catch(() => undefined);
      voiceStartupInFlightRef.current = false;
      voiceStopInFlightRef.current = false;
      voiceRecordingActiveRef.current = false;
      setVoiceState('error');
      setVoiceError(formatRemoteError(err));
      return false;
    }
  }, [clearVoiceSpeakerFiltered, failedVoiceRetry, openLink, selectedDeviceId, setFirstMessageDraft, showVoiceSpeakerFiltered, voiceDictationMarks, voiceIsProcessing, voiceState]);

  const finishVoiceRecording = useCallback(async (): Promise<string | null> => {
    return finishNewSessionVoiceRecording({ voiceStopInFlightRef, voiceControllerSessionRef, voiceRecordingActiveRef, voiceState, voiceStartupSeqRef, voiceStartupInFlightRef, firstMessageSelectionRef, firstMessageInputRef, setVoiceState, setVoiceError, requestAnimationFrame, formatRemoteError });
  }, [voiceState]);

  const retryFailedVoiceRecording = useCallback(async () => {
    if (
      voicePermissionRequestInFlightRef.current
      || voiceStartupInFlightRef.current
      || voiceStopInFlightRef.current
      || voiceRecordingActiveRef.current
      || voiceState === 'listening'
      || voiceIsProcessing
    ) return;
    if (!selectedDeviceId) return;
    const retained = failedVoiceRetry.peek();
    if (!retained) return;
    const retryRunSeq = ++voiceRetryRunSeqRef.current;
    const retryAbort = new AbortController();
    voiceRetryAbortRef.current = retryAbort;
    voiceStopInFlightRef.current = true;
    setVoiceError(null);
    clearVoiceSpeakerFiltered();
    setVoiceState('submitting');
    try {
      const credential = createMobileCindyVoiceCredential(selectedDeviceId);
      const voiceContext = new MobileCindyVoiceRunContext(
        () => auth.getAccessToken(),
        () => auth.refreshAccessToken(),
        auth.apiFetch,
        credential.settings?.language,
        CINDY_MANAGED_REFINER_PROVIDER,
      );
      const [localVoiceInputHistory] = await Promise.all([
        getMobileVoiceInputHistoryForHost(selectedDeviceId, credential.settings?.voiceInputHistory).catch(() => undefined),
        hydrateMobileVoiceDictionary(selectedDeviceId).catch(() => undefined),
      ]);
      if (voiceRetryRunSeqRef.current !== retryRunSeq) return;
      const currentDraft = firstMessageRef.current;
      const voiceRun = voiceDictationMarks.beginVoiceRun(NEW_SESSION_VOICE_DICTATION_SCOPE, currentDraft);
      const initialSelection = { ...firstMessageSelectionRef.current };
      const selectionBefore = takeRefinementContextTail(currentDraft.slice(0, initialSelection.start));
      const selectionAfter = currentDraft.slice(initialSelection.end, initialSelection.end + 1200);
      voiceStopGestureSelectionGuardRef.current = false;
      voiceSelectionUserOwnedRef.current = false;
      voicePendingSelectionEchoesRef.current = [];
      await replayMobileVoiceAudio({
        audio: retained,
        signal: retryAbort.signal,
        credential,
        requestedAt: Date.now(),
        connectionProvider: (providerId, signal) => voiceContext.createAsrConnection(providerId, signal),
        refinerTargetProvider: (providerId: string, options?: { refreshAccessToken?: boolean }) =>
          voiceContext.createRefinerTarget(providerId, options),
        refineRequestBudget: () => voiceContext.refineRequestBudget(),
        warmRefiner: (warmInput: { system: string; user: unknown; promptCacheKey: string }) =>
          voiceContext.warmRefiner(warmInput),
        initialDraft: currentDraft,
        initialSelection,
        refinementContext: {
          selectionBefore: selectionBefore || undefined,
          selectedText: currentDraft.slice(initialSelection.start, initialSelection.end).slice(0, 1200) || undefined,
          selectionAfter: selectionAfter || undefined,
        },
        localVoiceInputHistory,
        readCurrentDraft: () => firstMessageRef.current,
        onDraftChanged: (text, selection, replacement) => {
          if (voiceRetryRunSeqRef.current !== retryRunSeq) return;
          publishNewSessionVoiceDraft(voiceSelectionInput, text, selection, replacement);
          voiceDictationMarks.noteVoiceDraft(voiceRun, text);
        },
        onStateChanged: (next) => {
          if (voiceRetryRunSeqRef.current !== retryRunSeq) return;
          setVoiceState(next);
        },
        onError: (message) => {
          if (voiceRetryRunSeqRef.current !== retryRunSeq) return;
          setVoiceState('error');
          setVoiceError(message);
        },
        recordHistory: (text) => recordMobileVoiceInputHistoryForHost(selectedDeviceId, text),
        updateHistoryEntry: (entryId, text) => updateMobileVoiceInputHistoryEntryForHost(selectedDeviceId, entryId, text),
        onRefinementApplied: (refinementInput) => {
          const uiLanguage = currentMobileVoiceUiLanguage();
          voiceDictionaryLearningTrackerRef.current?.captureRefinedInsertion({
            ...refinementInput,
            uiLanguage,
            sourceLanguage: resolveMobileVoiceRefinementSourceLanguage(
              credential.settings?.language,
              uiLanguage,
            ),
          });
        },
      });
      if (voiceRetryRunSeqRef.current !== retryRunSeq) return;
      failedVoiceRetry.clear();
      setVoiceState('done');
      setVoiceError(null);
      requestAnimationFrame(() => {
        firstMessageInputRef.current?.setNativeProps({
          selection: firstMessageSelectionRef.current,
        });
      });
    } catch (err) {
      if (voiceRetryRunSeqRef.current === retryRunSeq) {
        setVoiceState('error');
        setVoiceError(formatRemoteError(err));
      }
    } finally {
      if (voiceRetryAbortRef.current === retryAbort) voiceRetryAbortRef.current = null;
      voiceStopInFlightRef.current = false;
    }
  }, [auth, clearVoiceSpeakerFiltered, failedVoiceRetry, selectedDeviceId, setVoiceState, voiceDictationMarks, voiceIsProcessing, voiceState]);

  const openVoiceSettings = useCallback(() => {
    void Linking.openSettings().catch((err) => {
      setVoiceError(formatRemoteError(err));
    });
  }, []);

  const onKeyboardVoice = useComposerKeyboardVoice({
    active: () => voiceRecordingActiveRef.current,
    start: startVoiceRecording,
    stop: () => { void finishVoiceRecording(); },
    cancel: cancelVoiceForDeviceSwitch,
  });

  const toggleVoiceRecording = useCallback(() => {
    if (voiceRecordingActiveRef.current || voiceState === 'listening') {
      void finishVoiceRecording();
      return;
    }
    if (voiceState === 'idle' || voiceState === 'done' || voiceState === 'error') {
      void startVoiceRecording();
    }
  }, [finishVoiceRecording, startVoiceRecording, voiceState]);

  const handleVoiceButtonPressIn = useCallback(() => {
    voiceStartedOnPressInRef.current = false;
    if (creating || voiceIsProcessing) return;
    if (voiceRecordingActiveRef.current || voiceState === 'listening') return;
    if (!selectedDeviceId || !isMobileRealtimeAudioAvailable()) return;
    warmMobileSpeakerFilter();
    prewarmMobileVoiceStart(selectedDeviceId, {
      getAccessToken: () => auth.getAccessToken(),
      refreshAccessToken: () => auth.refreshAccessToken(),
      apiFetch: auth.apiFetch,
    });
    if (voiceOverlayAvailableRef.current) return;
    if (voiceStartupInFlightRef.current || voiceStopInFlightRef.current) return;
    voiceStartedOnPressInRef.current = true;
    const pendingSeq = ++voiceStartPendingSeqRef.current;
    setVoiceStartPending(true);
    return startVoiceRecording()
      .catch(() => false)
      .finally(() => {
        if (voiceRecordingActiveRef.current) return;
        if (voiceStartPendingSeqRef.current === pendingSeq) setVoiceStartPending(false);
      });
  }, [creating, selectedDeviceId, startVoiceRecording, voiceIsProcessing, voiceState]);

  const handheldStopAfterStartRef = useRef(false);
  useHandheldVoiceKey({
    start: () => {
      handheldStopAfterStartRef.current = false;
      if (voiceOverlayAvailableRef.current) {
        if (!voiceRecordingActiveRef.current && voiceState !== 'listening' && !voiceIsProcessing && !creating) {
          void startVoiceRecording();
        }
        return;
      }
      handleVoiceButtonPressIn();
      voiceStartedOnPressInRef.current = false;
    },
    end: () => {
      if (voiceRecordingActiveRef.current || voiceState === 'listening') {
        void finishVoiceRecording();
        return;
      }
      if (voicePermissionRequestInFlightRef.current || voiceStartupInFlightRef.current) {
        handheldStopAfterStartRef.current = true;
      }
    },
  });
  useEffect(() => {
    if (voiceState !== 'listening' || !handheldStopAfterStartRef.current) return;
    handheldStopAfterStartRef.current = false;
    void finishVoiceRecording();
  }, [finishVoiceRecording, voiceState]);

  const [shortcutAutoVoiceTick, setShortcutAutoVoiceTick] = useState(0);
  useEffect(
    () => subscribeShortcutAutoVoice(() => setShortcutAutoVoiceTick((n) => n + 1)),
    [],
  );
  useEffect(() => {
    const pending = peekShortcutAutoVoice();
    if (!pending) return;
    if (!isShareTargetFocused || !pluginAppActive) return;
    if (!selectedDeviceId || creating) return;
    if (voiceState !== 'idle' && voiceState !== 'done' && voiceState !== 'error') return;
    if (pending.deviceId && pending.deviceId !== selectedDeviceId) return;
    if (
      voicePermissionRequestInFlightRef.current
      || voiceStartupInFlightRef.current
      || voiceStopInFlightRef.current
      || voiceRecordingActiveRef.current
    ) return;
    if (!claimShortcutAutoVoice(pending, shortcutVoiceId)) return;
    if (voiceOverlayAvailableRef.current && openVoiceOverlayRef.current?.()) {
      consumeShortcutAutoVoice(Date.now(), pending);
      const latest = peekShortcutAutoVoice();
      if (latest && latest !== pending) setShortcutAutoVoiceTick((tick) => tick + 1);
      return;
    }
    const startup = handleVoiceButtonPressIn();
    voiceStartedOnPressInRef.current = false;
    void Promise.resolve(startup).then((started) => {
      if (started) consumeShortcutAutoVoice(Date.now(), pending);
      const latest = peekShortcutAutoVoice();
      if (latest && latest !== pending) setShortcutAutoVoiceTick((tick) => tick + 1);
    });
  }, [
    creating,
    handleVoiceButtonPressIn,
    isShareTargetFocused,
    pluginAppActive,
    selectedDeviceId,
    shortcutVoiceId,
    shortcutAutoVoiceTick,
    voiceState,
  ]);

  useEffect(() => {
    return () => {
      const controller = voiceControllerSessionRef.current;
      voiceControllerSessionRef.current = null;
      voicePermissionRequestSeqRef.current += 1;
      voicePermissionRequestAbortRef.current?.abort();
      voicePermissionRequestAbortRef.current = null;
      voicePermissionRequestInFlightRef.current = false;
      voiceStartupSeqRef.current += 1;
      voiceRetryRunSeqRef.current += 1;
      voiceRetryAbortRef.current?.abort();
      voiceRetryAbortRef.current = null;
      voiceStartupInFlightRef.current = false;
      voiceStopInFlightRef.current = false;
      voiceRecordingActiveRef.current = false;
      if (controller) void controller.cancel().catch(() => undefined);
      discardPendingPrewarm();
    };
  }, []);

  const renderAttachmentToggleButton = () => (
    <Pressable
      accessibilityLabel={t('session.common.openContextPanel')}
      accessibilityRole="button"
      disabled={creating}
      hitSlop={10}
      onPress={() => {
        setModelSheetOpen(false);
        setAgentPickerOpen(false);
        setPermissionSheetOpen(false);
        setWorktreeBranchSheetOpen(false);
        setContextSheetView('main');
        setContextSheetOpen(true);
      }}
      style={({ pressed }) => [
        styles.composerIconButton,
        contextSheetOpen && styles.composerIconButtonActive,
        pressed && styles.pressed,
      ]}
      testID="newSession.attachmentToggleButton"
    >
      <Plus
        color={contextSheetOpen ? colors.textPrimary : colors.textSecondary}
        size={iconSize.sm}
        strokeWidth={iconStroke.regular}
      />
    </Pressable>
  );
  const renderPermissionIconButton = () => {
    const presentation = permissionPresentation(displayPermissionMode, displayPermissionLabel);
    const accent = presentation.accent !== 'neutral'
      ? permissionAccentColor(presentation.accent, colors)
      : null;
    return (
      <Pressable
        accessibilityLabel={t('models.picker.permissionModeAccessibility', { mode: presentation.label })}
        accessibilityRole="button"
        accessibilityState={{ expanded: permissionSheetOpen || undefined }}
        hitSlop={10}
        onPress={openPermissionPicker}
        style={({ pressed }) => [styles.composerIconButton, pressed && styles.pressed]}
        testID="newSession.permissionIndicator"
      >
        <presentation.Icon
          color={accent ?? colors.textSecondary}
          size={iconSize.sm}
          strokeWidth={iconStroke.regular}
        />
      </Pressable>
    );
  };

  const renderComposerToolbarLeft = () => (
    <ComposerToolbarLeftGroup testID="newSession.composerToolbarLeft">
      {renderAttachmentToggleButton()}
      {renderPermissionIconButton()}
      {planModeOn ? (
        <PlanModeChip
          disabled={creating}
          onExit={() => togglePlanMode(false)}
          testID="newSession.planModeChip"
        />
      ) : null}
      {collabDraft ? (
        <PlanModeChip
          disabled={creating}
          exitAccessibilityLabel={t('session.collab.draftRemove')}
          icon={<UsersRound color={colors.textPrimary} size={iconSize.sm} strokeWidth={iconStroke.regular} />}
          label={t('session.collab.draftChip')}
          onExit={removeCollabDraft}
          onPress={() => {
            openCollabDraftForm();
            setContextSheetOpen(true);
          }}
          testID="newSession.collabChip"
        />
      ) : null}
      {(() => {
        const splitBaseLabel = effectiveModelGroupName
          ? effectiveModelGroupName
          : activePluginEngine
            ? (activePluginEngine.modelId === PLUGIN_ENGINE_DEFAULT_MODEL
                ? t('models.pluginEngines.defaultModel')
                : composerModelLabel(activePluginEngine.modelId, pluginEngineModelName(activePluginEngine.engine, activePluginEngine.modelId)))
            : remoteAgentPick
              ? composerModelLabel(remoteAgentPick.model, remoteAgentModelName)
              : creationPending
                ? t('session.new.modelLoading')
                : draft.model.trim()
                  ? composerModelLabel(draft.model, catalogModelName)
                  : t('session.new.noModelSelected');
        const pillLeading = activePluginEngine ? (
          <PluginEngineMark
            iconDataUrl={activePluginEngine.engine.iconDataUrl}
            remote={!!activePluginEngine.engine.deviceId && !activeDraftSourceRouteId}
            routed={Boolean(activeDraftSourceRouteId)}
            size={iconSize.sm}
          />
        ) : effectiveModelGroupId ? (
          <Sparkles color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
        ) : remoteAgentPick ? (
          remoteAgentPillProvider ? (
            <MobileModelIconMark
              color={colors.textSecondary}
              icon={getModel(remoteAgentPillProvider, remoteAgentPick.model, remoteAgentPick.agentKind)?.icon}
              name={remoteAgentPillProvider.name}
              providerId={remoteAgentPillProvider.id}
              routing={remoteAgentPillProvider.routing}
              logoKind={remoteAgentPillProvider.logoKind}
              customIcon={remoteAgentPillProvider.customIcon}
              remote={!activeDraftSourceRouteId}
              routed={Boolean(activeDraftSourceRouteId)}
            />
          ) : null
        ) : hasResolvedDraftModel && activeSourceProvider ? (
          <MobileModelIconMark
            color={colors.textSecondary}
            icon={catalogModel?.icon}
            name={activeSourceProvider.name}
            providerId={activeSourceProvider.id}
            routing={activeSourceProvider.routing}
            logoKind={activeSourceProvider.logoKind}
            customIcon={activeSourceProvider.customIcon}
            routed={Boolean(activeDraftSourceRouteId)}
          />
        ) : null;
        return (
          <ComposerModelEffortPill
            accessibilityLabel={t('session.new.modelAccessibility', { model: pillAccessibilityModel })}
            disabled={creating}
            effortTestID="newSession.effortIndicator"
            errorTone={Boolean(draftModelWarning)}
            fallbackFastOn={!activePluginEngine && !effectiveModelGroupId
              ? (remoteAgentPick ? remoteAgentPick.fastMode : hasResolvedDraftModel && triggerFastOn)
              : false}
            label={composerEffortShortcut ? splitBaseLabel : pillModelSummary}
            leading={pillLeading}
            onPress={toggleModelPicker}
            shortcut={composerEffortShortcut}
            testID="newSession.modelIndicator"
          />
        );
      })()}
    </ComposerToolbarLeftGroup>
  );

  const switchAgent = useCallback((nextKind: NewSessionAgentKind) => {
    setAgentPickerOpen(false);
    if (draft.agentKind === nextKind) return;
    userTouchedRuntimeRef.current = true;
    explicitProviderModelSelectionRef.current = null;
    const seqAtTrigger = ++runtimeActionSeqRef.current;
    void saveNewSessionPreferences({ agentKind: nextKind });
    const preferredPermission =
      newSessionPreferences?.lastPermissionMode
      ?? displayPermissionMode
      ?? newSessionPreferences?.permissionModeByAgent[nextKind]
      ?? defaultPermissionModeForNewSessionAgent(nextKind);
    const nextPermissionMode = resolvePermissionModeForNewSessionAgent(nextKind, preferredPermission);
    const hasRememberedPermission =
      newSessionPreferences?.lastPermissionMode !== undefined
      || newSessionPreferences?.permissionModeByAgent[nextKind] !== undefined
      || activePluginEngine !== null;
    void confirmFullAccessChange(displayPermissionMode, nextPermissionMode, {
      restoringRememberedChoice: hasRememberedPermission,
    }).then(async (confirmed) => {
      await waitHostDraftDefaults(selectedDeviceId, nextKind);
      if (selectedDeviceId !== selectedDeviceRef.current) return;
      if (seqAtTrigger !== runtimeActionSeqRef.current) return;
      const latePermission = newSessionPreferences ? undefined : newSessionPreferencesRef.current?.lastPermissionMode;
      const settledPermission = latePermission
        ? resolvePermissionModeForNewSessionAgent(nextKind, latePermission)
        : confirmed ? nextPermissionMode : null;
      if (settledPermission) prePlanPermissionModeRef.current = settledPermission;
      setDraft((current) => {
        const rowsNow = flattenProviderSections(
          buildMobileModelSections({
            providers: deviceProvidersRef.current.providers,
            agentKind: nextKind,
            visibilityOverrides: deviceProvidersRef.current.modelVisibilityOverrides,
          }).sections,
        );
        const next = pickAgentDefaultRuntime({
          agentKind: nextKind,
          hostRuntime: hostRuntimeFor(nextKind),
          modelRows: rowsNow,
          providers: deviceProvidersRef.current.providers,
          currentEffort: current.effort,
          catalogReady: catalogReadyRef.current,
          visibilityOverrides: deviceProvidersRef.current.modelVisibilityOverrides,
          flatModels: flatModelsForUnsupportedHost(selectedDeviceId, nextKind, deviceProvidersRef.current.unsupported),
          getRememberedEffort: rememberedDraftEffortFor,
        });
        const rememberedFast = next.providerId
          ? (draftMemory.getFast(next.agentKind, next.providerId, next.model) ?? false)
            : false;
        return withStartingPermission({
          ...current,
          agentKind: next.agentKind,
          model: next.model,
          effort: next.effort,
          providerId: next.providerId,
          fastMode: next.providerId
            && isFastRestorable(next.agentKind, next.providerId, next.model, rowsNow, targetAgentHasFast(selectedDeviceId, next.agentKind), rememberedFast)
            ? rememberedFast
            : false,
        }, settledPermission ?? current.permissionMode);
      });
    });
  }, [activePluginEngine, displayPermissionMode, draft.agentKind, deviceProviders.providers, deviceProviders.modelVisibilityOverrides, hostRuntimeFor, newSessionPreferences, selectedDeviceId, waitHostDraftDefaults]);

  useEffect(() => {
    if (!availableAgentKinds) return;
    if (availableAgentKinds.has(draft.agentKind)) return;
    const fallback = NEW_SESSION_AGENT_OPTIONS.find((option) => availableAgentKinds.has(option.kind));
    if (fallback && fallback.kind !== draft.agentKind) switchAgent(fallback.kind);
  }, [availableAgentKinds, draft.agentKind, switchAgent]);

  const explicitSelectionOpen = devicePickerOpen || workspacePickerOpen || browseOpen
    || createProjectOpen || createProjectPending.current;

  useNewSessionInitialWorkspace({
    selectedDeviceId,
    draft,
    newSessionPreferencesLoaded,
    userTouchedDeviceRef,
    preferredDefaultDevice,
    initialWorkingDir,
    initialWorkspaceKeyRef,
    recentWorkspaces: initialWorkspaceCandidates,
    registeredProjectsSettled: registeredProjects.settled,
    explicitSelectionOpen,
    newSessionPreferences,
    selectWorkingDir,
    setBrowseOpen,
    loadBrowsePath,
  });

  const selectSlashCommand = useCallback((command: MobileSlashCommand) => {
    const current = firstMessageRef.current;
    pendingGoalSkillRef.current = command.kind === 'agent-skill' ? command.name : null;
    const next = insertSlashCommand(current, detectComposerTrigger(current), command);
    if (next === current) return;
    patchDraft({
      firstMessage: next,
      selectedSkill: command.kind === 'agent-skill' ? {
        name: command.name, invocation: composerSlashInvocationName(command),
        context: buildComposerPaletteCacheKey(selectedDeviceId, draft.agentKind,
          draft.workspaceKind === 'project' ? draft.workingDir.trim() : ''),
      } : null,
    });
    const selection = { start: next.length, end: next.length };
    firstMessageSelectionRef.current = selection;
    setFirstMessageSelection(selection);
  }, [patchDraft, selectedDeviceId, draft.agentKind, draft.workspaceKind, draft.workingDir]);

  const selectAtResource = useCallback((item: MobileAtResourceItem) => {
    const current = firstMessageRef.current;
    const next = insertAtResource(current, detectComposerTrigger(current), item);
    if (next === current) return;
    setFirstMessageDraft(next);
    const selection = { start: next.length, end: next.length };
    firstMessageSelectionRef.current = selection;
    setFirstMessageSelection(selection);
  }, [setFirstMessageDraft]);

  const removeAttachment = useCallback((id: string) => {
    if (!creatingRef.current) editRecoveredDraft({ removeAttachmentId: id });
    const removed = attachments.find((item) => item.id === id);
    if (removed) discardMobileUploadedAttachment(removed, { getToken: () => auth.getAccessToken() });
    attachmentsRef.current = attachmentsRef.current.filter((item) => item.id !== id);
    setAttachments((current) => current.filter((item) => item.id !== id));
    setAttachmentPreviews((current) => {
      if (!current[id]) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
    setMediaAssetAttachments((current) => {
      const entries = Object.entries(current).filter(([, attachmentId]) => attachmentId !== id);
      return entries.length === Object.keys(current).length ? current : Object.fromEntries(entries);
    });
    composerAnnotationsRef.current?.forgetAttachment(id);
    releaseUploadedSources([id]);
    syncedComposerDraftRef.current?.syncRemovedAttachment(id);
  }, [attachments, auth, editRecoveredDraft]);

  const composerAnnotations = useComposerImageAnnotations({
    getAccessToken: () => auth.getAccessToken(),
    enqueueUploads,
    removeAttachment,
    getRemainingAttachmentSlots: () =>
      MOBILE_MAX_ATTACHMENTS - attachmentsRef.current.length - getPendingUploadCount(),
    getAttachment: (attachmentId) => attachmentsRef.current.find((item) => item.id === attachmentId),
  });
  composerAnnotationsRef.current = composerAnnotations;

  const uploadingMediaAssetIds = useMemo(() => {
    const ids = new Set<string>();
    for (const pending of pendingUploads) {
      if (pending.sourceId) ids.add(pending.sourceId);
    }
    return ids;
  }, [pendingUploads]);
  const addMediaAssetAttachments = useCallback((assets: readonly ContextSheetMediaAsset[]) => {
    if (mediaTapAcceptedRef.current) return;
    const fresh = assets.filter((asset) => !mediaAssetAttachments[asset.id] && !uploadingMediaAssetIds.has(asset.id));
    if (fresh.length === 0) return;
    if (attachments.length + getPendingUploadCount() + fresh.length > MOBILE_MAX_ATTACHMENTS) {
      setAttachmentError(t('session.common.maxAttachments', { max: MOBILE_MAX_ATTACHMENTS }));
      return;
    }
    mediaTapAcceptedRef.current = true;
    setAttachmentError(null);
    enqueueUploads(contextSheetMediaUploadCandidates(fresh), { token: auth.getAccessToken() });
    setContextSheetOpen(false);
  }, [auth, enqueueUploads, attachments.length, getPendingUploadCount, mediaAssetAttachments, uploadingMediaAssetIds, t]);
  const toggleMediaAssetAttachment = useCallback(
    (asset: ContextSheetMediaAsset) => addMediaAssetAttachments([asset]),
    [addMediaAssetAttachments],
  );
  const mediaSelection = useContextSheetMediaSelection({
    open: contextSheetOpen,
    getRemainingSlots: () => MOBILE_MAX_ATTACHMENTS - attachments.length - getPendingUploadCount(),
    onLimitReached: () => setAttachmentError(t('session.common.maxAttachments', { max: MOBILE_MAX_ATTACHMENTS })),
    onChanged: () => setAttachmentError(null),
  });
  const selectedMediaAssetIds = useMemo(() => {
    const attachmentIds = new Set(attachments.map((item) => item.id));
    return new Set(
      Object.entries(mediaAssetAttachments)
        .filter(([, attachmentId]) => attachmentIds.has(attachmentId))
        .map(([assetId]) => assetId),
    );
  }, [attachments, mediaAssetAttachments]);
  const resolveComposerMedia = useBotGroupRemoteMedia(selectedDeviceId ?? "");
  const pendingImagePreview = useComposerPendingImagePreview(
    { attachments, previews: attachmentPreviews, pendingUploads, getUploadedAttachmentId },
    { resolveRemoteMedia: resolveComposerMedia },
  );
  const newSessionDraftSyncPaused = Boolean(
    outboxRecoveryRef.current ||
      params.recoverySessionId ||
      params.editSessionId ||
      params.draft ||
      params.suggestion ||
      visualInitialDraft,
  );
  const incomingShareDeviceSettled = !!selectedDeviceId
    && (userTouchedDeviceRef.current || !preferredDefaultDevice || selectedDeviceId === preferredDefaultDevice.deviceId);
  const isSyncedDraftTarget =
    Boolean(selectedDeviceId) &&
    deviceAvailable !== false &&
    !isSharedTaskPeer(selectedDeviceId);
  const { syncedComposerDraft, incomingSharePending } = useNewSessionIncomingShareDraft({
    localDeviceId: auth.deviceId ?? undefined,
    selectedDeviceId,
    invoke,
    connected: isSyncedDraftTarget && deviceLinkStatus === 'online',
    connecting:
      isSyncedDraftTarget &&
      deviceLinkStatus === 'connecting' &&
      localNetworkStatus !== 'unavailable',
    paused: newSessionDraftSyncPaused,
    focused: isShareTargetFocused,
    preferencesLoaded: newSessionPreferencesLoaded,
    creating,
    creatingRef,
    incomingShareBatch,
    deviceSettled: incomingShareDeviceSettled,
    selectDevice,
    firstMessageRef,
    firstMessageSelectionRef,
    setFirstMessage: firstMessageStore.setText,
    setFirstMessageAndSelection: firstMessageStore.setTextAndSelection,
    attachmentsRef,
    attachmentCount: attachments.length,
    setAttachments,
    setAttachmentPreviews,
    setMediaAssetAttachments,
    editRecoveredDraft,
    voiceDictionaryLearningTrackerRef,
    setDraft,
    enqueueUploads,
    getPendingUploadCount,
    onAttachmentError: setAttachmentError,
  });
  syncedComposerDraftRef.current = syncedComposerDraft;
  runtimePendingRef.current = creationPending || incomingSharePending;
  useRemoteDraftImagePreviews({
    enabled: Boolean(selectedDeviceId && deviceLinkStatus === 'online' && deviceAvailable !== false),
    scopeKey: selectedDeviceId ?? '',
    attachments,
    attachmentPreviews,
    setAttachmentPreviews,
    resolvePreviewUrl: (url) =>
      resolveComposerMedia({ kind: 'image', url, previewable: false, thumbnail: true }).then(
        (resolved) => resolved.url,
      ),
  });
  const composerGalleryImages = useMemo<MobileMessageGalleryImage[]>(() => {
    const images: MobileMessageGalleryImage[] = [];
    for (const attachment of attachments) {
      const preview = attachment.category === 'image' ? attachmentPreviews[attachment.id] : undefined;
      if (!preview) continue;
      const src = composerAnnotations.trayImageSourceUri(attachment.id, preview);
      const payload = buildMediaPayload({
        kind: 'image',
        previewable: true,
        title: attachment.name,
        url: src,
      }, attachment.name);
      if (payload.kind === 'media') {
        images.push({ key: attachment.id, payload, title: attachment.name, url: src });
      }
    }
    return images;
  }, [attachments, attachmentPreviews, composerAnnotations.trayImageSourceUri]);
  const renderComposerAttachmentTray = () => (
    <ComposerAttachmentTray
      attachments={attachments}
      onPreviewPending={pendingImagePreview.open}
      onPreview={setComposerPreviewAttachmentId}
      onRemove={removeAttachment}
      onRemovePending={removePendingUpload}
      onRetryPending={retryPendingUpload}
      pastePlaceholderCount={pastePlaceholderCount}
      pendingUploads={pendingUploads}
      previews={attachmentPreviews}
      sending={creating}
      removeDisabled={creating}
      testIDPrefix="newSession"
    />
  );
  const renderComposerCollapsedAttachmentBadge = () =>
    attachments.length > 0 || pendingUploads.length > 0 || pastePlaceholderCount > 0 ? (
    <ComposerAttachmentCollapsedBadge
      attachments={attachments}
      onPress={() => firstMessageInputRef.current?.focus()}
      pastePlaceholderCount={pastePlaceholderCount}
      pendingUploads={pendingUploads}
      previews={attachmentPreviews}
      testID="newSession.attachmentCollapsedBadge"
    />
  ) : null;

  const renderComposerCompactLeading = () => (
    <View style={styles.composerCompactLeading}>
      <Pressable
        accessibilityLabel={t('session.common.openContextPanel')}
        accessibilityRole="button"
        disabled={creating}
        onPress={() => {
          setModelSheetOpen(false);
          setAgentPickerOpen(false);
          setPermissionSheetOpen(false);
          setWorktreeBranchSheetOpen(false);
          setContextSheetView('main');
          setContextSheetOpen(true);
        }}
        style={({ pressed }) => [
          styles.composerCompactAttachmentHit,
          pressed && styles.pressed,
        ]}
        testID="newSession.attachmentToggleButton"
      >
        <View
          pointerEvents="none"
          style={[
            styles.composerIconButton,
            contextSheetOpen && styles.composerIconButtonActive,
          ]}
        >
          <Plus
            color={contextSheetOpen ? colors.textPrimary : colors.textSecondary}
            size={iconSize.sm}
            strokeWidth={iconStroke.regular}
          />
        </View>
      </Pressable>
      {renderComposerCollapsedAttachmentBadge()}
    </View>
  );
  useEffect(() => {
    if (contextSheetOpen) mediaTapAcceptedRef.current = false;
  }, [contextSheetOpen]);
  useRecentPhotosPrefetch();

  const pluginPlanModeSupported = activePluginEngine?.engine.permissionModes.some((mode) => mode.id === 'plan') === true;
  const planModeCapability = activePluginEngine ? pluginPlanModeSupported : runtimeOptions.planModeSupported;
  const legacyPlanSupported = !activePluginEngine && runtimeOptions.permissionOptions.some((option) => option.id === 'plan');
  const planModeSupported = planModeCapability || legacyPlanSupported;
  const planModeOn = planModeCapability ? planModeDraftOn : draft.permissionMode === 'plan';
  const togglePlanMode = useCallback((next: boolean) => {
    if (planModeCapability) {
      setPlanModeDraftOn(next);
      return;
    }
    if (next) {
      prePlanPermissionModeRef.current = draft.permissionMode;
      patchDraft({ permissionMode: 'plan' });
      return;
    }
    const fallback = runtimeOptions.permissionOptions.find((option) => option.id !== 'plan')?.id ?? 'ask';
    const remembered = prePlanPermissionModeRef.current;
    patchDraft({ permissionMode: remembered && remembered !== 'plan' ? remembered : fallback });
  }, [draft.permissionMode, patchDraft, planModeCapability, runtimeOptions.permissionOptions]);

  const createMessageSession = useCallback(async (lateRefinement?: LateVoiceRefinement, clientId?: string) => {
    if (leaveForeignOutboxRecovery()) return;
    if (
      creatingRef.current
      || mainCheckoutBusyRef.current
      || voicePermissionRequestInFlightRef.current
      || voiceStartupInFlightRef.current
      || voiceStopInFlightRef.current
      || voiceIsProcessing
    ) return;
    if (runtimePendingRef.current) return;
    if (!selectedDeviceId) {
      setError(t('session.new.selectDeviceError'));
      return;
    }
    if (boundByokNeedsReselection) {
      setError(t('session.common.boundByokReselect'));
      setModelSheetOpen(true);
      return;
    }
    if (
      !pluginEnginePick
      && !planModeCapability
      && draft.permissionMode === 'plan'
      && (
        deviceLinkStatus !== 'online'
        || getPresenceAvailability(selectedDeviceId) === false
      )
    ) {
      setError(t('session.menu.aiRenameOffline'));
      return;
    }
    if (!remoteAgentPick && !pluginEnginePick && !effectiveModelGroupId && !activeDraftSourceRouteId && deviceProvidersRef.current.ready && modelNeedsReselection(
      deviceProvidersRef.current.modelVisibilityOverrides, draft.agentKind, draft.model, draft.providerId,
    )) {
      setError(t('session.common.modelHiddenReselect', { model: draft.model }));
      setModelSheetOpen(true);
      return;
    }
    const worktreeIntent = prepareWorktreeCreateIntent((key) => setError(t(key)));
    if (!worktreeIntent) return;
    creatingRef.current = true;
    const startedAt = Date.now();
    setCreateStartedAt(startedAt);
    setCreating(true);
    setError(null);
    setComposerVoiceHoldArmed(false);
    firstMessageInputRef.current?.blur();
    Keyboard.dismiss();
    let handedOff = false;
    let endBackgroundDelivery: (() => void) | undefined;
    const submittedDialogueRef: { current: SubmittedDialogueTarget | null } = { current: null };
    const creationLeases: { precreated: (() => void) | null; durable: (() => void) | null;
    } = { precreated: null, durable: null };
    const accountIdAtCreate = auth.user?.id?.trim() ?? '';
    const authOwnerAtCreate = getMobileAuthOwner();
    const { isCurrentOwner, worktreeAccountId } = captureNewSessionOwner(authOwnerAtCreate, accountIdAtCreate);
    try {
      if (!isCurrentOwner()) return;
      let effectiveDraft = applyPluginEnginePick(
        applyRemoteAgentPick(draft, remoteAgentPick), pluginEnginePick);
      if (recoveredPluginEffort) effectiveDraft = { ...effectiveDraft, effort: recoveredPluginEffort };
      if (recoveredPluginPermissionMode && effectiveDraft.permissionMode !== 'plan') {
        effectiveDraft = { ...effectiveDraft, permissionMode: recoveredPluginPermissionMode };
      }
      effectiveDraft = { ...effectiveDraft, firstMessage: firstMessageRef.current };
      if (effectiveModelGroupId) {
        effectiveDraft = {
          ...effectiveDraft,
          modelGroup: {
            id: effectiveModelGroupId,
            ...(effectiveModelGroupName ? { name: effectiveModelGroupName } : {}),
            ...(modelGroupDraftEffort ? { effort: modelGroupDraftEffort } : {}),
          },
        };
      }
      const deviceAtCreate = selectedDeviceId;
      if (selectedDeviceRef.current !== deviceAtCreate) return;
      const relayGeneration = getSelfHostedRelayRouteGeneration();
      let isAttemptActive = () => true;
      const ensureDeviceAlive = (): boolean => selectedDeviceRef.current === deviceAtCreate
        && getSelfHostedRelayRouteGeneration() === relayGeneration && isAttemptActive();
      const createRequest = { written: false, cancelled: false };
      const submissionMaker = createMobileMakerTransport({ deviceId: deviceAtCreate, invoke: (target, channel, args) => {
        const creatingSession = channel === 'maker:create-session';
        const guard = () => {
          const cleanup = channel === 'worktree:discard-precreated' || channel === 'worktree:cancel-precreated';
          if (!isCurrentOwner() || getSelfHostedRelayRouteGeneration() !== relayGeneration
            || (creatingSession && createRequest.cancelled)
            || target !== deviceAtCreate || (!cleanup && !ensureDeviceAlive())) throw new Error('OUTBOX_OWNER_CHANGED');
        };
        guard();
        return invoke(target, channel, args, {
          preSend: guard,
          ...(creatingSession ? { onRequestWritten: () => { createRequest.written = true; } } : {}),
        });
      } });
      const editingRecovery = !!outboxRecoveryRef.current;
      await flushRecoveredDraft().catch(() => undefined);
      if (!isCurrentOwner() || !ensureDeviceAlive()) return;
      if (voiceRecordingActiveRef.current || voiceState === 'listening') {
        const latestDraftText = await finishVoiceRecording();
        if (!isCurrentOwner()) return;
        if (!ensureDeviceAlive()) return;
        if (latestDraftText === null) return;
        effectiveDraft = { ...effectiveDraft, firstMessage: latestDraftText };
      }
      effectiveDraft = applyNewSessionVoiceDictation(
        effectiveDraft, voiceDictationMarks.has(NEW_SESSION_VOICE_DICTATION_SCOPE));
      await waitForPastePlaceholdersSettled();
      if (!isCurrentOwner() || !ensureDeviceAlive() || !navigation.isFocused()) return;
      const sendAttachments = [...attachmentsRef.current];
      const uploadPreview = getUploadPreview();
      const legacyPlan = effectiveDraft.permissionMode === 'plan';
      const validationDraft = !effectiveModelGroupId && recoveredPluginRouteId
        ? { ...effectiveDraft, modelGroup: { id: recoveredPluginRouteId, ...(activeDraftSourceRoute?.name ? { name: activeDraftSourceRoute.name } : {}) } }
        : effectiveDraft;
      const validation = validateNewSessionDraft(validationDraft, {
        attachmentCount: sendAttachments.length + uploadPreview.length,
        failedAttachmentName: uploadPreview.find(upload => upload.failed && !upload.retryableFailure)?.name,
      });
      if (validation) {
        setError(validation);
        return;
      }
      if (!isCurrentOwner()) return;
      if (!ensureDeviceAlive()) return;
      void saveNewSessionPreferences({
        agentKind: effectiveDraft.agentKind,
        workspaceKind: effectiveDraft.workspaceKind,
        workspaceKindForDevice: {
          deviceId: selectedDeviceId,
          workspaceKind: effectiveDraft.workspaceKind,
        },
        ...(effectiveDraft.workspaceKind === 'project' && effectiveDraft.workingDir.trim()
          ? { workingDirForDevice: { deviceId: selectedDeviceId, workingDir: effectiveDraft.workingDir } }
          : {}),
        device: {
          deviceId: selectedDeviceId,
          name: deviceDisplayName(selectedDeviceId, selectedDeviceName),
        },
        ...(!effectiveDraft.pluginEngine && !effectiveDraft.agentDeviceId && effectiveDraft.model.trim()
          ? {
              runtimeForDevice: {
                deviceId: selectedDeviceId,
                runtime: {
                  agentKind: effectiveDraft.agentKind,
                  model: effectiveDraft.model.trim(),
                  effort: effectiveDraft.effort,
                  providerId: effectiveDraft.providerId,
                  fastMode: effectiveDraft.fastMode,
                },
              },
            }
          : {}),
      });
      const explicitOrImplicitRouteId = effectiveModelGroupId ?? activeDraftSourceRouteId;
      const requiresRouted = explicitOrImplicitRouteId !== null && explicitOrImplicitRouteId === recoveredPluginRouteId;
      const hostSupportsRequiresRouted = capabilities?.supportsModelRouteRequiresRouted === true;
      if (!legacyPlan && !editingRecovery && !(requiresRouted && !hostSupportsRequiresRouted)) {
        const fastSessionId = createNewSessionId();
        const fastClientId = clientId ?? createOutboxClientId();
        const wantsDeferredWorktree =
          worktreeIntent.applicable
          && worktreeIntent.enabled
          && worktreeIntent.eligibility.status !== 'ineligible'
          && worktreeIntent.eligibility.status !== 'unsupported'
          && worktreeIntent.eligibility.status !== 'detect-failed';
        if (wantsDeferredWorktree && !worktreeAccountId) {
          setError(t('session.new.worktreeRecoveryStateFailed'));
          return;
        }
        const worktreeCreationIntent: DurableCreationWorktreeIntent | undefined = wantsDeferredWorktree
          ? {
              workingDir: effectiveDraft.workingDir,
              ...(worktreeCanDefer && worktreeIntent.onDemand ? { onDemand: true } : {}),
              ...(worktreeIntent.eligibility.status === 'eligible'
                ? { baseRepo: worktreeIntent.eligibility.baseRepo }
                : {}),
              ...(worktreeIntent.sourceBranch ? { sourceBranch: worktreeIntent.sourceBranch } : {}),
              recoveryKey: createNewSessionId(),
              worktreeAccountId,
            }
          : undefined;
        const isSourceRouteAtSend = !effectiveModelGroupId && Boolean(explicitOrImplicitRouteId);
        const customRouteTaskEffortAtSend = effectiveModelGroupId && modelGroupDraftEffort ? modelGroupDraftEffort : undefined;
        const modelRouteIntent: DurableCreationModelRouteIntent | undefined = explicitOrImplicitRouteId
          ? {
              routeId: explicitOrImplicitRouteId,
              isSourceRoute: isSourceRouteAtSend,
              ...(customRouteTaskEffortAtSend ? { taskEffort: customRouteTaskEffortAtSend } : {}),
              keptModelName: basePillModelSummary,
              ...(requiresRouted ? { requiresRouted: true as const } : {}),
            }
          : undefined;
        const orcaEnable = collabDraft
          ? buildOrcaEnableOptions(
              narrowOrcaWorkerProvider(
                collabDraft,
                collabDraft.executionDeviceId
                  ? collabDraft.executionDeviceId === collabWorkerDeviceId && collabDeviceProviders.ready
                    ? collabDeviceProviders.providers
                    : null
                  : deviceProviders.ready
                    ? deviceProviders.providers
                    : null,
              ),
              buildDraftWorkerInitialTask(collabDraft.initialTask, effectiveDraft.firstMessage),
            )
          : undefined;
        if (!effectiveDraft.agentDeviceId && !effectiveDraft.pluginEngine && !modelRouteIntent) {
          const cachedCatalog = getCachedDeviceProviders(deviceAtCreate);
          if (cachedCatalog) {
            const cachedRows = flattenProviderSections(buildMobileModelSections({
              providers: cachedCatalog.providers,
              agentKind: effectiveDraft.agentKind,
              visibilityOverrides: cachedCatalog.modelVisibilityOverrides,
              selectedModelId: effectiveDraft.model,
              selectedProviderId: effectiveDraft.providerId,
            }).sections);
            effectiveDraft = reconcileNewSessionSubmitDraft(
              effectiveDraft,
              {
                rows: cachedRows,
                providers: cachedCatalog.providers,
                catalogKnown: true,
                genAt: getDeviceProvidersGen(deviceAtCreate),
              },
              () => targetAgentHasFast(deviceAtCreate, effectiveDraft.agentKind),
              t,
            );
          }
        }
        if (!isCurrentOwner() || !ensureDeviceAlive()) return;
        creationLeases.durable = holdNewSessionCreationDraft(fastSessionId);
        const initialOrder = incomingShareSlotOrder([
          ...sendAttachments.map((a) => getUploadedSource(a.id)?.incomingShareOrder),
          ...uploadPreview.map((u) => u.incomingShareOrder),
        ]);
        const fastSessionRefs = extractMobileSessionReferences(
          effectiveDraft.firstMessage,
          remoteSessionStore.getSessionDeviceId,
        );
        const handoffAbort = new AbortController();
        const savedRecord = await handoffNewSessionAttachments(
          beginOutboxAttachmentHandoff,
          handoffAbort.signal,
          async (pendingSources) => {
            if (!isCurrentOwner() || !ensureDeviceAlive()) throw new Error('OUTBOX_OWNER_CHANGED');
            const latestReady = [...attachmentsRef.current];
            const ids = [...latestReady.map((a) => a.id), ...pendingSources.map((u) => u.localId)];
            const ordered = [
              ...sendAttachments.map((a) => a.id),
              ...uploadPreview.map((u) => getUploadedAttachmentId(u.localId) ?? u.localId),
            ];
            const mappedOrder = initialOrder.map((i) => ids.indexOf(ordered[i]!));
            const attachmentOrder =
              mappedOrder.length === ids.length
              && mappedOrder.every((i) => i >= 0)
              && new Set(mappedOrder).size === ids.length
                ? mappedOrder
                : incomingShareSlotOrder([
                    ...latestReady.map((a) => getUploadedSource(a.id)?.incomingShareOrder),
                    ...pendingSources.map(({ source }) => source.incomingShareOrder),
                  ]);
            const fastRecord: DurableOutboxRecord = {
              version: 1,
              accountId: authOwnerAtCreate.accountKey,
              deviceId: deviceAtCreate,
              createdAt: startedAt,
              state: 'queued',
              uploads: [],
              creation: {
                draft: effectiveDraft,
                needsHostCreation: true,
                deviceName: selectedDeviceName,
                planModeArm: planModeCapability && planModeDraftOn,
                restorePermissionMode: null,
                ...(worktreeCreationIntent
                  ? { originalWorkingDir: effectiveDraft.workingDir, worktree: worktreeCreationIntent }
                  : {}),
                ...(modelRouteIntent ? { modelRoute: modelRouteIntent } : {}),
                ...(orcaEnable ? { orcaEnable, collabDraft } : {}),
              },
              item: buildOutboxItem({
                clientId: fastClientId,
                sessionId: fastSessionId,
                text: effectiveDraft.firstMessage,
                sessionRefs: fastSessionRefs,
                quotesEncoded: false,
                agentReferences: [],
                pastedTextRanges: [],
                slashCommandRanges: [],
                permissionModeAtSend: effectiveDraft.permissionMode,
                planModeAtSend: planModeCapability ? planModeDraftOn : undefined,
                readyAttachments: latestReady,
                readyPreviews: latestReady.map((a) => attachmentPreviews[a.id] ?? null),
                attachmentOrder,
                claimedUploads: pendingSources.map(({ localId, source }) => ({
                  localId,
                  kind: source.kind,
                  previewUri: source.uri,
                  name: source.name,
                  failed: false,
                })),
              }),
            };
            const saved = await persistNewSessionCreationDraft({
              record: fastRecord,
              recovering: null,
              getUploadedSource,
              pendingSources,
              isCurrent: () => isCurrentOwner() && ensureDeviceAlive(),
            });
            if (!saved) return null;
            submittedDialogueRef.current = {
              accountId: saved.accountId,
              deviceId: saved.deviceId,
              sessionId: saved.item.sessionId,
              clientId: saved.item.clientId,
            };
            if (!isCurrentOwner() || !ensureDeviceAlive()) return null;
            releaseUploadedSources(latestReady.map((a) => a.id));
            return saved;
          },
          undefined,
          (saved) => saved ? (localId) => {
            const slot = saved.item.slotByLocalId[localId];
            if (slot === undefined) return null;
            return {
              key: outboxUploadAdoptionKey(saved, slot),
              prefix: outboxUploadAdoptionPrefix(saved),
            };
          } : undefined,
        );
        if (!savedRecord || !isCurrentOwner() || !ensureDeviceAlive()) return;
        trackLateVoiceRefinement(savedRecord.item, lateRefinement);
        if (!effectiveDraft.pluginEngine && effectiveDraft.model.trim()) {
          const targetDeviceId = effectiveDraft.agentDeviceId ?? deviceAtCreate;
          const handoffDisplayName = effectiveDraft.agentDeviceId ? remoteAgentModelName : catalogModelName;
          if (handoffDisplayName) {
            recordModelDisplayName(
              {
                deviceId: targetDeviceId,
                providerId: effectiveDraft.providerId ?? null,
                agentKind: effectiveDraft.agentKind,
                modelId: effectiveDraft.model,
              },
              handoffDisplayName,
            );
            if (!effectiveDraft.providerId && !effectiveDraft.agentDeviceId && activeSourceProvider?.id) {
              recordModelDisplayName(
                {
                  deviceId: targetDeviceId,
                  providerId: activeSourceProvider.id,
                  agentKind: effectiveDraft.agentKind,
                  modelId: effectiveDraft.model,
                },
                handoffDisplayName,
              );
            }
          }
        }
        const optimisticSession = {
          ...sessionFromCreateResult({ sessionId: fastSessionId }, {
            ...effectiveDraft,
            attachments: outboxItemAttachments(savedRecord.item),
          }),
          ...(modelRouteIntent
            ? {
                modelGroupBinding: {
                  selection: { type: 'route' as const, id: modelRouteIntent.routeId },
                  routeName: modelRouteIntent.isSourceRoute
                    ? (activeDraftSourceRoute?.name ?? modelRouteIntent.routeId)
                    : (effectiveModelGroupName ?? modelRouteIntent.routeId),
                  ...(modelRouteIntent.isSourceRoute ? { isSourceRoute: true as const } : {}),
                  autoSwitch: false,
                  ...(modelRouteIntent.taskEffort
                    ? {
                        taskEffort: true as const,
                        taskEffortLevel: modelRouteIntent.taskEffort,
                      }
                    : {}),
                },
              }
            : {}),
          ...(worktreeCreationIntent ? { projectDir: worktreeCreationIntent.workingDir } : {}),
          pendingLocalCreation: true,
          creationPreviewOnly: true,
        };
        remoteSessionStore.upsertDeviceSession(deviceAtCreate, selectedDeviceName, optimisticSession);
        if (optimisticSession.title && optimisticSession.title !== DEFAULT_DRAFT_SESSION_TITLE) {
          remoteSessionStore.setPendingTitlePreview(fastSessionId, optimisticSession.title);
        }
        if (!clientId) noteLocalSend(fastClientId);
        endBackgroundDelivery = beginNewSessionBackgroundDelivery(
          authOwnerAtCreate,
          deviceAtCreate,
          fastSessionId,
          fastClientId,
          holdBackgroundConnection,
        );
        if (planModeCapability) setPlanModeDraftOn(false);
        setCollabDraft(null);
        voiceDictionaryLearningTrackerRef.current?.flush();
        composerAnnotationsRef.current?.forgetAllAttachments();
        if (!newSessionDraftSyncPaused) syncedComposerDraftRef.current?.clearSyncedDraft('sent');
        handedOff = true;
        creationLeases.durable?.();
        creationLeases.durable = null;
        setComposerVoiceHoldArmed(false);
        firstMessageInputRef.current?.blur();
        Keyboard.dismiss();
        mobileDebugLog('debug', 'new-session', 'creation handed off', {
          client: fastClientId.slice(-8),
          elapsedMs: Date.now() - startedAt,
          deferredWorktree: Boolean(worktreeCreationIntent),
        });
        if (navigation.isFocused()) {
          replaceCreatedSessionRoute(navigation, router, {
            sessionId: fastSessionId,
            deviceId: deviceAtCreate,
            deviceName: selectedDeviceName,
          });
        }
        return;
      }
      const creatingWorktree = worktreeIntent.applicable
        && worktreeIntent.enabled
        && worktreeIntent.eligibility.status === 'eligible';
      const reportError = (message: string) => {
        if (finishingAttachments) throw new Error(message);
        setError(message);
      };
      const input: NewSessionCreationPreparationInput = {
        effectiveDraft,
        requiresModelRouteResolution: !!explicitOrImplicitRouteId,
        sessionRefs: extractMobileSessionReferences(
          effectiveDraft.firstMessage, remoteSessionStore.getSessionDeviceId, outboxRecoveryRef.current?.item.sessionRefs,
        ),
        outboxRecoveryRef,
        selectedDeviceId,
        selectedDeviceName,
        authOwnerAtCreate,
        worktreeAccountId,
        creatingWorktree,
        worktreeIntent: worktreeCanDefer ? worktreeIntent : { ...worktreeIntent, onDemand: undefined },
        isCurrentOwner,
        ensureDeviceAlive,
        isWorktreeCreateIntentCurrent,
        runtimeOptions,
        prePlanPermissionModeRef,
        planModeCapability,
        planModeDraftOn,
        collabDraft,
        orcaEnable: collabDraft
          ? tryBuildCreationOrcaEnable(
              narrowOrcaWorkerProvider(
                collabDraft,
                collabDraft.executionDeviceId
                  ? collabDraft.executionDeviceId === collabWorkerDeviceId && collabDeviceProviders.ready
                    ? collabDeviceProviders.providers
                    : null
                  : deviceProviders.ready
                    ? deviceProviders.providers
                    : null,
              ),
              effectiveDraft.firstMessage,
            )
          : undefined,
        sendAttachments,
        attachmentPreviews,
        getUploadedSource,
        releaseUploadedSources,
        maker: submissionMaker,
        t,
        setError: reportError,
        setDraft,
        resolveWorktreeCreateErrorKey,
        onHoldDurableCreation: (release) => {
          creationLeases.durable = release;
        },
        onHoldPrecreatedRegistration: (release) => {
          creationLeases.precreated = release;
        },
      };
      let reservation: Awaited<ReturnType<typeof reserveNewSessionCreation>>;
      const finishingAttachments = uploadPreview.length > 0 || sendAttachments.some(a => a.path.startsWith('file://'));
      const originalDraft = effectiveDraft;
      let preparedWorkspace: Awaited<ReturnType<typeof prepareNewSessionCreation>>;
      const prepareHostCreation = async (sendAttachments: RemoteSerializedAttachment[],
        accept: (params: NewSessionCreationParams) => void = () => undefined,
      ): Promise<NewSessionCreationParams | undefined> => {
        let effectiveDraft = originalDraft;
        const isSourceRouteAtSend = !effectiveModelGroupId && Boolean(explicitOrImplicitRouteId);
        const customRouteTaskEffortAtSend = effectiveModelGroupId && modelGroupDraftEffort ? modelGroupDraftEffort : undefined;
        const effectiveModelGroupNameAtSend = effectiveModelGroupName ?? '';
        const keptModelNameAtSend = basePillModelSummary;
        const resolveModelRoute: NewSessionCreationParams['resolveModelRoute'] = explicitOrImplicitRouteId
          ? async (baseDraft) => {
              const draftEffortAtSend = baseDraft.pluginEngine?.effort || baseDraft.effort;
              const modelGroupResult = await resolveHostModelGroup(submissionMaker, explicitOrImplicitRouteId, {
                hasImages: sendAttachments.some((attachment) => attachment.category === 'image'),
                ...(customRouteTaskEffortAtSend
                  ? { effort: customRouteTaskEffortAtSend, taskEffort: true as const }
                  : isSourceRouteAtSend && draftEffortAtSend ? { effort: draftEffortAtSend } : {}),
                ...(isSourceRouteAtSend && !baseDraft.pluginEngine && baseDraft.fastMode ? { fastMode: baseDraft.fastMode } : {}),
              }, undefined, undefined, isSourceRouteAtSend ? undefined : { throwOnError: true });
              if (!isCurrentOwner() || !ensureDeviceAlive()) return 'cancelled';
              if (requiresRouted && modelGroupResult?.outcome !== 'routed') {
                throw new Error(
                  hostModelGroupUnavailableText(
                    modelGroupResult,
                    activeDraftSourceRoute?.name ?? explicitOrImplicitRouteId,
                    t,
                    (agentDeviceId) => resolveHostModelGroupLocationName(agentDeviceId, {
                      remoteAgentCatalogs,
                      remotePluginEngines: remotePluginEngines.engines,
                      cachedShares: getCachedProviderShareCatalogs(deviceAtCreate),
                      devices: deviceOptions,
                    }, t),
                    i18nInstance.resolvedLanguage ?? i18nInstance.language,
                  ),
                );
              }
              if (!modelGroupResult) return null;
              const routedDraft = applyHostModelGroupRoute(baseDraft, modelGroupResult);
              if (isHostModelGroupFallbackBlocked(modelGroupResult, baseDraft, deviceProvidersRef.current.providers) || (modelGroupResult.outcome !== 'routed' && !routedDraft.pluginEngine && !routedDraft.model.trim())) {
                throw new Error(
                  hostModelGroupUnavailableText(
                    modelGroupResult,
                    effectiveModelGroupNameAtSend,
                    t,
                    (agentDeviceId) => resolveHostModelGroupLocationName(agentDeviceId, {
                      remoteAgentCatalogs,
                      remotePluginEngines: remotePluginEngines.engines,
                      cachedShares: getCachedProviderShareCatalogs(deviceAtCreate),
                      devices: deviceOptions,
                    }, t),
                    i18nInstance.resolvedLanguage ?? i18nInstance.language,
                  ),
                );
              }
              let preboundModelGroup = false;
              const taskEffortOptions = customRouteTaskEffortAtSend
                ? { taskEffort: true, taskEffortLevel: customRouteTaskEffortAtSend }
                : undefined;
              return {
                draft: routedDraft,
                confirmUnauthenticated: routedDraft.agentDeviceId || routedDraft.pluginEngine
                  ? async () => ({ unauthenticated: false, fresh: null })
                  : () => confirmAgentUnauthenticated(routedDraft.agentKind, deviceAtCreate),
                revalidateDraftAfterAuth: routedDraft.pluginEngine
                  ? async () => null
                  : async (fresh) => revalidateNewSessionDraftAfterAuth(
                      routedDraft,
                      fresh,
                      () => targetAgentHasFast(deviceAtCreate, routedDraft.agentKind),
                      t,
                    ),
                authGateHint: agentAuthGateHint(routedDraft.agentKind),
                beforeSessionCreate: async (targetSessionId: string) => {
                  preboundModelGroup = await bindHostModelGroupSession(
                    submissionMaker, targetSessionId, explicitOrImplicitRouteId, modelGroupResult, taskEffortOptions,
                  );
                },
                onSessionCreated: (createdSessionId: string) => applyHostModelGroupResult(
                  submissionMaker, createdSessionId, explicitOrImplicitRouteId, modelGroupResult,
                  buildHostModelGroupRouteNote(
                    modelGroupResult, keptModelNameAtSend, t, i18nInstance.resolvedLanguage ?? i18nInstance.language,
                    (agentDeviceId) => resolveHostModelGroupLocationName(agentDeviceId, {
                      remoteAgentCatalogs,
                      remotePluginEngines: remotePluginEngines.engines,
                      cachedShares: getCachedProviderShareCatalogs(deviceAtCreate),
                      devices: deviceOptions,
                    }, t),
                  ),
                  {
                    ...taskEffortOptions,
                    ...(preboundModelGroup ? { skipBind: true } : {}),
                  },
                ),
              };
            }
          : undefined;
        if (!preparedWorkspace && (creatingWorktree || editingRecovery)) {
          if (!worktreeAccountId) {
            reportError(t('session.new.worktreeRecoveryStateFailed'));
            return;
          }
          const obligationOwnedByLiveTask = (sessionId: string) =>
            (sessionId !== reservation?.sessionId && hasLiveNewSessionCreation(sessionId))
            || isPrecreatedWorktreeRegistrationInFlight(sessionId);
          const recovery = await recoverUnownedPrecreatedWorktrees(worktreeAccountId, {
            openLink,
            discardPrecreated: async (_deviceId, input) =>
                submissionMaker.worktree.discardPrecreated(input),
            cancelPrecreated: submissionMaker.worktree.cancelPrecreated
              ? async (_deviceId, input) => submissionMaker.worktree.cancelPrecreated!(input)
              : undefined,
            isSessionClaimed: async (_deviceId, pendingSessionId) =>
                isExactRemoteSessionClaimed(
                pendingSessionId,
                (id) => submissionMaker.getSession(id),
              ),
            shouldDefer: (record) =>
                record.deviceId !== selectedDeviceId
              || (!creatingWorktree && record.sessionId !== outboxRecoveryRef.current?.item.sessionId)
              || obligationOwnedByLiveTask(record.sessionId),
            isCurrent: isCurrentOwner,
          });
          if (!isCurrentOwner()) return;
          if (!ensureDeviceAlive()) return;
          if (
            !recovery.storageReadable
            || recovery.retained > 0
          ) {
            reportError(t('session.new.worktreeCleanupPending'));
            return;
          }
          if (creatingWorktree && !isWorktreeCreateIntentCurrent(worktreeIntent)) {
            reportError(t(resolveWorktreeCreateErrorKey()));
            return;
          }
        }
        if (reservation && outboxRecoveryRef.current?.creation?.cancelled) {
          throw new Error(t('session.new.worktreeCleanupPending'));
        }
        const prepared = preparedWorkspace ?? await prepareNewSessionCreation({
          ...input, effectiveDraft, allowDialogueRecovery: !collabDraft && !resolveModelRoute,
        }, undefined, reservation);
        if (!prepared) return;
        if (reservation) preparedWorkspace = prepared;
        const { sessionId, deviceIdSnapshot, firstMessageClientId,
          legacyPlanRestore, useDurableCreation, precreatedWorktree, abortIfDeviceSwitched } = prepared;
        if (precreatedWorktree) effectiveDraft = { ...effectiveDraft, workingDir: precreatedWorktree.path };
        {
          if (await abortIfDeviceSwitched()) return;
          const guardDeviceId = deviceAtCreate;
          const runGuard = () => (effectiveDraft.agentDeviceId || effectiveDraft.pluginEngine || resolveModelRoute) ? Promise.resolve({
            rows: [] as readonly ProviderModelRow[], providers: [], catalogKnown: false, genAt: getDeviceProvidersGen(guardDeviceId),
          }) : resolveSubmitGuardCatalog({
            deferRefreshToCreation: true,
            cached: () => getCachedDeviceProviders(guardDeviceId),
            gen: () => getDeviceProvidersGen(guardDeviceId),
            fetch: () => fetchDeviceProvidersFresh(guardDeviceId, () => maker.listProviders()),
            buildRows: (payload) => flattenProviderSections(buildMobileModelSections({
              providers: payload.providers,
              agentKind: effectiveDraft.agentKind,
              visibilityOverrides: payload.modelVisibilityOverrides,
              selectedModelId: effectiveDraft.model,
              selectedProviderId: effectiveDraft.providerId,
            }).sections),
          });
          const checkedDraft = (g: SubmitGuardCatalog) => reconcileNewSessionSubmitDraft(effectiveDraft, g,
            () => targetAgentHasFast(guardDeviceId, effectiveDraft.agentKind), t);
          const applyGuard = (g: SubmitGuardCatalog): void => { effectiveDraft = checkedDraft(g); };
          let guardResult: SubmitGuardCatalog = {
            rows: [], providers: [], catalogKnown: false, genAt: getDeviceProvidersGen(guardDeviceId),
          };
          for (let pass = 0; pass < 3; pass += 1) {
            guardResult = await runGuard();
            if (getDeviceProvidersGen(guardDeviceId) === guardResult.genAt) break;
          }
          if (getDeviceProvidersGen(guardDeviceId) !== guardResult.genAt) {
            guardResult = {
              rows: [], providers: [], catalogKnown: false, genAt: getDeviceProvidersGen(guardDeviceId),
            };
          }
          if (!ensureDeviceAlive()) return;
          if (prepared.persistSubmittedDialogue) {
            if (!await prepared.persistSubmittedDialogue(checkedDraft(guardResult))) return;
            submittedDialogueRef.current = {
              accountId: authOwnerAtCreate.accountKey,
              deviceId: deviceIdSnapshot,
              sessionId,
              clientId: firstMessageClientId,
            };
            if (!isCurrentOwner() || !ensureDeviceAlive()) return;
            if (getDeviceProvidersGen(guardDeviceId) !== guardResult.genAt) {
              guardResult = await runGuard();
              if (!isCurrentOwner() || !ensureDeviceAlive()) return;
              if (getDeviceProvidersGen(guardDeviceId) !== guardResult.genAt) {
                guardResult = { rows: [], providers: [], catalogKnown: false, genAt: getDeviceProvidersGen(guardDeviceId) };
              }
              const refreshedDraft = checkedDraft(guardResult);
              const saved = getCurrentMobileOutboxRecords().find(
                (record) => record.deviceId === submittedDialogueRef.current!.deviceId
                  && record.item.sessionId === submittedDialogueRef.current!.sessionId
                  && record.item.clientId === submittedDialogueRef.current!.clientId
                  && needsHostCreation(record),
              );
              if (saved) {
                const updated = await mobileDurableOutbox.update(saved, {
                  creation: { ...saved.creation!, draft: refreshedDraft },
                });
                if (outboxRecoveryRef.current === saved) outboxRecoveryRef.current = updated;
              }
              if (!isCurrentOwner() || !ensureDeviceAlive()) return;
            }
          }
          applyGuard(guardResult);
        }
        if (useDurableCreation) {
          endBackgroundDelivery = beginNewSessionBackgroundDelivery(
            authOwnerAtCreate, deviceIdSnapshot, sessionId, firstMessageClientId, holdBackgroundConnection,
          );
        }
        const commitCreation = (params: NewSessionCreationParams) => {
          accept(params);
          return params;
        };
        return commitCreation({
          startedAt,
          sessionId,
          firstMessageClientId,
          deviceId: deviceIdSnapshot,
          deviceName: selectedDeviceName,
          draft: effectiveDraft,
          attachments: sendAttachments,
          planModeArm: planModeCapability && planModeDraftOn,
          legacyPlanRestore,
          ...(collabDraft ? {
            orcaEnable: buildOrcaEnableOptions(
              narrowOrcaWorkerProvider(collabDraft, collabDraft.executionDeviceId
                ? collabDraft.executionDeviceId === collabWorkerDeviceId && collabDeviceProviders.ready ? collabDeviceProviders.providers : null
                      : deviceProviders.ready ? deviceProviders.providers : null,
                  ),
              buildDraftWorkerInitialTask(collabDraft.initialTask, effectiveDraft.firstMessage),
            ),
            collabDraft,
          } : {}),
          precreatedWorktree,
          precreatedWorktreeAccountId: worktreeAccountId,
          confirmUnauthenticated: effectiveDraft.agentDeviceId || effectiveDraft.pluginEngine
            ? async () => ({ unauthenticated: false, fresh: null })
            : () => confirmAgentUnauthenticated(effectiveDraft.agentKind, deviceIdSnapshot),
          revalidateDraftAfterAuth: effectiveDraft.pluginEngine ? async () => null : async (fresh) => revalidateNewSessionDraftAfterAuth(effectiveDraft, fresh,
            () => targetAgentHasFast(selectedDeviceId, effectiveDraft.agentKind), t),
          authGateHint: agentAuthGateHint(effectiveDraft.agentKind),
          onUnauthenticated: () => evictDeviceProviders(deviceIdSnapshot),
          isCurrentOwner: () => isCurrentOwner() && selectedDeviceRef.current === deviceAtCreate
              && getSelfHostedRelayRouteGeneration() === relayGeneration,
          endBackgroundDelivery,
          ...(resolveModelRoute ? { resolveModelRoute } : {}),
          transport: {
            maker: submissionMaker,
            getConnectionEpoch,
            handoffFirstMessage: useDurableCreation ? async (item, handoff) => {
              if (!isCurrentOwner()) throw new Error('OUTBOX_OWNER_CHANGED');
              const record = getCurrentMobileOutboxRecords().find((r) => r.item.sessionId === sessionId && r.item.clientId === firstMessageClientId);
              if (!record) throw new Error('OUTBOX_STALE_WRITE');
              await mobileDurableOutbox.update(record, {
                template: item, state: 'queued', suspended: false, error: undefined,
                ...(record.creation?.editReady ? { creation: { ...record.creation, editReady: undefined } } : {}),
              });
              if (handoff?.session && handoff.connectionEpoch !== undefined && isCurrentOwner()) {
                seedOutboxSessionHandoff({
                  accountKey: authOwnerAtCreate.accountKey,
                  deviceId: deviceIdSnapshot,
                  sessionId,
                  clientId: firstMessageClientId,
                  connectionEpoch: handoff.connectionEpoch,
                  session: handoff.session,
                });
              }
            } : undefined,
            openLink,
            subscribe,
            prepareQueuedMessage: (item) => prepareMobileQueuedSessionReferences(
              item,
              invoke,
              remoteSessionStore.getSessionDeviceId,
              deviceIdSnapshot,
            ),
          },
        });
      };
      let sessionId: string;
      let firstMessageClientId: string;
      if (finishingAttachments) {
        const previous = outboxRecoveryRef.current;
        sessionId = previous ? outboxCreationRetryIdentity(previous, createNewSessionId).sessionId : createNewSessionId();
        firstMessageClientId = previous?.item.clientId ?? createOutboxClientId();
        input.attachmentEntry = { sessionId, clientId: firstMessageClientId, startedAt };
        const initialOrder = incomingShareSlotOrder([
          ...sendAttachments.map(a => getUploadedSource(a.id)?.incomingShareOrder),
          ...uploadPreview.map(u => u.incomingShareOrder),
        ]);
        let pickerAttempt = 0;
        let preview = buildOutboxItem({ sessionId, clientId: firstMessageClientId, text: effectiveDraft.firstMessage,
          sessionRefs: input.sessionRefs,
          permissionModeAtSend: effectiveDraft.permissionMode, readyAttachments: sendAttachments, attachmentOrder: initialOrder,
          readyPreviews: sendAttachments.map(a => attachmentPreviews[a.id] ?? null), claimedUploads: uploadPreview });
        const originState = navigation.getState();
        const origin = originState?.routes[originState.index]?.key;
        let releaseNavigationListener: (() => void) | undefined;
        const releaseEditor = () => {
          const state = navigation.getState();
          if (!state || !origin) return;
          const index = state.routes.findIndex(route => route.key === origin);
          if (index === state.index && index >= 0) {
            releaseNavigationListener ??= navigation.addListener('state', releaseEditor);
            return;
          }
          releaseNavigationListener?.();
          releaseNavigationListener = undefined;
          if (index < 0 || index >= state.index) return;
          const nextState = releaseCreatedSessionEditorState(state, origin);
          if (!nextState) return;
          navigation.dispatch({ type: 'RESET', target: state.key, payload: nextState });
        };
        const resetEditor = () => {
          releaseNavigationListener?.();
          creatingRef.current = false;
          setCreating(false);
          setCreateStartedAt(null);
        };
        startNewSessionCreation({
          startedAt, sessionId, firstMessageClientId, deviceId: deviceAtCreate, deviceName: selectedDeviceName,
          draft: effectiveDraft, attachments: sendAttachments, planModeArm: input.planModeDraftOn && input.planModeCapability,
          legacyPlanRestore: null, collabDraft: collabDraft ?? undefined,
          confirmUnauthenticated: async () => ({ unauthenticated: false, fresh: null }), authGateHint: '',
          onUnauthenticated: () => undefined, isCurrentOwner: () => isCurrentOwner()
            && selectedDeviceRef.current === deviceAtCreate && getSelfHostedRelayRouteGeneration() === relayGeneration,
          transport: { maker: submissionMaker, openLink, subscribe },
          attachmentEntry: {
            preview, createRequest, releaseEditor: resetEditor,
            prepare: async (active, signal, updatePreview) => {
              isAttemptActive = active;
              if (!reservation) {
                const attempt = legacyPlan ? ++pickerAttempt : 0;
                if (attempt > 1) {
                  preview = outboxItemRetrying(preview);
                  updatePreview(preview);
                  for (const upload of getUploadPreview()) if (upload.failed) retryPendingUpload(upload.localId);
                }
                const finishPickerUpload = (localId: string, outcome: 'uploaded' | 'failed' | 'discarded') => {
                  if (attempt !== pickerAttempt) return;
                  if (!active() || outcome === 'discarded') throw new Error('OUTBOX_OWNER_CHANGED');
                  if (outcome === 'failed') {
                    preview = outboxItemWithUploadFailure(preview, localId);
                    updatePreview(preview);
                    throw new Error(latestUploadError.current ?? t('session.row.attachmentUploadFailed'));
                  }
                  const attachmentId = getUploadedAttachmentId(localId);
                  const attachment = attachmentsRef.current.find(file => file.id === attachmentId);
                  if (attachment) {
                    preview = outboxItemWithUpload(preview, localId, attachment);
                    updatePreview(preview);
                  }
                };
                try {
                  reservation = await handoffNewSessionAttachments(beginOutboxAttachmentHandoff, signal, async sources => {
                    input.pendingSources = sources;
                    if (!active() || !ensureDeviceAlive()) throw new Error('OUTBOX_OWNER_CHANGED');
                    input.sendAttachments = [...attachmentsRef.current];
                    const ids = [...input.sendAttachments.map(a => a.id), ...input.pendingSources.map(u => u.localId)];
                    const ordered = [...sendAttachments.map(a => a.id),
                      ...uploadPreview.map(u => getUploadedAttachmentId(u.localId) ?? u.localId)];
                    const order = initialOrder.map(i => ids.indexOf(ordered[i]!));
                    if (order.length === ids.length && order.every(i => i >= 0) && new Set(order).size === ids.length) {
                      input.attachmentOrder = order;
                      if (legacyPlan) input.sendAttachments = order.map(i => input.sendAttachments[i]!);
                    }
                    const reserved = await reserveNewSessionCreation(input);
                    if (!reserved || !active() || !ensureDeviceAlive()) throw new Error(t('session.screen.createFailedDefault'));
                    return reserved;
                  }, legacyPlan ? finishPickerUpload : undefined, (reserved) => {
                    if (legacyPlan || !reserved) return undefined;
                    const saved = getCurrentMobileOutboxRecords().find(
                      (r) => r.deviceId === reserved.deviceIdSnapshot
                        && r.item.sessionId === reserved.sessionId
                        && r.item.clientId === reserved.firstMessageClientId,
                    );
                    if (!saved) return undefined;
                    return (localId) => {
                      const slot = saved.item.slotByLocalId[localId];
                      if (slot === undefined) return null;
                      return {
                        key: outboxUploadAdoptionKey(saved, slot),
                        prefix: outboxUploadAdoptionPrefix(saved),
                      };
                    };
                  });
                } finally {
                  creationLeases.durable?.();
                }
                if (!legacyPlan) { composerAnnotationsRef.current?.forgetAllAttachments(); releaseEditor(); }
              }
              if (legacyPlan) {
                try {
                  const prepared = await prepareHostCreation(input.sendAttachments);
                  if (!prepared || !active()) throw new Error(t('session.screen.createFailedDefault'));
                  composerAnnotationsRef.current?.forgetAllAttachments();
                  releaseEditor();
                  return prepared;
                } finally {
                  creationLeases.precreated?.();
                }
              }
              const current = (r: DurableOutboxRecord) => active() && isCurrentOwner() && ensureDeviceAlive()
                && !r.cancelRequested && !r.creation?.cancelled && getCurrentMobileOutboxRecords().includes(r);
              const isUploadCurrent = () => {
                if (!active() || !isCurrentOwner() || !ensureDeviceAlive()) return false;
                const live = getCurrentMobileOutboxRecords().find(
                  (r) => r.deviceId === deviceAtCreate
                    && r.item.sessionId === sessionId
                    && r.item.clientId === firstMessageClientId
                    && r.creation,
                );
                return Boolean(live && !live.cancelRequested && !live.creation?.cancelled);
              };
              const first = getCurrentMobileOutboxRecords().find(r => r.deviceId === deviceAtCreate
                && r.item.sessionId === sessionId && r.item.clientId === firstMessageClientId && r.creation);
              if (!first || !current(first)) throw new Error('OUTBOX_STALE_WRITE');
              const ready = await completeCreationAttachments(first, {
                current,
                isUploadCurrent,
                discard: (r, files) => discardOutboxUploads(r, authOwnerAtCreate, auth.getAccessToken, files),
                upload: (r, source, isCurrent, at) => uploadRetainedAttachment(r, source, auth.getAccessToken, isCurrent, signal, undefined, at),
                update: async (r, patch) => {
                  const updated = await mobileDurableOutbox.update(r, patch);
                  outboxRecoveryRef.current = updated;
                  return updated;
                },
              });
              if (!active() || !ensureDeviceAlive()) throw new Error('OUTBOX_OWNER_CHANGED');
              try {
                const prepared = await prepareHostCreation(ready);
                if (!prepared) throw new Error(t('session.screen.createFailedDefault'));
                return prepared;
              } finally {
                creationLeases.precreated?.();
              }
            },
          },
        });
      } else {
        const prepared = await prepareHostCreation(sendAttachments, startNewSessionCreation);
        if (!prepared || !isCurrentOwner() || !ensureDeviceAlive()) return;
        sessionId = prepared.sessionId;
        firstMessageClientId = prepared.firstMessageClientId!;
      }
      const deviceIdSnapshot = deviceAtCreate;
      if (!isCurrentOwner()) return;
      if (!finishingAttachments && planModeCapability) {
        setPlanModeDraftOn(false);
      }
      if (!finishingAttachments) setCollabDraft(null);
      voiceDictionaryLearningTrackerRef.current?.flush();
      if (!finishingAttachments) composerAnnotationsRef.current?.forgetAllAttachments();
      handedOff = true;
      setComposerVoiceHoldArmed(false);
      firstMessageInputRef.current?.blur();
      Keyboard.dismiss();
      if (!legacyPlan) mobileDebugLog('debug', 'new-session', 'creation handed off', {
        client: firstMessageClientId.slice(-8), elapsedMs: Date.now() - startedAt,
      });
      if (!editingRecovery && !newSessionDraftSyncPaused) {
        syncedComposerDraftRef.current?.clearSyncedDraft('sent');
      }
      if (navigation.isFocused()) {
        const destinationParams = { sessionId, deviceId: deviceIdSnapshot, deviceName: selectedDeviceName };
        if (finishingAttachments) {
          const pushParams = createdSessionRouteParams(navigation.getState(), destinationParams);
          router.push({ pathname: '/sessions/[sessionId]' as const, params: pushParams });
        } else {
          replaceCreatedSessionRoute(navigation, router, destinationParams);
        }
      }
    } catch (err) {
      if (!isCurrentOwner()) return;
      setError(newSessionErrorFromSubmit(err, selectedDeviceId, selectedDeviceName));
    } finally {
      if (!handedOff && submittedDialogueRef.current) {
        const target = submittedDialogueRef.current;
        await retractSubmittedDialogueCreation(target);
        if (
          outboxRecoveryRef.current?.deviceId === target.deviceId
          && outboxRecoveryRef.current.item.sessionId === target.sessionId
          && outboxRecoveryRef.current.item.clientId === target.clientId
        ) {
          outboxRecoveryRef.current = null;
        }
      }
      creationLeases.precreated?.();
      creationLeases.durable?.();
      if (!handedOff) {
        endBackgroundDelivery?.();
        creatingRef.current = false;
        setCreating(false);
        setCreateStartedAt(null);
      }
    }
  }, [
    agentAuthVerdict,
    auth.user?.id,
    collabDraft,
    collabWorkerDeviceId,
    collabDeviceProviders.providers,
    collabDeviceProviders.ready,
    deviceProviders.ready,
    deviceProviders.providers,
    confirmAgentUnauthenticated,
    deviceLinkStatus,
    selectedDeviceId,
    selectedDeviceName,
    draft,
    remoteAgentPick,
    boundByokNeedsReselection,
    pluginEnginePick,
    effectiveModelGroupId,
    effectiveModelGroupName,
    modelGroupDraftEffort,
    activeDraftSourceRouteId,
    activeDraftSourceRoute?.name,
    recoveredPluginRouteId,
    recoveredPluginEffort,
    recoveredPluginPermissionMode,
    capabilities,
    basePillModelSummary,
    remoteAgentCatalogs,
    remotePluginEngines.engines,
    deviceOptions,
    finishVoiceRecording,
    flushRecoveredDraft,
    beginOutboxAttachmentHandoff, getUploadPreview, getUploadedAttachmentId, retryPendingUpload, waitForPastePlaceholdersSettled, auth.getAccessToken,
    leaveForeignOutboxRecovery,
    getConnectionEpoch,
    getPresenceAvailability,
    maker,
    openLink,
    holdBackgroundConnection,
    navigation,
    newSessionDraftSyncPaused,
    planModeCapability,
    planModeDraftOn,
    router,
    runtimeOptions,
    subscribe,
    t,
    voiceIsProcessing,
    voiceState,
    worktreeEligibility,
    worktreeCreateBlocked,
    worktreeApplicable,
    worktreeBranchPreferenceKey,
    worktreeBranchPreferenceSyncKey,
    worktreeCaptionKey,
    worktreeEnabled,
    worktreeCanDefer,
    prepareWorktreeCreateIntent,
    isWorktreeCreateIntentCurrent,
    resolveWorktreeCreateErrorKey,
  ]);

  const createGoalSession = useCallback(async (input: { objective: string; limits?: MobileGoalLimitsInput }) => {
    if (leaveForeignOutboxRecovery()) return;
    if (creatingRef.current || goalBusy || mainCheckoutBusyRef.current) return;
    if (runtimePendingRef.current) return;
    if (attachmentsRef.current.length > 0 || hasAttachmentInput()) {
      setGoalError(t('session.screen.goalCommandAttachments'));
      return;
    }
    if (!selectedDeviceId) {
      setGoalError(t('session.new.selectDeviceError'));
      return;
    }
    if (draft.workspaceKind === 'project' && !draft.workingDir.trim()) {
      setGoalError(t('session.new.enterProjectPath'));
      return;
    }
    if (boundByokNeedsReselection) {
      setGoalError(t('session.common.boundByokReselect'));
      setModelSheetOpen(true);
      return;
    }
    if (!effectiveModelGroupId && !recoveredPluginRouteId && !(pluginEnginePick?.model ?? remoteAgentPick?.model ?? draft.model).trim()) {
      setGoalError(t('session.new.enterModel'));
      return;
    }
    if (!remoteAgentPick && !pluginEnginePick && !effectiveModelGroupId && !activeDraftSourceRouteId && deviceProvidersRef.current.ready && modelNeedsReselection(
      deviceProvidersRef.current.modelVisibilityOverrides, draft.agentKind, draft.model, draft.providerId,
    )) {
      setGoalError(t('session.common.modelHiddenReselect', { model: draft.model }));
      setModelSheetOpen(true);
      return;
    }
    const worktreeIntent = prepareWorktreeCreateIntent((key) => setGoalError(t(key)), false);
    if (!worktreeIntent) return;
    const deviceAtCreate = selectedDeviceId;
    if (selectedDeviceRef.current !== deviceAtCreate) return;
    creatingRef.current = true;
    setCreating(true);
    setGoalBusy(true);
    setGoalError(null);
    setComposerVoiceHoldArmed(false);
    firstMessageInputRef.current?.blur();
    Keyboard.dismiss();
    let handedOff = false;
    let releasePrecreatedRegistration: (() => void) | null = null;
    let precreatedWorktree:
        | {
      sessionId: string;
      path: string;
      recoveryKey: string;
      originalWorkingDir: string;
      createdAt?: number;
    } | undefined;
    let sessionId = '';
    let sessionClaimed = false;
    let sessionCreateStarted = false;
    const accountIdAtCreate = auth.user?.id?.trim() ?? '';
    const authOwnerAtCreate = getMobileAuthOwner();
    const { isCurrentOwner, worktreeAccountId } = captureNewSessionOwner(authOwnerAtCreate, accountIdAtCreate);
    const ensureDeviceAlive = (): boolean => selectedDeviceRef.current === deviceAtCreate;
    const abortIfDeviceSwitched = async (): Promise<boolean> => {
      if (ensureDeviceAlive()) return false;
      if (precreatedWorktree) {
        const pwt = precreatedWorktree;
        await compensatePrecreatedWorktree({
          sessionId: pwt.sessionId,
          recoveryKey: pwt.recoveryKey,
          createdAt: pwt.createdAt ?? Date.now(),
          phase: 'precreated',
          discard: () => maker.worktree.discardPrecreated({
            sessionId: pwt.sessionId,
            recoveryKey: pwt.recoveryKey,
          }),
          parseAck: parseDiscardPrecreatedAck,
          forget: () => forgetPendingPrecreatedWorktree(worktreeAccountId, {
            sessionId: pwt.sessionId,
            recoveryKey: pwt.recoveryKey,
            createdAt: pwt.createdAt ?? Date.now(),
          }),
          release: releasePrecreatedRegistration,
        });
      }
      return true;
    };
    try {
      if (!isCurrentOwner()) return;
      const goalRouteId = effectiveModelGroupId ?? activeDraftSourceRouteId;
      const goalRequiresRouted = !effectiveModelGroupId && Boolean(goalRouteId) && goalRouteId === recoveredPluginRouteId;
      const goalIsSourceRoute = !effectiveModelGroupId && Boolean(goalRouteId);
      const goalCustomRouteTaskEffort = effectiveModelGroupId && modelGroupDraftEffort ? modelGroupDraftEffort : undefined;
      const goalSourceEffort = pluginEnginePick?.effort || recoveredPluginEffort || remoteAgentPick?.effort || draft.effort;
      const goalSourceFastMode = pluginEnginePick ? false : (remoteAgentPick?.fastMode ?? draft.fastMode);
      const goalKeptModelName = basePillModelSummary;
      const resolveGoalModelGroup = (routeId: string) => resolveHostModelGroup(maker, routeId, {
            hasImages: false,
            ...(goalCustomRouteTaskEffort
              ? { effort: goalCustomRouteTaskEffort, taskEffort: true as const }
              : goalIsSourceRoute && goalSourceEffort
                ? { effort: goalSourceEffort }
                : {}),
            ...(goalIsSourceRoute && goalSourceFastMode ? { fastMode: goalSourceFastMode } : {}),
          }, undefined, undefined, goalIsSourceRoute ? undefined : { throwOnError: true });
      const goalModelGroupResult = !goalRouteId ? null : goalIsSourceRoute
        ? await resolveGoalModelGroup(goalRouteId)
        : await withTransientRemoteRetry(async () => {
          await openLink(deviceAtCreate);
          if (!isCurrentOwner() || !ensureDeviceAlive()) return null;
          return resolveGoalModelGroup(goalRouteId);
        }, { maxAttempts: 2 });
      if (goalRouteId && (!isCurrentOwner() || !ensureDeviceAlive())) return;
      if (goalRouteId && !goalIsSourceRoute && !goalModelGroupResult) {
        setGoalError(t('session.screen.createFailedDefault'));
        return;
      }
      if (goalRequiresRouted && goalModelGroupResult?.outcome !== 'routed') {
        setGoalError(hostModelGroupUnavailableText(
          goalModelGroupResult,
          activeDraftSourceRoute?.name ?? goalRouteId ?? '',
          t,
          (agentDeviceId) => resolveHostModelGroupLocationName(agentDeviceId, {
            remoteAgentCatalogs,
            remotePluginEngines: remotePluginEngines.engines,
            cachedShares: selectedDeviceId ? getCachedProviderShareCatalogs(selectedDeviceId) : undefined,
            devices: deviceOptions,
          }, t),
          i18nInstance.resolvedLanguage ?? i18nInstance.language,
        ));
        return;
      }
      const goalModeRouted = goalModelGroupResult?.outcome === 'routed';
      let goalBaseDraft = applyPluginEnginePick(applyRemoteAgentPick(draft, remoteAgentPick), pluginEnginePick);
      if (recoveredPluginPermissionMode && goalBaseDraft.permissionMode !== 'plan') {
        goalBaseDraft = { ...goalBaseDraft, permissionMode: recoveredPluginPermissionMode };
      }
      if (goalModelGroupResult && isHostModelGroupFallbackBlocked(goalModelGroupResult, goalBaseDraft, deviceProvidersRef.current.providers)) {
        setGoalError(
          hostModelGroupUnavailableText(
            goalModelGroupResult,
            effectiveModelGroupName ?? '',
            t,
            (agentDeviceId) => resolveHostModelGroupLocationName(agentDeviceId, {
              remoteAgentCatalogs,
              remotePluginEngines: remotePluginEngines.engines,
              cachedShares: selectedDeviceId ? getCachedProviderShareCatalogs(selectedDeviceId) : undefined,
              devices: deviceOptions,
            }, t),
            i18nInstance.resolvedLanguage ?? i18nInstance.language,
          ),
        );
        return;
      }
      if (!goalModeRouted && !pluginEnginePick && !remoteAgentPick && !draft.model.trim()) {
        setGoalError(
          goalRouteId && !goalIsSourceRoute
            ? hostModelGroupUnavailableText(
                goalModelGroupResult,
                effectiveModelGroupName ?? '',
                t,
                (agentDeviceId) => resolveHostModelGroupLocationName(agentDeviceId, {
                  remoteAgentCatalogs,
                  remotePluginEngines: remotePluginEngines.engines,
                  cachedShares: selectedDeviceId ? getCachedProviderShareCatalogs(selectedDeviceId) : undefined,
                  devices: deviceOptions,
                }, t),
                i18nInstance.resolvedLanguage ?? i18nInstance.language,
              )
            : t('session.new.enterModel'),
        );
        return;
      }
      if (agentAuthVerdict === 'unauthenticated' && !(goalRequiresRouted && goalModeRouted)) {
        if ((await confirmAgentUnauthenticated(draft.agentKind, selectedDeviceId)).unauthenticated) {
          if (!isCurrentOwner()) return;
          if (!ensureDeviceAlive()) return;
          setGoalError(agentAuthGateHint(draft.agentKind));
          return;
        }
        if (!isCurrentOwner()) return;
        if (!ensureDeviceAlive()) return;
        evictDeviceProviders(selectedDeviceId);
      }
      const freshAuth: Promise<{ unauthenticated: boolean; fresh: DeviceProvidersPayload | null;
        }> =
        agentAuthVerdict === 'unauthenticated' || remoteAgentPick || pluginEnginePick || goalModeRouted
          ? Promise.resolve({ unauthenticated: false, fresh: null })
          : confirmAgentUnauthenticated(draft.agentKind, selectedDeviceId);
      if (!isCurrentOwner()) return;
      const authResult = await freshAuth;
      if (authResult.unauthenticated) {
        if (!isCurrentOwner()) return;
        if (!ensureDeviceAlive()) return;
        evictDeviceProviders(selectedDeviceId);
        setGoalError(agentAuthGateHint(draft.agentKind));
        return;
      }
      if (!ensureDeviceAlive()) return;

      if (
        worktreeIntent.applicable
        && worktreeIntent.enabled
        && worktreeIntent.eligibility.status === 'eligible'
      ) {
        if (!worktreeAccountId) {
          setGoalError(t('session.new.worktreeRecoveryStateFailed'));
          return;
        }
        const sessionIsClaimed = (pendingSessionId: string) =>
            hasLiveNewSessionCreation(pendingSessionId)
          || isPrecreatedWorktreeRegistrationInFlight(pendingSessionId);
        const recovery = await recoverUnownedPrecreatedWorktrees(worktreeAccountId, {
          openLink,
          discardPrecreated: async (_deviceId, recoveryInput) =>
                maker.worktree.discardPrecreated(recoveryInput),
          cancelPrecreated: maker.worktree.cancelPrecreated
            ? async (_deviceId, input) => maker.worktree.cancelPrecreated!(input)
            : undefined,
          isSessionClaimed: async (_deviceId, pendingSessionId) =>
                isExactRemoteSessionClaimed(
              pendingSessionId,
              (id) => maker.getSession(id),
            ),
          shouldDefer: (record) =>
                record.deviceId !== selectedDeviceId
            || sessionIsClaimed(record.sessionId),
          isCurrent: isCurrentOwner,
        });
        if (!isCurrentOwner()) return;
        if (!ensureDeviceAlive()) return;
        if (!recovery.storageReadable || recovery.retained > 0) {
          setGoalError(t('session.new.worktreeCleanupPending'));
          return;
        }
        if (!isWorktreeCreateIntentCurrent(worktreeIntent)) {
          setGoalError(t(resolveWorktreeCreateErrorKey()));
          return;
        }
      }

      sessionId = createNewSessionId();
      let effectiveDraft = applyHostModelGroupRoute(goalBaseDraft, goalModelGroupResult);
      if (
        worktreeIntent.applicable
        && worktreeIntent.enabled
        && worktreeIntent.eligibility.status === 'eligible'
      ) {
        try {
          if (!isCurrentOwner()) return;
          let suggested: string | null = null;
          try {
            suggested = await maker.worktree
              .suggestName(worktreeIntent.eligibility.baseRepo)
              .then((result) => result.name);
          } catch {
            suggested = null;
          }
          if (!isCurrentOwner()) return;
          if (!ensureDeviceAlive()) return;
          if (!isWorktreeCreateIntentCurrent(worktreeIntent)) {
            setGoalError(t(resolveWorktreeCreateErrorKey()));
            return;
          }
          const recoveryKey = createNewSessionId();
          const createdAt = Date.now();
          releasePrecreatedRegistration = holdPrecreatedWorktreeRegistration(sessionId);
          const reservationRecorded = await registerPendingPrecreatedWorktree(
            worktreeAccountId,
            {
              sessionId,
              deviceId: selectedDeviceId,
              recoveryKey,
              createdAt,
              phase: 'reserved',
            },
          );
          if (!isCurrentOwner()) return;
          if (!ensureDeviceAlive()) {
            await forgetPendingPrecreatedWorktree(worktreeAccountId, {
              sessionId,
              recoveryKey,
              createdAt,
            }).catch(() => undefined);
            return;
          }
          if (!reservationRecorded) {
            setGoalError(t('session.new.worktreeRecoveryStateFailed'));
            return;
          }
          if (!isWorktreeCreateIntentCurrent(worktreeIntent)) {
            await forgetPendingPrecreatedWorktree(worktreeAccountId, {
              sessionId,
              recoveryKey,
              createdAt,
            });
            setGoalError(t(resolveWorktreeCreateErrorKey()));
            return;
          }
          const createRequest = buildWorktreeCreateRequest({
            sessionId,
            eligibility: worktreeIntent.eligibility,
            sourceBranch: worktreeIntent.sourceBranch,
            suggestedName: suggested,
            recoveryKey,
          });
          const response = parseWorktreeCreateResult(
            await maker.worktree.create(createRequest),
            createRequest,
          );
          if (!isCurrentOwner()) return;
          if (!response) {
            setGoalError(t('session.new.worktreeCleanupPending'));
            return;
          }
          if (!response.ok) {
            await forgetPendingPrecreatedWorktree(worktreeAccountId, {
              sessionId,
              recoveryKey,
              createdAt,
            });
            setGoalError(formatWorktreeCreateFailure(response.error));
            return;
          }
          precreatedWorktree = {
            sessionId,
            path: response.meta.path,
            recoveryKey,
            originalWorkingDir: draft.workingDir,
            createdAt,
          };
          await registerPendingPrecreatedWorktree(worktreeAccountId, {
            sessionId,
            deviceId: selectedDeviceId,
            path: response.meta.path,
            recoveryKey,
            createdAt,
            phase: 'precreated',
          });
          if (!isCurrentOwner()) return;
          if (await abortIfDeviceSwitched()) return;
          effectiveDraft = { ...effectiveDraft, workingDir: response.meta.path };
        } catch {
          if (!isCurrentOwner()) return;
          setGoalError(t('session.new.worktreeCleanupPending'));
          return;
        }
      }
      void saveNewSessionPreferences({
        agentKind: draft.agentKind,
        workspaceKind: draft.workspaceKind,
        workspaceKindForDevice: {
          deviceId: selectedDeviceId,
          workspaceKind: draft.workspaceKind,
        },
        ...(draft.workspaceKind === 'project' && draft.workingDir.trim()
          ? { workingDirForDevice: { deviceId: selectedDeviceId, workingDir: draft.workingDir } }
          : {}),
        device: {
          deviceId: selectedDeviceId,
          name: deviceDisplayName(selectedDeviceId, selectedDeviceName),
        },
      });
      if (!ensureDeviceAlive()) return;
      const guardDeviceId = deviceAtCreate;
      const runGuard = () => (effectiveDraft.agentDeviceId || effectiveDraft.pluginEngine) ? Promise.resolve({
        rows: [] as readonly ProviderModelRow[], providers: [], catalogKnown: false, genAt: getDeviceProvidersGen(guardDeviceId),
      }) : resolveSubmitGuardCatalog({
        cached: () => getCachedDeviceProviders(guardDeviceId),
        gen: () => getDeviceProvidersGen(guardDeviceId),
        fetch: () => fetchDeviceProvidersFresh(guardDeviceId, () => maker.listProviders()),
        buildRows: (payload) => flattenProviderSections(buildMobileModelSections({
          providers: payload.providers,
          agentKind: effectiveDraft.agentKind,
          visibilityOverrides: payload.modelVisibilityOverrides,
          selectedModelId: effectiveDraft.model,
          selectedProviderId: effectiveDraft.providerId,
        }).sections),
      });
      const applyGuard = (g: SubmitGuardCatalog): void => {
        effectiveDraft = reconcileNewSessionSubmitDraft(effectiveDraft, g,
          () => targetAgentHasFast(guardDeviceId, effectiveDraft.agentKind), t);
      };
      await withTransientRemoteRetry(async () => {
        if (!isCurrentOwner()) return;
        await openLink(selectedDeviceId);
        if (!isCurrentOwner()) return;
        await subscribe(`new-session:${selectedDeviceId}`, selectedDeviceId, ['sessions']);
        if (!isCurrentOwner()) return;
      });
      if (!isCurrentOwner()) return;
      if (await abortIfDeviceSwitched()) return;
      const goalTaskEffortOptions = goalCustomRouteTaskEffort
        ? { taskEffort: true, taskEffortLevel: goalCustomRouteTaskEffort }
        : undefined;
      const preboundGoalModelGroup = goalRouteId
        ? await bindHostModelGroupSession(maker, sessionId, goalRouteId, goalModelGroupResult, goalTaskEffortOptions)
        : false;
      if (!isCurrentOwner()) return;
      if (await abortIfDeviceSwitched()) return;
      let guardResult: SubmitGuardCatalog = {
        rows: [], providers: [], catalogKnown: false, genAt: getDeviceProvidersGen(guardDeviceId),
      };
      for (let pass = 0; pass < 3; pass += 1) {
        guardResult = await runGuard();
        if (getDeviceProvidersGen(guardDeviceId) === guardResult.genAt) break;
      }
      if (getDeviceProvidersGen(guardDeviceId) !== guardResult.genAt) {
        guardResult = {
          rows: [], providers: [], catalogKnown: false, genAt: getDeviceProvidersGen(guardDeviceId),
        };
      }
      if (!ensureDeviceAlive()) {
        await abortIfDeviceSwitched();
        return;
      }
      if (guardResult.catalogKnown) {
        const rawProviders = getCachedDeviceProviders(guardDeviceId)?.providers ?? [];
        if (!goalModeRouted && rawProviders.length > 0
          && connectedProvidersForAgent(rawProviders, draft.agentKind).length === 0) {
          if (!isCurrentOwner()) return;
          if (!ensureDeviceAlive()) return;
          setGoalError(agentAuthGateHint(draft.agentKind));
          return;
        }
      }
      if (precreatedWorktree) {
        const startedRecorded = await registerPendingPrecreatedWorktree(
          worktreeAccountId,
          {
            sessionId: precreatedWorktree.sessionId,
            deviceId: selectedDeviceId,
            path: precreatedWorktree.path,
            recoveryKey: precreatedWorktree.recoveryKey,
            createdAt: precreatedWorktree.createdAt ?? Date.now(),
            phase: 'session-create-started',
          },
        );
        if (!startedRecorded) {
          await registerPendingPrecreatedWorktree(worktreeAccountId, {
            sessionId: precreatedWorktree.sessionId,
            deviceId: selectedDeviceId,
            path: precreatedWorktree.path,
            recoveryKey: precreatedWorktree.recoveryKey,
            createdAt: precreatedWorktree.createdAt ?? Date.now(),
            phase: 'precreated',
          }).catch(() => undefined);
          setGoalError(t('session.new.worktreeRecoveryStateFailed'));
          return;
        }
        sessionCreateStarted = true;
        for (let pass = 0; pass < 2; pass += 1) {
          if (getDeviceProvidersGen(guardDeviceId) === guardResult.genAt) break;
          guardResult = await runGuard();
          if (getDeviceProvidersGen(guardDeviceId) === guardResult.genAt) break;
        }
        if (getDeviceProvidersGen(guardDeviceId) !== guardResult.genAt) {
          guardResult = {
            rows: [], providers: [], catalogKnown: false, genAt: getDeviceProvidersGen(guardDeviceId),
          };
        }
        if (guardResult.catalogKnown) {
          const rawProviders = getCachedDeviceProviders(guardDeviceId)?.providers ?? [];
          if (!goalModeRouted && rawProviders.length > 0
            && connectedProvidersForAgent(rawProviders, draft.agentKind).length === 0) {
            const pwt = precreatedWorktree;
            const decision = await resolveStartedDowngradeOrCommit({
              downgrade: () => registerPendingPrecreatedWorktree(worktreeAccountId, {
                sessionId: pwt.sessionId,
                deviceId: selectedDeviceId,
                path: pwt.path,
                recoveryKey: pwt.recoveryKey,
                createdAt: pwt.createdAt ?? Date.now(),
                phase: 'precreated',
              }),
              restoreStarted: () => registerPendingPrecreatedWorktree(worktreeAccountId, {
                sessionId: pwt.sessionId,
                deviceId: selectedDeviceId,
                path: pwt.path,
                recoveryKey: pwt.recoveryKey,
                createdAt: pwt.createdAt ?? Date.now(),
                phase: 'session-create-started',
              }),
            });
            if (decision === 'downgraded') {
              setGoalError(agentAuthGateHint(draft.agentKind));
              return;
            }
            for (let pass = 0; pass < 2; pass += 1) {
              guardResult = await runGuard();
              if (!ensureDeviceAlive()) break;
              if (getDeviceProvidersGen(guardDeviceId) === guardResult.genAt) break;
            }
            if (getDeviceProvidersGen(guardDeviceId) !== guardResult.genAt) {
              guardResult = {
                rows: [], providers: [], catalogKnown: false, genAt: getDeviceProvidersGen(guardDeviceId),
              };
            }
          }
        }
        if (!ensureDeviceAlive()) {
          const pwt = precreatedWorktree;
          const decision = await resolveStartedDowngradeOrCommit({
            downgrade: () => registerPendingPrecreatedWorktree(worktreeAccountId, {
              sessionId: pwt.sessionId,
              deviceId: selectedDeviceId,
              path: pwt.path,
              recoveryKey: pwt.recoveryKey,
              createdAt: pwt.createdAt ?? Date.now(),
              phase: 'precreated',
            }),
            restoreStarted: () => registerPendingPrecreatedWorktree(worktreeAccountId, {
              sessionId: pwt.sessionId,
              deviceId: selectedDeviceId,
              path: pwt.path,
              recoveryKey: pwt.recoveryKey,
              createdAt: pwt.createdAt ?? Date.now(),
              phase: 'session-create-started',
            }),
          });
          if (decision === 'downgraded') return;
          for (let pass = 0; pass < 2; pass += 1) {
            guardResult = await runGuard();
            if (getDeviceProvidersGen(guardDeviceId) === guardResult.genAt) break;
          }
          if (getDeviceProvidersGen(guardDeviceId) !== guardResult.genAt) {
            guardResult = {
              rows: [], providers: [], catalogKnown: false, genAt: getDeviceProvidersGen(guardDeviceId),
            };
          }
        }
      }
      applyGuard(guardResult);
      const finalDraft = {
        ...effectiveDraft,
      };
      const createOpts = {
        ...buildRemoteCreateSessionOptions(finalDraft, precreatedWorktree?.originalWorkingDir),
        id: sessionId,
      };
      beginSessionStart(sessionId, goalStartId(sessionId));
      const created = await maker.createSession(createOpts);
      const result = normalizeCreateSessionResult(created);
      if (!result) {
        throw new Error(t('session.new.noSessionIdReturned'));
      }
      if (result.sessionId !== sessionId) {
        throw new Error(t('session.new.sessionIdNotAdopted'));
      }
      sessionClaimed = true;
      if (goalRouteId) {
        await applyHostModelGroupResult(
          maker, result.sessionId, goalRouteId, goalModelGroupResult,
          buildHostModelGroupRouteNote(
            goalModelGroupResult, goalKeptModelName, t, i18nInstance.resolvedLanguage ?? i18nInstance.language,
            (agentDeviceId) => resolveHostModelGroupLocationName(agentDeviceId, {
              remoteAgentCatalogs,
              remotePluginEngines: remotePluginEngines.engines,
              cachedShares: selectedDeviceId ? getCachedProviderShareCatalogs(selectedDeviceId) : undefined,
              devices: deviceOptions,
            }, t),
          ),
          {
            ...goalTaskEffortOptions,
            ...(preboundGoalModelGroup ? { skipBind: true } : {}),
          },
        );
      }
      let collabEnabled = false;
      if (collabDraft) {
        try {
          await enableOrcaTeam(maker, result.sessionId, buildOrcaEnableOptions(
            narrowOrcaWorkerProvider(collabDraft, collabDraft.executionDeviceId
              ? collabDraft.executionDeviceId === collabWorkerDeviceId && collabDeviceProviders.ready ? collabDeviceProviders.providers : null
                    : deviceProviders.ready ? deviceProviders.providers : null,
                ),
            buildDraftWorkerInitialTask(collabDraft.initialTask, input.objective),
          ));
          collabEnabled = true;
        } catch (collabErr) {
          rememberOrcaStartFailure(result.sessionId, describeOrcaError(collabErr, null));
        }
      }
      let goalSetError: string | null = null;
      try {
        await maker.goal.set({ sessionId: result.sessionId, objective: input.objective, ...(input.limits ? { limits: input.limits } : {}) });
      } catch (goalErr) {
        goalSetError = humanizeRemoteError(goalErr);
      }
      if (!isCurrentOwner() || !ensureDeviceAlive()) return;
      await subscribe(`session:${result.sessionId}`, selectedDeviceId, ['sessions', `session:${result.sessionId}`]).catch(() => undefined);
      if (!isCurrentOwner() || !ensureDeviceAlive()) return;
      let session: RemoteSession;
      try {
        if (!isCurrentOwner() || !ensureDeviceAlive()) return;
        session = await maker.getSession(result.sessionId);
        if (!isCurrentOwner() || !ensureDeviceAlive()) return;
      } catch {
        if (!isCurrentOwner() || !ensureDeviceAlive()) return;
        session = sessionFromCreateResult(result, {
          ...finalDraft,
          firstMessage: input.objective,
        });
        if (precreatedWorktree) session.projectDir = precreatedWorktree.originalWorkingDir;
      }
      if (isDefaultDraftSessionTitle(session.title)) {
        const titled = sessionFromCreateResult(result, {
          ...finalDraft,
          firstMessage: input.objective,
        });
        session = { ...session, title: titled.title };
      }
      if (collabEnabled && session.orcaRole !== 'lead') session = { ...session, orcaRole: 'lead' };
      if (!isCurrentOwner() || !ensureDeviceAlive()) return;
      remoteSessionStore.upsertDeviceSession(selectedDeviceId, selectedDeviceName, session);
      if (session.title && !isDefaultDraftSessionTitle(session.title)) {
        remoteSessionStore.setPendingTitlePreview(result.sessionId, session.title);
      }
      if (!isCurrentOwner() || !ensureDeviceAlive()) return;
      await waitForPendingUploads();
      if (!isCurrentOwner() || !ensureDeviceAlive()) return;
      for (const attachment of attachmentsRef.current) {
        discardMobileUploadedAttachment(attachment, { getToken: () => auth.getAccessToken() });
      }
      setAttachments([]);
      setMediaAssetAttachments({});
      setAttachmentPreviews({});
      composerAnnotationsRef.current?.forgetAllAttachments();
      patchDraft({ firstMessage: '' });
      setComposerVoiceHoldArmed(false);
      firstMessageInputRef.current?.blur();
      Keyboard.dismiss();
      const goalDestinationParams = {
        sessionId: result.sessionId,
        deviceId: selectedDeviceId,
        deviceName: selectedDeviceName,
        ...(goalSetError ? {
          goalError: goalSetError,
          goalObjective: input.objective,
          ...(input.limits ? { goalLimits: JSON.stringify(input.limits) } : {}),
        } : {}),
      };
      if (navigation.isFocused()) {
        replaceCreatedSessionRoute(navigation, router, goalDestinationParams);
      }
      handedOff = true;
    } catch (err) {
      cancelSessionStart(sessionId, goalStartId(sessionId));
      if (!isCurrentOwner()) return;
      if (precreatedWorktree && !sessionClaimed && worktreeAccountId) {
        try {
          if (!isCurrentOwner()) return;
          await openLink(selectedDeviceId);
          if (!isCurrentOwner()) return;
          const claimedAfterError = await isExactRemoteSessionClaimed(
            precreatedWorktree.sessionId,
            (id) => maker.getSession(id),
          );
          if (!isCurrentOwner()) return;
          if (claimedAfterError) {
            sessionClaimed = true;
          }
          if (sessionClaimed) {
            setGoalError(humanizeRemoteError(err));
            return;
          }
          if (sessionCreateStarted) {
            setGoalError(t('session.new.worktreeCleanupPending'));
            return;
          }
          if (!isCurrentOwner()) return;
          await withTransientRemoteRetry(async () => {
            if (!isCurrentOwner()) return;
            const discardResult = await maker.worktree.discardPrecreated({
              sessionId: precreatedWorktree!.sessionId,
              recoveryKey: precreatedWorktree!.recoveryKey,
            });
            if (!isCurrentOwner()) return;
            if (!parseDiscardPrecreatedAck(discardResult)) {
              throw new Error('Invalid pre-created worktree discard acknowledgement');
            }
          }, { maxAttempts: 2 });
          if (!isCurrentOwner()) return;
          await forgetPendingPrecreatedWorktree(worktreeAccountId, {
            sessionId: precreatedWorktree.sessionId,
            recoveryKey: precreatedWorktree.recoveryKey,
            ...(precreatedWorktree.createdAt !== undefined
              ? { createdAt: precreatedWorktree.createdAt }
              : {}),
          });
        } catch {
          if (!isCurrentOwner()) return;
          setGoalError(t('session.new.worktreeCleanupPending'));
          return;
        }
      }
      setGoalError(humanizeRemoteError(err, knownMobileDeviceName(deviceAtCreate, selectedDeviceName)));
    } finally {
      if (
        isCurrentOwner()
        && sessionClaimed
        && precreatedWorktree
        && worktreeAccountId
      ) {
        void forgetPendingPrecreatedWorktree(worktreeAccountId, {
          sessionId: precreatedWorktree.sessionId,
          recoveryKey: precreatedWorktree.recoveryKey,
          ...(precreatedWorktree.createdAt !== undefined
            ? { createdAt: precreatedWorktree.createdAt }
            : {}),
        }).catch(() => undefined);
      }
      releasePrecreatedRegistration?.();
      if (!handedOff) {
        creatingRef.current = false;
        setCreating(false);
        setGoalBusy(false);
      }
    }
  }, [
    agentAuthVerdict,
    auth,
    collabDraft,
    collabWorkerDeviceId,
    collabDeviceProviders.providers,
    collabDeviceProviders.ready,
    deviceProviders.ready,
    deviceProviders.providers,
    confirmAgentUnauthenticated,
    draft,
    remoteAgentPick,
    boundByokNeedsReselection,
    pluginEnginePick,
    effectiveModelGroupId,
    effectiveModelGroupName,
    modelGroupDraftEffort,
    activeDraftSourceRouteId,
    activeDraftSourceRoute?.name,
    recoveredPluginRouteId,
    recoveredPluginEffort,
    recoveredPluginPermissionMode,
    capabilities,
    basePillModelSummary,
    remoteAgentCatalogs,
    remotePluginEngines.engines,
    deviceOptions,
    goalBusy,
    hasAttachmentInput,
    leaveForeignOutboxRecovery,
    maker,
    navigation,
    openLink,
    patchDraft,
    router,
    selectedDeviceId,
    selectedDeviceName,
    subscribe,
    t,
    waitForPendingUploads,
    worktreeBranchPreferenceKey,
    worktreeBranchPreferenceSyncKey,
    worktreeCaptionKey,
    worktreeCreateBlocked,
    worktreeApplicable,
    worktreeEligibility,
    worktreeEnabled,
    prepareWorktreeCreateIntent,
    isWorktreeCreateIntentCurrent,
    resolveWorktreeCreateErrorKey,
  ]);

  const create = useCallback(async (lateRefinement?: LateVoiceRefinement, clientId?: string) => {
    const parsed = parseMobileDesktopCommand(firstMessageRef.current, slashCommands);
    if (parsed?.name !== 'goal' || pendingGoalSkillRef.current === 'goal') {
      await createMessageSession(lateRefinement, clientId);
      return;
    }
    if (creatingRef.current || voiceIsBusy || mainCheckoutBusyRef.current || runtimePendingRef.current) return;
    if (attachmentsRef.current.length > 0 || hasAttachmentInput()) {
      setError(t('session.screen.goalCommandAttachments'));
      return;
    }
    const command = parseGoalCommand(parsed.args);
    if (command.action === 'clear') {
      setError(t('session.new.goalCommandNeedsSession'));
      return;
    }
    setGoalError(null);
    setContextSheetView('goal');
    setContextSheetOpen(true);
    if (command.action === 'set') await createGoalSession({ objective: command.objective });
  }, [attachmentsRef, createGoalSession, createMessageSession, hasAttachmentInput, slashCommands, t, voiceIsBusy]);

  return (
    <SafeAreaView edges={paneLayout.persistent
      ? composerDock.enabled ? ['top'] : ['top', 'bottom']
          : composerDock.enabled ? ['left', 'right'] : simpleScreenSafeAreaEdges()} style={styles.safeArea} testID="newSession.screen">
      {Platform.OS === 'ios' && paneLayout.persistent ? (
        <SystemNavigationBack label={t('shared.back')} onPress={handleBack} sidebarToggle={sidebarToggle} />
      ) : Platform.OS === 'ios' ? (
        <>
          <NewSessionHeaderOptions transparent={wallpaperUnderHeader} surface={colors.surface} tint={colors.textPrimary} />
          <Stack.Toolbar placement="left">
            <Stack.Toolbar.Button icon="chevron.backward" accessibilityLabel={t('shared.back')} onPress={handleBack} />
          </Stack.Toolbar>
        </>
      ) : null}
      <ComposerKeyboardAvoidingView
        keyboard={keyboardState}
        bottomInset={safeAreaInsets.bottom}
        enabled={!composerDock.enabled && Platform.OS !== 'android'}
        behavior={keyboardAvoidingBehaviorForPlatform(
          Platform.OS === 'ios' ? 'ios' : Platform.OS === 'android' ? 'android' : 'web',
        )}
        style={[styles.keyboard, wallpaperUnderHeader && { marginTop: headerHeight }]}
      >
        <View style={[styles.screen, paneHeader && styles.paneScreen, composerDock.enabled && { paddingHorizontal: composerGeometry.horizontalInset }]}>
          {Platform.OS !== 'ios' || paneHeader || buildLabel ? (
            <View style={[styles.topBar, paneHeader && styles.paneTopBar]}>
            <View style={styles.topBarLeading}>
            {paneHeader ? (
                <NativeChromeBackButton
              label={t('shared.back')} onPress={handleBack} testID="newSession.backButton"
            />
              ) : Platform.OS !== 'ios' ? (
                <ScreenBackButton
              hitSlop={12}
              onPress={handleBack}
              style={[styles.backButton, readingSurface]}
              testID="newSession.backButton"
            />
              ) : null}
            {sidebarToggle && !systemBack ? (
              <SessionSidebarToggle toggle={sidebarToggle} testID="newSession.sidebarToggle" />
            ) : null}
            </View>
            {buildLabel ? (
              <Text numberOfLines={1} style={styles.buildLabel}><Text style={readingSurface}>{buildLabel}</Text></Text>
            ) : null}
          </View>
          ) : null}

          <View ref={workspacePickerHostRef} collapsable={false} onLayout={measureWorkspacePicker} style={{ flex: 1 }}>
          <ScrollView style={{ flex: 1 }} contentContainerStyle={styles.bottomCluster}
            onScrollBeginDrag={() => setWorkspacePickerOpen(false)}
            keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
            <View style={styles.selectorStack}>
              <View style={styles.deviceSelectorWrap}>
              <NewSessionSelector
                accessibilityLabel={t('session.new.selectControlledDevice')}
                accessibilityRole="button"
                accessibilityState={{
                  disabled: deviceSelectorDisabled || undefined,
                  expanded: devicePickerOpen || undefined,
                }}
                disabled={deviceSelectorDisabled}
                onPress={() => {
                  setWorkspacePickerOpen(false);
                  setModelSheetOpen(false);
                  setAgentPickerOpen(false);
                  setDevicePickerOpen((value) => !value);
                }}
                testID="newSession.deviceSelector"
                label={selectedDeviceLabel}
                disclosure={deviceHasChoices}
              />
              {!nativeSelectionSheet && devicePickerOpen && deviceHasChoices ? (
                <View style={styles.devicePickerPanel} testID="newSession.devicePickerPanel">
                  {deviceOptions.map((option) => {
                    const selected = option.deviceId === selectedDeviceId;
                    return (
                      <Pressable
                        accessibilityLabel={t('session.new.selectDeviceNamed', { name: deviceDisplayName(option.deviceId, option.name, deviceOptions) })}
                        accessibilityRole="button"
                        key={option.deviceId}
                        onPress={() => selectDevice(option)}
                        style={({ pressed }) => [styles.deviceOptionRow, pressed && styles.pressed]}
                        testID="newSession.deviceOption"
                      >
                        <Laptop
                          color={selected ? colors.textPrimary : colors.textTertiary}
                          size={iconSize.action}
                          strokeWidth={iconStroke.thin}
                        />
                        <Text style={styles.deviceOptionText} numberOfLines={1}>
                          {deviceDisplayName(option.deviceId, option.name, deviceOptions)}
                        </Text>
                        {selected ? (
                          <Check color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.medium} />
                        ) : null}
                      </Pressable>
                    );
                  })}
                </View>
              ) : null}
              </View>
              {deviceProviders.unsupported ? (
              <View style={styles.agentSelectorWrap}>
                <NewSessionSelector
                  accessibilityLabel={t('session.new.selectAgent')}
                  accessibilityRole="button"
                  accessibilityState={{ expanded: agentPickerOpen || undefined }}
                  disabled={creating}
                  onPress={() => {
                    setDevicePickerOpen(false);
                    setWorkspacePickerOpen(false);
                    setModelSheetOpen(false);
                    setAgentPickerOpen((value) => !value);
                  }}
                  testID="newSession.agentSelector"
                  label={agentLabel}
                  icon={
                    <MobileVendorIcon vendor={mobileAgentVendor(draft.agentKind)} size={iconSize.lg} />
                  }
                />
                {agentPickerOpen ? (
                  <View style={styles.agentPickerPanel} testID="newSession.agentPickerPanel">
                    {availableNewSessionAgentOptions(availableAgentKinds).map((option) => {
                      const selected = draft.agentKind === option.kind;
                      return (
                        <Pressable
                          accessibilityLabel={t('session.new.switchToAgent', { label: option.label })}
                          accessibilityRole="button"
                          accessibilityState={{ selected }}
                          disabled={creating}
                          key={option.kind}
                          onPress={() => switchAgent(option.kind)}
                          style={({ pressed }) => [styles.agentOptionRow, pressed && styles.pressed]}
                          testID="newSession.agentOption"
                        >
                          <MobileVendorIcon
                            vendor={mobileAgentVendor(option.kind)}
                            size={iconSize.action}
                          />
                          <Text style={styles.agentOptionText} numberOfLines={1}>{option.label}</Text>
                          {selected ? (
                            <Check color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.medium} />
                          ) : null}
                        </Pressable>
                      );
                    })}
                  </View>
                ) : null}
              </View>
              ) : null}
              <View ref={workspacePickerAnchorRef} collapsable={false} onLayout={measureWorkspacePicker} style={styles.workspaceSelectorWrap}>
                <NewSessionSelector
                  accessibilityLabel={t('session.new.selectWorkspace')}
                  accessibilityRole="button"
                  accessibilityState={{ expanded: workspacePickerOpen || undefined }}
                  disabled={creating}
                  onPress={() => {
                    setDevicePickerOpen(false);
                    setModelSheetOpen(false);
                    setAgentPickerOpen(false);
                    setWorkspacePickerOpen((value) => !value);
                  }}
                  testID="newSession.workspaceSelector"
                  label={workspaceLabel}
                  icon={
                    draft.workspaceKind === 'project' && draft.workingDir && selectedDeviceId
                      ? <ProjectPickerIcon deviceId={selectedDeviceId} workingDir={draft.workingDir} title={workspaceLabel} size={iconSize.action} />
                      : <WorkspaceIcon color={colors.textTertiary} size={iconSize.lg} strokeWidth={iconStroke.thin} />
                  }
                />
              </View>
              {selectedDeviceId ? (
                <ProjectImportBanner deviceId={selectedDeviceId} />
              ) : null}
              {worktreeRowVisible ? (
                <View style={styles.worktreeToggleWrap}>
                  <View style={styles.worktreeControlTouchWrap}>
                    <View style={styles.worktreeControl} testID="newSession.branchWorktreeControl">
                      <View
                        pointerEvents="none"
                        style={[
                          styles.worktreeControlBackground,
                          worktreeChecked && styles.worktreeControlChecked,
                        ]}
                      />
                      <Pressable
                        accessibilityLabel={
                          branchSelectsWorktreeSource
                            ? t('session.new.selectWorktreeBranchA11y', {
                                branch: displayedWorktreeBranch.replace(/^refs\/remotes\//, ''),
                              })
                            : `${t('session.checkout.switchBranchTitle')}, ${displayedWorktreeBranch.replace(/^refs\/remotes\//, '')}`
                        }
                        accessibilityRole="button"
                        accessibilityState={{
                          busy: Boolean(worktreeBranchPreferenceSaving || mainCheckoutBusy),
                          disabled: worktreeBranchDisabled || undefined,
                          expanded: worktreeBranchSheetVisible || undefined,
                        }}
                        disabled={worktreeBranchDisabled}
                        onPress={openWorktreeBranchPicker}
                        style={({ pressed }) => [
                          styles.worktreeBranchSegment,
                          pressed && styles.pressed,
                          worktreeBranchDisabled && styles.disabled,
                        ]}
                        testID="newSession.worktreeBranchPicker"
                      >
                        <GitBranch
                          color={worktreeChecked ? colors.textPrimary : colors.textTertiary}
                          size={iconSize.sm}
                          strokeWidth={iconStroke.regular}
                        />
                        <Text style={styles.worktreeBranchLabel} numberOfLines={1}>
                          {displayedWorktreeBranch.replace(/^refs\/remotes\//, '')}
                        </Text>
                        {worktreeCheckout.busy || pendingCheckoutHandoff ? (
                          <ActivityIndicator color={colors.textTertiary} size="small" />
                        ) : !worktreeBranchDisabled ? (
                          <ChevronDown
                            color={colors.textTertiary}
                            size={iconSize.xs}
                            strokeWidth={iconStroke.regular}
                          />
                        ) : null}
                      </Pressable>
                      <View style={styles.worktreeControlDivider} />
                      <Pressable
                        accessibilityLabel={t('session.new.useWorktree')}
                        accessibilityRole="checkbox"
                        accessibilityState={{
                          checked: worktreeChecked,
                          disabled: worktreeToggleEffectiveDisabled || undefined,
                        }}
                        disabled={worktreeToggleEffectiveDisabled}
                        onPress={toggleWorktree}
                        style={({ pressed }) => [
                          styles.worktreeToggleRow,
                          pressed && styles.pressed,
                          worktreeToggleEffectiveDisabled && styles.disabled,
                        ]}
                        testID="newSession.worktreeToggle"
                      >
                        <View style={[
                          styles.worktreeCheckbox,
                          worktreeChecked && styles.worktreeCheckboxChecked,
                        ]}>
                          {worktreeChecked ? (
                            <Check color={colors.ctaText} size={iconSize.xs} strokeWidth={iconStroke.bold} />
                          ) : null}
                        </View>
                        <Text style={styles.worktreeToggleLabel} numberOfLines={1}>
                          {t('session.new.worktreeShortLabel')}
                        </Text>
                      </Pressable>
                    </View>
                  </View>
                  {worktreeControlCaptionKey ? (
                    <Text style={[styles.worktreeCaption, readingSurface]} testID="newSession.worktreeCaption">
                      {t(worktreeControlCaptionKey)}
                    </Text>
                  ) : null}
                  {!worktreeChecked && worktreeCheckout.errorMessage ? (
                    <Text
                      accessibilityLiveRegion="polite"
                      style={[styles.worktreeCheckoutErrorCaption, readingSurface]}
                      testID="newSession.checkoutErrorCaption"
                    >
                      {worktreeCheckout.errorMessage}
                    </Text>
                  ) : !worktreeChecked && worktreeCheckout.notice ? (
                    <View style={[styles.worktreeCheckoutNoticeCard, readingSurface]} testID="newSession.checkoutNoticeRow">
                      <View style={styles.worktreeCheckoutNoticeTop}>
                        <Text
                          accessibilityLiveRegion="polite"
                          style={styles.worktreeCheckoutNoticeText}
                        >
                          {worktreeCheckout.notice.message}
                        </Text>
                        <Pressable
                          accessibilityLabel={t('session.tail.dismissNotice')}
                          accessibilityRole="button"
                          hitSlop={10}
                          onPress={worktreeCheckout.dismissNotice}
                          style={({ pressed }) => [styles.worktreeCheckoutDismissBtn, pressed && styles.pressed]}
                          testID="newSession.checkoutNoticeDismiss"
                        >
                          <X color={colors.textTertiary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
                        </Pressable>
                      </View>
                      {worktreeCheckout.notice.undoReceiptId ? (
                        <View style={styles.worktreeCheckoutNoticeActions}>
                          <Pressable
                            accessibilityLabel={t('session.checkout.undo')}
                            accessibilityRole="button"
                            accessibilityState={{
                              disabled: worktreeCheckout.busy || undefined,
                              busy: Boolean(worktreeCheckout.busy),
                            }}
                            disabled={worktreeCheckout.busy}
                            hitSlop={8}
                            onPress={() => void worktreeCheckout.undo(worktreeCheckout.notice!.undoReceiptId!)}
                            style={({ pressed }) => [
                              styles.worktreeCheckoutUndoBtn,
                              worktreeCheckout.busy && styles.disabled,
                              pressed && styles.pressed,
                            ]}
                            testID="newSession.checkoutNoticeUndo"
                          >
                            {worktreeCheckout.busy ? (
                              <ActivityIndicator color={colors.textPrimary} size="small" />
                            ) : (
                              <RotateCcw color={colors.textPrimary} size={iconSize.xs} strokeWidth={iconStroke.regular} />
                            )}
                            <Text style={styles.worktreeCheckoutUndoText}>{t('session.checkout.undo')}</Text>
                          </Pressable>
                        </View>
                      ) : null}
                    </View>
                  ) : null}
                </View>
              ) : (
                <View style={styles.worktreeSlotPlaceholder} testID="newSession.worktreeSlot" />
              )}
            </View>

            {!nativeSelectionSheet && browseOpen ? (
              <View style={styles.browsePanel} testID="newSession.remoteBrowsePanel">
                <View style={styles.browseHeader}>
                  <Text style={styles.browsePath} numberOfLines={1} testID="newSession.remoteBrowseCurrentPath">
                    {browsePath || t('session.new.readingRemoteDir')}
                  </Text>
                  {browseLoading ? (
                      <ActivityIndicator color={colors.textSecondary} size="small" />
                    ) : null}
                </View>
                {workspaceQuickPicks.length > 0 ? (
                  <ScrollView
                    horizontal
                    contentContainerStyle={styles.workspaceQuickPickRow}
                    keyboardShouldPersistTaps="handled"
                    showsHorizontalScrollIndicator={false}
                  >
                    {workspaceQuickPicks.map((workspace) => (
                      <Pressable
                        accessibilityLabel={t('session.new.selectProjectNamed', { title: workspace.title })}
                        accessibilityRole="button"
                        disabled={creating}
                        key={workspace.workingDir}
                        onPress={() => chooseWorkingDir(workspace.workingDir)}
                        style={({ pressed }) => [styles.workspaceQuickPick, pressed && styles.pressed]}
                        testID="newSession.workspaceQuickPick"
                      >
                        <Text style={styles.workspaceQuickPickText} numberOfLines={1}>{workspace.title}</Text>
                      </Pressable>
                    ))}
                  </ScrollView>
                ) : null}
                <View style={styles.browseActions} testID="newSession.remoteBrowseActions">
                  <Pressable
                    accessibilityLabel={t('session.new.goParentDir')}
                    accessibilityRole="button"
                    disabled={!browseParent || browseLoading}
                    onPress={() => browseParent && void loadBrowsePath(browseParent)}
                    style={({ pressed }) => [
                      styles.browseActionButton,
                      (!browseParent || browseLoading) && styles.disabled,
                      pressed && styles.pressed,
                    ]}
                    testID="newSession.remoteBrowseParentButton"
                  >
                    <Text style={styles.browseActionText}>{t('session.new.parentDir')}</Text>
                  </Pressable>
                  <Pressable
                    accessibilityLabel={t('session.new.useCurrentRemoteDir')}
                    accessibilityRole="button"
                    disabled={!browsePath || browseLoading}
                    onPress={() => browsePath && chooseWorkingDir(browsePath)}
                    style={({ pressed }) => [
                      styles.browseActionButton,
                      (!browsePath || browseLoading) && styles.disabled,
                      pressed && styles.pressed,
                    ]}
                    testID="newSession.remoteBrowseSelectCurrent"
                  >
                    <Text style={styles.browseActionText}>{t('session.new.useCurrent')}</Text>
                  </Pressable>
                </View>
                {browseDrives.length > 0 ? (
                  <View style={styles.browseDriveRow} testID="newSession.remoteBrowseDrives">
                    <Text style={styles.browseDriveLabel}>{t('session.new.drive')}</Text>
                    <ScrollView
                      horizontal
                      contentContainerStyle={styles.browseDriveOptions}
                      keyboardShouldPersistTaps="handled"
                      showsHorizontalScrollIndicator={false}
                    >
                      {browseDrives.map((drive) => (
                        <Pressable
                          accessibilityLabel={t('session.new.switchToDrive', { name: drive.name })}
                          accessibilityRole="button"
                          accessibilityState={{ selected: drive.current, disabled: browseLoading || drive.current }}
                          disabled={browseLoading || drive.current}
                          key={drive.path}
                          onPress={() => void loadBrowsePath(drive.path)}
                          style={({ pressed }) => [
                            styles.browseDriveHit,
                            browseLoading && !drive.current && styles.disabled,
                            pressed && styles.pressed,
                          ]}
                          testID="newSession.remoteBrowseDriveOption"
                        >
                          <View style={[styles.browseActionButton, drive.current && styles.browseDriveCurrent]}>
                            <Text style={[styles.browseActionText, drive.current && styles.browseDriveCurrentText]}>
                              {drive.name}
                            </Text>
                          </View>
                        </Pressable>
                      ))}
                    </ScrollView>
                  </View>
                ) : null}
                <Pressable
                  accessibilityLabel={newSessionText('showHiddenDirectories')}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: showHiddenDirectories, disabled: creating || undefined }}
                  disabled={creating}
                  onPress={() => setShowHiddenDirectories((value) => !value)}
                  style={({ pressed }) => [
                    styles.browseHiddenToggle,
                    pressed && styles.pressed,
                    creating && styles.disabled,
                  ]}
                  testID="newSession.remoteBrowseShowHidden"
                >
                  <View style={[
                    styles.browseCheckbox,
                    showHiddenDirectories && styles.browseCheckboxChecked,
                  ]}>
                    {showHiddenDirectories ? (
                      <Check color={colors.ctaText} size={iconSize.xs} strokeWidth={iconStroke.bold} />
                    ) : null}
                  </View>
                  <Text style={styles.browseHiddenLabel}>
                    {newSessionText('showHiddenDirectories')}
                  </Text>
                </Pressable>
                {browseError ? <ErrorNotice message={browseError} /> : null}
                <FlatList
                  style={styles.browseList}
                  contentContainerStyle={styles.browseListContent}
                  data={visibleBrowseEntries}
                  keyExtractor={(entry) => entry.path}
                  renderItem={({ item }) => (
                    <RemoteDirectoryRow
                      disabled={creating || browseLoading}
                      entry={item}
                      onEnter={() => void loadBrowsePath(item.path)}
                      onSelect={() => chooseWorkingDir(item.path)}
                    />
                  )}
                  nestedScrollEnabled
                  keyboardShouldPersistTaps="handled"
                  showsVerticalScrollIndicator
                  ListEmptyComponent={(!browseLoading && !browseError ? (
                    <Text style={styles.hint}>{newSessionText('emptyDirectory')}</Text>
                  ) : null) ?? undefined}
                />
              </View>
            ) : null}

            {error ? (
              <ErrorNotice message={describeNewSessionError(error)} />
            ) : null}
            {!error && agentAuthVerdict === 'unauthenticated' ? (
              <Text style={[styles.errorText, readingSurface]} testID="newSession.agentAuthGateHint">
                {agentAuthGateHint(draft.agentKind)}
              </Text>
            ) : null}

          </ScrollView>
            <View style={[styles.composerCard, {
              maxHeight: composerCardMaxHeight,
              paddingBottom: composerDock.enabled ? 0 : spacing.md,
            }]} testID="newSession.composer">
              <PluginUiEnablePrompt deviceId={selectedDeviceId || undefined} deviceName={selectedDeviceLabel}
                online={deviceLinkStatus === 'online' && !!selectedDeviceId && getPresenceAvailability(selectedDeviceId) !== false}
                active={isShareTargetFocused && !creating} />
              <NewSessionComposerPalette
                store={firstMessageStore}
                selectedDeviceId={selectedDeviceId}
                draftAgentKind={draft.agentKind}
                workspaceKind={draft.workspaceKind}
                workingDir={draft.workingDir}
                activePluginEngine={activePluginEngine}
                creating={creating}
                maker={maker}
                openLink={openLink}
                pendingGoalSkillRef={pendingGoalSkillRef}
                onSlashCommandsChange={handleSlashCommandsChange}
                selectComposerPlugin={selectComposerPlugin}
                selectSlashCommand={selectSlashCommand}
                selectAtResource={selectAtResource}
              />
              {attachmentError ? (
                <Text numberOfLines={COMPOSER_ATTACHMENT_ERROR_MAX_LINES} style={styles.errorText} testID="newSession.attachmentStatus">
                  {attachmentError}
                </Text>
              ) : null}
              <SlowSendNotice startedAt={creating ? createStartedAt : null} phase="preparing" />
              <NewSessionComposerInput
                store={firstMessageStore}
                selectedDraft={selectedDraft}
                draftContent={draftContent}
                creationPending={creationPending}
                pendingModelHint={pendingModelHint}
                incomingSharePending={incomingSharePending}
                creating={creating}
                showCreateProgress={creating && !(goalBusy && contextSheetOpen && contextSheetView === 'goal')}
                worktreeCreateBlocked={worktreeCreateBlocked}
                worktreeBranchPreferenceSaving={worktreeBranchPreferenceSaving}
                worktreeControlCaptionKey={worktreeControlCaptionKey}
                mainCheckoutBusy={mainCheckoutBusy}
                attachmentsCount={attachments.length}
                hasAttachmentError={attachmentError !== null}
                pendingUploadsCount={pendingUploads.length}
                voiceStartPending={voiceStartPending}
                voiceState={voiceState}
                voiceError={voiceError}
                voiceSpeakerFiltered={voiceSpeakerFiltered}
                onKeyboardVoice={onKeyboardVoice}
                keyboardVoiceEnabled={pluginScreenFocused && !!selectedDeviceId && !creating && voiceUiAvailable}
                voiceUiAvailable={voiceUiAvailable}
                voiceIsListening={voiceIsListening}
                voiceIsProcessing={voiceIsProcessing}
                voiceIsBusy={voiceIsBusy}
                canOpenVoiceSettings={canOpenVoiceSettings}
                canRetryVoice={failedVoiceRetry.canRetry}
                retryFailedVoiceRecording={retryFailedVoiceRecording}
                openVoiceSettings={openVoiceSettings}
                toggleVoiceRecording={toggleVoiceRecording}
                handleVoiceButtonPressIn={handleVoiceButtonPressIn}
                cancelVoiceForDeviceSwitch={cancelVoiceForDeviceSwitch}
                finishVoiceRecording={finishVoiceRecording}
                voiceStartedOnPressInRef={voiceStartedOnPressInRef}
                voiceStopGestureSelectionGuardRef={voiceStopGestureSelectionGuardRef}
                voicePendingSelectionEchoesRef={voicePendingSelectionEchoesRef}
                voiceSelectionInput={voiceSelectionInput}
                composerVoiceHoldArmed={composerVoiceHoldArmed}
                setComposerVoiceHoldArmed={setComposerVoiceHoldArmed}
                composerImageHoldActive={composerImageHoldActive}
                collapseComposerImages={collapseComposerImages}
                modelSheetOpen={modelSheetOpen}
                permissionSheetOpen={permissionSheetOpen}
                visualFocusComposer={visualFocusComposer}
                entryTransitionId={entryMorph?.id}
                composerDockEnabled={composerDock.enabled}
                composerDockPillHeight={composerDock.pillHeight}
                composerPillOpen={composerPillOpen}
                composerCardMaxHeight={composerCardMaxHeight}
                keyboardState={keyboardState}
                windowHeight={windowDimensions.height}
                screenWidth={windowDimensions.width}
                firstMessageInputRef={firstMessageInputRef}
                firstMessageSelectionRef={firstMessageSelectionRef}
                holdToTalkCreatePendingRef={holdToTalkCreatePendingRef}
                handleHoldToTalkStart={handleHoldToTalkStart}
                handleHoldToTalkAction={handleHoldToTalkAction}
                voiceDraftSnapshotRef={holdToTalkDraftSnapshotRef}
                openVoiceOverlayRef={openVoiceOverlayRef}
                voiceOverlayAvailableRef={voiceOverlayAvailableRef}
                holdToTalkHybridDriver={holdToTalkHybridDriver}
                create={create}
                isShareTargetFocused={isShareTargetFocused}
                accessoryAbove={attachments.length > 0 || pendingUploads.length > 0 || pastePlaceholderCount > 0 ? renderComposerAttachmentTray() : null}
                leading={renderComposerCompactLeading()}
                toolbarLeft={renderComposerToolbarLeft()}
                addPastedImageAttachments={addPastedImageAttachments}
                beginPastePlaceholders={beginPastePlaceholders}
                failPastePlaceholders={failPastePlaceholders}
              />
            </View>
          {composerDock.enabled ? (
            <DockKeyboardBottomSpacer active={pluginScreenFocused} restingBottom={composerDock.restingBottom} keyboardGap={composerDock.keyboardGap} />
          ) : <KeyboardSpacer active={pluginScreenFocused} bottomInset={safeAreaInsets.bottom} />}
          {!nativeSelectionSheet && workspacePickerOpen && workspacePickerFrame ? (
            <View style={[styles.workspacePickerPanel, workspacePickerFrame]} testID="newSession.workspacePickerPanel">
              <ScrollView
                nestedScrollEnabled
                keyboardShouldPersistTaps="handled"
                showsVerticalScrollIndicator
                style={styles.workspaceProjectList}
              >
              <Pressable
                accessibilityLabel={t('session.new.dialogueNoProject')}
                accessibilityRole="button"
                accessibilityState={{ selected: draft.workspaceKind === 'dialogue' }}
                onPress={selectDialogueWorkspace}
                style={({ pressed }) => [styles.workspaceOptionRow, pressed && styles.pressed]}
                testID="newSession.workspaceDialogueOption"
              >
                <MessageCircle color={colors.textSecondary} size={iconSize.action} strokeWidth={iconStroke.regular} />
                <Text style={styles.workspaceOptionText} numberOfLines={1}>{t('session.new.workspaceDialogue')}</Text>
                {draft.workspaceKind === 'dialogue' ? (
                  <Check color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.medium} />
                ) : null}
              </Pressable>
              <View style={styles.workspacePickerDivider} />
              {recentWorkspaces.length > 0 ? (
                <View>
                  {recentWorkspaces.map((workspace) => {
                    const selected = draft.workspaceKind === 'project'
                      && workspacePathsEqual(draft.workingDir, workspace.workingDir);
                    return (
                      <Pressable
                        accessibilityLabel={t('session.new.selectProjectNamed', { title: workspace.title })}
                        accessibilityRole="button"
                        accessibilityState={{ selected }}
                        disabled={creating}
                        key={workspace.workingDir}
                        onPress={() => selectRecentProject(workspace.workingDir)}
                        style={({ pressed }) => [styles.workspaceProjectRow, pressed && styles.pressed]}
                        testID="newSession.workspaceProjectOption"
                      >
                        <Folder color={colors.textSecondary} size={iconSize.action} strokeWidth={iconStroke.regular} />
                        <View style={styles.workspaceProjectText}>
                          <Text style={styles.workspaceProjectTitle} numberOfLines={1}>{workspace.title}</Text>
                          <Text style={styles.workspaceProjectPath} numberOfLines={1}>{workspace.workingDir}</Text>
                        </View>
                        {selected ? (
                          <Check color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.medium} />
                        ) : null}
                      </Pressable>
                    );
                  })}
                </View>
              ) : (
                <Text style={styles.workspaceEmptyText}>{t('session.new.noProjects')}</Text>
              )}
              {registeredProjects.incomplete ? (
                <ProjectListIncompleteNotice
                  refreshing={registeredProjects.refreshing}
                  onRetry={registeredProjects.retry}
                />
              ) : null}
              <View style={styles.workspaceDivider} />
              <Pressable
                accessibilityLabel={t('settings.projectInfo.createTitle')}
                accessibilityRole="button"
                disabled={creating}
                onPress={() => { setWorkspacePickerOpen(false); if ((projectInfo?.settingsVersion ?? 0) >= 6) setCreateProjectOpen(true); else openProjectBrowse(); }}
                style={({ pressed }) => [styles.workspaceOptionRow, pressed && styles.pressed]}
                testID="newSession.workspaceBrowseOption"
              >
                <FolderPlus color={colors.textSecondary} size={iconSize.action} strokeWidth={iconStroke.regular} />
                <Text style={styles.workspaceOptionText} numberOfLines={1}>{t('settings.projectInfo.createTitle')}</Text>
              </Pressable>
              </ScrollView>
            </View>
          ) : null}
          </View>
        </View>
      </ComposerKeyboardAvoidingView>
      <ContextSheet
        media={contextSheetView === 'main' && contextSheetMediaLibraryEnabled ? (
            <RecentPhotosStrip
              busyAssetIds={uploadingMediaAssetIds}
              disabled={creating}
              enabled={contextSheetOpen}
              onToggleAsset={toggleMediaAssetAttachment}
              selection={mediaSelection}
              selectedAssetIds={selectedMediaAssetIds}
              testID="newSession.contextSheetPhotos"
            />
          ) : null}
        error={contextSheetView === 'main' ? attachmentError : null}
        keyboardAvoidingBehavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        onBack={contextSheetView !== 'main' ? () => setContextSheetView('main') : undefined}
        onClose={() => setContextSheetOpen(false)}
        footer={contextSheetView === 'collab' ? (
          <ContextSheetFooterButton
            disabled={!collabForm.valid || collabEntryStatus !== 'ready' || creating}
            label={t('session.collab.draftSubmit')}
            onPress={() => {
              collabForm.remember(collabForm.submission);
              collabDraftTargetRef.current = collabTargetKey;
              setCollabDraft(collabForm.submission);
              editRecoveredDraft({ collabDraft: collabForm.submission });
              setContextSheetView('main');
              setContextSheetOpen(false);
            }}
            testID="newSession.collabDraftSubmit"
          />
        ) : contextSheetView === 'main' && contextSheetMediaLibraryEnabled && mediaSelection.assets.length > 0 ? (
          <ContextSheetMediaAddButton
            disabled={creating}
            onAddAssets={addMediaAssetAttachments}
            selection={mediaSelection}
            testID="newSession.contextSheetAddPhotosButton"
          />
        ) : undefined}
        testID="newSession.contextSheet"
        title={contextSheetView === 'goal'
          ? t('session.common.goalMode')
          : contextSheetView === 'collab'
            ? t('session.collab.enableTitle')
            : t('session.common.context')}
        visible={contextSheetOpen}
      >
        {contextSheetView === 'main' ? (
          <>

            <ContextSheetGroup label={Platform.OS === 'ios' && contextSheetMediaLibraryEnabled ? '' : t('session.common.groupAdd')}>
              <ContextSheetRow
                disabled={creating}
                icon={<Image color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.regular} />}
                label={t('session.common.photosAndVideos')}
                onPress={() => void addLocalImageAttachments('library')}
                dismissBeforePress
                  testID="newSession.contextSheetPhotoRow"
              />
              <ContextSheetRow
                disabled={creating}
                icon={<Camera color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.regular} />}
                label={t('session.common.takePhoto')}
                onPress={() => void addLocalImageAttachments('camera')}
                dismissBeforePress
                  testID="newSession.contextSheetCameraRow"
              />
              <ContextSheetRow
                disabled={creating}
                icon={<Folder color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.regular} />}
                label={t('session.common.file')}
                onPress={() => void addLocalFileAttachment()}
                dismissBeforePress
                  testID="newSession.contextSheetFileRow"
              />
            </ContextSheetGroup>
<ContextSheetGroup label={t('session.common.groupMode')}>
              {planModeSupported ? (
                <ContextSheetRow
                  disabled={creating}
                  icon={<ListTodo color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.regular} />}
                  label={t('session.common.planMode')}
                  onPress={() => {
                    togglePlanMode(!planModeOn);
                    setContextSheetOpen(false);
                  }}
                  testID="newSession.contextSheetPlanRow"
                  trailing={planModeOn ? (
                      <Check color={colors.textPrimary} size={iconSize.md} strokeWidth={iconStroke.bold} />
                    ) : null}
                  trailingSize={iconSize.md}
                />
              ) : null}
              <ContextSheetRow
                disabled={creating}
                icon={<Target color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.regular} />}
                label={t('session.common.goalMode')}
                onPress={() => setContextSheetView('goal')}
                testID="newSession.contextSheetGoalRow"
                trailing="chevron"
              />
              {collabEligible ? (
                <ContextSheetRow
                  accessibilityHint={orcaCollabEntryHint(collabEntryStatus) ?? undefined}
                  disabled={creating}
                  icon={<UsersRound color={colors.textPrimary} size={iconSize.lg} strokeWidth={iconStroke.regular} />}
                  label={t('session.collab.modeLabel')}
                  onPress={openCollabDraftForm}
                  testID="newSession.contextSheetCollabRow"
                  trailing={collabDraft ? (
                    <>
                      <Text style={{ color: colors.textTertiary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption }}>
                        {t('session.collab.enabled')}
                      </Text>
                      <ChevronRight color={colors.textTertiary} size={iconSize.md} strokeWidth={iconStroke.regular} />
                    </>
                  ) : (
                      "chevron"
                    )
                  }
                />
              ) : null}
            </ContextSheetGroup>
            <ContextSheetPlugins
              disabled={creating}
              onOpen={openPluginPalette}
              testID="newSession.contextSheetPlugins"
            />
          </>
        ) : contextSheetView === 'collab' ? (
          <>
            <OrcaWorkerFormView
              agents={collabForm.agents}
              deviceId={selectedDeviceId}
              executionDevices={collabForm.executionDevices}
              executionDevicesLoading={collabForm.executionDevicesLoading}
              executionDevicesError={collabForm.executionDevicesError}
              busy={creating}
              customRoleMode={collabForm.customRoleMode}
              description={t('session.collab.enableHint')}
              form={collabForm.form}
              notice={orcaCollabEntryHint(collabEntryStatus)}
              onAgentChange={collabForm.changeAgent}
              onChange={collabForm.patch}
              onPermissionChange={(mode) => void collabForm.changePermission(mode)}
              permissionPreference={collabForm.permissionPreference}
              onRestoreDefaultPermission={() => void collabForm.restoreDefaultPermission()}
              onRemoveRole={collabForm.removeRole}
              onSelectRole={collabForm.selectRole}
              roles={collabForm.roles}
              rolesEditable={collabForm.rolesEditable}
              onPickModel={collabForm.modelPicker.openPicker}
              onPickDirectory={collabForm.directoryPicker.openPicker}
            />
            {collabDraft ? (
              <ContextSheetGroup label="">
                <ContextSheetRow
                  destructive
                  icon={<X color={colors.destructive} size={iconSize.lg} strokeWidth={iconStroke.regular} />}
                  label={t('session.collab.draftRemove')}
                  onPress={() => {
                    removeCollabDraft();
                    setContextSheetView('main');
                  }}
                  testID="newSession.collabDraftRemove"
                />
              </ContextSheetGroup>
            ) : null}
          </>
        ) : (
          <NewSessionGoalSheetForm
            store={firstMessageStore}
            slashCommands={slashCommands}
            pendingGoalSkillRef={pendingGoalSkillRef}
            busy={goalBusy}
            disabled={worktreeCreateBlocked || creationPending || mainCheckoutBusy}
            disabledHint={creationPending
              ? goalPendingHint
              : worktreeCreateBlocked && worktreeControlCaptionKey
                ? t(worktreeControlCaptionKey)
                : undefined}
            error={goalError}
            onSetGoal={(input) => void createGoalSession(input)}
          />
        )}
      </ContextSheet>
      <OrcaWorkerDirectoryPicker picker={collabForm.directoryPicker}
        deviceId={collabForm.form.executionDeviceId} workingDir={collabForm.form.remoteDir} mode={collabForm.form.remoteDirMode} />
      {createProjectOpen && selectedDeviceId && (
        <ProjectSettingsSheet create deviceId={selectedDeviceId} projectKey="local:"
          title="" directory="" visible onClose={() => setCreateProjectOpen(false)}
          onImportStarted={(job) => {
            pendingImportRef.current = { deviceId: selectedDeviceId, importId: job.id };
          }}
          onCreated={(path) => {
            selectRecentProject(path);
            registeredProjects.refresh();
          }} />
      )}
      {nativeSelectionSheet ? (
        <NewTaskSelectionSheet
        page={browseOpen ? 'directory' : devicePickerOpen ? 'device' : workspacePickerOpen ? 'workspace' : null}
        busy={creating || voiceIsProcessing}
        devices={deviceOptions}
        selectedDeviceId={selectedDeviceId}
        workspaces={recentWorkspaces}
        workspaceListIncomplete={registeredProjects.incomplete}
        workspaceListRefreshing={registeredProjects.refreshing}
        onRetryWorkspaceList={registeredProjects.retry}
        workspaceKind={draft.workspaceKind}
        workingDir={draft.workingDir}
        path={browsePath}
        parent={browseParent}
        drives={browseDrives}
        entries={visibleBrowseEntries}
        loading={browseLoading}
        error={browseError}
        showHidden={showHiddenDirectories}
        onClose={() => { setDevicePickerOpen(false); setWorkspacePickerOpen(false); setBrowseOpen(false); }}
        onBack={() => { setBrowseOpen(false); setWorkspacePickerOpen(true); }}
        onDevice={(id) => { const option = deviceOptions.find(
              (device) => device.deviceId === id); if (option && !deviceSelectorDisabled) selectDevice(option); }}
        onDialogue={selectDialogueWorkspace}
        onProject={selectRecentProject}
        onRemoveWorkspace={handleRemoveRecentWorkspace}
        browseLabel={t('settings.projectInfo.createTitle')}
        onBrowse={() => { if ((projectInfo?.settingsVersion ?? 0) >= 6) { createProjectPending.current = true; setWorkspacePickerOpen(false); } else openProjectBrowse(); }}
        onClosed={() => {
          if (createProjectPending.current) {
            createProjectPending.current = false;
            setCreateProjectOpen(true);
          }
        }}
        onEnter={(path) => void loadBrowsePath(path)}
        onChoose={chooseWorkingDir}
        onShowHidden={setShowHiddenDirectories}
      />
      ) : null}
      <WorktreeBranchSheet
        visible={worktreeBranchSheetVisible}
        onClose={() => setWorktreeBranchSheetOpen(false)}
        onClosed={() => {
          const pending = pendingCheckoutBranchRef.current;
          pendingCheckoutBranchRef.current = null;
          setPendingCheckoutHandoff(false);
          if (
            pending
            && !creatingRef.current
            && !worktreeChecked
            && worktreeHostSupportsCheckout
            && pending.deviceId === selectedDeviceId
            && pending.baseRepo === worktreeBranchBaseRepo
          ) {
            void worktreeCheckout.pick(pending.branch);
          }
        }}
        heights={permissionSheetHeights}
        snap={worktreeBranchSheetSnap}
        onSnapChange={setWorktreeBranchSheetSnap}
        bottomInset={safeAreaInsets.bottom}
        worktreeEnabled={worktreeChecked}
        creationMode={worktreeChecked && worktreeCanDefer ? {
          onDemand: worktreeOnDemand,
          disabled: worktreeToggleEffectiveDisabled,
          onChange: selectWorktreeMode,
          hint: [
            worktreeOnDemand ? t('session.new.onDemandHint') : t('session.new.immediateHint'),
            !worktreeOnDemand && worktreeProbe?.recommendOnDemand ? t('session.new.slowProjectHint') : null,
          ].filter(Boolean).join('\n'),
        } : undefined}
        supportsCheckout={worktreeHostSupportsCheckout}
        activeBranch={displayedWorktreeBranch}
        remoteDefaultBranch={worktreeBranchListMatchesTarget ? worktreeBranchList?.remoteDefaultBranch : undefined}
        remoteBranches={worktreeBranchListMatchesTarget && branchSelectsWorktreeSource ? worktreeBranchList.remoteBranches : undefined}
        branches={worktreeBranchListMatchesTarget ? worktreeBranchList.branches : []}
        loading={Boolean(worktreeBranchList?.loading)}
        failed={Boolean(worktreeBranchList?.failed)}
        disabled={creating || pendingCheckoutHandoff}
        canUseWorktree={!worktreeToggleEffectiveDisabled && !worktreeChecked && !worktreeCheckout.busy}
        sync={worktreeBranchSync}
        checkout={worktreeCheckout}
        onRetryBranches={() => loadWorktreeBranches(true)}
        onSelectBranch={(branch) => {
          if (worktreeChecked || !worktreeHostSupportsCheckout) {
            selectWorktreeSourceBranch(branch);
            return;
          }
          if (branch === displayedWorktreeBranch) {
            setWorktreeBranchSheetOpen(false);
            return;
          }
          if (selectedDeviceId && worktreeBranchBaseRepo) {
            pendingCheckoutBranchRef.current = {
              branch,
              deviceId: selectedDeviceId,
              baseRepo: worktreeBranchBaseRepo,
            };
            setPendingCheckoutHandoff(true);
          }
          setWorktreeBranchSheetOpen(false);
        }}
        onUseWorktree={() => {
          if (!worktreeChecked) toggleWorktree();
          worktreeCheckout.usedWorktree();
        }}
      />
      <WorktreeCheckoutConflictSheet
        checkout={worktreeCheckout}
        heights={permissionSheetHeights}
        bottomInset={safeAreaInsets.bottom}
        onUseWorktree={
          !worktreeToggleDisabled && !worktreeChecked
            ? (branch) => {
                if (branch) selectWorktreeSourceBranch(branch);
                toggleWorktree();
              }
            : undefined
        }
      />
      <MountOnFirstOpen open={modelSheetOpen}>{() => (
      <ModelPickerSheet
        unified={{
          scope: JSON.stringify([auth.user?.id, selectedDeviceId]),
          catalogDeviceLabel: selectedDeviceId ? selectedDeviceLabel : null,
          warningNotice: draftModelWarning,
          agents: newSessionPickerAgents,
          loadCapabilities: loadNewSessionCapabilities,
          onSelect: selectUnifiedModel,
          ...(draftPluginEngineOptions ? { pluginEngines: draftPluginEngineOptions } : {}),
          ...(draftModelGroupOptions ? { modelGroups: draftModelGroupOptions } : {}),
          ...(remoteAgentSupported && (!collabDraft || workerAgentLocationSupported)
            ? {
              remote: {
                catalogs: remoteAgentCatalogs,
                selectedDeviceId: remoteAgentPick?.deviceId ?? null,
                hostDeviceId: selectedDeviceId,
              },
            }
            : { remote: undefined }),
        }}
        activeModelId={remoteAgentPick?.model ?? (hasResolvedDraftModel ? draft.model : '')}
        activePermissionMode={displayPermissionMode}
        agentKind={draft.agentKind}
        apiKeyStatus={deviceApiKeyStatus}
        capabilities={capabilities}
        disabled={creating}
        emptyHint={deviceProviders.error && !deviceProviders.unsupported
          ? humanizeRemoteError(deviceProviders.error)
          : selectedDeviceId ? t('session.new.noModelsAvailable') : t('session.new.selectDeviceFirst')}
        flatOptions={runtimeOptions.modelOptions}
        providersReady={deviceProviders.ready}
        providersUnsupported={deviceProviders.unsupported}
        modelVisibilityOverrides={deviceProviders.modelVisibilityOverrides}
        keyboardAvoidingBehavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        loading={deviceProviders.loading || capabilitiesLoading}
        modelMemory={draftMemory}
        onChangeSelectedEffort={changeSelectedEffort}
        onChangeSelectedFastMode={changeSelectedFastMode}
        hidePermissionTrigger
        onClose={closeModelSheet}
        onSelectFlatModel={selectFlatModel}
        onSelectPermissionMode={selectPermissionMode}
        onSelectProviderRow={selectProviderModelRow}
        permissionDisabled={creating}
        permissionOptions={runtimeOptions.permissionOptions}
        pricing={deviceModelPricing}
        providers={deviceProviders.providers}
        selectedEffort={remoteAgentPick?.effort ?? draft.effort}
        selectedFastMode={remoteAgentPick?.fastMode ?? draft.fastMode}
        selectedProviderId={remoteAgentPick ? remoteAgentPick.providerId : hasResolvedDraftModel ? draft.providerId : null}
        testID="newSession.modelSheet"
        visible={modelSheetOpen}
      />
      )}</MountOnFirstOpen>
      <MountOnFirstOpen open={collabEligible && collabForm.modelPicker.open}>{() => collabEligible ? (
        <ModelPickerSheet
          unified={{
            currentSelection: collabForm.form.agent !== 'acp' && collabForm.form.model ? {
              agentKind: collabForm.form.agent,
              activeModelId: collabForm.form.model.id,
              selectedProviderId: collabForm.form.model.providerId,
              selectedEffort: collabForm.form.model.effort ?? '',
              selectedFastMode: collabForm.form.model.fast,
            } : undefined,
            scope: JSON.stringify([auth.user?.id, collabWorkerDeviceId, 'orca-worker']),
            agents: collabForm.pickerAgents,
            loadCapabilities: loadCollabCapabilities,
            onSelect: collabForm.modelPicker.select,
            ...(collabForm.modelPicker.pluginEngines
              ? { pluginEngines: collabForm.modelPicker.pluginEngines }
              : {}),
            modelGroups: collabForm.modelPicker.modelGroups,
            ...(remoteAgentSupported && collabForm.agentLocationSelectable
              ? {
                  remote: {
                    catalogs: workerAgentCatalogs,
                    selectedDeviceId: collabForm.form.agentDeviceId ?? null,
                    hostDeviceId: collabWorkerDeviceId || undefined,
                  },
                }
              : { remote: undefined }),
          }}
          activeModelId={collabForm.form.agent === 'acp' ? '' : (collabForm.form.model?.id ?? '')}
          activePermissionMode=""
          agentKind={collabForm.form.agent === 'acp'
            ? (collabForm.pickerAgents[0] ?? 'claude-code')
            : collabForm.form.agent}
          apiKeyStatus={collabApiKeyStatus}
          capabilities={null}
          emptyHint={collabDeviceProviders.error && !collabDeviceProviders.unsupported
            ? humanizeRemoteError(collabDeviceProviders.error)
            : undefined}
          flatOptions={collabForm.modelPicker.flatModelOptions}
          hidePermissionTrigger
          keyboardAvoidingBehavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          loading={collabDeviceProviders.loading}
          modelVisibilityOverrides={collabDeviceProviders.modelVisibilityOverrides}
          onClose={collabForm.modelPicker.close}
          onClosed={collabForm.modelPicker.closed}
          onSelectFlatModel={collabForm.modelPicker.selectFlatModel}
          onSelectPermissionMode={() => undefined}
          onSelectProviderRow={() => undefined}
          permissionOptions={[]}
          pricing={collabModelPricing}
          providers={collabDeviceProviders.providers}
          providersReady={collabDeviceProviders.ready}
          providersUnsupported={collabDeviceProviders.unsupported}
          selectedEffort={collabForm.form.model?.effort ?? ''}
          selectedFastMode={collabForm.form.model?.fast ?? false}
          selectedProviderId={collabForm.form.model?.providerId ?? null}
          testID="newSession.collabModelSheet"
          visible={collabForm.modelPicker.open}
        />
      ) : null}</MountOnFirstOpen>
      <NativePermissionSheet
        visible={permissionSheetOpen}
        onClose={() => setPermissionSheetOpen(false)}
        activeMode={displayPermissionMode}
        disabled={creating}
        onSelect={selectPermissionMode}
        options={composerPermissionOptions}
        testID="newSession.permissionSheet"
      />
      {pendingImagePreview.host}
      <ComposerAttachmentPreview
        attachments={attachments}
        images={composerGalleryImages} temporary={pendingImagePreview.temporary}
        selectedId={composerPreviewAttachmentId}
        annotation={composerAnnotations.trayAnnotation}
        resolveRemoteMedia={resolveComposerMedia}
          onClose={() => setComposerPreviewAttachmentId(null)}
        />
      {composerAnnotations.host}
    </SafeAreaView>
  );
}

function RemoteDirectoryRow({
  disabled,
  entry,
  onEnter,
  onSelect,
}: {
  disabled: boolean;
  entry: RemoteDirectoryEntry;
  onEnter(): void;
  onSelect(): void;
}) {
  const styles = useThemedStyles(makeStyles);
  const { t } = useTranslation();
  return (
    <View style={styles.browseRow} testID="newSession.remoteBrowseEntry">
      <Pressable
        accessibilityLabel={t('session.new.enterDir', { name: entry.name })}
        accessibilityRole="button"
        disabled={disabled}
        onPress={onEnter}
        style={({ pressed }) => [styles.browseEntryButton, pressed && styles.pressed]}
      >
        <Text style={styles.browseEntryName} numberOfLines={1}>{entry.name}</Text>
        <Text style={styles.browseEntryPath} numberOfLines={1}>
          {entry.kind === 'symlink' ? 'symlink · ' : ''}{entry.path}
        </Text>
      </Pressable>
      <Pressable
        accessibilityLabel={t('session.new.selectDir', { name: entry.name })}
        accessibilityRole="button"
        disabled={disabled}
        onPress={onSelect}
        style={({ pressed }) => [styles.browseSelectButton, disabled && styles.disabled, pressed && styles.pressed]}
        testID="newSession.remoteBrowseSelectEntry"
      >
        <Text style={styles.browseActionText}>{t('session.new.select')}</Text>
      </Pressable>
    </View>
  );
}


function NewComposerPaletteRow({
  accessibilityLabel,
  onPress,
  primary,
  secondary,
  testID,
}: {
  accessibilityLabel: string;
  onPress: () => void;
  primary: string;
  secondary: string;
  testID: string;
}) {
  const styles = useThemedStyles(makeStyles);
  return (
    <Pressable
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => [styles.paletteRow, pressed && styles.pressed]}
      testID={testID}
    >
      <Text style={styles.palettePrimary} numberOfLines={1}>{primary}</Text>
      <Text style={styles.paletteSecondary} numberOfLines={1}>{secondary}</Text>
    </Pressable>
  );
}

interface NewSessionComposerPaletteProps {
  store: NewSessionDraftTextStore;
  selectedDeviceId: string;
  draftAgentKind: NewSessionAgentKind;
  workspaceKind: NewSessionDraft['workspaceKind'];
  workingDir: string;
  activePluginEngine: { engine: { deviceId?: string } } | null;
  creating: boolean;
  maker: ReturnType<typeof useMobileMakerTransport>;
  openLink: ReturnType<typeof useDeviceLinkActions>['openLink'];
  pendingGoalSkillRef: RefObject<string | null>;
  onSlashCommandsChange: (commands: MobileSlashCommand[]) => void;
  selectComposerPlugin: (plugin: ComposerPlugin, roster: ComposerPlugin[]) => void;
  selectSlashCommand: (command: MobileSlashCommand) => void;
  selectAtResource: (item: MobileAtResourceItem) => void;
}

function NewSessionComposerPalette({
  store,
  selectedDeviceId,
  draftAgentKind,
  workspaceKind,
  workingDir,
  activePluginEngine,
  creating,
  maker,
  openLink,
  pendingGoalSkillRef,
  onSlashCommandsChange,
  selectComposerPlugin,
  selectSlashCommand,
  selectAtResource,
}: NewSessionComposerPaletteProps) {
  const firstMessage = useSyncExternalStore(store.subscribe, store.getText);
  const { t } = useTranslation();
  const [slashCommands, setLocalSlashCommands] = useState<MobileSlashCommand[]>([]);
  const [slashPaletteLoading, setSlashPaletteLoading] = useState(false);
  const [slashFailed, setSlashFailed] = useState(false);
  const [slashRetry, setSlashRetry] = useState(0);
  const partialSlash = useRef<{ key: string; items: MobileSlashCommand[] } | null>(null);
  const setSlashCommands = useCallback((next: MobileSlashCommand[]) => {
    setLocalSlashCommands((current) => (current.length === 0 && next.length === 0 ? current : next));
    onSlashCommandsChange(next);
  }, [onSlashCommandsChange]);

  const composerTrigger = useMemo(() => detectComposerTrigger(firstMessage), [firstMessage]);
  const visibleSlashCommands = useMemo(
    () => composerTrigger.kind === 'slash'
      ? filterSlashCommands(mergeMobileGoalCommand(slashCommands, t('session.common.goalMode')), composerTrigger.query, 'all')
      : [],
    [composerTrigger, slashCommands, t],
  );
  const atPalette = useAtResourcePalette({
    deviceId: selectedDeviceId,
    agentKind: draftAgentKind,
    workingDir: workspaceKind === 'project' ? workingDir.trim() : undefined,
    query: composerTrigger.kind === 'at' ? composerTrigger.query : undefined,
    maker,
    openLink,
  });
  const visibleAtResources = useMemo(
    () => composerTrigger.kind === 'at'
      ? filterAtResources(atPalette.items, composerTrigger.query, 5)
      : [],
    [atPalette.items, composerTrigger],
  );

  useEffect(() => {
    if (!selectedDeviceId || composerTrigger.kind !== 'slash') {
      partialSlash.current = null;
      setSlashCommands([]);
      setSlashPaletteLoading(false);
      setSlashFailed(false);
      return;
    }
    pendingGoalSkillRef.current = null;
    const isPluginSlash = activePluginEngine !== null;
    const agentKind = isPluginSlash ? ('acp' as const) : draftAgentKind;
    const trimmedWorkingDir = workspaceKind === 'project' ? workingDir.trim() : '';
    const paletteCacheKey = buildComposerPaletteCacheKey(
      selectedDeviceId,
      agentKind,
      trimmedWorkingDir,
    );
    return startSlashPaletteLoad({
      key: paletteCacheKey,
      partial: partialSlash,
      connect: () => openLink(selectedDeviceId),
      sources: {
        commands: agentKind === 'acp' ? undefined : () => maker.listAgentCommands(agentKind),
        skills: () => maker.listAgentSkills(agentKind, {
          ...(trimmedWorkingDir ? { workingDir: trimmedWorkingDir } : {}),
          forceReload: false,
        }),
      },
      setItems: setSlashCommands,
      setLoading: setSlashPaletteLoading,
      setFailed: setSlashFailed,
    });
  }, [slashRetry, composerTrigger.kind, selectedDeviceId, activePluginEngine, draftAgentKind, workingDir, workspaceKind, maker, openLink, pendingGoalSkillRef, setSlashCommands]);

  return (
    <>
      <ComposerPluginPalette
        deviceId={selectedDeviceId || undefined}
        workingDir={workspaceKind === 'project' ? workingDir.trim() : undefined}
        draft={firstMessage}
        disabled={creating}
        onSelect={selectComposerPlugin}
        testID="newSession.pluginPalette"
      />
      {composerTrigger.kind === 'slash' ? (
        <ComposerPalettePanel
          emptyText={t('session.common.noMatchingCommands')}
          failure={slashFailed ? 'retryable' : null}
          onRetry={() => setSlashRetry(value => value + 1)}
          loading={slashPaletteLoading}
          testID="newSession.slashPalette"
        >
          {visibleSlashCommands.map((command) => (
            <NewComposerPaletteRow
              accessibilityLabel={t('session.common.insertCommand', { name: command.name })}
              key={`${command.kind}:${command.name}`}
              onPress={() => selectSlashCommand(command)}
              primary={`/${command.name}`}
              secondary={command.kind === 'agent-skill' ? command.source : 'agent-cmd'}
              testID="newSession.slashCommandRow"
            />
          ))}
        </ComposerPalettePanel>
      ) : null}
      {composerTrigger.kind === 'at' ? (
        <ComposerPalettePanel
          emptyText={atPalette.truncated ? t('session.common.keepTypingToNarrow') : t('session.common.noMatchingResources')}
          failure={atPalette.failure}
          onRetry={atPalette.retry}
          loading={atPalette.loading}
          testID="newSession.atPalette"
        >
          {visibleAtResources.map((item) => (
            <NewComposerPaletteRow
              accessibilityLabel={t('session.common.insertResource', { name: item.name })}
              key={`${item.type}:${item.relPath}`}
              onPress={() => selectAtResource(item)}
              primary={item.type === 'dir' ? `${item.name}/` : item.name}
              secondary={item.type === 'agent' ? 'Agent' : item.relPath}
              testID="newSession.atResourceRow"
            />
          ))}
        </ComposerPalettePanel>
      ) : null}
    </>
  );
}

interface HoldToTalkPendingCreate {
  firstMessage: string;
  transcript: string;
  lateRefinement?: LateVoiceRefinement;
}

interface NewSessionComposerInputProps {
  store: NewSessionDraftTextStore;
  selectedDraft: NewSessionDraft;
  draftContent: { attachmentCount: number };
  creationPending: boolean;
  pendingModelHint: string;
  incomingSharePending: boolean;
  creating: boolean;
  showCreateProgress: boolean;
  worktreeCreateBlocked: boolean;
  worktreeBranchPreferenceSaving: boolean;
  worktreeControlCaptionKey: string | null;
  mainCheckoutBusy: boolean;
  attachmentsCount: number;
  hasAttachmentError: boolean;
  pendingUploadsCount: number;
  voiceStartPending: boolean;
  voiceState: MobileVoiceState;
  voiceError: string | null;
  voiceSpeakerFiltered: boolean;
  onKeyboardVoice: ReturnType<typeof useComposerKeyboardVoice>;
  keyboardVoiceEnabled: boolean;
  voiceUiAvailable: boolean;
  voiceIsListening: boolean;
  voiceIsProcessing: boolean;
  voiceIsBusy: boolean;
  canOpenVoiceSettings: boolean;
  canRetryVoice: boolean;
  retryFailedVoiceRecording: () => Promise<unknown>;
  openVoiceSettings: () => void;
  toggleVoiceRecording: () => void;
  handleVoiceButtonPressIn: () => void;
  cancelVoiceForDeviceSwitch: () => void;
  finishVoiceRecording: () => Promise<string | null>;
  voiceStartedOnPressInRef: RefObject<boolean>;
  voiceStopGestureSelectionGuardRef: RefObject<boolean>;
  voicePendingSelectionEchoesRef: RefObject<Array<{ start: number; end: number }>>;
  voiceSelectionInput: NewSessionVoiceSelectionInput;
  composerVoiceHoldArmed: boolean;
  setComposerVoiceHoldArmed: (value: boolean) => void;
  composerImageHoldActive: boolean;
  collapseComposerImages: () => void;
  modelSheetOpen: boolean;
  permissionSheetOpen: boolean;
  visualFocusComposer: boolean;
  entryTransitionId?: string;
  composerDockEnabled: boolean;
  composerDockPillHeight: number;
  composerPillOpen: ReturnType<typeof useComposerPillOpen>;
  composerCardMaxHeight: number;
  keyboardState: ReturnType<typeof useMobileKeyboardState>;
  windowHeight: number;
  screenWidth: number;
  firstMessageInputRef: RefObject<TextInputInstance | null>;
  firstMessageSelectionRef: RefObject<{ start: number; end: number }>;
  holdToTalkCreatePendingRef: RefObject<HoldToTalkPendingCreate | null>;
  handleHoldToTalkStart: () => void;
  voiceDraftSnapshotRef: RefObject<(VoiceDraftSnapshot & {
    hasNewAttachments: () => boolean;
  }) | null>;
  handleHoldToTalkAction: ComposerHoldToTalkOptions['onAction'];
  openVoiceOverlayRef: RefObject<(() => boolean) | null>;
  voiceOverlayAvailableRef: RefObject<boolean>;
  holdToTalkHybridDriver?: HoldToTalkHybridDriver | null;
  create: (lateRefinement?: LateVoiceRefinement, clientId?: string) => Promise<void>;
  isShareTargetFocused: boolean;
  accessoryAbove: ReactNode;
  leading: ReactNode;
  toolbarLeft: ReactNode;
  addPastedImageAttachments: (uris: string[]) => Promise<void>;
  beginPastePlaceholders: (count: number) => void;
  failPastePlaceholders: () => void;
}

function NewSessionComposerInput({
  store,
  selectedDraft,
  draftContent,
  creationPending,
  pendingModelHint,
  incomingSharePending,
  creating,
  showCreateProgress,
  worktreeCreateBlocked,
  worktreeBranchPreferenceSaving,
  worktreeControlCaptionKey,
  mainCheckoutBusy,
  attachmentsCount,
  hasAttachmentError,
  pendingUploadsCount,
  voiceStartPending,
  voiceState,
  voiceError,
  voiceSpeakerFiltered,
  onKeyboardVoice,
  keyboardVoiceEnabled,
  voiceUiAvailable,
  voiceIsListening,
  voiceIsProcessing,
  voiceIsBusy,
  canOpenVoiceSettings,
  canRetryVoice,
  retryFailedVoiceRecording,
  openVoiceSettings,
  toggleVoiceRecording,
  handleVoiceButtonPressIn,
  cancelVoiceForDeviceSwitch,
  finishVoiceRecording,
  voiceStartedOnPressInRef,
  voiceStopGestureSelectionGuardRef,
  voicePendingSelectionEchoesRef,
  voiceSelectionInput,
  composerVoiceHoldArmed,
  setComposerVoiceHoldArmed,
  composerImageHoldActive,
  collapseComposerImages,
  modelSheetOpen,
  permissionSheetOpen,
  visualFocusComposer,
  entryTransitionId,
  composerDockEnabled,
  composerDockPillHeight,
  composerPillOpen,
  composerCardMaxHeight,
  keyboardState,
  windowHeight,
  screenWidth,
  firstMessageInputRef,
  firstMessageSelectionRef,
  holdToTalkCreatePendingRef,
  handleHoldToTalkStart,
  handleHoldToTalkAction,
  voiceDraftSnapshotRef,
  openVoiceOverlayRef,
  voiceOverlayAvailableRef,
  holdToTalkHybridDriver,
  create,
  isShareTargetFocused,
  accessoryAbove,
  leading,
  toolbarLeft,
  addPastedImageAttachments,
  beginPastePlaceholders,
  failPastePlaceholders,
}: NewSessionComposerInputProps) {
  const { text: firstMessage, selection: firstMessageSelection } = useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
  );
  const { colors } = useTheme();
  const styles = useThemedStyles(makeStyles);
  const { t } = useTranslation();
  const voiceDraftScrollRef = useRef<ScrollViewInstance>(null);
  const voiceDraftCaretRef = useRef<ViewInstance>(null);
  const voiceDraftMeasuredBlockRef = useRef<ViewInstance>(null);
  const [firstMessageInputContentHeight, setFirstMessageInputContentHeight] = useState(
    MOBILE_COMPOSER_INPUT_SINGLE_LINE_HEIGHT,
  );
  const [firstMessageInputFocused, setFirstMessageInputFocused] = useState(visualFocusComposer);
  const [voiceDraftCaretFrame, setVoiceDraftCaretFrame] = useState({ left: 0, top: 0 });
  const [composerAttachmentTrayHeight, setComposerAttachmentTrayHeight] = useState(0);

  const selectedDraftWithText = useMemo(
    () => ({ ...selectedDraft, firstMessage }),
    [selectedDraft, firstMessage],
  );
  const createValidation = useMemo(() => {
    if (creationPending) return pendingModelHint;
    return validateNewSessionDraft(selectedDraftWithText, draftContent);
  }, [selectedDraftWithText, draftContent, creationPending, pendingModelHint, t]);
  const createValidationIsMissingPayload = useMemo(
    () => isNewSessionDraftMissingPayloadOnly(selectedDraftWithText, draftContent),
    [selectedDraftWithText, draftContent],
  );
  const canSubmitDraft = (!createValidation || (voiceIsListening && createValidationIsMissingPayload))
    && !creationPending
    && !incomingSharePending
    && !creating
    && !voiceIsProcessing
    && !worktreeCreateBlocked
    && !mainCheckoutBusy;
  const voiceProcessingIndicator = useMobileVoiceProcessingIndicator(voiceState, { sending: creating });
  const voiceRecordingTimer = useMobileVoiceRecordingTimer({
    expanded: voiceIsListening || voiceStartPending || voiceProcessingIndicator.stopping,
    counting: voiceIsListening,
  });
  const composerVoiceHoldActive = resolveComposerVoiceHoldActive({
    armed: composerVoiceHoldArmed,
    draftText: firstMessage,
  });
  const { composerDragOpen, handleComposerDragOpenChange, handleComposerDragOpenCommit } =
    useComposerDragOpen(firstMessageInputFocused, () => firstMessageInputRef.current?.focus());
  const holdToTalk = useComposerHoldToTalk({
    enabled: canHoldToTalk({
      editable: !creating && !creationPending,
      draftEmpty: firstMessage.length === 0,
      voiceBusy: voiceIsBusy,
      voiceStartPending,
      sending: creating,
    }),
    focused: isShareTargetFocused,
    tapEnabled: !creating && !creationPending && !voiceIsBusy && !voiceStartPending,
    inputFocused: firstMessageInputFocused,
    onHoldStart: () => {
      composerPillOpen.finishOpening();
      handleHoldToTalkStart();
    },
    onAction: handleHoldToTalkAction,
    onShortPress: composerPillOpen.onCollapsedPress ?? (() => firstMessageInputRef.current?.focus()),
    hybridDriver: holdToTalkHybridDriver,
    draftSnapshotRef: voiceDraftSnapshotRef,
    testID: 'newSession.holdToTalk',
  });
  const voiceSendBubble = useVoiceSendBubble({
    scope: 'new-session',
    buildItem: (input) => {
      const snapshot = voiceDraftSnapshotRef.current;
      if (input.initial && !input.confirmed && snapshot && (
        snapshot.initialDraft !== firstMessage
        || snapshot.hasNewAttachments()
      )) return null;
      return snapshot && buildVoiceSendPreviewItem({
        ...input, sessionId: 'new-session',
        snapshot: { ...snapshot, initialDocument: textComposerDocument(snapshot.initialDraft) },
      });
    },
  });
  const { readClientId: readVoiceBubbleClientId, update: updateVoiceBubble } = voiceSendBubble;
  const draftMovedToBubble = voiceSendBubble.item !== null && !firstMessageInputFocused;
  const visibleFirstMessage = draftMovedToBubble ? '' : firstMessage;
  const composerInputContentHeight = draftMovedToBubble
    ? MOBILE_COMPOSER_INPUT_SINGLE_LINE_HEIGHT : firstMessageInputContentHeight;
  const composerShowCreateButton = !draftMovedToBubble && (showCreateProgress
    || visibleFirstMessage.trim().length > 0
    || attachmentsCount > 0
    || pendingUploadsCount > 0
    || voiceStartPending
    || voiceState === 'listening'
    || voiceState === 'submitting'
    || voiceState === 'refining');
  const composerVoicePlacement = voiceUiAvailable
    ? resolveMobileComposerVoiceButtonPlacement({
      hasTrailingAction: composerShowCreateButton,
    })
    : undefined;
  const voiceSendPending = holdToTalk.pendingSend !== null || holdToTalk.finishingEdit;
  const voiceSendProcessing = useMobileVoiceProcessingIndicator(
    voiceSendPending && voiceSendBubble.item === null ? 'submitting' : 'idle',
  ).showProcessing;
  const voiceButtonDisabled = creating || voiceIsProcessing || voiceSendPending;
  const composerCardActive = firstMessageInputFocused || composerPillOpen.opening || composerDragOpen
    || composerImageHoldActive
    || modelSheetOpen
    || permissionSheetOpen
    || voiceStartPending
    || voiceIsBusy
    || composerVoiceHoldActive
    || holdToTalk.minimized !== null
    || (holdToTalk.keepCardOpen && visibleFirstMessage.length > 0);
  useComposerCardTransition(composerCardActive, keyboardState, modelSheetOpen || permissionSheetOpen);
  const handleComposerSnapToAuto = useCallback(() => {
    holdToTalk.closeCard();
    collapseComposerImages();
    setComposerVoiceHoldArmed(false);
    firstMessageInputRef.current?.blur();
  }, [collapseComposerImages, firstMessageInputRef, holdToTalk.closeCard, setComposerVoiceHoldArmed]);
  const composerChromeHeight = (composerCardActive ? COMPOSER_CARD_CHROME_HEIGHT : COMPOSER_RESIZE_CHROME_HEIGHT)
    + composerAttachmentTrayHeight
    + (hasAttachmentError ? COMPOSER_ATTACHMENT_ERROR_RESERVED_HEIGHT : 0);
  const composerResize = useComposerResize({
    bodyDragEnabled: holdToTalk.minimized === null && !creating && (!composerCardActive || composerAttachmentTrayHeight === 0),
    onDragOpenChange: handleComposerDragOpenChange,
    onDragOpenCommit: handleComposerDragOpenCommit,
    autoMaxContentHeight: Math.max(
      MOBILE_COMPOSER_INPUT_SINGLE_LINE_HEIGHT,
      Math.min(MOBILE_COMPOSER_INPUT_MAX_HEIGHT, composerCardMaxHeight - composerChromeHeight),
    ),
    collapsed: !composerCardActive,
    composerChromeHeight,
    contentHeight: composerInputContentHeight,
    keyboardHeight: keyboardState.visible ? keyboardState.height : 0,
    onSnapToAuto: handleComposerSnapToAuto,
    singleLineContentHeight: MOBILE_COMPOSER_INPUT_SINGLE_LINE_HEIGHT,
    windowHeight,
  });
  const composerResizeReset = composerResize.reset;
  useEffect(() => {
    if (firstMessage.length === 0) {
      composerResizeReset();
      setComposerVoiceHoldArmed(false);
    }
  }, [firstMessage, composerResizeReset, setComposerVoiceHoldArmed]);
  const composerInputIsMultiline = composerResize.dragging
    || composerResize.mode === 'manual'
    || (visibleFirstMessage.length > 0
      && (visibleFirstMessage.includes('\n') || composerInputContentHeight > COMPOSER_INPUT_MULTILINE_CONTENT_THRESHOLD));
  const composerInputScrollEnabled = composerResize.scrollEnabled;
  const voiceDraftShowsListeningPrompt = voiceIsListening && firstMessage.length === 0;
  const composerListeningPlaceholder = buildSessionComposerLayout({
    attachmentBusy: false,
    attachmentCount: attachmentsCount + pendingUploadsCount,
    attachmentPickerOpen: false,
    canStop: false,
    draftText: firstMessage,
    queueBusy: false,
    sending: creating,
    voiceState,
  }).input.placeholder;
  const canCreate = canSubmitDraft && !voiceSendPending;
  openVoiceOverlayRef.current = holdToTalk.tapOverlayAvailable ? holdToTalk.openTapOverlay : null;
  voiceOverlayAvailableRef.current = holdToTalk.tapOverlayAvailable;
  const composerPlaceholder = holdToTalk.available && !firstMessageInputFocused
    && !voiceIsBusy && !voiceStartPending
    ? t('session.new.holdToTalkPlaceholder')
    : t('session.new.composerPlaceholder');
  const voiceSettingsActionVisible = holdToTalk.notice
    ? holdToTalk.notice === 'micDenied'
    : canOpenVoiceSettings;
  const voiceStatusText = holdToTalk.noticeText
    ?? voiceError
    ?? (voiceSpeakerFiltered ? t('composer.voice.speakerFiltered') : null);
  const voiceStatusVisible = (voiceUiAvailable || holdToTalk.notice != null) && Boolean(voiceStatusText);

  const handleFirstMessageInputContentSizeChange = useCallback((event: TextInputContentSizeChangeEvent) => {
    const nextHeight = Math.max(
      MOBILE_COMPOSER_INPUT_SINGLE_LINE_HEIGHT,
      Math.ceil(event.nativeEvent.contentSize.height),
    );
    setFirstMessageInputContentHeight((currentHeight) =>
      Math.abs(currentHeight - nextHeight) < 1 ? currentHeight : nextHeight,
    );
  }, []);

  const handleVoiceDraftTextLayout = useCallback(() => {
    const block = voiceDraftMeasuredBlockRef.current;
    const caret = voiceDraftCaretRef.current;
    if (!block || !caret) return;
    caret.measureLayout(block, (x, y) => {
      if (caret !== voiceDraftCaretRef.current || block !== voiceDraftMeasuredBlockRef.current) return;
      const nextFrame = { left: Math.max(0, Math.round(x)), top: Math.max(0, Math.round(y)) };
      setVoiceDraftCaretFrame((current) => current.left === nextFrame.left && current.top === nextFrame.top ? current : nextFrame);
    }, () => undefined);
  }, []);

  useEffect(() => {
    if (!voiceIsListening) return undefined;
    const frame = requestAnimationFrame(() => {
      firstMessageInputRef.current?.setNativeProps({ selection: firstMessageSelectionRef.current });
      voiceDraftScrollRef.current?.scrollTo({ y: voiceDraftCaretFrame.top, animated: false });
    });
    return () => cancelAnimationFrame(frame);
  }, [composerInputContentHeight, firstMessage, firstMessageInputRef, firstMessageSelectionRef, voiceDraftCaretFrame.top, voiceIsListening]);

  useEffect(() => {
    if (voiceIsListening && firstMessage.length > 0) return;
    setVoiceDraftCaretFrame({ left: 0, top: 0 });
  }, [firstMessage.length, voiceIsListening]);

  const creatingRef = useRef(creating);
  useLayoutEffect(() => {
    creatingRef.current = creating;
    const pending = holdToTalkCreatePendingRef.current;
    if (holdToTalk.pendingSend !== null) updateVoiceBubble(holdToTalk.pendingSend);
    else if (pending !== null) updateVoiceBubble(firstMessage === pending.firstMessage ? pending.transcript : null, true);
    else if (!creating) updateVoiceBubble(null);
  }, [creating, firstMessage, holdToTalk.pendingSend, holdToTalkCreatePendingRef, updateVoiceBubble]);

  useEffect(() => {
    if (holdToTalk.pendingSend !== null || incomingSharePending) return;
    const pending = holdToTalkCreatePendingRef.current;
    if (pending === null) return;
    holdToTalkCreatePendingRef.current = null;
    if (firstMessage !== pending.firstMessage) return;
    void create(pending.lateRefinement, readVoiceBubbleClientId()).finally(() => {
      if (!creatingRef.current) updateVoiceBubble(null);
    });
  }, [create, firstMessage, holdToTalk.pendingSend, holdToTalkCreatePendingRef, incomingSharePending, readVoiceBubbleClientId, updateVoiceBubble]);

  const renderCreateButton = () => (
    <Pressable
      accessibilityLabel={showCreateProgress ? t('session.new.creatingSession') : t('session.new.createAndSend')}
      accessibilityHint={createValidation
        ?? (worktreeBranchPreferenceSaving
            ? t('session.new.worktreeBranchSaving')
            : worktreeCreateBlocked && worktreeControlCaptionKey
              ? t(worktreeControlCaptionKey)
              : undefined)}
      accessibilityRole="button"
      accessibilityState={{
        busy: showCreateProgress || worktreeBranchPreferenceSaving || undefined,
        disabled: !canCreate || undefined,
      }}
      disabled={!canCreate}
      hitSlop={10}
      onPress={() => { playHaptic('commit'); void create(); }}
      style={({ pressed }) => [
        styles.sendButton,
        !canCreate && !showCreateProgress && styles.sendButtonDisabled,
        pressed && canCreate && styles.sendButtonPressed,
      ]}
      testID="newSession.createButton"
    >
      {showCreateProgress ? (
        <ActivityIndicator color={colors.ctaText} size="small" />
      ) : (
        <PaperPlaneIcon
          color={canCreate ? colors.ctaText : colors.textSecondary}
          size={iconSize.lg}
        />
      )}
    </Pressable>
  );

  const renderComposerToolbar = () => (
    <>
      {toolbarLeft}
      <ComposerToolbarSpacer />
      {composerVoicePlacement?.inline || composerVoicePlacement?.floating ? (
        <ComposerToolbarVoiceSlot width={voiceRecordingTimer.pillWidth} />
      ) : null}
      {composerShowCreateButton ? renderCreateButton() : null}
    </>
  );

  const renderComposerInputOverlay = () => voiceIsListening && Platform.OS !== 'ios' ? (
    <ScrollView
      ref={voiceDraftScrollRef}
      contentContainerStyle={[
        styles.voiceDraftOverlayContent,
        !composerCardActive && styles.voiceDraftOverlayContentGeometric,
      ]}
      onContentSizeChange={() => {
        requestAnimationFrame(() => {
          voiceDraftScrollRef.current?.scrollTo({ y: voiceDraftCaretFrame.top, animated: false });
        });
      }}
      onLayout={() => {
        requestAnimationFrame(() => {
          voiceDraftScrollRef.current?.scrollTo({ y: voiceDraftCaretFrame.top, animated: false });
        });
      }}
      pointerEvents="none"
      scrollEnabled={composerInputScrollEnabled}
      showsVerticalScrollIndicator={false}
      style={styles.voiceDraftOverlay}
    >
      {voiceDraftShowsListeningPrompt ? (
        <View style={styles.voiceDraftListeningPrompt}>
          <VoiceMicWaveCaret color={colors.textPrimary} testID="newSession.voiceMicCaret" />
          <Text style={styles.voiceDraftListeningText}>{composerListeningPlaceholder}</Text>
        </View>
      ) : (
        <View ref={voiceDraftMeasuredBlockRef} collapsable={false} style={styles.voiceDraftMeasuredBlock}>
          <Text onTextLayout={handleVoiceDraftTextLayout} style={styles.voiceDraftText}>
            {firstMessage.slice(0, firstMessageSelectionRef.current.end)}
            <VoiceMicWaveCaret color={colors.textPrimary} testID="newSession.voiceMicCaret" viewRef={voiceDraftCaretRef} />
            {firstMessage.slice(firstMessageSelectionRef.current.end)}
          </Text>
        </View>
      )}
    </ScrollView>
  ) : null;

  const renderComposerVoiceButton = (buttonStyle?: StyleProp<ViewStyle>) => (
    <VoicePillWidthFrame hitSlop={10} width={voiceRecordingTimer.pillWidth}>
      <Pressable
        accessibilityLabel={voiceIsListening ? t('session.common.voiceStopRecording') : t('session.new.voiceInput')}
        accessibilityRole="button"
        accessibilityState={{
          busy: (!creating && voiceIsProcessing) || voiceSendProcessing || undefined,
          disabled: voiceButtonDisabled || undefined,
        }}
        disabled={voiceButtonDisabled}
        hitSlop={10}
        onPress={() => {
          if (voiceStartedOnPressInRef.current) {
            voiceStartedOnPressInRef.current = false;
            return;
          }
          if (!voiceIsListening && holdToTalk.tapOverlayAvailable) {
            holdToTalk.openTapOverlay();
            return;
          }
          toggleVoiceRecording();
        }}
        onPressIn={handleVoiceButtonPressIn}
        onTouchCancel={() => {
          if (voiceOverlayAvailableRef.current) {
            discardPendingPrewarm();
          }
          if (!voiceStartedOnPressInRef.current) return;
          voiceStartedOnPressInRef.current = false;
          cancelVoiceForDeviceSwitch();
        }}
        style={({ pressed }) => [
          styles.composerIconButton,
          buttonStyle,
          voiceRecordingTimer.label !== null && styles.composerIconButtonActive,
          styles.voicePillFill,
          (creating || (voiceIsProcessing && !voiceProcessingIndicator.stopping)) && styles.disabled,
          pressed && styles.pressed,
        ]}
        testID="newSession.voiceButton"
      >
        {voiceProcessingIndicator.showProcessing || voiceSendProcessing ? (
          <ActivityIndicator color={colors.textSecondary} size="small" />
        ) : voiceRecordingTimer.label !== null ? (
          <VoiceRecordingPillContent label={voiceRecordingTimer.label} testID="newSession.voiceRecordingPill" />
        ) : (
          <Mic color={colors.textSecondary} size={iconSize.sm} strokeWidth={iconStroke.regular} />
        )}
      </Pressable>
    </VoicePillWidthFrame>
  );

  return (
    <>
      <VoiceSendPreview item={voiceSendBubble.item} screenWidth={screenWidth} />
      {voiceStatusVisible ? (
        <View style={styles.voiceStatusRow}>
          <Text style={styles.voiceStatusText} testID="newSession.voiceStatus">
            {voiceStatusText}
          </Text>
          {voiceSettingsActionVisible ? (
            <Pressable
              accessibilityLabel={t('session.common.openMicPermission')}
              accessibilityRole="button"
              hitSlop={10}
              onPress={openVoiceSettings}
              style={({ pressed }) => [styles.voiceStatusButton, pressed && styles.pressed]}
              testID="newSession.voiceSettingsButton"
            >
              <Settings color={colors.textSecondary} size={iconSize.md} strokeWidth={iconStroke.regular} />
            </Pressable>
          ) : canRetryVoice && (voiceError || holdToTalk.notice === 'failed') && !voiceIsBusy && !voiceStartPending ? (
            <Pressable
              accessibilityLabel={t('composer.voice.retryRecognition')}
              accessibilityRole="button"
              hitSlop={10}
              onPress={() => { void retryFailedVoiceRecording(); }}
              style={({ pressed }) => [styles.voiceRetryButton, pressed && styles.pressed]}
              testID="newSession.voiceRetryButton"
            >
              <Text numberOfLines={1} style={styles.voiceRetryButtonText}>
                {t('composer.voice.retryRecognition')}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      <TaskArchiveUndoSlot active={isShareTargetFocused} />
      <View style={[styles.composerToolbarWrap, composerCardActive && {
        minHeight: COMPOSER_CARD_CHROME_HEIGHT + MOBILE_COMPOSER_INPUT_SINGLE_LINE_HEIGHT,
      }]}>
        <ResizableComposerInputRow resize={composerResize}
          onKeyboardVoice={onKeyboardVoice}
          keyboardVoiceEnabled={keyboardVoiceEnabled}
          accessibilityLabel={t('session.new.firstMessagePlaceholder')}
          bodyScrollGesture={composerResize.scrollGesture}
          bodyScrollEnabled={!composerResize.dragging}
          accessoryAbove={accessoryAbove}
          onAccessoryAboveHeightChange={setComposerAttachmentTrayHeight}
          autoFocus={visualFocusComposer}
          entryTransitionId={entryTransitionId}
          collapsedHeight={composerDockEnabled ? composerDockPillHeight : undefined}
          onCollapsedPress={composerPillOpen.onCollapsedPress}
          expandToken={composerPillOpen.expandToken}
          cardActive={composerCardActive}
          cursorColor={colors.inputCaret}
          inputRef={firstMessageInputRef}
          onHardwareSubmit={canCreate && composerShowCreateButton && !voiceIsBusy && !voiceStartPending
            ? () => { void create(); } : undefined}
          leading={leading}
          inputFrameAnimatedStyle={composerResize.frameStyle}
          collapseProgress={composerResize.collapseProgress}
          inputFrameMinHeight={Platform.OS !== 'ios' && voiceIsListening ? MOBILE_COMPOSER_MIN_TOUCH_TARGET : undefined}
          recordingContent={holdToTalk.minimized ? (
            <MinimizedVoiceTranscript recording={holdToTalk.minimized} draft={firstMessage} snapshot={voiceDraftSnapshotRef.current} />
          ) : null}
          inputOverlay={renderComposerInputOverlay()}
          holdToTalk={holdToTalk.element}
          {...newSessionVoiceComposerProps({ platform: Platform.OS, voiceIsListening, firstMessage: visibleFirstMessage, firstMessageSelection, composerPlaceholder, voiceStopGestureSelectionGuardRef, voicePendingSelectionEchoesRef, finishVoiceRecording })}
          inputTestID="newSession.firstMessageInput"
          maxHeight={composerResize.inputMaxHeight}
          multilineShape={!composerCardActive && composerInputIsMultiline}
          onBlur={() => {
            setFirstMessageInputFocused(false);
            setComposerVoiceHoldArmed(false);
          }}
          onChangeText={(text) => changeNewSessionVoiceText(voiceSelectionInput, text)}
          onSelectionChange={(event) => {
            if (!draftMovedToBubble) changeNewSessionVoiceSelection(voiceSelectionInput, event.nativeEvent.selection);
          }}
          onContentSizeChange={handleFirstMessageInputContentSizeChange}
          onFocus={() => { holdToTalk.closeCard(); setFirstMessageInputFocused(true); }}
          onPasteImages={(uris) => void addPastedImageAttachments(uris)}
          onPasteImagesLoading={beginPastePlaceholders}
          onPasteImagesLoadFailed={failPastePlaceholders}
          placeholderTextColor={colors.textPlaceholder}
          grabberTestID="newSession.composerResizeGrabber"
          scrollEnabled={composerInputScrollEnabled}
          selectionColor={colors.inputCaret}
          testID="newSession.actions"
          toolbar={holdToTalk.minimized
            ? <MinimizedVoiceToolbar recording={holdToTalk.minimized} draft={firstMessage} />
            : renderComposerToolbar()}
          trailing={composerCardActive || !composerShowCreateButton ? null : renderCreateButton()}
          voicePlacement={composerVoicePlacement}
          floatingVoiceButton={voiceUiAvailable ? renderComposerVoiceButton : undefined}
        />
      </View>
    </>
  );
}

function NewSessionGoalSheetForm({
  store,
  slashCommands,
  pendingGoalSkillRef,
  busy,
  disabled,
  disabledHint,
  error,
  onSetGoal,
}: {
  store: NewSessionDraftTextStore;
  slashCommands: MobileSlashCommand[];
  pendingGoalSkillRef: RefObject<string | null>;
  busy: boolean;
  disabled: boolean;
  disabledHint?: string;
  error: string | null;
  onSetGoal: ComponentProps<typeof ContextSheetGoalCreateForm>['onSetGoal'];
}) {
  const firstMessage = useSyncExternalStore(store.subscribe, store.getText);
  const goalDraftCommand = parseMobileDesktopCommand(firstMessage, slashCommands);
  const goalDraftObjective = goalDraftCommand?.name === 'goal' && pendingGoalSkillRef.current !== 'goal'
    ? goalDraftCommand.args
    : firstMessage.trim();
  return (
    <ContextSheetGoalCreateForm
      busy={busy}
      disabled={disabled}
      disabledHint={disabledHint}
      error={error}
      initial={goalDraftObjective ? { objective: goalDraftObjective } : undefined}
      onSetGoal={onSetGoal}
      testID="newSession.contextSheetGoalView"
    />
  );
}

function readRouteString(value: unknown): string | null {
  if (typeof value === 'string' && value.length > 0) return value;
  if (Array.isArray(value) && typeof value[0] === 'string' && value[0].length > 0) return value[0];
  return null;
}

function buildDraftRuntimeSummary(
  draft: NewSessionDraft,
  runtime: MobileSessionRuntimeOptions,
  catalogModelName?: string,
): { modelSummary: string; permissionLabel: string } {
  const modelLabel = composerModelLabel(draft.model, catalogModelName, runtime.currentModel?.label);
  const effortLabel = effortLabelFromRuntime(runtime, draft.effort);
  return {
    modelSummary: [modelLabel, effortLabel].filter(Boolean).join(' · '),
    permissionLabel: choiceLabel(runtime.permissionOptions, draft.permissionMode),
  };
}

function choiceLabel(options: readonly { id: string; label: string }[], value: string | null | undefined): string {
  if (!value) return '';
  return options.find((option) => option.id === value)?.label ?? value;
}

function formatWorkingDirLabel(workingDir: string): string {
  const trimmed = workingDir.trim();
  if (!trimmed) return i18n.t('session.new.selectWorkspace');
  const normalized = stripTrailingPathSeparators(trimmed);
  const segments = normalized.split(/[\\/]/).filter(Boolean);
  return segments.at(-1) ?? normalized;
}

const makeStyles = (colors: ThemeColors) => StyleSheet.create({
  safeArea: { flex: 1 },
  keyboard: { flex: 1 },
  screen: {
    flex: 1,
    paddingHorizontal: spacing.lg,
    paddingTop: NEW_SESSION_SCREEN_TOP_PADDING,
  },
  topBar: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
    minHeight: 62,
  },
  topBarLeading: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.xs,
  },
  paneScreen: {
    paddingTop: spacing.lg,
  },
  paneTopBar: {
    minHeight: navigationChrome.target + spacing.md,
    paddingBottom: spacing.md,
  },
  buildLabel: {
    color: colors.textTertiary,
    flex: 1,
    fontSize: typeScale.micro,
    lineHeight: lineHeight.micro,
    marginHorizontal: spacing.md,
    textAlign: 'right',
    fontVariant: ['tabular-nums'],
  },
  backButton: {
    flexShrink: 0,
  },
  bottomCluster: {
    flexGrow: 1,
    gap: spacing.lg,
    justifyContent: 'flex-end',
    paddingBottom: spacing.md,
  },
  selectorStack: {
    gap: spacing.lg,
    paddingHorizontal: spacing.sm,
  },
  deviceSelectorWrap: {
    position: 'relative',
    zIndex: 20,
  },
  devicePickerPanel: {
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    bottom: '100%',
    gap: spacing.xs,
    left: 0,
    marginBottom: spacing.xs,
    padding: spacing.xs,
    position: 'absolute',
    right: 0,
    zIndex: 20,
  },
  deviceOptionRow: {
    alignItems: 'center',
    borderRadius: radius.pill,
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 40,
    paddingHorizontal: spacing.sm,
  },
  deviceOptionText: {
    color: colors.textPrimary,
    flex: 1,
    fontSize: typeScale.body,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.body,
    minWidth: 0,
  },
  agentSelectorWrap: {
    position: 'relative',
    zIndex: 20,
  },
  agentPickerPanel: {
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    bottom: '100%',
    gap: spacing.xs,
    left: 0,
    marginBottom: spacing.xs,
    padding: spacing.xs,
    position: 'absolute',
    right: 0,
    zIndex: 20,
  },
  agentOptionRow: {
    alignItems: 'center',
    borderRadius: radius.pill,
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 44,
    paddingHorizontal: spacing.sm,
  },
  agentOptionText: {
    color: colors.textPrimary,
    flex: 1,
    fontSize: typeScale.body,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.body,
    minWidth: 0,
  },
  workspaceSelectorWrap: {
    position: 'relative',
    zIndex: 20,
  },
  workspacePickerPanel: {
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.xs,
    position: 'absolute',
    zIndex: 20,
  },
  workspacePickerDivider: {
    backgroundColor: colors.border,
    height: StyleSheet.hairlineWidth,
    marginHorizontal: spacing.sm,
    marginVertical: spacing.xs,
  },
  workspaceProjectList: {
    flexShrink: 1,
  },
  workspaceOptionRow: {
    alignItems: 'center',
    borderRadius: radius.pill,
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 44,
    paddingHorizontal: spacing.sm,
  },
  workspaceOptionText: {
    color: colors.textPrimary,
    flex: 1,
    fontSize: typeScale.body,
    lineHeight: lineHeight.body,
    fontWeight: fontWeight.medium,
    minWidth: 0,
  },
  workspaceProjectRow: {
    alignItems: 'center',
    borderRadius: radius.container,
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 48,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.xs,
  },
  workspaceProjectText: {
    flex: 1,
    minWidth: 0,
  },
  workspaceProjectTitle: {
    color: colors.textPrimary,
    fontSize: typeScale.body,
    lineHeight: lineHeight.body,
    fontWeight: fontWeight.medium,
  },
  workspaceProjectPath: {
    color: colors.textTertiary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    marginTop: 1,
  },
  workspaceEmptyText: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    paddingHorizontal: spacing.sm,
    paddingVertical: spacing.sm,
  },
  workspaceDivider: {
    backgroundColor: colors.border,
    height: StyleSheet.hairlineWidth,
    marginVertical: spacing.xs,
  },
  worktreeToggleWrap: {
    gap: spacing.xs,
  },
  worktreeSlotPlaceholder: {
    height: 44,
  },
  worktreeControlTouchWrap: {
    alignItems: 'center',
    alignSelf: 'flex-start',
    justifyContent: 'center',
    maxWidth: '100%',
    minHeight: 44,
  },
  worktreeControl: {
    alignItems: 'stretch',
    flexDirection: 'row',
    height: 44,
    maxWidth: '100%',
    position: 'relative',
  },
  worktreeControlBackground: {
    backgroundColor: colors.surfaceChip,
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    bottom: 5,
    left: 0,
    position: 'absolute',
    right: 0,
    top: 5,
  },
  worktreeControlChecked: {
    borderColor: colors.borderStrong,
  },
  worktreeBranchSegment: {
    alignItems: 'center',
    flexDirection: 'row',
    flexShrink: 1,
    gap: spacing.xs,
    minHeight: 44,
    minWidth: 72,
    paddingLeft: spacing.sm,
    paddingRight: spacing.xs,
  },
  worktreeBranchLabel: {
    color: colors.textSecondary,
    flexShrink: 1,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.caption,
    minWidth: 0,
  },
  worktreeControlDivider: {
    alignSelf: 'center',
    backgroundColor: colors.border,
    height: 16,
    width: StyleSheet.hairlineWidth,
  },
  worktreeToggleRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.xs,
    minHeight: 44,
    paddingLeft: spacing.xs,
    paddingRight: spacing.sm,
  },
  worktreeCheckbox: {
    alignItems: 'center',
    borderColor: colors.borderStrong,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    height: 18,
    justifyContent: 'center',
    width: 18,
  },
  worktreeCheckboxChecked: {
    backgroundColor: colors.cta,
    borderColor: colors.cta,
  },
  worktreeToggleLabel: {
    color: colors.textSecondary,
    flexShrink: 1,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.caption,
    minWidth: 0,
  },
  worktreeCaption: {
    color: colors.textTertiary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    marginLeft: spacing.sm,
  },
  worktreeCheckoutErrorCaption: {
    color: colors.errorText,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
    marginLeft: spacing.sm,
  },
  worktreeCheckoutNoticeCard: {
    gap: spacing.xs,
    marginLeft: spacing.sm,
    marginTop: spacing.xs,
  },
  worktreeCheckoutNoticeTop: {
    alignItems: 'flex-start',
    flexDirection: 'row',
    gap: spacing.xs,
  },
  worktreeCheckoutNoticeActions: {
    alignItems: 'flex-start',
    flexDirection: 'row',
  },
  worktreeCheckoutNoticeText: {
    color: colors.textSecondary,
    flex: 1,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
  },
  worktreeCheckoutUndoBtn: {
    alignItems: 'center',
    backgroundColor: colors.surfaceChip,
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    gap: spacing.xs,
    minHeight: 28,
    paddingHorizontal: spacing.sm,
  },
  worktreeCheckoutUndoText: {
    color: colors.textPrimary,
    fontSize: typeScale.caption,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.caption,
  },
  worktreeCheckoutDismissBtn: {
    alignItems: 'center',
    height: 28,
    justifyContent: 'center',
    width: 28,
  },
  worktreeBranchStatusRow: {
    alignItems: 'center',
    borderRadius: radius.pill,
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 48,
    paddingHorizontal: spacing.sm,
  },
  worktreeBranchStatusText: {
    color: colors.textSecondary,
    flex: 1,
    fontSize: typeScale.body,
    lineHeight: lineHeight.body,
    fontWeight: fontWeight.regular,
  },
  hint: { color: colors.textSecondary, fontSize: typeScale.footnote, lineHeight: lineHeight.caption },
  errorText: {
    color: colors.textSecondary,
    fontSize: typeScale.footnote,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.caption,
    paddingHorizontal: spacing.md,
  },
  browsePanel: {
    backgroundColor: colors.surfaceElevated,
    borderColor: colors.border,
    borderRadius: radius.container,
    borderWidth: StyleSheet.hairlineWidth,
    gap: spacing.sm,
    padding: spacing.md,
  },
  browseHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
  },
  browsePath: {
    color: colors.textSecondary,
    flex: 1,
    fontSize: typeScale.caption,
    fontWeight: fontWeight.regular,
    lineHeight: lineHeight.caption,
    minWidth: 0,
  },
  workspaceQuickPickRow: {
    gap: spacing.sm,
    paddingVertical: spacing.xs,
  },
  workspaceQuickPick: {
    backgroundColor: colors.surfaceChip,
    borderRadius: radius.pill,
    justifyContent: 'center',
    minHeight: 34,
    paddingHorizontal: spacing.md,
  },
  workspaceQuickPickText: {
    color: colors.textPrimary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium,
  },
  browseActions: {
    flexDirection: 'row',
    gap: spacing.sm,
  },
  browseActionButton: {
    alignItems: 'center',
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: 'center',
    minHeight: 34,
    paddingHorizontal: spacing.md,
  },
  browseActionText: {
    color: colors.textSecondary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.medium,
  },
  browseDriveRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
  },
  browseDriveLabel: {
    color: colors.textSecondary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.regular,
  },
  browseDriveOptions: {
    alignItems: 'center',
    gap: spacing.sm,
    minHeight: 44,
  },
  browseDriveHit: {
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 44,
    minWidth: 44,
  },
  browseDriveCurrent: {
    backgroundColor: colors.cta,
    borderColor: colors.cta,
  },
  browseDriveCurrentText: {
    color: colors.ctaText,
  },
  browseHiddenToggle: {
    alignItems: 'center',
    alignSelf: 'flex-start',
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 44,
  },
  browseCheckbox: {
    alignItems: 'center',
    borderColor: colors.borderStrong,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    height: 20,
    justifyContent: 'center',
    width: 20,
  },
  browseCheckboxChecked: {
    backgroundColor: colors.cta,
    borderColor: colors.cta,
  },
  browseHiddenLabel: {
    color: colors.textSecondary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    fontWeight: fontWeight.regular,
  },
  browseList: { maxHeight: 200 },
  browseListContent: { gap: spacing.sm },
  browseRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 42,
  },
  browseEntryButton: {
    flex: 1,
    minWidth: 0,
  },
  browseEntryName: { color: colors.textPrimary, fontSize: typeScale.caption, lineHeight: lineHeight.caption, fontWeight: fontWeight.medium },
  browseEntryPath: { color: colors.textTertiary, fontSize: typeScale.micro, lineHeight: lineHeight.micro, marginTop: 2 },
  browseSelectButton: {
    alignItems: 'center',
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: 'center',
    minHeight: 32,
    paddingHorizontal: spacing.md,
  },
  composerCard: {
    gap: 6,
  },
  paletteRow: {
    alignItems: 'center',
    borderBottomWidth: 0,
    borderRadius: radius.container,
    flexDirection: 'row',
    gap: spacing.sm,
    minHeight: 42,
    paddingHorizontal: spacing.md,
  },
  palettePrimary: {
    color: colors.textPrimary,
    flex: 1,
    fontSize: typeScale.body,
    lineHeight: lineHeight.body,
    fontWeight: fontWeight.medium,
    minWidth: 0,
  },
  paletteSecondary: {
    color: colors.textTertiary,
    fontSize: typeScale.caption,
    lineHeight: lineHeight.caption,
    maxWidth: 160,
  },
  voicePillFill: { overflow: 'hidden', width: '100%' },
  composerIconButton: {
    alignItems: 'center',
    backgroundColor: colors.sheetActionSurface,
    borderColor: colors.sheetActionBorder,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    height: MOBILE_COMPOSER_CONTROL_SIZE,
    justifyContent: 'center',
    width: MOBILE_COMPOSER_CONTROL_SIZE,
  },
  composerCompactLeading: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.xs,
    height: MOBILE_COMPOSER_MIN_TOUCH_TARGET,
    marginRight: spacing.xs,
    minWidth: MOBILE_COMPOSER_MIN_TOUCH_TARGET,
  },
  composerCompactAttachmentHit: {
    alignItems: 'center',
    height: MOBILE_COMPOSER_MIN_TOUCH_TARGET,
    justifyContent: 'center',
    width: MOBILE_COMPOSER_MIN_TOUCH_TARGET,
  },
  composerIconButtonActive: {
    backgroundColor: colors.surfaceChip,
    borderColor: colors.borderStrong,
  },
  voiceStatusRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: spacing.sm,
    paddingHorizontal: spacing.xs,
  },
  voiceStatusText: {
    color: colors.textSecondary,
    flex: 1,
    fontSize: typeScale.footnote,
    lineHeight: lineHeight.caption,
  },
  voiceStatusButton: {
    alignItems: 'center',
    borderRadius: radius.pill,
    height: MOBILE_COMPOSER_CONTROL_SIZE,
    justifyContent: 'center',
    width: MOBILE_COMPOSER_CONTROL_SIZE,
  },
  voiceRetryButton: {
    alignItems: 'center',
    backgroundColor: colors.surfaceChip,
    borderColor: colors.border,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexShrink: 0,
    justifyContent: 'center',
    minHeight: 28,
    paddingHorizontal: spacing.sm,
  },
  voiceRetryButtonText: {
    color: colors.textPrimary,
    fontSize: typeScale.caption,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.caption,
  },
  voiceDraftOverlay: {
    ...StyleSheet.absoluteFill,
    overflow: 'hidden',
  },
  voiceDraftOverlayContent: {
    paddingBottom: COMPOSER_TEXT_PADDING_BOTTOM,
    paddingHorizontal: COMPOSER_TEXT_HORIZONTAL_PADDING,
    paddingTop: COMPOSER_TEXT_PADDING_TOP,
  },
  voiceDraftOverlayContentGeometric: {
    paddingBottom: COMPOSER_TEXT_GEOMETRIC_PADDING_BOTTOM,
    paddingTop: COMPOSER_TEXT_GEOMETRIC_PADDING_TOP,
  },
  voiceDraftMeasuredBlock: {
    minHeight: MOBILE_COMPOSER_INPUT_LINE_HEIGHT,
    position: 'relative',
  },
  voiceDraftText: {
    color: colors.textPrimary,
    ...MOBILE_COMPOSER_DRAFT_TEXT_STYLE,
  },
  voiceDraftListeningPrompt: {
    alignItems: 'center',
    flexDirection: 'row',
    minHeight: MOBILE_COMPOSER_INPUT_LINE_HEIGHT,
  },
  voiceDraftListeningText: {
    color: colors.textPlaceholder,
    ...MOBILE_COMPOSER_DRAFT_TEXT_STYLE,
  },
  composerToolbarWrap: {
    flexShrink: 1,
    position: 'relative',
    zIndex: 30,
  },
  modelPill: {
    alignItems: 'center',
    backgroundColor: colors.sheetActionSurface,
    borderColor: colors.sheetActionBorder,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    flexShrink: 1,
    gap: spacing.xs,
    justifyContent: 'flex-start',
    minHeight: MOBILE_COMPOSER_CONTROL_SIZE,
    minWidth: 0,
    paddingHorizontal: spacing.md,
  },
  modelPillText: {
    color: colors.textPrimary,
    flexShrink: 1,
    fontSize: typeScale.caption,
    fontWeight: fontWeight.medium,
    lineHeight: lineHeight.caption,
    minWidth: 0,
  },

  sendButton: {
    alignItems: 'center',
    backgroundColor: colors.cta,
    borderColor: colors.cta,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
    height: MOBILE_COMPOSER_CONTROL_SIZE,
    justifyContent: 'center',
    width: MOBILE_COMPOSER_CONTROL_SIZE,
  },
  sendButtonDisabled: {
    backgroundColor: colors.surfaceChip,
    borderColor: colors.border,
  },
  sendButtonPressed: { opacity: 0.86 },
  pressed: mobileInteractionStyles.pressed,
  disabled: { opacity: 0.44 },
});
