import { onDemandWorktreeRequest, type WorktreeMode } from '@cindy/maker-shared/worktree-paths';
import { askRepositoryTrust } from '@/lib/repositoryTrust';
import { buildUserMessageAttachmentPayload } from '@/lib/messageAttachmentPayload';
import { isComposerAttachmentDrag } from '@/lib/composerDrop';
import {
  alternateDraftModelFor,
  applyAlternateDraftModel,
  buildRecoveredRemoteAlternateLogFields,
  resolveDraftModelRouteProvenanceForSavedDraft,
  setAlternateDraftModel,
  shouldReleaseRemoteAlternateForRecoveredDefault,
  useAlternateDraftModel,
} from './alternateDraftModel';
import { useProjectInfo } from './hooks/useProjectInfo';
import { subscribeProjectImportCompletion } from './lib/projectImportStore';
import { ProjectSettingsDialog } from './sidebar/ProjectSettingsDialog';
import { ResolvedProjectIcon } from './sidebar/ResolvedProjectIcon';
import { LocalModelCatalogNotice } from '@/components/new-chat/LocalModelCatalogNotice';
import { PluginUiEnablePrompt } from '@/components/new-chat/PluginUiEnablePrompt';
import { askPluginModelRoute, usePluginModelsState, writePluginModelRouteNote } from './pluginModelRoute';
import {
  requestPluginEnginesRefresh,
  useDevicesPluginEngines,
  useRememberedDevicePluginEngines,
  usePluginEngines,
  usePluginEnginesSettled,
  useRemotePluginEngines,
} from '@/hooks/usePluginEngines';
import {
  pluginEngineConfigFields,
  withPluginEngineConfig,
  controlledPluginEngineSources,
  PLUGIN_ENGINE_DEFAULT_MODEL,
  pluginEnginePermissionMode,
  pluginEngineSessionCreateFields,
  remotePluginEngineChoices,
  resolveActivePluginEngine,
  restrictedPluginEngine,
  type ActivePluginEngine,
  type PluginEngineChoice,
  type PluginEngineSelection,
  type PluginEngineSource,
} from '@/lib/pluginEngineSelection';
import { useRemoteProviderDisable } from '@/lib/remoteProviderDisable';
import { bindModelGroupSession, buildModelGroupRouteNote, commitModelGroupDecision, deviceLinkNameSources, modelGroupLocationNameFrom, routeSourceNameForSelf, useModelGroups, writeModelGroupRouteNote } from '../model-groups/modelGroupsClient';
import { isExcludedDraftFallback, modelGroupOwnerDevice, resolveDraftModelGroup } from '../model-groups/draftModelGroupRouting';
import {
  attachedSourceRouteForPluginEngine,
  implicitSourceRouteSelection,
  isLocalCustomModelGroupSelection,
  resolveDraftPluginSourceRoute,
  userDefinedModelGroupRoutes,
} from '../model-groups/sourceRouteProviders';
import { bindDeviceModelGroupSession, commitDeviceModelGroupDecision, prebindDeviceModelGroupSession, useDeviceModelGroups, useDevicesModelGroups, writeDeviceModelGroupRouteNote } from '../model-groups/remoteModelGroups';
import { findModelGroupRoute, isBelowReserveUnavailable, MODEL_GROUPS_DEFAULTS, sanitizeLocalCustomModelGroupSelection, sanitizeLocalDraftModelGroupSelection, sanitizeModelGroupSelection, type ModelGroupResolvedRoute, type ModelGroupsConfig, type ModelGroupSelection } from '../../../shared/modelGroups';
import {
  isPluginEngineEffort,
  isPluginEnginePermissionModeId,
  pluginEngineHostProviderIdFromProviderId,
  pluginEngineKeyFromProviderId,
} from '../../../shared/pluginEngines';
import type { GhostModelRoute, GhostPickerModel } from '../../../shared/ghost';
import { deviceDisplayName } from '@/lib/deviceName';
import { selfDeviceName } from '@/components/settings/deviceLabels';
import { useRemoteDraftDefaults, useRemoteDraftSelection, useRemoteDraftPush } from './useRemoteDraftDefaults';
import { isModelEnabled, useModelVisibilityVersion } from '@/state/modelVisibilityPrefs';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { DraftDirectoryRecovery, type DraftDirectoryRecoveryContext } from './draftDirectoryRecovery';
import { DraftDirectoryRecoveryNotice } from './DraftDirectoryRecoveryNotice';
import { NEW_MAKER_DRAFT_KEY, pluginQuestionKey, remoteNewMakerDraftKey } from './newMakerDraftKeys';
import { captureNewTaskDraftSubmission, markDraftSelectionEdited } from './newTaskDraftSubmission';
import { CreateWorkerPopover, type CreateWorkerForm } from './CreateWorkerPopover';
import { isOrcaTeamModeEnabled } from './orcaTeamMode';
import { readLegacyTeamMember } from './workerTeamDraft';
import { BUILTIN_WORKER_ROLES } from './workerTemplates';
import { orcaTeamEnableRuns } from './orcaTeamEnableRun';
import { useOrcaTeamSettingsRestore } from './orcaTeamSettingsReturn';
import { startNewTaskTeam } from './startNewTaskTeam';
import {
  followNewTaskTeamHost,
  getNewTaskTeamMembersToRecheck,
  getNewTaskTeamMembersWithStaleLeadProject,
  hasWorkerPermissionSnapshot,
} from './newTaskTeamDraft';
import { clearNewTaskWorkerTeamDraftMemory, newTaskWorkerTeamDraftScope, useWorkerTeamDraftMemory } from './workerTeamDraftMemory';
import { leadDefaultFromDraft } from '@/state/workerCreationPrefs';
import { createWorkerLabel, requestWorkerLabelSuggestions, workerRoleForLabel } from './workerLabel';
import { useLocation, useNavigate, useOutletContext } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { useAuth } from '@/contexts/AuthContext';
import {
  beginPendingCreatedTaskWorkspace,
  endPendingCreatedTaskWorkspace,
  getLastCreatedTaskWorkspace,
  getLastDeviceTaskWorkspace,
  rememberCreatedTaskWorkspace,
  rememberDeviceTaskWorkspace,
  resolveDeviceSwitchWorkspace,
  type PendingCreatedTaskWorkspaceToken,
} from '@/state/lastCreatedTaskWorkspace';
import {
  getRecentDeviceUsage,
  mergeDeviceRecencyMaps,
  recordRecentDeviceUsage,
} from '@/state/recentDeviceUsage';
import { getDefaultNewTaskWorkingDir } from '@/state/defaultNewTaskWorkingDir';
import { themeService } from '@/themes/theme-service';
import type { Theme as ColorTheme } from '@/themes/types';
import { BRAND_ICON_SIZE, ThemeBrandLockup } from '@/components/branding/ThemeBrandLockup';
import { useDraftHeaderWrapMotion } from './useDraftHeaderWrapMotion';
import { ChatInput } from '@/components/new-chat/ChatInput';
import { useTaskBotMentions } from './hooks/useTaskBotMentions';
import { stripDraftProjectMentions, stripLocalMentionChips } from './lib/draftProjectMentions';
import { useNewMakerWorkspaceVisibility } from './hooks/useNewMakerWorkspaceVisibility';
import { usePendingWorkdirRestore } from './hooks/usePendingWorkdirRestore';
import {
  WorktreeChipsRow,
  type DivergedBranchResolveInfo,
  type SelectedExistingWorktree,
  type WorkspaceCleanupRequestInfo,
  type WorktreeDefaultSource,
  type WorktreeDetectView,
  type CheckoutBranchView,
} from '@/components/new-chat/WorktreeChipsRow';
import { buildBranchConflictResolvePrompt } from '@/lib/branchConflictPrompt';
import { buildBranchCleanupPrompt } from '@/lib/branchCleanupPrompt';
import { checkDraftBranchBeforeStart } from './newMakerDraftBranchCheck';
import { resolveDraftWorktreeBeforeSend } from './draftWorktreeReadiness';
import {
  FolderPickerPopover,
  type FolderPickerDeviceScope,
  type FolderPickerSelectSource,
} from '@/components/new-chat/FolderPickerPopover';
import { DeviceSwitcherPill } from '@/components/new-chat/DeviceSwitcherPill';
import { DeviceShareDraft, prepareSharedDraft, sharedRequest, type SharedDraft } from '@/features/device-link/DeviceShareDraft';
import { useDeviceShares } from '@/features/device-link/useDeviceShares';
import { WorktreeCreatingOverlay } from '@/components/new-chat/WorktreeCreatingOverlay';
import {
  AddRemoteProjectDialog,
  type RemoteProjectTarget,
} from '@/components/new-chat/AddRemoteProjectDialog';
import { useHasAnyRemoteTarget } from '@/hooks/useHasAnyReadyRemoteHost';
import { hostDraftTargetIssue, useHostClientTargets } from '@/hooks/useHostClientTargets';
import { useLocalProviderGroups } from '@/features/provider-group/useLocalProviderGroups';
import { hostRemoteTargetErrorI18nKey } from '../../../shared/hostRemoteTargets';
import { useSelectableDevices, deviceLinkDisplayName } from '@/hooks/useControllableDevices';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { useModelRouteDevices } from '@/hooks/useModelRouteDevices';
import { modelCatalogKey } from '../../../shared/controlledModelCatalog';
import { useProviderShareAgentDevices } from '@/features/provider-share/useProviderShareAgentDevices';
import { isProviderShareAgentDeviceId } from '../../../shared/providerShare';
import {
  COMPOSER_DRAFT_NEW_SESSION_KEY,
  isCloudDeviceId,
  isScopedPeer,
  isSharedTaskPeer,
} from '@cindy/device-link';
import {
  controlledComputerSupportsRemoteAgent,
  selectControlledTaskAgentDevices,
} from '@/lib/controlledTaskAgentLocation';
import { useProviderOnboarding } from '@/hooks/useProviderOnboarding';
import { YearRecapGift } from './YearRecapGift';
import { HomeZeroModelAction } from './HomeZeroModelAction';
import { HomeEmptyImportCard, dismissHomeEmptyImport } from '@/components/onboarding/HomeEmptyImportCard';
import { resolveDeviceLinkSubmission } from './deviceLinkCreateArgs';
import { consumePendingRemoteCollab } from './remoteCollabHandoff';
import { createRemoteSessionSubscription, ensureActiveRemoteSessionSubscription } from '@/lib/remoteSessionSubscription';
import {
  buildTaskCreationPreview, commitRemoteSessionHandoff, createRemoteSessionForPreview, previewRemoteCreation,
  rememberRemoteCreationRetry, remoteCreationRetryId, updateRemoteCreationAttachments,
  updateRemoteCreationPrecreatedWorktree,
} from './remoteSessionHandoff';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import {
  dbToMakerAgentKind,
  normalizeDbAgentKind,
  type MakerAgentKindWire,
} from '../../../shared/agentKindConversion';
import { getBranchName } from '../../../shared/managedWorktreeBranches';
import { AgentSelect } from '@/components/new-chat/AgentSelect';
import { TopRightChipStack, TopRightChipStackProvider } from '@/components/chat/TopRightChipStack';
import { useDraftInputPosition } from '@/hooks/useChatLayoutPreference';
import { STANDARD_CHAT_MESSAGE_WIDTH, useProportionalWidth } from '@/hooks/useProportionalWidth';
import { useCCSessionsSummary } from '@/hooks/useCCSessions';
import { useVendorAuthGate } from '@/hooks/useVendorAuthGate';
import { useAttachments } from '@/hooks/useAttachments';
import {
  switchVendor,
  getDraft,
  rebaseDraftFromStorage,
  getDraftPermissionPreference,
  resolveBuiltinVendorPermissionMode,
  setDraftPermissionMode,
  patchDraft,
  updatePluginEngineEffortIfCurrent,
  clearUnavailableRemoteAgentDevice,
  clearUnavailableRemotePluginEngine,
  isDraftSourcePinned,
  patchCollab,
  patchVendorPrefs,
  patchVendorPrefsPreservingModelChoice,
  applySuggestedDefaultTuple,
  applySilentSwitchDraftTuple,
  fallbackUnavailableVendor,
  markDefaultTupleCustomized,
  clearDefaultTupleTuningCustomization,
  resetDraftWorkspaceTargets,
  getFastModeForModel,
  resolveDraftWorktreeTarget,
  setFastModeForModel,
  setEffortForModel,
  resolveLocalWorktreeDefaults,
  setProjectWorktreePreference,
  setWorktreePreference,
  useNewMakerDraft,
  isOmittedHostAcpCollabIncompatibleWithLead,
  type VendorPrefs,
  type CollabDraft,
  type NewMakerDraft,
} from '@/state/newMakerDraft';
import {
  hasAnyModelEngineOverride,
  useModelEnginePrefsVersion,
} from '@/state/modelEnginePrefs';
import {
  setDraftFavoriteAnchor,
  setSessionFavoriteAnchor,
  useDraftFavoriteAnchor,
  type DraftFavoriteAnchor,
} from '@/state/favoriteAnchorMemory';
import {
  getProviderModelEffort,
  getProviderModelFast,
  hasAnyProviderModelOverride,
  setProviderModelFast,
  useProviderModelMemoryVersion,
} from '@/state/providerModelMemory';
import {
  applyWorkdirDraftModel,
  buildBuiltinWorkdirModelChoice,
  evaluateWorkdirModelChoiceSelectability,
  formatWorkdirModelCueSignature,
  getRestoredWorkdirDraftState,
  getWorkdirModelChoice,
  isWorkdirBuiltinChoiceSelectable,
  isWorkdirPluginEngineChoiceSelectable,
  normalizeWorkdirMemoryKey,
  setRestoredWorkdirDraftState,
  setWorkdirModelChoice,
  type RestoredWorkdirDraftState,
  type WorkdirModelChoice,
  type WorkdirModelSelectabilityContext,
} from '@/state/workdirModelMemory';
import { useAgentDeviceModelMemoryVersion } from '@/state/agentDeviceModelMemory';
import {
  deliverRecoverableHandoff,
  RECOVERY_TTL_MS,
  rememberRecoverableHandoff,
  setPending,
  setPendingGoal,
  takeRecoverableHandoffPayload,
  type PendingGoalPayload,
} from '@/state/pendingFirstMessage';
import {
  clearDraftAndNotify as clearComposerDraftAndNotify,
  flushDraft,
  getDraft as getComposerDraft,
  getDraftPresence as getComposerDraftPresence,
  getComposerSuggestionPrefixLength,
  plainTextToTiptapDoc,
  restoreRemoteOptimisticDraft,
  saveDraft as saveComposerDraft,
  setComposerSuggestionPrefix,
  setDraftPermissionOverride,
  subscribeDraftContent,
  tiptapDocHasContent,
  watchRemoteComposerDraft,
  clearComposerVoiceDictation,
} from '@/lib/composerDraftStore';
import { normalizeComposerDocumentJSON } from '@/lib/composerListDocument';
import { useProvisionalDraftEmptyCleanup } from './hooks/useProvisionalDraftEmptyCleanup';
import {
  canOpenProvisionalDraftTask,
  composerDocPlainText,
  discardProvisionalDraftTask,
  ensureProvisionalDraftTask,
  prepareProvisionalDraftForSend,
  previewProvisionalDraftTitle,
  provisionalDraftArgsKey,
  provisionalDraftTaskGeneration,
  provisionalDraftTaskId,
  provisionalDraftTaskIdForCurrentOwner,
  takeProvisionalDraftTask,
  type ProvisionalDraftCreateArgs,
} from './provisionalDraftTask';
import type { JSONContent } from '@tiptap/core';
import { base64ToUint8Array } from '@/lib/fileTypeInference';
import {
  calibrateDraftModel,
  filterHealthyDraftProviders,
  isFallbackOnlyDefaultProvider,
  pickDraftProviderForModel,
  resolveCalibratedDraftProviderPreference,
  resolveDraftFastProviderId,
  resolveDraftProviderForModel,
  resolveDraftSessionProviderId,
  type DraftModelCalibrationResult,
} from '@/lib/draftModelCalibration';
import { resolveNewMakerDefaultTuple, resolveSilentSwitchDraftTuple } from '@/lib/newMakerDefaultTuple';
import { RUN_LOCATION_LOCAL } from '@/lib/providerRunLocation';
import { useProviderBorrow } from '@/hooks/useProviderBorrow';
import { showWorktreeError } from '@/lib/worktreeToast';
import * as sessionService from '@/lib/sessionService';
import { sessionsStore } from '@/lib/sessionsStore';
import { clearSessionStarting, markSessionStarting } from '@/lib/sessionStartingStore';
import { emitAutoTitlePreview, emitAutoTitlePreviewCleared } from '@/lib/sessionsBus';
import { SystemCard } from '@/components/chat/SystemCard';
import { NewGoalDialog } from '@/components/new-chat/NewGoalDialog';
import { cleanupStagedChatAttachmentFiles } from '@/lib/chatAttachmentStageCleanup';
import type { GoalLimitValues } from '@/components/new-chat/GoalAdvancedLimits';
import { makerChatStore } from '@/lib/makerChatStore';
import {
  commandsForHelpCard,
  findSelectedWindowCollision,
  type UnifiedCommand,
  leadingSlashInvocation,
  loadAllCommands,
  type HelpCardCommand,
  rebaseInlineRangesAfterSlashCommandRewrite,
  rewritePiSkillMessageForSend,
  rewriteBuiltInSkillDraftForSend,
} from '@/lib/slashCommands';
import { useWorktreeCreation, worktreeCreationStore } from '@/lib/worktreeCreationStore';
import { resolveTaskWorktreeName } from '@/lib/worktreeModelNaming';
import { getWorktreeModelNamingEnabled } from '@/hooks/useWorktreeModelNamingPreference';
import { useRefreshWorktreeForSession } from '@/contexts/WorktreeContext';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { useStableCallback } from '@/hooks/useStableCallback';
import { crossAgentConvertService } from '@/lib/crossAgentConvertService';
import {
  consumeNewMakerDialogueTargetRequest,
  consumeNewMakerFolderPickerRequest,
  consumeNewMakerWorkspaceTargetRequest,
  isSameNewMakerDevice,
  newTaskTargetWorkingDir,
  readNewMakerDialogueTargetRequest,
  readNewMakerFolderPickerRequest,
  readNewMakerWorkspaceTargetRequest,
  type NewMakerWorkspaceTargetRequest,
  shouldPrefillDefaultNewTaskWorkingDir,
} from './lib/newMakerRouteState';
import { useCrossAgentMigrationDialog } from '@/hooks/useCrossAgentConvertPrompt';
import { getCollaborationStartErrorMessage } from './collaborationErrors';
import { resolveCollabEntryPolicy } from './collabEntryPolicy';
import { useCollabProjectPolicy } from './hooks/useCollabProjectPolicy';
import {
  createDeferredUiAssignment,
  dispatchDeferredUiAssignment,
  rememberDeferredUiAssignment,
  type DeferredUiAssignment,
} from './deferredUiAssignment';
import { CrossAgentConvertDialog } from '@/components/ui/cross-agent-convert-dialog';
import type { MakerVendor } from '@/lib/ccAgent.types';
import { ChevronDown, MessageSquare, MonitorSmartphone, Sparkles } from 'lucide-react';
import { VendorIcon } from '@/components/sidebar/VendorIcon';
import { HomeSuggestionList } from './HomeSuggestionList';
import { type HomeSuggestionId, homeSuggestionPromptKey } from './homeSuggestions';
import {
  buildHomeTaskCatalog,
  pluginSuggestionComposerText,
  pluginSuggestionDisplayText,
  readPluginRecommendationSnapshot,
  type HomeTaskSuggestion,
} from './pluginHomeSuggestions';
import { useInstalledGhosts } from '@/cindy-brain/useInstalledGhosts';
import { installedGhostLogicalIdentity, installedGhostStoragePart } from '../../../shared/pluginIdentity.js';
import { usePluginInPlace } from '@/features/plugin/lib/pluginInPlace';
import {
  getPendingPluginSuggestion,
  startPendingPluginSuggestion,
  takePendingPluginSuggestion,
  type PluginSuggestionRequest,
} from './pendingPluginSuggestion';
import { usePluginSkillSetup } from './pluginSkillSetup';
import { filterGhostsForWorkdir, useWorkdirDisabledGhostIds } from '@/cindy-brain/ghostWorkdirFilter';
import type { Effort, PermissionMode } from '@/lib/userPreferences.types';
import {
  type AttachedFile,
  type MentionedResource,
} from '@/lib/fileTypes';
import type { PastedTextRange, SlashCommandRange } from '@/lib/imageRef';
import type { AgentInputReference } from '@cindy/maker-shared/agent-input-projection';
import {
  DEFAULT_DRAFT_SESSION_TITLE,
  deriveOptimisticSessionTitle,
  normalizeAutoTitle,
  titleRepeatsInput,
} from '@cindy/maker-shared/session-title';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { InvisibleWindowDragStrip } from '@/components/layout/windowDrag';
import {
  attachGhostMediaToSession,
  getGhostMediaHandoverFromDataTransfer,
} from '@/cindy-brain/ghostMediaHandover';
import { isGlobalDropIntercepted } from '@/lib/globalDropIntercept';
import { classifyUnclassifiedDroppedItems, getDroppedFileItems } from '@/lib/fileDrop';
import { createLogger } from '@/lib/logger';
import { isDraftRemoteAccessDenied } from './draftRemoteAccessDenied';
import { getRemoteWorkingDirErrorMessage } from './remoteWorkingDirErrors';
import { getRemoteCreateEngineErrorMessage } from '@/lib/remoteCapabilityNotices';
import {
  classifyRemoteWorktreeDiscardFailure,
  createRemoteSessionWithPrecreatedWorktree,
  forgetPendingRemotePrecreatedWorktree,
  getRemoteWorktreeCleanupPendingMessage,
  isRemotePrecreatedWorktreeCleanupPendingError,
  isRemotePrecreatedWorktreeOwnerChangedError,
  markActiveRemotePrecreatedWorktree,
  parseRemoteWorktreeCreateResult,
  precreateRemoteDraftWorktree,
  registerPendingRemotePrecreatedWorktree,
  recoverPendingRemotePrecreatedWorktrees,
  releaseActiveRemotePrecreatedWorktree,
  RemotePrecreatedWorktreeCleanupPendingError,
  RemotePrecreatedWorktreeOwnerChangedError,
  type RemoteWorktreeCreateRequest,
} from './remotePrecreatedWorktree';
import {
  isLocalGoalWorktreeCleanupPendingError,
  prepareLocalGoalWorktree,
} from './localGoalWorktree';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerPushStampCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { extractIpcError } from '@/utils/ipcError';
import {
  applyPendingRemoteDraftPermission,
  getCachedRemoteSelectedAgentKind,
  getRemoteDraftEngineConfirmation,
  rememberRemoteDraftDefaults,
  rememberRemoteDraftPermission,
  rollbackRemoteDraftPermission,
  forgetRemoteDraftDefaults,
} from './remoteDraftDefaultsCache';
import { equivalentPermissionModes, isSharedPermissionMode } from '@cindy/maker-shared/permission-mode';
import { isRemoteDraftEngineFollowSettled, isRemoteDraftEngineManuallySelected, nextRemoteDraftEngine } from './remoteDraftEngineFollow';
import { resolveDraftModelPending, shouldApplyControlledDraftMirror } from './draftModelPending';
import { matchNavigationCommandName, matchWindowSlashCommandName, tryHandleNavigationCommand } from '@/lib/navigationCommands';
import {
  useAgentCapabilities,
  evictDeviceCapabilities,
  prefetchDeviceCapabilities,
  type AgentCapabilities,
} from '@/hooks/useAgentCapabilities';
import { useProviders } from '@/hooks/useProviders';
import { useAvailableAgents } from '@/hooks/useAvailableAgents';
import {
  useDeviceProviders,
  evictDeviceProviders,
  parseDeviceProvidersPayload,
  prefetchDeviceProviders,
} from '@/hooks/useDeviceProviders';
import {
  evictDeviceGitSafetySettings,
  prefetchDeviceGitSafetySettings,
} from '@/hooks/useGitSafetySettings';
import {
  useDraftProjectDisplayName,
  useProjectPickerOptions,
} from '@/hooks/useProjectPickerOptions';
import { useDeviceLinkProjects } from '@/hooks/useDeviceLinkProjects';
import {
  resolveFastSupported,
  filterChatBridgedCodexProviders,
  isDeviceModelVisible,
} from '@/lib/providerModels';
import {
  effectiveSourceIdForModel,
  getModel,
  isModelSelectableForNewRoute,
  providerOffersModel,
  connectedProvidersForAgent,
  reconcileInvocationEffort,
  chatEligibleSourcesForModel,
  displayNameOfStoredModelId,
  type ProviderView,
} from '@cindy/model-providers';
import { isSubscriptionDirectModel } from '../../../shared/subscriptionModels';
import {
  resolveDeviceLinkDraftDefaults,
  resolveDeviceLinkWorktreeEnabled,
  type DeviceLinkDraftSelection,
  type DeviceLinkWorktreeEnabledFrame,
  type RemoteDraftDefaults,
} from './deviceLinkDraftDefaults';
import {
  controlledAgentDeviceDraftDefaults,
  useControlledLeadAgentMirror,
} from './controlledLeadAgentMirror';
import { recallAgentDeviceSelection, rememberAgentDeviceSelection } from './agentDeviceDraftMemory';
import { makeMirrorAccessors, replaceScope, clearScope } from '@/state/deviceLinkModelMirror';
import { resolveRemoteModelListStatus, type ModelMemoryAccessors } from '@/components/new-chat/ModelSelector';
import { remoteAgentProviders } from '@/components/new-chat/unifiedModelSelection';
import {
  resolveNewMakerDraftRightSidebar,
  setDraftRightSidebarComposerKey,
} from './newMakerDraftRightSidebar';
import {
  resolveNewMakerDraftEffort,
  savedDraftModelIssue,
  savedPluginEngineIssue,
  savedPluginEngineSelection,
} from './newMakerDraftModelPrefs';
import {
  loadSshSessionModelSelection,
  SshModelSelectionError,
  workdirBuiltinSshModelPreference,
} from './sshSessionModelSelection';
import { useSshCodexProviders } from '@/hooks/useSshCodexProviders';
import { mergeSshCodexCatalog, type SshCodexCatalog } from '@/lib/sshCodexCatalog';
import { useSshCodexDraftSelection } from './useSshCodexDraftSelection';
import { closeAllTabs as closeRightSidebarTabs } from '@/features/right-sidebar/store';
import { revealOrcaWorkersTab } from '@/features/right-sidebar/plugins/orca-workers/actions';
import { setProjectAlias } from '@/lib/projectAliasService';
import { normalizeProjectKey, projectIdentityKey, projectIdentityKeyForSession } from './lib/projectGrouping';
import { selectDraftProject } from './lib/projectOrderHold';
import { requestSidebarProjectRestore } from './lib/sidebarProjectRestore';
import { isProjectHidden } from './lib/sidebarProjectVisibility';

const log = createLogger('NewMakerDraftRoute');
const IS_MAC_PLATFORM = typeof window !== 'undefined' && window.electronAPI?.platform === 'darwin';
const NO_PLUGIN_ENGINES: readonly PluginEngineChoice[] = Object.freeze([]);
const NO_PROVIDERS: ProviderView[] = [];

interface DraftWorktreeBranchTarget {
  deviceId: string | null;
  baseRepo: string | null;
}

interface DraftWorktreeBranchSync {
  deviceId: string | null;
  baseRepo: string;
  revision: number;
  status: 'ready' | 'unsupported' | 'loading';
  sourceBranch?: string;
}

function sameDraftWorktreeBranchTarget(
  left: DraftWorktreeBranchTarget,
  right: DraftWorktreeBranchTarget,
): boolean {
  return left.deviceId === right.deviceId && left.baseRepo === right.baseRepo;
}

function parseDraftWorktreeBranchSnapshot(
  value: unknown,
): NewMakerWorktreeBranchPreferenceSnapshot | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Partial<NewMakerWorktreeBranchPreferenceSnapshot>;
  if (
    typeof candidate.baseRepo !== 'string' ||
    candidate.baseRepo.length === 0 ||
    typeof candidate.sourceBranch !== 'string' ||
    candidate.sourceBranch.length === 0 ||
    typeof candidate.revision !== 'number' ||
    !Number.isSafeInteger(candidate.revision) ||
    candidate.revision < 0
  )
    return null;
  return candidate as NewMakerWorktreeBranchPreferenceSnapshot;
}

function isWorktreeBranchPreferenceChannelUnsupported(error: unknown): boolean {
  if (extractIpcError(error)?.code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED') return true;
  return error instanceof Error && /\[(?:DEVICE_LINK_)?CHANNEL_NOT_ALLOWED\]/.test(error.message);
}

function makeDraftSessionId(): string {
  return crypto.randomUUID();
}

export { NEW_MAKER_DRAFT_KEY };

const DRAFT_IMAGE_URL_PREFIX = `xdt-image://${NEW_MAKER_DRAFT_KEY}/`;
const DRAFT_INPUT_WIDTH_BREAKPOINTS = [560, 600, 700] as const;

function optimisticFirstMessageTitle(
  message: string,
  files: AttachedFile[] | undefined,
  mentions: MentionedResource[] | undefined,
  opts: { quotesEncoded?: boolean; agentReferences?: AgentInputReference[] } | undefined,
  labels: { image: string; file: string },
): string | null {
  if (mentions?.length || opts?.agentReferences?.length || opts?.quotesEncoded) return null;
  const first = files?.[0];
  const title = deriveOptimisticSessionTitle({
    text: message,
    fileNames: (files ?? [])
      .filter((file) => !file.path?.startsWith('clipboard://'))
      .map((file) => file.originalName || file.name)
      .filter(Boolean),
    imageLabel: labels.image,
    fileLabel: labels.file,
    firstFileIsImage: first?.category === 'image',
  });
  return title || null;
}

async function draftEnableOrcaOptions(
  collab: CollabDraft,
  providers: ProviderView[],
  providersReady: boolean,
  deferDelegateTask = false,
  providersAgentDeviceId: string | null = null,
): Promise<Parameters<typeof window.electronAPI.maker.enableOrca>[1]> {
  const cfg = collab.workerConfig;
  const suggestionRequest = cfg && requestWorkerLabelSuggestions([cfg.role]);
  const suggestions = suggestionRequest ? await suggestionRequest : undefined;
  const label = cfg && createWorkerLabel(workerRoleForLabel(cfg.role, suggestions), []);
  if (collab.worker === 'acp') {
    return {
      workerAgent: 'acp',
      role: cfg?.role,
      label,
      ...(cfg?.botId ? { botId: cfg.botId } : {}),
      providerId: cfg?.providerId ?? undefined,
      model: cfg?.model,
      effort: cfg?.effort as Parameters<typeof window.electronAPI.maker.enableOrca>[1]['effort'],
      ...(cfg?.agentDeviceId !== undefined ? { agentDeviceId: cfg.agentDeviceId } : {}),
      ...(cfg?.executionDeviceId
        ? {
            executionDeviceId: cfg.executionDeviceId,
            ...(cfg.executionWorkingDir ? { workingDir: cfg.executionWorkingDir } : {}),
          }
        : {}),
      delegateTask: cfg?.initialTask,
      workerPermissionMode: cfg?.workerPermissionMode,
      ...(deferDelegateTask ? { deferDelegateTask: true } : {}),
    };
  }
  const preferredAgent = collab.worker === 'cc' ? 'claude-code' : collab.worker;
  const workerAgent: 'claude-code' | 'codex' | 'pi' = (() => {
    if (!providersReady) return preferredAgent;
    if (connectedProvidersForAgent(providers, preferredAgent).length > 0) return preferredAgent;
    const fallback = (['claude-code', 'codex', 'pi'] as const).find(
      (agent) =>
        agent !== preferredAgent && connectedProvidersForAgent(providers, agent).length > 0,
    );
    return fallback ?? preferredAgent;
  })();
  if (!cfg) return { workerAgent };
  if (cfg.modelGroup) {
    return {
      workerAgent: preferredAgent,
      role: cfg.role,
      label,
      ...(cfg.botId ? { botId: cfg.botId } : {}),
      model: cfg.model,
      modelGroup: cfg.modelGroup,
      ...(cfg.routeTaskEffort !== undefined ? { routeTaskEffort: cfg.routeTaskEffort } : {}),
      effort: cfg.effort as Parameters<typeof window.electronAPI.maker.enableOrca>[1]['effort'],
      fast: cfg.fast,
      providerId: cfg.providerId ?? undefined,
      agentDeviceId: cfg.agentDeviceId,
      ...(cfg.executionDeviceId ? { executionDeviceId: cfg.executionDeviceId, workingDir: cfg.executionWorkingDir } : {}),
      delegateTask: cfg.initialTask,
      workerPermissionMode: cfg.workerPermissionMode,
      ...(deferDelegateTask ? { deferDelegateTask: true } : {}),
    };
  }
  const workerLocation = cfg.agentDeviceId !== undefined && !cfg.executionDeviceId
    ? { agentDeviceId: cfg.agentDeviceId }
    : {};
  if (!cfg.botId && !cfg.executionDeviceId && workerLocation.agentDeviceId !== undefined && workerLocation.agentDeviceId !== providersAgentDeviceId) {
    return {
      workerAgent: preferredAgent,
      role: cfg.role,
      label,
      model: cfg.model,
      effort: cfg.effort as 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | undefined,
      fast: cfg.fast,
      providerId: cfg.providerId ?? undefined,
      delegateTask: cfg.initialTask,
      ...(deferDelegateTask ? { deferDelegateTask: true } : {}),
      workerPermissionMode: cfg.workerPermissionMode,
      ...workerLocation,
    };
  }
  if (cfg.botId || cfg.executionDeviceId) {
    return {
      workerAgent: preferredAgent,
      role: cfg.role,
      label,
      ...(cfg.botId ? { botId: cfg.botId } : {}),
      model: cfg.model,
      effort: cfg.effort as 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | undefined,
      fast: cfg.fast,
      providerId: cfg.providerId ?? undefined,
      delegateTask: cfg.initialTask,
      ...(deferDelegateTask ? { deferDelegateTask: true } : {}),
      workerPermissionMode: cfg.workerPermissionMode,
      ...(cfg.executionDeviceId ? { executionDeviceId: cfg.executionDeviceId } : {}),
      ...(cfg.agentDeviceId !== undefined ? { agentDeviceId: cfg.agentDeviceId } : {}),
      ...(cfg.executionWorkingDir ? { workingDir: cfg.executionWorkingDir } : {}),
    };
  }
  if (workerAgent !== preferredAgent) {
    return {
      workerAgent,
      role: cfg.role,
      label,
      ...(cfg.botId ? { botId: cfg.botId } : {}),
      delegateTask: cfg.initialTask,
      ...(deferDelegateTask ? { deferDelegateTask: true } : {}),
      workerPermissionMode: cfg.workerPermissionMode,
      ...workerLocation,
    };
  }
  const providerId = (() => {
    if (!cfg.providerId) return undefined;
    if (!providersReady) return cfg.providerId;
    const provider = connectedProvidersForAgent(providers, workerAgent).find(
      (p) => p.id === cfg.providerId,
    );
    if (!provider || !providerOffersModel(provider, cfg.model, workerAgent)) return undefined;
    const catalogModel = getModel(provider, cfg.model, workerAgent);
    return catalogModel &&
      isModelSelectableForNewRoute(catalogModel, { userProvider: provider.source === 'user' })
      ? cfg.providerId
      : undefined;
  })();
  return {
    workerAgent,
    role: cfg.role,
    label,
    ...(cfg.botId ? { botId: cfg.botId } : {}),
    model: cfg.model,
    effort: cfg.effort as 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | undefined,
    fast: cfg.fast,
    providerId,
    delegateTask: cfg.initialTask,
    ...(deferDelegateTask ? { deferDelegateTask: true } : {}),
    workerPermissionMode: cfg.workerPermissionMode,
    ...workerLocation,
  };
}

async function rehomeDraftAttachments(
  files: AttachedFile[] | undefined,
  sessionId: string,
  recovery?: { draftKey: string; onCopied: (files: AttachedFile[]) => void },
): Promise<AttachedFile[] | undefined> {
  if (!files || files.length === 0) return files;
  const migratedDraftUrls: string[] = [];
  const recoveredSession = recovery?.draftKey.match(/^remote-create-draft-([a-f0-9-]{36})$/i)?.[1];
  const rehomed = await Promise.all(
    files.map(async (f) => {
      if (f.category !== 'image') return f;
      if (!f.url && f.base64) {
        try {
          const buffer = base64ToUint8Array(f.base64);
          const cached = await window.electronAPI.cacheImageFromBuffer({
            sessionId,
            buffer,
            mimeType: f.mimeType,
            suggestedName: f.name,
          });
          return { ...f, url: cached.url, base64: undefined };
        } catch (err) {
          log.warn('rehomeDraftAttachments: base64 rehydrate failed, keep base64', err);
          return f;
        }
      }
      const isDraftCache = f.url?.startsWith(DRAFT_IMAGE_URL_PREFIX) ||
        (recoveredSession && f.url?.startsWith(`xdt-image://${recovery!.draftKey}/`));
      const isRecoveredImage = recoveredSession && recoveredSession !== sessionId &&
        f.url?.startsWith(`xdt-image://${recoveredSession}/`);
      if (f.url && (isDraftCache || isRecoveredImage)) {
        try {
          const meta = await window.electronAPI.cacheMediaForSession({
            url: f.url,
            sessionId,
          });
          if (isDraftCache) migratedDraftUrls.push(f.url);
          return { ...f, url: meta.url };
        } catch (err) {
          log.warn('rehomeDraftAttachments: draft-cache rehome failed, keep url', err);
          return f;
        }
      }
      return f;
    }),
  );
  recovery?.onCopied(rehomed);
  if (migratedDraftUrls.length > 0) {
    void window.electronAPI.cleanupCachedImages(migratedDraftUrls).catch(() => undefined);
  }
  return rehomed;
}

async function rehomeDraftBrowserComments<T extends { screenshot: AttachedFile }>(
  comments: T[] | undefined,
  sessionId: string,
): Promise<T[] | undefined> {
  if (!comments || comments.length === 0) return comments;
  return Promise.all(
    comments.map(async (comment) => {
      const rehomed = await rehomeDraftAttachments([comment.screenshot], sessionId);
      return rehomed?.[0] ? { ...comment, screenshot: rehomed[0] } : comment;
    }),
  );
}

function rewriteBrowserCommentsFromRehomedFiles<T extends { screenshot: AttachedFile }>(
  comments: T[] | undefined,
  rehomedFiles: AttachedFile[] | undefined,
): T[] {
  if (!comments?.length) return comments ?? [];
  const byId = new Map((rehomedFiles ?? []).map((file) => [file.id, file]));
  return comments.map((comment) => {
    const screenshot = byId.get(comment.screenshot.id);
    return screenshot ? { ...comment, screenshot } : comment;
  });
}

function excludeCommentScreenshots(
  files: AttachedFile[] | undefined,
  comments: readonly { screenshot: AttachedFile }[],
): AttachedFile[] {
  if (!files?.length) return files ?? [];
  if (comments.length === 0) return files;
  const commentIds = new Set(comments.map((comment) => comment.screenshot.id));
  return files.filter((file) => !commentIds.has(file.id));
}

function getCurrentRoutePath(): string {
  const raw =
    window.location.hash.startsWith('#') && window.location.hash.length > 1
      ? window.location.hash.slice(1)
      : window.location.pathname;
  const pathOnly = raw.split(/[?#]/)[0] || '/';
  return pathOnly.startsWith('/') ? pathOnly : `/${pathOnly}`;
}

function resetDraftWorkspaceAfterSend(): void {
  resetDraftWorkspaceTargets({ explicitNoProject: false });
}

interface DraftTargetRequest {
  deviceId: string | null;
  deviceName: string | null;
  workingDir: string | null;
  remoteHostId?: string | null;
  explicitNoProject?: boolean;
  clearExtraDirs?: boolean;
  remoteSnapshot?: {
    capabilities: AgentCapabilities;
    defaults: RemoteDraftDefaults | null;
    providers: ProviderView[];
  };
}

export function NewMakerDraftRoute() {
  const { state } = useLocation();
  const savedDraft = useNewMakerDraft();
  const { dataOwnerId, dataOwnerGeneration, isAuthenticated, ownerBoundaryPending } = useAuth();
  const sharedDevices = useDeviceShares(dataOwnerGeneration, !!dataOwnerId && isAuthenticated && !ownerBoundaryPending);
  const id = state?.remoteCreationRecoveryId;
  const recoveryKey = typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id)
    ? `remote-create-draft-${id}` : null;
  const specificKey = recoveryKey ?? pluginQuestionKey(state?.pluginQuestionKey);
  const routeKey = specificKey ?? NEW_MAKER_DRAFT_KEY;
  const composerKey = specificKey
    ?? (savedDraft.deviceLinkDeviceId
      ? remoteNewMakerDraftKey(savedDraft.deviceLinkDeviceId)
      : NEW_MAKER_DRAFT_KEY);
  return <NewMakerDraftForm key={routeKey} composerKey={composerKey} received={sharedDevices.received} />;
}

function NewMakerDraftForm({ composerKey: NEW_MAKER_DRAFT_KEY, received }: {
  composerKey: string; received?: import('../../../shared/deviceShare').DeviceShareView[];
}) {
  const { t, i18n } = useTranslation();
  const { dataOwnerId, dataOwnerGeneration } = useAuth();
  const [selectedShare, setSelectedShare] = useState<SharedDraft>();
  const sharedDraft = selectedShare?.generation === dataOwnerGeneration ? selectedShare : undefined;
  const sharedDevice = sharedDraft && received?.find(device => device.shareId === sharedDraft.shareId);
  const { savedDraft, visibleWorkingDir } = useNewMakerWorkspaceVisibility(NEW_MAKER_DRAFT_KEY);
  const { confirm } = useConfirmDialog();
  const [
    alternateModel,
    setAlternateModel,
    forgetRemoteAlternateDraftModel,
    attachAlternateModelGroup,
    inheritedRemoteAlternate,
  ] = useAlternateDraftModel(
    NEW_MAKER_DRAFT_KEY, dataOwnerGeneration, !savedDraft.deviceLinkDeviceId && !savedDraft.remoteHostId,
  );
  const localAlternate = alternateModel?.ownerGeneration === dataOwnerGeneration &&
    !savedDraft.deviceLinkDeviceId && !savedDraft.remoteHostId && !savedDraft.agentDeviceId
    ? alternateModel : null;
  const hasPinnedRemotePluginEngine = !!savedDraft.pluginEngine?.deviceId && savedDraft.pluginEngineSourcePinned === true;
  const currentWorkdirKey =
    !savedDraft.deviceLinkDeviceId &&
    !savedDraft.agentDeviceId &&
    (savedDraft.remoteHostId != null || !hasPinnedRemotePluginEngine) &&
    savedDraft.workingDir != null
      ? normalizeWorkdirMemoryKey(savedDraft.workingDir)
      : null;
  const currentWorkdirRemoteHostId = currentWorkdirKey ? savedDraft.remoteHostId ?? null : null;
  const [restoredWorkdirModel, setRestoredWorkdirModelState] = useState<RestoredWorkdirDraftState | null>(
    () => getRestoredWorkdirDraftState(dataOwnerGeneration, currentWorkdirKey, currentWorkdirRemoteHostId),
  );
  const setRestoredWorkdirModel = useCallback((next: RestoredWorkdirDraftState | null) => {
    setRestoredWorkdirDraftState(next);
    setRestoredWorkdirModelState(next);
  }, []);
  const activeRestoredWorkdir =
    !localAlternate &&
    restoredWorkdirModel &&
    restoredWorkdirModel.ownerGeneration === dataOwnerGeneration &&
    currentWorkdirKey != null &&
    restoredWorkdirModel.workdirKey === currentWorkdirKey &&
    restoredWorkdirModel.remoteHostId === currentWorkdirRemoteHostId
      ? restoredWorkdirModel
      : null;
  const draft = applyWorkdirDraftModel(
    applyAlternateDraftModel(savedDraft, localAlternate),
    activeRestoredWorkdir,
  );
  useEffect(() => {
    if (alternateModel && !localAlternate) setAlternateModel(null);
  }, [alternateModel, localAlternate]);
  useEffect(() => {
    if (restoredWorkdirModel && !activeRestoredWorkdir) setRestoredWorkdirModel(null);
  }, [restoredWorkdirModel, activeRestoredWorkdir, setRestoredWorkdirModel]);
  const location = useLocation();
  const activeDraftPage = useRef<object | null>(null);
  useLayoutEffect(() => {
    activeDraftPage.current = {};
    return () => { activeDraftPage.current = null; };
  }, [location.key, NEW_MAKER_DRAFT_KEY]);
  const navigate = useNavigate();
  const dialogueTargetRequest = useMemo(
    () => readNewMakerDialogueTargetRequest(location.state),
    [location.state],
  );
  const workspaceTargetRequest = useMemo(
    () => readNewMakerWorkspaceTargetRequest(location.state),
    [location.state],
  );
  const folderPickerRequest = useMemo(
    () => readNewMakerFolderPickerRequest(location.state),
    [location.state],
  );
  const handledDialogueTargetRequestRef = useRef<string | null>(null);
  const handledWorkspaceTargetRequestRef = useRef<string | null>(null);
  const handledGenericDefaultLocationRef = useRef<string | null>(null);
  const modePickerSelectionSeqRef = useRef(0);
  const handledFolderPickerRequestRef = useRef<string | null>(null);
  const localDraftSessionIdRef = useRef(provisionalDraftTaskIdForCurrentOwner() ?? makeDraftSessionId());
  const bottomDraft = useDraftInputPosition() === 'bottom';
  const { containerRef, inputWidth, inputWidthBand } = useProportionalWidth(STANDARD_CHAT_MESSAGE_WIDTH, {
    minWidth: bottomDraft ? undefined : 640,
    responsiveBreakpoints: DRAFT_INPUT_WIDTH_BREAKPOINTS,
  });
  const isDraftNarrow = inputWidthBand === 0;
  const draftRowRef = useRef<HTMLDivElement>(null);
  const draftChipsRef = useRef<HTMLDivElement>(null);
  const draftContentRef = useRef<HTMLDivElement>(null);
  useDraftHeaderWrapMotion(draftRowRef, draftChipsRef, bottomDraft ? null : draftContentRef, BRAND_ICON_SIZE);
  const isDraftToolbarNarrow = inputWidthBand <= 1;
  const { createSession: createSessionRow, hasSessions: hasLocalTasks, isLoading: localSessionsLoading, error: localSessionsError } = useCCSessionsSummary();
  const createSessionErrorRef = useRef<unknown>(null);
  const createSessionErrorHandledRef = useRef(false);
  const directoryRecoveryRef = useRef<DraftDirectoryRecovery | null>(null);
  const directoryRecoveryContextRef = useRef<DraftDirectoryRecoveryContext | null>(null);
  const createSession = useCallback(
    async (args: Parameters<typeof createSessionRow>[0] = {}) => {
      const worktreeOwner = args.localPluginWorktree ? getDataOwnerGeneration() : null;
      const context = directoryRecoveryRef.current?.captureContext() ?? null;
      createSessionErrorRef.current = null;
      createSessionErrorHandledRef.current = false;
      directoryRecoveryRef.current?.clear();
      try {
        const provisional = await takeProvisionalDraftTask({ ...args } as ProvisionalDraftCreateArgs);
        if (worktreeOwner && !isDataOwnerGenerationCurrent(worktreeOwner)) return null;
        const session = provisional ?? await createSessionRow(args, (error) => {
          createSessionErrorRef.current = error;
          if (context && args.id === context.scopeId && !args.remoteHostId
            && JSON.stringify(args.writableDirs ?? []) === JSON.stringify(context.writableDirs)) {
            createSessionErrorHandledRef.current = directoryRecoveryRef.current?.capture(error, context) ?? false;
          }
        });
        if (session) dismissHomeEmptyImport(dataOwnerId);
        return session;
      } catch (error) {
        createSessionErrorRef.current = error;
        log.warn('[draft send] unsent task could not be replaced', error);
        return null;
      }
    },
    [createSessionRow, dataOwnerId],
  );
  const vendorAuthGate = useVendorAuthGate();
  const refreshWorktreeForSession = useRefreshWorktreeForSession();

  const toastCreateSessionFailed = (err?: unknown) => {
    if (createSessionErrorHandledRef.current) return;
    const code =
      (err as { code?: string } | null | undefined)?.code ??
      (createSessionErrorRef.current as { code?: string } | null)?.code;
    const key = hostRemoteTargetErrorI18nKey(err ?? createSessionErrorRef.current) ?? (
      code === 'REMOTE_PROVIDER_UPDATING'
        ? 'ccAgent.draft.remoteProviderUpdating'
        : code === 'REMOTE_CODEX_SOURCE_UNSUPPORTED'
          ? 'settings.remote.startSession.unsupportedCodexSource'
        : code === 'REMOTE_PROVIDER_UNSUPPORTED'
          ? 'ccAgent.draft.remoteProviderUnsupported'
          : code === 'REMOTE_NATIVE_OAUTH_UNAVAILABLE'
            ? 'ccAgent.draft.remoteNativeOauthUnavailable'
            : code === 'CLAUDE_SUBSCRIPTION_WORKSPACE_OVERRIDE'
            ? 'ccAgent.draft.claudeSubscriptionWorkspaceOverride'
            :
              code === 'REMOTE_GATEWAY_ENDPOINT_UNAVAILABLE'
              ? 'logic.errors.remoteError.REMOTE_GATEWAY_ENDPOINT_UNAVAILABLE'
              :
                code === 'REMOTE_LOCAL_ONLY_PROVIDER'
                ? 'logic.errors.remoteError.REMOTE_LOCAL_ONLY_PROVIDER'
                : code === 'LOCAL_OLLAMA_NOT_READY'
                  ? 'logic.errors.remoteError.LOCAL_OLLAMA_NOT_READY'
                  : isDraftRemoteAccessDenied(err ?? createSessionErrorRef.current)
                    ? 'chat.remoteError.REMOTE_AGENT_ACCESS_DENIED'
                    : 'ccAgent.draft.createSessionFailed');
    toast.error(t(key));
  };

  const hasAnyRemoteTarget = useHasAnyRemoteTarget();
  const hostTargets = useHostClientTargets();
  const localProviderGroups = useLocalProviderGroups();
  const { devices: selectableDevices, loaded: selectableDevicesLoaded } = useSelectableDevices();
  const deviceDirectory = useDeviceLinkDeviceList();
  const [addRemoteProjectOpen, setAddRemoteProjectOpen] = useState(false);
  const [addRemoteProjectDeviceId, setAddRemoteProjectDeviceId] = useState<string | null>(null);
  const outletContext = useOutletContext<{
    rightSidebarCollapsed?: boolean;
    onToggleRightSidebar?: () => void;
    rightSidebarSide?: 'left' | 'right';
    setRightSidebarAvailable?: (available: boolean) => void;
    setRightSidebarSessionId?: (sessionId: string | null) => void;
    setRightSidebarWorkdir?: (
      workdir: string,
      remoteHostId?: string | null,
      deviceLinkDeviceId?: string | null,
    ) => void;
  } | null>();
  const rightSidebarCollapsed = outletContext?.rightSidebarCollapsed ?? true;
  const rightSidebarSide = outletContext?.rightSidebarSide ?? 'right';
  const setRightSidebarAvailable = outletContext?.setRightSidebarAvailable;
  const setRightSidebarSessionId = outletContext?.setRightSidebarSessionId;
  const setRightSidebarWorkdir = outletContext?.setRightSidebarWorkdir;
  const currentPrefs = draft.lastByVendor[draft.vendor];
  const draftFavoriteAnchor = useDraftFavoriteAnchor(normalizeDbAgentKind(draft.vendor));
  const persistedAgentKind: 'cc' | 'codex' | 'pi' = normalizeDbAgentKind(draft.vendor);
  const authVendor: 'cc' | 'codex' | 'pi' = persistedAgentKind;
  const capabilityAgentKind = dbToMakerAgentKind(persistedAgentKind);

  const [activeColorTheme, setActiveColorTheme] = useState<ColorTheme | null>(() =>
    themeService.getCurrentTheme(),
  );
  useEffect(() => {
    return themeService.onDidChangeTheme((theme) => {
      setActiveColorTheme(theme);
    });
  }, []);
  const [folderPickerOpen, setFolderPickerOpen] = useState(false);
  const [devicePickerOpen, setDevicePickerOpen] = useState(false);
  const [deviceLastUsedAt, setDeviceLastUsedAt] = useState<Readonly<Record<string, number>>>({});
  const pageDragCounterRef = useRef(0);
  const [pageDragOver, setPageDragOver] = useState(false);
  const [wtCreatingInfo, setWtCreatingInfo] = useState<{ branch: string; startedAt: number; sessionId?: string } | null>(null);
  const wtCreatingState = useWorktreeCreation(wtCreatingInfo?.sessionId);
  const wtCreatingProgress = wtCreatingState?.status === 'creating' ? wtCreatingState.progress : undefined;
  const makeRemoteWorktreeProgress = useCallback(() => {
    let startedAt = 0;
    return {
      start: (name: string) => {
        startedAt = Date.now();
        setWtCreatingInfo({ branch: getWorktreeModelNamingEnabled() ? '' : getBranchName(name), startedAt });
      },
      named: (name: string) => setWtCreatingInfo({ branch: getBranchName(name), startedAt }),
      end: () => setWtCreatingInfo(null),
    };
  }, []);
  const wtCreating = wtCreatingInfo !== null;
  const [wtCheckoutBusy, setWtCheckoutBusy] = useState(false);
  const wtCheckoutBusyRef = useRef(false);
  const wtCheckoutBranchViewRef = useRef<CheckoutBranchView | null>(null);
  const wtDetectViewRef = useRef<WorktreeDetectView | null>(null);
  const handleWtCheckoutBranchViewChange = useCallback((view: CheckoutBranchView | null) => {
    wtCheckoutBranchViewRef.current = view;
  }, []);
  const handleWtDetectViewChange = useCallback((view: WorktreeDetectView | null) => {
    wtDetectViewRef.current = view;
  }, []);
  const handleWtCheckoutBusyChange = useCallback((busy: boolean) => {
    wtCheckoutBusyRef.current = busy;
    setWtCheckoutBusy(busy);
  }, []);
  const [newGoalOpen, setNewGoalOpen] = useState(false);
  const [newGoalInitialObjective, setNewGoalInitialObjective] = useState('');
  const [newGoalHasExcludedAttachments, setNewGoalHasExcludedAttachments] = useState(false);
  const [createWorkerOpen, setCreateWorkerOpen] = useState<boolean | 'team'>(false);
  const [teamComposerFocus, setTeamComposerFocus] = useState(0);
  const [wtSupportsOnDemand, setWtSupportsOnDemand] = useState(false);
  const [remoteWtEnabled, setWtEnabled] = useState(false);
  const [wtOneOff, setWtOneOff] = useState<{ sourceBranch: string } | null>(null);
  const [wtExistingWorktree, setWtExistingWorktree] = useState<SelectedExistingWorktree | null>(null);
  const [wtUseMainOnce, setWtUseMainOnce] = useState(false);
  const [wtName, setWtName] = useState('');
  const [wtSparseProfile, setWtSparseProfile] = useState<string | null>();
  const [wtSourceBranch, setWtSourceBranch] = useState('');
  const [wtDefaultSource, setWtDefaultSource] = useState<WorktreeDefaultSource | null>(null);
  const [wtBaseRepo, setWtBaseRepo] = useState<string | null>(null);
  const [wtSupportsRecoveryKeyDiscard, setWtSupportsRecoveryKeyDiscard] = useState<boolean | null>(
    null,
  );
  const [wtConfirmedIneligible, setWtConfirmedIneligible] = useState<boolean | null>(null);
  const wtBranchTargetRef = useRef<DraftWorktreeBranchTarget>({
    deviceId: null,
    baseRepo: null,
  });
  const wtBranchReadSeqRef = useRef(0);
  const wtBranchSyncRef = useRef<DraftWorktreeBranchSync | null>(null);
  const [wtBranchSync, setWtBranchSync] = useState<DraftWorktreeBranchSync | null>(null);
  const wtBranchWriteSeqRef = useRef(0);
  const wtBranchWriteChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const wtBranchPreferenceSavingRef = useRef(false);
  const [wtBranchPreferenceSaving, setWtBranchPreferenceSaving] = useState(false);
  const wtBranchCommittedValueRef = useRef<string | null>(null);
  const wtBranchRenderedValueRef = useRef(wtSourceBranch);
  const armWtBranchCommittedValue = useCallback((sourceBranch: string) => {
    wtBranchCommittedValueRef.current = sourceBranch;
    if (wtBranchRenderedValueRef.current !== sourceBranch) return;
    wtBranchCommittedValueRef.current = null;
    wtBranchPreferenceSavingRef.current = false;
    setWtBranchPreferenceSaving(false);
  }, []);
  const wtBranchPreferenceErrorRef = useRef(false);
  const [wtBranchPreferenceError, setWtBranchPreferenceError] = useState(false);
  const wtPreferenceWriteSeqRef = useRef(0);
  const wtPreferenceWriteChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const wtPreferenceSavingRef = useRef(false);
  const [wtPreferenceSaving, setWtPreferenceSaving] = useState(false);
  const wtPreferenceCommittedValueRef = useRef<boolean | null>(null);
  const wtPreferenceAuthorityUnknownRef = useRef(false);
  const wtPreferenceTransactionRef = useRef<{
    seq: number;
    deviceId: string;
    enabled: boolean;
    status: 'writing' | 'reconciling-success' | 'reconciling-unknown' | 'committed';
  } | null>(null);
  const collab = draft.collab;
  const attachmentState = useAttachments(undefined, NEW_MAKER_DRAFT_KEY);
  const stripProjectRelativeMentions = useCallback(
    (deviceChanged = false) => stripDraftProjectMentions(NEW_MAKER_DRAFT_KEY, deviceChanged),
    [NEW_MAKER_DRAFT_KEY],
  );
  const effectiveWorkingDir = sharedDraft ? null : draft.workingDir;
  const effectiveRemoteHostId = draft.remoteHostId;
  const isRemoteProjectDraft = effectiveWorkingDir != null && effectiveRemoteHostId != null;
  const effectiveDeviceLinkDeviceId = draft.deviceLinkDeviceId ?? undefined;
  useEffect(() => {
    if (!effectiveDeviceLinkDeviceId || NEW_MAKER_DRAFT_KEY.startsWith('remote-create-draft-')) return;
    return watchRemoteComposerDraft(effectiveDeviceLinkDeviceId, COMPOSER_DRAFT_NEW_SESSION_KEY);
  }, [effectiveDeviceLinkDeviceId, NEW_MAKER_DRAFT_KEY, dataOwnerGeneration]);
  const composerBotMentions = useTaskBotMentions(
    effectiveDeviceLinkDeviceId ?? null,
    effectiveRemoteHostId,
  );
  const effectiveDeviceLinkDeviceName = draft.deviceLinkDeviceName;
  const rememberCreatedWorkspace = useCallback(() => {
    if (effectiveDeviceLinkDeviceId) {
      recordRecentDeviceUsage(dataOwnerId, effectiveDeviceLinkDeviceId);
    }
    rememberCreatedTaskWorkspace(dataOwnerId, {
      deviceId: effectiveDeviceLinkDeviceId ?? null,
      deviceName: effectiveDeviceLinkDeviceName,
      remoteHostId: effectiveRemoteHostId,
      workingDir: effectiveWorkingDir,
    });
  }, [dataOwnerId, effectiveDeviceLinkDeviceId, effectiveDeviceLinkDeviceName, effectiveRemoteHostId, effectiveWorkingDir]);
  const beginPendingCreatedWorkspace = useCallback(
    (): PendingCreatedTaskWorkspaceToken | null =>
      beginPendingCreatedTaskWorkspace(dataOwnerId, {
        deviceId: effectiveDeviceLinkDeviceId ?? null,
        deviceName: effectiveDeviceLinkDeviceName,
        remoteHostId: effectiveRemoteHostId,
        workingDir: effectiveWorkingDir,
      }),
    [dataOwnerId, effectiveDeviceLinkDeviceId, effectiveDeviceLinkDeviceName, effectiveRemoteHostId, effectiveWorkingDir],
  );
  const { providers: deviceLinkHostProviders, loading: deviceLinkHostProvidersLoading } = useDeviceProviders(effectiveDeviceLinkDeviceId);
  const controlledModelRoute = useModelRouteDevices({
    controlledDeviceId: effectiveDeviceLinkDeviceId,
    leadAgentDeviceId: draft.agentDeviceId,
    sshRemote: !!effectiveRemoteHostId,
  });
  const deviceLinkRemoteAgentSupported =
    !!effectiveDeviceLinkDeviceId &&
    !isSharedTaskPeer(effectiveDeviceLinkDeviceId) &&
    (controlledModelRoute.catalogHostDeviceId != null ||
      controlledComputerSupportsRemoteAgent(deviceLinkHostProviders) ||
      (draft.agentDeviceId != null && deviceLinkHostProviders.length === 0));
  const effectiveAgentDeviceId =
    !effectiveRemoteHostId && (!effectiveDeviceLinkDeviceId || deviceLinkRemoteAgentSupported)
      ? (draft.agentDeviceId ?? undefined)
      : undefined;
  const isAgentDeviceDraft = effectiveAgentDeviceId != null;
  const {
    devices: providerShareDevices,
    pluginEngineDevices: sharedPluginEngineDevices = [],
    nameFor: providerShareDeviceName,
    isReceived: isReceivedProviderShare,
    loaded: providerShareDevicesLoaded,
  } =
    useProviderShareAgentDevices([effectiveAgentDeviceId], effectiveDeviceLinkDeviceId);
  const remoteAgentDevices = useMemo(() => {
    if (effectiveDeviceLinkDeviceId) {
      if (deviceLinkRemoteAgentSupported && controlledModelRoute.catalogHostDeviceId) return controlledModelRoute.devices;
      return deviceLinkRemoteAgentSupported
        ? selectControlledTaskAgentDevices({
            devices: selectableDevices,
            controlledDeviceId: effectiveDeviceLinkDeviceId,
            keepDeviceIds: [effectiveAgentDeviceId],
            shareDevices: providerShareDevices,
          })
        : undefined;
    }
    return [
      ...selectableDevices
        .filter(
          (device) =>
            device.online || device.deviceId === effectiveAgentDeviceId,
        )
        .map(({ deviceId, name }) => ({ deviceId, name })),
      ...providerShareDevices,
    ];
  }, [
    selectableDevices,
    providerShareDevices,
    controlledModelRoute,
    effectiveDeviceLinkDeviceId,
    deviceLinkRemoteAgentSupported,
    effectiveAgentDeviceId,
  ]);
  const { modelGroupLocationName, draftAgentLocationName } = useMemo(() => {
    const options = {
      shareName: providerShareDeviceName,
      isReceivedShare: isReceivedProviderShare,
      remoteLocations: controlledModelRoute.devices,
    };
    const locationName = (nameForSelf?: (device: DeviceLinkDeviceView) => string) =>
      modelGroupLocationNameFrom(
        deviceDirectory ? deviceLinkNameSources(deviceDirectory, nameForSelf) : selectableDevices,
        options,
      );
    return {
      modelGroupLocationName: locationName(routeSourceNameForSelf(effectiveDeviceLinkDeviceId)),
      draftAgentLocationName: locationName(selfDeviceName),
    };
  }, [deviceDirectory, effectiveDeviceLinkDeviceId, selectableDevices, providerShareDeviceName, isReceivedProviderShare, controlledModelRoute.devices]);
  const catalogDeviceId = modelCatalogKey(
    effectiveAgentDeviceId ?? effectiveDeviceLinkDeviceId, controlledModelRoute.catalogHostDeviceId,
  );
  const usesDeviceCatalog = catalogDeviceId != null;
  const {
    availableVendors, loaded: availableAgentsLoaded, loading: availableAgentsLoading, retry: retryAvailableAgents,
  } = useAvailableAgents(catalogDeviceId);
  const {
    availableVendors: sshLocalVendors, loaded: sshLocalAgentsLoaded, retry: retrySshLocalAgents,
  } = useAvailableAgents(null, usesDeviceCatalog && addRemoteProjectOpen);
  const hiddenSwitcherVendors = useMemo<MakerVendor[]>(() => {
    if (!availableAgentsLoaded) return [];
    return (['cc', 'codex', 'pi'] as const).filter((vendor) => !availableVendors.has(vendor));
  }, [availableAgentsLoaded, availableVendors]);
  const isDeviceLinkDraft = effectiveDeviceLinkDeviceId != null;
  const inheritedRemoteAlternateActive =
    Boolean(localAlternate?.agentDevice) &&
    inheritedRemoteAlternate &&
    !isDeviceLinkDraft &&
    !effectiveRemoteHostId;
  const {
    availableVendors: localRecoveryVendors,
    loaded: localRecoveryAgentsLoaded,
    loading: localRecoveryAgentsLoading,
  } = useAvailableAgents(null, inheritedRemoteAlternateActive);
  const taskComputerCapabilities = useAgentCapabilities(
    isDeviceLinkDraft ? capabilityAgentKind : null,
    effectiveDeviceLinkDeviceId,
  );
  const taskComputerAcceptsAgentDevicePref =
    taskComputerCapabilities.capabilities?.supportsNewMakerAgentDevicePref === true;
  const workdirModelMemoryTarget = useMemo(
    () => !isDeviceLinkDraft && effectiveWorkingDir
      ? { workingDir: effectiveWorkingDir, remoteHostId: effectiveRemoteHostId ?? null }
      : null,
    [isDeviceLinkDraft, effectiveWorkingDir, effectiveRemoteHostId],
  );
  const dirPickBeforeSignatureRef = useRef<string | null>(null);
  const { pendingWorkdirRestoreRef, pendingWorkdirModelRestore, setPendingWorkdirModelRestore } =
    usePendingWorkdirRestore(currentWorkdirKey, currentWorkdirRemoteHostId);
  const localModelGroupsRef = useRef<{ allowed: boolean; config: ModelGroupsConfig }>({
    allowed: false,
    config: MODEL_GROUPS_DEFAULTS,
  });
  const [modelChangeCue, setModelChangeCue] = useState(0);
  const clearPendingLocalWorkdirModelRestore = useCallback(
    (options?: { keepRestoredOverlay?: boolean }) => {
      dirPickBeforeSignatureRef.current = null;
      pendingWorkdirRestoreRef.current = null;
      setPendingWorkdirModelRestore(false);
      if (!options?.keepRestoredOverlay) {
        setRestoredWorkdirModel(null);
      }
    },
    [setRestoredWorkdirModel],
  );
  const rememberLocalWorkdirModelChoice = useCallback(
    (choice: WorkdirModelChoice | null, options?: { keepRestoredOverlay?: boolean }) => {
      clearPendingLocalWorkdirModelRestore(options);
      if (!workdirModelMemoryTarget || (!workdirModelMemoryTarget.remoteHostId && getDraft().agentDeviceId)) return;
      setWorkdirModelChoice(workdirModelMemoryTarget.workingDir, choice, {
        ownerId: dataOwnerId,
        remoteHostId: workdirModelMemoryTarget.remoteHostId,
      });
    },
    [clearPendingLocalWorkdirModelRestore, workdirModelMemoryTarget, dataOwnerId],
  );
  const pluginModelsAllowed = !isDeviceLinkDraft && !effectiveRemoteHostId && !effectiveAgentDeviceId && draft.vendor !== 'orca';
  const { models: pluginModels, loaded: pluginModelsLoaded } = usePluginModelsState(pluginModelsAllowed);
  const activePluginModel = useMemo(
    () => (pluginModelsAllowed && draft.pluginModel
      ? pluginModels.find((model) => model.pluginId === draft.pluginModel?.pluginId && model.id === draft.pluginModel?.modelId) ?? null
      : null),
    [pluginModelsAllowed, pluginModels, draft.pluginModel],
  );
  const pluginModelsProps = useMemo(
    () => pluginModelsAllowed && pluginModels.length
      ? {
          models: pluginModels,
          active: activePluginModel,
          onSelect: (model: GhostPickerModel) => {
            setAlternateModel(null);
            forgetRemoteAlternateDraftModel();
            patchDraft({
              pluginModel: { pluginId: model.pluginId, modelId: model.id }, modelGroup: null, pluginEngine: null,
            });
            rememberLocalWorkdirModelChoice({
              kind: 'plugin-model',
              pluginModel: { pluginId: model.pluginId, modelId: model.id },
            });
          },
        }
      : undefined,
    [pluginModelsAllowed, pluginModels, activePluginModel, setAlternateModel, forgetRemoteAlternateDraftModel, rememberLocalWorkdirModelChoice],
  );
  const pluginEnginesAllowed = !isDeviceLinkDraft && !effectiveRemoteHostId;
  const controlledPluginEnginesAllowed =
    isDeviceLinkDraft && !isSharedTaskPeer(effectiveDeviceLinkDeviceId) && !effectiveRemoteHostId;
  const pluginEngineList = usePluginEngines(pluginEnginesAllowed);
  const modelGroupHarnessName = useCallback(
    (route: { agentKind: 'cc' | 'codex' | 'pi' | 'acp'; providerId: string }) => {
      if (route.agentKind !== 'acp' || !pluginEngineHostProviderIdFromProviderId(route.providerId)) return undefined;
      const key = pluginEngineKeyFromProviderId(route.providerId);
      return key ? pluginEngineList.find((engine) => engine.key === key)?.name : undefined;
    },
    [pluginEngineList],
  );
  const pluginEnginesSettled = usePluginEnginesSettled(pluginEnginesAllowed);
  const controlledPluginCatalogue = useRemotePluginEngines(
    controlledPluginEnginesAllowed ? effectiveDeviceLinkDeviceId : undefined,
    'once',
  );
  const [remoteDraftPluginEngine, setRemoteDraftPluginEngine] = useState<{
    deviceId: string;
    selection: PluginEngineSelection | null;
    manual?: boolean;
  } | null>(() => {
    const recovered = (location.state as {
      remotePluginEngineSelection?: { deviceId?: unknown; selection?: PluginEngineSelection | null };
    } | null)?.remotePluginEngineSelection;
    if (
      recovered &&
      typeof recovered.deviceId === 'string' &&
      (recovered.selection === null || (
        typeof recovered.selection?.providerId === 'string' &&
        typeof recovered.selection.modelId === 'string'
      ))
    ) {
      return { deviceId: recovered.deviceId, selection: recovered.selection, manual: true };
    }
    return null;
  });
  const [remoteDraftModelGroup, setRemoteDraftModelGroup] = useState<{
    deviceId: string;
    selection: ModelGroupSelection | null;
    manual?: boolean;
  } | null>(() => {
    const recovered = (location.state as {
      remoteModelGroupSelection?: { deviceId?: unknown; selection?: unknown };
    } | null)?.remoteModelGroupSelection;
    if (typeof recovered?.deviceId !== 'string') return null;
    const selection = sanitizeModelGroupSelection(recovered.selection);
    return selection || recovered.selection === null
      ? { deviceId: recovered.deviceId, selection, manual: true }
      : null;
  });
  const dlModelGroup =
    isDeviceLinkDraft &&
    effectiveDeviceLinkDeviceId &&
    remoteDraftModelGroup?.deviceId === effectiveDeviceLinkDeviceId
      ? remoteDraftModelGroup.selection
      : null;
  const [remoteDraftPermission, setRemoteDraftPermission] = useState<{
    deviceId: string;
    permissionMode: PermissionMode;
  } | null>(() => {
    const recovered = (location.state as {
      remotePermissionSelection?: { deviceId?: unknown; permissionMode?: unknown };
    } | null)?.remotePermissionSelection;
    if (
      recovered &&
      typeof recovered.deviceId === 'string' &&
      recovered.deviceId.length > 0 &&
      isSharedPermissionMode(recovered.permissionMode) &&
      recovered.permissionMode !== 'plan'
    ) {
      return { deviceId: recovered.deviceId, permissionMode: recovered.permissionMode };
    }
    return null;
  });
  const remoteDraftPermissionForDevice =
    isDeviceLinkDraft && effectiveDeviceLinkDeviceId && remoteDraftPermission?.deviceId === effectiveDeviceLinkDeviceId
      ? remoteDraftPermission.permissionMode
      : null;
  const remoteFixedPermission =
    isDeviceLinkDraft && !isScopedPeer(effectiveDeviceLinkDeviceId)
      ? (draft.newChatDefaultPermissionMode ?? null)
      : null;
  const rememberRemotePermission = useCallback(
    (
      deviceId: string,
      mode: PermissionMode,
      explicitlyChosen: boolean,
      remoteStoredPermission?: string,
    ) => {
      if (isScopedPeer(deviceId)) return;
      if (!isSharedPermissionMode(mode) || mode === 'plan') return;
      const matchesStored =
        isSharedPermissionMode(remoteStoredPermission)
        && equivalentPermissionModes(mode).includes(remoteStoredPermission);
      const appliesFixed =
        remoteFixedPermission !== null
        && equivalentPermissionModes(mode).includes(remoteFixedPermission)
        && !matchesStored;
      const shouldWriteBack = explicitlyChosen || appliesFixed;
      if (!shouldWriteBack) return;
      if (explicitlyChosen) setDraftPermissionMode(mode);
      const token = rememberRemoteDraftPermission(deviceId, mode);
      window.electronAPI?.deviceLink
        ?.invoke?.(deviceId, 'maker:apply-new-maker-draft-pref', [{ active: true, permissionMode: mode }])
        ?.catch(() => {
          rollbackRemoteDraftPermission(deviceId, token);
        });
    },
    [remoteFixedPermission],
  );
  const remoteDraftPermissionRef = useRef<PermissionMode | null>(null);
  const dlPluginEngine =
    controlledPluginEnginesAllowed &&
    effectiveDeviceLinkDeviceId &&
    remoteDraftPluginEngine?.deviceId === effectiveDeviceLinkDeviceId
      ? remoteDraftPluginEngine.selection
      : null;
  const rememberedPluginEngineDeviceId = pluginEnginesAllowed ? draft.pluginEngine?.deviceId : undefined;
  const pluginEngineDevicesKey = pluginEnginesAllowed
    ? JSON.stringify([
        ...selectableDevices
          .filter((device) => !isProviderShareAgentDeviceId(device.deviceId)
            && (device.online || device.deviceId === rememberedPluginEngineDeviceId))
          .map(({ deviceId, name }): [string, string | null] => [deviceId, name ?? null]),
        ...sharedPluginEngineDevices
          .map(({ deviceId, name }): [string, string | null] => [deviceId, name || null]),
        ...(rememberedPluginEngineDeviceId
          && isProviderShareAgentDeviceId(rememberedPluginEngineDeviceId)
          && !sharedPluginEngineDevices.some((item) => item.deviceId === rememberedPluginEngineDeviceId)
          ? [[rememberedPluginEngineDeviceId, providerShareDeviceName(rememberedPluginEngineDeviceId)] as [string, string | null]]
          : []),
      ])
    : controlledPluginEnginesAllowed
      ? JSON.stringify(controlledPluginEngineSources(
          controlledModelRoute.catalogHostDeviceId,
          controlledModelRoute.devices,
          (id) => (isReceivedProviderShare(id) ? providerShareDeviceName(id) : null),
        ).map(({ deviceId, name, catalogueKey }) => [deviceId, name ?? null, catalogueKey]))
      : '[]';
  const pluginEngineDevices = useMemo<readonly PluginEngineSource[]>(
    () => (JSON.parse(pluginEngineDevicesKey) as Array<[string, string | null, string?]>)
      .map(([deviceId, name, catalogueKey]) => ({ deviceId, name, ...(catalogueKey ? { catalogueKey } : {}) })),
    [pluginEngineDevicesKey],
  );
  const pluginEngineDeviceIds = useMemo(
    () => pluginEngineDevices.map((device) => device.catalogueKey ?? device.deviceId),
    [pluginEngineDevices],
  );
  const {
    catalogues: devicePluginEngines,
    settled: devicePluginEnginesSettled,
    read: readDevicePluginEngines,
  } = useDevicesPluginEngines(pluginEngineDeviceIds);
  const remoteDisable = useRemoteProviderDisable();
  const pluginEngineChoices = useMemo<readonly PluginEngineChoice[]>(() => {
    const remote = remotePluginEngineChoices(
      pluginEngineDevices,
      devicePluginEngines,
      deviceDisplayName,
      pluginEngineList,
      controlledPluginEnginesAllowed ? undefined : remoteDisable,
    );
    if (controlledPluginEnginesAllowed) {
      const own = controlledPluginCatalogue.engines ?? NO_PLUGIN_ENGINES;
      return remote.length ? [...own, ...remote] : own;
    }
    return remote.length ? [...pluginEngineList, ...remote] : pluginEngineList;
  }, [
    controlledPluginEnginesAllowed,
    controlledPluginCatalogue.engines,
    pluginEngineList,
    pluginEngineDevices,
    devicePluginEngines,
    remoteDisable,
  ]);
  const rememberedPluginEngineDeviceListed = !!rememberedPluginEngineDeviceId
    && pluginEngineDeviceIds.includes(rememberedPluginEngineDeviceId);
  useRememberedDevicePluginEngines(rememberedPluginEngineDeviceListed ? rememberedPluginEngineDeviceId : undefined);
  const dlPluginEngineCatalogueKey = dlPluginEngine?.deviceId
    ? pluginEngineDevices.find((device) => device.deviceId === dlPluginEngine.deviceId)?.catalogueKey
    : undefined;
  useEffect(() => {
    if (dlPluginEngineCatalogueKey) readDevicePluginEngines(dlPluginEngineCatalogueKey);
  }, [dlPluginEngineCatalogueKey, readDevicePluginEngines]);
  const hasLocalPluginEnginesRef = useRef(false);
  hasLocalPluginEnginesRef.current = pluginEngineList.length > 0;
  const controlledPluginRefresh = controlledPluginCatalogue.refresh;
  const readPluginEngineCatalogues = useCallback(() => {
    if (controlledPluginEnginesAllowed) {
      controlledPluginRefresh();
      readDevicePluginEngines();
      return;
    }
    if (hasLocalPluginEnginesRef.current) requestPluginEnginesRefresh();
    readDevicePluginEngines();
  }, [controlledPluginEnginesAllowed, controlledPluginRefresh, readDevicePluginEngines]);
  const subscribePermissionOverride = useCallback(
    (listener: () => void) => subscribeDraftContent(NEW_MAKER_DRAFT_KEY, listener),
    [NEW_MAKER_DRAFT_KEY, dataOwnerId],
  );
  const getPermissionOverride = useCallback(
    () => getComposerDraft(NEW_MAKER_DRAFT_KEY)?.permissionModeOverride,
    [NEW_MAKER_DRAFT_KEY],
  );
  const permissionOverride = useSyncExternalStore(subscribePermissionOverride, getPermissionOverride);
  const draftPermissionPreference = permissionOverride ?? getDraftPermissionPreference(draft);
  const {
    providers: localProviders,
    loading: localProvidersLoading,
    loadFailed: localProvidersLoadFailed,
  } = useProviders();
  const activePluginEngine = useMemo(() => {
    if (controlledPluginEnginesAllowed) {
      return resolveActivePluginEngine(
        pluginEngineChoices,
        dlPluginEngine,
        remoteDraftPermissionForDevice ?? remoteFixedPermission,
        deviceLinkHostProviders,
      );
    }
    if (pluginEnginesAllowed) {
      return resolveActivePluginEngine(pluginEngineChoices, draft.pluginEngine, draftPermissionPreference, localProviders);
    }
    return null;
  }, [
    controlledPluginEnginesAllowed,
    pluginEnginesAllowed,
    pluginEngineChoices,
    dlPluginEngine,
    remoteDraftPermissionForDevice,
    remoteFixedPermission,
    draft.pluginEngine,
    draftPermissionPreference,
    deviceLinkHostProviders,
    localProviders,
  ]);
  const pinnedRemotePluginEngine = hasPinnedRemotePluginEngine && rememberedPluginEngineDeviceId ? draft.pluginEngine : null;
  const pluginEnginesProps = useMemo(
    () => {
      if (!(
        (pluginEnginesAllowed && (pluginEngineList.length || pluginEngineDevices.length || draft.pluginEngine
          || pinnedRemotePluginEngine || localProviders.some(provider => provider.byokPluginModels?.length))) ||
        controlledPluginEnginesAllowed
      )) {
        return undefined;
      }
      const selectPluginEngine = (selection: PluginEngineSelection) => {
        if (controlledPluginEnginesAllowed && effectiveDeviceLinkDeviceId) {
          markDraftSelectionEdited(NEW_MAKER_DRAFT_KEY, {
            generation: dataOwnerGeneration,
            deviceId: catalogDeviceId,
          });
          const currentDraft = rebaseDraftFromStorage();
          if (currentDraft.agentDeviceId) {
            setDlSel(null);
            dlSeedKeyRef.current = null;
            dlSeedCapabilitiesRef.current = null;
            dlExplicitChoiceRef.current = false;
            patchDraft({ agentDeviceId: null, agentDeviceName: null });
          }
          dlRuntimeTouchedRef.current = true;
          setRemoteDraftModelGroup({ deviceId: effectiveDeviceLinkDeviceId, selection: null, manual: true });
          const carriedConfig = pluginEngineConfigFields({ effort: selection.effort ?? dlPluginEngine?.effort, fastMode: selection.fastMode });
          setRemoteDraftPluginEngine((prev) => {
            const previous = prev?.deviceId === effectiveDeviceLinkDeviceId ? prev.selection : null;
            const carriedPermission = remoteDraftPermissionForDevice ?? remoteDraftPermissionRef.current ?? previous?.permissionMode;
            return {
              deviceId: effectiveDeviceLinkDeviceId,
              manual: true,
              selection: {
                providerId: selection.providerId,
                ...(selection.deviceId ? { deviceId: selection.deviceId } : {}),
                modelId: selection.modelId,
                ...(isPluginEnginePermissionModeId(carriedPermission) ? { permissionMode: carriedPermission } : {}),
                ...pluginEngineConfigFields({ effort: selection.effort ?? previous?.effort, fastMode: selection.fastMode }),
              },
            };
          });
          forgetRemoteDraftDefaults(effectiveDeviceLinkDeviceId);
          window.electronAPI?.deviceLink
            ?.invoke?.(effectiveDeviceLinkDeviceId, 'maker:apply-new-maker-draft-pref', [
              {
                agent: 'acp',
                providerId: selection.providerId,
                modelId: selection.modelId,
                active: true,
                ...(carriedConfig.effort ? { effort: carriedConfig.effort } : {}),
                ...(selection.fastMode !== undefined ? { fast: selection.fastMode } : {}),
                ...(selection.deviceId ? { deviceId: selection.deviceId } : {}),
              },
            ])
            ?.catch(() => {});
          return;
        }
        setAlternateModel(null);
        forgetRemoteAlternateDraftModel();
        const currentDraft = rebaseDraftFromStorage();
        const leavesAgentDevice = !!currentDraft.agentDeviceId;
        if (leavesAgentDevice) {
          setDlSel(null);
          dlSeedKeyRef.current = null;
          dlSeedCapabilitiesRef.current = null;
          dlRuntimeTouchedRef.current = false;
          dlExplicitChoiceRef.current = false;
        }
        const previous = currentDraft.pluginEngine;
        const config = pluginEngineConfigFields({ effort: selection.effort ?? previous?.effort, fastMode: selection.fastMode });
        const carriedPermission = getDraftPermissionPreference(currentDraft);
        patchDraft({
          pluginEngine: {
            providerId: selection.providerId,
            ...(selection.deviceId ? { deviceId: selection.deviceId } : {}),
            modelId: selection.modelId,
            ...(isPluginEnginePermissionModeId(carriedPermission) ? { permissionMode: carriedPermission } : {}),
            ...config,
          },
          pluginModel: null,
          modelGroup: null,
          sourcePinned: true,
          ...(leavesAgentDevice ? { agentDeviceId: null, agentDeviceName: null } : {}),
        });
        if (!selection.deviceId) {
          rememberLocalWorkdirModelChoice({
            kind: 'plugin-engine',
            pluginEngine: {
              providerId: selection.providerId,
              modelId: selection.modelId,
              ...config,
            },
          });
        } else {
          clearPendingLocalWorkdirModelRestore();
        }
      };
      const selectPluginEngineEffort = (selection: PluginEngineSelection) => {
        if (controlledPluginEnginesAllowed && effectiveDeviceLinkDeviceId) {
          const sameControlled =
            dlPluginEngine?.providerId === selection.providerId
            && (dlPluginEngine.deviceId ?? null) === (selection.deviceId ?? null)
            && dlPluginEngine.modelId === selection.modelId;
          if (!sameControlled) {
            selectPluginEngine(selection);
            return;
          }
          markDraftSelectionEdited(NEW_MAKER_DRAFT_KEY, {
            generation: dataOwnerGeneration,
            deviceId: catalogDeviceId,
          });
          dlRuntimeTouchedRef.current = true;
          const carriedConfig = pluginEngineConfigFields(selection, dlPluginEngine);
          setRemoteDraftPluginEngine((prev) => {
            if (!prev?.selection || prev.deviceId !== effectiveDeviceLinkDeviceId) return prev;
            return {
              deviceId: effectiveDeviceLinkDeviceId,
              manual: true,
              selection: withPluginEngineConfig(prev.selection, selection),
            };
          });
          forgetRemoteDraftDefaults(effectiveDeviceLinkDeviceId);
          window.electronAPI?.deviceLink
            ?.invoke?.(effectiveDeviceLinkDeviceId, 'maker:apply-new-maker-draft-pref', [
              {
                agent: 'acp',
                providerId: selection.providerId,
                modelId: selection.modelId,
                active: true,
                ...(carriedConfig.effort ? { effort: carriedConfig.effort } : {}),
                ...(selection.fastMode !== undefined ? { fast: selection.fastMode } : {}),
                ...(selection.deviceId ? { deviceId: selection.deviceId } : {}),
              },
            ])
            ?.catch(() => {});
          return;
        }
        const restoredEngine = activeRestoredWorkdir?.pluginEngine;
        const sameRestoredEngine =
          Boolean(restoredEngine)
          && restoredEngine!.providerId === selection.providerId
          && (restoredEngine!.deviceId ?? null) === (selection.deviceId ?? null)
          && restoredEngine!.modelId === selection.modelId;
        if (activeRestoredWorkdir && sameRestoredEngine && restoredEngine) {
          const config = pluginEngineConfigFields(selection, restoredEngine);
          const nextEngine = withPluginEngineConfig(restoredEngine, selection);
          setRestoredWorkdirModel({
            ...activeRestoredWorkdir,
            pluginEngine: nextEngine,
          });
          if (activeRestoredWorkdir.kind === 'model-group' && activeRestoredWorkdir.modelGroup && !nextEngine.deviceId) {
            rememberLocalWorkdirModelChoice(
              {
                kind: 'model-group',
                modelGroup: activeRestoredWorkdir.modelGroup,
                pluginEngine: {
                  providerId: nextEngine.providerId,
                  modelId: nextEngine.modelId,
                  ...config,
                },
              },
              { keepRestoredOverlay: true },
            );
          } else if (!nextEngine.deviceId) {
            rememberLocalWorkdirModelChoice(
              {
                kind: 'plugin-engine',
                pluginEngine: {
                  providerId: nextEngine.providerId,
                  modelId: nextEngine.modelId,
                  ...config,
                },
              },
              { keepRestoredOverlay: true },
            );
          } else {
            clearPendingLocalWorkdirModelRestore({ keepRestoredOverlay: true });
          }
          return true;
        }
        const currentDraft = getDraft();
        const previous = currentDraft.pluginEngine;
        const sameLocal =
          Boolean(previous)
          && previous!.providerId === selection.providerId
          && (previous!.deviceId ?? null) === (selection.deviceId ?? null)
          && previous!.modelId === selection.modelId;
        if (!sameLocal || !previous) {
          selectPluginEngine(selection);
          return;
        }
        const updated = updatePluginEngineEffortIfCurrent(selection, {
          modelGroupId: currentDraft.modelGroup?.id ?? null,
          modelGroupDeviceId: currentDraft.modelGroup?.deviceId ?? null,
          sourcePinned: isDraftSourcePinned(currentDraft),
        });
        if (!updated) return false;
        const nextDraft = getDraft();
        const effectiveEngine = nextDraft.pluginEngine ?? previous;
        const config = pluginEngineConfigFields(selection, effectiveEngine);
        const localGroups = localModelGroupsRef.current;
        const mergedRoute =
          localGroups.allowed && !isDraftSourcePinned(nextDraft) && !nextDraft.pluginModel
            ? resolveDraftPluginSourceRoute(localGroups.config, {
                activeModelGroup: nextDraft.modelGroup,
                sourceRoutesImplicit: true,
                pluginEngine: {
                  providerId: effectiveEngine.providerId,
                  modelId: effectiveEngine.modelId,
                  deviceId: effectiveEngine.deviceId,
                },
              })
            : null;
        if (mergedRoute && !mergedRoute.deviceId) {
          rememberLocalWorkdirModelChoice({
            kind: 'model-group',
            modelGroup: mergedRoute,
            ...(!effectiveEngine.deviceId
              ? {
                  pluginEngine: {
                    providerId: effectiveEngine.providerId,
                    modelId: effectiveEngine.modelId,
                    ...config,
                  },
                }
              : {}),
          });
        } else if (!effectiveEngine.deviceId) {
          rememberLocalWorkdirModelChoice({
            kind: 'plugin-engine',
            pluginEngine: {
              providerId: effectiveEngine.providerId,
              modelId: effectiveEngine.modelId,
              ...config,
            },
          });
        } else {
          clearPendingLocalWorkdirModelRestore();
        }
        return true;
      };
      const pickerSelection = savedPluginEngineSelection({
        selection: controlledPluginEnginesAllowed ? dlPluginEngine : draft.pluginEngine,
        active: activePluginEngine
          ? {
              providerId: activePluginEngine.engine.providerId,
              ...(activePluginEngine.engine.deviceId ? { deviceId: activePluginEngine.engine.deviceId } : {}),
              modelId: activePluginEngine.modelId,
              ...pluginEngineConfigFields({ effort: activePluginEngine.effort ?? undefined, fastMode: activePluginEngine.fastMode }),
            }
          : pinnedRemotePluginEngine,
      });
      return {
        engines: pluginEngineChoices,
        active: pickerSelection,
        speedConfigurable: true,
        readCatalogue: readPluginEngineCatalogues,
        onSelect: selectPluginEngine,
        onSelectEffort: selectPluginEngineEffort,
      };
    },
    [
      pluginEnginesAllowed,
      controlledPluginEnginesAllowed,
      effectiveDeviceLinkDeviceId,
      dataOwnerGeneration,
      catalogDeviceId,
      NEW_MAKER_DRAFT_KEY,
      pluginEngineList,
      pluginEngineDevices,
      pluginEngineChoices,
      localProviders,
      draft.pluginEngine,
      activePluginEngine,
      pinnedRemotePluginEngine,
      dlPluginEngine,
      readPluginEngineCatalogues,
      remoteDraftPermissionForDevice,
      setAlternateModel,
      forgetRemoteAlternateDraftModel,
      rememberLocalWorkdirModelChoice,
      clearPendingLocalWorkdirModelRestore,
      activeRestoredWorkdir,
      setRestoredWorkdirModel,
    ],
  );
  const modelGroupsBaseAllowed = draft.vendor !== 'orca';
  const deviceLinkModelGroupsId = modelGroupsBaseAllowed && isDeviceLinkDraft ? effectiveDeviceLinkDeviceId ?? null : null;
  const localModelGroups = useModelGroups(modelGroupsBaseAllowed && !isDeviceLinkDraft);
  const deviceModelGroups = useDeviceModelGroups(deviceLinkModelGroupsId, true);
  const modelGroupsAllowed = modelGroupsBaseAllowed && (!isDeviceLinkDraft || !!deviceModelGroups.config);
  const modelGroupsConfig = isDeviceLinkDraft
    ? deviceModelGroups.config ?? MODEL_GROUPS_DEFAULTS
    : localModelGroups.config;
  localModelGroupsRef.current = {
    allowed: modelGroupsAllowed && !isDeviceLinkDraft && !effectiveRemoteHostId,
    config: modelGroupsConfig,
  };
  const rememberedModelGroupDeviceId = !isDeviceLinkDraft && !effectiveRemoteHostId ? draft.modelGroup?.deviceId ?? null : null;
  const modelGroupDeviceIdsKey = modelGroupsBaseAllowed && !isDeviceLinkDraft && !effectiveRemoteHostId
    ? selectableDevices
      .filter((device) => !isProviderShareAgentDeviceId(device.deviceId) && !isSharedTaskPeer(device.deviceId)
        && (device.online || device.deviceId === rememberedModelGroupDeviceId))
      .map((device) => device.deviceId).sort().join('\n')
    : '';
  const modelGroupDeviceIds = useMemo(() => (modelGroupDeviceIdsKey ? modelGroupDeviceIdsKey.split('\n') : []), [modelGroupDeviceIdsKey]);
  const {
    groups: devicesModelGroups,
    settled: devicesModelGroupsSettled,
    read: readDevicesModelGroups,
    readDeviceOnce: readDeviceModelGroupsOnce,
  } = useDevicesModelGroups(modelGroupDeviceIds);
  const hasRememberedModelGroupDevice = Boolean(
    rememberedModelGroupDeviceId && modelGroupDeviceIds.includes(rememberedModelGroupDeviceId),
  );
  const rememberedModelGroupSettled = rememberedModelGroupDeviceId
    ? (devicesModelGroupsSettled.get(rememberedModelGroupDeviceId) ?? true)
    : true;
  useEffect(() => {
    if (rememberedModelGroupDeviceId && hasRememberedModelGroupDevice && !rememberedModelGroupSettled) {
      readDeviceModelGroupsOnce(rememberedModelGroupDeviceId);
    }
  }, [rememberedModelGroupDeviceId, hasRememberedModelGroupDevice, rememberedModelGroupSettled, readDeviceModelGroupsOnce]);
  const modelGroupDevices = useMemo(
    () => modelGroupDeviceIds.flatMap((deviceId) => {
      const routes = userDefinedModelGroupRoutes(devicesModelGroups.get(deviceId)?.config);
      return routes.length > 0
        ? [{ deviceId, name: deviceDisplayName(deviceId, undefined, selectableDevices), config: { routes } }]
        : [];
    }),
    [modelGroupDeviceIds, devicesModelGroups, selectableDevices],
  );
  const activeDraftModelGroupSelection = isDeviceLinkDraft ? dlModelGroup : draft.modelGroup;
  const sourcePinnedForRouting = dlPluginEngine
    ? !activeDraftModelGroupSelection
    : activeDraftModelGroupSelection
      ? false
      : isDraftSourcePinned(draft);
  const sourceRoutesImplicit = modelGroupsAllowed && !effectiveRemoteHostId && !activePluginModel
    && !sourcePinnedForRouting;
  const restrictedDraftPluginEngine = restrictedPluginEngine(
    pluginEngineChoices,
    controlledPluginEnginesAllowed ? dlPluginEngine : pluginEnginesAllowed ? draft.pluginEngine : null,
  );
  const unresolvedDraftPluginEngine =
    !activePluginEngine && !!(dlPluginEngine
      || (draft.pluginEngine && (rememberedPluginEngineDeviceId || restrictedDraftPluginEngine)));
  const localPluginEnginePending = Boolean(
    pluginEnginesAllowed &&
      draft.pluginEngine &&
      (draft.pluginEngine.deviceId
        ? !selectableDevicesLoaded ||
          (rememberedPluginEngineDeviceListed &&
            devicePluginEnginesSettled.get(draft.pluginEngine.deviceId) !== true)
        : !pluginEnginesSettled),
  );
  const activeModelGroup = useMemo(() => {
    const selection = activeDraftModelGroupSelection;
    if (!modelGroupsAllowed || activePluginModel || !selection) return null;
    if (isLocalCustomModelGroupSelection(modelGroupsConfig, selection, isDeviceLinkDraft)) {
      return selection;
    }
    if (unresolvedDraftPluginEngine) return null;
    if (activePluginEngine) {
      return sourceRoutesImplicit
        ? attachedSourceRouteForPluginEngine(modelGroupsConfig, selection, {
            providerId: activePluginEngine.engine.providerId,
            modelId: activePluginEngine.modelId,
            deviceId: activePluginEngine.engine.deviceId,
          })
        : null;
    }
    if (selection.deviceId) {
      if (isDeviceLinkDraft) return null;
      const snapshot = devicesModelGroups.get(selection.deviceId);
      if (!snapshot || snapshot.unsupported) return null;
      return !snapshot.config || findModelGroupRoute(snapshot.config, selection) ? selection : null;
    }
    const route = findModelGroupRoute(modelGroupsConfig, selection);
    if (!route) return null;
    return selection;
  }, [modelGroupsAllowed, activePluginModel, unresolvedDraftPluginEngine, activePluginEngine, sourceRoutesImplicit, modelGroupsConfig, activeDraftModelGroupSelection, isDeviceLinkDraft, devicesModelGroups]);
  const localProvidersForGroupNoteRef = useRef<ReturnType<typeof useProviders>['providers']>([]);
  const keptModelNameForGroupNote = (agentKind: Parameters<typeof dbToMakerAgentKind>[0], providerId: string | null | undefined, model: string) =>
    localProvidersForGroupNoteRef.current.find((provider) => provider.id === providerId)
      ?.models[dbToMakerAgentKind(agentKind)]?.find((item) => item.id === model)?.name ?? displayNameOfStoredModelId(model);
  const wtBranchTarget: DraftWorktreeBranchTarget = {
    deviceId: effectiveDeviceLinkDeviceId ?? null,
    baseRepo: wtBaseRepo,
  };
  wtBranchTargetRef.current = wtBranchTarget;
  const wtBranchPreferenceReady =
    wtBaseRepo != null &&
    wtBranchSync?.deviceId === wtBranchTarget.deviceId &&
    wtBranchSync.baseRepo === wtBaseRepo &&
    wtBranchSync.status !== 'loading' &&
    !wtBranchPreferenceError;
  const wtBranchPreferenceLoading =
    wtBaseRepo != null &&
    !wtBranchPreferenceError &&
    (wtBranchSync == null ||
      (wtBranchSync.deviceId === wtBranchTarget.deviceId &&
        wtBranchSync.baseRepo === wtBaseRepo &&
        wtBranchSync.status === 'loading'));
  const wtBranchPreferenceLoadingRef = useRef(false);
  wtBranchPreferenceLoadingRef.current = wtBranchPreferenceLoading;

  const acceptWtBranchSnapshot = useCallback(
    (requestTarget: DraftWorktreeBranchTarget, rawSnapshot: unknown): boolean => {
      const snapshot = parseDraftWorktreeBranchSnapshot(rawSnapshot);
      if (!snapshot || !requestTarget.baseRepo) return false;
      const currentTarget = wtBranchTargetRef.current;
      if (!sameDraftWorktreeBranchTarget(requestTarget, currentTarget)) return false;
      if (snapshot.baseRepo !== currentTarget.baseRepo) return false;

      const previous = wtBranchSyncRef.current;
      if (
        previous &&
        previous.deviceId === currentTarget.deviceId &&
        previous.baseRepo === snapshot.baseRepo &&
        snapshot.revision < previous.revision
      )
        return false;

      const next: DraftWorktreeBranchSync = {
        deviceId: currentTarget.deviceId,
        baseRepo: snapshot.baseRepo,
        revision: snapshot.revision,
        status: 'ready',
        sourceBranch: snapshot.sourceBranch,
      };
      wtBranchSyncRef.current = next;
      setWtBranchSync(next);
      wtBranchPreferenceErrorRef.current = false;
      setWtBranchPreferenceError(false);
      setWtSourceBranch(snapshot.sourceBranch);
      return true;
    },
    [],
  );

  const markWtBranchTargetReady = useCallback((target: DraftWorktreeBranchTarget) => {
    if (!target.baseRepo) return;
    if (!sameDraftWorktreeBranchTarget(target, wtBranchTargetRef.current)) return;
    const previous = wtBranchSyncRef.current;
    if (
      previous &&
      previous.deviceId === target.deviceId &&
      previous.baseRepo === target.baseRepo &&
      previous.status !== 'loading'
    )
      return;
    const next: DraftWorktreeBranchSync = {
      deviceId: target.deviceId,
      baseRepo: target.baseRepo,
      revision: -1,
      status: 'unsupported',
    };
    wtBranchSyncRef.current = next;
    setWtBranchSync(next);
    wtBranchPreferenceErrorRef.current = false;
    setWtBranchPreferenceError(false);
  }, []);
  const providerOnboarding = useProviderOnboarding({
    remote: isDeviceLinkDraft || isAgentDeviceDraft || !!effectiveRemoteHostId,
  });
  const showProviderOnboardingCard = providerOnboarding.visible;
  const effectiveExtraDirs = useMemo(() => sharedDraft ? [] : draft.extraDirs, [sharedDraft, draft.extraDirs]);
  const effectiveWritableDirs = useMemo(() => sharedDraft ? [] : draft.writableDirs, [sharedDraft, draft.writableDirs]);
  const teamDraftAvailable = isOrcaTeamModeEnabled() && !effectiveRemoteHostId
    && !window.electronAPI?.hostClientMode && !isSharedTaskPeer(effectiveDeviceLinkDeviceId ?? '');
  useOrcaTeamSettingsRestore(
    target => target.kind === 'new-task' && target.draftKey === NEW_MAKER_DRAFT_KEY,
    () => {
      if (!teamDraftAvailable || effectiveDeviceLinkDeviceId) return;
      setCreateWorkerOpen('team');
    },
  );
  const teamHostDeviceId = effectiveDeviceLinkDeviceId ?? null;
  const teamDraftOwner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration, getDataOwnerGeneration);
  const teamDraftScope = teamDraftAvailable && collab.team
    ? newTaskWorkerTeamDraftScope(teamDraftOwner, NEW_MAKER_DRAFT_KEY, teamHostDeviceId) : null;
  const [teamMemory] = useWorkerTeamDraftMemory(teamDraftScope);
  const hasTeamDraftEdits = !!collab.team && teamMemory.confirmedDraft === collab.team.draft
    && teamMemory.draft !== teamMemory.confirmedDraft;
  const teamMembersToRecheck = useMemo(() => new Set(
    collab.team ? getNewTaskTeamMembersToRecheck(collab.team, teamHostDeviceId) : [],
  ), [collab.team, teamHostDeviceId]);
  const staleLeadProjectMembers = useMemo(() => new Set(
    collab.team ? getNewTaskTeamMembersWithStaleLeadProject(
      collab.team,
      teamHostDeviceId,
      wtExistingWorktree?.path ?? effectiveWorkingDir,
      window.electronAPI?.platform === 'win32',
    ) : [],
  ), [collab.team, teamHostDeviceId, wtExistingWorktree?.path, effectiveWorkingDir]);
  const teamNeedsHostReview = teamDraftAvailable && collab.enabled && teamMembersToRecheck.size > 0;
  const teamNeedsProjectReview = teamDraftAvailable && collab.enabled && staleLeadProjectMembers.size > 0;
  const teamReviewNotice = hasTeamDraftEdits ? t('orca.newTaskTeam.reviewChanges')
    : teamNeedsHostReview ? t('orca.newTaskTeam.recheckTeam')
    : teamNeedsProjectReview ? t('orca.newTaskTeam.recheckLeadProject') : undefined;
  const effectiveCollab = useMemo(() => {
    if (!collab.team) return collab;
    if (!teamDraftAvailable) return { ...collab, enabled: false };
    const team = teamNeedsHostReview ? collab.team : followNewTaskTeamHost(collab.team, teamHostDeviceId);
    return team === collab.team ? collab : { ...collab, team };
  }, [collab, teamDraftAvailable, teamHostDeviceId, teamNeedsHostReview]);
  const collabWorkspaceKind = effectiveWorkingDir ? 'project' : 'dialogue';
  const collabEntry = resolveCollabEntryPolicy({
    workspaceKind: collabWorkspaceKind,
    workingDir: effectiveWorkingDir,
    remoteHostId: effectiveRemoteHostId,
    deviceLinkDeviceId: effectiveDeviceLinkDeviceId,
  });
  const collabPolicyEligible = collabEntry.eligible;
  const collabPolicy = useCollabProjectPolicy(effectiveWorkingDir, collabPolicyEligible, {
    workspaceKind: collabWorkspaceKind,
    skipQuery: collabEntry.skipProjectQuery,
    deviceId: collabEntry.policyDeviceId ?? null,
  });
  const recentProjectOptions = useProjectPickerOptions();
  const projectPickerOptions = useMemo(
    () => recentProjectOptions.filter((project) => visibleWorkingDir(project.path, null) !== null),
    [recentProjectOptions, visibleWorkingDir],
  );
  const {
    projects: deviceLinkProjects,
    status: deviceLinkProjectsStatus,
    error: deviceLinkProjectsError,
    retry: retryDeviceLinkProjects,
    removeProject: removeRemoteProject,
  } = useDeviceLinkProjects(
    effectiveDeviceLinkDeviceId ?? null,
    effectiveDeviceLinkDeviceName ?? null,
    folderPickerOpen,
  );
  const activeProjectOptions = effectiveDeviceLinkDeviceId
    ? deviceLinkProjects
    : projectPickerOptions;
  const folderPickerDeviceScope = useMemo<FolderPickerDeviceScope | undefined>(
    () =>
      effectiveDeviceLinkDeviceId
        ? {
            deviceId: effectiveDeviceLinkDeviceId,
            deviceName: deviceDisplayName(effectiveDeviceLinkDeviceId ?? '', effectiveDeviceLinkDeviceName),
            status:
              deviceLinkProjectsStatus === 'error'
                ? 'error'
                : deviceLinkProjectsStatus === 'ready'
                  ? 'ready'
                  : 'loading',
            error: deviceLinkProjectsError,
            retry: retryDeviceLinkProjects,
          }
        : undefined,
    [
      effectiveDeviceLinkDeviceId,
      effectiveDeviceLinkDeviceName,
      deviceLinkProjectsStatus,
      deviceLinkProjectsError,
      retryDeviceLinkProjects,
    ],
  );
  const createAgentModeLabel =
    useDraftProjectDisplayName(
      effectiveWorkingDir,
      activeProjectOptions,
      effectiveDeviceLinkDeviceId ?? null,
      effectiveRemoteHostId ?? null,
    ) ?? t('newChat.folderPicker.dialogue');
  const draftRightSidebar = useMemo(
    () =>
      resolveNewMakerDraftRightSidebar({
        workingDir: effectiveWorkingDir,
        remoteHostId: effectiveRemoteHostId,
        deviceLinkDeviceId: effectiveDeviceLinkDeviceId,
      }),
    [effectiveWorkingDir, effectiveRemoteHostId, effectiveDeviceLinkDeviceId],
  );

  useLayoutEffect(() => {
    setRightSidebarAvailable?.(draftRightSidebar.available);
    return () => setRightSidebarAvailable?.(false);
  }, [draftRightSidebar.available, setRightSidebarAvailable]);

  useLayoutEffect(() => {
    setDraftRightSidebarComposerKey(NEW_MAKER_DRAFT_KEY);
  }, [NEW_MAKER_DRAFT_KEY]);

  useLayoutEffect(() => {
    setRightSidebarSessionId?.(draftRightSidebar.sessionId);
    return () => setRightSidebarSessionId?.(null);
  }, [draftRightSidebar.sessionId, setRightSidebarSessionId]);

  useEffect(() => {
    if (
      effectiveCollab.enabled &&
      !collabPolicy.loading &&
      !collabPolicy.unavailable &&
      !collabPolicy.enabled
    ) {
      patchCollab({ enabled: false });
    }
  }, [
    collabPolicy.enabled,
    collabPolicy.loading,
    collabPolicy.unavailable,
    effectiveCollab.enabled,
  ]);

  useEffect(() => {
    const draftSessionId = draftRightSidebar.sessionId;
    if (!draftSessionId) return;
    return () => {
      void closeRightSidebarTabs(draftSessionId).catch((err) => {
        log.warn('cleanup draft right sidebar tabs failed', { draftSessionId, err });
      });
    };
  }, [draftRightSidebar.sessionId]);

  useLayoutEffect(() => {
    if (draftRightSidebar.workdir) {
      setRightSidebarWorkdir?.(
        draftRightSidebar.workdir,
        draftRightSidebar.remoteHostId,
        draftRightSidebar.deviceLinkDeviceId,
      );
    } else {
      setRightSidebarWorkdir?.('', null, undefined);
    }
    return () => setRightSidebarWorkdir?.('', null, undefined);
  }, [
    draftRightSidebar.deviceLinkDeviceId,
    draftRightSidebar.remoteHostId,
    draftRightSidebar.workdir,
    setRightSidebarWorkdir,
  ]);

  const crossAgentDialog = useCrossAgentMigrationDialog();

  const {
    capabilities,
    loading: capabilitiesLoading,
    error: capabilitiesError,
  } = useAgentCapabilities(capabilityAgentKind, catalogDeviceId);
  localProvidersForGroupNoteRef.current = localProviders;
  const modelEnginePrefsVersion = useModelEnginePrefsVersion();
  const modelPresetVersion = useProviderModelMemoryVersion();
  const hasLegacyDefaultChoice = useMemo(
    () => hasAnyModelEngineOverride() || hasAnyProviderModelOverride(),
    [modelEnginePrefsVersion, modelPresetVersion],
  );
  const defaultVisibilityVersion = useModelVisibilityVersion();
  const suggestedDefaultTuple = useMemo(
    () =>
      resolveNewMakerDefaultTuple({
        isModelEnabled,
        providers: localProviders,
        providersLoading: localProvidersLoading,
        availableAgents: availableVendors,
        availableAgentsLoaded,
      }),
    [localProviders, localProvidersLoading, availableVendors, availableAgentsLoaded, defaultVisibilityVersion],
  );
  const hasLocalImportModel = !localProvidersLoading && !localProvidersLoadFailed && localProviders.some((provider) =>
    provider.connected && !provider.suspended && !provider.modelDiscoveryFailure && provider.agents.some((agent) =>
      (provider.models[agent] ?? []).some((model) => isModelSelectableForNewRoute(model, { userProvider: provider.source === 'user' })),
    ),
  );
  const canScanHomeImports = localSessionsLoading === false && !localSessionsError &&
    (hasLocalImportModel || pluginEngineList.some((engine) => engine.availability.state === 'available')) &&
    !showProviderOnboardingCard && !isDeviceLinkDraft && !isAgentDeviceDraft && !effectiveRemoteHostId &&
    !rememberedPluginEngineDeviceId;
  useEffect(() => {
    if (
      !suggestedDefaultTuple ||
      catalogDeviceId ||
      draft.remoteHostId ||
      hasLegacyDefaultChoice
    )
      return;
    applySuggestedDefaultTuple(suggestedDefaultTuple);
  }, [
    suggestedDefaultTuple,
    catalogDeviceId,
    draft.remoteHostId,
    hasLegacyDefaultChoice,
  ]);
  const savedDraftPrefs = savedDraft.lastByVendor[savedDraft.vendor];
  const silentSwitchDraftTuple = useMemo(
    () =>
      catalogDeviceId || savedDraft.remoteHostId || savedDraft.pluginEngine || localAlternate || activeRestoredWorkdir
        ? null
        : resolveSilentSwitchDraftTuple({
            providers: localProviders,
            providersLoading: localProvidersLoading,
            availableAgents: availableVendors,
            availableAgentsLoaded,
            vendor: savedDraft.vendor,
            model: savedDraftPrefs.model,
            providerId: savedDraftPrefs.providerId ?? null,
          }),
    [catalogDeviceId, savedDraft.remoteHostId, savedDraft.pluginEngine, localAlternate, activeRestoredWorkdir, localProviders,
      localProvidersLoading, availableVendors, availableAgentsLoaded, savedDraft.vendor, savedDraftPrefs.model,
      savedDraftPrefs.providerId],
  );
  useEffect(() => {
    if (silentSwitchDraftTuple) applySilentSwitchDraftTuple(savedDraft.vendor, silentSwitchDraftTuple);
  }, [silentSwitchDraftTuple, savedDraft.vendor]);
  const {
    providers: deviceProviders,
    loading: deviceProvidersLoading,
    error: deviceProvidersError,
    unsupported: deviceProvidersUnsupported,
    modelVisibilityOverrides: deviceModelVisibilityOverrides,
  } = useDeviceProviders(catalogDeviceId);
  const sshDraftHostId = !catalogDeviceId ? (effectiveRemoteHostId ?? null) : null;
  const sshCodexDraftHostId = capabilityAgentKind === 'codex' ? sshDraftHostId : null;
  const [sshCatalogRequestedHost, setSshCatalogRequestedHost] = useState<string | null>(null);
  useEffect(() => {
    if (sshCodexDraftHostId) setSshCatalogRequestedHost(sshCodexDraftHostId);
  }, [sshCodexDraftHostId]);
  const sshCatalogHostId = sshDraftHostId &&
    (sshCodexDraftHostId || sshCatalogRequestedHost === sshDraftHostId) ? sshDraftHostId : null;
  const sshCodexDraft = useSshCodexProviders(sshCatalogHostId);
  const requestSshCatalog = useCallback(() => {
    if (sshDraftHostId) setSshCatalogRequestedHost(sshDraftHostId);
  }, [sshDraftHostId]);
  const sshDraftCatalog: SshCodexCatalog | undefined = sshDraftHostId
    ? sshCatalogHostId ? sshCodexDraft : { providers: [], status: 'idle', refresh: requestSshCatalog }
    : undefined;
  const { selection: sshDraftSelection, patch: patchSshSelection } = useSshCodexDraftSelection(
    sshDraftHostId,
    sshCodexDraft.providers,
  );
  const patchSshDraftSelection = useCallback((update: Parameters<typeof patchSshSelection>[0]) => {
    markDraftSelectionEdited(NEW_MAKER_DRAFT_KEY, { generation: dataOwnerGeneration, sshHostId: sshCodexDraftHostId });
    patchSshSelection(update);
  }, [NEW_MAKER_DRAFT_KEY, dataOwnerGeneration, sshCodexDraftHostId, patchSshSelection]);
  const chatPrefs = sshCodexDraftHostId ? {
    ...currentPrefs,
    model: sshDraftSelection?.model ?? '',
    providerId: 'openai',
    effort: sshDraftSelection?.effort ?? currentPrefs.effort,
  } : currentPrefs;
  const draftLocalProviders = useMemo(
    () => sshCodexDraftHostId ? mergeSshCodexCatalog(localProviders, sshCodexDraft.providers) : localProviders,
    [sshCodexDraftHostId, localProviders, sshCodexDraft.providers],
  );
  const draftLocalProvidersLoading =
    localProvidersLoading || (!!sshCodexDraftHostId && sshCodexDraft.status === 'loading');
  const draftPreferredProviderId = chatPrefs.providerId;
  const providers = catalogDeviceId ? deviceProviders : draftLocalProviders;
  const agentCatalogProviders = useMemo(
    () => (effectiveAgentDeviceId ? remoteAgentProviders(deviceProviders) : deviceProviders),
    [effectiveAgentDeviceId, deviceProviders],
  );
  const targetSelectableProviders = useMemo(() => {
    if (!usesDeviceCatalog) return agentCatalogProviders;
    return agentCatalogProviders.map((provider) => {
      const models = (provider.models[capabilityAgentKind] ?? []).filter((model) =>
        isModelSelectableForNewRoute(model, { userProvider: provider.source === 'user' }) &&
        isDeviceModelVisible(
          deviceModelVisibilityOverrides,
          capabilityAgentKind,
          provider.id,
          model,
        ),
      );
      return { ...provider, models: { ...provider.models, [capabilityAgentKind]: models } };
    });
  }, [
    usesDeviceCatalog,
    agentCatalogProviders,
    capabilityAgentKind,
    deviceModelVisibilityOverrides,
  ]);
  const unifiedModelPanelEnabled = !catalogDeviceId || !deviceProvidersUnsupported;
  const unifiedModelPanelActive = unifiedModelPanelEnabled;
  const draftCapabilityState = { capabilities, loading: capabilitiesLoading, error: capabilitiesError };
  const remoteModelListStatus = resolveRemoteModelListStatus({
    deviceId: catalogDeviceId ?? undefined,
    agentKind: capabilityAgentKind,
    cc: draftCapabilityState,
    codex: draftCapabilityState,
    pi: draftCapabilityState,
    providers: {
      providers: deviceProviders,
      loading: deviceProvidersLoading,
      error: deviceProvidersError,
      unsupported: deviceProvidersUnsupported,
    },
  });

  const calibrationProviders = useMemo(() => {
    const base = filterChatBridgedCodexProviders(
      draftLocalProviders,
      capabilityAgentKind,
      !!effectiveRemoteHostId,
    );
    return base
      .map((p) => {
        const models = p.models[capabilityAgentKind] ?? [];
        const kept = models.filter(
          (m) =>
            isModelSelectableForNewRoute(m, { userProvider: p.source === 'user' }) &&
            !(effectiveRemoteHostId && isSubscriptionDirectModel(m.id)),
        );
        if (kept.length === models.length) return p;
        return { ...p, models: { ...p.models, [capabilityAgentKind]: kept } };
      })
      .filter((p) => (p.models[capabilityAgentKind] ?? []).length > 0);
  }, [draftLocalProviders, capabilityAgentKind, effectiveRemoteHostId]);
  const draftModelChosenByUser =
    !!localAlternate ||
    !!activeRestoredWorkdir?.builtin ||
    !!sshCodexDraftHostId ||
    draft.modelChosenByVendor[draft.vendor] === true ||
    (!usesDeviceCatalog && !effectiveRemoteHostId && savedDraft.defaultTupleSelectionCustomized);
  const autoCalibrationProviders = useMemo(() => {
    if (draftModelChosenByUser || draftPreferredProviderId) return calibrationProviders;
    const healthy = calibrationProviders.filter((p) => !p.modelDiscoveryFailure);
    return healthy.length > 0 ? healthy : calibrationProviders;
  }, [calibrationProviders, draftModelChosenByUser, draftPreferredProviderId]);
  const remoteCatalogCalibration = useMemo<DraftModelCalibrationResult | null>(() => {
    if (!usesDeviceCatalog) return null;
    const remembered = effectiveAgentDeviceId
      ? recallAgentDeviceSelection(effectiveAgentDeviceId, capabilityAgentKind)
      : null;
    const wantedModel = remembered?.model || chatPrefs.model;
    const rememberedProviderId =
      remembered?.modelChosenByUser === true ? remembered.providerId ?? null : null;
    const healthyCatalogProviders = filterHealthyDraftProviders(
      targetSelectableProviders,
      rememberedProviderId,
    );
    const wantedSources = chatEligibleSourcesForModel(
      healthyCatalogProviders,
      wantedModel,
      capabilityAgentKind,
    );
    if (wantedSources.length > 0 && (
      remembered?.modelChosenByUser === true ||
      (!remembered?.model && draftModelChosenByUser) ||
      wantedSources.some((provider) => !isFallbackOnlyDefaultProvider(provider))
    )) {
      return {
        model: wantedModel,
        providerId: pickDraftProviderForModel(wantedSources, rememberedProviderId),
      };
    }
    const picked = calibrateDraftModel({
      providers: healthyCatalogProviders,
      agent: capabilityAgentKind,
      model: wantedModel,
      chosenByUser: false,
      preferredProviderId: rememberedProviderId,
      providersLoading: deviceProvidersLoading,
    });
    return chatEligibleSourcesForModel(
      healthyCatalogProviders,
      picked.model,
      capabilityAgentKind,
    ).length > 0 ? picked : null;
  }, [
    usesDeviceCatalog,
    targetSelectableProviders,
    capabilityAgentKind,
    effectiveAgentDeviceId,
    chatPrefs.model,
    deviceProvidersLoading,
    draftModelChosenByUser,
  ]);
  const draftCalibration = useMemo<DraftModelCalibrationResult>(() => {
    if (usesDeviceCatalog && remoteCatalogCalibration) return remoteCatalogCalibration;
    return calibrateDraftModel({
      providers: autoCalibrationProviders,
      ...(sshCodexDraftHostId ? {} : { isModelEnabled }),
      agent: capabilityAgentKind,
      model: chatPrefs.model,
      chosenByUser: draftModelChosenByUser,
      preferredProviderId: draftPreferredProviderId,
      providersLoading: draftLocalProvidersLoading,
    });
  }, [
    usesDeviceCatalog,
    remoteCatalogCalibration,
    autoCalibrationProviders,
    sshCodexDraftHostId,
    capabilityAgentKind,
    chatPrefs.model,
    draftPreferredProviderId,
    draftModelChosenByUser,
    draftLocalProvidersLoading,
    defaultVisibilityVersion,
  ]);
  const calibratedDraftModel = draftCalibration.model;
  const localDraftExplicitProviderId = resolveCalibratedDraftProviderPreference(
    calibrationProviders, draftPreferredProviderId, draftCalibration.providerId,
  );

  const effectiveSourceId = useMemo<string | null>(() => {
    const source = usesDeviceCatalog ? providers : autoCalibrationProviders;
    return effectiveSourceIdForModel(
      source,
      localDraftExplicitProviderId ?? draftCalibration.providerId ?? null,
      calibratedDraftModel,
      capabilityAgentKind,
    );
  }, [
    usesDeviceCatalog,
    providers,
    autoCalibrationProviders,
    capabilityAgentKind,
    localDraftExplicitProviderId,
    draftCalibration.providerId,
    calibratedDraftModel,
  ]);

  const localDraftEffort = useMemo<Effort | null>(() => {
    if (sshCodexDraftHostId) return sshDraftSelection?.effort ?? null;
    if (usesDeviceCatalog || !effectiveSourceId) return chatPrefs.effort;
    const provider = providers.find((item) => item.id === effectiveSourceId);
    const model = provider
      ? getModel(provider, calibratedDraftModel, capabilityAgentKind)
      : undefined;
    return resolveNewMakerDraftEffort({
      currentEffort: chatPrefs.effort,
      presetEffort:
        (localAlternate?.recentScope ? localAlternate.prefs.effort : undefined) ??
        activeRestoredWorkdir?.builtin?.effort ??
        getProviderModelEffort(
          capabilityAgentKind,
          effectiveSourceId,
          calibratedDraftModel,
        ),
      efforts: model?.efforts ?? [],
      defaultEffort: model?.defaultEffort ?? null,
      effortsUnknown: model ? model.effortsUnknown === true : true,
      preferModelDefault: !effectiveRemoteHostId && !draftModelChosenByUser && !savedDraft.defaultTupleCustomized,
    });
  }, [
    sshCodexDraftHostId,
    sshDraftSelection?.effort,
    usesDeviceCatalog,
    effectiveSourceId,
    providers,
    capabilityAgentKind,
    calibratedDraftModel,
    chatPrefs.effort,
    modelPresetVersion,
    localAlternate,
    activeRestoredWorkdir?.builtin?.effort,
    effectiveRemoteHostId,
    draftModelChosenByUser,
    savedDraft.defaultTupleCustomized,
  ]);

  const resolveDraftFast = useCallback(
    (modelId: string): boolean | 'ultrafast' => {
      if (effectiveSourceId) {
        const v = getProviderModelFast(capabilityAgentKind, effectiveSourceId, modelId);
        if (v !== undefined) return v;
      }
      return getFastModeForModel(modelId);
    },
    [effectiveSourceId, capabilityAgentKind],
  );

  const remoteDefaults = useRemoteDraftDefaults({
    isDeviceLinkDraft, effectiveDeviceLinkDeviceId, capabilityAgentKind, wtPreferenceTransactionRef, dataOwnerId, dataOwnerGeneration
  });
  const {
    confirmedEngineRef,
    confirmedEngine,
    setConfirmedEngine,
    remoteDraftState,
    setRemoteDraftState,
    setRemoteDraftRetryEpoch,
    remoteDraftRefreshEpoch,
    dlSel,
    setDlSel,
    dlSeedKeyRef,
    dlSeedCapabilitiesRef,
    dlSeedDefaultsRef,
    dlRuntimeTouchedRef,
    dlExplicitChoiceRef,
    skipDefaultsRefetchRef,
    remoteDraftRevisionRef,
  } = remoteDefaults;
  const remoteDraftDefaultsGate = isDeviceLinkDraft ? {
    status: remoteDraftState.status === 'idle' ? 'loading' as const : remoteDraftState.status,
    error: remoteDraftState.error,
    reload: () => setRemoteDraftRetryEpoch((value) => value + 1),
  } : undefined;
  const editDlSelection = useCallback((update: Parameters<typeof setDlSel>[0]) => {
    markDraftSelectionEdited(NEW_MAKER_DRAFT_KEY, { generation: dataOwnerGeneration, deviceId: catalogDeviceId });
    setDlSel(update);
  }, [NEW_MAKER_DRAFT_KEY, dataOwnerGeneration, catalogDeviceId, setDlSel]);

  useLayoutEffect(() => {
    const deviceId = isDeviceLinkDraft ? effectiveDeviceLinkDeviceId ?? null : null;
    const confirmed = confirmedEngineRef.current;
    const defaults = confirmed?.deviceId === deviceId ? confirmed : undefined;
    const next = nextRemoteDraftEngine({
      ownerId: dataOwnerId,
      deviceId,
      currentVendor: draft.vendor,
      defaultsReady: defaults !== undefined && !defaults.unpublished,
      selectedAgentKind: defaults?.selectedAgentKind,
      cachedSelectedAgentKind: deviceId ? getCachedRemoteSelectedAgentKind(deviceId) : undefined,
    });
    if (next) switchVendor(next, { remoteFollow: true });
  }, [
    dataOwnerId,
    isDeviceLinkDraft,
    effectiveDeviceLinkDeviceId,
    capabilityAgentKind,
    draft.vendor,
    confirmedEngine,
    remoteDraftState.value,
  ]);

  const mirroredControlledPluginEngine = useMemo(() => {
    if (!controlledPluginEnginesAllowed || remoteDraftState.status !== 'ready') return undefined;
    const engine = remoteDraftState.value?.selectedPluginEngine;
    if (!engine) return engine;
    const fallbackPermission = remoteDraftState.value?.permissionMode;
    return !engine.permissionMode && isPluginEnginePermissionModeId(fallbackPermission) && fallbackPermission !== 'plan'
      ? { ...engine, permissionMode: fallbackPermission }
      : engine;
  }, [
    controlledPluginEnginesAllowed,
    remoteDraftState.status,
    remoteDraftState.value?.selectedPluginEngine,
    remoteDraftState.value?.permissionMode,
  ]);
  const mirroredControlledModelGroup = isDeviceLinkDraft && remoteDraftState.status === 'ready'
    ? remoteDraftState.value?.selectedModelGroup
    : undefined;

  useLayoutEffect(() => {
    const mirrored = mirroredControlledPluginEngine;
    if (!effectiveDeviceLinkDeviceId || mirrored === undefined) return;
    setRemoteDraftPluginEngine((prev) => {
      if (!shouldApplyControlledDraftMirror(effectiveDeviceLinkDeviceId, prev, mirrored)) return prev;
      return mirrored ? { deviceId: effectiveDeviceLinkDeviceId, selection: mirrored } : null;
    });
  }, [effectiveDeviceLinkDeviceId, mirroredControlledPluginEngine]);

  useLayoutEffect(() => {
    const mirrored = mirroredControlledModelGroup;
    if (!effectiveDeviceLinkDeviceId || mirrored === undefined) return;
    setRemoteDraftModelGroup((prev) => {
      if (!shouldApplyControlledDraftMirror(effectiveDeviceLinkDeviceId, prev, mirrored)) return prev;
      return mirrored ? { deviceId: effectiveDeviceLinkDeviceId, selection: mirrored } : null;
    });
  }, [effectiveDeviceLinkDeviceId, mirroredControlledModelGroup]);

  const applyControlledLeadAgent = useCallback(
    (lead: string | null, agentDeviceName: string | null) => {
      setDlSel(null);
      dlSeedKeyRef.current = null;
      dlSeedCapabilitiesRef.current = null;
      dlRuntimeTouchedRef.current = false;
      dlExplicitChoiceRef.current = false;
      patchDraft(lead
        ? { agentDeviceId: lead, agentDeviceName }
        : { agentDeviceId: null, agentDeviceName: null });
    },
    [],
  );
  const controlledLeadAgentManualTakeover =
    (effectiveDeviceLinkDeviceId != null && (
      (remoteDraftPluginEngine?.deviceId === effectiveDeviceLinkDeviceId && remoteDraftPluginEngine.manual === true) ||
      (remoteDraftModelGroup?.deviceId === effectiveDeviceLinkDeviceId && remoteDraftModelGroup.manual === true)
    )) ||
    (dlRuntimeTouchedRef.current && catalogDeviceId != null && dlSeedKeyRef.current?.startsWith(`${catalogDeviceId}:`) === true);
  const controlledLeadAgent = useControlledLeadAgentMirror({
    enabled: isDeviceLinkDraft && !isSharedTaskPeer(effectiveDeviceLinkDeviceId),
    deviceId: effectiveDeviceLinkDeviceId,
    remoteDraftStatus: remoteDraftState.status,
    remoteDraft: remoteDraftState.value,
    draftAgentDeviceId: draft.agentDeviceId ?? null,
    remoteAgentDevices,
    agentDevicesLoaded: remoteAgentDevices !== undefined
      || (selectableDevicesLoaded && providerShareDevicesLoaded && !deviceLinkHostProvidersLoading),
    manualTakeover: controlledLeadAgentManualTakeover,
    onLeadChange: applyControlledLeadAgent,
  });
  const controlledLeadAgentPending = controlledLeadAgent.pending;

  const agentDeviceModelMemoryVersion = useAgentDeviceModelMemoryVersion();
  const deviceDraftDefaultsReady =
    (isAgentDeviceDraft && !isDeviceLinkDraft) || remoteDraftState.status === 'ready';
  const deviceDraftDefaults = useMemo<RemoteDraftDefaults | null>(() => {
    if (!isAgentDeviceDraft || !effectiveAgentDeviceId) return remoteDraftState.value;
    const recalled = (isDeviceLinkDraft ? controlledAgentDeviceDraftDefaults(effectiveAgentDeviceId, remoteDraftState.value) : null)
      ?? recallAgentDeviceSelection(effectiveAgentDeviceId, capabilityAgentKind);
    const taskComputerPermission = isDeviceLinkDraft
      ? remoteDraftState.value?.permissionMode
      : undefined;
    return taskComputerPermission
      ? { ...recalled, permissionMode: taskComputerPermission }
      : recalled;
  }, [
    isAgentDeviceDraft,
    isDeviceLinkDraft,
    effectiveAgentDeviceId,
    capabilityAgentKind,
    remoteDraftState.value,
    agentDeviceModelMemoryVersion,
  ]);

  useRemoteDraftSelection({
    remoteDefaults, usesDeviceCatalog, catalogDeviceId, capabilityAgentKind, agentCatalogProviders,
    capabilities, capabilitiesLoading, deviceProvidersLoading, deviceProvidersUnsupported,
    deviceDraftDefaultsReady, deviceDraftDefaults, isAgentDeviceDraft, deviceProvidersError,
    controlledLeadAgentPending,
  });

  useEffect(() => {
    if (isAgentDeviceDraft && effectiveAgentDeviceId && dlSel) {
      rememberAgentDeviceSelection(
        effectiveAgentDeviceId,
        capabilityAgentKind,
        dlSel,
        dlExplicitChoiceRef.current,
      );
    }
  }, [isAgentDeviceDraft, effectiveAgentDeviceId, capabilityAgentKind, dlSel]);

  const deviceLinkInitial = useMemo<DeviceLinkDraftSelection | null>(() => {
    if (!usesDeviceCatalog) return null;
    if (dlSel) return dlSel;
    if (capabilities && deviceDraftDefaultsReady) {
      return resolveDeviceLinkDraftDefaults(
        capabilities,
        deviceDraftDefaults,
        undefined,
        capabilityAgentKind,
        agentCatalogProviders,
        catalogDeviceId,
      );
    }
    return null;
  }, [
    usesDeviceCatalog,
    dlSel,
    deviceDraftDefaultsReady,
    deviceDraftDefaults,
    capabilities,
    capabilityAgentKind,
    agentCatalogProviders,
    catalogDeviceId,
  ]);

  const explicitDraftProviderId = useMemo<string | null>(() => {
    if (dlExplicitChoiceRef.current) return dlSel?.providerId ?? null;
    return deviceDraftDefaults?.modelChosenByUser === false
      ? null
      : deviceDraftDefaults?.providerId ?? null;
  }, [dlSel, deviceDraftDefaults]);

  const draftSeedSelection = useMemo(() => {
    if (!(usesDeviceCatalog && deviceLinkInitial?.model)) return null;
    const seedSources = chatEligibleSourcesForModel(
      filterHealthyDraftProviders(targetSelectableProviders, explicitDraftProviderId),
      deviceLinkInitial.model,
      capabilityAgentKind,
    );
    const seedRoutable =
      seedSources.length > 0 ||
      (explicitDraftProviderId != null &&
        resolveDraftProviderForModel(
          explicitDraftProviderId,
          deviceLinkInitial.model,
          targetSelectableProviders,
          capabilityAgentKind,
        ) != null);
    if (deviceProvidersLoading || deviceProvidersUnsupported || seedRoutable) {
      return { model: deviceLinkInitial.model, effort: deviceLinkInitial.effort };
    }
    return null;
  }, [
    usesDeviceCatalog,
    deviceLinkInitial,
    targetSelectableProviders,
    capabilityAgentKind,
    explicitDraftProviderId,
    deviceProvidersLoading,
    deviceProvidersUnsupported,
  ]);

  const draftInitialModel = draftSeedSelection?.model ?? calibratedDraftModel;

  const mirrorScopeKey =
    isDeviceLinkDraft && effectiveDeviceLinkDeviceId
      ? `draft:${effectiveDeviceLinkDeviceId}`
      : null;

  useEffect(() => {
    if (!mirrorScopeKey || remoteDraftState.status !== 'ready') return;
    replaceScope(mirrorScopeKey, remoteDraftState.value?.providerModelMemory);
  }, [mirrorScopeKey, remoteDraftState.status, remoteDraftState.value]);

  useEffect(() => {
    if (!mirrorScopeKey) return;
    return () => clearScope(mirrorScopeKey);
  }, [mirrorScopeKey]);

  useRemoteDraftPush({
    remoteDefaults, isDeviceLinkDraft, effectiveDeviceLinkDeviceId, effectiveAgentDeviceId, capabilityAgentKind, capabilities, agentCatalogProviders, wtPreferenceTransactionRef
  });

  const { projectKey: wtProjectKey, mode: projectMode } = resolveDraftWorktreeTarget(
    draft, effectiveWorkingDir, wtBaseRepo, effectiveDeviceLinkDeviceId,
  );
  const wtMode = projectMode ?? remoteDraftState.value?.worktreeMode;
  const wtEnabled = projectMode === undefined
    ? remoteWtEnabled
    : Boolean(wtProjectKey && projectMode !== 'main');
  const wtCanDefer = wtSupportsOnDemand && !effectiveAgentDeviceId && !activePluginEngine
    && !effectiveCollab.enabled && draft.vendor !== 'orca';
  const wtOnDemand = wtCanDefer && wtMode === 'on-demand' && !wtOneOff && !wtExistingWorktree && !wtUseMainOnce;
  const wtEnabledFrameRef = useRef<DeviceLinkWorktreeEnabledFrame | null>(null);
  useEffect(() => {
    const previous = wtEnabledFrameRef.current;
    const frame: DeviceLinkWorktreeEnabledFrame = {
      deviceId: effectiveDeviceLinkDeviceId ?? null,
      remoteDraftState,
    };
    wtEnabledFrameRef.current = frame;
    if (!isDeviceLinkDraft) return;
    const next = resolveDeviceLinkWorktreeEnabled(previous, frame);
    if (next !== null) setWtEnabled(next);
  }, [isDeviceLinkDraft, effectiveDeviceLinkDeviceId, remoteDraftState]);

  useEffect(() => {
    const transaction = wtPreferenceTransactionRef.current;
    if (
      !transaction ||
      !isDeviceLinkDraft ||
      transaction.deviceId !== effectiveDeviceLinkDeviceId ||
      remoteDraftState.status !== 'ready'
    )
      return;
    const authoritative = remoteDraftState.value?.worktreeEnabled;
    if (typeof authoritative !== 'boolean') return;
    if (authoritative === transaction.enabled) {
      transaction.status = 'committed';
      wtPreferenceAuthorityUnknownRef.current = false;
      wtPreferenceCommittedValueRef.current = authoritative;
      setWtEnabled(authoritative);
      return;
    }
    if (transaction.status === 'writing') return;
    wtPreferenceAuthorityUnknownRef.current = true;
    wtPreferenceSavingRef.current = false;
    setWtPreferenceSaving(false);
  }, [isDeviceLinkDraft, effectiveDeviceLinkDeviceId, remoteDraftState]);

  useLayoutEffect(() => {
    const committed = wtPreferenceCommittedValueRef.current;
    if (committed === null || wtEnabled !== committed) return;
    wtPreferenceCommittedValueRef.current = null;
    wtPreferenceTransactionRef.current = null;
    wtPreferenceSavingRef.current = false;
    setWtPreferenceSaving(false);
  }, [wtEnabled]);

  useLayoutEffect(() => {
    wtBranchReadSeqRef.current += 1;
    wtBranchSyncRef.current = null;
    setWtBranchSync(null);
    wtBranchPreferenceErrorRef.current = false;
    setWtBranchPreferenceError(false);
    setWtSourceBranch('');
  }, [effectiveDeviceLinkDeviceId, remoteDraftRefreshEpoch]);

  useLayoutEffect(() => {
    wtBranchWriteSeqRef.current += 1;
    wtBranchCommittedValueRef.current = null;
    wtBranchPreferenceSavingRef.current = false;
    setWtBranchPreferenceSaving(false);
    wtPreferenceWriteSeqRef.current += 1;
    wtPreferenceTransactionRef.current = null;
    wtPreferenceCommittedValueRef.current = null;
    wtPreferenceAuthorityUnknownRef.current = false;
    wtPreferenceSavingRef.current = false;
    setWtPreferenceSaving(false);
  }, [effectiveDeviceLinkDeviceId]);

  useEffect(() => {
    if (!wtBaseRepo) return;
    const target: DraftWorktreeBranchTarget = {
      deviceId: effectiveDeviceLinkDeviceId ?? null,
      baseRepo: wtBaseRepo,
    };
    const seq = ++wtBranchReadSeqRef.current;
    let cancelled = false;
    const loadingSnapshot: DraftWorktreeBranchSync = {
      deviceId: target.deviceId,
      baseRepo: wtBaseRepo,
      revision: -1,
      status: 'loading',
    };
    wtBranchSyncRef.current = loadingSnapshot;
    setWtBranchSync(loadingSnapshot);
    wtBranchPreferenceErrorRef.current = false;
    setWtBranchPreferenceError(false);
    const read = target.deviceId
      ? window.electronAPI.deviceLink.invoke(
          target.deviceId,
          'maker:get-new-maker-worktree-branch-pref',
          [{ baseRepo: wtBaseRepo }],
        )
      : window.electronAPI.getNewMakerWorktreeBranchPreference(wtBaseRepo);
    void read
      .then((snapshot) => {
        if (cancelled || seq !== wtBranchReadSeqRef.current) return;
        if (snapshot === null) {
          markWtBranchTargetReady(target);
          return;
        }
        if (acceptWtBranchSnapshot(target, snapshot)) return;
        const current = wtBranchSyncRef.current;
        if (
          current?.status === 'ready' &&
          current.deviceId === target.deviceId &&
          current.baseRepo === target.baseRepo
        )
          return;
        wtBranchSyncRef.current = null;
        setWtBranchSync(null);
        wtBranchPreferenceErrorRef.current = true;
        setWtBranchPreferenceError(true);
      })
      .catch((error) => {
        if (cancelled || seq !== wtBranchReadSeqRef.current) return;
        const current = wtBranchSyncRef.current;
        if (
          current?.status === 'ready' &&
          current.deviceId === target.deviceId &&
          current.baseRepo === target.baseRepo
        )
          return;
        if (isWorktreeBranchPreferenceChannelUnsupported(error)) {
          markWtBranchTargetReady(target);
          return;
        }
        wtBranchSyncRef.current = null;
        setWtBranchSync(null);
        wtBranchPreferenceErrorRef.current = true;
        setWtBranchPreferenceError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [
    wtBaseRepo,
    effectiveDeviceLinkDeviceId,
    remoteDraftRefreshEpoch,
    acceptWtBranchSnapshot,
    markWtBranchTargetReady,
  ]);

  useEffect(
    () =>
      window.electronAPI.onNewMakerWorktreeBranchChanged((snapshot) => {
        const target = wtBranchTargetRef.current;
        if (target.deviceId !== null || !target.baseRepo) return;
        acceptWtBranchSnapshot(target, snapshot);
      }),
    [acceptWtBranchSnapshot],
  );

  useEffect(
    () =>
      window.electronAPI.deviceLink.onRemotePush((push) => {
        const target = wtBranchTargetRef.current;
        if (!target.deviceId || !target.baseRepo) return;
        if (push.deviceId !== target.deviceId) return;
        if (push.channel !== 'maker:new-maker-worktree-branch:changed') return;
        acceptWtBranchSnapshot(target, push.payload);
      }),
    [acceptWtBranchSnapshot],
  );

  useLayoutEffect(() => {
    wtBranchRenderedValueRef.current = wtSourceBranch;
    const committed = wtBranchCommittedValueRef.current;
    if (committed === null || wtSourceBranch !== committed) return;
    wtBranchCommittedValueRef.current = null;
    wtBranchPreferenceSavingRef.current = false;
    setWtBranchPreferenceSaving(false);
  }, [wtSourceBranch]);

  const deviceLinkDraftMemory = useMemo<ModelMemoryAccessors | undefined>(() => {
    if (!mirrorScopeKey || !effectiveDeviceLinkDeviceId) return undefined;
    const deviceId = effectiveDeviceLinkDeviceId;
    return makeMirrorAccessors(mirrorScopeKey, (agent, providerId, model, patch) => {
      window.electronAPI.deviceLink
        .invoke(deviceId, 'maker:apply-new-maker-draft-pref', [
          {
            agent,
            providerId,
            modelId: model,
            active: false,
            ...(effectiveAgentDeviceId && taskComputerAcceptsAgentDevicePref
              ? { agentDeviceId: effectiveAgentDeviceId }
              : {}),
            ...(patch.markModelChoice !== undefined
              ? { markModelChoice: patch.markModelChoice }
              : {}),
            ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
            ...(patch.fast !== undefined ? { fast: patch.fast } : {}),
            ...(patch.thinking !== undefined ? { thinking: patch.thinking } : {}),
          },
        ])
        .catch(() => {
        });
    });
  }, [mirrorScopeKey, effectiveDeviceLinkDeviceId, effectiveAgentDeviceId, taskComputerAcceptsAgentDevicePref]);

  const pushActiveDraftPref = useCallback(
    (
      patch: { effort?: Effort; fast?: boolean | 'ultrafast' },
      target?: {
        explicitModelChoice: boolean;
        agent: MakerAgentKindWire;
        providerId: string | null;
        modelId: string;
        effort?: Effort;
      },
      options?: {
        taskComputerSelection?: boolean;
        agentDevice?: { deviceId: string; name: string } | null;
      },
    ) => {
      if (!isDeviceLinkDraft || !effectiveDeviceLinkDeviceId) return;
      const agentDevice = options?.taskComputerSelection ? null
        : options?.agentDevice !== undefined ? options.agentDevice
        : effectiveAgentDeviceId ? { deviceId: effectiveAgentDeviceId, name: draft.agentDeviceName ?? '' } : null;
      if (agentDevice && !taskComputerAcceptsAgentDevicePref) return;
      const model = target?.modelId ?? draftInitialModel ?? dlSel?.model ?? deviceLinkInitial?.model;
      if (!model) return;
      remoteDraftRevisionRef.current += 1;
      forgetRemoteDraftDefaults(effectiveDeviceLinkDeviceId);
      const holderEffort =
        dlSel?.model === model || deviceLinkInitial?.model === model
          ? (dlSel?.effort ?? deviceLinkInitial?.effort)
          : undefined;
      const activeEffort =
        patch.effort ??
        (patch.fast !== undefined
          ? target
            ? target.effort
            : holderEffort
          : undefined);
      if (target?.explicitModelChoice) {
        forgetRemoteDraftDefaults(effectiveDeviceLinkDeviceId);
      }
      window.electronAPI.deviceLink
        .invoke(effectiveDeviceLinkDeviceId, 'maker:apply-new-maker-draft-pref', [
          {
            agent: target?.agent ?? capabilityAgentKind,
            providerId: target
              ? (target.providerId ?? '')
              : (dlSel?.providerId ?? deviceLinkInitial?.providerId ?? ''),
            modelId: model,
            active: true,
            ...(target?.explicitModelChoice
              ? { markModelChoice: true, selectDraftAgent: true, modelGroup: null }
              : { markModelChoice: false }),
            ...(agentDevice
              ? { agentDeviceId: agentDevice.deviceId, ...(agentDevice.name ? { agentDeviceName: agentDevice.name } : {}) }
              : {}),
            ...(activeEffort !== undefined ? { effort: activeEffort } : {}),
            ...(patch.fast !== undefined ? { fast: patch.fast } : {}),
          },
        ])
        .catch(() => {});
    },
    [
      isDeviceLinkDraft,
      effectiveDeviceLinkDeviceId,
      effectiveAgentDeviceId,
      taskComputerAcceptsAgentDevicePref,
      draft.agentDeviceName,
      capabilityAgentKind,
      draftInitialModel,
      dlSel,
      deviceLinkInitial,
    ],
  );

  const remotePlanKey = `${effectiveDeviceLinkDeviceId ?? ''}:${capabilityAgentKind}`;
  const [remoteDraftPlan, setRemoteDraftPlan] = useState<{ key: string; enabled: boolean } | null>(null);
  const effectivePlanMode = isDeviceLinkDraft
    ? capabilities?.planMode?.supported === true && remoteDraftPlan?.key === remotePlanKey && remoteDraftPlan.enabled
    : chatPrefs.planMode === true;

  const chatInitialPermissionMode = isDeviceLinkDraft
    ? resolveBuiltinVendorPermissionMode(
        draft.vendor,
        (remoteDraftPermissionForDevice ??
          remoteFixedPermission ??
          (deviceLinkInitial?.permissionMode ??
            (remoteDraftState.value?.permissionMode as PermissionMode | undefined)) ??
          chatPrefs.permissionMode),
        capabilities?.permissionModes?.map((mode) => mode.id),
      )
    : resolveBuiltinVendorPermissionMode(
        draft.vendor,
        draftPermissionPreference,
        capabilities?.permissionModes?.map((mode) => mode.id),
      );
  remoteDraftPermissionRef.current = isDeviceLinkDraft
    ? (activePluginEngine ? activePluginEngine.permissionMode : chatInitialPermissionMode)
    : null;
  const localProviderIdForDraft = useMemo<string | null>(() => {
    return resolveDraftSessionProviderId({
      providers: draftLocalProviders,
      agent: capabilityAgentKind,
      model: calibratedDraftModel,
      explicitProviderId: localDraftExplicitProviderId,
      effectiveProviderId: effectiveSourceId,
    });
  }, [
    localDraftExplicitProviderId,
    effectiveSourceId,
    draftLocalProviders,
    calibratedDraftModel,
    capabilityAgentKind,
  ]);
  const draftInitialProviderId = useMemo<string | null>(() => {
    if (!usesDeviceCatalog) return null;
    const sources = chatEligibleSourcesForModel(
      filterHealthyDraftProviders(targetSelectableProviders, explicitDraftProviderId),
      draftInitialModel,
      capabilityAgentKind,
    );
    if (sources.length === 0) return null;
    const calibrated = remoteCatalogCalibration;
    const calibratedProviderId =
      calibrated && calibrated.model === draftInitialModel ? calibrated.providerId : null;
    const remembered = effectiveAgentDeviceId
      ? recallAgentDeviceSelection(effectiveAgentDeviceId, capabilityAgentKind)
      : null;
    const rememberedProviderId =
      remembered?.modelChosenByUser === true ? remembered.providerId ?? null : null;
    return pickDraftProviderForModel(
      sources,
      calibratedProviderId && sources.some((provider) => provider.id === calibratedProviderId)
        ? calibratedProviderId
        : rememberedProviderId,
    );
  }, [
    usesDeviceCatalog,
    targetSelectableProviders,
    explicitDraftProviderId,
    draftInitialModel,
    capabilityAgentKind,
    remoteCatalogCalibration,
    effectiveAgentDeviceId,
  ]);
  const chatInitialProviderId = useMemo<string | null>(() => {
    if (!usesDeviceCatalog) return localProviderIdForDraft;
    const seedProviderId = resolveDraftProviderForModel(
      explicitDraftProviderId,
      draftInitialModel,
      targetSelectableProviders,
      capabilityAgentKind,
    );
    return seedProviderId || effectiveSourceIdForModel(
      targetSelectableProviders,
      draftInitialProviderId,
      draftInitialModel,
      capabilityAgentKind,
    );
  }, [
    usesDeviceCatalog,
    localProviderIdForDraft,
    targetSelectableProviders,
    explicitDraftProviderId,
    draftInitialProviderId,
    draftInitialModel,
    capabilityAgentKind,
  ]);
  const implicitDraftSourceRoute = useMemo(
    () => {
      if (activeModelGroup || !sourceRoutesImplicit || unresolvedDraftPluginEngine) return null;
      if (activePluginEngine) {
        return implicitSourceRouteSelection(modelGroupsConfig, {
          agentKind: 'acp',
          providerId: activePluginEngine.engine.providerId,
          model: activePluginEngine.modelId,
          agentDeviceId: activePluginEngine.engine.deviceId ?? null,
        });
      }
      return implicitSourceRouteSelection(modelGroupsConfig, {
        providerId: chatInitialProviderId,
        model: draftInitialModel,
        agentDeviceId: effectiveAgentDeviceId,
      });
    },
    [
      activeModelGroup,
      sourceRoutesImplicit,
      unresolvedDraftPluginEngine,
      activePluginEngine,
      modelGroupsConfig,
      activePluginEngine,
      chatInitialProviderId,
      draftInitialModel,
      effectiveAgentDeviceId,
    ],
  );
  const effectiveDisplayModelGroup = activeModelGroup ?? implicitDraftSourceRoute;
  const activeSourceRouteName = effectiveDisplayModelGroup && !effectiveDisplayModelGroup.deviceId
    ? modelGroupsConfig.routes.find((route) => route.id === effectiveDisplayModelGroup.id)?.parent?.name ?? null
    : null;
  const [routeTaskEffort, setRouteTaskEffort] = useState<{ key: string; effort: string } | null>(null);
  const routeTaskEffortKey = effectiveDisplayModelGroup
    ? `${effectiveDisplayModelGroup.deviceId ?? ''}\n${effectiveDisplayModelGroup.id}`
    : null;
  const activeRouteTaskEffort = routeTaskEffort?.key === routeTaskEffortKey ? routeTaskEffort : null;
  if (routeTaskEffort && !activeRouteTaskEffort) setRouteTaskEffort(null);
  const routeTaskEffortValue = activeRouteTaskEffort?.effort ?? null;
  const routeTaskEffortRef = useRef(activeRouteTaskEffort);
  routeTaskEffortRef.current = activeRouteTaskEffort;
  const modelGroupsProps = useMemo(
    () => modelGroupsAllowed
      ? {
          config: modelGroupsConfig,
          active: effectiveDisplayModelGroup,
          onSelect: (selection: ModelGroupSelection) => {
            markDraftSelectionEdited(NEW_MAKER_DRAFT_KEY, {
              generation: dataOwnerGeneration,
              sshHostId: sshCodexDraftHostId ?? undefined,
              deviceId: catalogDeviceId ?? undefined,
            });
            setRouteTaskEffort(null);
            setAlternateModel(null);
            forgetRemoteAlternateDraftModel();
            if (isDeviceLinkDraft && effectiveDeviceLinkDeviceId) {
              dlRuntimeTouchedRef.current = true;
              setRemoteDraftPluginEngine({ deviceId: effectiveDeviceLinkDeviceId, selection: null, manual: true });
              setRemoteDraftModelGroup({ deviceId: effectiveDeviceLinkDeviceId, selection, manual: true });
              patchDraft({ sourcePinned: false });
              clearPendingLocalWorkdirModelRestore();
              const validRemoteGroup = sanitizeLocalCustomModelGroupSelection(selection);
              if (validRemoteGroup) {
                forgetRemoteDraftDefaults(effectiveDeviceLinkDeviceId);
                window.electronAPI?.deviceLink
                  ?.invoke?.(effectiveDeviceLinkDeviceId, 'maker:apply-new-maker-draft-pref', [
                    { active: true, modelGroup: validRemoteGroup },
                  ])
                  ?.catch(() => {});
              }
              return;
            }
            setRemoteDraftPluginEngine(null);
            patchDraft({ modelGroup: selection, sourcePinned: false, pluginModel: null, pluginEngine: null });
            if (!isDeviceLinkDraft && !selection.deviceId) {
              rememberLocalWorkdirModelChoice({ kind: 'model-group', modelGroup: selection });
            } else {
              clearPendingLocalWorkdirModelRestore();
            }
          },
          ...(effectiveRemoteHostId ? {} : {
            onAttach: (selection: ModelGroupSelection, taskEffort?: string) => {
              markDraftSelectionEdited(NEW_MAKER_DRAFT_KEY, {
                generation: dataOwnerGeneration,
                sshHostId: sshCodexDraftHostId ?? undefined,
                deviceId: catalogDeviceId ?? undefined,
              });
              if (isDeviceLinkDraft && effectiveDeviceLinkDeviceId) {
                dlRuntimeTouchedRef.current = true;
                setRemoteDraftModelGroup({ deviceId: effectiveDeviceLinkDeviceId, selection, manual: true });
                patchDraft({ sourcePinned: false });
                clearPendingLocalWorkdirModelRestore();
                if (taskEffort) setRouteTaskEffort({ key: `${selection.deviceId ?? ''}\n${selection.id}`, effort: taskEffort });
                const validRemoteGroup = sanitizeLocalDraftModelGroupSelection(selection);
                if (validRemoteGroup && !isSharedTaskPeer(effectiveDeviceLinkDeviceId)) {
                  window.electronAPI?.deviceLink
                    ?.invoke?.(effectiveDeviceLinkDeviceId, 'maker:apply-new-maker-draft-pref', [
                      { active: true, modelGroup: validRemoteGroup },
                    ])
                    ?.catch(() => {});
                }
                return;
              }
              const currentDraft = rebaseDraftFromStorage();
              if (!isDeviceLinkDraft) {
                const currentPluginEngine = currentDraft.pluginEngine;
                if (currentPluginEngine) {
                  const resolved = resolveActivePluginEngine(pluginEngineChoices, currentPluginEngine, undefined, localProviders);
                  if (resolved) {
                    if (
                      !attachedSourceRouteForPluginEngine(modelGroupsConfig, selection, {
                        providerId: resolved.engine.providerId,
                        modelId: resolved.modelId,
                        deviceId: resolved.engine.deviceId,
                      })
                    ) {
                      return;
                    }
                  } else if (currentPluginEngine.deviceId) {
                    return;
                  }
                }
              }
              if (
                !isDeviceLinkDraft
                && !currentDraft.remoteHostId
                && !currentDraft.agentDeviceId
                && !currentDraft.pluginEngine
                && attachAlternateModelGroup(selection)
              ) {
                return;
              }
              patchDraft({ modelGroup: selection, sourcePinned: false });
              if (!isDeviceLinkDraft && !currentDraft.remoteHostId && !selection.deviceId) {
                const attachedPluginEngine =
                  currentDraft.pluginEngine && !currentDraft.pluginEngine.deviceId
                    ? {
                        providerId: currentDraft.pluginEngine.providerId,
                        modelId: currentDraft.pluginEngine.modelId,
                        ...pluginEngineConfigFields(currentDraft.pluginEngine),
                      }
                    : undefined;
                const currentVendorPrefs = currentDraft.lastByVendor[currentDraft.vendor];
                const attachedBuiltin =
                  !currentDraft.pluginEngine && !currentDraft.agentDeviceId && currentVendorPrefs
                    ? buildBuiltinWorkdirModelChoice({
                        vendor: currentDraft.vendor,
                        model: currentVendorPrefs.model,
                        providerId: currentVendorPrefs.providerId ?? null,
                        effort: currentVendorPrefs.effort,
                        fastMode: currentDraft.fastModeByModel[currentVendorPrefs.model],
                      })
                    : null;
                rememberLocalWorkdirModelChoice({
                  kind: 'model-group',
                  modelGroup: selection,
                  ...(attachedPluginEngine ? { pluginEngine: attachedPluginEngine } : {}),
                  ...(!attachedPluginEngine && attachedBuiltin?.kind === 'builtin'
                    ? {
                        builtin: {
                          vendor: attachedBuiltin.vendor,
                          model: attachedBuiltin.model,
                          providerId: attachedBuiltin.providerId,
                          ...(attachedBuiltin.effort !== undefined ? { effort: attachedBuiltin.effort } : {}),
                          ...(attachedBuiltin.fastMode !== undefined ? { fastMode: attachedBuiltin.fastMode } : {}),
                        },
                      }
                    : {}),
                });
              }
              if (taskEffort) setRouteTaskEffort({ key: `${selection.deviceId ?? ''}\n${selection.id}`, effort: taskEffort });
            },
          }),
          memberPinned: sourcePinnedForRouting || unresolvedDraftPluginEngine,
          ...(isDeviceLinkDraft ? {} : {
            onManage: (routeId?: string) => navigate(
              routeId ? `/settings?tab=model-groups&route=${encodeURIComponent(routeId)}` : '/settings?tab=model-groups',
            ),
          }),
          ...(modelGroupDevices.length > 0 ? { devices: modelGroupDevices } : {}),
          ...(routeTaskEffortKey ? {
            taskEffort: {
              value: routeTaskEffortValue,
              onChange: (effort: string | null) => {
                markDraftSelectionEdited(NEW_MAKER_DRAFT_KEY, {
                  generation: dataOwnerGeneration,
                  sshHostId: sshCodexDraftHostId ?? undefined,
                  deviceId: catalogDeviceId ?? undefined,
                });
                setRouteTaskEffort(effort ? { key: routeTaskEffortKey, effort } : null);
              },
            },
          } : {}),
        }
      : undefined,
    [modelGroupsAllowed, modelGroupsConfig, effectiveDisplayModelGroup, navigate, isDeviceLinkDraft, effectiveDeviceLinkDeviceId, effectiveRemoteHostId, pluginEngineChoices, localProviders, modelGroupDevices, setAlternateModel, forgetRemoteAlternateDraftModel, routeTaskEffortKey, routeTaskEffortValue, attachAlternateModelGroup, sourcePinnedForRouting, unresolvedDraftPluginEngine, rememberLocalWorkdirModelChoice, clearPendingLocalWorkdirModelRestore, dataOwnerGeneration, sshCodexDraftHostId, catalogDeviceId, NEW_MAKER_DRAFT_KEY],
  );

  const readModelGroupDevices = deviceLinkModelGroupsId
    ? deviceModelGroups.read
    : modelGroupDeviceIds.length > 0 ? readDevicesModelGroups : undefined;

  const draftInitialEffort = useMemo(() => {
    if (usesDeviceCatalog) {
      const finalProvider = chatInitialProviderId
        ? targetSelectableProviders.find((provider) => provider.id === chatInitialProviderId)
        : undefined;
      const targetModel =
        (finalProvider
          ? getModel(finalProvider, draftInitialModel, capabilityAgentKind)
          : undefined) ??
        targetSelectableProviders
          .map((provider) => getModel(provider, draftInitialModel, capabilityAgentKind))
          .find((model) => model);
      if (targetModel) {
        const recalled = effectiveAgentDeviceId
          ? recallAgentDeviceSelection(effectiveAgentDeviceId, capabilityAgentKind)
          : deviceDraftDefaults;
        const rememberedEffort =
          recalled?.model === draftInitialModel ? recalled.effort : undefined;
        const memory = recalled?.providerModelMemory;
        const globalEffort = memory?.[`${capabilityAgentKind}:*`]?.effortByModel?.[draftInitialModel];
        const perModelEffort = chatInitialProviderId
          ? globalEffort ?? memory?.[`${capabilityAgentKind}:${chatInitialProviderId}`]
              ?.effortByModel?.[draftInitialModel]
          : globalEffort;
        const seedEffort = draftSeedSelection ? draftSeedSelection.effort : undefined;
        const unknownEffortTable =
          targetModel.effortsUnknown === true ||
          (targetModel.efforts.length === 0 && targetModel.effortsUnknown !== false);
        const requested =
          unknownEffortTable && seedEffort !== undefined
            ? seedEffort
            : seedEffort ?? rememberedEffort ?? perModelEffort ?? localDraftEffort;
        const effort =
          targetModel.effortsUnknown === true ||
            (targetModel.efforts.length === 0 && targetModel.effortsUnknown !== false)
            ? requested
            : reconcileInvocationEffort({
                requested,
                model: targetModel,
                noEffortFallback: null,
              });
        return effort;
      }
      if (draftSeedSelection) return draftSeedSelection.effort;
    }
    return localDraftEffort;
  }, [
    draftSeedSelection,
    usesDeviceCatalog,
    draftInitialModel,
    localDraftEffort,
    targetSelectableProviders,
    capabilityAgentKind,
    effectiveAgentDeviceId,
    deviceDraftDefaults,
    chatInitialProviderId,
  ]);

  const draftInitialFastMode = useMemo<boolean | 'ultrafast'>(() => {
    if (!usesDeviceCatalog) return false;
    if (deviceLinkInitial?.model === draftInitialModel) {
      return deviceLinkInitial.fastMode ?? false;
    }
    const recalled = effectiveAgentDeviceId
      ? recallAgentDeviceSelection(effectiveAgentDeviceId, capabilityAgentKind)
      : deviceDraftDefaults;
    const memory = recalled?.providerModelMemory;
    const globalFast = memory?.[`${capabilityAgentKind}:*`]?.fastByModel?.[draftInitialModel];
    const providerFast = chatInitialProviderId
      ? memory?.[`${capabilityAgentKind}:${chatInitialProviderId}`]?.fastByModel?.[draftInitialModel]
      : undefined;
    const presetFast = globalFast ?? providerFast;
    if (presetFast !== undefined) return presetFast;
    if (recalled?.model === draftInitialModel) return recalled.fastMode ?? false;
    return recalled?.fastModeByModel?.[draftInitialModel] ?? false;
  }, [
    usesDeviceCatalog,
    deviceLinkInitial,
    draftInitialModel,
    effectiveAgentDeviceId,
    capabilityAgentKind,
    deviceDraftDefaults,
    chatInitialProviderId,
  ]);

  useEffect(() => {
    if (!usesDeviceCatalog || !dlSel) return;
    if (dlSel.model === draftInitialModel && dlSel.providerId === chatInitialProviderId) return;
    setDlSel({
      ...dlSel,
      model: draftInitialModel,
      providerId: chatInitialProviderId,
      effort: draftInitialEffort,
      fastMode: draftInitialFastMode,
    });
  }, [
    usesDeviceCatalog,
    dlSel,
    draftInitialModel,
    chatInitialProviderId,
    draftInitialEffort,
    draftInitialFastMode,
    setDlSel,
  ]);

  const supportsFastMode = useMemo(() => {
    const providerId = usesDeviceCatalog
      ? resolveDraftFastProviderId(
          dlSel?.providerId,
          draftInitialModel,
          targetSelectableProviders,
          capabilityAgentKind,
          draftInitialProviderId,
        )
      : effectiveSourceId;
    const modelId = usesDeviceCatalog ? draftInitialModel : calibratedDraftModel;
    return resolveFastSupported({
      deviceId: catalogDeviceId,
      deviceProviders,
      localProviders: draftLocalProviders,
      capabilities,
      providerId,
      modelId,
      agentKind: capabilityAgentKind,
      fastMode: draftInitialFastMode,
    });
  }, [
    usesDeviceCatalog,
    dlSel,
    targetSelectableProviders,
    draftInitialModel,
    draftInitialProviderId,
    draftInitialFastMode,
    effectiveSourceId,
    calibratedDraftModel,
    catalogDeviceId,
    deviceProviders,
    draftLocalProviders,
    capabilities,
    capabilityAgentKind,
  ]);
  const effectiveFastMode = usesDeviceCatalog
    ? supportsFastMode
      ? draftInitialFastMode
      : false
    : supportsFastMode
      ? sshCodexDraftHostId
        ? (sshDraftSelection?.fastMode ?? false)
        : localAlternate?.fast ?? activeRestoredWorkdir?.builtin?.fastMode ?? resolveDraftFast(calibratedDraftModel)
      : false;

  const pluginEngineModelIssue = savedPluginEngineIssue({
    selection: draft.pluginEngine,
    active: Boolean(activePluginEngine),
    pending: localPluginEnginePending,
  });
  const localModelIssue = !usesDeviceCatalog && !effectiveRemoteHostId &&
    !activePluginEngine && !activePluginModel && !effectiveDisplayModelGroup &&
    (pluginEngineModelIssue || savedDraft.defaultTupleSelectionCustomized || localAlternate || activeRestoredWorkdir?.builtin)
    ? pluginEngineModelIssue ?? savedDraftModelIssue({
        selectionPending: !localAlternate && !activeRestoredWorkdir?.builtin && savedDraft.lastByVendor[savedDraft.vendor].modelSelectionPending,
        agent: capabilityAgentKind,
        engineAvailable: availableVendors.has(persistedAgentKind),
        enginesLoaded: availableAgentsLoaded,
        enginesLoading: availableAgentsLoading,
        model: draftInitialModel,
        providerId: chatInitialProviderId,
        providers: draftLocalProviders,
        providersLoading: draftLocalProvidersLoading,
        providersLoadFailed: localProvidersLoadFailed,
      })
    : null;
  const hostTargetIssueText = hostDraftTargetIssue(hostTargets, {
    deviceLinkDeviceId: effectiveDeviceLinkDeviceId,
    remoteHostId: effectiveRemoteHostId,
    agentDeviceId: effectiveAgentDeviceId,
    providerGroupSelected: !activePluginEngine && !effectiveDisplayModelGroup
      && !!chatInitialProviderId && !!localProviderGroups[chatInitialProviderId],
  });
  const localModelIssueText = hostTargetIssueText
    ?? (localModelIssue ? t(`ccAgent.draft.savedModel.${localModelIssue}`) : null);

  const canCheckSavedLocalDefault =
    inheritedRemoteAlternateActive &&
    !savedDraft.pluginEngine &&
    !savedDraft.pluginModel &&
    !savedDraft.modelGroup;
  const savedLocalDefaultIssue = canCheckSavedLocalDefault
    ? savedDraftModelIssue({
        selectionPending: savedDraftPrefs.modelSelectionPending,
        agent: dbToMakerAgentKind(normalizeDbAgentKind(savedDraft.vendor)),
        engineAvailable: localRecoveryVendors.has(normalizeDbAgentKind(savedDraft.vendor)),
        enginesLoaded: localRecoveryAgentsLoaded,
        enginesLoading: localRecoveryAgentsLoading,
        model: savedDraftPrefs.model,
        providerId: savedDraftPrefs.providerId ?? null,
        providers: localProviders,
        providersLoading: localProvidersLoading,
        providersLoadFailed: localProvidersLoadFailed,
      })
    : null;
  const shouldReleaseRemoteAlternate = shouldReleaseRemoteAlternateForRecoveredDefault({
    hasRemoteAlternate: Boolean(localAlternate?.agentDevice),
    inheritedRemoteAlternate,
    isLocalTaskTarget: !isDeviceLinkDraft && !effectiveRemoteHostId,
    canCheckSavedLocalDefault,
    savedDefaultIssue: savedLocalDefaultIssue,
    localEnginesLoaded: localRecoveryAgentsLoaded,
    localProvidersLoading,
    localProvidersLoadFailed,
  });
  useEffect(() => {
    if (!shouldReleaseRemoteAlternate || !localAlternate) return;
    log.info(
      '[new-maker] saved local default recovered; releasing temporary remote alternate',
      buildRecoveredRemoteAlternateLogFields({
        savedVendor: savedDraft.vendor,
        savedModel: savedDraftPrefs.model,
        savedProviderId: savedDraftPrefs.providerId ?? null,
        releasedAlternate: localAlternate,
        inheritedRemoteAlternate,
      }),
    );
    setAlternateModel(null, { forgetRemote: true });
    forgetRemoteAlternateDraftModel();
    setDlSel(null);
    dlSeedKeyRef.current = null;
    dlSeedCapabilitiesRef.current = null;
    dlRuntimeTouchedRef.current = false;
    dlExplicitChoiceRef.current = false;
  }, [
    shouldReleaseRemoteAlternate,
    localAlternate,
    savedDraft.vendor,
    savedDraftPrefs.model,
    savedDraftPrefs.providerId,
    inheritedRemoteAlternate,
    setAlternateModel,
    forgetRemoteAlternateDraftModel,
    setDlSel,
  ]);
  const lastLoggedRouteSubstitutionRef = useRef<string | null>(null);
  useEffect(() => {
    if (shouldReleaseRemoteAlternate) return;
    if (draftLocalProvidersLoading || (usesDeviceCatalog && deviceProvidersLoading) || !availableAgentsLoaded) return;
    if (!draftInitialModel || isDeviceLinkDraft) return;
    const provenance = resolveDraftModelRouteProvenanceForSavedDraft({
      savedDraft,
      savedDraftPrefs,
      localAlternate,
      effectiveVendor: draft.vendor,
      effectiveModel: draftInitialModel,
      effectiveProviderId: chatInitialProviderId,
      effectiveAgentDeviceId: effectiveAgentDeviceId ?? null,
      inheritedRemoteAlternate,
      hasActiveModelGroup: Boolean(effectiveDisplayModelGroup),
      hasActivePluginModel: Boolean(activePluginModel),
      hasActivePluginEngine: Boolean(activePluginEngine),
      hasActiveRestoredWorkdir: Boolean(activeRestoredWorkdir),
      usedDeviceCatalogCalibration: Boolean(usesDeviceCatalog && remoteCatalogCalibration),
    });
    if (!provenance.defaultRouteSubstituted) {
      lastLoggedRouteSubstitutionRef.current = null;
      return;
    }
    const signature = JSON.stringify(provenance);
    if (lastLoggedRouteSubstitutionRef.current === signature) return;
    lastLoggedRouteSubstitutionRef.current = signature;
    log.info('[new-maker] draft model route substituted', provenance);
  }, [
    shouldReleaseRemoteAlternate,
    draftLocalProvidersLoading,
    usesDeviceCatalog,
    deviceProvidersLoading,
    availableAgentsLoaded,
    draftInitialModel,
    isDeviceLinkDraft,
    savedDraft.vendor,
    savedDraft.agentDeviceId,
    savedDraft.remoteModelChoice,
    savedDraftPrefs.model,
    savedDraftPrefs.providerId,
    draft.vendor,
    chatInitialProviderId,
    effectiveAgentDeviceId,
    localAlternate,
    inheritedRemoteAlternate,
    effectiveDisplayModelGroup,
    activePluginModel,
    activePluginEngine,
    activeRestoredWorkdir,
    remoteCatalogCalibration,
  ]);

  const effectiveWtEnabledForDraft =
    !wtExistingWorktree && (wtOneOff !== null || (wtEnabled && !wtUseMainOnce));

  const provisionalDraftArgs = useMemo<ProvisionalDraftCreateArgs | null>(() => {
    if (sharedDraft || isDeviceLinkDraft || usesDeviceCatalog || localModelIssue) return null;
    if ((effectiveWtEnabledForDraft && wtConfirmedIneligible !== true) || wtExistingWorktree) return null;
    if (activePluginEngine || unresolvedDraftPluginEngine) return null;
    const workingDir = newTaskTargetWorkingDir(effectiveWorkingDir ?? '', effectiveRemoteHostId) || undefined;
    return {
      id: localDraftSessionIdRef.current,
      agentKind: persistedAgentKind,
      model: draftInitialModel,
      effort: draftInitialEffort ?? '',
      permissionMode: chatInitialPermissionMode,
      fastMode: effectiveFastMode,
      planModeEnabled: effectivePlanMode,
      workingDir,
      workspaceKind: workingDir === undefined ? 'dialogue' : 'project',
      remoteHostId: workingDir === undefined ? undefined : (effectiveRemoteHostId ?? undefined),
      ...(effectiveAgentDeviceId ? { agentDeviceId: effectiveAgentDeviceId } : {}),
      extraDirs: effectiveExtraDirs,
      writableDirs: effectiveWritableDirs,
      providerId: chatInitialProviderId ?? null,
    };
  }, [
    sharedDraft,
    isDeviceLinkDraft,
    usesDeviceCatalog,
    localModelIssue,
    effectiveWtEnabledForDraft,
    wtExistingWorktree,
    wtConfirmedIneligible,
    activePluginEngine,
    unresolvedDraftPluginEngine,
    effectiveWorkingDir,
    persistedAgentKind,
    draftInitialModel,
    draftInitialEffort,
    chatInitialPermissionMode,
    effectiveFastMode,
    effectivePlanMode,
    effectiveRemoteHostId,
    effectiveAgentDeviceId,
    effectiveExtraDirs,
    effectiveWritableDirs,
    chatInitialProviderId,
  ]);
  const provisionalDraftArgsRef = useRef(provisionalDraftArgs);
  provisionalDraftArgsRef.current = provisionalDraftArgs;
  const provisionalDraftRoutingRef = useRef({ draft: savedDraft, awaitingRoute: !!effectiveDisplayModelGroup });
  provisionalDraftRoutingRef.current = { draft: savedDraft, awaitingRoute: !!effectiveDisplayModelGroup };
  const provisionalTitleLabelsRef = useRef({ image: '', file: '' });
  provisionalTitleLabelsRef.current = {
    image: t('ccAgent.autoTitle.image'),
    file: t('ccAgent.autoTitle.file'),
  };
  const refreshProvisionalTitle = useCallback(() => {
    const text = composerDocPlainText(getComposerDraft(NEW_MAKER_DRAFT_KEY)?.text);
    previewProvisionalDraftTitle(
      text
        ? optimisticFirstMessageTitle(text, [], [], undefined, provisionalTitleLabelsRef.current)
        : null,
    );
  }, []);
  const {
    armEmptyCheck: armProvisionalEmptyCheck,
    onVoiceBusyChange: onProvisionalVoiceBusyChange,
    onVoiceDetached: onProvisionalVoiceDetached,
  } = useProvisionalDraftEmptyCleanup(NEW_MAKER_DRAFT_KEY, refreshProvisionalTitle);
  const provisionalSeededKeyRef = useRef<string | null>(null);
  const openProvisionalDraftTask = useCallback((leadingSlash?: boolean) => {
    if (window.electronAPI?.hostClientMode && leadingSlash) return;
    const args = provisionalDraftArgsRef.current;
    if (!args || !canOpenProvisionalDraftTask(args)) return;
    void ensureProvisionalDraftTask(args).then((session) => {
      if (!session || provisionalDraftTaskId() !== session.id) return;
      const seededKey = `${session.id}:${provisionalDraftTaskGeneration()}`;
      const firstTime = provisionalSeededKeyRef.current !== seededKey;
      provisionalSeededKeyRef.current = seededKey;
      if (firstTime) {
        makerChatStore.setSessionRuntime(session.id, {
          agentKind: dbToMakerAgentKind(args.agentKind),
          fastMode: args.fastMode ?? false,
          planModeEnabled: args.planModeEnabled ?? false,
          remoteHostId: null,
          sessionProviderId: args.providerId ?? null,
        });
      }
      const routing = provisionalDraftRoutingRef.current;
      if (session.workingDir && args === provisionalDraftArgsRef.current
        && !routing.awaitingRoute && getDraft() === routing.draft) {
        makerChatStore.prewarmSession(
          session.id,
          args.model,
          args.effort,
          args.permissionMode,
          session.workingDir,
        );
      }
      if (!firstTime) return;
      refreshProvisionalTitle();
      if (!getComposerDraftPresence(NEW_MAKER_DRAFT_KEY)) armProvisionalEmptyCheck(60_000);
    });
  }, [armProvisionalEmptyCheck, refreshProvisionalTitle]);
  const provisionalDraftKey = provisionalDraftArgs ? provisionalDraftArgsKey(provisionalDraftArgs) : null;
  useEffect(() => {
    if (!provisionalDraftTaskId()) return;
    const timer = setTimeout(() => {
      if (!provisionalDraftTaskId() || sendInFlightRef.current) return;
      const args = provisionalDraftArgsRef.current;
      if (!args || !canOpenProvisionalDraftTask(args)) void discardProvisionalDraftTask();
      else openProvisionalDraftTask();
    }, 300);
    return () => clearTimeout(timer);
  }, [provisionalDraftKey, openProvisionalDraftTask]);
  const selectedFavoriteUid = localAlternate
    ? localAlternate.favoriteUid
    : activeRestoredWorkdir?.builtin
      ? (activeRestoredWorkdir.builtin.favoriteUid ?? null)
      : draftFavoriteAnchor?.uid ?? null;

  const shownModelSignature = useMemo(
    () =>
      formatWorkdirModelCueSignature({
        pluginEngine: activePluginEngine
          ? {
              providerId: activePluginEngine.engine.providerId,
              deviceId: activePluginEngine.engine.deviceId,
              modelId: activePluginEngine.modelId,
              effort: activePluginEngine.effort,
              fastMode: activePluginEngine.fastMode,
            }
          : null,
        pluginModel: activePluginModel
          ? { pluginId: activePluginModel.pluginId, id: activePluginModel.id }
          : null,
        modelGroup: effectiveDisplayModelGroup,
        vendor: draft.vendor,
        providerId: chatInitialProviderId,
        model: draftInitialModel,
        effort: draftInitialEffort,
        fastMode: effectiveFastMode,
      }),
    [
      activePluginEngine,
      activePluginModel,
      effectiveDisplayModelGroup,
      draft.vendor,
      chatInitialProviderId,
      draftInitialModel,
      draftInitialEffort,
      effectiveFastMode,
    ],
  );

  const workdirModelSelectabilityContext = useMemo<WorkdirModelSelectabilityContext>(
    () => ({
      providers: localProviders,
      providersLoaded: !localProvidersLoading,
      availableVendors,
      availableAgentsLoaded,
      modelGroupsAllowed,
      modelGroupsLoaded: isDeviceLinkDraft ? !!deviceModelGroups.config : localModelGroups.loaded,
      modelGroupsConfig,
      pluginModelsAllowed,
      pluginModelsLoaded,
      pluginModels,
      pluginEnginesAllowed,
      pluginEnginesLoaded: pluginEnginesSettled,
      pluginEngines: pluginEngineList,
    }),
    [
      localProviders,
      localProvidersLoading,
      availableVendors,
      availableAgentsLoaded,
      modelGroupsAllowed,
      isDeviceLinkDraft,
      deviceModelGroups.config,
      localModelGroups.loaded,
      modelGroupsConfig,
      pluginModelsAllowed,
      pluginModelsLoaded,
      pluginModels,
      pluginEnginesAllowed,
      pluginEnginesSettled,
      pluginEngineList,
    ],
  );

  const buildRestoredWorkdirChoicePlan = useCallback(
    (
      workdirKey: string,
      remoteHostId: string | null,
      restoredWorkdirChoice: WorkdirModelChoice,
    ): RestoredWorkdirDraftState => {
      if (restoredWorkdirChoice.kind === 'builtin') {
        const { kind: _kind, ...builtin } = restoredWorkdirChoice;
        return {
          ownerGeneration: dataOwnerGeneration,
          workdirKey,
          remoteHostId,
          kind: 'builtin',
          builtin,
        };
      }
      if (restoredWorkdirChoice.kind === 'model-group') {
        const canRestorePluginEngine = Boolean(
          restoredWorkdirChoice.pluginEngine &&
            isWorkdirPluginEngineChoiceSelectable(
              restoredWorkdirChoice.pluginEngine,
              workdirModelSelectabilityContext,
            ) &&
            attachedSourceRouteForPluginEngine(
              workdirModelSelectabilityContext.modelGroupsConfig,
              restoredWorkdirChoice.modelGroup,
              {
                providerId: restoredWorkdirChoice.pluginEngine.providerId,
                modelId: restoredWorkdirChoice.pluginEngine.modelId,
                deviceId: null,
              },
            ),
        );
        const carriedPermission = canRestorePluginEngine
          ? getDraftPermissionPreference(rebaseDraftFromStorage())
          : undefined;
        const canRestoreBuiltin = Boolean(
          !canRestorePluginEngine &&
            restoredWorkdirChoice.builtin &&
            isWorkdirBuiltinChoiceSelectable(
              restoredWorkdirChoice.builtin,
              workdirModelSelectabilityContext,
            ),
        );
        return {
          ownerGeneration: dataOwnerGeneration,
          workdirKey,
          remoteHostId,
          kind: 'model-group',
          modelGroup: restoredWorkdirChoice.modelGroup,
          pluginModel: null,
          pluginEngine:
            canRestorePluginEngine && restoredWorkdirChoice.pluginEngine
              ? {
                  providerId: restoredWorkdirChoice.pluginEngine.providerId,
                  modelId: restoredWorkdirChoice.pluginEngine.modelId,
                  ...(isPluginEnginePermissionModeId(carriedPermission)
                    ? { permissionMode: carriedPermission }
                    : {}),
                  ...pluginEngineConfigFields(restoredWorkdirChoice.pluginEngine),
                }
              : null,
          ...(canRestoreBuiltin && restoredWorkdirChoice.builtin
            ? { builtin: restoredWorkdirChoice.builtin }
            : {}),
        };
      }
      if (restoredWorkdirChoice.kind === 'plugin-model') {
        return {
          ownerGeneration: dataOwnerGeneration,
          workdirKey,
          remoteHostId,
          kind: 'plugin-model',
          pluginModel: restoredWorkdirChoice.pluginModel,
          modelGroup: null,
          pluginEngine: null,
        };
      }
      const carriedPermission = getDraftPermissionPreference(rebaseDraftFromStorage());
      return {
        ownerGeneration: dataOwnerGeneration,
        workdirKey,
        remoteHostId,
        kind: 'plugin-engine',
        pluginEngine: {
          providerId: restoredWorkdirChoice.pluginEngine.providerId,
          modelId: restoredWorkdirChoice.pluginEngine.modelId,
          ...(isPluginEnginePermissionModeId(carriedPermission)
            ? { permissionMode: carriedPermission }
            : {}),
          ...pluginEngineConfigFields(restoredWorkdirChoice.pluginEngine),
        },
        pluginModel: null,
        modelGroup: null,
      };
    },
    [dataOwnerGeneration, workdirModelSelectabilityContext],
  );

  const prepareWorkdirModelRestore = useCallback(
    (
      req: { deviceId: string | null; remoteHostId?: string | null; workingDir: string | null },
      flags: { deviceChanged: boolean; workingDirChanged: boolean },
    ): { draftFields: Partial<NewMakerDraft>; afterPatch?: () => void } => {
      if (!flags.deviceChanged && !flags.workingDirChanged) {
        if (!req.remoteHostId || !pendingWorkdirRestoreRef.current) {
          clearPendingLocalWorkdirModelRestore({ keepRestoredOverlay: true });
        }
        return { draftFields: {} };
      }
      clearPendingLocalWorkdirModelRestore({ keepRestoredOverlay: true });
      const remoteHostId = req.remoteHostId ?? null;
      const shouldRestoreWorkdirModel =
        !req.deviceId &&
        req.workingDir != null &&
        (remoteHostId != null || (!effectiveAgentDeviceId && !hasPinnedRemotePluginEngine));
      const savedWorkdirChoice = shouldRestoreWorkdirModel
        ? getWorkdirModelChoice(req.workingDir, { remoteHostId })
        : null;
      const workdirKey = req.workingDir ? normalizeWorkdirMemoryKey(req.workingDir) : null;
      if (!savedWorkdirChoice || !workdirKey) {
        return {
          draftFields: {},
          afterPatch: () => setRestoredWorkdirModel(null),
        };
      }
      const status = isDeviceLinkDraft || effectiveAgentDeviceId
        ? 'loading'
        : evaluateWorkdirModelChoiceSelectability(savedWorkdirChoice, workdirModelSelectabilityContext);
      if (status === 'loading') {
        pendingWorkdirRestoreRef.current = {
          workdirKey,
          remoteHostId,
          ownerGeneration: getDataOwnerGeneration(),
          choice: savedWorkdirChoice,
        };
        setPendingWorkdirModelRestore(true);
        return {
          draftFields: {},
          afterPatch: () => setRestoredWorkdirModel(null),
        };
      }
      if (status !== 'selectable') {
        return {
          draftFields: {},
          afterPatch: () => setRestoredWorkdirModel(null),
        };
      }
      dirPickBeforeSignatureRef.current = shownModelSignature;
      setAlternateModel(null);
      const restored = buildRestoredWorkdirChoicePlan(workdirKey, remoteHostId, savedWorkdirChoice);
      return {
        draftFields: {},
        afterPatch: () => setRestoredWorkdirModel(restored),
      };
    },
    [
      clearPendingLocalWorkdirModelRestore,
      effectiveAgentDeviceId,
      hasPinnedRemotePluginEngine,
      isDeviceLinkDraft,
      workdirModelSelectabilityContext,
      shownModelSignature,
      setAlternateModel,
      buildRestoredWorkdirChoicePlan,
      setRestoredWorkdirModel,
    ],
  );

  useEffect(() => {
    const pending = pendingWorkdirRestoreRef.current;
    if (!pending) return;
    if (
      effectiveAgentDeviceId ||
      currentWorkdirKey !== pending.workdirKey ||
      (effectiveRemoteHostId ?? null) !== pending.remoteHostId ||
      !isDataOwnerGenerationCurrent(pending.ownerGeneration)
    ) {
      pendingWorkdirRestoreRef.current = null;
      setPendingWorkdirModelRestore(false);
      return;
    }
    const status = evaluateWorkdirModelChoiceSelectability(
      pending.choice,
      workdirModelSelectabilityContext,
    );
    if (status === 'loading') return;
    pendingWorkdirRestoreRef.current = null;
    setPendingWorkdirModelRestore(false);
    if (status !== 'selectable') return;
    dirPickBeforeSignatureRef.current = shownModelSignature;
    setAlternateModel(null);
    setRestoredWorkdirModel(
      buildRestoredWorkdirChoicePlan(pending.workdirKey, pending.remoteHostId, pending.choice),
    );
  }, [
    currentWorkdirKey,
    effectiveRemoteHostId,
    effectiveAgentDeviceId,
    dataOwnerGeneration,
    workdirModelSelectabilityContext,
    shownModelSignature,
    setAlternateModel,
    buildRestoredWorkdirChoicePlan,
    setRestoredWorkdirModel,
  ]);

  useEffect(() => {
    const before = dirPickBeforeSignatureRef.current;
    if (before === null) return;
    dirPickBeforeSignatureRef.current = null;
    if (shownModelSignature !== before) {
      setModelChangeCue((value) => value + 1);
    }
  }, [shownModelSignature, effectiveWorkingDir]);

  const draftFavoriteAnchorRef = useRef<DraftFavoriteAnchor | null>(null);
  draftFavoriteAnchorRef.current = localAlternate
    ? localAlternate.favoriteUid && localAlternate.prefs.providerId
      ? { uid: localAlternate.favoriteUid, wireModelId: localAlternate.prefs.model, providerId: localAlternate.prefs.providerId }
      : null
    : activeRestoredWorkdir?.builtin
      ? activeRestoredWorkdir.builtin.favoriteUid && activeRestoredWorkdir.builtin.providerId
        ? {
            uid: activeRestoredWorkdir.builtin.favoriteUid,
            wireModelId: activeRestoredWorkdir.builtin.model,
            providerId: activeRestoredWorkdir.builtin.providerId,
          }
        : null
      : draftFavoriteAnchor;
  const carryDraftFavoriteAnchorToSession = useCallback(
    (
      newSessionId: string,
      engine: 'cc' | 'codex' | 'pi',
      model: string,
      providerId: string | null,
    ): void => {
      const anchor = draftFavoriteAnchorRef.current;
      if (!anchor || !providerId) return;
      if (anchor.wireModelId !== model || anchor.providerId !== providerId) return;
      setSessionFavoriteAnchor(newSessionId, {
        uid: anchor.uid,
        wireModelId: anchor.wireModelId,
        engine,
        providerId,
      });
    },
    [],
  );

  const applyDraftTarget = useCallback(
    (req: DraftTargetRequest, explicit = true) => {
      const deviceChanged = !isSameNewMakerDevice(req.deviceId, {
        deviceLinkDeviceId: effectiveDeviceLinkDeviceId,
        remoteHostId: effectiveRemoteHostId,
      }, req.remoteHostId);
      const workingDirChanged = req.workingDir !== draft.workingDir;

      selectDraftProject(projectIdentityKeyForSession({
        workingDir: req.workingDir,
        deviceLinkDeviceId: req.deviceId ?? undefined,
        remoteHostId: req.remoteHostId ?? null,
      }), explicit);
      if (deviceChanged || workingDirChanged) stripProjectRelativeMentions(deviceChanged);

      if (deviceChanged) {
        setRemoteDraftPluginEngine(null);
        setRemoteDraftModelGroup(null);
        setRemoteDraftPermission(null);
      }
      if (req.deviceId && req.remoteSnapshot) {
        evictDeviceCapabilities(req.deviceId, { directOnly: true });
        evictDeviceProviders(req.deviceId, { directOnly: true });
      }
      if (req.deviceId && (deviceChanged || req.remoteSnapshot)) {
        evictDeviceGitSafetySettings(req.deviceId);
      }

      if (req.remoteSnapshot && !deviceChanged && effectiveAgentDeviceId) {
        if (req.deviceId) {
          const confirmed = getRemoteDraftEngineConfirmation(req.deviceId, req.remoteSnapshot.defaults);
          confirmedEngineRef.current = confirmed;
          setConfirmedEngine(confirmed);
          rememberRemoteDraftDefaults(req.deviceId, capabilityAgentKind, req.remoteSnapshot.defaults, wtPreferenceTransactionRef.current);
        }
        const snapshotDefaults = req.deviceId
          ? applyPendingRemoteDraftPermission(req.deviceId, capabilityAgentKind, req.remoteSnapshot.defaults)
          : req.remoteSnapshot.defaults;
        setRemoteDraftState({ status: 'ready', value: snapshotDefaults });
      } else if (req.remoteSnapshot) {
        const {
          capabilities: freshCaps,
          defaults: rawFreshDefaults,
          providers: freshProviders,
        } = req.remoteSnapshot;
        if (req.deviceId) {
          const confirmed = getRemoteDraftEngineConfirmation(req.deviceId, rawFreshDefaults);
          confirmedEngineRef.current = confirmed;
          setConfirmedEngine(confirmed);
          rememberRemoteDraftDefaults(req.deviceId, capabilityAgentKind, rawFreshDefaults, wtPreferenceTransactionRef.current);
        }
        const freshDefaults = req.deviceId
          ? applyPendingRemoteDraftPermission(req.deviceId, capabilityAgentKind, rawFreshDefaults)
          : rawFreshDefaults;
        dlSeedKeyRef.current = req.deviceId ? `${req.deviceId}:${capabilityAgentKind}` : null;
        dlSeedCapabilitiesRef.current = freshCaps;
        dlSeedDefaultsRef.current = freshDefaults;
        if (deviceChanged) {
          setDlSel(
            resolveDeviceLinkDraftDefaults(
              freshCaps,
              freshDefaults,
              undefined,
              capabilityAgentKind,
              freshProviders,
              req.deviceId,
            ),
          );
          dlRuntimeTouchedRef.current = false;
          dlExplicitChoiceRef.current = false;
          skipDefaultsRefetchRef.current = true;
        } else {
          setDlSel((prev) =>
            prev
              ? resolveDeviceLinkDraftDefaults(
                  freshCaps,
                  {
                    model: prev.model,
                    effort: prev.effort,
                    fastMode: prev.fastMode,
                    permissionMode: prev.permissionMode,
                    providerId: prev.providerId,
                  },
                  undefined,
                  capabilityAgentKind,
                  freshProviders,
                  req.deviceId,
                )
              : resolveDeviceLinkDraftDefaults(
                  freshCaps,
                  freshDefaults,
                  undefined,
                  capabilityAgentKind,
                  freshProviders,
                  req.deviceId,
                ),
          );
        }
        setRemoteDraftState({ status: 'ready', value: freshDefaults });
      } else if (deviceChanged) {
        setDlSel(null);
        dlSeedKeyRef.current = null;
        dlSeedCapabilitiesRef.current = null;
        dlRuntimeTouchedRef.current = false;
        dlExplicitChoiceRef.current = false;
        setRemoteDraftState({ status: 'loading', value: null });
      }

      if (deviceChanged || workingDirChanged) {
        wtBranchReadSeqRef.current += 1;
        wtBranchWriteSeqRef.current += 1;
        wtBranchPreferenceSavingRef.current = false;
        setWtBranchPreferenceSaving(false);
        wtBranchTargetRef.current = { deviceId: req.deviceId, baseRepo: null };
        wtBranchSyncRef.current = null;
        setWtBranchSync(null);
        wtBranchPreferenceErrorRef.current = false;
        setWtBranchPreferenceError(false);
        setWtBaseRepo(null);
        setWtSourceBranch('');
        setWtOneOff(null);
        setWtExistingWorktree(null);
        setWtUseMainOnce(false);
        setWtSupportsRecoveryKeyDiscard(null);
        setWtConfirmedIneligible(null);
      }
      if (deviceChanged) {
        wtPreferenceWriteSeqRef.current += 1;
        wtPreferenceSavingRef.current = false;
        setWtPreferenceSaving(false);
      }

      const workdirModelRestore = prepareWorkdirModelRestore(req, {
        deviceChanged,
        workingDirChanged,
      });

      patchDraft({
        deviceLinkDeviceId: req.deviceId,
        deviceLinkDeviceName: req.deviceName,
        workingDir: req.workingDir,
        explicitNoProject: req.workingDir == null && req.explicitNoProject === true,
        remoteHostId: req.remoteHostId ?? null,
        ...(deviceChanged || req.workingDir == null || req.clearExtraDirs ? { extraDirs: [], writableDirs: [] } : {}),
        ...workdirModelRestore.draftFields,
      });

      workdirModelRestore.afterPatch?.();
    },
    [
      effectiveDeviceLinkDeviceId,
      effectiveRemoteHostId,
      draft.workingDir,
      capabilityAgentKind,
      stripProjectRelativeMentions,
      prepareWorkdirModelRestore,
    ],
  );

  const pendingImportRef = useRef<{ id: string; deviceId: string | null } | null>(null);

  useLayoutEffect(() => {
    rebaseDraftFromStorage();
  }, [dataOwnerId]);

  useLayoutEffect(() => {
    if (
      !dialogueTargetRequest ||
      handledDialogueTargetRequestRef.current === dialogueTargetRequest.requestId
    ) {
      return;
    }
    handledDialogueTargetRequestRef.current = dialogueTargetRequest.requestId;
    if (dialogueTargetRequest.keepSelectedModel) setAlternateModel(null, { forgetRemote: true });
    else if (!alternateModel?.agentDevice) setAlternateModel(null);
    modePickerSelectionSeqRef.current += 1;
    const currentDraft = getDraft();
    const sameDevice = isSameNewMakerDevice(dialogueTargetRequest.deviceId, currentDraft);
    const isGenericPrompt =
      (location.state as { workspacePrompt?: string } | null)?.workspacePrompt === 'generic';
    const defaultDir = isGenericPrompt
      ? dialogueTargetRequest.deviceId === null
        ? visibleWorkingDir(getDefaultNewTaskWorkingDir(dataOwnerId), null)
        : (dialogueTargetRequest.workingDir ?? null)
      : null;
    const explicitDialogue =
      (location.state as { workspacePrompt?: string } | null)?.workspacePrompt === 'dialogue';
    const preserveRemoteExplicitNoProject =
      isGenericPrompt &&
      dialogueTargetRequest.deviceId !== null &&
      defaultDir === null &&
      dialogueTargetRequest.explicitNoProject === true;
    if (
      !dialogueTargetRequest.preserveWorkspaceIfSameDevice ||
      !sameDevice
    ) {
      if (explicitDialogue) {
        rememberDeviceTaskWorkspace(dataOwnerId, dialogueTargetRequest.deviceId, {
          remoteHostId: null,
          workingDir: null,
        });
      }
      patchCollab({ enabled: false });
      pendingImportRef.current = null;
      applyDraftTarget({
        deviceId: dialogueTargetRequest.deviceId,
        deviceName: dialogueTargetRequest.deviceName,
        workingDir: defaultDir,
        explicitNoProject: explicitDialogue || preserveRemoteExplicitNoProject,
      }, !isGenericPrompt);
    } else if (
      defaultDir && shouldPrefillDefaultNewTaskWorkingDir(location.state, currentDraft)
    ) {
      applyDraftTarget({ deviceId: null, deviceName: null, workingDir: defaultDir }, false);
    }
    if (dialogueTargetRequest.keepSelectedModel) clearPendingLocalWorkdirModelRestore();
    navigate(`${location.pathname}${location.search}${location.hash}`, {
      replace: true,
      state: consumeNewMakerDialogueTargetRequest(location.state),
    });
  }, [applyDraftTarget, clearPendingLocalWorkdirModelRestore, dataOwnerId, dialogueTargetRequest, location, navigate, visibleWorkingDir]);

  const applyWorkspaceTarget = useStableCallback((request: NewMakerWorkspaceTargetRequest) => {
    if (!alternateModel?.agentDevice) setAlternateModel(null);
    const { workingDir, deviceId, deviceName, remoteHostId = null } = request;
    if (!request.preserveWorkspaceIfSameDevice || !isSameNewMakerDevice(deviceId, getDraft(), remoteHostId)) {
      if (request.rememberDeviceWorkspace && dataOwnerId) {
        rememberDeviceTaskWorkspace(dataOwnerId, deviceId, { remoteHostId, workingDir });
      }
      patchCollab({ enabled: false });
      pendingImportRef.current = null;
      applyDraftTarget({
        deviceId,
        deviceName,
        remoteHostId,
        workingDir,
        explicitNoProject: workingDir === null && request.explicitNoProject,
        clearExtraDirs: true,
      });
    }
  });

  const handleWorkspaceTarget = useStableCallback((request: NewMakerWorkspaceTargetRequest) => {
    const selection = ++modePickerSelectionSeqRef.current;
    const consume = () => {
      handledWorkspaceTargetRequestRef.current = request.requestId;
      navigate(`${location.pathname}${location.search}${location.hash}`, {
        replace: true,
        state: consumeNewMakerWorkspaceTargetRequest(location.state),
      });
    };
    const { workingDir, deviceId, remoteHostId } = request;
    if (!workingDir || visibleWorkingDir(workingDir, deviceId, remoteHostId)) {
      applyWorkspaceTarget(request);
      consume();
      return;
    }
    if (sendInFlightRef.current || directoryRecoveryRef.current?.isSelecting()) {
      toast.error(t('ccAgent.sidebar.selectFolderFailed'));
      consume();
      return;
    }
    const owner = getDataOwnerGeneration();
    const controller = new AbortController();
    const current = () => !controller.signal.aborted && isDataOwnerGenerationCurrent(owner)
      && selection === modePickerSelectionSeqRef.current;
    const cancel = () => {
      if (controller.signal.aborted) return;
      controller.abort();
      markSendInFlight(false);
    };
    const unsubscribe = subscribeDataOwnerGeneration(() => {
      cancel();
      consume();
    });
    markSendInFlight(true);
    void (async () => {
      try {
        const accepted = await confirm({
          title: t('ccAgent.sidebar.projectAction.showHiddenProject'),
          description: workingDir,
          textClassName: 'whitespace-pre-wrap [overflow-wrap:anywhere]',
          confirmText: t('ccAgent.sidebar.projectAction.newInDirectory'),
        }, controller.signal);
        if (!accepted || !current()) return;
        const key = projectIdentityKey('local', workingDir, null);
        await requestSidebarProjectRestore(key);
        if (!current()) return;
        const snapshot = window.electronAPI.sidebarSettings.loadSnapshot();
        if (
          !isDataOwnerPushStampCurrent(snapshot) ||
          isProjectHidden(key, new Set(snapshot.hiddenProjectKeys), window.electronAPI.platform)
        ) {
          toast.error(t('ccAgent.sidebar.selectFolderFailed'));
          return;
        }
        applyWorkspaceTarget(request);
      } catch {
        if (current()) toast.error(t('ccAgent.sidebar.selectFolderFailed'));
      } finally {
        if (current()) consume();
      }
    })();
    return () => {
      unsubscribe();
      cancel();
    };
  });

  useLayoutEffect(() => {
    if (!workspaceTargetRequest || handledWorkspaceTargetRequestRef.current === workspaceTargetRequest.requestId) return;
    return handleWorkspaceTarget(workspaceTargetRequest);
  }, [handleWorkspaceTarget, workspaceTargetRequest, location.key]);

  useLayoutEffect(() => {
    if (!dataOwnerId || dialogueTargetRequest || workspaceTargetRequest) return;
    const token = `${dataOwnerId}:${location.key}`;
    if (handledGenericDefaultLocationRef.current === token) return;
    handledGenericDefaultLocationRef.current = token;
    if (
      location.state?.workspacePrompt === 'generic' &&
      alternateModel?.pageKey !== location.key &&
      !alternateModel?.agentDevice
    ) setAlternateModel(null);
    if (location.state?.restoreLastCreatedWorkspace === true) {
      const workspace = getLastCreatedTaskWorkspace(dataOwnerId);
      if (workspace) {
        modePickerSelectionSeqRef.current += 1;
        const workingDir = visibleWorkingDir(workspace.workingDir, workspace.deviceId, workspace.remoteHostId);
        applyDraftTarget({ ...workspace, workingDir, explicitNoProject: workingDir === null }, false);
      }
      const { restoreLastCreatedWorkspace: _consumed, ...state } = location.state;
      navigate(`${location.pathname}${location.search}${location.hash}`, { replace: true, state });
      return;
    }
    const currentDraft = getDraft();
    if (
      location.state == null &&
      !currentDraft.deviceLinkDeviceId &&
      !currentDraft.remoteHostId &&
      !currentDraft.workingDir &&
      !currentDraft.explicitNoProject
    ) {
      const workspace = getLastCreatedTaskWorkspace(dataOwnerId);
      if (workspace) {
        modePickerSelectionSeqRef.current += 1;
        const workingDir = visibleWorkingDir(workspace.workingDir, workspace.deviceId, workspace.remoteHostId);
        applyDraftTarget({ ...workspace, workingDir, explicitNoProject: workingDir === null }, false);
        return;
      }
      const defaultDir = visibleWorkingDir(getDefaultNewTaskWorkingDir(dataOwnerId), null);
      if (defaultDir) {
        applyDraftTarget({ deviceId: null, deviceName: null, workingDir: defaultDir }, false);
      }
      return;
    }
    const defaultDir = visibleWorkingDir(getDefaultNewTaskWorkingDir(dataOwnerId), null);
    if (defaultDir && shouldPrefillDefaultNewTaskWorkingDir(location.state, currentDraft)) {
      applyDraftTarget({ deviceId: null, deviceName: null, workingDir: defaultDir }, false);
    }
  }, [applyDraftTarget, dataOwnerId, dialogueTargetRequest, workspaceTargetRequest, location, navigate, visibleWorkingDir]);

  const handleRemoteProjectAdded = useCallback(
    async (target: RemoteProjectTarget) => {
      const draftVendor: 'cc' | 'codex' | 'pi' = normalizeDbAgentKind(draft.vendor);

      if (target.kind === 'device-link') {
        const [freshCaps, freshProviderPayload] = await Promise.all([
          window.electronAPI.deviceLink.invoke(target.deviceId, 'maker:get-capabilities', [
            capabilityAgentKind,
          ]) as Promise<AgentCapabilities>,
          window.electronAPI.deviceLink.invoke(target.deviceId, 'maker:provider:list', []),
        ]);
        const freshProviders = parseDeviceProvidersPayload(freshProviderPayload).providers;
        const freshDefaults = await window.electronAPI.deviceLink
          .invoke(target.deviceId, 'maker:get-new-maker-defaults', [capabilityAgentKind])
          .then((v) => (v as RemoteDraftDefaults | null) ?? null)
          .catch((error) => {
            if (extractIpcError(error)?.code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED') return null;
            throw error;
          });
        rememberDeviceTaskWorkspace(dataOwnerId, target.deviceId, {
          remoteHostId: null,
          workingDir: target.path,
        });
        applyDraftTarget({
          deviceId: target.deviceId,
          deviceName: target.deviceName,
          workingDir: target.path,
          remoteSnapshot: {
            capabilities: freshCaps,
            defaults: freshDefaults,
            providers: freshProviders,
          },
        });
        recordRecentDeviceUsage(dataOwnerId, target.deviceId);
        await Promise.all([
          prefetchDeviceCapabilities(target.deviceId),
          prefetchDeviceProviders(target.deviceId),
          prefetchDeviceGitSafetySettings(target.deviceId),
        ]);
        return;
      }

      const sshOwner = getDataOwnerGeneration();
      const targetKey = normalizeWorkdirMemoryKey(target.path);
      const pending = pendingWorkdirRestoreRef.current;
      const restoringTarget = pending?.remoteHostId === target.hostId &&
        pending.workdirKey === targetKey && isDataOwnerGenerationCurrent(pending.ownerGeneration);
      const keepDraftChoice = draftModelChosenByUser && !restoringTarget &&
        effectiveRemoteHostId === target.hostId && normalizeWorkdirMemoryKey(effectiveWorkingDir) === targetKey;
      const stored = getWorkdirModelChoice(target.path, { remoteHostId: target.hostId });
      const remembered = stored?.kind === 'builtin' && !keepDraftChoice ? stored : null;
      const sshContext = usesDeviceCatalog
        ? {
            ...workdirModelSelectabilityContext,
            availableVendors: sshLocalVendors,
            availableAgentsLoaded: sshLocalAgentsLoaded,
          }
        : workdirModelSelectabilityContext;
      const status = remembered && evaluateWorkdirModelChoiceSelectability(remembered, sshContext);
      if (status === 'loading') {
        const retry = usesDeviceCatalog ? retrySshLocalAgents : retryAvailableAgents;
        retry?.();
        throw new SshModelSelectionError(localProvidersLoadFailed || retry ? 'catalog-error' : 'catalog-loading');
      }
      const selectableWorkdirChoice = status === 'selectable' ? remembered : null;
      const sshPreference = workdirBuiltinSshModelPreference(selectableWorkdirChoice, {
        agentKind: capabilityAgentKind,
        preferred: {
          model: draftInitialModel,
          providerId: chatInitialProviderId,
          ...(draftInitialEffort !== null ? { effort: draftInitialEffort } : {}),
          fastMode: effectiveFastMode,
        },
      });
      const projectEffort = keepDraftChoice ? activeRestoredWorkdir?.builtin?.effort : selectableWorkdirChoice?.effort;
      const sshVendor = normalizeDbAgentKind(sshPreference.agentKind);
      const targetPlanMode = sshVendor === draftVendor
        ? effectivePlanMode
        : draft.lastByVendor?.[sshVendor]?.planMode === true;
      const selection = await loadSshSessionModelSelection(target.hostId, {
        providers: localProviders,
        loading: localProvidersLoading,
        loadFailed: localProvidersLoadFailed,
        ...sshPreference,
        getPresetEffort: projectEffort ? undefined : getProviderModelEffort,
      });
      if (!isDataOwnerGenerationCurrent(sshOwner)) return;
      if (!selection.ok) {
        throw new SshModelSelectionError(selection.reason);
      }
      const {
        model: sshModel, providerId: sshProviderId, effort: sshEffort, fastMode: sshFastMode,
      } = selection;
      const shouldRememberPermission =
        !isDeviceLinkDraft && getComposerDraft(NEW_MAKER_DRAFT_KEY)?.permissionModeOverride !== undefined;
      try {
        const newSession = await createSession({
          agentKind: sshVendor,
          workingDir: target.path,
          workspaceKind: 'project',
          permissionMode: sshVendor === draftVendor
            ? chatInitialPermissionMode
            : resolveBuiltinVendorPermissionMode(sshVendor, chatInitialPermissionMode),
          model: sshModel,
          effort: sshEffort ?? '',
          fastMode: sshFastMode,
          planModeEnabled: targetPlanMode,
          remoteHostId: target.hostId,
          providerId: sshProviderId,
          extraDirs: [],
          writableDirs: [],
        });
        if (!newSession) {
          throw new Error('createSession returned null');
        }
        rememberCreatedTaskWorkspace(sshOwner.dataOwnerId, {
          deviceId: null, deviceName: null, remoteHostId: target.hostId, workingDir: target.path,
        });
        if (shouldRememberPermission && isDataOwnerGenerationCurrent(sshOwner)) {
          setDraftPermissionMode(chatInitialPermissionMode);
        }
        carryDraftFavoriteAnchorToSession(newSession.id, sshVendor, sshModel, sshProviderId);
        if (targetPlanMode) patchVendorPrefs(sshVendor, { planMode: false });
        makerChatStore.setSessionRuntime(newSession.id, {
          agentKind: dbToMakerAgentKind(sshVendor),
          fastMode: sshFastMode,
          planModeEnabled: targetPlanMode,
          remoteHostId: target.hostId,
        });
        const existingDraft = getComposerDraft(NEW_MAKER_DRAFT_KEY);
        if (existingDraft) {
          const imageOnly = existingDraft.attachments.filter((f) => f.category === 'image');
          cleanupStagedChatAttachmentFiles(
            existingDraft.attachments.filter((attachment) => attachment.category !== 'image'),
          );
          const rehomedAttachments = await rehomeDraftAttachments(imageOnly, newSession.id);
          const rehomedComments = await rehomeDraftBrowserComments(
            existingDraft.browserComments,
            newSession.id,
          );
          const strippedText = existingDraft.text
            ? stripLocalMentionChips(existingDraft.text, true)
            : existingDraft.text;
          saveComposerDraft(newSession.id, {
            ...existingDraft,
            text: strippedText,
            attachments: rehomedAttachments ?? [],
            browserComments: rehomedComments,
          });
          clearComposerDraftAndNotify(NEW_MAKER_DRAFT_KEY, { reason: 'sent' });
          attachmentState.clearFiles();
        }
        setAlternateModel(null);
        resetDraftWorkspaceAfterSend();
        let orcaWorkersRevealState: { focusWorkerSessionId: string } | null = null;
        if (effectiveCollab.enabled && effectiveCollab.worker !== 'acp') {
          try {
            const orcaOptions = await draftEnableOrcaOptions(effectiveCollab, localProviders, !localProvidersLoading);
            if (!isDataOwnerGenerationCurrent(sshOwner)) return;
            const result = await window.electronAPI.maker.enableOrca(newSession.id, orcaOptions);
            orcaWorkersRevealState = { focusWorkerSessionId: result.workerSessionId };
          } catch (err) {
            log.error('[add remote project] enableOrca failed (continuing as single session)', err);
            toast.error(
              getCollaborationStartErrorMessage(err, t, {
                continueAsSingleSession: true,
                executionDeviceName: deviceLinkDisplayName(
                  deviceDirectory,
                  effectiveCollab.workerConfig?.executionDeviceId,
                ),
              }),
            );
          }
        }
        navigate(`/cc-agent/${newSession.id}`, {
          replace: true,
          state: orcaWorkersRevealState ? { orcaWorkersReveal: orcaWorkersRevealState } : undefined,
        });
      } catch (err) {
        log.error('[add remote project]', err);
        throw err;
      }
    },
    [
      draft.vendor,
      dataOwnerId,
      chatPrefs,
      chatInitialPermissionMode,
      chatInitialProviderId,
      draftInitialModel,
      draftInitialEffort,
      effectiveFastMode,
      effectiveDeviceLinkDeviceId,
      isDeviceLinkDraft,
      NEW_MAKER_DRAFT_KEY,
      localProviders,
      localProvidersLoading,
      localProvidersLoadFailed,
      usesDeviceCatalog,
      sshLocalVendors,
      sshLocalAgentsLoaded,
      retryAvailableAgents,
      retrySshLocalAgents,
      workdirModelSelectabilityContext,
      effectiveRemoteHostId,
      effectiveWorkingDir,
      draft.lastByVendor,
      effectiveCollab,
      deviceDirectory,
      capabilityAgentKind,
      draftModelChosenByUser,
      activeRestoredWorkdir?.builtin?.effort,
      effectivePlanMode,
      attachmentState,
      dataOwnerId,
      applyDraftTarget,
      createSession,
      carryDraftFavoriteAnchorToSession,
      navigate,
      t,
    ],
  );

  const handleVendorChange = useCallback((next: MakerVendor) => {
    clearPendingLocalWorkdirModelRestore();
    if (isDeviceLinkDraft && effectiveDeviceLinkDeviceId) {
      setRemoteDraftPluginEngine({ deviceId: effectiveDeviceLinkDeviceId, selection: null, manual: true });
      setRemoteDraftModelGroup({ deviceId: effectiveDeviceLinkDeviceId, selection: null, manual: true });
    } else {
      setRemoteDraftPluginEngine(null);
    }
    markDefaultTupleCustomized();
    switchVendor(next, { userSelected: true });
  }, [clearPendingLocalWorkdirModelRestore, isDeviceLinkDraft, effectiveDeviceLinkDeviceId]);

  useEffect(() => {
    if (!availableAgentsLoaded || localAlternate || activeRestoredWorkdir) return;
    fallbackUnavailableVendor(availableVendors, {
      differentCatalog: usesDeviceCatalog,
    });
  }, [availableAgentsLoaded, availableVendors, usesDeviceCatalog, localAlternate, activeRestoredWorkdir]);

  const patchActivePrefs = useCallback(
    (patch: Partial<VendorPrefs>) => {
      patchVendorPrefs(draft.vendor, patch);
    },
    [draft.vendor],
  );
  const patchActiveTuplePrefs = useCallback(
    (patch: Partial<Pick<VendorPrefs, 'model' | 'providerId' | 'effort'>>) => {
      if (localAlternate) {
        setAlternateModel({ ...localAlternate, prefs: { ...localAlternate.prefs, ...patch } });
        return;
      }
      switchVendor(draft.vendor);
      patchVendorPrefs(draft.vendor, patch);
    },
    [draft.vendor, localAlternate],
  );

  const handleModelDidChange = useCallback(
    (newModelId: string) => {
      if (isDeviceLinkDraft && effectiveDeviceLinkDeviceId) {
        setRemoteDraftPluginEngine({ deviceId: effectiveDeviceLinkDeviceId, selection: null, manual: true });
        setRemoteDraftModelGroup({ deviceId: effectiveDeviceLinkDeviceId, selection: null, manual: true });
      } else {
        setRemoteDraftPluginEngine(null);
      }
      if (sshCodexDraftHostId) {
        patchSshDraftSelection({ model: newModelId, effort: undefined, fastMode: false });
        return;
      }
      if (usesDeviceCatalog) {
        dlRuntimeTouchedRef.current = true;
        dlExplicitChoiceRef.current = true;
        if (localAlternate) patchActiveTuplePrefs({ model: newModelId });
        if (!capabilities) {
          editDlSelection((prev) => (prev ? { ...prev, model: newModelId } : prev));
          return;
        }
        const resolved = resolveDeviceLinkDraftDefaults(
          capabilities,
          deviceDraftDefaults,
          newModelId,
          capabilityAgentKind,
          agentCatalogProviders,
          catalogDeviceId,
        );
        editDlSelection((prev) => ({
          ...resolved,
          permissionMode: prev?.permissionMode,
          providerId: prev?.providerId ?? null,
        }));
        if (isCloudDeviceId(effectiveDeviceLinkDeviceId)) {
          pushActiveDraftPref({ effort: resolved.effort ?? undefined, fast: resolved.fastMode }, {
            agent: capabilityAgentKind,
            providerId: dlSel?.providerId ?? deviceLinkInitial?.providerId ?? null,
            modelId: newModelId,
            effort: resolved.effort ?? undefined,
            explicitModelChoice: true,
          });
        }
        return;
      }
      if (activeRestoredWorkdir?.builtin) {
        const nextBuiltin = {
          ...activeRestoredWorkdir.builtin,
          model: newModelId,
          favoriteUid: null,
        };
        setRestoredWorkdirModel({
          ...activeRestoredWorkdir,
          kind: 'builtin',
          modelGroup: null,
          builtin: nextBuiltin,
        });
        rememberLocalWorkdirModelChoice(buildBuiltinWorkdirModelChoice(nextBuiltin), {
          keepRestoredOverlay: true,
        });
        return;
      }
      if (!localAlternate) {
        markDefaultTupleCustomized();
        rememberLocalWorkdirModelChoice(
          buildBuiltinWorkdirModelChoice({
            vendor: draft.vendor,
            model: newModelId,
            providerId: chatInitialProviderId,
            effort: draftInitialEffort ?? undefined,
            fastMode: effectiveFastMode,
            favoriteUid: null,
          }),
        );
      }
      patchActiveTuplePrefs({ model: newModelId });
    },
    [
      sshCodexDraftHostId,
      patchSshDraftSelection,
      editDlSelection,
      isDeviceLinkDraft,
      usesDeviceCatalog,
      capabilities,
      deviceDraftDefaults,
      patchActiveTuplePrefs,
      localAlternate,
      activeRestoredWorkdir,
      setRestoredWorkdirModel,
      capabilityAgentKind,
      pushActiveDraftPref, dlSel, deviceLinkInitial, effectiveDeviceLinkDeviceId, catalogDeviceId,
      agentCatalogProviders,
      rememberLocalWorkdirModelChoice,
      draft.vendor,
      chatInitialProviderId,
      draftInitialEffort,
      effectiveFastMode,
    ],
  );
  const handleFastModeChange = useCallback(
    (enabled: boolean | 'ultrafast') => {
      if (sshCodexDraftHostId) {
        if (supportsFastMode) patchSshDraftSelection({ fastMode: enabled });
        return;
      }
      if (usesDeviceCatalog) {
        dlRuntimeTouchedRef.current = true;
        editDlSelection((prev) => (prev ? { ...prev, fastMode: enabled } : prev));
        if (localAlternate) setAlternateModel({ ...localAlternate, fast: enabled });
        pushActiveDraftPref({ fast: enabled });
        return;
      }
      if (!supportsFastMode) {
        return;
      }
      if (localAlternate) {
        setAlternateModel({ ...localAlternate, fast: enabled });
        return;
      }
      if (activeRestoredWorkdir?.builtin) {
        const nextBuiltin = { ...activeRestoredWorkdir.builtin, fastMode: enabled };
        setRestoredWorkdirModel({ ...activeRestoredWorkdir, builtin: nextBuiltin });
        if (activeRestoredWorkdir.kind === 'model-group' && activeRestoredWorkdir.modelGroup) {
          rememberLocalWorkdirModelChoice(
            {
              kind: 'model-group',
              modelGroup: activeRestoredWorkdir.modelGroup,
              builtin: nextBuiltin,
            },
            { keepRestoredOverlay: true },
          );
        } else {
          rememberLocalWorkdirModelChoice(buildBuiltinWorkdirModelChoice(nextBuiltin), {
            keepRestoredOverlay: true,
          });
        }
        return;
      }
      const shouldPreserveRecommendedEffort =
        !effectiveRemoteHostId &&
        !savedDraft.defaultTupleCustomized &&
        !draftModelChosenByUser &&
        !activePluginEngine &&
        !activePluginModel &&
        !activeModelGroup &&
        (!effectiveSourceId ||
          getProviderModelEffort(capabilityAgentKind, effectiveSourceId, calibratedDraftModel) === undefined) &&
        localDraftEffort !== null &&
        localDraftEffort !== chatPrefs.effort;
      if (shouldPreserveRecommendedEffort) {
        patchVendorPrefs(draft.vendor, { effort: localDraftEffort });
      } else {
        markDefaultTupleCustomized(false);
      }
      switchVendor(draft.vendor);
      if (effectiveSourceId) {
        setProviderModelFast(capabilityAgentKind, effectiveSourceId, calibratedDraftModel, enabled);
      }
      setFastModeForModel(calibratedDraftModel, enabled);
      if (!activePluginEngine && !activePluginModel && !activeModelGroup) {
        rememberLocalWorkdirModelChoice(
          buildBuiltinWorkdirModelChoice({
            vendor: draft.vendor,
            model: calibratedDraftModel,
            providerId: chatInitialProviderId,
            effort: draftInitialEffort ?? undefined,
            fastMode: enabled,
            favoriteUid: selectedFavoriteUid,
          }),
        );
      }
    },
    [
      sshCodexDraftHostId,
      patchSshDraftSelection,
      editDlSelection,
      usesDeviceCatalog,
      draft.vendor,
      calibratedDraftModel,
      supportsFastMode,
      localAlternate,
      effectiveRemoteHostId,
      savedDraft.defaultTupleCustomized,
      draftModelChosenByUser,
      localDraftEffort,
      chatPrefs.effort,
      effectiveSourceId,
      capabilityAgentKind,
      pushActiveDraftPref,
      activePluginEngine,
      activePluginModel,
      activeModelGroup,
      chatInitialProviderId,
      draftInitialEffort,
      selectedFavoriteUid,
      rememberLocalWorkdirModelChoice,
      activeRestoredWorkdir,
      setRestoredWorkdirModel,
    ],
  );
  const handleEffortDidChange = useCallback(
    (newEffort: Effort) => {
      if (sshCodexDraftHostId) {
        patchSshDraftSelection({ effort: newEffort });
        return;
      }
      if (usesDeviceCatalog) {
        dlRuntimeTouchedRef.current = true;
        editDlSelection((prev) => (prev ? { ...prev, effort: newEffort } : prev));
        if (localAlternate) patchActiveTuplePrefs({ effort: newEffort });
        pushActiveDraftPref({ effort: newEffort });
        return;
      }
      if (activeRestoredWorkdir?.builtin) {
        const nextBuiltin = { ...activeRestoredWorkdir.builtin, effort: newEffort };
        setRestoredWorkdirModel({ ...activeRestoredWorkdir, builtin: nextBuiltin });
        if (activeRestoredWorkdir.kind === 'model-group' && activeRestoredWorkdir.modelGroup) {
          rememberLocalWorkdirModelChoice(
            {
              kind: 'model-group',
              modelGroup: activeRestoredWorkdir.modelGroup,
              builtin: nextBuiltin,
            },
            { keepRestoredOverlay: true },
          );
        } else {
          rememberLocalWorkdirModelChoice(buildBuiltinWorkdirModelChoice(nextBuiltin), {
            keepRestoredOverlay: true,
          });
        }
        return;
      }
      if (!localAlternate) {
        markDefaultTupleCustomized(false);
        if (!activePluginEngine && !activePluginModel && !activeModelGroup) {
          rememberLocalWorkdirModelChoice(
            buildBuiltinWorkdirModelChoice({
              vendor: draft.vendor,
              model: calibratedDraftModel,
              providerId: chatInitialProviderId,
              effort: newEffort,
              fastMode: effectiveFastMode,
              favoriteUid: selectedFavoriteUid,
            }),
          );
        }
      }
      patchActiveTuplePrefs({ effort: newEffort });
    },
    [
      sshCodexDraftHostId,
      patchSshDraftSelection,
      editDlSelection,
      usesDeviceCatalog,
      localAlternate,
      activeRestoredWorkdir,
      setRestoredWorkdirModel,
      patchActiveTuplePrefs,
      pushActiveDraftPref,
      activePluginEngine,
      activePluginModel,
      activeModelGroup,
      draft.vendor,
      calibratedDraftModel,
      chatInitialProviderId,
      effectiveFastMode,
      selectedFavoriteUid,
      rememberLocalWorkdirModelChoice,
    ],
  );
  const handleRememberedEffortChange = useCallback(
    (modelId: string, effort: Effort) => {
      if (usesDeviceCatalog || sshCodexDraftHostId || activeRestoredWorkdir) return;
      setEffortForModel(modelId, effort);
    },
    [usesDeviceCatalog, sshCodexDraftHostId, activeRestoredWorkdir],
  );
  const handlePermissionModeDidChange = useCallback(
    (newMode: PermissionMode) => {
      if (isDeviceLinkDraft) {
        if (effectiveDeviceLinkDeviceId) {
          setRemoteDraftPermission({ deviceId: effectiveDeviceLinkDeviceId, permissionMode: newMode });
        }
        if (!activePluginEngine) dlRuntimeTouchedRef.current = true;
        editDlSelection((prev) => (prev ? { ...prev, permissionMode: newMode } : prev));
        return;
      }
      setDraftPermissionOverride(NEW_MAKER_DRAFT_KEY, newMode);
    },
    [isDeviceLinkDraft, activePluginEngine, effectiveDeviceLinkDeviceId, NEW_MAKER_DRAFT_KEY, editDlSelection],
  );
  const handlePlanModeChange = useCallback(
    (enabled: boolean) => {
      if (isDeviceLinkDraft) {
        markDraftSelectionEdited(NEW_MAKER_DRAFT_KEY, {
          generation: dataOwnerGeneration,
          deviceId: catalogDeviceId,
        });
        setRemoteDraftPlan({ key: remotePlanKey, enabled });
        return;
      }
      patchActivePrefs({ planMode: enabled });
    },
    [isDeviceLinkDraft, remotePlanKey, patchActivePrefs, NEW_MAKER_DRAFT_KEY, dataOwnerGeneration, catalogDeviceId],
  );
  const handleProviderDidChange = useCallback(
    (newProviderId: string | null) => {
      if (sshCodexDraftHostId) return;
      if (usesDeviceCatalog) {
        dlRuntimeTouchedRef.current = true;
        dlExplicitChoiceRef.current = true;
        editDlSelection((prev) => (prev ? { ...prev, providerId: newProviderId } : prev));
        if (localAlternate) patchActiveTuplePrefs({ providerId: newProviderId });
        return;
      }
      if (activeRestoredWorkdir?.builtin) {
        const nextBuiltin = {
          ...activeRestoredWorkdir.builtin,
          providerId: newProviderId,
          favoriteUid: null,
        };
        setRestoredWorkdirModel({
          ...activeRestoredWorkdir,
          kind: 'builtin',
          modelGroup: null,
          builtin: nextBuiltin,
        });
        rememberLocalWorkdirModelChoice(buildBuiltinWorkdirModelChoice(nextBuiltin), {
          keepRestoredOverlay: true,
        });
        return;
      }
      if (!localAlternate) {
        markDefaultTupleCustomized();
        if (!activePluginEngine && !activePluginModel && !activeModelGroup) {
          rememberLocalWorkdirModelChoice(
            buildBuiltinWorkdirModelChoice({
              vendor: draft.vendor,
              model: calibratedDraftModel,
              providerId: newProviderId,
              effort: draftInitialEffort ?? undefined,
              fastMode: effectiveFastMode,
              favoriteUid: null,
            }),
          );
        }
      }
      patchActiveTuplePrefs({ providerId: newProviderId });
    },
    [
      sshCodexDraftHostId,
      editDlSelection,
      usesDeviceCatalog,
      localAlternate,
      activeRestoredWorkdir,
      setRestoredWorkdirModel,
      patchActiveTuplePrefs,
      activePluginEngine,
      activePluginModel,
      activeModelGroup,
      draft.vendor,
      calibratedDraftModel,
      draftInitialEffort,
      effectiveFastMode,
      rememberLocalWorkdirModelChoice,
    ],
  );

  const handleUnifiedDraftSelect = useCallback(
    (selection: {
      vendor: MakerVendor;
      providerId: string;
      modelId: string;
      effort?: Effort;
      fast: boolean | 'ultrafast';
      favoriteUid: string | null;
      fromRecent?: true;
      resetToRecommended?: true;
      agentDevice?: { deviceId: string; name: string } | null;
    }) => {
      clearPendingLocalWorkdirModelRestore();
      const seedSwitchedCatalog = (targetCatalogDeviceId: string) => {
        const taskComputerPermission = isDeviceLinkDraft
          ? deviceLinkInitial?.permissionMode
          : undefined;
        dlRuntimeTouchedRef.current = true;
        dlExplicitChoiceRef.current = true;
        dlSeedKeyRef.current = `${targetCatalogDeviceId}:${dbToMakerAgentKind(
          normalizeDbAgentKind(selection.vendor),
        )}`;
        dlSeedCapabilitiesRef.current = null;
        editDlSelection({
          model: selection.modelId,
          effort: selection.effort ?? 'high',
          fastMode: selection.fast,
          providerId: selection.providerId,
          ...(taskComputerPermission ? { permissionMode: taskComputerPermission } : {}),
        });
      };
      const localRemoteChoice = !isDeviceLinkDraft && !effectiveRemoteHostId && selection.agentDevice;
      if (selection.fromRecent) {
        if (localAlternate?.agentDevice) {
          setDlSel(null);
          dlSeedKeyRef.current = null;
          dlSeedCapabilitiesRef.current = null;
          dlRuntimeTouchedRef.current = false;
          dlExplicitChoiceRef.current = false;
        }
        setAlternateModel({
          ownerGeneration: dataOwnerGeneration,
          pageKey: location.key,
          agentDevice: selection.agentDevice ?? null,
          vendor: selection.vendor,
          prefs: {
            model: selection.modelId,
            providerId: selection.providerId,
            effort: selection.effort ?? savedDraft.lastByVendor[selection.vendor].effort,
          },
          fast: selection.fast,
          favoriteUid: selection.favoriteUid,
          recentScope: 'effort-only',
        });
      } else {
        setAlternateModel(null);
      }
      forgetRemoteAlternateDraftModel();
      setDraftFavoriteAnchor(
        normalizeDbAgentKind(selection.vendor),
        selection.favoriteUid
          ? {
              uid: selection.favoriteUid,
              wireModelId: selection.modelId,
              providerId: selection.providerId,
            }
          : null,
      );
      if (isDeviceLinkDraft && effectiveDeviceLinkDeviceId) {
        setRemoteDraftPluginEngine({ deviceId: effectiveDeviceLinkDeviceId, selection: null, manual: true });
        setRemoteDraftModelGroup({ deviceId: effectiveDeviceLinkDeviceId, selection: null, manual: true });
        patchDraft({ sourcePinned: true });
      } else if (localRemoteChoice) {
        setRemoteDraftPluginEngine(null);
        patchDraft({ pluginModel: null, modelGroup: null, pluginEngine: null });
      } else {
        setRemoteDraftPluginEngine(null);
        patchDraft({ pluginModel: null, modelGroup: null, pluginEngine: null, sourcePinned: true });
      }
      const targetAgentDevice = selection.agentDevice;
      const targetAgentDeviceId = targetAgentDevice?.deviceId ?? null;
      const isLocalTaskSelection = !isDeviceLinkDraft && !effectiveRemoteHostId;
      const switchesAgentDevice =
        (targetAgentDevice !== undefined || isLocalTaskSelection) &&
        (targetAgentDeviceId !== (effectiveAgentDeviceId ?? null) ||
          (isLocalTaskSelection &&
            targetAgentDeviceId !== (getDraft().agentDeviceId ?? getDraft().remoteModelChoice?.deviceId ?? null)));
      if (localRemoteChoice) {
        seedSwitchedCatalog(modelCatalogKey(localRemoteChoice.deviceId, controlledModelRoute.catalogHostDeviceId)!);
        patchDraft({
          agentDeviceId: localRemoteChoice.deviceId,
          agentDeviceName: localRemoteChoice.name,
          remoteModelChoice: {
            deviceId: localRemoteChoice.deviceId, deviceName: localRemoteChoice.name, vendor: selection.vendor,
            model: selection.modelId, providerId: selection.providerId,
            effort: selection.effort ?? 'high', fastMode: selection.fast,
            sourcePinned: true,
          },
        });
        switchVendor(selection.vendor, { userSelected: true });
        return;
      }
      if (switchesAgentDevice && targetAgentDevice) {
        seedSwitchedCatalog(
          modelCatalogKey(targetAgentDevice.deviceId, controlledModelRoute.catalogHostDeviceId)!,
        );
        patchDraft({
          agentDeviceId: targetAgentDevice.deviceId,
          agentDeviceName: targetAgentDevice.name,
        });
        switchVendor(selection.vendor, { userSelected: true });
        pushActiveDraftPref(
          {
            ...(selection.effort ? { effort: selection.effort } : {}),
            fast: selection.fast,
          },
          {
            explicitModelChoice: !selection.resetToRecommended,
            agent: dbToMakerAgentKind(normalizeDbAgentKind(selection.vendor)),
            providerId: selection.providerId,
            modelId: selection.modelId,
            ...(selection.effort ? { effort: selection.effort } : {}),
          },
          { agentDevice: targetAgentDevice },
        );
        return;
      }
      if (switchesAgentDevice && isDeviceLinkDraft && effectiveDeviceLinkDeviceId) {
        switchVendor(selection.vendor, { userSelected: true });
        seedSwitchedCatalog(effectiveDeviceLinkDeviceId);
        pushActiveDraftPref(
          {
            ...(selection.effort ? { effort: selection.effort } : {}),
            fast: selection.fast,
          },
          {
            explicitModelChoice: !selection.resetToRecommended,
            agent: dbToMakerAgentKind(normalizeDbAgentKind(selection.vendor)),
            providerId: selection.providerId,
            modelId: selection.modelId,
            ...(selection.effort ? { effort: selection.effort } : {}),
          },
          { taskComputerSelection: true },
        );
        patchDraft({ agentDeviceId: null, agentDeviceName: null });
        return;
      }
      if (switchesAgentDevice) {
        setDlSel(null);
        dlSeedKeyRef.current = null;
        dlSeedCapabilitiesRef.current = null;
        dlRuntimeTouchedRef.current = false;
        dlExplicitChoiceRef.current = false;
        patchDraft({ agentDeviceId: null, agentDeviceName: null });
      }
      switchVendor(selection.vendor, { userSelected: true });
      if (usesDeviceCatalog && !switchesAgentDevice) {
        dlRuntimeTouchedRef.current = true;
        dlExplicitChoiceRef.current = true;
        if (catalogDeviceId) {
          dlSeedKeyRef.current = `${catalogDeviceId}:${dbToMakerAgentKind(
            normalizeDbAgentKind(selection.vendor),
          )}`;
        }
        editDlSelection((prev) => {
          const previous = prev ?? deviceLinkInitial;
          const baseline = capabilities
            ? resolveDeviceLinkDraftDefaults(
                capabilities,
                {
                  ...(deviceDraftDefaults ?? previous ?? {}),
                  providerId: selection.providerId,
                },
                selection.modelId,
                capabilityAgentKind,
                agentCatalogProviders,
                catalogDeviceId,
              )
            : previous;
          if (!baseline) return previous;
          return {
            ...baseline,
            model: selection.modelId,
            ...(selection.effort ? { effort: selection.effort } : {}),
            fastMode: selection.fast,
            ...(previous?.permissionMode !== undefined
              ? { permissionMode: previous.permissionMode }
              : {}),
            providerId: selection.providerId,
          };
        });
        pushActiveDraftPref(
          {
            ...(selection.effort ? { effort: selection.effort } : {}),
            fast: selection.fast,
          },
          {
            explicitModelChoice: !selection.resetToRecommended,
            agent: dbToMakerAgentKind(normalizeDbAgentKind(selection.vendor)),
            providerId: selection.providerId,
            modelId: selection.modelId,
            ...(selection.effort ? { effort: selection.effort } : {}),
          },
        );
        return;
      }
      if (effectiveRemoteHostId && !catalogDeviceId && selection.vendor === 'codex') {
        if (!selection.fromRecent) rememberLocalWorkdirModelChoice(null);
        patchSshDraftSelection({
          model: selection.modelId,
          effort: selection.effort,
          fastMode: selection.fast,
        });
        return;
      }
      const nextPrefs = {
        model: selection.modelId,
        providerId: selection.providerId,
        ...(!selection.fromRecent && selection.effort ? { effort: selection.effort } : {}),
      };
      if (selection.resetToRecommended) {
        patchVendorPrefsPreservingModelChoice(selection.vendor, nextPrefs);
        clearDefaultTupleTuningCustomization({
          modelId: selection.modelId,
          hasExternalOverrides:
            hasAnyModelEngineOverride() || hasAnyProviderModelOverride(),
        });
        rememberLocalWorkdirModelChoice(null);
      } else {
        markDefaultTupleCustomized();
        patchVendorPrefs(selection.vendor, nextPrefs);
        if (selection.fromRecent) return;
        rememberLocalWorkdirModelChoice(
          buildBuiltinWorkdirModelChoice({
            vendor: selection.vendor,
            ...nextPrefs,
            fastMode: selection.fast,
            favoriteUid: selection.favoriteUid,
          }),
        );
      }
    },
    [
      draft.vendor,
      localAlternate,
      dataOwnerGeneration,
      setAlternateModel,
      forgetRemoteAlternateDraftModel,
      savedDraft.lastByVendor,
      location.key,
      usesDeviceCatalog,
      catalogDeviceId,
      controlledModelRoute.catalogHostDeviceId,
      effectiveRemoteHostId,
      patchSshDraftSelection,
      editDlSelection,
      isDeviceLinkDraft,
      effectiveDeviceLinkDeviceId,
      effectiveAgentDeviceId,
      deviceLinkInitial,
      capabilities,
      deviceDraftDefaults,
      capabilityAgentKind,
      agentCatalogProviders,
      pushActiveDraftPref,
      rememberLocalWorkdirModelChoice,
      clearPendingLocalWorkdirModelRestore,
    ],
  );

  const runLocationProvider = !isDeviceLinkDraft && !effectiveRemoteHostId && !sshCodexDraftHostId
    && !effectiveAgentDeviceId && !activePluginModel && !effectiveDisplayModelGroup && unifiedModelPanelActive && draft.vendor !== 'orca'
    ? localProviders.find((provider) => provider.id === effectiveSourceId) ?? null
    : null;
  const { location: runLocation, routeProviderId: runLocationProviderId, borrowedCatalog: runLocationCatalog } = useProviderBorrow(runLocationProvider);
  const runLocationAppliedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!runLocationProvider || !draftInitialModel) return;
    if (runLocation === RUN_LOCATION_LOCAL) {
      runLocationAppliedRef.current = null;
      return;
    }
    const device = remoteAgentDevices?.find((candidate) => candidate.deviceId === runLocation);
    const key = `${runLocationProvider.id}:${runLocation}:${runLocationProviderId}`;
    if (!device || runLocationAppliedRef.current === key) return;
    if (!runLocationCatalog?.provider.models[dbToMakerAgentKind(draft.vendor)]?.some(model => model.id === draftInitialModel && !model.disabled)) return;
    runLocationAppliedRef.current = key;
    handleUnifiedDraftSelect({
      vendor: draft.vendor,
      providerId: runLocationProviderId ?? runLocationProvider.id,
      modelId: draftInitialModel,
      ...(draftInitialEffort ? { effort: draftInitialEffort } : {}),
      fast: effectiveFastMode,
      favoriteUid: selectedFavoriteUid,
      agentDevice: { deviceId: device.deviceId, name: device.name },
    });
  }, [runLocationProvider, runLocationProviderId, runLocationCatalog, runLocation, remoteAgentDevices, draftInitialModel, draftInitialEffort, draft.vendor,
    effectiveFastMode, selectedFavoriteUid, handleUnifiedDraftSelect]);

  const projectInfo = useProjectInfo(effectiveDeviceLinkDeviceId ?? null);
  const canCreateProject = projectInfo
    ? (projectInfo.settingsVersion ?? 0) >= 6
    : !effectiveDeviceLinkDeviceId && !effectiveRemoteHostId &&
      !!window.electronAPI?.localDb?.projectAliases?.snapshot;
  const [projectSettingsMode, setProjectSettingsMode] = useState<'create' | 'edit' | null>(null);
  const handleWorkingDirChange = useCallback(
    (dir: string | null) => {
      pendingImportRef.current = null;
      rememberDeviceTaskWorkspace(dataOwnerId, draft.deviceLinkDeviceId ?? null, {
        remoteHostId: null,
        workingDir: dir,
      });
      applyDraftTarget({
        deviceId: draft.deviceLinkDeviceId,
        deviceName: draft.deviceLinkDeviceName,
        workingDir: dir,
        explicitNoProject: dir === null,
      });
    },
    [applyDraftTarget, dataOwnerId, draft.deviceLinkDeviceId, draft.deviceLinkDeviceName],
  );
  useEffect(() => {
    pendingImportRef.current = null;
  }, [
    effectiveDeviceLinkDeviceId,
    effectiveRemoteHostId,
    draft.workingDir,
    draft.explicitNoProject,
  ]);

  useEffect(() => {
    return subscribeProjectImportCompletion((event) => {
      const pending = pendingImportRef.current;
      if (!pending || pending.id !== event.job.id || pending.deviceId !== event.deviceId) return;
      if ((effectiveDeviceLinkDeviceId ?? null) !== event.deviceId) return;
      pendingImportRef.current = null;
      handleWorkingDirChange(event.createdDirectory);
    });
  }, [effectiveDeviceLinkDeviceId, handleWorkingDirChange]);

  useEffect(() => {
    if (getDraft().extraDirs.length > 0 || getDraft().writableDirs.length > 0) {
      patchDraft({ extraDirs: [], writableDirs: [] });
    }
  }, []);

  const handleExtraDirsChange = useCallback((next: string[]) => {
    if (directoryRecoveryRef.current?.isSelecting()) return;
    patchDraft({ extraDirs: next });
  }, []);
  const handleWritableDirsChange = useCallback((next: string[]) => {
    if (directoryRecoveryRef.current?.isSelecting()) return;
    patchDraft({ writableDirs: next });
  }, []);

  const handleFolderPickerOpenChange = useCallback((open: boolean) => {
    setFolderPickerOpen(open);
    if (open) setDevicePickerOpen(false);
  }, []);

  useLayoutEffect(() => {
    if (
      !folderPickerRequest ||
      handledFolderPickerRequestRef.current === folderPickerRequest.requestId
    ) {
      return;
    }
    handledFolderPickerRequestRef.current = folderPickerRequest.requestId;
    setFolderPickerOpen(true);
    setDevicePickerOpen(false);
    navigate(`${location.pathname}${location.search}${location.hash}`, {
      replace: true,
      state: consumeNewMakerFolderPickerRequest(location.state),
    });
  }, [folderPickerRequest, location, navigate]);
  const handleDevicePickerOpenChange = useCallback(
    (open: boolean) => {
      if (open) {
        setDeviceLastUsedAt(
          mergeDeviceRecencyMaps(
            getRecentDeviceUsage(dataOwnerId),
            remoteProjectsStore.getDeviceLatestActivityAt(),
          ),
        );
        setFolderPickerOpen(false);
      }
      setDevicePickerOpen(open);
    },
    [dataOwnerId],
  );
  useEffect(
    () => () => {
      modePickerSelectionSeqRef.current += 1;
    },
    [],
  );
  useEffect(() => {
    if (!effectiveDeviceLinkDeviceId) return;
    if (!selectableDevicesLoaded) return;
    if (selectableDevices.some((d) => d.deviceId === effectiveDeviceLinkDeviceId)) return;
    log.warn('[new-maker] selected device is no longer selectable, falling back to local');
    applyDraftTarget({ deviceId: null, deviceName: null, workingDir: null });
  }, [effectiveDeviceLinkDeviceId, selectableDevices, selectableDevicesLoaded, applyDraftTarget]);

  useEffect(() => {
    if (!effectiveAgentDeviceId) return;
    if (isProviderShareAgentDeviceId(effectiveAgentDeviceId)) return;
    if (controlledModelRoute.catalogHostDeviceId) return;
    if (!selectableDevicesLoaded) return;
    if (selectableDevices.some((d) => d.deviceId === effectiveAgentDeviceId)) return;
    log.warn('[new-maker] selected agent computer is no longer selectable, running the agent here');
    if (localAlternate) {
      setAlternateModel(null);
      forgetRemoteAlternateDraftModel();
      setDlSel(null);
      return;
    }
    clearUnavailableRemoteAgentDevice(effectiveAgentDeviceId);
  }, [effectiveAgentDeviceId, controlledModelRoute.catalogHostDeviceId, selectableDevices, selectableDevicesLoaded, localAlternate, setAlternateModel, forgetRemoteAlternateDraftModel, setDlSel]);

  useEffect(() => {
    const remotePluginEngine = draft.pluginEngine;
    const remotePluginDeviceId = remotePluginEngine?.deviceId ?? null;
    if (!remotePluginEngine || !remotePluginDeviceId) return;
    if (isProviderShareAgentDeviceId(remotePluginDeviceId)) return;
    if (controlledModelRoute.catalogHostDeviceId) return;
    if (!selectableDevicesLoaded) return;
    if (selectableDevices.some((d) => d.deviceId === remotePluginDeviceId)) return;
    log.warn('[new-maker] selected plugin engine computer is no longer selectable, falling back to local');
    clearUnavailableRemotePluginEngine({
      deviceId: remotePluginDeviceId,
      providerId: remotePluginEngine.providerId,
      modelId: remotePluginEngine.modelId,
    });
  }, [
    draft.pluginEngine?.deviceId,
    draft.pluginEngine?.providerId,
    draft.pluginEngine?.modelId,
    controlledModelRoute.catalogHostDeviceId,
    selectableDevices,
    selectableDevicesLoaded,
  ]);

  const sendInFlightRef = useRef(false);
  const [sendInFlight, setSendInFlight] = useState(false);
  const markSendInFlight = useCallback((value: boolean) => {
    sendInFlightRef.current = value;
    setSendInFlight(value);
  }, []);

  directoryRecoveryContextRef.current = isDeviceLinkDraft || isRemoteProjectDraft ? null : {
    scopeId: localDraftSessionIdRef.current,
    ownerId: dataOwnerId,
    ownerGeneration: dataOwnerGeneration,
    workingDir: effectiveWorkingDir ?? null,
    writableDirs: [...effectiveWritableDirs],
    remoteHostId: effectiveRemoteHostId ?? null,
    deviceLinkDeviceId: effectiveDeviceLinkDeviceId ?? null,
    agentDeviceId: effectiveAgentDeviceId ?? null,
  };
  const [directoryRecovery] = useState(() => new DraftDirectoryRecovery(
    () => {
      const context = directoryRecoveryContextRef.current;
      return context && isDataOwnerGenerationCurrent({
        dataOwnerId: context.ownerId, generation: context.ownerGeneration,
      }) ? context : null;
    },
    async (options) => {
      const picked = await window.electronAPI.dialog.showOpenDirectory(options);
      if (picked.success && picked.path) await askRepositoryTrust(picked.path);
      return picked;
    },
  ));
  directoryRecoveryRef.current = directoryRecovery;
  const directoryRecoveryState = useSyncExternalStore(directoryRecovery.subscribe, directoryRecovery.getSnapshot);
  const directoryRecoverySelecting = directoryRecovery.isSelecting();
  useEffect(() => {
    if (directoryRecoveryState && !directoryRecovery.isCurrent(directoryRecoveryState.context)) {
      directoryRecovery.clear();
    }
  });
  useEffect(() => () => directoryRecovery.clear(), [directoryRecovery]);
  const directoryRecoveryNotice = directoryRecoveryState && directoryRecovery.isCurrent(directoryRecoveryState.context) ? (
    <DraftDirectoryRecoveryNotice
      state={directoryRecoveryState}
      goal={newGoalOpen}
      disabled={sendInFlight}
      onReselect={() => { if (!sendInFlightRef.current) void directoryRecovery.reselect(); }}
      onCancel={directoryRecovery.clear}
    />
  ) : null;

  const handleDeviceChange = useCallback(
    (deviceId: string | null, deviceName: string | null) => {
      if (sendInFlightRef.current || directoryRecoveryRef.current?.isSelecting()) return;
      if (deviceId === (effectiveDeviceLinkDeviceId ?? null)) return;
      const previousDeviceId = effectiveDeviceLinkDeviceId ?? null;
      if (effectiveWorkingDir) {
        rememberDeviceTaskWorkspace(dataOwnerId, previousDeviceId, {
          remoteHostId: previousDeviceId ? null : effectiveRemoteHostId,
          workingDir: effectiveWorkingDir,
        });
      } else if (
        draft.explicitNoProject &&
        getLastDeviceTaskWorkspace(dataOwnerId, previousDeviceId)?.workingDir != null
      ) {
        rememberDeviceTaskWorkspace(dataOwnerId, previousDeviceId, {
          remoteHostId: null,
          workingDir: null,
        });
      }
      if (deviceId) recordRecentDeviceUsage(dataOwnerId, deviceId);
      const nextWorkspace = resolveDeviceSwitchWorkspace(
        dataOwnerId,
        deviceId,
        deviceId === null ? getDefaultNewTaskWorkingDir(dataOwnerId) : null,
      );
      const workingDir = visibleWorkingDir(nextWorkspace.workingDir, deviceId, nextWorkspace.remoteHostId);
      applyDraftTarget({
        deviceId,
        deviceName,
        workingDir,
        remoteHostId: nextWorkspace.remoteHostId,
        explicitNoProject: workingDir === null,
      });
    },
    [
      dataOwnerId,
      draft.explicitNoProject,
      effectiveDeviceLinkDeviceId,
      effectiveRemoteHostId,
      effectiveWorkingDir,
      applyDraftTarget,
      visibleWorkingDir,
    ],
  );
  const handleOpenRemoteProject = useCallback((deviceId?: string) => {
    setAddRemoteProjectDeviceId(deviceId ?? null);
    setAddRemoteProjectOpen(true);
  }, []);
  const handleModePickerSelect = useCallback(
    async (path: string, source: FolderPickerSelectSource) => {
      if (sendInFlightRef.current || directoryRecoveryRef.current?.isSelecting()) return;
      const selectionSeq = ++modePickerSelectionSeqRef.current;
      if (source !== 'dialogue' && !effectiveDeviceLinkDeviceId) {
        const localProjectKey = normalizeProjectKey(path);
        if (localProjectKey?.startsWith('local:')) {
          markSendInFlight(true);
          try {
            await requestSidebarProjectRestore(localProjectKey);
            if (
              selectionSeq !== modePickerSelectionSeqRef.current ||
              (getDraft().deviceLinkDeviceId ?? null) !== null
            ) {
              return;
            }
            handleWorkingDirChange(path);
          } catch (err) {
            log.warn('[new-maker] restore selected project failed', err);
            toast.error(t('ccAgent.sidebar.selectFolderFailed'));
          } finally {
            markSendInFlight(false);
          }
          return;
        }
      }
      handleWorkingDirChange(source === 'dialogue' ? null : path);
    },
    [effectiveDeviceLinkDeviceId, handleWorkingDirChange, markSendInFlight, t],
  );

  const markWorktreeEdited = useCallback(() => {
    markDraftSelectionEdited(NEW_MAKER_DRAFT_KEY, {
      generation: dataOwnerGeneration,
      sshHostId: sshCodexDraftHostId ?? undefined,
      deviceId: catalogDeviceId ?? undefined,
      workingDir: effectiveWorkingDir ?? null,
    });
  }, [NEW_MAKER_DRAFT_KEY, dataOwnerGeneration, sshCodexDraftHostId, catalogDeviceId, effectiveWorkingDir]);

  const handleWtEnabledChange = useCallback(
    (enabled: boolean, mode?: WorktreeMode) => {
      if (sendInFlightRef.current || directoryRecoveryRef.current?.isSelecting()) return;
      markWorktreeEdited();
      if (!isDeviceLinkDraft || !enabled) setWtOneOff(null);
      setWtUseMainOnce(false);
      if (enabled) setWtExistingWorktree(null);
      const writeSeq = ++wtPreferenceWriteSeqRef.current;
      wtPreferenceAuthorityUnknownRef.current = false;
      wtPreferenceCommittedValueRef.current = null;
      wtPreferenceSavingRef.current = true;
      setWtPreferenceSaving(true);
      if (isDeviceLinkDraft && effectiveDeviceLinkDeviceId && !wtProjectKey) {
        remoteDraftRevisionRef.current += 1;
        forgetRemoteDraftDefaults(effectiveDeviceLinkDeviceId);
        wtPreferenceTransactionRef.current = {
          seq: writeSeq,
          deviceId: effectiveDeviceLinkDeviceId,
          enabled,
          status: 'writing',
        };
        const invoke = () =>
          window.electronAPI.deviceLink.invoke(
            effectiveDeviceLinkDeviceId,
            'maker:apply-new-maker-worktree-pref',
            [{ worktreeEnabled: enabled, ...(mode === 'on-demand' ? { worktreeMode: mode } : {}) }],
          );
        const write = wtPreferenceWriteChainRef.current.catch(() => undefined).then(invoke);
        wtPreferenceWriteChainRef.current = write.catch(() => undefined);
        void write
          .then(() => {
            const transaction = wtPreferenceTransactionRef.current;
            if (wtPreferenceWriteSeqRef.current !== writeSeq || transaction?.seq !== writeSeq)
              return;
            transaction.status = 'reconciling-success';
            remoteDraftRevisionRef.current += 1;
            setRemoteDraftState((previous) => ({
              status: 'loading',
              value: previous.value,
            }));
            setRemoteDraftRetryEpoch((value) => value + 1);
          })
          .catch((error) => {
            const transaction = wtPreferenceTransactionRef.current;
            if (wtPreferenceWriteSeqRef.current !== writeSeq || transaction?.seq !== writeSeq)
              return;
            if (isWorktreeBranchPreferenceChannelUnsupported(error)) {
              if (!enabled) {
                transaction.status = 'committed';
                wtPreferenceCommittedValueRef.current = false;
                setWtEnabled(false);
              } else {
                wtPreferenceTransactionRef.current = null;
                wtPreferenceSavingRef.current = false;
                setWtPreferenceSaving(false);
              }
              return;
            }
            transaction.status = 'reconciling-unknown';
            wtPreferenceAuthorityUnknownRef.current = true;
            wtPreferenceSavingRef.current = false;
            setWtPreferenceSaving(false);
            remoteDraftRevisionRef.current += 1;
            setRemoteDraftState((previous) => ({
              status: 'loading',
              value: previous.value,
            }));
            setRemoteDraftRetryEpoch((value) => value + 1);
          });
        return;
      }
      if (wtEnabled === enabled) {
        wtPreferenceCommittedValueRef.current = null;
        wtPreferenceSavingRef.current = false;
        setWtPreferenceSaving(false);
      } else {
        wtPreferenceCommittedValueRef.current = enabled;
        if (!wtProjectKey) setWtEnabled(enabled);
      }
      if (wtProjectKey) {
        setProjectWorktreePreference(wtProjectKey, enabled, mode);
      } else {
        setWorktreePreference(enabled, mode);
      }
    },
    [isDeviceLinkDraft, effectiveDeviceLinkDeviceId, wtEnabled, wtProjectKey, markWorktreeEdited],
  );
  const handleWtSourceBranchChange = useCallback(
    (sourceBranch: string) => {
      if (sendInFlightRef.current || directoryRecoveryRef.current?.isSelecting()) return;
      const normalized = sourceBranch.trim();
      const target = wtBranchTargetRef.current;
      if (!normalized || !target.baseRepo || wtBranchPreferenceLoadingRef.current) {
        return;
      }
      markWorktreeEdited();
      wtBranchCommittedValueRef.current = null;
      const branchSyncAtStart = wtBranchSyncRef.current;
      const revisionAtStart =
        branchSyncAtStart &&
        branchSyncAtStart.deviceId === target.deviceId &&
        branchSyncAtStart.baseRepo === target.baseRepo
          ? branchSyncAtStart.revision
          : -1;

      const writeSeq = ++wtBranchWriteSeqRef.current;
      wtBranchPreferenceSavingRef.current = true;
      setWtBranchPreferenceSaving(true);
      wtBranchPreferenceErrorRef.current = false;
      setWtBranchPreferenceError(false);

      const invoke = () =>
        target.deviceId
          ? window.electronAPI.deviceLink.invoke(
              target.deviceId,
              'maker:apply-new-maker-worktree-branch-pref',
              [{ baseRepo: target.baseRepo, sourceBranch: normalized }],
            )
          : window.electronAPI.applyNewMakerWorktreeBranchPreference(target.baseRepo!, normalized);
      const apply = wtBranchWriteChainRef.current.catch(() => undefined).then(invoke);
      wtBranchWriteChainRef.current = apply.catch(() => undefined);
      void apply
        .then((snapshot) => {
          if (writeSeq !== wtBranchWriteSeqRef.current) return;
          const parsedSnapshot = parseDraftWorktreeBranchSnapshot(snapshot);
          const accepted = acceptWtBranchSnapshot(target, snapshot);
          if (
            accepted &&
            parsedSnapshot!.sourceBranch === normalized &&
            parsedSnapshot!.revision > revisionAtStart
          ) {
            armWtBranchCommittedValue(normalized);
            return;
          }
          const current = wtBranchSyncRef.current;
          if (
            current?.status === 'ready' &&
            current.deviceId === target.deviceId &&
            current.baseRepo === target.baseRepo &&
            current.revision > revisionAtStart &&
            current.sourceBranch === normalized
          ) {
            armWtBranchCommittedValue(normalized);
            return;
          }
          setWtSourceBranch(normalized);
          wtBranchPreferenceErrorRef.current = true;
          setWtBranchPreferenceError(true);
        })
        .catch((error) => {
          if (writeSeq !== wtBranchWriteSeqRef.current) return;
          const current = wtBranchSyncRef.current;
          if (
            current?.status === 'ready' &&
            current.deviceId === target.deviceId &&
            current.baseRepo === target.baseRepo &&
            current.revision > revisionAtStart &&
            current.sourceBranch === normalized
          ) {
            armWtBranchCommittedValue(normalized);
            return;
          }
          if (isWorktreeBranchPreferenceChannelUnsupported(error)) {
            if (sameDraftWorktreeBranchTarget(target, wtBranchTargetRef.current)) {
              setWtSourceBranch(normalized);
              markWtBranchTargetReady(target);
              armWtBranchCommittedValue(normalized);
            }
            return;
          }
          setWtSourceBranch(normalized);
          wtBranchPreferenceErrorRef.current = true;
          setWtBranchPreferenceError(true);
        })
        .finally(() => {
          if (writeSeq !== wtBranchWriteSeqRef.current) return;
          if (wtBranchCommittedValueRef.current !== null) return;
          wtBranchPreferenceSavingRef.current = false;
          setWtBranchPreferenceSaving(false);
        });
    },
    [acceptWtBranchSnapshot, armWtBranchCommittedValue, markWtBranchTargetReady, markWorktreeEdited],
  );
  const handleWtBaseRepoChange = useCallback(
    (baseRepo: string | null) => {
      const nextTarget: DraftWorktreeBranchTarget = {
        deviceId: effectiveDeviceLinkDeviceId ?? null,
        baseRepo,
      };
      if (
        wtBaseRepo === baseRepo &&
        sameDraftWorktreeBranchTarget(nextTarget, wtBranchTargetRef.current)
      )
        return;
      wtBranchReadSeqRef.current += 1;
      wtBranchWriteSeqRef.current += 1;
      wtBranchCommittedValueRef.current = null;
      wtBranchPreferenceSavingRef.current = false;
      setWtBranchPreferenceSaving(false);
      wtBranchTargetRef.current = nextTarget;
      wtBranchSyncRef.current = null;
      setWtBranchSync(null);
      wtBranchPreferenceErrorRef.current = false;
      setWtBranchPreferenceError(false);
      setWtSourceBranch('');
      setWtOneOff(null);
      setWtExistingWorktree(null);
      setWtUseMainOnce(false);
      setWtBaseRepo(baseRepo);
    },
    [effectiveDeviceLinkDeviceId, wtBaseRepo],
  );
  useEffect(() => {
    setWtOneOff(null);
    setWtExistingWorktree(null);
    setWtUseMainOnce(false);
  }, [effectiveWorkingDir, effectiveDeviceLinkDeviceId, effectiveRemoteHostId, dataOwnerId]);
  const handleWtRecoveryKeyDiscardSupportChange = useCallback((supported: boolean | null) => {
    setWtSupportsRecoveryKeyDiscard(supported);
  }, []);
  const handleWtConfirmedIneligibleChange = useCallback((confirmed: boolean | null) => {
    setWtConfirmedIneligible(confirmed);
  }, []);
  const handleWtNameChange = useCallback((name: string) => {
    setWtName(name);
  }, []);

  const handleWtEnableOneOff = useCallback((branch?: string) => {
    markWorktreeEdited();
    setWtExistingWorktree(null);
    setWtOneOff({ sourceBranch: (branch ?? '').trim() });
  }, [markWorktreeEdited]);
  const handleWtCancelOneOff = useCallback(() => {
    markWorktreeEdited();
    setWtOneOff(null);
  }, [markWorktreeEdited]);
  const handleWtPromoteOneOff = useCallback(() => {
    const branch = wtOneOff?.sourceBranch?.trim();
    setWtUseMainOnce(false);
    setWtExistingWorktree(null);
    if (branch) handleWtSourceBranchChange(branch);
    handleWtEnabledChange(true);
    if (!isDeviceLinkDraft) setWtOneOff(null);
  }, [wtOneOff, isDeviceLinkDraft, handleWtSourceBranchChange, handleWtEnabledChange]);
  const handleWtSelectExistingWorktree = useCallback((wt: SelectedExistingWorktree | null) => {
    markWorktreeEdited();
    setWtExistingWorktree(wt);
    if (wt) {
      setWtOneOff(null);
    }
  }, [markWorktreeEdited]);
  const handleWtReturnToMain = useCallback(() => {
    markWorktreeEdited();
    setWtExistingWorktree(null);
    setWtOneOff(null);
    setWtUseMainOnce(true);
  }, [markWorktreeEdited]);

  const wtEffectiveSourceBranch =
    wtSourceBranch ||
    (wtDefaultSource?.baseRepo === wtBaseRepo &&
    wtDefaultSource?.deviceId === (effectiveDeviceLinkDeviceId ?? null)
      ? wtDefaultSource.sourceBranch
      : '');
  const wtSourceReady = wtBranchPreferenceReady && !!wtEffectiveSourceBranch;
  const resolveDetectedProjectWorktreeMode = useCallback(
    (baseRepo: string, supportsOnDemand: boolean) => {
      const latestDraft = getDraft();
      const { projectKey, mode: detectedMode } = resolveDraftWorktreeTarget(
        latestDraft, effectiveWorkingDir, baseRepo, effectiveDeviceLinkDeviceId,
      );
      const mode = detectedMode ?? remoteDraftState.value?.worktreeMode;
      const enabled = detectedMode === undefined
        ? wtRef.current.enabled
        : Boolean(projectKey && detectedMode !== 'main') && !wtUseMainOnce;
      const canDefer =
        supportsOnDemand &&
        !effectiveAgentDeviceId &&
        !activePluginEngine &&
        !effectiveCollab.enabled &&
        latestDraft.vendor !== 'orca';
      return {
        enabled: wtOneOff !== null || enabled,
        onDemand:
          canDefer &&
          mode === 'on-demand' &&
          !wtOneOff &&
          !wtExistingWorktree &&
          !wtUseMainOnce,
      };
    },
    [
      effectiveWorkingDir,
      effectiveDeviceLinkDeviceId,
      remoteDraftState.value?.worktreeMode,
      effectiveAgentDeviceId,
      activePluginEngine,
      effectiveCollab.enabled,
      wtOneOff,
      wtExistingWorktree,
      wtUseMainOnce,
    ],
  );
  const draftLeadWorktreePath = wtExistingWorktree?.path;
  const localTeamLeadProject = useMemo(() => ({
    workingDir: effectiveWorkingDir,
    worktreePath: draftLeadWorktreePath,
    projects: projectPickerOptions,
  }), [effectiveWorkingDir, draftLeadWorktreePath, projectPickerOptions]);

  const wtRef = useRef({
    enabled: effectiveWtEnabledForDraft,
    onDemand: wtOnDemand,
    oneOff: wtOneOff !== null && !wtExistingWorktree,
    existingWorktreePath: wtExistingWorktree?.path ?? null,
    existingWorktreeBranch: wtExistingWorktree?.branch ?? null,
    name: wtName,
    sparseProfile: wtSparseProfile,
    sourceBranch: wtOneOff?.sourceBranch?.trim() || wtEffectiveSourceBranch,
    baseRepo: wtBaseRepo,
    supportsRecoveryKeyDiscard: wtSupportsRecoveryKeyDiscard,
    confirmedIneligible: wtConfirmedIneligible,
    branchPreferenceReady: wtOneOff?.sourceBranch?.trim() ? true : wtSourceReady,
    branchPreferenceSaving: wtBranchPreferenceSaving,
    preferenceSaving: wtPreferenceSaving,
  });
  wtRef.current = {
    enabled: effectiveWtEnabledForDraft,
    onDemand: wtOnDemand,
    oneOff: wtOneOff !== null && !wtExistingWorktree,
    existingWorktreePath: wtExistingWorktree?.path ?? null,
    existingWorktreeBranch: wtExistingWorktree?.branch ?? null,
    name: wtName,
    sparseProfile: wtSparseProfile,
    sourceBranch: wtOneOff?.sourceBranch?.trim() || wtEffectiveSourceBranch,
    baseRepo: wtBaseRepo,
    supportsRecoveryKeyDiscard: wtSupportsRecoveryKeyDiscard,
    confirmedIneligible: wtConfirmedIneligible,
    branchPreferenceReady: wtOneOff?.sourceBranch?.trim() ? true : wtSourceReady,
    branchPreferenceSaving: wtBranchPreferenceSaving,
    preferenceSaving: wtPreferenceSaving,
  };

  const sendWithPluginEngine = useCallback(
    async (
      selection: ActivePluginEngine,
      message: string,
      permissionMode: PermissionMode,
      files?: AttachedFile[],
      mentions?: MentionedResource[],
      opts?: {
        quotesEncoded?: boolean;
        agentReferences?: AgentInputReference[];
        voiceDictation?: boolean;
        pastedTextRanges?: PastedTextRange[];
        slashCommandRanges?: SlashCommandRange[];
        recoveryDraftDoc?: JSONContent;
        onAccepted?: () => void;
      },
    ): Promise<boolean> => {
      if (!window.electronAPI?.hostClientMode && matchNavigationCommandName(message)) {
        markSendInFlight(true);
        void (async () => {
          try {
            await tryHandleNavigationCommand(message, { navigate, t });
          } finally {
            markSendInFlight(false);
          }
        })();
        return false;
      }
      let selectedWorktree = { ...wtRef.current };
      const selectedWorkingDir = newTaskTargetWorkingDir(
        (effectiveWorkingDir && !effectiveRemoteHostId
          ? selectedWorktree.existingWorktreePath
          : null) || effectiveWorkingDir || '',
        effectiveRemoteHostId ?? effectiveDeviceLinkDeviceId ?? null,
      ) || undefined;
      let wantsWorktree =
        !!selectedWorkingDir && selectedWorktree.enabled && selectedWorktree.confirmedIneligible !== true;
      if (wantsWorktree && effectiveRemoteHostId) {
        toast.error(t('newChat.pluginEngines.unavailable'));
        return false;
      }
      if (selectedWorktree.confirmedIneligible !== true && (
        wtCheckoutBusyRef.current || wtPreferenceSavingRef.current ||
        wtPreferenceAuthorityUnknownRef.current || wtBranchPreferenceSavingRef.current
      )) {
        toast.warning(t('ccAgent.draft.deviceStillLoading'));
        return false;
      }
      const engineDataOwnerAtSend = getDataOwnerGeneration();
      const submittingPage = activeDraftPage.current;
      const isCurrentDataOwner = () =>
        engineDataOwnerAtSend.dataOwnerId === dataOwnerId &&
        isDataOwnerGenerationCurrent(engineDataOwnerAtSend);
      let resolvedDisplayedBranch: string | null | undefined;
      if (wantsWorktree && !selectedWorktree.baseRepo && selectedWorktree.confirmedIneligible === null) {
        markSendInFlight(true);
        try {
          const resolved = await resolveDraftWorktreeBeforeSend({
            workingDir: selectedWorkingDir,
            deviceId: isDeviceLinkDraft ? effectiveDeviceLinkDeviceId : undefined,
            worktree: selectedWorktree,
            detectView: wtDetectViewRef.current,
            resolveProjectMode: resolveDetectedProjectWorktreeMode,
            isCurrent: () =>
              isCurrentDataOwner() &&
              submittingPage !== null &&
              activeDraftPage.current === submittingPage,
          });
          if (resolved.cancelled) return false;
          if (!resolved.ok) {
            toast.error(t(resolved.errorKey));
            return false;
          }
          selectedWorktree = resolved.worktree;
          resolvedDisplayedBranch = resolved.displayedBranch;
        } finally {
          markSendInFlight(false);
        }
        wantsWorktree =
          !!selectedWorkingDir && selectedWorktree.enabled && selectedWorktree.confirmedIneligible !== true;
        if (selectedWorktree.confirmedIneligible !== true && (
          wtCheckoutBusyRef.current || wtPreferenceSavingRef.current ||
          wtPreferenceAuthorityUnknownRef.current || wtBranchPreferenceSavingRef.current
        )) {
          toast.warning(t('ccAgent.draft.deviceStillLoading'));
          return false;
        }
      }
      const baseRepo = wantsWorktree ? selectedWorktree.baseRepo : null;
      const sourceBranch = wantsWorktree ? selectedWorktree.sourceBranch.trim() : '';
      if (wantsWorktree) {
        if (!baseRepo) {
          toast.error(t('ccAgent.draft.worktreeMissingRepo'));
          return false;
        }
        if (
          !selectedWorktree.branchPreferenceReady || !sourceBranch || selectedWorktree.sparseProfile === undefined ||
          (isDeviceLinkDraft && selectedWorktree.supportsRecoveryKeyDiscard !== true)
        ) {
          toast.error(t('ccAgent.draft.deviceStillLoading'));
          return false;
        }
      }
      const stillOnSubmittingPage = () => submittingPage !== null && activeDraftPage.current === submittingPage;
      const submission = captureNewTaskDraftSubmission(NEW_MAKER_DRAFT_KEY, isCurrentDataOwner, () => {
        clearComposerDraftAndNotify(NEW_MAKER_DRAFT_KEY, { reason: 'sent' });
        if (stillOnSubmittingPage()) attachmentState.clearFiles();
      });
      const sourceDraft = submission.draft;
      const shouldRememberPermission =
        !isDeviceLinkDraft && sourceDraft?.permissionModeOverride !== undefined;
      const targetDraft = getDraft();
      const createFields = pluginEngineSessionCreateFields(selection);
      const enginePermissionMode = pluginEnginePermissionMode(permissionMode, selection.engine);
      const remoteDeviceId = isDeviceLinkDraft ? effectiveDeviceLinkDeviceId : undefined;
      const shouldRememberRemotePermission = Boolean(
        remoteDeviceId && remoteDraftPermissionForDevice !== null,
      );
      const remoteStoredPermission =
        remoteDraftState.value?.selectedPluginEngine?.permissionMode ?? remoteDraftState.value?.permissionMode;
      const remoteDeviceName = remoteDeviceId
        ? deviceDisplayName(remoteDeviceId, effectiveDeviceLinkDeviceName)
        : '';
      const engineSelectionAtSend: PluginEngineSelection = {
        providerId: selection.engine.providerId,
        ...(selection.engine.deviceId ? { deviceId: selection.engine.deviceId } : {}),
        modelId: selection.modelId,
        ...pluginEngineConfigFields({ effort: selection.effort ?? undefined, fastMode: selection.fastMode }),
        permissionMode: enginePermissionMode,
      };
      clearPendingLocalWorkdirModelRestore({ keepRestoredOverlay: true });
      markSendInFlight(true);
      let optimisticTitleSessionId: string | null = null;
      let remoteOptimisticTitleSessionId: string | null = null;
      let markedStartingSessionId: string | null = null;
      let pendingWorkspaceToken: PendingCreatedTaskWorkspaceToken | null = null;
      let failedPreview: ((failureMessage?: string) => void) | undefined;
      void (async () => {
        try {
          if (remoteDeviceId && !isCurrentDataOwner()) return;
          const branchView = wtCheckoutBranchViewRef.current;
          const baseWorkingDir = newTaskTargetWorkingDir(
            effectiveWorkingDir ?? '', effectiveRemoteHostId ?? effectiveDeviceLinkDeviceId ?? null,
          ) || undefined;
          const displayedBranch =
            branchView?.cwd === baseWorkingDir &&
            branchView?.deviceId === (remoteDeviceId ?? null)
              ? branchView.displayedBranch
              : undefined;
          const branchError = await checkDraftBranchBeforeStart({
            workingDir: selectedWorkingDir,
            deviceId: remoteDeviceId,
            ssh: false,
            worktree: selectedWorktree,
            displayedBranch: displayedBranch !== undefined ? displayedBranch : resolvedDisplayedBranch,
          });
          if (!isCurrentDataOwner()) return;
          if (branchError) {
            if (typeof branchError === 'object') {
              if (selectedWorktree.existingWorktreePath) {
                setWtExistingWorktree((current) => current && current.path === selectedWorktree.existingWorktreePath
                  && current.branch === selectedWorktree.existingWorktreeBranch
                  ? { ...current, branch: branchError.branch } : current);
              }
              branchView?.refresh();
              toast.error(t(branchError.code, { branch: branchError.branch }));
            } else {
              toast.error(t(branchError));
            }
            return;
          }
          if (remoteDeviceId || baseRepo) {
            const previewStore = remoteDeviceId ? remoteProjectsStore : sessionsStore;
            if (remoteDeviceId && !window.electronAPI?.deviceLink?.invoke) {
              throw new Error('deviceLink bridge unavailable in renderer');
            }
            const createArgs = resolveDeviceLinkSubmission({
              agentKind: persistedAgentKind,
              workingDir: selectedWorkingDir,
              candidate: {
                model: createFields.model,
                effort: createFields.effort || null,
                permissionMode: enginePermissionMode,
                fastMode: createFields.fastMode,
                providerId: createFields.providerId,
              },
              deviceProviders: NO_PROVIDERS,
              capabilityAgentKind,
              pluginEngine: {
                providerId: createFields.providerId,
                model: createFields.model,
                effort: createFields.effort,
                fastMode: createFields.fastMode,
                permissionMode: enginePermissionMode,
                ...(createFields.agentDeviceId ? { agentDeviceId: createFields.agentDeviceId } : {}),
              },
            });
            const retryId = wantsWorktree || !remoteDeviceId
              ? undefined
              : remoteCreationRetryId(NEW_MAKER_DRAFT_KEY, remoteDeviceId, createArgs);
            const presetSessionId = retryId ?? (
              !remoteDeviceId && effectiveWritableDirs.length > 0
                ? localDraftSessionIdRef.current
                : makeDraftSessionId()
            );
            createArgs.id = presetSessionId;
            const nowIso = new Date().toISOString();
            const firstMessageIdentity = { clientId: makeDraftSessionId(), createdAt: nowIso };
            const title = optimisticFirstMessageTitle(message, files, mentions, opts, {
              image: t('ccAgent.autoTitle.image'),
              file: t('ccAgent.autoTitle.file'),
            });
            const submittedDraft = {
              text: opts?.recoveryDraftDoc ?? sourceDraft?.text ?? plainTextToTiptapDoc(message),
              attachments: excludeCommentScreenshots(files, sourceDraft?.browserComments ?? []),
              browserComments: sourceDraft?.browserComments ?? [],
            };
            if (!isCurrentDataOwner()) return;
            const previewMessage = {
              ...firstMessageIdentity, role: 'user' as const, content: message,
              quotesEncoded: opts?.quotesEncoded, agentReferences: opts?.agentReferences,
              pastedTextRanges: opts?.pastedTextRanges, slashCommandRanges: opts?.slashCommandRanges,
            };
            if (remoteDeviceId) {
              await previewRemoteCreation({
                deviceId: remoteDeviceId, deviceName: remoteDeviceName, remoteSessionId: presetSessionId,
                createArgs, workDir: selectedWorkingDir, nowIso, logTag: 'draft send plugin engine',
                ...(mentions?.length ? { mentions } : {}),
                ...(wantsWorktree && selectedWorkingDir
                  ? {
                      worktree: {
                        enabled: true,
                        workingDir: selectedWorkingDir,
                        ...(baseRepo ? { baseRepo } : {}),
                        ...(sourceBranch ? { sourceBranch } : {}),
                        ...(selectedWorktree.name ? { name: selectedWorktree.name } : {}),
                        ...(selectedWorktree.sparseProfile ? { sparseProfile: selectedWorktree.sparseProfile } : {}),
                        recoveryKey: presetSessionId,
                        ...(selectedWorktree.supportsRecoveryKeyDiscard === true
                          ? { supportsRecoveryKeyDiscard: true }
                          : {}),
                      },
                    }
                  : {}),
              }, title, previewMessage, files);
              if (!isCurrentDataOwner()) return;
              remoteOptimisticTitleSessionId = presetSessionId;
            } else {
              sessionsStore.setCreationPreview(buildTaskCreationPreview(
                presetSessionId, undefined, createArgs, nowIso, title, previewMessage, files, 'worktree',
              ));
              worktreeCreationStore.set(presetSessionId, {
                status: 'creating',
                name: selectedWorktree.name.trim(),
              });
              markSessionStarting(presetSessionId);
            }
            markedStartingSessionId = presetSessionId;
            let recoveredFiles = files;
            const attachmentCopy = rehomeDraftAttachments(files, presetSessionId, {
              draftKey: NEW_MAKER_DRAFT_KEY,
              onCopied: (copied) => {
                recoveredFiles = copied;
                if (isCurrentDataOwner()) updateRemoteCreationAttachments(presetSessionId, copied, previewStore);
              },
            }).catch(() => files);
            const recoveryFragment = () => {
              const browserComments = rewriteBrowserCommentsFromRehomedFiles(
                submittedDraft.browserComments,
                recoveredFiles,
              );
              return {
                ...submittedDraft,
                clientId: firstMessageIdentity.clientId,
                attachments: excludeCommentScreenshots(recoveredFiles, browserComments),
                browserComments,
                ...(opts?.voiceDictation ? { voiceDictation: true } : {}),
              };
            };
            failedPreview = (failureMessage) => {
              if (!isCurrentDataOwner()) return;
              const preview = previewStore.getCreationPreview(presetSessionId);
              if (!preview) return;
              clearSessionStarting(presetSessionId);
              if (remoteDeviceId) {
                remoteProjectsStore.clearPendingTitlePreview(presetSessionId);
                remoteProjectsStore.clearPendingFirstSend(presetSessionId);
              } else {
                worktreeCreationStore.clear(presetSessionId);
              }
              const editAfterFailure = async () => {
                const editingRoute = getCurrentRoutePath();
                await attachmentCopy;
                if (
                  getCurrentRoutePath() !== editingRoute ||
                  !isCurrentDataOwner() ||
                  !previewStore.getCreationPreview(presetSessionId)
                ) {
                  return;
                }
                if (remoteDeviceId && !wantsWorktree) rememberRemoteCreationRetry(presetSessionId, remoteDeviceId, createArgs);
                const recoveredKey = `remote-create-draft-${presetSessionId}`;
                flushDraft(presetSessionId);
                const followup = getComposerDraft(presetSessionId);
                if (followup) saveComposerDraft(recoveredKey, followup);
                restoreRemoteOptimisticDraft(recoveredKey, {
                  ...recoveryFragment(), suggestionRecovery: submission.suggestionRecovery,
                });
                if (!remoteDeviceId && shouldRememberPermission) {
                  setDraftPermissionOverride(recoveredKey, enginePermissionMode);
                }
                clearComposerDraftAndNotify(presetSessionId, { reason: 'sent' });
                patchDraft({
                  workingDir: targetDraft.workingDir,
                  explicitNoProject: targetDraft.explicitNoProject,
                  deviceLinkDeviceId: targetDraft.deviceLinkDeviceId,
                  deviceLinkDeviceName: targetDraft.deviceLinkDeviceName,
                  remoteHostId: targetDraft.remoteHostId,
                  agentDeviceId: targetDraft.agentDeviceId,
                  agentDeviceName: targetDraft.agentDeviceName,
                  ...(!remoteDeviceId ? {
                    pluginEngine: engineSelectionAtSend,
                    sourcePinned: targetDraft.sourcePinned,
                    pluginEngineSourcePinned: targetDraft.pluginEngineSourcePinned,
                  } : {}),
                  extraDirs: targetDraft.extraDirs,
                  writableDirs: targetDraft.writableDirs,
                  vendor: targetDraft.vendor,
                  collab: targetDraft.collab,
                });
                previewStore.clearCreationPreview(presetSessionId);
                navigate('/cc-agent/new', {
                  replace: true,
                  state: {
                    remoteCreationRecoveryId: presetSessionId,
                    ...(remoteDeviceId ? {
                      remotePluginEngineSelection: { deviceId: remoteDeviceId, selection: engineSelectionAtSend },
                      remoteModelGroupSelection: { deviceId: remoteDeviceId, selection: dlModelGroup },
                      ...(shouldRememberRemotePermission
                        ? { remotePermissionSelection: { deviceId: remoteDeviceId, permissionMode: enginePermissionMode } }
                        : {}),
                    } : {}),
                  },
                });
              };
              previewStore.setCreationPreview({
                ...preview, editAfterFailure, ...(failureMessage !== undefined && { failureMessage }),
              });
            };
            submission.clearIfUnchanged();
            if (stillOnSubmittingPage()) {
              setAlternateModel(null);
              setRemoteDraftPluginEngine(null);
              setRemoteDraftModelGroup(null);
              pendingWorkspaceToken = beginPendingCreatedWorkspace();
              resetDraftWorkspaceAfterSend();
              navigate(`/cc-agent/${presetSessionId}`, { replace: true, flushSync: true });
            }
            if (!remoteDeviceId) {
              let session: Awaited<ReturnType<typeof createSessionRow>> = null;
              try {
                let name = selectedWorktree.name.trim();
                if (!baseRepo) throw new Error('Missing worktree repository');
                if (!name) {
                  const suggested = await window.electronAPI.worktreeSuggestName({ baseRepo });
                  name = suggested.name?.trim() || `auto-${Date.now().toString(36).slice(-6)}`;
                }
                if (!isCurrentDataOwner()) return;
                name = await resolveTaskWorktreeName(message, name);
                if (!isCurrentDataOwner()) return;
                worktreeCreationStore.set(presetSessionId, { status: 'creating', name });
                session = await createSessionRow({
                  id: presetSessionId, ...createFields, permissionMode: enginePermissionMode,
                  fastMode: createFields.fastMode, planModeEnabled: false, workingDir: baseRepo, workspaceKind: 'project',
                  localPluginWorktree: {
                    name,
                    sourceBranch,
                    ...(selectedWorkingDir !== baseRepo ? { sourceDir: selectedWorkingDir } : {}),
                    ...(selectedWorktree.sparseProfile ? { sparseProfile: selectedWorktree.sparseProfile } : {}),
                  }, extraDirs: effectiveExtraDirs, writableDirs: effectiveWritableDirs,
                }, error => { createSessionErrorRef.current = error; });
              } finally {
                worktreeCreationStore.clear(presetSessionId);
              }
              if (!isCurrentDataOwner()) return;
              if (!session || session.id !== presetSessionId || !session.worktreePath || session.worktreePath !== session.workingDir) {
                failedPreview();
                toastCreateSessionFailed();
                return;
              }
              rememberCreatedWorkspace();
              if (shouldRememberPermission) setDraftPermissionMode(enginePermissionMode);
              failedPreview = () => {
                if (!isCurrentDataOwner()) return;
                flushDraft(session.id);
                restoreRemoteOptimisticDraft(session.id, recoveryFragment());
                sessionsStore.clearCreationPreview(session.id);
                emitAutoTitlePreviewCleared(session.id);
                clearSessionStarting(session.id);
              };
              if (title) emitAutoTitlePreview(session.id, title);
              sessionsStore.patchLocal(session.id, { userSendAt: nowIso, updatedAt: nowIso });
              void refreshWorktreeForSession(session.id);
              makerChatStore.setSessionRuntime(session.id, {
                fastMode: createFields.fastMode, planModeEnabled: false, remoteHostId: null, sessionProviderId: createFields.providerId,
              });
              const readyFiles = await attachmentCopy;
              if (!isCurrentDataOwner()) return;
              const accepted = await makerChatStore.sendMessage(session.id, message, createFields.model, '',
                enginePermissionMode, session.workingDir, readyFiles, mentions, {
                  firstMessageIdentity, quotesEncoded: opts?.quotesEncoded, agentReferences: opts?.agentReferences,
                  pastedTextRanges: opts?.pastedTextRanges, slashCommandRanges: opts?.slashCommandRanges,
                  ...(opts?.voiceDictation ? { voiceDictation: true } : {}),
                });
              if (!isCurrentDataOwner()) return;
              if (accepted) {
                sessionsStore.clearCreationPreview(session.id);
                opts?.onAccepted?.();
              } else failedPreview();
              return;
            }
            const invokeRemote = async (channel: string, args: unknown[]) => {
              if (!isCurrentDataOwner()) {
                throw new RemotePrecreatedWorktreeOwnerChangedError();
              }
              const result = await window.electronAPI.deviceLink.invoke(remoteDeviceId, channel, args);
              if (!isCurrentDataOwner()) {
                throw new RemotePrecreatedWorktreeOwnerChangedError();
              }
              return result;
            };
            let precreatedWorktree: { path: string; recoveryKey: string; createdAt: number } | undefined;
            let created: { sessionId: string; workDir?: string };
            try {
              if (wantsWorktree && baseRepo && selectedWorktree.supportsRecoveryKeyDiscard === true) {
                const ownerAtSend = engineDataOwnerAtSend.dataOwnerId;
                const precreated = await precreateRemoteDraftWorktree({
                  deviceId: remoteDeviceId,
                  deviceName: remoteDeviceName,
                  sessionId: presetSessionId,
                  dataOwnerId: ownerAtSend,
                  baseRepo,
                  name: selectedWorktree.name,
                  sourceBranch,
                  ...(selectedWorktree.sparseProfile ? { sparseProfile: selectedWorktree.sparseProfile } : {}),
                  resolveName: (name) => resolveTaskWorktreeName(message, name),
                  makeRecoveryKey: makeDraftSessionId,
                  invoke: invokeRemote,
                  isCurrent: isCurrentDataOwner,
                  progress: makeRemoteWorktreeProgress(),
                });
                if (!precreated.ok) {
                  showWorktreeError(precreated.error);
                  failedPreview();
                  return;
                }
                precreatedWorktree = precreated;
                createArgs.workingDir = precreated.path;
                updateRemoteCreationPrecreatedWorktree(presetSessionId, {
                  createdPath: precreated.path,
                  recoveryKey: precreated.recoveryKey,
                  createdAt: precreated.createdAt,
                  createArgs,
                });
              }
              if (!remoteProjectsStore.getCreationPreview(presetSessionId)) return;
              created = precreatedWorktree
                ? {
                    sessionId: await createRemoteSessionWithPrecreatedWorktree({
                      deviceId: remoteDeviceId,
                      deviceName: remoteDeviceName,
                      sessionId: presetSessionId,
                      path: precreatedWorktree.path,
                      recoveryKey: precreatedWorktree.recoveryKey,
                      ...(engineDataOwnerAtSend.dataOwnerId ? { dataOwnerId: engineDataOwnerAtSend.dataOwnerId } : {}),
                      createdAt: precreatedWorktree.createdAt,
                      createArgs,
                      invoke: invokeRemote,
                      isCurrent: isCurrentDataOwner,
                    }),
                    workDir: precreatedWorktree.path,
                  }
                : await createRemoteSessionForPreview(
                    createArgs,
                    presetSessionId,
                    invokeRemote,
                    !!retryId,
                  );
            } finally {
              if (precreatedWorktree) {
                releaseActiveRemotePrecreatedWorktree({
                  deviceId: remoteDeviceId,
                  sessionId: presetSessionId,
                  ...(engineDataOwnerAtSend.dataOwnerId ? { dataOwnerId: engineDataOwnerAtSend.dataOwnerId } : {}),
                });
              }
            }
            const remoteSessionId = created.sessionId;
            if (!isCurrentDataOwner()) {
              throw new RemotePrecreatedWorktreeOwnerChangedError();
            }
            if (!remoteProjectsStore.getCreationPreview(presetSessionId)) return;
            rememberCreatedWorkspace();
            rememberRemotePermission(
              remoteDeviceId,
              enginePermissionMode,
              shouldRememberRemotePermission,
              remoteStoredPermission,
            );
            const remoteSendWorkingDir = created.workDir ?? selectedWorkingDir;
            const remoteDirectSend = !!remoteSendWorkingDir;
            commitRemoteSessionHandoff({
              deviceId: remoteDeviceId,
              deviceName: remoteDeviceName,
              remoteSessionId,
              workDir: created.workDir,
              createArgs,
              nowIso,
              logTag: 'draft send plugin engine',
              markFirstSend: remoteDirectSend,
            });
            rememberRecoverableHandoff(remoteSessionId, 'message', message);
            markedStartingSessionId = remoteSessionId;
            failedPreview = () => {
              if (!isCurrentDataOwner()) return;
              restoreRemoteOptimisticDraft(remoteSessionId, recoveryFragment());
              remoteProjectsStore.clearCreationPreview(remoteSessionId);
              void deliverRecoverableHandoff(remoteSessionId, () => true);
            };
            const rehydratedFiles = await attachmentCopy;
            if (!isCurrentDataOwner()) {
              throw new RemotePrecreatedWorktreeOwnerChangedError();
            }
            if (!remoteProjectsStore.getCreationPreview(remoteSessionId)) return;
            if (remoteDirectSend && remoteSendWorkingDir) {
              makerChatStore.setSessionRuntime(remoteSessionId, {
                fastMode: createFields.fastMode,
                planModeEnabled: false,
                sessionProviderId: createFields.providerId,
              });
              const accepted = await deliverRecoverableHandoff(remoteSessionId, () =>
                makerChatStore.sendMessage(
                  remoteSessionId,
                  message,
                  createArgs.model,
                  createArgs.effort,
                  createArgs.permissionMode,
                  remoteSendWorkingDir,
                  rehydratedFiles,
                  mentions,
                  {
                    ...(opts?.quotesEncoded ? { quotesEncoded: true } : {}),
                    ...(opts?.voiceDictation ? { voiceDictation: true } : {}),
                    ...(opts?.agentReferences?.length ? { agentReferences: opts.agentReferences } : {}),
                    ...(opts?.pastedTextRanges?.length ? { pastedTextRanges: opts.pastedTextRanges } : {}),
                    ...(opts?.slashCommandRanges !== undefined
                      ? { slashCommandRanges: opts.slashCommandRanges }
                      : {}),
                    firstMessageIdentity,
                    beforeEnqueue: async () => {
                      try {
                        await ensureActiveRemoteSessionSubscription(remoteDeviceId, remoteSessionId);
                      } catch (err) {
                        log.warn('[draft send plugin engine] subscribe before remote first send failed', err);
                      }
                      return true;
                    },
                    onRemoteOptimisticFailure: (clientId) => {
                      restoreRemoteOptimisticDraft(remoteSessionId, { ...recoveryFragment(), clientId });
                      remoteProjectsStore.clearPendingTitlePreview(remoteSessionId);
                      remoteProjectsStore.clearPendingFirstSend(remoteSessionId);
                    },
                  },
                ),
              ).catch((err: unknown) => {
                log.warn('[draft send plugin engine] remote first send threw; handing off to SessionView', err);
                return false;
              });
              if (!isCurrentDataOwner() || !remoteProjectsStore.getCreationPreview(remoteSessionId)) return;
              if (accepted) {
                remoteProjectsStore.clearCreationPreview(remoteSessionId);
                opts?.onAccepted?.();
                return;
              }
              remoteProjectsStore.clearPendingFirstSend(remoteSessionId);
            }
            setPending(remoteSessionId, {
              text: message,
              files: rehydratedFiles,
              mentions,
              ...(opts?.quotesEncoded ? { quotesEncoded: true } : {}),
              ...(opts?.voiceDictation ? { voiceDictation: true } : {}),
              ...(opts?.agentReferences?.length ? { agentReferences: opts.agentReferences } : {}),
              ...(opts?.pastedTextRanges?.length ? { pastedTextRanges: opts.pastedTextRanges } : {}),
              ...(opts?.slashCommandRanges !== undefined ? { slashCommandRanges: opts.slashCommandRanges } : {}),
            });
            opts?.onAccepted?.();
            const pendingPreview = remoteProjectsStore.getCreationPreview(remoteSessionId);
            if (pendingPreview) remoteProjectsStore.setCreationPreview({ ...pendingPreview, handedOff: true });
            return;
          }
          const sessionId = prepareProvisionalDraftForSend(
            {
              id: localDraftSessionIdRef.current,
              agentKind: 'acp',
              model: createFields.model,
              effort: createFields.effort,
              permissionMode: enginePermissionMode,
              fastMode: createFields.fastMode,
              planModeEnabled: false,
              workingDir: selectedWorkingDir,
              workspaceKind: selectedWorkingDir ? 'project' : 'dialogue',
              extraDirs: effectiveExtraDirs,
              writableDirs: effectiveWritableDirs,
              agentDeviceId: createFields.agentDeviceId,
              providerId: createFields.providerId,
            },
            makeDraftSessionId,
          );
          const optimisticTitle = optimisticFirstMessageTitle(message, files, mentions, opts, {
            image: t('ccAgent.autoTitle.image'),
            file: t('ccAgent.autoTitle.file'),
          });
          if (optimisticTitle) {
            emitAutoTitlePreview(sessionId, optimisticTitle);
            optimisticTitleSessionId = sessionId;
          }
          if (effectiveWritableDirs.length === 0) {
            const nowIso = new Date().toISOString();
            const firstMessageIdentity = { clientId: makeDraftSessionId(), createdAt: nowIso };
            const submittedDraft = {
              text: opts?.recoveryDraftDoc ?? sourceDraft?.text ?? plainTextToTiptapDoc(message),
              attachments: excludeCommentScreenshots(files, sourceDraft?.browserComments ?? []),
              browserComments: sourceDraft?.browserComments ?? [],
            };
            const previewArgs = {
              agentKind: 'acp' as const,
              id: sessionId,
              ...(selectedWorkingDir ? { workingDir: selectedWorkingDir } : {}),
              workspaceKind: (selectedWorkingDir ? 'project' : 'dialogue') as 'project' | 'dialogue',
              model: createFields.model,
              effort: (createFields.effort || '') as Effort | '',
              permissionMode: enginePermissionMode,
              fastMode: createFields.fastMode,
              ...(effectiveExtraDirs.length > 0 ? { extraDirs: effectiveExtraDirs } : {}),
              ...(createFields.providerId ? { providerId: createFields.providerId } : {}),
              ...(createFields.agentDeviceId ? { agentDeviceId: createFields.agentDeviceId } : {}),
            };
            const previewMessage = {
              ...firstMessageIdentity,
              role: 'user' as const,
              content: message,
              quotesEncoded: opts?.quotesEncoded,
              agentReferences: opts?.agentReferences,
              pastedTextRanges: opts?.pastedTextRanges,
              slashCommandRanges: opts?.slashCommandRanges,
            };
            sessionsStore.setCreationPreview(
              buildTaskCreationPreview(
                sessionId,
                selectedWorkingDir,
                previewArgs,
                nowIso,
                optimisticTitle,
                previewMessage,
                files,
                'task',
              ),
            );
            markSessionStarting(sessionId);
            markedStartingSessionId = sessionId;
            let recoveredFiles = files;
            const attachmentCopy = rehomeDraftAttachments(files, sessionId, {
              draftKey: NEW_MAKER_DRAFT_KEY,
              onCopied: (copied) => {
                recoveredFiles = copied;
                if (isCurrentDataOwner()) {
                  updateRemoteCreationAttachments(sessionId, copied, sessionsStore);
                }
              },
            }).catch(() => files);
            const recoveryFragment = () => {
              const browserComments = rewriteBrowserCommentsFromRehomedFiles(
                submittedDraft.browserComments,
                recoveredFiles,
              );
              return {
                ...submittedDraft,
                clientId: firstMessageIdentity.clientId,
                attachments: excludeCommentScreenshots(recoveredFiles, browserComments),
                browserComments,
                ...(opts?.voiceDictation ? { voiceDictation: true } : {}),
              };
            };
            failedPreview = () => {
              if (!isCurrentDataOwner()) return;
              const preview = sessionsStore.getCreationPreview(sessionId);
              if (!preview) return;
              clearSessionStarting(sessionId);
              if (optimisticTitleSessionId) emitAutoTitlePreviewCleared(optimisticTitleSessionId);
              const editAfterFailure = async () => {
                const editingRoute = getCurrentRoutePath();
                await attachmentCopy;
                if (
                  getCurrentRoutePath() !== editingRoute ||
                  !isCurrentDataOwner() ||
                  !sessionsStore.getCreationPreview(sessionId)
                ) {
                  return;
                }
                const recoveredKey = `remote-create-draft-${sessionId}`;
                flushDraft(sessionId);
                const followup = getComposerDraft(sessionId);
                if (followup) saveComposerDraft(recoveredKey, followup);
                restoreRemoteOptimisticDraft(recoveredKey, {
                  ...recoveryFragment(), suggestionRecovery: submission.suggestionRecovery,
                });
                if (shouldRememberPermission) setDraftPermissionOverride(recoveredKey, enginePermissionMode);
                clearComposerDraftAndNotify(sessionId, { reason: 'sent' });
                patchDraft({
                  workingDir: targetDraft.workingDir,
                  explicitNoProject: targetDraft.explicitNoProject,
                  deviceLinkDeviceId: targetDraft.deviceLinkDeviceId,
                  deviceLinkDeviceName: targetDraft.deviceLinkDeviceName,
                  remoteHostId: targetDraft.remoteHostId,
                  agentDeviceId: targetDraft.agentDeviceId,
                  agentDeviceName: targetDraft.agentDeviceName,
                  pluginEngine: engineSelectionAtSend,
                  sourcePinned: targetDraft.sourcePinned,
                  extraDirs: targetDraft.extraDirs,
                  writableDirs: targetDraft.writableDirs,
                  vendor: targetDraft.vendor,
                  collab: targetDraft.collab,
                });
                sessionsStore.clearCreationPreview(sessionId);
                navigate('/cc-agent/new', {
                  replace: true,
                  state: { remoteCreationRecoveryId: sessionId },
                });
              };
              sessionsStore.setCreationPreview({ ...preview, editAfterFailure });
            };
            const sessionCreationPromise = createSession({
              id: sessionId,
              ...createFields,
              permissionMode: enginePermissionMode,
              fastMode: createFields.fastMode,
              planModeEnabled: false,
              workingDir: selectedWorkingDir,
              workspaceKind: selectedWorkingDir ? 'project' : 'dialogue',
              extraDirs: effectiveExtraDirs,
              writableDirs: effectiveWritableDirs,
            });
            submission.clearIfUnchanged();
            if (stillOnSubmittingPage()) {
              setAlternateModel(null);
              pendingWorkspaceToken = beginPendingCreatedWorkspace();
              resetDraftWorkspaceAfterSend();
              navigate(`/cc-agent/${sessionId}`, { replace: true, flushSync: true });
            }
            const newSession = await sessionCreationPromise;
            if (!isCurrentDataOwner()) return;
            if (!newSession) {
              if (optimisticTitleSessionId) emitAutoTitlePreviewCleared(optimisticTitleSessionId);
              failedPreview();
              toastCreateSessionFailed();
              return;
            }
            rememberCreatedWorkspace();
            if (shouldRememberPermission) setDraftPermissionMode(enginePermissionMode);
            sessionsStore.patchLocal(newSession.id, { userSendAt: nowIso, updatedAt: nowIso });
            makerChatStore.setSessionRuntime(newSession.id, {
              fastMode: createFields.fastMode,
              planModeEnabled: false,
              remoteHostId: null,
              sessionProviderId: createFields.providerId,
            });
            failedPreview = () => {
              if (!isCurrentDataOwner()) return;
              flushDraft(newSession.id);
              restoreRemoteOptimisticDraft(newSession.id, recoveryFragment());
              sessionsStore.clearCreationPreview(sessionId);
              emitAutoTitlePreviewCleared(newSession.id);
              clearSessionStarting(newSession.id);
            };
            const rehydratedFiles = await attachmentCopy;
            if (!isCurrentDataOwner()) return;
            const sendWorkingDir = selectedWorkingDir ?? newSession.workingDir;
            if (!sendWorkingDir) {
              log.error('[draft send] plugin engine task missing workingDir');
              failedPreview();
              return;
            }
            const accepted = await makerChatStore.sendMessage(
              newSession.id,
              message,
              createFields.model,
              '',
              enginePermissionMode,
              sendWorkingDir,
              rehydratedFiles,
              mentions,
              {
                firstMessageIdentity,
                ...(opts?.quotesEncoded ? { quotesEncoded: true } : {}),
                ...(opts?.voiceDictation ? { voiceDictation: true } : {}),
                ...(opts?.agentReferences?.length ? { agentReferences: opts.agentReferences } : {}),
                ...(opts?.pastedTextRanges?.length ? { pastedTextRanges: opts.pastedTextRanges } : {}),
                ...(opts?.slashCommandRanges !== undefined ? { slashCommandRanges: opts.slashCommandRanges } : {}),
              },
            );
            if (!isCurrentDataOwner()) return;
            if (accepted) {
              sessionsStore.clearCreationPreview(sessionId);
              opts?.onAccepted?.();
            } else {
              failedPreview();
            }
            return;
          }
          const newSession = await createSession({
            id: sessionId,
            ...createFields,
            permissionMode: enginePermissionMode,
            fastMode: createFields.fastMode,
            planModeEnabled: false,
            workingDir: selectedWorkingDir,
            workspaceKind: selectedWorkingDir ? 'project' : 'dialogue',
            extraDirs: effectiveExtraDirs,
            writableDirs: effectiveWritableDirs,
          });
          if (!newSession) {
            if (optimisticTitleSessionId) emitAutoTitlePreviewCleared(optimisticTitleSessionId);
            toastCreateSessionFailed();
            return;
          }
          rememberCreatedWorkspace();
          if (shouldRememberPermission && isCurrentDataOwner()) {
            setDraftPermissionMode(enginePermissionMode);
          }
          {
            const iso = new Date().toISOString();
            sessionsStore.patchLocal(newSession.id, { userSendAt: iso, updatedAt: iso });
            markSessionStarting(newSession.id);
            markedStartingSessionId = newSession.id;
          }
          makerChatStore.setSessionRuntime(newSession.id, {
            fastMode: createFields.fastMode,
            planModeEnabled: false,
            remoteHostId: null,
            sessionProviderId: createFields.providerId,
          });
          const rehydratedFiles = await rehomeDraftAttachments(files, newSession.id);
          const sendWorkingDir = selectedWorkingDir ?? newSession.workingDir;
          const preNavDraftDoc = opts?.recoveryDraftDoc ?? sourceDraft?.text ?? null;
          const preNavBrowserComments = rewriteBrowserCommentsFromRehomedFiles(
            sourceDraft?.browserComments,
            rehydratedFiles,
          );
          const restoreEngineFirstMessageDraft = () => {
            restoreRemoteOptimisticDraft(newSession.id, {
              clientId: `local-first:${newSession.id}`,
              text: preNavDraftDoc ?? plainTextToTiptapDoc(message),
              attachments: excludeCommentScreenshots(rehydratedFiles, preNavBrowserComments),
              browserComments: preNavBrowserComments,
              ...(opts?.voiceDictation ? { voiceDictation: true } : {}),
            });
            emitAutoTitlePreviewCleared(newSession.id);
            clearSessionStarting(newSession.id);
          };
          const handOffAndNavigate = () => {
            submission.clearIfUnchanged();
            if (!stillOnSubmittingPage()) return;
            setAlternateModel(null);
            resetDraftWorkspaceAfterSend();
            navigate(`/cc-agent/${newSession.id}`, { replace: true, flushSync: true });
          };
          if (!sendWorkingDir) {
            log.error('[draft send] plugin engine task missing workingDir');
            restoreEngineFirstMessageDraft();
            handOffAndNavigate();
            return;
          }
          const sendPromise = makerChatStore.sendMessage(
            newSession.id,
            message,
            createFields.model,
            '',
            enginePermissionMode,
            sendWorkingDir,
            rehydratedFiles,
            mentions,
            {
              ...(opts?.quotesEncoded ? { quotesEncoded: true } : {}),
              ...(opts?.voiceDictation ? { voiceDictation: true } : {}),
              ...(opts?.agentReferences?.length ? { agentReferences: opts.agentReferences } : {}),
              ...(opts?.pastedTextRanges?.length ? { pastedTextRanges: opts.pastedTextRanges } : {}),
              ...(opts?.slashCommandRanges !== undefined ? { slashCommandRanges: opts.slashCommandRanges } : {}),
            },
          );
          handOffAndNavigate();
          void sendPromise.then(
            (accepted) => {
              if (accepted) opts?.onAccepted?.();
              else restoreEngineFirstMessageDraft();
            },
            (err) => {
              log.error('[draft send] plugin engine', err);
              restoreEngineFirstMessageDraft();
            },
          );
        } catch (err) {
          if (!isCurrentDataOwner()) return;
          if (optimisticTitleSessionId) emitAutoTitlePreviewCleared(optimisticTitleSessionId);
          if (remoteOptimisticTitleSessionId) {
            remoteProjectsStore.clearPendingTitlePreview(remoteOptimisticTitleSessionId);
          }
          if (markedStartingSessionId) {
            clearSessionStarting(markedStartingSessionId);
            remoteProjectsStore.clearPendingFirstSend(markedStartingSessionId);
          }
          if (isRemotePrecreatedWorktreeOwnerChangedError(err)) return;
          const cleanupPending = isRemotePrecreatedWorktreeCleanupPendingError(err);
          const existingMessage = cleanupPending ? null
            : getRemoteCreateEngineErrorMessage(err, t, remoteDeviceId, effectiveDeviceLinkDeviceName)
              ?? getRemoteWorkingDirErrorMessage(err, t);
          const accessMessage = remoteDeviceId && !cleanupPending && existingMessage == null && isDraftRemoteAccessDenied(err)
            ? t('chat.remoteError.REMOTE_AGENT_ACCESS_DENIED')
            : undefined;
          failedPreview?.(accessMessage);
          log.error('[draft send] plugin engine', err);
          if (cleanupPending) {
            toast.error(getRemoteWorktreeCleanupPendingMessage(err, t), {
              action: {
                label: t('ccAgent.draft.remoteWorktreeCleanupOpenSettings'),
                onClick: () => navigate('/settings?tab=storage'),
              },
            });
          } else {
            toast.error(existingMessage ?? accessMessage ?? t('ccAgent.draft.createSessionFailed'));
          }
        } finally {
          submission.dispose();
          endPendingCreatedTaskWorkspace(pendingWorkspaceToken);
          if (baseRepo) setWtCreatingInfo(null);
          markSendInFlight(false);
        }
      })();
      return false;
    },
    [
      NEW_MAKER_DRAFT_KEY,
      effectiveWorkingDir,
      effectiveRemoteHostId,
      isDeviceLinkDraft,
      effectiveDeviceLinkDeviceId,
      effectiveDeviceLinkDeviceName,
      persistedAgentKind,
      capabilityAgentKind,
      dlModelGroup,
      remoteDraftPermissionForDevice,
      remoteDraftState.value?.selectedPluginEngine?.permissionMode,
      remoteDraftState.value?.permissionMode,
      rememberCreatedWorkspace,
      rememberRemotePermission,
      beginPendingCreatedWorkspace,
      clearPendingLocalWorkdirModelRestore,
      refreshWorktreeForSession,
      dataOwnerId,
      createSession,
      navigate,
      attachmentState,
      markSendInFlight,
      makeRemoteWorktreeProgress,
      resolveDetectedProjectWorktreeMode,
      createSessionRow,
      t,
    ],
  );

  const [draftHelp, setDraftHelp] = useState<{
    owner: ReturnType<typeof getDataOwnerGeneration>;
    commands: HelpCardCommand[];
  } | null>(null);

  const handleSend = useCallback(
    async (
      message: string,
      model: string,
      effort: Effort,
      permissionMode: PermissionMode,
      files?: AttachedFile[],
      mentions?: MentionedResource[],
      opts?: {
        providerId?: string | null;
        quotesEncoded?: boolean;
        agentReferences?: AgentInputReference[];
        voiceDictation?: boolean;
        pastedTextRanges?: PastedTextRange[];
        slashCommandRanges?: SlashCommandRange[];
        selectedSlashCommand?: UnifiedCommand;
        recoveryDraftDoc?: JSONContent;
        onAccepted?: () => void;
      },
    ): Promise<boolean | undefined> => {
      if (sendInFlightRef.current || directoryRecoveryRef.current?.isSelecting()) return false;
      const dataOwnerAtSend = getDataOwnerGeneration();
      const requestedWorkspace = sharedDraft && sharedRequest(sharedDraft, sharedDevice, permissionMode, effectivePlanMode);
      if (sharedDraft && (!requestedWorkspace || activePluginEngine || isDeviceLinkDraft || effectiveRemoteHostId ||
        effectiveAgentDeviceId && (!requestedWorkspace.projectRoot || isScopedPeer(effectiveAgentDeviceId)
          || isProviderShareAgentDeviceId(effectiveAgentDeviceId) || draft.vendor === 'codex') ||
        effectiveCollab.enabled || !dataOwnerAtSend.dataOwnerId)) {
        toast.warning(t('deviceShare.unavailable'));
        return false;
      }
      const sharedPlanMode = requestedWorkspace?.permissionMode === 'plan' || effectivePlanMode;
      const clientCommand = window.electronAPI?.hostClientMode
        ? matchWindowSlashCommandName(message) : null;
      let selectedAgentCommand: UnifiedCommand | undefined;
      if (clientCommand) {
        const page = activeDraftPage.current;
        const owner = getDataOwnerGeneration();
        const isCurrent = () => page !== null && activeDraftPage.current === page &&
          isDataOwnerGenerationCurrent(owner);
        markSendInFlight(true);
        try {
          const commands = clientCommand === 'help' || opts?.selectedSlashCommand
            ? await loadAllCommands(capabilityAgentKind, effectiveWorkingDir, {
                skipAgentSkills: !!effectiveRemoteHostId,
                ...(opts?.selectedSlashCommand ? { forceReload: true } : {}),
                ...(activePluginEngine ? { skipAgentCommands: true, pluginEngineSkills: true } : {}),
              }, effectiveDeviceLinkDeviceId ?? undefined).catch(() => [])
            : [];
          if (!isCurrent()) return false;
          selectedAgentCommand = findSelectedWindowCollision(clientCommand, opts?.selectedSlashCommand, commands);
          if (!selectedAgentCommand) {
            if (clientCommand !== 'help') {
              await tryHandleNavigationCommand(message, { navigate, t, isNavigationCurrent: isCurrent });
              return false;
            }
            setDraftHelp({ owner, commands: commandsForHelpCard(commands) });
            return false;
          }
        } finally {
          markSendInFlight(false);
        }
      }

      if (effectiveRemoteHostId && pendingWorkdirModelRestore) {
        retryAvailableAgents?.();
        toast.warning(t('settings.remote.startSession.modelCatalogLoading'));
        return false;
      }
      if (localModelIssueText) {
        toast.warning(localModelIssueText);
        return false;
      }
      const activeCustomModelGroup = isLocalCustomModelGroupSelection(modelGroupsConfig, activeModelGroup, isDeviceLinkDraft);
      const pluginSourceRoute = activeCustomModelGroup ? null : resolveDraftPluginSourceRoute(modelGroupsConfig, {
        activeModelGroup,
        sourceRoutesImplicit,
        pluginEngine: activePluginEngine
          ? {
              providerId: activePluginEngine.engine.providerId,
              modelId: activePluginEngine.modelId,
              deviceId: activePluginEngine.engine.deviceId,
            }
          : null,
      });
      if (effectiveCollab.enabled && effectiveCollab.team && teamReviewNotice) {
        toast.warning(teamReviewNotice);
        setCreateWorkerOpen(true);
        return false;
      }
      if (activePluginEngine && !pluginSourceRoute && !activeCustomModelGroup && !effectiveCollab.enabled) {
        return sendWithPluginEngine(activePluginEngine, message, permissionMode, files, mentions, opts);
      }
      if (!activePluginEngine && !pluginSourceRoute && !activeCustomModelGroup && (rememberedPluginEngineDeviceId || dlPluginEngine)) {
        toast.warning(t('newChat.pluginEngines.unavailable'));
        return false;
      }
      if (effectiveCollab.enabled && collabPolicy.loading) {
        toast.warning(t('newChat.collaboration.loadingHint'));
        return false;
      }
      let policyEnabled = collabPolicy.enabled;
      let policyUnavailable = collabPolicy.unavailable;
      let policyUnsupported = collabPolicy.unsupported;
      if (effectiveCollab.enabled && policyUnavailable) {
        markSendInFlight(true);
        try {
          const refreshed = await collabPolicy.refresh();
          policyEnabled = refreshed.enabled;
          policyUnavailable = refreshed.unavailable;
          policyUnsupported = refreshed.unsupported;
        } finally {
          markSendInFlight(false);
        }
      }
      if (effectiveCollab.enabled && (policyUnavailable || policyUnsupported || !policyEnabled)) {
        toast.warning(
          t(
            policyUnsupported
              ? 'newChat.collaboration.unsupportedRemoteHint'
              : policyUnavailable
                ? 'newChat.collaboration.unavailableHint'
                : 'newChat.collaboration.disabledHint',
          ),
        );
        return false;
      }
      const collabRequested = effectiveCollab.enabled && collabPolicyEligible && policyEnabled;
      const pluginModelAtSend = collabRequested ? null : activePluginModel;
      const chosenModelGroupAtSend = pluginModelAtSend
        ? null
        : activeCustomModelGroup
          ? activeModelGroup
          : pluginSourceRoute ?? (activePluginEngine ? null : activeModelGroup);
      const draftCatalogReady = () => {
        if (usesDeviceCatalog && remoteModelListStatus !== 'ready') {
          if (remoteModelListStatus === 'error') {
            toast.error(t('newChat.modelSelector.remoteLoadFailed'));
          } else {
            toast.warning(t('ccAgent.draft.deviceStillLoading'));
          }
          return false;
        }
        return true;
      };
      if (!chosenModelGroupAtSend && !draftCatalogReady()) return false;
      if (isDeviceLinkDraft && remoteDraftState.status === 'error') {
        setRemoteDraftRetryEpoch((value) => value + 1);
        toast.error(t('ccAgent.draft.remoteDefaultsLoadFailed'));
        return false;
      }
      if (isDeviceLinkDraft && remoteDraftState.status !== 'ready') {
        toast.warning(t('ccAgent.draft.deviceStillLoading'));
        return false;
      }
      const providerId = opts?.providerId ?? null;
      const submittedEffort = draftInitialEffort === null ? '' : effort;

      if (!window.electronAPI?.hostClientMode && matchNavigationCommandName(message)) {
        markSendInFlight(true);
        void (async () => {
          try {
            await tryHandleNavigationCommand(message, { navigate, t });
          } finally {
            markSendInFlight(false);
          }
        })();
        return false;
      }

      let selectedWorktree = { ...wtRef.current };
      if (requestedWorkspace) selectedWorktree = { ...selectedWorktree, enabled: false, confirmedIneligible: true };
      let selectedWorkingDir = newTaskTargetWorkingDir(
        (effectiveWorkingDir && !isRemoteProjectDraft
          ? selectedWorktree.existingWorktreePath
          : null) || effectiveWorkingDir || '',
        effectiveRemoteHostId ?? effectiveDeviceLinkDeviceId ?? null,
      ) || undefined;
      if (
        selectedWorktree.confirmedIneligible !== true &&
        (wtCheckoutBusyRef.current ||
          wtPreferenceSavingRef.current ||
          wtPreferenceAuthorityUnknownRef.current ||
          wtBranchPreferenceSavingRef.current)
      ) {
        toast.warning(t('ccAgent.draft.deviceStillLoading'));
        return false;
      }
      const submittingPage = activeDraftPage.current;
      const isCurrentDataOwner = () =>
        dataOwnerAtSend.dataOwnerId === dataOwnerId &&
        isDataOwnerGenerationCurrent(dataOwnerAtSend);
      let resolvedDisplayedBranch: string | null | undefined;
      if (
        selectedWorkingDir &&
        !isRemoteProjectDraft &&
        selectedWorktree.enabled &&
        !selectedWorktree.baseRepo &&
        selectedWorktree.confirmedIneligible === null
      ) {
        markSendInFlight(true);
        try {
          const resolved = await resolveDraftWorktreeBeforeSend({
            workingDir: selectedWorkingDir,
            deviceId: isDeviceLinkDraft ? effectiveDeviceLinkDeviceId : undefined,
            worktree: selectedWorktree,
            detectView: wtDetectViewRef.current,
            resolveProjectMode: resolveDetectedProjectWorktreeMode,
            isCurrent: () =>
              isCurrentDataOwner() &&
              submittingPage !== null &&
              activeDraftPage.current === submittingPage,
          });
          if (resolved.cancelled) return false;
          if (!resolved.ok) {
            toast.error(t(resolved.errorKey));
            return false;
          }
          selectedWorktree = resolved.worktree;
          resolvedDisplayedBranch = resolved.displayedBranch;
        } finally {
          markSendInFlight(false);
        }
        if (
          selectedWorktree.confirmedIneligible !== true &&
          (wtCheckoutBusyRef.current ||
            wtPreferenceSavingRef.current ||
            wtPreferenceAuthorityUnknownRef.current ||
            wtBranchPreferenceSavingRef.current)
        ) {
          toast.warning(t('ccAgent.draft.deviceStillLoading'));
          return false;
        }
      }
      if (
        selectedWorkingDir
        && !isRemoteProjectDraft
        && selectedWorktree.enabled
        && selectedWorktree.confirmedIneligible !== true
      ) {
        if (!selectedWorktree.baseRepo) {
          toast.error(t('ccAgent.draft.worktreeMissingRepo'));
          return false;
        }
        if (
          !selectedWorktree.branchPreferenceReady || selectedWorktree.sparseProfile === undefined ||
          (isDeviceLinkDraft && selectedWorktree.supportsRecoveryKeyDiscard !== true)
        ) {
          toast.error(t('ccAgent.draft.deviceStillLoading'));
          return false;
        }
      }
      const stillOnSubmittingPage = () => submittingPage !== null && activeDraftPage.current === submittingPage;
      const submission = captureNewTaskDraftSubmission(NEW_MAKER_DRAFT_KEY, isCurrentDataOwner, () => {
        clearComposerDraftAndNotify(NEW_MAKER_DRAFT_KEY, { reason: 'sent' });
        if (stillOnSubmittingPage()) attachmentState.clearFiles();
      });
      const sourceDraft = submission.draft;
      const shouldRememberPermission =
        !requestedWorkspace && !isDeviceLinkDraft && sourceDraft?.permissionModeOverride !== undefined;
      const shouldRememberRemotePermission = Boolean(
        isDeviceLinkDraft && effectiveDeviceLinkDeviceId && remoteDraftPermissionForDevice !== null,
      );
      const remoteStoredPermission = remoteDraftState.value?.permissionMode;
      const targetDraft = getDraft();
      const builtInSkillIntent = sourceDraft?.builtInSkillIntent;
      clearPendingLocalWorkdirModelRestore({ keepRestoredOverlay: true });

      const sendBaseRoute = { persistedAgentKind, model, submittedEffort, providerId, effectiveFastMode };
      const modelGroupAtSend = chosenModelGroupAtSend ?? (sourceRoutesImplicit && !pluginModelAtSend && !activePluginEngine
        ? implicitSourceRouteSelection(modelGroupsConfig, { ...sendBaseRoute, agentDeviceId: effectiveAgentDeviceId }) : null);
      const routeTaskEffortAtSend = modelGroupAtSend && routeTaskEffortRef.current
        && routeTaskEffortRef.current.key === `${modelGroupAtSend.deviceId ?? ''}\n${modelGroupAtSend.id}`
        ? routeTaskEffortRef.current.effort
        : null;
      const routeTaskBinding: [] | [{ taskEffort: true; taskEffortLevel: string }] = routeTaskEffortAtSend
        ? [{ taskEffort: true, taskEffortLevel: routeTaskEffortAtSend }]
        : [];
      markSendInFlight(true);
      let optimisticTitleSessionId: string | null = null;
      let remoteOptimisticTitleSessionId: string | null = null;
      let markedStartingSessionId: string | null = null;
      let pendingWorkspaceToken: PendingCreatedTaskWorkspaceToken | null = null;
      let failedPreview: ((failureMessage?: string) => void) | undefined;
      const autoTitleLabels = {
        image: t('ccAgent.autoTitle.image'),
        file: t('ccAgent.autoTitle.file'),
      };
      void (async () => {
        try {
          if (isDeviceLinkDraft && !isCurrentDataOwner()) return;
          const branchView = wtCheckoutBranchViewRef.current;
          const baseWorkingDir = newTaskTargetWorkingDir(
            effectiveWorkingDir ?? '', effectiveRemoteHostId ?? effectiveDeviceLinkDeviceId ?? null,
          ) || undefined;
          const displayedBranch =
            branchView?.cwd === baseWorkingDir &&
            branchView?.deviceId === (effectiveDeviceLinkDeviceId ?? null)
              ? branchView.displayedBranch
              : undefined;
          const prefetchConvertAgentKind =
            !isDeviceLinkDraft &&
            !isRemoteProjectDraft &&
            !pluginModelAtSend &&
            selectedWorkingDir &&
            sendBaseRoute.persistedAgentKind !== 'pi'
              ? (sendBaseRoute.persistedAgentKind === 'cc'
                  ? 'claude-code'
                  : sendBaseRoute.persistedAgentKind)
              : null;
          const prefetchedCrossAgentDetect =
            prefetchConvertAgentKind && selectedWorkingDir
              ? crossAgentConvertService
                  .detect(selectedWorkingDir, prefetchConvertAgentKind)
                  .catch((err) => {
                    log.warn('[cross-agent migration] non-fatal', err);
                    return null;
                  })
              : null;
          const modelGroupDraftDeviceId = isDeviceLinkDraft ? effectiveDeviceLinkDeviceId ?? null : null;
          const modelGroupOwner = modelGroupAtSend ? modelGroupOwnerDevice(modelGroupAtSend, modelGroupDraftDeviceId) : null;
          const prefetchedModelGroupRoute =
            modelGroupAtSend && !pluginModelAtSend
              ? resolveDraftModelGroup(modelGroupAtSend, {
                  draftDeviceId: modelGroupDraftDeviceId,
                  draftFastMode: pluginSourceRoute ? activePluginEngine?.fastMode ?? false : sendBaseRoute.effectiveFastMode,
                  ...(effectiveRemoteHostId ? { sshHostId: effectiveRemoteHostId } : {}),
                  context: {
                    hasImages: !!files?.some((file) => file.category === 'image'),
                    effort: routeTaskEffortAtSend || (pluginSourceRoute ? undefined : sendBaseRoute.submittedEffort || undefined),
                    ...(routeTaskEffortAtSend ? { taskEffort: true as const } : {}),
                  },
                }).then(
                  (value) => ({ ok: true as const, value }),
                  (error) => ({ ok: false as const, error }),
                )
              : null;
          const branchError = await checkDraftBranchBeforeStart({
            workingDir: selectedWorkingDir,
            deviceId: effectiveDeviceLinkDeviceId,
            ssh: isRemoteProjectDraft,
            worktree: selectedWorktree,
            displayedBranch: displayedBranch !== undefined ? displayedBranch : resolvedDisplayedBranch,
          });
          if (!isCurrentDataOwner()) return;
          if (branchError) {
            if (typeof branchError === 'object') {
              if (selectedWorktree.existingWorktreePath) {
                setWtExistingWorktree((current) => current && current.path === selectedWorktree.existingWorktreePath
                  && current.branch === selectedWorktree.existingWorktreeBranch
                  ? { ...current, branch: branchError.branch } : current);
              }
              branchView?.refresh();
              toast.error(t(branchError.code, { branch: branchError.branch }));
            } else {
              toast.error(t(branchError));
            }
            return;
          }
          const pluginRoute = pluginModelAtSend
            ? await askPluginModelRoute(pluginModelAtSend, message, files?.length ?? 0, {
                agentKind: sendBaseRoute.persistedAgentKind,
                model: sendBaseRoute.model,
                providerId: sendBaseRoute.providerId,
                effort: sendBaseRoute.submittedEffort,
              })
            : null;
          if (pluginModelAtSend && !isCurrentDataOwner()) return;
          const settledModelGroupRoute = prefetchedModelGroupRoute ? await prefetchedModelGroupRoute : null;
          if (settledModelGroupRoute && !settledModelGroupRoute.ok) throw settledModelGroupRoute.error;
          const modelGroupRoute = settledModelGroupRoute
            ? settledModelGroupRoute.value
            : modelGroupAtSend
              ? await resolveDraftModelGroup(modelGroupAtSend, {
                  draftDeviceId: modelGroupDraftDeviceId,
                  draftFastMode: pluginSourceRoute ? activePluginEngine?.fastMode ?? false : sendBaseRoute.effectiveFastMode,
                  ...(effectiveRemoteHostId ? { sshHostId: effectiveRemoteHostId } : {}),
                  context: {
                    hasImages: !!files?.some((file) => file.category === 'image'),
                    effort: routeTaskEffortAtSend || (pluginSourceRoute ? undefined : sendBaseRoute.submittedEffort || undefined),
                    ...(routeTaskEffortAtSend ? { taskEffort: true as const } : {}),
                  },
                })
              : null;
          if (modelGroupAtSend && !isCurrentDataOwner()) return;
          const keptPluginRoute: ModelGroupResolvedRoute | null = activePluginEngine && !activeCustomModelGroup ? {
            agentKind: 'acp',
            providerId: activePluginEngine.engine.providerId,
            model: activePluginEngine.modelId,
            effort: activePluginEngine.effort || undefined,
            ...(activePluginEngine.fastMode ? { fastMode: activePluginEngine.fastMode } : {}),
            agentDeviceId: activePluginEngine.engine.deviceId,
          } : null;
          const routedTo: GhostModelRoute | ModelGroupResolvedRoute | null = pluginRoute?.outcome === 'routed'
            ? pluginRoute.route
            : modelGroupRoute?.outcome === 'routed' ? modelGroupRoute.route : keptPluginRoute;
          if (modelGroupAtSend && pluginRoute?.outcome !== 'routed' && isBelowReserveUnavailable(modelGroupRoute)) {
            toast.error(t('modelGroups.why.belowReserve'));
            return;
          }
          if (modelGroupAtSend && !routedTo && !effectiveRemoteHostId && (
            (modelGroupOwner && modelGroupRoute?.outcome === 'unavailable')
            || (!modelGroupOwner && isExcludedDraftFallback(providers, { ...sendBaseRoute, agentDeviceId: catalogDeviceId }, modelGroupRoute))
          )) {
            toast.error(t('newChat.modelSelector.source.emptyTitle'));
            return;
          }
          if (activeCustomModelGroup && draft.pluginEngine && !effectiveRemoteHostId && modelGroupAtSend && !routedTo) {
            toast.error(t('newChat.modelSelector.source.emptyTitle'));
            return;
          }
          if ((activeModelGroup || activePluginModel) && !routedTo) {
            if (!draftCatalogReady()) return;
            const keptHasSource = (!!catalogDeviceId && deviceProvidersUnsupported)
              || chatEligibleSourcesForModel(providers, sendBaseRoute.model, dbToMakerAgentKind(sendBaseRoute.persistedAgentKind), { onlyConnected: true }).length > 0;
            if (!keptHasSource) {
              toast.error(t('newChat.noProvider.description'));
              return;
            }
          }
          const routeAgentDeviceId = routedTo ? routedTo.agentDeviceId : effectiveAgentDeviceId;
          const shouldEnableCollab =
            collabRequested && !isOmittedHostAcpCollabIncompatibleWithLead(effectiveCollab, routeAgentDeviceId);
          const persistedAgentKind = routedTo?.agentKind ?? sendBaseRoute.persistedAgentKind;
          const isRoutedPluginEngine = persistedAgentKind === 'acp';
          const capabilityAgentKind = dbToMakerAgentKind(
            isRoutedPluginEngine ? sendBaseRoute.persistedAgentKind : persistedAgentKind,
          );
          const model = routedTo?.model ?? sendBaseRoute.model;
          const providerId = routedTo ? routedTo.providerId : sendBaseRoute.providerId;
          if (effectiveRemoteHostId && persistedAgentKind === 'codex' && providerId && providerId !== 'openai') {
            toast.error(t('settings.remote.startSession.unsupportedCodexSource'));
            return;
          }
          const submittedEffort = routedTo ? (routedTo.effort ?? '') as Effort : sendBaseRoute.submittedEffort;
          const effectiveFastMode = routedTo
            ? (pluginRoute?.outcome === 'routed' ? false
                : (modelGroupRoute?.outcome === 'routed' ? modelGroupRoute.route : keptPluginRoute)?.fastMode ?? false)
            : sendBaseRoute.effectiveFastMode;
          const bindLocalGroupBeforeSend = modelGroupAtSend && !modelGroupOwner && modelGroupRoute?.outcome === 'routed' &&
            pluginRoute?.outcome !== 'routed';
          let bindingConfirmed = false;
          const prepareModelGroup = async (sessionId: string) => {
            if (!bindLocalGroupBeforeSend) return;
            bindingConfirmed = await bindModelGroupSession(sessionId, modelGroupAtSend!, modelGroupRoute.route, ...routeTaskBinding);
            if (!bindingConfirmed && isCurrentDataOwner()) toast.warning(t('modelGroups.picker.bindingUnconfirmed'));
          };
          const writePluginRouteNote = (sessionId: string) => {
            if (routeTaskEffortAtSend) setRouteTaskEffort(null);
            writePluginModelRouteNote(sessionId, pluginRoute);
            if (bindLocalGroupBeforeSend && !bindingConfirmed) return;
            writeModelGroupRouteNote(sessionId, modelGroupRoute, keptModelNameForGroupNote(sendBaseRoute.persistedAgentKind, sendBaseRoute.providerId, sendBaseRoute.model), t, i18n.resolvedLanguage ?? i18n.language, modelGroupLocationName, modelGroupHarnessName);
            if (bindLocalGroupBeforeSend) commitModelGroupDecision(modelGroupRoute);
            else if (modelGroupOwner && modelGroupAtSend) commitDeviceModelGroupDecision(modelGroupOwner, modelGroupRoute);
            else if (modelGroupAtSend && pluginRoute?.outcome !== 'routed') void bindModelGroupSession(sessionId, modelGroupAtSend, modelGroupRoute, ...routeTaskBinding);
          };
          const { proceed } = isRoutedPluginEngine
            ? { proceed: true }
            : await vendorAuthGate.checkAndConfirm(persistedAgentKind, {
                deviceId: routedTo
                  ? modelCatalogKey(routeAgentDeviceId ?? effectiveDeviceLinkDeviceId, controlledModelRoute.catalogHostDeviceId)
                  : catalogDeviceId,
                ...(isRemoteProjectDraft && effectiveRemoteHostId ? { remoteHostId: effectiveRemoteHostId } : {}),
              });
          if (isDeviceLinkDraft && !isCurrentDataOwner()) return;
          if (!proceed) return;

          let sharedSessionId: string | undefined;
          if (requestedWorkspace && sharedDraft) {
            if (isRoutedPluginEngine || routeAgentDeviceId && (!requestedWorkspace.projectRoot ||
              isScopedPeer(routeAgentDeviceId) || isProviderShareAgentDeviceId(routeAgentDeviceId) ||
              persistedAgentKind !== 'cc' && persistedAgentKind !== 'pi') || !stillOnSubmittingPage() || !isCurrentDataOwner()) {
              toast.warning(t('deviceShare.unavailable'));
              return;
            }
            const accepted = await confirm({
              title: sharedDraft.deviceName,
              subject: requestedWorkspace.workingDir,
              description: [t('deviceShare.' + requestedWorkspace.permissionMode), t('deviceShare.modelHint')].join(' · '),
              confirmText: t('deviceShare.send'),
            });
            if (!accepted || !stillOnSubmittingPage() || !isCurrentDataOwner()) return;
            sharedSessionId = makeDraftSessionId();
            try {
              selectedWorkingDir = await prepareSharedDraft(window.electronAPI.deviceShare, requestedWorkspace, sharedSessionId,
                async (localDir, remoteDir) => {
                  if (!isCurrentDataOwner() || !stillOnSubmittingPage()) return;
                  const label = sharedDraft.deviceName + ' · ' + remoteDir;
                  const alias = label.length <= 80 ? label : label.slice(0, 30) + '…' + label.slice(-49);
                  await setProjectAlias(projectIdentityKey('local', localDir, null), alias).catch(() => undefined);
                });
            } catch {
              if (isCurrentDataOwner()) toast.error(t('deviceShare.unavailable'));
              return;
            }
            if (!stillOnSubmittingPage() || !isCurrentDataOwner()) return;
            permissionMode = requestedWorkspace.permissionMode === 'bypassPermissions' ? 'bypassPermissions' : 'ask';
          }

          const builtInSkillDraftMessage = message;
          const resolveBuiltInSkillForDirectory = async (workingDir: string | undefined) => {
            if (isRoutedPluginEngine || !builtInSkillIntent) return true;
            if (!isCurrentDataOwner()) return false;
            const rewritten = await rewriteBuiltInSkillDraftForSend({
              message: builtInSkillDraftMessage,
              intent: builtInSkillIntent,
              agentKind: capabilityAgentKind,
              workingDir,
              deviceId: effectiveDeviceLinkDeviceId,
              remoteHostId: effectiveRemoteHostId,
            });
            if (!isCurrentDataOwner()) return false;
            if (rewritten === null) {
              toast.error(t('settings.ghosts.page.creatorUnavailable'));
              return false;
            }
            if (rewritten !== message) {
              const rebase = <T extends { start: number; end: number }>(ranges: readonly T[] | undefined) =>
                ranges ? rebaseInlineRangesAfterSlashCommandRewrite(ranges, message, rewritten) : undefined;
              opts = {
                ...opts,
                agentReferences: rebase(opts?.agentReferences),
                pastedTextRanges: rebase(opts?.pastedTextRanges),
                slashCommandRanges: rebase(opts?.slashCommandRanges),
              };
              message = rewritten;
            }
            return true;
          };
          const currentBuiltInSkillIntent = () => !isRoutedPluginEngine && builtInSkillIntent
            ? {
                ...builtInSkillIntent,
                commandName: leadingSlashInvocation(message)?.name ?? builtInSkillIntent.commandName,
              }
            : undefined;
          if (!(await resolveBuiltInSkillForDirectory(selectedWorkingDir))) return;

          if (isDeviceLinkDraft && effectiveDeviceLinkDeviceId) {
            const deviceId = effectiveDeviceLinkDeviceId;
            const deviceName = deviceDisplayName(deviceId, effectiveDeviceLinkDeviceName);
            const invokeRemote = async (channel: string, args: unknown[]) => {
              if (!isCurrentDataOwner()) {
                throw new RemotePrecreatedWorktreeOwnerChangedError();
              }
              const result = await window.electronAPI.deviceLink.invoke(deviceId, channel, args);
              if (!isCurrentDataOwner()) {
                throw new RemotePrecreatedWorktreeOwnerChangedError();
              }
              return result;
            };
            const wt = selectedWorktree;
            const ownerAtSend = dataOwnerAtSend.dataOwnerId;
            let remoteWorkingDir = selectedWorkingDir;
            let precreatedWorktree:
              | {
                  path: string;
                  recoveryKey: string;
                  createdAt: number;
                }
              | undefined;
            const createArgs = resolveDeviceLinkSubmission({
              agentKind: isRoutedPluginEngine ? sendBaseRoute.persistedAgentKind : persistedAgentKind,
              workingDir: remoteWorkingDir,
              extraDirs: effectiveExtraDirs,
              writableDirs: effectiveWritableDirs,
              candidate: {
                model,
                effort: routedTo ? (submittedEffort || null) : draftInitialEffort === null ? null : effort,
                permissionMode,
                fastMode: effectiveFastMode,
                planModeEnabled: effectivePlanMode,
                providerId,
              },
              deviceProviders: agentCatalogProviders,
              capabilityAgentKind,
              agentDeviceId: routeAgentDeviceId,
              ...(isRoutedPluginEngine && providerId
                ? {
                    pluginEngine: {
                      providerId,
                      model: model || PLUGIN_ENGINE_DEFAULT_MODEL,
                      effort: isPluginEngineEffort(submittedEffort) ? submittedEffort : '',
                      fastMode: effectiveFastMode,
                      permissionMode,
                      ...(routeAgentDeviceId ? { agentDeviceId: routeAgentDeviceId } : {}),
                    },
                  }
                : {}),
            });
            const usesWorktree = wt.enabled && wt.confirmedIneligible !== true;
            const retryId = usesWorktree ? undefined : remoteCreationRetryId(NEW_MAKER_DRAFT_KEY, deviceId, createArgs);
            const presetSessionId = retryId ?? makeDraftSessionId();
            createArgs.id = presetSessionId;
            const nowIso = new Date().toISOString();
            const firstMessageIdentity = { clientId: makeDraftSessionId(), createdAt: nowIso };
            const title = optimisticFirstMessageTitle(message, files, mentions, opts, autoTitleLabels);
            const submittedDraft = {
              text: opts?.recoveryDraftDoc ?? sourceDraft?.text ?? plainTextToTiptapDoc(builtInSkillDraftMessage),
              attachments: excludeCommentScreenshots(files, sourceDraft?.browserComments ?? []),
              browserComments: sourceDraft?.browserComments ?? [],
              builtInSkillIntent,
            };
            if (!isCurrentDataOwner()) return;
            const remoteCollabOptions = shouldEnableCollab && !effectiveCollab.team
              ? await draftEnableOrcaOptions(
                  effectiveCollab,
                  agentCatalogProviders,
                  !deviceProvidersLoading,
                  true,
                  effectiveAgentDeviceId ?? null,
                )
              : undefined;
            if (!isCurrentDataOwner()) return;
            const remoteSeedMatchesDraftCatalog =
              (routeAgentDeviceId ?? null) === (effectiveAgentDeviceId ?? null);
            const remoteSeedCatalogDeviceId = !isRoutedPluginEngine && createArgs.model
              ? modelCatalogKey(routeAgentDeviceId ?? deviceId, controlledModelRoute.catalogHostDeviceId)
              : undefined;
            const remoteSeedProvider =
              !isRoutedPluginEngine && remoteSeedMatchesDraftCatalog && createArgs.providerId
                ? agentCatalogProviders.find((provider) => provider.id === createArgs.providerId)
                : undefined;
            const remoteSeedModelName = !isRoutedPluginEngine && createArgs.model
              ? (modelGroupRoute?.outcome === 'routed' ? modelGroupRoute.modelName : undefined) ??
                (remoteSeedProvider ? getModel(remoteSeedProvider, createArgs.model, capabilityAgentKind)?.name : undefined) ??
                (remoteSeedMatchesDraftCatalog && !createArgs.providerId
                  ? agentCatalogProviders
                      .map((provider) => getModel(provider, createArgs.model, capabilityAgentKind)?.name)
                      .find((name): name is string => typeof name === 'string' && name.length > 0)
                  : undefined)
              : undefined;
            await previewRemoteCreation({
              deviceId, deviceName, remoteSessionId: presetSessionId, createArgs, workDir: selectedWorkingDir,
              nowIso, logTag: 'draft send',
              ...(remoteSeedModelName ? { modelDisplayName: remoteSeedModelName } : {}),
              ...(remoteSeedCatalogDeviceId ? { catalogDeviceId: remoteSeedCatalogDeviceId } : {}),
              ...(modelGroupAtSend && modelGroupOwner && modelGroupRoute?.outcome === 'routed' && pluginRoute?.outcome !== 'routed'
                ? {
                    modelGroupPreview: {
                      selection: modelGroupAtSend,
                      config: modelGroupsConfig,
                      routeResult: modelGroupRoute,
                      taskEffortLevel: routeTaskEffortAtSend,
                    },
                  }
                : {}),
              ...(mentions?.length ? { mentions } : {}),
              ...(remoteCollabOptions ? { collabOptions: remoteCollabOptions } : {}),
              ...(usesWorktree
                ? {
                    worktree: {
                      enabled: true,
                      workingDir:
                        selectedWorkingDir ??
                        wt.baseRepo ??
                        (typeof createArgs.workingDir === 'string' ? createArgs.workingDir : ''),
                      ...(wt.baseRepo ? { baseRepo: wt.baseRepo } : {}),
                      ...(wt.sourceBranch ? { sourceBranch: wt.sourceBranch } : {}),
                      ...(wt.name ? { name: wt.name } : {}),
                      ...onDemandWorktreeRequest(wt.onDemand && !shouldEnableCollab, persistedAgentKind, routeAgentDeviceId),
                      ...(wt.sparseProfile ? { sparseProfile: wt.sparseProfile } : {}),
                      recoveryKey: presetSessionId,
                      ...(wt.supportsRecoveryKeyDiscard === true
                        ? { supportsRecoveryKeyDiscard: true }
                        : {}),
                    },
                  }
                : {}),
            }, title, { ...firstMessageIdentity, role: 'user', content: message,
              quotesEncoded: opts?.quotesEncoded, agentReferences: opts?.agentReferences,
              pastedTextRanges: opts?.pastedTextRanges, slashCommandRanges: opts?.slashCommandRanges }, files);
            if (!isCurrentDataOwner()) return;
            remoteOptimisticTitleSessionId = presetSessionId;
            markedStartingSessionId = presetSessionId;
            let recoveredFiles = files;
            const attachmentCopy = rehomeDraftAttachments(files, presetSessionId, {
              draftKey: NEW_MAKER_DRAFT_KEY,
              onCopied: (copied) => {
                recoveredFiles = copied;
                if (isCurrentDataOwner()) updateRemoteCreationAttachments(presetSessionId, copied);
              },
            }).catch(() => files);
            const recoveryFragment = () => {
              const browserComments = rewriteBrowserCommentsFromRehomedFiles(submittedDraft.browserComments, recoveredFiles);
              return { ...submittedDraft, clientId: firstMessageIdentity.clientId,
                attachments: excludeCommentScreenshots(recoveredFiles, browserComments), browserComments,
                ...(opts?.voiceDictation ? { voiceDictation: true } : {}) };
            };
            failedPreview = (failureMessage) => {
              if (!isCurrentDataOwner()) return;
              const preview = remoteProjectsStore.getCreationPreview(presetSessionId);
              if (!preview) return;
              clearSessionStarting(presetSessionId);
              remoteProjectsStore.clearPendingTitlePreview(presetSessionId);
              remoteProjectsStore.clearPendingFirstSend(presetSessionId);
              const editAfterFailure = async () => {
                const editingRoute = getCurrentRoutePath();
                await attachmentCopy;
                if (getCurrentRoutePath() !== editingRoute || !isCurrentDataOwner() || !remoteProjectsStore.getCreationPreview(presetSessionId)) return;
                if (!usesWorktree) rememberRemoteCreationRetry(presetSessionId, deviceId, createArgs);
                const recoveredKey = `remote-create-draft-${presetSessionId}`;
                flushDraft(presetSessionId);
                const followup = getComposerDraft(presetSessionId);
                if (followup) saveComposerDraft(recoveredKey, followup);
                restoreRemoteOptimisticDraft(recoveredKey, {
                  ...recoveryFragment(), suggestionRecovery: submission.suggestionRecovery,
                });
                clearComposerDraftAndNotify(presetSessionId, { reason: 'sent' });
                patchDraft({
                  workingDir: targetDraft.workingDir, explicitNoProject: targetDraft.explicitNoProject,
                  deviceLinkDeviceId: targetDraft.deviceLinkDeviceId, deviceLinkDeviceName: targetDraft.deviceLinkDeviceName,
                  remoteHostId: targetDraft.remoteHostId, agentDeviceId: targetDraft.agentDeviceId,
                  agentDeviceName: targetDraft.agentDeviceName, extraDirs: targetDraft.extraDirs,
                  writableDirs: targetDraft.writableDirs, vendor: targetDraft.vendor, collab: targetDraft.collab,
                });
                remoteProjectsStore.clearCreationPreview(presetSessionId);
                navigate('/cc-agent/new', {
                  replace: true,
                  state: {
                    remoteCreationRecoveryId: presetSessionId,
                    remotePluginEngineSelection: { deviceId, selection: dlPluginEngine },
                    remoteModelGroupSelection: { deviceId, selection: dlModelGroup },
                    ...(shouldRememberRemotePermission
                      ? { remotePermissionSelection: { deviceId, permissionMode } }
                      : {}),
                  },
                });
              };
              remoteProjectsStore.setCreationPreview({ ...preview, editAfterFailure, failureMessage });
            };
            submission.clearIfUnchanged();
            if (stillOnSubmittingPage()) {
              setAlternateModel(null);
              pendingWorkspaceToken = beginPendingCreatedWorkspace();
              resetDraftWorkspaceAfterSend();
              navigate(`/cc-agent/${presetSessionId}`, { replace: true, flushSync: true });
            }
            const onDemandRequest = onDemandWorktreeRequest(
              wt.onDemand && !shouldEnableCollab, persistedAgentKind, routeAgentDeviceId,
            );
            const projectDir = 'onDemand' in onDemandRequest && selectedWorkingDir && selectedWorkingDir !== wt.baseRepo
              ? selectedWorkingDir : undefined;
            let created: { sessionId: string; workDir?: string };
            try {
              if (
                effectiveWorkingDir
                && wt.enabled
                && wt.confirmedIneligible !== true
                && wt.baseRepo
                && wt.supportsRecoveryKeyDiscard === true
              ) {
                const precreated = await precreateRemoteDraftWorktree({
                  deviceId,
                  deviceName,
                  sessionId: presetSessionId,
                  dataOwnerId: ownerAtSend,
                  baseRepo: wt.baseRepo,
                  name: wt.name,
                  sourceBranch: wt.sourceBranch,
                  ...onDemandRequest,
                  ...(projectDir ? { projectDir } : {}),
                  ...(wt.sparseProfile ? { sparseProfile: wt.sparseProfile } : {}),
                  resolveName: (name) => resolveTaskWorktreeName(message, name),
                  makeRecoveryKey: makeDraftSessionId,
                  invoke: invokeRemote,
                  isCurrent: isCurrentDataOwner,
                  progress: makeRemoteWorktreeProgress(),
                });
                if (!precreated.ok) {
                  showWorktreeError(precreated.error);
                  failedPreview();
                  return;
                }
                remoteWorkingDir = precreated.path;
                precreatedWorktree = precreated;
              }
              if (precreatedWorktree && !(await resolveBuiltInSkillForDirectory(remoteWorkingDir))) {
                releaseActiveRemotePrecreatedWorktree({
                  deviceId,
                  sessionId: presetSessionId,
                  ...(ownerAtSend ? { dataOwnerId: ownerAtSend } : {}),
                });
                if (isCurrentDataOwner()) {
                  await recoverPendingRemotePrecreatedWorktrees({
                    deviceId,
                    dataOwnerId: ownerAtSend ?? undefined,
                    invoke: invokeRemote,
                    isCurrent: isCurrentDataOwner,
                  });
                }
                failedPreview();
                return;
              }
              if (precreatedWorktree) {
                createArgs.workingDir = precreatedWorktree.path;
                if (projectDir) createArgs.projectDir = projectDir;
                updateRemoteCreationPrecreatedWorktree(presetSessionId, {
                  createdPath: precreatedWorktree.path,
                  recoveryKey: precreatedWorktree.recoveryKey,
                  createdAt: precreatedWorktree.createdAt,
                  createArgs,
                });
              }
              if (!remoteProjectsStore.getCreationPreview(presetSessionId)) return;
              if (
                modelGroupAtSend
                && modelGroupOwner
                && modelGroupRoute?.outcome === 'routed'
                && pluginRoute?.outcome !== 'routed'
              ) {
                let bindTimer: ReturnType<typeof setTimeout> | undefined;
                await Promise.race([
                  prebindDeviceModelGroupSession(modelGroupOwner, presetSessionId, modelGroupAtSend, modelGroupRoute.route, ...routeTaskBinding),
                  new Promise<void>((resolve) => { bindTimer = setTimeout(resolve, 10_000); }),
                ]).finally(() => clearTimeout(bindTimer));
                if (!isCurrentDataOwner()) {
                  throw new RemotePrecreatedWorktreeOwnerChangedError();
                }
                if (!remoteProjectsStore.getCreationPreview(presetSessionId)) return;
              }
              created = precreatedWorktree
                ? {
                    sessionId: await createRemoteSessionWithPrecreatedWorktree({
                      deviceId, deviceName, sessionId: presetSessionId, path: precreatedWorktree.path,
                      recoveryKey: precreatedWorktree.recoveryKey,
                      ...(ownerAtSend ? { dataOwnerId: ownerAtSend } : {}),
                      createdAt: precreatedWorktree.createdAt, createArgs, invoke: invokeRemote, isCurrent: isCurrentDataOwner,
                    }),
                    workDir: precreatedWorktree.path,
                  }
                : await createRemoteSessionForPreview(createArgs, presetSessionId, invokeRemote, !!retryId);
            } finally {
              if (precreatedWorktree) {
                releaseActiveRemotePrecreatedWorktree({
                  deviceId,
                  sessionId: presetSessionId,
                  ...(ownerAtSend ? { dataOwnerId: ownerAtSend } : {}),
                });
              }
            }
            const remoteSessionId = created.sessionId;
            if (!isCurrentDataOwner()) {
              throw new RemotePrecreatedWorktreeOwnerChangedError();
            }
            if (!remoteProjectsStore.getCreationPreview(presetSessionId)) return;
            rememberCreatedWorkspace();
            rememberRemotePermission(
              deviceId,
              createArgs.permissionMode,
              shouldRememberRemotePermission,
              remoteStoredPermission,
            );
            if (modelGroupAtSend && modelGroupOwner && modelGroupRoute?.outcome === 'routed' && pluginRoute?.outcome !== 'routed') {
              let bindTimer: ReturnType<typeof setTimeout> | undefined;
              bindingConfirmed = await Promise.race([
                bindDeviceModelGroupSession(modelGroupOwner, remoteSessionId, modelGroupAtSend, modelGroupRoute.route, ...routeTaskBinding),
                new Promise<boolean>(resolve => { bindTimer = setTimeout(() => resolve(false), 10_000); }),
              ]).finally(() => clearTimeout(bindTimer));
              if (!isCurrentDataOwner()) return;
              if (bindingConfirmed) {
                commitDeviceModelGroupDecision(modelGroupOwner, modelGroupRoute);
                if (routeTaskEffortAtSend) setRouteTaskEffort(null);
                writeDeviceModelGroupRouteNote(modelGroupOwner, remoteSessionId, buildModelGroupRouteNote(
                  modelGroupRoute,
                  keptModelNameForGroupNote(sendBaseRoute.persistedAgentKind, sendBaseRoute.providerId, sendBaseRoute.model),
                  t, i18n.resolvedLanguage ?? i18n.language, modelGroupLocationName, modelGroupHarnessName,
                ));
              } else toast.warning(t('modelGroups.picker.bindingUnconfirmed'));
            }
            const remoteSendWorkingDir = created.workDir ?? remoteWorkingDir;
            const remoteSlashFirst =
              /^\/(\S+)(?:\s+(.*))?$/s.test(message) || !!leadingSlashInvocation(message);
            const remoteDirectSend =
              !shouldEnableCollab && !remoteSlashFirst && !!remoteSendWorkingDir;
            commitRemoteSessionHandoff({
              deviceId,
              deviceName,
              remoteSessionId,
              workDir: created.workDir,
              createArgs,
              nowIso,
              logTag: 'draft send',
              markFirstSend: remoteDirectSend,
              discardModelGroupPreview: !bindingConfirmed,
            });
            rememberRecoverableHandoff(remoteSessionId, 'message', message, currentBuiltInSkillIntent());
            markedStartingSessionId = remoteSessionId;
            failedPreview = () => {
              if (!isCurrentDataOwner()) return;
              restoreRemoteOptimisticDraft(remoteSessionId, recoveryFragment());
              remoteProjectsStore.clearCreationPreview(remoteSessionId);
              void deliverRecoverableHandoff(remoteSessionId, () => true);
            };
            if (!isRoutedPluginEngine) {
              carryDraftFavoriteAnchorToSession(
                remoteSessionId,
                persistedAgentKind,
                createArgs.model,
                createArgs.providerId ?? null,
              );
            }
            const rehydratedFiles = await attachmentCopy;
            if (!isCurrentDataOwner()) {
              throw new RemotePrecreatedWorktreeOwnerChangedError();
            }
            if (!remoteProjectsStore.getCreationPreview(remoteSessionId)) return;
            if (remoteDirectSend && remoteSendWorkingDir) {
              makerChatStore.setSessionRuntime(remoteSessionId, {
                ...(createArgs.agentKind !== 'acp' ? { agentKind: createArgs.agentKind } : {}),
                fastMode: createArgs.fastMode,
                planModeEnabled: createArgs.planMode ?? false,
                sessionProviderId: createArgs.providerId ?? null,
              });
              const accepted = await deliverRecoverableHandoff(remoteSessionId, () =>
                makerChatStore.sendMessage(
                  remoteSessionId,
                  message,
                  createArgs.model,
                  createArgs.effort,
                  createArgs.permissionMode,
                  remoteSendWorkingDir,
                  rehydratedFiles,
                  mentions,
                  {
                    ...(opts?.quotesEncoded ? { quotesEncoded: true } : {}),
                    ...(opts?.voiceDictation ? { voiceDictation: true } : {}),
                    ...(opts?.agentReferences?.length
                      ? { agentReferences: opts.agentReferences }
                      : {}),
                    ...(opts?.pastedTextRanges?.length
                      ? { pastedTextRanges: opts.pastedTextRanges }
                      : {}),
                    ...(opts?.slashCommandRanges !== undefined
                      ? { slashCommandRanges: opts.slashCommandRanges }
                      : {}),
                    firstMessageIdentity,
                    beforeEnqueue: async () => {
                      try {
                        await ensureActiveRemoteSessionSubscription(deviceId, remoteSessionId);
                      } catch (err) {
                        log.warn('[draft send] subscribe before remote first send failed', err);
                      }
                      return true;
                    },
                    onRemoteOptimisticFailure: (clientId) => {
                      restoreRemoteOptimisticDraft(remoteSessionId, { ...recoveryFragment(), clientId });
                      remoteProjectsStore.clearPendingTitlePreview(remoteSessionId);
                      remoteProjectsStore.clearPendingFirstSend(remoteSessionId);
                    },
                  },
                ),
              ).catch((err: unknown) => {
                log.warn('[draft send] remote first send threw; handing off to SessionView', err);
                return false;
              });
              if (!isCurrentDataOwner() || !remoteProjectsStore.getCreationPreview(remoteSessionId)) return;
              if (accepted) {
                remoteProjectsStore.clearCreationPreview(remoteSessionId);
                opts?.onAccepted?.();
                return;
              }
              remoteProjectsStore.clearPendingFirstSend(remoteSessionId);
            }
            setPending(remoteSessionId, {
              text: message,
              builtInSkillIntent: currentBuiltInSkillIntent(),
              ...(selectedAgentCommand ? { selectedSlashCommand: selectedAgentCommand } : {}),
              files: rehydratedFiles,
              mentions,
              ...(shouldEnableCollab && effectiveCollab.team
                ? { firstMessageIdentity, remoteCollab: { deviceId, pendingLeadInput: message, team: effectiveCollab.team } }
                : remoteCollabOptions
                  ? { remoteCollab: { deviceId, pendingLeadInput: message, options: remoteCollabOptions } }
                  : {}),
              ...(opts?.quotesEncoded ? { quotesEncoded: true } : {}),
              ...(opts?.voiceDictation ? { voiceDictation: true } : {}),
              ...(opts?.agentReferences?.length ? { agentReferences: opts.agentReferences } : {}),
              ...(opts?.pastedTextRanges?.length
                ? { pastedTextRanges: opts.pastedTextRanges }
                : {}),
              ...(opts?.slashCommandRanges !== undefined
                ? { slashCommandRanges: opts.slashCommandRanges }
                : {}),
            });
            opts?.onAccepted?.();
            const pendingPreview = remoteProjectsStore.getCreationPreview(remoteSessionId);
            if (pendingPreview) remoteProjectsStore.setCreationPreview({ ...pendingPreview, handedOff: true });
            return;
          }

          try {
            const wd = selectedWorkingDir;
            if (wd && !isRemoteProjectDraft && !sharedSessionId && persistedAgentKind !== 'pi' && persistedAgentKind !== 'acp') {
              const targetConvertKind = persistedAgentKind === 'cc' ? 'claude-code' : persistedAgentKind;
              const r =
                prefetchedCrossAgentDetect &&
                wd === selectedWorkingDir &&
                targetConvertKind === prefetchConvertAgentKind
                  ? await prefetchedCrossAgentDetect
                  : await crossAgentConvertService.detect(wd, targetConvertKind);
              if (r && r.items.length > 0) {
                await crossAgentDialog.runMigrationFlow(r.items);
              }
            }
          } catch (err) {
            log.warn('[cross-agent migration] non-fatal', err);
          }

          const workingDir = selectedWorkingDir;
          const wt = selectedWorktree;
          const isLocalWorktreeSend = !isRemoteProjectDraft && wt.enabled && !!wt.baseRepo;
          const sessionId = sharedSessionId ?? prepareProvisionalDraftForSend(
            {
              id: localDraftSessionIdRef.current,
              agentKind: persistedAgentKind,
              model,
              effort: submittedEffort,
              permissionMode,
              fastMode: effectiveFastMode,
              planModeEnabled: effectivePlanMode,
              workingDir,
              workspaceKind: workingDir ? 'project' : 'dialogue',
              extraDirs: effectiveExtraDirs,
              writableDirs: effectiveWritableDirs,
              remoteHostId: workingDir ? (effectiveRemoteHostId ?? undefined) : undefined,
              agentDeviceId: routeAgentDeviceId ?? undefined,
              providerId,
            },
            makeDraftSessionId,
            isLocalWorktreeSend ? { disallowReuse: true } : undefined,
          );
          const optimisticTitle = optimisticFirstMessageTitle(
            message,
            files,
            mentions,
            opts,
            autoTitleLabels,
          );
          if (optimisticTitle) {
            emitAutoTitlePreview(sessionId, optimisticTitle);
            optimisticTitleSessionId = sessionId;
          }
          if (!isRemoteProjectDraft && wt.enabled && wt.baseRepo) {
            const baseRepo = wt.baseRepo;

            let name = wt.name.trim();
            if (!name) {
              const suggestResp = await window.electronAPI.worktreeSuggestName({ baseRepo });
              name = (suggestResp.name ?? '').trim();
            }
            if (!name) name = `auto-${Date.now().toString(36).slice(-6)}`;

            if (!dataOwnerAtSend.dataOwnerId || !isCurrentDataOwner()) return;
            let branchName = getBranchName(name);
            const newSession = await createSession({
              id: sessionId,
              agentKind: persistedAgentKind,
              model,
              effort: submittedEffort,
              permissionMode,
              fastMode: effectiveFastMode,
              planModeEnabled: effectivePlanMode,
              workingDir: workingDir ?? baseRepo,
              workspaceKind: 'project',
              extraDirs: effectiveExtraDirs,
              writableDirs: effectiveWritableDirs,
              remoteHostId: effectiveRemoteHostId ?? undefined,
              ...(routeAgentDeviceId ? { agentDeviceId: routeAgentDeviceId } : {}),
              providerId,
            });
            if (!isCurrentDataOwner()) return;
            if (!newSession) {
              if (optimisticTitleSessionId) emitAutoTitlePreviewCleared(optimisticTitleSessionId);
              toastCreateSessionFailed();
              return;
            }
            rememberCreatedWorkspace();
            if (shouldRememberPermission) setDraftPermissionMode(permissionMode);
            if (!isRoutedPluginEngine) {
              carryDraftFavoriteAnchorToSession(newSession.id, persistedAgentKind, model, providerId);
            }
            if (effectivePlanMode) patchActivePrefs({ planMode: false });

            const sendAt = new Date();
            sessionsStore.patchLocal(newSession.id, {
              userSendAt: sendAt.toISOString(),
              updatedAt: sendAt.toISOString(),
            });
            markSessionStarting(newSession.id);
            markedStartingSessionId = newSession.id;
            sessionService.touchUserSend(newSession.id, sendAt.getTime(), dataOwnerAtSend).catch((err) => {
              log.warn('[draft worktree send] touchUserSend failed', err);
            });
            makerChatStore.setSessionRuntime(newSession.id, {
              ...(isRoutedPluginEngine
                ? { sessionProviderId: providerId ?? null }
                : { agentKind: persistedAgentKind === 'cc' ? 'claude-code' : persistedAgentKind }),
              fastMode: effectiveFastMode,
              planModeEnabled: effectivePlanMode,
              remoteHostId: effectiveRemoteHostId ?? null,
            });
            const namingWithModel = getWorktreeModelNamingEnabled() && message.trim().length > 0;
            const firstMessageIdentity = { clientId: makeDraftSessionId(), createdAt: sendAt.toISOString() };
            const firstAttachments = buildUserMessageAttachmentPayload(files);
            worktreeCreationStore.set(newSession.id, {
              status: 'creating',
              name: namingWithModel ? '' : branchName,
              message: {
                ...firstMessageIdentity, role: 'user', content: message,
                images: firstAttachments.imageAttachments, files: firstAttachments.fileAttachments,
                quotesEncoded: opts?.quotesEncoded, agentReferences: opts?.agentReferences,
                pastedTextRanges: opts?.pastedTextRanges, slashCommandRanges: opts?.slashCommandRanges,
              },
            });

            const preNavDraftDoc = opts?.recoveryDraftDoc ?? sourceDraft?.text ?? null;
            const preNavBrowserComments = sourceDraft?.browserComments ?? [];
            submission.clearIfUnchanged();
            if (stillOnSubmittingPage()) {
              setAlternateModel(null);
              resetDraftWorkspaceAfterSend();
              navigate(`/cc-agent/${newSession.id}`, { replace: true, flushSync: true });
            }

            void (async () => {
              let rehomedFiles = files;
              let rehomedComments = preNavBrowserComments;
              const restoreFirstMessageDraft = () => {
                if (!isCurrentDataOwner()) return;
                flushDraft(newSession.id);
                restoreRemoteOptimisticDraft(newSession.id, {
                  clientId: firstMessageIdentity.clientId,
                  text: preNavDraftDoc ?? plainTextToTiptapDoc(builtInSkillIntent ? builtInSkillDraftMessage : message),
                  ...(builtInSkillIntent ? { builtInSkillIntent } : {}),
                  attachments: excludeCommentScreenshots(rehomedFiles, rehomedComments),
                  browserComments: rehomedComments,
                  ...(opts?.voiceDictation ? { voiceDictation: true } : {}),
                });
                emitAutoTitlePreviewCleared(newSession.id);
                clearSessionStarting(newSession.id);
              };
              try {
                rehomedFiles = await rehomeDraftAttachments(files, newSession.id, {
                  draftKey: NEW_MAKER_DRAFT_KEY,
                  onCopied: (copied) => {
                    if (!isCurrentDataOwner()) return;
                    const preview = worktreeCreationStore.get(newSession.id);
                    if (preview?.status !== 'creating' || !preview.message) return;
                    const attachments = buildUserMessageAttachmentPayload(copied);
                    worktreeCreationStore.set(newSession.id, {
                      ...preview, message: { ...preview.message, images: attachments.imageAttachments, files: attachments.fileAttachments },
                    });
                  },
                });
                if (!isCurrentDataOwner()) return;
                rehomedComments = rewriteBrowserCommentsFromRehomedFiles(
                  preNavBrowserComments,
                  rehomedFiles,
                );
                if (namingWithModel) {
                  name = await resolveTaskWorktreeName(message, name);
                  if (!isCurrentDataOwner()) {
                    worktreeCreationStore.clear(newSession.id);
                    clearSessionStarting(newSession.id);
                    return;
                  }
                  branchName = getBranchName(name);
                  worktreeCreationStore.set(newSession.id, {
                    status: 'creating',
                    name: branchName,
                  });
                }
                const onDemandRequest = onDemandWorktreeRequest(
                  wt.onDemand && !shouldEnableCollab, persistedAgentKind, routeAgentDeviceId,
                );
                const resp = await window.electronAPI.worktreeCreate({
                  ...onDemandRequest,
                  sessionId: newSession.id,
                  baseRepo,
                  name,
                  sourceBranch: wt.sourceBranch.trim() || 'HEAD',
                  ...('onDemand' in onDemandRequest && workingDir && workingDir !== baseRepo
                    ? { projectDir: workingDir } : {}),
                  ...(wt.sparseProfile ? { sparseProfile: wt.sparseProfile } : {}),
                });
                if (!resp.ok) {
                  worktreeCreationStore.set(newSession.id, {
                    status: 'failed',
                    name: branchName,
                    error: resp.error.message ?? resp.error.kind,
                  });
                  restoreFirstMessageDraft();
                  return;
                }
                if (resp.temporaryLocation) toast.warning(t('ccAgent.draft.worktreeTemporaryLocation'));
                if (resp.meta.multiboxWarnings?.length) {
                  toast.warning(resp.meta.multiboxWarnings.join('\n'));
                }

                branchName = resp.meta.branch;
                worktreeCreationStore.set(newSession.id, {
                  status: 'creating',
                  name: branchName,
                });
                const newDir = resp.meta.path;
                const latestSession = await sessionService.get(newSession.id).catch((err) => {
                  log.warn('[draft worktree send] get latest session failed', err);
                  return null;
                });
                if (latestSession?.status !== 'active') {
                  worktreeCreationStore.set(newSession.id, {
                    status: 'failed',
                    name: branchName,
                    error: t('ccAgent.draft.sessionInactive'),
                  });
                  restoreFirstMessageDraft();
                  return;
                }
                try {
                  await sessionService.update(newSession.id, { workingDir: newDir });
                  sessionsStore.patchLocal(newSession.id, { workingDir: newDir });
                } catch (err) {
                  log.error('[draft worktree send] update session workingDir failed', err);
                  worktreeCreationStore.set(newSession.id, {
                    status: 'failed',
                    name: branchName,
                    error: err instanceof Error ? err.message : String(err),
                  });
                  restoreFirstMessageDraft();
                  return;
                }
                await refreshWorktreeForSession(newSession.id);

                let deferredUiAssignment: DeferredUiAssignment | undefined;
                if (shouldEnableCollab && effectiveCollab.team) {
                  const team = await startNewTaskTeam(newSession.id, effectiveCollab.team, message, { firstMessageIdentity, leadTitle: newSession.title });
                  if (!isCurrentDataOwner()) return;
                  if (team && getCurrentRoutePath() === `/cc-agent/${newSession.id}`) {
                    void revealOrcaWorkersTab(newSession.id, { focusWorkerSessionId: team.workerSessionId }).catch((err) => {
                      log.warn('[draft worktree send] could not open collaboration sidebar', err);
                    });
                  }
                } else if (shouldEnableCollab) {
                  try {
                    const orcaOptions = await draftEnableOrcaOptions(
                      effectiveCollab,
                      localProviders,
                      !localProvidersLoading,
                      true,
                    );
                    if (!isCurrentDataOwner()) return;
                    const result = await window.electronAPI.maker.enableOrca(
                      newSession.id,
                      orcaOptions,
                    );
                    deferredUiAssignment = createDeferredUiAssignment({
                      options: orcaOptions,
                      workerSessionId: result.workerSessionId,
                      snapshotBeforeMs: result.uiAssignmentSnapshotBeforeMs,
                    });
                    rememberDeferredUiAssignment(newSession.id, deferredUiAssignment);
                    if (getCurrentRoutePath() === `/cc-agent/${newSession.id}`) {
                      await revealOrcaWorkersTab(newSession.id, {
                        focusWorkerSessionId: result.workerSessionId,
                      });
                      navigate(`/cc-agent/${newSession.id}`, { replace: true });
                    }
                  } catch (err) {
                    log.error(
                      '[draft worktree send] enableOrca failed (continuing as single session)',
                      err,
                    );
                    toast.error(
                      getCollaborationStartErrorMessage(err, t, {
                        continueAsSingleSession: true,
                        executionDeviceName: deviceLinkDisplayName(
                          deviceDirectory,
                          effectiveCollab.workerConfig?.executionDeviceId,
                        ),
                      }),
                    );
                  }
                }

                if (!(await resolveBuiltInSkillForDirectory(newDir))) {
                  if (!isCurrentDataOwner()) return;
                  worktreeCreationStore.set(newSession.id, {
                    status: 'failed',
                    name: branchName,
                    error: t('settings.ghosts.page.creatorUnavailable'),
                  });
                  restoreFirstMessageDraft();
                  return;
                }

                if (bindLocalGroupBeforeSend) {
                  await prepareModelGroup(newSession.id);
                  if (!isCurrentDataOwner()) return;
                }
                const worktreeAgentKind = isRoutedPluginEngine
                  ? null
                  : persistedAgentKind === 'cc'
                    ? 'claude-code'
                    : persistedAgentKind;
                const worktreeSlashMatch = worktreeAgentKind && !builtInSkillIntent && !selectedAgentCommand
                  ? message.match(/^\/(\S+)(?:\s+(.*))?$/s)
                  : null;
                let worktreeDesktopCommand = false;
                let worktreeCommandLookupFailed = false;
                if (worktreeSlashMatch && worktreeAgentKind) {
                  let lookupTimer: ReturnType<typeof setTimeout> | undefined;
                  try {
                    const commands = await Promise.race([
                      loadAllCommands(worktreeAgentKind, newDir, { sessionId: newSession.id }).catch(() => null),
                      new Promise<null>((resolve) => {
                        lookupTimer = setTimeout(() => resolve(null), 10_000);
                      }),
                    ]);
                    if (!isCurrentDataOwner()) return;
                    if (commands === null) {
                      worktreeCommandLookupFailed = true;
                    } else {
                      const cmdName = worktreeSlashMatch[1].toLowerCase();
                      worktreeDesktopCommand = commands.find((command) => command.name.toLowerCase() === cmdName)?.kind === 'desktop';
                    }
                  } finally {
                    if (lookupTimer !== undefined) clearTimeout(lookupTimer);
                  }
                }
                if (worktreeDesktopCommand) {
                  const hadTeamStart = Boolean(shouldEnableCollab && effectiveCollab.team);
                  const expiredDraft = {
                    text: preNavDraftDoc ?? plainTextToTiptapDoc(message),
                    attachments: excludeCommentScreenshots(rehomedFiles, rehomedComments),
                    browserComments: rehomedComments,
                  };
                  const recordedAt = Date.now();
                  const recorded = rememberRecoverableHandoff(
                    newSession.id, 'message', message, currentBuiltInSkillIntent(), expiredDraft, recordedAt,
                  );
                  const restoreExpiredDesktopCommand = async () => {
                    if (!isCurrentDataOwner()) return;
                    if (hadTeamStart) orcaTeamEnableRuns.captureLeadInputRejection(newSession.id)?.();
                    let currentSession: Awaited<ReturnType<typeof sessionService.get>> | null;
                    try {
                      currentSession = await sessionService.get(newSession.id);
                    } catch {
                      return;
                    }
                    if (!isCurrentDataOwner() || currentSession?.status !== 'active') return;
                    flushDraft(newSession.id);
                    if (getComposerDraftPresence(newSession.id)) return;
                    const payload = takeRecoverableHandoffPayload(newSession.id, 'message');
                    if (!payload && recorded && Date.now() - recordedAt <= RECOVERY_TTL_MS) return;
                    restoreFirstMessageDraft();
                  };
                  setPending(newSession.id, {
                    text: message,
                    builtInSkillIntent: currentBuiltInSkillIntent(),
                    ...(selectedAgentCommand ? { selectedSlashCommand: selectedAgentCommand } : {}),
                    files: rehomedFiles,
                    mentions,
                    ...(preNavDraftDoc ? { recoveryDraftDoc: preNavDraftDoc } : {}),
                    ...(rehomedComments.length > 0 ? { browserComments: rehomedComments } : {}),
                    ...(opts?.quotesEncoded ? { quotesEncoded: true } : {}),
                    ...(opts?.voiceDictation ? { voiceDictation: true } : {}),
                    ...(opts?.agentReferences?.length ? { agentReferences: opts.agentReferences } : {}),
                    ...(opts?.pastedTextRanges?.length
                      ? { pastedTextRanges: opts.pastedTextRanges }
                      : {}),
                    ...(opts?.slashCommandRanges !== undefined
                      ? { slashCommandRanges: opts.slashCommandRanges }
                      : {}),
                    ...(hadTeamStart ? { teamLeadInputPending: true } : {}),
                    ...(deferredUiAssignment ? { deferredUiAssignment } : {}),
                    onExpire: () => {
                      void restoreExpiredDesktopCommand();
                    },
                  });
                  writePluginRouteNote(newSession.id);
                  opts?.onAccepted?.();
                  worktreeCreationStore.clear(newSession.id);
                  return;
                }
                const dispatchedMessage = builtInSkillIntent || !worktreeAgentKind || worktreeCommandLookupFailed ? message : await rewritePiSkillMessageForSend({
                  agentKind: worktreeAgentKind,
                  message,
                  workingDir: newDir,
                  sessionId: newSession.id,
                });
                const rebaseRanges = <T extends { start: number; end: number }>(
                  ranges: readonly T[] | undefined,
                ): T[] | undefined => {
                  if (!ranges) return undefined;
                  return rebaseInlineRangesAfterSlashCommandRewrite(
                    ranges,
                    message,
                    dispatchedMessage,
                  );
                };
                const acceptTeamLeadInput = shouldEnableCollab && effectiveCollab.team
                  ? orcaTeamEnableRuns.captureLeadInputAcceptance(newSession.id) : undefined;
                const accepted = await makerChatStore.sendMessage(
                  newSession.id,
                  dispatchedMessage,
                  model,
                  submittedEffort,
                  permissionMode,
                  newDir,
                  rehomedFiles,
                  mentions,
                  {
                    firstMessageIdentity,
                    ...(shouldEnableCollab && effectiveCollab.team ? {
                      onLocalInputRejected: orcaTeamEnableRuns.captureLeadInputRejection(newSession.id),
                    } : {}),
                    ...(opts?.quotesEncoded ? { quotesEncoded: true } : {}),
                    ...(opts?.voiceDictation ? { voiceDictation: true } : {}),
                    ...(opts?.agentReferences?.length
                      ? { agentReferences: rebaseRanges(opts.agentReferences) }
                      : {}),
                    ...(opts?.pastedTextRanges?.length
                      ? { pastedTextRanges: rebaseRanges(opts.pastedTextRanges) }
                      : {}),
                    ...(opts?.slashCommandRanges !== undefined
                      ? { slashCommandRanges: rebaseRanges(opts.slashCommandRanges) }
                      : {}),
                  },
                );
                if (accepted) {
                  acceptTeamLeadInput?.();
                  opts?.onAccepted?.();
                  writePluginRouteNote(newSession.id);
                  if (!shouldEnableCollab || !effectiveCollab.team) void dispatchDeferredUiAssignment(newSession.id, deferredUiAssignment).catch(
                    (err) => {
                      log.error('[draft worktree send] deferred Worker assignment failed', err);
                      toast.error(t('newChat.collaboration.assignmentFailed'));
                    },
                  );
                } else {
                  restoreFirstMessageDraft();
                  if (deferredUiAssignment) toast.error(t('newChat.collaboration.assignmentFailed'));
                }
                worktreeCreationStore.clear(newSession.id);
              } catch (err) {
                log.error('[draft worktree send]', err);
                worktreeCreationStore.set(newSession.id, {
                  status: 'failed',
                  name: branchName,
                  error: err instanceof Error ? err.message : String(err),
                });
                restoreFirstMessageDraft();
              }
            })();

            return;
          }

          const carryLocalFavoriteAnchor = (targetSessionId: string) => {
            if (!isRoutedPluginEngine) {
              carryDraftFavoriteAnchorToSession(targetSessionId, persistedAgentKind, model, providerId);
            }
          };
          const needsSlashHandoff = !isRoutedPluginEngine && (
            /^\/(\S+)(?:\s+(.*))?$/s.test(message) ||
            (capabilityAgentKind === 'pi' && !!leadingSlashInvocation(message))
          );
          if (effectiveWritableDirs.length === 0 && !shouldEnableCollab && !needsSlashHandoff) {
            const nowIso = new Date().toISOString();
            const firstMessageIdentity = { clientId: makeDraftSessionId(), createdAt: nowIso };
            const submittedDraft = {
              text:
                opts?.recoveryDraftDoc ??
                sourceDraft?.text ??
                plainTextToTiptapDoc(builtInSkillIntent ? builtInSkillDraftMessage : message),
              attachments: excludeCommentScreenshots(files, sourceDraft?.browserComments ?? []),
              browserComments: sourceDraft?.browserComments ?? [],
              ...(builtInSkillIntent ? { builtInSkillIntent } : {}),
            };
            const previewArgs = {
              agentKind: isRoutedPluginEngine ? ('acp' as const) : capabilityAgentKind,
              id: sessionId,
              ...(workingDir ? { workingDir } : {}),
              workspaceKind: (workingDir ? 'project' : 'dialogue') as 'project' | 'dialogue',
              model,
              effort: submittedEffort as Effort | '',
              permissionMode,
              fastMode: effectiveFastMode,
              ...(sharedPlanMode ? { planMode: true } : {}),
              ...(effectiveExtraDirs.length > 0 ? { extraDirs: effectiveExtraDirs } : {}),
              ...(providerId ? { providerId } : {}),
              ...(routeAgentDeviceId ? { agentDeviceId: routeAgentDeviceId } : {}),
            };
            const previewMessage = {
              ...firstMessageIdentity,
              role: 'user' as const,
              content: message,
              quotesEncoded: opts?.quotesEncoded,
              agentReferences: opts?.agentReferences,
              pastedTextRanges: opts?.pastedTextRanges,
              slashCommandRanges: opts?.slashCommandRanges,
            };
            const initialPreview = buildTaskCreationPreview(
              sessionId,
              workingDir,
              previewArgs,
              nowIso,
              optimisticTitle,
              previewMessage,
              files,
              'task',
            );
            sessionsStore.setCreationPreview(
              workingDir && effectiveRemoteHostId
                ? {
                    ...initialPreview,
                    row: { ...initialPreview.row, remoteHostId: effectiveRemoteHostId },
                  }
                : initialPreview,
            );
            markSessionStarting(sessionId);
            markedStartingSessionId = sessionId;
            let recoveredFiles = files;
            const attachmentCopy = rehomeDraftAttachments(files, sessionId, {
              draftKey: NEW_MAKER_DRAFT_KEY,
              onCopied: (copied) => {
                recoveredFiles = copied;
                if (isCurrentDataOwner()) {
                  updateRemoteCreationAttachments(sessionId, copied, sessionsStore);
                }
              },
            }).catch(() => files);
            const recoveryFragment = () => {
              const browserComments = rewriteBrowserCommentsFromRehomedFiles(
                submittedDraft.browserComments,
                recoveredFiles,
              );
              return {
                ...submittedDraft,
                clientId: firstMessageIdentity.clientId,
                attachments: excludeCommentScreenshots(recoveredFiles, browserComments),
                browserComments,
                ...(opts?.voiceDictation ? { voiceDictation: true } : {}),
              };
            };
            failedPreview = () => {
              if (!isCurrentDataOwner()) return;
              const preview = sessionsStore.getCreationPreview(sessionId);
              if (!preview) return;
              clearSessionStarting(sessionId);
              if (optimisticTitleSessionId) emitAutoTitlePreviewCleared(optimisticTitleSessionId);
              const editAfterFailure = async () => {
                const editingRoute = getCurrentRoutePath();
                await attachmentCopy;
                if (
                  getCurrentRoutePath() !== editingRoute ||
                  !isCurrentDataOwner() ||
                  !sessionsStore.getCreationPreview(sessionId)
                ) {
                  return;
                }
                const recoveredKey = `remote-create-draft-${sessionId}`;
                flushDraft(sessionId);
                const followup = getComposerDraft(sessionId);
                if (followup) saveComposerDraft(recoveredKey, followup);
                restoreRemoteOptimisticDraft(recoveredKey, {
                  ...recoveryFragment(), suggestionRecovery: submission.suggestionRecovery,
                });
                if (shouldRememberPermission) setDraftPermissionOverride(recoveredKey, permissionMode);
                clearComposerDraftAndNotify(sessionId, { reason: 'sent' });
                patchDraft({
                  workingDir: targetDraft.workingDir,
                  explicitNoProject: targetDraft.explicitNoProject,
                  deviceLinkDeviceId: targetDraft.deviceLinkDeviceId,
                  deviceLinkDeviceName: targetDraft.deviceLinkDeviceName,
                  remoteHostId: targetDraft.remoteHostId,
                  agentDeviceId: targetDraft.agentDeviceId,
                  agentDeviceName: targetDraft.agentDeviceName,
                  extraDirs: targetDraft.extraDirs,
                  writableDirs: targetDraft.writableDirs,
                  vendor: targetDraft.vendor,
                  collab: targetDraft.collab,
                });
                if (localAlternate) setAlternateDraftModel(recoveredKey, localAlternate, true);
                sessionsStore.clearCreationPreview(sessionId);
                navigate('/cc-agent/new', {
                  replace: true,
                  state: { remoteCreationRecoveryId: sessionId },
                });
              };
              sessionsStore.setCreationPreview({ ...preview, editAfterFailure });
            };
            const sessionCreationPromise = createSession({
              id: sessionId,
              agentKind: persistedAgentKind,
              model,
              effort: submittedEffort,
              permissionMode,
              fastMode: effectiveFastMode,
              planModeEnabled: sharedPlanMode,
              workingDir: workingDir ?? undefined,
              workspaceKind: workingDir ? 'project' : 'dialogue',
              remoteHostId: workingDir ? (effectiveRemoteHostId ?? undefined) : undefined,
              ...(routeAgentDeviceId ? { agentDeviceId: routeAgentDeviceId } : {}),
              extraDirs: effectiveExtraDirs,
              writableDirs: effectiveWritableDirs,
              providerId,
            });
            submission.clearIfUnchanged();
            if (stillOnSubmittingPage()) {
              setAlternateModel(null);
              pendingWorkspaceToken = beginPendingCreatedWorkspace();
              resetDraftWorkspaceAfterSend();
              navigate(`/cc-agent/${sessionId}`, { replace: true, flushSync: true });
            }
            const newSession = await sessionCreationPromise;
            if (!isCurrentDataOwner()) return;
            if (!newSession) {
              if (optimisticTitleSessionId) emitAutoTitlePreviewCleared(optimisticTitleSessionId);
              failedPreview();
              toastCreateSessionFailed();
              return;
            }
            rememberCreatedWorkspace();
            if (shouldRememberPermission) setDraftPermissionMode(permissionMode);
            carryLocalFavoriteAnchor(newSession.id);
            if (effectivePlanMode) patchActivePrefs({ planMode: false });
            makerChatStore.setSessionRuntime(newSession.id, {
              ...(isRoutedPluginEngine
                ? { sessionProviderId: providerId ?? null }
                : { agentKind: capabilityAgentKind }),
              fastMode: effectiveFastMode,
              planModeEnabled: sharedPlanMode,
              remoteHostId: workingDir ? (effectiveRemoteHostId ?? null) : null,
            });
            sessionsStore.patchLocal(newSession.id, { userSendAt: nowIso, updatedAt: nowIso });
            failedPreview = () => {
              if (!isCurrentDataOwner()) return;
              flushDraft(newSession.id);
              restoreRemoteOptimisticDraft(newSession.id, recoveryFragment());
              sessionsStore.clearCreationPreview(sessionId);
              emitAutoTitlePreviewCleared(newSession.id);
              clearSessionStarting(newSession.id);
            };
            const rehydratedFiles = await attachmentCopy;
            if (!isCurrentDataOwner()) return;
            const sendWorkingDir = workingDir ?? newSession.workingDir;
            if (!sendWorkingDir) {
              log.error('[draft send] created session missing workingDir');
              failedPreview();
              return;
            }
            if (bindLocalGroupBeforeSend) {
              await prepareModelGroup(newSession.id);
              if (!isCurrentDataOwner()) return;
            }
            const dispatchedMessage = isRoutedPluginEngine
              ? message
              : await rewritePiSkillMessageForSend({
                  agentKind: capabilityAgentKind,
                  message,
                  workingDir: sendWorkingDir,
                  sessionId: newSession.id,
                });
            if (!isCurrentDataOwner()) return;
            const rebaseRanges = <T extends { start: number; end: number }>(
              ranges: readonly T[] | undefined,
            ): T[] | undefined => {
              if (!ranges) return undefined;
              return rebaseInlineRangesAfterSlashCommandRewrite(ranges, message, dispatchedMessage);
            };
            const accepted = await makerChatStore.sendMessage(
              newSession.id,
              dispatchedMessage,
              model,
              submittedEffort,
              permissionMode,
              sendWorkingDir,
              rehydratedFiles,
              mentions,
              {
                firstMessageIdentity,
                ...(opts?.quotesEncoded ? { quotesEncoded: true } : {}),
                ...(opts?.voiceDictation ? { voiceDictation: true } : {}),
                ...(opts?.agentReferences?.length
                  ? { agentReferences: rebaseRanges(opts.agentReferences) }
                  : {}),
                ...(opts?.pastedTextRanges?.length
                  ? { pastedTextRanges: rebaseRanges(opts.pastedTextRanges) }
                  : {}),
                ...(opts?.slashCommandRanges !== undefined
                  ? { slashCommandRanges: rebaseRanges(opts.slashCommandRanges) }
                  : {}),
              },
            );
            if (!isCurrentDataOwner()) return;
            if (accepted) {
              sessionsStore.clearCreationPreview(sessionId);
              opts?.onAccepted?.();
              writePluginRouteNote(newSession.id);
            } else {
              failedPreview();
            }
            return;
          }

          const newSession = await createSession({
            id: sessionId,
            agentKind: persistedAgentKind,
            model,
            effort: submittedEffort,
            permissionMode,
            fastMode: effectiveFastMode,
            planModeEnabled: sharedPlanMode,
            workingDir: workingDir ?? undefined,
            workspaceKind: workingDir ? 'project' : 'dialogue',
            remoteHostId: workingDir ? (effectiveRemoteHostId ?? undefined) : undefined,
            ...(routeAgentDeviceId ? { agentDeviceId: routeAgentDeviceId } : {}),
            extraDirs: effectiveExtraDirs,
            writableDirs: effectiveWritableDirs,
            providerId,
          });
          if (!newSession) {
            if (optimisticTitleSessionId) emitAutoTitlePreviewCleared(optimisticTitleSessionId);
            toastCreateSessionFailed();
            return;
          }
          rememberCreatedWorkspace();
          if (shouldRememberPermission && isCurrentDataOwner()) {
            setDraftPermissionMode(permissionMode);
          }
          carryLocalFavoriteAnchor(newSession.id);
          if (effectivePlanMode) patchActivePrefs({ planMode: false });
          makerChatStore.setSessionRuntime(newSession.id, {
            ...(isRoutedPluginEngine
              ? { sessionProviderId: providerId ?? null }
              : { agentKind: capabilityAgentKind }),
            fastMode: effectiveFastMode,
            planModeEnabled: sharedPlanMode,
            remoteHostId: workingDir ? (effectiveRemoteHostId ?? null) : null,
          });

          {
            const iso = new Date().toISOString();
            sessionsStore.patchLocal(newSession.id, { userSendAt: iso, updatedAt: iso });
            markSessionStarting(newSession.id);
            markedStartingSessionId = newSession.id;
          }

          let orcaNavTarget: string | null = null;
          let orcaWorkersRevealState: { focusWorkerSessionId: string } | null = null;
          let deferredUiAssignment: DeferredUiAssignment | undefined;
          const newTaskTeam = shouldEnableCollab ? effectiveCollab.team : undefined;
          const teamFirstMessageIdentity = newTaskTeam
            ? { clientId: makeDraftSessionId(), createdAt: new Date().toISOString() } : undefined;
          if (shouldEnableCollab && !newTaskTeam) {
            try {
              const orcaOptions = await draftEnableOrcaOptions(
                effectiveCollab,
                localProviders,
                !localProvidersLoading,
                true,
              );
              if (!isCurrentDataOwner()) return;
              const result = await window.electronAPI.maker.enableOrca(newSession.id, orcaOptions);
              deferredUiAssignment = createDeferredUiAssignment({
                options: orcaOptions,
                workerSessionId: result.workerSessionId,
                snapshotBeforeMs: result.uiAssignmentSnapshotBeforeMs,
              });
              rememberDeferredUiAssignment(newSession.id, deferredUiAssignment);
              orcaNavTarget = `/cc-agent/${newSession.id}`;
              orcaWorkersRevealState = { focusWorkerSessionId: result.workerSessionId };
            } catch (err) {
              log.error('[draft send] enableOrca failed (continuing as single session)', err);
              toast.error(
                getCollaborationStartErrorMessage(err, t, {
                  continueAsSingleSession: true,
                  executionDeviceName: deviceLinkDisplayName(
                    deviceDirectory,
                    effectiveCollab.workerConfig?.executionDeviceId,
                  ),
                }),
              );
            }
          }

          const rehydratedFiles = await rehomeDraftAttachments(files, newSession.id);
          const sendWorkingDir = workingDir ?? newSession.workingDir;
          const preNavDraftDoc = opts?.recoveryDraftDoc ?? sourceDraft?.text ?? null;
          const preNavBrowserComments = rewriteBrowserCommentsFromRehomedFiles(
            sourceDraft?.browserComments,
            rehydratedFiles,
          );
          const restoreFirstMessageDraft = () => {
            if (newTaskTeam) flushDraft(newSession.id);
            restoreRemoteOptimisticDraft(newSession.id, {
              clientId: `local-first:${newSession.id}`,
              text: preNavDraftDoc ?? plainTextToTiptapDoc(builtInSkillIntent ? builtInSkillDraftMessage : message),
              ...(builtInSkillIntent ? { builtInSkillIntent } : {}),
              attachments: excludeCommentScreenshots(rehydratedFiles, preNavBrowserComments),
              browserComments: preNavBrowserComments,
              ...(opts?.voiceDictation ? { voiceDictation: true } : {}),
            });
            if (newTaskTeam) void deliverRecoverableHandoff(newSession.id, () => true);
            emitAutoTitlePreviewCleared(newSession.id);
            clearSessionStarting(newSession.id);
          };
          const navigateToSession = () => {
            if (!needsSlashHandoff && !stillOnSubmittingPage()) return;
            navigate(orcaNavTarget ?? `/cc-agent/${newSession.id}`, {
              replace: true,
              flushSync: true,
              state: orcaWorkersRevealState
                ? { orcaWorkersReveal: orcaWorkersRevealState }
                : undefined,
            });
          };
          const handOffDraftToSession = () => {
            submission.clearIfUnchanged();
            if (!stillOnSubmittingPage()) return;
            setAlternateModel(null);
            resetDraftWorkspaceAfterSend();
          };

          if (!sendWorkingDir) {
            log.error('[draft send] created session missing workingDir');
            restoreFirstMessageDraft();
            handOffDraftToSession();
            navigateToSession();
            return;
          }

          let navigatedWithTeam = false;
          let releaseFirstInputHandoff: (() => void) | undefined;
          try {
            if (bindLocalGroupBeforeSend) {
              await prepareModelGroup(newSession.id);
              if (!isCurrentDataOwner()) return;
            }
            if (newTaskTeam && !isCurrentDataOwner()) return;
            if (needsSlashHandoff) {
              if (newTaskTeam) {
                rememberRecoverableHandoff(newSession.id, 'message', message, currentBuiltInSkillIntent());
              }
              setPending(newSession.id, {
                text: message,
                builtInSkillIntent: currentBuiltInSkillIntent(),
                ...(selectedAgentCommand ? { selectedSlashCommand: selectedAgentCommand } : {}),
                files: rehydratedFiles,
                mentions,
                ...(opts?.quotesEncoded ? { quotesEncoded: true } : {}),
                ...(opts?.voiceDictation ? { voiceDictation: true } : {}),
                ...(opts?.agentReferences?.length ? { agentReferences: opts.agentReferences } : {}),
                ...(opts?.pastedTextRanges?.length
                  ? { pastedTextRanges: opts.pastedTextRanges }
                  : {}),
                ...(opts?.slashCommandRanges !== undefined
                  ? { slashCommandRanges: opts.slashCommandRanges }
                  : {}),
                ...(newTaskTeam ? { newTaskTeam } : {}),
                ...(teamFirstMessageIdentity ? { firstMessageIdentity: teamFirstMessageIdentity } : {}),
                ...(deferredUiAssignment ? { deferredUiAssignment } : {}),
              });
              writePluginRouteNote(newSession.id);
              handOffDraftToSession();
              navigateToSession();
              return;
            }

            if (newTaskTeam) {
              releaseFirstInputHandoff = worktreeCreationStore.holdFirstInputHandoff(newSession.id);
              rememberRecoverableHandoff(newSession.id, 'message', message, currentBuiltInSkillIntent());
              handOffDraftToSession();
              navigateToSession();
              navigatedWithTeam = true;
              const team = await startNewTaskTeam(newSession.id, newTaskTeam, message, { firstMessageIdentity: teamFirstMessageIdentity, leadTitle: newSession.title });
              if (!isCurrentDataOwner()) return;
              if (team && getCurrentRoutePath() === `/cc-agent/${newSession.id}`) {
                void revealOrcaWorkersTab(newSession.id, { focusWorkerSessionId: team.workerSessionId }).catch((err) => {
                  log.warn('[draft send] could not open collaboration sidebar', err);
                });
              }
            }

            const dispatchedMessage = isRoutedPluginEngine
              ? message
              : await rewritePiSkillMessageForSend({
                  agentKind: capabilityAgentKind,
                  message,
                  workingDir: sendWorkingDir,
                  sessionId: newSession.id,
                });
            const rebaseRanges = <T extends { start: number; end: number }>(
              ranges: readonly T[] | undefined,
            ): T[] | undefined => {
              if (!ranges) return undefined;
              return rebaseInlineRangesAfterSlashCommandRewrite(ranges, message, dispatchedMessage);
            };
            if (newTaskTeam && !isCurrentDataOwner()) return;
            const acceptTeamLeadInput = shouldEnableCollab && effectiveCollab.team
              ? orcaTeamEnableRuns.captureLeadInputAcceptance(newSession.id) : undefined;
            const sendFirstMessage = () => makerChatStore.sendMessage(
              newSession.id,
              dispatchedMessage,
              model,
              submittedEffort,
              permissionMode,
              sendWorkingDir,
              rehydratedFiles,
              mentions,
              {
                ...(teamFirstMessageIdentity ? { firstMessageIdentity: teamFirstMessageIdentity } : {}),
                ...(newTaskTeam ? {
                  onLocalInputRejected: orcaTeamEnableRuns.captureLeadInputRejection(newSession.id),
                } : {}),
                ...(opts?.quotesEncoded ? { quotesEncoded: true } : {}),
                ...(opts?.voiceDictation ? { voiceDictation: true } : {}),
                ...(opts?.agentReferences?.length
                  ? { agentReferences: rebaseRanges(opts.agentReferences) }
                  : {}),
                ...(opts?.pastedTextRanges?.length
                  ? { pastedTextRanges: rebaseRanges(opts.pastedTextRanges) }
                  : {}),
                ...(opts?.slashCommandRanges !== undefined
                  ? { slashCommandRanges: rebaseRanges(opts.slashCommandRanges) }
                  : {}),
              },
            );
            const sendPromise = newTaskTeam ? deliverRecoverableHandoff(newSession.id, sendFirstMessage) : sendFirstMessage();
            if (!navigatedWithTeam) {
              handOffDraftToSession();
              navigateToSession();
            }
            const delivery = sendPromise.then(
              (accepted) => {
                if (newTaskTeam && !isCurrentDataOwner()) return;
                if (accepted) {
                  acceptTeamLeadInput?.();
                  opts?.onAccepted?.();
                  writePluginRouteNote(newSession.id);
                  if (!shouldEnableCollab || !effectiveCollab.team) void dispatchDeferredUiAssignment(newSession.id, deferredUiAssignment).catch(
                    (err) => {
                      log.error('[draft send] deferred Worker assignment failed', err);
                      toast.error(t('newChat.collaboration.assignmentFailed'));
                    },
                  );
                } else {
                  restoreFirstMessageDraft();
                  if (deferredUiAssignment) {
                    toast.error(t('newChat.collaboration.assignmentFailed'));
                  }
                }
              },
              (err) => {
                if (newTaskTeam && !isCurrentDataOwner()) return;
                log.error('[draft send]', err);
                restoreFirstMessageDraft();
              },
            );
            if (navigatedWithTeam) await delivery;
          } catch (err) {
            if (newTaskTeam && !isCurrentDataOwner()) return;
            log.error('[draft send]', err);
            restoreFirstMessageDraft();
            if (!navigatedWithTeam) {
              handOffDraftToSession();
              navigateToSession();
            }
          } finally {
            releaseFirstInputHandoff?.();
          }
        } catch (err) {
          if (optimisticTitleSessionId) emitAutoTitlePreviewCleared(optimisticTitleSessionId);
          if (remoteOptimisticTitleSessionId) {
            remoteProjectsStore.clearPendingTitlePreview(remoteOptimisticTitleSessionId);
          }
          if (markedStartingSessionId) {
            clearSessionStarting(markedStartingSessionId);
            remoteProjectsStore.clearPendingFirstSend(markedStartingSessionId);
          }
          if (isRemotePrecreatedWorktreeOwnerChangedError(err)) return;
          const cleanupPending = isRemotePrecreatedWorktreeCleanupPendingError(err);
          const existingMessage = cleanupPending ? null
            : extractIpcError(err)?.code === 'REMOTE_CODEX_SOURCE_UNSUPPORTED'
              ? t('settings.remote.startSession.unsupportedCodexSource')
              : getRemoteCreateEngineErrorMessage(err, t, effectiveDeviceLinkDeviceId, effectiveDeviceLinkDeviceName)
                ?? getRemoteWorkingDirErrorMessage(err, t);
          const accessMessage = !cleanupPending && existingMessage == null && isDraftRemoteAccessDenied(err)
            ? t('chat.remoteError.REMOTE_AGENT_ACCESS_DENIED')
            : undefined;
          failedPreview?.(accessMessage);
          log.error('[draft send]', err);
          if (cleanupPending) {
            toast.error(getRemoteWorktreeCleanupPendingMessage(err, t), {
              action: {
                label: t('ccAgent.draft.remoteWorktreeCleanupOpenSettings'),
                onClick: () => navigate('/settings?tab=storage'),
              },
            });
          } else {
            toast.error(existingMessage ?? accessMessage ?? t('ccAgent.draft.createSessionFailed'));
          }
        } finally {
          submission.dispose();
          endPendingCreatedTaskWorkspace(pendingWorkspaceToken);
          setWtCreatingInfo(null);
          markSendInFlight(false);
        }
      })();

      return false;
    },
    [
      NEW_MAKER_DRAFT_KEY,
      sharedDraft,
      sharedDevice,
      confirm,
      activePluginEngine,
      dlPluginEngine,
      dlModelGroup,
      localModelIssueText,
      pendingWorkdirModelRestore,
      retryAvailableAgents,
      capabilityAgentKind,
      localAlternate,
      rememberedPluginEngineDeviceId,
      sendWithPluginEngine,
      draft.pluginEngine,
      resolveDetectedProjectWorktreeMode,
      sourceRoutesImplicit,
      modelGroupsConfig,
      activePluginModel,
      activeModelGroup,
      modelGroupLocationName,
      modelGroupHarnessName,
      providers,
      deviceProvidersUnsupported,
      effectiveWorkingDir,
      effectiveRemoteHostId,
      isRemoteProjectDraft,
      isDeviceLinkDraft,
      usesDeviceCatalog,
      catalogDeviceId,
      effectiveAgentDeviceId,
      remoteModelListStatus,
      remoteDraftState.status,
      remoteDraftState.value?.permissionMode,
      remoteDraftPermissionForDevice,
      deviceProviders,
      agentCatalogProviders,
      deviceProvidersLoading,
      effectiveDeviceLinkDeviceId,
      effectiveDeviceLinkDeviceName,
      rememberCreatedWorkspace,
      rememberRemotePermission,
      beginPendingCreatedWorkspace,
      clearPendingLocalWorkdirModelRestore,
      dataOwnerId,
      effectiveExtraDirs,
      effectiveWritableDirs,
      authVendor,
      persistedAgentKind,
      effectiveFastMode,
      effectivePlanMode,
      patchActivePrefs,
      effectiveCollab.enabled,
      collabPolicyEligible,
      collabPolicy.enabled,
      collabPolicy.loading,
      collabPolicy.refresh,
      collabPolicy.unavailable,
      collabPolicy.unsupported,
      effectiveCollab.worker,
      effectiveCollab.workerConfig,
      effectiveCollab.team,
      teamReviewNotice,
      selectableDevices,
      deviceDirectory,
      localProviders,
      localProvidersLoading,
      vendorAuthGate,
      createSession,
      carryDraftFavoriteAnchorToSession,
      navigate,
      crossAgentDialog.runMigrationFlow,
      attachmentState,
      refreshWorktreeForSession,
      makeRemoteWorktreeProgress,
      t,
    ],
  );

  const handleCreateGoal = useCallback(
    async (objective: string, limits: GoalLimitValues): Promise<void> => {
      if (sendInFlightRef.current || directoryRecoveryRef.current?.isSelecting()) {
        throw new Error(t('goal.newGoalDialog.busy'));
      }
      if (effectiveCollab.enabled && effectiveCollab.team && teamReviewNotice) {
        throw new Error(teamReviewNotice);
      }
      if (effectiveRemoteHostId && pendingWorkdirModelRestore) {
        retryAvailableAgents?.();
        throw new Error(t('settings.remote.startSession.modelCatalogLoading'));
      }
      if (localModelIssueText) throw new Error(localModelIssueText);
      const activeCustomModelGroup = isLocalCustomModelGroupSelection(modelGroupsConfig, activeModelGroup, isDeviceLinkDraft);
      if (rememberedPluginEngineDeviceId && !activeCustomModelGroup) {
        throw new Error(t('newChat.pluginEngines.unavailable'));
      }
      const goalBaseRoute = {
        persistedAgentKind,
        model: draftInitialModel,
        effort: draftInitialEffort,
        providerId: chatInitialProviderId,
        effectiveFastMode,
      };
      const dataOwnerAtGoal = getDataOwnerGeneration();
      const isCurrentDataOwner = () =>
        dataOwnerAtGoal.dataOwnerId === dataOwnerId &&
        isDataOwnerGenerationCurrent(dataOwnerAtGoal);
      const submittingPage = activeDraftPage.current;
      const isCurrentPage = () => submittingPage !== null && activeDraftPage.current === submittingPage;
      let rememberSubmittedPermission: (() => void) | undefined;
      const submission = captureNewTaskDraftSubmission(NEW_MAKER_DRAFT_KEY, isCurrentDataOwner, () => {
        rememberSubmittedPermission?.();
        const currentDraft = getComposerDraft(NEW_MAKER_DRAFT_KEY);
        const preservedAttachments = currentDraft?.attachments ?? [];
        const preservedComments = currentDraft?.browserComments ?? [];
        if (preservedAttachments.length > 0 || preservedComments.length > 0) {
          clearNewTaskWorkerTeamDraftMemory(NEW_MAKER_DRAFT_KEY);
          clearComposerVoiceDictation(NEW_MAKER_DRAFT_KEY);
          saveComposerDraft(NEW_MAKER_DRAFT_KEY, {
            text: null,
            attachments: preservedAttachments,
            quotes: [],
            browserComments: preservedComments,
            ...(currentDraft?.pendingGhostId ? { pendingGhostId: currentDraft.pendingGhostId } : {}),
            ...(currentDraft?.focusAtEnd ? { focusAtEnd: true } : {}),
          });
        } else {
          clearComposerDraftAndNotify(NEW_MAKER_DRAFT_KEY, { reason: 'sent' });
        }
        setAlternateModel(null);
        resetDraftWorkspaceAfterSend();
      }, {
        generation: dataOwnerAtGoal.generation,
        workingDir: effectiveWorkingDir ?? null,
        sshHostId: sshCodexDraftHostId ?? undefined,
        deviceId: catalogDeviceId ?? undefined,
      });
      const shouldRememberPermission =
        !isDeviceLinkDraft && submission.draft?.permissionModeOverride !== undefined;
      const shouldRememberRemotePermission = Boolean(
        isDeviceLinkDraft && effectiveDeviceLinkDeviceId && remoteDraftPermissionForDevice !== null,
      );
      const remoteStoredPermission = remoteDraftState.value?.permissionMode;
      markSendInFlight(true);
      let goalSessionId: string | null = null;
      let optimisticGoalTitle: string | null = null;
      let remoteGoalTitlePreviewId: string | null = null;
      let releaseFirstInputHandoff: (() => void) | undefined;
      try {
        let selectedWorktree = { ...wtRef.current };
        const selectedWorkingDir = newTaskTargetWorkingDir(
          (effectiveWorkingDir && !isRemoteProjectDraft
            ? selectedWorktree.existingWorktreePath
            : null) || effectiveWorkingDir || '',
          effectiveRemoteHostId ?? effectiveDeviceLinkDeviceId ?? null,
        ) || undefined;
        if (
          selectedWorktree.confirmedIneligible !== true &&
          (wtCheckoutBusyRef.current ||
            wtPreferenceSavingRef.current ||
            wtPreferenceAuthorityUnknownRef.current ||
            wtBranchPreferenceSavingRef.current)
        ) {
          throw new Error(t('ccAgent.draft.deviceStillLoading'));
        }
        const isCurrentSubmission = () => isCurrentPage() && isCurrentDataOwner();
        const readWorkspaceAndModelSnapshot = () => {
          flushDraft(NEW_MAKER_DRAFT_KEY);
          const alternate = alternateDraftModelFor(
            NEW_MAKER_DRAFT_KEY, dataOwnerAtGoal.generation, !savedDraft.deviceLinkDeviceId && !savedDraft.remoteHostId,
          );
          const restored = getRestoredWorkdirDraftState(
            dataOwnerAtGoal.generation, currentWorkdirKey, currentWorkdirRemoteHostId,
          );
          return JSON.stringify([getDraft(), alternate, restored]);
        };
        const submittedWorkspaceAndModel = readWorkspaceAndModelSnapshot();
        let navigatedToTeamGoal = false;
        const consumeSubmittedDraft = (rememberPermission: () => void) => {
          if (!isCurrentDataOwner() || readWorkspaceAndModelSnapshot() !== submittedWorkspaceAndModel) return;
          if (isCurrentPage() || navigatedToTeamGoal) rememberSubmittedPermission = rememberPermission;
          submission.clearIfUnchanged();
        };
        let resolvedDisplayedBranch: string | null | undefined;
        let resolvedBranchPreferenceError = false;
        if (
          selectedWorkingDir &&
          !isRemoteProjectDraft &&
          selectedWorktree.enabled &&
          !selectedWorktree.baseRepo &&
          selectedWorktree.confirmedIneligible === null
        ) {
          const resolved = await resolveDraftWorktreeBeforeSend({
            workingDir: selectedWorkingDir,
            deviceId: isDeviceLinkDraft ? effectiveDeviceLinkDeviceId : undefined,
            worktree: selectedWorktree,
            detectView: wtDetectViewRef.current,
            resolveProjectMode: resolveDetectedProjectWorktreeMode,
            isCurrent: isCurrentSubmission,
          });
          if (resolved.cancelled) return;
          if (!resolved.ok) throw new Error(t(resolved.errorKey));
          selectedWorktree = resolved.worktree;
          resolvedDisplayedBranch = resolved.displayedBranch;
          resolvedBranchPreferenceError = resolved.branchPreferenceError === true;
          if (
            selectedWorktree.confirmedIneligible !== true &&
            (wtCheckoutBusyRef.current ||
              wtPreferenceSavingRef.current ||
              wtPreferenceAuthorityUnknownRef.current ||
              wtBranchPreferenceSavingRef.current)
          ) {
            throw new Error(t('ccAgent.draft.deviceStillLoading'));
          }
        }
        if (
          selectedWorkingDir
          && !isRemoteProjectDraft
          && selectedWorktree.enabled
          && selectedWorktree.confirmedIneligible !== true
        ) {
          if (!selectedWorktree.baseRepo) {
            throw new Error(t('ccAgent.draft.worktreeMissingRepo'));
          }
          if (
            !selectedWorktree.branchPreferenceReady || selectedWorktree.sparseProfile === undefined ||
            (!selectedWorktree.oneOff && (wtBranchPreferenceErrorRef.current || resolvedBranchPreferenceError)) ||
            (isDeviceLinkDraft && selectedWorktree.supportsRecoveryKeyDiscard !== true)
          ) {
            throw new Error(t('ccAgent.draft.deviceStillLoading'));
          }
        }
        clearPendingLocalWorkdirModelRestore({ keepRestoredOverlay: true });
        const branchView = wtCheckoutBranchViewRef.current;
        const baseWorkingDir = newTaskTargetWorkingDir(
          effectiveWorkingDir ?? '', effectiveRemoteHostId ?? effectiveDeviceLinkDeviceId ?? null,
        ) || undefined;
        const displayedBranch =
          branchView?.cwd === baseWorkingDir &&
          branchView?.deviceId === (effectiveDeviceLinkDeviceId ?? null)
            ? branchView.displayedBranch
            : undefined;
        const branchError = await checkDraftBranchBeforeStart({
          workingDir: selectedWorkingDir,
          deviceId: effectiveDeviceLinkDeviceId,
          ssh: isRemoteProjectDraft,
          worktree: selectedWorktree,
          displayedBranch: displayedBranch !== undefined ? displayedBranch : resolvedDisplayedBranch,
        });
        if (!isCurrentPage()) return;
        if (!isCurrentDataOwner()) throw new Error(t('ccAgent.draft.createSessionFailed'));
        if (branchError) {
          if (typeof branchError === 'object') {
            if (selectedWorktree.existingWorktreePath) {
              setWtExistingWorktree((current) => current && current.path === selectedWorktree.existingWorktreePath
                && current.branch === selectedWorktree.existingWorktreeBranch
                ? { ...current, branch: branchError.branch } : current);
            }
            branchView?.refresh();
            throw new Error(t(branchError.code, { branch: branchError.branch }));
          }
          throw new Error(t(branchError));
        }
        let policyEnabled = collabPolicy.enabled;
        if (effectiveCollab.enabled && collabPolicyEligible) {
          if (collabPolicy.loading) {
            throw new Error(t('newChat.collaboration.loadingHint'));
          }
          if (collabPolicy.unsupported) {
            throw new Error(t('newChat.collaboration.unsupportedRemoteHint'));
          }
          if (collabPolicy.unavailable) {
            const refreshed = await collabPolicy.refresh();
            if (!isCurrentPage()) return;
            if (refreshed.unsupported) {
              throw new Error(t('newChat.collaboration.unsupportedRemoteHint'));
            }
            if (refreshed.unavailable) {
              throw new Error(t('newChat.collaboration.unavailableHint'));
            }
            policyEnabled = refreshed.enabled;
          }
          if (!policyEnabled) {
            patchCollab({ enabled: false });
            throw new Error(t('newChat.collaboration.disabledHint'));
          }
        }
        const collabRequested = effectiveCollab.enabled && collabPolicyEligible && policyEnabled;
        const goalPluginModel = collabRequested ? null : activePluginModel;
        const goalModelGroup = goalPluginModel ? null
          : activeModelGroup ?? (sourceRoutesImplicit
            ? implicitSourceRouteSelection(modelGroupsConfig, { ...goalBaseRoute, agentDeviceId: effectiveAgentDeviceId }) : null);
        const goalRouteTaskEffort = goalModelGroup && routeTaskEffortRef.current
          && routeTaskEffortRef.current.key === `${goalModelGroup.deviceId ?? ''}\n${goalModelGroup.id}`
          ? routeTaskEffortRef.current.effort
          : null;
        const assertDraftCatalogReady = () => {
          if (usesDeviceCatalog && remoteModelListStatus === 'error') {
            throw new Error(t('newChat.modelSelector.remoteLoadFailed'));
          }
          if (isAgentDeviceDraft && remoteModelListStatus !== 'ready') {
            throw new Error(t('ccAgent.draft.deviceStillLoading'));
          }
        };
        if (!goalModelGroup) assertDraftCatalogReady();
        if (isDeviceLinkDraft && remoteDraftState.status === 'error') {
          setRemoteDraftRetryEpoch((value) => value + 1);
          throw new Error(t('ccAgent.draft.remoteDefaultsLoadFailed'));
        }
        if (
          isDeviceLinkDraft &&
          (remoteModelListStatus !== 'ready' || remoteDraftState.status !== 'ready')
        ) {
          throw new Error(t('ccAgent.draft.deviceStillLoading'));
        }
        const pluginRoute = goalPluginModel
          ? await askPluginModelRoute(goalPluginModel, objective, 0, {
              agentKind: goalBaseRoute.persistedAgentKind,
              model: goalBaseRoute.model,
              providerId: goalBaseRoute.providerId,
              effort: goalBaseRoute.effort,
            })
          : null;
        if (goalPluginModel && !isCurrentSubmission()) return;
        const goalModelGroupDraftDeviceId = isDeviceLinkDraft ? effectiveDeviceLinkDeviceId ?? null : null;
        let goalBindingConfirmed = false;
        const goalModelGroupOwner = goalModelGroup ? modelGroupOwnerDevice(goalModelGroup, goalModelGroupDraftDeviceId) : null;
        const modelGroupRoute = goalModelGroup
          ? await resolveDraftModelGroup(goalModelGroup, {
              draftDeviceId: goalModelGroupDraftDeviceId,
              draftFastMode: activePluginEngine && !activeCustomModelGroup
                ? activePluginEngine.fastMode : goalBaseRoute.effectiveFastMode,
              ...(effectiveRemoteHostId ? { sshHostId: effectiveRemoteHostId } : {}),
              context: {
                hasImages: false,
                ...(goalRouteTaskEffort
                  ? { effort: goalRouteTaskEffort, taskEffort: true as const }
                  : goalBaseRoute.effort ? { effort: goalBaseRoute.effort } : {}),
              },
            })
          : null;
        if (goalModelGroup && !isCurrentSubmission()) return;
        const routedTo: GhostModelRoute | ModelGroupResolvedRoute | null = pluginRoute?.outcome === 'routed'
          ? pluginRoute.route
          : modelGroupRoute?.outcome === 'routed' ? modelGroupRoute.route : null;
        if (goalModelGroup && !routedTo) assertDraftCatalogReady();
        if (goalModelGroup && !routedTo && isBelowReserveUnavailable(modelGroupRoute)) {
          throw new Error(t('modelGroups.why.belowReserve'));
        }
        if (goalModelGroup && !routedTo && !effectiveRemoteHostId && (
          (goalModelGroupOwner && modelGroupRoute?.outcome === 'unavailable')
          || (!goalModelGroupOwner && isExcludedDraftFallback(providers, { ...goalBaseRoute, agentDeviceId: catalogDeviceId }, modelGroupRoute))
        )) {
          throw new Error(t('newChat.modelSelector.source.emptyTitle'));
        }
        if (activeCustomModelGroup && draft.pluginEngine && !effectiveRemoteHostId && goalModelGroup && !routedTo) {
          throw new Error(t('newChat.modelSelector.source.emptyTitle'));
        }
        if ((activeModelGroup || activePluginModel) && !routedTo) {
          const keptHasSource = (!!catalogDeviceId && deviceProvidersUnsupported)
            || chatEligibleSourcesForModel(providers, goalBaseRoute.model, dbToMakerAgentKind(goalBaseRoute.persistedAgentKind), { onlyConnected: true }).length > 0;
          if (!keptHasSource) throw new Error(t('newChat.noProvider.description'));
        }
        const routeAgentDeviceId = routedTo ? routedTo.agentDeviceId : effectiveAgentDeviceId;
        const shouldEnableCollab =
          collabRequested && !isOmittedHostAcpCollabIncompatibleWithLead(effectiveCollab, routeAgentDeviceId);
        const persistedAgentKind = routedTo?.agentKind ?? goalBaseRoute.persistedAgentKind;
        const isRoutedPluginEngine = persistedAgentKind === 'acp';
        const capabilityAgentKind = dbToMakerAgentKind(
          isRoutedPluginEngine ? goalBaseRoute.persistedAgentKind : persistedAgentKind,
        );
        const draftInitialModel = routedTo?.model ?? goalBaseRoute.model;
        const draftInitialEffort = routedTo ? ((routedTo.effort ?? '') as Effort) : goalBaseRoute.effort;
        const chatInitialProviderId = routedTo ? routedTo.providerId : goalBaseRoute.providerId;
        const effectiveFastMode = routedTo
          ? (pluginRoute?.outcome !== 'routed' && modelGroupRoute?.outcome === 'routed' ? modelGroupRoute.route.fastMode ?? false : false)
          : goalBaseRoute.effectiveFastMode;
        const { proceed } = isRoutedPluginEngine
          ? { proceed: true }
          : await vendorAuthGate.checkAndConfirm(persistedAgentKind, {
              deviceId: routedTo
                ? modelCatalogKey(routeAgentDeviceId ?? effectiveDeviceLinkDeviceId, controlledModelRoute.catalogHostDeviceId)
                : catalogDeviceId,
              ...(isRemoteProjectDraft && effectiveRemoteHostId ? { remoteHostId: effectiveRemoteHostId } : {}),
            });
        if (!proceed || !isCurrentDataOwner()) return;
        if (!isCurrentPage()) {
          flushDraft(NEW_MAKER_DRAFT_KEY);
          return;
        }
        if (isDeviceLinkDraft) {
          if (!effectiveDeviceLinkDeviceId) {
            throw new Error(t('ccAgent.draft.createSessionFailed'));
          }
          const deviceId = effectiveDeviceLinkDeviceId;
          const deviceName = deviceDisplayName(deviceId, effectiveDeviceLinkDeviceName);
          const ownerAtGoal = dataOwnerAtGoal.dataOwnerId;
          const invokeRemote = async (channel: string, args: unknown[]) => {
            if (!isCurrentDataOwner()) {
              throw new RemotePrecreatedWorktreeOwnerChangedError();
            }
            const result = await window.electronAPI.deviceLink.invoke(deviceId, channel, args);
            if (!isCurrentDataOwner()) {
              throw new RemotePrecreatedWorktreeOwnerChangedError();
            }
            return result;
          };
          let remoteWorkingDir = selectedWorkingDir;
          let presetSessionId: string | undefined;
          let precreatedWorktree:
            { path: string; recoveryKey: string; createdAt: number } | undefined;
          let activeRemoteWorktreeTarget:
            { deviceId: string; sessionId: string; dataOwnerId: string } | null = null;
          let created: { sessionId?: string; workDir?: string } | null = null;
          let createArgs!: ReturnType<typeof resolveDeviceLinkSubmission>;
          let remoteGoalTitle: string | null = null;
          let remoteSessionId: string | undefined;
          try {
            if (
              selectedWorkingDir
              && selectedWorktree.enabled
              && selectedWorktree.confirmedIneligible !== true
              && selectedWorktree.baseRepo
              && selectedWorktree.supportsRecoveryKeyDiscard === true
            ) {
              if (!ownerAtGoal) {
                throw new RemotePrecreatedWorktreeCleanupPendingError({
                  failureKind: 'storage',
                  deviceId,
                });
              }
              const recovery = await recoverPendingRemotePrecreatedWorktrees({
                deviceId,
                dataOwnerId: ownerAtGoal,
                invoke: invokeRemote,
                isCurrent: isCurrentDataOwner,
              });
              if (!isCurrentPage()) return;
              if (!recovery.storageReadable || recovery.retained > 0) {
                throw new RemotePrecreatedWorktreeCleanupPendingError({
                  failureKind: recovery.storageReadable ? recovery.failureKind : 'storage',
                  preserveReason: recovery.preserveReason,
                  deviceId,
                });
              }
              let name = selectedWorktree.name.trim();
              if (!name) name = `auto-${Date.now().toString(36).slice(-6)}`;
              presetSessionId = makeDraftSessionId();
              const recoveryKey = makeDraftSessionId();
              const createdAt = Date.now();
              const reservation = {
                deviceId,
                ...(deviceName ? { deviceName } : {}),
                sessionId: presetSessionId,
                dataOwnerId: ownerAtGoal,
                recoveryKey,
                createdAt,
                phase: 'reserved' as const,
              };
              activeRemoteWorktreeTarget = {
                deviceId,
                sessionId: presetSessionId,
                dataOwnerId: ownerAtGoal,
              };
              markActiveRemotePrecreatedWorktree(activeRemoteWorktreeTarget);
              const reservationRecorded = await registerPendingRemotePrecreatedWorktree(
                reservation,
                isCurrentDataOwner,
              );
              if (!isCurrentPage()) {
                await forgetPendingRemotePrecreatedWorktree(reservation, isCurrentDataOwner);
                return;
              }
              if (!reservationRecorded) {
                await forgetPendingRemotePrecreatedWorktree(reservation, isCurrentDataOwner);
                throw new RemotePrecreatedWorktreeCleanupPendingError({
                  failureKind: 'storage',
                  deviceId,
                });
              }
              const startedAt = Date.now();
              setWtCreatingInfo({ branch: getWorktreeModelNamingEnabled() ? '' : getBranchName(name), startedAt });
              try {
                let resp: ReturnType<typeof parseRemoteWorktreeCreateResult>;
                try {
                  name = await resolveTaskWorktreeName(objective, name);
                  if (!isCurrentPage()) {
                    await forgetPendingRemotePrecreatedWorktree(reservation, isCurrentDataOwner);
                    return;
                  }
                  if (!isCurrentDataOwner()) throw new RemotePrecreatedWorktreeOwnerChangedError();
                  setWtCreatingInfo({ branch: getBranchName(name), startedAt });
                  const createRequest: RemoteWorktreeCreateRequest = {
                    sessionId: presetSessionId,
                    baseRepo: selectedWorktree.baseRepo,
                    name,
                    sourceBranch: selectedWorktree.sourceBranch.trim() || 'HEAD',
                    recoveryKey,
                    ...(selectedWorktree.sparseProfile ? { sparseProfile: selectedWorktree.sparseProfile } : {}),
                  };
                  resp = parseRemoteWorktreeCreateResult(
                    await invokeRemote('worktree:create', [createRequest]),
                    createRequest,
                  );
                } catch (error) {
                  if (isRemotePrecreatedWorktreeOwnerChangedError(error)) throw error;
                  if (isRemotePrecreatedWorktreeCleanupPendingError(error)) throw error;
                  const classified = classifyRemoteWorktreeDiscardFailure(error);
                  await registerPendingRemotePrecreatedWorktree(
                    {
                      ...reservation,
                      lastFailureKind: classified.kind,
                      ...(classified.preserveReason ? { lastFailureReason: classified.preserveReason } : {}),
                      lastFailureAt: Date.now(),
                    },
                    isCurrentDataOwner,
                  );
                  throw new RemotePrecreatedWorktreeCleanupPendingError({
                    cause: error,
                    failureKind: classified.kind,
                    preserveReason: classified.preserveReason,
                    deviceId,
                  });
                }
                if (!resp) {
                  await registerPendingRemotePrecreatedWorktree(
                    {
                      ...reservation,
                      lastFailureKind: 'unknown',
                      lastFailureAt: Date.now(),
                    },
                    isCurrentDataOwner,
                  );
                  throw new RemotePrecreatedWorktreeCleanupPendingError({
                    failureKind: 'unknown',
                    deviceId,
                  });
                }
                if (!resp.ok) {
                  if (resp.recoverable) {
                    await registerPendingRemotePrecreatedWorktree(
                      { ...reservation, lastFailureKind: 'preserved', lastFailureAt: Date.now() },
                      isCurrentDataOwner,
                    );
                  } else {
                    await forgetPendingRemotePrecreatedWorktree(reservation, isCurrentDataOwner);
                  }
                  throw new Error(resp.error.message ?? resp.error.kind);
                }
                remoteWorkingDir = resp.meta.path;
                precreatedWorktree = { path: resp.meta.path, recoveryKey, createdAt };
                await registerPendingRemotePrecreatedWorktree(
                  { ...reservation, path: resp.meta.path, phase: 'precreated' },
                  isCurrentDataOwner,
                );
              } finally {
                setWtCreatingInfo(null);
              }
            }
            if (!precreatedWorktree && !isCurrentPage()) return;
            presetSessionId ??= makeDraftSessionId();
            createArgs = resolveDeviceLinkSubmission({
              agentKind: isRoutedPluginEngine ? goalBaseRoute.persistedAgentKind : persistedAgentKind,
              id: presetSessionId,
              workingDir: remoteWorkingDir,
              extraDirs: effectiveExtraDirs,
              writableDirs: effectiveWritableDirs,
              candidate: {
                model: draftInitialModel,
                effort: draftInitialEffort,
                permissionMode: chatInitialPermissionMode,
                fastMode: effectiveFastMode,
                planModeEnabled: effectivePlanMode,
                providerId: chatInitialProviderId,
              },
              deviceProviders: agentCatalogProviders,
              capabilityAgentKind,
              agentDeviceId: routeAgentDeviceId,
              ...(isRoutedPluginEngine && chatInitialProviderId
                ? {
                    pluginEngine: {
                      providerId: chatInitialProviderId,
                      model: draftInitialModel || PLUGIN_ENGINE_DEFAULT_MODEL,
                      effort: isPluginEngineEffort(draftInitialEffort) ? draftInitialEffort : '',
                      fastMode: effectiveFastMode,
                      permissionMode: chatInitialPermissionMode,
                      ...(routeAgentDeviceId ? { agentDeviceId: routeAgentDeviceId } : {}),
                    },
                  }
                : {}),
            });
            const goalRouteTaskBinding = goalRouteTaskEffort
              ? [{ taskEffort: true, taskEffortLevel: goalRouteTaskEffort }] as const
              : [] as const;
            if (
              goalModelGroup
              && goalModelGroupOwner
              && modelGroupRoute?.outcome === 'routed'
              && pluginRoute?.outcome !== 'routed'
            ) {
              let bindTimer: ReturnType<typeof setTimeout> | undefined;
              await Promise.race([
                prebindDeviceModelGroupSession(goalModelGroupOwner, presetSessionId, goalModelGroup, modelGroupRoute.route, ...goalRouteTaskBinding),
                new Promise<void>((resolve) => { bindTimer = setTimeout(resolve, 2_000); }),
              ]).finally(() => clearTimeout(bindTimer));
              if (!precreatedWorktree && !isCurrentPage()) return;
              if (!isCurrentDataOwner()) {
                throw new RemotePrecreatedWorktreeOwnerChangedError();
              }
            }
            remoteGoalTitle = normalizeAutoTitle(objective);
            if (remoteGoalTitle) {
              remoteProjectsStore.setPendingTitlePreview(presetSessionId, remoteGoalTitle, true);
              remoteGoalTitlePreviewId = presetSessionId;
            }
            remoteSessionId = await (
              presetSessionId && precreatedWorktree
                ? createRemoteSessionWithPrecreatedWorktree({
                    deviceId,
                    deviceName,
                    sessionId: presetSessionId,
                    path: precreatedWorktree.path,
                    recoveryKey: precreatedWorktree.recoveryKey,
                    ...(ownerAtGoal ? { dataOwnerId: ownerAtGoal } : {}),
                    createdAt: precreatedWorktree.createdAt,
                    createArgs,
                    invoke: invokeRemote,
                    isCurrent: isCurrentDataOwner,
                  })
                : invokeRemote('maker:create-session', [createArgs]).then((result) => {
                    created = result as { sessionId?: string; workDir?: string } | null;
                    return created?.sessionId;
                  })
            ).catch((err) => {
              const engineMessage = getRemoteCreateEngineErrorMessage(err, t, deviceId, effectiveDeviceLinkDeviceName);
              if (engineMessage) {
                log.warn('[draft goal] remote create-session engine unavailable', err);
                throw new Error(engineMessage);
              }
              const remoteWorkdirMessage = getRemoteWorkingDirErrorMessage(err, t);
              if (remoteWorkdirMessage) throw new Error(remoteWorkdirMessage);
              throw err;
            });
          } finally {
            if (activeRemoteWorktreeTarget) {
              releaseActiveRemotePrecreatedWorktree(activeRemoteWorktreeTarget);
            }
          }
          if (presetSessionId && precreatedWorktree) {
            created = { sessionId: remoteSessionId, workDir: remoteWorkingDir };
          }
          if (!remoteSessionId) {
            throw new Error(t('ccAgent.draft.createSessionFailed'));
          }
          if (!isCurrentDataOwner()) {
            throw new RemotePrecreatedWorktreeOwnerChangedError();
          }
          rememberCreatedWorkspace();
          goalSessionId = remoteSessionId;
          if (goalModelGroup && goalModelGroupOwner && modelGroupRoute?.outcome === 'routed' && pluginRoute?.outcome !== 'routed') {
            let bindTimer: ReturnType<typeof setTimeout> | undefined;
            goalBindingConfirmed = await Promise.race([
              bindDeviceModelGroupSession(goalModelGroupOwner, remoteSessionId, goalModelGroup, modelGroupRoute.route, ...(goalRouteTaskEffort ? [{ taskEffort: true, taskEffortLevel: goalRouteTaskEffort }] : [])),
              new Promise<boolean>(resolve => { bindTimer = setTimeout(() => resolve(false), 2_000); }),
            ]).finally(() => clearTimeout(bindTimer));
            if (!isCurrentDataOwner()) return;
            if (goalBindingConfirmed) {
              commitDeviceModelGroupDecision(goalModelGroupOwner, modelGroupRoute);
              writeDeviceModelGroupRouteNote(goalModelGroupOwner, remoteSessionId, buildModelGroupRouteNote(
                modelGroupRoute,
                keptModelNameForGroupNote(goalBaseRoute.persistedAgentKind, goalBaseRoute.providerId, goalBaseRoute.model),
                t, i18n.resolvedLanguage ?? i18n.language, modelGroupLocationName, modelGroupHarnessName,
              ));
            } else if (isCurrentPage()) toast.warning(t('modelGroups.picker.bindingUnconfirmed'));
          }
          if (remoteGoalTitle && remoteGoalTitlePreviewId !== remoteSessionId) {
            if (remoteGoalTitlePreviewId) {
              remoteProjectsStore.clearPendingTitlePreview(remoteGoalTitlePreviewId);
            }
            remoteProjectsStore.setPendingTitlePreview(remoteSessionId, remoteGoalTitle, true);
          }
          const remoteCollabTarget = !shouldEnableCollab ? undefined
            : effectiveCollab.team ? { team: effectiveCollab.team } : {
                options: await draftEnableOrcaOptions(
                  effectiveCollab, agentCatalogProviders, !deviceProvidersLoading, true, effectiveAgentDeviceId ?? null,
                ),
              };
          if (!isCurrentDataOwner()) return;
          remoteGoalTitlePreviewId = null;
          commitRemoteSessionHandoff({
            deviceId,
            deviceName,
            remoteSessionId,
            workDir: created?.workDir,
            createArgs,
            nowIso: new Date().toISOString(),
            logTag: 'draft goal',
          });
          if (!isRoutedPluginEngine) {
            carryDraftFavoriteAnchorToSession(
              remoteSessionId,
              persistedAgentKind,
              createArgs.model,
              createArgs.providerId ?? null,
            );
          }
          const remoteGoal: Omit<PendingGoalPayload, 'createdAt'> = {
            objective,
            limits,
            ...(remoteCollabTarget ? {
              remoteCollab: { deviceId, pendingLeadInput: objective, ...remoteCollabTarget },
            } : {}),
          };
          const deliverOffPage = !isCurrentPage();
          if (deliverOffPage) {
            releaseFirstInputHandoff = worktreeCreationStore.holdFirstInputHandoff(remoteSessionId);
          } else {
            setPendingGoal(remoteSessionId, remoteGoal);
          }
          rememberRecoverableHandoff(remoteSessionId, 'goal', objective);
          if (deliverOffPage) {
            const subscription = createRemoteSessionSubscription(deviceId, remoteSessionId);
            try {
              await subscription.subscribe({ reuse: true });
              if (!isCurrentDataOwner()) return;
              const { remoteCollab } = remoteGoal;
              let deferredAssignment: DeferredUiAssignment | undefined;
              if (remoteCollab?.team) {
                await startNewTaskTeam(remoteSessionId, remoteCollab.team, objective, {
                  deviceId, goalInputBeforeMs: Date.now(),
                });
              } else if (remoteCollab) {
                const result = await consumePendingRemoteCollab(remoteCollab, {
                  leadSessionId: remoteSessionId,
                  logTag: 'draft goal',
                  onFailed: (error) => { throw error; },
                });
                deferredAssignment = result.deferredUiAssignment;
              }
              if (!isCurrentDataOwner()) return;
              const acceptLeadInput = remoteCollab?.team
                ? orcaTeamEnableRuns.captureLeadInputAcceptance(remoteSessionId) : undefined;
              await deliverRecoverableHandoff(remoteSessionId, async () => {
                await invokeRemote('maker:goal:set', [{ sessionId: remoteSessionId, objective, limits }]);
                return true;
              });
              if (!isCurrentDataOwner()) return;
              acceptLeadInput?.();
              if (deferredAssignment) {
                void dispatchDeferredUiAssignment(remoteSessionId, deferredAssignment).catch((error) => {
                  log.error('[draft goal] deferred Worker assignment failed', error);
                });
              }
            } finally {
              subscription.release();
            }
          }
          const titleAgentKind = isRoutedPluginEngine
            ? capabilityAgentKind
            : persistedAgentKind === 'cc' ? 'claude-code' : persistedAgentKind;
          const placeholderTitle = objective.replace(/\s+/g, ' ').trim().slice(0, 40).trimEnd();
          void (async () => {
            try {
              if (!placeholderTitle) return;
              try {
                const preCheck = (await window.electronAPI.deviceLink.invoke(
                  deviceId,
                  'local-db:sessions:get',
                  [remoteSessionId],
                )) as { title?: string | null } | null;
                const preTitle = preCheck?.title?.trim();
                if (preTitle && preTitle !== DEFAULT_DRAFT_SESSION_TITLE) return;
              } catch {
              }
              try {
                await window.electronAPI.deviceLink.invoke(
                  deviceId,
                  'local-db:sessions:patch-meta',
                  [remoteSessionId, { title: placeholderTitle }, { titleRepeatsInput: true }],
                );
              } catch {
              }
              const gen = (await window.electronAPI.deviceLink.invoke(
                deviceId,
                'maker:generate-title',
                [{ message: objective, agentKind: titleAgentKind, sessionId: remoteSessionId }],
              )) as { title: string | null } | null;
              const title = gen?.title?.trim();
              if (!title) return;
              const current = (await window.electronAPI.deviceLink.invoke(
                deviceId,
                'local-db:sessions:get',
                [remoteSessionId],
              )) as { title?: string | null } | null;
              const existingTitle = current?.title?.trim();
              if (
                existingTitle &&
                existingTitle !== DEFAULT_DRAFT_SESSION_TITLE &&
                existingTitle !== placeholderTitle
              ) {
                return;
              }
              await window.electronAPI.deviceLink.invoke(deviceId, 'local-db:sessions:patch-meta', [
                remoteSessionId,
                { title },
                { titleRepeatsInput: titleRepeatsInput(title, objective) },
              ]);
            } catch {
            }
          })();
          consumeSubmittedDraft(() => rememberRemotePermission(
            deviceId,
            createArgs.permissionMode,
            shouldRememberRemotePermission,
            remoteStoredPermission,
          ));
          if (isCurrentPage()) navigate(`/cc-agent/${remoteSessionId}`, { replace: true });
          return;
        }
        const useLocalGoalWorktree = Boolean(
          selectedWorkingDir
          && !isRemoteProjectDraft
          && selectedWorktree.enabled
          && selectedWorktree.confirmedIneligible !== true,
        );
        goalSessionId = localDraftSessionIdRef.current;
        optimisticGoalTitle = normalizeAutoTitle(objective);
        let goalWorktreeName = '';
        let goalWorktreeBranchName = '';
        if (useLocalGoalWorktree) {
          const baseRepo = selectedWorktree.baseRepo!;
          goalWorktreeName = selectedWorktree.name.trim();
          if (!goalWorktreeName) {
            const suggestResp = await window.electronAPI.worktreeSuggestName({ baseRepo });
            if (!isCurrentPage()) return;
            goalWorktreeName = (suggestResp.name ?? '').trim();
          }
          if (!goalWorktreeName) goalWorktreeName = `auto-${Date.now().toString(36).slice(-6)}`;
          const startedAt = Date.now();
          setWtCreatingInfo({
            branch: getWorktreeModelNamingEnabled() ? '' : getBranchName(goalWorktreeName),
            startedAt,
            sessionId: goalSessionId,
          });
          goalWorktreeName = await resolveTaskWorktreeName(objective, goalWorktreeName);
          if (!isCurrentPage()) return;
          if (!isCurrentDataOwner()) throw new RemotePrecreatedWorktreeOwnerChangedError();
          goalWorktreeBranchName = getBranchName(goalWorktreeName);
          setWtCreatingInfo({ branch: goalWorktreeBranchName, startedAt, sessionId: goalSessionId });
        }
        if (optimisticGoalTitle) emitAutoTitlePreview(goalSessionId, optimisticGoalTitle);
        const newSession = await createSession({
          id: goalSessionId,
          agentKind: persistedAgentKind,
          model: draftInitialModel,
          effort: draftInitialEffort ?? '',
          permissionMode: chatInitialPermissionMode,
          fastMode: effectiveFastMode,
          workingDir: selectedWorkingDir,
          workspaceKind: selectedWorkingDir ? 'project' : 'dialogue',
          remoteHostId: selectedWorkingDir ? (effectiveRemoteHostId ?? undefined) : undefined,
          ...(routeAgentDeviceId ? { agentDeviceId: routeAgentDeviceId } : {}),
          extraDirs: effectiveExtraDirs,
          writableDirs: effectiveWritableDirs,
          providerId: chatInitialProviderId ?? null,
        });
        if (!isCurrentDataOwner()) return;
        if (!newSession) {
          if (optimisticGoalTitle) emitAutoTitlePreviewCleared(goalSessionId);
          if (createSessionErrorHandledRef.current && createSessionErrorRef.current) {
            throw createSessionErrorRef.current;
          }
          throw new Error(t('ccAgent.draft.createSessionFailed'));
        }
        if (!isRoutedPluginEngine) {
          carryDraftFavoriteAnchorToSession(
            newSession.id,
            persistedAgentKind,
            draftInitialModel,
            chatInitialProviderId ?? null,
          );
        }
        if (useLocalGoalWorktree) {
          const baseRepo = selectedWorktree.baseRepo!;
          setWtCreatingInfo((prev) =>
            prev
              ? { ...prev, sessionId: newSession.id }
              : { branch: goalWorktreeBranchName, startedAt: Date.now(), sessionId: newSession.id },
          );
          await prepareLocalGoalWorktree({
            sessionId: newSession.id,
            baseRepo,
            name: goalWorktreeName,
            initialBranchName: goalWorktreeBranchName,
            sourceBranch: selectedWorktree.sourceBranch.trim() || 'HEAD',
            ...(selectedWorktree.sparseProfile ? { sparseProfile: selectedWorktree.sparseProfile } : {}),
            createWorktree: async (request) => {
              const resp = await window.electronAPI.worktreeCreate(request);
              if (resp.ok && resp.temporaryLocation) toast.warning(t('ccAgent.draft.worktreeTemporaryLocation'));
              if (resp.ok && resp.meta.multiboxWarnings?.length) {
                toast.warning(resp.meta.multiboxWarnings.join('\n'));
              }
              return resp;
            },
            updateWorkingDir: (managedDir) =>
              sessionService
                .update(newSession.id, { workingDir: managedDir })
                .then(() => undefined),
            patchWorkingDir: (managedDir) => {
              sessionsStore.patchLocal(newSession.id, { workingDir: managedDir });
            },
            rollbackSession: () =>
              sessionService.setStatus(newSession.id, 'deleted').then(() => undefined),
            patchDeleted: () => {
              sessionsStore.patchLocal(newSession.id, { status: 'deleted' });
            },
            setProgress: (progress) => worktreeCreationStore.set(newSession.id, progress),
            clearProgress: () => worktreeCreationStore.clear(newSession.id),
          });
          if (!isCurrentDataOwner()) return;
          await refreshWorktreeForSession(newSession.id);
          if (!isCurrentDataOwner()) return;
        }
        rememberCreatedWorkspace();
        {
          const iso = new Date().toISOString();
          sessionsStore.patchLocal(newSession.id, { userSendAt: iso, updatedAt: iso });
          markSessionStarting(newSession.id);
        }
        let orcaWorkersRevealState: { focusWorkerSessionId: string } | null = null;
        let deferredUiAssignment: DeferredUiAssignment | undefined;
        const newTaskTeam = shouldEnableCollab ? effectiveCollab.team : undefined;
        if (shouldEnableCollab && !newTaskTeam) {
          try {
            const orcaOptions = await draftEnableOrcaOptions(
              effectiveCollab,
              localProviders,
              !localProvidersLoading,
              true,
            );
            if (!isCurrentDataOwner()) return;
            const result = await window.electronAPI.maker.enableOrca(newSession.id, orcaOptions);
            if (!isCurrentDataOwner()) return;
            deferredUiAssignment = createDeferredUiAssignment({
              options: orcaOptions,
              workerSessionId: result.workerSessionId,
              snapshotBeforeMs: result.uiAssignmentSnapshotBeforeMs,
            });
            rememberDeferredUiAssignment(newSession.id, deferredUiAssignment);
            orcaWorkersRevealState = { focusWorkerSessionId: result.workerSessionId };
          } catch (err) {
            log.error('[draft goal] enableOrca failed (continuing as single session)', err);
            if (isCurrentPage()) {
              toast.error(
                getCollaborationStartErrorMessage(err, t, {
                  continueAsSingleSession: true,
                  executionDeviceName: deviceLinkDisplayName(
                    deviceDirectory,
                    effectiveCollab.workerConfig?.executionDeviceId,
                  ),
                }),
              );
            }
          }
        }
        if (goalModelGroup && !goalModelGroupOwner && modelGroupRoute?.outcome === 'routed' && pluginRoute?.outcome !== 'routed') {
          goalBindingConfirmed = await bindModelGroupSession(newSession.id, goalModelGroup, modelGroupRoute.route, ...(goalRouteTaskEffort ? [{ taskEffort: true, taskEffortLevel: goalRouteTaskEffort }] : []));
          if (!isCurrentDataOwner()) return;
          if (isCurrentPage() && !goalBindingConfirmed) toast.warning(t('modelGroups.picker.bindingUnconfirmed'));
        }
        let goalAccepted = false;
        try {
          if (newTaskTeam) {
            if (!isCurrentDataOwner()) return;
            releaseFirstInputHandoff = worktreeCreationStore.holdFirstInputHandoff(newSession.id);
            rememberRecoverableHandoff(newSession.id, 'goal', objective);
            if (isCurrentPage()) {
              navigatedToTeamGoal = true;
              navigate(`/cc-agent/${newSession.id}`, { replace: true, flushSync: true });
            }
            const team = await startNewTaskTeam(newSession.id, newTaskTeam, objective, { goalInputBeforeMs: Date.now(), leadTitle: newSession.title });
            if (!isCurrentDataOwner()) return;
            if (team && getCurrentRoutePath() === `/cc-agent/${newSession.id}`) {
              void revealOrcaWorkersTab(newSession.id, { focusWorkerSessionId: team.workerSessionId }).catch((err) => {
                log.warn('[draft goal] could not open collaboration sidebar', err);
              });
            }
          }
          const acceptTeamLeadInput = shouldEnableCollab && effectiveCollab.team
            ? orcaTeamEnableRuns.captureLeadInputAcceptance(newSession.id) : undefined;
          const setGoal = () => window.electronAPI.maker.setGoal({ sessionId: newSession.id, objective, limits });
          if (newTaskTeam) {
            await deliverRecoverableHandoff(newSession.id, async () => {
              await setGoal();
              return true;
            });
          } else {
            await setGoal();
          }
          goalAccepted = true;
          if (!isCurrentDataOwner()) return;
          acceptTeamLeadInput?.();
          writePluginModelRouteNote(newSession.id, pluginRoute);
          if (!goalModelGroup || goalModelGroupOwner || modelGroupRoute?.outcome !== 'routed' || goalBindingConfirmed) {
            writeModelGroupRouteNote(newSession.id, modelGroupRoute, keptModelNameForGroupNote(goalBaseRoute.persistedAgentKind, goalBaseRoute.providerId, goalBaseRoute.model), t, i18n.resolvedLanguage ?? i18n.language, modelGroupLocationName, modelGroupHarnessName);
            if (goalModelGroup && goalModelGroupOwner) commitDeviceModelGroupDecision(goalModelGroupOwner, modelGroupRoute);
            else if (goalModelGroup && pluginRoute?.outcome !== 'routed') commitModelGroupDecision(modelGroupRoute);
          }
          if (!shouldEnableCollab || !effectiveCollab.team) void dispatchDeferredUiAssignment(newSession.id, deferredUiAssignment).catch((err) => {
            log.error('[draft goal] deferred Worker assignment failed', err);
            toast.error(t('newChat.collaboration.assignmentFailed'));
          });
        } catch (err) {
          if (optimisticGoalTitle) emitAutoTitlePreviewCleared(newSession.id);
          clearSessionStarting(newSession.id);
          if (newTaskTeam && !goalAccepted && isCurrentDataOwner()) {
            flushDraft(newSession.id);
            restoreRemoteOptimisticDraft(newSession.id, {
              clientId: `local-goal:${newSession.id}`,
              text: plainTextToTiptapDoc(objective),
              attachments: [],
              browserComments: [],
            });
            await deliverRecoverableHandoff(newSession.id, () => true);
            toast.error(t('newChat.collaboration.handoffRecoveredGoal'));
          }
          if (deferredUiAssignment) {
            toast.error(t('newChat.collaboration.assignmentFailed'));
          }
          throw err;
        }
        makerChatStore.autoNameSession(newSession.id, objective, capabilityAgentKind);
        consumeSubmittedDraft(() => {
          if (shouldRememberPermission) setDraftPermissionMode(chatInitialPermissionMode);
        });
        if (!newTaskTeam && isCurrentPage()) {
          navigate(`/cc-agent/${newSession.id}`, {
            replace: true,
            state: orcaWorkersRevealState ? { orcaWorkersReveal: orcaWorkersRevealState } : undefined,
          });
        }
      } catch (error) {
        if (goalSessionId && optimisticGoalTitle) emitAutoTitlePreviewCleared(goalSessionId);
        if (remoteGoalTitlePreviewId) {
          remoteProjectsStore.clearPendingTitlePreview(remoteGoalTitlePreviewId);
        }
        if (goalSessionId) clearSessionStarting(goalSessionId);
        if (isLocalGoalWorktreeCleanupPendingError(error)) {
          log.error('[draft goal] incomplete local worktree session cleanup failed', {
            setupError: error.setupError,
            cleanupError: error.cleanupError,
          });
          throw new Error(t('ccAgent.draft.localWorktreeCleanupPending'));
        }
        if (isRemotePrecreatedWorktreeCleanupPendingError(error)) {
          throw new Error(getRemoteWorktreeCleanupPendingMessage(error, t));
        }
        if (isRemotePrecreatedWorktreeOwnerChangedError(error)) {
          throw new Error(t('ccAgent.draft.createSessionFailed'));
        }
        throw error;
      } finally {
        submission.dispose();
        releaseFirstInputHandoff?.();
        setWtCreatingInfo(null);
        markSendInFlight(false);
      }
    },
    [
      markSendInFlight,
      isDeviceLinkDraft,
      NEW_MAKER_DRAFT_KEY,
      currentWorkdirKey,
      currentWorkdirRemoteHostId,
      savedDraft.deviceLinkDeviceId,
      savedDraft.remoteHostId,
      sshCodexDraftHostId,
      rememberedPluginEngineDeviceId,
      draft.pluginEngine,
      usesDeviceCatalog,
      isAgentDeviceDraft,
      catalogDeviceId,
      effectiveAgentDeviceId,
      isRemoteProjectDraft,
      remoteModelListStatus,
      remoteDraftState.status,
      remoteDraftState.value?.permissionMode,
      remoteDraftPermissionForDevice,
      deviceProviders,
      agentCatalogProviders,
      deviceProvidersLoading,
      vendorAuthGate,
      localModelIssueText,
      pendingWorkdirModelRestore,
      retryAvailableAgents,
      activePluginModel,
      activeModelGroup,
      providers,
      deviceProvidersUnsupported,
      modelGroupLocationName,
      modelGroupHarnessName,
      authVendor,
      effectiveDeviceLinkDeviceId,
      effectiveDeviceLinkDeviceName,
      rememberCreatedWorkspace,
      rememberRemotePermission,
      clearPendingLocalWorkdirModelRestore,
      effectiveWorkingDir,
      dataOwnerId,
      createSession,
      carryDraftFavoriteAnchorToSession,
      persistedAgentKind,
      draftInitialModel,
      draftInitialEffort,
      chatInitialPermissionMode,
      effectiveFastMode,
      effectivePlanMode,
      effectiveRemoteHostId,
      effectiveExtraDirs,
      effectiveWritableDirs,
      chatInitialProviderId,
      effectiveCollab,
      teamReviewNotice,
      selectableDevices,
      deviceDirectory,
      collabPolicyEligible,
      collabPolicy.loading,
      collabPolicy.refresh,
      collabPolicy.unavailable,
      collabPolicy.unsupported,
      collabPolicy.enabled,
      localProviders,
      localProvidersLoading,
      patchCollab,
      refreshWorktreeForSession,
      resolveDetectedProjectWorktreeMode,
      navigate,
      t,
    ],
  );

  const handleBeforeVoiceInputStart = useCallback(async () => {
    const { proceed } = await vendorAuthGate.checkAndConfirm('codex', { purpose: 'voice-input' });
    return proceed;
  }, [vendorAuthGate]);

  const [suggestionPreview, setSuggestionPreview] = useState<string | null>(null);
  const composerMutationLockedRef = useRef(false);
  const handleComposerMutationLockChange = useCallback((locked: boolean) => {
    composerMutationLockedRef.current = locked;
  }, []);
  const fillComposerWithSuggestion = useCallback((prompt: string): boolean => {
    if (sendInFlightRef.current || composerMutationLockedRef.current) return false;
    flushDraft(NEW_MAKER_DRAFT_KEY);
    const existing = getComposerDraft(NEW_MAKER_DRAFT_KEY);
    const nextDoc = normalizeComposerDocumentJSON(plainTextToTiptapDoc(prompt));
    const existingBlocks = tiptapDocHasContent(existing?.text) ? normalizeComposerDocumentJSON(existing!.text!).content ?? [] : [];
    const prevLen = getComposerSuggestionPrefixLength(NEW_MAKER_DRAFT_KEY);
    const rest = existingBlocks.slice(prevLen);
    const hasRest = rest.some(tiptapDocHasContent);
    const text = hasRest ? { type: 'doc', content: [...(nextDoc.content ?? []), ...rest] } : nextDoc;
    if (!hasRest) clearComposerVoiceDictation(NEW_MAKER_DRAFT_KEY);
    saveComposerDraft(NEW_MAKER_DRAFT_KEY, { ...existing, text, attachments: existing?.attachments ?? [] });
    setComposerSuggestionPrefix(NEW_MAKER_DRAFT_KEY, nextDoc.content ?? []);
    return true;
  }, [NEW_MAKER_DRAFT_KEY]);
  const handleResolveBranchConflict = useCallback(
    (info: DivergedBranchResolveInfo) => {
      const prompt = buildBranchConflictResolvePrompt(t, {
        branch: info.branch,
        remoteRef: `${info.remote}/${info.remoteBranch}`,
        ahead: info.ahead,
        behind: info.behind,
        dirtyFiles: info.dirtyFiles,
        conflictFiles: info.conflictFiles,
        pushAfterSync: false,
      });
      if (fillComposerWithSuggestion(prompt)) {
        toast.info(t('newChat.branchSync.agentPromptFilled'));
      }
    },
    [fillComposerWithSuggestion, t],
  );
  const handleOrganizeWorkspace = useCallback(
    (info: WorkspaceCleanupRequestInfo) => {
      const prompt = buildBranchCleanupPrompt(t, {
        scopes: info.scopes,
        protectedWorktreePaths: info.protectedWorktreePaths,
      });
      handleWtReturnToMain();
      if (fillComposerWithSuggestion(prompt)) {
        toast.info(t('newChat.workspaceCleanup.agentPromptFilled'));
      }
    },
    [fillComposerWithSuggestion, handleWtReturnToMain, t],
  );
  const installedGhosts = useInstalledGhosts(!isDeviceLinkDraft);
  const suggestionDisabledIds = useWorkdirDisabledGhostIds(effectiveWorkingDir, installedGhosts, !isDeviceLinkDraft);
  const usableSuggestionGhosts = useMemo(
    () =>
      new Map(
        (isDeviceLinkDraft || !suggestionDisabledIds ? [] : installedGhosts.filter(
          (ghost) => !suggestionDisabledIds.has(installedGhostStoragePart(ghost)),
        ))
          .filter((g) => g.enabled)
          .map((g) => [installedGhostStoragePart(g), g]),
      ),
    [isDeviceLinkDraft, suggestionDisabledIds, installedGhosts],
  );
  const suggestionSourceLabels = useMemo(
    () => ({ team: t('settings.ghosts.commandPaletteSource.team') }),
    [t],
  );
  const suggestionDisplayText = useCallback(
    (suggestion: HomeTaskSuggestion, withTag: boolean) => {
      const ghost = suggestion.pluginId
        ? usableSuggestionGhosts.get(suggestion.pluginId)
        : undefined;
      return ghost
        ? pluginSuggestionDisplayText(suggestion.prompt, ghost, t, installedGhosts, suggestionSourceLabels, withTag)
        : suggestion.prompt;
    },
    [installedGhosts, suggestionSourceLabels, t, usableSuggestionGhosts],
  );
  const suggestionDescriptionText = useCallback(
    (suggestion: HomeTaskSuggestion) => suggestionDisplayText(suggestion, true),
    [suggestionDisplayText],
  );
  const handleSuggestionPreview = useCallback(
    (suggestion: HomeTaskSuggestion | null) =>
      setSuggestionPreview(suggestion ? suggestionDisplayText(suggestion, false) : null),
    [suggestionDisplayText],
  );

  const handleHomeSuggestion = useCallback(
    (id: HomeSuggestionId) => fillComposerWithSuggestion(t(homeSuggestionPromptKey(id))),
    [fillComposerWithSuggestion, t],
  );

  const { run: runPluginInPlace } = usePluginInPlace();
  const pluginSuggestionFlight = useRef(false);
  const pluginSuggestionMounted = useRef(true);
  useEffect(() => {
    pluginSuggestionMounted.current = true;
    return () => {
      pluginSuggestionMounted.current = false;
    };
  }, []);
  const pluginSuggestionTargetKey = JSON.stringify([
    effectiveWorkingDir,
    effectiveRemoteHostId,
    isDeviceLinkDraft,
  ]);
  const currentPluginSuggestionContext = useRef({
    dataOwnerId,
    targetKey: pluginSuggestionTargetKey,
    generation: 0,
  });
  if (
    currentPluginSuggestionContext.current.dataOwnerId !== dataOwnerId ||
    currentPluginSuggestionContext.current.targetKey !== pluginSuggestionTargetKey
  ) {
    currentPluginSuggestionContext.current = {
      dataOwnerId,
      targetKey: pluginSuggestionTargetKey,
      generation: currentPluginSuggestionContext.current.generation + 1,
    };
  }

  const runPluginSuggestion = useCallback(
    async (request: PluginSuggestionRequest) => {
      if (sendInFlightRef.current || pluginSuggestionFlight.current) return;
      pluginSuggestionFlight.current = true;
      try {
        const { suggestion } = request;
        const snapshot = readPluginRecommendationSnapshot();
        const generation = currentPluginSuggestionContext.current.generation;
        const stillCurrent = () =>
          pluginSuggestionMounted.current &&
          currentPluginSuggestionContext.current.generation === generation &&
          currentPluginSuggestionContext.current.dataOwnerId === request.ownerId &&
          currentPluginSuggestionContext.current.targetKey === request.targetKey;
        if (
          !stillCurrent() ||
          snapshot.ownerId !== request.ownerId ||
          isRemoteProjectDraft ||
          isDeviceLinkDraft
        )
          return;
        const current = buildHomeTaskCatalog(
          snapshot,
          i18n.resolvedLanguage ?? i18n.language,
          t,
        ).find((x) => x.id === suggestion.id);
        if (!current || current.prompt !== suggestion.prompt) {
          toast.info(t('newChat.pluginSuggestions.changed'));
          return;
        }
        const readUsable = () => {
          const installedGhosts = window.electronAPI.ghosts.listSync().ghosts;
          const ghost = installedGhosts.find((g) => installedGhostStoragePart(g) === suggestion.pluginId);
          const usableGhosts = filterGhostsForWorkdir(installedGhosts, request.workingDir)
            .filter((g) => g.enabled);
          return { installedGhosts, ghost, usable: ghost && usableGhosts.includes(ghost) ? ghost : null };
        };
        const fill = () => {
          const { installedGhosts, usable } = readUsable();
          if (!usable) return;
          if (fillComposerWithSuggestion(pluginSuggestionComposerText(suggestion.prompt, usable, t, installedGhosts))) {
            void window.electronAPI.ghosts.markUsed(installedGhostStoragePart(usable)).catch(() => undefined);
          }
        };
        const { ghost, usable } = readUsable();
        if (!usable) {
          const identity = ghost ? installedGhostLogicalIdentity(ghost) : null;
          await runPluginInPlace(
            {
              ghostId: identity?.ghostId ?? suggestion.pluginId ?? '',
              installSource: 'composer_plugin_suggestion',
              ...(identity ? { namespace: identity.namespace } : {}),
              workingDir: request.workingDir,
            },
            {
              isCurrent: () =>
                stillCurrent() && readPluginRecommendationSnapshot().ownerId === request.ownerId,
              onReady: fill,
              onPage: (route) => {
                const nonce = startPendingPluginSuggestion(request);
                navigate(`${route}${route.includes('?') ? '&' : '?'}recommendation=${encodeURIComponent(nonce)}`);
              },
            },
          );
          return;
        }
        fill();
      } catch {
        if (pluginSuggestionMounted.current)
          toast.error(t('newChat.pluginSuggestions.unavailable'));
      } finally {
        pluginSuggestionFlight.current = false;
      }
    },
    [
      fillComposerWithSuggestion,
      i18n.language,
      i18n.resolvedLanguage,
      isDeviceLinkDraft,
      isRemoteProjectDraft,
      navigate,
      runPluginInPlace,
      t,
    ],
  );

  const handlePluginSuggestion = useCallback(
    (suggestion: HomeTaskSuggestion) => {
      if (!dataOwnerId) return;
      void runPluginSuggestion({
        suggestion,
        ownerId: dataOwnerId,
        targetKey: pluginSuggestionTargetKey,
        workingDir: effectiveWorkingDir,
      });
    },
    [
      dataOwnerId,
      effectiveWorkingDir,
      pluginSuggestionTargetKey,
      runPluginSuggestion,
    ],
  );

  useEffect(() => {
    const nonce = (location.state as { pluginSuggestionNonce?: unknown } | null)
      ?.pluginSuggestionNonce;
    if (typeof nonce !== 'string' || getPendingPluginSuggestion()?.skillName) return;
    const request = takePendingPluginSuggestion(nonce, dataOwnerId, pluginSuggestionTargetKey);
    if (request) void runPluginSuggestion(request);
  }, [dataOwnerId, location.state, pluginSuggestionTargetKey, runPluginSuggestion]);

  const canFillComposer = useCallback(
    () => !sendInFlightRef.current && !composerMutationLockedRef.current,
    [],
  );
  const pluginSkillSetup = usePluginSkillSetup({
    enabled: !isRemoteProjectDraft && !isDeviceLinkDraft,
    ownerId: dataOwnerId,
    workingDir: effectiveWorkingDir,
    targetKey: pluginSuggestionTargetKey,
    draftKey: NEW_MAKER_DRAFT_KEY,
    canFill: canFillComposer,
  });

  const remoteEngineFollowPending = (() => {
    if (!isDeviceLinkDraft || !effectiveDeviceLinkDeviceId || isAgentDeviceDraft) return false;
    if (isRemoteDraftEngineManuallySelected(dataOwnerId, effectiveDeviceLinkDeviceId)) return false;
    if (isRemoteDraftEngineFollowSettled(dataOwnerId, effectiveDeviceLinkDeviceId)) return false;
    if (confirmedEngine?.deviceId === effectiveDeviceLinkDeviceId) {
      return Boolean(
        confirmedEngine.selectedAgentKind &&
        confirmedEngine.selectedAgentKind !== capabilityAgentKind,
      );
    }
    const cachedSelectedEngine = getCachedRemoteSelectedAgentKind(effectiveDeviceLinkDeviceId);
    if (cachedSelectedEngine) {
      if (cachedSelectedEngine !== capabilityAgentKind) return true;
      return !deviceDraftDefaultsReady;
    }
    return true;
  })();

  const controlledPluginMirrorPending = shouldApplyControlledDraftMirror(
    effectiveDeviceLinkDeviceId, remoteDraftPluginEngine, mirroredControlledPluginEngine,
  );
  const controlledPluginEnginePending = Boolean(
    controlledPluginMirrorPending || (dlPluginEngine &&
      (dlPluginEngine.deviceId
        ? dlPluginEngineCatalogueKey
          ? devicePluginEnginesSettled.get(dlPluginEngineCatalogueKey) !== true
          : controlledModelRoute.catalogHostDeviceId == null &&
            !deviceProvidersUnsupported &&
            deviceProvidersLoading
        : !controlledPluginCatalogue.settled)),
  );

  const controlledModelGroupMirrorPending = shouldApplyControlledDraftMirror(
    effectiveDeviceLinkDeviceId, remoteDraftModelGroup, mirroredControlledModelGroup,
  );
  const controlledModelGroupPending = Boolean(
    modelGroupsBaseAllowed && (controlledModelGroupMirrorPending ||
      (dlModelGroup && !deviceModelGroups.settled && !deviceModelGroups.unsupported)),
  );

  const localPluginModelPending = Boolean(
    pluginModelsAllowed && draft.pluginModel && !pluginModelsLoaded,
  );
  const localModelGroupPending = Boolean(
    modelGroupsBaseAllowed &&
      !isDeviceLinkDraft &&
      draft.modelGroup &&
      (draft.modelGroup.deviceId
        ? !selectableDevicesLoaded ||
          (hasRememberedModelGroupDevice &&
            devicesModelGroupsSettled.get(draft.modelGroup.deviceId) !== true)
        : !localModelGroups.loaded && !localModelGroups.loadFailed),
  );

  const draftModelPending = resolveDraftModelPending({
    isDeviceLinkDraft,
    isAgentDeviceDraft,
    hasDlSel: Boolean(dlSel),
    hasActivePluginEngine: Boolean(activePluginEngine),
    hasActivePluginModel: Boolean(activePluginModel),
    hasActiveModelGroup: Boolean(activeModelGroup),
    remoteDraftStatus: remoteDraftState.status,
    remoteModelListStatus,
    deviceDraftDefaultsReady,
    remoteEngineFollowPending,
    hasCapabilities: Boolean(capabilities),
    capabilitiesLoading,
    deviceProvidersLoading,
    deviceProvidersUnsupported,
    controlledLeadAgentPending,
    controlledPluginEnginePending,
    controlledModelGroupPending,
    localPluginEnginePending,
    localPluginModelPending,
    localModelGroupPending,
    localWorkdirRestorePending: pendingWorkdirModelRestore,
  });

  const workerLeadVendor = normalizeDbAgentKind(draft.vendor);
  const workerLead = leadDefaultFromDraft({
    pluginEngine: activePluginEngine,
    restrictedPluginEngine: restrictedDraftPluginEngine,
    agent: workerLeadVendor === 'codex' ? 'codex' : workerLeadVendor === 'pi' ? 'pi' : 'claude-code',
    model: draftInitialModel,
    effort: draftInitialEffort,
    fast: effectiveFastMode,
    providerId: chatInitialProviderId,
    modelGroup: effectiveDisplayModelGroup?.type === 'route' && !effectiveDisplayModelGroup.deviceId ? effectiveDisplayModelGroup.id : null,
    agentDeviceId: effectiveAgentDeviceId,
  });

  const helpCard = draftHelp && isDataOwnerGenerationCurrent(draftHelp.owner) && (
    <SystemCard cardType="help" data={{ commands: draftHelp.commands }} />
  );
  const draftNotices = (
    <>
      {!newGoalOpen && (localModelIssueText || (localAlternate?.recentScope && !localAlternate.agentDevice)) && (
        <p role="status" className="mt-2 px-3 text-12 text-[var(--text-secondary)]">
          {localModelIssueText ?? t('ccAgent.draft.savedModel.recentEffortOnly')}
        </p>
      )}
      {!newGoalOpen && isRemoteProjectDraft && pendingWorkdirModelRestore && retryAvailableAgents && (
        <div className="mt-2 w-full">
          <LocalModelCatalogNotice
            failure={{ reason: 'catalog-unavailable' }}
            onRetry={retryAvailableAgents}
          />
        </div>
      )}
      {!newGoalOpen && directoryRecoveryNotice}
      {!newGoalOpen && wtCreatingInfo ? (
        <div className="mt-3 w-full">
          <WorktreeCreatingOverlay
            branchName={wtCreatingInfo.branch}
            startedAt={wtCreatingInfo.startedAt}
            progress={wtCreatingProgress}
          />
        </div>
      ) : null}
    </>
  );
  const draftHeader = (
    <>
      <ThemeBrandLockup
        theme={activeColorTheme}
        testId="create-agent-brand-lockup"
        className="mb-3.5 mr-auto shrink-0"
      />
      <div
        ref={draftChipsRef}
        className="mb-3 flex min-w-0 flex-wrap items-center gap-2"
      >
        <DeviceSwitcherPill
          devices={selectableDevices}
          shared={received}
          selectedShare={sharedDraft}
          onSelectShare={share => {
            const workingDir = share.policy?.directories[0];
            if (!workingDir || !share.online || sendInFlightRef.current) return;
            if (effectiveDeviceLinkDeviceId || effectiveRemoteHostId) {
              applyDraftTarget({ deviceId: null, deviceName: null, workingDir: null, remoteHostId: null, explicitNoProject: true });
            }
            setSelectedShare({ shareId: share.shareId, deviceName: share.deviceName, generation: dataOwnerGeneration,
              workingDir, projectRoot: workingDir, useWorktree: share.policy?.worktree === 'required' });
          }}
          lastUsedAtByDeviceId={deviceLastUsedAt}
          value={effectiveDeviceLinkDeviceId ?? null}
          onChange={(id, name) => { setSelectedShare(undefined); handleDeviceChange(id, name); }}
          open={devicePickerOpen}
          onOpenChange={handleDevicePickerOpenChange}
          compact={isDraftNarrow && selectableDevices.length > 1}
          disabled={
            wtCreating || wtCheckoutBusy || sendInFlight || directoryRecoverySelecting
          }
        />
        {sharedDraft ? <DeviceShareDraft draft={sharedDraft} share={sharedDevice} onChange={setSelectedShare}
          plan={effectivePlanMode || chatInitialPermissionMode === 'plan'} disabled={sendInFlight} /> : <>
        <FolderPickerPopover
          onCreateProject={canCreateProject ? () => setProjectSettingsMode('create') : undefined}
          open={folderPickerOpen}
          onOpenChange={handleFolderPickerOpenChange}
          onSelect={handleModePickerSelect}
          projectOptions={activeProjectOptions}
          deviceScope={folderPickerDeviceScope}
          onRemoveRemoteProject={removeRemoteProject}
          onAddRemoteProject={
            hasAnyRemoteTarget || folderPickerDeviceScope
              ? handleOpenRemoteProject
              : undefined
          }
          side="bottom"
          align="end"
          sideOffset={6}
        >
          <button
            type="button"
            data-testid="create-agent-mode-pill"
            disabled={
              wtCreating || wtCheckoutBusy || sendInFlight || directoryRecoverySelecting
            }
            className="inline-flex h-[30px] min-w-20 max-w-[220px] items-center justify-center gap-1.5 rounded-full border border-[var(--create-agent-control-border)] bg-[var(--create-agent-control-bg)] px-3 text-12 font-medium leading-[1.167] text-[var(--create-agent-control-text)] transition-colors hover:bg-[var(--create-agent-control-bg-hover)] active:bg-[var(--create-agent-control-bg-pressed)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--create-agent-focus-ring)] disabled:cursor-not-allowed disabled:opacity-60"
            title={effectiveWorkingDir ?? undefined}
            aria-label={effectiveWorkingDir
              ? `${t('newChat.collaboration.modeLabel')}: ${createAgentModeLabel}`
              : t('newChat.collaboration.modeLabel')}
          >
            {effectiveWorkingDir ? <ResolvedProjectIcon directory={effectiveWorkingDir}
              remoteHostId={effectiveRemoteHostId} deviceId={effectiveDeviceLinkDeviceId}
              name={createAgentModeLabel} size={18} /> : <MessageSquare
              size={12}
              strokeWidth={2}
              className="shrink-0 text-[var(--create-agent-control-icon)]"
            />}
            <span className="min-w-0 truncate">{createAgentModeLabel}</span>
            <ChevronDown
              size={12}
              strokeWidth={2}
              className="shrink-0 text-[var(--create-agent-control-icon)]"
            />
          </button>
        </FolderPickerPopover>
        <WorktreeChipsRow
          variant="advancedOnly"
          compact
          cwd={effectiveWorkingDir ?? null}
          folderPickerMode="project"
          projectOptions={projectPickerOptions}
          enabled={wtEnabled && !wtUseMainOnce}
          onEnabledChange={handleWtEnabledChange}
          onDemand={wtOnDemand}
          onDemandSupportChange={setWtSupportsOnDemand}
          onIsolationChange={wtCanDefer
            ? (onDemand) => handleWtEnabledChange(true, onDemand ? 'on-demand' : 'immediate')
            : undefined}
          isOneOff={wtOneOff !== null}
          oneOffSourceBranch={wtOneOff?.sourceBranch}
          onEnableOneOff={handleWtEnableOneOff}
          onCancelOneOff={handleWtCancelOneOff}
          onPromoteOneOff={handleWtPromoteOneOff}
          existingWorktree={wtExistingWorktree}
          onSelectExistingWorktree={handleWtSelectExistingWorktree}
          onReturnToMain={handleWtReturnToMain}
          perProjectScope={Boolean(wtProjectKey)}
          worktreeDefaults={!isDeviceLinkDraft && !effectiveRemoteHostId && !wtUseMainOnce
            ? resolveLocalWorktreeDefaults(draft, effectiveWorkingDir, wtBaseRepo)
            : undefined}
          sourceBranch={wtSourceBranch}
          onSourceBranchChange={handleWtSourceBranchChange}
          preferenceSaving={wtPreferenceSaving}
          branchPreferenceSaving={wtBranchPreferenceSaving}
          branchPreferenceError={wtBranchPreferenceError}
          onDefaultSourceBranchChange={setWtDefaultSource}
          onCheckoutBranchViewChange={handleWtCheckoutBranchViewChange}
          onDetectViewChange={handleWtDetectViewChange}
          onCheckoutBusyChange={handleWtCheckoutBusyChange}
          onBaseRepoChange={handleWtBaseRepoChange}
          onRecoveryKeyDiscardSupportChange={handleWtRecoveryKeyDiscardSupportChange}
          onConfirmedIneligibleChange={handleWtConfirmedIneligibleChange}
          onSuggestedNameChange={handleWtNameChange}
          onEffectiveSparseProfileChange={setWtSparseProfile}
          worktreeDisabled={isRemoteProjectDraft}
          sshHostId={effectiveRemoteHostId}
          sshOwnerGeneration={dataOwnerGeneration}
          deviceLinkDeviceId={effectiveDeviceLinkDeviceId ?? null}
          deviceLinkReconnectEpoch={remoteDraftRefreshEpoch}
          disabled={wtCreating || sendInFlight || directoryRecoverySelecting}
          branchDisabled={wtBranchPreferenceLoading || wtBranchPreferenceSaving}
          checkboxDisabled={wtPreferenceSaving}
          onResolveBranchConflict={handleResolveBranchConflict}
          onOrganizeWorkspace={handleOrganizeWorkspace}
        />
        </>}
      </div>
    </>
  );
  const homeContent = (
    <div
      key="home"
      className={bottomDraft ? 'my-auto min-h-10 w-full overflow-y-auto pb-4' : 'contents'}
    >
      <div className="flex w-full flex-col items-start">
        {bottomDraft && (
          <div className="relative flex w-full flex-wrap items-end gap-x-4">
            {draftHeader}
          </div>
        )}
        {bottomDraft && helpCard}
        {isDeviceLinkDraft && (
          <div className="mt-3 flex max-w-full items-center gap-2 self-center rounded-full border border-[var(--border-default)] bg-[var(--surface-chip)] px-3 py-1 text-12 text-[var(--text-secondary)]">
            <MonitorSmartphone
              size={14}
              strokeWidth={2}
              className="shrink-0 text-[var(--folder-item-icon)]"
            />
            <span className="min-w-0 truncate">
              {effectiveWorkingDir
                ? t('ccAgent.draft.remoteProjectBanner', {
                    device:
                      deviceDisplayName(effectiveDeviceLinkDeviceId ?? '', effectiveDeviceLinkDeviceName),
                    project:
                      effectiveWorkingDir.split(/[\\/]/).filter(Boolean).pop() ??
                      effectiveWorkingDir,
                  })
                : t('ccAgent.draft.remoteDialogueBanner', {
                    device:
                      deviceDisplayName(effectiveDeviceLinkDeviceId ?? '', effectiveDeviceLinkDeviceName),
                  })}
            </span>
          </div>
        )}
        {isAgentDeviceDraft && (
          <div className="mt-3 flex max-w-full items-center gap-2 self-center rounded-full border border-[var(--border-default)] bg-[var(--surface-chip)] px-3 py-1 text-12 text-[var(--text-secondary)]">
            {activeSourceRouteName ? (
              <Sparkles size={14} aria-hidden className="shrink-0 text-[var(--folder-item-icon)]" />
            ) : (
              <VendorIcon
                vendor={persistedAgentKind}
                size={persistedAgentKind === 'cc' ? 14 : 13}
                remote
                colorClassName="text-[var(--folder-item-icon)]"
              />
            )}
            <span className="min-w-0 truncate">
              {activeSourceRouteName
                ? t('modelGroups.picker.routeDecides', { name: activeSourceRouteName })
                : t(
                  isDeviceLinkDraft
                    ? 'ccAgent.draft.agentDeviceElsewhereBanner'
                    : 'ccAgent.draft.agentDeviceBanner',
                  { device: draftAgentLocationName(effectiveAgentDeviceId, draft.agentDeviceName) },
                )}
            </span>
          </div>
        )}
        {dataOwnerId && !showProviderOnboardingCard && !isRemoteProjectDraft && !isDeviceLinkDraft && !isAgentDeviceDraft && (
          <YearRecapGift key={dataOwnerGeneration} owner={dataOwnerId} />
        )}
        {showProviderOnboardingCard && (
          <HomeZeroModelAction
            authMode={providerOnboarding.authMode}
            narrow={isDraftNarrow}
          />
        )}
        {!showProviderOnboardingCard && (
          <HomeSuggestionList
            key={`${dataOwnerId}:${isRemoteProjectDraft || isDeviceLinkDraft}:${i18n.resolvedLanguage ?? i18n.language}`}
            narrow={isDraftNarrow}
            onSelect={handleHomeSuggestion}
            includePlugins={!isRemoteProjectDraft && !isDeviceLinkDraft}
            onPluginSelect={handlePluginSuggestion}
            onPreviewChange={handleSuggestionPreview}
            composerTextFor={suggestionDescriptionText}
          />
        )}
        <HomeEmptyImportCard
          key={dataOwnerId ?? 'local'}
          ownerId={dataOwnerId}
          narrow={isDraftNarrow}
          enabled={canScanHomeImports}
          hasLocalTasks={hasLocalTasks}
        />
        {bottomDraft && draftNotices}
      </div>
    </div>
  );

  return (
    <TopRightChipStackProvider>
      <div
        ref={containerRef}
        className="h-full w-full"
        onDragEnter={(e) => {
          if (isComposerAttachmentDrag(e.dataTransfer)) return;
          e.preventDefault();
          pageDragCounterRef.current += 1;
          if (pageDragCounterRef.current === 1) setPageDragOver(true);
        }}
        onDragLeave={(e) => {
          if (isComposerAttachmentDrag(e.dataTransfer)) return;
          e.preventDefault();
          if (pageDragCounterRef.current > 0) pageDragCounterRef.current -= 1;
          if (pageDragCounterRef.current === 0) setPageDragOver(false);
        }}
        onDragOver={(e) => {
          if (isComposerAttachmentDrag(e.dataTransfer)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
        }}
        onDrop={(e) => {
          if (isComposerAttachmentDrag(e.dataTransfer)) return;
          pageDragCounterRef.current = 0;
          setPageDragOver(false);
          if (isGlobalDropIntercepted(e.nativeEvent)) return;
          const ghostMediaUri = getGhostMediaHandoverFromDataTransfer(e.dataTransfer);
          if (ghostMediaUri) {
            e.preventDefault();
            e.stopPropagation();
            void attachGhostMediaToSession(ghostMediaUri, NEW_MAKER_DRAFT_KEY, t);
            return;
          }
          const droppedItems = getDroppedFileItems(e.dataTransfer);
          if (droppedItems.files.length > 0) {
            e.preventDefault();
            e.stopPropagation();
            attachmentState.addFiles(droppedItems.files);
          }
          if (droppedItems.unclassified.length > 0) {
            void classifyUnclassifiedDroppedItems(droppedItems.unclassified, {
              getFilePath: (file) => window.electronAPI.getFilePath(file),
              classifyPath: (path) =>
                window.electronAPI.localDb.sessionShare.classifyPath({ path }),
            }).then(({ files }) => {
              if (files.length > 0) attachmentState.addFiles(files);
            });
          }
        }}
      >
        <div
          data-testid="create-agent-shell"
          className={cn(
            'relative flex h-full w-full items-center justify-center overflow-x-hidden overflow-y-auto',
            bottomDraft ? 'flex-col-reverse pb-5 pt-4' : 'px-3 py-8',
            'app-wallpaper-surface bg-[var(--surface)]',
          )}
        >
          {pageDragOver && (
            <div
              className="pointer-events-none absolute inset-0 z-float"
              style={{
                backgroundColor: 'var(--drop-overlay-bg)',
                border: '2px dashed var(--drop-overlay-border)',
              }}
            />
          )}
          <InvisibleWindowDragStrip />
          {!IS_MAC_PLATFORM &&
            draftRightSidebar.available &&
            rightSidebarCollapsed &&
            rightSidebarSide === 'right' && (
              <TopRightChipStack>
                <div aria-hidden className="h-7 w-7 shrink-0" />
              </TopRightChipStack>
            )}
          <main
            data-testid="create-agent-main"
            style={bottomDraft ? { maxWidth: inputWidth } : undefined}
            className={cn(
              'relative flex h-full min-w-0 w-full flex-col items-center',
              bottomDraft ? 'justify-end' : 'justify-start',
              !bottomDraft && showProviderOnboardingCard && 'overflow-y-auto pb-8',
              !bottomDraft && (isDraftNarrow
                ? 'px-4 pt-[calc(max(64px,18vh)_+_32px_-_var(--content-header-h,46px))]'
                : 'px-8 pt-[calc(max(96px,28vh)_+_46px_-_var(--content-header-h,46px))]'),
            )}
          >
            <div
              ref={draftRowRef}
              className={bottomDraft ? 'contents' : 'relative flex w-full flex-wrap items-end gap-x-4'}
              style={{ maxWidth: inputWidth }}
            >
              {!bottomDraft && draftHeader}
              <div
                ref={draftContentRef}
                className={bottomDraft ? 'contents' : 'flex w-full flex-col items-start gap-0'}
              >
                {bottomDraft && homeContent}
                <div className="w-full shrink-0">
                  {!effectiveRemoteHostId && (
                    <div className="mb-3 empty:hidden">
                      <PluginUiEnablePrompt deviceId={effectiveDeviceLinkDeviceId ?? undefined} />
                    </div>
                  )}
                  {!bottomDraft && helpCard}
                  <ChatInput
                    onOpenProjectSettings={
                      effectiveWorkingDir && (projectInfo?.settingsVersion ?? 0) >= 6 ? () => setProjectSettingsMode('edit') : undefined
                    }
                    botMentions={composerBotMentions}
                    onSend={handleSend}
                    onComposerTyping={sharedDraft ? undefined : openProvisionalDraftTask}
                    onComposerVoiceBusyChange={onProvisionalVoiceBusyChange}
                    onComposerVoiceDetached={onProvisionalVoiceDetached}
                    disabled={sendInFlight}
                    sendBlocked={directoryRecoverySelecting || wtCheckoutBusy || !!localModelIssueText ||
                      (!!effectiveRemoteHostId && pendingWorkdirModelRestore && !retryAvailableAgents)}
                    draftModelStatus={localModelIssueText}
                    draftModelUnavailable={!!hostTargetIssueText || localModelIssue === 'source' || localModelIssue === 'engine' || localModelIssue === 'model'}
                    preserveDraftModel={!!hostTargetIssueText || !!localModelIssue}
                    settingsLocked={directoryRecoverySelecting}
                    onBeforeVoiceInputStart={handleBeforeVoiceInputStart}
                    externalDragOver={pageDragOver}
                    visualVariant="create-agent"
                    bottomDraft={bottomDraft}
                    compactToolbar
                    moveDraftOnStorageKeyChange
                    placeholder={t('newChat.chatInput.createAgentPlaceholder')}
                    previewPrompt={suggestionPreview}
                    onMutationLockChange={handleComposerMutationLockChange}
                    sessionId={undefined}
                    initialWorkingDir={effectiveWorkingDir}
                    remoteHostId={draft.remoteHostId ?? null}
                    sshCodexCatalogOverride={sshDraftCatalog}
                    deviceLinkDeviceId={effectiveDeviceLinkDeviceId ?? null}
                    agentDeviceId={effectiveAgentDeviceId ?? null}
                    agentDeviceName={draft.agentDeviceName}
                    remoteAgentDevices={remoteAgentDevices}
                    catalogHostDeviceId={controlledModelRoute.catalogHostDeviceId}
                    modelMemoryOverride={deviceLinkDraftMemory}
                    draftModelPending={draftModelPending}
                    remoteDraftDefaults={remoteDraftDefaultsGate}
                    modelChangeCue={modelChangeCue}
                    initialModel={draftInitialModel}
                    initialEffort={draftInitialEffort}
                    initialPermissionMode={activePluginEngine ? activePluginEngine.permissionMode : chatInitialPermissionMode}
                    initialProviderId={chatInitialProviderId}
                    planModeEnabled={effectivePlanMode}
                    onPlanModeChange={handlePlanModeChange}
                    pluginSkillSetup={pluginSkillSetup}
                    fastMode={effectiveFastMode}
                    onFastModeChange={handleFastModeChange}
                    onWorkingDirChange={handleWorkingDirChange}
                    onModelDidChange={handleModelDidChange}
                    onEffortDidChange={handleEffortDidChange}
                    onPermissionModeDidChange={handlePermissionModeDidChange}
                    onProviderDidChange={handleProviderDidChange}
                    vendorKey={normalizeDbAgentKind(draft.vendor)}
                    folderPickerOpen={folderPickerOpen}
                    onFolderPickerOpenChange={handleFolderPickerOpenChange}
                    showFolderPicker={false}
                    middleToolbarSlot={
                      unifiedModelPanelActive ? undefined : (
                        <AgentSelect
                          value={draft.vendor}
                          onChange={handleVendorChange}
                          visualVariant="create-agent"
                          className="shrink-0"
                          disabled={wtCreating}
                          hiddenVendors={hiddenSwitcherVendors}
                        />
                      )
                    }
                    onUnifiedDraftSelect={handleUnifiedDraftSelect}
                    {...(pluginModelsProps ? { pluginModels: pluginModelsProps } : {})}
                    {...(modelGroupsProps ? { modelGroups: modelGroupsProps } : {})}
                    readModelGroupDevices={readModelGroupDevices}
                    {...(pluginEnginesProps ? { pluginEngines: pluginEnginesProps } : {})}
                    selectedFavoriteUid={selectedFavoriteUid}
                    focusRequest={teamComposerFocus || undefined}
                    draftTeam={effectiveCollab.enabled && effectiveCollab.team && collabPolicyEligible ? {
                      label: t('orca.newTaskTeam.teamCount', {
                        count: hasTeamDraftEdits ? teamMemory.draft?.members.length ?? 0 : effectiveCollab.team.members.length,
                      }),
                      membersLabel: hasTeamDraftEdits ? undefined : t('orca.newTaskTeam.members', {
                        names: new Intl.ListFormat(i18n.language, { style: 'short', type: 'conjunction' })
                          .format(effectiveCollab.team.members.map(({ form }) => BUILTIN_WORKER_ROLES.includes(form.role)
                            ? t(`orca.createWorker.templates.${form.role}.name`) : form.role)),
                      }),
                      sendLabel: t('orca.newTaskTeam.sendAndEnable'),
                      notice: teamReviewNotice,
                      onEdit: () => setCreateWorkerOpen(true),
                    } : undefined}
                    collaboration={
                      collabPolicyEligible
                        ? {
                            enabled: effectiveCollab.enabled,
                            worker: effectiveCollab.worker,
                            onChange: (next) => patchCollab(next),
                            onOpenDetails: () => setCreateWorkerOpen(true),
                            onDisabledActivate: collabPolicy.unavailable
                              ? () => {
                                  void collabPolicy.refresh().then((policy) => {
                                    if (policy.enabled && !policy.unavailable) {
                                      setCreateWorkerOpen(true);
                                    }
                                  });
                                }
                              : undefined,
                            disabled:
                              !effectiveCollab.enabled &&
                              (collabPolicy.loading ||
                                collabPolicy.unavailable ||
                                !collabPolicy.enabled),
                            disabledReason: collabPolicy.loading
                              ? t('newChat.collaboration.loadingHint')
                              : collabPolicy.unsupported
                                ? t('newChat.collaboration.unsupportedRemoteHint')
                                : collabPolicy.unavailable
                                  ? t('newChat.collaboration.unavailableHint')
                                  : !collabPolicy.enabled
                                    ? t('newChat.collaboration.disabledHint')
                                    : undefined,
                          }
                        : undefined
                    }
                    compactMiddleToolbarSlot={
                      unifiedModelPanelActive ? undefined : (
                        <AgentSelect
                          value={draft.vendor}
                          onChange={handleVendorChange}
                          iconOnly
                          visualVariant="create-agent"
                          className="shrink-0"
                          disabled={wtCreating}
                          hiddenVendors={hiddenSwitcherVendors}
                        />
                      )
                    }
                    narrowToolbar={isDraftToolbarNarrow}
                    paletteMaxHeight={240}
                    attachmentState={attachmentState}
                    draftKey={NEW_MAKER_DRAFT_KEY}
                    focusOnStorageKeyChange
                    extraDirs={effectiveExtraDirs}
                    writableDirs={effectiveWritableDirs}
                    writableGrantScope={localDraftSessionIdRef.current}
                    onExtraDirsChange={sharedDraft || isDeviceLinkDraft ? undefined : handleExtraDirsChange}
                    onWritableDirsChange={
                      sharedDraft || isDeviceLinkDraft || isRemoteProjectDraft
                        ? undefined
                        : handleWritableDirsChange
                    }
                    onNewGoal={sharedDraft || (activePluginEngine || rememberedPluginEngineDeviceId || !!dlPluginEngine)
                      && !isLocalCustomModelGroupSelection(modelGroupsConfig, activeModelGroup, isDeviceLinkDraft) ? undefined : (text, context) => {
                      setNewGoalInitialObjective(text);
                      setNewGoalHasExcludedAttachments(Boolean(context?.hasExcludedAttachments));
                      setNewGoalOpen(true);
                    }}
                    rememberedEffortByModel={usesDeviceCatalog || sshCodexDraftHostId ? undefined : draft.effortByModel}
                    onRememberedEffortChange={
                      usesDeviceCatalog ? undefined : handleRememberedEffortChange
                    }
                  />
                  {!bottomDraft && draftNotices}
                </div>
                {bottomDraft && (
                  <div aria-hidden="true" className={cn('mt-4 shrink-0', activePluginEngine ? 'h-5' : 'h-6')} />
                )}
                {!bottomDraft && homeContent}
                <NewGoalDialog
                  open={newGoalOpen}
                  onOpenChange={(open) => {
                    setNewGoalOpen(open);
                    if (!open) setNewGoalHasExcludedAttachments(false);
                  }}
                  onCreate={handleCreateGoal}
                  initialObjective={newGoalInitialObjective}
                  hasExcludedDraftAttachments={
                    newGoalHasExcludedAttachments ||
                    attachmentState.hasAttachments ||
                    Boolean(attachmentState.pendingFiles?.length || attachmentState.pendingImages?.length) ||
                    (getComposerDraft(NEW_MAKER_DRAFT_KEY)?.browserComments?.length ?? 0) > 0
                  }
                  creationProgress={wtCreatingInfo ? (
                    <WorktreeCreatingOverlay
                      branchName={wtCreatingInfo.branch}
                      startedAt={wtCreatingInfo.startedAt}
                      progress={wtCreatingProgress}
                    />
                  ) : undefined}
                  creationRecovery={directoryRecoveryNotice}
                  creationRecoveryBusy={directoryRecoverySelecting}
                />
              </div>
            </div>
          </main>
        </div>

        {projectSettingsMode && (
          <ProjectSettingsDialog
            key={`${effectiveDeviceLinkDeviceId}:${projectSettingsMode}:${effectiveWorkingDir}`}
            create={projectSettingsMode === 'create'}
            navigate={navigate}
            project={{
              projectKey: effectiveRemoteHostId
                ? `remote:${encodeURIComponent(effectiveRemoteHostId)}:${effectiveWorkingDir}`
                : `local:${effectiveWorkingDir ?? ''}`,
              scope:
                effectiveDeviceLinkDeviceId || effectiveRemoteHostId ? 'remote' : 'local',
              workingDir:
                projectSettingsMode === 'create' ? '' : (effectiveWorkingDir ?? ''),
              remoteHostId: effectiveRemoteHostId ?? null,
              deviceLinkDeviceId: effectiveDeviceLinkDeviceId ?? null,
              deviceLinkDeviceName: draft.deviceLinkDeviceName ?? null,
              deviceLinkConnectionStatus: null,
              displayName: projectSettingsMode === 'create' ? '' : createAgentModeLabel,
              segments: 1,
              sessions: [],
              latestActivityAt: '',
            }}
            onClose={() => setProjectSettingsMode(null)}
            onCreated={handleWorkingDirChange}
            onImportStarted={(job) => {
              pendingImportRef.current = {
                id: job.id,
                deviceId: effectiveDeviceLinkDeviceId ?? null,
              };
            }}
          />
        )}

        <CrossAgentConvertDialog
          open={crossAgentDialog.open}
          phase={crossAgentDialog.phase}
          items={crossAgentDialog.items}
          stepMap={crossAgentDialog.stepMap}
          onOpenChange={crossAgentDialog.onOpenChange}
          onConfirm={crossAgentDialog.onConfirm}
          onCancel={crossAgentDialog.onCancel}
        />

        <CreateWorkerPopover
          open={Boolean(createWorkerOpen)}
          forceInitialTeamMode={createWorkerOpen === 'team'}
          onClose={() => setCreateWorkerOpen(false)}
          onCreate={(form: CreateWorkerForm) => {
            patchCollab({
              enabled: true,
              team: undefined,
              worker: form.agent === 'claude-code' ? 'cc' : form.agent,
              workerConfig: {
                role: form.role,
                ...(form.botId ? { botId: form.botId } : {}),
                model: form.model,
                modelGroup: form.modelGroup,
                routeTaskEffort: form.routeTaskEffort,
                effort: form.effort,
                fast: form.fast,
                providerId: form.providerId,
                initialTask: form.initialTask || undefined,
                workerPermissionMode: form.workerPermissionMode,
                followsWorkerPermissionDefault: form.followsWorkerPermissionDefault,
                ...(form.executionDeviceId
                  ? {
                      executionDeviceId: form.executionDeviceId,
                      ...(form.workingDir ? { executionWorkingDir: form.workingDir } : {}),
                    }
                  : {}),
                ...(form.agentDeviceId !== undefined ? { agentDeviceId: form.agentDeviceId } : {}),
              },
            });
            setCreateWorkerOpen(false);
          }}
          teamEnable={teamDraftAvailable ? {
            leadName: deriveOptimisticSessionTitle({ text: composerDocPlainText(getComposerDraft(NEW_MAKER_DRAFT_KEY)?.text) }) || t('ccAgent.common.newSession'),
            newTask: {
              draftKey: NEW_MAKER_DRAFT_KEY,
              leadProject: !effectiveDeviceLinkDeviceId && !effectiveRemoteHostId ? localTeamLeadProject : undefined,
              seedDraft: readLegacyTeamMember(collab),
              recheckMembers: teamMembersToRecheck,
              recheckProjectMembers: staleLeadProjectMembers,
              recheckPermissionDefaults: collab.team?.members.some(({ id, form }) =>
                teamMembersToRecheck.has(id) && hasWorkerPermissionSnapshot(form)),
              onCancel: () => {
                patchCollab({ enabled: false, team: undefined, workerConfig: undefined });
                setTeamComposerFocus(previous => previous + 1);
              },
            },
            editDraft: collab.team?.draft,
            onSubmit: (members, teamDraft, canvas) => {
              patchCollab({
                enabled: true,
                worker: 'codex',
                workerConfig: undefined,
                team: { version: 1, hostDeviceId: teamHostDeviceId, draft: teamDraft, members, canvas },
              });
              setCreateWorkerOpen(false);
              setTeamComposerFocus(previous => previous + 1);
              return true;
            },
          } : undefined}
          title={t('orca.createWorker.enableCollabTitle')}
          description={t('orca.createWorker.enableCollabDescription')}
          submitLabel={t('orca.createWorker.enableCollabSubmit')}
          requireWorkerPermissionModeSupport
          deviceId={effectiveDeviceLinkDeviceId ?? undefined}
          pluginEnginesEnabled={!effectiveRemoteHostId && !isSharedTaskPeer(effectiveDeviceLinkDeviceId ?? '')}
          leadPermissionMode={activePluginEngine ? activePluginEngine.permissionMode : chatInitialPermissionMode}
          leadModel={workerLead.model}
          sshRemote={!!effectiveRemoteHostId}
          executionDevicesEnabled={
            !effectiveRemoteHostId && !isSharedTaskPeer(effectiveDeviceLinkDeviceId ?? '')
          }
          leadAgentDeviceId={workerLead.agentDeviceId}
          remoteAgentDevices={effectiveRemoteHostId ? undefined : remoteAgentDevices}
          catalogHostDeviceId={controlledModelRoute.catalogHostDeviceId}
        />

        <AddRemoteProjectDialog
          open={addRemoteProjectOpen}
          onOpenChange={setAddRemoteProjectOpen}
          initialDeviceId={addRemoteProjectDeviceId}
          agentVendor={draft.vendor}
          sshUnavailableReason={hostTargets.targetUnavailable('ssh')}
          onProjectAdded={handleRemoteProjectAdded}
        />
      </div>
    </TopRightChipStackProvider>
  );
}
