import { buildUserMessageAttachmentPayload } from '@/lib/messageAttachmentPayload';
import { isComposerAttachmentDrag } from '@/lib/composerDrop';
import { applyAlternateDraftModel, setAlternateDraftModel, useAlternateDraftModel } from './alternateDraftModel';
import { useProjectInfo } from './hooks/useProjectInfo';
import { ProjectSettingsDialog } from './sidebar/ProjectSettingsDialog';
import { ResolvedProjectIcon } from './sidebar/ResolvedProjectIcon';
import { PluginUiEnablePrompt } from '@/components/new-chat/PluginUiEnablePrompt';
import { askPluginModelRoute, usePluginModelsState, writePluginModelRouteNote } from './pluginModelRoute';
import {
  requestPluginEnginesRefresh,
  useDevicesPluginEngines,
  usePluginEngines,
  usePluginEnginesSettled,
  useRemotePluginEngines,
} from '@/hooks/usePluginEngines';
import {
  controlledPluginEngineSources,
  PLUGIN_ENGINE_DEFAULT_MODEL,
  pluginEnginePermissionMode,
  pluginEngineSessionCreateFields,
  remotePluginEngineChoices,
  resolveActivePluginEngine,
  type ActivePluginEngine,
  type PluginEngineChoice,
  type PluginEngineSelection,
  type PluginEngineSource,
} from '@/lib/pluginEngineSelection';
import { useRemoteProviderDisable } from '@/lib/remoteProviderDisable';
import { bindModelGroupSession, buildModelGroupRouteNote, commitModelGroupDecision, modelGroupLocationNameFrom, useModelGroups, writeModelGroupRouteNote } from '../model-groups/modelGroupsClient';
import { isExcludedDraftFallback, modelGroupOwnerDevice, resolveDraftModelGroup } from '../model-groups/draftModelGroupRouting';
import {
  attachedSourceRouteForPluginEngine,
  implicitSourceRouteSelection,
  resolveDraftPluginSourceRoute,
  userDefinedModelGroupRoutes,
} from '../model-groups/sourceRouteProviders';
import { bindDeviceModelGroupSession, commitDeviceModelGroupDecision, useDeviceModelGroups, useDevicesModelGroups, writeDeviceModelGroupRouteNote } from '../model-groups/remoteModelGroups';
import { findModelGroupRoute, MODEL_GROUPS_DEFAULTS, sanitizeLocalCustomModelGroupSelection, sanitizeModelGroupSelection, type ModelGroupResolvedRoute, type ModelGroupsConfig, type ModelGroupSelection } from '../../../shared/modelGroups';
import { isPluginEngineEffort, isPluginEnginePermissionModeId } from '../../../shared/pluginEngines';
import type { GhostModelRoute, GhostPickerModel } from '../../../shared/ghost';
import { deviceDisplayName } from '@/lib/deviceName';
import { useRemoteDraftDefaults, useRemoteDraftSelection, useRemoteDraftPush } from './useRemoteDraftDefaults';
import { isModelEnabled, useModelVisibilityVersion } from '@/state/modelVisibilityPrefs';
/**
 * NewMakerDraftRoute —— "/cc-agent/new" 路由组件:transient draft,无后端 session。
 * ---------------------------------------------------------------------------
 * 职责:
 *   1. 从 newMakerDraft store 读取 vendor / workingDir / lastByVendor
 *   2. 渲染 CREATE AGENT 主区:lockup + ChatInput(sessionId=undefined) + 首页建议行
 *   3. 用户切 vendor → switchVendor() 保留已同步的当前 prefs 并切到新 vendor，
 *      ChatInput 的 initialModel/Effort/PermissionMode 自动
 *      由 lastByVendor[newVendor] 提供
 *   4. 用户改 model/effort/permissionMode → patchVendorPrefs(按界面 Harness 局部更新)
 *   5. 用户改 workingDir → patchDraft({ workingDir })
 *
 * workspace 选择:
 *   - workingDir=null 表示"对话",仍在同一个创建界面内
 *   - 项目/远程/device-link 上下文由应用外壳或进入路由前的 draft 状态提供,
 *     本路由不再内绘全局侧栏或项目选择器
 *   6. 用户按 Send:
 *        a. vendorAuthGate.checkAndConfirm(vendor)
 *           - 未就绪 → 弹通用 confirmDialog → 跳 settings → 中止
 *        b. 本机普通路径: createSession → sendMessage → navigate。首条消息在草稿
 *           路由发出,不把发送绑在 SessionView hydrate 上;切走只换画面。
 *           SessionView 会当成斜杠命令的首条(列首 /cmd,以及 Pi 空白前缀)仍 setPending。
 *        c. 内置引擎 worktree: 先建任务并显示状态卡，再后台建 worktree；失败把首条
 *           消息退回该任务草稿。本机插件引擎 worktree: 完整检出后才建任务和发送，
 *           失败留在新建页草稿。
 *        d. device-link 远程路径仍走 setPending → SessionView 消费(对端开协同
 *           可能要等隧道,不能挡在 navigate 前面)
 *
 * 文本/附件持久化:
 *   - vendor / workingDir / lastByVendor → localStorage 跨重启保留
 *   - 输入文本/附件 → 走 composerDraftStore,以 NEW_MAKER_DRAFT_KEY 为键,
 *     "侧边栏切走再切回"内容仍在;应用重启则丢(store 是内存 Map)
 *   - send 成功 navigate 之前主动 clearComposerDraftAndNotify(不是裸 clear):
 *     onSend 返回 false 让 ChatInput 没清自己的编辑器,必须通知它同步清空,否则
 *     navigate 卸载时 ChatInput 兜底 effect 会把残留文本写回,下次回到
 *     /cc-agent/new 还会看到上一次的草稿
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { DraftDirectoryRecovery, type DraftDirectoryRecoveryContext } from './draftDirectoryRecovery';
import { DraftDirectoryRecoveryNotice } from './DraftDirectoryRecoveryNotice';
import { NEW_MAKER_DRAFT_KEY } from './newMakerDraftKeys';
import { CreateWorkerPopover, type CreateWorkerForm } from './CreateWorkerPopover';
import { leadDefaultFromDraft } from '@/state/workerCreationPrefs';
import { createWorkerLabel } from './workerLabel';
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
import { ThemeBrandLockup } from '@/components/branding/ThemeBrandLockup';
import { ChatInput } from '@/components/new-chat/ChatInput';
import { useTaskBotMentions } from './hooks/useTaskBotMentions';
import {
  WorktreeChipsRow,
  type DivergedBranchResolveInfo,
  type SelectedExistingWorktree,
  type WorkspaceCleanupRequestInfo,
  type WorktreeDefaultSource,
  type CheckoutBranchView,
} from '@/components/new-chat/WorktreeChipsRow';
import { buildBranchConflictResolvePrompt } from '@/lib/branchConflictPrompt';
import { buildBranchCleanupPrompt } from '@/lib/branchCleanupPrompt';
import { checkDraftBranchBeforeStart } from './newMakerDraftBranchCheck';
import {
  FolderPickerPopover,
  type FolderPickerDeviceScope,
  type FolderPickerSelectSource,
} from '@/components/new-chat/FolderPickerPopover';
import { DeviceSwitcherPill } from '@/components/new-chat/DeviceSwitcherPill';
import { WorktreeCreatingOverlay } from '@/components/new-chat/WorktreeCreatingOverlay';
import {
  AddRemoteProjectDialog,
  type RemoteProjectTarget,
} from '@/components/new-chat/AddRemoteProjectDialog';
import { useHasAnyRemoteTarget } from '@/hooks/useHasAnyReadyRemoteHost';
import { useSelectableDevices } from '@/hooks/useControllableDevices';
import { useModelRouteDevices } from '@/hooks/useModelRouteDevices';
import { modelCatalogKey } from '../../../shared/controlledModelCatalog';
import { useProviderShareAgentDevices } from '@/features/provider-share/useProviderShareAgentDevices';
import { isProviderShareAgentDeviceId } from '../../../shared/providerShare';
import { isCloudDeviceId, isSharedTaskPeer } from '@cindy/device-link';
import {
  controlledComputerSupportsRemoteAgent,
  selectControlledTaskAgentDevices,
} from '@/lib/controlledTaskAgentLocation';
import { useProviderOnboarding } from '@/hooks/useProviderOnboarding';
import { HomeZeroModelAction } from './HomeZeroModelAction';
import { HomeEmptyImportCard, dismissHomeEmptyImport } from '@/components/onboarding/HomeEmptyImportCard';
import { resolveDeviceLinkSubmission } from './deviceLinkCreateArgs';
import { ensureActiveRemoteSessionSubscription } from '@/lib/remoteSessionSubscription';
import {
  buildTaskCreationPreview, commitRemoteSessionHandoff, createRemoteSessionForPreview, previewRemoteCreation,
  rememberRemoteCreationRetry, remoteCreationRetryId, updateRemoteCreationAttachments,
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
import { STANDARD_CHAT_MESSAGE_WIDTH, useProportionalWidth } from '@/hooks/useProportionalWidth';
import { useCCSessionsSummary } from '@/hooks/useCCSessions';
import { useVendorAuthGate } from '@/hooks/useVendorAuthGate';
import { useAttachments } from '@/hooks/useAttachments';
import {
  useNewMakerDraft,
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
  resolveProjectWorktreeEnabled,
  setFastModeForModel,
  setEffortForModel,
  setProjectWorktreePreference,
  setWorktreePreference,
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
  rememberRecoverableHandoff,
  setPending,
  setPendingGoal,
} from '@/state/pendingFirstMessage';
import {
  clearDraftAndNotify as clearComposerDraftAndNotify,
  flushDraft,
  getDraft as getComposerDraft,
  getDraftPresence as getComposerDraftPresence,
  plainTextToTiptapDoc,
  restoreRemoteOptimisticDraft,
  saveDraft as saveComposerDraft,
  setDraftPermissionOverride,
  subscribeDraftContent,
} from '@/lib/composerDraftStore';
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
  pickDraftProviderForModel,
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
import { crossAgentConvertService } from '@/lib/crossAgentConvertService';
import {
  consumeNewMakerDialogueTargetRequest,
  consumeNewMakerFolderPickerRequest,
  isSameNewMakerDevice,
  readNewMakerDialogueTargetRequest,
  readNewMakerFolderPickerRequest,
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
import { getRemoteWorkingDirErrorMessage } from './remoteWorkingDirErrors';
import { getRemoteCreateEngineErrorMessage } from '@/lib/remoteCapabilityNotices';
import {
  classifyRemoteWorktreeDiscardFailure,
  createRemoteSessionWithPrecreatedWorktree,
  forgetPendingRemotePrecreatedWorktree,
  getRemoteWorktreeCleanupPendingMessage,
  isRemotePrecreatedWorktreeCleanupPendingError,
  isRemotePrecreatedWorktreeOwnerChangedError,
  parseRemoteWorktreeCreateResult,
  precreateRemoteDraftWorktree,
  registerPendingRemotePrecreatedWorktree,
  recoverPendingRemotePrecreatedWorktrees,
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
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { extractIpcError } from '@/utils/ipcError';
import { getCachedRemoteSelectedAgentKind, getRemoteDraftEngineConfirmation, rememberRemoteDraftDefaults, forgetRemoteDraftDefaults } from './remoteDraftDefaultsCache';
import { isRemoteDraftEngineFollowSettled, isRemoteDraftEngineManuallySelected, nextRemoteDraftEngine } from './remoteDraftEngineFollow';
import { resolveDraftModelPending } from './draftModelPending';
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
  getProjectPickerDisplayName,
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
import { recallAgentDeviceSelection, rememberAgentDeviceSelection } from './agentDeviceDraftMemory';
import { makeMirrorAccessors, replaceScope, clearScope } from '@/state/deviceLinkModelMirror';
import type { ModelMemoryAccessors } from '@/components/new-chat/ModelSelector';
import { remoteAgentProviders } from '@/components/new-chat/unifiedModelSelection';
import { resolveNewMakerDraftRightSidebar } from './newMakerDraftRightSidebar';
import { resolveNewMakerDraftEffort, savedDraftModelIssue } from './newMakerDraftModelPrefs';
import { loadSshSessionModelSelection, SshModelSelectionError } from './sshSessionModelSelection';
import { useSshCodexProviders } from '@/hooks/useSshCodexProviders';
import { mergeSshCodexCatalog, type SshCodexCatalog } from '@/lib/sshCodexCatalog';
import { useSshCodexDraftSelection } from './useSshCodexDraftSelection';
import { closeAllTabs as closeRightSidebarTabs } from '@/features/right-sidebar/store';
import { revealOrcaWorkersTab } from '@/features/right-sidebar/plugins/orca-workers/actions';
import { normalizeProjectKey } from './lib/projectGrouping';
import { requestSidebarProjectRestore } from './lib/sidebarProjectRestore';

const log = createLogger('NewMakerDraftRoute');
const IS_MAC_PLATFORM = typeof window !== 'undefined' && window.electronAPI?.platform === 'darwin';
const NO_PLUGIN_ENGINES: readonly PluginEngineChoice[] = Object.freeze([]);
const NO_PROVIDERS: ProviderView[] = [];

interface DraftWorktreeBranchTarget {
  /** null = 当前电脑；string = device-link 被控工作端。 */
  deviceId: string | null;
  baseRepo: string | null;
}

interface DraftWorktreeBranchSync {
  deviceId: string | null;
  baseRepo: string;
  /** 工作端为该 canonical repo 维护的单调递增 revision；-1 表示 GET 未命中/不可用。 */
  revision: number;
  /** GET 未命中时是旧端兼容降级；loading 只存在于一次读取事务期间。 */
  status: 'ready' | 'unsupported' | 'loading';
  /** Present for an accepted host snapshot; used to fence render-commit races. */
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
// F-COLLAB (2026-05): 老的 vendor='orca' 入口已退役,OrcaHeaderStrip 组件随之
// 删除(它是给 isOrca 分支的 ChatInput.topSlot 用的)。Lead/Worker 协作组合现在
// 由 ChatInput「+」菜单里的协同模式项控制,Lead 是当前 vendor 本身,
// Worker 通过完整配置弹窗选择 cc / codex / pi。

function makeDraftSessionId(): string {
  return crypto.randomUUID();
}

function stripLocalMentionChips(node: JSONContent | null, deviceChanged = false): JSONContent | null {
  if (!node) return null;
  if (node.type === 'mentionChip') {
    const kind = (node.attrs as { kind?: string } | undefined)?.kind;
    if (kind === 'file' || kind === 'dir' || kind === 'agent' || (deviceChanged && kind === 'bot')) return null;
  }
  if (!node.content) return node;
  const filtered = node.content
    .map((child) => stripLocalMentionChips(child, deviceChanged))
    .filter((c): c is JSONContent => c !== null);
  return { ...node, content: filtered };
}

/**
 * 草稿态(还没建会话)使用的 composerDraftStore 键。让 ChatInput 的
 * 文本和 useAttachments 的附件都能在"切走再切回"时存活。
 */
/** export 给外部入口(如 skillhub「学习此技能」)预填 New Maker 草稿用。
 *  常量本体在 newMakerDraftKeys.ts(web-browser 插件也要引用,抽出避免模块环),
 *  这里 re-export 保持既有 import 路径不变。 */
export { NEW_MAKER_DRAFT_KEY };

/** 草稿命名空间图片缓存 URL 前缀(浏览器页面评论截图等草稿期缓存落这里)。 */
const DRAFT_IMAGE_URL_PREFIX = `xdt-image://${NEW_MAKER_DRAFT_KEY}/`;
const DRAFT_INPUT_WIDTH_BREAKPOINTS = [560, 600, 700] as const;

/**
 * 「创建即发送」路径的乐观标题 —— 让侧边栏 / 会话头 / tab 从第一帧就显示用户刚写下的
 * 那句话,而不是先亮一下建会话时的默认占位。
 *
 * 背景:权威标题在发送链路的**后段**才写(createSession → navigate → SessionView
 * mount → sendMessage → `maker:auto-title` IPC → 写库 → 广播回 renderer)。这中间会话
 * 行已经出现在侧边栏上,标题却还是建会话时的默认值,用户明明已经按下回车却看着一个
 * 占位。device-link 远程路径早就为此做了即时预览
 * (`remoteProjectsStore.setPendingTitlePreview`,免得干等一次隧道往返),本机路径缺的
 * 是对称的这一半。
 *
 * 预览必须在 `createSession` **之前**登记:main 一插入就广播 `sessions:created`,
 * renderer 立刻 `forceRefreshAll`,那次重拉仍带哨兵。预览晚一步,用户就会先看到
 * 「未命名任务」。sessionsStore.prependCreated 也会叠同一层,第一帧才不会露哨兵。
 *
 * 有字用字;没字再用附件名 / 类别词。带 @mention / 编码引用时权威占位由
 * `deriveAutoTitleSeed` 另行剔除 wire token,这里算不出同一个串,仍不预览。
 */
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

/**
 * 由 draft.collab 拼出 createSession 后 enableOrca 的入参:与会话内 requestEnableCollab 同口径。
 * 有 workerConfig(用户在「开启协同」弹窗配过 role/model/…)则透传全量;否则只带 workerAgent 回退默认。
 */
function draftEnableOrcaOptions(
  collab: CollabDraft,
  providers: ProviderView[],
  providersReady: boolean,
  deferDelegateTask = false,
  /** `providers` 是哪一处的目录(Agent 所在位置)；null = 任务所在电脑。 */
  providersAgentDeviceId: string | null = null,
): Parameters<typeof window.electronAPI.maker.enableOrca>[1] {
  const cfg = collab.workerConfig;
  // Plugin engines own their catalog; built-in provider fallback would replace the selection.
  if (collab.worker === 'acp') {
    return {
      workerAgent: 'acp',
      role: cfg?.role,
      label: cfg && createWorkerLabel(cfg.role, []),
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
  // Worker 类型也是**设备作用域**的(codex review P2):在只连了 Codex 的设备 A 选了 Codex
  // Worker,切到只连 Claude 的设备 B 时,workerConfig 虽然被清了,collab.worker 仍是 codex,
  // 透传过去必撞被控端的 NO_PROVIDER_FOR_AGENT 预检,协同又静默降级成单会话。
  // 与 providerId 同一条思路:按**目标设备**的 live 目录收窄 —— 首选 agent 在那台机器上
  // 没有已连接供应商、而另一个有,就改用另一个;两个都没有则原样透传,由 main 的精确
  // preflight 报可操作错误(不在这里编一个同样跑不起来的值)。
  // 仅在目录就绪时收窄,理由同下方 providerId:未就绪的空快照会误判成"都没有"。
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
      label: createWorkerLabel(cfg.role, []),
      ...(cfg.botId ? { botId: cfg.botId } : {}),
      model: cfg.model,
      modelGroup: cfg.modelGroup,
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
  // 这次在弹窗里按某个位置(远程供应商或任务所在电脑)的目录选的 Worker：位置与手上这份目录不是同一处时，
  // 模型与来源已在选择时按那里的目录收窄过，带着位置原样提交，不拿这份目录收窄或换 agent。是同一处时
  // 照常按 live 目录收窄(发送前来源可能已断开)，并带上位置。跨重启恢复的配置不带位置
  // (见 CollabWorkerConfig.agentDeviceId)，同样走下面的收窄。
  const workerLocation = cfg.agentDeviceId !== undefined && !cfg.executionDeviceId
    ? { agentDeviceId: cfg.agentDeviceId }
    : {};
  if (!cfg.botId && !cfg.executionDeviceId && workerLocation.agentDeviceId !== undefined && workerLocation.agentDeviceId !== providersAgentDeviceId) {
    return {
      workerAgent: preferredAgent,
      role: cfg.role,
      label: createWorkerLabel(cfg.role, []),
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
  // 放到另一台电脑的 Worker：模型与来源是按那台的目录选的，不能拿本机目录收窄或换 agent。
  if (cfg.botId || cfg.executionDeviceId) {
    return {
      workerAgent: preferredAgent,
      role: cfg.role,
      label: createWorkerLabel(cfg.role, []),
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
  // 首选 agent 被目标设备目录换掉时,配置里的 model / providerId 属于旧 agent,一并丢弃 ——
  // 留着只会撞 INVALID_PARAMS。让被控端按新 agent 的默认值起 Worker。
  if (workerAgent !== preferredAgent) {
    return {
      workerAgent,
      role: cfg.role,
      label: createWorkerLabel(cfg.role, []),
      ...(cfg.botId ? { botId: cfg.botId } : {}),
      delegateTask: cfg.initialTask,
      ...(deferDelegateTask ? { deferDelegateTask: true } : {}),
      workerPermissionMode: cfg.workerPermissionMode,
      ...workerLocation,
    };
  }
  // 草稿里持久化的来源在发送时按 live 目录重新收窄(已连接 + 提供该模型 + 未被可见性
  // 隐藏,与 CreateWorkerPopover.narrowProviderSource 同规则):草稿可跨重启存活,来源
  // 可能已断开/掉模型 —— 直接透传会撞 main 的 PROVIDER_ROUTE_UNAVAILABLE 精确 preflight,
  // 让协同退化成单会话(codex review)。收窄为 undefined = 交回默认路由解析。
  // 仅在目录快照就绪时收窄:loading 中把空/滞后快照当权威会误清有效来源(静默降级,
  // 用户无感);未就绪透传原值,真失效由 main 精确 preflight 报可操作错误(codex review)。
  const providerId = (() => {
    if (!cfg.providerId) return undefined;
    if (!providersReady) return cfg.providerId;
    const provider = connectedProvidersForAgent(providers, workerAgent).find(
      (p) => p.id === cfg.providerId,
    );
    if (!provider || !providerOffersModel(provider, cfg.model, workerAgent)) return undefined;
    // 准入按「停用」轴判(model.disabled,buildRegistry 烘焙):停用的 (来源, 模型) 不能
    // 显式路由过去。「隐藏」不再收窄 —— 隐藏只是陈列过滤,记忆来源被隐藏仍然合法可用
    // (2026-07 启用/显示双轴拆分)。suspended 供应商已被 connectedProvidersForAgent 剔除。
    const catalogModel = getModel(provider, cfg.model, workerAgent);
    // 非聊天模型不该被当成持久化草稿的有效来源(issue #882 第 3 点,2026-07 review),
    // 与 CreateWorkerPopover.narrowProviderSource 同规则同理由。
    return catalogModel &&
      isModelSelectableForNewRoute(catalogModel, { userProvider: provider.source === 'user' })
      ? cfg.providerId
      : undefined;
  })();
  return {
    workerAgent,
    role: cfg.role,
    label: createWorkerLabel(cfg.role, []),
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

/**
 * 草稿态没有 sessionId,附件有两种"寄居"形态,lazy-create 出 sessionId 之后
 * 都要迁回真实会话:
 *  1. base64 fallback(useAttachments 落盘失败路径):回填到 image cache,
 *     拿回 xdt-image:// URL 替换掉 base64 字段。这样首条消息里的图片也具备
 *     右键"复制 / 打开目录"能力,且 DB 里不会留下大段 base64。
 *  2. 草稿命名空间缓存(`xdt-image://__new_maker_draft__/...`,浏览器页面
 *     评论截图走这里):复制成真实会话的一份新缓存并改写 URL —— 否则已发
 *     消息会永久指向草稿命名空间,删会话时 `removeSession(realSessionId)`
 *     清不到它们,截图在磁盘上无主累积(Codex review P2)。复制成功后
 *     best-effort 删除草稿原件(此刻旧 URL 仅剩即将被清空的草稿引用)。
 *
 * fail-soft:单张迁移失败保留原字段,不阻塞发送(base64 保持原样;草稿
 * 命名空间 URL 保持可显示,仅回到修复前的残留行为)。
 */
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
    // 草稿原件清理是收尾优化,失败无害(下次同名草稿覆盖或人工清理)。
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

/**
 * 发送 / 建目标成功后调用:把草稿 store 的工作区选择复位到默认(对话态、无额外目录)。
 * 具体清哪些字段、为什么只需两个,见 state/newMakerDraft 的 resetDraftWorkspaceTargets ——
 * 该语义已提到 store 侧共享,其它「另起一段干净对话」的入口也走同一个函数。
 */
function resetDraftWorkspaceAfterSend(): void {
  resetDraftWorkspaceTargets({ explicitNoProject: false });
}

/**
 * 「这份草稿要跑在哪」的目标描述 —— 见组件内 applyDraftTarget。
 *
 * 刻意把 deviceId 与 workingDir 放在一起要求调用方**同时**给出:草稿的运行目标本来就是这个二元组,
 * 而所有需要连带更新的状态(mention chip、路径型附件、能力/供应商快照、远程运行配置、worktree
 * 三态、extraDirs)都能从「这个二元组的哪一半变了」推导出来。分开传就又回到了「某条路径记得改
 * 设备、忘了清项目」那类缺陷。
 */
interface DraftTargetRequest {
  /** 目标设备;null = 本机。 */
  deviceId: string | null;
  deviceName: string | null;
  /** 目标工作区;null = 该设备上的「对话」(不绑项目)。 */
  workingDir: string | null;
  remoteHostId?: string | null;
  /** Only explicit dialogue selections suppress the saved default for this draft. */
  explicitNoProject?: boolean;
  /**
   * 已经 inline 拉到的被控端快照。只有「添加远程项目」那条路径有 —— 它为了验证设备可达,本来就
   * 直接 invoke 过 capabilities / providers / defaults,于是能立刻 seed,不必等 effect 再跑一轮隧道往返。
   * 不给就把远程运行配置打回未加载,交给 seed effect 自己拉。
   */
  remoteSnapshot?: {
    capabilities: AgentCapabilities;
    defaults: RemoteDraftDefaults | null;
    /** The target device's provider catalog, fetched alongside capabilities. */
    providers: ProviderView[];
  };
}

export function NewMakerDraftRoute() {
  const { state } = useLocation();
  const id = state?.remoteCreationRecoveryId;
  const key = typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id)
    ? `remote-create-draft-${id}` : NEW_MAKER_DRAFT_KEY;
  return <NewMakerDraftForm key={key} composerKey={key} />;
}

function NewMakerDraftForm({ composerKey: NEW_MAKER_DRAFT_KEY }: { composerKey: string }) {
  const { t, i18n } = useTranslation();
  const { dataOwnerId, dataOwnerGeneration } = useAuth();
  const savedDraft = useNewMakerDraft();
  const [alternateModel, setAlternateModel, forgetRemoteAlternateDraftModel, attachAlternateModelGroup] = useAlternateDraftModel(
    NEW_MAKER_DRAFT_KEY, dataOwnerGeneration, !savedDraft.deviceLinkDeviceId && !savedDraft.remoteHostId,
  );
  const localAlternate = alternateModel?.ownerGeneration === dataOwnerGeneration &&
    !savedDraft.deviceLinkDeviceId && !savedDraft.remoteHostId && !savedDraft.agentDeviceId
    ? alternateModel : null;
  const currentLocalWorkdirKey =
    !savedDraft.deviceLinkDeviceId &&
    !savedDraft.remoteHostId &&
    !savedDraft.agentDeviceId &&
    savedDraft.workingDir != null
      ? normalizeWorkdirMemoryKey(savedDraft.workingDir)
      : null;
  const [restoredWorkdirModel, setRestoredWorkdirModelState] = useState<RestoredWorkdirDraftState | null>(
    () => getRestoredWorkdirDraftState(dataOwnerGeneration, currentLocalWorkdirKey),
  );
  const setRestoredWorkdirModel = useCallback((next: RestoredWorkdirDraftState | null) => {
    setRestoredWorkdirDraftState(next);
    setRestoredWorkdirModelState(next);
  }, []);
  const activeRestoredWorkdir =
    !localAlternate &&
    restoredWorkdirModel &&
    restoredWorkdirModel.ownerGeneration === dataOwnerGeneration &&
    currentLocalWorkdirKey != null &&
    restoredWorkdirModel.workdirKey === currentLocalWorkdirKey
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
  }, [location.key]);
  const navigate = useNavigate();
  const dialogueTargetRequest = useMemo(
    () => readNewMakerDialogueTargetRequest(location.state),
    [location.state],
  );
  const folderPickerRequest = useMemo(
    () => readNewMakerFolderPickerRequest(location.state),
    [location.state],
  );
  const handledDialogueTargetRequestRef = useRef<string | null>(null);
  const handledGenericDefaultLocationRef = useRef<string | null>(null);
  const modePickerSelectionSeqRef = useRef(0);
  const handledFolderPickerRequestRef = useRef<string | null>(null);
  // Writable picker evidence is Main-owned and bound to the actual local task id.
  // Reserve that id for the lifetime of this draft instead of generating it after selection.
  // 已有未发送任务(用户离开新建页又回来)时沿用它的 id,回来继续输入接着用同一条任务。
  const localDraftSessionIdRef = useRef(provisionalDraftTaskIdForCurrentOwner() ?? makeDraftSessionId());
  // 与进行中的任务共用聊天布局偏好和中心轴。
  // minWidth=640:小屏兜一个体面下限(与对话页对称);窄于下限时 hook 自动回落成
  // "填满容器",不溢出。
  const { containerRef, inputWidth, inputWidthBand } = useProportionalWidth(STANDARD_CHAT_MESSAGE_WIDTH, {
    minWidth: 640,
    responsiveBreakpoints: DRAFT_INPUT_WIDTH_BREAKPOINTS,
  });
  // The available rail can shrink when either sidebar opens while the
  // viewport itself remains wide. Keep the draft layout responsive to that
  // actual content width rather than relying on viewport breakpoints.
  const isDraftNarrow = inputWidthBand === 0;
  // Keep the full vendor switcher while the composer still has room for it.
  // Icon-only mode is reserved for the tighter toolbar state, not merely a
  // moderately narrow content rail (for example, when attachments are present).
  const isDraftToolbarNarrow = inputWidthBand <= 1;
  const { createSession: createSessionRow, hasSessions: hasLocalTasks, isLoading: localSessionsLoading, error: localSessionsError } = useCCSessionsSummary();
  const createSessionErrorRef = useRef<unknown>(null);
  const createSessionErrorHandledRef = useRef(false);
  const directoryRecoveryRef = useRef<DraftDirectoryRecovery | null>(null);
  const directoryRecoveryContextRef = useRef<DraftDirectoryRecoveryContext | null>(null);
  /**
   * 新建页的建任务入口：已有设置一致的未发送任务(见 provisionalDraftTask.ts)就接着用它,
   * 否则先删掉它(同一个 id 可直接再建),再按原流程新建。
   */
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
        // 旧的未发送任务删不掉：与建任务失败同样处理(提示失败、保留草稿，可再发一次)。
        log.warn('[draft send] unsent task could not be replaced', error);
        return null;
      }
    },
    [createSessionRow, dataOwnerId],
  );
  const vendorAuthGate = useVendorAuthGate();
  const refreshWorktreeForSession = useRefreshWorktreeForSession();

  /** createSession 失败 toast:远端路由错误按 code 给可操作文案,其余回退通用文案。 */
  const toastCreateSessionFailed = (err?: unknown) => {
    if (createSessionErrorHandledRef.current) return;
    const code =
      (err as { code?: string } | null | undefined)?.code ??
      (createSessionErrorRef.current as { code?: string } | null)?.code;
    const key =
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
            : // 轮 40-w4-t3 HIGH:远端 Pi 会话启动时 Cindy AI gateway endpoint
              // 未就绪 —— main 侧已映射同名 IPC code, 这里走已存在 5 语言的
              // logic.errors.remoteError.REMOTE_GATEWAY_ENDPOINT_UNAVAILABLE
              // (引导去 Settings → Model Providers), 不再显示 raw 英文。
              code === 'REMOTE_GATEWAY_ENDPOINT_UNAVAILABLE'
              ? 'logic.errors.remoteError.REMOTE_GATEWAY_ENDPOINT_UNAVAILABLE'
              : // 轮 42 P2(codex-connector):远端 Pi + loopback-only BYOM 被 main
                // 映射成 REMOTE_LOCAL_ONLY_PROVIDER —— 这里不映射会落通用失败
                // toast, 隐藏「换网关/远端可达 BYOM」的行动指引。
                code === 'REMOTE_LOCAL_ONLY_PROVIDER'
                ? 'logic.errors.remoteError.REMOTE_LOCAL_ONLY_PROVIDER'
                : code === 'LOCAL_OLLAMA_NOT_READY'
                  ? 'logic.errors.remoteError.LOCAL_OLLAMA_NOT_READY'
                  : 'ccAgent.draft.createSessionFailed';
    toast.error(t(key));
  };

  // 「添加远程项目」入口:gate = 至少一台 ready SSH 主机 或 一台可控 device-link 设备。
  // 入口渲染在 mode pill 的 FolderPickerPopover 里(Globe 项),点开下面这个弹窗。
  const hasAnyRemoteTarget = useHasAnyRemoteTarget();
  // 设备切换器的数据源(含离线设备);空数组时 DeviceSwitcherPill 整个不渲染。
  // loaded 用来区分「还没拉到」和「拉到了确实没有」—— 见下方失效回落 effect。
  const { devices: selectableDevices, loaded: selectableDevicesLoaded } = useSelectableDevices();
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
  // 用户终裁(2026-07-17):Figma 185:2724 CREATE AGENT 没有首页用量仪表盘,
  // 新建页彻底解除挂载,不迁移、不新增入口。
  // 当前 vendor 对应的 prefs(切 vendor 后这里自动重算 → 透传到 ChatInput initial*)
  const currentPrefs = draft.lastByVendor[draft.vendor];
  /**
   * 统一模型选择器里选中的收藏锚点(规格 §1.5)。
   *
   * 它曾经是**组件态**(随路由卸载即忘),理由是「只是这次草稿选中哪一条副本,不属于要跨
   * 重启保留的偏好」。Chris 2026-08-19 实测推翻:收藏区置顶、模型行在下面,锚点一忘,面板
   * 就回落到模型行打勾并把列表滚到那一行 ——「我明明选了收藏第 3 个,打开选单,默认焦点
   * 永远在下面不在收藏」。现在按**引擎**分槽持久化到 `favoriteAnchorMemory`(renderer
   * localStorage,按 owner 分区),与草稿模型选择本身的 `lastByVendor` 同一个分槽维度:
   * 切引擎再切回来,勾的还是那一条。
   *
   * 槽里存的是**选中那一刻的快照**(uid + 当时写进草稿的 wire model id),不是只存 uid 再
   * 回头查收藏表。数据层把行合并成「归一化 id + 每引擎 wireModelId」之后,收藏条目按**归一化
   * id** 存(那是行的稳定身份),而草稿里放的是 **wire id**(那才是发得出去的那个)——直接拿
   * favorite.modelId 去比 draftInitialModel,像 `chatgpt/gpt-5.6-luna` 这类两者本就不相等的
   * 模型会**每次都判成失配**,刚点上的收藏立刻掉勾。快照比的是「草稿现在还是不是我当初写下的
   * 那一份」,两边都是 wire id,与收藏表用哪套 id 无关。
   *
   * 「vendor 也要对得上」这一维不再由快照字段承担:槽本身就按引擎分,读的永远是当前引擎那
   * 一格。改动前把 vendor 塞进快照再在失效效应里比,切走引擎会把**上一个引擎**的锚点判失效
   * 并清掉 —— 持久化之后那等于一切引擎只能记住最后一次选择。
   */
  const draftFavoriteAnchor = useDraftFavoriteAnchor(normalizeDbAgentKind(draft.vendor));
  const persistedAgentKind: 'cc' | 'codex' | 'pi' = normalizeDbAgentKind(draft.vendor);
  const authVendor: 'cc' | 'codex' | 'pi' = persistedAgentKind;
  const capabilityAgentKind = dbToMakerAgentKind(persistedAgentKind);

  // 品牌区跟随当前主题；icon / logo 的固定布局统一由 ThemeBrandLockup 负责。
  const [activeColorTheme, setActiveColorTheme] = useState<ColorTheme | null>(() =>
    themeService.getCurrentTheme(),
  );
  useEffect(() => {
    return themeService.onDidChangeTheme((theme) => {
      setActiveColorTheme(theme);
    });
  }, []);
  const [folderPickerOpen, setFolderPickerOpen] = useState(false);
  // 设备切换器(#807)。与项目 picker 互斥打开 —— 两个 popover 同时浮着会互相遮挡。
  const [devicePickerOpen, setDevicePickerOpen] = useState(false);
  // 每次打开设备切换器时取一次「本地选择记录 ∪ 远端任务活跃时间」快照,
  // 既避免关闭状态下为无关远端会话变更重渲染新建页,又避免下拉展开时列表在鼠标下抖动。
  const [deviceLastUsedAt, setDeviceLastUsedAt] = useState<Readonly<Record<string, number>>>({});
  // 整页拖入的视觉反馈(与 CCAgentSessionView 聊天区同款):enter/leave 计数
  // 配对驱动 isDragOver,亮全区虚线遮罩 + 透传 ChatInput 卡内提示文案。
  const pageDragCounterRef = useRef(0);
  const [pageDragOver, setPageDragOver] = useState(false);
  // 远程与 Goal 先建 worktree 再建任务,期间还停在新建页:记下目标分支与开始时刻,在输入框
  // 下方显示与任务页同款的创建中卡片和已等待时长(Multibox 同步克隆可达一两分钟)。
  const [wtCreatingInfo, setWtCreatingInfo] = useState<{ branch: string; startedAt: number; sessionId?: string } | null>(null);
  const wtCreatingState = useWorktreeCreation(wtCreatingInfo?.sessionId);
  const wtCreatingProgress = wtCreatingState?.status === 'creating' ? wtCreatingState.progress : undefined;
  // 远程两步创建的「正在创建 worktree」遮罩(precreateRemoteDraftWorktree 驱动)；每次创建一份。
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
  const handleWtCheckoutBranchViewChange = useCallback((view: CheckoutBranchView | null) => {
    wtCheckoutBranchViewRef.current = view;
  }, []);
  const handleWtCheckoutBusyChange = useCallback((busy: boolean) => {
    wtCheckoutBusyRef.current = busy;
    setWtCheckoutBusy(busy);
  }, []);
  // 首页「+」→「新建目标」弹窗开关 + 打开时输入框已有文字(作默认目标内容)。
  const [newGoalOpen, setNewGoalOpen] = useState(false);
  const [newGoalInitialObjective, setNewGoalInitialObjective] = useState('');
  // 「开启协同」富弹窗(CreateWorkerPopover):与会话内同一控件,收集 role/agent/model/初始任务。
  const [createWorkerOpen, setCreateWorkerOpen] = useState(false);
  const [wtEnabled, setWtEnabled] = useState(false);
  const [wtOneOff, setWtOneOff] = useState<{ sourceBranch: string } | null>(null);
  const [wtExistingWorktree, setWtExistingWorktree] = useState<SelectedExistingWorktree | null>(null);
  const [wtUseMainOnce, setWtUseMainOnce] = useState(false);
  const [wtName, setWtName] = useState('');
  const [wtSourceBranch, setWtSourceBranch] = useState('');
  const [wtDefaultSource, setWtDefaultSource] = useState<WorktreeDefaultSource | null>(null);
  const [wtBaseRepo, setWtBaseRepo] = useState<string | null>(null);
  const [wtSupportsRecoveryKeyDiscard, setWtSupportsRecoveryKeyDiscard] = useState<boolean | null>(
    null,
  );
  // 探测成功且确认目录不具备 worktree 资格(非 git / 无 git / 已在 worktree 内)= true:
  // 发送门放行普通会话(2026-08-07 裁决,勾选记忆只对合格目录生效)。null = 探测中或
  // 失败,维持 fail closed——「确认不是 git」和「探测不出来」不是一回事。
  const [wtConfirmedIneligible, setWtConfirmedIneligible] = useState<boolean | null>(null);
  // repo-scoped 分支偏好以工作端 main 为权威。target ref 在换设备 / repo 的同步动作里先行
  // 改写，挡住 React commit 前一瞬间到达的旧 GET / APPLY / push；seq 另挡异步 GET 晚到。
  const wtBranchTargetRef = useRef<DraftWorktreeBranchTarget>({
    deviceId: null,
    baseRepo: null,
  });
  const wtBranchReadSeqRef = useRef(0);
  const wtBranchSyncRef = useRef<DraftWorktreeBranchSync | null>(null);
  const [wtBranchSync, setWtBranchSync] = useState<DraftWorktreeBranchSync | null>(null);
  // Host-first preference writes are transactions, not fire-and-forget UI
  // updates.  A send/goal started while one is in flight must not consume the
  // previous branch/checkbox value.  The sequence + serial promise chain also
  // makes the last branch click win when two IPC calls resolve out of order.
  const wtBranchWriteSeqRef = useRef(0);
  const wtBranchWriteChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const wtBranchPreferenceSavingRef = useRef(false);
  const [wtBranchPreferenceSaving, setWtBranchPreferenceSaving] = useState(false);
  const wtBranchCommittedValueRef = useRef<string | null>(null);
  // Unlike React state, this ref only advances from a layout effect, so it
  // represents a value that has reached wtRef in a committed render. A newer
  // host push may render before the matching APPLY settles; the write fence can
  // then be released immediately instead of waiting for a render that will not
  // happen again.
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
  // A timed-out/disconnected APPLY can no longer be called "saving", but its
  // authority is still unknown. Keep create fail-closed while leaving the
  // checkbox itself enabled so the user can explicitly retry either value.
  const wtPreferenceAuthorityUnknownRef = useRef(false);
  const wtPreferenceTransactionRef = useRef<{
    seq: number;
    deviceId: string;
    enabled: boolean;
    status: 'writing' | 'reconciling-success' | 'reconciling-unknown' | 'committed';
  } | null>(null);
  // F-COLLAB: 协同模式状态(enabled + worker 类型)直接读自 draft store,
  // 和 workingDir 走同一份 localStorage,重启 / 切走再回都能恢复。
  // 协同与项目/对话形态正交:两种草稿都向 ChatInput 提供入口;项目读项目级策略,
  // 对话只读用户级/全局级策略。发送成功后 resetDraftWorkspaceTargets 显式消费本次选择。
  const collab = draft.collab;
  // ChatInput 现在要求显式拥有 attachmentState。这条 transient 路由没有
  // sessionId(还没建会话),sessionId 仍传 undefined(图片本地缓存走 base64
  // fallback——草稿态没真实会话目录可写),但 draftKey 用 NEW_MAKER_DRAFT_KEY
  // 让附件能在"切走再切回"时存活。
  const attachmentState = useAttachments(undefined, NEW_MAKER_DRAFT_KEY);
  /**
   * 剥掉项目相对的 @file / @dir / @agent chip；换设备时另剥只在原电脑可解析的伙伴引用。
   *
   * 关键事实(Codex review 第 29 轮给出的新证据):ChatInput 把这些 chip 的 `path` 存成**项目相对**
   * 路径(`attrs.path = item.relPath`,源码注释原文「for files/dirs we stash the relative path
   * as-is」;agent chip 是 `.claude/agents/<name>.md`,同样相对)。于是解析基准是 **workingDir**,
   * 而不是文件系统 —— 同一台机器上从项目 X 换到项目 Y,`@src/foo.ts` 会解析到 Y 里的同名文件。
   * 这比换设备更隐蔽:`src/index.ts`、`.claude/agents/reviewer.md` 这类路径在同机两个项目间
   * **恰好都存在**的概率相当高,于是 agent 读到一个毫不相关的文件而没有任何报错。
   *
   * 我前几轮判断「同机换项目文件系统没变,剥 chip 是功能退化」—— 那个判断建立在「chip 存绝对路径」
   * 这个错误前提上。对绝对路径成立,对相对路径不成立。
   */
  const stripProjectRelativeMentions = useCallback((deviceChanged = false) => {
    const composerDraft = getComposerDraft(NEW_MAKER_DRAFT_KEY);
    if (!composerDraft?.text) return;
    saveComposerDraft(NEW_MAKER_DRAFT_KEY, {
      ...composerDraft,
      text: stripLocalMentionChips(composerDraft.text, deviceChanged),
    });
  }, []);
  const effectiveWorkingDir = draft.workingDir;
  const effectiveRemoteHostId = draft.remoteHostId;
  const isRemoteProjectDraft = effectiveWorkingDir != null && effectiveRemoteHostId != null;
  // device-link:为远程设备项目新建对话(草稿带 deviceId)。与 SSH remoteHostId 互斥。
  // 归一成 string | undefined(能力 hook / getModelById / ChatInput prop 都按此签名;
  // 下面 isDeviceLinkDraft 与 create 分支的真值收窄对 undefined 同样成立)。
  const effectiveDeviceLinkDeviceId = draft.deviceLinkDeviceId ?? undefined;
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
  /**
   * 远程控制下新建任务(建到被控电脑上)时,Agent 同样可以在第三台电脑运行(与手机新建任务、
   * 远程控制的已建任务同一套):新版按被控电脑的路由目录提供;旧版仍依赖供应商目录的
   * 「允许被远程调用」标记。共享任务访客读到的是自己账号的设备,与这台电脑无关。
   */
  const { providers: deviceLinkHostProviders } = useDeviceProviders(effectiveDeviceLinkDeviceId);
  // 新版主机的目录通道本身支持路由来源，不要求主机还配置了本地供应商。
  const controlledModelRoute = useModelRouteDevices({
    controlledDeviceId: effectiveDeviceLinkDeviceId,
    leadAgentDeviceId: draft.agentDeviceId,
    sshRemote: !!effectiveRemoteHostId,
  });
  // 已经选好的另一台电脑一定是在这台被控电脑确认支持时选的(换被控电脑 store 即清空):被控电脑的
  // 目录暂时读不到(首次加载 / 重连)时继续生效,不让草稿在两份目录之间来回重种。
  const deviceLinkRemoteAgentSupported =
    !!effectiveDeviceLinkDeviceId &&
    !isSharedTaskPeer(effectiveDeviceLinkDeviceId) &&
    (controlledModelRoute.catalogHostDeviceId != null ||
      controlledComputerSupportsRemoteAgent(deviceLinkHostProviders) ||
      (draft.agentDeviceId != null && deviceLinkHostProviders.length === 0));
  /**
   * 「Agent 在另一台电脑运行」:任务、项目文件与命令留在任务所在电脑(本机,或上面那种被控电脑),
   * Agent 用那台的登录、供应商与网络。SSH 任务不成立(store 已保证)。
   */
  const effectiveAgentDeviceId =
    !effectiveRemoteHostId && (!effectiveDeviceLinkDeviceId || deviceLinkRemoteAgentSupported)
      ? (draft.agentDeviceId ?? undefined)
      : undefined;
  const isAgentDeviceDraft = effectiveAgentDeviceId != null;
  /**
   * 远程 Agent 的可选落点:在线的同账号电脑,在模型选择器左侧栏里按供应商列出(选中那里的
   * 模型 = Agent 在那台运行)。只有已允许远程调用的供应商会投影出来;没有可用供应商的
   * 设备不会占模型列表的位置。当前落点即使掉线也保留,让用户看得到、换得回来。
   */
  // 供应商分享：别人分享给我的供应商(`share:<id>`)同样是落点，只并进模型选择器，不进设备切换器。
  const {
    devices: providerShareDevices,
    pluginEngineDevices: sharedPluginEngineDevices = [],
    nameFor: providerShareDeviceName,
    isReceived: isReceivedProviderShare,
  } =
    useProviderShareAgentDevices([effectiveAgentDeviceId], effectiveDeviceLinkDeviceId);
  const remoteAgentDevices = useMemo(() => {
    if (effectiveDeviceLinkDeviceId) {
      if (deviceLinkRemoteAgentSupported && controlledModelRoute.catalogHostDeviceId) return controlledModelRoute.devices;
      // 建到被控电脑的任务:候选去掉被控电脑本身，分享需在两端名单中可用。
      // 被控电脑不支持时不传,模型面板维持只列被控电脑的目录。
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
  // 模型组选到另一台电脑或分享来的来源时，任务里那行说明写的位置名(与模型选择器远程那几行同名)。
  const modelGroupLocationName = useMemo(
    () => modelGroupLocationNameFrom([...selectableDevices, ...providerShareDevices]),
    [selectableDevices, providerShareDevices],
  );
  /**
   * 模型目录所在的电脑:Agent 在另一台电脑运行时是那台(模型、Agent 登录与可用引擎都以运行
   * Agent 的电脑为准);否则任务建到远程设备时是那台。本机任务为 undefined。
   */
  const catalogDeviceId = modelCatalogKey(
    effectiveAgentDeviceId ?? effectiveDeviceLinkDeviceId, controlledModelRoute.catalogHostDeviceId,
  );
  /** 草稿的模型选择以 catalogDeviceId 那台的目录为准(dlSel),不读写本机草稿记忆。 */
  const usesDeviceCatalog = catalogDeviceId != null;
  // 入口门控:只在 runtime 已注册的 agent 上开放创建入口(Pi 二进制缺失时 buildPiAgent 返回
  // null,agent map 无 pi,但模型目录仍投影 Pi → 需按 maker:list-available-agents 过滤,
  // 否则一路创建到 requireAgent 的 not-registered 报错,codex review P2)。远程草稿以被控端
  // 的注册结果为准(hook 传 deviceId 走隧道)。未加载完成时不隐藏任何入口(fail-open)。
  const { availableVendors, loaded: availableAgentsLoaded, loading: availableAgentsLoading } = useAvailableAgents(
    catalogDeviceId,
  );
  const hiddenSwitcherVendors = useMemo<MakerVendor[]>(() => {
    if (!availableAgentsLoaded) return [];
    return (['cc', 'codex', 'pi'] as const).filter((vendor) => !availableVendors.has(vendor));
  }, [availableAgentsLoaded, availableVendors]);
  /**
   * 「这份草稿要建到对端设备上」—— 只看 deviceId,**不再要求 workingDir**(#807)。
   *
   * 改前是 `workingDir != null && deviceId != null`,于是「在对端设备上开个不绑项目的对话」
   * 永远判不成 device-link 草稿,必然掉到本机分支创建;更糟的是下面的能力 / provider 只看
   * effectiveDeviceLinkDeviceId(不看本旗标),所以那种状态下**模型列表来自对端、会话却建在本机**。
   * 现在三处口径统一到同一个字段:选了设备就整套走对端(能力、provider、创建),
   * 有没有项目只决定 workspaceKind 是 'project' 还是 'dialogue'。
   */
  const isDeviceLinkDraft = effectiveDeviceLinkDeviceId != null;
  const localProjectWorkingDir =
    !isDeviceLinkDraft && !effectiveRemoteHostId && effectiveWorkingDir
      ? effectiveWorkingDir
      : null;
  const dirPickBeforeSignatureRef = useRef<string | null>(null);
  const pendingWorkdirRestoreRef = useRef<{
    workdirKey: string;
    ownerGeneration: DataOwnerGeneration;
    choice: WorkdirModelChoice;
  } | null>(null);
  const [pendingWorkdirModelRestore, setPendingWorkdirModelRestore] = useState(false);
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
      if (!localProjectWorkingDir) return;
      setWorkdirModelChoice(localProjectWorkingDir, choice, { ownerId: dataOwnerId });
    },
    [clearPendingLocalWorkdirModelRestore, localProjectWorkingDir, dataOwnerId],
  );
  // 插件模型只在本机新任务提供；远程设备 / SSH / 另一台电脑跑 Agent / 协同模式不提供(模型目录
  // 不在本机)。记住的模型后来被插件撤下或插件不可用时，按没选处理，用底下的普通模型。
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
  // 插件引擎(docs/plans/acp-plugin-bridge.md)：
  //   · 本机新任务(`pluginEnginesAllowed`)：列出本机引擎，以及本机已装对应插件时其他电脑开放的远程引擎；
  //   · 被控电脑新任务(`controlledPluginEnginesAllowed`)：任务在被控电脑运行，列出被控电脑自己的插件引擎
  //     (与手机端远程建任务同一套 `maker:list-plugin-engines` / `maker:create-session` 通道；选择只留内存，
  //     不写本机 newMakerDraft)，以及被控电脑名单里同账号其他电脑与它收到的插件供应商分享开放的引擎
  //     (经被控电脑代读，与内置模型同一套名单，provider-sharing.md §5.1)。SSH、协同与共享任务访客不提供。
  const pluginEnginesAllowed = !isDeviceLinkDraft && !effectiveRemoteHostId;
  const controlledPluginEnginesAllowed =
    isDeviceLinkDraft && !isSharedTaskPeer(effectiveDeviceLinkDeviceId) && !effectiveRemoteHostId;
  const pluginEngineList = usePluginEngines(pluginEnginesAllowed);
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
  } | null>(null);
  const remoteDraftPermissionForDevice =
    isDeviceLinkDraft && effectiveDeviceLinkDeviceId && remoteDraftPermission?.deviceId === effectiveDeviceLinkDeviceId
      ? remoteDraftPermission.permissionMode
      : null;
  const remoteDraftPermissionRef = useRef<PermissionMode | null>(null);
  const dlPluginEngine =
    controlledPluginEnginesAllowed &&
    effectiveDeviceLinkDeviceId &&
    remoteDraftPluginEngine?.deviceId === effectiveDeviceLinkDeviceId
      ? remoteDraftPluginEngine.selection
      : null;
  const rememberedPluginEngineDeviceId = pluginEnginesAllowed ? draft.pluginEngine?.deviceId : undefined;
  // 同账号其他电脑与收到的插件引擎分享无需本机预装插件即可列出：打开模型选择器时按需读取。
  // 设备列表随在线状态刷新会换新数组：按「哪几台、叫什么」取一个键，内容没变就沿用同一份，
  // 不让模型选择器跟着每次在线状态刷新重算。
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
          // 本机也收到的分享按本机的叫法；只在被控电脑加载的分享用被控电脑给的名字。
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
  // 记住的是另一台电脑上的引擎：进入草稿时先读取那台电脑的列表。
  // 只在记住的那台变了、或它进出设备列表时读，不随在线状态刷新反复读。
  const rememberedPluginEngineDeviceListed = !!rememberedPluginEngineDeviceId
    && pluginEngineDeviceIds.includes(rememberedPluginEngineDeviceId);
  useEffect(() => {
    if (rememberedPluginEngineDeviceListed) readDevicePluginEngines(rememberedPluginEngineDeviceId);
  }, [rememberedPluginEngineDeviceListed, rememberedPluginEngineDeviceId, readDevicePluginEngines]);
  // 被控电脑草稿已选另一来源的引擎(例如失败后回到编辑)：先经被控电脑读那份列表，选择才能生效。
  const dlPluginEngineCatalogueKey = dlPluginEngine?.deviceId
    ? pluginEngineDevices.find((device) => device.deviceId === dlPluginEngine.deviceId)?.catalogueKey
    : undefined;
  useEffect(() => {
    if (dlPluginEngineCatalogueKey) readDevicePluginEngines(dlPluginEngineCatalogueKey);
  }, [dlPluginEngineCatalogueKey, readDevicePluginEngines]);
  // 打开模型选择器：本机草稿请本机插件重报模型并各读一次其他电脑列表；被控电脑草稿请被控电脑重报模型，
  // 并经被控电脑各读一次它名单里其他来源的列表。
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
  const activePluginEngine = useMemo(() => {
    if (controlledPluginEnginesAllowed) {
      return resolveActivePluginEngine(pluginEngineChoices, dlPluginEngine, remoteDraftPermissionForDevice);
    }
    if (pluginEnginesAllowed) {
      return resolveActivePluginEngine(pluginEngineChoices, draft.pluginEngine, draftPermissionPreference);
    }
    return null;
  }, [
    controlledPluginEnginesAllowed,
    pluginEnginesAllowed,
    pluginEngineChoices,
    dlPluginEngine,
    remoteDraftPermissionForDevice,
    draft.pluginEngine,
    draftPermissionPreference,
  ]);
  const pluginEnginesProps = useMemo(
    () => {
      if (!(
        (pluginEnginesAllowed && (pluginEngineList.length || pluginEngineDevices.length)) ||
        controlledPluginEnginesAllowed
      )) {
        return undefined;
      }
      const selectPluginEngine = (selection: PluginEngineSelection) => {
        if (controlledPluginEnginesAllowed && effectiveDeviceLinkDeviceId) {
          const currentDraft = rebaseDraftFromStorage();
          if (currentDraft.agentDeviceId) {
            setDlSel(null);
            dlSeedKeyRef.current = null;
            dlSeedCapabilitiesRef.current = null;
            dlExplicitChoiceRef.current = false;
            // 远控插件选择只保存在按设备区分的 remoteDraftPluginEngine / remoteDraftModelGroup，
            // 不污染本机持久草稿的 modelGroup 与 sourcePinned；
            // 远控期间的钉选态由 !!dlPluginEngine 与 dlModelGroup 实时推导。
            patchDraft({ agentDeviceId: null, agentDeviceName: null });
          }
          dlRuntimeTouchedRef.current = true;
          setRemoteDraftModelGroup({ deviceId: effectiveDeviceLinkDeviceId, selection: null, manual: true });
          const carriedEffort = selection.effort ?? dlPluginEngine?.effort;
          setRemoteDraftPluginEngine((prev) => {
            const previous = prev?.deviceId === effectiveDeviceLinkDeviceId ? prev.selection : null;
            const effort = selection.effort ?? previous?.effort;
            const carriedPermission = remoteDraftPermissionForDevice ?? remoteDraftPermissionRef.current ?? previous?.permissionMode;
            return {
              deviceId: effectiveDeviceLinkDeviceId,
              manual: true,
              selection: {
                providerId: selection.providerId,
                // 被控电脑名单里的另一台电脑或分享：Agent 在那里运行，任务仍建在被控电脑。
                ...(selection.deviceId ? { deviceId: selection.deviceId } : {}),
                modelId: selection.modelId,
                ...(isPluginEnginePermissionModeId(carriedPermission) ? { permissionMode: carriedPermission } : {}),
                ...(effort ? { effort } : {}),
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
                ...(carriedEffort ? { effort: carriedEffort } : {}),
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
          // 草稿的「Agent 在另一台电脑」只描述内置模型的目录选择：选中插件引擎就与模型面板里「回到本机」
          // 同一套清理，丢掉那台电脑的目录选择。引擎自己在哪台电脑由 pluginEngine.deviceId 记着。
          setDlSel(null);
          dlSeedKeyRef.current = null;
          dlSeedCapabilitiesRef.current = null;
          dlRuntimeTouchedRef.current = false;
          dlExplicitChoiceRef.current = false;
        }
        const previous = currentDraft.pluginEngine;
        const effort = selection.effort ?? previous?.effort;
        const carriedPermission = getDraftPermissionPreference(currentDraft);
        // 手动在具体插件引擎那一格选模型 = 取消模型组并记下「只用这一家」，避免发送时被隐式拉回合并路由
        // (选的是合并后的插件引擎路由行时，面板随后经 modelGroupsProps.onAttach 补记路由并清掉 sourcePinned)。
        patchDraft({
          pluginEngine: {
            providerId: selection.providerId,
            ...(selection.deviceId ? { deviceId: selection.deviceId } : {}),
            modelId: selection.modelId,
            ...(isPluginEnginePermissionModeId(carriedPermission) ? { permissionMode: carriedPermission } : {}),
            ...(effort ? { effort } : {}),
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
              ...(effort ? { effort } : {}),
            },
          });
        } else {
          clearPendingLocalWorkdirModelRestore();
        }
      };
      // 仅调整当前插件引擎模型的推理强度(如收起态胶囊右侧快捷按钮)：保留既有 modelGroup 与 sourcePinned，
      // 避免把已选的合并插件引擎路由误清并钉死在代表成员上；若调的是其他引擎/模型行则按正常选择处理。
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
          dlRuntimeTouchedRef.current = true;
          const carriedEffort = selection.effort ?? dlPluginEngine?.effort;
          setRemoteDraftPluginEngine((prev) => {
            if (!prev?.selection || prev.deviceId !== effectiveDeviceLinkDeviceId) return prev;
            const effort = selection.effort ?? prev.selection.effort;
            return {
              deviceId: effectiveDeviceLinkDeviceId,
              manual: true,
              selection: {
                ...prev.selection,
                ...(effort ? { effort } : {}),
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
                ...(carriedEffort ? { effort: carriedEffort } : {}),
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
          const effort = selection.effort ?? restoredEngine.effort;
          const nextEngine: PluginEngineSelection = {
            ...restoredEngine,
            ...(effort ? { effort } : {}),
          };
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
                  ...(effort ? { effort } : {}),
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
                  ...(effort ? { effort } : {}),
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
        const effort = selection.effort ?? effectiveEngine.effort;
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
                    ...(effort ? { effort } : {}),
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
              ...(effort ? { effort } : {}),
            },
          });
        } else {
          clearPendingLocalWorkdirModelRestore();
        }
        return true;
      };
      return {
        engines: pluginEngineChoices,
        active: activePluginEngine
          ? {
              providerId: activePluginEngine.engine.providerId,
              ...(activePluginEngine.engine.deviceId ? { deviceId: activePluginEngine.engine.deviceId } : {}),
              modelId: activePluginEngine.modelId,
              ...(activePluginEngine.effort ? { effort: activePluginEngine.effort } : {}),
            }
          : null,
        readCatalogue: readPluginEngineCatalogues,
        // 换引擎或换模型都沿用新建任务统一的权限选择（跨内置 Harness 与插件引擎共享），
        // 以及上一次为插件引擎选过的思考深度；新引擎不支持该权限档时由 resolveActivePluginEngine 安全回落。
        onSelect: selectPluginEngine,
        onSelectEffort: selectPluginEngineEffort,
      };
    },
    [
      pluginEnginesAllowed,
      controlledPluginEnginesAllowed,
      effectiveDeviceLinkDeviceId,
      pluginEngineList,
      pluginEngineDevices,
      pluginEngineChoices,
      activePluginEngine,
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
  // 模型组：本机与 SSH 草稿列本机的模式；远程控制另一台电脑时列那台的模式，由那台按自己的规则选(model-groups.md §6.3)，
  // 那台是旧版本时不列。草稿此刻选着在另一台电脑运行的模型也照样提供：路线自己决定这次在哪台运行(model-groups.md §3.1)。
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
  // 本机非 SSH 草稿：「其他电脑」那几段各列那台电脑自己的模式(在线的、自己账号的电脑；分享来的不列)。
  // 草稿记住的那台即使此刻离线也读一次，选着它时按钮仍写得出名字。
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
  // 草稿记住了另一台电脑的模式：进来只按记住的那台单次读取，免得选择器未打开就激活所有在线设备的后台推送补读。
  useEffect(() => {
    if (rememberedModelGroupDeviceId && hasRememberedModelGroupDevice) {
      readDeviceModelGroupsOnce(rememberedModelGroupDeviceId);
    }
  }, [rememberedModelGroupDeviceId, hasRememberedModelGroupDevice, readDeviceModelGroupsOnce]);
  const modelGroupDevices = useMemo(
    () => modelGroupDeviceIds.flatMap((deviceId) => {
      const routes = userDefinedModelGroupRoutes(devicesModelGroups.get(deviceId)?.config);
      return routes.length > 0
        ? [{ deviceId, name: deviceDisplayName(deviceId, undefined, selectableDevices), config: { routes } }]
        : [];
    }),
    [modelGroupDeviceIds, devicesModelGroups, selectableDevices],
  );
  // 非 SSH 草稿、没在用插件模型时，供应商路由成员的模型一律经路由开任务(本机与被控端一致)。
  // 用户或工具固定到某一家时(isDraftSourcePinned)不算：那是「只用这一家」。远程/ACP 固定标记各自独立，回到本机恢复本机原标记。
  const activeDraftModelGroupSelection = isDeviceLinkDraft ? dlModelGroup : draft.modelGroup;
  const sourcePinnedForRouting = dlPluginEngine ? !activeDraftModelGroupSelection : isDraftSourcePinned(draft);
  const sourceRoutesImplicit = modelGroupsAllowed && !effectiveRemoteHostId && !activePluginModel
    && !sourcePinnedForRouting;
  // 远端/被控端记住的插件引擎目录未就绪或离线时，与发送层一致地不启用合并路由，也不退回休眠内置模型的隐式路由。
  const unresolvedDraftPluginEngine =
    !activePluginEngine && !!(dlPluginEngine || (rememberedPluginEngineDeviceId && draft.pluginEngine));
  const activeModelGroup = useMemo(() => {
    const selection = activeDraftModelGroupSelection;
    if (!modelGroupsAllowed || activePluginModel || !selection) return null;
    if (unresolvedDraftPluginEngine) return null;
    // 草稿选中插件引擎时，与 resolveDraftPluginSourceRoute 同口径：仅在未锁单成员时保留归属该引擎与模型的合并路由(acp 候选)，
    // 防止休眠内置模型或跨窗口残留的 modelGroup 污染展示、快捷调档与发送。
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
      // 远程控制草稿只认被控那台的模式，不带位置；本机草稿里那台还没答复时先保留，发送时由那台决定。
      if (isDeviceLinkDraft) return null;
      const snapshot = devicesModelGroups.get(selection.deviceId);
      if (!snapshot || snapshot.unsupported) return null;
      return !snapshot.config || findModelGroupRoute(snapshot.config, selection) ? selection : null;
    }
    const route = findModelGroupRoute(modelGroupsConfig, selection);
    if (!route) return null;
    return selection;
  }, [modelGroupsAllowed, activePluginModel, unresolvedDraftPluginEngine, activePluginEngine, sourceRoutesImplicit, modelGroupsConfig, activeDraftModelGroupSelection, isDeviceLinkDraft, devicesModelGroups]);
  /** 组里没有能用的模型时，说明里写用户原来选的那个模型的显示名。 */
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

  /**
   * 权威 snapshot 的统一落点。GET、APPLY response、本地 push、远端 push 全走这一道：
   * 设备/repo 必须仍是当前 target；同 target 只接受不小于已接收 host revision 的值。
   * APPLY response 与它的 push echo revision 相等是合法的幂等重复。
   */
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

  /** GET 返回 null / 明确的旧工作端不支持 channel 时才允许兼容降级。 */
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
  // 本机供应商连接引导只适用于在本机执行的草稿。
  const providerOnboarding = useProviderOnboarding({
    remote: isDeviceLinkDraft || isAgentDeviceDraft || !!effectiveRemoteHostId,
  });
  const showProviderOnboardingCard = providerOnboarding.visible;
  const effectiveExtraDirs = draft.extraDirs;
  const effectiveWritableDirs = draft.writableDirs;
  const effectiveCollab = collab;
  // 协同入口判定与会话视图共用同一个 helper(issue #1170:两处各写一份判据,于是同一个
  // device-link 项目在草稿里没入口、进会话页又有)。草稿的 workspaceKind 显式按
  // "有没有选项目目录" 给出 —— 与它提交给 createSession 的值同源,不让 helper 反推。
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
    // dialogue 没有用户项目,SSH 远端 draft 的 workingDir 又是远端主机路径;两者都跳过
    // 本机项目级查询,但用户级/全局级 collab 开关仍生效。
    skipQuery: collabEntry.skipProjectQuery,
    // device-link draft:项目级开关的真相在被控端, 隧道过去查(控制端本机查那条远端
    // 路径只会读到自己的用户级开关, 可能与被控端 main 的授权相反)。
    deviceId: collabEntry.policyDeviceId ?? null,
  });
  const projectPickerOptions = useProjectPickerOptions();
  /**
   * 项目 picker 的数据源随**当前设备**切换(#807 方案 B):本机 → 本机最近项目;
   * 对端 → 经隧道拉那台设备的 recent_workdirs。两者不并列显示,列表长度因此恒定。
   */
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
    getProjectPickerDisplayName(
      effectiveWorkingDir,
      activeProjectOptions,
      effectiveDeviceLinkDeviceId,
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

  // 跨 Agent 工作区迁移弹窗：detect → ask → run → 等关闭 → 才创建会话
  const crossAgentDialog = useCrossAgentMigrationDialog();

  // device-link:在远程设备上新建会话时,能力 / 模型必须来自该被控端(草稿带 deviceLinkDeviceId);
  // 本地草稿 effectiveDeviceLinkDeviceId 为 undefined → 走本地能力(行为不变)。
  const {
    capabilities,
    loading: capabilitiesLoading,
    error: capabilitiesError,
  } = useAgentCapabilities(capabilityAgentKind, catalogDeviceId);
  // device-link「以被控端为准」:远程草稿用被控端经隧道带来的 providers(per-provider,含 fast 能力);
  // 本地草稿用本机 providers。fast 判定统一交给 resolveFastSupported(不在控制端另写远程逻辑)。
  const {
    providers: localProviders,
    loading: localProvidersLoading,
    loadFailed: localProvidersLoadFailed,
  } = useProviders();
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
    // 远程主机 / device-link 的可用 Harness 与来源属于执行端，不能拿控制端本机登录态替它选。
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
  // A remembered Cindy AI model that the catalog moved to another engine (silentSwitch) follows
  // it, including customized drafts; otherwise the saved route blocks task creation. Local only:
  // remote targets resolve engines in their own catalog.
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
  // SSH Codex 草稿:Codex 只走远端主机的原生连接,默认模型、来源与档位都按远端清单校准;
  // 本机目录里的 Codex 来源(网关等)发到远端会被 main 拒绝(LAZY_CREATE_FAILED)。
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
  const { selection: sshDraftSelection, patch: patchSshDraftSelection } = useSshCodexDraftSelection(
    sshDraftHostId,
    sshCodexDraft.providers,
  );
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
  /**
   * 远程 Agent 只能用运行 Agent 那台电脑开放了「允许被远程调用」的供应商(那台是最终裁决方,
   * 显式指定未开放的来源会被拒):Agent 在另一台电脑运行时,默认来源解析、提交给被控电脑的来源
   * 与协同 Worker 收窄都只看这些。其余情况就是目录本身。
   */
  const agentCatalogProviders = useMemo(
    () => (effectiveAgentDeviceId ? remoteAgentProviders(deviceProviders) : deviceProviders),
    [effectiveAgentDeviceId, deviceProviders],
  );
  /**
   * 目标目录里**可选**的型号清单:与选择器 / 主进程的新路由准入同口径。
   *
   * `chatEligibleSourcesForModel` 只看「连上了 / 没停用 / runtime 可用 / 是聊天模型」,
   * 不看两件事:
   *   · 型号本身被退役(`status: 'retired'`)或要付费(`availability: 'requires_payment'`)
   *     —— 主进程的新路由准入(`model-route-guard` 里的 isModelSelectableForNewRoute)会
   *     拒掉首发,于是草稿停在一个「选择器里没有、首发必然被拒」的型号上;
   *   · 被控端自己把这个型号藏起来了(`modelVisibilityOverrides`)—— 选择器里那一行不显示,
   *     草稿却把它当成默认型号。
   *
   * 这份清单只用于**挑型号 / 来源 / 档位**;提交仍带完整目录(被控端自己再判一次)。
   * 过滤只动型号条目、不丢来源:来源本身还在目录里(只是没有可选型号),发送侧才认得出
   * 「这个来源不提供这个型号」,而不是当成「目录里查不到这个来源」而保留显式身份。
   */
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
  // 新旧用户统一使用 A。老被控端只有 capabilities、没有供应商目录时，
  // 保留兼容列表与引擎下拉；否则联合列表会为空，也无法切换引擎。
  const unifiedModelPanelEnabled = !catalogDeviceId || !deviceProvidersUnsupported;
  const unifiedModelPanelActive = unifiedModelPanelEnabled;
  const remoteModelListStatus = !usesDeviceCatalog
    ? 'idle'
    : capabilitiesError || (deviceProvidersError && !deviceProvidersUnsupported)
      ? 'error'
      : capabilitiesLoading || deviceProvidersLoading || !capabilities
        ? 'loading'
        : 'ready';

  // 草稿当前**生效来源 id**(= ModelSelector 高亮 / ChatInput effectiveSourceId 同口径):显式选中且
  // 仍可连、并提供当前模型 → 它;否则只在当前模型的可用来源中取原生默认。fast/effort 的
  // 模型级全局预设不靠它隔离,但仍用它校验来源 capability、保留旧 v2 兼容副本并路由
  // device-link 写穿。仅本地草稿用;device-link 走 dlSel 镜像、不读本机记忆
  // (下方 resolveDraftFast 只在本地分支调用)。
  /**
   * 草稿实际生效的模型 id —— 种子默认在这里被校准到「确有已连接来源」的模型。
   *
   * 必须算在 effectiveSourceId / effort / fast 之前:它们全部按这个模型推导。若只把校准
   * 结果用在 draftInitialModel 上,会拿新模型配上按旧模型算出来的 effort / fastMode,
   * 提交一份目标模型根本不支持的组合(PR #548 review)。
   *
   * 候选与 ChatInput 的 SSH 可见性同口径 —— 那里由 `!!remoteHostId` 同时驱动两道排除,
   * 少一道就会把远端根本路由不出去的模型选成默认:
   *   · 供应商级 `excludeChatBridgedCodex`:Responses→Chat 桥只挂本地 codex-proxy;
   *   · 模型级 `excludeSubscriptionDirect`:订阅直连(chatgpt/ 、xai/)的 bridge 只挂本地
   *     compat-proxy。必须逐模型判,同一供应商可能既有可路由模型又有订阅直连模型。
   * device-link 草稿以被控端镜像为准,整段不校准(被控端跑完整 app,两道排除都不适用)。
   */
  const calibrationProviders = useMemo(() => {
    const base = filterChatBridgedCodexProviders(
      draftLocalProviders,
      capabilityAgentKind,
      !!effectiveRemoteHostId,
    );
    // 逐模型过滤要落在**候选本身**，而不是只落在「挑哪个模型」那一步：来源解析
    // (effectiveSourceIdForModel) 吃的是同一份候选，若这里不剔除，被排除的条目仍会让它
    // 选中那个来源 —— 于是 providerId 落 null、main 解析到同一个被用户排除的默认来源，
    // effort / fast 也从错误的条目推导(PR #548 review)。
    // 排除口径按「停用」轴(m.disabled)+ 非 agent 分组的能力模型;「隐藏」不排除 ——
    // 隐藏只是陈列过滤,兜底路由仍可选中(2026-07 启用/显示双轴拆分,用户裁决)。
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
  /**
   * **自动**选择用的候选:再剔掉清单发现失败的供应商。
   *
   * 失败时我们刻意保留上次成功的清单(设置页也已改口径,明说那是上次获取的结果),但那份
   * 清单只适合「用户自己点进去选」,不适合当成默认值送人:unauthorized / regionBlocked 这
   * 类确定性失败下,把从没选过模型的用户自动落到这个来源,首条消息必然失败 —— 正是这套
   * 校准要消灭的状态(PR #548 review)。
   *
   * 用户显式表达过(选过模型、或存了显式来源)时不做这层剔除:他选的就该生效,而且来源解析
   * 也必须还能指到那个供应商。全部供应商都在失败态时同样退回完整候选 —— 那时没有更好的
   * 选择,给个陈旧清单也好过一个都挑不出来。
   */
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
  /**
   * 目录在运行 Agent 的那台(同账号另一台电脑 / 分享来的供应商)时,草稿的模型必须存在于
   * **那份目录**里。
   *
   * 旧口径把**本机**草稿里的模型 id 原样带过去(见下方 draftCalibration 的 usesDeviceCatalog
   * 分支)。本机走的是 Cindy AI 网关的型号、分享来的是宿主自己的 Anthropic 订阅型号,两个
   * 集合基本不重叠 —— 那个 id 在目标目录里查不到,于是新对话的模型选择器没有任何一行命中,
   * 整个留空,用户每次新建对话都要手动重选一次(#9353)。
   *
   * 现在按目标目录校准:目标目录里没有这个模型 → 落到那份目录自己的可用默认;目标目录整个
   * 读不到(分享被收回 / 宿主离线)→ 退回本机默认,选择器不留空。此时发送仍由主进程按
   * provider-sharing.md §5.3 给出「已暂停 / 已不可用」并让用户换模型,界面不替他改来源。
   */
  const remoteCatalogCalibration = useMemo<DraftModelCalibrationResult | null>(() => {
    if (!usesDeviceCatalog) return null;
    // 优先取本机草稿为这台电脑或这个分享保存的明确选择。
    // 它属于**目标目录**,不能用本机草稿里那个 id 顶替:本机的型号多半是
    // Cindy AI 网关的,目标目录里没有,顶替的结果就是选择器里一行都命中不了。
    const remembered = effectiveAgentDeviceId
      ? recallAgentDeviceSelection(effectiveAgentDeviceId, capabilityAgentKind)
      : null;
    const wantedModel = remembered?.model || chatPrefs.model;
    // 只有**用户明确选过**的那家才钉住健康过滤:记忆里 modelChosenByUser === false 说明
    // 那是自动播种的,不是他选的 —— 它断连 / 清单失败时应当让位给目录里健康的那家,而不是
    // 把首条消息钉在发不出去的来源上(Codex review #9369)。用户真选过的那家保留:他选的
    // 就该生效,执行端按这一家报不可用(全失败时 filterHealthyDraftProviders 自己退回完整候选)。
    const rememberedProviderId =
      remembered?.modelChosenByUser === true ? remembered.providerId ?? null : null;
    // 目标目录里「清单发现失败」的来源(unauthorized / regionBlocked 这类确定性失败)
    // 同样不能当默认值:首条消息必然失败。本机自动路径已经剔掉这类来源,目标目录这条路
    // 同一口径 —— 用户为这个目标记下的来源保留,全失败时退回完整候选。
    const healthyCatalogProviders = filterHealthyDraftProviders(
      targetSelectableProviders,
      rememberedProviderId,
    );
    // 目标目录里这个型号**能不能路由**:目录里有这个型号 ≠ 能路由 —— 来源可能没连上、
    // 被停用、runtime 被关、或该型号条目被停用。只看「有没有」会让草稿停在一个路由不出去
    // 的型号上:选择器里一行都命中不了,Send 也放行不了,而那份目录里明明有能用的型号
    // (Codex review #9369)。
    const wantedSources = chatEligibleSourcesForModel(
      healthyCatalogProviders,
      wantedModel,
      capabilityAgentKind,
    );
    if (wantedSources.length > 0) {
      // 沿用它,并把来源**成对**带走:只交模型 id 的话,effectiveSourceIdForModel 的原生默认
      // 对 claude-code 无条件优先 XD 网关 —— 计费走网关而不是用户已付过钱的订阅额度
      // (PR #1076 review)。用户上次为这个目标选的那家优先,否则订阅优先(与校准同口径)。
      return {
        model: wantedModel,
        providerId: pickDraftProviderForModel(wantedSources, rememberedProviderId),
      };
    }
    const picked = calibrateDraftModel({
      providers: healthyCatalogProviders,
      // 远端目录已是可选清单(remoteInvocationModels 已按开放模型收窄),本机可见性偏好不适用。
      agent: capabilityAgentKind,
      model: wantedModel,
      // 本机那份「用户显式选过」说的是**本机目录**里的选择,对目标目录不成立:留着这个标记
      // 等于把一个目标目录里没有的 id 钉死(校准直接短路,选择器留空)。
      chosenByUser: false,
      // 同理:上次选中的来源属于目标目录;本机草稿里那个来源对目标目录没有意义。
      // 自动播种的那家不算「上次选中的来源」——它没被选过,不该在目标目录里继续优先。
      preferredProviderId: rememberedProviderId,
      providersLoading: deviceProvidersLoading,
    });
    // 目标目录里没有可用模型(空 / 全不可用)→ null,让调用方退回本机默认。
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
  ]);
  const draftCalibration = useMemo<DraftModelCalibrationResult>(() => {
    // 目录在远端 / 分享那台时,目标目录里挑到了模型就用它;目标目录没有可用模型(空 / 全不可用)
    // → 退回本机默认,选择器不留空。此时发送仍由主进程按 provider-sharing.md §5.3 给出
    // 「已暂停 / 已不可用」并让用户换模型,界面不替他改来源。
    if (usesDeviceCatalog && remoteCatalogCalibration) return remoteCatalogCalibration;
    return calibrateDraftModel({
      providers: autoCalibrationProviders,
      // 远端 model/list 已是可选清单,本机可见性偏好不适用于它。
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

  const effectiveSourceId = useMemo<string | null>(() => {
    // 本地草稿用**过滤后**的候选解析来源:SSH 场景下同一个 model id 可能既被允许的来源
    // 提供、又被排除掉的 openai-chat 来源提供,拿未过滤的 providers 解析会指到后者 ——
    // 于是 providerId 落 null、main 挑到被排除的原生默认,而 ChatInput 看到的是允许的
    // 那个来源、Send 照常放行,最后在远端失败(PR #548 review)。
    // device-link 草稿以被控端目录为准,不参与本地过滤。
    //
    // 用与挑模型同一份候选:自动路径已剔除失败态供应商,来源解析若还看得见它们,就会把刚
    // 挑好的健康模型重新指回那个已知失败的原生默认来源(PR #548 review)。用户显式表达过时
    // autoCalibrationProviders 本身就等于完整候选,不受影响。
    const source = usesDeviceCatalog ? providers : autoCalibrationProviders;
    // 来源优先级:用户显式选的 > 校准挑中的 > 原生默认(nativeDefaultSourceId)。
    // 中间那一档不能省:nativeDefaultSourceId 对 claude-code 无条件优先 XD 网关,校准好的
    // 「anthropic 订阅提供的 claude-opus-5」交出去只剩模型 id 时会被重新指回网关 ——
    // 计费落网关而不是用户已付费的订阅额度,「订阅优先」在最后一步被推翻(PR #1076 review)。
    return effectiveSourceIdForModel(
      source,
      draftPreferredProviderId ?? draftCalibration.providerId ?? null,
      calibratedDraftModel,
      capabilityAgentKind,
    );
  }, [
    usesDeviceCatalog,
    providers,
    autoCalibrationProviders,
    capabilityAgentKind,
    draftPreferredProviderId,
    draftCalibration.providerId,
    calibratedDraftModel,
  ]);

  // 首页是“下一次创建会话”的配置草稿,没有正在运行的当前模型需要保护。其它对话更新同一模型
  // 的全局预设后,即使该模型正显示在首页 trigger 上,也应立即采用新 effort / fast。真实会话仍
  // 由 CCAgentSessionView 的 live DB/runtime props 保护,不会走这里。
  const localDraftEffort = useMemo<Effort | null>(() => {
    if (sshCodexDraftHostId) return sshDraftSelection?.effort ?? null;
    if (usesDeviceCatalog || !effectiveSourceId) return chatPrefs.effort;
    const provider = providers.find((item) => item.id === effectiveSourceId);
    // 按**校准后**的模型推导:effort 必须和最终提交的模型属于同一个能力集合。
    const model = provider
      ? getModel(provider, calibratedDraftModel, capabilityAgentKind)
      : undefined;
    return resolveNewMakerDraftEffort({
      currentEffort: chatPrefs.effort,
      presetEffort:
        activeRestoredWorkdir?.builtin?.effort ??
        getProviderModelEffort(
          capabilityAgentKind,
          effectiveSourceId,
          calibratedDraftModel,
        ),
      efforts: model?.efforts ?? [],
      defaultEffort: model?.defaultEffort ?? null,
      // An absent model entry means the catalog is still loading; an existing Pi/Ollama
      // entry with [] is a known no-effort model and must omit the stale draft value.
      effortsUnknown: model ? model.effortsUnknown === true : true,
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
    activeRestoredWorkdir?.builtin?.effort,
  ]);

  // 草稿 live fast 读 per-(agent, 来源, 模型) 记忆(与下拉行 fastOnOf / 会话 resolveFast 同口径,
  // 多供应商同名模型不串);该三元组无记录时回退 per-model 旧库 getFastModeForModel —— 仅兜底,
  // 不再是权威读源(retire 计划单列)。device-link 草稿不调本函数(以被控端镜像为准)。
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

  // ── device-link 远程草稿:全量镜像被控端「当前 New Maker 草稿」 ──────────────────
  // 选中模型的 model/effort/fast/permission/source 不取控制端本地(chatPrefs),改经隧道拉被控端
  // 当前草稿值(maker:get-new-maker-defaults),按被控端 capabilities 校准后 seed 进一个**临时
  // holder(dlSel)**;用户在远程草稿里的修改只写 dlSel,既不污染本地 newMakerDraft、也不回写被控端。
  // 已读过的同账号 / 设备 / 引擎默认立即复用，后台刷新；首次读取失败仍阻止创建。
  // 本地草稿(无 deviceId)整段跳过,走下方 chatPrefs 路径(逐字节不变)。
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

  // 到另一台电脑新建任务：引擎跟随那台电脑自己的新建任务；回到本机再还原(见 remoteDraftEngineFollow)。
  // 缓存可用于首帧预切(不提前结束跟随)，本次请求或推送确认的引擎负责最终收敛。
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

  const mirroredControlledPluginEngine = controlledPluginEnginesAllowed && remoteDraftState.status === 'ready'
    ? remoteDraftState.value?.selectedPluginEngine
    : undefined;
  const mirroredControlledModelGroup = isDeviceLinkDraft && remoteDraftState.status === 'ready'
    ? remoteDraftState.value?.selectedModelGroup
    : undefined;

  useLayoutEffect(() => {
    const mirrored = mirroredControlledPluginEngine;
    if (!effectiveDeviceLinkDeviceId || mirrored === undefined || dlRuntimeTouchedRef.current) return;
    setRemoteDraftPluginEngine((prev) => {
      if (prev?.deviceId === effectiveDeviceLinkDeviceId && prev.manual) return prev;
      if ((prev?.deviceId === effectiveDeviceLinkDeviceId ? prev.selection : null) === mirrored) return prev;
      return mirrored ? { deviceId: effectiveDeviceLinkDeviceId, selection: mirrored } : null;
    });
  }, [effectiveDeviceLinkDeviceId, mirroredControlledPluginEngine]);

  // 镜像被控端当前选中的自定义模型组（与本机 draft.modelGroup 隔离，互不覆盖）。
  useLayoutEffect(() => {
    const mirrored = mirroredControlledModelGroup;
    if (!effectiveDeviceLinkDeviceId || mirrored === undefined || dlRuntimeTouchedRef.current) return;
    setRemoteDraftModelGroup((prev) => {
      if (prev?.deviceId === effectiveDeviceLinkDeviceId && prev.manual) return prev;
      if ((prev?.deviceId === effectiveDeviceLinkDeviceId ? prev.selection : null) === mirrored) return prev;
      return mirrored ? { deviceId: effectiveDeviceLinkDeviceId, selection: mirrored } : null;
    });
  }, [effectiveDeviceLinkDeviceId, mirroredControlledModelGroup]);

  // 运行 Agent 的电脑只提供模型目录：没有它的草稿默认值，改用本次运行内对这台电脑的上一次
  // 选择 + 本机为这台电脑记的每模型档位(见 agentDeviceDraftMemory)。任务建到被控电脑时，权限
  // 在被控电脑上生效：等被控电脑的草稿值到了，沿用其中的权限档。
  const agentDeviceModelMemoryVersion = useAgentDeviceModelMemoryVersion();
  const deviceDraftDefaultsReady =
    (isAgentDeviceDraft && !isDeviceLinkDraft) || remoteDraftState.status === 'ready';
  const deviceDraftDefaults = useMemo<RemoteDraftDefaults | null>(() => {
    if (!isAgentDeviceDraft || !effectiveAgentDeviceId) return remoteDraftState.value;
    const recalled = recallAgentDeviceSelection(effectiveAgentDeviceId, capabilityAgentKind);
    const taskComputerPermission = isDeviceLinkDraft
      ? remoteDraftState.value?.permissionMode
      : undefined;
    return taskComputerPermission
      ? { ...recalled, permissionMode: taskComputerPermission }
      : recalled;
    // agentDeviceModelMemoryVersion:档位记忆变了要重新取回,切模型时才按最新档位还原。
  }, [
    isAgentDeviceDraft,
    isDeviceLinkDraft,
    effectiveAgentDeviceId,
    capabilityAgentKind,
    remoteDraftState.value,
    agentDeviceModelMemoryVersion,
  ]);

  // seed dlSel:等被控端 capabilities + 草稿值都就绪后播种。切设备 / vendor 必须重种；同一目标
  // 在被控端明确未选过模型且控制端未编辑时，允许 capabilities 刷新重新校准区域默认。
  useRemoteDraftSelection({
    remoteDefaults, usesDeviceCatalog, catalogDeviceId, capabilityAgentKind, agentCatalogProviders,
    capabilities, capabilitiesLoading, deviceProvidersLoading, deviceProvidersUnsupported,
    deviceDraftDefaultsReady, deviceDraftDefaults, isAgentDeviceDraft, deviceProvidersError,
  });

  // 记住这次对运行 Agent 的电脑的选择(仅本次运行)，切走再切回时恢复。
  useEffect(() => {
    if (isAgentDeviceDraft && effectiveAgentDeviceId && dlSel) {
      // 标记跟着「用户明确选过模型 / 来源」走:自动播种 / holder 同步落进 holder 的那条不是
      // 用户选的,如实记 false —— 否则下一次渲染会把它当显式来源钉死(Codex review #9369)。
      // 只改权限 / 思考档 / Fast 也**不算**显式选择(那些 handler 只置 dlRuntimeTouchedRef),
      // 与本机草稿同口径:patchVendorPrefs 收到显式 model 才打标,只改档位 / Fast 不打标。
      // 选择器 handler 都在 setDlSel 前把 dlExplicitChoiceRef 置位,effect 读到的就是本次
      // 变更的来源;播种 effect 反而会把 ref 清零。
      rememberAgentDeviceSelection(
        effectiveAgentDeviceId,
        capabilityAgentKind,
        dlSel,
        dlExplicitChoiceRef.current,
      );
    }
  }, [isAgentDeviceDraft, effectiveAgentDeviceId, capabilityAgentKind, dlSel]);

  // Use the same host defaults for the first render and subsequent selection.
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

  // 用户为这个目标**明确选过**的来源:被控端草稿里记着的那家(agent-device 则是本机为
  // 那台电脑记下的那次选择)。清单发现失败(unauthorized / regionBlocked 这类确定性失败)
  // 时它照旧保留 —— 他选的就该生效,执行端按这一家报不可用,而不是静默换成另一家账号 /
  // 计费路径(provider-sharing §5.3)。没有明确选择时是 null:那时发现失败的来源不配当
  // 默认值,按健康口径剔掉。
  const explicitDraftProviderId = useMemo<string | null>(() => {
    // 本次运行里用户**明确选过模型 / 来源**(统一选择器、模型下拉、来源下拉):holder 里的
    // 那家就是他当场选的。选择记忆要等 effect 才写进外部 Map,这里不跟着 dlSel 走的话会
    // 永远停在播种时的旧值 —— 刚选的那家赶不上下一次渲染,校准再把它改回去(Codex review #9369)。
    // 只改了权限 / 思考档 / Fast 不算:那不表达他选定了来源,把自动播种的那家钉死会让
    // 首条消息对着发不出去的来源发(Codex review #9369)。
    if (dlExplicitChoiceRef.current) return dlSel?.providerId ?? null;
    // 静止状态下看快照:被控端草稿快照(remoteDraftState)或 agent-device 的本机记忆
    // (deviceDraftDefaults 对 agent-device 就是 recall)里的 providerId 都不一定来自用户。
    // · 自动默认会把建议的那家落进被控端快照(applySuggestedDefaultTuple,不经用户手),
    //   快照的 modelChosenByUser === false 标着「用户没选过」;
    // · agent-device 的记忆由上面的 effect 写入,标记跟着 dlRuntimeTouchedRef 走 —— 自动
    //   播种 / holder 同步写进来的那条同样是 false,不会被提升成显式来源(Codex review
    //   #9369 第十三轮)。
    // 标记为 false 时那家是自动默认,不当显式选择钉死 —— 它断连 / 清单失败时让位给目录里
    // 健康的那家,首条消息不钉在发不出去的来源上;旧被控端没有这个标记(undefined),与
    // shouldReseedDeviceLinkDraftDefaults 同一口径保守保留。
    return deviceDraftDefaults?.modelChosenByUser === false
      ? null
      : deviceDraftDefaults?.providerId ?? null;
  }, [dlSel, deviceDraftDefaults]);

  // 选中模型 + effort:device-link 用镜像 holder(deviceLinkInitial,被控端草稿值已按 capabilities
  // 校准)。首次等待远端默认值时，模型选择器显示读取状态。
  // 播种出来的模型与档位:被控端给的原样用(目录还在读 / 老被控端只有拍平 capabilities 时)。
  const draftSeedSelection = useMemo(() => {
    // 播种出来的模型可能是空串(那份目录没给出可用型号,见 resolveDeviceLinkDraftDefaults 的
    // 「models.length === 0」分支)。空串会让输入框的模型胶囊整个空着、来源也解析不出来 ——
    // 与其把空串一路传下去,不如用校准出来的模型(那份目录里真实存在的型号)。
    if (!(usesDeviceCatalog && deviceLinkInitial?.model)) return null;
    // 播种模型来自被控端**全量** capabilities(跨来源并集),而目标目录只开放了其中一部分
    // 来源 —— 那个型号在目标目录里路由不出去时,选择器里一行都命中不了、胶囊整个空着
    // (Codex review #9369)。目录还在读 / 老被控端只有拍平 capabilities 时,不知道目标开放
    // 了哪些来源,先按播种值显示,不闪本机模型。
    const seedSources = chatEligibleSourcesForModel(
      // 清单发现失败的来源(unauthorized / regionBlocked 这类确定性失败)手里握的是**上次
      // 成功**的陈旧清单:把它算进「播种型号还能路由」,种子就会盖过下面那份健康校准,
      // 首条消息对着一个发不出去的来源建任务(Codex review #9369)。与本机自动路径
      // (autoCalibrationProviders)和 remoteCatalogCalibration(filterHealthyDraftProviders)
      // 同一口径:全失败时 helper 自己退回完整候选。
      //
      // 用户**明确选过**的那一家是例外:它失败时照样留在候选里 —— 他选的就是这一家,
      // 静默换成另一家等于换了账号 / 计费路径(provider-sharing §5.3)。执行端按选定来源
      // 报不可用,比悄悄换一家更诚实(Codex review #9369)。
      filterHealthyDraftProviders(targetSelectableProviders, explicitDraftProviderId),
      deviceLinkInitial.model,
      capabilityAgentKind,
    );
    // 用户**明确选过**的那家只是暂时断连 / 被暂停时,上面的可路由检查会把它整个剔掉,
    // 种子随之被丢、校准成另一家的型号,holder 同步再把他选的那一对永久改写 —— 断线 /
    // 暂停是连接状态,不是「这家不提供这个型号」。目录只要不能证明那家不提供播种型号
    // (条目还在且未停用,与 resolveDraftProviderForModel 同一口径),就保留这一对:
    // Send 按选定来源报不可用,而不是静默换账号 / 计费路径(provider-sharing §5.3,
    // Codex review #9369)。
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

  // 播种分支之外的型号:一律用校准后的那个(校准在 calibratedDraftModel 一处完成)。
  const draftInitialModel = draftSeedSelection?.model ?? calibratedDraftModel;

  // ── device-link 草稿列表「纯显示镜像」(非选中行的 effort/fast) ──────────────────
  // scopeKey 按设备隔离。镜像 = 被控端 providerModelMemory 全量快照(草稿列表行的真实读源),
  // 由 remoteDraftState(pull + push 回流)喂;ModelSelector 经 modelMemoryOverride 读它显示每个供应商
  // 每个模型的 effort/fast(req1),改动经隧道写穿被控端(req2),绝不碰控制端本地 providerModelMemory。
  const mirrorScopeKey =
    isDeviceLinkDraft && effectiveDeviceLinkDeviceId
      ? `draft:${effectiveDeviceLinkDeviceId}`
      : null;

  // 用被控端快照刷新镜像(初始 pull + 后续 push 都经 remoteDraftState.value 流入)。
  // 仅在 ready 时刷:重拉 / 失败期间保留旧镜像，避免非选中行闪默认再收敛
  // (镜像 scope 按设备、跨 agent 存全量,切 vendor 重拉无需清;真切设备由下方 clearScope effect 处理)。
  useEffect(() => {
    if (!mirrorScopeKey || remoteDraftState.status !== 'ready') return;
    replaceScope(mirrorScopeKey, remoteDraftState.value?.providerModelMemory);
  }, [mirrorScopeKey, remoteDraftState.status, remoteDraftState.value]);

  // 离开 / 切设备时清掉该 scope 的镜像(避免泄漏);仅随 scopeKey 变化触发,不在每次 push 时清。
  useEffect(() => {
    if (!mirrorScopeKey) return;
    return () => clearScope(mirrorScopeKey);
  }, [mirrorScopeKey]);

  // 订阅被控端草稿全量变更 push:被控端本地改 / 应用控制端写穿后回流 → 刷新 remoteDraftState
  // (驱动镜像 effect + 选中行还原)。控制端是纯显示,这里只更新显示态、不回写被控端。
  useRemoteDraftPush({
    remoteDefaults, isDeviceLinkDraft, effectiveDeviceLinkDeviceId, effectiveAgentDeviceId, capabilityAgentKind, capabilities, agentCatalogProviders, wtPreferenceTransactionRef
  });

  // ── worktree 勾选 = 工作端记忆的镜像(2026-07-29 用户裁决:状态只属于用户) ────
  // 本机草稿按项目独立记忆(未设过则回退全局默认);device-link 远程草稿只接受被控端明确返回的
  // boolean(remoteDraftState.value.worktreeEnabled,vendor 无关根字段)。同一设备重连时
  // 缺字段 / 拉取失败保留最后镜像;切到新设备时先回到默认未勾选。checkbox **原样直出**
  // 记忆——不做 baseRepo/资格点亮门槛、没有任何自动开关。环境合格性只影响
  // checkbox 禁用态；用户已勾选且当前项目尚不能创建 worktree 时，handleSend
  // 必须保留草稿并提示，不能静默创建普通 session，也不能改写用户记忆。
  // 切设备的重置与镜像必须在同一个 effect 里按帧判定(resolveDeviceLinkWorktreeEnabled):
  // 设备域浏览器会在切设备的同一批更新里直接 seed 新设备快照，分成两个 effect 时
  // 后执行的重置会把刚镜像的 true 压回 false，之后再无快照变化能恢复。
  const wtProjectKey = !isDeviceLinkDraft ? (wtBaseRepo ?? effectiveWorkingDir ?? null) : null;
  const wtEnabledFrameRef = useRef<DeviceLinkWorktreeEnabledFrame | null>(null);
  useEffect(() => {
    const previous = wtEnabledFrameRef.current;
    const frame: DeviceLinkWorktreeEnabledFrame = {
      deviceId: effectiveDeviceLinkDeviceId ?? null,
      remoteDraftState,
    };
    wtEnabledFrameRef.current = frame;
    if (!isDeviceLinkDraft) {
      setWtEnabled(resolveProjectWorktreeEnabled(draft, wtProjectKey));
      return;
    }
    const next = resolveDeviceLinkWorktreeEnabled(previous, frame);
    if (next !== null) setWtEnabled(next);
  }, [
    isDeviceLinkDraft,
    effectiveDeviceLinkDeviceId,
    draft.worktreeEnabled,
    draft.worktreeEnabledByProject,
    wtProjectKey,
    remoteDraftState,
  ]);

  // A device-link checkbox write remains a create gate until the controlled
  // endpoint's defaults mirror confirms the requested boolean. A mismatching
  // post-write snapshot does not make the old value safe: mark authority
  // unknown, keep Send/Goal fail-closed, but re-enable the checkbox for retry.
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

  // Do not release the synchronous create fence until React has committed the
  // authoritative checkbox value into wtRef. This closes the APPLY-resolved →
  // next-render gap for both local and device-link writes.
  useLayoutEffect(() => {
    const committed = wtPreferenceCommittedValueRef.current;
    if (committed === null || wtEnabled !== committed) return;
    wtPreferenceCommittedValueRef.current = null;
    wtPreferenceTransactionRef.current = null;
    wtPreferenceSavingRef.current = false;
    setWtPreferenceSaving(false);
  }, [wtEnabled]);

  // ── worktree 源分支 = 工作端 repo-scoped 偏好镜像 ─────────────────────
  // detect-cwd 给出 canonical baseRepo 后再读；本地走 preload，device-link 草稿走
  // 被控端同名 invoke。seq + target ref 保证切设备/项目后的旧回包不能复活旧分支。
  // 连接代次变化后先清掉读取 fence 再发 GET。新版 host 会持久化 revision，旧版
  // host 可能从 1 重来；控制端都不能只相信上一条连接留下的 snapshot。
  useLayoutEffect(() => {
    wtBranchReadSeqRef.current += 1;
    wtBranchSyncRef.current = null;
    setWtBranchSync(null);
    wtBranchPreferenceErrorRef.current = false;
    setWtBranchPreferenceError(false);
    setWtSourceBranch('');
  }, [effectiveDeviceLinkDeviceId, remoteDraftRefreshEpoch]);

  // 换设备才作废旧设备的 host write。仅同设备重连时不能提前解除 saving：
  // 旧 promise 仍可能在新链路落地，Send/Goal 必须一直等到它 settle。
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
        // A push can land after GET starts and carry a newer host revision.
        // If so, a stale/malformed late GET has no authority to erase that
        // already-accepted snapshot or turn the target back into an error.
        const current = wtBranchSyncRef.current;
        if (
          current?.status === 'ready' &&
          current.deviceId === target.deviceId &&
          current.baseRepo === target.baseRepo
        )
          return;
        // A non-null response that cannot be parsed/accepted is not the same
        // as "no saved preference". Treat malformed, wrong-repo or stale
        // snapshots as an unavailable authority and keep Worktree ON closed.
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
        // 只有被控端明确声明 channel 不存在时才走旧端兼容；超时、断链、
        // malformed response 等其它错误都保持未就绪，Worktree ON 创建必须阻塞。
        // 这条边界不能用「catch 全部都 ready」表达，否则一次瞬时断链就会
        // 静默拿当前 checkout 分支创建到错误的 worktree。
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

  // 当前电脑其它窗口 / mobile 控制端改分支后，本地 main 广播权威 snapshot。
  useEffect(
    () =>
      window.electronAPI.onNewMakerWorktreeBranchChanged((snapshot) => {
        const target = wtBranchTargetRef.current;
        if (target.deviceId !== null || !target.baseRepo) return;
        acceptWtBranchSnapshot(target, snapshot);
      }),
    [acceptWtBranchSnapshot],
  );

  // device-link 草稿只接收当前目标设备转发的同名广播；payload 内 baseRepo + host
  // revision 仍交统一接受器校验，不能只凭 channel 就覆盖当前 UI。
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

  // Keep the branch transaction fence until the accepted host source has
  // actually reached wtRef through a committed render.
  useLayoutEffect(() => {
    wtBranchRenderedValueRef.current = wtSourceBranch;
    const committed = wtBranchCommittedValueRef.current;
    if (committed === null || wtSourceBranch !== committed) return;
    wtBranchCommittedValueRef.current = null;
    wtBranchPreferenceSavingRef.current = false;
    setWtBranchPreferenceSaving(false);
  }, [wtSourceBranch]);

  // modelMemoryOverride:非选中行读镜像、改动经隧道写穿被控端(active=false)。providerId 由
  // ModelSelector 按行传入(每行各自的供应商)。写失败(旧版被控端 / 离线)静默吞 —— 乐观本地镜像
  // 已更新,只是不传播,即优雅降级。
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
            ...(patch.markModelChoice !== undefined
              ? { markModelChoice: patch.markModelChoice }
              : {}),
            ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
            ...(patch.fast !== undefined ? { fast: patch.fast } : {}),
            ...(patch.thinking !== undefined ? { thinking: patch.thinking } : {}),
          },
        ])
        .catch(() => {
          // CHANNEL_NOT_ALLOWED(旧版被控端)/ 离线 → 吞掉,保留控制端乐观镜像(优雅降级)。
        });
    });
  }, [mirrorScopeKey, effectiveDeviceLinkDeviceId]);

  // 选中模型(trigger)的 effort/fast 改动写穿被控端(active=true):被控端额外 patchVendorPrefs
  // 更新 trigger 激活 effort。providerId 取控制端当前选中来源(null → 空串,被控端 provider 层 no-op,
  // trigger 仍经 lastByVendor / 旧层 fallback 反映)。失败静默吞(优雅降级)。
  //
  // ⚠️ 与 deviceLinkDraftMemory(active=false)是**互补**而非重复,勿当"双写"清理掉其一:
  //   - 本路径(active=true,providerId 可能为空)→ 被控端 patchVendorPrefs 更 trigger 激活档(provider 无关)。
  //   - mirror 路径(active=false,providerId=ChatInput 解析出的真实来源)→ 非选中编辑只改模型预设;
  //     真正选择模型时额外带 markModelChoice=true 更新该来源 lastModel。
  // 选中模型编辑时两路都会触发(effort 经 ChatInput.rememberProviderChoice + onEffortDidChange;
  // fast 经 ModelSelector.handleEditFast + onFastModeChange),各司其职,缺一会丢 trigger 或 provider 记忆。
  //
  // ⚠️ **`target` 是给「这一次选择顺带写穿」用的**(2026-08-17 review):缺省分支从闭包读
  // `dlSel` / `capabilityAgentKind`,那是**上一次**渲染看到的运行配置。选中一行时
  // `setDlSel` 还没提交、跨引擎时 `switchVendor` 还在途,此刻读闭包会把**新模型**的
  // effort / Fast 以 active:true 写到**旧模型**(甚至旧引擎)的偏好上 —— 被控端那边看到的
  // 是「A 模型被改了档」。所以选中路径必须把本次 selection 的目标值显式传进来。
  const pushActiveDraftPref = useCallback(
    (
      patch: { effort?: Effort; fast?: boolean | 'ultrafast' },
      /**
       * 本次写穿的显式目标(选中一行时 = 这次 selection 的目标配置);不传 = 沿用当前状态,
       * 既有调用点(handleEffortDidChange / handleFastModeChange)行为不变。
       */
      target?: {
        explicitModelChoice: boolean;
        agent: MakerAgentKindWire;
        providerId: string | null;
        modelId: string;
        effort?: Effort;
      },
      /**
       * 这次选择落在被控电脑自己的目录里(从另一台电脑改回被控电脑):此刻闭包里 Agent 仍在
       * 另一台电脑,但目标模型属于被控电脑,照常写穿。
       */
      options?: { taskComputerSelection?: boolean },
    ) => {
      if (!isDeviceLinkDraft || !effectiveDeviceLinkDeviceId) return;
      // Agent 在另一台电脑运行:选中的是那台目录里的模型,不写进被控端的新建草稿记忆
      // (档位已由 ChatInput 记进本机为那台电脑记的一份)。
      if (effectiveAgentDeviceId && !options?.taskComputerSelection) return;
      // 写穿的型号必须是**当前显示的那一个**:播种型号在目标目录里路由不出去、被换成目录里
      // 的另一个型号时,holder 里还握着旧型号 —— 改档 / 改 Fast 就会把新型号的改动写到旧型号
      // 的远端草稿记忆上(Codex review #9369)。
      const model = target?.modelId ?? draftInitialModel ?? dlSel?.model ?? deviceLinkInitial?.model;
      if (!model) return;
      // Until the host pushes the saved preference, do not reuse the old model on reopen.
      remoteDraftRevisionRef.current += 1;
      forgetRemoteDraftDefaults(effectiveDeviceLinkDeviceId);
      // 只改 Fast 时也要带上激活档(被控端 trigger 要更新激活 effort)。给了显式目标就**只**
      // 认目标自己的档:此刻 dlSel 里还是上一个模型的档,拿它顶上等于把 A 的档写到 B 头上;
      // 目标没档就整个不下发 effort,让被控端保留它为该模型记的那份。
      // 下发的档位必须属于**同一个型号**:holder 里记的是上一个型号的档,型号换过之后那份
      // 档不属于它 —— 整个不下发 effort,让被控端保留它为该型号记的那份。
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
            // 显式目标里 providerId 可以是 null(跟随默认路由)—— 与「没给目标」区分开:
            // 前者落成空串(被控端 provider 层 no-op),后者才回落当前状态。
            providerId: target
              ? (target.providerId ?? '')
              : (dlSel?.providerId ?? deviceLinkInitial?.providerId ?? ''),
            modelId: model,
            active: true,
            ...(target?.explicitModelChoice
              ? { markModelChoice: true, selectDraftAgent: true, modelGroup: null }
              : { markModelChoice: false }),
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
      capabilityAgentKind,
      draftInitialModel,
      dlSel,
      deviceLinkInitial,
    ],
  );

  // 远程开关仅属于这台设备的当前引擎，不读写控制端的本机偏好。
  const remotePlanKey = `${effectiveDeviceLinkDeviceId ?? ''}:${capabilityAgentKind}`;
  const [remoteDraftPlan, setRemoteDraftPlan] = useState<{ key: string; enabled: boolean } | null>(null);
  const effectivePlanMode = isDeviceLinkDraft
    ? capabilities?.planMode?.supported === true && remoteDraftPlan?.key === remotePlanKey && remoteDraftPlan.enabled
    : chatPrefs.planMode === true;

  // 远程草稿的权限档 / 来源同样取镜像 holder;本地走新建任务跨引擎统一的权限偏好。
  // Agent 在另一台电脑运行时权限仍在被控电脑上生效:那台的能力清单里没有这一档(被夹掉)时,回落到
  // 被控电脑草稿的权限档(被控电脑自己校准过),不掺控制端本机的偏好。
  const chatInitialPermissionMode = isDeviceLinkDraft
    ? resolveBuiltinVendorPermissionMode(
        draft.vendor,
        (remoteDraftPermissionForDevice ??
          deviceLinkInitial?.permissionMode ??
          (effectiveAgentDeviceId
            ? (remoteDraftState.value?.permissionMode as PermissionMode | undefined)
            : undefined) ??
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
  // 显式连接始终随草稿提交；未指定连接时才按 UI 与 main 的默认来源差异决定是否固化。
  const localProviderIdForDraft = useMemo<string | null>(() => {
    return resolveDraftSessionProviderId({
      providers: draftLocalProviders,
      agent: capabilityAgentKind,
      model: calibratedDraftModel,
      explicitProviderId: draftPreferredProviderId,
      effectiveProviderId: effectiveSourceId,
    });
  }, [
    draftPreferredProviderId,
    effectiveSourceId,
    draftLocalProviders,
    calibratedDraftModel,
    capabilityAgentKind,
  ]);
  /**
   * 草稿这次要用的来源:必须与**最终模型**成对。
   *
   * 只交模型 id 的话,effectiveSourceIdForModel 的原生默认对 claude-code 无条件优先 XD
   * 网关 —— 校准按订阅优先挑了 anthropic 的订阅型号,只交模型 id 会在最后一步被指回网关,
   * 计费走网关而不是用户已付过钱的订阅额度(PR #1076 review)。这里按同一口径把来源算出来:
   * 校准挑中的来源优先,其次用户上次为这个目标选的那家,最后订阅优先。
   */
  const draftInitialProviderId = useMemo<string | null>(() => {
    if (!usesDeviceCatalog) return null;
    const sources = chatEligibleSourcesForModel(
      // 与播种那条路同一口径:清单发现失败的来源手里握的是陈旧清单,不该被当成默认
      // 来源送人 —— pickDraftProviderForModel 是**订阅优先**,一个失败的订阅会盖过健康
      // 的那家,首条消息直接失败(Codex review #9369)。用户明确选过的那一家是例外,
      // 照旧保留(见 explicitDraftProviderId)。
      filterHealthyDraftProviders(targetSelectableProviders, explicitDraftProviderId),
      draftInitialModel,
      capabilityAgentKind,
    );
    if (sources.length === 0) return null;
    const calibrated = remoteCatalogCalibration;
    const calibratedProviderId =
      calibrated && calibrated.model === draftInitialModel ? calibrated.providerId : null;
    // 只有**用户明确选过**的那家才优先:记忆里 modelChosenByUser === false 说明那是自动
    // 播种的,不是他选的 —— 它一失效就不该继续把首条消息钉在它身上(Codex review #9369)。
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
  // 本机与远程草稿均保留明确选中的连接。显示可用性与提交身份分开，
  // 防止控制端暂时缺少目录时把账号 A 变成默认账号 B。
  const chatInitialProviderId = useMemo<string | null>(() => {
    if (!usesDeviceCatalog) return localProviderIdForDraft;
    // 播种来源只有在**最终型号**上确实可路由时才保留:播种型号不可路由、被换成目录
    // 里的别的型号之后,那个来源可能根本不提供新型号 —— 显式带上它,发送侧会对着一个
    // 路由不出该型号的来源建任务,首条消息必然失败(Codex review #9369)。
    // 这里信的是**用户明确选过**的那一家(explicitDraftProviderId:控制端当场的选择,
    // 或被控端快照里标记为用户选过的那家),不是 holder 里碰巧播进去的那家 —— 自动
    // 默认(applySuggestedDefaultTuple)也会把 providerId 落进快照,把它当显式选择保留,
    // 它断连 / 清单失败时首条消息就被钉在发不出去的来源上,而不是让位给目录里健康的
    // 那家(Codex review #9369)。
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
  // 展示层与发送层(implicitSourceRouteSelection)使用同一条隐式供应商路由判据：
  // 草稿里只记着某个成员(含分享/远端成员)但发送时会走未隐藏的合并路由时，横幅、按钮与选择器初始落点必须如实
  // 显示「由路由决定」，不能先写「Agent 在某分享上运行」发出去又切走。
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
  /** 草稿选着的是合并了整个供应商的路由下的模型时，那条路由的名字；否则 null。 */
  const activeSourceRouteName = effectiveDisplayModelGroup && !effectiveDisplayModelGroup.deviceId
    ? modelGroupsConfig.routes.find((route) => route.id === effectiveDisplayModelGroup.id)?.parent?.name ?? null
    : null;
  // 草稿选中智能路由时，底栏拉杆只改这个任务的推理强度(不进草稿记忆，不改路由)：按路由记，换了路由或发出后清掉。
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
            if (!isDeviceLinkDraft && !effectiveRemoteHostId && !selection.deviceId) {
              rememberLocalWorkdirModelChoice({ kind: 'model-group', modelGroup: selection });
            } else {
              clearPendingLocalWorkdirModelRestore();
            }
          },
          // 供应商路由下的模型在面板里是普通模型行：选中后只补记这条路由，不动刚选的模型、思考深度与 Fast(SSH 不合并跨机供应商路由)。
          // 若刚刚落进临时替代模型分支(localModelIssue)，挂接到该临时替代模型本身，避免被 applyAlternateDraftModel 吞掉。
          ...(effectiveRemoteHostId ? {} : {
            onAttach: (selection: ModelGroupSelection, taskEffort?: string) => {
              if (isDeviceLinkDraft && effectiveDeviceLinkDeviceId) {
                dlRuntimeTouchedRef.current = true;
                setRemoteDraftModelGroup({ deviceId: effectiveDeviceLinkDeviceId, selection, manual: true });
                patchDraft({ sourcePinned: false });
                clearPendingLocalWorkdirModelRestore();
                if (taskEffort) setRouteTaskEffort({ key: `${selection.deviceId ?? ''}\n${selection.id}`, effort: taskEffort });
                return;
              }
              const currentDraft = rebaseDraftFromStorage();
              if (!isDeviceLinkDraft) {
                const currentPluginEngine = currentDraft.pluginEngine;
                if (currentPluginEngine) {
                  const resolved = resolveActivePluginEngine(pluginEngineChoices, currentPluginEngine);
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
              if (!isDeviceLinkDraft && !currentDraft.remoteHostId && !currentDraft.agentDeviceId && !selection.deviceId) {
                const attachedPluginEngine =
                  currentDraft.pluginEngine && !currentDraft.pluginEngine.deviceId
                    ? {
                        providerId: currentDraft.pluginEngine.providerId,
                        modelId: currentDraft.pluginEngine.modelId,
                        ...(currentDraft.pluginEngine.effort ? { effort: currentDraft.pluginEngine.effort } : {}),
                      }
                    : undefined;
                const currentVendorPrefs = currentDraft.lastByVendor[currentDraft.vendor];
                const attachedBuiltin =
                  !currentDraft.pluginEngine && currentVendorPrefs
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
          // 这份草稿是在某一家自己那一格里选的（或远端插件引擎目录尚未就绪）：面板不再把休眠内置模型算进合并供应商。
          memberPinned: sourcePinnedForRouting || unresolvedDraftPluginEngine,
          // 「管理模型组」只在本机：另一台电脑的模式在那台上改。
          ...(isDeviceLinkDraft ? {} : {
            onManage: (routeId?: string) => navigate(
              routeId ? `/settings?tab=model-groups&route=${encodeURIComponent(routeId)}` : '/settings?tab=model-groups',
            ),
          }),
          ...(modelGroupDevices.length > 0 ? { devices: modelGroupDevices } : {}),
          ...(routeTaskEffortKey ? {
            taskEffort: {
              value: routeTaskEffortValue,
              onChange: (effort: string | null) => setRouteTaskEffort(effort ? { key: routeTaskEffortKey, effort } : null),
            },
          } : {}),
        }
      : undefined,
    [modelGroupsAllowed, modelGroupsConfig, effectiveDisplayModelGroup, navigate, isDeviceLinkDraft, effectiveDeviceLinkDeviceId, effectiveRemoteHostId, pluginEngineChoices, modelGroupDevices, setAlternateModel, forgetRemoteAlternateDraftModel, routeTaskEffortKey, routeTaskEffortValue, attachAlternateModelGroup, sourcePinnedForRouting, unresolvedDraftPluginEngine, rememberLocalWorkdirModelChoice, clearPendingLocalWorkdirModelRestore],
  );

  const readModelGroupDevices = deviceLinkModelGroupsId
    ? deviceModelGroups.read
    : modelGroupDeviceIds.length > 0 ? readDevicesModelGroups : undefined;

  // 选中来源与型号之后的**档位**:按目标目录里该型号的档位表解析 —— 用户上次在这台设备
  // 为**这个型号**选的档 > 该型号自己记住的档 > 本机偏好(该模型支持才保留)> 模型默认档。
  // 闸门条件与 resolveDeviceLinkSubmission 的发送侧 reconcile 同口径。
  const draftInitialEffort = useMemo(() => {
    if (usesDeviceCatalog) {
      // 播种型号可路由时它就是最终型号;否则最终型号是校准出来的那个。档位表按**最终
      // 来源 + 最终型号**这一对取,不能按目录顺序取第一份:同一个型号在多个来源上都有
      // 条目时,各家的档位表可以不一样(第一份明确没有档位、选中的却是后面那份订阅)——
      // 按目录顺序取会把档位算到另一个账号上(Codex review #9369)。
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
        // 播种模型为空 → 换用校准模型时,effort 不能拿本机档位直接凑:localDraftEffort 是
        // 本机 chatPrefs.effort,没按目标模型验证过(本机 high 可能不在目标模型的档位表里,
        // pill 会先显示一个发送时才被 reconcile 掉的值,Codex review #9369)。
        const recalled = effectiveAgentDeviceId
          ? recallAgentDeviceSelection(effectiveAgentDeviceId, capabilityAgentKind)
          : deviceDraftDefaults;
        // 档位记忆是**按模型**的:上一次选的是别的型号时,那个档位不能带过来 —— 旧型号与新型号
        // 都接受 low 时,reconcileInvocationEffort 会把旧值保留下来,会话就在 low 上建起来,
        // 而不是这个型号记住的 / 默认的那一档(Codex review #9369)。
        //
        // 普通 device-link 草稿(没有 agent-device 绑定)同样要查**被控端**的快照:
        // deviceDraftDefaults 带着被控端的草稿值与 providerModelMemory,为 N 记过的档位就在
        // 里面;强制落空会让 requested 一路掉到**控制端**的 localDraftEffort, reconcile 一保留,
        // 被控端为 N 记着 high 的目标就被建成了控制端的 low(Codex review #9369)。
        const rememberedEffort =
          recalled?.model === draftInitialModel ? recalled.effort : undefined;
        // 被控端 providerModelMemory 的权威槽是 `${agent}:*`(模型级全局预设),来源槽只是
        // 旧 v2 兼容副本:现代被控端可能只在权威槽里为这个型号记过档(N 最后一次是经来源 A
        // 编辑的,最终路由却落在来源 B,来源 B 的兼容槽是空的 / 陈旧的)。只读来源槽会漏掉它、
        // 一路掉到控制端的 localDraftEffort —— 两边都支持这个档时 reconcile 保留控制端那个值,
        // 被控端为 N 记着的档位就没了(Codex review #9369)。读序与 main 侧
        // getNewMakerModelTuning、deviceLinkDraftDefaults 的全局优先一致。
        const memory = recalled?.providerModelMemory;
        const globalEffort = memory?.[`${capabilityAgentKind}:*`]?.effortByModel?.[draftInitialModel];
        const perModelEffort = chatInitialProviderId
          ? globalEffort ?? memory?.[`${capabilityAgentKind}:${chatInitialProviderId}`]
              ?.effortByModel?.[draftInitialModel]
          : globalEffort;
        // 种子档位只是**请求值**:它来自被控端 capabilities 的跨来源并集,种子来源被隐藏 /
        // 退役、最终路由落到另一家时,那一档可能不在最终型号的档位表里 —— pill 显示 high、
        // 发送时被 reconcile 成 medium,显示的和建成的不是同一个值(Codex review #9369)。
        //
        // 种子档位为 **null** 是明确「这个型号没有档位」,不是「没有值」:最终来源那份条目
        // 是空表(effortsUnknown !== false)时无法核对,requested 原样返回 —— 把 null 当成
        // 缺失会一路掉到记忆 / 控制端档位(常是 high),等于给一个根本没有档位的型号指定了
        // 档位(Codex review #9369)。最终那份条目**有**档位表时,最终型号确实支持档位,
        // 按记忆 / 默认档走(那时 null 只说明种子来源那份条目是空的)。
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
      // 目录还没给出这个型号的条目(还在读 / 老被控端只有拍平 capabilities):没有档位表
      // 可对。此时种子档位原样用 —— 回落本机档位会显示一个没按目标验证过的值。
      if (draftSeedSelection) return draftSeedSelection.effort;
    }
    // 校准在 calibratedDraftModel 一处完成,effort / fast / 来源都已按它推导 —— 这里
    // 直接用,不再单独算一次(否则又会出现模型与能力参数不同源的分叉)。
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

  // 设备草稿的 Fast 取值:必须落在**最终型号**上。
  //
  // holder 里的 Fast 值属于 holder 那个型号:播种型号被目录里的另一个型号换掉时,那是旧
  // 型号的值 —— 新型号也许压根不支持 Fast,或者它自己的记忆里是关的。照抄旧值会让开关
  // 与建出来的任务都带着旧型号的 Fast 开在新型号上(Codex review #9369)。
  //
  // holder 与显示一致时直接用 holder 的值:用户的开关就落在 holder 里(改 Fast 走
  // handleFastModeChange),按记忆重算会把它抹掉。
  const draftInitialFastMode = useMemo<boolean | 'ultrafast'>(() => {
    if (!usesDeviceCatalog) return false;
    if (deviceLinkInitial?.model === draftInitialModel) {
      return deviceLinkInitial.fastMode ?? false;
    }
    // 型号被换过:按最终型号从被控端记忆重取。读序与 deviceLinkDraftDefaults 一致:
    // 全局模型预设槽(`${agent}:*`)→ 来源槽(`${agent}:${providerId}`)→ 被控端当前选中的
    // 型号沿用它的激活值 / 其它型号用 per-model 记忆。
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

  // holder 同步到显示的那一对(Codex review #9369):播种型号在目标目录里路由不出去、被换成
  // 目录里的另一个型号时,holder 还握着旧型号 —— 改档 / 改 Fast 会把新型号的改动写到旧型号
  // 的远端草稿记忆上,agent-device 草稿也会被 rememberAgentDeviceSelection 再记一次旧型号。
  // 这里把 holder 换成显示的那一对(型号 + 来源 + 档位),holder 与显示从此不再分叉。
  useEffect(() => {
    // holder 同步到显示的那一对(Codex review #9369)
    if (!usesDeviceCatalog || !dlSel) return;
    // 型号和来源都要对上才算「holder 就是显示的那一个」:播种型号还能路由、但只剩**另一个
    // 来源**提供它时(播种来源不再提供该型号),显示与提交都落在那个来源上 —— holder 留在
    // 播种来源会让 effort / Fast 写穿打到不提供该型号的来源上,agent-device 记忆也会留住
    // 旧来源(Codex review #9369)。
    if (dlSel.model === draftInitialModel && dlSel.providerId === chatInitialProviderId) return;
    setDlSel({
      ...dlSel,
      model: draftInitialModel,
      providerId: chatInitialProviderId,
      effort: draftInitialEffort,
      // Fast 也按显示的那一对:holder 里留着旧型号的值,改 Fast 会写穿到旧型号上,新型号
      // 自己的记忆也就丢了(Codex review #9369)。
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

  // Fast 可用判定:本地 + device-link 统一走 resolveFastSupported(共享 per-provider 逻辑,
  // 控制端不另写远程判断;旧被控端回退拍平 caps 见 helper)。判定按**最终**的
  // (型号, 来源)来 —— Fast 是 per-provider 能力,同一个型号 id 在不同来源下结论可能相反;
  // 播种型号不可路由而被换成目录里的别的型号后,按播种那一代算出来的结论就是错的
  // (把目标上有的 Fast 藏掉,或把别家的 true 带过来)(Codex review #9369)。
  const supportsFastMode = useMemo(() => {
    // 本地不能用 chatPrefs.providerId:它常是 null,而 fast 是 per-provider 能力。默认来源
    // 被隐藏 / SSH 排除、模型由另一个来源提供时,这里会去查那个被排除的来源 —— 要么藏掉本
    // 该有的 Fast 开关,要么把 Fast 开在不支持它的来源上。effort / fast 记忆 / 写回都已按
    // effectiveSourceId 推导,只剩这处没跟上(PR #548 review)。
    const providerId = usesDeviceCatalog
      ? resolveDraftFastProviderId(
          dlSel?.providerId,
          draftInitialModel,
          targetSelectableProviders,
          capabilityAgentKind,
          draftInitialProviderId,
        )
      : effectiveSourceId;
    // 本地取**校准后**的模型:fast 能力必须按最终提交的那个模型判定。
    const modelId = usesDeviceCatalog ? draftInitialModel : calibratedDraftModel;
    return resolveFastSupported({
      deviceId: catalogDeviceId,
      deviceProviders,
      localProviders: draftLocalProviders,
      capabilities,
      providerId,
      modelId,
      agentKind: capabilityAgentKind,
      // 档位也要过闸:resolveFastSupported 只在 fastMode === 'ultrafast' 时查
      // supportsUltrafastMode,不把当前档位传进去,一个只支持普通 Fast 的最终来源会放行
      // ultrafast,effectiveFastMode 原样保留、显示与提交都带着不支持的档位(Codex review
      // #9369)。本地路径 draftInitialFastMode 恒为 false,走普通 Fast 分支,行为不变。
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
  // device-link:fast 取**最终型号**的值(型号被换过时按被控端记忆重取,见 draftInitialFastMode),
  // 但再叠一道 per-provider 的 supportsFastMode gate —— 让 per-provider 判定对"显示+发送"都权威,堵住 seed
  // 拍平值在未来分叉下泄漏(seed 函数 deviceLinkDraftDefaults 保持纯/不依赖 ProviderView)。本地走原逻辑。
  const effectiveFastMode = usesDeviceCatalog
    ? supportsFastMode
      ? draftInitialFastMode
      : false
    : supportsFastMode
      ? sshCodexDraftHostId
        ? (sshDraftSelection?.fastMode ?? false)
        : localAlternate?.fast ?? activeRestoredWorkdir?.builtin?.fastMode ?? resolveDraftFast(calibratedDraftModel)
      : false;

  const localModelIssue = !usesDeviceCatalog && !effectiveRemoteHostId &&
    !activePluginEngine && !activePluginModel && !effectiveDisplayModelGroup &&
    (savedDraft.defaultTupleSelectionCustomized || localAlternate || activeRestoredWorkdir?.builtin)
    ? savedDraftModelIssue({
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
  const localModelIssueText = localModelIssue ? t(`ccAgent.draft.savedModel.${localModelIssue}`) : null;

  const effectiveWtEnabledForDraft =
    !wtExistingWorktree && (wtOneOff !== null || (wtEnabled && !wtUseMainOnce));

  // ─── 未发送任务(见 provisionalDraftTask.ts):开始输入就先在本机建出任务；直连时预热 Agent，
  // 清空输入就删掉,发送时直接接着用。只覆盖本机普通项目 / 对话草稿。
  const provisionalDraftArgs = useMemo<ProvisionalDraftCreateArgs | null>(() => {
    if (isDeviceLinkDraft || usesDeviceCatalog || localModelIssue) return null;
    if ((effectiveWtEnabledForDraft && wtConfirmedIneligible !== true) || wtExistingWorktree) return null;
    // 选着插件引擎时不提前建任务(也就不预热内置 Harness)：已建出的那条由下方 effect 删掉，
    // 发送时按插件引擎的路径新建(docs/plans/acp-plugin-bridge.md)。
    if (activePluginEngine) return null;
    const workingDir = effectiveWorkingDir?.trim() || undefined;
    return {
      id: localDraftSessionIdRef.current,
      agentKind: persistedAgentKind,
      model: draftInitialModel,
      effort: draftInitialEffort ?? '',
      permissionMode: chatInitialPermissionMode,
      fastMode: effectiveFastMode,
      planModeEnabled: effectivePlanMode,
      workingDir,
      // Same shape the send path creates with: no project folder = a dialogue task.
      workspaceKind: workingDir === undefined ? 'dialogue' : 'project',
      remoteHostId: workingDir === undefined ? undefined : (effectiveRemoteHostId ?? undefined),
      ...(effectiveAgentDeviceId ? { agentDeviceId: effectiveAgentDeviceId } : {}),
      extraDirs: effectiveExtraDirs,
      writableDirs: effectiveWritableDirs,
      providerId: chatInitialProviderId ?? null,
    };
  }, [
    isDeviceLinkDraft,
    usesDeviceCatalog,
    localModelIssue,
    effectiveWtEnabledForDraft,
    wtExistingWorktree,
    wtConfirmedIneligible,
    activePluginEngine,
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
  /** 已为哪一次建出来的未发送任务做过一次性的初始化(按 key 区分重建)。 */
  const provisionalSeededKeyRef = useRef<string | null>(null);
  const openProvisionalDraftTask = useCallback((leadingSlash?: boolean) => {
    if (window.electronAPI?.hostClientMode && leadingSlash) return;
    const args = provisionalDraftArgsRef.current;
    if (!args || !canOpenProvisionalDraftTask(args)) return;
    void ensureProvisionalDraftTask(args).then((session) => {
      if (!session || provisionalDraftTaskId() !== session.id) return;
      // 每次输入都会走到这里：建出来后只初始化一次，之后只续预热(接收方节流)。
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
      // 路由尚未选号时只保留本地草稿。创建可能跨过用户改选，须在调用预热前复核当前选择，
      // 包括草稿 store 已更新但组件还没重新渲染的间隙。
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
      // 粘贴图片 / 开始语音时输入框可能还是空的:给语音留出时间,之后仍为空再删掉。
      if (!getComposerDraftPresence(NEW_MAKER_DRAFT_KEY)) armProvisionalEmptyCheck(60_000);
    });
  }, [armProvisionalEmptyCheck, refreshProvisionalTitle]);
  // 草稿里影响任务本身的设置变了:按新设置重建(不再适合提前建任务就删掉)。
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
  // 收藏锚点的失效兜底:选中一条收藏后,如果草稿的 (模型, 来源) 又被别的路径改掉(引擎
  // 不可用 coerce、模型校准、浮层里换来源…)，面板会用当前收藏与草稿完整配置比对，
  // 不一致就回落模型行。深度 / Fast 直接读实时值，不在锚点里复制第二份快照。
  // 不做「不符就删槽」的 effect：目录 / 远端 seed 未到时的短暂失配不能抹掉历史选择。
  // 收藏修改不会自动覆盖旧草稿；显式选普通模型行时才清掉该锚点。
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
      restoredWorkdirChoice: WorkdirModelChoice,
    ): RestoredWorkdirDraftState => {
      if (restoredWorkdirChoice.kind === 'builtin') {
        const { kind: _kind, ...builtin } = restoredWorkdirChoice;
        return {
          ownerGeneration: dataOwnerGeneration,
          workdirKey,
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
                  ...(restoredWorkdirChoice.pluginEngine.effort
                    ? { effort: restoredWorkdirChoice.pluginEngine.effort }
                    : {}),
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
        kind: 'plugin-engine',
        pluginEngine: {
          providerId: restoredWorkdirChoice.pluginEngine.providerId,
          modelId: restoredWorkdirChoice.pluginEngine.modelId,
          ...(isPluginEnginePermissionModeId(carriedPermission)
            ? { permissionMode: carriedPermission }
            : {}),
          ...(restoredWorkdirChoice.pluginEngine.effort
            ? { effort: restoredWorkdirChoice.pluginEngine.effort }
            : {}),
        },
        pluginModel: null,
        modelGroup: null,
      };
    },
    [dataOwnerGeneration, workdirModelSelectabilityContext],
  );

  const prepareLocalWorkdirModelRestore = useCallback(
    (
      req: { deviceId: string | null; remoteHostId?: string | null; workingDir: string | null },
      flags: { deviceChanged: boolean; workingDirChanged: boolean },
    ): { draftFields: Partial<NewMakerDraft>; afterPatch?: () => void } => {
      if (!flags.deviceChanged && !flags.workingDirChanged) {
        clearPendingLocalWorkdirModelRestore({ keepRestoredOverlay: true });
        return { draftFields: {} };
      }
      clearPendingLocalWorkdirModelRestore({ keepRestoredOverlay: true });
      const shouldRestoreLocalWorkdirModel =
        !flags.deviceChanged &&
        flags.workingDirChanged &&
        !req.deviceId &&
        !req.remoteHostId &&
        req.workingDir != null &&
        !effectiveAgentDeviceId;
      const savedWorkdirChoice = shouldRestoreLocalWorkdirModel
        ? getWorkdirModelChoice(req.workingDir)
        : null;
      const workdirKey = req.workingDir ? normalizeWorkdirMemoryKey(req.workingDir) : null;
      if (!savedWorkdirChoice || !workdirKey) {
        return {
          draftFields: {},
          afterPatch: () => setRestoredWorkdirModel(null),
        };
      }
      const status = evaluateWorkdirModelChoiceSelectability(
        savedWorkdirChoice,
        workdirModelSelectabilityContext,
      );
      if (status === 'loading') {
        pendingWorkdirRestoreRef.current = {
          workdirKey,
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
      const restored = buildRestoredWorkdirChoicePlan(workdirKey, savedWorkdirChoice);
      return {
        draftFields: {},
        afterPatch: () => setRestoredWorkdirModel(restored),
      };
    },
    [
      clearPendingLocalWorkdirModelRestore,
      effectiveAgentDeviceId,
      workdirModelSelectabilityContext,
      shownModelSignature,
      setAlternateModel,
      buildRestoredWorkdirChoicePlan,
      setRestoredWorkdirModel,
    ],
  );

  // 目录切换时若插件模型/插件引擎/模型组/供应商仍在异步加载，待加载就绪后在目录、账号未变且用户未手动改选时补做恢复。
  useEffect(() => {
    const pending = pendingWorkdirRestoreRef.current;
    if (!pending) return;
    const currentKey =
      !isDeviceLinkDraft && !effectiveRemoteHostId && !effectiveAgentDeviceId
        ? normalizeWorkdirMemoryKey(effectiveWorkingDir)
        : null;
    if (
      !currentKey ||
      currentKey !== pending.workdirKey ||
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
    setRestoredWorkdirModel(buildRestoredWorkdirChoicePlan(pending.workdirKey, pending.choice));
  }, [
    isDeviceLinkDraft,
    effectiveRemoteHostId,
    effectiveAgentDeviceId,
    effectiveWorkingDir,
    dataOwnerGeneration,
    workdirModelSelectabilityContext,
    shownModelSignature,
    setAlternateModel,
    buildRestoredWorkdirChoicePlan,
    setRestoredWorkdirModel,
  ]);

  // 仅当切换本机工作目录自动恢复记忆模型且胶囊实际显示的模型配置发生变化时，触发一次性描边轻提示。
  useEffect(() => {
    const before = dirPickBeforeSignatureRef.current;
    if (before === null) return;
    dirPickBeforeSignatureRef.current = null;
    if (shownModelSignature !== before) {
      setModelChangeCue((value) => value + 1);
    }
  }, [shownModelSignature, effectiveWorkingDir]);

  /**
   * 草稿锚点 → 会话锚点的**延续**(Chris 2026-08-19):草稿里选了收藏第 3 条、发出去建会话,
   * 会话侧的面板必须还勾在那一条上,否则「刚发完第一条消息,打开选单焦点又跑回模型行」——
   * 与本次要修的草稿侧症状是同一个,只是换了个时刻发生。
   *
   * 只在**有显式来源**时延续:会话侧的锚点校验拿
   * `sessionFavoriteAnchor.providerId === activeProviderId` 比,而跟随默认路由的会话
   * activeProviderId 为 null,与任何显式来源都不相等 —— 那种锚点存下去永远打不上勾,不如不存。
   * 模型也必须与本次真正提交的那一个逐字相等(各建会话路径提交的 model 未必等于
   * draftInitialModel,如 SSH 分支会另行解析)。
   */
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
      // (wire id, 来源) 都必须与**本次实际提交值**逐字相等(2026-08-19 review P1:来源也是
      // 锚点身份 —— 提交前的校准 / 重路由把来源换掉时,收藏副本描述的已不是提交出去的那份)。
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

  /**
   * 把草稿转移到一个新的运行目标(设备 + 工作区)——**四条路径唯一的转移动作**。
   *
   * ## 为什么必须收成一个动作
   *
   * 「当前目标设备」这一个语义原先摊在 9 处平行状态里:draft store 的两个字段、dlSel、
   * remoteDraftState、dlSeedKeyRef、skipDefaultsRefetchRef、三个无 TTL 的设备快照缓存、
   * mirror scope、worktree 三态、以及草稿正文里那些绑着路径的 chip 与附件。而「换设备」这件事
   * 被实现了四遍:设备 pill、设备域浏览器选项目、工作区 picker、所选设备失效后的自动回落。
   *
   * 4 条路径 × 9 处状态 = 一张需要人工两两对齐的矩阵。#807 的 review 里有约十轮就是在补这张矩阵里
   * 的某一格:切设备漏清 worktree 三态、同机换项目误把运行配置打回默认、指向被控设备前忘了作废
   * 它的能力快照、回落到本机时两样清理都漏、picker 换项目不作废 worktree……每次都是同一件事只做了
   * 一部分,而且**漏掉一格不会有任何编译或测试信号**。
   *
   * 所以这里把副作用从「走了哪条路径」的函数改写成「**什么变了**」的函数:调用方只声明目标,
   * 每一处连带状态各自绑住它真正依赖的那一半。矩阵因此消失 —— 新增第五条路径时不需要重新对齐 9 格,
   * 它自动就是对的。
   *
   * ## 每处状态绑在哪一半上(这就是全部规则)
   *
   *   · file/dir/agent chip —— 绑 **workingDir**，设备或项目任一变化都剥；伙伴 chip 只在换设备时剥；
   *   · 路径型附件 —— 绑 **设备**(存绝对路径),同机换项目仍有效,不动;
   *   · 能力 / 供应商 / Git safety 快照 —— 绑**目标设备**,指过去之前一律作废(无 TTL,只在设备
   *     下线才 evict,那台机器在线期间装了新模型 / 断了供应商,控制端不会知道);
   *   · 远程运行配置(dlSel + remoteDraftState + seedKey)—— 绑**设备**;换机重种,同机保留但要按
   *     新能力重校(被控端可能刚删掉用户选中的模型);
   *   · worktree 三态 —— 绑 **(设备, 项目)** 二元组,等于绑 repo,任一变化都作废;
   *   · extraDirs —— 换设备失效(路径属于上一台),或进入「对话」时清零(那是单次授权、不是偏好)。
   *
   * ## 与收敛前的两处行为差异(都是修正,不是回归)
   *
   *   ① 同机从项目 X 换到项目 Y 现在**会**剥 mention chip。chip 存的是项目相对路径,换项目就是换
   *      解析基准(Codex review 第 29 轮)。
   *   ② 在浏览器里重选**当前正在用的同一个项目**不再关掉 worktree 开关。「只在真的变了时才重置」
   *      这条早先只补进了工作区 picker,浏览器那条路径漏了;统一之后两条都对。
   */
  const applyDraftTarget = useCallback(
    (req: DraftTargetRequest) => {
      const deviceChanged = !isSameNewMakerDevice(req.deviceId, {
        deviceLinkDeviceId: effectiveDeviceLinkDeviceId,
        remoteHostId: effectiveRemoteHostId,
      }, req.remoteHostId);
      const workingDirChanged = req.workingDir !== draft.workingDir;

      // 项目引用绑定目录，伙伴引用绑定电脑；控制端附件由出站上传层搬运，切换设备时保留。
      if (deviceChanged || workingDirChanged) stripProjectRelativeMentions(deviceChanged);

      // 作废那三个无 TTL 快照 —— 但**不是**「指向设备就做」(Codex review 第 30 轮 P1,我上一轮
      // 收敛时写错的条件)。evict 不是幂等清理,而是一次**有副作用的状态转移**:它 notify
      // `{ status: 'loading' }` 让已挂载的 hook 立刻进入加载态,必须有配对的 fetch 才能收敛。
      // 而 useAgentCapabilities / useDeviceProviders 的 effect deps 是 `[agentKind, deviceId]`,
      // **不含项目** —— 于是同一台设备上换个项目时 evict 之后没有任何东西会去重拉:
      // capabilitiesLoading 永久为真,send / goal 的三重 gate 永久拒绝创建,用户必须切设备或
      // 重进路由才能恢复。这是功能完全阻塞。
      //
      // 正确的触发条件是「指向一台**新**设备」,或「用户主动重新验证了这台设备」——
      // 后者恰好等价于 remoteSnapshot 存在:只有设备域浏览器那条路径会带它,而它为了验证可达
      // 本来就 inline 拉过新的 capabilities / defaults,并在本动作之后紧接着 prefetch 补回 hook 缓存。
      // 换项目本身不改变那台设备的能力目录,所以工作区 picker 这条路径不该 evict。
      if (deviceChanged) {
        setRemoteDraftPluginEngine(null);
        setRemoteDraftModelGroup(null);
      }
      if (req.deviceId && req.remoteSnapshot) {
        // 仅刷新目标主机自己的直接目录快照，不级联驱逐它代读的共享模型 / 其他电脑目录。
        // 普通切设备保留已预热的 capabilities/providers 缓存（断线/重连与远端变更推送已自动驱逐），
        // 避免每次切回同一台电脑都重新走加载态。
        evictDeviceCapabilities(req.deviceId, { directOnly: true });
        evictDeviceProviders(req.deviceId, { directOnly: true });
      }
      if (req.deviceId && (deviceChanged || req.remoteSnapshot)) {
        evictDeviceGitSafetySettings(req.deviceId);
      }

      // 远程运行配置。给了 snapshot 就当场定;没给且换了设备就打回未加载,由 seed effect 接手 ——
      // 不打回的话 seed effect 会拿**上一台**的 capabilities + defaults 种下 dlSel 并把新设备记成
      // 「已 seed」,等新设备真正的值到达时 seedKey 又把重种挡掉,于是向新设备提交上一台的配置。
      if (req.remoteSnapshot && !deviceChanged && effectiveAgentDeviceId) {
        // 同一台被控电脑重新验证,但 Agent 在另一台电脑运行:草稿的模型属于那台的目录,被控电脑
        // 的能力快照校准不了它(store 也不会清掉那台的选择)。只刷新被控电脑的草稿值。
        if (req.deviceId) {
          const confirmed = getRemoteDraftEngineConfirmation(req.deviceId, req.remoteSnapshot.defaults);
          confirmedEngineRef.current = confirmed;
          setConfirmedEngine(confirmed);
          rememberRemoteDraftDefaults(req.deviceId, capabilityAgentKind, req.remoteSnapshot.defaults, wtPreferenceTransactionRef.current);
        }
        setRemoteDraftState({ status: 'ready', value: req.remoteSnapshot.defaults });
      } else if (req.remoteSnapshot) {
        const {
          capabilities: freshCaps,
          defaults: freshDefaults,
          providers: freshProviders,
        } = req.remoteSnapshot;
        // Use the target device's inline catalog, not the previous render's providers.
        // Switching task devices also clears the previous separate-Agent selection;
        // same-device refreshes that retain a separate Agent are handled above.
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
          // deviceId 变化会让 defaults effect 重跑;我们已经 inline 拉过了,跳过那一次避免覆盖。
          skipDefaultsRefetchRef.current = true;
        } else {
          // 同机:保留用户已选的 model / provider / effort / permission,但必须拿 freshCaps 重校一遍 ——
          // 上面刚把 seedKey 记成「已 seed」,后续 capabilities 更新不会再重种,失效值会一直留着:
          // 发送被 gate 拦住变成「点了没反应」,建目标更糟,会把失效值直接提交给被控端。
          // 复用 resolveDeviceLinkDraftDefaults(不另写 clamp):把用户当前选择塞进 remoteDraft 槽,
          // 它本就是「按 caps 校准一组值」,仍合法的原样保留、失效的按目标模型能力回落。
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
        if (req.deviceId) {
          const confirmed = getRemoteDraftEngineConfirmation(req.deviceId, freshDefaults);
          confirmedEngineRef.current = confirmed;
          setConfirmedEngine(confirmed);
          rememberRemoteDraftDefaults(req.deviceId, capabilityAgentKind, freshDefaults, wtPreferenceTransactionRef.current);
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

      // worktree 三态 = 上一个 repo 的描述:baseRepo 由 detect-cwd 异步回填(远程还要走隧道往返),
      // 这个窗口内发送会把 worktree 建到上一个 repo 里;sourceBranch 只在为空时才自动填充,用户在
      // X 上显式选过的分支会一直跟到 Y —— Y 上不存在就报错,恰好存在就在一条毫不相关的分支上开工。
      if (deviceChanged || workingDirChanged) {
        // worktreeEnabled is the user's working-device preference, not repo metadata.
        // Keep it across target changes; only invalidate the probed repository/branch.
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
        // A checkbox write belongs to the previous work device. Invalidate its
        // renderer completion before the next device's mirror is seeded.
        wtPreferenceWriteSeqRef.current += 1;
        wtPreferenceSavingRef.current = false;
        setWtPreferenceSaving(false);
      }

      const localWorkdirRestore = prepareLocalWorkdirModelRestore(req, {
        deviceChanged,
        workingDirChanged,
      });

      patchDraft({
        // 设备字段**必须显式带上**:store 的不变量是「改 workingDir 又不带设备字段就清设备」
        // (防本地项目被误当远程),不带就会在换项目时把设备悄悄清回本机。
        deviceLinkDeviceId: req.deviceId,
        deviceLinkDeviceName: req.deviceName,
        workingDir: req.workingDir,
        explicitNoProject: req.workingDir == null && req.explicitNoProject === true,
        // device-link 与 SSH 互斥。
        remoteHostId: req.remoteHostId ?? null,
        // 换设备 → 上一台的路径全失效;进「对话」→ 单次授权不该跨上下文延续。
        // 同机换项目时不传(store 保持原值):那些目录在这台机器上仍然有效。
        ...(deviceChanged || req.workingDir == null ? { extraDirs: [], writableDirs: [] } : {}),
        ...localWorkdirRestore.draftFields,
      });

      localWorkdirRestore.afterPatch?.();
    },
    [
      effectiveDeviceLinkDeviceId,
      effectiveRemoteHostId,
      draft.workingDir,
      capabilityAgentKind,
      stripProjectRelativeMentions,
      prepareLocalWorkdirModelRestore,
    ],
  );

  // 预热备用窗口 / 刚切账号首帧挂载前先同步 localStorage 中的最新草稿偏好，避免首帧闪旧模型或旧设置。
  useLayoutEffect(() => {
    rebaseDraftFromStorage();
  }, [dataOwnerId]);

  // 尚无创建记录时，通用新建继承当前任务电脑；“对话”分组还可能在 /cc-agent/new 已经打开时再次导航。
  // 目标因此随 location.state 交给本页消费，而不是让侧栏直接 patch device 字段；无论首次进入
  // 还是重复导航，local ↔ remote / remote A ↔ B / 项目 → 对话都统一经过 applyDraftTarget，
  // mention、路径型附件、远程运行配置和 worktree 三态才不会绕过集中迁移。
  useLayoutEffect(() => {
    if (
      !dialogueTargetRequest ||
      handledDialogueTargetRequestRef.current === dialogueTargetRequest.requestId
    ) {
      return;
    }
    handledDialogueTargetRequestRef.current = dialogueTargetRequest.requestId;
    // 另起新建时只丢本机替代模型；远程替代与正常选的远程模型一样沿用(见 alternateDraftModel)。
    if (!alternateModel?.agentDevice) setAlternateModel(null);
    // 同路由的对话目标是比在途目录恢复更新的用户选择。先推进同一 sequence owner，
    // 让旧 restore completion 只能释放锁，不能把目录重新写回草稿。
    modePickerSelectionSeqRef.current += 1;
    const currentDraft = getDraft();
    const sameDevice = isSameNewMakerDevice(dialogueTargetRequest.deviceId, currentDraft);
    const isGenericPrompt =
      (location.state as { workspacePrompt?: string } | null)?.workspacePrompt === 'generic';
    const defaultDir = isGenericPrompt
      ? dialogueTargetRequest.deviceId === null
        ? getDefaultNewTaskWorkingDir(dataOwnerId)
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
      applyDraftTarget({
        deviceId: dialogueTargetRequest.deviceId,
        deviceName: dialogueTargetRequest.deviceName,
        workingDir: defaultDir,
        explicitNoProject: explicitDialogue || preserveRemoteExplicitNoProject,
      });
    } else if (
      defaultDir && shouldPrefillDefaultNewTaskWorkingDir(location.state, currentDraft)
    ) {
      applyDraftTarget({ deviceId: null, deviceName: null, workingDir: defaultDir });
    }
    navigate(`${location.pathname}${location.search}${location.hash}`, {
      replace: true,
      state: consumeNewMakerDialogueTargetRequest(location.state),
    });
  }, [applyDraftTarget, dataOwnerId, dialogueTargetRequest, location, navigate]);

  // Apply the last creation only for an explicit generic action. Consume it before another edit.
  useLayoutEffect(() => {
    if (!dataOwnerId || dialogueTargetRequest) return;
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
        applyDraftTarget({ ...workspace, explicitNoProject: workspace.workingDir === null });
      }
      const { restoreLastCreatedWorkspace: _consumed, ...state } = location.state;
      navigate(`${location.pathname}${location.search}${location.hash}`, { replace: true, state });
      return;
    }
    const defaultDir = getDefaultNewTaskWorkingDir(dataOwnerId);
    if (defaultDir && shouldPrefillDefaultNewTaskWorkingDir(location.state, getDraft())) {
      applyDraftTarget({ deviceId: null, deviceName: null, workingDir: defaultDir });
    }
  }, [applyDraftTarget, dataOwnerId, dialogueTargetRequest, location, navigate]);

  // 弹窗确认添加后的落点:SSH 立即建会话 + navigate;device-link 把当前草稿指向被控端项目,
  // 首条消息发出时走既有 create-on-send 链路(见下方 isDeviceLinkDraft 分支)。
  const handleRemoteProjectAdded = useCallback(
    async (target: RemoteProjectTarget) => {
      // vendor 由外层 VendorSegmentedSwitcher (draft.vendor) 单一决策 —— dialog 不再让用户选。
      const draftVendor: 'cc' | 'codex' | 'pi' = normalizeDbAgentKind(draft.vendor);

      if (target.kind === 'device-link') {
        // device-link:**不**像 SSH 立即建会话(会在被控端留空会话)。改为把当前草稿指向该被控
        // 设备项目,用户发首条消息时走既有 device-link create-on-send 链路(与侧边栏「+新建」同款,
        // 见本文件下方 isDeviceLinkDraft 分支)。我们已在 /cc-agent/new,无需 navigate。
        //
        // 打开远程草稿前先驱逐该设备的能力 / 供应商 / Git safety 缓存:这些是「订阅时拉一次、
        // 无 TTL、只在设备下线才 evict」的快照,被控端在线期间改了模型目录或 Rewind safety
        // 设置控制端不会自动刷新。evict 后显式 prefetch:若选的是同一 deviceId,hook 的
        // useEffect 不会因 deps 不变重跑 fetch,只有 subscriber 通知路径能送达新数据。
        // 验证设备可达:直接 invoke 能力 + 供应商(不走 swallow 的 prefetch)。
        // 失败 throw → dialog 留 open,不破坏当前草稿状态。
        const [freshCaps, freshProviderPayload] = await Promise.all([
          window.electronAPI.deviceLink.invoke(target.deviceId, 'maker:get-capabilities', [
            capabilityAgentKind,
          ]) as Promise<AgentCapabilities>,
          window.electronAPI.deviceLink.invoke(target.deviceId, 'maker:provider:list', []),
        ]);
        const freshProviders = parseDeviceProvidersPayload(freshProviderPayload).providers;
        // 只有旧版被控端明确不支持 defaults channel 时才回落 capabilities 默认；网络失败
        // 仍然是连接失败，必须让 dialog 保持打开，不能把 null 当成权威空配置。
        const freshDefaults = await window.electronAPI.deviceLink
          .invoke(target.deviceId, 'maker:get-new-maker-defaults', [capabilityAgentKind])
          .then((v) => (v as RemoteDraftDefaults | null) ?? null)
          .catch((error) => {
            if (extractIpcError(error)?.code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED') return null;
            throw error;
          });
        // 设备验证通过(direct invoke 成功)。转移只声明目标 —— 该清什么、该保留什么由
        // applyDraftTarget 按「设备变了还是项目变了」推导(它也负责作废该设备的三个无 TTL 快照,
        // 所以这一步必须排在下面的 prefetch 之前,否则刚 prefetch 的数据又被 evict 掉)。
        // 设备域的浏览器会预选当前设备,所以这条路径同时承担「换机器」与「同机换项目」两件事,
        // 而两者的差异现在完全由那个动作内部处理,这里不再各自判断。
        rememberDeviceTaskWorkspace(dataOwnerId, target.deviceId, {
          remoteHostId: null,
          workingDir: target.path,
        });
        applyDraftTarget({
          deviceId: target.deviceId,
          deviceName: target.deviceName,
          workingDir: target.path,
          // 上面为验证可达已经 inline 拉过 capabilities / providers / defaults,直接交给转移动作当场 seed /
          // 重校,省掉一次隧道往返;它同时会置 skip flag,避免 effect 再拉一次把值覆盖回去。
          remoteSnapshot: {
            capabilities: freshCaps,
            defaults: freshDefaults,
            providers: freshProviders,
          },
        });
        recordRecentDeviceUsage(dataOwnerId, target.deviceId);
        // prefetch 补回 hook 缓存:选的是**同一** deviceId 时 hook 的 effect 不会因 deps 变化重跑,
        // 只有 subscriber 通知路径能送达新数据。即使 prefetch 内部 swallow error,send / goal 的
        // capabilitiesLoading / deviceProvidersLoading gate 也会阻止在 hook 尚未就绪时发送。
        // gitSafety 一并补(第 32 轮):它的 evict 不 notify loading、不会卡住发送,但 effect deps
        // 同样是 `[deviceId]`,同设备不会自动重拉 —— 少这一个会让 Codex Rewind 入口一直隐藏。
        await Promise.all([
          prefetchDeviceCapabilities(target.deviceId),
          prefetchDeviceProviders(target.deviceId),
          prefetchDeviceGitSafetySettings(target.deviceId),
        ]);
        return;
      }

      // 轮 35 CRITICAL 移除:Pi 已支持 SSH 远端(pi-manager daemon + SshPiTransport,
      // startSession 全量支持 remoteHostId)。此前的「Pi 本地专属」fail-closed
      // 守卫与 dialog 的 SSH 过滤是过时逻辑 —— 后端早已装配 getRemotePiTransport
      // 等全套钩子, 守卫只会阻止用户创建远端 Pi 会话。远端不支持的子能力
      // (如 fork) 由各自入口 fail-closed, 不在会话创建层面整体拦截。

      // SSH:lazy-create(workspaceKind='project',第一条消息发出时 agent 进程才真正起),
      // 立即建会话记录并 navigate 过去。建会话约定与本文件其它 createSession 路径一致
      // (createSession + makerChatStore.setSessionRuntime + navigate)。
      //
      // Codex reads the selected SSH host; other harnesses retain their existing routing.
      const sshOwner = getDataOwnerGeneration();
      const selection = await loadSshSessionModelSelection(target.hostId, {
        providers: localProviders,
        loading: localProvidersLoading,
        loadFailed: localProvidersLoadFailed,
        agentKind: capabilityAgentKind,
        preferred: {
          model: draftInitialModel,
          providerId: chatInitialProviderId,
          ...(draftInitialEffort !== null ? { effort: draftInitialEffort } : {}),
          fastMode: effectiveFastMode,
        },
        getPresetEffort: getProviderModelEffort,
      });
      if (!isDataOwnerGenerationCurrent(sshOwner)) return;
      if (!selection.ok) {
        throw new SshModelSelectionError(selection.reason);
      }
      const {
        model: sshModel, providerId: sshProviderId, effort: sshEffort, fastMode: sshFastMode,
      } = selection;
      try {
        const newSession = await createSession({
          agentKind: draftVendor,
          workingDir: target.path,
          workspaceKind: 'project',
          permissionMode: chatInitialPermissionMode,
          model: sshModel,
          effort: sshEffort ?? '',
          fastMode: sshFastMode,
          planModeEnabled: effectivePlanMode,
          remoteHostId: target.hostId,
          providerId: sshProviderId,
          extraDirs: [],
          writableDirs: [],
        });
        if (!newSession) {
          throw new Error('createSession returned null');
        }
        // 草稿里选中的那条收藏跟着会话走(见 carryDraftFavoriteAnchorToSession)。
        rememberCreatedTaskWorkspace(sshOwner.dataOwnerId, {
          deviceId: null, deviceName: null, remoteHostId: target.hostId, workingDir: target.path,
        });
        carryDraftFavoriteAnchorToSession(newSession.id, draftVendor, sshModel, sshProviderId);
        if (effectivePlanMode) patchVendorPrefs(draftVendor, { planMode: false });
        makerChatStore.setSessionRuntime(newSession.id, {
          agentKind: dbToMakerAgentKind(draftVendor),
          fastMode: sshFastMode,
          planModeEnabled: effectivePlanMode,
          remoteHostId: target.hostId,
        });
        // 把草稿页已输入的文本/附件移交到新会话,避免 navigate 后丢失。
        // rehomeDraftAttachments 把 base64 和 xdt-image://__new_maker_draft__/ 迁移到
        // 新 session 的 image cache,避免持久化孤立引用。browserComments 的 screenshot
        // 也是 AttachedFile,同样需要 rehome。
        const existingDraft = getComposerDraft(NEW_MAKER_DRAFT_KEY);
        if (existingDraft) {
          // SSH agent 无法读取控制端本地文件;只保留 image 类附件(可 rehome 到 cache URL),
          // 丢弃 path-based 非 image 附件(PDF / text 等)。
          const imageOnly = existingDraft.attachments.filter((f) => f.category === 'image');
          cleanupStagedChatAttachmentFiles(
            existingDraft.attachments.filter((attachment) => attachment.category !== 'image'),
          );
          const rehomedAttachments = await rehomeDraftAttachments(imageOnly, newSession.id);
          const rehomedComments = await rehomeDraftBrowserComments(
            existingDraft.browserComments,
            newSession.id,
          );
          // SSH 环境无法解析原电脑的文件、agent 和伙伴引用。
          const strippedText = existingDraft.text
            ? stripLocalMentionChips(existingDraft.text, true)
            : existingDraft.text;
          saveComposerDraft(newSession.id, {
            ...existingDraft,
            text: strippedText,
            attachments: rehomedAttachments ?? [],
            browserComments: rehomedComments,
          });
          clearComposerDraftAndNotify(NEW_MAKER_DRAFT_KEY);
          attachmentState.clearFiles();
        }
        setAlternateModel(null);
        resetDraftWorkspaceAfterSend();
        // F-COLLAB: draft 阶段开了协同模式 → 与 send/goal 路径同口径,
        // createSession 后立刻 enableOrca 拉起 Worker;失败 toast 但保留
        // Lead 会话继续 navigate (用户可继续单 session, 不阻断)。
        let orcaWorkersRevealState: { focusWorkerSessionId: string } | null = null;
        if (effectiveCollab.enabled && effectiveCollab.worker !== 'acp') {
          try {
            const result = await window.electronAPI.maker.enableOrca(
              newSession.id,
              draftEnableOrcaOptions(effectiveCollab, localProviders, !localProvidersLoading),
            );
            orcaWorkersRevealState = { focusWorkerSessionId: result.workerSessionId };
          } catch (err) {
            log.error('[add remote project] enableOrca failed (continuing as single session)', err);
            toast.error(
              getCollaborationStartErrorMessage(err, t, { continueAsSingleSession: true }),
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
      localProviders,
      localProvidersLoading,
      localProvidersLoadFailed,
      effectiveCollab,
      capabilityAgentKind,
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

  // ─── 切 vendor ──────────────────────────────────────────────────────
  // 当前 vendor 的 prefs 已由 patchActivePrefs 同步进草稿；这里只切到新 vendor。
  // ChatInput 的 initial* 由父级传入,vendor 切换后 ChatInput 重新 mount(key 变化)
  // 自动 pickup 新 vendor 的 lastByVendor 值。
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

  // 当前草稿选中的 vendor 变为不可用(如 Pi 未注册 / 被控端无 Pi)时,coerce 到首个可用来源
  // (优先 cc),避免 tablist 卡在被隐藏段、且防止创建出注定 requireAgent 报错的会话。
  // 只在已加载可用性后收敛;fallback 一定可见,收敛一次即稳定(switchVendor 同值早返,不成环)。
  useEffect(() => {
    if (!availableAgentsLoaded || localAlternate || activeRestoredWorkdir) return;
    fallbackUnavailableVendor(availableVendors, {
      // 直连 SSH 读到的仍是本机注册列表，短暂缺项时保留用户手选的引擎。
      differentCatalog: usesDeviceCatalog,
    });
  }, [availableAgentsLoaded, availableVendors, usesDeviceCatalog, localAlternate, activeRestoredWorkdir]);

  // ─── 用户在 ChatInput 改 model/effort/permission 后,落进当前 vendor 的 prefs ──
  // 权限 / 计划模式不是默认模型 tuple：按界面 Harness 的槽写，但不改变 storage 中最新
  // Harness。这样旧窗口的无关字段写入只 rebase，不会反向改掉另一窗口刚恢复的推荐。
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
      // draft.vendor 是用户触发控件时眼前的 Harness，必须作为这次操作的明确意图带进
      // store。另一个 renderer 可能已切换持久 tuple；先 rebase 并切回意图 Harness，
      // 再按显式槽写入，避免把 cc 控件的值静默落进 Pi。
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
        // 换模型 = 明确选了模型(与本机草稿 modelChosenByVendor 同口径):来源随之钉住。
        dlExplicitChoiceRef.current = true;
        if (localAlternate) patchActiveTuplePrefs({ model: newModelId });
        // 远程草稿:只改 dlSel,绝不写本地 newMakerDraft。capabilities 未就绪时退化为仅换 model。
        if (!capabilities) {
          setDlSel((prev) => (prev ? { ...prev, model: newModelId } : prev));
          return;
        }
        // 切到 newModelId:从被控端整张草稿(含 per-model 记忆 effort/fastModeByModel)按目标模型解析,
        // 即「还原被控端为该模型记的 effort/fast」,而非沿用上一个模型 / capabilities 默认。
        // permission/source 非按模型记 → 保留草稿里的当前选择(prev),不被切模型重置。
        const resolved = resolveDeviceLinkDraftDefaults(
          capabilities,
          deviceDraftDefaults,
          newModelId,
          capabilityAgentKind,
          agentCatalogProviders,
          catalogDeviceId,
        );
        setDlSel((prev) => ({
          ...resolved,
          permissionMode: prev?.permissionMode,
          providerId: prev?.providerId ?? null,
        }));
        // 托管云实例的新建任务记忆跟随这次换模型;其它电脑只改控制端草稿。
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
      // 本地草稿的 Fast 直接由「新 model + 全局预设 + 来源能力」派生,patch 后同步收敛,
      // 不再维护一份可能与其它对话更新脱节的本地 state。
    },
    [
      sshCodexDraftHostId,
      patchSshDraftSelection,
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
        setDlSel((prev) => (prev ? { ...prev, fastMode: enabled } : prev));
        if (localAlternate) setAlternateModel({ ...localAlternate, fast: enabled });
        pushActiveDraftPref({ fast: enabled }); // 选中模型 fast 写穿被控端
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
      markDefaultTupleCustomized(false);
      // Fast 也是当前可见模型组合的显式意图；旧窗口必须先从持久化的新 Harness
      // 切回用户眼前的 Harness，再写该界面的 provider/model 记忆。
      switchVendor(draft.vendor);
      // 权威库:per-(agent, 来源, 模型),与 resolveDraftFast 的读源对齐(ModelSelector 的 Edit 面板
      // 对选中模型也会写这一份;此处显式写一遍,使 onFastModeChange 走任何路径都自洽、不依赖选择器侧写)。
      // 写入键必须与 effectiveFastMode 的读取键同源:两者都用**校准后**的模型。若这里仍写
      // chatPrefs.model,种子默认被校准后用户切 fast 会写到一个当前根本没在用的模型上 ——
      // 开关看着没生效,旧模型却被静默改了偏好(PR #548 review)。
      if (effectiveSourceId) {
        setProviderModelFast(capabilityAgentKind, effectiveSourceId, calibratedDraftModel, enabled);
      }
      // per-model 旧库:保留为兜底(retire 计划单列),写入维持向后兼容。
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
      usesDeviceCatalog,
      draft.vendor,
      calibratedDraftModel,
      supportsFastMode,
      localAlternate,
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
        setDlSel((prev) => (prev ? { ...prev, effort: newEffort } : prev));
        if (localAlternate) patchActiveTuplePrefs({ effort: newEffort });
        pushActiveDraftPref({ effort: newEffort }); // 选中模型 effort 写穿被控端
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
  // ChatInput 内部决策完 newEffort 时回写这里, 让"每个 modelId 上次的 effort"
  // 跨 ChatInput 实例 / 跨重启保留 (修复: New Maker 先选 Haiku 发完, 再 New Maker
  // 切回 Opus 4.7 默认 Effort 退化成 Low 的问题)。device-link 不写本地 per-model 记忆。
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
        if (activePluginEngine && dlPluginEngine && effectiveDeviceLinkDeviceId) {
          setRemoteDraftPluginEngine((prev) => ({
            deviceId: effectiveDeviceLinkDeviceId,
            manual: prev?.deviceId === effectiveDeviceLinkDeviceId ? prev.manual : true,
            selection: {
              ...dlPluginEngine,
              permissionMode: pluginEnginePermissionMode(newMode, activePluginEngine.engine),
            },
          }));
          setDlSel((prev) => (prev ? { ...prev, permissionMode: newMode } : prev));
          return;
        }
        dlRuntimeTouchedRef.current = true;
        setDlSel((prev) => (prev ? { ...prev, permissionMode: newMode } : prev));
        return;
      }
      // 新建任务的权限选择跨内置 Harness 与插件引擎统一记住：
      // 无论当前选着内置模型还是插件引擎，切换其他 Harness / 插件模型时都沿用这次选择。
      setDraftPermissionOverride(NEW_MAKER_DRAFT_KEY, newMode);
      setDraftPermissionMode(newMode);
    },
    [isDeviceLinkDraft, activePluginEngine, dlPluginEngine, effectiveDeviceLinkDeviceId, NEW_MAKER_DRAFT_KEY],
  );
  // 计划模式草稿开关:写当前 vendor prefs(发送建会话时经 planModeEnabled 落库)。
  // 远程草稿随创建参数提交，不修改被控端的新建默认值。
  const handlePlanModeChange = useCallback(
    (enabled: boolean) => {
      if (isDeviceLinkDraft) {
        setRemoteDraftPlan({ key: remotePlanKey, enabled });
        return;
      }
      patchActivePrefs({ planMode: enabled });
    },
    [isDeviceLinkDraft, remotePlanKey, patchActivePrefs],
  );
  // 用户在草稿里切来源 → 记进当前 vendor 的 prefs(切 vendor / 重启后由 initialProviderId 回填,
  // 发送时也以此为准)。null = 清除显式选择,回落默认路由。与 model/effort 同口径。
  // device-link 远程草稿:只改 dlSel(临时),不写本地 prefs。
  const handleProviderDidChange = useCallback(
    (newProviderId: string | null) => {
      if (sshCodexDraftHostId) return; // SSH Codex has only the host's native source.
      if (usesDeviceCatalog) {
        dlRuntimeTouchedRef.current = true;
        // 换来源 = 明确选了来源:他选的那家即便清单发现失败也不静默换成别家计费路径。
        dlExplicitChoiceRef.current = true;
        setDlSel((prev) => (prev ? { ...prev, providerId: newProviderId } : prev));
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

  // ─── 统一模型选择器:一次选中 = 一次完整写入 ─────────────────────────────
  // (model-selector-unified §2.4 / M5)
  //
  // 面板里的一行自带引擎(推荐 ⊕ 用户 override ⊕ 收藏副本),所以选中要连引擎一起落。
  // 顺序是硬要求:**先 switchVendor,再写 pref** —— patchVendorPrefs 按 vendor 分槽,
  // 反过来会把目标行写进上一个引擎的槽里,切回去时才发现模型串了。
  //
  // 深度 / Fast 的每模型记忆已由 ChatInput 按目标引擎槽写过(见 onUnifiedDraftSelect
  // 的 prop 说明);这里只负责草稿自身的四元组 (vendor, model, effort, providerId)。
  //
  // **id 口径**:`selection.modelId` 已经是选中引擎的 **wire model id**(上游 ModelSelector
  // 统一分支按 `capabilities[engine].wireModelId` 交出来的)。草稿里存的、createSession 发出去
  // 的、providerModelMemory 里当键的,全是它。行的归一化 id 只是面板内部的行身份,**一律不进
  // 草稿** —— 写错这一格的后果不是显示难看,是首条请求路由到一个不存在的 model id。
  const handleUnifiedDraftSelect = useCallback(
    (selection: {
      vendor: MakerVendor;
      providerId: string;
      /** 选中引擎的 **wire model id**(不是行的归一化 id)。 */
      modelId: string;
      effort?: Effort;
      fast: boolean | 'ultrafast';
      favoriteUid: string | null;
      resetToRecommended?: true;
      /** 远程 Agent:这一行属于哪台电脑(null = 本机);未带 = 面板没有远程 Agent 入口。 */
      agentDevice?: { deviceId: string; name: string } | null;
    }) => {
      clearPendingLocalWorkdirModelRestore();
      // 任务建到被控电脑时权限在被控电脑上生效,换 Agent 所在电脑不改它。
      // 这次显式选择就是目标目录里的种子:seed key 按播种 effect 的构造逐字前置,并标记控制端
      // 已触碰 —— 目标电脑的 capabilities 到达时只做合法性夹紧,不会换成那台的默认模型(与下方
      // 跨引擎选择同一条修法)。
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
        setDlSel({
          model: selection.modelId,
          // 没有档位的模型由播种夹紧按目标目录补成合法值。
          effort: selection.effort ?? 'high',
          fastMode: selection.fast,
          providerId: selection.providerId,
          ...(taskComputerPermission ? { permissionMode: taskComputerPermission } : {}),
        });
      };
      const localRemoteChoice = !isDeviceLinkDraft && !effectiveRemoteHostId && selection.agentDevice;
      if (!localRemoteChoice && (localAlternate || (!usesDeviceCatalog && localModelIssue)) && !effectiveRemoteHostId) {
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
        });
        return;
      }
      setAlternateModel(null);
      forgetRemoteAlternateDraftModel();
      // 收藏锚点写进**目标引擎的槽**(Chris 2026-08-19 起持久化,见 draftFavoriteAnchor 的
      // 说明):记的是 uid + **本次写进草稿的 wire id**,失效判定才有可比的同类值。
      // 换账号 / 换设备不必在这里补清理 —— 槽本身按 dataOwnerId 分区,面板侧另有一道兜底:
      // uid 在当前 owner 的收藏里查不到就自动回落模型行(UnifiedModelPanel.activeFavoriteUid)。
      // 选普通模型行(favoriteUid 为 null)= 清掉该引擎的槽。
      setDraftFavoriteAnchor(
        normalizeDbAgentKind(selection.vendor),
        selection.favoriteUid
          ? {
              uid: selection.favoriteUid,
              wireModelId: selection.modelId,
              // 来源也是锚点身份(2026-08-19 review P1):同 wire model 换来源后旧锚点不得再亮。
              providerId: selection.providerId,
            }
          : null,
      );
      // 必须无条件先经 patchDraft rebase 再清空互斥选择，避免跨窗口 storage 事件未到时用旧内存跳过清空，
      // 紧接着 switchVendor rebase 把另一窗口刚选的 pluginEngine / modelGroup 拉回覆盖本次显式选模。
      // 手动选了普通模型 = 取消插件模型、模型组与插件引擎，并记下「只用这一家」(选的是合并后的供应商里的一行时，
      // 面板随后补记那条路由并清掉这个标记，见 modelGroupsProps.onAttach)。
      // 选远程模型时仅清旧路由/插件状态，固定标记随下方 remoteModelChoice.sourcePinned: true 写入，不覆盖本机标记。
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
      // ── 远程 Agent:模型面板里选到了另一台电脑上的模型(或从那台回到任务所在电脑)──────
      // 连 Agent 的运行位置一起换。任务、项目、附件都在任务所在电脑(本机或被控电脑),一概不动;
      // 只有模型目录与这次选择改按目标电脑。
      const targetAgentDevice = selection.agentDevice;
      const targetAgentDeviceId = targetAgentDevice?.deviceId ?? null;
      const isLocalTaskSelection = !isDeviceLinkDraft && !effectiveRemoteHostId;
      // 上方 patchDraft 已先合入共享存储：另一窗口刚把应用默认切到远端电脑且 storage 事件尚未到达本窗口时，
      // 渲染闭包里的 effectiveAgentDeviceId 仍是旧值 null；按合入后的草稿一并判定，确保手选本机必定清掉远端来源。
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
        return;
      }
      if (switchesAgentDevice && isDeviceLinkDraft && effectiveDeviceLinkDeviceId) {
        switchVendor(selection.vendor, { userSelected: true });
        // 回到被控电脑:这次选择落在被控电脑的目录里,同样作为那里的种子(不写本机草稿),并与
        // 被控电脑目录里的普通选中一样把 effort / Fast 写穿被控端(目标显式给,理由同下)。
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
        // 回到本机:清掉那台电脑的选择,下面按本机草稿写入这次选择。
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
        // 面板里选中的一行自带来源:模型与来源都是他当场选的。
        dlExplicitChoiceRef.current = true;
        // ★ 跨引擎选择必须**前置**把 seed key 推到目标引擎(2026-08-17 review 第三轮 G1)。
        //
        // 病根:上面的 switchVendor 改了 draft.vendor → 下一次渲染 capabilityAgentKind 跟着变 →
        // 播种 effect 看到 `${deviceId}:${capabilityAgentKind}` 这个 key 与 dlSeedKeyRef 不等,
        // 按 shouldReseedDeviceLinkDraftDefaults 的第一条(新目标一律重种)**无条件**拿目标引擎的
        // 被控端远程默认值重播种 —— 用户刚点选的 selection.modelId 当场被覆盖,建出来的远程任务
        // 用的不是他选的模型。
        //
        // 修法是让「这次显式选择」本身成为新引擎的 seed:key 按播种 effect 的构造**逐字一致**地
        // 前置写进 ref,于是那次 effect 走的是「同一目标」分支;dlRuntimeTouchedRef 已置 true,
        // 目标引擎 capabilities 到达时只做合法性夹紧(保留 current.model),不再换成区域默认。
        // 重复渲染 / 重复播种窗口一并覆盖:key 一旦被显式选择占住,后续每一帧都判成同一目标。
        // 同引擎分支 key 不变,本就不会进入重播种(同样由 controllerTouched 挡住能力刷新重校)。
        if (catalogDeviceId) {
          dlSeedKeyRef.current = `${catalogDeviceId}:${dbToMakerAgentKind(
            normalizeDbAgentKind(selection.vendor),
          )}`;
        }
        setDlSel((prev) => {
          const previous = prev ?? deviceLinkInitial;
          // 与 handleModelDidChange 的远程分支同一条口径:换模型必须按**目标模型**重新解析
          // 被控端记的 effort / fast(per-model 记忆 + `${agent}:*` 全局预设 + 目标模型的
          // efforts 校验),不能沿用上一个模型的档 —— 沿用会把 A 模型的 high 原样带到只
          // 支持 low 的 B 模型上,再被兜底成一个用户没选过的字面量。面板显式给出的
          // effort / fast 是这次选择的一部分,叠在基线之上。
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
          // 能力与镜像都还没到:推不出任何一档,保持原状而不是编一个默认值。
          if (!baseline) return previous;
          return {
            ...baseline,
            // 用户在面板里点的就是这一行:即便它不在被控端拍平 availableModels 里(基线会
            // clamp 到 models[0]),也不替他改选。
            model: selection.modelId,
            ...(selection.effort ? { effort: selection.effort } : {}),
            fastMode: selection.fast,
            // permissionMode 不按模型记:控制端已有的显式选择优先于基线重算。
            ...(previous?.permissionMode !== undefined
              ? { permissionMode: previous.permissionMode }
              : {}),
            providerId: selection.providerId,
          };
        });
        // 选中模型的 effort/fast 写穿被控端(active=true):与既有 handleEffortDidChange /
        // handleFastModeChange 同一条通道,缺了它被控端 trigger 的激活档不会跟着变。
        //
        // ★ 目标必须**显式**给(2026-08-17 review):上面的 setDlSel 还没提交,此刻
        // pushActiveDraftPref 从闭包读到的 dlSel / capabilityAgentKind 都还是**上一次**的
        // 运行配置 —— 同引擎 A 切 B 会把 B 的 effort / Fast 以 active:true 写到 **A** 的偏好上;
        // 跨引擎连 agent 都是旧的(switchVendor 在途,capabilityAgentKind 下一帧才跟上)。
        // 口径与 handleModelDidChange 的远程分支一致:换模型一律按**目标模型 / 目标引擎**走。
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
        ...(selection.effort ? { effort: selection.effort } : {}),
      };
      if (selection.resetToRecommended) {
        // 恢复推荐沿既有选择链把推荐配置真正应用到草稿，但不能把它重新记成显式选择。
        // 只调过 effort / Fast 的用户在记忆键被删后重新跟随产品默认；已有模型 / 来源 /
        // Harness 选择仍由 selection marker 保护。
        patchVendorPrefsPreservingModelChoice(selection.vendor, nextPrefs);
        clearDefaultTupleTuningCustomization({
          modelId: selection.modelId,
          // resetStoredConfig 已同步删除当前行三类 override；这里重读完整 store，只有其它行也
          // 没有留下用户配置时才允许后续授权 / 推荐变化重新应用产品默认。
          hasExternalOverrides:
            hasAnyModelEngineOverride() || hasAnyProviderModelOverride(),
        });
        rememberLocalWorkdirModelChoice(null);
      } else {
        markDefaultTupleCustomized();
        // 本地草稿:一次写进目标 vendor 的槽。走 patchVendorPrefs(不是 Preserving 版)——
        // 这是用户在 New Maker picker 里的**显式**模型选择,modelChosenByVendor 必须打标。
        patchVendorPrefs(selection.vendor, nextPrefs);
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
      localModelIssue,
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

  // 供应商「运行于」另一台自己的电脑(provider-sharing.md §3)：本机新任务草稿选着这个供应商时，跟用户在
  // 模型面板里点那台电脑上的同一个模型一样，把 Agent 落到那台。每个供应商 + 位置只落一次，用户之后再改选
  // 以面板为准；那台下线时草稿由上面的落点校验退回本机。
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
    // A matching account does not imply that this computer exposes the selected model.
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

  // ─── 用户改 workingDir(FolderPicker)→ 写回 draft ─────────────────────
  // picker 选 "对话(不在项目中)" 时 dir=null,此时一并清掉 extraDirs,行为对齐
  // 侧边栏 DialogueSection 的 handleCreateDialogue —— 进入对话草稿不应保留
  // 上一个项目的 extra 目录上下文。
  //
  // 刻意**不动** deviceLinkDeviceId(#807):设备是独立的一级维度,由设备 pill 掌管;
  // 这里只在「当前设备」的语境内换工作区。所以选「对话」= 在当前设备上开不绑项目的对话,
  // 而不是退回本机 —— 后者由设备 pill 选「本机」来表达。picker 现在只列当前设备的项目,
  // 传进来的 path 必然属于当前设备,语义自洽。
  const projectInfo = useProjectInfo(effectiveDeviceLinkDeviceId ?? null);
  const [projectSettingsMode, setProjectSettingsMode] = useState<'create' | 'edit' | null>(null);
  const handleWorkingDirChange = useCallback(
    (dir: string | null) => {
      rememberDeviceTaskWorkspace(dataOwnerId, draft.deviceLinkDeviceId ?? null, {
        remoteHostId: null,
        workingDir: dir,
      });
      // 设备维度不动:原样回传当前设备,于是 applyDraftTarget 判出 deviceChanged=false,只处理
      // 「换项目」该连带的部分(剥项目相对的 mention chip、作废 worktree 三态、进「对话」时清
      // extraDirs),不会去动运行配置、附件和设备快照。picker 列的项目本就属于当前设备,语义自洽。
      applyDraftTarget({
        deviceId: draft.deviceLinkDeviceId,
        deviceName: draft.deviceLinkDeviceName,
        workingDir: dir,
        explicitNoProject: dir === null,
      });
    },
    [applyDraftTarget, dataOwnerId, draft.deviceLinkDeviceId, draft.deviceLinkDeviceName],
  );

  // ─── 新草稿入场:引用目录清零 ──────────────────────────────────────────
  // 引用目录是"这次给 agent 额外看哪"的单次授权,不是"我常用哪个"的偏好记忆:
  // 上一个未发送草稿留下的目录若静默带进新草稿,用户会无感知地扩大 agent 可见
  // 范围(2026-07-25 用户定稿)。每次进入草稿页一律从空开始;store 侧 sanitize
  // 也不跨重启还原,双保险。workingDir / 文本 / 模型等便利性记忆不受影响。
  // StrictMode 双 mount 安全:清空幂等;guard 避免空转 emit。
  useEffect(() => {
    if (getDraft().extraDirs.length > 0 || getDraft().writableDirs.length > 0) {
      patchDraft({ extraDirs: [], writableDirs: [] });
    }
  }, []);

  // ─── 用户增删 extraDirs → 写回 draft ────────────────────────────────────
  // 草稿期 (还没建 session) 没有 IPC 可调; 内存态 + 走 createSession
  // 时一次性透传到 DB / agent 即可(sanitize 不跨重启还原,见 store 注释)。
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
    // 打开项目 picker 时收掉设备 picker(两个 popover 都是 absolute 浮层,会互相遮挡)。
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
  /**
   * 选中的设备真正从可选列表里消失时(对方撤销「允许被控」/ 本机关掉对它的控制 / 解除配对),
   * 把草稿收敛回本机。
   *
   * 不这么做的后果:pill 上显示的是一个已经不可用的目标,而草稿里还留着那个 deviceId 并会据此
   * 走远程 create-session —— 要么失败,要么在旧设备上建出会话,和界面显示完全不符。
   *
   * 判据是 `loaded`(拉到过权威快照)而**不是**「列表非空」:
   *   - 唯一配对的对端被解除配对 / 关掉被控时,列表会合法地变成空。若按「非空」gate,这条回落
   *     永远不触发 —— pill 因为没设备而消失,草稿却还指着那台机器,每次发送都发去它,
   *     用户在 UI 上再也切不回本机(codex review 抓到的);
   *   - 反过来,首帧未就绪或 device-link 不可用(listDevices 抛错)时的空不置 loaded,不作数,
   *     避免一次抖动就把用户刚选好的设备抹掉;
   *   - 离线设备仍留在列表里(见 isSelectableDevice),所以单纯掉线不会误触发这条。
   */
  useEffect(() => {
    if (!effectiveDeviceLinkDeviceId) return;
    if (!selectableDevicesLoaded) return;
    if (selectableDevices.some((d) => d.deviceId === effectiveDeviceLinkDeviceId)) return;
    log.warn('[new-maker] selected device is no longer selectable, falling back to local');
    // 回落 = 转移到「本机 + 对话」。这条路径原先要自己重复一遍所有清理,而且历史上正是它漏得最多
    // (chip、附件、worktree 三态都各漏过一次),还隐式依赖 seed effect 的 !isDeviceLinkDraft 分支
    // 去清远程运行配置 —— 能跑,但没人能一眼看出为什么。现在与另三条路径走同一个动作。
    applyDraftTarget({ deviceId: null, deviceName: null, workingDir: null });
  }, [effectiveDeviceLinkDeviceId, selectableDevices, selectableDevicesLoaded, applyDraftTarget]);

  // 运行 Agent 的电脑同理：被解除配对 / 撤销远程控制后不再可选，回到「Agent 在本机」。
  // 任务本来就在本机，项目、附件与草稿都不用动。
  // 分享来的供应商(`share:<id>`)不在设备列表里，也不自动回落：已收到的分享由同区域与跨区域
  // 两路分别加载，任一路还没到或暂时失败时列表并不完整，不能据此判定分享已不在。草稿保留原
  // 选择，发送时由主进程给出「已暂停 / 已不可用」的原因，用户可换模型。
  // 任务建到被控电脑时同理：来源名单由被控电脑给出，可以包含控制端自己，本机的设备列表不是依据。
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

  // 远程 ACP 插件引擎（同账号另一台电脑）：目标被解除配对或撤销远程控制后清理已存选择并恢复原本机默认；
  // 普通断线（离线设备仍留在 selectableDevices 中）与分享来源（share:<id>）保持不变。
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

  // 创建目标正在异步提交时，发送、建目标以及设备／工作区切换必须共用同一把锁。
  // ref 负责同步 guard，state 只负责驱动 UI 禁用；所有写入都经 markSendInFlight，
  // 避免其中一半提前释放后让旧草稿目标被消费。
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
    (options) => window.electronAPI.dialog.showOpenDirectory(options),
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

  /**
   * 换设备(#807)。按目标设备恢复上次在该设备选择的项目或对话，避免把上一台机器的路径带到
   * 新机器，也不必每次切回设备都重新选项目；尚未记住过选择的设备默认停在该设备的「对话」
   * (切回本机时回落本机默认目录设置)。
   */
  const handleDeviceChange = useCallback(
    (deviceId: string | null, deviceName: string | null) => {
      // 发送已经在途时拒绝换设备:那次调用的闭包持有旧设备,而 draft 会可见地切到新设备 ——
      // 结果会话建在旧设备上、导航过去,同时把用户刚选的新设备上下文重置掉。ref 在这里是必需的
      // (它即时可读,不像 state 要等下一次渲染);pill 也会用同步的 sendInFlight 禁用,双保险。
      if (sendInFlightRef.current || directoryRecoveryRef.current?.isSelecting()) return;
      // 点已选中的那一行(包括本机时点「本机」)只是确认当前选择,不该有任何副作用。
      // 下面会剥 mention chip、丢路径型附件并切换目标工作区 —— 重选同一设备时执行这些,
      // 等于用户点一下就静默丢掉已选的项目、附件和部分已写好的消息。必须先早返回。
      // (Agent 在哪台电脑运行跟着模型走,由模型选择器决定;这里的「本机」只表示任务在本机。)
      if (deviceId === (effectiveDeviceLinkDeviceId ?? null)) return;
      const previousDeviceId = effectiveDeviceLinkDeviceId ?? null;
      // 离开当前设备前把已选中的项目或明确的「对话」写入该设备记忆(兼容既有草稿与侧栏入口)。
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
      // 恢复目标设备上次选择的项目或对话；没记录过的设备回落本机默认目录或该设备的「对话」。
      // 其余连带清理全部由 applyDraftTarget 按「设备变了」推导。
      //
      // 与「添加远程项目」那条路径的一点刻意差异:这里**不做**阻塞式 direct invoke 验证 ——
      // pill 只让在线设备可选,而它是同步回调,为验证改成异步会让点击后一段时间毫无反馈。
      // 快照未就绪期间由 send / goal 的 capabilitiesLoading / deviceProvidersLoading /
      // remoteDraftState.status 三重 gate 兜住。也因此不必 prefetch:上面已把「重选同一设备」
      // 早返回掉,deviceId 必然变化 → hook effect 必然重跑 → evict 后必然 cache miss 并自行 fetch。
      if (deviceId) recordRecentDeviceUsage(dataOwnerId, deviceId);
      const nextWorkspace = resolveDeviceSwitchWorkspace(
        dataOwnerId,
        deviceId,
        deviceId === null ? getDefaultNewTaskWorkingDir(dataOwnerId) : null,
      );
      applyDraftTarget({
        deviceId,
        deviceName,
        workingDir: nextWorkspace.workingDir,
        remoteHostId: nextWorkspace.remoteHostId,
        explicitNoProject: nextWorkspace.explicitNoProject,
      });
    },
    [
      dataOwnerId,
      draft.explicitNoProject,
      effectiveDeviceLinkDeviceId,
      effectiveRemoteHostId,
      effectiveWorkingDir,
      applyDraftTarget,
    ],
  );
  const handleOpenRemoteProject = useCallback((deviceId?: string) => {
    setAddRemoteProjectDeviceId(deviceId ?? null);
    setAddRemoteProjectOpen(true);
  }, []);
  /**
   * 选工作区。设备维度已经由设备 pill 定好(#807 方案 B),所以这里**只换 workingDir** ——
   * 不再需要「选中远程行 → 异步切设备」那套隧道往返,也因此不再需要期间禁用输入框。
   * picker 里列的项目必然属于当前设备,path 直接写进 draft 即可。
   */
  const handleModePickerSelect = useCallback(
    async (path: string, source: FolderPickerSelectSource) => {
      // 与设备 pill 同款保护:发送已在途时那次调用的闭包持有旧工作区,draft 却会可见地切到
      // 新的 —— 会话建在旧工作区里,而用户刚选的那个又被 create 后的重置清掉。
      if (sendInFlightRef.current || directoryRecoveryRef.current?.isSelecting()) return;
      // 只有真正接受的选择才能作废上一轮。若锁已占用却先递增，第二次点击会同时被拒绝、
      // 又让第一轮完成后命中 sequence fence，最终两个选择都不生效。
      const selectionSeq = ++modePickerSelectionSeqRef.current;
      // 本机项目可能曾被用户「从侧栏移除」:任务和 workingDir 仍在,但 hidden overlay
      // 会把它们投影到「对话」。旧段头「新建项目」按钮会在重选目录时解除隐藏；按钮移除后
      // 创建页必须接过这条恢复路径。远程项目由各自设备维护可见性,纯对话也没有项目可恢复。
      if (source !== 'dialogue' && !effectiveDeviceLinkDeviceId) {
        const localProjectKey = normalizeProjectKey(path);
        if (localProjectKey?.startsWith('local:')) {
          // 恢复和草稿目标应用是一笔提交：期间复用创建锁，阻止 Send / Goal 或其它目标切换
          // 消费旧 workingDir。锁保持到新目标同步写入完成，reject / fence 早退也由 finally 释放。
          markSendInFlight(true);
          try {
            // Selecting a folder commits its project restoration. The fence below only prevents
            // an older async completion from overwriting a newer draft target; rolling shared
            // visibility back could re-hide a project restored by another window.
            await requestSidebarProjectRestore(localProjectKey);
            // 恢复在途期间手动发送和目标切换都被同一把锁挡住；这里仍保留 sequence / device
            // fence，覆盖卸载与权威设备状态变化等不经过交互 handler 的路径。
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

  // 用户显式拨动开关或点击「设为默认」时写入持久偏好。本机按项目独立存储;
  // device-link 草稿先把操作交给被控端,只有被控端接受后才更新控制端显示镜像。
  // 忙碌/脏改动等自动回退走 wtOneOff，绝不调用此回调。
  const handleWtEnabledChange = useCallback(
    (enabled: boolean) => {
      if (sendInFlightRef.current || directoryRecoveryRef.current?.isSelecting()) return;
      if (!isDeviceLinkDraft || !enabled) setWtOneOff(null);
      setWtUseMainOnce(false);
      if (enabled) setWtExistingWorktree(null);
      const writeSeq = ++wtPreferenceWriteSeqRef.current;
      wtPreferenceAuthorityUnknownRef.current = false;
      wtPreferenceCommittedValueRef.current = null;
      wtPreferenceSavingRef.current = true;
      setWtPreferenceSaving(true);
      if (isDeviceLinkDraft && effectiveDeviceLinkDeviceId) {
        remoteDraftRevisionRef.current += 1;
        forgetRemoteDraftDefaults(effectiveDeviceLinkDeviceId);
        wtPreferenceTransactionRef.current = {
          seq: writeSeq,
          deviceId: effectiveDeviceLinkDeviceId,
          enabled,
          status: 'writing',
        };
        // Serialize host writes so A → B clicks cannot arrive at the host in the
        // opposite order. The sequence fence then ignores an old completion that
        // races a newer remote push.
        const invoke = () =>
          window.electronAPI.deviceLink.invoke(
            effectiveDeviceLinkDeviceId,
            'maker:apply-new-maker-worktree-pref',
            [{ worktreeEnabled: enabled }],
          );
        const write = wtPreferenceWriteChainRef.current.catch(() => undefined).then(invoke);
        wtPreferenceWriteChainRef.current = write.catch(() => undefined);
        void write
          .then(() => {
            const transaction = wtPreferenceTransactionRef.current;
            if (wtPreferenceWriteSeqRef.current !== writeSeq || transaction?.seq !== writeSeq)
              return;
            // Main accepted the invoke, but the controlled renderer persists the
            // preference after receiving a broadcast. Invalidate overlapping
            // defaults GETs and keep the bidirectional create gate until a push
            // or a fresh GET observes the requested boolean.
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
              // Old endpoints cannot persist this preference. Preserve the old
              // value for ON, but still provide an explicit OFF escape from a
              // remembered ON mirror (same compatibility boundary as mobile).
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
            // Timeout/disconnect may have committed remotely. Re-read host
            // authority after the invoke settles; until then both ON→OFF and
            // OFF→ON remain blocked from Send/Goal.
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
        setWtEnabled(enabled);
      }
      if (wtProjectKey) {
        setProjectWorktreePreference(wtProjectKey, enabled);
      } else {
        setWorktreePreference(enabled);
      }
    },
    [isDeviceLinkDraft, effectiveDeviceLinkDeviceId, wtEnabled, wtProjectKey],
  );
  const handleWtSourceBranchChange = useCallback(
    (sourceBranch: string) => {
      if (sendInFlightRef.current || directoryRecoveryRef.current?.isSelecting()) return;
      const normalized = sourceBranch.trim();
      const target = wtBranchTargetRef.current;
      // GET 尚未完成时分支区会被禁用，但 React 提交 disabled 前的同一 tick 仍可能送达旧事件；
      // 同步忽略，避免它抢在权威 repo 偏好返回前覆盖已保存的选择。
      if (!normalized || !target.baseRepo || wtBranchPreferenceLoadingRef.current) {
        return;
      }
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
          // A newer snapshot for another branch is still useful as the next
          // retry's revision floor, but it cannot confirm this write. Keep the
          // requested value visible and Worktree ON fail-closed until the user
          // explicitly retries and host authority observes this exact branch.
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
          // 只有结构化 CHANNEL_NOT_ALLOWED 才允许旧端兼容：本次选择留在
          // 当前草稿内存中，不冒充 host 已持久化。其它错误保持 fail-closed,
          // Worktree ON 的 Send/Goal 会继续阻塞并允许用户重试。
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
    [acceptWtBranchSnapshot, armWtBranchCommittedValue, markWtBranchTargetReady],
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
  // Clear draft-local ephemeral worktree overrides whenever target directory, device, SSH host, or owner changes
  // (including external patchDraft calls like deep links, drag-drop, or plugin-engine route switches).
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
    setWtExistingWorktree(null);
    setWtOneOff({ sourceBranch: (branch ?? '').trim() });
  }, []);
  const handleWtCancelOneOff = useCallback(() => {
    setWtOneOff(null);
  }, []);
  const handleWtPromoteOneOff = useCallback(() => {
    const branch = wtOneOff?.sourceBranch?.trim();
    setWtUseMainOnce(false);
    setWtExistingWorktree(null);
    if (branch) handleWtSourceBranchChange(branch);
    handleWtEnabledChange(true);
    if (!isDeviceLinkDraft) setWtOneOff(null);
  }, [wtOneOff, isDeviceLinkDraft, handleWtSourceBranchChange, handleWtEnabledChange]);
  const handleWtSelectExistingWorktree = useCallback((wt: SelectedExistingWorktree | null) => {
    setWtExistingWorktree(wt);
    if (wt) {
      setWtOneOff(null);
    }
  }, []);
  const handleWtReturnToMain = useCallback(() => {
    setWtExistingWorktree(null);
    setWtOneOff(null);
    setWtUseMainOnce(true);
  }, []);

  // Only explicit picks live in wtSourceBranch. The row's derived default is
  // scoped to the execution device/repository and never written to preferences.
  const wtEffectiveSourceBranch =
    wtSourceBranch ||
    (wtDefaultSource?.baseRepo === wtBaseRepo &&
    wtDefaultSource?.deviceId === (effectiveDeviceLinkDeviceId ?? null)
      ? wtDefaultSource.sourceBranch
      : '');
  const wtSourceReady = wtBranchPreferenceReady && !!wtEffectiveSourceBranch;
  const wtRef = useRef({
    enabled: effectiveWtEnabledForDraft,
    oneOff: wtOneOff !== null && !wtExistingWorktree,
    existingWorktreePath: wtExistingWorktree?.path ?? null,
    existingWorktreeBranch: wtExistingWorktree?.branch ?? null,
    name: wtName,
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
    oneOff: wtOneOff !== null && !wtExistingWorktree,
    existingWorktreePath: wtExistingWorktree?.path ?? null,
    existingWorktreeBranch: wtExistingWorktree?.branch ?? null,
    name: wtName,
    sourceBranch: wtOneOff?.sourceBranch?.trim() || wtEffectiveSourceBranch,
    baseRepo: wtBaseRepo,
    supportsRecoveryKeyDiscard: wtSupportsRecoveryKeyDiscard,
    confirmedIneligible: wtConfirmedIneligible,
    branchPreferenceReady: wtOneOff?.sourceBranch?.trim() ? true : wtSourceReady,
    branchPreferenceSaving: wtBranchPreferenceSaving,
    preferenceSaving: wtPreferenceSaving,
  };

  // ─── 插件引擎新任务(docs/plans/acp-plugin-bridge.md)──────────────────────────────
  // 独立于内置引擎发送链路：不经登录检查、跨 Agent 迁移、协同、插件模型选路与 Pi 技能改写。
  // agent_kind = 'acp' + 引擎的 providerId + 模型(引擎还没报告模型时为 'default'，由引擎用自己的默认)。
  // 只有项目与插件引擎都在本机时才创建 worktree；远程入口沿用原有约束。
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
      const selectedWorktree = { ...wtRef.current };
      const selectedWorkingDir =
        ((effectiveWorkingDir && !effectiveRemoteHostId
          ? selectedWorktree.existingWorktreePath
          : null) || effectiveWorkingDir)?.trim() || undefined;
      // worktree 跟着项目所在的电脑建(与内置引擎同一规则)：项目在本机时由本机主进程检出
      // (引擎在另一台电脑也一样，引擎只拿到检出后的目录)；远程控制的项目由被控端两步预创建。
      // SSH 工作区不提供插件引擎。
      const wantsWorktree =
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
      const baseRepo = wantsWorktree ? selectedWorktree.baseRepo : null;
      const sourceBranch = wantsWorktree ? selectedWorktree.sourceBranch.trim() : '';
      if (wantsWorktree) {
        if (!baseRepo) {
          toast.error(t('ccAgent.draft.worktreeMissingRepo'));
          return false;
        }
        if (
          !selectedWorktree.branchPreferenceReady || !sourceBranch ||
          (isDeviceLinkDraft && selectedWorktree.supportsRecoveryKeyDiscard !== true)
        ) {
          toast.error(t('ccAgent.draft.deviceStillLoading'));
          return false;
        }
      }
      const engineDataOwnerAtSend = getDataOwnerGeneration();
      const submittingPage = activeDraftPage.current;
      if (baseRepo || (!isDeviceLinkDraft && effectiveWritableDirs.length === 0)) {
        flushDraft(NEW_MAKER_DRAFT_KEY);
      }
      const sourceDraft = getComposerDraft(NEW_MAKER_DRAFT_KEY);
      const targetDraft = getDraft();
      const isCurrentDataOwner = () =>
        engineDataOwnerAtSend.dataOwnerId === dataOwnerId &&
        isDataOwnerGenerationCurrent(engineDataOwnerAtSend);
      const createFields = pluginEngineSessionCreateFields(selection);
      const enginePermissionMode = pluginEnginePermissionMode(permissionMode, selection.engine);
      const remoteDeviceId = isDeviceLinkDraft ? effectiveDeviceLinkDeviceId : undefined;
      const remoteDeviceName = remoteDeviceId
        ? deviceDisplayName(remoteDeviceId, effectiveDeviceLinkDeviceName)
        : '';
      const engineSelectionAtSend: PluginEngineSelection = {
        providerId: selection.engine.providerId,
        ...(selection.engine.deviceId ? { deviceId: selection.engine.deviceId } : {}),
        modelId: selection.modelId,
        ...(selection.effort ? { effort: selection.effort } : {}),
        permissionMode: enginePermissionMode,
      };
      clearPendingLocalWorkdirModelRestore({ keepRestoredOverlay: true });
      markSendInFlight(true);
      let optimisticTitleSessionId: string | null = null;
      let remoteOptimisticTitleSessionId: string | null = null;
      let markedStartingSessionId: string | null = null;
      let pendingWorkspaceToken: PendingCreatedTaskWorkspaceToken | null = null;
      let failedPreview: (() => void) | undefined;
      void (async () => {
        try {
          if (remoteDeviceId && !isCurrentDataOwner()) return;
          const branchView = wtCheckoutBranchViewRef.current;
          const baseWorkingDir = effectiveWorkingDir?.trim() || undefined;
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
            displayedBranch,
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
                fastMode: false,
                providerId: createFields.providerId,
              },
              deviceProviders: NO_PROVIDERS,
              capabilityAgentKind,
              pluginEngine: {
                providerId: createFields.providerId,
                model: createFields.model,
                effort: createFields.effort,
                permissionMode: enginePermissionMode,
                ...(createFields.agentDeviceId ? { agentDeviceId: createFields.agentDeviceId } : {}),
              },
            });
            // 两步创建(先建 worktree)不复用失败重试的 id：被控端按 id 绑定预创建的 worktree。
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
              previewRemoteCreation({
                deviceId: remoteDeviceId, deviceName: remoteDeviceName, remoteSessionId: presetSessionId,
                createArgs, workDir: selectedWorkingDir, nowIso, logTag: 'draft send plugin engine',
              }, title, previewMessage, files);
              remoteOptimisticTitleSessionId = presetSessionId;
            } else {
              // No working directory is available for execution until Main confirms the checkout.
              sessionsStore.setCreationPreview(buildTaskCreationPreview(
                presetSessionId, undefined, createArgs, nowIso, title, previewMessage, files, 'worktree',
              ));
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
              };
            };
            failedPreview = () => {
              if (!isCurrentDataOwner()) return;
              const preview = previewStore.getCreationPreview(presetSessionId);
              if (!preview) return;
              clearSessionStarting(presetSessionId);
              if (remoteDeviceId) {
                remoteProjectsStore.clearPendingTitlePreview(presetSessionId);
                remoteProjectsStore.clearPendingFirstSend(presetSessionId);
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
                restoreRemoteOptimisticDraft(recoveredKey, recoveryFragment());
                if (!remoteDeviceId) setDraftPermissionOverride(recoveredKey, enginePermissionMode);
                clearComposerDraftAndNotify(presetSessionId);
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
                    } : {}),
                  },
                });
              };
              previewStore.setCreationPreview({ ...preview, editAfterFailure });
            };
            const stillOnSubmittingPage =
              submittingPage !== null && activeDraftPage.current === submittingPage;
            if (stillOnSubmittingPage || getComposerDraft(NEW_MAKER_DRAFT_KEY) === sourceDraft) {
              clearComposerDraftAndNotify(NEW_MAKER_DRAFT_KEY);
            }
            if (stillOnSubmittingPage) {
              attachmentState.clearFiles();
              setAlternateModel(null);
              setRemoteDraftPluginEngine(null);
              setRemoteDraftModelGroup(null);
              pendingWorkspaceToken = beginPendingCreatedWorkspace();
              resetDraftWorkspaceAfterSend();
              // 同步提交详情路由，避免默认 startTransition 被后续 in-flight / store 更新打断而滞留新建页。
              navigate(`/cc-agent/${presetSessionId}`, { replace: true, flushSync: true });
            }
            if (!remoteDeviceId) {
              let name = selectedWorktree.name.trim();
              if (!baseRepo) throw new Error('Missing worktree repository');
              if (!name) {
                const suggested = await window.electronAPI.worktreeSuggestName({ baseRepo });
                name = suggested.name?.trim() || `auto-${Date.now().toString(36).slice(-6)}`;
              }
              if (!isCurrentDataOwner()) return;
              name = await resolveTaskWorktreeName(message, name);
              if (!isCurrentDataOwner()) return;
              // The user can already be writing another task. Create this reserved id
              // directly without taking or discarding the current home draft's provisional task.
              const session = await createSessionRow({
                id: presetSessionId, ...createFields, permissionMode: enginePermissionMode,
                fastMode: false, planModeEnabled: false, workingDir: baseRepo, workspaceKind: 'project',
                localPluginWorktree: { name, sourceBranch }, extraDirs: effectiveExtraDirs, writableDirs: effectiveWritableDirs,
              }, error => { createSessionErrorRef.current = error; });
              if (!isCurrentDataOwner()) return;
              if (!session || session.id !== presetSessionId || !session.worktreePath || session.worktreePath !== session.workingDir) {
                failedPreview();
                toastCreateSessionFailed();
                return;
              }
              rememberCreatedWorkspace();
              // The task now exists: an enqueue failure belongs in its own composer.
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
                fastMode: false, planModeEnabled: false, remoteHostId: null, sessionProviderId: createFields.providerId,
              });
              const readyFiles = await attachmentCopy;
              if (!isCurrentDataOwner()) return;
              const accepted = await makerChatStore.sendMessage(session.id, message, createFields.model, '',
                enginePermissionMode, session.workingDir, readyFiles, mentions, {
                  firstMessageIdentity, quotesEncoded: opts?.quotesEncoded, agentReferences: opts?.agentReferences,
                  pastedTextRanges: opts?.pastedTextRanges, slashCommandRanges: opts?.slashCommandRanges,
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
            // worktree 由被控端检出(与内置引擎同一套两步创建)：先建好拿到路径，再以该路径 +
            // 同一个预生成 id 建任务，被控端关闭任务时按绑定回收。
            let precreatedWorktree: { path: string; recoveryKey: string; createdAt: number } | undefined;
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
            }
            if (!remoteProjectsStore.getCreationPreview(presetSessionId)) return;
            const created = precreatedWorktree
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
            const remoteSessionId = created.sessionId;
            if (!isCurrentDataOwner()) {
              throw new RemotePrecreatedWorktreeOwnerChangedError();
            }
            if (!remoteProjectsStore.getCreationPreview(presetSessionId)) return;
            rememberCreatedWorkspace();
            // 插件引擎自己解释 `/` 命令，不进内置 Harness 的斜杠命令分派，直接走远程发件队列。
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
                fastMode: false,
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
              fastMode: false,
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
              fastMode: false as const,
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
                restoreRemoteOptimisticDraft(recoveredKey, recoveryFragment());
                setDraftPermissionOverride(recoveredKey, enginePermissionMode);
                clearComposerDraftAndNotify(sessionId);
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
              fastMode: false,
              planModeEnabled: false,
              workingDir: selectedWorkingDir,
              workspaceKind: selectedWorkingDir ? 'project' : 'dialogue',
              extraDirs: effectiveExtraDirs,
              writableDirs: effectiveWritableDirs,
            });
            const stillOnSubmittingPage =
              submittingPage !== null && activeDraftPage.current === submittingPage;
            if (stillOnSubmittingPage || getComposerDraft(NEW_MAKER_DRAFT_KEY) === sourceDraft) {
              clearComposerDraftAndNotify(NEW_MAKER_DRAFT_KEY);
            }
            if (stillOnSubmittingPage) {
              attachmentState.clearFiles();
              setAlternateModel(null);
              pendingWorkspaceToken = beginPendingCreatedWorkspace();
              resetDraftWorkspaceAfterSend();
              // 同步提交详情路由，避免默认 startTransition 被后续 in-flight / store 更新打断而滞留新建页。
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
            sessionsStore.patchLocal(newSession.id, { userSendAt: nowIso, updatedAt: nowIso });
            makerChatStore.setSessionRuntime(newSession.id, {
              fastMode: false,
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
            // 原样发出：插件引擎自己解释 `/` 命令，不经内置 Harness 的斜杠命令分派。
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
            fastMode: false,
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
          {
            const iso = new Date().toISOString();
            sessionsStore.patchLocal(newSession.id, { userSendAt: iso, updatedAt: iso });
            markSessionStarting(newSession.id);
            markedStartingSessionId = newSession.id;
          }
          // 首条在会话页水合前发出：先把来源种进 chat store。队列快照里的 agentKind 仍是 store 的
          // 通用 reducer 值(主进程输入队列只收内置值)；主进程在启动前按任务行(agent_kind = 'acp' +
          // 引擎 providerId)校正执行字段(sessionOptionsReconciler)。
          makerChatStore.setSessionRuntime(newSession.id, {
            fastMode: false,
            planModeEnabled: false,
            remoteHostId: null,
            sessionProviderId: createFields.providerId,
          });
          const rehydratedFiles = await rehomeDraftAttachments(files, newSession.id);
          const sendWorkingDir = selectedWorkingDir ?? newSession.workingDir;
          const preNavDraft = getComposerDraft(NEW_MAKER_DRAFT_KEY);
          const preNavDraftDoc = opts?.recoveryDraftDoc ?? preNavDraft?.text ?? null;
          const preNavBrowserComments = rewriteBrowserCommentsFromRehomedFiles(
            preNavDraft?.browserComments,
            rehydratedFiles,
          );
          const restoreEngineFirstMessageDraft = () => {
            restoreRemoteOptimisticDraft(newSession.id, {
              clientId: `local-first:${newSession.id}`,
              text: preNavDraftDoc ?? plainTextToTiptapDoc(message),
              attachments: excludeCommentScreenshots(rehydratedFiles, preNavBrowserComments),
              browserComments: preNavBrowserComments,
            });
            emitAutoTitlePreviewCleared(newSession.id);
            clearSessionStarting(newSession.id);
          };
          const handOffAndNavigate = () => {
            clearComposerDraftAndNotify(NEW_MAKER_DRAFT_KEY);
            attachmentState.clearFiles();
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
          // 原样发出：插件引擎自己解释 `/` 命令，不经内置 Harness 的斜杠命令分派。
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
          failedPreview?.();
          log.error('[draft send] plugin engine', err);
          if (isRemotePrecreatedWorktreeCleanupPendingError(err)) {
            toast.error(getRemoteWorktreeCleanupPendingMessage(err, t), {
              action: {
                label: t('ccAgent.draft.remoteWorktreeCleanupOpenSettings'),
                onClick: () => navigate('/settings?tab=storage'),
              },
            });
          } else {
            toast.error(
              getRemoteCreateEngineErrorMessage(err, t, remoteDeviceId, effectiveDeviceLinkDeviceName)
                ?? getRemoteWorkingDirErrorMessage(err, t) ?? t('ccAgent.draft.createSessionFailed'),
            );
          }
        } finally {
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
      rememberCreatedWorkspace,
      beginPendingCreatedWorkspace,
      clearPendingLocalWorkdirModelRestore,
      refreshWorktreeForSession,
      dataOwnerId,
      createSession,
      navigate,
      attachmentState,
      markSendInFlight,
      makeRemoteWorktreeProgress,
      createSessionRow,
      t,
    ],
  );

  const [draftHelp, setDraftHelp] = useState<{
    owner: ReturnType<typeof getDataOwnerGeneration>;
    commands: HelpCardCommand[];
  } | null>(null);

  // ─── Send 拦截:vendorAuthGate → createSession → send / background worktree ──
  // 异步流程未接受发送时 resolve false，让 ChatInput 保留当前草稿。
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
        pastedTextRanges?: PastedTextRange[];
        slashCommandRanges?: SlashCommandRange[];
        selectedSlashCommand?: UnifiedCommand;
        // 推荐直接发送，不写首页草稿；失败时在新任务中恢复这份完整内容。
        recoveryDraftDoc?: JSONContent;
        onAccepted?: () => void;
      },
    ): Promise<boolean | undefined> => {
      if (sendInFlightRef.current || directoryRecoveryRef.current?.isSelecting()) return false;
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
                skipAgentSkills: !!effectiveRemoteHostId ||
                  (!!activePluginEngine?.engine.deviceId &&
                    activePluginEngine.engine.deviceId !== effectiveDeviceLinkDeviceId),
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

      if (localModelIssueText) {
        toast.warning(localModelIssueText);
        return false;
      }
      const pluginSourceRoute = resolveDraftPluginSourceRoute(modelGroupsConfig, {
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
      // 协同首发复用下方已有的 ACP Lead → enableOrca 链路；独立插件首发不建队。
      if (activePluginEngine && !pluginSourceRoute && !effectiveCollab.enabled) {
        return sendWithPluginEngine(activePluginEngine, message, permissionMode, files, mentions, opts);
      }
      if (!activePluginEngine && !pluginSourceRoute && (rememberedPluginEngineDeviceId || dlPluginEngine)) {
        toast.warning(t('newChat.pluginEngines.unavailable'));
        return false;
      }
      if (effectiveCollab.enabled && collabPolicy.loading) {
        toast.warning(t('newChat.collaboration.loadingHint'));
        return false;
      }
      let policyEnabled = collabPolicy.enabled;
      let policyUnavailable = collabPolicy.unavailable;
      // 被控端版本过旧 → 确定性不支持,重取毫无意义(下面的 refresh 只对 unavailable 触发)。
      let policyUnsupported = collabPolicy.unsupported;
      if (effectiveCollab.enabled && policyUnavailable) {
        // 这是 handleSend 里**第一个** await,必须先上在途锁(Codex review P1):不上锁的话,协同策略
        // 重取期间设备 pill / 工作区 pill 仍可点,而本次调用的闭包持有的是旧设备与旧工作区 ——
        // 会话建在旧目标上,随后 resetDraftWorkspaceAfterSend 又把用户刚选的新目标清掉。
        // markSendInFlight 同步写 ref(两个 pill 的 handler 据此立即拒绝)并驱动 disabled 渲染。
        //
        // 用完即释放是安全的:从这里到下方真正的 markSendInFlight(true) 之间**没有任何 await**,
        // 同步代码期间不会有用户交互插进来。这样早退路径(策略仍不可用 / 远程草稿未就绪)也不必
        // 各自记得解锁,少一类漏解锁把发送按钮永久锁死的风险。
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
      // 插件模型：发送那一帧的选择为准；插件给出的真实模型只用于这次新建，不改草稿里的默认模型。
      const pluginModelAtSend = collabRequested ? null : activePluginModel;
      // 模型组同理：按它选出的具体模型只用于这次新建。
      const chosenModelGroupAtSend = pluginModelAtSend ? null : pluginSourceRoute ?? (activePluginEngine ? null : activeModelGroup);
      // device-link 切设备后,capabilities/providers hook 可能还没 re-render 到新设备快照;
      // 此时 effectiveFastMode / supportsFastMode / sendProviderId 仍基于旧设备。
      // remoteDraftState 必须一起看:换设备时我们会把它打回 loading(防上一台的默认值串台),
      // 而 capabilities / providers 若已缓存则这两个 loading 立刻就是 false —— 只看它们会在
      // maker:get-new-maker-defaults 还没回来时放行,于是提交的是 deviceLinkInitial 的 capability
      // 兜底值(model / effort / permission / provider),而不是那台设备自己保存的草稿值;
      // 会话一旦建出来,晚到的响应也修不回去了。
      // 选了模型组时先选路：路线可能选到别处，只有沿用原模型时才要求草稿那台的目录就绪(见下方选路之后)。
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
      // 草稿里选定的来源(供应商):ChatInput 在发送时把"仍连接的显式选择"经 opts 传上来
      // (未选 / 已断开 → null = 跟随默认路由)。透传给 createSession 落盘 sessions.provider_id,
      // 让新会话首个请求就走对来源,与"会话内切来源"行为一致。device-link 远程会话不支持(下方分支跳过)。
      const providerId = opts?.providerId ?? null;
      // 已知无 effort 的模型（例如 Pi/Ollama qwen3:14b）不能接收 ChatInput 的
      // UI fallback 档位；空串会在 main 的准入层归一化为“未指定”。
      const submittedEffort = draftInitialEffort === null ? '' : effort;

      // 本地导航命令(/jump-session)在进入 createSession 前同步短路:命中即直接
      // 跳转,新建界面不会先创建 session。这正是它和 /issue 的关键区别。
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

      // workingDir 为空就是 standalone dialogue;main 端按 workspaceKind='dialogue'
      // 自动分配运行目录。项目不是必填项,只是同一创建页里的可切换上下文。
      // 发送语义以用户按下 Send 的那一帧为准。鉴权检查期间项目/分支仍可能被 UI
      // 改动；若异步块稍后再读 live ref，会把旧 workingDir 与新 baseRepo 拼成一次
      // 混合目标创建。这里与 selectedWorkingDir 同步快照，保证整笔创建目标一致。
      const selectedWorktree = { ...wtRef.current };
      const selectedWorkingDir =
        ((effectiveWorkingDir && !isRemoteProjectDraft
          ? selectedWorktree.existingWorktreePath
          : null) || effectiveWorkingDir)?.trim() || undefined;
      // worktree 是用户对本次 project session 的明确选择。探测、分支偏好或远端
      // recovery 能力尚未就绪时保留输入并提示；绝不能把勾选静默降级成普通 session。
      // Checkbox APPLY 是双向门：无论 ON→OFF 还是 OFF→ON，创建都必须等
      // 工作端确认，否则会把旧状态误当成这次用户意图。分支 APPLY 在 OFF 时也须
      // 等待：旧回显分支可能等于 HEAD，而用户刚选的新分支并不等于 HEAD。
      // 确认不合格(2026-08-07 裁决)时控件隐藏、勾选不生效，偏好写入在途不应
      // 卡住普通会话创建——确认不合格目录永远不会创建 worktree。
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
      // 确认不合格(探测成功、目录无 worktree 资格)时勾选记忆不生效:整段 ON 门跳过,
      // 按普通会话创建(2026-08-07 裁决)。confirmedIneligible === null(探测中/失败)
      // 仍走 fail-closed —— 探测不出来不等于确认不是 git。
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
          !selectedWorktree.branchPreferenceReady ||
          (isDeviceLinkDraft && selectedWorktree.supportsRecoveryKeyDiscard !== true)
        ) {
          toast.error(t('ccAgent.draft.deviceStillLoading'));
          return false;
        }
      }
      const dataOwnerAtSend = getDataOwnerGeneration();
      const submittingPage = activeDraftPage.current;
      if (!isDeviceLinkDraft && effectiveWritableDirs.length === 0) {
        flushDraft(NEW_MAKER_DRAFT_KEY);
      }
      const sourceDraft = getComposerDraft(NEW_MAKER_DRAFT_KEY);
      const targetDraft = getDraft();
      const builtInSkillIntent = sourceDraft?.builtInSkillIntent;
      const isCurrentDataOwner = () =>
        dataOwnerAtSend.dataOwnerId === dataOwnerId &&
        isDataOwnerGenerationCurrent(dataOwnerAtSend);
      clearPendingLocalWorkdirModelRestore({ keepRestoredOverlay: true });

      const sendBaseRoute = { persistedAgentKind, model, submittedEffort, providerId, effectiveFastMode };
      // 选着的是某条供应商路由成员的模型但没记路由(旧草稿、最近、收藏)：照样按那条路由选成员(implicitSourceRouteSelection)。
      const modelGroupAtSend = chosenModelGroupAtSend ?? (sourceRoutesImplicit && !pluginModelAtSend && !activePluginEngine
        ? implicitSourceRouteSelection(modelGroupsConfig, { ...sendBaseRoute, agentDeviceId: effectiveAgentDeviceId }) : null);
      // 这个任务在底栏单独调过的推理强度(只对选中的那条智能路由)：选路时优先于来源 / 路由的，并记进托管绑定。
      const routeTaskEffortAtSend = modelGroupAtSend && routeTaskEffortRef.current
        && routeTaskEffortRef.current.key === `${modelGroupAtSend.deviceId ?? ''}\n${modelGroupAtSend.id}`
        ? routeTaskEffortRef.current.effort
        : null;
      // 只有调过时才多传这一项(绑定上记「按任务自己的推理强度」及手动选定的目标档位)。
      const routeTaskBinding: [] | [{ taskEffort: true; taskEffortLevel: string }] = routeTaskEffortAtSend
        ? [{ taskEffort: true, taskEffortLevel: routeTaskEffortAtSend }]
        : [];
      markSendInFlight(true);
      // 已登记乐观标题预览的会话 id。交接链路(rehomeDraftAttachments / setPending /
      // navigate)在登记之后抛错时,消息没被交出去、权威标题永不回流,预览必须在下面的
      // catch 里撤回,否则空会话会跨列表刷新一直显示一句**没发出去**的话
      // (PR #1031 review P1;worktree 与 goal 两条路径各有自己的撤回点)。
      let optimisticTitleSessionId: string | null = null;
      let remoteOptimisticTitleSessionId: string | null = null;
      let markedStartingSessionId: string | null = null;
      let pendingWorkspaceToken: PendingCreatedTaskWorkspaceToken | null = null;
      let failedPreview: (() => void) | undefined;
      const autoTitleLabels = {
        image: t('ccAgent.autoTitle.image'),
        file: t('ccAgent.autoTitle.file'),
      };
      void (async () => {
        try {
          if (isDeviceLinkDraft && !isCurrentDataOwner()) return;
          const branchView = wtCheckoutBranchViewRef.current;
          const baseWorkingDir = effectiveWorkingDir?.trim() || undefined;
          const displayedBranch =
            branchView?.cwd === baseWorkingDir &&
            branchView?.deviceId === (effectiveDeviceLinkDeviceId ?? null)
              ? branchView.displayedBranch
              : undefined;
          // 常规本地草稿的跨 Agent 迁移检测是只读 FS 检查，与分支复检、模型组选路并行启动，
          // 消除创建前的串行 IPC 等待（若模型组把引擎切到另一端，下方核对 targetConvertKind 不匹配会按最终引擎重查）。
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
          // 模型组选路为只读查询：无插件路由介入时与分支复检并行发起，避免 Git 项目 + 路由草稿串行等两轮 IPC。
          // 捕获拒绝到结果包装对象，确保分支复检提前返回时不会泄漏未处理的 Promise rejection。
          const modelGroupDraftDeviceId = isDeviceLinkDraft ? effectiveDeviceLinkDeviceId ?? null : null;
          const modelGroupOwner = modelGroupAtSend ? modelGroupOwnerDevice(modelGroupAtSend, modelGroupDraftDeviceId) : null;
          const prefetchedModelGroupRoute =
            modelGroupAtSend && !pluginModelAtSend
              ? resolveDraftModelGroup(modelGroupAtSend, {
                  draftDeviceId: modelGroupDraftDeviceId,
                  ...(effectiveRemoteHostId ? { sshHostId: effectiveRemoteHostId } : {}),
                  // 思考深度与 Fast：供应商路由下的模型在选择器里是普通模型行，用户在那里选的这两项随选路带过去，
                  // 选中的来源支持才生效(主进程核对)。
                  context: {
                    hasImages: !!files?.some((file) => file.category === 'image'),
                    effort: routeTaskEffortAtSend || (pluginSourceRoute ? undefined : sendBaseRoute.submittedEffort || undefined),
                    ...(routeTaskEffortAtSend ? { taskEffort: true as const } : {}),
                    ...(sendBaseRoute.effectiveFastMode ? { fastMode: sendBaseRoute.effectiveFastMode } : {}),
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
            displayedBranch,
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
          // 插件模型：建任务前问一次插件。插件只能从已连接的模型里选(主进程校验)，
          // 没回应、没意见或选了用不了的模型都沿用用户原来的模型；下面整笔创建都用这一组值。
          const pluginRoute = pluginModelAtSend
            ? await askPluginModelRoute(pluginModelAtSend, message, files?.length ?? 0, {
                agentKind: sendBaseRoute.persistedAgentKind,
                model: sendBaseRoute.model,
                providerId: sendBaseRoute.providerId,
                effort: sendBaseRoute.submittedEffort,
              })
            : null;
          if (pluginModelAtSend && !isCurrentDataOwner()) return;
          // 模型组：建任务前按路线的选法选一个现在能用的来源；里面都用不了或组已删除时沿用原来的模型。
          // 远程控制草稿由被控那台选；「其他电脑」段的模式由那台选(draftModelGroupRouting)。
          const settledModelGroupRoute = prefetchedModelGroupRoute ? await prefetchedModelGroupRoute : null;
          if (settledModelGroupRoute && !settledModelGroupRoute.ok) throw settledModelGroupRoute.error;
          const modelGroupRoute = settledModelGroupRoute
            ? settledModelGroupRoute.value
            : modelGroupAtSend
              ? await resolveDraftModelGroup(modelGroupAtSend, {
                  draftDeviceId: modelGroupDraftDeviceId,
                  ...(effectiveRemoteHostId ? { sshHostId: effectiveRemoteHostId } : {}),
                  context: {
                    hasImages: !!files?.some((file) => file.category === 'image'),
                    effort: routeTaskEffortAtSend || (pluginSourceRoute ? undefined : sendBaseRoute.submittedEffort || undefined),
                    ...(routeTaskEffortAtSend ? { taskEffort: true as const } : {}),
                    ...(sendBaseRoute.effectiveFastMode ? { fastMode: sendBaseRoute.effectiveFastMode } : {}),
                  },
                })
              : null;
          if (modelGroupAtSend && !isCurrentDataOwner()) return;
          const keptPluginRoute: ModelGroupResolvedRoute | null = activePluginEngine ? {
            agentKind: 'acp',
            providerId: activePluginEngine.engine.providerId,
            model: activePluginEngine.modelId,
            effort: activePluginEngine.effort || undefined,
            agentDeviceId: activePluginEngine.engine.deviceId,
          } : null;
          const routedTo: GhostModelRoute | ModelGroupResolvedRoute | null = pluginRoute?.outcome === 'routed'
            ? pluginRoute.route
            : modelGroupRoute?.outcome === 'routed' ? modelGroupRoute.route : keptPluginRoute;
          if (modelGroupAtSend && !routedTo && !effectiveRemoteHostId && (
            (modelGroupOwner && modelGroupRoute?.outcome === 'unavailable')
            || (!modelGroupOwner && !catalogDeviceId && isExcludedDraftFallback(providers, sendBaseRoute, modelGroupRoute))
          )) {
            toast.error(t('newChat.modelSelector.source.emptyTitle'));
            return;
          }
          // 输入框见到选着模型组或插件模型就不按原模型挡发送(ChatInput sendRoutesOwnModel)；这里没选出来源、
          // 沿用原模型时补上那道检查：原模型所在那台的目录要就绪，也要有已连接的来源。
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
          // 省略 agentDeviceId 的旧宿主 ACP 依赖主进程继承宿主位置；若最终 Lead 路由到他机/分享，不再携带该协同配置（独立运行设备不继承 Lead 位置）。
          const shouldEnableCollab =
            collabRequested && !isOmittedHostAcpCollabIncompatibleWithLead(effectiveCollab, routeAgentDeviceId);
          const persistedAgentKind = routedTo?.agentKind ?? sendBaseRoute.persistedAgentKind;
          const isRoutedPluginEngine = persistedAgentKind === 'acp';
          const capabilityAgentKind = dbToMakerAgentKind(
            isRoutedPluginEngine ? sendBaseRoute.persistedAgentKind : persistedAgentKind,
          );
          const model = routedTo?.model ?? sendBaseRoute.model;
          const providerId = routedTo ? routedTo.providerId : sendBaseRoute.providerId;
          // The composer guards its visible selection, but a late route override
          // must satisfy the same SSH Codex boundary before creating a session.
          if (effectiveRemoteHostId && persistedAgentKind === 'codex' && providerId && providerId !== 'openai') {
            toast.error(t('settings.remote.startSession.unsupportedCodexSource'));
            return;
          }
          const submittedEffort = routedTo ? (routedTo.effort ?? '') as Effort : sendBaseRoute.submittedEffort;
          const effectiveFastMode = routedTo
            ? (pluginRoute?.outcome !== 'routed' && modelGroupRoute?.outcome === 'routed' ? modelGroupRoute.route.fastMode ?? false : false)
            : sendBaseRoute.effectiveFastMode;
          // The first dispatch can fail before sendMessage resolves. Bind the selected local route
          // (including cross-location share/device candidates) before dispatch, while committing the
          // selection history only after acceptance.
          const bindLocalGroupBeforeSend = modelGroupAtSend && !modelGroupOwner && modelGroupRoute?.outcome === 'routed' &&
            pluginRoute?.outcome !== 'routed';
          const prepareModelGroup = (sessionId: string) => bindLocalGroupBeforeSend
            ? bindModelGroupSession(sessionId, modelGroupAtSend!, modelGroupRoute.route, ...routeTaskBinding) : undefined;
          const writePluginRouteNote = (sessionId: string) => {
            // 任务已建：这次单独调的推理强度用掉了，下一个任务从路由 / 来源的推理强度开始。
            if (routeTaskEffortAtSend) setRouteTaskEffort(null);
            writePluginModelRouteNote(sessionId, pluginRoute);
            writeModelGroupRouteNote(sessionId, modelGroupRoute, keptModelNameForGroupNote(sendBaseRoute.persistedAgentKind, sendBaseRoute.providerId, sendBaseRoute.model), t, i18n.resolvedLanguage ?? i18n.language, modelGroupLocationName);
            // 撞配额时据此提议换到同一条路线里的下一个来源(model-groups.md §6.1)。
            if (bindLocalGroupBeforeSend) commitModelGroupDecision(modelGroupRoute);
            // 「其他电脑」段的模式：选路记录属于那台；任务在本机、Agent 在那台，不记本机的撞配额绑定。
            else if (modelGroupOwner && modelGroupAtSend) commitDeviceModelGroupDecision(modelGroupOwner, modelGroupRoute);
            else if (modelGroupAtSend && pluginRoute?.outcome !== 'routed') void bindModelGroupSession(sessionId, modelGroupAtSend, modelGroupRoute, ...routeTaskBinding);
          };
          // device-link:远程草稿就绪态以被控端为准(传 deviceId 走隧道查被控端 maker:agent:status);
          // 本地草稿 effectiveDeviceLinkDeviceId 为 undefined → 仍走控制端本机就绪检查(行为不变)。
          // Agent 在另一台电脑运行时同样查那台的 Agent 登录(订阅 / 供应商都用那台的)。
          // 目录键也可能包含任务电脑的中继；插件未改选时原样保留，改选后仍经同一目录宿主。
          const { proceed } = isRoutedPluginEngine
            ? { proceed: true }
            : await vendorAuthGate.checkAndConfirm(persistedAgentKind, {
                deviceId: routedTo
                  ? modelCatalogKey(routeAgentDeviceId ?? effectiveDeviceLinkDeviceId, controlledModelRoute.catalogHostDeviceId)
                  : catalogDeviceId,
                // SSH 任务在远端主机运行;只有此时才带上主机,其余调用保持原参数。
                ...(isRemoteProjectDraft && effectiveRemoteHostId ? { remoteHostId: effectiveRemoteHostId } : {}),
              });
          if (isDeviceLinkDraft && !isCurrentDataOwner()) return;
          if (!proceed) return;

          // Keep the original invocation so a second lookup after checkout is
          // still tied to its built-in identity, even if preflight changed its alias.
          const builtInSkillDraftMessage = message;
          const resolveBuiltInSkillForDirectory = async (workingDir: string | undefined) => {
            if (isRoutedPluginEngine || !builtInSkillIntent) return true;
            if (!isCurrentDataOwner()) return false;
            // Skills belong to the task's computer, including when its Agent
            // runs through a remote provider. Match the normal command catalog.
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

          // device-link 远程项目:在被控端走校验过的 maker:create-session 建会话(写被控 DB,
          // allowlist 内、非裸写),首条消息经 setPending 交给 SessionView 发送(与本地
          // delayed-create 同一交接机制)。跳过跨 agent 迁移 / 本地 createSession —— 那些是
          // 本机 FS 语义,对远程目录不适用。agentKind 用 maker-core 形态。
          // worktree 经隧道在被控端执行(git/fs 全在被控端):与本地"先建会话、后台建
          // worktree、再改会话 workingDir"不同,远程没有改已建会话 workingDir 的通道,
          // 所以顺序反过来 —— 先同步等被控端建好 worktree 拿到路径,再以该路径 + 预生成
          // sessionId 建会话;sessionId 两步共用,被控端 close-session 时才能按
          // worktreeStore 绑定回收 worktree。
          // #807:不再要求 effectiveWorkingDir —— 选了设备就走对端建会话。没有项目目录时
          // resolveDeviceLinkSubmission 会把 workspaceKind 派生成 'dialogue',被控端自行分配
          // 运行目录(隧道侧 path guard 对「缺 workingDir」本来就是放行的,不放宽任何边界)。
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
            // 提出来存一份:交接收尾要按**实际提交的** model / effort / permission / workspaceKind
            // 组装临时会话行(见 commitRemoteSessionHandoff),不能再各自推一遍。
            const createArgs = resolveDeviceLinkSubmission({
              agentKind: isRoutedPluginEngine ? sendBaseRoute.persistedAgentKind : persistedAgentKind,
              // 先用所选项目归组。启用 worktree 时，创建请求随后使用实际分配的路径。
              workingDir: remoteWorkingDir,
              extraDirs: effectiveExtraDirs,
              writableDirs: effectiveWritableDirs,
              // 候选值 = ChatInput 回传的实时值(用户此刻在界面上看到的那一组)。来源校准与 args
              // 组装都在 resolveDeviceLinkSubmission 里,与「新建目标」共用同一份规则 —— 那两条
              // 路径各自推导曾长出过只在其中一条上复现的缺陷(见该函数注释)。
              candidate: {
                model,
                // 智能路由选出来的来源：用选路给的推理强度(任务单独调的 → 来源的 → 路由的，主机已按模型核对)，与本机草稿同一口径。
                effort: routedTo ? (submittedEffort || null) : draftInitialEffort === null ? null : effort,
                permissionMode,
                fastMode: effectiveFastMode,
                planModeEnabled: effectivePlanMode,
                providerId,
              },
              deviceProviders: agentCatalogProviders,
              capabilityAgentKind,
              // Agent 在另一台电脑运行:被控电脑把它记进任务,模型与来源属于那台的目录。
              agentDeviceId: routeAgentDeviceId,
              ...(isRoutedPluginEngine && providerId
                ? {
                    pluginEngine: {
                      providerId,
                      model: model || PLUGIN_ENGINE_DEFAULT_MODEL,
                      effort: isPluginEngineEffort(submittedEffort) ? submittedEffort : '',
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
            previewRemoteCreation({
              deviceId, deviceName, remoteSessionId: presetSessionId, createArgs, workDir: selectedWorkingDir,
              nowIso, logTag: 'draft send',
            }, title, { ...firstMessageIdentity, role: 'user', content: message,
              quotesEncoded: opts?.quotesEncoded, agentReferences: opts?.agentReferences,
              pastedTextRanges: opts?.pastedTextRanges, slashCommandRanges: opts?.slashCommandRanges }, files);
            remoteOptimisticTitleSessionId = presetSessionId;
            markedStartingSessionId = presetSessionId;
            // Copy the attachments while the host creates the task. Keep draft URLs valid until
            // the copy settles, including when creation fails before the copy completes.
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
                attachments: excludeCommentScreenshots(recoveredFiles, browserComments), browserComments };
            };
            failedPreview = () => {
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
                restoreRemoteOptimisticDraft(recoveredKey, recoveryFragment());
                clearComposerDraftAndNotify(presetSessionId);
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
                  },
                });
              };
              remoteProjectsStore.setCreationPreview({ ...preview, editAfterFailure });
            };
            const stillOnSubmittingPage = submittingPage !== null && activeDraftPage.current === submittingPage;
            if (stillOnSubmittingPage || getComposerDraft(NEW_MAKER_DRAFT_KEY) === sourceDraft) {
              clearComposerDraftAndNotify(NEW_MAKER_DRAFT_KEY);
            }
            if (stillOnSubmittingPage) {
              attachmentState.clearFiles();
              setAlternateModel(null);
              pendingWorkspaceToken = beginPendingCreatedWorkspace();
              resetDraftWorkspaceAfterSend();
              // 同步提交详情路由，避免默认 startTransition 被后续 in-flight / store 更新打断而滞留新建页。
              navigate(`/cc-agent/${presetSessionId}`, { replace: true, flushSync: true });
            }
            // 生效条件 = 勾选 && baseRepo 已就绪 && 被控端明确支持 recoveryKey discard。
            // 上面的发送门已阻止不完整状态；这里仍保留完整条件作副作用前的防御。
            // 旧 Desktop 可能接受未知 recoveryKey 却不持久化，不能把它当成支持端发起预创建。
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
              // No session has claimed this worktree. Reuse its owner-scoped
              // recovery ledger; an unavailable peer retains the cleanup record.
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
            if (precreatedWorktree) createArgs.workingDir = precreatedWorktree.path;
            if (!remoteProjectsStore.getCreationPreview(presetSessionId)) return;
            const created = precreatedWorktree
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
            const remoteSessionId = created.sessionId;
            if (!isCurrentDataOwner()) {
              throw new RemotePrecreatedWorktreeOwnerChangedError();
            }
            if (!remoteProjectsStore.getCreationPreview(presetSessionId)) return;
            rememberCreatedWorkspace();
            // 被控那台的模式选出的来源：先有限等待绑定落盘(避免首轮失败时还没绑上)，再发出首条消息。
            if (modelGroupAtSend && modelGroupOwner) {
              let bindTimer: ReturnType<typeof setTimeout> | undefined;
              await Promise.race([
                bindDeviceModelGroupSession(modelGroupOwner, remoteSessionId, modelGroupAtSend, modelGroupRoute, ...routeTaskBinding),
                new Promise<void>((resolve) => { bindTimer = setTimeout(resolve, 2_000); }),
              ]).finally(() => clearTimeout(bindTimer));
              if (routeTaskEffortAtSend) setRouteTaskEffort(null);
              writeDeviceModelGroupRouteNote(modelGroupOwner, remoteSessionId, buildModelGroupRouteNote(
                modelGroupRoute,
                keptModelNameForGroupNote(sendBaseRoute.persistedAgentKind, sendBaseRoute.providerId, sendBaseRoute.model),
                t, i18n.resolvedLanguage ?? i18n.language, modelGroupLocationName,
              ));
            }
            // remoteSessionId 到手就是**提交点**:对端会话已经建出来了。此后任何一步都不许再把它
            // 退化成「创建失败」—— 用户会照着提示重试,于是对端多出第二个会话,第一个空着永久滞留。
            // 钉归属 → 补临时行 → 触发回流这三条不变量、以及各自被 review 抓出来的理由,都在
            // commitRemoteSessionHandoff 里;它同步返回且不抛,所以这里既不 await 也不需要 try ——
            // **回流不能挡在 setPending 前面**:那段退避重试最长约 6.75 秒,应用在窗口内被关掉就会
            // 丢掉用户的首条消息,而对端会话已经建好了(第 33 轮 P1)。
            //
            // 远程普通首条在草稿路由直接交给 makerChatStore 的远程发件队列,不再绑在
            // SessionView hydrate 上:队列由 store 驱动、不随视图卸载停止,发送后立刻切走
            // 也会送达(手机端 newSessionCreation 同口径)。旧做法把首条放进 60s 的内存
            // pending 等视图来取,用户切走超过 60s 首条就丢了,对端只剩一个空的未命名任务。
            // 仍交给 SessionView 的只有两类(识别窗口与本机分支一致):
            //  · 开了协同 —— 首轮必须排在被控端起 Worker 之后,等待与输入锁都在视图里;
            //  · 斜杠命令首条(含任意 agent 的空白前缀命令)—— 需要 SessionView 的完整命令分派;
            //    草稿路由的 rewritePiSkillMessageForSend 读的是本机命令目录,不能用在远程会话上。
            // 两条发送路径都沿用创建期间的侧栏位置。普通首条由这里处理失败，
            // 协同与命令由 SessionView 在消费 pending 后结算。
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
            });
            // Before confirmation the editable message and attachments live together in the preview.
            // A persisted handoff only has a recovery destination once the host task exists.
            rememberRecoverableHandoff(remoteSessionId, 'message', message, currentBuiltInSkillIntent());
            markedStartingSessionId = remoteSessionId;
            failedPreview = () => {
              if (!isCurrentDataOwner()) return;
              // A confirmed task can recover its first input here; never reopen creation.
              restoreRemoteOptimisticDraft(remoteSessionId, recoveryFragment());
              remoteProjectsStore.clearCreationPreview(remoteSessionId);
              void deliverRecoverableHandoff(remoteSessionId, () => true);
            };
            // 草稿里选中的那条收藏跟着会话走(见 carryDraftFavoriteAnchorToSession)。锚点是
            // **控制端的 UI 态**,与被控端无关:按对端会话 id 记在本机即可,不进任何 payload。
            // 用 createArgs 里**实际提交**的 model / providerId(远程分支会按被控端目录校准)。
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
            // 远程普通首条直接发送(判据与理由见上方 remoteDirectSend)。
            if (remoteDirectSend && remoteSendWorkingDir) {
              // 视图还没 hydrate 被控端的行:createOpts 读 store 里的运行时,先按刚提交的
              // args 确定性 seed(本机首条同款)。
              makerChatStore.setSessionRuntime(remoteSessionId, {
                ...(createArgs.agentKind !== 'acp' ? { agentKind: createArgs.agentKind } : {}),
                fastMode: createArgs.fastMode,
                planModeEnabled: createArgs.planMode ?? false,
                sessionProviderId: createArgs.providerId ?? null,
              });
              // 远程发送受理即返回 true(只登记发件队列,不等隧道),所以这里 await 不会卡住
              // 新建页;受理后副本即可丢弃 —— 之后的投递失败由下面的回调把正文放回输入框。
              // 已过提交点:抛错也只退回视图交接,不能落到外层「创建失败」提示。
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
                    ...(opts?.agentReferences?.length
                      ? { agentReferences: opts.agentReferences }
                      : {}),
                    ...(opts?.pastedTextRanges?.length
                      ? { pastedTextRanges: opts.pastedTextRanges }
                      : {}),
                    ...(opts?.slashCommandRanges !== undefined
                      ? { slashCommandRanges: opts.slashCommandRanges }
                      : {}),
                    // 优先复用创建期间活跃视图的会话订阅，首轮推送不用再等一次往返。
                    // 用户已离开视图时不制造无主订阅，直接放行发件队列投递首条。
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
                      // FIFO 插回没送达的首条,不覆盖用户之后在该任务输入框里写的内容;
                      // 撤回两层叠加层,空会话照实回到草稿区、标题回落到权威值。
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
              // 没受理(归属切换 / 会话已删等):撤回首条标记,退回下面的视图交接,与改动前行为一致。
              remoteProjectsStore.clearPendingFirstSend(remoteSessionId);
            }
            setPending(remoteSessionId, {
              text: message,
              builtInSkillIntent: currentBuiltInSkillIntent(),
              ...(selectedAgentCommand ? { selectedSlashCommand: selectedAgentCommand } : {}),
              files: rehydratedFiles,
              mentions,
              ...(shouldEnableCollab
                ? {
                    remoteCollab: {
                      deviceId,
                      pendingLeadInput: message,
                      options: draftEnableOrcaOptions(
                        effectiveCollab,
                        agentCatalogProviders,
                        !deviceProvidersLoading,
                        true,
                        // agentCatalogProviders 是草稿 Agent 所在那一处的目录(null = 被控电脑)。
                        effectiveAgentDeviceId ?? null,
                      ),
                    },
                  }
                : {}),
              ...(opts?.quotesEncoded ? { quotesEncoded: true } : {}),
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

          // 跨 Agent 工作区检测 + 迁移：必须在 createSession 之前完成，
          // agent 启动时看到的工作区已是迁移后的状态。fail-soft：检测错误只 warn，不阻塞 send。
          try {
            const wd = selectedWorkingDir;
            if (wd && !isRemoteProjectDraft && persistedAgentKind !== 'pi' && persistedAgentKind !== 'acp') {
              const targetConvertKind = persistedAgentKind === 'cc' ? 'claude-code' : persistedAgentKind;
              const r =
                prefetchedCrossAgentDetect &&
                wd === selectedWorkingDir &&
                targetConvertKind === prefetchConvertAgentKind
                  ? await prefetchedCrossAgentDetect
                  : await crossAgentConvertService.detect(wd, targetConvertKind);
              if (r && r.items.length > 0) {
                // 阻塞等弹窗关闭（用户点不要 / 完成转换 / 失败）—— 都视为流程结束
                await crossAgentDialog.runMigrationFlow(r.items);
              }
            }
          } catch (err) {
            log.warn('[cross-agent migration] non-fatal', err);
          }

          // F-COLLAB (2026-05): 老的 vendor='orca' 创建分支已删除。协同模式现在
          // 走 ChatInput「+」菜单:用户开启后
          // Send 流程会先 createSession (本段下方) 创建 Lead,然后立刻调 enableOrca
          // 拉起 Worker (见下方 "F-COLLAB: draft 阶段开了协同模式" 段)。

          const workingDir = selectedWorkingDir;
          const wt = selectedWorktree;
          const isLocalWorktreeSend = !isRemoteProjectDraft && wt.enabled && !!wt.baseRepo;
          const localWorkingDir = isLocalWorktreeSend ? wt.baseRepo! : workingDir;
          const sessionId = prepareProvisionalDraftForSend(
            {
              id: localDraftSessionIdRef.current,
              agentKind: persistedAgentKind,
              model,
              effort: submittedEffort,
              permissionMode,
              fastMode: effectiveFastMode,
              planModeEnabled: effectivePlanMode,
              workingDir: localWorkingDir ?? undefined,
              workspaceKind: localWorkingDir ? 'project' : 'dialogue',
              extraDirs: effectiveExtraDirs,
              writableDirs: effectiveWritableDirs,
              remoteHostId: localWorkingDir ? (effectiveRemoteHostId ?? undefined) : undefined,
              agentDeviceId: routeAgentDeviceId ?? undefined,
              providerId,
            },
            makeDraftSessionId,
            // Worktree sends never reuse a non-worktree provisional task (and run
            // async worktreeSuggestName before createSession, so must not claim it).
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
          // 生效条件 = 勾选 && baseRepo 已就绪。上面的发送门已阻止不完整状态；
          // 这里保留完整条件作创建副作用前的防御，且始终不改写勾选记忆。
          if (!isRemoteProjectDraft && wt.enabled && wt.baseRepo) {
            const baseRepo = wt.baseRepo;

            let name = wt.name.trim();
            if (!name) {
              const suggestResp = await window.electronAPI.worktreeSuggestName({ baseRepo });
              name = (suggestResp.name ?? '').trim();
            }
            if (!name) name = `auto-${Date.now().toString(36).slice(-6)}`;

            let branchName = getBranchName(name);
            const newSession = await createSession({
              id: sessionId,
              agentKind: persistedAgentKind,
              model,
              effort: submittedEffort,
              permissionMode,
              fastMode: effectiveFastMode,
              planModeEnabled: effectivePlanMode,
              workingDir: baseRepo,
              workspaceKind: 'project',
              extraDirs: effectiveExtraDirs,
              writableDirs: effectiveWritableDirs,
              remoteHostId: effectiveRemoteHostId ?? undefined,
              ...(routeAgentDeviceId ? { agentDeviceId: routeAgentDeviceId } : {}),
              providerId,
            });
            if (!newSession) {
              if (optimisticTitleSessionId) emitAutoTitlePreviewCleared(optimisticTitleSessionId);
              toastCreateSessionFailed();
              return;
            }
            // 草稿里选中的那条收藏跟着会话走(见 carryDraftFavoriteAnchorToSession)。
            rememberCreatedWorkspace();
            if (!isRoutedPluginEngine) {
              carryDraftFavoriteAnchorToSession(newSession.id, persistedAgentKind, model, providerId);
            }
            // 计划模式是一次性选择:随本次发送被消耗,草稿勾选同步熄灭,
            // 下一次 New Maker 不延续。
            if (effectivePlanMode) patchActivePrefs({ planMode: false });

            // 先把真实 session 收进项目列表，让用户可以切走、再开 New Maker。
            const sendAt = new Date();
            sessionsStore.patchLocal(newSession.id, {
              userSendAt: sendAt.toISOString(),
              updatedAt: sendAt.toISOString(),
            });
            markSessionStarting(newSession.id);
            markedStartingSessionId = newSession.id;
            sessionService.touchUserSend(newSession.id, sendAt.getTime()).catch((err) => {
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
            // With model naming on, the random name is only a fallback: keep it off the
            // "Creating worktree" overlay until the real name is known.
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

            // navigate FIRST, 然后再清 draft store —— 避免用户看到 "draft 输入框清空
            // 但还没跳走" 的中间帧。React 18 会把这一段 sync 调用 batch 到一次 commit
            // 里, route change 在那次 commit 同时发生,旧的 draft route 直接被 unmount,
            // 不会暴露 cleared 后的视觉状态。clearFiles 仍然在 React 提交 unmount cleanup
            // 之前同步执行,所以 useAttachments 的 cleanup 不会把刚送出去的附件回写到 store。
            // 推荐恢复独立的完整内容；普通发送保留原始富文本，供 worktree 失败时还原。
            const preNavDraft = getComposerDraft(NEW_MAKER_DRAFT_KEY);
            const preNavDraftDoc = opts?.recoveryDraftDoc ?? preNavDraft?.text ?? null;
            const preNavBrowserComments = preNavDraft?.browserComments ?? [];
            // 同步提交详情路由，避免默认 startTransition 被后续 in-flight / store 更新打断而滞留新建页。
            navigate(`/cc-agent/${newSession.id}`, { replace: true, flushSync: true });
            // clearDraftAndNotify (not bare clear): onSend returned false above
            // so ChatInput never cleared its editor — without notifying it, the
            // unmount cleanup would snapshot the stale text back under this key.
            clearComposerDraftAndNotify(NEW_MAKER_DRAFT_KEY);
            attachmentState.clearFiles();
            setAlternateModel(null);
            resetDraftWorkspaceAfterSend();

            void (async () => {
              // rehome 必须先于 worktreeCreate:失败分支的 restoreFirstMessageDraft
              // 会把附件存进新会话草稿,若此时仍是草稿命名空间 URL,用户从恢复的
              // composer 重试发送就会把 `xdt-image://__new_maker_draft__/` 持久化进
              // 真实会话消息(删会话清不到)。初始值取原 files:rehome 自身抛错时
              // 走 catch 恢复原附件,行为与迁移前一致(fail-soft)。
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
                });
                // 第一条消息退回草稿 = 它没被交出去,也就永远不会有权威标题回流。
                // 不撤回的话标题预览会一直盖着 DB 里的哨兵(每次全量刷新后重新盖上),
                // 会话永久显示一句**没发出去**的话(PR #1031 review P1)。
                // 放在这里而不是各 return 前:所有「交接失败 → 还原草稿」的分支都过这一处。
                emitAutoTitlePreviewCleared(newSession.id);
                // 首条没发出去:撤销发送当下的 starting,避免未开始的任务钉在运行中档。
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
                // Named after navigation so the model call never holds the Send click.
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
                const resp = await window.electronAPI.worktreeCreate({
                  sessionId: newSession.id,
                  baseRepo,
                  name,
                  sourceBranch: wt.sourceBranch.trim() || 'HEAD',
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

                // Main 会在创建时再做一次分支/路径冲突避让，因此回包里的
                // meta.branch 才是权威名字。立即替换预估值，避免 UI 继续显示未实际创建的分支。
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
                // 注意:成功后不立刻 clear worktreeCreationStore —— 移到 sendMessage
                // 触发之后再 clear, 让 CCAgentSessionView 里 worktreePreparing 一直
                // true 到 sendMessage 已经 push 第一条 user message + isStreaming=true
                // 才进入 1.6s 平滑期, overlay 从 "空 ChatView" 自然过渡到 "已在
                // streaming 的 ChatView", 不暴露中间空窗。clear 时机见本 async 块末尾。

                let deferredUiAssignment: DeferredUiAssignment | undefined;
                if (shouldEnableCollab) {
                  try {
                    const orcaOptions = draftEnableOrcaOptions(
                      effectiveCollab,
                      localProviders,
                      !localProvidersLoading,
                      true,
                    );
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
                    // worktree 创建在后台完成,组件可能已经切走;这里读取当前 URL,
                    // 避免用 render 时捕获的旧路由误判。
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
                      getCollaborationStartErrorMessage(err, t, { continueAsSingleSession: true }),
                    );
                  }
                }

                // The selected source branch can have a different project skill
                // collision from baseRepo. Resolve after checkout and collaboration preparation, immediately before dispatch.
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

                const dispatchedMessage = builtInSkillIntent || isRoutedPluginEngine ? message : await rewritePiSkillMessageForSend({
                  agentKind: persistedAgentKind === 'cc' ? 'claude-code' : persistedAgentKind,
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
                if (bindLocalGroupBeforeSend) {
                  await prepareModelGroup(newSession.id);
                  if (!isCurrentDataOwner()) return;
                }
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
                    ...(opts?.quotesEncoded ? { quotesEncoded: true } : {}),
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
                  opts?.onAccepted?.();
                  writePluginRouteNote(newSession.id);
                  void dispatchDeferredUiAssignment(newSession.id, deferredUiAssignment).catch(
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
          // 本机普通任务（无 writableDirs 恢复需求、未开协同）：先以 creationPreview 乐观切到
          // 会话页并展示首条消息与可编辑输入框，建任务、附件迁移、模型组绑定与首条入队在后台并发推进；
          // 建库前失败经 editAfterFailure 无损退回编辑页，建库后首条入队失败回填当前会话输入框。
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
              ...(effectivePlanMode ? { planMode: true } : {}),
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
                restoreRemoteOptimisticDraft(recoveredKey, recoveryFragment());
                clearComposerDraftAndNotify(sessionId);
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
              planModeEnabled: effectivePlanMode,
              workingDir: workingDir ?? undefined,
              workspaceKind: workingDir ? 'project' : 'dialogue',
              remoteHostId: workingDir ? (effectiveRemoteHostId ?? undefined) : undefined,
              ...(routeAgentDeviceId ? { agentDeviceId: routeAgentDeviceId } : {}),
              extraDirs: effectiveExtraDirs,
              writableDirs: effectiveWritableDirs,
              providerId,
            });
            const stillOnSubmittingPage =
              submittingPage !== null && activeDraftPage.current === submittingPage;
            if (stillOnSubmittingPage || getComposerDraft(NEW_MAKER_DRAFT_KEY) === sourceDraft) {
              clearComposerDraftAndNotify(NEW_MAKER_DRAFT_KEY);
            }
            if (stillOnSubmittingPage) {
              attachmentState.clearFiles();
              setAlternateModel(null);
              pendingWorkspaceToken = beginPendingCreatedWorkspace();
              resetDraftWorkspaceAfterSend();
              // 同步提交详情路由，避免默认 startTransition 被后续 in-flight / store 更新打断而滞留新建页。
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
            carryLocalFavoriteAnchor(newSession.id);
            if (effectivePlanMode) patchActivePrefs({ planMode: false });
            makerChatStore.setSessionRuntime(newSession.id, {
              ...(isRoutedPluginEngine
                ? { sessionProviderId: providerId ?? null }
                : { agentKind: capabilityAgentKind }),
              fastMode: effectiveFastMode,
              planModeEnabled: effectivePlanMode,
              remoteHostId: workingDir ? (effectiveRemoteHostId ?? null) : null,
            });
            sessionsStore.patchLocal(newSession.id, { userSendAt: nowIso, updatedAt: nowIso });
            // The task row now exists: any downstream send failure restores directly into its composer.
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
            planModeEnabled: effectivePlanMode,
            workingDir: workingDir ?? undefined,
            // 没选项目目录 = 创建 standalone dialogue;main 端会按 workspaceKind='dialogue'
            // 自动分配 <userData>/dialogues/<date>/<sid>/ 作为运行目录,不进入项目段。
            workspaceKind: workingDir ? 'project' : 'dialogue',
            remoteHostId: workingDir ? (effectiveRemoteHostId ?? undefined) : undefined,
            // Agent 在另一台电脑运行:任务与文件仍在本机,只记下运行 Agent 的电脑。
            ...(routeAgentDeviceId ? { agentDeviceId: routeAgentDeviceId } : {}),
            // extraDirs 是 vendor 无关字段；Claude 与 Codex 都按只读引用目录透传。
            extraDirs: effectiveExtraDirs,
            writableDirs: effectiveWritableDirs,
            providerId,
          });
          if (!newSession) {
            if (optimisticTitleSessionId) emitAutoTitlePreviewCleared(optimisticTitleSessionId);
            toastCreateSessionFailed();
            return;
          }
          // 草稿里选中的那条收藏跟着会话走(见 carryDraftFavoriteAnchorToSession)。
          rememberCreatedWorkspace();
          carryLocalFavoriteAnchor(newSession.id);
          // 计划模式是一次性选择:随本次发送被消耗,草稿勾选同步熄灭。
          if (effectivePlanMode) patchActivePrefs({ planMode: false });
          // 本机/SSH 首条在下面直接 sendMessage,createOpts 读 chat store 的
          // planModeEnabled / remoteHostId —— ensureInitialMessages 的行水合是异步的,
          // 必须先确定性 seed store,否则勾了计划模式的首条可能以 planMode:false 发出,
          // SSH 首条会把远端路径当本机 workdir(worktree 路径同款 seed)。
          makerChatStore.setSessionRuntime(newSession.id, {
            ...(isRoutedPluginEngine
              ? { sessionProviderId: providerId ?? null }
              : { agentKind: capabilityAgentKind }),
            fastMode: effectiveFastMode,
            planModeEnabled: effectivePlanMode,
            remoteHostId: workingDir ? (effectiveRemoteHostId ?? null) : null,
          });

          // "创建即发送"路径:乐观回写 userSendAt 跳过 projectGrouping 的草稿兜底
          // (userSendAt==null && messages==0 → unclassified),否则新会话会先在
          // Projects 顶层闪一帧再跳到 workdir 分组下。真实 userSendAt 会通过
          // sendMessage 链路里的 emitPatch 再覆盖一次,值差几百 ms 无所谓。
          //
          // 标题同理需要即时预览(见 optimisticFirstMessageTitle):否则侧边栏 / 会话头会
          // 在整个发送链路走完前一直显示建会话时的默认占位。
          {
            const iso = new Date().toISOString();
            sessionsStore.patchLocal(newSession.id, { userSendAt: iso, updatedAt: iso });
            markSessionStarting(newSession.id);
            markedStartingSessionId = newSession.id;
          }

          // F-COLLAB: draft 阶段开了协同模式 → createSession 之后立刻 enableOrca
          // 拉起 Worker。失败 toast 但保留 Lead session(用户可以继续单 session 聊),
          // 不阻断 send 流程。worker 类型由 popover 选择,失败回退到单 session 路由。
          let orcaNavTarget: string | null = null;
          let orcaWorkersRevealState: { focusWorkerSessionId: string } | null = null;
          let deferredUiAssignment: DeferredUiAssignment | undefined;
          if (shouldEnableCollab) {
            try {
              const orcaOptions = draftEnableOrcaOptions(
                effectiveCollab,
                localProviders,
                !localProvidersLoading,
                true,
              );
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
                getCollaborationStartErrorMessage(err, t, { continueAsSingleSession: true }),
              );
            }
          }

          // 草稿态 base64 图片回填到新 session 的 image cache,换成 xdt-image://
          // URL。必须在发出首条之前,否则消息里还是草稿命名空间。
          const rehydratedFiles = await rehomeDraftAttachments(files, newSession.id);
          const sendWorkingDir = workingDir ?? newSession.workingDir;
          const preNavDraft = getComposerDraft(NEW_MAKER_DRAFT_KEY);
          const preNavDraftDoc = opts?.recoveryDraftDoc ?? preNavDraft?.text ?? null;
          const preNavBrowserComments = rewriteBrowserCommentsFromRehomedFiles(
            preNavDraft?.browserComments,
            rehydratedFiles,
          );
          const restoreFirstMessageDraft = () => {
            // FIFO 插回失败的首条,不覆盖用户在等待期间已经写进新任务输入框的内容。
            restoreRemoteOptimisticDraft(newSession.id, {
              clientId: `local-first:${newSession.id}`,
              text: preNavDraftDoc ?? plainTextToTiptapDoc(builtInSkillIntent ? builtInSkillDraftMessage : message),
              ...(builtInSkillIntent ? { builtInSkillIntent } : {}),
              attachments: excludeCommentScreenshots(rehydratedFiles, preNavBrowserComments),
              browserComments: preNavBrowserComments,
            });
            emitAutoTitlePreviewCleared(newSession.id);
            clearSessionStarting(newSession.id);
          };
          const navigateToSession = () => {
            navigate(orcaNavTarget ?? `/cc-agent/${newSession.id}`, {
              replace: true,
              // 新任务已发布到侧栏；同步提交详情，避免默认 transition 继续显示首页。
              flushSync: true,
              state: orcaWorkersRevealState
                ? { orcaWorkersReveal: orcaWorkersRevealState }
                : undefined,
            });
          };
          const handOffDraftToSession = () => {
            // 用 clearDraftAndNotify:上面 onSend return false,ChatInput 没清自己的
            // 编辑器,这里必须通知它同步清空,否则 navigate 卸载时 ChatInput 的兜底
            // effect 会把残留文本写回 NEW_MAKER_DRAFT_KEY,撤销这次 clear。
            clearComposerDraftAndNotify(NEW_MAKER_DRAFT_KEY);
            attachmentState.clearFiles();
            setAlternateModel(null);
            resetDraftWorkspaceAfterSend();
          };

          // 本机首条消息在草稿路由发出,不把发送绑在 SessionView hydrate 上。
          // sendMessage 同步推入 store 后再 navigate,切走只换画面、不撤发送。
          if (!sendWorkingDir) {
            log.error('[draft send] created session missing workingDir');
            restoreFirstMessageDraft();
            handOffDraftToSession();
            navigateToSession();
            return;
          }

          try {
            // 斜杠命令必须走 SessionView 的完整分派(SSH skipAgentSkills、远端 /review
            // 拒绝、Pi runtime 重试)。识别窗口与 maybeDispatchDesktopSlashCommand 相同:
            // 列首 /cmd,以及 Pi 的空白前缀 /cmd;草稿路由只交接,不复制分派逻辑。
            if (bindLocalGroupBeforeSend) {
              await prepareModelGroup(newSession.id);
              if (!isCurrentDataOwner()) return;
            }
            if (needsSlashHandoff) {
              setPending(newSession.id, {
                text: message,
                builtInSkillIntent: currentBuiltInSkillIntent(),
                ...(selectedAgentCommand ? { selectedSlashCommand: selectedAgentCommand } : {}),
                files: rehydratedFiles,
                mentions,
                ...(opts?.quotesEncoded ? { quotesEncoded: true } : {}),
                ...(opts?.agentReferences?.length ? { agentReferences: opts.agentReferences } : {}),
                ...(opts?.pastedTextRanges?.length
                  ? { pastedTextRanges: opts.pastedTextRanges }
                  : {}),
                ...(opts?.slashCommandRanges !== undefined
                  ? { slashCommandRanges: opts.slashCommandRanges }
                  : {}),
                ...(deferredUiAssignment ? { deferredUiAssignment } : {}),
              });
              // 模型在建任务时已定，交接给会话页发送也要写说明行(说明行自己等首条消息落库)。
              writePluginRouteNote(newSession.id);
              handOffDraftToSession();
              navigateToSession();
              return;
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
            const sendPromise = makerChatStore.sendMessage(
              newSession.id,
              dispatchedMessage,
              model,
              submittedEffort,
              permissionMode,
              sendWorkingDir,
              rehydratedFiles,
              mentions,
              {
                ...(opts?.quotesEncoded ? { quotesEncoded: true } : {}),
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
            handOffDraftToSession();
            navigateToSession();
            void sendPromise.then(
              (accepted) => {
                if (accepted) {
                  opts?.onAccepted?.();
                  writePluginRouteNote(newSession.id);
                  void dispatchDeferredUiAssignment(newSession.id, deferredUiAssignment).catch(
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
                log.error('[draft send]', err);
                restoreFirstMessageDraft();
              },
            );
          } catch (err) {
            log.error('[draft send]', err);
            restoreFirstMessageDraft();
            handOffDraftToSession();
            navigateToSession();
          }
        } catch (err) {
          // 交接失败 → 撤回乐观标题预览(理由见上面 optimisticTitleSessionId 的注释)。
          // 归属切换也会提前 return,必须先撤;否则已建、未发出首条的空会话会一直顶着原文。
          if (optimisticTitleSessionId) emitAutoTitlePreviewCleared(optimisticTitleSessionId);
          if (remoteOptimisticTitleSessionId) {
            remoteProjectsStore.clearPendingTitlePreview(remoteOptimisticTitleSessionId);
          }
          if (markedStartingSessionId) {
            clearSessionStarting(markedStartingSessionId);
            // 远程交接没完成:首条发送叠加层同样撤回(本机会话不在叠加层里,调用为空操作)。
            remoteProjectsStore.clearPendingFirstSend(markedStartingSessionId);
          }
          if (isRemotePrecreatedWorktreeOwnerChangedError(err)) return;
          failedPreview?.();
          log.error('[draft send]', err);
          if (isRemotePrecreatedWorktreeCleanupPendingError(err)) {
            toast.error(getRemoteWorktreeCleanupPendingMessage(err, t), {
              action: {
                label: t('ccAgent.draft.remoteWorktreeCleanupOpenSettings'),
                onClick: () => navigate('/settings?tab=storage'),
              },
            });
          } else {
            toast.error(
              extractIpcError(err)?.code === 'REMOTE_CODEX_SOURCE_UNSUPPORTED'
                ? t('settings.remote.startSession.unsupportedCodexSource')
                : getRemoteCreateEngineErrorMessage(err, t, effectiveDeviceLinkDeviceId, effectiveDeviceLinkDeviceName)
                  ?? getRemoteWorkingDirErrorMessage(err, t) ?? t('ccAgent.draft.createSessionFailed'),
            );
          }
        } finally {
          endPendingCreatedTaskWorkspace(pendingWorkspaceToken);
          setWtCreatingInfo(null);
          markSendInFlight(false);
        }
      })();

      // 返回 false:ChatInput 不清空文本/附件,让异步路径自己决定;
      // navigate 触发后组件 unmount,文本/附件随之丢失(符合 transient 语义)。
      return false;
    },
    [
      NEW_MAKER_DRAFT_KEY,
      activePluginEngine,
      dlPluginEngine,
      dlModelGroup,
      localModelIssueText,
      capabilityAgentKind,
      localAlternate,
      rememberedPluginEngineDeviceId,
      sendWithPluginEngine,
      sourceRoutesImplicit,
      modelGroupsConfig,
      activePluginModel,
      activeModelGroup,
      modelGroupLocationName,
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
      deviceProviders,
      agentCatalogProviders,
      deviceProvidersLoading,
      effectiveDeviceLinkDeviceId,
      effectiveDeviceLinkDeviceName,
      rememberCreatedWorkspace,
      beginPendingCreatedWorkspace,
      clearPendingLocalWorkdirModelRestore,
      dataOwnerId,
      effectiveExtraDirs,
      effectiveWritableDirs,
      authVendor,
      persistedAgentKind,
      effectiveFastMode,
      // 计划模式一次性开关: handleSend 内读取 + 消耗(patchActivePrefs 清勾选),
      // 漏在依赖里会让"切换后立即发送"用到旧值(bot review P2)。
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
      // workerConfig 也要进依赖:只改角色/模型/effort/初始任务(worker 类型不变)时,
      // 少了它 handleSend 会闭包吃旧的 effectiveCollab,起 Worker 用错配置(codex P2)。
      effectiveCollab.workerConfig,
      // draftEnableOrcaOptions 现按 live 目录收窄草稿来源:快照与 loading 都要进
      // 依赖,否则闭包吃旧快照,来源连/断后仍按陈旧目录收窄(codex review)。
      // device-link 分支按**被控端**目录收窄,同理两项都要进。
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

  // 首页「新建目标」:精简本地 create 路径(不含 worktree / 协同)→ maker.setGoal 启动目标 → 跳转。
  // 复用与 handleSend 同一套草稿派生值(vendor/model/effort/permission/workingDir/extraDirs/provider)。
  // device-link 远程草稿:与 handleSend 的远程分支同套积木 —— 被控端 maker:create-session 建会话
  // → 重拉列表注册 origin → maker:goal:set 启动目标(goal-host 在被控端自主续跑)→ 跳转。
  // 失败抛错 → NewGoalDialog 内联报错并保持打开。
  const handleCreateGoal = useCallback(
    async (objective: string, limits: GoalLimitValues): Promise<void> => {
      // 整段持在途锁(Codex review P1)。我上一轮判断「弹窗是模态遮罩、pill 点不到,所以不需要锁」
      // ——**只考虑了指针输入**:AlertDialog 默认拦外部点击,但 Esc 照样能关。用户在「策略重取 →
      // 授权 → 建会话 → 回流」这段异步里按 Esc 关掉弹窗,就能去改设备 / 工作区,而这次调用的闭包
      // 持有的还是旧目标 —— 会话建在旧设备上、导航过去,同时把刚选的新目标重置掉。
      // 锁写 ref(两个 pill 的 handler 即时拒绝)并驱动 disabled 渲染,与 handleSend 同一机制;
      // 因此无论弹窗怎么消失都拦得住(NewGoalDialog 另外禁掉了 saving 期间的 Esc,那只是别让 UI
      // 假装取消了)。finally 释放,覆盖所有 throw / 早退路径。
      //
      // 锁被占用时必须 **throw 而不是 return**(Codex review 第 31 轮 P1):NewGoalDialog.save()
      // 把 `await onCreate(...)` 正常 resolve 一律当成成功 —— 紧接着就 onCreated?.() 清空 composer
      // 并 onOpenChange(false) 关掉弹窗。于是「发送在途时打开新建目标并点开始」会静默丢掉用户刚写
      // 的目标文案,连错误都不显示;更糟的是它还会盖掉那次仍在跑的操作后续可能报出的失败。
      // 抛出去则走 save() 的 catch:弹窗保持打开、内联显示原因、objective 原样留在输入框。
      if (sendInFlightRef.current || directoryRecoveryRef.current?.isSelecting()) {
        throw new Error(t('goal.newGoalDialog.busy'));
      }
      if (localModelIssueText) throw new Error(localModelIssueText);
      if (rememberedPluginEngineDeviceId) {
        throw new Error(t('newChat.pluginEngines.unavailable'));
      }
      // 「让插件选」对目标任务同样生效：下面的 const 会遮蔽这些外层值，基准要在 try 之外先取。
      const goalBaseRoute = {
        persistedAgentKind,
        model: draftInitialModel,
        effort: draftInitialEffort,
        providerId: chatInitialProviderId,
        effectiveFastMode,
      };
      markSendInFlight(true);
      let goalSessionId: string | null = null;
      let optimisticGoalTitle: string | null = null;
      // 远程目标在 create-session 之前登记的标题预览;对端建成前失败要在 catch 里撤回。
      let remoteGoalTitlePreviewId: string | null = null;
      try {
        const selectedWorktree = { ...wtRef.current };
        const selectedWorkingDir =
          ((effectiveWorkingDir && !isRemoteProjectDraft
            ? selectedWorktree.existingWorktreePath
            : null) || effectiveWorkingDir)?.trim() || undefined;
        // Keep Goal on the exact same worktree contract as Send.  In
        // particular, an in-flight checkbox write blocks both directions,
        // and an in-flight branch choice must settle before comparing it with
        // the current checkout, including when worktree is OFF.
        // 确认不合格(2026-08-07 裁决)时跳过偏好写入守卫,与 Send 同口径。
        if (
          selectedWorktree.confirmedIneligible !== true &&
          (wtCheckoutBusyRef.current ||
            wtPreferenceSavingRef.current ||
            wtPreferenceAuthorityUnknownRef.current ||
            wtBranchPreferenceSavingRef.current)
        ) {
          throw new Error(t('ccAgent.draft.deviceStillLoading'));
        }
        // 与 handleSend 同口径:确认不合格时勾选记忆不生效,整段 ON 门跳过、按普通
        // 会话创建;null(探测中/失败)仍 fail closed(2026-08-07 裁决)。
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
            !selectedWorktree.branchPreferenceReady ||
            (!selectedWorktree.oneOff && wtBranchPreferenceErrorRef.current) ||
            (isDeviceLinkDraft && selectedWorktree.supportsRecoveryKeyDiscard !== true)
          ) {
            throw new Error(t('ccAgent.draft.deviceStillLoading'));
          }
        }
        const dataOwnerAtGoal = getDataOwnerGeneration();
        const isCurrentDataOwner = () =>
          dataOwnerAtGoal.dataOwnerId === dataOwnerId &&
          isDataOwnerGenerationCurrent(dataOwnerAtGoal);
        clearPendingLocalWorkdirModelRestore({ keepRestoredOverlay: true });
        const branchView = wtCheckoutBranchViewRef.current;
        const baseWorkingDir = effectiveWorkingDir?.trim() || undefined;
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
          displayedBranch,
        });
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
          // 被控端版本过旧:确定性不支持,不走重取(与 handleSend 同口径)。
          if (collabPolicy.unsupported) {
            throw new Error(t('newChat.collaboration.unsupportedRemoteHint'));
          }
          if (collabPolicy.unavailable) {
            const refreshed = await collabPolicy.refresh();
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
        // 同 handleSend：底栏给这个任务单独调过的推理强度(只对选中的那条智能路由)。
        const goalRouteTaskEffort = goalModelGroup && routeTaskEffortRef.current
          && routeTaskEffortRef.current.key === `${goalModelGroup.deviceId ?? ''}\n${goalModelGroup.id}`
          ? routeTaskEffortRef.current.effort
          : null;
        // 同 handleSend:remoteDraftState 未就绪时不得放行,否则提交 capability 兜底值而非该设备的
        // 草稿值(缓存已热时另两个 loading 会立刻为 false,拦不住)。
        // 选了模型组时先选路，沿用原模型时才查草稿那台的目录(见选路之后)。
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
        // 插件模型：与 handleSend 同一流程，目标文本就是这个任务的第一条消息。
        const pluginRoute = goalPluginModel
          ? await askPluginModelRoute(goalPluginModel, objective, 0, {
              agentKind: goalBaseRoute.persistedAgentKind,
              model: goalBaseRoute.model,
              providerId: goalBaseRoute.providerId,
              effort: goalBaseRoute.effort,
            })
          : null;
        if (goalPluginModel && !isCurrentDataOwner()) return;
        // 模型组：与 handleSend 同一流程。
        const goalModelGroupDraftDeviceId = isDeviceLinkDraft ? effectiveDeviceLinkDeviceId ?? null : null;
        const goalModelGroupOwner = goalModelGroup ? modelGroupOwnerDevice(goalModelGroup, goalModelGroupDraftDeviceId) : null;
        const modelGroupRoute = goalModelGroup
          ? await resolveDraftModelGroup(goalModelGroup, {
              draftDeviceId: goalModelGroupDraftDeviceId,
              ...(effectiveRemoteHostId ? { sshHostId: effectiveRemoteHostId } : {}),
              context: {
                hasImages: false,
                ...(goalRouteTaskEffort
                  ? { effort: goalRouteTaskEffort, taskEffort: true as const }
                  : goalBaseRoute.effort ? { effort: goalBaseRoute.effort } : {}),
                ...(goalBaseRoute.effectiveFastMode ? { fastMode: goalBaseRoute.effectiveFastMode } : {}),
              },
            })
          : null;
        if (goalModelGroup && !isCurrentDataOwner()) return;
        const routedTo: GhostModelRoute | ModelGroupResolvedRoute | null = pluginRoute?.outcome === 'routed'
          ? pluginRoute.route
          : modelGroupRoute?.outcome === 'routed' ? modelGroupRoute.route : null;
        if (goalModelGroup && !routedTo) assertDraftCatalogReady();
        if (goalModelGroup && !routedTo && !effectiveRemoteHostId && (
          (goalModelGroupOwner && modelGroupRoute?.outcome === 'unavailable')
          || (!goalModelGroupOwner && !catalogDeviceId && isExcludedDraftFallback(providers, goalBaseRoute, modelGroupRoute))
        )) {
          throw new Error(t('newChat.modelSelector.source.emptyTitle'));
        }
        // 同 handleSend：选了模型组或插件模型却沿用原模型时，原模型要有已连接的来源，
        // 否则不建目标任务、提示先连接来源(输入框这时不按原模型挡，见 ChatInput sendRoutesOwnModel)。
        if ((activeModelGroup || activePluginModel) && !routedTo) {
          const keptHasSource = (!!catalogDeviceId && deviceProvidersUnsupported)
            || chatEligibleSourcesForModel(providers, goalBaseRoute.model, dbToMakerAgentKind(goalBaseRoute.persistedAgentKind), { onlyConnected: true }).length > 0;
          if (!keptHasSource) throw new Error(t('newChat.noProvider.description'));
        }
        const routeAgentDeviceId = routedTo ? routedTo.agentDeviceId : effectiveAgentDeviceId;
        // 同 handleSend：省略 agentDeviceId 的旧宿主 ACP 仅在 Lead 位于宿主时成立（独立运行设备除外）。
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
              // SSH 任务在远端主机运行;只有此时才带上主机,其余调用保持原参数。
              ...(isRemoteProjectDraft && effectiveRemoteHostId ? { remoteHostId: effectiveRemoteHostId } : {}),
            });
        if (!proceed) return; // 用户取消授权:弹窗关闭即可,不算错误。
        if (isDeviceLinkDraft) {
          // partial state 防御:只要 deviceId 就够 —— #807 起「选了设备但没选项目」是合法状态
          // (在对端建 standalone dialogue),不能再要求 workingDir,否则新建目标在远程纯对话下
          // 直接抛 createSessionFailed,而同一状态的普通发送是走得通的(两条路必须同口径)。
          // 仍然保留 deviceId 缺失的报错:那才是真正的 partial state,静默落到本地会把目标建错机器。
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
            const reservationRecorded = await registerPendingRemotePrecreatedWorktree(
              reservation,
              isCurrentDataOwner,
            );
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
                // This computer names it; the remote receives an ordinary explicit name.
                name = await resolveTaskWorktreeName(objective, name);
                if (!isCurrentDataOwner()) throw new RemotePrecreatedWorktreeOwnerChangedError();
                setWtCreatingInfo({ branch: getBranchName(name), startedAt });
                const createRequest: RemoteWorktreeCreateRequest = {
                  sessionId: presetSessionId,
                  baseRepo: selectedWorktree.baseRepo,
                  name,
                  sourceBranch: selectedWorktree.sourceBranch.trim() || 'HEAD',
                  recoveryKey,
                };
                resp = parseRemoteWorktreeCreateResult(
                  await invokeRemote('worktree:create', [createRequest]),
                  createRequest,
                );
              } catch (error) {
                if (isRemotePrecreatedWorktreeOwnerChangedError(error)) throw error;
                if (isRemotePrecreatedWorktreeCleanupPendingError(error)) throw error;
                // No response means the host may already have created it.
                // Retain the reservation and force reconciliation before retry.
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
                await forgetPendingRemotePrecreatedWorktree(reservation, isCurrentDataOwner);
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
          // 与发送路径同口径:预生成 id,并在 create-session 之前登记标题预览,
          // 被控端先广播的新行才不会露出「未命名任务」。
          presetSessionId ??= makeDraftSessionId();
          const remoteGoalTitle = normalizeAutoTitle(objective);
          if (remoteGoalTitle) {
            remoteProjectsStore.setPendingTitlePreview(presetSessionId, remoteGoalTitle, true);
            remoteGoalTitlePreviewId = presetSessionId;
          }
          // 与 handleSend 同口径先存一份 args:临时行要按实际提交的值组装(见 commitRemoteSessionHandoff)。
          const createArgs = resolveDeviceLinkSubmission({
            agentKind: isRoutedPluginEngine ? goalBaseRoute.persistedAgentKind : persistedAgentKind,
            // 无项目 → 不传,由 workingDir 派生 workspaceKind:'dialogue'。
            id: presetSessionId,
            workingDir: remoteWorkingDir,
            extraDirs: effectiveExtraDirs,
            writableDirs: effectiveWritableDirs,
            // 候选值 = 组件级派生值(弹窗独立于 ChatInput,拿不到它的回传)。与发送路径过同一道
            // 校准 —— 这两条路径曾各自推导,于是「只在新建目标上复现」的缺陷出过三次。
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
                    permissionMode: chatInitialPermissionMode,
                    ...(routeAgentDeviceId ? { agentDeviceId: routeAgentDeviceId } : {}),
                  },
                }
              : {}),
          });
          let created: { sessionId?: string; workDir?: string } | null = null;
          const remoteSessionId = await (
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
          if (presetSessionId && precreatedWorktree) {
            created = { sessionId: remoteSessionId, workDir: remoteWorkingDir };
          }
          if (!remoteSessionId) {
            throw new Error(t('ccAgent.draft.createSessionFailed'));
          }
          rememberCreatedWorkspace();
          goalSessionId = remoteSessionId;
          // 同发送路径：先有限等待绑定落盘，避免 Goal 首轮失败时还没绑上路由。
          if (goalModelGroup && goalModelGroupOwner) {
            let bindTimer: ReturnType<typeof setTimeout> | undefined;
            await Promise.race([
              bindDeviceModelGroupSession(goalModelGroupOwner, remoteSessionId, goalModelGroup, modelGroupRoute, ...(goalRouteTaskEffort ? [{ taskEffort: true, taskEffortLevel: goalRouteTaskEffort }] : [])),
              new Promise<void>((resolve) => { bindTimer = setTimeout(resolve, 2_000); }),
            ]).finally(() => clearTimeout(bindTimer));
            writeDeviceModelGroupRouteNote(goalModelGroupOwner, remoteSessionId, buildModelGroupRouteNote(
              modelGroupRoute,
              keptModelNameForGroupNote(goalBaseRoute.persistedAgentKind, goalBaseRoute.providerId, goalBaseRoute.model),
              t, i18n.resolvedLanguage ?? i18n.language, modelGroupLocationName,
            ));
          }
          if (remoteGoalTitle && remoteGoalTitlePreviewId !== remoteSessionId) {
            // 被控端没采用预设 id 时,把预览挪到回包里的真实 id 上。
            if (remoteGoalTitlePreviewId) {
              remoteProjectsStore.clearPendingTitlePreview(remoteGoalTitlePreviewId);
            }
            remoteProjectsStore.setPendingTitlePreview(remoteSessionId, remoteGoalTitle, true);
          }
          // 会话已在对端建成:此后预览交给权威标题回流收口,catch 不再撤回。
          remoteGoalTitlePreviewId = null;
          // 与发送路径共用同一段交接收尾(钉归属 → 补临时行 → 触发回流)。三条不变量对目标路径
          // 同样成立,只是后果换了个形状:goalApiFor 也按归属路由,漏了钉子它就把 setGoal 发给本机
          // maker、对端刚建好的会话永远拿不到目标;而它不抛这条在这里更要紧 —— 抛出去 NewGoalDialog
          // 会内联报错并保持打开,用户再点一次「创建」就在对端建出第二个目标会话。
          // 同样不 await 回流:目标路径的损失更大 —— 那段窗口里应用被关掉,除了对端多出一个空会话,
          // 用户在弹窗里刚写好的目标文案也只存在于内存里,一起丢(第 33 轮 P1)。
          commitRemoteSessionHandoff({
            deviceId,
            deviceName,
            remoteSessionId,
            workDir: created?.workDir,
            createArgs,
            nowIso: new Date().toISOString(),
            logTag: 'draft goal',
          });
          // 草稿里选中的那条收藏跟着会话走(见 carryDraftFavoriteAnchorToSession)。远端 Goal
          // 与远端普通发送同口径:锚点是**控制端的 UI 态**,按对端会话 id 记在本机 renderer
          // localStorage,不进任何 payload;model / providerId 用 createArgs 里**实际提交**的值
          // (经被控端目录校准,与 draftInitialModel 可能不同)。
          if (!isRoutedPluginEngine) {
            carryDraftFavoriteAnchorToSession(
              remoteSessionId,
              persistedAgentKind,
              createArgs.model,
              createArgs.providerId ?? null,
            );
          }
          // setGoal 不在这里发:重 topic session:<id> 订阅要等 CCAgentSessionView
          // mount 才建立,在 /cc-agent/new 就起 goal 首轮会让 maker:event/status 推送
          // 掉在订阅建立前的窗口里(Codex review #548)。与首条消息同款交接 ——
          // setPendingGoal → navigate → SessionView 消费时订阅已就绪再 setGoal。
          // 协同同样随交接一起交出去(与发送分支同口径,理由见那段注释):在这里 await
          // 开协同会把目标文案压在内存里等一次可能 30s 的隧道往返。
          setPendingGoal(remoteSessionId, {
            objective,
            limits,
            ...(shouldEnableCollab
              ? {
                  remoteCollab: {
                    deviceId,
                    pendingLeadInput: objective,
                    options: draftEnableOrcaOptions(
                      effectiveCollab,
                      agentCatalogProviders,
                      !deviceProvidersLoading,
                      true,
                      // agentCatalogProviders 是草稿 Agent 所在那一处的目录(null = 被控电脑)。
                      effectiveAgentDeviceId ?? null,
                    ),
                  },
                }
              : {}),
          });
          // 与发送分支同口径:副本紧贴提交点落下,不等消费(理由见那段注释)。
          // 这条分支的提交点与 setPendingGoal 之间没有 await,所以落在这里即等价于贴着提交点。
          rememberRecoverableHandoff(remoteSessionId, 'goal', objective);
          // 自动起名:goal 首轮走 GoalController 的 session.send、不经 maker:input:enqueue,
          // 被控端 deviceLinkAutoTitle 不会触发(Codex review #548)—— 与本地分支的
          // autoNameSession 对位:先立即用目标文案截断占位(Codex 式,侧边栏不停留在
          // 'New Maker'),再经隧道生成智能标题窄口径覆盖。fire-and-forget;
          // 覆盖前 re-read,仅在标题仍是占位/默认时落盘(用户手动改名 wins)。
          const titleAgentKind = isRoutedPluginEngine
            ? capabilityAgentKind
            : persistedAgentKind === 'cc' ? 'claude-code' : persistedAgentKind;
          // 先折叠空白并 trim 再截断,避免前导空白吃满 40 字符得到空占位(PR #296 review)。
          const placeholderTitle = objective.replace(/\s+/g, ' ').trim().slice(0, 40).trimEnd();
          void (async () => {
            try {
              // 无文本目标(理论不可达,goal 对话框必填)不起名:被控端旧版本的
              // maker:generate-title 没有空消息防线,LLM 会把"请提供内容"当标题。
              if (!placeholderTitle) return;
              // 覆写守卫:仅当远端标题仍是默认占位时才自动起名(user rename wins,
              // PR #296 review)。刚 create-session 建出的会话标题必为默认哨兵,
              // 此检查防御极端 race;读取失败时按默认占位继续,不中断起名。
              //
              // 比对用跨端共享常量:这串由**被控端**(可能是另一个版本的客户端)写入,
              // 必须逐字一致,不能本地化。
              try {
                const preCheck = (await window.electronAPI.deviceLink.invoke(
                  deviceId,
                  'local-db:sessions:get',
                  [remoteSessionId],
                )) as { title?: string | null } | null;
                const preTitle = preCheck?.title?.trim();
                if (preTitle && preTitle !== DEFAULT_DRAFT_SESSION_TITLE) return;
              } catch {
                // 读不到当前标题时按"仍是默认占位"继续。
              }
              // 占位写入失败(旧被控端无此窄口径 / 瞬时通道错误)单独吞掉,不中断
              // 后续智能起名——生成与写回不依赖占位成功(PR #296 review P1)。
              try {
                await window.electronAPI.deviceLink.invoke(
                  deviceId,
                  'local-db:sessions:patch-meta',
                  [remoteSessionId, { title: placeholderTitle }],
                );
              } catch {
                // 占位失败仅暂留默认名,智能标题仍会尝试生成并写回。
              }
              const gen = (await window.electronAPI.deviceLink.invoke(
                deviceId,
                'maker:generate-title',
                [{ message: objective, agentKind: titleAgentKind, sessionId: remoteSessionId }],
              )) as { title: string | null } | null;
              const title = gen?.title?.trim();
              // 智能标题与占位相同也照走写回:占位写入允许失败(上方 catch),
              // 此时远端仍是 'New Maker',跳过会让标题永久停在默认名(PR #296
              // review P1);占位已成功时重写同值幂等无害。
              if (!title) return;
              const current = (await window.electronAPI.deviceLink.invoke(
                deviceId,
                'local-db:sessions:get',
                [remoteSessionId],
              )) as { title?: string | null } | null;
              const existingTitle = current?.title?.trim();
              // 占位标题与默认哨兵(maker:create-session 的默认占位符)都允许覆写;
              // 用户已手动改过的真实标题则保留(user rename wins)。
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
              ]);
            } catch {
              // 起名失败不影响目标流程,侧边栏保留占位/默认名。
            }
          })();
          clearComposerDraftAndNotify(NEW_MAKER_DRAFT_KEY);
          setAlternateModel(null);
          resetDraftWorkspaceAfterSend();
          // 立刻导航:开协同的等待与协同 tab 的展开都由 SessionView 在消费 pendingGoal 时处理。
          navigate(`/cc-agent/${remoteSessionId}`, { replace: true });
          return;
        }
        // 确认不合格时按普通会话走(上方 ON 门已放行,这里必须一起排除,否则
        // baseRepo 为 null 会命中下方的非空断言)。
        const useLocalGoalWorktree = Boolean(
          selectedWorkingDir
          && !isRemoteProjectDraft
          && selectedWorktree.enabled
          && selectedWorktree.confirmedIneligible !== true,
        );
        goalSessionId = localDraftSessionIdRef.current;
        optimisticGoalTitle = normalizeAutoTitle(objective);
        if (optimisticGoalTitle) emitAutoTitlePreview(goalSessionId, optimisticGoalTitle);
        let goalWorkingDir = selectedWorkingDir;
        let goalWorktreeName = '';
        let goalWorktreeBranchName = '';
        if (useLocalGoalWorktree) {
          const baseRepo = selectedWorktree.baseRepo!;
          goalWorktreeName = selectedWorktree.name.trim();
          if (!goalWorktreeName) {
            const suggestResp = await window.electronAPI.worktreeSuggestName({ baseRepo });
            goalWorktreeName = (suggestResp.name ?? '').trim();
          }
          if (!goalWorktreeName) goalWorktreeName = `auto-${Date.now().toString(36).slice(-6)}`;
          // The local API needs a session id, so this is a compensated saga:
          // create an empty base-repo session, then create the worktree and move
          // workingDir. Any setup failure soft-deletes that empty session before
          // retry; Goal never starts against the base repository.
          goalWorkingDir = baseRepo;
          const startedAt = Date.now();
          setWtCreatingInfo({
            branch: getWorktreeModelNamingEnabled() ? '' : getBranchName(goalWorktreeName),
            startedAt,
            sessionId: goalSessionId,
          });
          goalWorktreeName = await resolveTaskWorktreeName(objective, goalWorktreeName);
          if (!isCurrentDataOwner()) throw new RemotePrecreatedWorktreeOwnerChangedError();
          goalWorktreeBranchName = getBranchName(goalWorktreeName);
          setWtCreatingInfo({ branch: goalWorktreeBranchName, startedAt, sessionId: goalSessionId });
        }
        const newSession = await createSession({
          id: goalSessionId,
          agentKind: persistedAgentKind,
          model: draftInitialModel,
          effort: draftInitialEffort ?? '',
          permissionMode: chatInitialPermissionMode,
          fastMode: effectiveFastMode,
          workingDir: goalWorkingDir,
          workspaceKind: goalWorkingDir ? 'project' : 'dialogue',
          remoteHostId: goalWorkingDir ? (effectiveRemoteHostId ?? undefined) : undefined,
          ...(routeAgentDeviceId ? { agentDeviceId: routeAgentDeviceId } : {}),
          extraDirs: effectiveExtraDirs,
          writableDirs: effectiveWritableDirs,
          providerId: chatInitialProviderId ?? null,
        });
        if (!newSession) {
          if (optimisticGoalTitle) emitAutoTitlePreviewCleared(goalSessionId);
          if (createSessionErrorHandledRef.current && createSessionErrorRef.current) {
            throw createSessionErrorRef.current;
          }
          throw new Error(t('ccAgent.draft.createSessionFailed'));
        }
        // 草稿里选中的那条收藏跟着会话走(见 carryDraftFavoriteAnchorToSession)。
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
          await refreshWorktreeForSession(newSession.id);
        }
        rememberCreatedWorkspace();
        {
          const iso = new Date().toISOString();
          sessionsStore.patchLocal(newSession.id, { userSendAt: iso, updatedAt: iso });
          markSessionStarting(newSession.id);
        }
        // 草稿开了协同 → 新建目标路径也要拉起 Worker(与 Send 路径同口径);否则用户开了协同
        // 却走「新建目标」会得到一个没有 Worker 的 lead session(codex P2)。失败 toast + 降级
        // 单会话,不阻断目标创建。本机 / SSH 项目 draft 走这里;device-link 在上面的分支里用
        // 同口径隧道到被控端 enableOrca 后已 return。
        // reveal 不在此处直接 dispatch:当前路由还在 /cc-agent/new,分离侧栏控制器会因
        // session 不匹配返回 stale-context(codex P2)——与 Send 路径同口径,把 reveal
        // 塞进 navigate state,由 CCAgentSessionView mount 后消费。
        let orcaWorkersRevealState: { focusWorkerSessionId: string } | null = null;
        let deferredUiAssignment: DeferredUiAssignment | undefined;
        if (shouldEnableCollab) {
          try {
            const orcaOptions = draftEnableOrcaOptions(
              effectiveCollab,
              localProviders,
              !localProvidersLoading,
              true,
            );
            const result = await window.electronAPI.maker.enableOrca(newSession.id, orcaOptions);
            deferredUiAssignment = createDeferredUiAssignment({
              options: orcaOptions,
              workerSessionId: result.workerSessionId,
              snapshotBeforeMs: result.uiAssignmentSnapshotBeforeMs,
            });
            rememberDeferredUiAssignment(newSession.id, deferredUiAssignment);
            orcaWorkersRevealState = { focusWorkerSessionId: result.workerSessionId };
          } catch (err) {
            log.error('[draft goal] enableOrca failed (continuing as single session)', err);
            toast.error(
              getCollaborationStartErrorMessage(err, t, { continueAsSingleSession: true }),
            );
          }
        }
        // setGoal 内部 ensureSession(拉起 agent)+ 发首轮(带目标指令)。先绑路由，首轮失败也能接替。
        if (goalModelGroup && !goalModelGroupOwner && modelGroupRoute?.outcome === 'routed' && pluginRoute?.outcome !== 'routed') {
          await bindModelGroupSession(newSession.id, goalModelGroup, modelGroupRoute.route, ...(goalRouteTaskEffort ? [{ taskEffort: true, taskEffortLevel: goalRouteTaskEffort }] : []));
        }
        try {
          await window.electronAPI.maker.setGoal({ sessionId: newSession.id, objective, limits });
          writePluginModelRouteNote(newSession.id, pluginRoute);
          writeModelGroupRouteNote(newSession.id, modelGroupRoute, keptModelNameForGroupNote(goalBaseRoute.persistedAgentKind, goalBaseRoute.providerId, goalBaseRoute.model), t, i18n.resolvedLanguage ?? i18n.language, modelGroupLocationName);
          if (goalModelGroup && goalModelGroupOwner) commitDeviceModelGroupDecision(goalModelGroupOwner, modelGroupRoute);
          else if (goalModelGroup && pluginRoute?.outcome !== 'routed') commitModelGroupDecision(modelGroupRoute);
          void dispatchDeferredUiAssignment(newSession.id, deferredUiAssignment).catch((err) => {
            log.error('[draft goal] deferred Worker assignment failed', err);
            toast.error(t('newChat.collaboration.assignmentFailed'));
          });
        } catch (err) {
          // 首轮没发出去 → 下面的 autoNameSession 也不会跑,权威标题永不回流。
          // 不撤回的话标题预览会永久盖着 DB 里的哨兵(理由同 worktree 分支的
          // restoreFirstMessageDraft)。异常照旧抛给调用方展示。
          if (optimisticGoalTitle) emitAutoTitlePreviewCleared(newSession.id);
          clearSessionStarting(newSession.id);
          if (deferredUiAssignment) {
            toast.error(t('newChat.collaboration.assignmentFailed'));
          }
          throw err;
        }
        // 自动起名:/goal 新建的会话不经普通发送路径,scheduleAutoName 漏触发 → 标题会停在默认。
        // 这里用目标文案补一次,与普通会话同款(立即占位 + 智能标题后台覆盖 + 不覆盖手动改名)。
        makerChatStore.autoNameSession(newSession.id, objective, capabilityAgentKind);
        clearComposerDraftAndNotify(NEW_MAKER_DRAFT_KEY);
        setAlternateModel(null);
        resetDraftWorkspaceAfterSend();
        navigate(`/cc-agent/${newSession.id}`, {
          replace: true,
          state: orcaWorkersRevealState ? { orcaWorkersReveal: orcaWorkersRevealState } : undefined,
        });
      } catch (error) {
        // 预览在 createSession 之前登记。worktree 建议名 / 建树 / 回滚失败都走这里,
        // 不撤回会让空会话或未建成的 goalSessionId 一直顶着目标原文。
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
        setWtCreatingInfo(null);
        markSendInFlight(false);
      }
    },
    [
      markSendInFlight,
      isDeviceLinkDraft,
      rememberedPluginEngineDeviceId,
      usesDeviceCatalog,
      isAgentDeviceDraft,
      catalogDeviceId,
      effectiveAgentDeviceId,
      isRemoteProjectDraft,
      remoteModelListStatus,
      remoteDraftState.status,
      deviceProviders,
      agentCatalogProviders,
      deviceProvidersLoading,
      vendorAuthGate,
      localModelIssueText,
      activePluginModel,
      activeModelGroup,
      providers,
      deviceProvidersUnsupported,
      modelGroupLocationName,
      authVendor,
      effectiveDeviceLinkDeviceId,
      effectiveDeviceLinkDeviceName,
      rememberCreatedWorkspace,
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
      collabPolicyEligible,
      collabPolicy.loading,
      collabPolicy.refresh,
      collabPolicy.unavailable,
      collabPolicy.unsupported,
      collabPolicy.enabled,
      // 同 handleSend:草稿来源收窄依赖 live 目录快照。
      localProviders,
      localProvidersLoading,
      patchCollab,
      refreshWorktreeForSession,
      navigate,
      t,
    ],
  );

  const handleBeforeVoiceInputStart = useCallback(async () => {
    const { proceed } = await vendorAuthGate.checkAndConfirm('codex', { purpose: 'voice-input' });
    return proceed;
  }, [vendorAuthGate]);

  // 首页任务建议:悬停只在输入框里预览 prompt,点击把完整 prompt 填进输入框交给用户
  // 改写后自己发送,不再直接替用户发出。填入走草稿存储的外部写入通道,ChatInput 订阅后
  // 替换正文并把光标放到末尾;附件等其余草稿内容原样保留。输入框锁定(发送中 / 语音占用)
  // 时不写入,免得覆盖进行中的语音稿或待发正文。预览与填入共用同一份文字计算。
  const [suggestionPreview, setSuggestionPreview] = useState<string | null>(null);
  const composerMutationLockedRef = useRef(false);
  const handleComposerMutationLockChange = useCallback((locked: boolean) => {
    composerMutationLockedRef.current = locked;
  }, []);
  const fillComposerWithSuggestion = useCallback((prompt: string): boolean => {
    if (sendInFlightRef.current || composerMutationLockedRef.current) return false;
    const existing = getComposerDraft(NEW_MAKER_DRAFT_KEY);
    saveComposerDraft(NEW_MAKER_DRAFT_KEY, {
      ...existing,
      text: plainTextToTiptapDoc(prompt),
      attachments: existing?.attachments ?? [],
    });
    return true;
  }, []);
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
      // Explicit user action: run AI cleanup in the primary repo for THIS task only without mutating saved defaults.
      handleWtReturnToMain();
      if (fillComposerWithSuggestion(prompt)) {
        toast.info(t('newChat.workspaceCleanup.agentPromptFilled'));
      }
    },
    [fillComposerWithSuggestion, handleWtReturnToMain, t],
  );
  // 一条建议的预览与读屏描述:内容与点击填入的 pluginSuggestionComposerText 一致,
  // 只是同名限定符按输入框胶囊的规则收起。插件可用时带 $指令(或插件调用说明);需要
  // 先安装的插件点击后走安装引导、不会立即填入,只显示建议本身。插件清单变化时随之重算。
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
  // 悬停预览与读屏描述是纯文本,不经过输入框胶囊:按与胶囊同一条判定收起同名
  // 限定符(读屏另补「团队共享」);点击填入仍走 pluginSuggestionComposerText,
  // 保留限定符供发送期消歧。同名判定用完整安装清单(含停用实例),填入后再启用
  // 同名插件,已插入的指令仍能精确命中;能否选择仍只看 usableSuggestionGhosts。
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
        // 填进输入框而不是直接发送;ChatInput 发送时会自己展开 $command。无指令插件发送时
        // 识别不出所用插件,所以选中插件建议并成功填入即记一次最近使用(有指令的插件发送时
        // 还会再记一次,只刷新时间,不影响排序语义)。
        const fill = () => {
          const { installedGhosts, usable } = readUsable();
          if (!usable) return;
          if (fillComposerWithSuggestion(pluginSuggestionComposerText(suggestion.prompt, usable, t, installedGhosts))) {
            void window.electronAPI.ghosts.markUsed(installedGhostStoragePart(usable)).catch(() => undefined);
          }
        };
        const { ghost, usable } = readUsable();
        if (!usable) {
          // Install or turn it on right here, then fill the suggestion. Only what cannot be settled
          // here (several sources, recovery) goes to the plugin page and comes back afterwards.
          const identity = ghost ? installedGhostLogicalIdentity(ghost) : null;
          await runPluginInPlace(
            {
              ghostId: identity?.ghostId ?? suggestion.pluginId ?? '',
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
    // `/` palette Skill setups resume through usePluginSkillSetup below.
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

  // 注意:不要给 ChatInput 加 key 强制 remount。ChatInput 内部 activeModel /
  // activeEffort / activePermissionMode 都是每次 render 直接从 props 派生
  // (见 ChatInput.tsx 第 459 行注释 "derive directly from props every render"),
  // initial* 改了就自动生效,无需重建。强行 remount 会导致 Tiptap editor 重建、
  // contenteditable 卸载-重挂载,带来焦点闪烁。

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

  const controlledPluginMirrorPending = !dlRuntimeTouchedRef.current &&
    !(remoteDraftPluginEngine?.deviceId === effectiveDeviceLinkDeviceId && remoteDraftPluginEngine?.manual) &&
    mirroredControlledPluginEngine !== undefined && mirroredControlledPluginEngine !== dlPluginEngine;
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

  const controlledModelGroupMirrorPending = !dlRuntimeTouchedRef.current &&
    !(remoteDraftModelGroup?.deviceId === effectiveDeviceLinkDeviceId && remoteDraftModelGroup?.manual) &&
    mirroredControlledModelGroup !== undefined && mirroredControlledModelGroup !== dlModelGroup;
  const controlledModelGroupPending = Boolean(
    modelGroupsBaseAllowed && (controlledModelGroupMirrorPending ||
      (dlModelGroup && !deviceModelGroups.settled && !deviceModelGroups.unsupported)),
  );

  const localPluginEnginePending = Boolean(
    pluginEnginesAllowed &&
      draft.pluginEngine &&
      (draft.pluginEngine.deviceId
        ? !selectableDevicesLoaded ||
          (rememberedPluginEngineDeviceListed &&
            devicePluginEnginesSettled.get(draft.pluginEngine.deviceId) !== true)
        : !pluginEnginesSettled),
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
    agent: workerLeadVendor === 'codex' ? 'codex' : workerLeadVendor === 'pi' ? 'pi' : 'claude-code',
    model: draftInitialModel,
    effort: draftInitialEffort,
    fast: effectiveFastMode,
    providerId: chatInitialProviderId,
    modelGroup: activeModelGroup?.type === 'route' && !activeModelGroup.deviceId ? activeModelGroup.id : null,
    agentDeviceId: effectiveAgentDeviceId,
  });

  return (
    <TopRightChipStackProvider>
      <div
        ref={containerRef}
        className="h-full w-full"
        // 整页 drop(与 CCAgentSessionView 的聊天区同语义):拖到草稿页任意位置
        // 都算数,不必精准落在输入框上。dragover 必须自己 preventDefault——
        // 链接型拖拽(意识媒体是 text/uri-list)不阻止默认行为时光标是"禁止
        // 落下"、drop 压根不触发,不能指望窗口级兜底的时序。消费规则:
        // - 意识面板媒体(cindy-ghost:// 地址)→ 引渡链路,键用 NEW_MAKER_DRAFT_KEY
        //   (草稿命名空间,发送时 rehomeDraftAttachments 迁移进真实会话);
        // - 普通文件 → 落附件托盘;
        // - 纯文件夹**不消费**,留给窗口级兜底(拖文件夹 = 设为工作目录的既有行为)。
        // ChatInput 自己的 onDrop 有 stopPropagation,落在输入框上不会到这里。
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
          // .cindy / .cshare 已被窗口级 capture 接管(装入 / 导入链路),不当附件消费。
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
            // Do not synchronously consume item-less entries: a single
            // directory must keep bubbling to GlobalDropImportListener so it
            // can become the new session's working directory.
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
            'relative flex h-full w-full items-center justify-center overflow-x-hidden overflow-y-auto px-3 py-8', // px-3:外壳12+main32=44,与技能页(32+12滚动条槽)对齐(实测定稿 2026-07-19)
            'app-wallpaper-surface bg-[var(--surface)]',
          )}
        >
          {/* 整页拖入遮罩(与 CCAgentSessionView 聊天区同款 token):提示文案由
            ChatInput 卡内渲染(externalDragOver),遮罩只描边界。 */}
          {pageDragOver && (
            <div
              className="pointer-events-none absolute inset-0 z-float"
              style={{
                backgroundColor: 'var(--drop-overlay-bg)',
                border: '2px dashed var(--drop-overlay-border)',
              }}
            />
          )}
          {/* mac 上本页不渲染通用 ContentHeader 且顶部无交互元素,垫一条透明
          窗口拖拽条(windowDrag.tsx 约定) */}
          <InvisibleWindowDragStrip />
          {/* 固定入口由 MainLayout 承载；入口在右侧且未内嵌时保留第一行位置，
            避免其它 chip 与它重叠。 */}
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
            className={cn(
              'relative flex h-full min-w-0 w-full flex-col items-center justify-start',
              // 引导卡比快速开始高一截:收紧顶部留白并允许纵向滚动,否则外壳
              // overflow-hidden 会把卡片下半截裁在视口外(2026-07-24 用户实测)。
              showProviderOnboardingCard && 'overflow-y-auto pb-8',
              isDraftNarrow
                ? 'px-4 pt-[calc(max(64px,18vh)_+_32px_-_var(--content-header-h,46px))]'
                : 'px-8 pt-[calc(max(96px,28vh)_+_46px_-_var(--content-header-h,46px))]',
            )}
          >
            <div
              className="relative flex w-full flex-col items-start"
              // 与进行中对话页同源:内容列宽度跟随 useProportionalWidth 算出的
              // inputWidth，为两侧保留边距，窄屏随可用空间收窄。
              // inputWidth 由 useLayoutEffect 在 paint 前写入继承 CSS 变量；后续窗口缩放
              // 直接更新变量，不经过整页 React render。
              style={{ maxWidth: inputWidth }}
            >
              {/* mode pill + worktree 高级入口同排(齿轮在 pill 右侧,对齐旧 F1-E 布局)。
                  2026-07-19 修复:488cb33 对齐 Figma 重排时把 WorktreeChipsRow 注入删丢,
                  branch/worktree 入口消失(wt* 状态与 send 管线一直健在),以 advancedOnly
                  变体接回。 */}
              <div
                className={cn(
                  'inline-flex items-center gap-2',
                  isDraftNarrow
                    ? 'static order-2 mb-3 w-full flex-wrap justify-start'
                    : 'absolute right-0 top-[22px] z-raised',
                )}
              >
                {/* 设备切换器(#807):设备是一级维度,排在 mode pill 左边;没有对端设备时
                    组件自己返回 null —— 只有本机的用户看不到任何新增控件。 */}
                <DeviceSwitcherPill
                  devices={selectableDevices}
                  lastUsedAtByDeviceId={deviceLastUsedAt}
                  value={effectiveDeviceLinkDeviceId ?? null}
                  onChange={handleDeviceChange}
                  open={devicePickerOpen}
                  onOpenChange={handleDevicePickerOpenChange}
                  // 窄屏 pill 排会进正常流并 flex-wrap;多台时收成图标 + 状态点少占一行。
                  compact={isDraftNarrow && selectableDevices.length > 1}
                  disabled={
                    wtCreating || wtCheckoutBusy || sendInFlight || directoryRecoverySelecting
                  }
                />
                {projectSettingsMode && (
                  <ProjectSettingsDialog
                    key={`${effectiveDeviceLinkDeviceId}:${projectSettingsMode}:${effectiveWorkingDir}`}
                    create={projectSettingsMode === 'create'}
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
                  />
                )}
                <FolderPickerPopover
                  onCreateProject={(projectInfo?.settingsVersion ?? 0) >= 6 ? () => setProjectSettingsMode('create') : undefined}
                  open={folderPickerOpen}
                  onOpenChange={handleFolderPickerOpenChange}
                  onSelect={handleModePickerSelect}
                  projectOptions={activeProjectOptions}
                  deviceScope={folderPickerDeviceScope}
                  onRemoveRemoteProject={removeRemoteProject}
                  // 仅在有可用远程目标时暴露「添加远程项目」入口(SSH ready 主机 / device-link 可控设备)。
                  // 已经选定对端设备时无条件下发:此时浏览目标是明确的那台机器,不该再受
                  // hasAnyRemoteTarget 影响 —— 它会在该设备离线时变 false,把「浏览文件夹」推回
                  // 本机原生对话框(见 FolderPickerPopover.handleChooseDifferent 的同款防护)。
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
                    aria-label={t('newChat.collaboration.modeLabel')}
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
                  isOneOff={wtOneOff !== null}
                  oneOffSourceBranch={wtOneOff?.sourceBranch}
                  onEnableOneOff={handleWtEnableOneOff}
                  onCancelOneOff={handleWtCancelOneOff}
                  onPromoteOneOff={handleWtPromoteOneOff}
                  existingWorktree={wtExistingWorktree}
                  onSelectExistingWorktree={handleWtSelectExistingWorktree}
                  onReturnToMain={handleWtReturnToMain}
                  perProjectScope={!isDeviceLinkDraft}
                  sourceBranch={wtSourceBranch}
                  onSourceBranchChange={handleWtSourceBranchChange}
                  preferenceSaving={wtPreferenceSaving}
                  branchPreferenceSaving={wtBranchPreferenceSaving}
                  branchPreferenceError={wtBranchPreferenceError}
                  onDefaultSourceBranchChange={setWtDefaultSource}
                  onCheckoutBranchViewChange={handleWtCheckoutBranchViewChange}
                  onCheckoutBusyChange={handleWtCheckoutBusyChange}
                  onBaseRepoChange={handleWtBaseRepoChange}
                  onRecoveryKeyDiscardSupportChange={handleWtRecoveryKeyDiscardSupportChange}
                  onConfirmedIneligibleChange={handleWtConfirmedIneligibleChange}
                  onSuggestedNameChange={handleWtNameChange}
                  // SSH only reads the selected project's HEAD. Device Link keeps
                  // using the controlled computer for detection and worktree actions.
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
              </div>
              <ThemeBrandLockup
                theme={activeColorTheme}
                testId="create-agent-brand-lockup"
                className={cn('mb-3.5', isDraftNarrow && 'order-1')}
              />

              <div
                className={cn('flex w-full flex-col items-start gap-0', isDraftNarrow && 'order-3')}
              >
                <div className="w-full">
                  {!effectiveRemoteHostId && (
                    <div className="mb-3 empty:hidden">
                      <PluginUiEnablePrompt deviceId={effectiveDeviceLinkDeviceId ?? undefined} />
                    </div>
                  )}
                  {draftHelp && isDataOwnerGenerationCurrent(draftHelp.owner) && (
                    <SystemCard cardType="help" data={{ commands: draftHelp.commands }} />
                  )}
                  <ChatInput
                    onOpenProjectSettings={
                      effectiveWorkingDir && (projectInfo?.settingsVersion ?? 0) >= 6 ? () => setProjectSettingsMode('edit') : undefined
                    }
                    botMentions={composerBotMentions}
                    onSend={handleSend}
                    onComposerTyping={openProvisionalDraftTask}
                    onComposerVoiceBusyChange={onProvisionalVoiceBusyChange}
                    onComposerVoiceDetached={onProvisionalVoiceDetached}
                    // 创建在途期间锁住输入框:handleSend 立刻返回、真正的创建在后台跑,远程要经
                    // 几次隧道往返。锁定态即时告诉用户「已发出、处理中」,也免得这段时间补写的
                    // 内容在交接成功清空草稿时被一并丢掉;失败解锁后原文仍在。
                    disabled={sendInFlight}
                    sendBlocked={directoryRecoverySelecting || wtCheckoutBusy || !!localModelIssueText}
                    draftModelStatus={localModelIssueText}
                    draftModelUnavailable={localModelIssue === 'source' || localModelIssue === 'engine' || localModelIssue === 'model'}
                    preserveDraftModel={!!localModelIssue}
                    settingsLocked={directoryRecoverySelecting}
                    onBeforeVoiceInputStart={handleBeforeVoiceInputStart}
                    externalDragOver={pageDragOver}
                    visualVariant="create-agent"
                    compactToolbar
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
                    // 统一模型选择器(model-selector-unified §1.1):引擎不再是工具条上的
                    // 独立控件 —— 它跟着模型走(推荐映射自动配好,并在模型 pill 与每一行
                    // 右侧常驻显示),高级调整收进行配置浮层。仅在老被控端
                    // capabilities-only 降级时恢复独立引擎下拉。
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
                    // 「+」菜单协同模式项:普通 Lead 的项目/对话 draft 都可用 —— eligible 由
                    // resolveCollabEntryPolicy 单点判定,与会话视图同一份(issue #1170)。Lead = 当前
                    // vendor(上方 VendorSegmentedSwitcher)。onOpenDetails 打开「开启协同」富弹窗
                    // (CreateWorkerPopover:role/agent/model/初始任务),与会话内完全一致;OFF 态点击
                    // 走它而非简单 worker popover。ON 态点击 onChange(enabled:false) 关闭协同。
                    // createSession 后按本次策略校验结果用 workerConfig 拉起 Worker。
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
                            // unsupported(被控端版本过旧、没有 maker:plugins:get-state)排在
                            // unavailable 之前:它是确定性的不支持,给「稍后重试」是误导,
                            // 上面的 onDisabledActivate 也只挂在 unavailable 上。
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
                    // 「+」始终显示(与对话界面一致):无项目裸态也可加引用目录,作为本次对话的上下文。
                    // createSession 各路径都会带上 extraDirs;workingDir=null 时 ExtraDirsButton 跳过重叠校验。
                    extraDirs={effectiveExtraDirs}
                    writableDirs={effectiveWritableDirs}
                    writableGrantScope={localDraftSessionIdRef.current}
                    // 远程草稿不给引用目录入口(Codex review P1):ExtraDirsButton 开的是**控制端**
                    // 原生目录对话框,选出来的本机路径发到对端后要么被 validateExtraDirs 静默丢掉、
                    // 要么撞上对端同名的无关目录 —— 界面上那几个 chip 于是并不描述真实授予的上下文。
                    // 不传 onChange 时 ExtraDirsButton 直接不渲染引用目录段(「新建目标」/ 计划模式 /
                    // Plugin 入口不受影响)。进入远程设备时 extraDirs 已被清空,不会留下无法删除的残留。
                    // 恢复这个能力要把 picker 路由到对端(设备域浏览器已有 fs:list-dir),见 follow-up。
                    onExtraDirsChange={isDeviceLinkDraft ? undefined : handleExtraDirsChange}
                    onWritableDirsChange={
                      isDeviceLinkDraft || isRemoteProjectDraft
                        ? undefined
                        : handleWritableDirsChange
                    }
                    // 首页「新建目标」入口:草稿态没有 sessionId,由本组件 createSession→setGoal。
                    // ChatInput 把输入框当前文字传上来作默认目标内容。
                    onNewGoal={activePluginEngine || rememberedPluginEngineDeviceId || !!dlPluginEngine ? undefined : (text) => {
                      setNewGoalInitialObjective(text);
                      setNewGoalOpen(true);
                    }}
                    rememberedEffortByModel={usesDeviceCatalog || sshCodexDraftHostId ? undefined : draft.effortByModel}
                    onRememberedEffortChange={
                      usesDeviceCatalog ? undefined : handleRememberedEffortChange
                    }
                  />
                  {/* 远程替代会沿用到之后的新建任务，不再是「仅用于本次任务」。 */}
                  {!newGoalOpen && (localModelIssueText || (localAlternate && !localAlternate.agentDevice)) && (
                    <p role="status" className="mt-2 px-3 text-12 text-[var(--text-secondary)]">
                      {localModelIssueText ?? t('ccAgent.draft.savedModel.thisTaskOnly')}
                    </p>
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
                </div>
                {/* device-link:为远程设备项目新建对话时的明显标识。让用户清楚这条对话会建在
                    被控设备上、属于那台机器的项目,而不是本机。放输入框正下方并与其水平居中
                    (父列 items-start,靠 self-center 相对 w-full 的输入框居中)。 */}
                {isDeviceLinkDraft && (
                  <div className="mt-3 flex max-w-full items-center gap-2 self-center rounded-full border border-[var(--border-default)] bg-[var(--surface-chip)] px-3 py-1 text-12 text-[var(--text-secondary)]">
                    <MonitorSmartphone
                      size={14}
                      strokeWidth={2}
                      className="shrink-0 text-[var(--folder-item-icon)]"
                    />
                    <span className="min-w-0 truncate">
                      {/* 有项目走原文案;跨设备纯对话没有 project 可填(#807),原句写死了
                          「的 {{project}} 中」会留个空洞,所以走另一条无项目文案。 */}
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
                {/* Agent 在另一台电脑运行:只有 Agent 在那台,任务和文件留在任务所在电脑。与上面的
                    远程设备标识同样式;任务建到被控电脑时两条都显示(上一条已写明任务在哪台)。 */}
                {isAgentDeviceDraft && (
                  <div className="mt-3 flex max-w-full items-center gap-2 self-center rounded-full border border-[var(--border-default)] bg-[var(--surface-chip)] px-3 py-1 text-12 text-[var(--text-secondary)]">
                    {/* 与侧栏同一标识:Agent 图标 + 右上信号波纹。 */}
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
                      {/* 选着合并条目下的模型时，草稿里暂记的那个成员不一定是这次真正用的：由路由决定，照实写。 */}
                      {activeSourceRouteName
                        ? t('modelGroups.picker.routeDecides', { name: activeSourceRouteName })
                        : t(
                          isDeviceLinkDraft
                            ? 'ccAgent.draft.agentDeviceElsewhereBanner'
                            : 'ccAgent.draft.agentDeviceBanner',
                          { device: deviceDisplayName(effectiveAgentDeviceId ?? '', draft.agentDeviceName) },
                        )}
                    </span>
                  </div>
                )}
                {/* 零可用模型 → states.html B:单行动卡,不铺供应商清单。 */}
                {showProviderOnboardingCard && (
                  <HomeZeroModelAction
                    authMode={providerOnboarding.authMode}
                    narrow={isDraftNarrow}
                  />
                )}
                {/* 用户 2026-09-06 重申撤掉首页订阅/赠送告知卡，见 new-task-home.md「1.1 New-task home content」。
                    有模型时直接显示建议行；账号与余额详情继续在设置页查看。 */}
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
                {/* 0-task local empty state fallback: lightweight dismissible import card for recent external tasks. */}
                <HomeEmptyImportCard
                  key={dataOwnerId ?? 'local'}
                  ownerId={dataOwnerId}
                  narrow={isDraftNarrow}
                  enabled={canScanHomeImports}
                  hasLocalTasks={hasLocalTasks}
                />
                {/* 首页「新建目标」弹窗:无 sessionId → onCreate 建会话并 setGoal(见 handleCreateGoal)。
                initialObjective = 点「新建目标」时输入框里已有的文字。 */}
                <NewGoalDialog
                  open={newGoalOpen}
                  onOpenChange={setNewGoalOpen}
                  onCreate={handleCreateGoal}
                  initialObjective={newGoalInitialObjective}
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

        {/* 跨 Agent 工作区互转 (5 项独立判断 + 步骤式进度) —— send 流程会 await 等它关闭 */}
        <CrossAgentConvertDialog
          open={crossAgentDialog.open}
          phase={crossAgentDialog.phase}
          items={crossAgentDialog.items}
          stepMap={crossAgentDialog.stepMap}
          onOpenChange={crossAgentDialog.onOpenChange}
          onConfirm={crossAgentDialog.onConfirm}
          onCancel={crossAgentDialog.onCancel}
        />

        {/* 「开启协同」富弹窗:与会话内 CCAgentSessionView 同一组件/标题。草稿态没有 sessionId,
            不立刻 enableOrca —— onCreate 把 Worker 富配置写进 draft.collab,createSession 后由
            draftEnableOrcaOptions 透传给 enableOrca(见本文件 F-COLLAB 段)。
            device-link 草稿传 deviceId:Worker 在**被控端** spawn,模型 / 来源清单必须来自那台
            设备,拿控制端的目录配出来的模型在被控端多半不存在(issue #1170)。 */}
        <CreateWorkerPopover
          open={createWorkerOpen}
          onClose={() => setCreateWorkerOpen(false)}
          onCreate={(form: CreateWorkerForm) => {
            patchCollab({
              enabled: true,
              worker: form.agent === 'claude-code' ? 'cc' : form.agent,
              workerConfig: {
                role: form.role,
                ...(form.botId ? { botId: form.botId } : {}),
                model: form.model,
                modelGroup: form.modelGroup,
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
          title={t('orca.createWorker.enableCollabTitle')}
          description={t('orca.createWorker.enableCollabDescription')}
          submitLabel={t('orca.createWorker.enableCollabSubmit')}
          requireWorkerPermissionModeSupport
          deviceId={effectiveDeviceLinkDeviceId ?? undefined}
          pluginEnginesEnabled={!effectiveRemoteHostId && !isSharedTaskPeer(effectiveDeviceLinkDeviceId ?? '')}
          leadPermissionMode={activePluginEngine ? activePluginEngine.permissionMode : chatInitialPermissionMode}
          leadModel={workerLead.model}
          // SSH 远程草稿(draft.remoteHostId):worker 在远端 spawn,模型清单按 SSH
          // 口径过滤,与本路由 ChatInput 候选及 main 侧 remote-worker guard 同口径。
          sshRemote={!!effectiveRemoteHostId}
          // 本机与 Device Link 草稿可独立选择 Worker 工作电脑；SSH 与共享访客不提供。
          executionDevicesEnabled={
            !effectiveRemoteHostId && !isSharedTaskPeer(effectiveDeviceLinkDeviceId ?? '')
          }
          // Worker 的 Agent 默认跟草稿选的 Agent 所在电脑(远程供应商)，面板里列出与输入框同一份
          // 其他电脑 / 分享的供应商，可以换到任务所在电脑或别处。
          leadAgentDeviceId={workerLead.agentDeviceId}
          remoteAgentDevices={effectiveRemoteHostId ? undefined : remoteAgentDevices}
          catalogHostDeviceId={controlledModelRoute.catalogHostDeviceId}
        />

        {/* 添加远程项目弹窗 (入口在 mode pill 的 FolderPickerPopover 里, gate 走 hasAnyRemoteTarget =
            SSH ready 主机 或 device-link 可控设备)。onProjectAdded 带 kind:SSH 立即建会话 + navigate;
            device-link 把当前草稿指向被控设备项目,发首条消息时 create-on-send。 */}
        <AddRemoteProjectDialog
          open={addRemoteProjectOpen}
          onOpenChange={setAddRemoteProjectOpen}
          initialDeviceId={addRemoteProjectDeviceId}
          // 选中 Pi 时 dialog 过滤掉 SSH 主机(Pi 不支持 remoteHostId);handleRemoteProjectAdded
          // 里还有一道 fail-closed 兜底,防非 UI 路径漏进 Pi+SSH。
          agentVendor={draft.vendor}
          onProjectAdded={handleRemoteProjectAdded}
        />
      </div>
    </TopRightChipStackProvider>
  );
}
